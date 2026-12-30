-- Payment race: public.place_order locks the table's open bill (FOR UPDATE)
-- when it looks for it (step C1). Everything else is exactly as in
-- 20261114070100_place_order.sql (same body, same comment, same revoke);
-- that migration is not edited. Tested by
-- tests/integration/order-payment-race.int.test.ts (two real connections,
-- npm run test:integration).
--
-- The bug (found while reviewing T3.5-T3.6): place_order locked the
-- TABLE row, but read the open bill without locking it, while
-- record_payment locks the BILL row. They did not wait on the same lock
-- before deciding "the bill is open", so this could happen:
--   (1) record_payment locks the bill, total 145
--   (2) place_order locks the table (record_payment never does) and reads
--       the bill: still 'open'
--   (3) record_payment records 145, marks the bill 'paid', commits
--   (4) place_order adds a Thai tea (25) to the PAID bill, commits
--   -> the dish is served but never paid for.
-- The foreign key check of the orders insert does not stop this: it takes
-- FOR KEY SHARE on the bill, which conflicts only with FOR UPDATE
-- (PostgreSQL 17 manual 13.3.2, table 13.3), so in (4) it waits for
-- record_payment, but after the commit the bill row still exists with the
-- same key, the check passes, and the order goes into the paid bill
-- (observed in the red run of the test).
--
-- The fix: C1 selects the open bill FOR UPDATE. Facts from the PostgreSQL
-- 17 manual (checked 14 Nov 2026):
--   * SELECT FOR UPDATE on a row locked or updated by another transaction
--     "will wait for the first updating transaction to commit or roll
--     back"; then "the search condition of the command (the WHERE clause)
--     is re-evaluated to see if the updated version of the row still
--     matches" (13.2.1, Read Committed);
--   * FOR UPDATE blocks UPDATE, DELETE and SELECT FOR UPDATE / NO KEY
--     UPDATE / SHARE / KEY SHARE of the row until this transaction ends
--     (13.3.2).
-- So, in Read Committed (the default):
--   * payment first: place_order waits at C1; after the payment commits the
--     bill is 'paid', no longer matches status = 'open', so no row is
--     returned and C1 opens a NEW bill (C8), never the paid one;
--   * order first: record_payment waits at its step (2) until the order
--     commits; its bill_total (a later statement, fresh snapshot) then sees
--     the new dishes and it raises bill_total_changed.
-- In Repeatable Read / Serializable the waiting side gets 40001 instead
-- (13.3.2), which also never puts a dish into a paid bill.
-- Lock order is unchanged for place_order (table, then bill, then menu
-- rows); record_payment locks only the bill, so no lock-order deadlock
-- between the two.
--
-- Not here: record_payment and the other functions are unchanged. The
-- dish-cancelling function (T7.1) must lock the bill the same way.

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
    v_line := p_lines -> (v_n - 1);

    -- A2. Each line is an object whose item_id and variant_id are whole
    --     JSON numbers inside the bigint range (rule 6จ: never rounded).
    if jsonb_typeof(v_line) is distinct from 'object' then
      raise exception 'invalid_lines' using errcode = '22023';
    end if;
    foreach v_key in array array['item_id', 'variant_id']
    loop
      if jsonb_typeof(v_line -> v_key) is distinct from 'number' then
        raise exception 'invalid_lines' using errcode = '22023';
      end if;
      v_number := (v_line -> v_key)::numeric;
      if v_number <> trunc(v_number)
         or v_number < -9223372036854775808
         or v_number >  9223372036854775807 then
        raise exception 'invalid_lines' using errcode = '22023';
      end if;
    end loop;
    v_item_ids    := v_item_ids    || (v_line -> 'item_id')::numeric::bigint;
    v_variant_ids := v_variant_ids || (v_line -> 'variant_id')::numeric::bigint;

    -- A3. quantity is a whole JSON number (rule 6จ: 1.5 or "2" rejected,
    --     never rounded). Its RANGE (>= 1, <= 50) is price_line's rule, so
    --     it is not repeated here: a value outside the integer range is
    --     clamped to the integer range (keeping its sign) and price_line
    --     then rejects it with invalid_quantity / quantity_over_max.
    if jsonb_typeof(v_line -> 'quantity') is distinct from 'number' then
      raise exception 'invalid_quantity' using errcode = '22023';
    end if;
    v_number := (v_line -> 'quantity')::numeric;
    if v_number <> trunc(v_number) then
      raise exception 'invalid_quantity' using errcode = '22023';
    end if;
    v_quantities := v_quantities
      || greatest(least(v_number, 2147483647), -2147483648)::integer;

    -- A4. dining: missing or JSON null = 'dine_in' (SPEC 4.1 default);
    --     otherwise the string 'dine_in' or 'takeaway'.
    if coalesce(v_line -> 'dining', 'null'::jsonb) = 'null'::jsonb then
      v_dinings := v_dinings || 'dine_in'::text;
    elsif jsonb_typeof(v_line -> 'dining') = 'string'
          and (v_line ->> 'dining') in ('dine_in', 'takeaway') then
      v_dinings := v_dinings || (v_line ->> 'dining');
    else
      raise exception 'invalid_dining' using errcode = '22023';
    end if;

    -- A5. note: missing or JSON null = no note; otherwise a string that is
    --     not blank and at most 100 characters (owner's choice 2ข; same
    --     rule as the order_items.note check, reported with our own code).
    if coalesce(v_line -> 'note', 'null'::jsonb) = 'null'::jsonb then
      v_notes := v_notes || null::text;
    else
      if jsonb_typeof(v_line -> 'note') is distinct from 'string' then
        raise exception 'invalid_note' using errcode = '22023';
      end if;
      v_note := v_line ->> 'note';
      if v_note !~ '[^[:space:]]' or char_length(v_note) > 100 then
        raise exception 'invalid_note' using errcode = '22023';
      end if;
      v_notes := v_notes || v_note;
    end if;
    -- "options" is checked by price_line (same format), not here.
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
