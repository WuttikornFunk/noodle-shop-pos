-- The monthly expenses (20261229100000_costs_expenses.sql).
-- Run with: npm run test:db
begin;
select plan(27);

insert into auth.users (id, email) values
  ('41000000-0000-0000-0000-000000000001', 't41-manager@test.local'),
  ('41000000-0000-0000-0000-000000000002', 't41-waiter@test.local');
insert into public.staff (user_id, role, display_name) values
  ('41000000-0000-0000-0000-000000000001', 'manager', 'T41 Manager'),
  ('41000000-0000-0000-0000-000000000002', 'waiter',  'T41 Waiter');

create function pg_temp.a(rent integer, wages integer, utilities integer, other integer) returns jsonb language sql immutable as
  $f$ select jsonb_build_object('rent', rent, 'wages', wages, 'utilities', utilities, 'other', other) $f$;
create function pg_temp.saved() returns text language sql as $f$
  select concat_ws(' ', coalesce(rent::text, 'null'), coalesce(wages::text, 'null'), coalesce(utilities::text, 'null'), coalesce(other::text, 'null'))
    from public.monthly_expenses where month = '2024-02-01' $f$;

select set_config('request.jwt.claim.sub', '41000000-0000-0000-0000-000000000002', true) \g /dev/null
select throws_ok($$select public.manager_set_expenses('2024-02-01', pg_temp.a(null,null,null,null), pg_temp.a(1,1,1,1))$$,
  'P0001', 'staff_not_allowed', 'a waiter');
select set_config('request.jwt.claim.sub', '', true) \g /dev/null
select throws_ok($$select public.manager_set_expenses('2024-02-01', pg_temp.a(null,null,null,null), pg_temp.a(1,1,1,1))$$,
  'P0001', 'staff_not_allowed', 'nobody logged in');
select set_config('request.jwt.claim.sub', '41000000-0000-0000-0000-000000000001', true) \g /dev/null

-- the month
select throws_ok(format('select public.manager_set_expenses(%s, pg_temp.a(null,null,null,null), pg_temp.a(1,1,1,1))', m), '22023', 'invalid_month', w)
  from (values ('null', 'no month'), ($$'2024-02-02'$$, 'not the first day'), ($$'2019-12-01'$$, 'before 2020'),
               ($$(date_trunc('month', now() at time zone 'Asia/Bangkok') + interval '1 month')::date$$, 'a month that has not come')) x(m, w);
select lives_ok($$select public.manager_set_expenses(date_trunc('month', now() at time zone 'Asia/Bangkok')::date,
  coalesce((select to_jsonb(e) - 'month' from public.monthly_expenses e where month = date_trunc('month', now() at time zone 'Asia/Bangkok')::date),
           pg_temp.a(null,null,null,null)), pg_temp.a(1,1,1,1))$$, 'this month, before it is over');

-- the amounts
select throws_ok(format('select public.manager_set_expenses(%L, pg_temp.a(null,null,null,null), %L)', '2024-02-01', x), '22023', 'invalid_amounts', w)
  from (values
    ('[]', 'not an object'),
    ('{"rent": 1, "wages": 1, "utilities": 1}', 'one is missing'),
    ('{"rent": 1, "wages": 1, "utilities": 1, "other": 1, "tax": 1}', 'one too many'),
    ('{"rent": 1.5, "wages": 1, "utilities": 1, "other": 1}', 'a decimal is refused, not rounded'),
    ('{"rent": "1", "wages": 1, "utilities": 1, "other": 1}', 'text'),
    ('{"rent": -1, "wages": 1, "utilities": 1, "other": 1}', 'below 0'),
    ('{"rent": 10000001, "wages": 1, "utilities": 1, "other": 1}', 'above 10,000,000')) v(x, w);
select throws_ok($$select public.manager_set_expenses('2024-02-01', null, pg_temp.a(1,1,1,1))$$, '22023', 'invalid_amounts', 'what was expected is asked for too');
select is(pg_temp.saved(), null, 'nothing was saved by all that');

-- saving
select is(public.manager_set_expenses('2024-02-01', pg_temp.a(null,null,null,null), pg_temp.a(12000,30000,0,null)) - 'changed_at',
  '{"month": "2024-02", "changed": true, "amounts": {"rent": 12000, "wages": 30000, "utilities": 0, "other": null}}', 'three of four, one of them 0');
select is(pg_temp.saved(), '12000 30000 0 null', '0 and "not entered" are kept apart');
select is(public.manager_set_expenses('2024-02-01', pg_temp.a(null,null,null,null), pg_temp.a(12000,30000,0,null)) -> 'changed', 'false',
  'the same again: already so');
select throws_ok($$select public.manager_set_expenses('2024-02-01', pg_temp.a(null,null,null,null), pg_temp.a(1,1,1,1))$$,
  'P0001', 'expenses_changed', 'a second device that still shows an empty month does not write over it');
select throws_ok($$select public.manager_set_expenses('2024-02-01', pg_temp.a(12000,30000,null,null), pg_temp.a(1,1,1,1))$$,
  'P0001', 'expenses_changed', 'null is not 0 here either');
select is(pg_temp.saved(), '12000 30000 0 null', 'nothing changed');
select lives_ok($$select public.manager_set_expenses('2024-02-01', pg_temp.a(12000,30000,0,null), pg_temp.a(12000,31000,null,500))$$, 'three changes at once');
select is(
  (select string_agg(concat_ws(' ', kind, coalesce(old_amount::text, 'null'), coalesce(new_amount::text, 'null'), changed_by_name), ', ' order by id)
     from public.monthly_expense_changes where month = '2024-02-01'),
  'rent null 12000 T41 Manager, wages null 30000 T41 Manager, utilities null 0 T41 Manager, '
  'wages 30000 31000 T41 Manager, utilities 0 null T41 Manager, other null 500 T41 Manager',
  'the history has one row for each amount that changed');
select throws_ok('update public.monthly_expense_changes set new_amount = 1', 'P0001', 'expense_change_forbidden', 'the history is append only');
select throws_ok('delete from public.monthly_expense_changes', 'P0001', 'expense_change_forbidden', '... no delete');
select throws_ok('truncate public.monthly_expense_changes', 'P0001', 'expense_change_forbidden', '... no truncate');

select * from finish();
rollback;
