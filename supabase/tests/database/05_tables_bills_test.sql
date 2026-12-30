-- T4.1: tables + bills schema (structure, seed rows, one open bill per table,
-- no deleting bills). Run with: npm run test:db
--
-- Not covered here (later tasks): orders / items / payments (T4.2), open /
-- close functions and status transitions (T3.9-T3.10), table tokens (T5.1),
-- row level security policies (T4.3).
--
-- Conventions follow 01_staff_roles_test.sql / 02_menu_schema_test.sql:
--   * constraint errors are checked by SQLSTATE with throws_ok;
--   * attempts as anon/authenticated run inside DO blocks that record the
--     outcome with set_config(); assertions run as postgres after
--     `reset role`, and "cannot write" is checked by looking at the data
--     afterwards (SPEC 10), never by expecting an error.
begin;
select plan(34);

-- Look up seeded tables by name, never by a hard-coded id.
create function pg_temp.table_id(p_name text) returns bigint
language sql stable as $$ select id from public.tables where name = p_name $$;

-- One-line picture of every bill / table, to prove nothing changed.
create function pg_temp.bills_snapshot() returns text
language sql stable as $$
  select coalesce(string_agg(
    concat_ws('|', id, table_id, status, closed_at is null, coalesce(customer_label, '<null>')),
    ';' order by id), '<none>')
  from public.bills
$$;

create function pg_temp.tables_snapshot() returns text
language sql stable as $$
  select coalesce(string_agg(
    concat_ws('|', id, name, kind, is_active, sort_order), ';' order by id), '<none>')
  from public.tables
$$;

-- ---------------------------------------------------------------------------
-- Structure
-- ---------------------------------------------------------------------------
select has_table('public', 'tables', 'table public.tables exists');
select has_table('public', 'bills', 'table public.bills exists');

select ok(
  exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'tables' and c.relrowsecurity
  ),
  'row level security is enabled on public.tables'
);
select ok(
  exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'bills' and c.relrowsecurity
  ),
  'row level security is enabled on public.bills'
);

-- ---------------------------------------------------------------------------
-- Seed rows (SPEC 4.3): 6 dine-in tables + 3 takeaway slots, nothing else
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select name, kind from public.tables $$,
  $$ values
       ('โต๊ะ 1', 'dine_in'), ('โต๊ะ 2', 'dine_in'), ('โต๊ะ 3', 'dine_in'),
       ('โต๊ะ 4', 'dine_in'), ('โต๊ะ 5', 'dine_in'), ('โต๊ะ 6', 'dine_in'),
       ('ห่อกลับ 1', 'takeaway'), ('ห่อกลับ 2', 'takeaway'), ('ห่อกลับ 3', 'takeaway') $$,
  'tables are exactly โต๊ะ 1-6 (dine_in) and ห่อกลับ 1-3 (takeaway)'
);

select is(
  (select count(*)::int from public.tables where is_active),
  9,
  'every seeded table is active'
);

select throws_ok(
  $$ insert into public.tables (name, kind) values ('โต๊ะ 1', 'dine_in') $$,
  '23505', null,
  'table names are unique'
);

select throws_ok(
  $$ insert into public.tables (name, kind) values ('t41-bar', 'bar') $$,
  '23514', null,
  'a table kind other than dine_in / takeaway is rejected'
);

-- ---------------------------------------------------------------------------
-- At most one open bill per table
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 1'), 'open') $$,
  'a bill can be opened at โต๊ะ 1'
);

select throws_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 1'), 'open') $$,
  '23505', null,
  'a second open bill at โต๊ะ 1 is rejected while the first is still open'
);

select lives_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 2'), 'open') $$,
  'โต๊ะ 2 can have its own open bill at the same time'
);

-- Three takeaway customers waiting at once; label = name / queue number.
select lives_ok(
  $$ insert into public.bills (table_id, status, customer_label) values
       (pg_temp.table_id('ห่อกลับ 1'), 'open', 'คุณเอ 0812345678'),
       (pg_temp.table_id('ห่อกลับ 2'), 'open', null),
       (pg_temp.table_id('ห่อกลับ 3'), 'open', 'คิว 17') $$,
  'ห่อกลับ 1, 2 and 3 can each have an open bill at the same time'
);

