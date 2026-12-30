-- The ingredient cost of a menu row, and the copy each dish keeps when it is
-- ordered (20261229100000_costs_expenses.sql). Run with: npm run test:db
--   1. manager_set_cost: who, the request, "still what the screen showed",
--      null (not entered) told apart from 0, the history
--   2. the copy: variant + options, times the quantity; null when the variant
--      has no cost; pieces of paid options without one are counted; what
--      place_order answers and writes elsewhere is as before
--   3. a later change never reaches an old dish; copies and history stay
--   4. nobody reads a cost: tables, realtime, the functions there were before
begin;
select plan(46);

insert into auth.users (id, email) values
  ('40000000-0000-0000-0000-000000000001', 't40-manager@test.local'),
  ('40000000-0000-0000-0000-000000000002', 't40-kitchen@test.local'),
  ('40000000-0000-0000-0000-000000000003', 't40-waiter@test.local');
insert into public.staff (user_id, role, display_name) values
  ('40000000-0000-0000-0000-000000000001', 'manager', 'T40 Manager'),
  ('40000000-0000-0000-0000-000000000002', 'kitchen', 'T40 Kitchen'),
  ('40000000-0000-0000-0000-000000000003', 'waiter',  'T40 Waiter');
insert into public.tables (name, kind, sort_order) values ('t40', 'dine_in', 990);
insert into public.menu_categories (name, sort_order) values ('t40', 990);
insert into public.menu_items (category_id, name) select id, 't40 dish' from public.menu_categories where name = 't40';
insert into public.menu_variants (item_id, name, price, sort_order)
  select i.id, v.name, v.price, v.n from public.menu_items i,
         (values ('small', 50, 1), ('large', 60, 2)) v(name, price, n) where i.name = 't40 dish';
insert into public.option_groups (name, min_select, max_select) values ('t40', 0, 3);
insert into public.options (group_id, name, price_delta, max_quantity)
  select g.id, v.name, v.price, 3 from public.option_groups g,
         (values ('egg', 10), ('leg', 15), ('ice', 0)) v(name, price) where g.name = 't40';
insert into public.menu_item_option_groups (item_id, group_id)
  select i.id, g.id from public.menu_items i, public.option_groups g where i.name = 't40 dish' and g.name = 't40';

create function pg_temp.id(p text) returns bigint language sql stable as $f$
  select v.id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 't40 dish' and v.name = p
  union all
  select o.id from public.options o join public.option_groups g on g.id = o.group_id where g.name = 't40' and o.name = p
$f$;
create function pg_temp.login(p text) returns void language sql as $f$
  select set_config('request.jwt.claim.sub', case p when 'manager' then '40000000-0000-0000-0000-000000000001'
    when 'kitchen' then '40000000-0000-0000-0000-000000000002' when 'waiter' then '40000000-0000-0000-0000-000000000003' else '' end, true)
$f$;
create function pg_temp.dish(p_variant text, p_quantity integer, p_options jsonb default '{}') returns jsonb language sql stable as $f$
  select jsonb_build_object('item_id', (select id from public.menu_items where name = 't40 dish'),
    'variant_id', pg_temp.id(p_variant), 'quantity', p_quantity,
    'options', (select coalesce(jsonb_agg(jsonb_build_object('option_id', pg_temp.id(k), 'quantity', v)), '[]') from jsonb_each(p_options) x(k, v)))
$f$;
-- Orders one round and gives the copies of its dishes, in order.
create function pg_temp.order(p_lines jsonb) returns text language plpgsql as $f$
declare v_order bigint;
begin
  select order_id into v_order from public.place_order((select id from public.tables where name = 't40'), p_lines, null);
  return (select string_agg(concat_ws(' ', coalesce(c.unit_cost::text, 'null'), coalesce(c.line_cost::text, 'null'), c.paid_options_without_cost),
                            ', ' order by i.id)
            from public.order_items i join public.order_item_costs c on c.order_item_id = i.id where i.order_id = v_order);
end $f$;

-- ---------------------------------------------------------------------------
-- 1. manager_set_cost
-- ---------------------------------------------------------------------------
select pg_temp.login('') \g /dev/null
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, 20)$$, 'P0001', 'staff_not_allowed', 'nobody logged in');
select pg_temp.login('waiter') \g /dev/null
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, 20)$$, 'P0001', 'staff_not_allowed', 'a waiter');
select pg_temp.login('kitchen') \g /dev/null
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, 20)$$, 'P0001', 'staff_not_allowed', 'the kitchen');
select throws_ok($$select public.manager_get_costs()$$, 'P0001', 'staff_not_allowed', 'the kitchen does not read them either');

