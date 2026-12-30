-- T7.7 (part 3, C14): after payment the customer's bill page links to the
-- receipt. Tested by supabase/tests/database/29_customer_receipt_link_test.sql
-- and tests/integration/customer-receipt-link.int.test.ts. Decided by the
-- project owner (6 Dec 2026, Q9ข, Q10ก).
--
-- customer_get_bill(p_token) answers one more top-level key:
--   {"bill": ..., "receipt": null | {"token": <32 hex>, "paid_at": <time>}}
-- receipt is not null only when all are true:
--   * the table token is good (resolve_table_token, errors unchanged)
--   * the table has no open bill
--   * the latest bill of the table (highest id) is paid and its payment is not
--     voided (that payment's receipt token)
--   * that token is younger than customer_receipt_window(), counted from
--     receipt_tokens.created_at
-- The window is short so that the next group at the table does not see the
-- last group's receipt. The /r/ link itself does not expire.
--
-- "bill" is built exactly as before. Still stable, writes nothing.
--
-- Deploy together with the web app: the page's parser requires "receipt".

create function public.customer_receipt_window()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '15 minutes'
$$;

comment on function public.customer_receipt_window() is
  'T7.7. How long after payment customer_get_bill gives the receipt link (owner, 6 Dec 2026). Change with one migration.';

-- Internal: only customer_get_bill (security definer, owner postgres) reads it.
revoke all on function public.customer_receipt_window() from public, anon, authenticated, service_role;

create or replace function public.customer_get_bill(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_table_id bigint;
  v_bill     record;
  v_rounds   jsonb;
  v_receipt  jsonb;
begin
  select r.table_id
    into v_table_id
  from public.resolve_table_token(p_token) as r;

  select b.id, b.opened_at
    into v_bill
  from public.bills as b
  where b.table_id = v_table_id
    and b.status = 'open';

  if not found then
    select jsonb_build_object('token', k.token, 'paid_at', p.received_at)
      into v_receipt
    from (
      select b.id, b.status
      from public.bills as b
      where b.table_id = v_table_id
      order by b.id desc
      limit 1
    ) as latest
    join public.payments as p on p.bill_id = latest.id and p.voided_at is null
    join public.receipt_tokens as k on k.payment_id = p.id
    where latest.status = 'paid'
      and k.created_at > now() - public.customer_receipt_window();

    return jsonb_build_object('bill', null, 'receipt', v_receipt);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'round',      x.n,
           'ordered_at', x.created_at,
           'items',      x.items) order by x.n), '[]'::jsonb)
    into v_rounds
  from (
    select o.created_at,
           row_number() over (order by o.created_at, o.id) as n,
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
                     'line_total',   p.line_total,
                     'cancelled',    oi.status = 'cancelled') order by oi.id), '[]'::jsonb)
            from public.order_items as oi
            join public.order_item_prices as p
              on p.order_item_id = oi.id
            where oi.order_id = o.id) as items
    from public.orders as o
    where o.bill_id = v_bill.id
  ) as x;

  return jsonb_build_object(
    'bill', jsonb_build_object(
      'opened_at', v_bill.opened_at,
      'rounds',    v_rounds,
      'total',     public.bill_total(v_bill.id)),
    'receipt', null);
end;
$$;

comment on function public.customer_get_bill(text) is
  'T5.6, T7.7. Customer (QR page): {bill, receipt} of the table of p_token, read only. bill: null or {opened_at, rounds: [{round, ordered_at, items: [{item_name, variant_name, options, quantity, dining, note, line_total, cancelled}]}], total} (total = bill_total). receipt: null, or {token, paid_at} while the table has no open bill and its latest bill was paid within customer_receipt_window(). No ids, no staff data.';
