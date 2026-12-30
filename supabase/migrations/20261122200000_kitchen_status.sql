-- T6.2: the kitchen screen's status buttons and its "เสร็จแล้ววันนี้" tab.
-- Tested by supabase/tests/database/19_kitchen_status_test.sql.
--
-- A  public.kitchen_set_status(order, from, to): the only call the screen
--    makes to change a kitchen status.
--
--    Why not staff_set_kitchen_status (T4.3): it takes only the target
--    status. A screen that has not caught up yet (screen B still shows
--    "pending" for an order screen A has just finished) would press
--    "เริ่มทำ" and the database would accept done -> cooking (a step back,
--    allowed by rule 2ก): the order would bounce back onto every screen. So
--    the screen also sends the status it SAW, and the call is refused with
--    kitchen_status_changed when the order is no longer in it.
--
--    Steps:
--      1. auth.uid() + my_role() kitchen / manager, else staff_not_allowed
--      2. p_from and p_to in pending / cooking / done, else 22023
--         invalid_kitchen_status
--      3. the same locks, in the same order, as set_kitchen_status
--         (20261114080100_state_machine_functions.sql, its step 2): the
--         order's bill FOR SHARE, then the order FOR UPDATE. Holding the
--         order lock, its current kitchen_status must equal p_from, else
--         P0001 kitchen_status_changed and nothing changes. Two screens
--         pressing at once: the second waits for the first's order lock,
--         then reads the status the first left (READ COMMITTED reads the
--         newest committed row after the wait) and is refused.
--      4. set_kitchen_status(order, p_to, auth.uid()) as it is: the
--         transition rules (1ก / 2ก), bill_cancelled, order_not_found and the
--         status_events row all stay there. Inside one transaction it takes
--         the same locks again, which this transaction already holds.
--      5. returns {"order_id", "kitchen_status"}.
--    staff_set_kitchen_status stays as it was; no screen calls it any more
--    (its execute grant is to be reviewed in T4.4).
--
-- B  public.kitchen_get_done(): orders that are done, finished TODAY in
--    Bangkok time (Asia/Bangkok), newest first, at most 50, orders of a
--    cancelled bill left out. Each order has the same shape as an order of
--    kitchen_get_board() (T6.1) plus "done_at". Rights as kitchen_get_board.
--
--    done_at = the time of the LATEST change to done, from status_events:
--    set_kitchen_status is the only code that changes orders.kitchen_status
--    and it logs every change in the same transaction; status_events is
--    append only for every role (T4.2). (An order changed by hand by the
--    database owner without a log row has no done_at and is not listed.)
--    No actor, name or reason of status_events is returned.
--
--    "Today" = [00:00, 24:00) of the current date in Asia/Bangkok, so the
--    tab empties at midnight Thai time, not at 07:00 (midnight UTC).
--
--    Index: status_events had only (entity_type, entity_id). A partial
--    index on created_at for order -> done rows lets the day's done events
--    be found without reading the whole log as it grows.
--
-- Not here: kitchen_get_board (T6.1, unchanged), the screen, T4.4.

-- ---------------------------------------------------------------------------
-- A. kitchen_set_status
-- ---------------------------------------------------------------------------
create function public.kitchen_set_status(p_order_id bigint, p_from text, p_to text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_bill_id bigint;
  v_current text;
begin
  -- 1
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('kitchen', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- 2
  if p_from is null or p_from not in ('pending', 'cooking', 'done')
     or p_to is null or p_to not in ('pending', 'cooking', 'done') then
    raise exception 'invalid_kitchen_status' using errcode = '22023';
  end if;

  -- 3 (lock order of set_kitchen_status: bill FOR SHARE, then the order)
  select o.bill_id into v_bill_id from public.orders as o where o.id = p_order_id;
  if not found then
    raise exception 'order_not_found' using errcode = 'P0001';
  end if;

  perform 1 from public.bills as b where b.id = v_bill_id for share;

  select o.kitchen_status into v_current
  from public.orders as o where o.id = p_order_id
  for update;

  if v_current is distinct from p_from then
    raise exception 'kitchen_status_changed' using errcode = 'P0001';
  end if;

  -- 4
  perform public.set_kitchen_status(p_order_id, p_to, auth.uid());

  -- 5
  return jsonb_build_object('order_id', p_order_id, 'kitchen_status', p_to);
end;
$$;

comment on function public.kitchen_set_status(bigint, text, text) is
  'T6.2. Kitchen screen (kitchen / manager): change an order''s kitchen status from p_from (what the screen saw) to p_to. kitchen_status_changed when the order is no longer in p_from; otherwise set_kitchen_status decides (rules 1ก / 2ก, bill_cancelled) and logs. Returns {order_id, kitchen_status}.';

revoke all on function public.kitchen_set_status(bigint, text, text) from public, anon, authenticated, service_role;
grant execute on function public.kitchen_set_status(bigint, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- B. kitchen_get_done
-- ---------------------------------------------------------------------------
create index status_events_order_done_idx on public.status_events (created_at)
  where entity_type = 'order' and to_status = 'done';

create function public.kitchen_get_done()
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
    select o.id, o.created_at, o.kitchen_status, t.name as table_name, t.kind as table_kind, d.done_at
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
  'T6.2. Kitchen screen (kitchen / manager): orders done today (Asia/Bangkok), newest first, at most 50, cancelled bills left out: {server_now, orders: [kitchen_get_board order + done_at]}. done_at = latest change to done (status_events). No staff data, no reason, no money. Read only.';

revoke all on function public.kitchen_get_done() from public, anon, authenticated, service_role;
grant execute on function public.kitchen_get_done() to authenticated;
