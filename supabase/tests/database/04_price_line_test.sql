-- T3.1: price of one order line (RED). The function comes in T3.2.
-- Run with: npm run test:db
--
-- Contract under test (agreed before T3.1):
--   public.price_line(p_item_id bigint, p_variant_id bigint,
--                     p_options jsonb, p_quantity integer)
--   returns table (unit_price integer, line_total integer)
--   * p_options = JSON array of {"option_id": <bigint>, "quantity": <int>}
--     ('[]' allowed)
--   * unit_price = variant price + sum(price_delta x quantity) (SPEC 6)
--     line_total = unit_price x p_quantity
--   * the ONLY place that decides "can this be ordered" (sold out,
--     not confirmed, not sold); the order function (later task) calls it
--   * security invoker; execute granted to anon and authenticated (rule 6ค)
--
-- Rejections: raise exception whose message is EXACTLY one reason code
-- (details, if any, go in DETAIL/HINT, which these tests do not read).
--
--   SQLSTATE 22023 (invalid_parameter_value): the request itself is
--   malformed, whatever the menu says. Checked before any menu rule.
--     invalid_quantity          p_quantity <= 0
--     invalid_options           p_options not an array, or an element
--                               without a usable option_id
--     invalid_option_quantity   option quantity <= 0, decimal, or not a
--                               JSON number (rule 6จ: rejected, never rounded)
--     duplicate_option          the same option_id twice in p_options
--
--   SQLSTATE P0001 (raise_exception): well-formed, but the menu says no.
--     item_not_found            no such item (or not visible to the caller)
--     variant_not_sold          variant is not a variant of this item
--     item_unavailable          menu_items.is_available = false
--     variant_unavailable       menu_variants.is_available = false
--     option_unavailable        options.is_available = false
--     item_needs_confirm        menu_items.needs_confirm = true
--     variant_needs_confirm     menu_variants.needs_confirm = true
--     group_needs_confirm       option_groups.needs_confirm = true
--     option_needs_confirm      options.needs_confirm = true
--     option_not_on_item        option's group is not linked to this item
--                               (or the option is not visible to the caller)
--     option_quantity_over_max  quantity > options.max_quantity
--     group_below_min           fewer options picked than min_select
--     group_above_max           more options picked than max_select
--
-- Expected prices are literals copied from SPEC.md section 6
-- ("ฉบับยืนยันแล้ว 14 พ.ย. 2026", corrected on
-- 15 พ.ย. 2026: ตับ 60, ต้มยำรวมมิตร ทะเล only), never computed here
-- (SPEC 5).
-- Menu rows come from the real menu migration; ids are looked up by name.
-- Changes to menu rows (sold out, needs_confirm) are made inside this
-- transaction and put back right after the case that needs them.
--
-- pgTAP notes (checked against the installed pgTAP 1.3.3 source):
--   * throws_ok(sql, errcode, errmsg, description) catches any error and
--     passes only if SQLSTATE = errcode AND SQLERRM = errmsg exactly.
--   * results_eq does NOT catch errors: a missing function aborts the whole
--     file. Price cases therefore go through pg_temp.try_price(), which
--     returns 'unit=<u> total=<t>' or '<SQLSTATE> <message>', so every case
--     fails on its own while price_line does not exist.
--
-- Role cases follow 01_staff_roles_test.sql: calls made as anon /
-- authenticated run in DO blocks that store the outcome with set_config();
-- assertions run as postgres after `reset role`.
--
-- This file is expected to FAIL until T3.2 adds public.price_line.
begin;
select plan(63);

-- ---------------------------------------------------------------------------
-- Test helpers (pg_temp, dropped with the session). A typo in a name raises
-- an error instead of returning null, so a rejection test can never pass
-- because of a bad lookup.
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

-- One element of p_options. p_quantity is jsonb so tests can pass 1.5 or "2".
create function pg_temp.opt(p_group text, p_option text, p_quantity jsonb) returns jsonb
language sql as $$
  select jsonb_build_object('option_id', pg_temp.option_id(p_group, p_option),
                            'quantity', p_quantity)
$$;

create function pg_temp.try_price(p_item_id bigint, p_variant_id bigint,
                                  p_options jsonb, p_quantity integer) returns text
language plpgsql as $$
declare v text;
begin
  select string_agg(format('unit=%s total=%s', unit_price, line_total), '; ')
    into v
  from public.price_line(p_item_id, p_variant_id, p_options, p_quantity);
  return coalesce(v, '<no rows>');
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

