-- public.manager_report_day, public.manager_report_year and the days of
-- public.manager_report_month (20261230100000_report_periods.sql) against
-- figures worked out by hand. Run with: npm run test:db
--
-- The menu of this test: A 50 (cost 20), B 25 (cost 10), C 40 (no cost).
--
--   when the money was received (Thai)   what                sales  cost
--   20 May 2024 12:00                    B                      25    10   the year before
--   31 Dec 2024 23:59:59                 A                      50    20   the year before
--    1 Jan 2025 00:00:00                 B                      25    10
--    9 Mar 23:59:59                      B                      25    10   the day before
--   10 Mar 00:00:00                      A x 2                 100    40
--   10 Mar 12:30                         B                      25    10
--                                        A, cancelled            -     -
--   10 Mar 12:59:59                      C                      40     ?
--   10 Mar 23:59:59                      B x 2                  50    20
--   11 Mar 00:00:00                      B                      25    10   the day after
--   10 Mar, voided, paid again 2 Apr     A                      50    20   April
--   10 Mar, voided                       B                       -     -
--   a bill that was cancelled            B                       -     -
--
--   10 March: sales 215, known cost 70, without a cost 40, gross 105, 4 bills
--   2025:     sales 340, known cost 120, without a cost 40, gross 180, 8 bills
begin;
select plan(44);

insert into auth.users (id, email) values
  ('44000000-0000-0000-0000-000000000001', 't44-manager@test.local'),
  ('44000000-0000-0000-0000-000000000002', 't44-kitchen@test.local'),
  ('44000000-0000-0000-0000-000000000003', 't44-waiter@test.local'),
  ('44000000-0000-0000-0000-000000000004', 't44-nobody@test.local');
insert into public.staff (user_id, role, display_name) values
  ('44000000-0000-0000-0000-000000000001', 'manager', 'T44 Manager'),
  ('44000000-0000-0000-0000-000000000002', 'kitchen', 'T44 Kitchen'),
  ('44000000-0000-0000-0000-000000000003', 'waiter',  'T44 Waiter');
-- Bills and expenses of other test runs: out of the way (rolled back).
alter table public.payments disable trigger payments_guard;
update public.payments set received_at = '2020-01-15';
delete from public.monthly_expenses;

insert into public.menu_categories (name, sort_order) values ('t44 food', 990), ('t44 drink', 991);
insert into public.menu_items (category_id, name)
  select c.id, v.item from public.menu_categories c
    join (values ('t44 food', 't44 A'), ('t44 drink', 't44 B'), ('t44 drink', 't44 C')) v(category, item) on v.category = c.name;
insert into public.menu_variants (item_id, name, price, sort_order)
  select i.id, 'one', v.price, 1 from public.menu_items i
    join (values ('t44 A', 50), ('t44 B', 25), ('t44 C', 40)) v(item, price) on v.item = i.name;

create function pg_temp.variant(p_item text) returns bigint language sql stable as
  $f$ select v.id from public.menu_variants v join public.menu_items i on i.id = v.item_id where i.name = 't44 ' || p_item $f$;
create function pg_temp.line(p_item text, p_quantity integer) returns jsonb language sql stable as $f$
  select jsonb_build_object('item_id', (select id from public.menu_items where name = 't44 ' || p_item), 'variant_id', pg_temp.variant(p_item),
    'quantity', p_quantity, 'options', '[]'::jsonb) $f$;
create function pg_temp.pay(p_bill bigint, p_at timestamptz) returns void language plpgsql as $f$
begin
  perform public.record_payment(p_bill, 'transfer', null, '44000000-0000-0000-0000-000000000003', public.bill_total(p_bill));
  update public.payments set received_at = p_at where bill_id = p_bill and voided_at is null;
