-- T7.6 (part 1): the shop's PromptPay recipient (RED until
-- 20261129100000_shop_settings.sql). Decided by the project owner in step 0
-- of T7.6 on 29 Nov 2026 (Q1ก Q2ก). Run with: npm run test:db
--
-- Contract under test:
--   public.shop_settings, one row at most:
--     id             boolean primary key default true, only true
--     promptpay_kind text not null, 'mobile' | 'nationalId' (the spelling
--                    of src/lib/promptpay.ts)
--     promptpay_id   text not null: mobile = 0 + 9 digits, nationalId = 13
--                    digits; digits only (no dash, space, +66), as
--                    promptpay.ts
--     updated_at     timestamptz not null default now()
--   No row = not configured yet.
--   Trigger shop_settings_check, BEFORE INSERT OR UPDATE, FOR EACH ROW: any
--   bad row -> 22023 invalid_promptpay_recipient (or shop_settings_single_row
--   for an id other than true), with NO value in the message, detail, hint
--   or context. It runs before the CHECK / NOT NULL constraints, whose
--   errors would print the whole row ("Failing row contains ..."). The
--   CHECK constraints stay as a second layer. On update it sets updated_at.
--   Privileges: RLS on, no policy; nothing for PUBLIC, anon, authenticated
--   or service_role; not in any publication; no function reads the table
--   (T7.6 part 2 adds the waiter preview). The trigger function is not
--   executable by anyone but its owner.
--   Seed (local only): one row with the fake mobile number 0000000000.
--
-- Numbers: ONLY the three fake numbers 0000000000, 1234567890123 and
-- 0123456789012, and malformed strings made from them. Never a real one.
begin;
select plan(71);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('76000000-0000-0000-0000-000000000001', 't76-waiter@test.local'),
  ('76000000-0000-0000-0000-000000000002', 't76-manager@test.local'),
  ('76000000-0000-0000-0000-000000000003', 't76-kitchen@test.local'),
  ('76000000-0000-0000-0000-000000000004', 't76-inactive@test.local'),
  ('76000000-0000-0000-0000-000000000005', 't76-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('76000000-0000-0000-0000-000000000001', 'waiter',  'T76 Waiter',   true),
  ('76000000-0000-0000-0000-000000000002', 'manager', 'T76 Manager',  true),
  ('76000000-0000-0000-0000-000000000003', 'kitchen', 'T76 Kitchen',  true),
  ('76000000-0000-0000-0000-000000000004', 'manager', 'T76 Inactive', false);

-- The row as text (or '<none>'), read as postgres.
create function pg_temp.row_now() returns text
language sql as $$
  select coalesce((select format('%s|%s|%s', s.id, s.promptpay_kind, s.promptpay_id)
                   from public.shop_settings s), '<none>')
$$;

-- Runs p_sql as postgres inside a subtransaction (always undone). Returns
-- 'ok', or '<sqlstate> <message>' followed by ' | detail: ... | hint: ... |
-- context: ...' so a test can look for a value anywhere in the error.
create function pg_temp.try(p_sql text) returns text
language plpgsql as $$
declare v_state text; v_msg text; v_detail text; v_hint text; v_ctx text;
begin
  begin
    execute p_sql;
    raise exception 'undo' using errcode = 'P0099';
  exception
    when sqlstate 'P0099' then return 'ok';
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text,
        v_detail = pg_exception_detail, v_hint = pg_exception_hint, v_ctx = pg_exception_context;
      -- The context of an error raised inside this harness ends with the
      -- harness itself: 'SQL statement "..."' (the text given to EXECUTE,
      -- which holds the test value, possibly over several lines) and this
      -- function's EXECUTE line. A client calling directly gets neither, so
      -- everything from 'SQL statement' on is dropped; what is left is what
      -- the database itself adds.
      v_ctx := split_part(coalesce(v_ctx, ''), E'\nSQL statement', 1);
      return format('%s %s | detail: %s | hint: %s | context: %s',
                    v_state, v_msg, coalesce(v_detail, ''), coalesce(v_hint, ''), coalesce(v_ctx, ''));
  end;
end $$;

-- The first two words of try(): '<sqlstate> <message>'.
create function pg_temp.code(p_sql text) returns text
language sql as $$ select split_part(pg_temp.try(p_sql), ' | ', 1) $$;

-- p_sql as authenticated with auth.uid() = p_uid (or as anon / service_role
-- when p_uid is 'anon' / 'service_role'), in a subtransaction: 'ok' or the
-- SQLSTATE.
create function pg_temp.as_role(p_uid text, p_sql text) returns text
language plpgsql as $$
declare v text;
begin
  begin
    if p_uid = 'anon' then
      set local role anon;
    elsif p_uid = 'service_role' then
      set local role service_role;
    else
      perform set_config('request.jwt.claim.sub', p_uid, true);
      set local role authenticated;
    end if;
    execute p_sql;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return 'ok';
  exception when others then
    get stacked diagnostics v = returned_sqlstate;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return v;
  end;
end $$;

-- ===========================================================================
-- 1. Shape
-- ===========================================================================
select has_table('public', 'shop_settings', '1: table public.shop_settings exists');
select columns_are('public', 'shop_settings',
  array['id', 'promptpay_kind', 'promptpay_id', 'updated_at'],
  '1: exactly the columns id, promptpay_kind, promptpay_id, updated_at');
select col_type_is('public', 'shop_settings', 'id', 'boolean', '1: id is boolean');
select col_is_pk('public', 'shop_settings', 'id', '1: id is the primary key');
select col_type_is('public', 'shop_settings', 'promptpay_kind', 'text', '1: promptpay_kind is text');
select col_type_is('public', 'shop_settings', 'promptpay_id', 'text', '1: promptpay_id is text');
select col_type_is('public', 'shop_settings', 'updated_at', 'timestamp with time zone', '1: updated_at is timestamptz');
select col_not_null('public', 'shop_settings', 'promptpay_kind', '1: promptpay_kind is not null');
select col_not_null('public', 'shop_settings', 'promptpay_id', '1: promptpay_id is not null');
select col_not_null('public', 'shop_settings', 'updated_at', '1: updated_at is not null');
select is((select pg_get_userbyid(relowner)::text from pg_class where oid = 'public.shop_settings'::regclass),
  'postgres', '1: owned by postgres');

-- ===========================================================================
-- 2. Seed (local only): the fake mobile number, nothing real
-- ===========================================================================
select is(pg_temp.row_now(), 't|mobile|0000000000',
  '2: after db reset the only row is the fake mobile number from seed.sql');
select is((select count(*)::int from public.shop_settings s
           where s.promptpay_id not in ('0000000000', '1234567890123', '0123456789012')),
  0, '2: no number outside the fake list');

-- Start the rest from an empty table (not configured).
delete from public.shop_settings;

-- ===========================================================================
-- 3. One row at most; good rows
-- ===========================================================================
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')$$),
  'ok', '3: a fake mobile number (0 + 9 digits) is accepted');
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('nationalId', '1234567890123')$$),
  'ok', '3: a fake 13-digit id is accepted');
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('nationalId', '0123456789012')$$),
  'ok', '3: a fake 13-digit id with a leading zero is accepted');
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000');
                         insert into public.shop_settings (promptpay_kind, promptpay_id) values ('nationalId', '1234567890123')$$),
  '23505 duplicate key value violates unique constraint "shop_settings_pkey"', '3: a second row is refused');