create function pg_temp.sqlstate_of(p_sql text) returns text
language plpgsql as $$
begin
  execute p_sql;
  return 'no error';
exception when others then
  return sqlstate;
end $$;

-- ---------------------------------------------------------------------------
-- Structure (rule 6จ: quantity parameter is integer; rule 6ค / T1.3:
-- security invoker)
-- ---------------------------------------------------------------------------
select has_function(
  'public', 'price_line', array['bigint', 'bigint', 'jsonb', 'integer'],
  'public.price_line(bigint, bigint, jsonb, integer) exists'
);

select is(
  pg_get_function_result(to_regprocedure('public.price_line(bigint,bigint,jsonb,integer)')),
  'TABLE(unit_price integer, line_total integer)',
  'price_line returns table (unit_price integer, line_total integer)'
);

select ok(
  coalesce((select not p.prosecdef from pg_proc p
            where p.oid = to_regprocedure('public.price_line(bigint,bigint,jsonb,integer)')),
           false),
  'price_line is security invoker'
);

-- ---------------------------------------------------------------------------
-- (1) Prices (SPEC 6). Expected: 'unit=<unit_price> total=<line_total>'
-- ---------------------------------------------------------------------------

-- SPEC 6.1 ก๋วยเตี๋ยว: ธรรมดา 50 / พิเศษ 60, เส้น +0
select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวไก่ตุ๋น'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวไก่ตุ๋น', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'เส้นเล็ก', '1')), 1),
  -- SPEC 6.1: ธรรมดา 50 + เส้นเล็ก 0 = 50
  'unit=50 total=50',
  'SPEC 6.1: ก๋วยเตี๋ยวไก่ตุ๋น ธรรมดา + เส้นเล็ก = 50'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวไก่ตุ๋น'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'เส้นเล็ก', '1')), 1),
  -- SPEC 6.1: พิเศษ 60 + เส้นเล็ก 0 = 60
  'unit=60 total=60',
  'SPEC 6.1: ก๋วยเตี๋ยวไก่ตุ๋น พิเศษ + เส้นเล็ก = 60'
);

-- SPEC 6.2 เกาเหลา พิเศษ 65
select is(
  pg_temp.try_price(pg_temp.item_id('เกาเหลาไก่ฉีก'),
                    pg_temp.variant_id('เกาเหลาไก่ฉีก', 'พิเศษ'),
                    '[]', 1),
  -- SPEC 6.2: เกาเหลา พิเศษ 65
  'unit=65 total=65',
  'SPEC 6.2: เกาเหลาไก่ฉีก พิเศษ = 65'
);

-- SPEC 6.3 ข้าวไก่ตุ๋น พิเศษ 65; ข้าวเปล่า 10
select is(
  pg_temp.try_price(pg_temp.item_id('ข้าวไก่ตุ๋น'),
                    pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'),
                    '[]', 1),
  -- SPEC 6.3: ข้าวไก่ตุ๋น พิเศษ 65 (ยืนยันแล้วว่า +15)
  'unit=65 total=65',
  'SPEC 6.3: ข้าวไก่ตุ๋น พิเศษ = 65'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ข้าวเปล่า'),
                    pg_temp.variant_id('ข้าวเปล่า', 'ราคาเดียว'),
                    '[]', 1),
  -- SPEC 6.3: ข้าวเปล่า ราคาเดียว 10
  'unit=10 total=10',
  'SPEC 6.3: ข้าวเปล่า = 10'
);

-- SPEC 6.5 ชาไทย 25, แยกน้ำแข็ง +0
select is(
  pg_temp.try_price(pg_temp.item_id('ชาไทย'),
                    pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
                    '[]', 1),
  -- SPEC 6.5: ชาไทย 25
  'unit=25 total=25',
  'SPEC 6.5: ชาไทย = 25'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ชาไทย'),
                    pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
                    jsonb_build_array(pg_temp.opt('แยกน้ำแข็ง', 'แยกน้ำแข็ง', '1')), 1),
  -- SPEC 6.5: ชาไทย 25 + แยกน้ำแข็ง 0 = 25
  'unit=25 total=25',
  'SPEC 6.5: ชาไทย + แยกน้ำแข็ง = 25'
);

