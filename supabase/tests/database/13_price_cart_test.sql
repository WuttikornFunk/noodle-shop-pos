-- T5.3a: public.price_cart, price a whole cart (RED). Database only, no UI.
-- Run with: npm run test:db
--
-- Why (decided 15 Nov 2026): rule D3, the web page never computes money,
-- not even the sum of several dishes. The customer's cart needs each
-- dish's price, the cart total, and which dish cannot be ordered and why
-- (place_order stops at the first bad line and does not say which one).
-- price_cart has NO price rule of its own: every line is priced by
-- public.price_line only.
--
-- Contract under test:
--   public.price_cart(p_lines jsonb) returns jsonb
--   * p_lines: exactly the p_lines format of place_order
--       {"item_id", "variant_id", "options" (price_line format),
--        "quantity", "dining" ('dine_in' default | 'takeaway'),
--        "note" (optional)}
--     so T5.4 can send the same cart to place_order.
--   * whole request first (raises, SQLSTATE 22023):
--       invalid_lines    p_lines is not a JSON array (SQL null, JSON null,
--                        object...) or has more than 50 lines
--                        (place_order has no line cap; 50 is the proposed
--                        value, to be decided in T5.4)
--       total_over_max   the sum of the ok lines does not fit in integer
--                        (never a raw 22003)
--   * then line by line: the same per-line checks as place_order (line
--     format, quantity, dining, note), then price_line. A line that fails
--     with SQLSTATE 22023 or P0001 gets that reason code and the next line
--     is still priced; any other error (XX000, 42501, 22003...) is NOT
--     swallowed and fails the whole request.
--   * result:
--       {"lines": [{"index", "ok", "unit_price", "line_total", "reason"}...],
--        "total": <sum of line_total of the ok lines>,
--        "can_submit": <at least one line and every line ok>}
--     index counts from 0 in the order sent; ok lines have reason null,
--     failed lines have unit_price / line_total null.
--     [] -> {"lines": [], "total": 0, "can_submit": false}
--   * security invoker (menu RLS applies, like price_line), stable,
--     search_path = '', execute for anon and authenticated, not PUBLIC
--     (rule 6ค). Writes nothing.
--   * the per-line checks live in ONE function, public.order_line_check
--     (owner's choice 1, 15 Nov 2026), shared with place_order; tested
--     directly in section 8.
--
-- Money values are literals from SPEC.md section 6 (ฉบับยืนยันแล้ว 14 พ.ย.
-- 2026, prices of 15 พ.ย. 2026), with the source in a comment; never
-- computed here. Menu rows are looked up by name with helpers that raise
-- when the name is not found exactly once.
--
-- This file is expected to FAIL until the price_cart migration.
begin;
select plan(58);

-- ---------------------------------------------------------------------------
-- Row counts of the order tables before anything runs (writes nothing).
-- ---------------------------------------------------------------------------
create function pg_temp.order_counts() returns text
language sql as $$
  select format('orders=%s order_items=%s order_item_options=%s order_item_prices=%s bills=%s status_events=%s payments=%s',
    (select count(*) from public.orders),
    (select count(*) from public.order_items),
    (select count(*) from public.order_item_options),
    (select count(*) from public.order_item_prices),
    (select count(*) from public.bills),
    (select count(*) from public.status_events),
    (select count(*) from public.payments))
$$;
select set_config('t53a.counts_before', pg_temp.order_counts(), true);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
-- A waiter (T1.3).
insert into auth.users (id, email) values
  ('53a53a53-0000-0000-0000-000000000001', 't53a-waiter@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('53a53a53-0000-0000-0000-000000000001', 'waiter', 'T53a Waiter', true);

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp). Look-ups raise when the name is not found exactly once,
-- so a typo can never make a rejection test pass.
-- ---------------------------------------------------------------------------
create function pg_temp.item_id(p_item text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.menu_items where name = p_item;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: item % not found exactly once', p_item;
end $$;

create function pg_temp.variant_id(p_item text, p_variant text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select v2.id into strict v
  from public.menu_variants v2
  join public.menu_items i on i.id = v2.item_id
  where i.name = p_item and v2.name = p_variant;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: variant % / % not found exactly once', p_item, p_variant;
end $$;

create function pg_temp.option_id(p_group text, p_option text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select o.id into strict v
  from public.options o
  join public.option_groups g on g.id = o.group_id
  where g.name = p_group and o.name = p_option;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: option % / % not found exactly once', p_group, p_option;
end $$;

create function pg_temp.opt(p_group text, p_option text, p_quantity jsonb) returns jsonb
language sql as $$
  select jsonb_build_object('option_id', pg_temp.option_id(p_group, p_option),
                            'quantity', p_quantity)
$$;

-- One cart line in place_order's format; p_extra adds / overrides keys
-- (dining, note, or a broken value).
create function pg_temp.line(p_item text, p_variant text, p_options jsonb,
                             p_quantity jsonb, p_extra jsonb default '{}')
returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity) || p_extra
$$;

-- Calls price_cart; an error becomes {"error": SQLSTATE, "reason": message}
-- so each case fails on its own while the function does not exist.
create function pg_temp.try_cart(p_lines jsonb) returns jsonb
language plpgsql as $$
begin
  return public.price_cart(p_lines);
exception when others then
  return jsonb_build_object('error', sqlstate, 'reason', sqlerrm);
end $$;

create function pg_temp.ok_line(p_index int, p_unit int, p_total int) returns jsonb
language sql as $$
  select jsonb_build_object('index', p_index, 'ok', true, 'unit_price', p_unit,
                            'line_total', p_total, 'reason', null)
$$;

create function pg_temp.bad_line(p_index int, p_reason text) returns jsonb
language sql as $$
  select jsonb_build_object('index', p_index, 'ok', false, 'unit_price', null,
                            'line_total', null, 'reason', p_reason)
$$;

-- ===========================================================================
-- 1. Shape and rights
-- ===========================================================================
select ok(to_regprocedure('public.price_cart(jsonb)') is not null,
  'public.price_cart(jsonb) exists');
select is(
  (select pg_get_function_result(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.price_cart(jsonb)')),
  'jsonb', 'price_cart returns jsonb');
select ok(
  coalesce((select not p.prosecdef and p.provolatile = 's'
                   and p.proconfig @> array['search_path=""']
            from pg_proc p where p.oid = to_regprocedure('public.price_cart(jsonb)')), false),
  'price_cart is security invoker, stable, search_path empty');
select ok(
  coalesce(has_function_privilege('anon', to_regprocedure('public.price_cart(jsonb)'), 'execute')
           and has_function_privilege('authenticated', to_regprocedure('public.price_cart(jsonb)'), 'execute'),
           false),
  'price_cart: execute for anon and authenticated');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.price_cart(jsonb)') and a.grantee = 0),
  0, 'price_cart: not executable by PUBLIC');
select ok(
  coalesce((select p.proacl is not null from pg_proc p
            where p.oid = to_regprocedure('public.price_cart(jsonb)')), false),
  'price_cart has an explicit ACL (default PUBLIC execute was revoked)');

-- ===========================================================================
-- 2. SPEC 6.7 cart
-- ===========================================================================
select set_config('t53a.spec_cart', jsonb_build_array(
  pg_temp.line('ข้าวไก่ตุ๋น', 'พิเศษ',
               jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '2'),
                                 pg_temp.opt('ไข่', 'ไข่ดาว', '1')), '1'),
  pg_temp.line('กะเพรา', 'ตับ',
               jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1')), '1'),
  pg_temp.line('ข้าวต้มหมูสับ', 'ราคาเดียว',
               jsonb_build_array(pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', '1')), '1')
)::text, true);

select is(
  pg_temp.try_cart(current_setting('t53a.spec_cart')::jsonb),
  jsonb_build_object(
    'lines', jsonb_build_array(
      -- SPEC 6.7: ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 ชิ้น + ไข่ดาว = 65 + 30×2 + 10 = 135
      pg_temp.ok_line(0, 135, 135),
      -- SPEC 6.7: กะเพราตับพิเศษ = 60 + 10 = 70
      pg_temp.ok_line(1, 70, 70),
      -- SPEC 6.7: ข้าวต้มหมูสับ + ไข่ต้ม = 60 + 10 = 70
      pg_temp.ok_line(2, 70, 70)),
    -- 135 + 70 + 70
    'total', 275,
    'can_submit', true),
  'SPEC 6.7 cart: 135 + 70 + 70 -> total 275, can_submit true');

-- ===========================================================================
-- 3. Every line priced exactly as price_line prices the same values
-- ===========================================================================
select set_config('t53a.cmp_cart', (current_setting('t53a.spec_cart')::jsonb || jsonb_build_array(
  pg_temp.line('กะเพรา', 'หมูสับ', '[]', '2',
               '{"dining": "takeaway", "note": "ไม่เผ็ด"}'),
  pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '3', '{"dining": "dine_in"}'),
  pg_temp.line('ข้าวไก่ตุ๋น', 'ธรรมดา',
               jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '3')), '50',
               '{"dining": null, "note": null}')
))::text, true);
select set_config('t53a.cmp_result',
  pg_temp.try_cart(current_setting('t53a.cmp_cart')::jsonb)::text, true);

select is(
  (select count(*)::int
   from jsonb_array_elements(current_setting('t53a.cmp_cart')::jsonb) with ordinality as c(line, n)
   join jsonb_array_elements(current_setting('t53a.cmp_result')::jsonb -> 'lines') as r(x)
     on r.x -> 'index' = to_jsonb(c.n - 1)
   cross join lateral public.price_line((c.line ->> 'item_id')::bigint,
                                        (c.line ->> 'variant_id')::bigint,
                                        c.line -> 'options',
                                        (c.line ->> 'quantity')::integer) as pl
   where r.x -> 'ok' = 'true'
     and r.x -> 'unit_price' = to_jsonb(pl.unit_price)
     and r.x -> 'line_total' = to_jsonb(pl.line_total)
     and r.x -> 'reason' = 'null'),
  6, 'all 6 lines: ok, unit_price and line_total equal price_line for the same values');

select is(
  current_setting('t53a.cmp_result')::jsonb -> 'total',
  (select to_jsonb(sum(pl.line_total)::int)
   from jsonb_array_elements(current_setting('t53a.cmp_cart')::jsonb) as c(line)
   cross join lateral public.price_line((c.line ->> 'item_id')::bigint,
                                        (c.line ->> 'variant_id')::bigint,
                                        c.line -> 'options',
                                        (c.line ->> 'quantity')::integer) as pl),
  'total equals the sum of price_line line totals');

select is(
  jsonb_array_length(current_setting('t53a.cmp_result')::jsonb -> 'lines'), 6,
  'one result line per cart line');

-- ===========================================================================
-- 4. Good and bad lines mixed (as postgres)
-- ===========================================================================
-- Sold out inside the test (rolled back): ชาไทย.
update public.menu_items set is_available = false
where id = pg_temp.item_id('ชาไทย');

select is(
  pg_temp.try_cart(jsonb_build_array(
    -- 0 good: กะเพรา หมูสับ x2
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '2'),
    -- 1 sold out
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1'),
    -- 2 option not on this item (ข้าวต้มหมูสับ takes no ไข่ดาว, SPEC 6.6)
    pg_temp.line('ข้าวต้มหมูสับ', 'ราคาเดียว',
                 jsonb_build_array(pg_temp.opt('ไข่', 'ไข่ดาว', '1')), '1'),
    -- 3 wrong dining
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '1', '{"dining": "delivery"}'),
    -- 4 blank note
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '1', '{"note": "   "}'),
    -- 5 note of 101 characters
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '1',
                 jsonb_build_object('note', repeat('ก', 101))),
    -- 6 zero dishes
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '0'),
    -- 7 51 dishes (cap 50)
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '51'),
    -- 8 good: ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว, takeaway, note of 100
    pg_temp.line('ข้าวไก่ตุ๋น', 'พิเศษ',
                 jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '2'),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', '1')), '1',
                 jsonb_build_object('dining', 'takeaway', 'note', repeat('ข', 100))),
    -- 9 not an object
    '"กะเพรา"'::jsonb,
    -- 10 decimal quantity (rule 6จ: never rounded)
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '1.5'),
    -- 11 item_id as a string
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', '1') || jsonb_build_object('item_id', '1'),
    -- 12 options not an array
    pg_temp.line('กะเพรา', 'หมูสับ', '{}', '1')
  )),
  jsonb_build_object(
    'lines', jsonb_build_array(
      -- SPEC 6.6: กะเพรา หมูสับ 60 × 2 = 120
      pg_temp.ok_line(0, 60, 120),
      pg_temp.bad_line(1, 'item_unavailable'),
      pg_temp.bad_line(2, 'option_not_on_item'),
      pg_temp.bad_line(3, 'invalid_dining'),
      pg_temp.bad_line(4, 'invalid_note'),
      pg_temp.bad_line(5, 'invalid_note'),
      pg_temp.bad_line(6, 'invalid_quantity'),
      pg_temp.bad_line(7, 'quantity_over_max'),
      -- SPEC 6.7: 135
      pg_temp.ok_line(8, 135, 135),
      pg_temp.bad_line(9, 'invalid_lines'),
      pg_temp.bad_line(10, 'invalid_quantity'),
      pg_temp.bad_line(11, 'invalid_lines'),
      pg_temp.bad_line(12, 'invalid_options')),
    -- 120 + 135, bad lines not counted
    'total', 255,
    'can_submit', false),
  'mixed cart: each bad line gets its reason at its index, good lines priced, total 255 = good lines only, can_submit false');

