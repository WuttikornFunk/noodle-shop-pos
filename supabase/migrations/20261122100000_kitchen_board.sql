-- T6.1: the kitchen screen's data. Tested by
-- supabase/tests/database/18_kitchen_board_test.sql.
--
-- A  public.kitchen_board_signals: the ONLY table in the Realtime
--    publication. The kitchen screen listens to it as a signal and then
--    reloads the board with kitchen_get_board().
--
--    Why not listen to orders / order_items (step 0 of T6.1, 22 Nov 2026,
--    owner's choice 1): Postgres Changes sends the whole row by default
--    ("By default each change event contains the full row.",
--    https://supabase.com/docs/guides/realtime/postgres-changes, "Selecting
--    specific columns"). Its `select` option is chosen by the browser, so a
--    kitchen browser that leaves it out gets cancel_reason, cancelled_by,
--    cancelled_by_name, created_by and created_by_name (seen in a local run).
--    A row of this table has nothing but id / order_id / at.
--
--    Filled by FOR EACH STATEMENT triggers with transition tables: one row
--    per order per statement (cancel_order over 5 dishes = 1 row), not per
--    row:
--      orders       insert                     -> the new orders
--      orders       update, kitchen_status changed  -> those orders
--      order_items  insert                     -> their orders
--      order_items  update, status changed     -> their orders
--    "update ... changed" is a join of the old and new transition tables:
--    PostgreSQL does not allow transition tables on a trigger with a column
--    list (UPDATE OF kitchen_status): "transition tables cannot be specified
--    for triggers with column lists" (PostgreSQL 17, tried locally).
--
--    Locks. A trigger function reads only its transition tables and inserts
--    here; it reads no other table (no money table), changes no existing
--    function, and takes no explicit lock. The one lock it adds is the
--    foreign key check's FOR KEY SHARE on the parent order row of each
--    signal, taken in order_id order. It does not change the lock order
--    table -> bill -> order -> dish / payment:
--      * on an orders insert / update the order row is already this
--        transaction's own (inserted, or locked FOR UPDATE by
--        set_kitchen_status), so nothing new is waited for;
--      * on an order_items insert (place_order) the order was inserted by
--        the same transaction;
--      * on an order_items update (cancel_order_item / cancel_order) the
--        bill is already held FOR UPDATE. The only function that locks an
--        order FOR UPDATE is set_kitchen_status, and it first takes that
--        same bill FOR SHARE, so it cannot hold the order while a cancel
--        waits for it. KEY SHARE does not conflict with the FOR NO KEY
--        UPDATE of a plain "update orders set kitchen_status".
--    Two kitchen screens and a waiter at once: see
--    tests/integration/kitchen-board.int.test.ts.
--
--    Read: kitchen, waiter (T6.3), manager, through my_role() (rule 6ก).
--    Realtime checks this policy for every event and subscriber. No write
--    privilege for anon / authenticated (rule 6ค); delete / truncate /
--    update rejected for every role with reject_change() (append only, as
--    status_events). Cleaning old rows is NOT done here (carried to T9.x);
--    the table grows by a few rows per order.
--
-- B  public.kitchen_get_board(): the board, read only. security definer,
--    stable, search_path ''. Execute for authenticated only; my_role() must
--    be kitchen or manager, else staff_not_allowed (as the staff_*
--    wrappers of T4.3). Returns
--      {"server_now": <now()>,
--       "orders": [{"order_id", "table_name", "table_kind", "ordered_at",
--                   "kitchen_status",
--                   "items": [{"item_name", "variant_name", "options": ["name", "name × 2"],
--                              "quantity", "dining", "note", "cancelled"}]}]}
--    * orders with kitchen_status pending / cooking only (done leaves the
--      board, T6.2), oldest first (created_at, id)
--    * orders of a CANCELLED bill are left out: their kitchen status can
--      never change again (bill_cancelled, T3.10), so they would stay on the
--      board for ever. An order of a PAID bill stays: it is still to cook.
--    * options are the saved copies (order_item_options), "× N" when N > 1,
--      as customer_get_bill (T5.6)
--    * a cancelled dish stays in its order with cancelled = true
--    * no price, money, payment, staff name, cancel reason or canceller;
--      order_id is there because T6.2 needs it to change the status
--
-- Not here: changing the kitchen status from the screen (T6.2), cleaning
-- old signals (T9.x), column privileges on orders / order_items (T4.4).

-- ---------------------------------------------------------------------------
-- A. Signal table
-- ---------------------------------------------------------------------------
create table public.kitchen_board_signals (
  id       bigint generated always as identity primary key,
  order_id bigint not null references public.orders (id) on delete restrict,
  at       timestamptz not null default now()
);

comment on table public.kitchen_board_signals is
  'T6.1. Realtime signal for the kitchen board: "order X changed". Filled by triggers on orders / order_items; nothing else in it. The screen then calls kitchen_get_board().';

alter table public.kitchen_board_signals enable row level security;

revoke all on table public.kitchen_board_signals from anon, authenticated;
grant select on table public.kitchen_board_signals to authenticated;

create policy "staff read: kitchen_board_signals"
  on public.kitchen_board_signals for select to authenticated
  using ((select public.my_role()) in ('kitchen', 'waiter', 'manager'));

create trigger kitchen_board_signals_reject_delete before delete on public.kitchen_board_signals
  for each row execute function public.reject_change('kitchen_board_signal_delete_forbidden');
create trigger kitchen_board_signals_reject_truncate before truncate on public.kitchen_board_signals
  for each statement execute function public.reject_change('kitchen_board_signal_delete_forbidden');
create trigger kitchen_board_signals_reject_update before update on public.kitchen_board_signals
  for each row execute function public.reject_change('kitchen_board_signal_update_forbidden');

-- Trigger functions. Definer: they write a table no client may write; they
-- take nothing from the caller but the transition tables.
create function public.kitchen_signal_orders() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.kitchen_board_signals (order_id)
    select distinct n.id from new_rows as n
    order by n.id;
  else
    insert into public.kitchen_board_signals (order_id)
    select distinct n.id
    from new_rows as n
    join old_rows as o on o.id = n.id
    where n.kitchen_status is distinct from o.kitchen_status
    order by n.id;
  end if;
  return null;
end;
$$;

create function public.kitchen_signal_order_items() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.kitchen_board_signals (order_id)
    select distinct n.order_id from new_rows as n
    order by n.order_id;
  else
    insert into public.kitchen_board_signals (order_id)
    select distinct n.order_id
    from new_rows as n
    join old_rows as o on o.id = n.id
    where n.status is distinct from o.status
    order by n.order_id;
  end if;
  return null;
end;
$$;

revoke execute on function public.kitchen_signal_orders() from public, anon, authenticated;
revoke execute on function public.kitchen_signal_order_items() from public, anon, authenticated;

create trigger orders_kitchen_signal_insert
  after insert on public.orders
  referencing new table as new_rows
  for each statement execute function public.kitchen_signal_orders();
create trigger orders_kitchen_signal_update
  after update on public.orders
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.kitchen_signal_orders();

create trigger order_items_kitchen_signal_insert
  after insert on public.order_items
  referencing new table as new_rows
  for each statement execute function public.kitchen_signal_order_items();
create trigger order_items_kitchen_signal_update
  after update on public.order_items
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.kitchen_signal_order_items();

-- Realtime: this table only (never orders / order_items, money tables or
-- status_events).
alter publication supabase_realtime add table public.kitchen_board_signals;

-- ---------------------------------------------------------------------------
-- B. kitchen_get_board()
-- ---------------------------------------------------------------------------
-- The board reads open kitchen orders only; this keeps that read small as
-- orders pile up.
create index orders_kitchen_open_idx on public.orders (created_at, id)
  where kitchen_status in ('pending', 'cooking');

create function public.kitchen_get_board()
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
  'T6.1. Kitchen screen (kitchen / manager): open kitchen orders, oldest first: {server_now, orders: [{order_id, table_name, table_kind, ordered_at, kitchen_status, items: [{item_name, variant_name, options, quantity, dining, note, cancelled}]}]}. pending / cooking only, cancelled bills left out. No money, no staff data, no cancel reason. Read only.';

-- Execute (rule 6ค): authenticated only.
revoke all on function public.kitchen_get_board() from public, anon, authenticated, service_role;
grant execute on function public.kitchen_get_board() to authenticated;