select pg_temp.login('manager') \g /dev/null
select throws_ok($$select public.manager_set_cost('item', 1, null, 20)$$, '22023', 'invalid_kind', 'a dish has no cost of its own');
select throws_ok($$select public.manager_set_cost(null, 1, null, 20)$$, '22023', 'invalid_kind', 'no kind');
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, -1)$$, '22023', 'invalid_cost', 'below 0');
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, 1001)$$, '22023', 'invalid_cost', 'above 1000');
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, 20.5)$$, '42883', null, 'a decimal never gets in');
select throws_ok($$select public.manager_set_cost('variant', 0, null, 20)$$, 'P0001', 'menu_row_not_found', 'no such variant');

select is(public.manager_set_cost('variant', pg_temp.id('small'), null, 20) - 'changed_at' - 'id',
  '{"kind": "variant", "changed": true, "cost": 20, "price": 50, "profit": 30}', 'entered for the first time; the profit is the database''s');
select is(public.manager_set_cost('variant', pg_temp.id('small'), null, 20) -> 'changed', 'false', 'the same again: already so');
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), null, 25)$$, 'P0001', 'cost_changed',
  'a second device that still shows "not entered" does not write over it');
select throws_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), 19, 25)$$, 'P0001', 'cost_changed', 'nor one with an old number');
select is(public.manager_set_cost('option', pg_temp.id('egg'), null, 4) -> 'profit', '6', 'an option');
select is(public.manager_set_cost('option', pg_temp.id('ice'), null, 0) -> 'cost', '0', '0 is entered');
select is(public.manager_set_cost('option', pg_temp.id('ice'), 0, null) - 'changed_at' - 'id',
  '{"kind": "option", "changed": true, "cost": null, "price": 0, "profit": null}', 'null: not entered again');
select throws_ok($$select public.manager_set_cost('option', pg_temp.id('ice'), 0, 1)$$, 'P0001', 'cost_changed', '... which is not 0');
select is(
  (select string_agg(concat_ws(' ', kind, coalesce(old_cost::text, 'null'), coalesce(new_cost::text, 'null'), changed_by_name), ', ' order by id)
     from public.menu_cost_changes where changed_by = '40000000-0000-0000-0000-000000000001'),
  'variant null 20 T40 Manager, option null 4 T40 Manager, option null 0 T40 Manager, option 0 null T40 Manager',
  'the history has the four changes and no refused one');
select is(
  (select x - 'last_change' - 'variant_id' from jsonb_array_elements(public.manager_get_costs() -> 'variants') x
    where x -> 'variant_id' = to_jsonb(pg_temp.id('small'))),
  '{"price": 50, "cost": 20, "profit": 30}', 'manager_get_costs: entered');
select is(
  (select x - 'variant_id' from jsonb_array_elements(public.manager_get_costs() -> 'variants') x
    where x -> 'variant_id' = to_jsonb(pg_temp.id('large'))),
  '{"price": 60, "cost": null, "profit": null, "last_change": null}', 'manager_get_costs: not entered');

-- ---------------------------------------------------------------------------
-- 2. The copy
-- ---------------------------------------------------------------------------
select pg_temp.login('') \g /dev/null
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('small', 1))), '20 20 0', 'a variant alone');
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('small', 3, '{"egg": 2}'))), '28 84 0', '(20 + 2 x 4) x 3');
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('small', 2, '{"leg": 2, "egg": 1}'))), '24 48 4',
  'an option without a cost counts as 0: (20 + 4) x 2, and 2 x 2 pieces are reported');
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('small', 1, '{"ice": 1}'))), '20 20 0', 'a free option without a cost is not reported');
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('large', 2, '{"egg": 1}'))), 'null null 0', 'the variant has no cost: null, not 0');
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('large', 1), pg_temp.dish('small', 1))), 'null null 0, 20 20 0', 'each dish of a round on its own');
select is(
  (select count(*) from public.order_items i join public.orders o on o.id = i.order_id join public.bills b on b.id = o.bill_id
     join public.tables t on t.id = b.table_id where t.name = 't40' and not exists (select 1 from public.order_item_costs c where c.order_item_id = i.id)),
  0::bigint, 'every dish has its copy');
