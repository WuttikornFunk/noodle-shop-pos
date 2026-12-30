-- T7.3 (part 1): takeaway customers by name or queue number. Database only;
-- the screens are part 2. Tested by
-- supabase/tests/database/23_takeaway_test.sql and
-- tests/integration/takeaway.int.test.ts. Design: docs/design/waiter-ui.md
-- section 10.7, docs/design/kitchen-ui.md "ชื่อลูกค้าห่อกลับ (T7.3)".
-- Decided by the project owner (27 Nov 2026, T7.3 step 0: Q1ก Q2ก Q3ก Q4ก
-- Q4bก Q5ก Q6ก Q7ก).
--
-- SPEC 4.3: takeaway customers get a "special table" (ห่อกลับ 1-3) and are
-- called by name or queue number. The name lives on the BILL
-- (bills.customer_label, T4.1) because a slot serves another customer on
-- every bill. Q1ก: one free-text name or queue number, no phone number.
--
-- A  public.staff_takeaway_requests: the request ids that opened a takeaway
--    bill (each also in staff_order_requests), so a retry of an opening is
--    told apart from an id of waiter_place_order. staff_order_requests is
--    not changed.
--
-- B  public.waiter_open_takeaway(p_customer_label, p_lines, p_request_id)
--    (Q3ก): the system picks the slot when the first order is sent, opens
--    its bill with the name and places the order in one transaction. Two
--    takeaway customers are never put in one bill: a slot that already has
--    an open bill is never chosen (for a dine-in table C8 joins the open
--    bill; for takeaway that would mix two customers).
--      1. my_role() waiter / manager, else P0001 staff_not_allowed
--      2. 22023 invalid_request_id (null); 22023 invalid_lines (not an
--         array, empty, more than customer_order_limits().max_lines);
--         22023 invalid_customer_label (Q2ก): spaces (U+0020) at both ends
--         are trimmed, then null / empty / more than 20 characters / any
--         control character ([[:cntrl:]]: new line, tab, ...) is refused.
--         The trimmed name is saved. Checked here, the only way a name is
--         written; no check constraint on bills (older test fixtures hold
--         longer names).
--      3. lock EVERY takeaway table row FOR UPDATE in id order, then read
--         the request id under that lock (two copies of one request run one
--         after the other). Same caller + opened by this function -> the
--         saved order, replayed = true, nothing written (even when the
--         slots are full or the bill is closed since); anything else ->
--         P0001 invalid_request_id
--      4. the first active takeaway slot by sort_order, id without an open
--         bill; none -> P0001 takeaway_full (Q4bก: 3 slots, reviewed in T9.1)
--      5. place_order(slot, lines, auth.uid()) unchanged (opens the bill +
--         status_events, source staff, created_by(_name)), then the name on
--         that bill, then both request rows, in one sub-block: 22023 /
--         P0001 pass as they are; 22003 -> 22023 total_over_max; a clash on
--         staff_order_requests' primary key -> P0001 invalid_request_id; any
--         other error is logged and leaves as XX000 order_failed
--      6. answer {order_id, replayed, table_id, table_name, customer_label,
--         items: [{item_name, variant_name, quantity, line_total}],
--         order_total} from the saved copies; no bill_id, no staff uuid.
--         No rate limit; customer_order_requests is not written.
--
-- C  waiter_place_order: a takeaway table without an open bill -> P0001
--    takeaway_needs_label (Q4ก), so a bill without a name cannot be opened
--    from the screen. Replays and every other step are unchanged.
--
-- D  waiter_get_tables / waiter_get_table / kitchen_get_board /
--    kitchen_get_done: the bill's name as customer_label for a takeaway
--    table, null for a dine-in table (Q6ก: the kitchen sees the full name
--    of takeaway slots, board and done tab).
--
-- Not changed: place_order, staff_place_order, customer_* (customers never
-- get the name; takeaway slots have no QR token, and resolve_table_token
-- accepts dine-in tables only), price_cart, the T4.4 column privileges
-- (bills.customer_label stays unreadable for authenticated; the name
-- leaves only through the definer functions above, which check the role).
-- Q5ก: no way to change a name in T7.3. Q7ก: not on the receipt (T8.1).
--
-- Locks: waiter_open_takeaway takes the takeaway table rows (id order),
-- then place_order's own order (the chosen table again, bill, menu rows),
-- so the lock order table -> bill -> order -> dish of T3.4 / T5.4a is
-- kept. waiter_place_order and customer orders lock one table row only, so
-- they cannot wait in a circle with it.