select is(
  (select count(*)::int from public.bills where status = 'open'),
  5,
  'five open bills exist: โต๊ะ 1, โต๊ะ 2, ห่อกลับ 1-3'
);

select isnt(
  (select opened_at from public.bills
   where table_id = pg_temp.table_id('โต๊ะ 1') and status = 'open'),
  null,
  'opened_at is filled in by default'
);

select is(
  (select customer_label from public.bills
   where table_id = pg_temp.table_id('ห่อกลับ 1') and status = 'open'),
  'คุณเอ 0812345678',
  'customer_label is stored on the bill'
);

select is(
  (select customer_label from public.bills
   where table_id = pg_temp.table_id('ห่อกลับ 2') and status = 'open'),
  null,
  'customer_label may be empty'
);

-- A paid bill no longer blocks the table.
-- (T3.10, owner's rule: a bill becomes paid only when it has a
-- payment that is not voided, so the fixture records one first. The
-- expected values below are unchanged.)
insert into auth.users (id, email)
  values ('41414141-0000-0000-0000-000000000009', 't41-cashier@test.local');
insert into public.staff (user_id, role, display_name)
  values ('41414141-0000-0000-0000-000000000009', 'waiter', 'T41 Cashier');
insert into public.payments (bill_id, method, amount_due, received_by, received_by_name)
  select b.id, 'transfer', 0, '41414141-0000-0000-0000-000000000009', 'T41 Cashier'
  from public.bills b
  where b.table_id = pg_temp.table_id('โต๊ะ 1') and b.status = 'open';

select lives_ok(
  $$ update public.bills set status = 'paid', closed_at = now()
     where table_id = pg_temp.table_id('โต๊ะ 1') and status = 'open' $$,
  'the open bill at โต๊ะ 1 can be marked paid with closed_at'
);

select lives_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 1'), 'open') $$,
  'after the bill is paid, a new bill can be opened at โต๊ะ 1'
);

-- A cancelled bill does not count as open either.
select lives_ok(
  $$ update public.bills set status = 'cancelled', closed_at = now()
     where table_id = pg_temp.table_id('โต๊ะ 2') and status = 'open' $$,
  'the open bill at โต๊ะ 2 can be marked cancelled with closed_at'
);

select lives_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 2'), 'open') $$,
  'after the bill is cancelled, a new bill can be opened at โต๊ะ 2'
);

select is(
  (select count(*)::int from public.bills where table_id = pg_temp.table_id('โต๊ะ 1')),
  2,
  'โต๊ะ 1 keeps its paid bill next to the new open one'
);

-- ---------------------------------------------------------------------------
-- status and closed_at
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.bills (table_id, status, closed_at)
     values (pg_temp.table_id('โต๊ะ 3'), 'refunded', now()) $$,
  '23514', null,
  'a status other than open / paid / cancelled is rejected'
);

select throws_ok(
  $$ insert into public.bills (table_id, status, closed_at)
     values (pg_temp.table_id('โต๊ะ 3'), 'open', now()) $$,
  '23514', null,
  'an open bill with closed_at is rejected'
);

select throws_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 3'), 'paid') $$,
  '23514', null,
  'a paid bill without closed_at is rejected'
);

select throws_ok(
  $$ insert into public.bills (table_id, status)
     values (pg_temp.table_id('โต๊ะ 3'), 'cancelled') $$,
  '23514', null,
  'a cancelled bill without closed_at is rejected'
);

-- ---------------------------------------------------------------------------
-- No real deletes (C3), even for the database owner
-- ---------------------------------------------------------------------------
select set_config('t41.bills_before', pg_temp.bills_snapshot(), true);
select set_config('t41.tables_before', pg_temp.tables_snapshot(), true);

select throws_ok(
  $$ delete from public.bills
     where table_id = pg_temp.table_id('โต๊ะ 1') and status = 'paid' $$,
  'P0001', 'bill_delete_forbidden',
  'deleting a bill is rejected even as postgres (reason bill_delete_forbidden)'
);

select is(pg_temp.bills_snapshot(), current_setting('t41.bills_before'),
  'every bill is still there, unchanged, after the delete attempt');

select throws_ok(
  $$ delete from public.tables where name = 'โต๊ะ 1' $$,
  '23503', null,  -- foreign_key_violation (Postgres uses it for ON DELETE RESTRICT too)
  'a table that has bills cannot be deleted'
);

