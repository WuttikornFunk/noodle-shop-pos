-- T2.2: golden table for the starting menu data (T2.3).
-- Run with: npm run test:db
--
-- Every expected number below is copied by hand from SPEC.md section 6
-- ("ฉบับยืนยันแล้ว 14 พ.ย. 2026", corrected on
-- 15 พ.ย. 2026: ตับ 60, ต้มยำรวมมิตร ทะเล only, new group ไข่ต้ม +10 on
-- every dish except drinks, no ไข่ดาว/ไข่เจียว on ข้าวต้มหมูสับ / สุกี้น้ำ),
-- the single source of menu prices.
-- Prices are written as literals and never computed here (SPEC 5).
-- Each block names the SPEC sub-section it comes from, so a person can
-- check this file against SPEC 6.1-6.7 line by line.
--
-- Comparisons use set_eq: one missing or one extra row fails the test.
-- Duplicate rows (e.g. the seed run twice) are caught by the row counts.
--
-- Names that SPEC does not give (chosen in T2.2, T2.3 must use the same):
--   categories   'ก๋วยเตี๋ยว' (6.1), 'เกาเหลา' (6.2), 'ข้าว' (6.3),
--                'เครื่องดื่ม' (6.5), 'อาหารตามสั่ง' (6.6)
--   variant      'ราคาเดียว' for every item that has one price only
--   groups       'เส้น', 'ผักก๋วยเตี๋ยว', 'ผักข้าวไก่ตุ๋น', 'ของเพิ่ม',
--                'ไก่ตุ๋นเพิ่ม', 'ไข่', 'ไข่ต้ม', 'พิเศษ', 'แยกน้ำแข็ง'
--
-- This file is expected to FAIL until T2.3 adds the menu data.
begin;
select plan(40);

-- Price of one line through the single price function (T3.2), as
-- 'unit=<u> total=<t>' or '<SQLSTATE> <message>' (same as 04).
create function pg_temp.try_price(p_item text, p_variant_id bigint,
                                  p_options jsonb, p_quantity integer)
returns text language plpgsql as $$
declare r record; v_item bigint;
begin
  select id into strict v_item from public.menu_items where name = p_item;
  select * into strict r from public.price_line(v_item, p_variant_id, p_options, p_quantity);
  return format('unit=%s total=%s', r.unit_price, r.line_total);
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

-- Variant id by names; raises when not found exactly once.
create function pg_temp.variant_id(p_item text, p_variant text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select v2.id into strict v from public.menu_variants v2
  join public.menu_items i on i.id = v2.item_id
  where i.name = p_item and v2.name = p_variant;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: variant % / % not found exactly once', p_item, p_variant;
end $$;

-- {"option_id": .., "quantity": ..}; raises when the option is not found exactly once.
create function pg_temp.opt(p_group text, p_option text, p_quantity integer) returns jsonb
language plpgsql as $$
declare v bigint;
begin
  select o.id into strict v from public.options o
  join public.option_groups g on g.id = o.group_id
  where g.name = p_group and o.name = p_option;
  return jsonb_build_object('option_id', v, 'quantity', p_quantity);
exception when no_data_found or too_many_rows then
  raise exception 'test data: option % / % not found exactly once', p_group, p_option;
end $$;

-- ---------------------------------------------------------------------------
-- Categories
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select name from public.menu_categories $$,
  $$ values ('ก๋วยเตี๋ยว'),     -- SPEC 6.1
            ('เกาเหลา'),       -- SPEC 6.2
            ('ข้าว'),           -- SPEC 6.3
            ('เครื่องดื่ม'),     -- SPEC 6.5
            ('อาหารตามสั่ง') $$, -- SPEC 6.6
  'categories are exactly the five SPEC 6 sections'
);

-- ---------------------------------------------------------------------------
-- (ก) Variants and prices: (category, item, variant, price)
-- ---------------------------------------------------------------------------

-- SPEC 6.1 ก๋วยเตี๋ยว: 4 items x (ธรรมดา 50, พิเศษ 60)
select set_eq(
  $$ select c.name as category, i.name as item, v.name as variant, v.price
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'ก๋วยเตี๋ยว' $$,
  $$ select 'ก๋วยเตี๋ยว', m.menu, s.variant, s.price
     from (values ('ก๋วยเตี๋ยวไก่ตุ๋น'),
                  ('ก๋วยเตี๋ยวไก่ฉีก'),
                  ('ก๋วยเตี๋ยวน่องไก่'),
                  ('ก๋วยเตี๋ยวไก่ตุ๋นแห้ง')) as m(menu)
     cross join (values ('ธรรมดา', 50),
                        ('พิเศษ',  60)) as s(variant, price) $$,
  'SPEC 6.1: noodle soup variants and prices'
);

