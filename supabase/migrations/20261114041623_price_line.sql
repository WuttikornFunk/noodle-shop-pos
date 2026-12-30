-- T3.2: public.price_line, the ONE place that prices a single order line
-- and decides whether it can be ordered (SPEC 5).
-- Tested by supabase/tests/database/04_price_line_test.sql (T3.1); the
-- contract and the list of reason codes are in the header of that file.
--
--   unit_price = variant price + sum(option price_delta x pieces)   (SPEC 6)
--   line_total = unit_price x number of dishes
--
-- Rejections: raise exception whose message is exactly one reason code.
--   22023  the request is malformed (checked first, whatever the menu says)
--   P0001  the request is well-formed but the menu does not allow it
--
-- security invoker: menu rows are read with the CALLER's rights, so RLS
-- (menu_schema migration) applies. Customers (anon) cannot see unconfirmed
-- rows, so for them an unconfirmed item looks "not found" and an option of
-- an unconfirmed group looks "not on this item"; staff see every row and
-- get the *_needs_confirm codes. This is intended (T3.1 review).
--
-- Rule 6จ (no silent rounding): a JSON number is never cast straight to
-- integer, because '1.5'::jsonb::integer gives 2 without an error (checked
-- on the local PostgreSQL 17). Each JSON number is first read as numeric,
-- checked to be a whole number inside the integer / bigint range, and only
-- then converted. p_quantity is already an integer parameter, so a decimal
-- dish count never reaches this function (Postgres finds no function).

create function public.price_line(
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
  'The single price function (SPEC 5). unit_price = variant price + sum(option price_delta x pieces); line_total = unit_price x p_quantity. Rejects with an exact reason code (22023 malformed request, P0001 menu rule). Security invoker: menu RLS applies.';

-- Rule 6ค: explicit grants. Customers (anon) price their cart through this
-- function, staff (authenticated) too; the web page never computes prices.
revoke execute on function public.price_line(bigint, bigint, jsonb, integer) from public;
grant execute on function public.price_line(bigint, bigint, jsonb, integer) to anon, authenticated;