-- SPEC 6.6 อาหารตามสั่ง: price by variant (ตับ 60, หมูสับ 60, หมูกรอบ/ทะเล 70)
select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'ตับ'),
                    '[]', 1),
  -- SPEC 6.6: ตับ 60 (15 พ.ย. 2026, was 50)
  'unit=60 total=60',
  'SPEC 6.6: กะเพรา ตับ = 60'
);

select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'หมูสับ'),
                    '[]', 1),
  -- SPEC 6.6: หมูสับ 60
  'unit=60 total=60',
  'SPEC 6.6: กะเพรา หมูสับ = 60'
);

select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'หมูกรอบ'),
                    '[]', 1),
  -- SPEC 6.6: หมูกรอบ 70
  'unit=70 total=70',
  'SPEC 6.6: กะเพรา หมูกรอบ = 70'
);

select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'ทะเล'),
                    '[]', 1),
  -- SPEC 6.6: ทะเล 70
  'unit=70 total=70',
  'SPEC 6.6: กะเพรา ทะเล = 70'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ผัดผงกะหรี่'),
                    pg_temp.variant_id('ผัดผงกะหรี่', 'หมูกรอบ'),
                    '[]', 1),
  -- SPEC 6.6: หมูกรอบ 70 (หมูกรอบมีในกลุ่มผัดทุกเมนู)
  'unit=70 total=70',
  'SPEC 6.6: ผัดผงกะหรี่ หมูกรอบ = 70'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ต้มยำรวมมิตร'),
                    pg_temp.variant_id('ต้มยำรวมมิตร', 'ทะเล'),
                    '[]', 1),
  -- SPEC 6.6: ต้มยำรวมมิตร ทะเล 70 (the only variant since 15 พ.ย. 2026;
  -- "ตับ is rejected" is checked in 03_menu_golden_test.sql)
  'unit=70 total=70',
  'SPEC 6.6: ต้มยำรวมมิตร ทะเล = 70'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ข้าวต้มหมูสับ'),
                    pg_temp.variant_id('ข้าวต้มหมูสับ', 'ราคาเดียว'),
                    '[]', 1),
  -- SPEC 6.6: ข้าวราคาเดียว 60 (no egg: the item itself is confirmed)
  'unit=60 total=60',
  'SPEC 6.6: ข้าวต้มหมูสับ without egg = 60'
);

-- SPEC 6.1 options +0 (เส้น, ผัก)
select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวไก่ฉีก'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวไก่ฉีก', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'เส้นใหญ่', '1'),
                                      pg_temp.opt('ผักก๋วยเตี๋ยว', 'คะน้า', '1'),
                                      pg_temp.opt('ผักก๋วยเตี๋ยว', 'ถั่วงอก', '1'),
                                      pg_temp.opt('ผักก๋วยเตี๋ยว', 'มะระ', '1')), 1),
  -- SPEC 6.1: ธรรมดา 50 + เส้นใหญ่ 0 + คะน้า 0 + ถั่วงอก 0 + มะระ 0 = 50
  'unit=50 total=50',
  'SPEC 6.1: ก๋วยเตี๋ยวไก่ฉีก ธรรมดา + เส้นใหญ่ + all 3 vegetables = 50'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวไก่ฉีก'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวไก่ฉีก', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'เส้นใหญ่', '1')), 1),
  -- SPEC 6.1: ผัก 0-3 อย่าง ไม่บังคับ; ธรรมดา 50 + เส้นใหญ่ 0 = 50
  'unit=50 total=50',
  'SPEC 6.1: ก๋วยเตี๋ยวไก่ฉีก ธรรมดา + เส้นใหญ่, no vegetables = 50'
);

-- SPEC 6.4 ของเพิ่ม
select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'น่อง', '1')), 1),
  -- SPEC 6.1 + 6.4: ธรรมดา 50 + น่อง 15 = 65
  'unit=65 total=65',
  'SPEC 6.4: ก๋วยเตี๋ยวน่องไก่ ธรรมดา + บะหมี่ + น่อง = 65'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'น่อง', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'เลือด', '1')), 1),
  -- SPEC 6.1 + 6.4: ธรรมดา 50 + น่อง 15 + เลือด 10 = 75
  'unit=75 total=75',
  'SPEC 6.4: ก๋วยเตี๋ยวน่องไก่ ธรรมดา + บะหมี่ + น่อง + เลือด = 75'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
                    pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'น่อง', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'ขา (ตีนไก่)', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'เลือด', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'ไก่ฉีก', '1'),
                                      pg_temp.opt('ของเพิ่ม', 'ข้อ', '1')), 1),
  -- SPEC 6.1 + 6.4: ธรรมดา 50 + น่อง 15 + ขา 10 + เลือด 10 + ไก่ฉีก 10 + ข้อ 10 = 105
  'unit=105 total=105',
  'SPEC 6.4: ก๋วยเตี๋ยวน่องไก่ ธรรมดา + บะหมี่ + all 5 extras = 105'
);