-- SPEC 6.2 เกาเหลา: 3 items x (ธรรมดา 55, พิเศษ 65)
select set_eq(
  $$ select c.name as category, i.name as item, v.name as variant, v.price
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'เกาเหลา' $$,
  $$ select 'เกาเหลา', m.menu, s.variant, s.price
     from (values ('เกาเหลาไก่ตุ๋น'),
                  ('เกาเหลาไก่ฉีก'),
                  ('เกาเหลาน่องไก่')) as m(menu)
     cross join (values ('ธรรมดา', 55),
                        ('พิเศษ',  65)) as s(variant, price) $$,
  'SPEC 6.2: kao lao variants and prices'
);

-- SPEC 6.3 ข้าวไก่ตุ๋น (ธรรมดา 50, พิเศษ 65) and ข้าวเปล่า (ราคาเดียว 10)
select set_eq(
  $$ select c.name as category, i.name as item, v.name as variant, v.price
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'ข้าว' $$,
  $$ values ('ข้าว', 'ข้าวไก่ตุ๋น', 'ธรรมดา',    50),
            ('ข้าว', 'ข้าวไก่ตุ๋น', 'พิเศษ',     65),
            ('ข้าว', 'ข้าวเปล่า',   'ราคาเดียว', 10) $$,
  'SPEC 6.3: chicken rice and plain rice variants and prices'
);

-- SPEC 6.5 เครื่องดื่ม: one price each
select set_eq(
  $$ select c.name as category, i.name as item, v.name as variant, v.price
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'เครื่องดื่ม' $$,
  $$ values ('เครื่องดื่ม', 'น้ำลำไย', 'ราคาเดียว', 25),
            ('เครื่องดื่ม', 'ชาไทย',   'ราคาเดียว', 25),
            ('เครื่องดื่ม', 'น้ำเปล่าขวด',     'ราคาเดียว', 10) $$,
  'SPEC 6.5: drink prices'
);

-- SPEC 6.6 อาหารตามสั่ง
select set_eq(
  $$ select c.name as category, i.name as item, v.name as variant, v.price
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'อาหารตามสั่ง' $$,
  $$ -- SPEC 6.6 กลุ่มผัด + กลุ่มสุกี้/ราดหน้า/ต้มยำ/ยำ: 15 items x 8 variants
     select 'อาหารตามสั่ง', m.menu, s.variant, s.price
     from (values -- กลุ่มผัด
                  ('กะเพรา'), ('ผัดคะน้า'), ('ผัดผักบุ้ง'), ('ผัดผงกะหรี่'),
                  ('ผัดพริกแกง'), ('ข้าวผัด'), ('ผัดมาม่า'), ('ผัดซีอิ๊ว'),
                  -- กลุ่มสุกี้/ราดหน้า/ต้มยำ/ยำ
                  ('สุกี้น้ำ'), ('สุกี้แห้ง'), ('ราดหน้า'), ('ต้มยำน้ำข้น'),
                  ('ต้มยำน้ำใส'), ('ยำวุ้นเส้น'), ('ยำมาม่า')) as m(menu)
     cross join (values ('หมูสับ',  60),
                        ('หมูชิ้น', 60),
                        ('ไก่',     60),
                        ('ตับ',     60),   -- 15 พ.ย. 2026 (was 50)
                        ('หมูกรอบ', 70),
                        ('ทะเล',    70),
                        ('กุ้ง',     70),
                        ('หมึก',    70)) as s(variant, price)
     union all
     -- SPEC 6.6 ต้มยำรวมมิตร: ทะเล 70 only (ตับ removed 15 พ.ย. 2026)
     select 'อาหารตามสั่ง', 'ต้มยำรวมมิตร', 'ทะเล', 70
     union all
     -- SPEC 6.6 ข้าวราคาเดียว: แบบเดียว 60
     select 'อาหารตามสั่ง', m.menu, 'ราคาเดียว', 60
     from (values ('ข้าวหมูกระเทียม'), ('ข้าวไก่กระเทียม'), ('ข้าวไข่เจียวหมูสับ'),
                  ('ข้าวต้มหมูสับ'), ('ต้มจืดหมูสับ')) as m(menu) $$,
  'SPEC 6.6: made-to-order variants and prices'
);

-- ---------------------------------------------------------------------------
-- (ข) Option groups of each item: (item, group, min_select, max_select)
-- ---------------------------------------------------------------------------

