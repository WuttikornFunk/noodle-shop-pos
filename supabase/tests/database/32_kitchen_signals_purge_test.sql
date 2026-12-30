-- T9.5: clearing old rows of public.kitchen_board_signals.
--   public.kitchen_signals_purge(p_batch int default 5000) returns int
--   trigger kitchen_board_signals_reject_delete: now only for rows younger
--   than 14 days (WHEN old.at >= now() - 14 days)
-- Run with: npm run test:db
-- Written BEFORE the migration (red first). Covered:
--   1. the function: definer, search_path '', integer, owner postgres; nobody
--      but the owner may execute it (anon, authenticated, service_role)
--   2. it deletes rows OLDER than 14 days and only those (13 days 23 h stay,
--      14 days 1 h go) and returns how many; a call with nothing old = 0
--   3. batches: p_batch = 2 over 5 old rows -> 2, 2, 1, 0; a batch below 1 or
--      null is refused (invalid_batch)
--   4. a direct delete: a row younger than 14 days is still refused for the
--      database owner (kitchen_board_signal_delete_forbidden); an older one is
--      allowed for the owner; manager / kitchen / anon still get 42501
--   5. truncate and update are refused always, even for an old row
--   6. it touches no other table; Realtime publication and the five signal
--      triggers are unchanged; the three reject triggers still exist; new
--      signals still arrive after a purge
begin;
select plan(37);