select is(
  pg_temp.try_cart(jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1'))),
  jsonb_build_object('lines', jsonb_build_array(pg_temp.bad_line(0, 'item_unavailable')),
                     'total', 0, 'can_submit', false),
  'cart with only a bad line: total 0, can_submit false');

update public.menu_items set is_available = true
where id = pg_temp.item_id('ชาไทย');

-- ===========================================================================
-- 5. Whole request
-- ===========================================================================
select is(pg_temp.try_cart('[]'),
  '{"lines": [], "total": 0, "can_submit": false}'::jsonb,
  'empty cart: no lines, total 0, can_submit false');
select is(pg_temp.try_cart('{"lines": []}'),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb,
  'p_lines an object -> 22023 invalid_lines');
select is(pg_temp.try_cart('"x"'),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb,
  'p_lines a string -> 22023 invalid_lines');
select is(pg_temp.try_cart('null'::jsonb),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb,
  'p_lines JSON null -> 22023 invalid_lines');
select is(pg_temp.try_cart(null),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb,
  'p_lines SQL null -> 22023 invalid_lines');

select is(
  pg_temp.try_cart((select jsonb_agg(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1'))
                    from generate_series(1, 51))),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb,
  '51 lines (cap 50) -> 22023 invalid_lines');

select is(
  (select r - 'lines'
   from pg_temp.try_cart((select jsonb_agg(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1'))
                          from generate_series(1, 50))) as r),
  -- SPEC 6.5: ชาไทย 25; 50 lines × 25 = 1250
  '{"total": 1250, "can_submit": true}'::jsonb,
  '50 lines (the cap) are accepted: total 1250, can_submit true');

-- ===========================================================================
-- 6. Totals out of the integer range, and errors that are not reason codes
-- ===========================================================================
-- Fixture item with huge prices (rolled back). price >= 0 is the only check.
insert into public.menu_items (category_id, name)
select c.id, 't53a-ใหญ่' from public.menu_categories c where c.name = 'เครื่องดื่ม';
insert into public.menu_variants (item_id, name, price) values
  (pg_temp.item_id('t53a-ใหญ่'), 'v1500m', 1500000000),
  (pg_temp.item_id('t53a-ใหญ่'), 'v1000m', 1000000000);

select is(
  pg_temp.try_cart(jsonb_build_array(pg_temp.line('t53a-ใหญ่', 'v1500m', '[]', '1'))),
  jsonb_build_object('lines', jsonb_build_array(pg_temp.ok_line(0, 1500000000, 1500000000)),
                     'total', 1500000000, 'can_submit', true),
  'one 1,500,000,000 line fits in integer');

select is(
  pg_temp.try_cart(jsonb_build_array(pg_temp.line('t53a-ใหญ่', 'v1500m', '[]', '1'),
                                     pg_temp.line('t53a-ใหญ่', 'v1500m', '[]', '1'))),
  '{"error": "22023", "reason": "total_over_max"}'::jsonb,
  'two 1,500,000,000 lines: total over the integer range -> 22023 total_over_max (not 22003)');

-- price_line itself overflows on 1,000,000,000 × 3 (22003). That is not one
-- of our reason codes, so it must fail the whole request, even next to a
-- good line.
select is(
  (pg_temp.try_cart(jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', '1'),
                                      pg_temp.line('t53a-ใหญ่', 'v1000m', '[]', '3')))) -> 'error',
  '"22003"'::jsonb,
  'a 22003 raised inside price_line is not swallowed: the whole request fails with 22003');

-- ===========================================================================
-- 7. Real roles (security invoker: menu RLS decides what each caller sees)
-- ===========================================================================
-- Fixtures (rolled back): an unconfirmed item, and an unconfirmed option in
-- a confirmed group linked to กะเพรา (min 0, so other lines are unaffected).
insert into public.menu_items (category_id, name, needs_confirm)
select c.id, 't53a-รอยืนยัน', true from public.menu_categories c where c.name = 'เครื่องดื่ม';
insert into public.menu_variants (item_id, name, price) values
  (pg_temp.item_id('t53a-รอยืนยัน'), 'ราคาเดียว', 40);
insert into public.option_groups (name, min_select, max_select) values ('t53a-กลุ่ม', 0, 1);
insert into public.options (group_id, name, price_delta, needs_confirm)
select g.id, 't53a-รอ', 5, true from public.option_groups g where g.name = 't53a-กลุ่ม';
insert into public.menu_item_option_groups (item_id, group_id, sort_order)
select pg_temp.item_id('กะเพรา'), g.id, 99 from public.option_groups g where g.name = 't53a-กลุ่ม';

select set_config('t53a.role_cart', jsonb_build_array(
  pg_temp.line('กะเพรา', 'ตับ', jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1')), '1'),
  pg_temp.line('t53a-รอยืนยัน', 'ราคาเดียว', '[]', '1'),
  pg_temp.line('กะเพรา', 'หมูสับ', jsonb_build_array(pg_temp.opt('t53a-กลุ่ม', 't53a-รอ', '1')), '1')
)::text, true);

set local role anon;
do $$ begin
  perform set_config('t53a.anon_spec',
    public.price_cart(current_setting('t53a.spec_cart')::jsonb)::text, true);
exception when others then
  perform set_config('t53a.anon_spec', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t53a.anon_role',
    public.price_cart(current_setting('t53a.role_cart')::jsonb)::text, true);
exception when others then
  perform set_config('t53a.anon_role', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '53a53a53-0000-0000-0000-000000000001';
do $$ begin
  perform set_config('t53a.waiter_spec',
    public.price_cart(current_setting('t53a.spec_cart')::jsonb)::text, true);
exception when others then
  perform set_config('t53a.waiter_spec', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t53a.waiter_role',
    public.price_cart(current_setting('t53a.role_cart')::jsonb)::text, true);
exception when others then
  perform set_config('t53a.waiter_role', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t53a.anon_spec', true),
  jsonb_build_object('lines', jsonb_build_array(
      -- SPEC 6.7: 135, 70, 70
      pg_temp.ok_line(0, 135, 135),
      pg_temp.ok_line(1, 70, 70),
      pg_temp.ok_line(2, 70, 70)),
    'total', 275, 'can_submit', true)::text,
  'anon prices the SPEC 6.7 cart: 135 + 70 + 70 = 275');
select is(current_setting('t53a.anon_role', true),
  jsonb_build_object('lines', jsonb_build_array(
      -- SPEC 6.7: กะเพราตับพิเศษ = 70
      pg_temp.ok_line(0, 70, 70),
      pg_temp.bad_line(1, 'item_not_found'),
      pg_temp.bad_line(2, 'option_not_on_item')),
    'total', 70, 'can_submit', false)::text,
  'anon does not see unconfirmed rows: item_not_found / option_not_on_item, good line still 70');
select is(current_setting('t53a.waiter_spec', true),
  current_setting('t53a.anon_spec', true),
  'the waiter (authenticated) gets the same SPEC 6.7 result');
select is(current_setting('t53a.waiter_role', true),
  jsonb_build_object('lines', jsonb_build_array(
      pg_temp.ok_line(0, 70, 70),
      pg_temp.bad_line(1, 'item_needs_confirm'),
      pg_temp.bad_line(2, 'option_needs_confirm')),
    'total', 70, 'can_submit', false)::text,
  'the waiter sees unconfirmed rows (staff policy): item_needs_confirm / option_needs_confirm');

-- ===========================================================================
-- 8. public.order_line_check(p_line jsonb), the shared line check
--    (owner's choice 1, 15 Nov 2026). Same rules, reason codes, SQLSTATE
--    and order of checks as place_order Part A2-A5 before T5.3a; place_order
--    and price_cart both call it.
--    returns table (item_id bigint, variant_id bigint, quantity integer,
--                   dining text, note text)
--    immutable, security invoker, search_path = '', reads no table,
--    execute for anon and authenticated (price_cart is security invoker),
--    not PUBLIC.
-- ===========================================================================
-- One call; the row as text, or 'SQLSTATE reason' on error.
create function pg_temp.try_check(p_line jsonb) returns text
language plpgsql as $$
declare r text;
begin
  select format('%s|%s|%s|%s|%s', c.item_id, c.variant_id, c.quantity,
                coalesce(c.dining, '<null>'), coalesce(c.note, '<null>'))
    into r
  from public.order_line_check(p_line) as c;
  return r;
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

-- place_order on a table that does not exist: if a line is malformed the
-- line's reason comes first (Part A runs before the table is looked up).
create function pg_temp.try_place(p_lines jsonb) returns text
language plpgsql as $$
begin
  perform public.place_order(-1, p_lines);
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

select is(
  (select pg_get_function_result(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.order_line_check(jsonb)')),
  'TABLE(item_id bigint, variant_id bigint, quantity integer, dining text, note text)',
  'order_line_check(jsonb) exists and returns table(item_id, variant_id, quantity, dining, note)');
select ok(
  coalesce((select not p.prosecdef and p.provolatile = 'i'
                   and p.proconfig @> array['search_path=""']
            from pg_proc p where p.oid = to_regprocedure('public.order_line_check(jsonb)')), false),
  'order_line_check is security invoker, immutable, search_path empty');
select ok(
  coalesce(has_function_privilege('anon', to_regprocedure('public.order_line_check(jsonb)'), 'execute')
           and has_function_privilege('authenticated', to_regprocedure('public.order_line_check(jsonb)'), 'execute')
           and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                           where p.oid = to_regprocedure('public.order_line_check(jsonb)')
                             and a.grantee = 0),
           false),
  'order_line_check: execute for anon and authenticated, not PUBLIC');

-- Accepted lines (ids are not looked up: that is price_line's job)
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "options": [], "quantity": 2, "dining": "takeaway", "note": "ไม่เผ็ด"}'),
  '7|9|2|takeaway|ไม่เผ็ด', 'full line is returned parsed');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1}'),
  '7|9|1|dine_in|<null>', 'dining missing = dine_in, note missing = null (options not checked here)');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1, "dining": null, "note": null, "options": "x"}'),
  '7|9|1|dine_in|<null>', 'dining / note JSON null = defaults; malformed options left to price_line');
select is(pg_temp.try_check(jsonb_build_object('item_id', 7, 'variant_id', 9, 'quantity', 1,
                                               'note', repeat('ก', 100))),
  '7|9|1|dine_in|' || repeat('ก', 100), 'note of exactly 100 characters is accepted');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 0}'),
  '7|9|0|dine_in|<null>', 'quantity 0 passes (its range is price_line''s rule)');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 99999999999}'),
  '7|9|2147483647|dine_in|<null>', 'huge quantity is clamped to the integer maximum');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": -99999999999}'),
  '7|9|-2147483648|dine_in|<null>', 'huge negative quantity is clamped to the integer minimum');

