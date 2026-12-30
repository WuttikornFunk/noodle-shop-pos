-- Dish names (owner's decision 15 Nov 2026), RED until the migration.
-- Run with: npm run test:db
--
-- In the category อาหารตามสั่ง only:
--   คะน้า  -> ผัดคะน้า
--   ผักบุ้ง -> ผัดผักบุ้ง
-- The dish keeps its row (id), variants, prices and option groups. The
-- vegetable OPTION คะน้า (groups ผักก๋วยเตี๋ยว, ผักข้าวไก่ตุ๋น) is a
-- different thing and is not touched.
begin;
select plan(12);

create function pg_temp.item_ids(p_name text) returns bigint[]
language sql as $$
  select coalesce(array_agg(i.id order by i.id), '{}')
  from public.menu_items i
  join public.menu_categories c on c.id = i.category_id
  where c.name = 'อาหารตามสั่ง' and i.name = p_name
$$;

-- 1-4. New names exactly once, old names gone, in อาหารตามสั่ง.
select is(cardinality(pg_temp.item_ids('ผัดคะน้า')), 1, 'อาหารตามสั่ง has ผัดคะน้า once');
select is(cardinality(pg_temp.item_ids('ผัดผักบุ้ง')), 1, 'อาหารตามสั่ง has ผัดผักบุ้ง once');
select is(cardinality(pg_temp.item_ids('คะน้า')), 0, 'no dish named คะน้า in อาหารตามสั่ง');
select is(cardinality(pg_temp.item_ids('ผักบุ้ง')), 0, 'no dish named ผักบุ้ง in อาหารตามสั่ง');

-- 5-6. Variants and prices unchanged (SPEC 6.6 กลุ่มผัด, literals).
select results_eq(
  $$ select v.name, v.price, v.is_available
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     where i.name = 'ผัดคะน้า'
     order by v.sort_order, v.id $$,
  $$ values ('หมูสับ', 60, true), ('หมูชิ้น', 60, true), ('ไก่', 60, true), ('ตับ', 60, true),
            ('หมูกรอบ', 70, true), ('ทะเล', 70, true), ('กุ้ง', 70, true), ('หมึก', 70, true) $$,
  'ผัดคะน้า keeps its 8 variants and prices');
select results_eq(
  $$ select v.name, v.price, v.is_available
     from public.menu_variants v
     join public.menu_items i on i.id = v.item_id
     where i.name = 'ผัดผักบุ้ง'
     order by v.sort_order, v.id $$,
  $$ values ('หมูสับ', 60, true), ('หมูชิ้น', 60, true), ('ไก่', 60, true), ('ตับ', 60, true),
            ('หมูกรอบ', 70, true), ('ทะเล', 70, true), ('กุ้ง', 70, true), ('หมึก', 70, true) $$,
  'ผัดผักบุ้ง keeps its 8 variants and prices');

-- 7-8. Option groups unchanged (same as กะเพรา: พิเศษ, ไข่, ไข่ต้ม).
select results_eq(
  $$ select g.name from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     where i.name = 'ผัดคะน้า' order by l.sort_order, g.id $$,
  $$ values ('พิเศษ'), ('ไข่'), ('ไข่ต้ม') $$,
  'ผัดคะน้า keeps its option groups');
select results_eq(
  $$ select g.name from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     where i.name = 'ผัดผักบุ้ง' order by l.sort_order, g.id $$,
  $$ values ('พิเศษ'), ('ไข่'), ('ไข่ต้ม') $$,
  'ผัดผักบุ้ง keeps its option groups');

-- 9-10. The vegetable option คะน้า is untouched.
select results_eq(
  $$ select g.name, o.name, o.price_delta, o.is_default
     from public.options o join public.option_groups g on g.id = o.group_id
     where o.name = 'คะน้า' order by g.name collate "C" $$,
  $$ values ('ผักก๋วยเตี๋ยว', 'คะน้า', 0, true), ('ผักข้าวไก่ตุ๋น', 'คะน้า', 0, true) $$,
  'the vegetable option คะน้า is still in both vegetable groups');
select is((select count(*)::int from public.options where name in ('ผัดคะน้า', 'ผัดผักบุ้ง')), 0,
  'no option was renamed');

-- 11-12. Still 21 dishes in อาหารตามสั่ง, still 33 in all (nothing added or lost).
select is((select count(*)::int from public.menu_items i
           join public.menu_categories c on c.id = i.category_id
           where c.name = 'อาหารตามสั่ง'), 21, 'อาหารตามสั่ง still has 21 dishes');
select is((select count(*)::int from public.menu_items), 33, 'still 33 dishes in all');

select * from finish();
rollback;