end $f$;
-- A new table with a bill; p_at null = not paid.
create function pg_temp.sell(p_name text, p_at timestamptz, variadic p_lines jsonb[]) returns bigint language plpgsql as $f$
declare v_bill bigint;
begin
  insert into public.tables (name, kind, sort_order) values ('t44 ' || p_name, 'dine_in', 990);
  select bill_id into v_bill from public.place_order((select id from public.tables where name = 't44 ' || p_name), to_jsonb(p_lines), null);
  if p_at is not null then perform pg_temp.pay(v_bill, p_at); end if;
  return v_bill;
end $f$;
create function pg_temp.void(p_bill bigint) returns void language sql as $f$
  select public.void_payment(id, 't44', '44000000-0000-0000-0000-000000000001') from public.payments where bill_id = p_bill and voided_at is null $f$;
create function pg_temp.act_as(p_no text) returns void language sql as
  $f$ select set_config('request.jwt.claim.sub', case when p_no <> '' then '44000000-0000-0000-0000-00000000000' || p_no else '' end, true) $f$;
create temp table r (k text primary key, v jsonb);

-- ---------------------------------------------------------------------------
-- 1. Who
-- ---------------------------------------------------------------------------
select pg_temp.act_as('3') \g /dev/null
select throws_ok($$select public.manager_report_day('2025-03-10')$$, 'P0001', 'staff_not_allowed', 'day: a waiter');
select throws_ok($$select public.manager_report_year(2025)$$, 'P0001', 'staff_not_allowed', 'year: a waiter');
select pg_temp.act_as('2') \g /dev/null
select throws_ok($$select public.manager_report_day('2025-03-10')$$, 'P0001', 'staff_not_allowed', 'day: the kitchen');
select throws_ok($$select public.manager_report_year(2025)$$, 'P0001', 'staff_not_allowed', 'year: the kitchen');
select pg_temp.act_as('4') \g /dev/null
select throws_ok($$select public.manager_report_day('1999-01-01')$$, 'P0001', 'staff_not_allowed', 'day: an account that is not staff, before the day is looked at');
select throws_ok($$select public.manager_report_year(1999)$$, 'P0001', 'staff_not_allowed', 'year: the same');
select pg_temp.act_as('') \g /dev/null
select throws_ok($$select public.manager_report_day()$$, 'P0001', 'staff_not_allowed', 'day: nobody');
select throws_ok($$select public.manager_report_year()$$, 'P0001', 'staff_not_allowed', 'year: nobody');
select pg_temp.act_as('1') \g /dev/null

-- ---------------------------------------------------------------------------
-- 2. Which days and years there are; no data at all
-- ---------------------------------------------------------------------------
select throws_ok($$select public.manager_report_day('2019-12-31')$$, '22023', 'invalid_day', 'a day before 2020');
select throws_ok($$select public.manager_report_day((now() at time zone 'Asia/Bangkok')::date + 1)$$, '22023', 'invalid_day', 'tomorrow');
select throws_ok($$select public.manager_report_year(2019)$$, '22023', 'invalid_year', 'a year before 2020');
select throws_ok($$select public.manager_report_year(extract(year from now() at time zone 'Asia/Bangkok')::integer + 1)$$, '22023', 'invalid_year', 'next year');
select lives_ok($$select public.manager_report_day('2020-01-01'), public.manager_report_year(2020)$$, 'the first day and year there are');

insert into r values ('no day', public.manager_report_day('2024-05-17')), ('no year', public.manager_report_year(2022)), ('no month', public.manager_report_month('2024-02-01'));
select is((select v - array['server_now', 'hours'] from r where k = 'no day'),
  '{"day": "2024-05-17", "complete": true, "sales": 0, "known_cost": 0, "sales_unknown_cost": 0, "gross_profit": 0, "bills": 0,
    "average_bill": null, "paid_options_without_cost": 0, "items": [], "categories": [],
    "compare": {"day": "2024-05-16", "sales": 0, "gross_profit": 0, "bills": 0, "average_bill": null,
                "sales_percent": null, "gross_profit_percent": null, "bills_percent": null, "average_bill_percent": null}}',
  'a day without data: zeros, no average, no percentage of nothing');