-- invalid_lines
select is(pg_temp.try_check(null), '22023 invalid_lines', 'SQL null line -> 22023 invalid_lines');
select is(pg_temp.try_check('[1]'), '22023 invalid_lines', 'line not an object -> 22023 invalid_lines');
select is(pg_temp.try_check('{"variant_id": 9, "quantity": 1}'), '22023 invalid_lines',
  'item_id missing -> 22023 invalid_lines');
select is(pg_temp.try_check('{"item_id": "7", "variant_id": 9, "quantity": 1}'), '22023 invalid_lines',
  'item_id a string -> 22023 invalid_lines');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9.5, "quantity": 1}'), '22023 invalid_lines',
  'variant_id a decimal -> 22023 invalid_lines (never rounded)');
select is(pg_temp.try_check('{"item_id": 9223372036854775808, "variant_id": 9, "quantity": 1}'), '22023 invalid_lines',
  'item_id outside bigint -> 22023 invalid_lines');
-- invalid_quantity
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9}'), '22023 invalid_quantity',
  'quantity missing -> 22023 invalid_quantity');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": "2"}'), '22023 invalid_quantity',
  'quantity a string -> 22023 invalid_quantity');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1.5}'), '22023 invalid_quantity',
  'quantity 1.5 -> 22023 invalid_quantity (never rounded)');
