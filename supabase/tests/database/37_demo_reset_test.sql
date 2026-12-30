-- Demo P4: supabase/demo/setup.sql and reset.sql, the two files the owner
-- pastes in the SQL editor of the DEMO project (never a migration).
-- Design: docs/deploy-demo.md 2.10. Run with: npm run test:db
--
-- This test runs demo-files/*.sql.txt, copies kept equal to the real files by
-- tests/unit/demo-sql-copy.test.ts (the test container sees this folder only).
--
--   1. setup refuses: no shop_settings row (a real project just created), a
--      recipient that is not one of the three fake numbers, any bill; nothing
--      is left behind, and the message never holds the number
--   2. reset refuses, before touching anything: no demo mark, no / not fake
--      recipient, a staff account that is not on the list, one missing or
--      switched off, a trigger already off, a sample dish that is not there
--   3. a failure half way (while the triggers are off, and later): nothing
--      changed, no trigger left off
--   4. a good run: the six bills, through the real functions; menu prices and
--      switches back as they were at setup; tokens, staff and settings kept
--   5. a second run gives the same shop, with new ids (phones remember ids)
--   6. the API roles cannot reach the demo schema
begin;
select plan(47);

-- A run of the whole folder starts in supabase/tests, a run of this file alone in
-- supabase/tests/database: only one of the two paths is there.
\set setup `cat demo-files/setup.sql.txt database/demo-files/setup.sql.txt 2>/dev/null`
\set reset `cat demo-files/reset.sql.txt database/demo-files/reset.sql.txt 2>/dev/null`

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
-- Every row of the tables that a reset may touch or must keep, ids included.
create function pg_temp.raw() returns text language plpgsql as $f$
declare
  t text;
  h text;
  result text := '';
begin
  foreach t in array array['bills', 'orders', 'order_items', 'order_item_options', 'order_item_prices',
    'payments', 'status_events', 'customer_order_requests', 'staff_order_requests', 'staff_takeaway_requests',
    'kitchen_board_signals', 'receipt_tokens', 'menu_changes', 'menu_items', 'menu_variants', 'options',
    'tables', 'table_tokens', 'staff', 'shop_settings',
    'menu_costs', 'menu_cost_changes', 'order_item_costs', 'monthly_expenses', 'monthly_expense_changes'] loop
    execute format('select md5(coalesce(string_agg(x::text, ''|'' order by x::text), '''')) from public.%I x', t) into h;
    result := result || t || '=' || h || ' ';
  end loop;
  return result;
end $f$;

-- What the shop looks like, without ids, times and tokens.
create function pg_temp.shop() returns text language sql as $f$
  select string_agg(line, E'\n' order by line) from (
    select concat_ws(' / ', t.name, b.status, b.customer_label, o.source, o.created_by_name, o.kitchen_status,
             i.item_name, i.variant_name, i.quantity, i.dining, i.note, i.status, i.cancel_reason,
             i.cancelled_by_name, p.line_total,
             (select string_agg(x.option_name || '*' || x.quantity, ',' order by x.option_name)
                from public.order_item_options x where x.order_item_id = i.id),
             (select concat_ws(',', y.method, y.amount_due, y.cash_received, y.change_given, y.received_by_name)
                from public.payments y where y.bill_id = b.id)) as line
    from public.bills b
    join public.tables t on t.id = b.table_id
    join public.orders o on o.bill_id = b.id
    join public.order_items i on i.order_id = o.id
    join public.order_item_prices p on p.order_item_id = i.id) s
$f$;

create function pg_temp.triggers_off() returns bigint language sql as $f$
  select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid
   where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'O'
$f$;

create function pg_temp.recipient(p text) returns void language sql as $f$
  update public.shop_settings set promptpay_kind = 'mobile', promptpay_id = p
$f$;

-- ---------------------------------------------------------------------------
-- Fixtures: the three demo accounts, and no other (npm run dev:users may have
-- run on this database; rolled back like everything here)
-- ---------------------------------------------------------------------------
delete from public.staff;
insert into auth.users (id, email) values
  ('37000000-0000-0000-0000-000000000001', 't37-manager@test.local'),
  ('37000000-0000-0000-0000-000000000002', 't37-kitchen@test.local'),
  ('37000000-0000-0000-0000-000000000003', 't37-waiter@test.local'),
  ('37000000-0000-0000-0000-000000000004', 't37-other@test.local');
insert into public.staff (user_id, role, display_name) values
  ('37000000-0000-0000-0000-000000000001', 'manager', 'ตี๋อ้วน'),
  ('37000000-0000-0000-0000-000000000002', 'kitchen', 'ป้าหมี่'),
  ('37000000-0000-0000-0000-000000000003', 'waiter',  'น้องต้นหอม');
insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
on conflict (id) do update set promptpay_kind = 'mobile', promptpay_id = '0000000000';

create temp table seen (k text primary key, v text) on commit drop;

-- ---------------------------------------------------------------------------
-- 1. setup refuses
-- ---------------------------------------------------------------------------
savepoint s;
delete from public.shop_settings;
select throws_ok(:'setup', 'P0001', 'demo_no_recipient', 'setup: no shop_settings row -> refused');
select is(to_regnamespace('demo'), null, '... and no demo schema is left');
rollback to s;

select pg_temp.recipient('0' || repeat('1', 9));
select throws_ok(:'setup', 'P0001', 'demo_recipient_not_fake', 'setup: a number that is not fake -> refused, not named');
select is(to_regnamespace('demo'), null, '... and no demo schema is left');
rollback to s;

insert into public.bills (table_id, status) select id, 'open' from public.tables where name = 'โต๊ะ 1';
select throws_ok(:'setup', 'P0001', 'demo_bills_exist', 'setup: a bill -> refused');
select is(to_regnamespace('demo'), null, '... and no demo schema is left');
rollback to s;

insert into public.monthly_expenses (month, rent) values ('2024-01-01', 1);
select throws_ok(:'setup', 'P0001', 'demo_costs_exist', 'setup: an expense that was entered -> refused');
select is(to_regnamespace('demo'), null, '... and no demo schema is left');
rollback to s;

-- ---------------------------------------------------------------------------
-- 2. reset refuses before touching anything
-- ---------------------------------------------------------------------------
-- a bill, so that "nothing changed" means something
select * from public.place_order(
  (select id from public.tables where name = 'โต๊ะ 1'),
  (select jsonb_build_array(jsonb_build_object('item_id', v.item_id, 'variant_id', v.id, 'options', '[]'::jsonb,
            'quantity', 1, 'dining', 'dine_in', 'note', null))
     from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย'),
  null) \g /dev/null
insert into seen values ('no mark', pg_temp.raw());
select throws_ok(:'reset', 'P0001', 'demo_mark_missing', 'reset: no demo mark -> refused');
select is(pg_temp.raw(), (select v from seen where k = 'no mark'), '... and no row changed');
select is(pg_temp.triggers_off(), 0::bigint, '... and no trigger is off');
rollback to s;

select lives_ok(:'setup', 'setup: a fake number and no bill -> done');
select throws_ok(:'setup', 'P0001', 'demo_already_set_up', 'setup: a second time -> refused');
select * from public.place_order(
  (select id from public.tables where name = 'โต๊ะ 1'),
  (select jsonb_build_array(jsonb_build_object('item_id', v.item_id, 'variant_id', v.id, 'options', '[]'::jsonb,
            'quantity', 1, 'dining', 'dine_in', 'note', null))
     from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 'ชาไทย'),
  null) \g /dev/null
savepoint marked;

-- the mark's row gone, the schema still there
delete from demo.mark;
select throws_ok(:'reset', 'P0001', 'demo_mark_missing', 'reset: the schema without its mark -> refused');
rollback to marked;

delete from public.shop_settings;
insert into seen values ('no row', pg_temp.raw());
select throws_ok(:'reset', 'P0001', 'demo_no_recipient', 'reset: no shop_settings row -> refused');
select is(pg_temp.raw(), (select v from seen where k = 'no row'), '... and no row changed');
rollback to marked;

select pg_temp.recipient('0' || repeat('1', 9));
insert into seen values ('not fake', pg_temp.raw());
select throws_ok(:'reset', 'P0001', 'demo_recipient_not_fake', 'reset: a number that is not fake -> refused, not named');
select is(pg_temp.raw(), (select v from seen where k = 'not fake'), '... and no row changed');
rollback to marked;

insert into public.staff (user_id, role, display_name) values ('37000000-0000-0000-0000-000000000004', 'waiter', 'คนอื่น');
insert into seen values ('other staff', pg_temp.raw());
select throws_ok(:'reset', 'P0001', 'demo_unexpected_staff', 'reset: an account that is not on the list -> refused');
select is(pg_temp.raw(), (select v from seen where k = 'other staff'), '... and no row changed');
rollback to marked;

insert into public.staff (user_id, role, display_name, active) values ('37000000-0000-0000-0000-000000000004', 'manager', 'ตี๋อ้วน', false);
select throws_ok(:'reset', 'P0001', 'demo_unexpected_staff', 'reset: a second account with a demo name -> refused');
rollback to marked;

update public.staff set role = 'manager' where display_name = 'น้องต้นหอม';
select throws_ok(:'reset', 'P0001', 'demo_unexpected_staff', 'reset: a demo name with another role -> refused');
rollback to marked;

update public.staff set active = false where display_name = 'ป้าหมี่';
select throws_ok(:'reset', 'P0001', 'demo_staff_missing', 'reset: a demo account switched off -> refused');
rollback to marked;

alter table public.payments disable trigger payments_guard;
select throws_ok(:'reset', 'P0001', 'demo_trigger_off', 'reset: a trigger already off -> refused, not hidden');
rollback to marked;

update public.menu_items set name = 'ชื่ออื่น' where name = 'ชาไทย';
insert into seen values ('sample', pg_temp.raw());
select throws_ok(:'reset', 'P0001', 'demo_sample_not_found', 'reset: a sample dish that is not on the menu -> refused');
select is(pg_temp.raw(), (select v from seen where k = 'sample'), '... and no row changed');
rollback to marked;

-- ---------------------------------------------------------------------------
-- 3. a failure half way
-- ---------------------------------------------------------------------------
-- truncate itself fails, at the moment the triggers are off
create table public.t37_in_the_way (bill_id bigint references public.bills (id));
insert into seen values ('truncate', pg_temp.raw());
select throws_ok(:'reset', '0A000', null, 'reset fails while the triggers are off');
select is(pg_temp.triggers_off(), 0::bigint, '... and no trigger is left off');
select is(pg_temp.raw(), (select v from seen where k = 'truncate'), '... and no row changed');
rollback to marked;

-- a sample order is refused, after the old bills were removed
update public.option_groups set min_select = 2, max_select = 2 where name = 'เส้น';
insert into seen values ('order', pg_temp.raw());
select throws_ok(:'reset', null, null, 'reset fails after the old bills were removed');
select is(pg_temp.triggers_off(), 0::bigint, '... and no trigger is left off');
select is(pg_temp.raw(), (select v from seen where k = 'order'), '... and the old bills are back');
rollback to marked;

-- ---------------------------------------------------------------------------
-- 4. a good run
-- ---------------------------------------------------------------------------
insert into seen values
  ('kept', (select md5(string_agg(x::text, '|' order by x::text)) from (
     select k::text as x from public.table_tokens k union all select s::text from public.staff s
     union all select h::text from public.shop_settings h union all select t::text from public.tables t) u)),
  ('menu', (select md5(string_agg(x::text, '|' order by x::text)) from (
     select i::text as x from public.menu_items i union all select v::text from public.menu_variants v
     union all select o::text from public.options o) u)),
  ('last bill', (select max(id)::text from public.bills));
update public.menu_variants set price = price + 7, is_available = false where id in (select min(id) from public.menu_variants);
update public.menu_items set is_available = false where name = 'ชาไทย';
update public.options set price_delta = price_delta + 3, is_available = false where name = 'ไข่ดาว';

select lives_ok(:'reset', 'reset: runs');
select is(pg_temp.triggers_off(), 0::bigint, '... and every trigger is on');
select is(
  (select string_agg(concat_ws(' ', t.name, b.status, y.method), ', ' order by t.sort_order, b.id)
     from public.bills b join public.tables t on t.id = b.table_id left join public.payments y on y.bill_id = b.id),
  'โต๊ะ 2 open, โต๊ะ 3 open, โต๊ะ 4 open, โต๊ะ 5 paid cash, โต๊ะ 5 paid transfer, ห่อกลับ 1 open',
  'the six bills; table 1 is free for a visitor');
select is(
  (select string_agg(concat_ws(' ', t.name, o.kitchen_status,
            (select count(*) from public.order_items i where i.order_id = o.id and i.status = 'cancelled')), ', ' order by o.id)
     from public.orders o join public.bills b on b.id = o.bill_id join public.tables t on t.id = b.table_id where b.status = 'open'),
  'โต๊ะ 2 pending 0, โต๊ะ 3 cooking 1, โต๊ะ 4 done 0, โต๊ะ 4 done 0, ห่อกลับ 1 pending 0',
  'the kitchen has something in every state, and one cancelled dish');
select is(
  (select count(*) from public.payments y
    where y.amount_due <> (select sum(p.line_total) from public.order_item_prices p join public.order_items i on i.id = p.order_item_id
                             join public.orders o on o.id = i.order_id where o.bill_id = y.bill_id and i.status = 'active')
       or (y.method = 'cash' and y.cash_received - y.change_given <> y.amount_due)),
  0::bigint, 'every payment is the sum of its dishes, and cash minus change is the amount due');
select is(
  (select md5(string_agg(x::text, '|' order by x::text)) from (
     select k::text as x from public.table_tokens k union all select s::text from public.staff s
     union all select h::text from public.shop_settings h union all select t::text from public.tables t) u),
  (select v from seen where k = 'kept'), 'table tokens, tables, staff and settings are as before');
select is(
  (select md5(string_agg(x::text, '|' order by x::text)) from (
     select i::text as x from public.menu_items i union all select v::text from public.menu_variants v
     union all select o::text from public.options o) u),
  (select v from seen where k = 'menu'), 'prices and switches are back as they were at setup');

-- costs: made up, on all dishes but two
select is(
  (select string_agg(distinct i.name, ', ' order by i.name) from public.menu_items i join public.menu_variants v on v.item_id = i.id
    where not exists (select 1 from public.menu_costs c where c.kind = 'variant' and c.target_id = v.id)),
  'ต้มยำรวมมิตร, ยำวุ้นเส้น', 'two dishes have no cost, to show it');
select is(
  (select count(*) from public.menu_variants v join public.menu_costs c on c.kind = 'variant' and c.target_id = v.id where c.cost >= v.price),
  0::bigint, '... and the others cost less than they sell for');
select is((select count(*) from public.order_items i where not exists (select 1 from public.order_item_costs c where c.order_item_id = i.id)),
  0::bigint, 'every dish of the sample bills remembers its cost');
select is((select count(*) from public.monthly_expenses), 0::bigint, 'no expenses: history.sql has them');

-- ---------------------------------------------------------------------------
-- 5. a second run
-- ---------------------------------------------------------------------------
insert into seen values ('shop', pg_temp.shop()), ('first run', (select max(id)::text from public.bills));
select lives_ok(:'reset', 'reset: runs again');
select is(pg_temp.shop(), (select v from seen where k = 'shop'), '... and gives the same shop');
select ok((select min(id) from public.bills) > (select v::bigint from seen where k = 'first run')
          and (select v::bigint from seen where k = 'first run') > (select v::bigint from seen where k = 'last bill'),
  '... with new ids: a phone that remembers old order ids is not confused');

-- ---------------------------------------------------------------------------
-- 6. the API roles
-- ---------------------------------------------------------------------------
select is(
  (select count(*) from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_schema_privilege(r, 'demo', 'usage')
       or exists (select 1 from pg_class c where c.relnamespace = 'demo'::regnamespace and c.relkind = 'r'
                    and has_table_privilege(r, c.oid, 'select, insert, update, delete, truncate'))),
  0::bigint, 'anon, authenticated and service_role cannot reach the demo schema');

select * from finish();
rollback;