-- ---------------------------------------------------------------------------
-- 1. The request ids that opened a takeaway bill
-- ---------------------------------------------------------------------------
-- request_id has no foreign key to staff_order_requests: a reference
-- would make "truncate staff_order_requests" fail with 0A000 before that
-- table's own guard (staff_order_request_delete_forbidden, test 22). Both
-- rows are written together by waiter_open_takeaway only, and neither can
-- be deleted.
create table public.staff_takeaway_requests (
  request_id uuid primary key,
  bill_id    bigint not null unique references public.bills (id) on delete restrict,
  created_at timestamptz not null default now()
);

comment on table public.staff_takeaway_requests is
  'T7.3. The staff_order_requests that opened a named takeaway bill (waiter_open_takeaway), so a retry of an opening is told apart from an id of waiter_place_order. Never read directly.';

alter table public.staff_takeaway_requests enable row level security;

revoke all on table public.staff_takeaway_requests from public, anon, authenticated;

create trigger staff_takeaway_requests_reject_delete before delete on public.staff_takeaway_requests
  for each row execute function public.reject_change('staff_takeaway_request_delete_forbidden');
create trigger staff_takeaway_requests_reject_truncate before truncate on public.staff_takeaway_requests
  for each statement execute function public.reject_change('staff_takeaway_request_delete_forbidden');