-- SPEC 6.7 price-check examples
select is(
  pg_temp.try_price(pg_temp.item_id('ข้าวไก่ตุ๋น'),
                    pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'),
                    jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '2'),
                                      pg_temp.opt('ไข่', 'ไข่ดาว', '1')), 1),
  -- SPEC 6.7: พิเศษ 65 + ไก่ตุ๋นเพิ่ม 30×2 + ไข่ดาว 10 = 135
  'unit=135 total=135',
  'SPEC 6.7: ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว = 135'
);

select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'ตับ'),
                    jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1')), 1),
  -- SPEC 6.7: ตับ 60 + พิเศษ 10 = 70 (ตับ 60 since 15 พ.ย. 2026)
  'unit=70 total=70',
  'SPEC 6.7: กะเพราตับพิเศษ = 70'
);

-- SPEC 6.3 ไก่ตุ๋นเพิ่ม up to 3 pieces; SPEC 6.6 both eggs
select is(
  pg_temp.try_price(pg_temp.item_id('ข้าวไก่ตุ๋น'),
                    pg_temp.variant_id('ข้าวไก่ตุ๋น', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '3')), 1),
  -- SPEC 6.3: ธรรมดา 50 + ไก่ตุ๋นเพิ่ม 30×3 = 140
  'unit=140 total=140',
  'SPEC 6.3: ข้าวไก่ตุ๋น ธรรมดา + ไก่ตุ๋นเพิ่ม 3 pieces = 140'
);

select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'หมูสับ'),
                    jsonb_build_array(pg_temp.opt('ไข่', 'ไข่ดาว', '1'),
                                      pg_temp.opt('ไข่', 'ไข่เจียว', '1')), 1),
  -- SPEC 6.6: หมูสับ 60 + ไข่ดาว 10 + ไข่เจียว 10 = 80
  'unit=80 total=80',
  'SPEC 6.6: กะเพรา หมูสับ + ไข่ดาว + ไข่เจียว = 80'
);

-- Number of dishes: line_total = unit_price x p_quantity
select is(
  pg_temp.try_price(pg_temp.item_id('กะเพรา'),
                    pg_temp.variant_id('กะเพรา', 'หมูสับ'),
                    '[]', 2),
  -- SPEC 6.6: หมูสับ 60 per dish; 2 dishes = 120
  'unit=60 total=120',
  'กะเพรา หมูสับ x 2 dishes: unit 60, line total 120'
);

select is(
  pg_temp.try_price(pg_temp.item_id('ข้าวไก่ตุ๋น'),
                    pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'),
                    jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '2'),
                                      pg_temp.opt('ไข่', 'ไข่ดาว', '1')), 2),
  -- SPEC 6.7: 135 per dish (options included); 2 dishes = 270
  'unit=135 total=270',
  'SPEC 6.7 dish x 2 dishes: unit 135, line total 270 (options counted per dish)'
);

-- ---------------------------------------------------------------------------
-- (2) Rejections: not sold / not found
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ข้าวหมูกระเทียม'),
       pg_temp.variant_id('กะเพรา', 'ตับ'),
       '[]', 1) $$,
  'P0001', 'variant_not_sold',
  'SPEC 6.6: ข้าวหมูกระเทียม with the variant id of กะเพรา/ตับ is rejected (variant_not_sold)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ต้มยำรวมมิตร'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', 1) $$,
  'P0001', 'variant_not_sold',
  'SPEC 6.6: ต้มยำรวมมิตร with the variant id of กะเพรา/หมูสับ is rejected (variant_not_sold)'
);