select is(
  (select array_agg(p.line_total order by p.order_item_id) from public.order_item_prices p join public.order_items i on i.id = p.order_item_id
    where i.item_name = 't40 dish'),
  array[50, 210, 180, 50, 140, 60, 50], 'the prices are what they were');

-- ---------------------------------------------------------------------------
-- 3. Later changes
-- ---------------------------------------------------------------------------
create temp table before_change as select c::text as x from public.order_item_costs c;
select pg_temp.login('manager') \g /dev/null
select lives_ok($$select public.manager_set_cost('variant', pg_temp.id('small'), 20, 33)$$, 'the cost goes up');
select lives_ok($$select public.manager_set_cost('variant', pg_temp.id('large'), null, 25)$$, 'the missing one is entered');
select set_eq('select c::text from public.order_item_costs c', 'select x from before_change', 'no old dish changed');
select is(pg_temp.order(jsonb_build_array(pg_temp.dish('small', 1), pg_temp.dish('large', 1))), '33 33 0, 25 25 0', 'the next order has the new ones');
select throws_ok('update public.order_item_costs set unit_cost = 1', 'P0001', 'order_item_cost_change_forbidden', 'a copy is never changed');
select throws_ok('delete from public.order_item_costs', 'P0001', 'order_item_cost_change_forbidden', '... nor deleted');
select throws_ok('truncate public.order_item_costs', 'P0001', 'order_item_cost_change_forbidden', '... nor truncated');
select throws_ok('update public.menu_cost_changes set new_cost = 1', 'P0001', 'cost_change_forbidden', 'the history is append only');
select throws_ok('delete from public.menu_cost_changes', 'P0001', 'cost_change_forbidden', '... no delete');
select throws_ok('truncate public.menu_cost_changes', 'P0001', 'cost_change_forbidden', '... no truncate');

-- ---------------------------------------------------------------------------
-- 4. Who can see them
-- ---------------------------------------------------------------------------
create function pg_temp.reads(p_role text, p_uid text) returns text language plpgsql as $f$
declare t text; r text := '';
begin
  foreach t in array array['menu_costs', 'menu_cost_changes', 'order_item_costs', 'monthly_expenses', 'monthly_expense_changes'] loop
    begin
      perform set_config('request.jwt.claim.sub', p_uid, true);
      execute format('set local role %I', p_role);
      execute format('select 1 from public.%I limit 1', t);
      r := r || t || ' ';
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;
  return r;
end $f$;
select is(pg_temp.reads('anon', ''), '', 'anon, and so every customer, selects none of the five tables');
select is(pg_temp.reads('authenticated', '40000000-0000-0000-0000-000000000002'), '', 'nor the kitchen');
select is(pg_temp.reads('authenticated', '40000000-0000-0000-0000-000000000003'), '', 'nor a waiter');
select is(pg_temp.reads('authenticated', '40000000-0000-0000-0000-000000000001'), '', 'nor the manager: only through the functions');
select is(
  (select string_agg(tablename, ', ') from pg_publication_tables
    where tablename in ('menu_costs', 'menu_cost_changes', 'order_item_costs', 'monthly_expenses', 'monthly_expense_changes')),
  null, 'realtime does not send them');

-- What the functions there were before answer to the ones who may call them.
create temp table answers (fn text, answer text);
insert into answers select 'customer_get_bill', public.customer_get_bill(k.token)::text
  from public.table_tokens k join public.tables t on t.id = k.table_id where t.name = 't40';
insert into answers select 'price_cart', public.price_cart(jsonb_build_array(pg_temp.dish('small', 1, '{"egg": 1}')))::text;
select pg_temp.login('waiter') \g /dev/null
insert into answers select 'waiter_get_table', public.waiter_get_table(id)::text from public.tables where name = 't40';
insert into answers select 'waiter_get_tables', public.waiter_get_tables()::text;
insert into answers select 'waiter_get_bill', public.waiter_get_bill(b.id)::text
  from public.bills b join public.tables t on t.id = b.table_id where t.name = 't40';
insert into answers select 'waiter_get_new_orders', public.waiter_get_new_orders()::text;
select pg_temp.login('kitchen') \g /dev/null
insert into answers select 'kitchen_get_board', public.kitchen_get_board()::text;
insert into answers select 'kitchen_get_done', public.kitchen_get_done()::text;
select is((select count(*) from answers where answer is not null), 8::bigint, 'the eight functions answered');
select is((select string_agg(fn, ', ') from answers where answer ~* 'cost|profit|expense'), null, 'none of them says a word about costs');

select * from finish();
rollback;