-- SPEC 6.1: เส้น required 1; ผัก 0-3; ของเพิ่ม (6.4); ไข่ต้ม (15 พ.ย. 2026)
select set_eq(
  $$ select i.name as item, g.name as grp, g.min_select, g.max_select
     from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'ก๋วยเตี๋ยว' $$,
  $$ select m.menu, s.grp, s.min_select, s.max_select
     from (values ('ก๋วยเตี๋ยวไก่ตุ๋น'),
                  ('ก๋วยเตี๋ยวไก่ฉีก'),
                  ('ก๋วยเตี๋ยวน่องไก่'),
                  ('ก๋วยเตี๋ยวไก่ตุ๋นแห้ง')) as m(menu)
     cross join (values ('เส้น',          1, 1),
                        ('ผักก๋วยเตี๋ยว', 0, 3),
                        ('ของเพิ่ม',      0, 5),
                        ('ไข่ต้ม',        0, 1)) as s(grp, min_select, max_select) $$,
  'SPEC 6.1: noodle soups offer noodle (required), vegetables, extras and boiled egg'
);

-- SPEC 6.2: ของเพิ่ม and ไข่ต้ม (no vegetables)
select set_eq(
  $$ select i.name as item, g.name as grp, g.min_select, g.max_select
     from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'เกาเหลา' $$,
  $$ select m.menu, s.grp, s.min_select, s.max_select
     from (values ('เกาเหลาไก่ตุ๋น'),
                  ('เกาเหลาไก่ฉีก'),
                  ('เกาเหลาน่องไก่')) as m(menu)
     cross join (values ('ของเพิ่ม', 0, 5),
                        ('ไข่ต้ม',   0, 1)) as s(grp, min_select, max_select) $$,
  'SPEC 6.2: kao lao offers extras and boiled egg only'
);

-- SPEC 6.3: ข้าวไก่ตุ๋น has ผัก (คะน้า), ของเพิ่ม, ไก่ตุ๋นเพิ่ม, ไข่, ไข่ต้ม;
--           ข้าวเปล่า has ไข่ต้ม only (15 พ.ย. 2026)
select set_eq(
  $$ select i.name as item, g.name as grp, g.min_select, g.max_select
     from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'ข้าว' $$,
  $$ values ('ข้าวไก่ตุ๋น', 'ผักข้าวไก่ตุ๋น', 0, 1),
            ('ข้าวไก่ตุ๋น', 'ของเพิ่ม',       0, 5),
            ('ข้าวไก่ตุ๋น', 'ไก่ตุ๋นเพิ่ม',    0, 1),
            ('ข้าวไก่ตุ๋น', 'ไข่',            0, 2),
            ('ข้าวไก่ตุ๋น', 'ไข่ต้ม',         0, 1),
            ('ข้าวเปล่า',   'ไข่ต้ม',         0, 1) $$,
  'SPEC 6.3: chicken rice option groups; plain rice has boiled egg only'
);

-- SPEC 6.5: แยกน้ำแข็ง (optional) for น้ำลำไย and ชาไทย only
select set_eq(
  $$ select i.name as item, g.name as grp, g.min_select, g.max_select
     from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'เครื่องดื่ม' $$,
  $$ values ('น้ำลำไย', 'แยกน้ำแข็ง', 0, 1),
            ('ชาไทย',   'แยกน้ำแข็ง', 0, 1) $$,
  'SPEC 6.5: separate-ice option for longan and Thai tea only'
);

