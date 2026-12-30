-- T5.4a: the customer sends an order from the table's QR page (database
-- only; the screen is T5.4b). Tested by
-- supabase/tests/database/15_customer_place_order_test.sql and
-- tests/integration/customer-place-order.int.test.ts.
--
-- Values decided by the project owner (15 Nov 2026):
--   * at most 1 customer order per 10 seconds per table. Only customer
--     orders count (the rows of customer_order_requests); staff orders do
--     not count and are not blocked;
--   * at most 50 lines per order (the price_cart cap) and at most 50 dishes
--     per line (the existing price_line cap; no new cap here);
--   * 10 and 50 live in ONE place, public.customer_order_limits().
--
-- Nothing existing is changed: place_order, price_line, order_line_check
-- and resolve_table_token are called as they are. Money is computed only
-- by price_line (through place_order); the answer is read from the saved
-- copies.
--
-- Reason codes (the whole error message):
--   22023 invalid_token_format   from resolve_table_token
--   P0001 invalid_token          from resolve_table_token
--   22023 invalid_request_id     p_request_id is null
--   22023 invalid_lines          p_lines not a JSON array, empty, > 50 lines
--   P0001 invalid_request_id     the request id belongs to another table
--   P0001 too_soon               DETAIL = whole seconds to wait (rounded up)
--   22023 total_over_max         the order total does not fit in integer,
--                                also when price_line overflows (22003)
--   XX000 order_failed           any other error (details in the server
--                                log only), so no internal message reaches
--                                the customer
--   plus every reason code of place_order / price_line / order_line_check,
--   unchanged (22023 / P0001).
--
-- Time: the request time is clock_timestamp() read AFTER the table row is
-- locked, and stored explicitly as created_at. now() is the start of the
-- transaction: a request that waited for the lock would compare (and store)
-- a time from before the request it waited for, so two requests could be
-- ordered differently by the lock and by created_at. Through PostgREST one
-- rpc call is one transaction, so the two only differ by the lock wait;
-- clock_timestamp() after the lock is the moment this request really goes
-- ahead. The column default stays now() (any other insert, by the owner).

-- ---------------------------------------------------------------------------
-- 1. Limits, in one place
-- ---------------------------------------------------------------------------
create function public.customer_order_limits()
returns table (min_seconds_between_orders integer, max_lines integer)
language sql
immutable
set search_path = ''
as $$
  select 10, 50
$$;

comment on function public.customer_order_limits() is
  'T5.4a. Customer order limits (owner, 15 Nov 2026): 10 seconds between customer orders of one table, 50 lines per order. Change with one migration.';

-- Internal: only customer_place_order (security definer, owner postgres)
-- reads it.
revoke all on function public.customer_order_limits() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. One row per customer order: its request id (idempotency) and time
--    (rate limit)
-- ---------------------------------------------------------------------------
create table public.customer_order_requests (
  request_id uuid primary key,
  table_id   bigint not null references public.tables (id) on delete restrict,
  order_id   bigint not null unique references public.orders (id) on delete restrict,
  created_at timestamptz not null default now()
);

create index customer_order_requests_table_time_idx
  on public.customer_order_requests (table_id, created_at desc);

comment on table public.customer_order_requests is
  'T5.4a. The request id the customer''s phone sent with each order (a retry with the same id gets the same order) and when (1 order per 10 s per table). Never read directly: customer_place_order.';

alter table public.customer_order_requests enable row level security;

revoke all on table public.customer_order_requests from public, anon, authenticated;

create trigger customer_order_requests_reject_delete before delete on public.customer_order_requests
  for each row execute function public.reject_change('customer_order_request_delete_forbidden');
create trigger customer_order_requests_reject_truncate before truncate on public.customer_order_requests
  for each statement execute function public.reject_change('customer_order_request_delete_forbidden');

