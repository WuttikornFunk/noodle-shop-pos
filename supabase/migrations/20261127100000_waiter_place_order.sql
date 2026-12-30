-- T7.2 (part 1): a waiter / manager orders for a table from the waiter screen,
-- with a request id so a retry after a lost answer cannot order twice.
-- Database only; the screen is part 3. Tested by
-- supabase/tests/database/22_waiter_place_order_test.sql and
-- tests/integration/waiter-place-order.int.test.ts. Design:
-- docs/design/waiter-ui.md section 9.7. Decided by the project owner
-- (27 Nov 2026, T7.2 step 0: Q1 ก, Q7 ก).
--
-- Why a new function: staff_place_order (T4.3) has no request id, so when
-- the answer is lost and the waiter presses again the kitchen gets the
-- order twice. Changing its signature would break the many tests that use
-- it to make data, so it stays as it is (not changed, still granted); the
-- screen calls waiter_place_order only.
--
-- Nothing existing is changed: place_order, customer_order_limits,
-- customer_place_order and staff_place_order are used / left as they are.
-- Money is computed only by price_line (through place_order); the answer is
-- read from the saved copies.
--
-- Steps of waiter_place_order (same shape as customer_place_order, T5.4a):
--   1. the caller must be an active waiter or manager (my_role()), else
--      P0001 staff_not_allowed, before anything else
--   2. 22023 invalid_request_id (null id); 22023 invalid_lines (not an
--      array, empty, more than customer_order_limits().max_lines: the one
--      place of that number)
--   3. lock the table row FOR UPDATE FIRST (P0001 table_not_found when
--      there is none), then look up the request id: two copies of one
--      request run one after the other, the second sees the first's row.
--      Same table and same caller -> the saved order, replayed = true,
--      bill_opened = false, nothing written; another table or another
--      caller -> P0001 invalid_request_id
--   4. bill_opened = the table had no open bill (read under the table lock,
--      which place_order also takes, so no other order can open one in
--      between); place_order(table, lines, auth.uid()) unchanged (source
--      staff, created_by, created_by_name copied from staff.display_name,
--      table_inactive, C8 new bill, ...), then the request row, in this
--      one transaction
--   5. 22023 / P0001 reason codes pass as they are; 22003 (price_line
--      overflow) -> 22023 total_over_max; a clash on the request id's
--      primary key -> P0001 invalid_request_id; any other error is written
--      to the server log and leaves as XX000 order_failed, so no internal
--      message reaches the screen
--   6. no rate limit: staff orders were never limited (T5.4a), and
--      customer_order_requests is not written, so the customers' 10-second
--      clock is not touched
--   7. answer {order_id, replayed, bill_opened, items: [{item_name,
--      variant_name, quantity, line_total}], order_total} from the saved
--      copies; no bill_id, table_id or staff uuid. A total over the
--      integer range -> 22023 total_over_max (the whole call is undone)
--
-- Time: created_at is clock_timestamp() read after the table lock, like
-- customer_place_order (now() is the start of the transaction).
--
-- Locks: table row (FOR UPDATE) first, then place_order's own order
-- (table, bill, menu rows FOR SHARE). The table lock is the same one
-- place_order takes first, so the lock order of T3.4 / T5.4a is unchanged.

-- ---------------------------------------------------------------------------
-- 1. One row per staff order sent from the screen: its request id
-- ---------------------------------------------------------------------------
create table public.staff_order_requests (
  request_id    uuid primary key,
  table_id      bigint not null references public.tables (id) on delete restrict,
  order_id      bigint not null unique references public.orders (id) on delete restrict,
  staff_user_id uuid not null references public.staff (user_id) on delete restrict,
  created_at    timestamptz not null default now()
);

comment on table public.staff_order_requests is
  'T7.2. The request id the waiter screen sent with each staff order (a retry with the same id by the same staff member for the same table gets the same order). Never read directly: waiter_place_order.';

alter table public.staff_order_requests enable row level security;

revoke all on table public.staff_order_requests from public, anon, authenticated;

create trigger staff_order_requests_reject_delete before delete on public.staff_order_requests
  for each row execute function public.reject_change('staff_order_request_delete_forbidden');
create trigger staff_order_requests_reject_truncate before truncate on public.staff_order_requests
  for each statement execute function public.reject_change('staff_order_request_delete_forbidden');