-- invalid_dining
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1, "dining": "delivery"}'), '22023 invalid_dining',
  'dining not dine_in / takeaway -> 22023 invalid_dining');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1, "dining": 1}'), '22023 invalid_dining',
  'dining not a string -> 22023 invalid_dining');
-- invalid_note
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1, "note": 5}'), '22023 invalid_note',
  'note not a string -> 22023 invalid_note');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1, "note": " \t "}'), '22023 invalid_note',
  'blank note -> 22023 invalid_note');
select is(pg_temp.try_check(jsonb_build_object('item_id', 7, 'variant_id', 9, 'quantity', 1,
                                               'note', repeat('ก', 101))),
  '22023 invalid_note', 'note of 101 characters -> 22023 invalid_note');

-- Order of checks inside one line: ids, then quantity, then dining, then note.
select is(pg_temp.try_check('{"item_id": "x", "variant_id": 9, "quantity": 1.5, "dining": "x", "note": ""}'),
  '22023 invalid_lines', 'bad ids + quantity + dining + note -> invalid_lines first');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1.5, "dining": "x", "note": ""}'),
  '22023 invalid_quantity', 'bad quantity + dining + note -> invalid_quantity first');
select is(pg_temp.try_check('{"item_id": 7, "variant_id": 9, "quantity": 1, "dining": "x", "note": ""}'),
  '22023 invalid_dining', 'bad dining + note -> invalid_dining first');

