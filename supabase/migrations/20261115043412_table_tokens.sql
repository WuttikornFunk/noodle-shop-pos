-- T5.1: table QR tokens. A dine-in table's QR code is a link
-- {site}/t/{token}; the customer's phone sends the token, the database says
-- which table it is. Tested by supabase/tests/database/11_table_tokens_test.sql.
--
-- Design agreed with the project owner:
--
-- * Only tables with kind = 'dine_in' have a token. Takeaway slots
--   (ห่อกลับ 1-3) do not: their bill is opened by staff, never by a scan.
-- * One token per table (table_id is the primary key). A manager can
--   replace it (a QR card was photographed / taken home); the old token
--   stops working at once because it is overwritten, not kept.
-- * The token is the only secret a customer has (no login, auth.uid() is
--   empty for anon, see T4.3 design A). So:
--     - 16 bytes from extensions.gen_random_bytes (pgcrypto), written as 32
--       lower-case hex characters = 128 random bits. gen_random_bytes uses
--       the CSPRNG of the server's crypto library (PostgreSQL 17 docs,
--       pgcrypto F.26.6 "Random-Data Functions"). Checked first on the local
--       stack: pgcrypto 1.3 is installed in schema extensions and postgres
--       can execute it. gen_random_uuid was the fallback and is not used: a
--       v4 UUID carries 122 random bits, not 128, plus fixed version
--       characters.
--     - Made by the database in every environment (this migration and the
--       trigger below). No token value is written in any file.
--     - Nobody reads table_tokens directly: RLS on, no policies, every
--       privilege revoked from anon and authenticated, the manager included.
--       Customers only get "which table" back from resolve_table_token;
--       the manager gets the list for printing from manager_get_table_tokens.
-- * Rows are never deleted (same reject_change() as orders / payments, for
--   DELETE and TRUNCATE). A table is switched off with tables.is_active,
--   which makes resolve refuse its token; ON DELETE RESTRICT keeps a table
--   with a token from being deleted.
--
-- Reason codes (the whole error message):
--   resolve_table_token          22023 invalid_token_format  null, '' or > 64 characters
--                                P0001 invalid_token         unknown token, or the table is
--                                                            inactive / not dine-in (one error
--                                                            for every case, no detail / hint,
--                                                            so a guess learns nothing)
--   manager_rotate_table_token   P0001 staff_not_allowed     caller is not an active manager
--   manager_get_table_tokens     P0001 staff_not_allowed
--   manager_rotate_table_token   P0001 table_not_found
--                                P0001 table_not_dine_in
--   trigger on table_tokens      P0001 table_token_delete_forbidden
--
-- resolve_table_token does not trim or lower-case its input: the link is
-- made by our own script, so anything else is simply an unknown token.
--
-- Not here: the customer page /t/:token (T5.2), customer ordering
-- (customer_place_order, T5.4), any rate limit on resolve (128 random bits
-- make guessing hopeless; abuse protection is a later concern), a staff
-- screen for rotating (the function is ready; T8.x).

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- 1. Table
-- ---------------------------------------------------------------------------
create table public.table_tokens (
  table_id   bigint primary key references public.tables (id) on delete restrict,
  token      text not null unique
             constraint table_tokens_token_format check (token ~ '^[0-9a-f]{32,}$'),
  created_at timestamptz not null default now(),
  rotated_at timestamptz,
  rotated_by uuid references public.staff (user_id) on delete restrict
);

comment on table public.table_tokens is
  'T5.1. Secret QR token of each dine-in table. Never read directly: resolve_table_token / manager_get_table_tokens.';
comment on column public.table_tokens.rotated_by is
  'The manager who last replaced the token (auth.uid() of manager_rotate_table_token).';

-- ---------------------------------------------------------------------------
-- 2. Access: RLS on, no policies, no privileges for anon / authenticated
--    (rule 6ค). No delete / truncate for anyone, postgres included.
-- ---------------------------------------------------------------------------
alter table public.table_tokens enable row level security;

revoke all on table public.table_tokens from anon, authenticated;

create trigger table_tokens_reject_delete before delete on public.table_tokens
  for each row execute function public.reject_change('table_token_delete_forbidden');
create trigger table_tokens_reject_truncate before truncate on public.table_tokens
  for each statement execute function public.reject_change('table_token_delete_forbidden');

-- ---------------------------------------------------------------------------
-- 3. Token generator (internal) and the trigger for new dine-in tables
-- ---------------------------------------------------------------------------
create function public.new_table_token()
returns text
language sql
volatile
set search_path = ''
as $$
  select encode(extensions.gen_random_bytes(16), 'hex')