-- ---------------------------------------------------------------------------
-- 2. public.waiter_place_order
-- ---------------------------------------------------------------------------
create function public.waiter_place_order(
  p_table_id   bigint,
  p_lines      jsonb,
  p_request_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid         uuid := auth.uid();
  v_max_lines   integer;
  v_existing    record;
  v_now         timestamptz;
  v_order_id    bigint;
  v_replayed    boolean := false;
  v_bill_opened boolean := false;
  v_items       jsonb;
  v_total       bigint;
  v_state       text;
  v_constraint  text;
  v_message     text;
begin
  -- 1. Who: an active waiter or manager, before anything else.
  if v_uid is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- 2. The request itself.
  if p_request_id is null then
    raise exception 'invalid_request_id' using errcode = '22023';
  end if;

  select l.max_lines
    into v_max_lines
  from public.customer_order_limits() as l;

  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;
  if jsonb_array_length(p_lines) = 0
     or jsonb_array_length(p_lines) > v_max_lines then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;

  -- 3. Lock the table row FIRST, then look at the request id.
  perform 1
  from public.tables as t
  where t.id = p_table_id
  for update;

  if not found then
    raise exception 'table_not_found' using errcode = 'P0001';
  end if;

  select q.table_id, q.order_id, q.staff_user_id
    into v_existing
  from public.staff_order_requests as q
  where q.request_id = p_request_id;

  if found then
    if v_existing.table_id <> p_table_id or v_existing.staff_user_id <> v_uid then
      raise exception 'invalid_request_id' using errcode = 'P0001';
    end if;
    -- Same table, same staff member: the order was already made.
    v_order_id := v_existing.order_id;
    v_replayed := true;
  else
    v_now := clock_timestamp();

    -- 4. Did this order open the bill? Read under the table lock.
    v_bill_opened := not exists (
      select 1 from public.bills as b
      where b.table_id = p_table_id
        and b.status = 'open');

    -- 5. Only our reason codes leave this block as they are.
    begin
      select po.order_id
        into v_order_id
      from public.place_order(p_table_id, p_lines, v_uid) as po;

      insert into public.staff_order_requests (request_id, table_id, order_id, staff_user_id, created_at)
      values (p_request_id, p_table_id, v_order_id, v_uid, v_now);
    exception
      when sqlstate '22023' or sqlstate 'P0001' then
        raise;
      when numeric_value_out_of_range then
        -- price_line's line_total does not fit in integer.
        raise exception 'total_over_max' using errcode = '22023';
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;
        if v_constraint = 'staff_order_requests_pkey' then
          -- The same id was just used for another table (that table's lock
          -- is not ours, so it got there first).
          raise exception 'invalid_request_id' using errcode = 'P0001';
        end if;
        raise log 'waiter_place_order: unexpected unique_violation on %', v_constraint;
        raise exception 'order_failed' using errcode = 'XX000';
      when others then
        get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
        raise log 'waiter_place_order: % %', v_state, v_message;
        raise exception 'order_failed' using errcode = 'XX000';
    end;
  end if;

  -- 7. The answer, read from the saved copies (no price computed here).
  select coalesce(jsonb_agg(jsonb_build_object(
           'item_name',    oi.item_name,
           'variant_name', oi.variant_name,
           'quantity',     oi.quantity,
           'line_total',   p.line_total)
         order by oi.id), '[]'::jsonb),
         coalesce(sum(p.line_total), 0)
    into v_items, v_total
  from public.order_items as oi
  join public.order_item_prices as p
    on p.order_item_id = oi.id
  where oi.order_id = v_order_id;

  -- Raising here undoes the whole call (no handler around it).
  if v_total > 2147483647 then
    raise exception 'total_over_max' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'order_id',    v_order_id,
    'replayed',    v_replayed,
    'bill_opened', v_bill_opened,
    'items',       v_items,
    'order_total', v_total);
end;
$$;

comment on function public.waiter_place_order(bigint, jsonb, uuid) is
  'T7.2. Waiter / manager orders for a table through place_order (source staff, created_by = auth.uid()). p_request_id makes retries safe: same id, table and caller = same order (replayed true); another table or caller = invalid_request_id. Lines capped by customer_order_limits().max_lines; no rate limit. Returns {order_id, replayed, bill_opened, items: [{item_name, variant_name, quantity, line_total}], order_total} from the saved copies.';

-- Execute (rule 6ค): authenticated only. PUBLIC, anon and service_role get
-- nothing.
revoke all on function public.waiter_place_order(bigint, jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.waiter_place_order(bigint, jsonb, uuid) to authenticated;
