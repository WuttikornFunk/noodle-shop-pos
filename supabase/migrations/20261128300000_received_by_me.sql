-- T7.5 fix (owner, 28 Nov 2026): the bill page must know whether the
-- CALLER received the live payment, so it shows the big change only to
-- the one who took the money. Names can repeat, so the screen cannot
-- compare names. Tested by supabase/tests/database/25_cash_payment_test.sql
-- (section E). Design: docs/design/waiter-ui.md 12.4-12.5.
--
-- waiter_get_bill: create or replace, copied from
-- 20261128200000_cash_payment.sql (its only definition); the only change
-- is one bill key:
--   received_by_me = (live payment).received_by = auth.uid()
--     true   the caller received the live payment
--     false  another staff member did
--     null   no live payment (open, cancelled, every payment voided)
-- Computed here; no uuid leaves the database. The payment rows keep their
-- shape; waiter_get_table is not changed. create or replace keeps the
-- owner and the grant (execute for authenticated only).

create or replace function public.waiter_get_bill(p_bill_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_bill     record;
  v_table    record;
  v_rounds   jsonb;
  v_payments jsonb;
  v_me       boolean;
  v_today    date := (now() at time zone 'Asia/Bangkok')::date;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- Scope (Q4ก): open, or opened / closed today in Asia/Bangkok. Anything
  -- else is answered exactly as an unknown id.
  select b.id, b.table_id, b.status, b.opened_at, b.closed_at, b.customer_label
    into v_bill
  from public.bills as b
  where b.id = p_bill_id
    and (b.status = 'open'
         or (b.opened_at at time zone 'Asia/Bangkok')::date = v_today
         or (b.closed_at at time zone 'Asia/Bangkok')::date = v_today);

  if not found then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;

  select t.id, t.name, t.kind
    into v_table
  from public.tables as t
  where t.id = v_bill.table_id;

  -- rounds and payments: as waiter_get_table (20261128100000_bill_page.sql).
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

  -- T7.5 fix: did the caller receive the live payment? null when there is
  -- none (open, cancelled, every payment voided). No uuid leaves here.
  select p.received_by = auth.uid()
    into v_me
  from public.payments as p
  where p.bill_id = v_bill.id
    and p.voided_at is null;

  return jsonb_build_object(
    'server_now', now(),
    'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
    'bill',       jsonb_build_object(
                    'bill_id',   v_bill.id,
                    'status',    v_bill.status,
                    'customer_label',
                      case when v_table.kind = 'takeaway' then v_bill.customer_label end,
                    'opened_at', v_bill.opened_at,
                    'closed_at', v_bill.closed_at,
                    'total',     public.bill_total(v_bill.id),
                    'rounds',    v_rounds,
                    'payments',  v_payments,
                    'received_by_me', v_me));
end;
$$;

comment on function public.waiter_get_bill(bigint) is
  'T7.5. Bill page (waiter / manager): {server_now, table: {table_id, name, kind}, bill: {bill_id, status, customer_label, opened_at, closed_at, total, rounds, payments, received_by_me}}, rounds / payments as waiter_get_table (a live payment has voided null). received_by_me: the caller received the live payment (true / false), null without one. Scope: open, or opened / closed today (Asia/Bangkok); else bill_not_found, as an unknown id. No staff uuids, no payment ids, no status_events. Read only.';
