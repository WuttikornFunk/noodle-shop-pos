-- T5.1: table QR tokens (the link a customer scans at a dine-in table).
-- RED until the table_tokens migration. Run with: npm run test:db
--
-- Agreed design (project owner, T5.1):
--   * Only tables with kind = 'dine_in' have a token; takeaway slots do not.
--     One token per table (table_id is the primary key of table_tokens).
--   * Token: random from a CSPRNG, at least 128 bits, lower-case hex, at
--     least 32 characters (check ^[0-9a-f]{32,}$), unique. Made by the
--     database in every environment, never a fixed value in a file. This
--     test never writes a token literal either: tokens are read from the
--     table as postgres.
--   * table_tokens: RLS on, NO policies, every privilege revoked from anon
--     and authenticated (rule 6ค). Rows are never deleted (reject_change,
--     delete and truncate), even by postgres.
--   * Existing dine-in tables get a token in the migration; an AFTER INSERT
--     trigger on tables gives every new dine-in table one.
--   * resolve_table_token(token) -> (table_id, table_name). anon and
--     authenticated. null / '' / longer than 64 -> 22023 invalid_token_format.
--     Unknown token or inactive table -> P0001 invalid_token, the SAME error
--     in both cases (nothing tells them apart). No normalising: upper case
--     or spaces around a real token is an unknown token.
--   * manager_rotate_table_token(table) -> the new token. authenticated,
--     manager only (staff_not_allowed), actor only from auth.uid() (no uuid
--     parameter). table_not_found, table_not_dine_in. The old token stops
--     working at once; other tables' tokens do not change. Writes
--     rotated_at / rotated_by.
--   * manager_get_table_tokens() -> (table_id, table_name, token) of active
--     dine-in tables, in sort_order. authenticated, manager only (for
--     printing the QR codes).
--   * Customer ordering (customer_place_order) is T5.4, not here.
--
-- How users are simulated (as in 01 / 10): set local role anon |
-- authenticated and set local request.jwt.claim.sub. Attempts run in a DO
-- block that executes each line of the setting t51.run and records one
-- outcome per line in t51.result:
--   'ok' (statement returned nothing), the text it returned, or
--   '<SQLSTATE>:<message>' for P0001 / 22023 and '<SQLSTATE>:' for any other
--   error (e.g. '42501:').
-- Assertions run as postgres after `reset role`. "Cannot write" is checked
-- by comparing the data before and after (rule 6ง), never by the error alone.
begin;
select plan(81);

