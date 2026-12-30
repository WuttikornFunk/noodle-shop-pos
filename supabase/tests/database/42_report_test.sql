-- public.manager_report_month (20261229110000_manager_report.sql) against
-- figures worked out by hand. Run with: npm run test:db
--
-- The menu of this test: A small 50 (cost 20, from the 20th on 30), A large 60
-- (no cost), B 25 (cost 10), options egg +10 (cost 4), leg +15 (no cost).
--
--   when the money was received (Thai)   what                       sales  cost
--   28 Feb 2025 23:59:59                 B                             25    10   February
--    1 Mar 00:00:00                      A small + egg, x 2           120    48
--   15 Mar 12:30                         A small + leg                 65    20
--                                        B x 2, cancelled               -     -
--   20 Mar 18:05                         A small                       50    30   the new cost
--   21 Mar 18:10                         B, ordered before costs       25     ?
--   31 Mar 23:59:59                      B x 3                         75    30
--                                        A large + leg                 75     ?
--    1 Apr 00:00:00                      B                             25    10   April
--   10 Mar, voided, paid again 2 Apr     A small                       50    20   April
--   15 Mar, voided                       B                              -     -
--   a bill that was cancelled            B                              -     -
--
--   March: sales 410, known cost 128, without a cost 100, gross 182, 5 bills
begin;
select plan(40);

insert into auth.users (id, email) values
  ('42000000-0000-0000-0000-000000000001', 't42-manager@test.local'),
  ('42000000-0000-0000-0000-000000000003', 't42-waiter@test.local');
insert into public.staff (user_id, role, display_name) values
  ('42000000-0000-0000-0000-000000000001', 'manager', 'T42 Manager'),
  ('42000000-0000-0000-0000-000000000003', 'waiter',  'T42 Waiter');
-- Bills of other test runs: out of the way (rolled back).
alter table public.payments disable trigger payments_guard;
update public.payments set received_at = '2020-01-15';

insert into public.menu_categories (name, sort_order) values ('t42 food', 990), ('t42 drink', 991);
insert into public.menu_items (category_id, name) select id, 't42 A' from public.menu_categories where name = 't42 food';
insert into public.menu_items (category_id, name) select id, 't42 B' from public.menu_categories where name = 't42 drink';
insert into public.menu_items (category_id, name) select id, 't42 never sold' from public.menu_categories where name = 't42 drink';
insert into public.menu_variants (item_id, name, price, sort_order)
  select i.id, v.name, v.price, v.n from public.menu_items i
    join (values ('t42 A', 'small', 50, 1), ('t42 A', 'large', 60, 2), ('t42 B', 'one', 25, 1), ('t42 never sold', 'one', 5, 1)) v(item, name, price, n)
      on v.item = i.name;
insert into public.option_groups (name, min_select, max_select) values ('t42', 0, 3);
insert into public.options (group_id, name, price_delta) select g.id, v.name, v.price
  from public.option_groups g, (values ('egg', 10), ('leg', 15), ('free', 0)) v(name, price) where g.name = 't42';
insert into public.menu_item_option_groups (item_id, group_id)
  select i.id, g.id from public.menu_items i, public.option_groups g where i.name = 't42 A' and g.name = 't42';

create function pg_temp.variant(p_item text, p_name text) returns bigint language sql stable as
  $f$ select v.id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 't42 ' || p_item and v.name = p_name $f$;
create function pg_temp.option(p text) returns bigint language sql stable as
  $f$ select o.id from public.options o join public.option_groups g on g.id = o.group_id where g.name = 't42' and o.name = p $f$;
create function pg_temp.line(p_item text, p_variant text, p_quantity integer, p_option text default null) returns jsonb language sql stable as $f$
  select jsonb_build_object('item_id', (select id from public.menu_items where name = 't42 ' || p_item), 'variant_id', pg_temp.variant(p_item, p_variant),
    'quantity', p_quantity, 'options', case when p_option is null then '[]'::jsonb
      else jsonb_build_array(jsonb_build_object('option_id', pg_temp.option(p_option), 'quantity', 1)) end) $f$;
