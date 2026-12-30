-- T2.1: menu schema (one variant + optional options) and read-only access.
-- Run with: npm run test:db
--
-- Fixture data below is invented for the test (not the real menu, see T2.3)
-- and is rolled back at the end. Names start with 't21-' / 'd21-' so the
-- assertions ignore any seed data that later tasks add.
--
-- Users are simulated the same way as 01_staff_roles_test.sql:
--   set local role authenticated|anon;
--   set local request.jwt.claim.sub = '<uuid>';
-- Attempts made as anon/authenticated run inside DO blocks that record the
-- result (or the SQLSTATE) with set_config(); assertions run as postgres.
-- Write attempts are judged by the data afterwards, not by an error
-- (SPEC 10).
begin;
select plan(44);

-- ---------------------------------------------------------------------------
-- Structure
-- ---------------------------------------------------------------------------
select has_table('public', 'menu_categories', 'table public.menu_categories exists');
select has_table('public', 'menu_items', 'table public.menu_items exists');
select has_table('public', 'menu_variants', 'table public.menu_variants exists');
select has_table('public', 'option_groups', 'table public.option_groups exists');
select has_table('public', 'options', 'table public.options exists');
select has_table('public', 'menu_item_option_groups', 'table public.menu_item_option_groups exists');

select is(
  array(
    select t.name
    from unnest(array['menu_categories', 'menu_items', 'menu_variants',
                      'option_groups', 'options', 'menu_item_option_groups']) as t(name)
    where not exists (
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = t.name and c.relrowsecurity
    )
  ),
  array[]::text[],
  'row level security is enabled on every menu table (lists tables without it)'
);

-- Whole baht only: a fractional price cannot be stored as such.
select col_type_is('public', 'menu_variants', 'price', 'integer',
  'menu_variants.price is an integer (whole baht)');
select col_type_is('public', 'options', 'price_delta', 'integer',
  'options.price_delta is an integer (whole baht)');

-- ---------------------------------------------------------------------------
-- Fixtures
--
--  t21-noodle (category)
--    t21-chicken noodle      regular 50 / special 65
--    t21-unconfirmed noodle  needs_confirm = true, regular 50
--    t21-soldout noodle      is_available = false, regular 50
--  t21-stirfry (category)
--    t21-basil               minced pork 60 / seafood 70 /
--                            liver 60 (variant needs_confirm = true)
--                            no "crispy pork" row = not sold that way
--  option groups
--    t21-noodle type  1..1   thin 0, wide 0
--    t21-extras       0..5   drumstick +15 (max 2), joint +10 (needs_confirm)
--    t21-veg          0..3   needs_confirm = true; kale 0
--  links
--    chicken noodle: noodle type, extras, veg
--    unconfirmed noodle: noodle type
--    soldout noodle: noodle type
--    basil: extras
-- ---------------------------------------------------------------------------
insert into public.menu_categories (name, sort_order) values
  ('t21-noodle', 1),
  ('t21-stirfry', 2);

insert into public.menu_items (category_id, name, sort_order, is_available, needs_confirm)
select c.id, v.name, v.sort_order, v.is_available, v.needs_confirm
from (values
  ('t21-noodle',  't21-chicken noodle',     1, true,  false),
  ('t21-noodle',  't21-unconfirmed noodle', 2, true,  true),
  ('t21-noodle',  't21-soldout noodle',     3, false, false),
  ('t21-stirfry', 't21-basil',              1, true,  false)
) as v(category, name, sort_order, is_available, needs_confirm)
join public.menu_categories c on c.name = v.category;

insert into public.menu_variants (item_id, name, price, sort_order, needs_confirm)
select i.id, v.name, v.price, v.sort_order, v.needs_confirm
from (values
  ('t21-chicken noodle',     'regular',     50, 1, false),
  ('t21-chicken noodle',     'special',     65, 2, false),
  ('t21-unconfirmed noodle', 'regular',     50, 1, false),
  ('t21-soldout noodle',     'regular',     50, 1, false),
  ('t21-basil',              'minced pork', 60, 1, false),
  ('t21-basil',              'seafood',     70, 2, false),
  ('t21-basil',              'liver',       60, 3, true)
) as v(item, name, price, sort_order, needs_confirm)
join public.menu_items i on i.name = v.item;