-- ---------------------------------------------------------------------------
-- Fixtures: staff (T1.3). Rolled back with the test.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('51515151-0000-0000-0000-000000000001', 't51-kitchen@test.local'),
  ('51515151-0000-0000-0000-000000000002', 't51-waiter@test.local'),
  ('51515151-0000-0000-0000-000000000003', 't51-manager@test.local'),
  ('51515151-0000-0000-0000-000000000004', 't51-not-staff@test.local'),
  ('51515151-0000-0000-0000-000000000005', 't51-inactive@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('51515151-0000-0000-0000-000000000001', 'kitchen', 'T51 Kitchen',  true),
  ('51515151-0000-0000-0000-000000000002', 'waiter',  'T51 Waiter',   true),
  ('51515151-0000-0000-0000-000000000003', 'manager', 'T51 Manager',  true),
  -- the strongest role, switched off: must get nothing
  ('51515151-0000-0000-0000-000000000005', 'manager', 'T51 Inactive', false);
-- ...0004 is a logged-in user with NO staff row.

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp, used as postgres only). Look-ups raise when the name is
-- not found exactly once, so a typo can never make a test pass.
-- ---------------------------------------------------------------------------
create function pg_temp.table_id(p_name text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.tables where name = p_name;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: table % not found exactly once', p_name;
end $$;

-- The current token of a table, read as postgres (null if it has none).
create function pg_temp.token(p_name text) returns text
language sql as $$
  select t.token from public.table_tokens t where t.table_id = pg_temp.table_id(p_name)
$$;

-- Every row of table_tokens, as one hash (rule 6ง: compare data).
create function pg_temp.tokens_snapshot() returns text
language sql as $$
  select md5(coalesce(string_agg(x::text, ',' order by x.table_id), '<empty>'))
  from public.table_tokens x
$$;

-- Same, without one table (to check that a rotate touched only its table).
create function pg_temp.tokens_snapshot_except(p_table_id bigint) returns text
language sql as $$
  select md5(coalesce(string_agg(x::text, ',' order by x.table_id), '<empty>'))
  from public.table_tokens x where x.table_id <> p_table_id
$$;

-- The statements for the next DO block, one per line.
create function pg_temp.run(variadic p_statements text[]) returns void
language sql as $$
  select set_config('t51.run', array_to_string(p_statements, E'\n'), true);
  select set_config('t51.result', '', true);
$$;

-- ===========================================================================
-- 1. Structure
-- ===========================================================================
select has_table('public', 'table_tokens', 'table public.table_tokens exists');
select col_is_pk('public', 'table_tokens', 'table_id', 'table_id is the primary key (one token per table)');
select col_not_null('public', 'table_tokens', 'token', 'token is not null');
select ok(
  exists (select 1 from pg_constraint c
          where c.conrelid = 'public.table_tokens'::regclass and c.contype = 'u'
            and c.conkey = array[(select attnum from pg_attribute
                                  where attrelid = 'public.table_tokens'::regclass and attname = 'token')]),
  'token is unique (unique constraint on token alone)');
select ok(
  exists (select 1 from pg_constraint c
          where c.conrelid = 'public.table_tokens'::regclass and c.contype = 'f'
            and c.confrelid = 'public.tables'::regclass and c.confdeltype = 'r'),
  'table_id references public.tables with ON DELETE RESTRICT');
select ok(
  exists (select 1 from pg_constraint c
          where c.conrelid = 'public.table_tokens'::regclass and c.contype = 'f'
            and c.confrelid = 'public.staff'::regclass),
  'rotated_by references public.staff');
select has_column('public', 'table_tokens', 'created_at', 'created_at exists');
select col_is_null('public', 'table_tokens', 'rotated_at', 'rotated_at is nullable');
select col_is_null('public', 'table_tokens', 'rotated_by', 'rotated_by is nullable');

select is(
  (select relrowsecurity from pg_class where oid = 'public.table_tokens'::regclass),
  true, 'RLS is enabled on table_tokens');
select is(
  (select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'table_tokens'),
  0, 'table_tokens has no policies');
select is(
  (select count(*)::int
   from unnest(array['anon', 'authenticated']) as r(role),
        unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
   where has_table_privilege(r.role, 'public.table_tokens', p.priv)),
  0, 'anon and authenticated have no privilege at all on table_tokens');

select set_config('t51.functions', array_to_string(array[
  'public.resolve_table_token(text)',
  'public.manager_rotate_table_token(bigint)',
  'public.manager_get_table_tokens()'], ';'), true);

select is(
  (select count(*)::int from unnest(string_to_array(current_setting('t51.functions'), ';')) as f(sig)
   where to_regprocedure(f.sig) is not null),
  3, 'the three functions exist with the agreed signatures');
select is(
  (select count(*)::int from pg_proc p
   where p.oid in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t51.functions'), ';')) as f(sig))
     and p.prosecdef and p.proconfig @> array['search_path=""']
     and pg_get_userbyid(p.proowner) = 'postgres'),
  3, 'all three: security definer, search_path empty, owned by postgres');
select is(
  (select count(*)::int from pg_proc p
   where p.oid in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t51.functions'), ';')) as f(sig))
     and 'uuid'::regtype = any (p.proargtypes::regtype[])),
  0, 'no function takes a uuid parameter (the actor can only come from auth.uid())');
select is(
  pg_get_function_result('public.resolve_table_token(text)'::regprocedure),
  'TABLE(table_id bigint, table_name text)', 'resolve_table_token returns table(table_id bigint, table_name text)');
select is(
  pg_get_function_result('public.manager_rotate_table_token(bigint)'::regprocedure),
  'text', 'manager_rotate_table_token returns text');
select is(
  pg_get_function_result('public.manager_get_table_tokens()'::regprocedure),
  'TABLE(table_id bigint, table_name text, token text)',
  'manager_get_table_tokens returns table(table_id bigint, table_name text, token text)');

-- Execute rights (rule 6ค). PUBLIC = grantee 0 in the ACL.
select ok(
  has_function_privilege('anon', 'public.resolve_table_token(text)', 'execute')
  and has_function_privilege('authenticated', 'public.resolve_table_token(text)', 'execute'),
  'resolve_table_token: execute for anon and authenticated');
select ok(
  has_function_privilege('authenticated', 'public.manager_rotate_table_token(bigint)', 'execute')
  and not has_function_privilege('anon', 'public.manager_rotate_table_token(bigint)', 'execute'),
  'manager_rotate_table_token: execute for authenticated, not anon');
select ok(
  has_function_privilege('authenticated', 'public.manager_get_table_tokens()', 'execute')
  and not has_function_privilege('anon', 'public.manager_get_table_tokens()', 'execute'),
  'manager_get_table_tokens: execute for authenticated, not anon');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.oid in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t51.functions'), ';')) as f(sig))
     and a.grantee = 0),
  0, 'none of the three is executable by PUBLIC');
