-- T3.4 (part C): public.bill_total, the total of one bill.
-- Tested by supabase/tests/database/07_place_order_bill_total_test.sql.
--
--   total = sum of order_item_prices.line_total of the bill's dishes whose
--           order_items.status = 'active' (cancelled dishes do not count)
--
-- It only ADDS the price copies made at sale time (SPEC 5). It never reads
-- menu prices and never prices anything itself: pricing happens only in
-- public.price_line (SPEC 5). So editing the menu never changes an
-- existing bill's total.
--
-- Empty bill = 0. Unknown (or null) bill -> P0001 bill_not_found.
-- sum() of integers is bigint; returning it as integer raises 22003
-- (out of range) instead of wrapping, should a bill ever exceed it.
--
-- Stable: it only reads. Internal: security invoker, no execute for
-- anon / authenticated; customer and staff screens get it through later
-- wrappers (T5.6, T7.4) that check who is asking.

create function public.bill_total(p_bill_id bigint)
returns integer
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_total bigint;
begin
  if not exists (select 1 from public.bills as b where b.id = p_bill_id) then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;

  select coalesce(sum(p.line_total), 0)
    into v_total
  from public.orders as o
  join public.order_items as i
    on i.order_id = o.id
  join public.order_item_prices as p
    on p.order_item_id = i.id
  where o.bill_id = p_bill_id
    and i.status = 'active';

  return v_total;
end;
$$;

comment on function public.bill_total(bigint) is
  'Internal (T3.4). Sum of the copied line totals of the bill''s active dishes. Reads copies only, never the menu. Empty bill = 0; unknown bill -> bill_not_found.';

revoke execute on function public.bill_total(bigint) from public, anon, authenticated;
