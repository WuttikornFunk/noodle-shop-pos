-- The rights of schema public must not depend on what the project gives to new
-- objects by itself. The local stack opens a new table to service_role (and,
-- before 20261220100000, to anon / authenticated); a cloud project with "Grant
-- API access to new tables automatically" switched off does not, and the older
-- migrations leaned on it. Run with: npm run test:db
--
-- Here: set the rights to a different start, run the REAL migration (its text
-- is read from supabase_migrations, where the CLI records what it applied),
-- and compare with the allowlist of 35_permissions_catalog_test.sql, which is
-- read out of that file, not copied.
--   A. the local start
--   B. the cloud start, as read from noodle-shop-test on 28 Dec 2026; then a
--      second run changes nothing
--   C. everything open to everybody
--   D. what must not be touched: function rights of PUBLIC / anon /
--      authenticated, rls_auto_enable, row level security, policies
--   E. default privileges: one exact value from every start, and an object
--      made afterwards is open to nobody, service_role included
begin;
select plan(19);

-- The views of the state (a_*), the allowlist (e_*) and pg_temp.diff of file
-- 35. A run of the whole folder starts in supabase/tests, a run of this file
-- alone in supabase/tests/database: only one of the two paths is there.
\! cat 35_permissions_catalog_test.sql database/35_permissions_catalog_test.sql 2>/dev/null | sed -n '/^create temp view a_fn/,/^end [$][$];/p' > /tmp/allowlist_of_35.sql
\i /tmp/allowlist_of_35.sql

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
-- Every difference from the allowlist in schema public, '' when there is none.
-- rls_auto_enable is the platform's own (Supabase's "Enable RLS automatically").
create function pg_temp.problems() returns text language plpgsql as $f$
declare
  kind text;
  part text;
  result text := '';
begin
  foreach kind in array array['fn', 'rel', 'seq', 'col', 'sch'] loop
    execute format($q$ select string_agg(format('%%s: %%s, expected %%s', object, coalesce(actual, 'nothing'), coalesce(expected, 'nothing')), E'\n')
                         from (%s) d $q$,
                   pg_temp.diff(('a_' || kind)::regclass, ('e_' || kind)::regclass,
                                $w$ (coalesce(a.k, e.k) = 'public' or coalesce(a.k, e.k) like 'public.%')
                                    and coalesce(a.k, e.k) <> 'public.rls_auto_enable()' $w$)) into part;
    result := result || coalesce(kind || ' ' || part || E'\n', '');
  end loop;
  return result;
end $f$;

create function pg_temp.migrate() returns void language plpgsql as $f$
declare s text;
begin
  for s in select unnest(statements) from supabase_migrations.schema_migrations where name in ('explicit_grants', 'reports_grants', 'report_periods_grants') order by version
  loop
    execute s;
  end loop;
end $f$;

create function pg_temp.defaults() returns text language sql as $f$
  select string_agg(format('%s %s %s', case when d.defaclnamespace = 0 then '-' else 'public' end, d.defaclobjtype,
                           array(select x::text from unnest(d.defaclacl) x order by 1)), E'\n'
                    order by d.defaclnamespace, d.defaclobjtype)
    from pg_default_acl d
   where d.defaclrole = 'postgres'::regrole and d.defaclnamespace in (0, 'public'::regnamespace)
$f$;