select is(
  (select coalesce(string_agg(p.oid::regprocedure::text, ', '), '<none>') from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like '%token%'
     and p.oid not in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t51.functions'), ';')) as f(sig))
     and (has_function_privilege('anon', p.oid, 'execute')
          or has_function_privilege('authenticated', p.oid, 'execute'))),
  '<none>', 'no other token function (helper, trigger) is executable by anon or authenticated');

-- ===========================================================================
-- 2. Tokens made by the migration (before any fixture table is added)
-- ===========================================================================
select is(
  (select string_agg(t.name, ',' order by t.sort_order, t.id)
   from public.table_tokens k join public.tables t on t.id = k.table_id),
  'โต๊ะ 1,โต๊ะ 2,โต๊ะ 3,โต๊ะ 4,โต๊ะ 5,โต๊ะ 6',
  'after the migration exactly the six dine-in tables have a token');
select is(
  (select count(*)::int from public.tables t
   where t.kind = 'dine_in'
     and (select count(*) from public.table_tokens k where k.table_id = t.id) <> 1),
  0, 'every dine-in table has exactly one token');
select is(
  (select count(*)::int from public.table_tokens k join public.tables t on t.id = k.table_id
   where t.kind = 'takeaway'),
  0, 'no takeaway slot has a token (ห่อกลับ 1-3)');
select is(
  (select count(*)::int from public.table_tokens where token !~ '^[0-9a-f]{32,}$'),
  0, 'every token is lower-case hex, at least 32 characters (>= 128 bits)');
select is(
  (select count(distinct token)::int from public.table_tokens),
  6, 'the six tokens are all different (random, not one value copied)');
select is(
  (select count(distinct left(token, 8))::int from public.table_tokens),
  6, 'not even the first 8 characters repeat across the six tokens (no shared prefix / counter)');
select is(
  (select count(*)::int from public.table_tokens
   where rotated_at is not null or rotated_by is not null or created_at is null),
  0, 'new tokens: created_at set, rotated_at / rotated_by empty');

-- ===========================================================================
-- 3. Rules on the table itself (as postgres)
-- ===========================================================================
select set_config('t51.before', pg_temp.tokens_snapshot(), true);

select throws_ok(
  format($$ update public.table_tokens set token = upper(token) where table_id = %s $$, pg_temp.table_id('โต๊ะ 1')),
  '23514', null, 'an upper-case token breaks the format check');
select throws_ok(
  format($$ update public.table_tokens set token = 'abc123' where table_id = %s $$, pg_temp.table_id('โต๊ะ 1')),
  '23514', null, 'a token shorter than 32 characters breaks the format check');