-- A new table with a bill; p_at null = not paid.
create function pg_temp.sell(p_name text, p_at timestamptz, variadic p_lines jsonb[]) returns bigint language plpgsql as $f$
declare v_bill bigint; v_total integer;
begin
  insert into public.tables (name, kind, sort_order) values ('t42 ' || p_name, 'dine_in', 990);
  select bill_id into v_bill from public.place_order((select id from public.tables where name = 't42 ' || p_name), to_jsonb(p_lines), null);
  if p_at is not null then perform pg_temp.pay(v_bill, p_at); end if;
  return v_bill;
end $f$;
create function pg_temp.pay(p_bill bigint, p_at timestamptz) returns void language plpgsql as $f$
declare v_total integer := public.bill_total(p_bill);
begin
  perform public.record_payment(p_bill, 'transfer', null, '42000000-0000-0000-0000-000000000003', v_total);
  update public.payments set received_at = p_at where bill_id = p_bill and voided_at is null;
end $f$;
create function pg_temp.void(p_bill bigint) returns void language sql as $f$
  select public.void_payment(id, 't42', '42000000-0000-0000-0000-000000000001') from public.payments where bill_id = p_bill and voided_at is null $f$;
create temp table r (k text primary key, v jsonb);

select set_config('request.jwt.claim.sub', '42000000-0000-0000-0000-000000000001', true) \g /dev/null

-- ---------------------------------------------------------------------------
-- 1. No data at all
-- ---------------------------------------------------------------------------
select lives_ok($$insert into r select 'empty', public.manager_report_month('2024-05-17')$$, 'a month without data');
select is((select v - array['server_now', 'days', 'months', 'hours', 'items_without_cost', 'options_without_cost', 'slowest', 'compare', 'expenses', 'previous_expenses'] from r where k = 'empty'),
  '{"month": "2024-05", "complete": true, "from": "2024-05-01", "to": "2024-05-31", "sales": 0, "known_cost": 0, "sales_unknown_cost": 0,
    "gross_profit": 0, "bills": 0, "average_bill": null, "paid_options_without_cost": 0, "net_profit": null, "items": [], "categories": [], "open_days": 0}',
  'zeros, no average (nothing divided by zero), no net profit; any day of the month will do');
select is((select v -> 'compare' ->> 'sales_percent' from r where k = 'empty'), null, 'no percentage of nothing');
select is((select count(*) from r, jsonb_array_elements(v -> 'hours') h where k = 'empty' and h -> 'average' = '0'), 24::bigint, '24 hours of 0');
select throws_ok($$select public.manager_report_month('2019-12-31')$$, '22023', 'invalid_month', 'before 2020');
select throws_ok($$select public.manager_report_month((now() at time zone 'Asia/Bangkok')::date + 31)$$, '22023', 'invalid_month', 'a month that has not come');
select set_config('request.jwt.claim.sub', '42000000-0000-0000-0000-000000000003', true) \g /dev/null
select throws_ok($$select public.manager_report_month('2025-03-01')$$, 'P0001', 'staff_not_allowed', 'a waiter');
select set_config('request.jwt.claim.sub', '42000000-0000-0000-0000-000000000001', true) \g /dev/null

-- ---------------------------------------------------------------------------
-- 2. The table at the top
-- ---------------------------------------------------------------------------
select public.manager_set_cost('variant', pg_temp.variant('A', 'small'), null, 20) \g /dev/null
select public.manager_set_cost('variant', pg_temp.variant('B', 'one'), null, 10) \g /dev/null
select public.manager_set_cost('option', pg_temp.option('egg'), null, 4) \g /dev/null

select pg_temp.sell('feb', '2025-02-28 23:59:59+07', pg_temp.line('B', 'one', 1)) \g /dev/null
select pg_temp.sell('mar 1', '2025-03-01 00:00:00+07', pg_temp.line('A', 'small', 2, 'egg')) \g /dev/null
-- One dish of this bill is cancelled before it is paid.
create temp table mar15 as select pg_temp.sell('mar 15', null, pg_temp.line('A', 'small', 1, 'leg'), pg_temp.line('B', 'one', 2)) as bill;
select public.cancel_order_item(i.id, 't42', '42000000-0000-0000-0000-000000000003')
  from public.order_items i join public.orders o on o.id = i.order_id, mar15 where o.bill_id = mar15.bill and i.item_name = 't42 B' \g /dev/null
