-- T6.1: the kitchen screen's data.
--   public.kitchen_board_signals  Realtime signal table (owner's choice 1,
--                                 22 Nov 2026): id, order_id, at only
--   public.kitchen_get_board()    the board the screen draws
-- Run with: npm run test:db
--
-- Why a signal table: step 0 of T6.1 found that Postgres Changes sends the
-- whole row to a subscriber that does not pass `select`, so listening to
-- orders / order_items would send cancel_reason and staff names to the
-- kitchen's browser. The screen listens to this table instead and then
-- calls kitchen_get_board().
--
-- Covered:
--   1. signal table: exactly the columns id / order_id / at; RLS on; read
--      for kitchen, waiter, manager only; no write privilege for anon /
--      authenticated; delete / truncate / update rejected for everyone
--   2. publication supabase_realtime holds this table and nothing else
--      (no orders, order_items, money tables, status_events)
--   3. triggers make a signal when a customer orders, a waiter orders, a
--      dish is cancelled, the kitchen status changes; one row per order per
--      statement (cancel_order of 3 dishes = 1 row; one update of 2 orders
--      = 2 rows); no signal for a change of another column or to the same
--      value
--   4. kitchen_get_board: definer, stable, search_path '', execute for
--      authenticated only; anon cannot call it; waiter / no staff row /
--      inactive -> staff_not_allowed; kitchen and manager get the board
--   5. shape: top {orders, server_now}; order and item keys exactly as
--      agreed; options are the saved copies, "name × N" when N > 1
--   6. filter: pending and cooking only (done left out, T6.2); orders of a
--      cancelled bill left out (their kitchen status can no longer change,
--      bill_cancelled); a paid bill's pending order stays (still to cook)
--   7. order: oldest first
--   8. a cancelled dish stays in its order with cancelled = true
--   9. no forbidden key anywhere in the document (recursive), no staff name
--      and no cancel reason in its text, no price
--  10. calling it changes no data (rule 6ง) and takes no row locks
begin;
select plan(80);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('61616161-0000-0000-0000-000000000001', 't61-kitchen@test.local'),
  ('61616161-0000-0000-0000-000000000002', 't61-waiter@test.local'),
  ('61616161-0000-0000-0000-000000000003', 't61-manager@test.local'),
  ('61616161-0000-0000-0000-000000000004', 't61-nostaff@test.local'),
  ('61616161-0000-0000-0000-000000000005', 't61-inactive@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('61616161-0000-0000-0000-000000000001', 'kitchen', 'T61 Kitchen', true),
  ('61616161-0000-0000-0000-000000000002', 'waiter',  'T61 Waiter',  true),
  ('61616161-0000-0000-0000-000000000003', 'manager', 'T61 Manager', true),
  ('61616161-0000-0000-0000-000000000005', 'kitchen', 'T61 Inactive', false);

insert into public.tables (name, kind, sort_order) values
  ('t61-A', 'dine_in', 961),
  ('t61-B', 'dine_in', 962),
  ('t61-C', 'dine_in', 963),
  ('t61-D', 'dine_in', 964),
  ('t61-H', 'takeaway', 965);

create temp table t61_ids (k text primary key, v bigint not null) on commit drop;

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp)
-- ---------------------------------------------------------------------------
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t61_ids (k, v) values (p_key, p_value) returning v $$;