insert into public.option_groups (name, min_select, max_select, needs_confirm) values
  ('t21-noodle type', 1, 1, false),
  ('t21-extras',      0, 5, false),
  ('t21-veg',         0, 3, true);

-- 'thin' and 'wide' leave max_quantity / is_default to their defaults.
insert into public.options (group_id, name, price_delta, sort_order)
select g.id, v.name, v.price_delta, v.sort_order
from (values
  ('t21-noodle type', 'thin', 0, 1),
  ('t21-noodle type', 'wide', 0, 2)
) as v(grp, name, price_delta, sort_order)
join public.option_groups g on g.name = v.grp;

insert into public.options (group_id, name, price_delta, max_quantity, is_default, sort_order, needs_confirm)
select g.id, v.name, v.price_delta, v.max_quantity, v.is_default, v.sort_order, v.needs_confirm
from (values
  ('t21-extras', 'drumstick', 15, 2, false, 1, false),
  ('t21-extras', 'joint',     10, 1, false, 2, true),
  ('t21-veg',    'kale',       0, 1, true,  1, false)
) as v(grp, name, price_delta, max_quantity, is_default, sort_order, needs_confirm)
join public.option_groups g on g.name = v.grp;

insert into public.menu_item_option_groups (item_id, group_id, sort_order)
select i.id, g.id, v.sort_order
from (values
  ('t21-chicken noodle',     't21-noodle type', 1),
  ('t21-chicken noodle',     't21-extras',      2),
  ('t21-chicken noodle',     't21-veg',         3),
  ('t21-unconfirmed noodle', 't21-noodle type', 1),
  ('t21-soldout noodle',     't21-noodle type', 1),
  ('t21-basil',              't21-extras',      1)
) as v(item, grp, sort_order)
join public.menu_items i on i.name = v.item
join public.option_groups g on g.name = v.grp;

-- ---------------------------------------------------------------------------
-- Defaults
-- ---------------------------------------------------------------------------
select is(
  (select format('max_quantity=%s is_default=%s is_available=%s needs_confirm=%s',
                 o.max_quantity, o.is_default::text, o.is_available::text, o.needs_confirm::text)
   from public.options o join public.option_groups g on g.id = o.group_id
   where g.name = 't21-noodle type' and o.name = 'thin'),
  'max_quantity=1 is_default=false is_available=true needs_confirm=false',
  'option defaults: max_quantity 1, not pre-selected, available, confirmed'
);

select is(
  (select format('is_available=%s needs_confirm=%s', v.is_available::text, v.needs_confirm::text)
   from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name = 't21-chicken noodle' and v.name = 'regular'),
  'is_available=true needs_confirm=false',
  'variant defaults: available, confirmed'
);

-- ---------------------------------------------------------------------------
-- Shapes from SPEC 6
-- ---------------------------------------------------------------------------
select is(
  (select string_agg(v.name || '=' || v.price, ',' order by v.sort_order)
   from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name = 't21-chicken noodle'),
  'regular=50,special=65',
  'one item can have several variants with different prices (regular 50 / special 65)'
);

select is(
  (select count(*)::int
   from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name = 't21-basil' and v.name = 'crispy pork'),
  0,
  '"not sold that way" is simply no variant row (basil has no crispy pork row)'
);

select is(
  (select count(*)::int
   from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name in ('t21-chicken noodle', 't21-soldout noodle') and v.name = 'regular'),
  2,
  'the same variant name is allowed on different items'
);

select is(
  (select string_agg(i.name, ',' order by i.name)
   from public.menu_item_option_groups l
   join public.menu_items i on i.id = l.item_id
   join public.option_groups g on g.id = l.group_id
   where g.name = 't21-noodle type'),
  't21-chicken noodle,t21-soldout noodle,t21-unconfirmed noodle',
  'one option group can be shared by several items'
);

-- ---------------------------------------------------------------------------
-- Constraints
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.menu_variants (item_id, name, price)
     select id, 'negative', -1 from public.menu_items where name = 't21-basil' $$,
  '23514', null,
  'a negative variant price is rejected'
);

select throws_ok(
  $$ insert into public.options (group_id, name, price_delta)
     select id, 'negative', -1 from public.option_groups where name = 't21-extras' $$,
  '23514', null,
  'a negative option price_delta is rejected'
);

