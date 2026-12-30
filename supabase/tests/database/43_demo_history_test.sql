-- supabase/demo/history.sql: about 5,000 closed bills for the DEMO project,
-- run after reset.sql. This runs the copies in demo-files/, kept equal by
-- tests/unit/demo-history.test.ts. Run with: npm run test:db
begin;
select plan(24);
\set setup `cat demo-files/setup.sql.txt database/demo-files/setup.sql.txt 2>/dev/null`
\set reset `cat demo-files/reset.sql.txt database/demo-files/reset.sql.txt 2>/dev/null`
\set history `cat demo-files/history.sql.txt database/demo-files/history.sql.txt 2>/dev/null`

delete from public.staff;
insert into auth.users (id, email) values
  ('43000000-0000-0000-0000-000000000001', 't43-manager@test.local'),
  ('43000000-0000-0000-0000-000000000002', 't43-kitchen@test.local'),
  ('43000000-0000-0000-0000-000000000003', 't43-waiter@test.local');
insert into public.staff (user_id, role, display_name) values
  ('43000000-0000-0000-0000-000000000001', 'manager', 'ตี๋อ้วน'),
  ('43000000-0000-0000-0000-000000000002', 'kitchen', 'ป้าหมี่'),
  ('43000000-0000-0000-0000-000000000003', 'waiter',  'น้องต้นหอม');
insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
on conflict (id) do update set promptpay_kind = 'mobile', promptpay_id = '0000000000';

create function pg_temp.counts() returns text language sql as $f$
  select concat_ws(' ', (select count(*) from public.bills), (select count(*) from public.orders), (select count(*) from public.order_items),
    (select count(*) from public.payments), (select count(*) from public.order_item_costs), (select count(*) from public.status_events),
    (select count(*) from public.monthly_expense_changes)) $f$;
-- The bills, without ids.
create function pg_temp.shop() returns text language sql as $f$
  select md5(string_agg(line, '|' order by line)) from (
    select concat_ws(' ', t.name, b.status, b.opened_at, b.closed_at, y.method, y.amount_due, y.cash_received, o.source, i.item_name, i.variant_name,
                     i.quantity, i.status, p.line_total, c.line_cost) as line
      from public.bills b join public.tables t on t.id = b.table_id join public.orders o on o.bill_id = b.id
      join public.order_items i on i.order_id = o.id join public.order_item_prices p on p.order_item_id = i.id
      join public.order_item_costs c on c.order_item_id = i.id left join public.payments y on y.bill_id = b.id
     where b.opened_at < (now() at time zone 'Asia/Bangkok')::date::timestamp at time zone 'Asia/Bangkok') s $f$;
create function pg_temp.triggers_off() returns bigint language sql as $f$
  select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid
   where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'O' $f$;
create temp table seen (k text primary key, v text);

-- 1. It refuses what reset.sql refuses, before it touches a row.
insert into seen values ('start', pg_temp.counts());
select throws_ok(:'history', 'P0001', 'demo_mark_missing', 'no demo mark -> refused');
select lives_ok(:'setup', 'setup');
savepoint marked;
update public.shop_settings set promptpay_id = '0' || repeat('1', 9);
select throws_ok(:'history', 'P0001', 'demo_recipient_not_fake', 'a number that is not fake -> refused, not named');
rollback to marked;
update public.staff set display_name = 'คนอื่น' where role = 'waiter';
select throws_ok(:'history', 'P0001', 'demo_unexpected_staff', 'an account that is not on the list -> refused');
rollback to marked;
alter table public.payments disable trigger payments_guard;
select throws_ok(:'history', 'P0001', 'demo_trigger_off', 'a trigger already off -> refused');
rollback to marked;
update public.menu_items set name = 'ชื่ออื่น' where name = 'ชาไทย';
select throws_ok(:'history', 'P0001', 'demo_sample_not_found', 'a dish that is gone -> refused');
rollback to marked;
select is(pg_temp.counts(), (select v from seen where k = 'start'), 'nothing was added by all that');