create function pg_temp.id(p_key text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select t.v into strict v from t61_ids t where t.k = p_key;
  return v;
exception when no_data_found then
  raise exception 'test: no saved id %', p_key;
end $$;

create function pg_temp.table_id(p_name text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.tables where name = p_name;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: table % not found exactly once', p_name;
end $$;

create function pg_temp.token(p_table text) returns text
language sql as $$ select k.token from public.table_tokens k where k.table_id = pg_temp.table_id(p_table) $$;

create function pg_temp.variant_line(p_item text, p_variant text, p_options jsonb, p_quantity int,
                                     p_dining text default null, p_note text default null)
returns jsonb
language plpgsql as $$
declare v_item bigint; v_variant bigint;
begin
  select i.id, v.id into strict v_item, v_variant
  from public.menu_variants v join public.menu_items i on i.id = v.item_id
  where i.name = p_item and v.name = p_variant;
  return jsonb_strip_nulls(jsonb_build_object(
    'item_id', v_item, 'variant_id', v_variant, 'options', p_options,
    'quantity', p_quantity, 'dining', p_dining, 'note', p_note));
exception when no_data_found or too_many_rows then
  raise exception 'test data: variant % / % not found exactly once', p_item, p_variant;
end $$;

create function pg_temp.opt(p_group text, p_option text, p_quantity int) returns jsonb
language plpgsql as $$
declare v bigint;
begin
  select o.id into strict v
  from public.options o join public.option_groups g on g.id = o.group_id
  where g.name = p_group and o.name = p_option;
  return jsonb_build_object('option_id', v, 'quantity', p_quantity);
exception when no_data_found or too_many_rows then
  raise exception 'test data: option % / % not found exactly once', p_group, p_option;
end $$;

-- Runs p_sql as the user p_sub (authenticated + JWT sub; p_sub null = anon)
-- and returns the first column of the first row as text, or
-- 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_sub text, p_sql text) returns text
language plpgsql as $$
declare
  v_result text;
  v_state  text;
  v_msg    text;
begin
  begin
    if p_sub is null then
      set local role anon;
    else
      perform set_config('request.jwt.claim.sub', p_sub, true);
      set local role authenticated;
    end if;
    execute p_sql into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := format('ERROR %s %s', v_state, v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

create function pg_temp.kitchen() returns text language sql as $$ select '61616161-0000-0000-0000-000000000001' $$;
create function pg_temp.waiter() returns text language sql as $$ select '61616161-0000-0000-0000-000000000002' $$;
create function pg_temp.manager() returns text language sql as $$ select '61616161-0000-0000-0000-000000000003' $$;
create function pg_temp.nostaff() returns text language sql as $$ select '61616161-0000-0000-0000-000000000004' $$;
create function pg_temp.inactive() returns text language sql as $$ select '61616161-0000-0000-0000-000000000005' $$;

-- The board as the kitchen account, as jsonb (raises if the call failed).
create function pg_temp.board() returns jsonb
language plpgsql as $$
declare v text := pg_temp.as_user(pg_temp.kitchen(), 'select public.kitchen_get_board()::text');
begin
  if v like 'ERROR %' then raise exception 'test: kitchen_get_board failed: %', v; end if;
  return v::jsonb;
end $$;

-- The board's entry for one order (null if not on the board).
create function pg_temp.board_order(p_order_id bigint) returns jsonb
language sql as $$
  select e from jsonb_array_elements(pg_temp.board() -> 'orders') e
  where (e ->> 'order_id')::bigint = p_order_id
$$;

-- Signals of an order.
create function pg_temp.signals(p_order_id bigint) returns int
language sql as $$ select count(*)::int from public.kitchen_board_signals where order_id = p_order_id $$;

-- Every key of every object anywhere in the document, sorted.
create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

create function pg_temp.counts() returns text
language sql as $$
  select format('bills=%s orders=%s items=%s opts=%s prices=%s events=%s payments=%s signals=%s',
    (select count(*) from public.bills), (select count(*) from public.orders),
    (select count(*) from public.order_items), (select count(*) from public.order_item_options),
    (select count(*) from public.order_item_prices), (select count(*) from public.status_events),
    (select count(*) from public.payments), (select count(*) from public.kitchen_board_signals))
$$;

-- ---------------------------------------------------------------------------
-- 1. The signal table
-- ---------------------------------------------------------------------------
select has_table('public', 'kitchen_board_signals', '1: table kitchen_board_signals exists');
select columns_are('public', 'kitchen_board_signals', array['id', 'order_id', 'at'],
  '1: only the columns id, order_id, at');
select col_type_is('public', 'kitchen_board_signals', 'order_id', 'bigint', '1: order_id is bigint');
select col_not_null('public', 'kitchen_board_signals', 'order_id', '1: order_id not null');
select col_type_is('public', 'kitchen_board_signals', 'at', 'timestamp with time zone', '1: at is timestamptz');
select col_not_null('public', 'kitchen_board_signals', 'at', '1: at not null');
select fk_ok('public', 'kitchen_board_signals', 'order_id', 'public', 'orders', 'id',
  '1: order_id references orders (id)');
select is(
  (select confdeltype::text from pg_constraint
   where conrelid = 'public.kitchen_board_signals'::regclass and contype = 'f'),
  'r', '1: the foreign key is ON DELETE RESTRICT');
select is((select relrowsecurity from pg_class where oid = 'public.kitchen_board_signals'::regclass),
  true, '1: RLS is enabled');
select is(
  (select string_agg(privilege_type, ',' order by privilege_type)
   from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'kitchen_board_signals' and grantee = 'authenticated'),
  'SELECT', '1: authenticated has SELECT only (no write privilege, rule 6ค)');
select is(
  (select count(*)::int from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'kitchen_board_signals' and grantee = 'anon'),
  0, '1: anon has no privilege at all');

-- ---------------------------------------------------------------------------
-- 3. Triggers (before 1's read checks, so there are rows to read)
-- ---------------------------------------------------------------------------

-- 3a. A customer order on t61-A: ข้าวไก่ตุ๋น ธรรมดา + ไก่ตุ๋นเพิ่ม × 2 +
--     ไข่ดาว, note; and ชาไทย × 2 takeaway.
select is(
  pg_temp.as_user(null, format(
    $q$select (public.customer_place_order(%L, %L::jsonb, gen_random_uuid()) ->> 'order_id')$q$,
    pg_temp.token('t61-A'),
    jsonb_build_array(
      pg_temp.variant_line('ข้าวไก่ตุ๋น', 'ธรรมดา',
        jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2), pg_temp.opt('ไข่', 'ไข่ดาว', 1)),
        1, null, 'ไม่ใส่ผัก'),
      pg_temp.variant_line('ชาไทย', 'ราคาเดียว', '[]', 2, 'takeaway')))) ~ '^[0-9]+$',
  true, '3: customer_place_order succeeds (t61-A)');
select pg_temp.save('A', (select o.id from public.orders o join public.bills b on b.id = o.bill_id
                          where b.table_id = pg_temp.table_id('t61-A')));
select cmp_ok(pg_temp.signals(pg_temp.id('A')), '>=', 1, '3: a customer order makes a signal for its order');

-- 3b. A waiter order on t61-B (3 dishes of กะเพรา หมูสับ in 3 lines).
select is(
  pg_temp.as_user(pg_temp.waiter(), format(
    $q$select order_id::text from public.staff_place_order(%s, %L::jsonb)$q$,
    pg_temp.table_id('t61-B'),
    jsonb_build_array(
      pg_temp.variant_line('กะเพรา', 'หมูสับ', '[]', 1),
      pg_temp.variant_line('กะเพรา', 'ตับ', '[]', 1),
      pg_temp.variant_line('ชาไทย', 'ราคาเดียว', '[]', 1)))) ~ '^[0-9]+$',
  true, '3: staff_place_order succeeds (t61-B)');
select pg_temp.save('B', (select o.id from public.orders o join public.bills b on b.id = o.bill_id
                          where b.table_id = pg_temp.table_id('t61-B')));
select cmp_ok(pg_temp.signals(pg_temp.id('B')), '>=', 1, '3: a staff order makes a signal for its order');
select is(
  (select count(*)::int from public.kitchen_board_signals s
   where s.order_id not in (select o.id from public.orders o)),
  0, '3: every signal names an existing order');

-- 3c. Cancel one dish of A.
select pg_temp.save('A_sig_before_cancel', pg_temp.signals(pg_temp.id('A')));
select is(
  pg_temp.as_user(pg_temp.waiter(), format(
    $q$select public.staff_cancel_order_item(%s, 'T61 secret reason')::text$q$,
    (select min(i.id) from public.order_items i where i.order_id = pg_temp.id('A')))) not like 'ERROR %',
  true, '3: staff_cancel_order_item succeeds');
select is(pg_temp.signals(pg_temp.id('A')) - pg_temp.id('A_sig_before_cancel')::int, 1,
  '3: cancelling a dish makes exactly one signal for its order');

-- 3d. cancel_order of B: one UPDATE of 3 dishes = ONE signal.
select pg_temp.save('B_sig_before_cancel', pg_temp.signals(pg_temp.id('B')));
select is(
  pg_temp.as_user(pg_temp.waiter(), format(
    $q$select public.staff_cancel_order(%s, 'T61 secret reason')::text$q$, pg_temp.id('B'))),
  '3', '3: staff_cancel_order cancels the 3 dishes of B');
select is(pg_temp.signals(pg_temp.id('B')) - pg_temp.id('B_sig_before_cancel')::int, 1,
  '3: one statement over 3 dishes of one order = one signal (statement trigger)');

-- 3e. Kitchen status pending -> cooking by the kitchen.
select pg_temp.save('A_sig_before_status', pg_temp.signals(pg_temp.id('A')));
select is(
  pg_temp.as_user(pg_temp.kitchen(), format(
    $q$select public.kitchen_set_status(%s, 'pending', 'cooking')::text$q$, pg_temp.id('A'))) not like 'ERROR %',
  true, '3: kitchen_set_status pending -> cooking (kitchen) succeeds (T4.4: was staff_set_kitchen_status)');
select is(pg_temp.signals(pg_temp.id('A')) - pg_temp.id('A_sig_before_status')::int, 1,
  '3: a kitchen status change makes exactly one signal');

-- 3f. Two orders in one statement (as postgres, owner): one row per order.
--     A is cooking (3e), B pending. orders_guard (T3.10) allows
--     cooking -> pending and pending -> cooking directly.
select pg_temp.save('max_before_two', (select coalesce(max(id), 0) from public.kitchen_board_signals));
update public.orders
   set kitchen_status = case kitchen_status when 'cooking' then 'pending' else 'cooking' end
 where id in (pg_temp.id('A'), pg_temp.id('B'));
select is(
  array(select order_id from public.kitchen_board_signals where id > pg_temp.id('max_before_two') order by order_id),
  array[pg_temp.id('A'), pg_temp.id('B')],
  '3: one update of two orders = two signals, one per order');
update public.orders set kitchen_status = 'pending' where id = pg_temp.id('B');

-- 3g. Dishes: a statement over several dishes where only one changes status
--     -> one signal; a statement that changes no status -> none. (orders
--     cannot be "updated to the same value": orders_guard rejects it.)
select pg_temp.save('max_before_noop', (select max(id) from public.kitchen_board_signals));
update public.order_items set status = status where order_id in (pg_temp.id('A'), pg_temp.id('B'));
select is((select count(*)::int from public.kitchen_board_signals where id > pg_temp.id('max_before_noop')), 0,
  '3: no signal when no dish status changed (status = status over 5 dishes)');

-- 3h. Signals come from triggers on orders / order_items, and (T7.5) on
--     bills when a bill's status changes.
select is(
  (select string_agg(c.relname || ':' || t.tgname, ',' order by c.relname, t.tgname)
   from pg_trigger t join pg_class c on c.oid = t.tgrelid
   join pg_proc p on p.oid = t.tgfoid
   where not t.tgisinternal and p.prosrc ilike '%kitchen_board_signals%'),
  'bills:bills_status_signal,'
  || 'order_items:order_items_kitchen_signal_insert,order_items:order_items_kitchen_signal_update,'
  || 'orders:orders_kitchen_signal_insert,orders:orders_kitchen_signal_update',
  '3: five signal triggers, on orders, order_items and bills (T7.5)');
select is(
  (select bool_and((t.tgtype & 1) = 0) from pg_trigger t join pg_proc p on p.oid = t.tgfoid
   where not t.tgisinternal and p.prosrc ilike '%insert into public.kitchen_board_signals%'),
  true, '3: the signal triggers are FOR EACH STATEMENT');
select is(
  (select count(*)::int from pg_proc p
   where p.prosrc ilike '%insert into public.kitchen_board_signals%'
     and (p.prosrc ~* '(order_item_prices|payments|for update|for share|for no key|lock table)')),
  0, '3: the trigger functions do not touch money tables and take no explicit locks');

-- 1 (reads and writes on the signal table, now that it has rows)
select cmp_ok(pg_temp.as_user(pg_temp.kitchen(), 'select count(*) from public.kitchen_board_signals')::int,
  '>', 0, '1: kitchen reads the signals');
select cmp_ok(pg_temp.as_user(pg_temp.waiter(), 'select count(*) from public.kitchen_board_signals')::int,
  '>', 0, '1: waiter reads the signals (T6.3)');
select cmp_ok(pg_temp.as_user(pg_temp.manager(), 'select count(*) from public.kitchen_board_signals')::int,
  '>', 0, '1: manager reads the signals');
select is(pg_temp.as_user(pg_temp.nostaff(), 'select count(*) from public.kitchen_board_signals'), '0',
  '1: a logged-in user without a staff row reads 0 rows');
select is(pg_temp.as_user(pg_temp.inactive(), 'select count(*) from public.kitchen_board_signals'), '0',
  '1: an inactive account reads 0 rows');
select matches(pg_temp.as_user(null, 'select count(*) from public.kitchen_board_signals'), '^ERROR 42501',
  '1: anon cannot read (42501)');
select pg_temp.save('total_before_writes', (select count(*) from public.kitchen_board_signals));
select matches(pg_temp.as_user(pg_temp.kitchen(),
  format('insert into public.kitchen_board_signals (order_id) values (%s) returning 1', pg_temp.id('A'))),
  '^ERROR 42501', '1: the kitchen cannot insert a signal (42501)');
select matches(pg_temp.as_user(pg_temp.manager(),
  'with d as (delete from public.kitchen_board_signals returning 1) select count(*) from d'),
  '^ERROR 42501', '1: a manager cannot delete signals (42501)');
select throws_ok('delete from public.kitchen_board_signals', 'P0001', 'kitchen_board_signal_delete_forbidden',
  '1: delete is rejected even for the database owner');
select throws_ok('truncate public.kitchen_board_signals', 'P0001', 'kitchen_board_signal_delete_forbidden',
  '1: truncate is rejected even for the database owner');
select throws_ok('update public.kitchen_board_signals set at = at', 'P0001', 'kitchen_board_signal_update_forbidden',
  '1: update is rejected even for the database owner (append only)');
select is((select count(*)::int from public.kitchen_board_signals), pg_temp.id('total_before_writes')::int,
  '1: no write attempt changed the signals (rule 6ง)');

-- ---------------------------------------------------------------------------
-- 2. Publication
-- ---------------------------------------------------------------------------
select is(
  (select string_agg(schemaname || '.' || tablename, ',' order by tablename)
   from pg_publication_tables where pubname = 'supabase_realtime'),
  'public.kitchen_board_signals',
  '2: supabase_realtime publishes kitchen_board_signals and nothing else');

-- ---------------------------------------------------------------------------
-- 4. kitchen_get_board: definition and who may call it
-- ---------------------------------------------------------------------------
select has_function('public', 'kitchen_get_board', array[]::text[], '4: kitchen_get_board() exists');
select function_returns('public', 'kitchen_get_board', array[]::text[], 'jsonb', '4: returns jsonb');
select is((select prosecdef from pg_proc where oid = 'public.kitchen_get_board()'::regprocedure), true,
  '4: security definer');
select is((select provolatile::text from pg_proc where oid = 'public.kitchen_get_board()'::regprocedure), 's',
  '4: stable');
select is((select proconfig from pg_proc where oid = 'public.kitchen_get_board()'::regprocedure),
  array['search_path=""'], '4: search_path is empty');
select is(has_function_privilege('anon', 'public.kitchen_get_board()', 'execute'), false,
  '4: anon has no execute');
select is(has_function_privilege('authenticated', 'public.kitchen_get_board()', 'execute'), true,
  '4: authenticated has execute');
select is(
  (select bool_or(a.grantee = 0) from pg_proc p, aclexplode(p.proacl) a
   where p.oid = 'public.kitchen_get_board()'::regprocedure),
  false, '4: PUBLIC has no execute');
select matches(pg_temp.as_user(null, 'select public.kitchen_get_board()::text'), '^ERROR 42501',
  '4: anon calling it gets 42501');
select is(pg_temp.as_user(pg_temp.waiter(), 'select public.kitchen_get_board()::text'),
  'ERROR P0001 staff_not_allowed', '4: waiter gets staff_not_allowed');
select is(pg_temp.as_user(pg_temp.nostaff(), 'select public.kitchen_get_board()::text'),
  'ERROR P0001 staff_not_allowed', '4: no staff row gets staff_not_allowed');
select is(pg_temp.as_user(pg_temp.inactive(), 'select public.kitchen_get_board()::text'),
  'ERROR P0001 staff_not_allowed', '4: inactive account gets staff_not_allowed');
select is(pg_temp.as_user(pg_temp.manager(), 'select jsonb_typeof(public.kitchen_get_board() -> ''orders'')'),
  'array', '4: manager gets the board');

-- ---------------------------------------------------------------------------
-- More fixtures for 5-8
--   A, B: ordered "now" (the transaction's time), A before B by id
--   C: t61-C, pending, ordered 30 min ago   -> on the board, first
--      (orders.created_at is a copy that never changes, orders_guard; the
--      insert may set it, so C is inserted directly by the owner)
--   D: t61-D, done                           -> not on the board
--   X: t61-E, bill cancelled by the manager  -> not on the board
--   P: t61-H (takeaway table) cooking, bill PAID -> on the board, last
-- ---------------------------------------------------------------------------
insert into public.tables (name, kind, sort_order) values ('t61-E', 'dine_in', 966);

create function pg_temp.direct_order(p_key text, p_table text, p_age interval) returns bigint
language plpgsql as $$
declare v_bill bigint; v_order bigint;
begin
  insert into public.bills (table_id, status) values (pg_temp.table_id(p_table), 'open') returning id into v_bill;
  insert into public.orders (bill_id, source, created_at)
    values (v_bill, 'customer', now() - p_age) returning id into v_order;
  insert into public.order_items (order_id, item_name, variant_name, quantity)
    values (v_order, 'ผัดซีอิ๊ว', 'หมูสับ', 1);
  return pg_temp.save(p_key, v_order);
end $$;

create function pg_temp.staff_order(p_key text, p_table text) returns bigint
language plpgsql as $$
declare v text;
begin
  v := pg_temp.as_user(pg_temp.waiter(), format(
    $q$select order_id::text from public.staff_place_order(%s, %L::jsonb)$q$,
    pg_temp.table_id(p_table), jsonb_build_array(pg_temp.variant_line('ผัดซีอิ๊ว', 'หมูสับ', '[]', 1))));
  if v !~ '^[0-9]+$' then raise exception 'test: staff_place_order on % failed: %', p_table, v; end if;
  return pg_temp.save(p_key, v::bigint);
end $$;

select pg_temp.direct_order('C', 't61-C', interval '30 minutes');

select pg_temp.staff_order('D', 't61-D');
select is(pg_temp.as_user(pg_temp.kitchen(), format(
  $q$select public.kitchen_set_status(%s, 'pending', 'done')::text$q$, pg_temp.id('D'))) not like 'ERROR %',
  true, 'fixture: D marked done by the kitchen');

select pg_temp.staff_order('X', 't61-E');
select is(pg_temp.as_user(pg_temp.manager(), format(
  $q$select public.manager_cancel_bill(%s, 'T61 secret reason')::text$q$,
  (select bill_id from public.orders where id = pg_temp.id('X')))) not like 'ERROR %',
  true, 'fixture: X''s bill cancelled by the manager');

select pg_temp.staff_order('P', 't61-H');
select is(pg_temp.as_user(pg_temp.kitchen(), format(
  $q$select public.kitchen_set_status(%s, 'pending', 'cooking')::text$q$, pg_temp.id('P'))) not like 'ERROR %',
  true, 'fixture: P cooking');
select is(pg_temp.as_user(pg_temp.waiter(), format(
  $q$select public.staff_record_payment(%1$s, 'transfer', null, public.staff_bill_total(%1$s))::text$q$,
  (select bill_id from public.orders where id = pg_temp.id('P')))) not like 'ERROR %',
  true, 'fixture: P''s bill paid by transfer');
select is((select b.status from public.bills b join public.orders o on o.bill_id = b.id where o.id = pg_temp.id('P')),
  'paid', 'fixture: P''s bill is paid');

-- ---------------------------------------------------------------------------
-- 5. Shape
-- ---------------------------------------------------------------------------
create temp table t61_board on commit drop as select pg_temp.board() as j;

select is(array(select jsonb_object_keys(j) order by 1), array['orders', 'server_now'],
  '5: top level has exactly orders and server_now') from t61_board;
select ok((j ->> 'server_now')::timestamptz is not null, '5: server_now is a timestamp') from t61_board;
select is(array(select jsonb_object_keys(pg_temp.board_order(pg_temp.id('A'))) order by 1),
  array['customer_label', 'items', 'kitchen_status', 'order_id', 'ordered_at', 'table_kind', 'table_name'],
  '5: an order has exactly the 7 agreed keys');
select is(array(select jsonb_object_keys(pg_temp.board_order(pg_temp.id('A')) -> 'items' -> 0) order by 1),
  array['cancelled', 'dining', 'item_name', 'note', 'options', 'quantity', 'variant_name'],
  '5: an item has exactly the 7 agreed keys');
select is(pg_temp.board_order(pg_temp.id('A')) - 'items' - 'ordered_at',
  jsonb_build_object('order_id', pg_temp.id('A'), 'table_name', 't61-A', 'table_kind', 'dine_in',
                     'customer_label', null, 'kitchen_status', 'pending'),
  '5: order A: id, table name and kind, status');
select is(pg_temp.board_order(pg_temp.id('A')) -> 'items',
  jsonb_build_array(
    jsonb_build_object('item_name', 'ข้าวไก่ตุ๋น', 'variant_name', 'ธรรมดา',
      'options', jsonb_build_array('ไก่ตุ๋นเพิ่ม × 2', 'ไข่ดาว'), 'quantity', 1, 'dining', 'dine_in',
      'note', 'ไม่ใส่ผัก', 'cancelled', true),
    jsonb_build_object('item_name', 'ชาไทย', 'variant_name', 'ราคาเดียว',
      'options', '[]'::jsonb, 'quantity', 2, 'dining', 'takeaway', 'note', null, 'cancelled', false)),
  '5+8: A items in order, saved option copies with "× 2", note, takeaway, the cancelled dish stays');
select is((pg_temp.board_order(pg_temp.id('P')) ->> 'table_kind'), 'takeaway', '5: table_kind takeaway');

-- ---------------------------------------------------------------------------
-- 6. Filter, 7. Order
-- ---------------------------------------------------------------------------
select is(pg_temp.board_order(pg_temp.id('D')), null, '6: a done order is not on the board');
select is(pg_temp.board_order(pg_temp.id('X')), null, '6: an order of a cancelled bill is not on the board');
select is(pg_temp.board_order(pg_temp.id('P')) ->> 'kitchen_status', 'cooking',
  '6: a cooking order of a paid bill is on the board');
select is(
  (select count(*)::int from jsonb_array_elements(pg_temp.board() -> 'orders') e
   where e ->> 'kitchen_status' not in ('pending', 'cooking')),
  0, '6: only pending and cooking orders');
select is(
  array(select (e ->> 'order_id')::bigint
        from jsonb_array_elements(pg_temp.board() -> 'orders') with ordinality as x(e, n)
        where (e ->> 'order_id')::bigint in (pg_temp.id('A'), pg_temp.id('B'), pg_temp.id('C'), pg_temp.id('P'))
        order by n),
  array[pg_temp.id('C'), pg_temp.id('A'), pg_temp.id('B'), pg_temp.id('P')],
  '7: oldest first (C 30 min ago; then A, B, P at the same time, by id)');
select is(
  (select bool_and(a <= b) from (
     select (e ->> 'ordered_at')::timestamptz as a,
            lead((e ->> 'ordered_at')::timestamptz) over (order by n) as b
     from jsonb_array_elements(pg_temp.board() -> 'orders') with ordinality as x(e, n)) s
   where b is not null),
  true, '7: the whole board is in ordered_at order');
select is(
  (select bool_and((i ->> 'cancelled')::boolean) from jsonb_array_elements(pg_temp.board_order(pg_temp.id('B')) -> 'items') i),
  true, '8: an order with every dish cancelled stays, every dish cancelled = true');

-- ---------------------------------------------------------------------------
-- 9. Nothing forbidden
-- ---------------------------------------------------------------------------
select ok(
  pg_temp.all_keys((select j from t61_board)) <@ array[
    'orders', 'server_now', 'order_id', 'table_name', 'table_kind', 'customer_label', 'ordered_at', 'kitchen_status', 'items',
    'item_name', 'variant_name', 'options', 'quantity', 'dining', 'note', 'cancelled'],
  '9: every key anywhere in the document is one of the 16 allowed keys');
select is(
  (select count(*)::int from unnest(pg_temp.all_keys((select j from t61_board))) k
   where k ~* '(price|total|baht|payment|paid|cash|reason|cancelled_by|created_by|_name$)'
     and k not in ('table_name', 'item_name', 'variant_name')),
  0, '9: no price / payment / reason / staff key (recursive check)');
select is(
  (select j::text ~ '(T61 Kitchen|T61 Waiter|T61 Manager|T61 secret reason|เด็กเสิร์ฟ|บาท)' from t61_board),
  false, '9: no staff name, no cancel reason, no "บาท" in the text');
select is(
  (select count(*)::int
   from t61_board, jsonb_path_query(j, 'strict $.**') as v,
        lateral jsonb_each(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as e
   where jsonb_typeof(e.value) = 'number' and e.key not in ('order_id', 'quantity')),
  0, '9: the only numbers anywhere are order_id and quantity (no price can hide under another key)');

-- ---------------------------------------------------------------------------
-- 10. No data change, no lock
-- ---------------------------------------------------------------------------
select pg_temp.save('counts_hash', hashtext(pg_temp.counts()));
select is(pg_temp.as_user(pg_temp.kitchen(), 'select jsonb_typeof(public.kitchen_get_board())'), 'object',
  '10: kitchen call succeeds');
select is(pg_temp.as_user(pg_temp.manager(), 'select jsonb_typeof(public.kitchen_get_board())'), 'object',
  '10: manager call succeeds');
select is(hashtext(pg_temp.counts())::bigint, pg_temp.id('counts_hash'),
  '10: row counts of every order / money / signal table unchanged (rule 6ง)');
select is(
  (select prosrc ~* '(insert |update |delete |for update|for share|for no key|lock table|perform )'
   from pg_proc where oid = 'public.kitchen_get_board()'::regprocedure),
  false, '10: the function body has no write and no row lock');

select * from finish();
rollback;
