-- T1.3: staff roles (public.staff + public.my_role()) and minimum access rules.
-- Run with: npm run test:db
--
-- How users are simulated (checked against the real auth.uid() definition,
-- which reads current_setting('request.jwt.claim.sub') first):
--   set local role authenticated|anon;
--   set local request.jwt.claim.sub = '<uuid>';
--
-- Every attempt made as anon/authenticated runs inside a DO block that
-- records the outcome (or the SQLSTATE of the error) with set_config().
-- Assertions then run as postgres after `reset role`. This way:
--   * a blocked UPDATE/INSERT is checked by looking at the data afterwards,
--     not by expecting an error (RLS silently skips rows; a missing grant
--     raises 42501 — either way the value must be unchanged);
--   * pgTAP functions are never called as anon/authenticated.
begin;
select plan(14);

-- ---------------------------------------------------------------------------
-- Structure
-- ---------------------------------------------------------------------------
select has_table('public', 'staff', 'table public.staff exists');

select ok(
  exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'staff' and c.relrowsecurity
  ),
  'row level security is enabled on public.staff'
);

-- ---------------------------------------------------------------------------
-- D3: a function created in public after the migrations cannot be called by
-- anon or authenticated until it is granted explicitly.
-- ---------------------------------------------------------------------------
create function public.t13_probe() returns int language sql as $$ select 1 $$;

set local role anon;
do $$ begin
  perform public.t13_probe();
  perform set_config('t13.anon_probe', 'allowed', true);
exception when others then
  perform set_config('t13.anon_probe', sqlstate, true);
end $$;
reset role;
select is(current_setting('t13.anon_probe', true), '42501',
  'anon cannot execute a new public function without an explicit grant');

set local role authenticated;
do $$ begin
  perform public.t13_probe();
  perform set_config('t13.auth_probe', 'allowed', true);
exception when others then
  perform set_config('t13.auth_probe', sqlstate, true);
end $$;
reset role;
select is(current_setting('t13.auth_probe', true), '42501',
  'authenticated cannot execute a new public function without an explicit grant');

-- ---------------------------------------------------------------------------
-- Anonymous customer (not logged in)
-- ---------------------------------------------------------------------------
set local role anon;
do $$ begin
  perform 1 from public.staff;
  perform set_config('t13.anon_select', 'allowed', true);
exception when others then
  perform set_config('t13.anon_select', sqlstate, true);
end $$;
reset role;
select is(current_setting('t13.anon_select', true), '42501',
  'anon (customer, not logged in) cannot read public.staff');

set local role anon;
do $$ begin
  perform public.my_role();
  perform set_config('t13.anon_my_role', 'allowed', true);
exception when others then
  perform set_config('t13.anon_my_role', sqlstate, true);
end $$;
reset role;
select is(current_setting('t13.anon_my_role', true), '42501',
  'anon cannot execute public.my_role()');

-- ---------------------------------------------------------------------------
-- Test users (fixed UUIDs, rolled back at the end)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'kitchen@test.local'),
  ('22222222-2222-2222-2222-222222222222', 'waiter@test.local'),
  ('33333333-3333-3333-3333-333333333333', 'manager@test.local'),
  ('44444444-4444-4444-4444-444444444444', 'nostaff@test.local'),
  ('55555555-5555-5555-5555-555555555555', 'inactive@test.local');

insert into public.staff (user_id, role, display_name, active) values
  ('11111111-1111-1111-1111-111111111111', 'kitchen', 'Kitchen', true),
  ('22222222-2222-2222-2222-222222222222', 'waiter',  'Waiter',  true),
  ('33333333-3333-3333-3333-333333333333', 'manager', 'Manager', true),
  ('55555555-5555-5555-5555-555555555555', 'kitchen', 'Former',  false);

-- ---------------------------------------------------------------------------
-- Logged-in kitchen user
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
do $$ begin
  perform set_config('t13.kitchen_role', coalesce(public.my_role()::text, '<null>'), true);
  perform set_config('t13.kitchen_rows',
    (select coalesce(string_agg(user_id::text, ',' order by user_id), '<none>') from public.staff),
    true);
exception when others then
  perform set_config('t13.kitchen_role', sqlstate, true);
  perform set_config('t13.kitchen_rows', sqlstate, true);
end $$;
reset role;
select is(current_setting('t13.kitchen_role', true), 'kitchen',
  'my_role() returns kitchen for the logged-in kitchen user');
select is(current_setting('t13.kitchen_rows', true), '11111111-1111-1111-1111-111111111111',
  'kitchen user sees only their own staff row (not waiter/manager rows)');

-- D5 (a): the kitchen user tries to promote themselves to manager.
set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
do $$ begin
  update public.staff set role = 'manager'
  where user_id = '11111111-1111-1111-1111-111111111111';
exception when others then
  null; -- rejected with an error is fine; the data check below decides
end $$;
reset role;
select is(
  (select role::text from public.staff where user_id = '11111111-1111-1111-1111-111111111111'),
  'kitchen',
  'kitchen user cannot change their own role to manager (value still kitchen)'
);

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
do $$ begin
  perform set_config('t13.kitchen_role_after', coalesce(public.my_role()::text, '<null>'), true);
end $$;
reset role;
select is(current_setting('t13.kitchen_role_after', true), 'kitchen',
  'my_role() is still kitchen after the self-promotion attempt');

-- ---------------------------------------------------------------------------
-- Other roles resolve correctly (the function is not hard-coded)
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = '33333333-3333-3333-3333-333333333333';
do $$ begin
  perform set_config('t13.manager_role', coalesce(public.my_role()::text, '<null>'), true);
end $$;
reset role;
select is(current_setting('t13.manager_role', true), 'manager',
  'my_role() returns manager for the logged-in manager user');

-- ---------------------------------------------------------------------------
-- Logged-in user without a staff row
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = '44444444-4444-4444-4444-444444444444';
do $$ begin
  insert into public.staff (user_id, role, display_name)
  values ('44444444-4444-4444-4444-444444444444', 'manager', 'Intruder');
exception when others then
  null; -- rejected with an error is fine; the data check below decides
end $$;
do $$ begin
  perform set_config('t13.nostaff_role', coalesce(public.my_role()::text, '<null>'), true);
end $$;
reset role;
select is(
  (select count(*)::int from public.staff where user_id = '44444444-4444-4444-4444-444444444444'),
  0,
  'logged-in user without a staff row cannot insert a staff row for themselves'
);
select is(current_setting('t13.nostaff_role', true), '<null>',
  'my_role() is null for a logged-in user without a staff row');

-- ---------------------------------------------------------------------------
-- Deactivated account
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = '55555555-5555-5555-5555-555555555555';
do $$ begin
  perform set_config('t13.inactive_role', coalesce(public.my_role()::text, '<null>'), true);
end $$;
reset role;
select is(current_setting('t13.inactive_role', true), '<null>',
  'my_role() is null for a staff account with active = false');

select * from finish();
rollback;