select throws_ok(
  $$ insert into public.option_groups (name, min_select, max_select)
     values ('t21-bad range', 2, 1) $$,
  '23514', null,
  'min_select > max_select is rejected'
);

select throws_ok(
  $$ insert into public.option_groups (name, min_select, max_select)
     values ('t21-bad max', 0, 0) $$,
  '23514', null,
  'max_select = 0 is rejected'
);

select throws_ok(
  $$ insert into public.option_groups (name, min_select, max_select)
     values ('t21-bad min', -1, 1) $$,
  '23514', null,
  'a negative min_select is rejected'
);

select throws_ok(
  $$ insert into public.options (group_id, name, price_delta, max_quantity)
     select id, 'zero qty', 0, 0 from public.option_groups where name = 't21-extras' $$,
  '23514', null,
  'max_quantity = 0 is rejected'
);

select throws_ok(
  $$ insert into public.menu_variants (item_id, name, price)
     select id, 'regular', 55 from public.menu_items where name = 't21-chicken noodle' $$,
  '23505', null,
  'a duplicate variant name within the same item is rejected'
);

select throws_ok(
  $$ insert into public.options (group_id, name, price_delta)
     select id, 'thin', 0 from public.option_groups where name = 't21-noodle type' $$,
  '23505', null,
  'a duplicate option name within the same group is rejected'
);

select throws_ok(
  $$ insert into public.menu_items (category_id, name)
     select id, 't21-basil' from public.menu_categories where name = 't21-stirfry' $$,
  '23505', null,
  'a duplicate item name within the same category is rejected'
);

-- ---------------------------------------------------------------------------
-- Anonymous customer
-- ---------------------------------------------------------------------------
set local role anon;
do $$ begin
  perform set_config('t21.anon_items',
    (select coalesce(string_agg(name, ',' order by name), '<none>')
     from public.menu_items where name like 't21-%'), true);
  perform set_config('t21.anon_variants',
    (select coalesce(string_agg(i.name || '/' || v.name, ',' order by i.name || '/' || v.name), '<none>')
     from public.menu_variants v join public.menu_items i on i.id = v.item_id
     where i.name like 't21-%'), true);
  perform set_config('t21.anon_options',
    (select coalesce(string_agg(g.name || '/' || o.name, ',' order by g.name || '/' || o.name), '<none>')
     from public.options o join public.option_groups g on g.id = o.group_id
     where g.name like 't21-%'), true);
  perform set_config('t21.anon_links',
    (select coalesce(string_agg(i.name || '/' || g.name, ',' order by i.name || '/' || g.name), '<none>')
     from public.menu_item_option_groups l
     join public.menu_items i on i.id = l.item_id
     join public.option_groups g on g.id = l.group_id
     where i.name like 't21-%'), true);
  perform set_config('t21.anon_categories',
    (select coalesce(string_agg(name, ',' order by name), '<none>')
     from public.menu_categories where name like 't21-%'), true);
exception when others then
  perform set_config('t21.anon_items', sqlstate, true);
  perform set_config('t21.anon_variants', sqlstate, true);
  perform set_config('t21.anon_options', sqlstate, true);
  perform set_config('t21.anon_links', sqlstate, true);
  perform set_config('t21.anon_categories', sqlstate, true);
end $$;
reset role;

select is(current_setting('t21.anon_categories', true),
  (select string_agg(x, ',' order by x) from (values ('t21-noodle'), ('t21-stirfry')) as v(x)),
  'anon can read menu categories');

select is(current_setting('t21.anon_items', true),
  (select string_agg(x, ',' order by x)
   from (values ('t21-chicken noodle'), ('t21-soldout noodle'), ('t21-basil')) as v(x)),
  'anon sees confirmed items, including a sold-out one, but not needs_confirm items');

select is(current_setting('t21.anon_variants', true),
  (select string_agg(x, ',' order by x)
   from (values ('t21-chicken noodle/regular'), ('t21-chicken noodle/special'),
                ('t21-soldout noodle/regular'),
                ('t21-basil/minced pork'), ('t21-basil/seafood')) as v(x)),
  'anon sees confirmed variants only: not a needs_confirm variant, not variants of a needs_confirm item');

select is(current_setting('t21.anon_options', true),
  (select string_agg(x, ',' order by x)
   from (values ('t21-noodle type/thin'), ('t21-noodle type/wide'),
                ('t21-extras/drumstick')) as v(x)),
  'anon sees confirmed options only: not a needs_confirm option, not options of a needs_confirm group');

