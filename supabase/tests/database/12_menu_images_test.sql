-- T5.2: dish photos for the customer menu page. RED until the
-- menu_images migration. Run with: npm run test:db
--
-- Agreed design (project owner, T5.2):
--   * Photos are static files in public/menu/ of the web app. The database
--     only stores the FILE NAME in menu_items.image_path (text, null = no
--     photo). The page builds the URL itself: /menu/{image_path}.
--   * Check constraint: a bare file name ^[a-z0-9-]+\.webp$, so nobody can
--     store a path ('../x.webp'), an outside URL ('https://x/y.webp'),
--     another format ('a.png') or upper case ('A.webp').
--   * Set by item NAME (never by id), only where image_path is still null:
--       ก๋วยเตี๋ยวไก่ตุ๋น     noodle-soup.webp
--       ก๋วยเตี๋ยวไก่ตุ๋นแห้ง  noodle-dry.webp
--       ข้าวไก่ตุ๋น          rice-chicken.webp
--       กะเพรา              kaprao.webp
--       น้ำลำไย       longan.webp
--       ชาไทย         thai-tea.webp
--     12 more since 20261228200000 (39_menu_pictures_test.sql); every other
--     item: null.
--   * Readable by customers under the table's existing access (public read
--     policy + table-level SELECT for anon and authenticated, T2.1).
begin;
select plan(16);

-- ---------------------------------------------------------------------------
-- 1. Column
-- ---------------------------------------------------------------------------
select has_column('public', 'menu_items', 'image_path', 'menu_items.image_path exists');
select col_type_is('public', 'menu_items', 'image_path', 'text', 'menu_items.image_path is text');
select col_is_null('public', 'menu_items', 'image_path', 'menu_items.image_path may be null (no photo)');

-- ---------------------------------------------------------------------------
-- 2. Constraint: a bare .webp file name only (23514 = check_violation)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ update public.menu_items set image_path = '../x.webp' where name = 'ผัดคะน้า' $$,
  '23514', null, 'rejects a path: ../x.webp');
select throws_ok(
  $$ update public.menu_items set image_path = 'https://x/y.webp' where name = 'ผัดคะน้า' $$,
  '23514', null, 'rejects an outside URL: https://x/y.webp');
select throws_ok(
  $$ update public.menu_items set image_path = 'a.png' where name = 'ผัดคะน้า' $$,
  '23514', null, 'rejects another format: a.png');
select throws_ok(
  $$ update public.menu_items set image_path = 'A.webp' where name = 'ผัดคะน้า' $$,
  '23514', null, 'rejects upper case: A.webp');
select lives_ok(
  $$ update public.menu_items set image_path = 'kana-2.webp' where name = 'ผัดคะน้า' $$,
  'accepts a bare lower-case name with digits and a dash: kana-2.webp');
-- undo, so the counts below see the migration's data
update public.menu_items set image_path = 'kana.webp' where name = 'ผัดคะน้า';

-- ---------------------------------------------------------------------------
-- 3. Data: the six photos and the 12 later ones, by item name; everything else null
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select c.name as category, i.name as item, i.image_path
       from public.menu_items i join public.menu_categories c on c.id = i.category_id
      where i.image_path is not null $$,
  $$ values ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ตุ๋น',     'noodle-soup.webp'),
            ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ตุ๋นแห้ง',  'noodle-dry.webp'),
            ('ข้าว',         'ข้าวไก่ตุ๋น',          'rice-chicken.webp'),
            ('อาหารตามสั่ง', 'กะเพรา',              'kaprao.webp'),
            ('เครื่องดื่ม',   'น้ำลำไย',       'longan.webp'),
            ('เครื่องดื่ม',   'ชาไทย',         'thai-tea.webp'),
            ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ฉีก',      'noodle-shred.webp'),
            ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวน่องไก่',     'noodle-drum.webp'),
            ('เกาเหลา',      'เกาเหลาไก่ตุ๋น',       'kaolao-tun.webp'),
            ('เกาเหลา',      'เกาเหลาไก่ฉีก',        'kaolao-shred.webp'),
            ('เกาเหลา',      'เกาเหลาน่องไก่',       'kaolao-drum.webp'),
            ('ข้าว',         'ข้าวเปล่า',            'rice-plain.webp'),
            ('เครื่องดื่ม',   'น้ำเปล่าขวด',          'water.webp'),
            ('อาหารตามสั่ง', 'ผัดคะน้า',             'kana.webp'),
            ('อาหารตามสั่ง', 'ผัดผักบุ้ง',            'pakboong.webp'),
            ('อาหารตามสั่ง', 'ข้าวผัด',              'fried-rice.webp'),
            ('อาหารตามสั่ง', 'ข้าวไข่เจียวหมูสับ',    'omelet-rice.webp'),
            ('อาหารตามสั่ง', 'ข้าวไก่กระเทียม',      'garlic-chicken.webp') $$,
  'exactly the 18 agreed items have a photo, each with its own file');
select is(
  (select count(*)::int from public.menu_items where image_path is null), 15,
  'the other 15 of the 33 items have no photo (null)');

-- ---------------------------------------------------------------------------
-- 4. Customers can read it (anon), and so can a logged-in non-staff user
-- ---------------------------------------------------------------------------
select ok(has_column_privilege('anon', 'public.menu_items', 'image_path', 'SELECT'),
  'anon has SELECT on menu_items.image_path');
select ok(not has_column_privilege('anon', 'public.menu_items', 'image_path', 'UPDATE'),
  'anon has no UPDATE on menu_items.image_path');

insert into auth.users (id, email) values
  ('52525252-0000-0000-0000-000000000001', 't52-not-staff@test.local');

do $$
begin
  set local role anon;
  perform set_config('t52.anon_kaprao',
    (select image_path from public.menu_items where name = 'กะเพรา'), true);
  perform set_config('t52.anon_count',
    (select count(*)::text from public.menu_items where image_path is not null), true);
  reset role;
exception when others then
  reset role;
  perform set_config('t52.anon_kaprao', 'ERROR ' || sqlstate, true);
  perform set_config('t52.anon_count', 'ERROR ' || sqlstate, true);
end $$;

select is(current_setting('t52.anon_kaprao'), 'kaprao.webp', 'anon reads image_path of กะเพรา');
select is(current_setting('t52.anon_count'), '18', 'anon sees all 18 photos');

do $$
begin
  set local role authenticated;
  perform set_config('request.jwt.claim.sub', '52525252-0000-0000-0000-000000000001', true);
  perform set_config('t52.user_longan',
    (select image_path from public.menu_items where name = 'น้ำลำไย'), true);
  reset role;
exception when others then
  reset role;
  perform set_config('t52.user_longan', 'ERROR ' || sqlstate, true);
end $$;

select is(current_setting('t52.user_longan'), 'longan.webp',
  'a logged-in non-staff user reads image_path too (same public view)');

-- ---------------------------------------------------------------------------
-- 5. anon still cannot write it (table privileges unchanged)
-- ---------------------------------------------------------------------------
do $$
begin
  set local role anon;
  update public.menu_items set image_path = 'x.webp' where name = 'กะเพรา';
  reset role;
  perform set_config('t52.anon_write', 'ok', true);
exception when others then
  reset role;
  perform set_config('t52.anon_write', sqlstate, true);
end $$;

select is(
  (select image_path from public.menu_items where name = 'กะเพรา'), 'kaprao.webp',
  'anon update of image_path changes nothing (data compared after the attempt)');

select * from finish();
rollback;