select is(pg_temp.tables_snapshot(), current_setting('t41.tables_before'),
  'every table is still there, unchanged, after the delete attempt');

-- ---------------------------------------------------------------------------
-- anon reads nothing; nobody writes directly. (Staff READ access is tested
-- in 10_rls_roles_test.sql since T4.3, which replaced the "staff cannot read
-- yet" placeholders that were here.)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('41414141-0000-0000-0000-000000000001', 't41-waiter@test.local'),
  ('41414141-0000-0000-0000-000000000002', 't41-manager@test.local');
insert into public.staff (user_id, role, display_name) values
  ('41414141-0000-0000-0000-000000000001', 'waiter',  'T41 Waiter'),
  ('41414141-0000-0000-0000-000000000002', 'manager', 'T41 Manager');

-- Anonymous customer.
set local role anon;
do $$ begin
  perform set_config('t41.anon_read',
    (select count(*)::text from public.bills) || '/' ||
    (select count(*)::text from public.tables), true);
exception when others then
  perform set_config('t41.anon_read', sqlstate, true);
end $$;
do $$ begin
  insert into public.bills (table_id, status)
  values ((select id from public.tables limit 1), 'open');
exception when others then null; end $$;
do $$ begin
  update public.bills set status = 'paid', closed_at = now(), customer_label = 'anon';
exception when others then null; end $$;
do $$ begin
  delete from public.bills;
exception when others then null; end $$;
do $$ begin
  truncate public.bills cascade;
exception when others then null; end $$;
do $$ begin
  insert into public.tables (name, kind) values ('t41-anon', 'dine_in');
exception when others then null; end $$;
do $$ begin
  update public.tables set is_active = false, name = name || ' anon';
exception when others then null; end $$;
do $$ begin
  delete from public.tables;
exception when others then null; end $$;
reset role;

-- No rows visible (0/0) or no privilege at all (42501) are both "cannot read".
select ok(current_setting('t41.anon_read', true) in ('0/0', '42501'),
  'anon cannot read bills or tables (got ' || current_setting('t41.anon_read', true) || ')');
select is(pg_temp.bills_snapshot(), current_setting('t41.bills_before'),
  'anon write attempts left every bill unchanged');
select is(pg_temp.tables_snapshot(), current_setting('t41.tables_before'),
  'anon write attempts left every table unchanged');

-- Logged-in staff: waiter, then manager (write attempts only).
set local role authenticated;
set local request.jwt.claim.sub = '41414141-0000-0000-0000-000000000001';
do $$ begin
  insert into public.bills (table_id, status)
  values ((select id from public.tables limit 1), 'open');
exception when others then null; end $$;
do $$ begin
  update public.bills set status = 'paid', closed_at = now(), customer_label = 'waiter';
exception when others then null; end $$;
do $$ begin
  delete from public.bills;
exception when others then null; end $$;
do $$ begin
  truncate public.bills cascade;
exception when others then null; end $$;
do $$ begin
  insert into public.tables (name, kind) values ('t41-waiter', 'dine_in');
exception when others then null; end $$;
do $$ begin
  update public.tables set is_active = false, name = name || ' waiter';
exception when others then null; end $$;
do $$ begin
  delete from public.tables;
exception when others then null; end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '41414141-0000-0000-0000-000000000002';
do $$ begin
  insert into public.bills (table_id, status)
  values ((select id from public.tables limit 1), 'open');
exception when others then null; end $$;
do $$ begin
  update public.bills set status = 'cancelled', closed_at = now(), customer_label = 'manager';
exception when others then null; end $$;
do $$ begin
  delete from public.bills;
exception when others then null; end $$;
do $$ begin
  insert into public.tables (name, kind) values ('t41-manager', 'takeaway');
exception when others then null; end $$;
do $$ begin
  update public.tables set is_active = false;
exception when others then null; end $$;
reset role;

select is(pg_temp.bills_snapshot(), current_setting('t41.bills_before'),
  'waiter and manager write attempts left every bill unchanged');
select is(pg_temp.tables_snapshot(), current_setting('t41.tables_before'),
  'waiter and manager write attempts left every table unchanged');

select * from finish();
rollback;
