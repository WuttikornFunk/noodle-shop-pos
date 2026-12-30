-- Baseline checks for the local database built by `supabase db reset`.
-- Run with: npm run test:db
begin;
select plan(2);

select has_schema('public', 'schema public exists');

-- The database is built from supabase/migrations: the first migration
-- must be recorded in the CLI's migration history.
select ok(
  exists (
    select 1 from supabase_migrations.schema_migrations
    where version = '20261113020950'
  ),
  'first migration (init) is applied'
);

select * from finish();
rollback;