select pg_temp.pay(bill, '2025-03-15 12:30+07') from mar15 \g /dev/null
select pg_temp.sell('mar 31', '2025-03-31 23:59:59+07', pg_temp.line('B', 'one', 3), pg_temp.line('A', 'large', 1, 'leg')) \g /dev/null
select pg_temp.sell('apr 1', '2025-04-01 00:00:00+07', pg_temp.line('B', 'one', 1)) \g /dev/null
create temp table twice as select pg_temp.sell('twice', '2025-03-10 12:00+07', pg_temp.line('A', 'small', 1)) as bill;
select pg_temp.void(bill) from twice \g /dev/null
select pg_temp.pay(bill, '2025-04-02 12:00+07') from twice \g /dev/null
select pg_temp.void(pg_temp.sell('voided', '2025-03-15 12:45+07', pg_temp.line('B', 'one', 1))) \g /dev/null
select public.cancel_bill(pg_temp.sell('cancelled', null, pg_temp.line('B', 'one', 1)), 't42', '42000000-0000-0000-0000-000000000001') \g /dev/null
-- The cost changes in the middle of the month.
select public.manager_set_cost('variant', pg_temp.variant('A', 'small'), 20, 30) \g /dev/null
select pg_temp.sell('mar 20', '2025-03-20 18:05+07', pg_temp.line('A', 'small', 1)) \g /dev/null
-- A dish from before there were costs: it has no copy.
create temp table old as select pg_temp.sell('mar 21', '2025-03-21 18:10+07', pg_temp.line('B', 'one', 1)) as bill;
alter table public.order_item_costs disable trigger order_item_costs_reject_change;
delete from public.order_item_costs c using public.order_items i, public.orders o, old
  where c.order_item_id = i.id and o.id = i.order_id and o.bill_id = old.bill;

insert into r select 'mar', public.manager_report_month('2025-03-01');
select is((select jsonb_build_object('s', v -> 'sales', 'c', v -> 'known_cost', 'u', v -> 'sales_unknown_cost', 'g', v -> 'gross_profit',
                                     'b', v -> 'bills', 'a', v -> 'average_bill', 'o', v -> 'paid_options_without_cost') from r where k = 'mar'),
  '{"s": 410, "c": 128, "u": 100, "g": 182, "b": 5, "a": 82, "o": 2}', 'March, as worked out by hand');
select is((select sum((v ->> 'gross_profit')::int + (v ->> 'known_cost')::int + (v ->> 'sales_unknown_cost')::int) from r where k = 'mar'), 410::bigint,
  'sales = gross profit + known cost + sales without a cost');
select is((select (v ->> 'sales')::bigint from r where k = 'mar'),
  (select sum(amount_due) from public.payments where voided_at is null and received_at >= '2025-02-28 17:00Z' and received_at < '2025-03-31 17:00Z'),
  'the sales are the money of the payments');
select is((select v -> 'compare' from r where k = 'mar'),
  '{"month": "2025-02", "from": "2025-02-01", "to": "2025-02-28", "sales": 25, "gross_profit": 15, "bills": 1, "average_bill": 25,
    "sales_percent": 1540, "gross_profit_percent": 1113, "bills_percent": 400, "average_bill_percent": 228}',
  'against the whole of February: the month is over');
select is((select jsonb_agg(x - 'item_id' - 'category_id') from r, jsonb_array_elements(v -> 'items') x where k = 'mar'),
  '[{"name": "t42 A", "quantity": 5, "sales": 310, "sales_unknown_cost": 75, "gross_profit": 137, "profit_per_piece": 34},
    {"name": "t42 B", "quantity": 4, "sales": 100, "sales_unknown_cost": 25, "gross_profit": 45, "profit_per_piece": 15}]',
  'by dish: the profit of a piece is of the pieces with a cost (137 / 4, 45 / 3)');
select is((select jsonb_agg(x - 'category_id') from r, jsonb_array_elements(v -> 'categories') x where k = 'mar'),
  '[{"name": "t42 food", "quantity": 5, "sales": 310, "sales_unknown_cost": 75, "gross_profit": 137, "share_percent": 76},
    {"name": "t42 drink", "quantity": 4, "sales": 100, "sales_unknown_cost": 25, "gross_profit": 45, "share_percent": 24}]', 'by category');
