-- T5.3a: public.price_cart, price a whole customer cart (database only).
-- Tested by supabase/tests/database/13_price_cart_test.sql; the contract is
-- in the header of that file.
--
-- Why (decided 15 Nov 2026): rule D3, the web page never computes money,
-- not even the sum of several dishes. The cart needs each dish's price,
-- the cart total, and which dish cannot be ordered and why; place_order
-- stops at the first bad line and does not say which one.
--
-- Three parts (owner's choice 1, 15 Nov 2026):
--
-- 1. public.order_line_check(p_line jsonb): the per-line checks of
--    place_order Part A (A2-A5: line format, quantity, dining, note), moved
--    into one function so the rules live in ONE place. Same rules, same
--    reason codes, same SQLSTATE (22023) and the same order of checks as
--    the code it replaces (20261114074118_place_order_lock_bill.sql, lines
--    101-167). Reads no table (immutable).
--
-- 2. public.place_order, re-created from its latest definition
--    (20261114074118_place_order_lock_bill.sql, checked against
--    pg_get_functiondef in the database before this was written). ONLY the
--    Part A loop changes: it calls order_line_check instead of the inline
--    checks. Everything else, including the bill FOR UPDATE,
--    the declare block (v_line, v_key, v_number and v_note are now unused
--    but kept so the rest stays character for character), the comment and
--    the revoke, is unchanged. Every line is still checked before anything
--    is locked or written. The old migrations are not edited.
--
-- 3. public.price_cart(p_lines jsonb) returns jsonb. No price rule of its
--    own: each line goes through order_line_check, then price_line (the
--    single price function, SPEC 5). A line that fails with one of our
--    reason codes (SQLSTATE 22023 or P0001) gets that code as its reason
--    and the next line is still priced; any other error (XX000, 42501,
--    22003...) fails the whole request.
--    Reason codes of the whole request (22023):
--      invalid_lines   p_lines is not a JSON array, or has more than 50
--                      lines. place_order has no line cap; 50 is the
--                      value proposed here, to be decided in T5.4.
--      total_over_max  the sum of the ok lines does not fit in integer
--                      (instead of a raw 22003).
--    Security invoker (menu RLS applies, like price_line: a customer does
--    not see unconfirmed rows), stable, writes nothing.

-- ===========================================================================
-- 1. public.order_line_check
-- ===========================================================================
create function public.order_line_check(p_line jsonb)
returns table (
  item_id    bigint,
  variant_id bigint,
  quantity   integer,
  dining     text,
  note       text
)
language plpgsql
immutable
security invoker
set search_path = ''
as $$
declare
  v_key    text;
  v_number numeric;
  v_note   text;
begin
  -- A2. The line is an object whose item_id and variant_id are whole
  --     JSON numbers inside the bigint range (rule 6จ: never rounded).
  if jsonb_typeof(p_line) is distinct from 'object' then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;
  foreach v_key in array array['item_id', 'variant_id']
  loop
    if jsonb_typeof(p_line -> v_key) is distinct from 'number' then
      raise exception 'invalid_lines' using errcode = '22023';
    end if;
    v_number := (p_line -> v_key)::numeric;
    if v_number <> trunc(v_number)
       or v_number < -9223372036854775808
       or v_number >  9223372036854775807 then
      raise exception 'invalid_lines' using errcode = '22023';
    end if;
  end loop;
  item_id    := (p_line -> 'item_id')::numeric::bigint;
  variant_id := (p_line -> 'variant_id')::numeric::bigint;

  -- A3. quantity is a whole JSON number (rule 6จ: 1.5 or "2" rejected,
  --     never rounded). Its RANGE (>= 1, <= 50) is price_line's rule, so
  --     it is not repeated here: a value outside the integer range is
  --     clamped to the integer range (keeping its sign) and price_line
  --     then rejects it with invalid_quantity / quantity_over_max.
  if jsonb_typeof(p_line -> 'quantity') is distinct from 'number' then
    raise exception 'invalid_quantity' using errcode = '22023';
  end if;
  v_number := (p_line -> 'quantity')::numeric;
  if v_number <> trunc(v_number) then
    raise exception 'invalid_quantity' using errcode = '22023';
  end if;
  quantity := greatest(least(v_number, 2147483647), -2147483648)::integer;

  -- A4. dining: missing or JSON null = 'dine_in' (SPEC 4.1 default);
  --     otherwise the string 'dine_in' or 'takeaway'.
  if coalesce(p_line -> 'dining', 'null'::jsonb) = 'null'::jsonb then
    dining := 'dine_in';
  elsif jsonb_typeof(p_line -> 'dining') = 'string'
        and (p_line ->> 'dining') in ('dine_in', 'takeaway') then
    dining := p_line ->> 'dining';
  else
    raise exception 'invalid_dining' using errcode = '22023';
  end if;

  -- A5. note: missing or JSON null = no note; otherwise a string that is
  --     not blank and at most 100 characters (owner's choice 2ข; same
  --     rule as the order_items.note check, reported with our own code).
  if coalesce(p_line -> 'note', 'null'::jsonb) = 'null'::jsonb then
    note := null;
  else
    if jsonb_typeof(p_line -> 'note') is distinct from 'string' then
      raise exception 'invalid_note' using errcode = '22023';
    end if;
    v_note := p_line ->> 'note';
    if v_note !~ '[^[:space:]]' or char_length(v_note) > 100 then
      raise exception 'invalid_note' using errcode = '22023';
    end if;
    note := v_note;
  end if;
  -- "options" is checked by price_line (same format), not here.

  return next;
end;
$$;

comment on function public.order_line_check(jsonb) is
  'Checks the format of ONE order line (item_id, variant_id, quantity, dining, note; place_order Part A2-A5) and returns it parsed. Raises 22023 invalid_lines / invalid_quantity / invalid_dining / invalid_note. Reads no table. Shared by place_order and price_cart (T5.3a).';

-- Why anon and authenticated may execute it (rule 6ค, explicit grant):
-- price_cart is security invoker, so the customer (anon) or the staff
-- member (authenticated) calling price_cart is also the one calling this
-- function. It reads no table and writes nothing, and only checks the JSON
-- it is given, so it exposes nothing. PUBLIC gets nothing.
revoke execute on function public.order_line_check(jsonb) from public;
grant execute on function public.order_line_check(jsonb) to anon, authenticated;

-- ===========================================================================
-- 2. public.place_order (only the Part A loop changes, see the header)
-- ===========================================================================
create or replace function public.place_order(
  p_table_id      bigint,
  p_lines         jsonb,
  p_staff_user_id uuid default null
)
returns table (bill_id bigint, order_id bigint)
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_line          jsonb;
  v_key           text;
  v_number        numeric;
  v_line_count    integer;
  v_n             integer;
  -- parsed per line, same order as p_lines
  v_item_ids      bigint[]  := '{}';
  v_variant_ids   bigint[]  := '{}';
  v_quantities    integer[] := '{}';
  v_dinings       text[]    := '{}';
  v_notes         text[]    := '{}';
  v_note          text;
  v_staff_name    text;
  v_table_active  boolean;
  v_bill_id       bigint;
  v_order_id      bigint;
  v_order_item_id bigint;
  v_options       jsonb;
  v_variant       record;
  v_variant_found boolean;
  v_locked        jsonb;   -- locked option rows of this line
  v_chosen        jsonb;   -- chosen options with copied names / prices
  v_price         record;
begin
  -- =========================================================================
  -- Part A: is the request well-formed? (SQLSTATE 22023)
  -- Everything is checked before anything is locked or written.
  -- =========================================================================

  -- A1. p_lines is a non-empty JSON array.
  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;
  v_line_count := jsonb_array_length(p_lines);
  if v_line_count = 0 then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;

  for v_n in 1 .. v_line_count
  loop
    -- A2-A5. Line format, quantity, dining and note are checked by the
    --        shared public.order_line_check (T5.3a): the same rules, reason
    --        codes and order of checks that were written out here before,
    --        also used by public.price_cart. It raises on the first bad
    --        line, before anything is locked or written.
    --        "options" is checked by price_line (same format), not here.
    select v_item_ids    || c.item_id,
           v_variant_ids || c.variant_id,
           v_quantities  || c.quantity,
           v_dinings     || c.dining,
           v_notes       || c.note
      into v_item_ids, v_variant_ids, v_quantities, v_dinings, v_notes
    from public.order_line_check(p_lines -> (v_n - 1)) as c;
  end loop;

  -- =========================================================================
  -- Part B: who and where (SQLSTATE P0001)
  -- =========================================================================

  -- B1. Staff order: an active waiter or manager (3ก: the kitchen does not
  --     take orders). The name is copied as it is now.
  if p_staff_user_id is not null then
    select s.display_name
      into v_staff_name
    from public.staff as s
    where s.user_id = p_staff_user_id
      and s.active
      and s.role in ('waiter', 'manager');

    if not found then
      raise exception 'staff_not_allowed' using errcode = 'P0001';
    end if;
  end if;

  -- B2. Lock the table row, so orders for the same table run one at a
  --     time and cannot open two bills. It must exist and be switched on
  --     (T4.1: the tables table does not enforce is_active itself).
  select t.is_active
    into v_table_active
  from public.tables as t
  where t.id = p_table_id
  for update;

  if not found then
    raise exception 'table_not_found' using errcode = 'P0001';
  end if;
  if not v_table_active then
    raise exception 'table_inactive' using errcode = 'P0001';
  end if;

  -- =========================================================================
  -- Part C: the bill (C8) and the order
  -- =========================================================================

  -- C1. Use the table's open bill, or open one and log it (C3).
  --     The open bill row is locked FOR UPDATE (the payment race), the same lock
  --     record_payment takes on the bill, so the two run one after the
  --     other on the same bill (see the header of this migration).
  select b.id
    into v_bill_id
  from public.bills as b
  where b.table_id = p_table_id
    and b.status = 'open'
  for update;

  if v_bill_id is null then
    insert into public.bills (table_id, status)
    values (p_table_id, 'open')
    returning id into v_bill_id;

    insert into public.status_events
      (entity_type, entity_id, from_status, to_status, actor_id, actor_name)
    values
      ('bill', v_bill_id, null, 'open', p_staff_user_id, v_staff_name);
  end if;

  -- C2. One order = one press of "send".
  insert into public.orders (bill_id, source, created_by, created_by_name)
  values (v_bill_id,
          case when p_staff_user_id is null then 'customer' else 'staff' end,
          p_staff_user_id,
          v_staff_name)
  returning id into v_order_id;

  -- =========================================================================
  -- Part D: each line. Lock, price with price_line, copy.
  -- =========================================================================
  for v_n in 1 .. v_line_count
  loop
    v_options := p_lines -> (v_n - 1) -> 'options';

    -- D1. Lock the variant row and its item row (FOR SHARE) and read the
    --     names and the variant price to copy. No row is not an error
    --     here: price_line reports the right reason code in D3.
    select mi.name as item_name, v.name as variant_name, v.price
      into v_variant
    from public.menu_variants as v
    join public.menu_items as mi
      on mi.id = v.item_id
    where v.id = v_variant_ids[v_n]
      and v.item_id = v_item_ids[v_n]
    for share;
    v_variant_found := found;

    -- D2. Lock the chosen option rows and their group rows (FOR SHARE) and
    --     read the names and option prices to copy. Option ids are matched
    --     as JSON values, so a malformed "options" locks nothing and is
    --     left to price_line.
    select coalesce(jsonb_agg(to_jsonb(s) order by s.id), '[]'::jsonb)
      into v_locked
    from (
      select o.id, o.name, g.name as group_name, o.price_delta
      from public.options as o
      join public.option_groups as g
        on g.id = o.group_id
      where exists (
        select 1
        from jsonb_array_elements(case when jsonb_typeof(v_options) = 'array'
                                       then v_options else '[]'::jsonb end) as e
        where e.value -> 'option_id' = to_jsonb(o.id)
      )
      order by o.id
      for share
    ) as s;

    -- D3. The single price function checks the line and prices it
    --     (raises with its own reason code if the line cannot be ordered).
    --     Runs in a new statement, after the locks above are held.
    select pl.unit_price, pl.line_total
      into v_price
    from public.price_line(v_item_ids[v_n], v_variant_ids[v_n],
                           v_options, v_quantities[v_n]) as pl;

    -- D4. price_line accepted the line, so every row it used is among the
    --     locked rows. Guard against that ever being false rather than
    --     storing a price without its detail.
    if not v_variant_found
       or jsonb_array_length(v_locked) <> jsonb_array_length(v_options) then
      raise exception 'price_copy_mismatch' using errcode = 'XX000';
    end if;

    -- D5. Chosen options, in the order sent, with copied names / prices.
    select coalesce(jsonb_agg(jsonb_build_object(
             'option_id',   l.value -> 'id',
             'group_name',  l.value -> 'group_name',
             'name',        l.value -> 'name',
             'price_delta', l.value -> 'price_delta',
             'quantity',    (e.value -> 'quantity')::numeric::integer)
           order by e.n), '[]'::jsonb)
      into v_chosen
    from jsonb_array_elements(v_options) with ordinality as e(value, n)
    join jsonb_array_elements(v_locked) as l(value)
      on l.value -> 'id' = e.value -> 'option_id';

    -- D6. The dish (no money) ...
    insert into public.order_items
      (order_id, menu_item_id, variant_id, item_name, variant_name,
       quantity, dining, note)
    values
      (v_order_id, v_item_ids[v_n], v_variant_ids[v_n],
       v_variant.item_name, v_variant.variant_name,
       v_quantities[v_n], v_dinings[v_n], v_notes[v_n])
    returning id into v_order_item_id;

    -- D7. ... its options (no money) ...
    insert into public.order_item_options
      (order_item_id, option_id, group_name, option_name, quantity)
    select v_order_item_id,
           (c.value ->> 'option_id')::bigint,
           c.value ->> 'group_name',
           c.value ->> 'name',
           (c.value ->> 'quantity')::integer
    from jsonb_array_elements(v_chosen) as c(value);

    -- D8. ... and its money: unit_price / line_total exactly as price_line
    --     returned them, price_detail copied from the locked rows.
    insert into public.order_item_prices
      (order_item_id, quantity, unit_price, line_total, price_detail)
    values
      (v_order_item_id, v_quantities[v_n], v_price.unit_price, v_price.line_total,
       jsonb_build_object(
         'variant', jsonb_build_object('name',  v_variant.variant_name,
                                       'price', v_variant.price),
         'options', (select coalesce(jsonb_agg(c.value - 'option_id'), '[]'::jsonb)
                     from jsonb_array_elements(v_chosen) as c(value))));
  end loop;

  bill_id  := v_bill_id;
  order_id := v_order_id;
  return next;
end;
$$;

comment on function public.place_order(bigint, jsonb, uuid) is
  'Internal (T3.4). Puts one order into the table''s open bill (opens one if none, C8). Lines are checked and priced only by price_line; names and prices are copied (SPEC 5). All or nothing. Called by wrappers that check the caller (T5.4, T7.2).';

-- Internal: nobody but the owner (and service_role via the owner's
-- defaults) may call it directly. The staff_roles migration already removed
-- the default grants; restated here explicitly (rule 6ค).
revoke execute on function public.place_order(bigint, jsonb, uuid) from public, anon, authenticated;

-- ===========================================================================
-- 3. public.price_cart
-- ===========================================================================
create function public.price_cart(p_lines jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_line_count integer;
  v_n          integer;
  v_line       jsonb;
  v_check      record;
  v_price      record;
  v_lines      jsonb   := '[]'::jsonb;
  v_total      bigint  := 0;   -- bigint: 50 lines x integer always fit
  v_all_ok     boolean := true;
begin
  -- A. The whole request (SQLSTATE 22023): a JSON array of at most 50
  --    lines. An empty array is a valid (empty) cart.
  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;
  v_line_count := jsonb_array_length(p_lines);
  if v_line_count > 50 then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;

  -- B. Each line, in the order sent (index from 0). Only our reason codes
  --    (22023 request format, P0001 menu rule) are turned into a reason;
  --    any other error leaves this block and fails the whole request.
  for v_n in 0 .. v_line_count - 1
  loop
    v_line := p_lines -> v_n;
    begin
      -- B1. The same line checks as place_order.
      select c.item_id, c.variant_id, c.quantity
        into v_check
      from public.order_line_check(v_line) as c;

      -- B2. The single price function (SPEC 5), with the same
      --     arguments place_order gives it.
      select pl.unit_price, pl.line_total
        into v_price
      from public.price_line(v_check.item_id, v_check.variant_id,
                             v_line -> 'options', v_check.quantity) as pl;

      v_lines := v_lines || jsonb_build_array(jsonb_build_object(
        'index', v_n, 'ok', true,
        'unit_price', v_price.unit_price, 'line_total', v_price.line_total,
        'reason', null));
      v_total := v_total + v_price.line_total;
    exception
      when sqlstate '22023' or sqlstate 'P0001' then
        v_lines := v_lines || jsonb_build_array(jsonb_build_object(
          'index', v_n, 'ok', false,
          'unit_price', null, 'line_total', null,
          'reason', sqlerrm));
        v_all_ok := false;
    end;
  end loop;

  -- C. The total must fit in integer like every other amount of money.
  if v_total > 2147483647 then
    raise exception 'total_over_max' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'lines',      v_lines,
    'total',      v_total,
    'can_submit', v_line_count > 0 and v_all_ok);
end;
$$;

comment on function public.price_cart(jsonb) is
  'Prices a cart (T5.3a, rule D3). Same line format as place_order; each line checked by order_line_check and priced by price_line only. Returns {lines: [{index, ok, unit_price, line_total, reason}], total (ok lines), can_submit}. 22023 invalid_lines (not an array, > 50 lines), 22023 total_over_max. Security invoker (menu RLS applies), writes nothing.';

revoke execute on function public.price_cart(jsonb) from public;
grant execute on function public.price_cart(jsonb) to anon, authenticated;