select is((select jsonb_agg(x) from r, jsonb_array_elements(v -> 'hours') x where k = 'no day'),
  (select jsonb_agg(jsonb_build_object('hour', h, 'bills', 0, 'sales', 0) order by h) from generate_series(0, 23) h), '... and 24 hours of 0');
select is((select v - array['server_now', 'months'] from r where k = 'no year'),
  '{"year": 2022, "complete": true, "from": "2022-01-01", "to": "2022-12-31", "sales": 0, "known_cost": 0, "sales_unknown_cost": 0,
    "gross_profit": 0, "bills": 0, "average_bill": null, "paid_options_without_cost": 0,
    "expenses": null, "months_missing_expenses": [], "net_profit": null,
    "compare": {"year": 2021, "from": "2021-01-01", "to": "2021-12-31", "sales": 0, "gross_profit": 0, "bills": 0, "average_bill": null,
                "sales_percent": null, "gross_profit_percent": null, "bills_percent": null, "average_bill_percent": null}}',
  'a year without data: the same, and its net profit is unknown, not 0');
select is((select jsonb_build_array(jsonb_array_length(v -> 'months'), v -> 'months' -> 0, v -> 'months' -> 11 -> 'month') from r where k = 'no year'),
  '[12, {"month": "2022-01", "complete": true, "sales": 0, "known_cost": 0, "sales_unknown_cost": 0, "gross_profit": 0, "bills": 0,
         "expenses": null, "net_profit": null}, "2022-12"]', '... and twelve months');
select is((select jsonb_build_array(jsonb_array_length(v -> 'days'), v -> 'days' -> 0, v -> 'days' -> 28) from r where k = 'no month'),
  '[29, {"date": "2024-02-01", "sales": 0, "bills": 0}, {"date": "2024-02-29", "sales": 0, "bills": 0}]', 'a month without data has all its days, 29 February too');

-- ---------------------------------------------------------------------------
-- 3. The table at the top: the day
-- ---------------------------------------------------------------------------
select public.manager_set_cost('variant', pg_temp.variant('A'), null, 20) \g /dev/null
select public.manager_set_cost('variant', pg_temp.variant('B'), null, 10) \g /dev/null

select pg_temp.sell('2024', '2024-05-20 12:00+07', pg_temp.line('B', 1)) \g /dev/null
select pg_temp.sell('dec 31', '2024-12-31 23:59:59+07', pg_temp.line('A', 1)) \g /dev/null
select pg_temp.sell('jan 1', '2025-01-01 00:00:00+07', pg_temp.line('B', 1)) \g /dev/null
select pg_temp.sell('mar 9', '2025-03-09 23:59:59+07', pg_temp.line('B', 1)) \g /dev/null
select pg_temp.sell('midnight', '2025-03-10 00:00:00+07', pg_temp.line('A', 2)) \g /dev/null
create temp table noon as select pg_temp.sell('noon', null, pg_temp.line('B', 1), pg_temp.line('A', 1)) as bill;
select public.cancel_order_item(i.id, 't44', '44000000-0000-0000-0000-000000000003')
  from public.order_items i join public.orders o on o.id = i.order_id, noon where o.bill_id = noon.bill and i.item_name = 't44 A' \g /dev/null
select pg_temp.pay(bill, '2025-03-10 12:30+07') from noon \g /dev/null
select pg_temp.sell('no cost', '2025-03-10 12:59:59+07', pg_temp.line('C', 1)) \g /dev/null
select pg_temp.sell('last', '2025-03-10 23:59:59+07', pg_temp.line('B', 2)) \g /dev/null
select pg_temp.sell('mar 11', '2025-03-11 00:00:00+07', pg_temp.line('B', 1)) \g /dev/null
create temp table twice as select pg_temp.sell('twice', '2025-03-10 12:00+07', pg_temp.line('A', 1)) as bill;
select pg_temp.void(bill) from twice \g /dev/null
select pg_temp.pay(bill, '2025-04-02 12:00+07') from twice \g /dev/null
select pg_temp.void(pg_temp.sell('voided', '2025-03-10 12:45+07', pg_temp.line('B', 1))) \g /dev/null
select public.cancel_bill(pg_temp.sell('cancelled', null, pg_temp.line('B', 1)), 't44', '44000000-0000-0000-0000-000000000001') \g /dev/null
-- Costs are the copies of the order: a new one changes nothing here.
select public.manager_set_cost('variant', pg_temp.variant('A'), 20, 45) \g /dev/null