select is(pg_temp.code($$insert into public.shop_settings (id, promptpay_kind, promptpay_id) values (false, 'mobile', '0000000000')$$),
  '22023 shop_settings_single_row', '3: id false is refused (shop_settings_single_row)');
select is(pg_temp.code($$insert into public.shop_settings (id, promptpay_kind, promptpay_id) values (null, 'mobile', '0000000000')$$),
  '22023 shop_settings_single_row', '3: id null is refused (shop_settings_single_row)');
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000')
                           on conflict (id) do update set promptpay_kind = excluded.promptpay_kind,
                                                          promptpay_id = excluded.promptpay_id$$),
  'ok', '3: the upsert of the owner procedure works on an empty table');

insert into public.shop_settings (promptpay_kind, promptpay_id) values ('mobile', '0000000000');
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('nationalId', '1234567890123')
                           on conflict (id) do update set promptpay_kind = excluded.promptpay_kind,
                                                          promptpay_id = excluded.promptpay_id$$),
  'ok', '3: the upsert replaces the existing row');
select is(pg_temp.code($$update public.shop_settings set id = false$$),
  '22023 shop_settings_single_row', '3: update id to false is refused');

-- updated_at moves on update (now() is fixed in a transaction: start it in
-- the past first).
alter table public.shop_settings disable trigger shop_settings_check;
update public.shop_settings set updated_at = now() - interval '1 day';
alter table public.shop_settings enable trigger shop_settings_check;
select is((select updated_at from public.shop_settings), now() - interval '1 day',
  'fixture: updated_at set to yesterday by hand (trigger off for this one update)');
