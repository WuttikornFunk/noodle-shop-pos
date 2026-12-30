-- T3.4 (part A): at most 50 dishes per order line in public.price_line
-- (owner's choice ข, before T3.3). Tested by
-- supabase/tests/database/07_place_order_bill_total_test.sql; the existing
-- 04_price_line_test.sql still passes unchanged.
--
-- Why: a very large dish count made line_total overflow integer and fail
-- with the generic SQLSTATE 22003 instead of a reason code (T5.4).
-- 50 also keeps any line total far inside the integer range.
--
-- New reason code: quantity_over_max (SQLSTATE 22023), checked in Part A
-- right after invalid_quantity, so it is a request-format error that is
-- reported before any menu rule.
--
-- The body below is the T3.2 function (20261114041623_price_line.sql)
-- unchanged except for step A1b. CREATE OR REPLACE keeps the function's
-- owner and grants; they are restated at the end anyway.

create or replace function public.price_line(
  p_item_id    bigint,
  p_variant_id bigint,
  p_options    jsonb,
  p_quantity   integer
)
returns table (unit_price integer, line_total integer)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_element     jsonb;
  v_number      numeric;
  v_option_ids  bigint[]  := '{}';  -- option ids, in the order given
  v_pieces      integer[] := '{}';  -- pieces of each option, same order
  v_item        record;
  v_variant     record;
  v_option      record;
  v_group       record;
  v_unit_price  integer;
begin
  -- =========================================================================
  -- Part A: is the request well-formed? (SQLSTATE 22023)
  -- =========================================================================

  -- A1. Number of dishes must be 1 or more.
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'invalid_quantity' using errcode = '22023';
  end if;

  -- A1b. At most 50 dishes per line (owner's choice ข, T3.3). Also keeps
  --      line_total inside the integer range.
  if p_quantity > 50 then
    raise exception 'quantity_over_max' using errcode = '22023';
  end if;

  -- A2. p_options must be a JSON array ('[]' = no options).
  if jsonb_typeof(p_options) is distinct from 'array' then
    raise exception 'invalid_options' using errcode = '22023';
  end if;

  -- A3. Each element must be {"option_id": <whole number>,
  --     "quantity": <whole number >= 1>}. Check first, convert after.
  for v_element in select e.value from jsonb_array_elements(p_options) as e
  loop
    -- A3a. The element is an object with a numeric option_id.
    if jsonb_typeof(v_element) is distinct from 'object'
       or jsonb_typeof(v_element -> 'option_id') is distinct from 'number' then
      raise exception 'invalid_options' using errcode = '22023';
    end if;

    -- A3b. option_id is a whole number that fits in bigint.
    v_number := (v_element -> 'option_id')::numeric;
    if v_number <> trunc(v_number)
       or v_number < -9223372036854775808
       or v_number >  9223372036854775807 then
      raise exception 'invalid_options' using errcode = '22023';
    end if;
    v_option_ids := v_option_ids || v_number::bigint;

    -- A3c. quantity is a JSON number (not a string such as "2") ...
    if jsonb_typeof(v_element -> 'quantity') is distinct from 'number' then
      raise exception 'invalid_option_quantity' using errcode = '22023';
    end if;

    -- A3d. ... that is a whole number (1.5 is rejected, never rounded),
    --      at least 1, and inside the integer range.
    v_number := (v_element -> 'quantity')::numeric;
    if v_number <> trunc(v_number)
       or v_number < 1
       or v_number > 2147483647 then
      raise exception 'invalid_option_quantity' using errcode = '22023';
    end if;
    v_pieces := v_pieces || v_number::integer;
  end loop;

  -- A4. The same option may appear only once (pieces go in "quantity").
  if (select count(distinct x) from unnest(v_option_ids) as x)
     < cardinality(v_option_ids) then
    raise exception 'duplicate_option' using errcode = '22023';
  end if;

  -- =========================================================================
  -- Part B: does the menu allow it? (SQLSTATE P0001)
  -- Every select below is filtered by the caller's RLS policies.
  -- =========================================================================

  -- B1. The item exists (and the caller may see it), is confirmed, is on sale.
  select i.needs_confirm, i.is_available
    into v_item
  from public.menu_items as i
  where i.id = p_item_id;

  if not found then
    raise exception 'item_not_found' using errcode = 'P0001';
  end if;
  if v_item.needs_confirm then
    raise exception 'item_needs_confirm' using errcode = 'P0001';
  end if;
  if not v_item.is_available then
    raise exception 'item_unavailable' using errcode = 'P0001';
  end if;

  -- B2. The variant belongs to THIS item (no row = not sold that way),
  --     is confirmed, is on sale.
  select v.price, v.needs_confirm, v.is_available
    into v_variant
  from public.menu_variants as v
  where v.id = p_variant_id
    and v.item_id = p_item_id;

  if not found then
    raise exception 'variant_not_sold' using errcode = 'P0001';
  end if;
  if v_variant.needs_confirm then
    raise exception 'variant_needs_confirm' using errcode = 'P0001';
  end if;
  if not v_variant.is_available then
    raise exception 'variant_unavailable' using errcode = 'P0001';
  end if;

  -- B3. Each chosen option belongs to a group linked to this item, its group
  --     and itself are confirmed, it is on sale, and pieces <= max_quantity.
  for i in 1 .. cardinality(v_option_ids)
  loop
    select o.needs_confirm, o.is_available, o.max_quantity,
           g.needs_confirm as group_needs_confirm
      into v_option
    from public.options as o
    join public.option_groups as g
      on g.id = o.group_id
    join public.menu_item_option_groups as l
      on l.group_id = o.group_id
     and l.item_id = p_item_id
    where o.id = v_option_ids[i];

    if not found then
      raise exception 'option_not_on_item' using errcode = 'P0001';
    end if;
    if v_option.group_needs_confirm then
      raise exception 'group_needs_confirm' using errcode = 'P0001';
    end if;
    if v_option.needs_confirm then
      raise exception 'option_needs_confirm' using errcode = 'P0001';
    end if;
    if not v_option.is_available then
      raise exception 'option_unavailable' using errcode = 'P0001';
    end if;
    if v_pieces[i] > v_option.max_quantity then
      raise exception 'option_quantity_over_max' using errcode = 'P0001';
    end if;
  end loop;

  -- B4. For every group linked to this item: the number of DIFFERENT
  --     options picked from it is between min_select and max_select
  --     (e.g. noodle soup: exactly 1 noodle).
  for v_group in
    select g.min_select,
           g.max_select,
           (select count(*)
            from public.options as o
            where o.group_id = g.id
              and o.id = any (v_option_ids)) as picked
    from public.menu_item_option_groups as l
    join public.option_groups as g
      on g.id = l.group_id
    where l.item_id = p_item_id
    order by l.sort_order, g.id
  loop
    if v_group.picked < v_group.min_select then
      raise exception 'group_below_min' using errcode = 'P0001';
    end if;
    if v_group.picked > v_group.max_select then
      raise exception 'group_above_max' using errcode = 'P0001';
    end if;
  end loop;

  -- =========================================================================
  -- Part C: the price (SPEC 6)
  -- =========================================================================

  -- C1. One dish = variant price + sum(option price_delta x pieces).
  --     '[]' adds nothing (coalesce to 0).
  v_unit_price := v_variant.price
    + coalesce((
        select sum(o.price_delta * c.pieces)
        from unnest(v_option_ids, v_pieces) as c(option_id, pieces)
        join public.options as o
          on o.id = c.option_id
      ), 0);

  -- C2. Line total = one dish x number of dishes.
  unit_price := v_unit_price;
  line_total := v_unit_price * p_quantity;
  return next;
end;
$$;

comment on function public.price_line(bigint, bigint, jsonb, integer) is
  'The single price function (SPEC 5). unit_price = variant price + sum(option price_delta x pieces); line_total = unit_price x p_quantity; p_quantity 1..50. Rejects with an exact reason code (22023 malformed request, P0001 menu rule). Security invoker: menu RLS applies.';

revoke execute on function public.price_line(bigint, bigint, jsonb, integer) from public;
grant execute on function public.price_line(bigint, bigint, jsonb, integer) to anon, authenticated;
