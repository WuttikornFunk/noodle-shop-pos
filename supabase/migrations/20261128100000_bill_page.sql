-- T7.4 (part 1): the bill page's data. Tested by
-- supabase/tests/database/24_bill_page_test.sql and
-- tests/integration/bill-page.int.test.ts. Design: docs/design/waiter-ui.md
-- section 11 (project owner, 28 Nov 2026: Q1ก Q3ก, decisions ก / ข).
--
-- A  Table-level SELECT on public.payments and public.status_events is
--    revoked from authenticated. No column is granted back (unlike T4.4):
--    no screen reads these tables directly. Every staff role is the same
--    Postgres role, so the waiter and the manager are refused as well; they
--    read the payments of a bill through waiter_get_table only. Raw
--    status_events: nobody from a screen (the manager's page is phase 2).
--    anon has had no privilege on them since T4.3 (unchanged).
--    The RLS policies "waiter read: payments" / "waiter read: status_events"
--    stay (Q3ก): if SELECT were ever granted back by mistake, the kitchen
--    would still get 0 rows.
--
--    What still works (checked in T7.4 step 0: the revoke inside a
--    transaction, all 24 pgTAP files): every function and trigger that reads
--    or writes the two tables is security definer owned by postgres
--    (bills_guard, payments_guard, payments_fill_voided_by_name,
--    kitchen_get_done, the staff_* / manager_* / waiter_* wrappers) or an
--    internal security invoker function that authenticated cannot call and
--    that only runs inside those wrappers (record_payment, void_payment,
--    place_order, cancel_*, set_kitchen_status). Neither table is in the
--    Realtime publication.
--
-- B  waiter_get_table: copied from 20261127200000_takeaway.sql; the only
--    changes are two keys:
--      round.ordered_by_name = orders.created_by_name (the staff member's
--        name copied when they ordered; null for a customer round)
--      bill.payments = every payment of the open bill, by received_at then
--        id: {method, amount_due, cash_received, change_given,
--        received_by_name, received_at, voided: null | {reason, by_name, at}}
--        straight from the payments row (nothing computed). On an open bill
--        every payment is voided (bills_guard), i.e. a paid bill that a
--        manager voided back to open (C11). No payment id, no staff uuid.
--    No other function is changed (record_payment, void_payment, the
--    guards, kitchen_*, customer_*, waiter_get_tables).

-- ---------------------------------------------------------------------------
-- A. No direct read of payments / status_events
-- ---------------------------------------------------------------------------
revoke select on table public.payments, public.status_events from authenticated;

-- ---------------------------------------------------------------------------
-- B. waiter_get_table
-- ---------------------------------------------------------------------------
create or replace function public.waiter_get_table(p_table_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_table    record;
  v_bill     record;
  v_rounds   jsonb;
  v_payments jsonb;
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
           'ordered_by_name', x.created_by_name,
           'kitchen_status', x.kitchen_status,
           'items',          x.items) order by x.n), '[]'::jsonb)
    into v_rounds
  from (
    select o.id, o.created_at, o.source, o.created_by_name, o.kitchen_status,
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

  select coalesce(jsonb_agg(jsonb_build_object(
           'method',           p.method,
           'amount_due',       p.amount_due,
           'cash_received',    p.cash_received,
           'change_given',     p.change_given,
           'received_by_name', p.received_by_name,
           'received_at',      p.received_at,
           'voided',
             case when p.voided_at is not null then jsonb_build_object(
               'reason',  p.void_reason,
               'by_name', p.voided_by_name,
               'at',      p.voided_at)
             end) order by p.received_at, p.id), '[]'::jsonb)
    into v_payments
  from public.payments as p
  where p.bill_id = v_bill.id;

  return jsonb_build_object(
    'server_now', now(),
    'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
    'bill',       jsonb_build_object(
                    'bill_id',   v_bill.id,
                    'customer_label',
                      case when v_table.kind = 'takeaway' then v_bill.customer_label end,
                    'opened_at', v_bill.opened_at,
                    'total',     public.bill_total(v_bill.id),
                    'rounds',    v_rounds,
                    'payments',  v_payments));
end;
$$;

comment on function public.waiter_get_table(bigint) is
  'T7.1. Waiter table page (waiter / manager): {server_now, table: {table_id, name, kind}, bill: null | {bill_id, customer_label, opened_at, total, rounds: [{round, order_id, ordered_at, source, ordered_by_name, kitchen_status, items: [{order_item_id, item_name, variant_name, options, quantity, dining, note, line_total, cancelled: null | {reason, by_name, at, after_cooking}}]}], payments: [{method, amount_due, cash_received, change_given, received_by_name, received_at, voided: null | {reason, by_name, at}}]}}. total = bill_total. customer_label (T7.3): the takeaway customer''s name, null for dine-in. ordered_by_name (T7.4): the staff name copied at order time, null for a customer round. payments (T7.4): every payment of the open bill (all voided) by received_at, id, from the rows. table_not_found for an unknown id. No staff uuids, no payment ids, no status_events. Read only.';


-- create or replace keeps the owner and the grant (execute for authenticated only).