-- place_order gives the same first error (it calls order_line_check), and
-- checks every line before it looks up the table (-1 does not exist).
select is(
  pg_temp.try_place('[{"item_id": "x", "variant_id": 9, "quantity": 1.5, "dining": "x", "note": ""}]') || ' / '
  || pg_temp.try_place('[{"item_id": 7, "variant_id": 9, "quantity": 1.5, "dining": "x", "note": ""}]') || ' / '
  || pg_temp.try_place('[{"item_id": 7, "variant_id": 9, "quantity": 1, "dining": "x", "note": ""}]'),
  '22023 invalid_lines / 22023 invalid_quantity / 22023 invalid_dining',
  'place_order: same reason and order of checks as order_line_check');
select is(
  pg_temp.try_place('[{"item_id": 7, "variant_id": 9, "quantity": 1}, {"item_id": 7, "variant_id": 9, "quantity": 1, "note": ""}]'),
  '22023 invalid_note',
  'place_order: a bad SECOND line is reported before the table is looked up (table_not_found)');

-- Reads no table: a role with no privilege on any table can call it.
create role t53a_no_tables nologin;
grant t53a_no_tables to postgres;
grant usage on schema public to t53a_no_tables;
-- (in a block, so the file still runs to the end while the function is missing)
do $$ begin
  grant execute on function public.order_line_check(jsonb) to t53a_no_tables;