update public.shop_settings set promptpay_id = '0000000000';
select is((select updated_at from public.shop_settings), now(), '3: update sets updated_at to now()');
select is(pg_temp.row_now(), 't|mobile|0000000000', 'fixture: the row is the fake mobile number');

-- ===========================================================================
-- 4. Bad rows: refused by the trigger, and the value is never in the error
-- ===========================================================================
create temp table t76_bad (label text, kind text, val text) on commit drop;
insert into t76_bad values
  ('mobile, 9 digits',             'mobile',     '000000000'),
  ('mobile, 11 digits',            'mobile',     '00000000000'),
  ('mobile, not starting with 0',  'mobile',     '1234567890'),
  ('mobile, dashes',               'mobile',     '000-000-0000'),
  ('mobile, spaces',               'mobile',     '000 000 0000'),
  ('mobile, +66',                  'mobile',     '+66000000000'),
  ('mobile, leading space',        'mobile',     ' 0000000000'),
  ('mobile, trailing newline',     'mobile',     E'0000000000\n'),
  ('mobile, Thai digits',          'mobile',     '๐๐๐๐๐๐๐๐๐๐'),
  ('mobile, 13 digits',            'mobile',     '1234567890123'),
  ('nationalId, 12 digits',        'nationalId', '123456789012'),
  ('nationalId, 14 digits',        'nationalId', '12345678901234'),
  ('nationalId, dashes',           'nationalId', '1-2345-67890-12-3'),
  ('nationalId, a letter',         'nationalId', '123456789012a'),
  ('nationalId, 10 digits',        'nationalId', '0000000000'),
  ('kind e-wallet',                'ewallet',    '0000000000'),
  ('kind in another case',         'Mobile',     '0000000000'),
  ('kind national_id (not the TS spelling)', 'national_id', '1234567890123'),
  ('kind empty',                   '',           '0000000000'),
  ('kind null',                    null,         '0000000000'),
  ('number null',                  'mobile',     null),
  ('number empty',                 'mobile',     '');

-- Insert on an empty table and update of the existing row, for every bad row.
create temp table t76_bad_result on commit drop as
select b.label, b.kind, b.val,
       pg_temp.try(format($q$delete from public.shop_settings;
                             insert into public.shop_settings (promptpay_kind, promptpay_id) values (%L, %L)$q$,
                          b.kind, b.val)) as ins,
       pg_temp.try(format($q$update public.shop_settings set promptpay_kind = %L, promptpay_id = %L$q$,
                          b.kind, b.val)) as upd
from t76_bad b;

select is((select count(*)::int from t76_bad_result), 22, 'fixture: 22 bad rows tried');
select is(
  (select coalesce(string_agg(label, ', '), '<none>') from t76_bad_result
   where split_part(ins, ' | ', 1) <> '22023 invalid_promptpay_recipient'),
  '<none>', '4: every bad row is refused on insert with 22023 invalid_promptpay_recipient');
select is(
  (select coalesce(string_agg(label, ', '), '<none>') from t76_bad_result
   where split_part(upd, ' | ', 1) <> '22023 invalid_promptpay_recipient'),
  '<none>', '4: every bad row is refused on update with 22023 invalid_promptpay_recipient');