insert into r values ('day', public.manager_report_day('2025-03-10')), ('mar', public.manager_report_month('2025-03-10')), ('year', public.manager_report_year(2025));
select is((select v - array['server_now', 'hours', 'items', 'categories', 'compare'] from r where k = 'day'),
  '{"day": "2025-03-10", "complete": true, "sales": 215, "known_cost": 70, "sales_unknown_cost": 40, "gross_profit": 105, "bills": 4,
    "average_bill": 54, "paid_options_without_cost": 0}', 'the day, from midnight to midnight in Thailand');
select is((select v -> 'sales' from r where k = 'day'),
  (select to_jsonb(sum(amount_due)) from public.payments where voided_at is null and received_at >= '2025-03-09 17:00Z' and received_at < '2025-03-10 17:00Z'),
  'the sales are the money of the payments');
select is((select v -> 'compare' from r where k = 'day'),
  '{"day": "2025-03-09", "sales": 25, "gross_profit": 15, "bills": 1, "average_bill": 25,
    "sales_percent": 760, "gross_profit_percent": 600, "bills_percent": 300, "average_bill_percent": 116}', 'against the day before');
select is((select jsonb_agg(x) from r, jsonb_array_elements(v -> 'hours') x where k = 'day' and x -> 'bills' <> '0'),
  '[{"hour": 0, "bills": 1, "sales": 100}, {"hour": 12, "bills": 2, "sales": 65}, {"hour": 23, "bills": 1, "sales": 50}]', 'by Thai hour: what was sold, no average');
select is((select sum((x ->> 'sales')::int) from r, jsonb_array_elements(v -> 'hours') x where k = 'day'), 215::bigint, '... together the sales of the day');
select is((select jsonb_agg(x - 'item_id' - 'category_id') from r, jsonb_array_elements(v -> 'items') x where k = 'day'),
  '[{"name": "t44 A", "quantity": 2, "sales": 100, "sales_unknown_cost": 0, "gross_profit": 60, "profit_per_piece": 30},
    {"name": "t44 B", "quantity": 3, "sales": 75, "sales_unknown_cost": 0, "gross_profit": 45, "profit_per_piece": 15},
    {"name": "t44 C", "quantity": 1, "sales": 40, "sales_unknown_cost": 40, "gross_profit": null, "profit_per_piece": null}]', 'by dish; without a cost no profit');
select is((select jsonb_agg(x - 'category_id') from r, jsonb_array_elements(v -> 'categories') x where k = 'day'),
  '[{"name": "t44 drink", "quantity": 4, "sales": 115, "sales_unknown_cost": 40, "gross_profit": 45, "share_percent": 53},
    {"name": "t44 food", "quantity": 2, "sales": 100, "sales_unknown_cost": 0, "gross_profit": 60, "share_percent": 47}]', 'by category');

-- ---------------------------------------------------------------------------
-- 4. The days of the month
-- ---------------------------------------------------------------------------
select is((select jsonb_agg(x) from r, jsonb_array_elements(v -> 'days') x where k = 'mar' and x -> 'bills' <> '0'),
  '[{"date": "2025-03-09", "sales": 25, "bills": 1}, {"date": "2025-03-10", "sales": 215, "bills": 4}, {"date": "2025-03-11", "sales": 25, "bills": 1}]', 'the days with bills');
select is((select jsonb_agg(x -> 'date') from r, jsonb_array_elements(v -> 'days') x where k = 'mar'),
  (select jsonb_agg(d::date order by d) from generate_series(timestamp '2025-03-01', '2025-03-31', '1 day') d), 'all 31 days, in order');