-- An item id that does not exist: one past the largest id (no hard-coded id).
select throws_ok(
  $$ select * from public.price_line(
       (select max(id) + 1 from public.menu_items),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', 1) $$,
  'P0001', 'item_not_found',
  'an item id that does not exist is rejected (item_not_found)'
);

-- ---------------------------------------------------------------------------
-- (3) Rejections: required group / group limits
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ก๋วยเตี๋ยวไก่ตุ๋น'),
       pg_temp.variant_id('ก๋วยเตี๋ยวไก่ตุ๋น', 'ธรรมดา'),
       '[]', 1) $$,
  'P0001', 'group_below_min',
  'SPEC 6.1: noodle soup without a noodle is rejected (group_below_min)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ก๋วยเตี๋ยวไก่ตุ๋น'),
       pg_temp.variant_id('ก๋วยเตี๋ยวไก่ตุ๋น', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('เส้น', 'เส้นเล็ก', '1'),
                         pg_temp.opt('เส้น', 'เส้นใหญ่', '1')),
       1) $$,
  'P0001', 'group_above_max',
  'SPEC 6.1: noodle soup with two noodles is rejected (group_above_max)'
);

-- ---------------------------------------------------------------------------
-- (4) Rejections: option not offered on this item
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('เกาเหลาไก่ฉีก'),
       pg_temp.variant_id('เกาเหลาไก่ฉีก', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('ผักก๋วยเตี๋ยว', 'คะน้า', '1')),
       1) $$,
  'P0001', 'option_not_on_item',
  'SPEC 6.2: เกาเหลา + คะน้า (noodle vegetable) is rejected (option_not_on_item)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ต้มยำน้ำใส'),
       pg_temp.variant_id('ต้มยำน้ำใส', 'หมูสับ'),
       jsonb_build_array(pg_temp.opt('ไข่', 'ไข่ดาว', '1')),
       1) $$,
  'P0001', 'option_not_on_item',
  'SPEC 6.6: ต้มยำน้ำใส + ไข่ดาว is rejected (option_not_on_item)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('น้ำเปล่าขวด'),
       pg_temp.variant_id('น้ำเปล่าขวด', 'ราคาเดียว'),
       jsonb_build_array(pg_temp.opt('แยกน้ำแข็ง', 'แยกน้ำแข็ง', '1')),
       1) $$,
  'P0001', 'option_not_on_item',
  'SPEC 6.5: น้ำเปล่าขวด + แยกน้ำแข็ง is rejected (option_not_on_item)'
);

-- ---------------------------------------------------------------------------
-- (5) Rejections: option pieces
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ข้าวไก่ตุ๋น'),
       pg_temp.variant_id('ข้าวไก่ตุ๋น', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '4')),
       1) $$,
  'P0001', 'option_quantity_over_max',
  'SPEC 6.3: ไก่ตุ๋นเพิ่ม 4 pieces is rejected (max 3) (option_quantity_over_max)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
       pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                         pg_temp.opt('ของเพิ่ม', 'น่อง', '2')),
       1) $$,
  'P0001', 'option_quantity_over_max',
  'SPEC 6.4: น่อง 2 pieces is rejected (max 1) (option_quantity_over_max)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
       pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                         pg_temp.opt('ของเพิ่ม', 'น่อง', '0')),
       1) $$,
  '22023', 'invalid_option_quantity',
  'option quantity 0 is rejected (invalid_option_quantity)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
       pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                         pg_temp.opt('ของเพิ่ม', 'น่อง', '-1')),
       1) $$,
  '22023', 'invalid_option_quantity',
  'option quantity -1 is rejected (invalid_option_quantity)'
);

-- Rule 6จ: 1.5 must be rejected, not rounded to 2 (which would price 110).
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ข้าวไก่ตุ๋น'),
       pg_temp.variant_id('ข้าวไก่ตุ๋น', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '1.5')),
       1) $$,
  '22023', 'invalid_option_quantity',
  'rule 6จ: option quantity 1.5 in JSON is rejected, not rounded (invalid_option_quantity)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ข้าวไก่ตุ๋น'),
       pg_temp.variant_id('ข้าวไก่ตุ๋น', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '"2"')),
       1) $$,
  '22023', 'invalid_option_quantity',
  'option quantity "2" (JSON string) is rejected (invalid_option_quantity)'
);

-- ---------------------------------------------------------------------------
-- (6) Rejections: number of dishes (rule 6จ)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', 0) $$,
  '22023', 'invalid_quantity',
  'number of dishes 0 is rejected (invalid_quantity)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', -1) $$,
  '22023', 'invalid_quantity',
  'number of dishes -1 is rejected (invalid_quantity)'
);

