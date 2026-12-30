-- T4.4: column privileges on orders / order_items / bills, and no execute on
-- staff_set_kitchen_status. Tested by
-- supabase/tests/database/20_column_privileges_test.sql and
-- tests/integration/column-privileges.int.test.ts.
--
-- Why: the T4.3 read policies filter ROWS only. authenticated had SELECT on
-- the whole of these tables, so the kitchen account could read the staff
-- names, the cancel reasons and (from T7.3) the takeaway customer's name /
-- phone directly (found in step 0 of T6.1, checked again with supabase-js in
-- T4.4). SPEC 5: kitchen and waiter see only what they need.
--
-- A  Table-level SELECT is revoked from authenticated on the three tables
--    and SELECT is granted on these columns only (project owner, 22 Nov
--    2026):
--      orders       id, bill_id, source, kitchen_status, created_at
--      order_items  id, order_id, menu_item_id, variant_id, item_name,
--                   variant_name, quantity, dining, note, status,
--                   cancelled_at, cancelled_after_cooking
--      bills        id, table_id, status, opened_at, closed_at
--    Closed: orders.created_by, orders.created_by_name,
--    order_items.cancel_reason, order_items.cancelled_by,
--    order_items.cancelled_by_name, bills.customer_label.
--
--    Every staff role is the same Postgres role (authenticated), so the
--    closed columns are closed for the waiter and the manager as well. They
--    read them through security definer functions that check the role, when
--    a screen needs them (T7.x). If the kitchen needs the takeaway queue
--    name, it goes into kitchen_get_board as the name only (T7.3).
--
--    What still works (checked in T4.4 before writing this):
--    * the T4.3 row policies (they only call my_role()); count(*) and reads
--      of the granted columns; joins on them
--    * every security definer function (owned by postgres: wrappers,
--      kitchen_get_board / kitchen_get_done, customer functions, triggers);
--      the internal security invoker functions run inside them as postgres
--    * the security invoker functions authenticated can call (my_role,
--      price_line, price_cart, order_line_check) do not read these tables
--    * Realtime: only kitchen_board_signals is in the publication
--    Refused with 42501 from now on: a closed column, select * (PostgREST
--    select('*') too), a whole-row reference (x::text), a closed column in
--    WHERE / ORDER BY.
--    A column added to these tables later is NOT readable by authenticated
--    until it is granted here.
--
--    anon: no privilege on these tables since T4.3 (unchanged).
--
-- B  staff_set_kitchen_status (T4.3): no screen calls it since T6.2. It
--    takes only the target status, so a screen that has not caught up could
--    move done -> cooking. Execute is revoked from authenticated; the screen
--    uses kitchen_set_status(order, from, to). The function itself and the
--    internal set_kitchen_status are unchanged.

-- ---------------------------------------------------------------------------
-- A. Column privileges
-- ---------------------------------------------------------------------------
revoke select on table public.orders, public.order_items, public.bills from authenticated;

grant select (id, bill_id, source, kitchen_status, created_at)
  on table public.orders to authenticated;

grant select (id, order_id, menu_item_id, variant_id, item_name, variant_name, quantity,
              dining, note, status, cancelled_at, cancelled_after_cooking)
  on table public.order_items to authenticated;

grant select (id, table_id, status, opened_at, closed_at)
  on table public.bills to authenticated;

-- ---------------------------------------------------------------------------
-- B. staff_set_kitchen_status
-- ---------------------------------------------------------------------------
revoke execute on function public.staff_set_kitchen_status(bigint, text) from authenticated;