insert into auth.users (id, email) values
  ('95000000-0000-0000-0000-000000000001', 't95-waiter@test.local'),
  ('95000000-0000-0000-0000-000000000002', 't95-manager@test.local'),
  ('95000000-0000-0000-0000-000000000003', 't95-kitchen@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('95000000-0000-0000-0000-000000000001', 'waiter',  'T95 Waiter',  true),
  ('95000000-0000-0000-0000-000000000002', 'manager', 'T95 Manager', true),
  ('95000000-0000-0000-0000-000000000003', 'kitchen', 'T95 Kitchen', true);
insert into public.tables (name, kind, sort_order, is_active) values
  ('t95-A', 'dine_in', 951, true);

create temp table t95_ids (k text primary key, v bigint not null) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t95_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t95_ids where k = p_key $$;

create function pg_temp.waiter()  returns text language sql as $$ select '95000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager() returns text language sql as $$ select '95000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen() returns text language sql as $$ select '95000000-0000-0000-0000-000000000003' $$;

-- Runs p_sql as authenticated (p_uid '' / null = anon) and returns the one
-- text value, or 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_uid text, p_sql text) returns text
language plpgsql as $$
declare v_result text; v_state text; v_msg text;
begin
  begin
    perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
    if p_uid is null then set local role anon; else set local role authenticated; end if;
    execute p_sql into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := format('ERROR %s %s', v_state, v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

-- Other tables' row counts, to show the purge touches none of them.
create function pg_temp.others() returns text
language sql as $$
  select format('bills=%s orders=%s items=%s events=%s payments=%s prices=%s',
    (select count(*) from public.bills), (select count(*) from public.orders),
    (select count(*) from public.order_items), (select count(*) from public.status_events),
    (select count(*) from public.payments), (select count(*) from public.order_item_prices))
$$;

-- An order to hang signals on (a waiter order: makes its own young signals).
select pg_temp.save('order',
  pg_temp.as_user(pg_temp.waiter(), format(
    'select order_id::text from public.staff_place_order(%s, %L::jsonb)',
    (select id from public.tables where name = 't95-A'),
    (select jsonb_agg(jsonb_build_object('item_id', i.id, 'variant_id', v.id,
                                         'options', '[]'::jsonb, 'quantity', 1))
     from public.menu_items i
     join public.menu_variants v on v.item_id = i.id and v.name = 'ราคาเดียว'
     where i.name = 'ชาไทย')))::bigint);

-- ---------------------------------------------------------------------------
-- 1. The function
-- ---------------------------------------------------------------------------
select has_function('public', 'kitchen_signals_purge', array['integer'], '1: kitchen_signals_purge(integer) exists');
select function_returns('public', 'kitchen_signals_purge', array['integer'], 'integer', '1: returns integer');
select is(
  (select p.prosecdef from pg_proc p where p.oid = 'public.kitchen_signals_purge(integer)'::regprocedure),
  true, '1: security definer');
select is(
  (select p.proconfig from pg_proc p where p.oid = 'public.kitchen_signals_purge(integer)'::regprocedure),
  array['search_path=""'], '1: search_path is empty');
select is(
  (select p.proowner::regrole::text from pg_proc p where p.oid = 'public.kitchen_signals_purge(integer)'::regprocedure),
  'postgres', '1: owner postgres');
select is(has_function_privilege('anon', 'public.kitchen_signals_purge(integer)', 'execute'),
  false, '1: anon cannot execute');
select is(has_function_privilege('authenticated', 'public.kitchen_signals_purge(integer)', 'execute'),
  false, '1: authenticated cannot execute');
select is(has_function_privilege('service_role', 'public.kitchen_signals_purge(integer)', 'execute'),
  false, '1: service_role cannot execute');
select matches(pg_temp.as_user(pg_temp.manager(), 'select public.kitchen_signals_purge()::text'),
  '^ERROR 42501', '1: a manager calling it gets 42501');
select matches(pg_temp.as_user(null, 'select public.kitchen_signals_purge()::text'),
  '^ERROR 42501', '1: anon calling it gets 42501');

-- ---------------------------------------------------------------------------
-- 2. What it deletes
-- ---------------------------------------------------------------------------
-- Old rows are written as the owner with an old `at` (clients cannot insert).
insert into public.kitchen_board_signals (order_id, at)
select pg_temp.id('order'), now() - x from (values
  (interval '14 days 1 hour'), (interval '15 days'), (interval '40 days')) as v(x);
-- Close to the line but younger: stay.
insert into public.kitchen_board_signals (order_id, at)
select pg_temp.id('order'), now() - x from (values
  (interval '13 days 23 hours'), (interval '1 day')) as v(x);

select pg_temp.save('young_before', (select count(*) from public.kitchen_board_signals
                                     where at >= now() - interval '14 days'));
select pg_temp.save('old_before', (select count(*) from public.kitchen_board_signals
                                   where at < now() - interval '14 days'));
select is(pg_temp.id('old_before')::int, 3, '2: three rows older than 14 days to clear');
create temp table t95_others (v text) on commit drop;
insert into t95_others values (pg_temp.others());

select is(public.kitchen_signals_purge(), 3, '2: purge deletes the three old rows and says 3');
select is((select count(*)::int from public.kitchen_board_signals where at < now() - interval '14 days'),
  0, '2: no row older than 14 days is left');
select is((select count(*) from public.kitchen_board_signals where at >= now() - interval '14 days'),
  pg_temp.id('young_before'), '2: rows younger than 14 days are all still there (13 days 23 h too)');
select is(public.kitchen_signals_purge(), 0, '2: with nothing old a call deletes 0 and does not fail');
select is(pg_temp.others(), (select v from t95_others), '2: no other table changed');

-- ---------------------------------------------------------------------------
-- 3. Batches
-- ---------------------------------------------------------------------------
insert into public.kitchen_board_signals (order_id, at)
select pg_temp.id('order'), now() - interval '20 days' - (g || ' minutes')::interval
from generate_series(1, 5) as g;
select is(public.kitchen_signals_purge(2), 2, '3: batch of 2 over 5 old rows: 2');
select is(public.kitchen_signals_purge(2), 2, '3: then 2');
select is(public.kitchen_signals_purge(2), 1, '3: then the last 1');
select is(public.kitchen_signals_purge(2), 0, '3: then 0');
select throws_ok('select public.kitchen_signals_purge(0)', 'P0001', 'invalid_batch', '3: a batch of 0 is refused');
select throws_ok('select public.kitchen_signals_purge(-5)', 'P0001', 'invalid_batch', '3: a negative batch is refused');
select throws_ok('select public.kitchen_signals_purge(null)', 'P0001', 'invalid_batch', '3: a null batch is refused');

-- ---------------------------------------------------------------------------
-- 4. Direct delete
-- ---------------------------------------------------------------------------
select throws_ok('delete from public.kitchen_board_signals', 'P0001', 'kitchen_board_signal_delete_forbidden',
  '4: delete of rows younger than 14 days is still refused for the owner');
select throws_ok(
  $q$delete from public.kitchen_board_signals where at >= now() - interval '13 days 23 hours'$q$,
  'P0001', 'kitchen_board_signal_delete_forbidden', '4: also a row of 13 days 23 h');
insert into public.kitchen_board_signals (order_id, at) values (pg_temp.id('order'), now() - interval '16 days');
select lives_ok($q$delete from public.kitchen_board_signals where at < now() - interval '14 days'$q$,
  '4: the owner may delete a row older than 14 days');
insert into public.kitchen_board_signals (order_id, at) values (pg_temp.id('order'), now() - interval '16 days');
select matches(pg_temp.as_user(pg_temp.manager(),
  $q$with d as (delete from public.kitchen_board_signals where at < now() - interval '14 days' returning 1) select count(*)::text from d$q$),
  '^ERROR 42501', '4: a manager cannot delete even an old row (42501)');
select matches(pg_temp.as_user(pg_temp.kitchen(),
  $q$with d as (delete from public.kitchen_board_signals returning 1) select count(*)::text from d$q$),
  '^ERROR 42501', '4: the kitchen cannot delete (42501)');
select matches(pg_temp.as_user(null,
  $q$with d as (delete from public.kitchen_board_signals returning 1) select count(*)::text from d$q$),
  '^ERROR 42501', '4: anon cannot delete (42501)');

-- ---------------------------------------------------------------------------
-- 5. Truncate and update, always refused (even with only an old row present)
-- ---------------------------------------------------------------------------
select throws_ok('truncate public.kitchen_board_signals', 'P0001', 'kitchen_board_signal_delete_forbidden',
  '5: truncate is refused');
select throws_ok($q$update public.kitchen_board_signals set at = at where at < now() - interval '14 days'$q$,
  'P0001', 'kitchen_board_signal_update_forbidden', '5: update of an old row is refused');

-- ---------------------------------------------------------------------------
-- 6. What did not change
-- ---------------------------------------------------------------------------
select is(
  (select string_agg(schemaname || '.' || tablename, ',' order by tablename)
   from pg_publication_tables where pubname = 'supabase_realtime'),
  'public.kitchen_board_signals', '6: Realtime still publishes kitchen_board_signals and nothing else');
select is(
  (select string_agg(c.relname || ':' || t.tgname, ',' order by c.relname, t.tgname)
   from pg_trigger t join pg_class c on c.oid = t.tgrelid
   join pg_proc p on p.oid = t.tgfoid
   where not t.tgisinternal and p.prosrc ilike '%kitchen_board_signals%'),
  'bills:bills_status_signal,'
  || 'order_items:order_items_kitchen_signal_insert,order_items:order_items_kitchen_signal_update,'
  || 'orders:orders_kitchen_signal_insert,orders:orders_kitchen_signal_update',
  '6: still five signal triggers (the purge adds no trigger function that names the table)');
select is(
  (select string_agg(t.tgname, ',' order by t.tgname) from pg_trigger t
   where t.tgrelid = 'public.kitchen_board_signals'::regclass and not t.tgisinternal),
  'kitchen_board_signals_reject_delete,kitchen_board_signals_reject_truncate,kitchen_board_signals_reject_update',
  '6: the table has exactly its three reject triggers');
select matches(
  (select pg_get_triggerdef(t.oid) from pg_trigger t
   where t.tgrelid = 'public.kitchen_board_signals'::regclass and t.tgname = 'kitchen_board_signals_reject_delete'),
  'FOR EACH ROW WHEN .*reject_change.*kitchen_board_signal_delete_forbidden',
  '6: the delete trigger is per row, has a WHEN, and still calls reject_change with the same message');
select pg_temp.save('sig_max', (select max(id) from public.kitchen_board_signals));
select is(pg_temp.as_user(pg_temp.waiter(), format('select public.staff_cancel_order(%s, %L)::text', pg_temp.id('order'), 'T95 reason')), '1',
  '6: staff_cancel_order works after a purge');
select cmp_ok((select count(*) from public.kitchen_board_signals where id > pg_temp.id('sig_max')),
  '>=', 1::bigint, '6: a new signal still arrives after a purge');

select * from finish();
rollback;