select is(
  (select coalesce(string_agg(label, ', '), '<none>') from t76_bad_result
   where ins not similar to '22023 invalid_promptpay_recipient \| detail:  \| hint:  \| context: PL/pgSQL function public\.shop_settings_check\(\) line [0-9]+ at RAISE'
      or upd not similar to '22023 invalid_promptpay_recipient \| detail:  \| hint:  \| context: PL/pgSQL function public\.shop_settings_check\(\) line [0-9]+ at RAISE'),
  '<none>', '4: no detail, no hint, and the only context is the trigger''s RAISE line');
-- The value must not appear anywhere in the error (message, detail, hint,
-- context), neither as given nor as its digits only.
select is(
  (select coalesce(string_agg(label, ', '), '<none>') from t76_bad_result
   where nullif(val, '') is not null
     and (position(val in ins) > 0 or position(val in upd) > 0
          or (length(regexp_replace(val, '[^0-9]', '', 'g')) >= 6
              and (position(regexp_replace(val, '[^0-9]', '', 'g') in regexp_replace(ins, '[^0-9]', '', 'g')) > 0
                   or position(regexp_replace(val, '[^0-9]', '', 'g') in regexp_replace(upd, '[^0-9]', '', 'g')) > 0)))),
  '<none>', '4: the value never appears in the error, not even as digits');
select is(pg_temp.row_now(), 't|mobile|0000000000', '4: the row is unchanged after every refused update');

-- id null / false with a good number: the number is not in the error.
select is(
  (select count(*)::int
   from (values (pg_temp.try($$insert into public.shop_settings (id, promptpay_kind, promptpay_id) values (null, 'nationalId', '1234567890123')$$)),
                (pg_temp.try($$insert into public.shop_settings (id, promptpay_kind, promptpay_id) values (false, 'nationalId', '1234567890123')$$)),
                (pg_temp.try($$update public.shop_settings set id = false, promptpay_kind = 'nationalId', promptpay_id = '1234567890123'$$)),
                (pg_temp.try($$update public.shop_settings set id = null, promptpay_kind = 'nationalId', promptpay_id = '1234567890123'$$))) as e(err)
   where e.err similar to '22023 shop_settings_single_row \| detail:  \| hint:  \| context: PL/pgSQL function public\.shop_settings_check\(\) line [0-9]+ at RAISE'
     and position('1234567890123' in e.err) = 0),
  4, '4: id null / false is refused without the number anywhere in the error');

-- The CHECK constraints are a second layer: with the trigger off they still
-- refuse (their error would print the row, which is why the trigger is first).
select is(pg_temp.code($$alter table public.shop_settings disable trigger shop_settings_check;
                         update public.shop_settings set promptpay_id = '000-000-0000'$$),
  '23514 new row for relation "shop_settings" violates check constraint "shop_settings_promptpay_format"',
  '4: second layer: CHECK shop_settings_promptpay_format');
select is((select pg_get_constraintdef(oid) from pg_constraint
           where conrelid = 'public.shop_settings'::regclass and conname = 'shop_settings_promptpay_kind'),
  'CHECK ((promptpay_kind = ANY (ARRAY[''mobile''::text, ''nationalId''::text])))',
  '4: second layer: CHECK shop_settings_promptpay_kind allows mobile and nationalId only');
select is(pg_temp.code($$alter table public.shop_settings disable trigger shop_settings_check;
                         update public.shop_settings set id = false$$),
  '23514 new row for relation "shop_settings" violates check constraint "shop_settings_single_row"',
  '4: second layer: CHECK shop_settings_single_row');
select is((select tgenabled::text from pg_trigger
           where tgrelid = 'public.shop_settings'::regclass and tgname = 'shop_settings_check'),
  'O', '4: the trigger is enabled again (the tries above were undone)');

-- The trigger: BEFORE INSERT OR UPDATE, FOR EACH ROW; the only trigger.
select is((select array_agg(tgname::text order by tgname) from pg_trigger
           where tgrelid = 'public.shop_settings'::regclass and not tgisinternal),
  array['shop_settings_check'], '4: shop_settings_check is the only trigger');