-- A numeric 1.5 finds no function: there is no implicit numeric -> integer
-- cast, so Postgres raises 42883 (undefined_function). This would also pass
-- while price_line is missing, so it is tied to the integer signature
-- existing: the case is red until T3.2, and turns red again if anyone adds
-- an overload that accepts numeric (which could round 1.5).
select is(
  format('signature=%s call=%s',
    (to_regprocedure('public.price_line(bigint,bigint,jsonb,integer)') is not null)::text,
    pg_temp.sqlstate_of($$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', 1.5) $$)),
  'signature=true call=42883',
  'rule 6จ: number of dishes 1.5 (numeric) does not run: no function accepts it (42883)'
);

-- The way a JSON 1.5 reaches an integer parameter as text: input syntax
-- error, never rounded. Message is locale-dependent, so only SQLSTATE.
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', '1.5') $$,
  '22P02', null,
  'rule 6จ: number of dishes ''1.5'' (text) is rejected as invalid integer (22P02)'
);

-- ---------------------------------------------------------------------------
-- (7) Rejections: duplicate options, malformed p_options
-- ---------------------------------------------------------------------------
-- Two faults here (duplicate, and 2 x น่อง > max 1): format checks (22023)
-- come before menu rules (P0001), so duplicate_option is expected.
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ก๋วยเตี๋ยวน่องไก่'),
       pg_temp.variant_id('ก๋วยเตี๋ยวน่องไก่', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('เส้น', 'บะหมี่', '1'),
                         pg_temp.opt('ของเพิ่ม', 'น่อง', '1'),
                         pg_temp.opt('ของเพิ่ม', 'น่อง', '1')),
       1) $$,
  '22023', 'duplicate_option',
  'the same option (น่อง) listed twice is rejected (duplicate_option)'
);

-- Single fault: 1 + 1 pieces of ไก่ตุ๋นเพิ่ม would be within max 3.
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ข้าวไก่ตุ๋น'),
       pg_temp.variant_id('ข้าวไก่ตุ๋น', 'ธรรมดา'),
       jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '1'),
                         pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '1')),
       1) $$,
  '22023', 'duplicate_option',
  'the same option (ไก่ตุ๋นเพิ่ม 1 + 1) listed twice is rejected, not merged (duplicate_option)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '{"option_id": 1, "quantity": 1}', 1) $$,
  '22023', 'invalid_options',
  'p_options that is a JSON object, not an array, is rejected (invalid_options)'
);

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[{"quantity": 1}]', 1) $$,
  '22023', 'invalid_options',
  'an option element without option_id is rejected (invalid_options)'
);

-- ---------------------------------------------------------------------------
-- (8) Rejections: sold out (is_available = false). Each case switches one
-- row off, checks, and switches it back on.
-- ---------------------------------------------------------------------------
update public.menu_items set is_available = false where name = 'กะเพรา';
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       '[]', 1) $$,
  'P0001', 'item_unavailable',
  'sold-out item (กะเพรา is_available = false) is rejected (item_unavailable)'
);

-- Customer path: anon sees sold-out rows (T2.1), so gets the same reason.
do $$ begin
  perform set_config('t31.kp_item', pg_temp.item_id('กะเพรา')::text, true);
  perform set_config('t31.kp_variant', pg_temp.variant_id('กะเพรา', 'หมูสับ')::text, true);
end $$;
set local role anon;
do $$
declare r record;
begin
  select * into strict r from public.price_line(
    current_setting('t31.kp_item')::bigint,
    current_setting('t31.kp_variant')::bigint,
    '[]', 1);
  perform set_config('t31.anon_sold_out', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t31.anon_sold_out', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
select is(current_setting('t31.anon_sold_out', true), 'P0001 item_unavailable',
  'anon ordering a sold-out item is rejected (item_unavailable), no price');
update public.menu_items set is_available = true where name = 'กะเพรา';

update public.menu_variants set is_available = false
where id = pg_temp.variant_id('กะเพรา', 'หมูกรอบ');
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูกรอบ'),
       '[]', 1) $$,
  'P0001', 'variant_unavailable',
  'sold-out variant (กะเพรา/หมูกรอบ is_available = false) is rejected (variant_unavailable)'
);
update public.menu_variants set is_available = true
where id = pg_temp.variant_id('กะเพรา', 'หมูกรอบ');