-- ---------------------------------------------------------------------------
-- 2. public.waiter_open_takeaway
-- ---------------------------------------------------------------------------
create function public.waiter_open_takeaway(
  p_customer_label text,
  p_lines          jsonb,
  p_request_id     uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid        uuid := auth.uid();
  v_max_lines  integer;
  v_label      text;
  v_existing   record;
  v_slot_id    bigint;
  v_now        timestamptz;
  v_order_id   bigint;
  v_bill_id    bigint;
  v_replayed   boolean := false;
  v_answer     record;
  v_items      jsonb;
  v_total      bigint;
  v_state      text;
  v_constraint text;
  v_message    text;
begin
  -- 1. Who: an active waiter or manager, before anything else.
  if v_uid is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- 2. The request itself: id, lines, name.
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

  v_label := btrim(p_customer_label, ' ');
  if v_label is null
     or v_label = ''
     or char_length(v_label) > 20
     or v_label ~ '[[:cntrl:]]' then
    raise exception 'invalid_customer_label' using errcode = '22023';
  end if;

  -- 3. Lock every takeaway slot FIRST (id order), then the request id.
  perform 1
  from public.tables as t
  where t.kind = 'takeaway'
  order by t.id
  for update;

  select q.order_id, q.staff_user_id,
         exists (select 1 from public.staff_takeaway_requests as k
                 where k.request_id = q.request_id) as opened_takeaway
    into v_existing
  from public.staff_order_requests as q
  where q.request_id = p_request_id;

  if found then
    if v_existing.staff_user_id <> v_uid or not v_existing.opened_takeaway then
      raise exception 'invalid_request_id' using errcode = 'P0001';
    end if;
    -- Same staff member, an opening: the takeaway was already opened.
    v_order_id := v_existing.order_id;
    v_replayed := true;
  else
    -- 4. The first free active slot (no open bill), read under the lock.
    select t.id
      into v_slot_id
    from public.tables as t
    where t.kind = 'takeaway'
      and t.is_active
      and not exists (select 1 from public.bills as b
                      where b.table_id = t.id and b.status = 'open')
    order by t.sort_order, t.id
    limit 1;

    if v_slot_id is null then
      raise exception 'takeaway_full' using errcode = 'P0001';
    end if;

    v_now := clock_timestamp();

    -- 5. Only our reason codes leave this block as they are.
    begin
      select po.order_id
        into v_order_id
      from public.place_order(v_slot_id, p_lines, v_uid) as po;

      -- The slot had no open bill under our lock, so this is the new one.
      select o.bill_id
        into v_bill_id
      from public.orders as o
      where o.id = v_order_id;

      update public.bills
      set customer_label = v_label
      where id = v_bill_id;

      insert into public.staff_order_requests (request_id, table_id, order_id, staff_user_id, created_at)
      values (p_request_id, v_slot_id, v_order_id, v_uid, v_now);

      insert into public.staff_takeaway_requests (request_id, bill_id, created_at)
      values (p_request_id, v_bill_id, v_now);
    exception
      when sqlstate '22023' or sqlstate 'P0001' then
        raise;
      when numeric_value_out_of_range then
        -- price_line's line_total does not fit in integer.
        raise exception 'total_over_max' using errcode = '22023';
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;
        if v_constraint = 'staff_order_requests_pkey' then
          -- The same id was just used by waiter_place_order for a dine-in
          -- table (that table's lock is not ours, so it got there first).
          raise exception 'invalid_request_id' using errcode = 'P0001';
        end if;
        raise log 'waiter_open_takeaway: unexpected unique_violation on %', v_constraint;
        raise exception 'order_failed' using errcode = 'XX000';
      when others then
        get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
        raise log 'waiter_open_takeaway: % %', v_state, v_message;
        raise exception 'order_failed' using errcode = 'XX000';
    end;
  end if;

  -- 6. The answer, read from the saved rows (no price computed here).
  select b.table_id, t.name as table_name, b.customer_label
    into v_answer
  from public.orders as o
  join public.bills as b on b.id = o.bill_id
  join public.tables as t on t.id = b.table_id
  where o.id = v_order_id;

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
    'order_id',       v_order_id,
    'replayed',       v_replayed,
    'table_id',       v_answer.table_id,
    'table_name',     v_answer.table_name,
    'customer_label', v_answer.customer_label,
    'items',          v_items,
    'order_total',    v_total);
end;
$$;

comment on function public.waiter_open_takeaway(text, jsonb, uuid) is
  'T7.3. Waiter / manager opens a takeaway customer: picks the first free active takeaway slot (sort_order, id; none -> takeaway_full), opens its bill with the name (trimmed, 1-20 characters, no control character, else invalid_customer_label) and places the first order through place_order, in one transaction. Same request id and caller = same opening (replayed true). Returns {order_id, replayed, table_id, table_name, customer_label, items: [{item_name, variant_name, quantity, line_total}], order_total}.';

-- Execute (rule 6ค): authenticated only.
revoke all on function public.waiter_open_takeaway(text, jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.waiter_open_takeaway(text, jsonb, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. waiter_place_order: copied from 20261127100000_waiter_place_order.sql.
--    The only changes: the table's kind is read with the same lock
--    ("perform 1" -> "select t.kind into v_kind"), and a takeaway table
--    without an open bill is refused with takeaway_needs_label (Q4ก).
-- ---------------------------------------------------------------------------
create or replace function public.waiter_place_order(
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
  v_kind        text;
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
  select t.kind
    into v_kind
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

    -- T7.3 (Q4ก): a takeaway slot gets its bill only from
    -- waiter_open_takeaway, with the customer's name.
    if v_bill_opened and v_kind = 'takeaway' then
      raise exception 'takeaway_needs_label' using errcode = 'P0001';
    end if;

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
  'T7.2. Waiter / manager orders for a table through place_order (source staff, created_by = auth.uid()). p_request_id makes retries safe: same id, table and caller = same order (replayed true); another table or caller = invalid_request_id. Lines capped by customer_order_limits().max_lines; no rate limit. T7.3: a takeaway table without an open bill -> takeaway_needs_label (open it with waiter_open_takeaway). Returns {order_id, replayed, bill_opened, items: [{item_name, variant_name, quantity, line_total}], order_total} from the saved copies.';

-- ---------------------------------------------------------------------------
-- 4. waiter_get_tables / waiter_get_table: copied from
--    20261122400000_waiter_reads.sql. The only change: bill.customer_label,
--    the bill's name for a takeaway table, null for a dine-in table.
-- ---------------------------------------------------------------------------
create or replace function public.waiter_get_tables()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tables jsonb;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'table_id', t.id,
           'name',     t.name,
           'kind',     t.kind,
           'bill',
             case when b.id is null then null else jsonb_build_object(
               'bill_id',          b.id,
               'customer_label',   case when t.kind = 'takeaway' then b.customer_label end,
               'opened_at',        b.opened_at,
               'total',            public.bill_total(b.id),
               'active_dishes',    (select coalesce(sum(i.quantity), 0)
                                    from public.orders as o
                                    join public.order_items as i on i.order_id = o.id
                                    where o.bill_id = b.id and i.status = 'active'),
               'cancelled_dishes', (select coalesce(sum(i.quantity), 0)
                                    from public.orders as o
                                    join public.order_items as i on i.order_id = o.id
                                    where o.bill_id = b.id and i.status = 'cancelled'),
               'orders',           (select jsonb_build_object(
                                             'pending', count(*) filter (where o.kitchen_status = 'pending'),
                                             'cooking', count(*) filter (where o.kitchen_status = 'cooking'),
                                             'done',    count(*) filter (where o.kitchen_status = 'done'))
                                    from public.orders as o
                                    where o.bill_id = b.id),
               'last_ordered_at',  (select max(o.created_at)
                                    from public.orders as o
                                    where o.bill_id = b.id))
             end)
         order by t.sort_order, t.id), '[]'::jsonb)
    into v_tables
  from public.tables as t
  left join public.bills as b
    on b.table_id = t.id and b.status = 'open'
  where t.is_active or b.id is not null;

  return jsonb_build_object('server_now', now(), 'tables', v_tables);
end;
$$;

comment on function public.waiter_get_tables() is
  'T7.1. Waiter card page (waiter / manager): {server_now, tables: [{table_id, name, kind, bill: null | {bill_id, customer_label, opened_at, total, active_dishes, cancelled_dishes, orders: {pending, cooking, done}, last_ordered_at}}]}. Active tables + inactive ones with an open bill, by sort_order, id. total = bill_total. customer_label (T7.3): the takeaway customer''s name, null for dine-in. No payments or staff data. Read only.';

create or replace function public.waiter_get_table(p_table_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_table  record;
  v_bill   record;
  v_rounds jsonb;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select t.id, t.name, t.kind
    into v_table
  from public.tables as t
  where t.id = p_table_id;

  if not found then
    raise exception 'table_not_found' using errcode = 'P0001';
  end if;

  select b.id, b.opened_at, b.customer_label
    into v_bill
  from public.bills as b
  where b.table_id = v_table.id
    and b.status = 'open';

  if not found then
    return jsonb_build_object(
      'server_now', now(),
      'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
      'bill',       null);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'round',          x.n,
           'order_id',       x.id,
           'ordered_at',     x.created_at,
           'source',         x.source,
           'kitchen_status', x.kitchen_status,
           'items',          x.items) order by x.n), '[]'::jsonb)
    into v_rounds
  from (
    select o.id, o.created_at, o.source, o.kitchen_status,
           row_number() over (order by o.created_at, o.id) as n,
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'order_item_id', oi.id,
                     'item_name',     oi.item_name,
                     'variant_name',  oi.variant_name,
                     'options',       (select coalesce(jsonb_agg(
                                          case when oo.quantity > 1
                                               then oo.option_name || ' × ' || oo.quantity::text
                                               else oo.option_name end
                                          order by oo.id), '[]'::jsonb)
                                       from public.order_item_options as oo
                                       where oo.order_item_id = oi.id),
                     'quantity',      oi.quantity,
                     'dining',        oi.dining,
                     'note',          oi.note,
                     'line_total',    p.line_total,
                     'cancelled',
                       case when oi.status = 'cancelled' then jsonb_build_object(
                         'reason',        oi.cancel_reason,
                         'by_name',       oi.cancelled_by_name,
                         'at',            oi.cancelled_at,
                         'after_cooking', oi.cancelled_after_cooking)
                       end) order by oi.id), '[]'::jsonb)
            from public.order_items as oi
            join public.order_item_prices as p
              on p.order_item_id = oi.id
            where oi.order_id = o.id) as items
    from public.orders as o
    where o.bill_id = v_bill.id
  ) as x;

  return jsonb_build_object(
    'server_now', now(),
    'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
    'bill',       jsonb_build_object(
                    'bill_id',   v_bill.id,
                    'customer_label',
                      case when v_table.kind = 'takeaway' then v_bill.customer_label end,
                    'opened_at', v_bill.opened_at,
                    'total',     public.bill_total(v_bill.id),
                    'rounds',    v_rounds));