select is((select jsonb_build_array(sum((x ->> 'sales')::int), sum((x ->> 'bills')::int)) from r, jsonb_array_elements(v -> 'days') x where k = 'mar'),
  (select jsonb_build_array(v -> 'sales', v -> 'bills') from r where k = 'mar'), 'together the sales and bills of the month');

-- ---------------------------------------------------------------------------
-- 5. The year
-- ---------------------------------------------------------------------------
select is((select v - array['server_now', 'months', 'compare'] from r where k = 'year'),
  '{"year": 2025, "complete": true, "from": "2025-01-01", "to": "2025-12-31", "sales": 340, "known_cost": 120, "sales_unknown_cost": 40,
    "gross_profit": 180, "bills": 8, "average_bill": 43, "paid_options_without_cost": 0,
    "expenses": null, "months_missing_expenses": ["2025-01", "2025-03", "2025-04"], "net_profit": null}',
  'the year; no net profit without expenses, only the months in use are missing');
select is((select v -> 'compare' from r where k = 'year'),
  '{"year": 2024, "from": "2024-01-01", "to": "2024-12-31", "sales": 75, "gross_profit": 45, "bills": 2, "average_bill": 38,
    "sales_percent": 353, "gross_profit_percent": 300, "bills_percent": 300, "average_bill_percent": 13}', 'against the whole year before: the year is over');
select is((select jsonb_agg(jsonb_build_array(x -> 'month', x -> 'sales', x -> 'known_cost', x -> 'sales_unknown_cost', x -> 'gross_profit', x -> 'bills')) from r, jsonb_array_elements(v -> 'months') x where k = 'year' and x -> 'bills' <> '0'),
  '[["2025-01", 25, 10, 0, 15, 1], ["2025-03", 265, 90, 40, 135, 6], ["2025-04", 50, 20, 0, 30, 1]]', 'its months; the bill paid again is in the month of the second payment');
select is((select jsonb_agg(x -> 'month') from r, jsonb_array_elements(v -> 'months') x where k = 'year'),
  (select jsonb_agg('2025-' || lpad(n::text, 2, '0') order by n) from generate_series(1, 12) n), 'twelve, in order');
select is((select x - 'complete' from r, jsonb_array_elements(v -> 'months') x where k = 'year' and x ->> 'month' = '2025-03'),
  (select x - 'complete' from r, jsonb_array_elements(v -> 'months') x where k = 'mar' and x ->> 'month' = '2025-03'), 'March is the March of the month''s report');

create temp table none as select '{"rent": null, "wages": null, "utilities": null, "other": null}'::jsonb as e;
select public.manager_set_expenses('2025-01-01', e, '{"rent": 10, "wages": 0, "utilities": 0, "other": 0}') from none \g /dev/null
select public.manager_set_expenses('2025-03-01', e, '{"rent": 100, "wages": 0, "utilities": 0, "other": 0}') from none \g /dev/null
select public.manager_set_expenses('2025-04-01', e, '{"rent": 5, "wages": null, "utilities": 0, "other": 0}') from none \g /dev/null
insert into r values ('partly', public.manager_report_year(2025));
select is((select jsonb_build_array(v -> 'expenses', v -> 'months_missing_expenses', v -> 'net_profit') from r where k = 'partly'),
  '[115, ["2025-04"], null]', 'one box of one month missing: a total so far, no net profit');
select is((select jsonb_build_array(v -> 'months' -> 2 -> 'expenses', v -> 'months' -> 2 -> 'net_profit', v -> 'months' -> 3 -> 'net_profit') from r where k = 'partly'),
  '[100, 35, null]', '... March has its own');
select public.manager_set_expenses('2025-04-01', '{"rent": 5, "wages": null, "utilities": 0, "other": 0}', '{"rent": 5, "wages": 0, "utilities": 0, "other": 0}') \g /dev/null
select is((select jsonb_build_array(v -> 'expenses', v -> 'months_missing_expenses', v -> 'net_profit') from (select public.manager_report_year(2025) as v) x),
  '[115, [], 65]', 'all in: 180 - 115');