exception when undefined_function then null;
end $$;
set local role t53a_no_tables;
do $$ declare r record; begin
  select * into r from public.order_line_check('{"item_id": 7, "variant_id": 9, "quantity": 2, "dining": "takeaway", "note": "x"}');
  perform set_config('t53a.no_tables_call', format('%s|%s|%s|%s|%s', r.item_id, r.variant_id, r.quantity, r.dining, r.note), true);
exception when others then
  perform set_config('t53a.no_tables_call', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ declare n bigint; begin
  select count(*) into n from public.menu_items;
  perform set_config('t53a.no_tables_read', 'read ' || n, true);
exception when others then
  perform set_config('t53a.no_tables_read', sqlstate, true);
end $$;
reset role;
select is(current_setting('t53a.no_tables_read', true), '42501',
  'the test role really cannot read a table (menu_items -> 42501)');
select is(current_setting('t53a.no_tables_call', true), '7|9|2|takeaway|x',
  'that role can still call order_line_check: it reads no table');

-- ===========================================================================
-- 9. Writes nothing
-- ===========================================================================
select is(pg_temp.order_counts(), current_setting('t53a.counts_before'),
  'orders, order_items, order_item_options, order_item_prices, bills, status_events, payments: row counts unchanged');

select * from finish();
rollback;