-- SPEC 6.6: พิเศษ and ไข่ต้ม on every dish; ไข่ (ดาว/เจียว) on every dish
--           except the ต้ม dishes and ข้าวต้มหมูสับ / สุกี้น้ำ (15 พ.ย. 2026)
select set_eq(
  $$ select i.name as item, g.name as grp, g.min_select, g.max_select
     from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     join public.menu_categories c on c.id = i.category_id
     where c.name = 'อาหารตามสั่ง' $$,
  $$ -- พิเศษ +10: ทุกจานตามสั่ง (รวมข้าวราคาเดียวและต้มจืดหมูสับ), 21 items
     select m.menu, 'พิเศษ' as grp, 0 as min_select, 1 as max_select
     from (values ('กะเพรา'), ('ผัดคะน้า'), ('ผัดผักบุ้ง'), ('ผัดผงกะหรี่'),
                  ('ผัดพริกแกง'), ('ข้าวผัด'), ('ผัดมาม่า'), ('ผัดซีอิ๊ว'),
                  ('สุกี้น้ำ'), ('สุกี้แห้ง'), ('ราดหน้า'), ('ต้มยำน้ำข้น'),
                  ('ต้มยำน้ำใส'), ('ยำวุ้นเส้น'), ('ยำมาม่า'),
                  ('ต้มยำรวมมิตร'),
                  ('ข้าวหมูกระเทียม'), ('ข้าวไก่กระเทียม'), ('ข้าวไข่เจียวหมูสับ'),
                  ('ข้าวต้มหมูสับ'), ('ต้มจืดหมูสับ')) as m(menu)
     union all
     -- ไข่ดาว/ไข่เจียว: ทุกจาน ยกเว้นเมนูต้ม (ต้มยำน้ำข้น, ต้มยำน้ำใส,
     -- ต้มยำรวมมิตร, ต้มจืดหมูสับ) และยกเว้นข้าวต้มหมูสับ / สุกี้น้ำ
     -- (ยืนยัน 15 พ.ย. 2026: สองจานนี้ไม่ใส่ไข่ดาว/ไข่เจียว), 15 items
     select m.menu, 'ไข่', 0, 2
     from (values ('กะเพรา'), ('ผัดคะน้า'), ('ผัดผักบุ้ง'), ('ผัดผงกะหรี่'),
                  ('ผัดพริกแกง'), ('ข้าวผัด'), ('ผัดมาม่า'), ('ผัดซีอิ๊ว'),
                  ('สุกี้แห้ง'), ('ราดหน้า'), ('ยำวุ้นเส้น'), ('ยำมาม่า'),
                  ('ข้าวหมูกระเทียม'), ('ข้าวไก่กระเทียม'), ('ข้าวไข่เจียวหมูสับ')) as m(menu)
     union all
     -- ไข่ต้ม +10 (15 พ.ย. 2026): ทุกจานตามสั่ง รวมเมนูต้ม, 21 items
     select m.menu, 'ไข่ต้ม', 0, 1
     from (values ('กะเพรา'), ('ผัดคะน้า'), ('ผัดผักบุ้ง'), ('ผัดผงกะหรี่'),
                  ('ผัดพริกแกง'), ('ข้าวผัด'), ('ผัดมาม่า'), ('ผัดซีอิ๊ว'),
                  ('สุกี้น้ำ'), ('สุกี้แห้ง'), ('ราดหน้า'), ('ต้มยำน้ำข้น'),
                  ('ต้มยำน้ำใส'), ('ยำวุ้นเส้น'), ('ยำมาม่า'),
                  ('ต้มยำรวมมิตร'),
                  ('ข้าวหมูกระเทียม'), ('ข้าวไก่กระเทียม'), ('ข้าวไข่เจียวหมูสับ'),
                  ('ข้าวต้มหมูสับ'), ('ต้มจืดหมูสับ')) as m(menu) $$,
  'SPEC 6.6: made-to-order option groups (special, fried / omelette egg, boiled egg)'
);

-- ---------------------------------------------------------------------------
-- Option groups themselves: (group, min_select, max_select)
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select name, min_select, max_select from public.option_groups $$,
  $$ values ('เส้น',           1, 1),  -- SPEC 6.1 บังคับเลือก 1
            ('ผักก๋วยเตี๋ยว',  0, 3),  -- SPEC 6.1 ไม่บังคับ 0-3
            ('ผักข้าวไก่ตุ๋น', 0, 1),  -- SPEC 6.3 คะน้าอย่างเดียว
            ('ไก่ตุ๋นเพิ่ม',    0, 1),  -- SPEC 6.3
            ('ไข่',            0, 2),  -- SPEC 6.3 / 6.6 ไข่ดาว + ไข่เจียว ได้ทั้งคู่
            ('ของเพิ่ม',       0, 5),  -- SPEC 6.4 เลือกได้ทั้ง 5 อย่าง
            ('แยกน้ำแข็ง',     0, 1),  -- SPEC 6.5 ไม่บังคับ
            ('พิเศษ',          0, 1),  -- SPEC 6.6
            ('ไข่ต้ม',         0, 1)   -- 15 พ.ย. 2026 (replaces ไข่ (รอยืนยัน))
  $$,
  'option groups are exactly the nine expected groups'
);