select is((select (tgtype & 1) = 1 and (tgtype & 2) = 2 and (tgtype & 4) = 4 and (tgtype & 16) = 16
                  and (tgtype & 8) = 0 and (tgtype & 32) = 0
           from pg_trigger where tgrelid = 'public.shop_settings'::regclass and tgname = 'shop_settings_check'),
  true, '4: it fires FOR EACH ROW, BEFORE, on INSERT and UPDATE only');
select is((select p.oid::regprocedure::text from pg_trigger t join pg_proc p on p.oid = t.tgfoid
           where t.tgrelid = 'public.shop_settings'::regclass and t.tgname = 'shop_settings_check'),
  'shop_settings_check()', '4: it calls public.shop_settings_check()');
select is((select p.proconfig from pg_proc p where p.oid = 'public.shop_settings_check()'::regprocedure),
  array['search_path=""'], '4: the trigger function has search_path set to empty');

-- ===========================================================================
-- 5. Privileges: closed to everyone but the owner
-- ===========================================================================
select is((select relrowsecurity from pg_class where oid = 'public.shop_settings'::regclass),
  true, '5: row level security is on');
select is((select count(*)::int from pg_policy where polrelid = 'public.shop_settings'::regclass),
  0, '5: no policy at all');
select is(
  (select count(*)::int
   from unnest(array['anon', 'authenticated', 'service_role']) as r(role),
        unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) as p(priv)
   where has_table_privilege(r.role, 'public.shop_settings', p.priv)),
  0, '5: anon, authenticated and service_role have no table privilege (8 kinds each)');
select is(
  (select count(*)::int
   from unnest(array['anon', 'authenticated', 'service_role']) as r(role),
        unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) as p(priv)
   where has_any_column_privilege(r.role, 'public.shop_settings', p.priv)),
  0, '5: ... and no column privilege on any column');
select is(
  (select coalesce(array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text), '{}')
   from pg_class c, aclexplode(c.relacl) a where c.oid = 'public.shop_settings'::regclass),
  array['postgres'], '5: the only grantee in the ACL is the owner postgres (nothing for PUBLIC)');
select is(
  (select count(*)::int from pg_attribute where attrelid = 'public.shop_settings'::regclass and attacl is not null),
  0, '5: no column ACL');
select is((select count(*)::int from pg_publication_tables
           where schemaname = 'public' and tablename = 'shop_settings'),
  0, '5: in no publication (no Realtime)');
select is(
  (select count(*)::int
   from unnest(array['anon', 'authenticated', 'service_role']) as r(role)
   where has_function_privilege(r.role, 'public.shop_settings_check()', 'execute')),
  0, '5: the trigger function is not executable by anon, authenticated, service_role');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.oid = 'public.shop_settings_check()'::regprocedure and a.grantee = 0),
  0, '5: ... nor by PUBLIC');
select is(
  (select coalesce(string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text), '<none>')
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_temp%'
     and p.prosrc ilike '%shop_settings%'
     and p.oid <> 'public.shop_settings_check()'::regprocedure),
  'waiter_preview_transfer(bigint)', '5: only the transfer preview reads shop_settings (T7.6 part 2; besides its trigger function)');
select is(
  (select count(*)::int from pg_depend d join pg_rewrite r on r.oid = d.objid
   where d.refobjid = 'public.shop_settings'::regclass and r.ev_class <> 'public.shop_settings'::regclass),
  0, '5: no view is built on it');

-- ===========================================================================
-- 6. Direct access as each role: refused, and nothing changes
-- ===========================================================================
create temp table t76_roles (label text, uid text) on commit drop;
insert into t76_roles values
  ('anon (customer)',           'anon'),
  ('service_role',              'service_role'),
  ('kitchen',                   '76000000-0000-0000-0000-000000000003'),
  ('waiter',                    '76000000-0000-0000-0000-000000000001'),
  ('manager',                   '76000000-0000-0000-0000-000000000002'),
  ('inactive manager',          '76000000-0000-0000-0000-000000000004'),
  ('logged in, not staff',      '76000000-0000-0000-0000-000000000005');
grant select on t76_roles to anon, authenticated, service_role;