-- 2. A good run.
select lives_ok(:'reset', 'reset');
select lives_ok(:'history', 'history');
select is(pg_temp.triggers_off(), 0::bigint, '... and every trigger is on');
create temp table h as select b.*, (b.closed_at at time zone 'Asia/Bangkok') as closed_thai from public.bills b
  where b.opened_at < (now() at time zone 'Asia/Bangkok')::date::timestamp at time zone 'Asia/Bangkok';
select is((select concat_ws(' ', count(*) filter (where status = 'open'), min(closed_thai)::date, max(closed_thai)::date) from h),
  (select concat_ws(' ', 0, (date_trunc('month', t) - interval '5 months')::date, t::date - 1) from (select now() at time zone 'Asia/Bangkok' as t) x),
  'all closed, from the first day five months ago to yesterday');
select ok((select count(*) from h) between 3500 and 6500, 'about 5,000');
select is((select count(*) from public.payments y where y.amount_due <> public.bill_total(y.bill_id)
             or (y.method = 'cash' and y.cash_received - y.change_given <> y.amount_due)), 0::bigint, 'every payment is bill_total');
select is((select count(*) from public.order_items i join public.orders o on o.id = i.order_id join h on h.id = o.bill_id
            cross join lateral public.price_line(i.menu_item_id, i.variant_id,
              (select coalesce(jsonb_agg(jsonb_build_object('option_id', x.option_id, 'quantity', x.quantity)), '[]') from public.order_item_options x where x.order_item_id = i.id), i.quantity) q
             join public.order_item_prices p on p.order_item_id = i.id
            where p.line_total <> q.line_total), 0::bigint, 'every dish has the price of the menu');
select ok((select bool_and(x > 0) from (select unnest(array[count(*) filter (where method = 'transfer'), count(*) filter (where method = 'cash')]) from public.payments) y(x))
  and (select count(*) from h where status = 'cancelled') between 20 and 300
  and (select count(*) from public.order_items where status = 'cancelled') > 20, 'transfers, cash, cancelled bills and cancelled dishes');
select ok((select count(*) filter (where extract(hour from closed_thai) in (12, 18)) > 4 * count(*) filter (where extract(hour from closed_thai) in (10, 15)) from h),
  'noon and evening are busier');

-- 3. What the manager sees.
select set_config('request.jwt.claim.sub', '43000000-0000-0000-0000-000000000001', true) \g /dev/null
create temp table report as select public.manager_report_month((date_trunc('month', now() at time zone 'Asia/Bangkok') - interval '1 month')::date) as v,
                                   public.manager_report_month() as this;
select ok((select bool_and((m ->> 'sales')::int > 0) from report, jsonb_array_elements(v -> 'months') with ordinality x(m, n) where n < 6), 'five months with sales');
select is((select (v ->> 'gross_profit')::int + (v ->> 'known_cost')::int + (v ->> 'sales_unknown_cost')::int - (v ->> 'sales')::int from report), 0, 'the parts make the whole');
select ok((select (v ->> 'net_profit')::int > 0 from report), 'the month before has its expenses, and a profit');
select is((select this -> 'net_profit' from report), 'null', 'this month has no expenses yet');
select is((select count(*) from public.monthly_expenses), 5::bigint, '... the five before it have');

-- 4. Again.
insert into seen values ('after', pg_temp.counts()), ('shop', pg_temp.shop());
select lives_ok(:'history', 'a second run');
select is(pg_temp.counts(), (select v from seen where k = 'after'), '... adds nothing');
-- What a run keeps for its transaction only; here both are in one.
select set_config('request.jwt.claim.sub', '', true) \g /dev/null
do $$ begin execute 'set constraints all immediate'; end $$;
\o /dev/null
:reset
:history
\o
select is(pg_temp.shop(), (select v from seen where k = 'shop'), 'reset and history again: the same bills');

select * from finish();
rollback;