-- ---------------------------------------------------------------------------
-- (ค) Options in each group: (group, option, price_delta, max_quantity, is_default)
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select g.name as grp, o.name as option, o.price_delta, o.max_quantity, o.is_default
     from public.options o
     join public.option_groups g on g.id = o.group_id $$,
  $$ values
     -- SPEC 6.1 เส้น (+0)
     ('เส้น', 'เส้นเล็ก',  0, 1, false),
     ('เส้น', 'เส้นใหญ่',  0, 1, false),
     ('เส้น', 'หมี่ขาว',   0, 1, false),
     ('เส้น', 'บะหมี่',    0, 1, false),
     ('เส้น', 'มาม่า',     0, 1, false),
     ('เส้น', 'วุ้นเส้น',  0, 1, false),
     -- SPEC 6.1 ผัก (+0) ใส่ไว้ก่อนทั้งหมด
     ('ผักก๋วยเตี๋ยว', 'คะน้า',   0, 1, true),
     ('ผักก๋วยเตี๋ยว', 'ถั่วงอก', 0, 1, true),
     ('ผักก๋วยเตี๋ยว', 'มะระ',    0, 1, true),
     -- SPEC 6.3 ผัก คะน้าอย่างเดียว (+0) ใส่ไว้ก่อน
     ('ผักข้าวไก่ตุ๋น', 'คะน้า',  0, 1, true),
     -- SPEC 6.3 ไก่ตุ๋นเพิ่ม +30 ต่อชิ้น สูงสุด 3 ชิ้น
     ('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 30, 3, false),
     -- SPEC 6.3 / 6.6 ไข่ดาว +10, ไข่เจียว +10 อย่างละไม่เกิน 1
     ('ไข่', 'ไข่ดาว',   10, 1, false),
     ('ไข่', 'ไข่เจียว', 10, 1, false),
     -- SPEC 6.4 ของเพิ่ม สูงสุดต่อจาน 1 ชิ้น
     ('ของเพิ่ม', 'น่อง',         15, 1, false),
     ('ของเพิ่ม', 'ขา (ตีนไก่)',  10, 1, false),
     ('ของเพิ่ม', 'เลือด',        10, 1, false),
     ('ของเพิ่ม', 'ไก่ฉีก',       10, 1, false),
     ('ของเพิ่ม', 'ข้อ',          10, 1, false),
     -- SPEC 6.5 แยกน้ำแข็ง (+0)
     ('แยกน้ำแข็ง', 'แยกน้ำแข็ง', 0, 1, false),
     -- SPEC 6.6 พิเศษ +10 ไม่เกิน 1
     ('พิเศษ', 'พิเศษ', 10, 1, false),
     -- 15 พ.ย. 2026: ไข่ต้ม +10 ไม่เกิน 1 ฟองต่อจาน
     ('ไข่ต้ม', 'ไข่ต้ม', 10, 1, false)
  $$,
  'options: prices, max pieces per dish and pre-selected flags match SPEC 6'
);

-- ---------------------------------------------------------------------------
-- (ง) needs_confirm: nothing is left unconfirmed. The only flagged row was
-- the group 'ไข่ (รอยืนยัน)', removed when the egg question was answered
-- (15 พ.ย. 2026). The mechanism itself is tested with fixtures in 02 / 04.
-- ---------------------------------------------------------------------------
select is_empty(
  $$ select 'menu_items', i.name from public.menu_items i where i.needs_confirm
     union all
     select 'menu_variants', i.name || ' / ' || v.name
     from public.menu_variants v join public.menu_items i on i.id = v.item_id
     where v.needs_confirm
     union all
     select 'option_groups', g.name from public.option_groups g where g.needs_confirm
     union all
     select 'options', g.name || ' / ' || o.name
     from public.options o join public.option_groups g on g.id = o.group_id
     where o.needs_confirm $$,
  'needs_confirm is false on every menu row (no group "ไข่ (รอยืนยัน)" any more)'
);

-- ---------------------------------------------------------------------------
-- (จ) is_available: every starting row is on sale (available / total)
-- ---------------------------------------------------------------------------
select is(
  (select format('items=%s/%s variants=%s/%s options=%s/%s',
     (select count(*) from public.menu_items where is_available),
     (select count(*) from public.menu_items),
     (select count(*) from public.menu_variants where is_available),
     (select count(*) from public.menu_variants),
     (select count(*) from public.options where is_available),
     (select count(*) from public.options))),
  'items=33/33 variants=146/146 options=21/21',
  'every item, variant and option starts as available'
);

-- ---------------------------------------------------------------------------
-- (ฉ) Row counts per table (no duplicates when the seed is run again)
--   items    4 + 3 + 2 + 3 + (15 + 1 + 5)               = 33
--   variants 8 + 6 + 3 + 3 + (120 + 1 + 5)              = 146  (ต้มยำรวมมิตร ตับ removed)
--   groups   see the option group list above            = 9    (- ไข่ (รอยืนยัน) + ไข่ต้ม)
--   options  6 + 3 + 1 + 1 + 2 + 5 + 1 + 1 + 1          = 21   (- 2 unconfirmed eggs + ไข่ต้ม)
--   links    (12 + 4) + (3 + 3) + (5 + 1) + 2 + (21 + 15 + 21) = 87
--            noodle      kao lao   rice      drinks made-to-order
--            (ไข่ต้ม on all 30 non-drink items; 2 unconfirmed-egg links removed)
-- ---------------------------------------------------------------------------
select is((select count(*)::int from public.menu_categories), 5,
  'menu_categories has 5 rows');
