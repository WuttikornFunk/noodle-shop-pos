-- T7.6 (part 1): the shop's PromptPay recipient. Tested by
-- supabase/tests/database/26_shop_settings_test.sql and
-- tests/integration/shop-settings.int.test.ts. Decided by the project owner
-- in step 0 of T7.6 (29 Nov 2026, Q1ก Q2ก).
--
-- public.shop_settings holds at most one row: the kind and the number the
-- waiter screen turns into a PromptPay QR (src/lib/promptpay.ts, T7.6 part 4).
-- No row = not configured yet (the preview of part 2 then answers
-- promptpay_not_configured).
--
-- THE REAL NUMBER IS NEVER IN A MIGRATION, THE SEED, A TEST OR ANY FILE IN
-- GIT. The owner sets it by hand on the production database
-- with SQL. The local seed holds the fake mobile 0000000000.
--
-- The rules of the number are those of promptpay.ts (proxyField):
--   mobile      0 + 9 digits
--   nationalId  13 digits (citizen, juristic person or tax id)
-- digits only; a dash, a space or +66 is refused, never cleaned.
--
-- Why a BEFORE trigger on top of the CHECK constraints: a failing CHECK or
-- NOT NULL constraint reports "Failing row contains (...)", the whole row,
-- in the error detail and the server log. The trigger runs before the
-- constraints and raises a bare reason code with no value
-- (invalid_promptpay_recipient, shop_settings_single_row). The constraints
-- stay as a second layer, in case the trigger is ever off.
--
-- Privileges: RLS on, no policy, and every table privilege revoked from
-- PUBLIC, anon, authenticated and service_role (new tables get Supabase's
-- default grants; the staff_roles migration only closed functions). Not in
-- the Realtime publication. Only functions owned by postgres can read it:
-- the waiter preview of part 2.

create table public.shop_settings (
  id             boolean     not null default true,
  promptpay_kind text        not null,
  promptpay_id   text        not null,
  updated_at     timestamptz not null default now(),
  constraint shop_settings_pkey primary key (id),
  constraint shop_settings_single_row check (id),
  constraint shop_settings_promptpay_kind check (promptpay_kind in ('mobile', 'nationalId')),
  constraint shop_settings_promptpay_format check (
    (promptpay_kind = 'mobile'     and promptpay_id ~ '^0[0-9]{9}$') or
    (promptpay_kind = 'nationalId' and promptpay_id ~ '^[0-9]{13}$'))
);

comment on table public.shop_settings is
  'T7.6. The shop''s PromptPay recipient, one row at most (no row = not configured). Real value set by hand on production only, never in git. Closed to every API role; read by owner-defined functions only.';

-- ---------------------------------------------------------------------------
-- Trigger: refuse a bad row without putting the value in the error.
-- ---------------------------------------------------------------------------
create function public.shop_settings_check() returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.id is distinct from true then
    raise exception 'shop_settings_single_row' using errcode = '22023';
  end if;
  if new.promptpay_kind is null or new.promptpay_id is null
     or not (
       (new.promptpay_kind = 'mobile'     and new.promptpay_id ~ '^0[0-9]{9}$') or
       (new.promptpay_kind = 'nationalId' and new.promptpay_id ~ '^[0-9]{13}$'))
  then
    raise exception 'invalid_promptpay_recipient' using errcode = '22023';
  end if;
  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

comment on function public.shop_settings_check() is
  'T7.6. BEFORE INSERT OR UPDATE on shop_settings: shop_settings_single_row / invalid_promptpay_recipient (22023) with no value in the error; sets updated_at on update.';

revoke all on function public.shop_settings_check() from public, anon, authenticated, service_role;

create trigger shop_settings_check
  before insert or update on public.shop_settings
  for each row execute function public.shop_settings_check();

-- ---------------------------------------------------------------------------
-- Privileges: nobody but the owner.
-- ---------------------------------------------------------------------------
alter table public.shop_settings enable row level security;
revoke all on table public.shop_settings from public, anon, authenticated, service_role;