select is(current_setting('t21.anon_links', true),
  (select string_agg(x, ',' order by x)
   from (values ('t21-chicken noodle/t21-noodle type'), ('t21-chicken noodle/t21-extras'),
                ('t21-soldout noodle/t21-noodle type'), ('t21-basil/t21-extras')) as v(x)),
  'anon sees item-group links only when both the item and the group are visible');

-- anon tries to change a price, add a variant and delete a variant.
set local role anon;
do $$ begin
  update public.menu_variants set price = 1 where name = 'special';
exception when others then null; end $$;
do $$ begin
  insert into public.menu_variants (item_id, name, price)
  select id, 'anon-added', 1 from public.menu_items where name = 't21-chicken noodle';
exception when others then null; end $$;
do $$ begin
  delete from public.menu_variants where name = 'regular';
exception when others then null; end $$;
reset role;

select is(
  (select v.price from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name = 't21-chicken noodle' and v.name = 'special'),
  65,
  'anon cannot change a price (special is still 65)');
select is(
  (select count(*)::int from public.menu_variants where name = 'anon-added'),
  0,
  'anon cannot insert a variant');
select is(
  (select count(*)::int from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name like 't21-%' and v.name = 'regular'),
  3,
  'anon cannot delete variants (all three regular rows remain)');

-- ---------------------------------------------------------------------------
-- Staff and other logged-in users
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'kitchen@test.local'),
  ('33333333-3333-3333-3333-333333333333', 'manager@test.local'),
  ('44444444-4444-4444-4444-444444444444', 'nostaff@test.local');

insert into public.staff (user_id, role, display_name) values
  ('11111111-1111-1111-1111-111111111111', 'kitchen', 'Kitchen'),
  ('33333333-3333-3333-3333-333333333333', 'manager', 'Manager');

-- Each DO block below records the t21 row counts the current user can see,
-- as one string (repeated on purpose so every block reads on its own).
set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
do $$ begin
  perform set_config('t21.kitchen_counts', format(
    'categories=%s items=%s variants=%s groups=%s options=%s links=%s',
    (select count(*) from public.menu_categories where name like 't21-%'),
    (select count(*) from public.menu_items where name like 't21-%'),
    (select count(*) from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name like 't21-%'),
    (select count(*) from public.option_groups where name like 't21-%'),
    (select count(*) from public.options o join public.option_groups g on g.id = o.group_id where g.name like 't21-%'),
    (select count(*) from public.menu_item_option_groups l join public.menu_items i on i.id = l.item_id where i.name like 't21-%')
  ), true);
exception when others then
  perform set_config('t21.kitchen_counts', sqlstate, true);
end $$;
do $$ begin
  update public.menu_variants set price = 1 where name = 'special';
exception when others then null; end $$;
reset role;

select is(current_setting('t21.kitchen_counts', true),
  'categories=2 items=4 variants=7 groups=3 options=5 links=6',
  'kitchen sees every row, including needs_confirm items, variants, groups and options');
select is(
  (select v.price from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name = 't21-chicken noodle' and v.name = 'special'),
  65,
  'kitchen cannot change a price (special is still 65)');

set local role authenticated;
set local request.jwt.claim.sub = '33333333-3333-3333-3333-333333333333';
do $$ begin
  perform set_config('t21.manager_counts', format(
    'categories=%s items=%s variants=%s groups=%s options=%s links=%s',
    (select count(*) from public.menu_categories where name like 't21-%'),
    (select count(*) from public.menu_items where name like 't21-%'),
    (select count(*) from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name like 't21-%'),
    (select count(*) from public.option_groups where name like 't21-%'),
    (select count(*) from public.options o join public.option_groups g on g.id = o.group_id where g.name like 't21-%'),
    (select count(*) from public.menu_item_option_groups l join public.menu_items i on i.id = l.item_id where i.name like 't21-%')
  ), true);
exception when others then
  perform set_config('t21.manager_counts', sqlstate, true);
end $$;
do $$ begin
  update public.menu_variants set price = 1 where name = 'special';
exception when others then null; end $$;
do $$ begin
  delete from public.menu_variants where name = 'regular';
exception when others then null; end $$;
reset role;