create temp table t76_access on commit drop as
select r.label,
       pg_temp.as_role(r.uid, 'select * from public.shop_settings') as sel_all,
       pg_temp.as_role(r.uid, 'select promptpay_id from public.shop_settings') as sel_col,
       pg_temp.as_role(r.uid, 'select count(*) from public.shop_settings') as sel_count,
       pg_temp.as_role(r.uid, 'select 1 from public.shop_settings where promptpay_id like ''0%''') as sel_where,
       pg_temp.as_role(r.uid, $q$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('nationalId', '1234567890123')$q$) as ins,
       pg_temp.as_role(r.uid, $q$update public.shop_settings set promptpay_id = '0123456789012', promptpay_kind = 'nationalId'$q$) as upd,
       pg_temp.as_role(r.uid, 'delete from public.shop_settings') as del,
       pg_temp.as_role(r.uid, 'truncate public.shop_settings') as trunc,
       pg_temp.as_role(r.uid, 'lock table public.shop_settings in access share mode') as lck
from t76_roles r;

select is((select count(*)::int from t76_access), 7, 'fixture: 7 roles tried');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where sel_all <> '42501'),
  '<none>', '6: select * -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where sel_col <> '42501'),
  '<none>', '6: select promptpay_id -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where sel_count <> '42501'),
  '<none>', '6: select count(*) -> 42501 for every role (not even whether it is set)');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where sel_where <> '42501'),
  '<none>', '6: a guess in WHERE -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where ins <> '42501'),
  '<none>', '6: insert -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where upd <> '42501'),
  '<none>', '6: update -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where del <> '42501'),
  '<none>', '6: delete -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where trunc <> '42501'),
  '<none>', '6: truncate -> 42501 for every role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_access where lck <> '42501'),
  '<none>', '6: lock table -> 42501 for every role');
select is(pg_temp.row_now(), 't|mobile|0000000000', '6: the row is unchanged after every try (rule 6ง)');

-- The trigger function cannot be called as a function by anyone (it is a
-- trigger function, and execute is revoked first).
select is((select coalesce(string_agg(r.label, ', '), '<none>') from t76_roles r
           where pg_temp.as_role(r.uid, 'select public.shop_settings_check()') <> '42501'),
  '<none>', '6: calling shop_settings_check() -> 42501 for every role');

-- Through the catalog: a role without privileges sees no column of the
-- table in information_schema.columns (what PostgREST / pg_graphql build
-- their schema from).
select is(
  (select coalesce(string_agg(r.label, ', '), '<none>') from t76_roles r
   where pg_temp.as_role(r.uid, $q$do $d$ begin
           if exists (select 1 from information_schema.columns
                      where table_schema = 'public' and table_name = 'shop_settings') then
             raise exception 'visible' using errcode = 'P0098';
           end if; end $d$$q$) <> 'ok'),
  '<none>', '6: information_schema.columns shows no column of shop_settings to any role');
select is(
  (select coalesce(string_agg(r.label, ', '), '<none>') from t76_roles r
   where pg_temp.as_role(r.uid, $q$do $d$ begin
           if exists (select 1 from information_schema.tables
                      where table_schema = 'public' and table_name = 'shop_settings') then
             raise exception 'visible' using errcode = 'P0098';
           end if; end $d$$q$) <> 'ok'),
  '<none>', '6: information_schema.tables does not list shop_settings to any role');

-- ===========================================================================
-- 7. Not configured = no row; the owner (postgres) can clear it
-- ===========================================================================
select is(pg_temp.code('delete from public.shop_settings'), 'ok', '7: postgres can delete the row (back to not configured)');
delete from public.shop_settings;
select is(pg_temp.row_now(), '<none>', '7: no row = not configured');
select is(pg_temp.code($$insert into public.shop_settings (promptpay_kind, promptpay_id) values ('nationalId', '0123456789012')$$),
  'ok', '7: it can be set again');
select is((select count(*)::int from public.shop_settings), 0, '7: (that try was undone)');
select is((select relkind::text from pg_class where oid = 'public.shop_settings'::regclass), 'r',
  '7: a plain table');
select is((select count(*)::int from pg_class c join pg_depend d on d.objid = c.oid
           where d.refobjid = 'public.shop_settings'::regclass and c.relkind = 'S'),
  0, '7: no sequence (the key is the boolean true)');

select * from finish();
rollback;