-- ---------------------------------------------------------------------------
-- 3. public.customer_place_order
-- ---------------------------------------------------------------------------
create function public.customer_place_order(
  p_token      text,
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
  v_table_id   bigint;
  v_limits     record;
  v_existing   record;
  v_now        timestamptz;
  v_last       timestamptz;
  v_wait       integer;
  v_order_id   bigint;
  v_replayed   boolean := false;
  v_items      jsonb;
  v_total      bigint;
  v_state      text;
  v_constraint text;
  v_message    text;
begin
  -- ก. The token: the same function the menu page uses (T5.1), so the
  --    rules and reason codes are the same (invalid_token_format /
  --    invalid_token; inactive and non dine-in tables are invalid_token).
  select r.table_id
    into v_table_id
  from public.resolve_table_token(p_token) as r;

  -- ข. The request itself.
  if p_request_id is null then
    raise exception 'invalid_request_id' using errcode = '22023';
  end if;

  select l.min_seconds_between_orders, l.max_lines
    into v_limits
  from public.customer_order_limits() as l;

  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;
  if jsonb_array_length(p_lines) = 0
     or jsonb_array_length(p_lines) > v_limits.max_lines then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;

  -- ค. Lock the table row FIRST (the same lock place_order takes), so two
  --    requests of one table, including two copies of the same request,
  --    run one after the other. Only then look at the request id: the
  --    second copy waits here and then sees the first one's row.
  perform 1
  from public.tables as t
  where t.id = v_table_id
  for update;

  select q.table_id, q.order_id
    into v_existing
  from public.customer_order_requests as q
  where q.request_id = p_request_id;

  if found then
    if v_existing.table_id <> v_table_id then
      raise exception 'invalid_request_id' using errcode = 'P0001';
    end if;
    -- Same table: the order was already made. Answer with it; nothing new,
    -- not counted by the rate limit.
    v_order_id := v_existing.order_id;
    v_replayed := true;
  else
    -- ง. A new request: at most one customer order per N seconds per
    --    table. Nothing is saved when refused, so the same request id
    --    succeeds after the wait.
    v_now := clock_timestamp();

    select max(q.created_at)
      into v_last
    from public.customer_order_requests as q
    where q.table_id = v_table_id;

    if v_last is not null
       and v_now < v_last + make_interval(secs => v_limits.min_seconds_between_orders) then
      v_wait := greatest(1, ceil(extract(epoch from
                  (v_last + make_interval(secs => v_limits.min_seconds_between_orders)) - v_now))::integer);
      raise exception 'too_soon' using errcode = 'P0001', detail = v_wait::text;
    end if;

    -- จ. The order (place_order, unchanged: customer order = no staff id)
    --    and the request row, in this one transaction.
    -- ฉ. Only our reason codes leave this block as they are.
    begin
      select po.order_id
        into v_order_id
      from public.place_order(v_table_id, p_lines) as po;

      insert into public.customer_order_requests (request_id, table_id, order_id, created_at)
      values (p_request_id, v_table_id, v_order_id, v_now);
    exception
      when sqlstate '22023' or sqlstate 'P0001' then
        raise;
      when numeric_value_out_of_range then
        -- price_line's line_total does not fit in integer.
        raise exception 'total_over_max' using errcode = '22023';
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;
        if v_constraint = 'customer_order_requests_pkey' then
          -- The same id was just used for another table (that table's
          -- lock is not ours, so it got there first).
          raise exception 'invalid_request_id' using errcode = 'P0001';
        end if;
        raise log 'customer_place_order: unexpected unique_violation on %', v_constraint;
        raise exception 'order_failed' using errcode = 'XX000';
      when others then
        get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
        raise log 'customer_place_order: % %', v_state, v_message;
        raise exception 'order_failed' using errcode = 'XX000';
    end;
  end if;

  -- ช. The answer, read from the saved copies (no price computed here).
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

  -- The total must fit in integer like every other amount of money. Raising
  -- here undoes the whole call (no handler around it).
  if v_total > 2147483647 then
    raise exception 'total_over_max' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'order_id',    v_order_id,
    'replayed',    v_replayed,
    'items',       v_items,
    'order_total', v_total);
end;
$$;

comment on function public.customer_place_order(text, jsonb, uuid) is
  'T5.4a. Customer (QR page): place an order for the table of p_token through place_order. p_request_id makes retries safe (same id = same order, replayed true). 1 customer order per 10 s per table (too_soon, DETAIL = seconds), 50 lines max. Returns {order_id, replayed, items: [{item_name, variant_name, quantity, line_total}], order_total} from the saved copies.';

-- Execute (rule 6ค): anon (the customer) and authenticated (a staff phone
-- on the QR page) only. PUBLIC and service_role get nothing.
revoke all on function public.customer_place_order(text, jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.customer_place_order(text, jsonb, uuid) to anon, authenticated;