end;
$$;

comment on function public.waiter_get_table(bigint) is
  'T7.1. Waiter table page (waiter / manager): {server_now, table: {table_id, name, kind}, bill: null | {bill_id, customer_label, opened_at, total, rounds: [{round, order_id, ordered_at, source, kitchen_status, items: [{order_item_id, item_name, variant_name, options, quantity, dining, note, line_total, cancelled: null | {reason, by_name, at, after_cooking}}]}]}}. total = bill_total. customer_label (T7.3): the takeaway customer''s name, null for dine-in. table_not_found for an unknown id. No payments or staff uuids. Read only.';

-- ---------------------------------------------------------------------------
-- 5. kitchen_get_board / kitchen_get_done: copied from
--    20261122100000_kitchen_board.sql / 20261122200000_kitchen_status.sql.
--    The only change: order.customer_label, the same rule (Q6ก).
-- ---------------------------------------------------------------------------
create or replace function public.kitchen_get_board()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_orders jsonb;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('kitchen', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'order_id',       o.id,
           'table_name',     t.name,
           'table_kind',     t.kind,
           'customer_label', case when t.kind = 'takeaway' then b.customer_label end,
           'ordered_at',     o.created_at,
           'kitchen_status', o.kitchen_status,
           'items',
             (select coalesce(jsonb_agg(jsonb_build_object(
                       'item_name',    oi.item_name,
                       'variant_name', oi.variant_name,
                       'options',      (select coalesce(jsonb_agg(
                                           case when oo.quantity > 1
                                                then oo.option_name || ' × ' || oo.quantity::text
                                                else oo.option_name end
                                           order by oo.id), '[]'::jsonb)
                                        from public.order_item_options as oo
                                        where oo.order_item_id = oi.id),
                       'quantity',     oi.quantity,
                       'dining',       oi.dining,
                       'note',         oi.note,
                       'cancelled',    oi.status = 'cancelled') order by oi.id), '[]'::jsonb)
              from public.order_items as oi
              where oi.order_id = o.id))
         order by o.created_at, o.id), '[]'::jsonb)
    into v_orders
  from public.orders as o
  join public.bills as b on b.id = o.bill_id
  join public.tables as t on t.id = b.table_id
  where o.kitchen_status in ('pending', 'cooking')
    and b.status <> 'cancelled';

  return jsonb_build_object('server_now', now(), 'orders', v_orders);