select is((select jsonb_agg(x) from r, jsonb_array_elements(v -> 'hours') x where k = 'mar' and x -> 'bills' <> '0'),
  '[{"hour": 0, "bills": 1, "average": 0.2}, {"hour": 12, "bills": 1, "average": 0.2}, {"hour": 18, "bills": 2, "average": 0.4}, {"hour": 23, "bills": 1, "average": 0.2}]',
  'by Thai hour, on an average of the five days with bills');
select is((select v -> 'open_days' from r where k = 'mar'), '5', '... and the five days');
select is((select jsonb_agg(jsonb_build_array(x -> 'month', x -> 'sales', x -> 'gross_profit', x -> 'bills', x -> 'complete')) from r, jsonb_array_elements(v -> 'months') x where k = 'mar'),
  '[["2024-10", 0, 0, 0, true], ["2024-11", 0, 0, 0, true], ["2024-12", 0, 0, 0, true], ["2025-01", 0, 0, 0, true], ["2025-02", 25, 15, 1, true], ["2025-03", 410, 182, 5, true]]',
  'six months, up to the one asked for when it is long ago');
insert into r select 'apr', public.manager_report_month('2025-04-30');
select is((select jsonb_build_array(v -> 'sales', v -> 'known_cost', v -> 'bills') from r where k = 'apr'), '[75, 30, 2]',
  'April has the bill of midnight, and the one that was paid again');
select ok((select v -> 'items_without_cost' @> '[{"name": "t42 A", "variants": ["large"], "sales_unknown_cost": 75}]' from r where k = 'mar'), 'A large has no cost: named, with what it sold');
select ok((select not v -> 'items_without_cost' @> '[{"name": "t42 B"}]' from r where k = 'mar'), 'B has one');
select is((select jsonb_agg(x -> 'name') from r, jsonb_array_elements(v -> 'options_without_cost') x where k = 'mar' and x ->> 'group_name' = 't42'), '["leg"]',
  'the option that costs money and has no cost; not the free one');
select is((select jsonb_array_length(v -> 'slowest') from r where k = 'mar'), 5, 'the five that sell least');
update public.menu_items set is_available = false where name not in ('t42 A', 't42 B', 't42 never sold');
select is((select jsonb_agg(x -> 'name') from jsonb_array_elements(public.manager_report_month('2025-03-01') -> 'slowest') x), '["t42 never sold", "t42 B", "t42 A"]',
  '... least first, one that never sold included, dishes switched off left out');

-- The dish leaves the menu: its sales stay, under the copied name.
savepoint s;
delete from public.menu_item_option_groups where item_id = (select id from public.menu_items where name = 't42 A');
delete from public.menu_variants where id in (pg_temp.variant('A', 'small'), pg_temp.variant('A', 'large'));
delete from public.menu_items where name = 't42 A';
insert into r select 'gone', public.manager_report_month('2025-03-01');
select is((select v -> 'gross_profit' from r where k = 'gone'), '182', 'a dish deleted from the menu: the same profit');
select ok((select v -> 'items' @> '[{"item_id": null, "name": "t42 A", "category_id": null, "sales": 310}]' from r where k = 'gone'), '... and its old name');
rollback to s;

-- ---------------------------------------------------------------------------
-- 3. Expenses and net profit
-- ---------------------------------------------------------------------------
select is((select v -> 'net_profit' from r where k = 'mar'), 'null', 'no expenses: the net profit is unknown, not 182');
select is((select v -> 'expenses' from r where k = 'mar'),
  '{"rent": null, "wages": null, "utilities": null, "other": null, "total": null, "missing": ["rent", "wages", "utilities", "other"], "last_change": null}', '... and says which are missing');
select public.manager_set_expenses('2025-03-01', '{"rent": null, "wages": null, "utilities": null, "other": null}', '{"rent": 100, "wages": null, "utilities": 0, "other": 0}') \g /dev/null
insert into r select 'rent', public.manager_report_month('2025-03-01');
select is((select jsonb_build_array(v -> 'net_profit', v -> 'expenses' -> 'total', v -> 'expenses' -> 'missing') from r where k = 'rent'),
  '[null, 100, ["wages"]]', 'one still missing: a total so far, no net profit');