select is((select count(*)::int from public.menu_items), 33,
  'menu_items has 33 rows');
select is((select count(*)::int from public.menu_variants), 146,
  'menu_variants has 146 rows');
select is((select count(*)::int from public.option_groups), 9,
  'option_groups has 9 rows');
select is((select count(*)::int from public.options), 21,
  'options has 21 rows');
select is((select count(*)::int from public.menu_item_option_groups), 87,
  'menu_item_option_groups has 87 rows');

-- ---------------------------------------------------------------------------
-- (ช) "Not sold" spot checks. Each also checks that the items exist, so it
-- cannot pass on an empty menu.
-- ---------------------------------------------------------------------------

-- SPEC 6.6: ข้าวราคาเดียว ไม่มีตัวเลือกเนื้อ/ตับ
select is(
  (select format('items=%s meat_variants=%s',
     count(distinct i.id),
     count(v.id) filter (where v.name in ('หมูสับ', 'หมูชิ้น', 'ไก่', 'ตับ',
                                           'หมูกรอบ', 'ทะเล', 'กุ้ง', 'หมึก')))
   from public.menu_items i
   left join public.menu_variants v on v.item_id = i.id
   where i.name in ('ข้าวหมูกระเทียม', 'ข้าวไก่กระเทียม', 'ข้าวไข่เจียวหมูสับ',
                    'ข้าวต้มหมูสับ', 'ต้มจืดหมูสับ')),
  'items=5 meat_variants=0',
  'SPEC 6.6: single-price rice dishes have no meat variant (no ตับ, no หมูกรอบ)'
);

-- SPEC 6.6: ต้มยำรวมมิตร มีเฉพาะ ทะเล (ตับ removed 15 พ.ย. 2026)
select is(
  (select format('items=%s other_variants=%s',
     count(distinct i.id),
     count(v.id) filter (where v.name in ('หมูสับ', 'หมูชิ้น', 'ไก่', 'ตับ',
                                           'หมูกรอบ', 'กุ้ง', 'หมึก')))
   from public.menu_items i
   left join public.menu_variants v on v.item_id = i.id
   where i.name = 'ต้มยำรวมมิตร'),
  'items=1 other_variants=0',
  'SPEC 6.6: ต้มยำรวมมิตร has no ตับ / หมูสับ / หมูชิ้น / ไก่ / หมูกรอบ / กุ้ง / หมึก'
);

-- SPEC 6.3: ข้าวเปล่า ราคาเดียว (no พิเศษ variant; only the ไข่ต้ม group)
select is(
  (select format('items=%s variants=%s special_variant=%s groups=%s',
     count(distinct i.id),
     (select count(*) from public.menu_variants v
      join public.menu_items x on x.id = v.item_id where x.name = 'ข้าวเปล่า'),
     (select count(*) from public.menu_variants v
      join public.menu_items x on x.id = v.item_id
      where x.name = 'ข้าวเปล่า' and v.name = 'พิเศษ'),
     (select coalesce(string_agg(g.name, ','), '-') from public.menu_item_option_groups l
      join public.menu_items x on x.id = l.item_id
      join public.option_groups g on g.id = l.group_id where x.name = 'ข้าวเปล่า'))
   from public.menu_items i
   where i.name = 'ข้าวเปล่า'),
  'items=1 variants=1 special_variant=0 groups=ไข่ต้ม',
  'SPEC 6.3: plain rice has one price, no พิเศษ variant, only the ไข่ต้ม group'
);

-- SPEC 6.2: เกาเหลา ไม่มีตัวเลือกผัก
select is(
  (select format('items=%s vegetable_links=%s',
     count(distinct i.id),
     count(g.id) filter (where g.name in ('ผักก๋วยเตี๋ยว', 'ผักข้าวไก่ตุ๋น')))
   from public.menu_items i
   left join public.menu_item_option_groups l on l.item_id = i.id
   left join public.option_groups g on g.id = l.group_id
   where i.name in ('เกาเหลาไก่ตุ๋น', 'เกาเหลาไก่ฉีก', 'เกาเหลาน่องไก่')),
  'items=3 vegetable_links=0',
  'SPEC 6.2: kao lao has no vegetable group'
);