select is(current_setting('t21.manager_counts', true),
  'categories=2 items=4 variants=7 groups=3 options=5 links=6',
  'manager sees every row, including needs_confirm ones');
select is(
  (select v.price from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name = 't21-chicken noodle' and v.name = 'special'),
  65,
  'manager cannot change a price in T2.1 (no write policy until T2.4)');
select is(
  (select count(*)::int from public.menu_variants v join public.menu_items i on i.id = v.item_id
   where i.name like 't21-%' and v.name = 'regular'),
  3,
  'manager cannot delete variants in T2.1');

-- Logged in, but not staff: same view as anon, and no permission error.
set local role authenticated;
set local request.jwt.claim.sub = '44444444-4444-4444-4444-444444444444';
do $$ begin
  perform set_config('t21.nostaff_counts', format(
    'categories=%s items=%s variants=%s groups=%s options=%s links=%s',
    (select count(*) from public.menu_categories where name like 't21-%'),
    (select count(*) from public.menu_items where name like 't21-%'),
    (select count(*) from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name like 't21-%'),
    (select count(*) from public.option_groups where name like 't21-%'),
    (select count(*) from public.options o join public.option_groups g on g.id = o.group_id where g.name like 't21-%'),
    (select count(*) from public.menu_item_option_groups l join public.menu_items i on i.id = l.item_id where i.name like 't21-%')
  ), true);
exception when others then
  perform set_config('t21.nostaff_counts', sqlstate, true);
end $$;
reset role;

select is(current_setting('t21.nostaff_counts', true),
  'categories=2 items=3 variants=5 groups=2 options=3 links=4',
  'a logged-in user without a staff row sees the same rows as anon (no needs_confirm, no error)');

-- ---------------------------------------------------------------------------
-- Deleting rows that have children (as postgres; nobody else can delete)
--   owned parts cascade: item -> variants, item -> links, group -> options
--   shared parents restrict: category with items, group linked to an item
-- ---------------------------------------------------------------------------
insert into public.menu_categories (name) values ('d21-cat');
insert into public.menu_items (category_id, name)
select id, x from public.menu_categories, (values ('d21-item a'), ('d21-item b')) as v(x)
where name = 'd21-cat';
insert into public.menu_variants (item_id, name, price)
select id, 'regular', 50 from public.menu_items where name like 'd21-%';
insert into public.option_groups (name, min_select, max_select) values
  ('d21-linked', 0, 1), ('d21-unlinked', 0, 1);
insert into public.options (group_id, name, price_delta)
select id, 'opt', 0 from public.option_groups where name like 'd21-%';
insert into public.menu_item_option_groups (item_id, group_id)
select i.id, g.id from public.menu_items i, public.option_groups g
where i.name like 'd21-item %' and g.name = 'd21-linked';

select throws_ok(
  $$ delete from public.menu_categories where name = 'd21-cat' $$,
  '23503', null,
  'deleting a category that still has items is rejected (restrict)'
);

select throws_ok(
  $$ delete from public.option_groups where name = 'd21-linked' $$,
  '23503', null,
  'deleting an option group still linked to an item is rejected (restrict)'
);

do $$ begin
  perform set_config('t21.del_item',
    (select id::text from public.menu_items where name = 'd21-item a'), true);
  perform set_config('t21.del_group',
    (select id::text from public.option_groups where name = 'd21-unlinked'), true);
end $$;

select lives_ok(
  $$ delete from public.menu_items where name = 'd21-item a' $$,
  'an item that has variants and links can be deleted'
);
select is(
  (select format('variants=%s links=%s other_links=%s',
     (select count(*) from public.menu_variants
      where item_id::text = current_setting('t21.del_item', true)),
     (select count(*) from public.menu_item_option_groups
      where item_id::text = current_setting('t21.del_item', true)),
     (select count(*) from public.menu_item_option_groups l
      join public.menu_items i on i.id = l.item_id where i.name = 'd21-item b'))),
  'variants=0 links=0 other_links=1',
  'deleting an item removes its own variants and links (cascade); the other item keeps its link'
);

select lives_ok(
  $$ delete from public.option_groups where name = 'd21-unlinked' $$,
  'an option group that is not linked to any item can be deleted'
);
select is(
  (select count(*)::int from public.options
   where group_id::text = current_setting('t21.del_group', true)),
  0,
  'deleting an option group removes its options (cascade)'
);

select * from finish();
rollback;