end;
$$;

comment on function public.kitchen_get_board() is
  'T6.1. Kitchen screen (kitchen / manager): open kitchen orders, oldest first: {server_now, orders: [{order_id, table_name, table_kind, customer_label, ordered_at, kitchen_status, items: [{item_name, variant_name, options, quantity, dining, note, cancelled}]}]}. pending / cooking only, cancelled bills left out. customer_label (T7.3): the takeaway customer''s name, null for dine-in. No money, no staff data, no cancel reason. Read only.';

create or replace function public.kitchen_get_done()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_start  timestamptz;
  v_orders jsonb;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('kitchen', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- 00:00 today in Bangkok.
  v_start := date_trunc('day', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok';

  select coalesce(jsonb_agg(jsonb_build_object(
           'order_id',       x.id,
           'table_name',     x.table_name,
           'table_kind',     x.table_kind,
           'customer_label', x.customer_label,
           'ordered_at',     x.created_at,
           'kitchen_status', x.kitchen_status,
           'done_at',        x.done_at,
           -- Items: the same shape as kitchen_get_board (T6.1).
           'items',
             (select coalesce(jsonb_agg(jsonb_build_object(
                       'item_name',    oi.item_name,
                       'variant_name', oi.variant_name,
                       'options',      (select coalesce(jsonb_agg(
                                           case when oo.quantity > 1
                                                then oo.option_name || ' × ' || oo.quantity::text
                                                else oo.option_name end
                                           order by oo.id), '[]'::jsonb)
                                        from public.order_item_options as oo
                                        where oo.order_item_id = oi.id),
                       'quantity',     oi.quantity,
                       'dining',       oi.dining,
                       'note',         oi.note,
                       'cancelled',    oi.status = 'cancelled') order by oi.id), '[]'::jsonb)
              from public.order_items as oi
              where oi.order_id = x.id))
         order by x.done_at desc, x.id desc), '[]'::jsonb)
    into v_orders
  from (
    select o.id, o.created_at, o.kitchen_status, t.name as table_name, t.kind as table_kind, d.done_at,
           case when t.kind = 'takeaway' then b.customer_label end as customer_label
    from (
      -- The latest change to done of each order, if it happened today.
      -- Events are in time order, so a latest event today is also the
      -- latest event overall.
      select e.entity_id as order_id, max(e.created_at) as done_at
      from public.status_events as e
      where e.entity_type = 'order'
        and e.to_status = 'done'
        and e.created_at >= v_start
        and e.created_at < v_start + interval '1 day'
      group by e.entity_id
    ) as d
    join public.orders as o on o.id = d.order_id
    join public.bills as b on b.id = o.bill_id
    join public.tables as t on t.id = b.table_id
    where o.kitchen_status = 'done'
      and b.status <> 'cancelled'
    order by d.done_at desc, o.id desc
    limit 50
  ) as x;

  return jsonb_build_object('server_now', now(), 'orders', v_orders);
end;
$$;

comment on function public.kitchen_get_done() is
  'T6.2. Kitchen screen (kitchen / manager): orders done today (Asia/Bangkok), newest first, at most 50, cancelled bills left out: {server_now, orders: [kitchen_get_board order + done_at]}. done_at = latest change to done (status_events). customer_label (T7.3) as kitchen_get_board. No staff data, no reason, no money. Read only.';

-- create or replace keeps the owner and the grants of the five functions
-- above (execute for authenticated only); nothing to re-grant.