-- SPEC 6.6: เมนูต้ม ข้าวต้มหมูสับ และสุกี้น้ำ ใส่ไข่ดาว/ไข่เจียวไม่ได้
-- แต่ใส่ไข่ต้มได้ (15 พ.ย. 2026)
select is(
  (select format('items=%s egg_links=%s boiled_egg_links=%s',
     count(distinct i.id),
     count(g.id) filter (where g.name = 'ไข่'),
     count(g.id) filter (where g.name = 'ไข่ต้ม'))
   from public.menu_items i
   left join public.menu_item_option_groups l on l.item_id = i.id
   left join public.option_groups g on g.id = l.group_id
   where i.name in ('ต้มยำน้ำข้น', 'ต้มยำน้ำใส', 'ต้มยำรวมมิตร', 'ต้มจืดหมูสับ',
                    'ข้าวต้มหมูสับ', 'สุกี้น้ำ')),
  'items=6 egg_links=0 boiled_egg_links=6',
  'SPEC 6.6: the ต้ม dishes, ข้าวต้มหมูสับ and สุกี้น้ำ have no ไข่ดาว/ไข่เจียว group, but do have ไข่ต้ม'
);

-- SPEC 6.5 / 15 พ.ย. 2026: no drink offers ไข่ต้ม
select is(
  (select format('items=%s boiled_egg_links=%s',
     count(distinct i.id),
     count(g.id) filter (where g.name = 'ไข่ต้ม'))
   from public.menu_items i
   join public.menu_categories c on c.id = i.category_id and c.name = 'เครื่องดื่ม'
   left join public.menu_item_option_groups l on l.item_id = i.id
   left join public.option_groups g on g.id = l.group_id),
  'items=3 boiled_egg_links=0',
  'no drink has the ไข่ต้ม group'
);

-- SPEC 6.5: น้ำเปล่าขวด ไม่มีตัวเลือกแยกน้ำแข็ง
select is(
  (select format('items=%s ice_links=%s',
     count(distinct i.id),
     count(g.id) filter (where g.name = 'แยกน้ำแข็ง'))
   from public.menu_items i
   left join public.menu_item_option_groups l on l.item_id = i.id
   left join public.option_groups g on g.id = l.group_id
   where i.name = 'น้ำเปล่าขวด'),
  'items=1 ice_links=0',
  'SPEC 6.5: bottled water has no separate-ice option'
);

-- ---------------------------------------------------------------------------
-- SPEC 6.7 price-check examples: the data pieces each example uses.
-- The totals (135 and 60) belong to the price function and are tested in
-- T3.1; here each piece is read separately and nothing is added up.
-- ---------------------------------------------------------------------------

-- ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 ชิ้น + ไข่ดาว = 65 + (30 x 2) + 10
select is(
  (select format('variant=%s chicken=+%s max=%s fried_egg=+%s',
     (select v.price from public.menu_variants v
      join public.menu_items i on i.id = v.item_id
      where i.name = 'ข้าวไก่ตุ๋น' and v.name = 'พิเศษ'),
     (select o.price_delta from public.options o
      join public.menu_item_option_groups l on l.group_id = o.group_id
      join public.menu_items i on i.id = l.item_id
      where i.name = 'ข้าวไก่ตุ๋น' and o.name = 'ไก่ตุ๋นเพิ่ม'),
     (select o.max_quantity from public.options o
      join public.menu_item_option_groups l on l.group_id = o.group_id
      join public.menu_items i on i.id = l.item_id
      where i.name = 'ข้าวไก่ตุ๋น' and o.name = 'ไก่ตุ๋นเพิ่ม'),
     (select o.price_delta from public.options o
      join public.menu_item_option_groups l on l.group_id = o.group_id
      join public.menu_items i on i.id = l.item_id
      where i.name = 'ข้าวไก่ตุ๋น' and o.name = 'ไข่ดาว'))),
  'variant=65 chicken=+30 max=3 fried_egg=+10',
  'SPEC 6.7 example 1 pieces: ข้าวไก่ตุ๋น พิเศษ 65, ไก่ตุ๋นเพิ่ม +30 (up to 3), ไข่ดาว +10'
);

-- กะเพราตับพิเศษ = 60 + 10 (ตับ 60 since 15 พ.ย. 2026)
select is(
  (select format('variant=%s special=+%s',
     (select v.price from public.menu_variants v
      join public.menu_items i on i.id = v.item_id
      where i.name = 'กะเพรา' and v.name = 'ตับ'),
     (select o.price_delta from public.options o
      join public.menu_item_option_groups l on l.group_id = o.group_id
      join public.menu_items i on i.id = l.item_id
      where i.name = 'กะเพรา' and o.name = 'พิเศษ'))),
  'variant=60 special=+10',
  'SPEC 6.7 example 2 pieces: กะเพรา ตับ 60, พิเศษ +10'
);