select throws_ok(
  format($$ update public.table_tokens set token = %L where table_id = %s $$,
         pg_temp.token('โต๊ะ 2'), pg_temp.table_id('โต๊ะ 1')),
  '23505', null, 'two tables cannot share a token (unique)');
select throws_ok(
  format($$ delete from public.table_tokens where table_id = %s $$, pg_temp.table_id('โต๊ะ 1')),
  'P0001', 'table_token_delete_forbidden', 'deleting a token row is rejected even as postgres');
select throws_ok(
  $$ truncate public.table_tokens $$,
  'P0001', 'table_token_delete_forbidden', 'truncating table_tokens is rejected even as postgres');
select is(pg_temp.tokens_snapshot(), current_setting('t51.before'),
  'every token is unchanged after the rejected changes');

-- ===========================================================================
-- 4. Trigger: a new dine-in table gets a token, a takeaway slot does not.
--    These are also the fixtures for the rest of the file:
--      T51 A  dine_in, active    (rotate target)
--      T51 B  dine_in, inactive  (resolve must refuse it)
--      T51 C  takeaway
-- ===========================================================================
insert into public.tables (name, kind, sort_order) values
  ('T51 A', 'dine_in', 100), ('T51 B', 'dine_in', 101), ('T51 C', 'takeaway', 102);

select ok(pg_temp.token('T51 A') ~ '^[0-9a-f]{32,}$' and pg_temp.token('T51 B') ~ '^[0-9a-f]{32,}$',
  'trigger: each new dine-in table got a well-formed token');
select is(pg_temp.token('T51 C'), null, 'trigger: the new takeaway slot got no token');
select is((select count(distinct token)::int from public.table_tokens), 8,
  'the two new tokens differ from each other and from the six existing ones');
select throws_ok(
  format($$ delete from public.tables where id = %s $$, pg_temp.table_id('T51 A')),
  '23503', null, 'a table with a token cannot be deleted (ON DELETE RESTRICT)');

update public.tables set is_active = false where name = 'T51 B';

select set_config('t51.tok_a',  pg_temp.token('T51 A'), true);
select set_config('t51.tok_b',  pg_temp.token('T51 B'), true);
select set_config('t51.tok_3',  pg_temp.token('โต๊ะ 3'), true);
select set_config('t51.id_a',   pg_temp.table_id('T51 A')::text, true);
select set_config('t51.id_3',   pg_temp.table_id('โต๊ะ 3')::text, true);
-- a well-formed token that no table has
select set_config('t51.tok_unknown', repeat('0', 32), true);
select is((select count(*)::int from public.table_tokens where token = current_setting('t51.tok_unknown')),
  0, 'precondition: the "unknown" token really belongs to no table');
select set_config('t51.tok_unknown64', repeat('0', 64), true);

-- ===========================================================================
-- 5. Nobody reads or writes table_tokens directly (anon, kitchen, waiter,
--    manager, not staff). Outcome per statement; then the data (rule 6ง).
-- ===========================================================================
select set_config('t51.before', pg_temp.tokens_snapshot(), true);
select set_config('t51.direct', array_to_string(array[
  $f$select count(*)::text from public.table_tokens$f$,
  $f$insert into public.table_tokens (table_id, token) select id, repeat('a', 32) from public.tables where name = 'ห่อกลับ 1'$f$,
  $f$update public.table_tokens set token = repeat('b', 32)$f$,
  $f$delete from public.table_tokens$f$,
  $f$truncate public.table_tokens$f$
], E'\n'), true);
select set_config('t51.direct_denied', '42501:' || repeat(E'\n42501:', 4), true);

select pg_temp.run(current_setting('t51.direct'));
set local role anon;
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), current_setting('t51.direct_denied'),
  'anon: select / insert / update / delete / truncate on table_tokens all refused (42501)');