update public.options set is_available = false
where id = pg_temp.option_id('ไข่', 'ไข่ดาว');
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'หมูสับ'),
       jsonb_build_array(pg_temp.opt('ไข่', 'ไข่ดาว', '1')),
       1) $$,
  'P0001', 'option_unavailable',
  'sold-out option (ไข่/ไข่ดาว is_available = false) is rejected (option_unavailable)'
);
update public.options set is_available = true
where id = pg_temp.option_id('ไข่', 'ไข่ดาว');

-- ---------------------------------------------------------------------------
-- (9) Rejections: not yet confirmed (needs_confirm), as postgres (sees all)
-- ---------------------------------------------------------------------------
-- Fixture: an unconfirmed group linked to ข้าวต้มหมูสับ. The real menu had
-- one ('ไข่ (รอยืนยัน)') until it was confirmed and removed on 15 พ.ย. 2026,
-- so the test makes its own (rolled back with the test). Used here and in
-- section (10).
insert into public.option_groups (name, min_select, max_select, needs_confirm)
values ('t31-ไข่ (รอยืนยัน)', 0, 2, true);
insert into public.options (group_id, name, price_delta, max_quantity)
select g.id, 't31-ไข่ดาว', 10, 1 from public.option_groups g where g.name = 't31-ไข่ (รอยืนยัน)';
insert into public.menu_item_option_groups (item_id, group_id, sort_order)
select pg_temp.item_id('ข้าวต้มหมูสับ'), g.id, 9
from public.option_groups g where g.name = 't31-ไข่ (รอยืนยัน)';

select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ข้าวต้มหมูสับ'),
       pg_temp.variant_id('ข้าวต้มหมูสับ', 'ราคาเดียว'),
       jsonb_build_array(pg_temp.opt('t31-ไข่ (รอยืนยัน)', 't31-ไข่ดาว', '1')),
       1) $$,
  'P0001', 'group_needs_confirm',
  'ข้าวต้มหมูสับ + ไข่ดาว of an unconfirmed group (fixture) is rejected (group_needs_confirm)'
);

update public.menu_variants set needs_confirm = true
where id = pg_temp.variant_id('กะเพรา', 'กุ้ง');
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'กุ้ง'),
       '[]', 1) $$,
  'P0001', 'variant_needs_confirm',
  'unconfirmed variant (กะเพรา/กุ้ง needs_confirm = true) is rejected (variant_needs_confirm)'
);
update public.menu_variants set needs_confirm = false
where id = pg_temp.variant_id('กะเพรา', 'กุ้ง');

update public.options set needs_confirm = true
where id = pg_temp.option_id('พิเศษ', 'พิเศษ');
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('กะเพรา'),
       pg_temp.variant_id('กะเพรา', 'ตับ'),
       jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1')),
       1) $$,
  'P0001', 'option_needs_confirm',
  'unconfirmed option (พิเศษ/พิเศษ needs_confirm = true) is rejected (option_needs_confirm)'
);
update public.options set needs_confirm = false
where id = pg_temp.option_id('พิเศษ', 'พิเศษ');

-- Item needs_confirm: kept on through section (10) for the role cases.
update public.menu_items set needs_confirm = true where name = 'ผัดซีอิ๊ว';
select throws_ok(
  $$ select * from public.price_line(
       pg_temp.item_id('ผัดซีอิ๊ว'),
       pg_temp.variant_id('ผัดซีอิ๊ว', 'หมูสับ'),
       '[]', 1) $$,
  'P0001', 'item_needs_confirm',
  'unconfirmed item (ผัดซีอิ๊ว needs_confirm = true) is rejected (item_needs_confirm)'
);

-- ---------------------------------------------------------------------------
-- (10) Who may call (rule 6ค). Ids and options are prepared as postgres.
-- ---------------------------------------------------------------------------
do $$ begin
  -- SPEC 6.7 example 1
  perform set_config('t31.s67_item', pg_temp.item_id('ข้าวไก่ตุ๋น')::text, true);
  perform set_config('t31.s67_variant', pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ')::text, true);
  perform set_config('t31.s67_options',
    jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', '2'),
                      pg_temp.opt('ไข่', 'ไข่ดาว', '1'))::text, true);
  -- unconfirmed egg of ข้าวต้มหมูสับ (fixture group from section 9)
  perform set_config('t31.kt_item', pg_temp.item_id('ข้าวต้มหมูสับ')::text, true);
  perform set_config('t31.kt_variant', pg_temp.variant_id('ข้าวต้มหมูสับ', 'ราคาเดียว')::text, true);
  perform set_config('t31.kt_options',
    jsonb_build_array(pg_temp.opt('t31-ไข่ (รอยืนยัน)', 't31-ไข่ดาว', '1'))::text, true);
  -- item flagged needs_confirm above
  perform set_config('t31.ps_item', pg_temp.item_id('ผัดซีอิ๊ว')::text, true);
  perform set_config('t31.ps_variant', pg_temp.variant_id('ผัดซีอิ๊ว', 'หมูสับ')::text, true);