-- What the migration has no business with.
create function pg_temp.untouched() returns text language sql as $f$
  select md5(
    (select string_agg(concat_ws(' ', p.oid::regprocedure, a.grantee, a.privilege_type), '|' order by p.oid::regprocedure::text, a.grantee)
       from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.pronamespace = 'public'::regnamespace and a.grantee is distinct from 'service_role'::regrole)
    || (select string_agg(c.relname || c.relrowsecurity || c.relforcerowsecurity, '|' order by c.relname)
          from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p'))
    || (select string_agg(x::text, '|' order by x.tablename, x.policyname) from pg_policies x where x.schemaname = 'public'))
$f$;

-- Every right in schema public, to see that a second run changes nothing.
create function pg_temp.all_rights() returns text language sql as $f$
  select md5(string_agg(line, '|' order by line)) || pg_temp.defaults() from (
    select c.relname || ' ' || x::text as line from pg_class c, unnest(c.relacl) x where c.relnamespace = 'public'::regnamespace
    union all
    select c.relname || '.' || a.attname || ' ' || x::text from pg_class c join pg_attribute a on a.attrelid = c.oid, unnest(a.attacl) x
     where c.relnamespace = 'public'::regnamespace
    union all
    select p.oid::regprocedure || ' ' || x::text from pg_proc p, unnest(p.proacl) x where p.pronamespace = 'public'::regnamespace) r
$f$;

-- As the cloud has it.
create function public.rls_auto_enable() returns event_trigger language plpgsql as $f$ begin end $f$;
grant execute on function public.rls_auto_enable() to public;

create function pg_temp.platform_function() returns text language sql as $f$
  select array(select x::text from pg_proc p, unnest(p.proacl) x where p.oid = 'public.rls_auto_enable()'::regprocedure order by 1)::text
$f$;

create function pg_temp.defaults_wanted() returns text language sql as $f$
  select E'- f {postgres=X/postgres}\npublic S {postgres=rwU/postgres}\npublic f {postgres=X/postgres}\n'
         'public r {postgres=arwdDxtm/postgres}'
$f$;

-- ---------------------------------------------------------------------------
-- A. the local start
-- ---------------------------------------------------------------------------
select is((select count(*)::int from supabase_migrations.schema_migrations where name = 'explicit_grants'), 1,
  'A1 the migration explicit_grants is applied once');
select cmp_ok((select count(*)::int from e_rel where k like 'public.%'), '=',
  (select count(*)::int from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f')),
  'A2 the allowlist of file 35 was read');
select is(pg_temp.problems(), '', 'A3 after db reset: equal to the allowlist');
select is(pg_temp.defaults(), pg_temp.defaults_wanted(), 'A4 after db reset: the default privileges');

-- ---------------------------------------------------------------------------
-- B. the cloud start
-- ---------------------------------------------------------------------------
create function pg_temp.cloud_start() returns void language plpgsql as $f$
declare r record;
begin
  revoke all on public.staff, public.tables, public.order_item_options, public.order_item_prices from authenticated;
  for r in select k from e_rel where k like 'public.%' and v like '%service_role=rawdDxtm%' loop
    execute format('revoke select, insert, update, delete on table %s from service_role', r.k);
  end loop;
  revoke all on all sequences in schema public from service_role;
  for r in select p.oid::regprocedure as f from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.proname <> 'rls_auto_enable' loop
    execute format('revoke all on function %s from service_role', r.f);
  end loop;
  alter default privileges for role postgres in schema public revoke all on tables from service_role;
  alter default privileges for role postgres in schema public grant truncate, references, trigger, maintain on tables to service_role;
  alter default privileges for role postgres in schema public revoke all on sequences from service_role;
  alter default privileges for role postgres in schema public revoke all on functions from service_role;
end $f$;
select pg_temp.cloud_start();

select is(
  (select string_agg(k || ' ' || coalesce(v, '-'), E'\n' order by k) from a_rel
    where k in ('public.bills', 'public.menu_items', 'public.staff', 'public.tables', 'public.order_item_options', 'public.order_item_prices')),
  E'public.bills service_role=Dxtm\npublic.menu_items anon=r;authenticated=r;service_role=Dxtm\n'
  'public.order_item_options service_role=Dxtm\npublic.order_item_prices service_role=Dxtm\n'
  'public.staff service_role=Dxtm\npublic.tables service_role=Dxtm',
  'B1 control: the tables are as the cloud showed them');
select is(pg_temp.defaults(),
  E'- f {postgres=X/postgres}\npublic S {postgres=rwU/postgres}\npublic f {postgres=X/postgres}\n'
  'public r {postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}',
  'B2 control: the default privileges are as the cloud showed them');
select isnt(pg_temp.problems(), '', 'B3 control: that is not the allowlist');

create temp table before_b as select pg_temp.untouched() as untouched, pg_temp.platform_function() as platform;
select pg_temp.migrate();
select is(pg_temp.problems(), '', 'B4 the migration on the cloud start: equal to the allowlist');
select is(pg_temp.defaults(), pg_temp.defaults_wanted(), 'B5 the default privileges, the same as locally');
select is(pg_temp.untouched(), (select untouched from before_b),
  'D1 function rights of PUBLIC / anon / authenticated, row level security and policies: not touched');
select is(pg_temp.platform_function(), (select platform from before_b), 'D2 rls_auto_enable: not touched');

create temp table after_b as select pg_temp.all_rights() as rights;
select pg_temp.migrate();
select is(pg_temp.all_rights(), (select rights from after_b), 'B6 a second run changes nothing');

-- ---------------------------------------------------------------------------
-- C. everything open to everybody (function rights: service_role only, the
--    migration does not touch the others)
-- ---------------------------------------------------------------------------
grant all on all tables in schema public to public, anon, authenticated, service_role;
grant select (cancel_reason), update (note) on public.order_items to anon, authenticated;
grant select (promptpay_id) on public.shop_settings to public, service_role;
grant all on all sequences in schema public to public, anon, authenticated, service_role;
grant execute on all functions in schema public to service_role;
alter default privileges for role postgres in schema public grant all on tables to public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to public, anon, authenticated, service_role;
create temp table before_c as select pg_temp.untouched() as untouched, pg_temp.platform_function() as platform;
select pg_temp.migrate();
select is(pg_temp.problems(), '', 'C1 the migration on a wide open start: equal to the allowlist');
select is_empty(
  $$select c.relname, a.attname, x::text from pg_class c join pg_attribute a on a.attrelid = c.oid, unnest(a.attacl) x
     where c.relnamespace = 'public'::regnamespace and x::text !~ '^authenticated=r/'$$,
  'C2 no column right is left for PUBLIC, anon or service_role');
select is(pg_temp.defaults(), pg_temp.defaults_wanted(), 'C3 the default privileges again');
select is(row(pg_temp.untouched(), pg_temp.platform_function())::text, (select row(untouched, platform)::text from before_c),
  'C4 function rights of the others and rls_auto_enable: not touched');

-- ---------------------------------------------------------------------------
-- E. an object made afterwards
-- ---------------------------------------------------------------------------
create table public.probe_table (id serial primary key, label text);
create function public.probe_fn() returns int language sql as $f$ select 1 $f$;
select is((select v from a_rel where k = 'public.probe_table'), null, 'E1 a new table is open to nobody, service_role included');
select is((select v from a_seq where k = 'public.probe_table_id_seq'), null, 'E2 a new sequence is open to nobody');
select is_empty($$select k, v from a_fn where k = 'public.probe_fn()'$$, 'E3 a new function is open to nobody');

select * from finish();
rollback;