select public.manager_set_expenses('2025-08-01', e, '{"rent": 300, "wages": null, "utilities": null, "other": null}') from none \g /dev/null
select is((select jsonb_build_array(v -> 'expenses', v -> 'months_missing_expenses', v -> 'net_profit') from (select public.manager_report_year(2025) as v) x),
  '[415, ["2025-08"], null]', 'a month with rent and no bills is in use too');

-- ---------------------------------------------------------------------------
-- 6. Today, this month and this year, which are not over
-- ---------------------------------------------------------------------------
create temp table d as
  select today, date_trunc('year', today::timestamp)::date as first,
         (date_trunc('year', today::timestamp) - interval '1 year')::date as before,
         -- the same date of the year before; 29 February: the 28th
         (select max(x::date) from generate_series(date_trunc('year', today::timestamp) - interval '1 year', date_trunc('year', today::timestamp) - interval '1 day', interval '1 day') x
           where to_char(x, 'MMDD') <= to_char(today, 'MMDD')) as cut
    from (select (now() at time zone 'Asia/Bangkok')::date as today) t;
insert into r values ('year 0', public.manager_report_year());
select pg_temp.sell('now', now(), pg_temp.line('B', 4)) \g /dev/null
select pg_temp.sell('cut', (cut + time '23:59:59') at time zone 'Asia/Bangkok', pg_temp.line('B', 2)) from d \g /dev/null
select pg_temp.sell('after the cut', (cut + 1)::timestamp at time zone 'Asia/Bangkok', pg_temp.line('B', 10)) from d where cut + 1 < first \g /dev/null
insert into r values ('today', public.manager_report_day()), ('this month', public.manager_report_month()), ('this year', public.manager_report_year());
select is((select jsonb_build_array(v -> 'day', v -> 'complete', v -> 'sales', v -> 'compare' -> 'day') from r where k = 'today'),
  (select jsonb_build_array(today, false, 100, today - 1) from d), 'no day asked for: today, not over, against yesterday');
select is((select jsonb_build_array(v -> 'days' -> -1 ->> 'date', v -> 'days' -> -1 -> 'sales', jsonb_array_length(v -> 'days')) from r where k = 'this month'),
  (select jsonb_build_array(today, 100, extract(day from today)::int) from d), 'the days of this month end today');
select is((select jsonb_build_array(v -> 'year', v -> 'complete', v -> 'from', v -> 'to', v -> 'compare' -> 'from', v -> 'compare' -> 'to') from r where k = 'this year'),
  (select jsonb_build_array(extract(year from today)::int, false, first, today, before, cut) from d), 'no year asked for: this one up to today, against the same dates of the year before');
select is((select (n.v -> 'compare' ->> 'sales')::int - (o.v -> 'compare' ->> 'sales')::int from r n, r o where n.k = 'this year' and o.k = 'year 0'), 50,
  '... the day after the last one does not count');
select is((select jsonb_agg(x -> 'complete' order by n) from r, jsonb_array_elements(v -> 'months') with ordinality x(x, n) where k = 'this year'),
  (select jsonb_agg(n < extract(month from today) order by n) from d, generate_series(1, 12) n), 'the months before this one are over; this one and the ones to come are not');

-- ---------------------------------------------------------------------------
-- 7. It only reads
-- ---------------------------------------------------------------------------
select is((select string_agg(provolatile::text || prosecdef, ' ') from pg_proc where pronamespace = 'public'::regnamespace and proname in ('manager_report_day', 'manager_report_month', 'manager_report_year')),
  'strue strue strue', 'stable, security definer');
select is((select bool_and(proconfig = array['search_path=""']) from pg_proc where pronamespace = 'public'::regnamespace
            and (proname ~ '^report_' or proname ~ '^manager_report_')), true, 'every function of the reports has a fixed search_path');

select * from finish();
rollback;