-- ---------------------------------------------------------------------------
-- (ซ) Menu corrections of 15 พ.ย. 2026 through the price function
-- (price_line, T3.2). Expected prices are literals from the shop's board:
-- ตับ 60, พิเศษ +10, ไข่ต้ม +10 (max 1), ก๋วยเตี๋ยว/ข้าวไก่ตุ๋น ธรรมดา 50,
-- ข้าวต้มหมูสับ 60, ข้าวเปล่า 10.
-- ---------------------------------------------------------------------------
select is(
  pg_temp.try_price('กะเพรา', pg_temp.variant_id('กะเพรา', 'ตับ'), '[]', 1),
  'unit=60 total=60',
  'board: กะเพรา ตับ = 60');

select is(
  pg_temp.try_price('กะเพรา', pg_temp.variant_id('กะเพรา', 'ตับ'),
                    jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', 1)), 1),
  'unit=70 total=70',
  'board: กะเพรา ตับ + พิเศษ = 70');

-- เส้น is required for noodle soup (min 1), so a noodle (+0) is picked.
select is(
  pg_temp.try_price('ก๋วยเตี๋ยวไก่ตุ๋น', pg_temp.variant_id('ก๋วยเตี๋ยวไก่ตุ๋น', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('เส้น', 'เส้นเล็ก', 1),
                                      pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', 1)), 1),
  'unit=60 total=60',
  'board: ก๋วยเตี๋ยวไก่ตุ๋น ธรรมดา (เส้นเล็ก) + ไข่ต้ม = 60');

select is(
  pg_temp.try_price('ข้าวไก่ตุ๋น', pg_temp.variant_id('ข้าวไก่ตุ๋น', 'ธรรมดา'),
                    jsonb_build_array(pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', 1)), 1),
  'unit=60 total=60',
  'board: ข้าวไก่ตุ๋น ธรรมดา + ไข่ต้ม = 60');

select is(
  pg_temp.try_price('ข้าวต้มหมูสับ', pg_temp.variant_id('ข้าวต้มหมูสับ', 'ราคาเดียว'),
                    jsonb_build_array(pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', 1)), 1),
  'unit=70 total=70',
  'board: ข้าวต้มหมูสับ + ไข่ต้ม = 70');

select is(
  pg_temp.try_price('ข้าวเปล่า', pg_temp.variant_id('ข้าวเปล่า', 'ราคาเดียว'),
                    jsonb_build_array(pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', 1)), 1),
  'unit=20 total=20',
  'board: ข้าวเปล่า + ไข่ต้ม = 20');

select is(
  pg_temp.try_price('ข้าวต้มหมูสับ', pg_temp.variant_id('ข้าวต้มหมูสับ', 'ราคาเดียว'),
                    jsonb_build_array(pg_temp.opt('ไข่', 'ไข่ดาว', 1)), 1),
  'P0001 option_not_on_item',
  'board: ข้าวต้มหมูสับ + ไข่ดาว is rejected (option_not_on_item)');

select is(
  pg_temp.try_price('ชาไทย', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
                    jsonb_build_array(pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', 1)), 1),
  'P0001 option_not_on_item',
  'board: ชาไทย + ไข่ต้ม is rejected (option_not_on_item)');

-- ต้มยำรวมมิตร ตับ: the row is deleted, so a customer can only send an id
-- that is not a variant of ต้มยำรวมมิตร (the old id, or another item's ตับ).
-- Before the change this priced at 50.
select is(
  pg_temp.try_price('ต้มยำรวมมิตร',
    coalesce((select v.id from public.menu_variants v
              join public.menu_items i on i.id = v.item_id
              where i.name = 'ต้มยำรวมมิตร' and v.name = 'ตับ'),
             pg_temp.variant_id('กะเพรา', 'ตับ')),
    '[]', 1),
  'P0001 variant_not_sold',
  'board: ต้มยำรวมมิตร ตับ is rejected (variant_not_sold)');

select is(
  pg_temp.try_price('ข้าวต้มหมูสับ', pg_temp.variant_id('ข้าวต้มหมูสับ', 'ราคาเดียว'),
                    jsonb_build_array(pg_temp.opt('ไข่ต้ม', 'ไข่ต้ม', 2)), 1),
  'P0001 option_quantity_over_max',
  'board: 2 ไข่ต้ม on one dish is rejected (option_quantity_over_max, max 1)');

select * from finish();
rollback;