end $$;

-- Anonymous customer: same price as postgres
set local role anon;
do $$
declare r record;
begin
  select * into strict r from public.price_line(
    current_setting('t31.s67_item')::bigint,
    current_setting('t31.s67_variant')::bigint,
    current_setting('t31.s67_options')::jsonb, 1);
  perform set_config('t31.anon_s67', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t31.anon_s67', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
-- SPEC 6.7: พิเศษ 65 + ไก่ตุ๋นเพิ่ม 30×2 + ไข่ดาว 10 = 135
select is(current_setting('t31.anon_s67', true), 'unit=135 total=135',
  'anon can call price_line and gets the SPEC 6.7 price 135');

-- Anonymous customer: unconfirmed egg group is hidden from anon by RLS
-- (T2.1), so with security invoker the option is not offered at all.
set local role anon;
do $$
declare r record;
begin
  select * into strict r from public.price_line(
    current_setting('t31.kt_item')::bigint,
    current_setting('t31.kt_variant')::bigint,
    current_setting('t31.kt_options')::jsonb, 1);
  perform set_config('t31.anon_kt', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t31.anon_kt', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
select is(current_setting('t31.anon_kt', true), 'P0001 option_not_on_item',
  'anon: ข้าวต้มหมูสับ + unconfirmed ไข่ดาว is rejected (option_not_on_item: hidden by RLS), no price');

-- Anonymous customer: unconfirmed item is hidden from anon by RLS.
set local role anon;
do $$
declare r record;
begin
  select * into strict r from public.price_line(
    current_setting('t31.ps_item')::bigint,
    current_setting('t31.ps_variant')::bigint,
    '[]', 1);
  perform set_config('t31.anon_ps', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t31.anon_ps', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
select is(current_setting('t31.anon_ps', true), 'P0001 item_not_found',
  'anon: unconfirmed item ผัดซีอิ๊ว is rejected (item_not_found: hidden by RLS), no price');

-- Logged-in staff (waiter). Test user is rolled back at the end.
insert into auth.users (id, email) values
  ('31313131-3131-3131-3131-313131313131', 'waiter-t31@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('31313131-3131-3131-3131-313131313131', 'waiter', 'Waiter T31', true);

set local role authenticated;
set local request.jwt.claim.sub = '31313131-3131-3131-3131-313131313131';
do $$
declare r record;
begin
  select * into strict r from public.price_line(
    current_setting('t31.s67_item')::bigint,
    current_setting('t31.s67_variant')::bigint,
    current_setting('t31.s67_options')::jsonb, 1);
  perform set_config('t31.staff_s67', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t31.staff_s67', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
-- SPEC 6.7: พิเศษ 65 + ไก่ตุ๋นเพิ่ม 30×2 + ไข่ดาว 10 = 135
select is(current_setting('t31.staff_s67', true), 'unit=135 total=135',
  'authenticated staff (waiter) can call price_line and gets 135');

-- Staff can see unconfirmed rows (T2.1), so gets the real reason.
set local role authenticated;
set local request.jwt.claim.sub = '31313131-3131-3131-3131-313131313131';
do $$
declare r record;
begin
  select * into strict r from public.price_line(
    current_setting('t31.ps_item')::bigint,
    current_setting('t31.ps_variant')::bigint,
    '[]', 1);
  perform set_config('t31.staff_ps', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t31.staff_ps', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
select is(current_setting('t31.staff_ps', true), 'P0001 item_needs_confirm',
  'staff: unconfirmed item ผัดซีอิ๊ว is rejected (item_needs_confirm), no price');

update public.menu_items set needs_confirm = false where name = 'ผัดซีอิ๊ว';

select * from finish();
rollback;