select pg_temp.run(current_setting('t51.direct'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000001';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), current_setting('t51.direct_denied'),
  'kitchen: every direct read / write on table_tokens refused (42501)');

select pg_temp.run(current_setting('t51.direct'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000002';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), current_setting('t51.direct_denied'),
  'waiter: every direct read / write on table_tokens refused (42501)');

select pg_temp.run(current_setting('t51.direct'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000003';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), current_setting('t51.direct_denied'),
  'manager: every direct read / write on table_tokens refused (42501), only the functions');

select is(pg_temp.tokens_snapshot(), current_setting('t51.before'),
  'table_tokens is unchanged after every direct write attempt (rule 6ง)');

-- ===========================================================================
-- 6. resolve_table_token
-- ===========================================================================
select pg_temp.run(
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, current_setting('t51.tok_3')),
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, current_setting('t51.tok_unknown')),
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, upper(current_setting('t51.tok_3'))),
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, ' ' || current_setting('t51.tok_3') || ' '),
  $f$select format('%s|%s', table_id, table_name) from public.resolve_table_token(null)$f$,
  $f$select format('%s|%s', table_id, table_name) from public.resolve_table_token('')$f$,
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, repeat('0', 65)),
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, current_setting('t51.tok_unknown64')),
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, current_setting('t51.tok_b')),
  format($f$select count(*)::text from public.resolve_table_token(%L)$f$, current_setting('t51.tok_a'))
);
select set_config('t51.resolve_cases', current_setting('t51.run'), true);

set local role anon;
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select set_config('t51.resolve_anon', current_setting('t51.result'), true);

select is(split_part(current_setting('t51.resolve_anon'), E'\n', 1),
  current_setting('t51.id_3') || '|โต๊ะ 3', 'anon: the right token gives its table (id and name)');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 2),
  'P0001:invalid_token', 'anon: an unknown well-formed token -> invalid_token');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 3),
  'P0001:invalid_token', 'anon: the token in UPPER case is not accepted (no normalising) -> invalid_token');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 4),
  'P0001:invalid_token', 'anon: the token with spaces before / after is not accepted (no trimming) -> invalid_token');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 5),
  '22023:invalid_token_format', 'anon: null -> 22023 invalid_token_format');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 6),
  '22023:invalid_token_format', 'anon: empty string -> 22023 invalid_token_format');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 7),
  '22023:invalid_token_format', 'anon: 65 characters (over 64) -> 22023 invalid_token_format');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 8),
  'P0001:invalid_token', 'anon: exactly 64 characters is a format the function accepts (unknown -> invalid_token)');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 9),
  'P0001:invalid_token', 'anon: the token of an inactive table -> invalid_token');
select is(split_part(current_setting('t51.resolve_anon'), E'\n', 10),
  '1', 'anon: a right token gives exactly one row');

-- Unknown and inactive must be indistinguishable: same SQLSTATE, message,
-- detail and hint.
set local role anon;
do $$
declare st text; msg text; det text; hnt text; r text[] := '{}'; tok text;
begin
  foreach tok in array array[current_setting('t51.tok_unknown'), current_setting('t51.tok_b')] loop
    begin
      perform * from public.resolve_table_token(tok);
      r := r || 'ok'::text;
    exception when others then
      get stacked diagnostics st = returned_sqlstate, msg = message_text,
                              det = pg_exception_detail, hnt = pg_exception_hint;
      r := r || concat_ws('|', st, msg, coalesce(det, ''), coalesce(hnt, ''));
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(split_part(current_setting('t51.result'), E'\n', 1),
          split_part(current_setting('t51.result'), E'\n', 2),
  'unknown token and inactive table give exactly the same error (state, message, detail, hint)');
select is(split_part(current_setting('t51.result'), E'\n', 1),
  'P0001|invalid_token||', 'that error is P0001 invalid_token with no detail and no hint');

