-- Pictures for 12 more dishes (20261228200000_menu_pictures.sql). RED until
-- that migration. Run with: npm run test:db
--
--   1. the 12 dishes, one each, have their own file; the six older pictures
--      stay as they were; nothing else has one
--   2. the REAL migration run again (its text is read from
--      supabase_migrations, where the CLI records what it applied) keeps a
--      picture the shop has set, old or new, and fills only an empty one
begin;
select plan(8);

create temp table twelve (category text, item text, image_path text);
insert into twelve values
  ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ฉีก',    'noodle-shred.webp'),
  ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวน่องไก่',   'noodle-drum.webp'),
  ('เกาเหลา',      'เกาเหลาไก่ตุ๋น',     'kaolao-tun.webp'),
  ('เกาเหลา',      'เกาเหลาไก่ฉีก',      'kaolao-shred.webp'),
  ('เกาเหลา',      'เกาเหลาน่องไก่',     'kaolao-drum.webp'),
  ('ข้าว',         'ข้าวเปล่า',          'rice-plain.webp'),
  ('เครื่องดื่ม',   'น้ำเปล่าขวด',        'water.webp'),
  ('อาหารตามสั่ง', 'ผัดคะน้า',           'kana.webp'),
  ('อาหารตามสั่ง', 'ผัดผักบุ้ง',          'pakboong.webp'),
  ('อาหารตามสั่ง', 'ข้าวผัด',            'fried-rice.webp'),
  ('อาหารตามสั่ง', 'ข้าวไข่เจียวหมูสับ',  'omelet-rice.webp'),
  ('อาหารตามสั่ง', 'ข้าวไก่กระเทียม',    'garlic-chicken.webp');
create temp table six (category text, item text, image_path text);
insert into six values
  ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ตุ๋น',    'noodle-soup.webp'),
  ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ตุ๋นแห้ง', 'noodle-dry.webp'),
  ('ข้าว',         'ข้าวไก่ตุ๋น',         'rice-chicken.webp'),
  ('อาหารตามสั่ง', 'กะเพรา',             'kaprao.webp'),
  ('เครื่องดื่ม',   'น้ำลำไย',            'longan.webp'),
  ('เครื่องดื่ม',   'ชาไทย',              'thai-tea.webp');

create temp view pictures as
  select c.name::text as category, i.name::text as item, i.image_path::text
    from public.menu_items i join public.menu_categories c on c.id = i.category_id
   where i.image_path is not null;

create function pg_temp.migrate() returns void language plpgsql as $f$
declare s text;
begin
  for s in select unnest(statements) from supabase_migrations.schema_migrations where name = 'menu_pictures'
  loop
    execute s;
  end loop;
end $f$;

-- ---------------------------------------------------------------------------
-- 1. The data
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from supabase_migrations.schema_migrations where name = 'menu_pictures'), 1,
  'the migration is applied (and its text can be run again below)');
select results_eq(
  $$ select t.item, (select count(*)::int from public.menu_items i join public.menu_categories c on c.id = i.category_id
                      where c.name = t.category and i.name = t.item)
       from twelve t order by t.item $$,
  $$ select item, 1 from twelve order by item $$,
  'each of the 12 names is exactly one dish');
select set_eq(
  $$ select p.* from pictures p join twelve t using (category, item) $$,
  $$ select * from twelve $$,
  'the 12 dishes have their own pictures');
select set_eq(
  $$ select p.* from pictures p join six s using (category, item) $$,
  $$ select * from six $$,
  'the six older pictures did not change');
select is((select count(*)::int from pictures), 18, 'no other dish has a picture');

-- ---------------------------------------------------------------------------
-- 2. Run again
-- ---------------------------------------------------------------------------
update public.menu_items set image_path = 'shop-own.webp' where name in ('ข้าวผัด', 'กะเพรา');
update public.menu_items set image_path = null where name in ('ผัดคะน้า', 'ชาไทย');
select lives_ok($$ select pg_temp.migrate() $$, 'the migration runs again');
select results_eq(
  $$ select name::text, image_path::text from public.menu_items where name in ('ข้าวผัด', 'กะเพรา') order by name $$,
  $$ select n, 'shop-own.webp' from (values ('ข้าวผัด'), ('กะเพรา')) v(n) order by n $$,
  'a picture the shop has set is kept');
select is(
  (select array_agg(image_path::text order by id desc) from public.menu_items where name in ('ผัดคะน้า', 'ชาไทย')),
  array['kana.webp', null],
  'an empty one of the 12 is filled, an empty one of the six is not touched');

select * from finish();
rollback;