$$;

comment on function public.new_table_token() is
  'T5.1. Internal. 128 random bits (pgcrypto CSPRNG) as 32 lower-case hex characters.';

-- Security definer so a new dine-in table always gets its token, whoever
-- inserts the table (today only postgres can).
create function public.table_tokens_on_table_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.kind = 'dine_in' then
    insert into public.table_tokens (table_id, token)
    values (new.id, public.new_table_token());
  end if;
  return null;
end;
$$;

create trigger tables_create_token
  after insert on public.tables
  for each row execute function public.table_tokens_on_table_insert();

revoke all on function public.new_table_token()               from public, anon, authenticated;
revoke all on function public.table_tokens_on_table_insert()  from public, anon, authenticated;

-- Tokens for the dine-in tables that already exist. Each row calls the
-- volatile generator, so every table gets its own value.
insert into public.table_tokens (table_id, token)
select t.id, public.new_table_token()
from public.tables t
where t.kind = 'dine_in'
on conflict (table_id) do nothing;

-- ---------------------------------------------------------------------------
-- 4. Functions the customer page and the manager call (T4.3 wrapper style:
--    security definer, owner postgres, search_path '', who = auth.uid()).
-- ---------------------------------------------------------------------------

-- Customer (anon) and staff: which table is this token? Only active
-- dine-in tables.
create function public.resolve_table_token(p_token text)
returns table (table_id bigint, table_name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_token is null or p_token = '' or length(p_token) > 64 then
    raise exception 'invalid_token_format' using errcode = '22023';
  end if;

  return query
    select t.id, t.name
    from public.table_tokens k
    join public.tables t on t.id = k.table_id
    where k.token = p_token
      and t.is_active
      and t.kind = 'dine_in';

  if not found then
    raise exception 'invalid_token' using errcode = 'P0001';
  end if;
end;
$$;

-- Manager: replace a table's token; returns the new one.
create function public.manager_rotate_table_token(p_table_id bigint)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_kind    text;
  v_token   text;
  v_has_row boolean;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() <> 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select t.kind into v_kind from public.tables t where t.id = p_table_id;
  if not found then
    raise exception 'table_not_found' using errcode = 'P0001';
  end if;
  if v_kind <> 'dine_in' then
    raise exception 'table_not_dine_in' using errcode = 'P0001';
  end if;

  -- Two managers pressing at once: the second waits here, then replaces
  -- the first one's new token (the last press wins).
  perform 1 from public.table_tokens k where k.table_id = p_table_id for update;
  v_has_row := found;

  v_token := public.new_table_token();

  if v_has_row then
    update public.table_tokens
       set token = v_token, rotated_at = now(), rotated_by = auth.uid()
     where table_tokens.table_id = p_table_id;
  else
    -- Only if a table became dine-in after it was inserted (no UI does that).
    insert into public.table_tokens (table_id, token, rotated_at, rotated_by)
    values (p_table_id, v_token, now(), auth.uid());
  end if;

  return v_token;
end;
$$;

-- Manager: every active dine-in table with its token, for printing QR cards.
create function public.manager_get_table_tokens()
returns table (table_id bigint, table_name text, token text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() <> 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  return query
    select t.id, t.name, k.token
    from public.tables t
    join public.table_tokens k on k.table_id = t.id
    where t.kind = 'dine_in' and t.is_active
    order by t.sort_order, t.id;
end;
$$;

comment on function public.resolve_table_token(text) is
  'T5.1. Customer / staff: token -> (table_id, table_name) of an active dine-in table. invalid_token_format / invalid_token.';
comment on function public.manager_rotate_table_token(bigint) is
  'T5.1. Manager: give a dine-in table a new token (old one dead at once); returns it. rotated_by = auth.uid().';
comment on function public.manager_get_table_tokens() is
  'T5.1. Manager: active dine-in tables with their tokens, in sort_order (QR printing).';

-- Execute (rule 6ค): resolve for anon and authenticated, the manager
-- functions for authenticated only. PUBLIC is already left out by the
-- default privileges of the staff_roles migration; restated.
revoke all on function public.resolve_table_token(text)          from public, anon, authenticated;
revoke all on function public.manager_rotate_table_token(bigint) from public, anon;
revoke all on function public.manager_get_table_tokens()         from public, anon;

grant execute on function public.resolve_table_token(text)          to anon, authenticated;
grant execute on function public.manager_rotate_table_token(bigint) to authenticated;
grant execute on function public.manager_get_table_tokens()         to authenticated;
