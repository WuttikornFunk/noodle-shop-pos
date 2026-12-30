-- T6.3 (part 1): the waiter's new-order alerts, database part. Tested by
-- supabase/tests/database/30_waiter_new_orders_test.sql.
--
-- A  public.waiter_get_tables(): copied from 20261127200000_takeaway.sql.
--    The only change: the kitchen chips (bill.orders) count a round only
--    while it has an active dish. A cancel changes order_items.status, not
--    orders.kitchen_status, so a fully cancelled round was still shown as
--    waiting. The shape of the answer is unchanged. Owner and grants stay
--    (create or replace).
--
-- B  public.waiter_get_new_orders(): the rounds the waiter screen may have
--    to announce: every order of an open bill that has an active dish,
--    oldest first. The screen decides which ones it has not seen yet
--    (Realtime stays a signal on kitchen_board_signals only). "mine" tells it
--    not to announce the caller's own order; it is a boolean, so
--    orders.created_by stays closed (T4.4). No money, payment, staff name or
--    cancel data; the customer name only for a takeaway table.
--
-- No new table, column, trigger or publication.

-- ---------------------------------------------------------------------------
-- A. waiter_get_tables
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
                                    where o.bill_id = b.id
                                      and exists (select 1 from public.order_items as i
                                                  where i.order_id = o.id and i.status = 'active')),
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
  'T7.1. Waiter card page (waiter / manager): {server_now, tables: [{table_id, name, kind, bill: null | {bill_id, customer_label, opened_at, total, active_dishes, cancelled_dishes, orders: {pending, cooking, done}, last_ordered_at}}]}. orders counts the rounds that still have an active dish (T6.3); last_ordered_at is the newest round, cancelled or not. Active tables + inactive ones with an open bill, by sort_order, id. total = bill_total. customer_label (T7.3): the takeaway customer''s name, null for dine-in. No payments or staff data. Read only.';

-- ---------------------------------------------------------------------------
-- B. waiter_get_new_orders
-- ---------------------------------------------------------------------------
create function public.waiter_get_new_orders()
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
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'order_id',       o.id,
           'table_id',       t.id,
           'table_name',     t.name,
           'table_kind',     t.kind,
           'customer_label', case when t.kind = 'takeaway' then b.customer_label end,
           'source',         o.source,
           'mine',           coalesce(o.created_by = auth.uid(), false),
           'active_dishes',  a.dishes,
           'ordered_at',     o.created_at)
         order by o.created_at, o.id), '[]'::jsonb)
    into v_orders
  from public.bills as b
  join public.tables as t on t.id = b.table_id
  join public.orders as o on o.bill_id = b.id
  cross join lateral (select sum(i.quantity) as dishes
                      from public.order_items as i
                      where i.order_id = o.id and i.status = 'active') as a
  where b.status = 'open'
    and a.dishes is not null;

  return jsonb_build_object('server_now', now(), 'orders', v_orders);
end;
$$;

comment on function public.waiter_get_new_orders() is
  'T6.3. New-order alerts of the waiter screen (waiter / manager): {server_now, orders: [{order_id, table_id, table_name, table_kind, customer_label, source, mine, active_dishes, ordered_at}]}. Orders of open bills with an active dish, oldest first. mine = the caller placed it. customer_label for a takeaway table only. No money, payment, staff data or cancel data. Read only.';

-- Execute (rule 6ค): authenticated only.
revoke all on function public.waiter_get_new_orders() from public, anon, authenticated, service_role;
grant execute on function public.waiter_get_new_orders() to authenticated;