-- authenticated (any staff) may resolve too; same results
select pg_temp.run(current_setting('t51.resolve_cases'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000002';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), current_setting('t51.resolve_anon'),
  'authenticated (waiter): resolve gives the same ten results as anon');

-- ===========================================================================
-- 7. manager_rotate_table_token: refused for everyone but the manager
-- ===========================================================================
select set_config('t51.before', pg_temp.tokens_snapshot(), true);
select set_config('t51.call_rotate_a',
  format('select public.manager_rotate_table_token(%s) is not null', current_setting('t51.id_a')), true);
select set_config('t51.call_get', 'select count(*)::text from public.manager_get_table_tokens()', true);

select pg_temp.run(current_setting('t51.call_rotate_a'), current_setting('t51.call_get'));
set local role anon;
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), E'42501:\n42501:',
  'anon: rotate and get_table_tokens refused (no execute, 42501)');

select pg_temp.run(current_setting('t51.call_rotate_a'), current_setting('t51.call_get'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000001';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), E'P0001:staff_not_allowed\nP0001:staff_not_allowed',
  'kitchen: rotate and get_table_tokens -> staff_not_allowed');

select pg_temp.run(current_setting('t51.call_rotate_a'), current_setting('t51.call_get'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000002';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), E'P0001:staff_not_allowed\nP0001:staff_not_allowed',
  'waiter: rotate and get_table_tokens -> staff_not_allowed (manager only)');

select pg_temp.run(current_setting('t51.call_rotate_a'), current_setting('t51.call_get'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000004';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), E'P0001:staff_not_allowed\nP0001:staff_not_allowed',
  'logged in but not staff: rotate and get_table_tokens -> staff_not_allowed');

select pg_temp.run(current_setting('t51.call_rotate_a'), current_setting('t51.call_get'));
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000005';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(current_setting('t51.result'), E'P0001:staff_not_allowed\nP0001:staff_not_allowed',
  'inactive manager account: rotate and get_table_tokens -> staff_not_allowed');

select is(pg_temp.tokens_snapshot(), current_setting('t51.before'),
  'no token changed after every refused rotate (rule 6ง)');

-- ===========================================================================
-- 8. manager_rotate_table_token as the manager
-- ===========================================================================
select set_config('t51.others_before', pg_temp.tokens_snapshot_except(current_setting('t51.id_a')::bigint), true);
select set_config('t51.created_a',
  (select created_at::text from public.table_tokens where table_id = current_setting('t51.id_a')::bigint), true);

set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000003';
do $$ begin
  perform set_config('t51.new_a',
    public.manager_rotate_table_token(current_setting('t51.id_a')::bigint), true);
exception when others then
  perform set_config('t51.new_a', 'ERROR ' || sqlstate || ':' || sqlerrm, true);
end $$;
reset role;

select ok(current_setting('t51.new_a') ~ '^[0-9a-f]{32,}$',
  'manager: rotate returns a well-formed new token');
select isnt(current_setting('t51.new_a'), current_setting('t51.tok_a'),
  'the new token is different from the old one');
select is(pg_temp.token('T51 A'), current_setting('t51.new_a'),
  'the returned token is the one now stored for the table');
select is(
  (select format('%s|%s|%s', (rotated_at is not null)::text, rotated_by,
                 (created_at::text = current_setting('t51.created_a'))::text)
   from public.table_tokens where table_id = current_setting('t51.id_a')::bigint),
  'true|51515151-0000-0000-0000-000000000003|true',
  'rotated_at is set, rotated_by = the calling manager, created_at unchanged');
select is(pg_temp.tokens_snapshot_except(current_setting('t51.id_a')::bigint), current_setting('t51.others_before'),
  'no other table''s token changed');

-- Old token dead at once, new token works (as the customer, anon).
select pg_temp.run(
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, current_setting('t51.tok_a')),
  format($f$select format('%%s|%%s', table_id, table_name) from public.resolve_table_token(%L)$f$, current_setting('t51.new_a'))
);
set local role anon;
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(split_part(current_setting('t51.result'), E'\n', 1), 'P0001:invalid_token',
  'after rotate the OLD token is refused at once (invalid_token)');
select is(split_part(current_setting('t51.result'), E'\n', 2), current_setting('t51.id_a') || '|T51 A',
  'after rotate the NEW token gives the table');

-- Rotating again gives yet another token; the error cases.
select set_config('t51.before', pg_temp.tokens_snapshot(), true);
select pg_temp.run(
  format('select public.manager_rotate_table_token(%s) <> %L', current_setting('t51.id_a'), current_setting('t51.new_a')),
  format('select public.manager_rotate_table_token(%s)', pg_temp.table_id('ห่อกลับ 1')),
  format('select public.manager_rotate_table_token(%s)', pg_temp.table_id('T51 C')),
  format('select public.manager_rotate_table_token(%s)', (select max(id) + 1000 from public.tables)),
  'select public.manager_rotate_table_token(null)'
);
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000003';
do $$ declare s text; v text; r text[] := '{}'; begin
  foreach s in array string_to_array(current_setting('t51.run'), E'\n') loop
    begin v := null; execute s into v; r := r || coalesce(v, 'ok');
    exception when others then
      r := r || (sqlstate || ':' || case when sqlstate in ('P0001', '22023') then sqlerrm else '' end);
    end;
  end loop;
  perform set_config('t51.result', array_to_string(r, E'\n'), true);
end $$;
reset role;
select is(split_part(current_setting('t51.result'), E'\n', 1), 'true',
  'manager: rotating again gives another new token');
select is(split_part(current_setting('t51.result'), E'\n', 2), 'P0001:table_not_dine_in',
  'manager: rotate a takeaway slot (ห่อกลับ 1) -> table_not_dine_in');
select is(split_part(current_setting('t51.result'), E'\n', 3), 'P0001:table_not_dine_in',
  'manager: rotate a new takeaway slot (T51 C) -> table_not_dine_in');
select is(split_part(current_setting('t51.result'), E'\n', 4), 'P0001:table_not_found',
  'manager: rotate a table that does not exist -> table_not_found');
select is(split_part(current_setting('t51.result'), E'\n', 5), 'P0001:table_not_found',
  'manager: rotate null -> table_not_found');
select is(pg_temp.tokens_snapshot_except(current_setting('t51.id_a')::bigint), current_setting('t51.others_before'),
  'the failed rotates changed no token (only T51 A changed, by the successful calls)');
select is((select count(*)::int from public.table_tokens k join public.tables t on t.id = k.table_id
           where t.kind = 'takeaway'),
  0, 'still no takeaway slot has a token');

-- ===========================================================================
-- 9. manager_get_table_tokens as the manager
-- ===========================================================================
set local role authenticated;
set local request.jwt.claim.sub = '51515151-0000-0000-0000-000000000003';
do $$ begin
  perform set_config('t51.list',
    (select string_agg(format('%s|%s|%s', table_id, table_name, token), E'\n')
     from public.manager_get_table_tokens()), true);
  perform set_config('t51.list_names',
    (select string_agg(table_name, ',') from public.manager_get_table_tokens()), true);
exception when others then
  perform set_config('t51.list', 'ERROR ' || sqlstate || ':' || sqlerrm, true);
  perform set_config('t51.list_names', 'ERROR', true);
end $$;
reset role;

select is(current_setting('t51.list_names'),
  'โต๊ะ 1,โต๊ะ 2,โต๊ะ 3,โต๊ะ 4,โต๊ะ 5,โต๊ะ 6,T51 A',
  'manager: active dine-in tables only, in sort_order (no takeaway, not inactive T51 B)');
select is(current_setting('t51.list'),
  (select string_agg(format('%s|%s|%s', t.id, t.name, k.token), E'\n' order by t.sort_order, t.id)
   from public.tables t join public.table_tokens k on k.table_id = t.id
   where t.name in ('โต๊ะ 1', 'โต๊ะ 2', 'โต๊ะ 3', 'โต๊ะ 4', 'โต๊ะ 5', 'โต๊ะ 6', 'T51 A')),
  'manager: each row carries the table id, name and the CURRENT token (T51 A after rotate)');

select * from finish();
rollback;
