-- T5.6: the customer reads the open bill of their own table (read only).
-- Tested by supabase/tests/database/17_customer_get_bill_test.sql and
-- tests/integration/customer-get-bill.int.test.ts.
--
-- Decided by the project owner (17 Nov 2026): every dish of the bill is
-- shown, grouped by round of ordering, with the total; a cancelled dish is
-- still listed (cancelled = true) and not in the total.
--
-- Nothing existing is changed. Money is never computed here (D3): each
-- line_total is read from order_item_prices, the total is bill_total().
-- bill_total already leaves cancelled dishes out.
--
-- The answer carries no id of any kind and nothing about staff, cancel
-- reasons, kitchen state or payments:
--   {"bill": null}                                  no open bill
--   {"bill": {"opened_at", "total",
--             "rounds": [{"round", "ordered_at",
--                         "items": [{"item_name", "variant_name",
--                                    "options": ["name", "name × 2"],
--                                    "quantity", "dining", "note",
--                                    "line_total", "cancelled"}]}]}}
-- round = 1, 2, 3 ... in order of ordering (created_at, then id), staff
-- orders included. Options are the saved copies; a quantity is shown only
-- when more than 1 (as the cart shows it).
--
-- Reason codes: those of resolve_table_token, unchanged
--   22023 invalid_token_format, P0001 invalid_token.
--
-- Stable, writes nothing, takes no row lock.

create function public.customer_get_bill(p_token text)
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
    return jsonb_build_object('bill', null);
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

  return jsonb_build_object('bill', jsonb_build_object(
    'opened_at', v_bill.opened_at,
    'rounds',    v_rounds,
    'total',     public.bill_total(v_bill.id)));
end;
$$;

comment on function public.customer_get_bill(text) is
  'T5.6. Customer (QR page): the open bill of the table of p_token, read only: {bill: null} or {bill: {opened_at, rounds: [{round, ordered_at, items: [{item_name, variant_name, options, quantity, dining, note, line_total, cancelled}]}], total}}. total = bill_total (cancelled dishes not counted). No ids, no staff data.';

-- Execute (rule 6ค): anon (the customer) and authenticated only.
revoke all on function public.customer_get_bill(text) from public, anon, authenticated, service_role;
grant execute on function public.customer_get_bill(text) to anon, authenticated;