select public.manager_set_expenses('2025-03-01', '{"rent": 100, "wages": null, "utilities": 0, "other": 0}', '{"rent": 100, "wages": 50, "utilities": 0, "other": 0}') \g /dev/null
insert into r select 'all', public.manager_report_month('2025-03-01');
select is((select jsonb_build_array(v -> 'net_profit', v -> 'expenses' -> 'total', v -> 'expenses' -> 'missing', v -> 'expenses' -> 'last_change' -> 'by_name') from r where k = 'all'),
  '[32, 150, [], "T42 Manager"]', 'all four, 0 included: 182 - 150');
select is((select x -> 'net_profit' from r, jsonb_array_elements(v -> 'months') x where k = 'all' and x ->> 'month' = '2025-03'), '32', '... in the six months too');
select is((public.manager_report_month('2025-04-01') -> 'previous_expenses' ->> 'total')::int, 150, 'April gets March''s, to fill in from');
select public.manager_set_expenses('2025-03-01', '{"rent": 100, "wages": 50, "utilities": 0, "other": 0}', '{"rent": 1000, "wages": 50, "utilities": 0, "other": 0}') \g /dev/null
select is(public.manager_report_month('2025-03-01') -> 'net_profit', '-868', 'a loss is a loss');

-- ---------------------------------------------------------------------------
-- 4. This month, which is not over
-- ---------------------------------------------------------------------------
create temp table d as
  select today, date_trunc('month', today::timestamp)::date as first,
         (date_trunc('month', today::timestamp) - interval '1 month')::date as before,
         -- the same day of the month before, or its last day
         (select max(x::date) from generate_series(date_trunc('month', today::timestamp) - interval '1 month', date_trunc('month', today::timestamp) - interval '1 day', interval '1 day') x
           where extract(day from x) <= extract(day from today)) as cut
    from (select (now() at time zone 'Asia/Bangkok')::date as today) t;
select pg_temp.sell('now', now(), pg_temp.line('B', 'one', 4)) \g /dev/null
select pg_temp.sell('first', before::timestamp at time zone 'Asia/Bangkok', pg_temp.line('B', 'one', 1)) from d \g /dev/null
select pg_temp.sell('cut', (cut + time '23:59:59') at time zone 'Asia/Bangkok', pg_temp.line('B', 'one', 2)) from d \g /dev/null
select pg_temp.sell('after the cut', (cut + 1)::timestamp at time zone 'Asia/Bangkok', pg_temp.line('B', 'one', 10)) from d \g /dev/null
insert into r select 'now', public.manager_report_month();
select is((select jsonb_build_array(v -> 'complete', v -> 'from', v -> 'to') from r where k = 'now'),
  (select jsonb_build_array(false, first, today) from d), 'no month asked for: this one, up to today');
select is((select jsonb_build_array(v -> 'compare' -> 'from', v -> 'compare' -> 'to') from r where k = 'now'),
  (select jsonb_build_array(before, cut) from d), 'against the same days of the month before, which are in the answer');
select is((select v -> 'compare' -> 'sales' from r where k = 'now'), '75', '... the day after the last one does not count');
select is((select jsonb_array_length(v -> 'months') from r where k = 'now'), 6, 'six months');
select is((select v -> 'months' -> 5 -> 'complete' from r where k = 'now'), 'false', '... the last one is not over');
select is((select v -> 'months' from r where k = 'now') = (public.manager_report_month((select before from d)) -> 'months'), true,
  'the month before shows the same six months');
select ok((select (v ->> 'sales')::int >= 100 from r where k = 'now'), 'today is in it');

-- ---------------------------------------------------------------------------
-- 5. It only reads
-- ---------------------------------------------------------------------------
select is((select provolatile::text || prosecdef from pg_proc where oid = 'public.manager_report_month(date)'::regprocedure), 'strue', 'stable, security definer');
select is((select bool_and(proconfig = array['search_path=""']) from pg_proc where pronamespace = 'public'::regnamespace
            and (proname ~ '^report_' or proname in ('manager_report_month', 'manager_get_costs', 'manager_set_cost', 'manager_set_expenses', 'order_item_costs_remember', 'thai_midnight', 'expense_amounts_check'))),
  true, 'every new function has a fixed search_path');

select * from finish();
rollback;
