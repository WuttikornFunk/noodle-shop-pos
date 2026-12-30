-- T1.3: staff roles + minimum access rules.
--
-- Decisions (owner, fixed):
--   1ก  Roles live in public.staff. RLS policies learn the caller's role via
--       public.my_role(), which reads this table on every call (no auth hook /
--       JWT claim), so changing a role or deactivating an account takes effect
--       immediately.
--   3ก  One account = one role: kitchen | waiter | manager. Customers do not
--       log in (Postgres role anon) and are never in this table.
--
-- Rule for policies in later tasks (no table uses it yet):
--   manager can do everything waiter can do. Write waiter-level policies as
--     using ((select public.my_role()) in ('waiter', 'manager'))
--   never as  = 'waiter'  alone.
--
-- Staff rows are created by the developer (service role / dashboard), not by
-- users: there is no insert/update/delete policy and no table privilege for it.

-- ---------------------------------------------------------------------------
-- 1. Default privileges for functions (D3)
--
-- Checked in the local database before this migration (pg_default_acl):
--   * no global row for functions  -> Postgres' built-in default applies:
--     EXECUTE is granted to PUBLIC on every new function, in every schema;
--   * postgres, in schema public, type f:
--     {postgres=X, anon=X, authenticated=X, service_role=X}
-- Migrations run as postgres, so both have to go for new functions to be
-- callable by nobody (except owner/service_role) until granted explicitly.
--
-- The PUBLIC default is global, so it is revoked WITHOUT "in schema" (a
-- per-schema revoke cannot remove a global default). This also applies to
-- functions postgres creates in other schemas from now on.
--
-- Not changed: defaults owned by supabase_admin (postgres is not a member of
-- that role and cannot alter them); they only affect objects supabase_admin
-- creates, not functions from our migrations.
-- ---------------------------------------------------------------------------
alter default privileges for role postgres
  revoke execute on functions from public;

alter default privileges for role postgres in schema public
  revoke execute on functions from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Roles and staff table
-- ---------------------------------------------------------------------------
create type public.staff_role as enum ('kitchen', 'waiter', 'manager');

create table public.staff (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  role         public.staff_role not null,
  display_name text not null,
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

comment on table public.staff is
  'Staff accounts and their single role. Customers (anon) are not here. Managed by the developer, not by users.';

alter table public.staff enable row level security;

-- A logged-in user can read only their own row. No other policies:
-- insert/update/delete are denied by RLS for everyone except the owner and
-- roles that bypass RLS (service_role).
create policy "staff: read own row"
  on public.staff
  for select
  to authenticated
  using (user_id = (select auth.uid()));

-- Second layer: table privileges. The schema defaults grant anon and
-- authenticated every table privilege (arwdDxtm).
--   anon: nothing at all.
--   authenticated: select only. TRUNCATE is also revoked because it is not
--   subject to RLS; references/trigger are not needed.
revoke all on table public.staff from anon;
revoke insert, update, delete, truncate, references, trigger
  on table public.staff from authenticated;

-- ---------------------------------------------------------------------------
-- 3. public.my_role()
--
-- security invoker (default): runs with the caller's rights, so it only sees
-- the caller's own row through the RLS policy above. Not security definer,
-- therefore no search_path setting is required; names are still fully
-- schema-qualified.
-- Returns null when the caller has no staff row or the account is inactive.
-- ---------------------------------------------------------------------------
create function public.my_role()
returns public.staff_role
language sql
stable
security invoker
as $$
  select s.role
  from public.staff as s
  where s.user_id = (select auth.uid())
    and s.active
$$;

comment on function public.my_role() is
  'Role of the current logged-in staff user, or null if not staff / inactive. Use in RLS policies as (select public.my_role()).';

-- Explicit, even though the new defaults above already leave these out.
revoke execute on function public.my_role() from public, anon;
grant execute on function public.my_role() to authenticated;
