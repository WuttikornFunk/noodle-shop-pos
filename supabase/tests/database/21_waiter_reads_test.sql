-- T7.1 (part 1): the waiter screen's reads, public.waiter_get_tables() and
-- public.waiter_get_table(p_table_id), and the 120-character limit on the
-- cancel reason of cancel_order_item / cancel_order. Run with: npm run test:db
-- Design: docs/design/waiter-ui.md section 6.
--
-- Written BEFORE the migration (red first). Covered:
--   1. both functions: signature, security definer, stable, search_path '',
--      owner postgres, execute for authenticated only (not anon / PUBLIC /
--      service_role)
--   2. who: waiter and manager may; kitchen, a user without staff row, an
--      inactive staff account and no auth.uid() -> staff_not_allowed
--   3. waiter_get_tables: the shape (every key), active tables + inactive ones
--      that still have an open bill, sorted by sort_order then id, bill null
--      for a table without an open bill (never ordered, paid, cancelled bill),
--      total = bill_total, dish counts are sums of quantity, orders counted by
--      kitchen_status (rounds with an active dish only)
--   4. waiter_get_table: the shape (every key), rounds in order with source
--      and kitchen_status, items with line_total from the price copies,
--      total = bill_total, table_not_found for an unknown / null id, bill
--      null after payment / cancelled bill, an inactive table still answers
--   5. after cancels (one dish after the kitchen started, one round while
--      pending): totals lower, cancelled = {reason, by_name, at,
--      after_cooking} as recorded, counts move
--   6. no forbidden key anywhere in either answer (recursive), no staff uuid,
--      no customer_label text
--   7. the reads change nothing (row counts of every table, rule 6ง)
--   8. reason length: 120 characters accepted, 121 refused with
--      invalid_reason (22023) by cancel_order_item and cancel_order, inside
--      and through staff_*, nothing changed; the longest reason the screen
--      can build (longest label + ": " + 100) fits; the database does not
--      trim
--
-- Money values are literals from SPEC.md 6 (never computed here):
--   ข้าวไก่ตุ๋น พิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว = 65 + 60 + 10 = 135 (SPEC 6.3)
--   ชาไทย = 25 (x2 = 50)
--   table A: round 1 = 135 + 50 = 185, round 2 = 25, bill 210
--            after cancelling the ชาไทย x2 of round 1: 160
--            after cancelling round 2: 135
begin;
select plan(148);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('71000000-0000-0000-0000-000000000001', 't71-waiter@test.local'),
  ('71000000-0000-0000-0000-000000000002', 't71-manager@test.local'),
  ('71000000-0000-0000-0000-000000000003', 't71-kitchen@test.local'),
  ('71000000-0000-0000-0000-000000000004', 't71-inactive@test.local'),
  ('71000000-0000-0000-0000-000000000005', 't71-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('71000000-0000-0000-0000-000000000001', 'waiter',  'T71 Waiter',   true),
  ('71000000-0000-0000-0000-000000000002', 'manager', 'T71 Manager',  true),
  ('71000000-0000-0000-0000-000000000003', 'kitchen', 'T71 Kitchen',  true),
  ('71000000-0000-0000-0000-000000000004', 'waiter',  'T71 Inactive', false);

-- Sort orders 970-979 are after the seeded tables (1-9). D and E share a
-- sort order (id decides); I has the lowest sort order but the highest id
-- of the first three, so sort_order is what puts it first.
insert into public.tables (name, kind, sort_order, is_active) values
  ('t71-A', 'dine_in',  971, true),    -- the main table: customer + waiter rounds
  ('t71-B', 'takeaway', 972, true),    -- takeaway, one round done, one pending
  ('t71-I', 'dine_in',  970, true),    -- will be switched off with an open bill
  ('t71-C', 'dine_in',  973, true),    -- never ordered
  ('t71-D', 'dine_in',  975, true),    -- same sort order as E, lower id
  ('t71-E', 'dine_in',  975, true),
  ('t71-P', 'dine_in',  976, true),    -- paid bill
  ('t71-X', 'dine_in',  977, true),    -- cancelled bill
  ('t71-L', 'dine_in',  978, true),    -- reason length checks
  ('t71-J', 'dine_in',  979, false);   -- inactive, no bill: not listed

create temp table t71_ids (k text primary key, v bigint not null) on commit drop;

create function pg_temp.item_id(p_item text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.menu_items where name = p_item;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: item % not found exactly once', p_item;
end $$;

create function pg_temp.variant_id(p_item text, p_variant text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select v2.id into strict v
  from public.menu_variants v2 join public.menu_items i on i.id = v2.item_id
  where i.name = p_item and v2.name = p_variant;
  return v;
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

create function pg_temp.table_id(p_name text) returns bigint
language sql as $$ select id from public.tables where name = p_name $$;

-- 135 (takeaway, note) + ชาไทย x2 50 = 185
create function pg_temp.lines_r1() returns jsonb
language sql as $$
  select jsonb_build_array(
    jsonb_build_object('item_id', pg_temp.item_id('ข้าวไก่ตุ๋น'),
      'variant_id', pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'),
      'options', jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', 1)),
      'quantity', 1, 'dining', 'takeaway', 'note', 'ไม่ใส่ผัก'),
    jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
      'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
      'options', '[]'::jsonb, 'quantity', 2))
$$;

-- ชาไทย x1 = 25, p_n separate lines
create function pg_temp.lines_tea(p_n int) returns jsonb
language sql as $$
  select jsonb_agg(jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
    'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'), 'options', '[]'::jsonb, 'quantity', 1))
  from generate_series(1, p_n)
$$;

create function pg_temp.waiter()   returns text language sql as $$ select '71000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '71000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '71000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '71000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '71000000-0000-0000-0000-000000000005' $$;

-- Runs p_sql as authenticated with auth.uid() = p_uid ('' = no uid); the
-- one text value, or 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_uid text, p_sql text) returns text
language plpgsql as $$
declare v_result text; v_state text; v_msg text;
begin
  begin
    perform set_config('request.jwt.claim.sub', p_uid, true);
    set local role authenticated;
    execute p_sql into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := format('ERROR %s %s', v_state, v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

-- A read as p_uid: the answer, or {"error": sqlstate, "reason": message}.
create function pg_temp.read(p_uid text, p_sql text) returns jsonb
language plpgsql as $$
declare v_text text;
begin
  v_text := pg_temp.as_user(p_uid, p_sql);
  if v_text like 'ERROR %' then
    return jsonb_build_object('error', split_part(v_text, ' ', 2),
                              'reason', substr(v_text, length(split_part(v_text, ' ', 2)) + 8));
  end if;
  return v_text::jsonb;
end $$;

create function pg_temp.tables_doc(p_uid text) returns jsonb
language sql as $$ select pg_temp.read(p_uid, 'select public.waiter_get_tables()::text') $$;
create function pg_temp.table_doc(p_uid text, p_table bigint) returns jsonb
language sql as $$
  select pg_temp.read(p_uid, format('select public.waiter_get_table(%s)::text',
                                    coalesce(p_table::text, 'null')))
$$;

-- One table's entry in waiter_get_tables (as the waiter).
create function pg_temp.entry(p_name text) returns jsonb
language sql as $$
  select e from jsonb_array_elements(pg_temp.tables_doc(pg_temp.waiter())->'tables') as e
  where e->>'name' = p_name
$$;

-- Every key of every object anywhere in the document, as a sorted array.
create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

create function pg_temp.forbidden_keys(p_doc jsonb) returns int
language sql as $$
  select count(*)::int from unnest(pg_temp.all_keys(p_doc)) k
  -- T7.4 (owner, 28 Nov 2026): waiter_get_table carries bill.payments, so
  -- 'payments' and its money keys (method, amount_due, cash_received,
  -- change_given, received_by_name) are allowed keys now. The exact key
  -- lists in part 6 still pin both answers.
  where k in ('created_by', 'created_by_name', 'cancelled_by', 'cancelled_by_name',
              'cancel_reason', 'actor_id', 'actor_name', 'user_id', 'payment_id',
              'received_by',
              'voided_by', 'void_reason', 'unit_price', 'price_detail', 'request_id', 'token')
$$;

create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t71_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t71_ids where k = p_key $$;

create function pg_temp.open_bill(p_table text) returns bigint
language sql as $$
  select b.id from public.bills b where b.table_id = pg_temp.table_id(p_table) and b.status = 'open'
$$;

-- A waiter's order on p_table; returns its order id.
create function pg_temp.staff_order(p_table text, p_lines jsonb) returns bigint
language sql as $$
  select pg_temp.as_user(pg_temp.waiter(),
    format('select order_id::text from public.staff_place_order(%s, %L::jsonb)',
           pg_temp.table_id(p_table), p_lines))::bigint
$$;

create function pg_temp.counts() returns text
language sql as $$
  select format('tables=%s bills=%s orders=%s items=%s opts=%s prices=%s events=%s payments=%s requests=%s signals=%s',
    (select count(*) from public.tables), (select count(*) from public.bills),
    (select count(*) from public.orders), (select count(*) from public.order_items),
    (select count(*) from public.order_item_options), (select count(*) from public.order_item_prices),
    (select count(*) from public.status_events), (select count(*) from public.payments),
    (select count(*) from public.customer_order_requests), (select count(*) from public.kitchen_board_signals))
$$;

-- Every dish of a bill, in one text (status and cancel columns), to prove
-- a refused cancel changed nothing.
create function pg_temp.dishes(p_bill bigint) returns text
language sql as $$
  select string_agg(format('%s:%s:%s:%s', i.id, i.status, coalesce(i.cancel_reason, '-'),
                           i.cancelled_after_cooking), ',' order by i.id)
  from public.order_items i join public.orders o on o.id = i.order_id
  where o.bill_id = p_bill
$$;

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
-- A round 1 (customer, by the QR link), A round 2 (waiter).
-- (a dine-in table gets its token when it is created, T5.1)
create temp table t71_tok on commit drop as
  select k.token from public.table_tokens k where k.table_id = pg_temp.table_id('t71-A');
select set_config('t71.token_a', (select token from t71_tok), true);
select set_config('t71.lines_r1', pg_temp.lines_r1()::text, true);
set local role anon;
select public.customer_place_order(current_setting('t71.token_a'), current_setting('t71.lines_r1')::jsonb,
                                   '71000000-0000-0000-0000-0000000000a1');
reset role;
select pg_temp.save('billA', pg_temp.open_bill('t71-A'));
select pg_temp.save('A1', (select min(o.id) from public.orders o where o.bill_id = pg_temp.id('billA')));
select pg_temp.save('A1rice', (select min(i.id) from public.order_items i where i.order_id = pg_temp.id('A1')));
select pg_temp.save('A1tea', (select max(i.id) from public.order_items i where i.order_id = pg_temp.id('A1')));
select pg_temp.save('A2', pg_temp.staff_order('t71-A', pg_temp.lines_tea(1)));
select pg_temp.save('A2tea', (select i.id from public.order_items i where i.order_id = pg_temp.id('A2')));
-- The kitchen starts round 1.
select public.set_kitchen_status(pg_temp.id('A1'), 'cooking', pg_temp.kitchen()::uuid);

-- B: round 1 done, round 2 pending; a customer label that must not leak.
select pg_temp.save('B1', pg_temp.staff_order('t71-B', pg_temp.lines_tea(1)));
select pg_temp.save('B2', pg_temp.staff_order('t71-B', pg_temp.lines_tea(1)));
select pg_temp.save('billB', pg_temp.open_bill('t71-B'));
select public.set_kitchen_status(pg_temp.id('B1'), 'done', pg_temp.kitchen()::uuid);
update public.bills set customer_label = 'T71 คุณลับ 0812345678' where id = pg_temp.id('billB');

-- I: an open bill, then the table is switched off.
select pg_temp.staff_order('t71-I', pg_temp.lines_tea(1));
select pg_temp.save('billI', pg_temp.open_bill('t71-I'));
update public.tables set is_active = false where name = 't71-I';

-- P: paid. X: bill cancelled by the manager.
select pg_temp.staff_order('t71-P', pg_temp.lines_tea(1));
select pg_temp.save('billP', pg_temp.open_bill('t71-P'));
select pg_temp.as_user(pg_temp.waiter(),
  format('select amount_due::text from public.staff_record_payment(%s, %L, 100, 25)', pg_temp.id('billP'), 'cash'));
select pg_temp.staff_order('t71-X', pg_temp.lines_tea(1));
select pg_temp.save('billX', pg_temp.open_bill('t71-X'));
select public.cancel_bill(pg_temp.id('billX'), 'T71 ปิดร้าน', pg_temp.manager()::uuid);

-- L: three dishes in one round (reason length checks in 8).
select pg_temp.save('L1', pg_temp.staff_order('t71-L', pg_temp.lines_tea(3)));
select pg_temp.save('billL', pg_temp.open_bill('t71-L'));
select pg_temp.save('L1a', (select min(i.id) from public.order_items i where i.order_id = pg_temp.id('L1')));
select pg_temp.save('L1b', (select min(i.id) from public.order_items i where i.order_id = pg_temp.id('L1') and i.id > pg_temp.id('L1a')));

-- ===========================================================================
-- 1. Grants and kind of function
-- ===========================================================================
select has_function('public', 'waiter_get_tables', array[]::text[], '1: waiter_get_tables() exists');
select has_function('public', 'waiter_get_table', array['bigint'], '1: waiter_get_table(bigint) exists');
select is(
  (select string_agg(format('%s(%s) -> %s secdef=%s volatile=%s config=%s owner=%s', p.proname,
            pg_get_function_arguments(p.oid), pg_get_function_result(p.oid), p.prosecdef::text,
            p.provolatile, p.proconfig, pg_get_userbyid(p.proowner)), ' | ' order by p.proname)
   from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname in ('waiter_get_tables', 'waiter_get_table')),
  'waiter_get_table(p_table_id bigint) -> jsonb secdef=true volatile=s config={"search_path=\"\""} owner=postgres'
  || ' | waiter_get_tables() -> jsonb secdef=true volatile=s config={"search_path=\"\""} owner=postgres',
  '1: both: one of each, jsonb, security definer, stable, search_path empty, owner postgres');
select is(
  (select string_agg(format('%s anon=%s authenticated=%s service_role=%s', f.sig,
            has_function_privilege('anon', f.sig, 'execute')::text,
            has_function_privilege('authenticated', f.sig, 'execute')::text,
            has_function_privilege('service_role', f.sig, 'execute')::text), ' | ' order by f.sig)
   from unnest(array['public.waiter_get_table(bigint)', 'public.waiter_get_tables()']) as f(sig)
   where to_regprocedure(f.sig) is not null),
  'public.waiter_get_table(bigint) anon=false authenticated=true service_role=false'
  || ' | public.waiter_get_tables() anon=false authenticated=true service_role=false',
  '1: execute for authenticated only (not anon, not service_role)');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.pronamespace = 'public'::regnamespace and p.proname in ('waiter_get_tables', 'waiter_get_table')
     and a.grantee = 0),
  0, '1: PUBLIC has no execute');
select is(
  (select count(*)::int from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname in ('waiter_get_tables', 'waiter_get_table')
     and p.proacl is not null),
  2, '1: both have an explicit ACL (the default PUBLIC execute was revoked)');
select throws_ok($$set local role anon; select public.waiter_get_tables()$$, '42501', null,
  '1: anon calling waiter_get_tables -> 42501');
reset role;
select throws_ok($$set local role anon; select public.waiter_get_table(1)$$, '42501', null,
  '1: anon calling waiter_get_table -> 42501');
reset role;

-- ===========================================================================
-- 2. Who may read
-- ===========================================================================
select is(jsonb_typeof(pg_temp.tables_doc(pg_temp.waiter())->'tables'), 'array', '2: waiter reads waiter_get_tables');
select is(jsonb_typeof(pg_temp.tables_doc(pg_temp.manager())->'tables'), 'array', '2: manager reads waiter_get_tables');
select is(jsonb_typeof(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-A'))->'bill'), 'object',
  '2: waiter reads waiter_get_table');
select is(jsonb_typeof(pg_temp.table_doc(pg_temp.manager(), pg_temp.table_id('t71-A'))->'bill'), 'object',
  '2: manager reads waiter_get_table');
select is(pg_temp.tables_doc(pg_temp.kitchen()), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: kitchen -> staff_not_allowed (tables)');
select is(pg_temp.table_doc(pg_temp.kitchen(), pg_temp.table_id('t71-A')), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: kitchen -> staff_not_allowed (table)');
select is(pg_temp.tables_doc(pg_temp.nostaff()), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: a user without a staff row -> staff_not_allowed (tables)');
select is(pg_temp.table_doc(pg_temp.nostaff(), pg_temp.table_id('t71-A')), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: a user without a staff row -> staff_not_allowed (table)');
select is(pg_temp.tables_doc(pg_temp.inactive()), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: an inactive waiter -> staff_not_allowed (tables)');
select is(pg_temp.table_doc(pg_temp.inactive(), pg_temp.table_id('t71-A')), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: an inactive waiter -> staff_not_allowed (table)');
select is(pg_temp.tables_doc(''), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: no auth.uid() -> staff_not_allowed (tables)');
select is(pg_temp.table_doc('', pg_temp.table_id('t71-A')), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: no auth.uid() -> staff_not_allowed (table)');
-- The role check comes first: a kitchen account learns nothing about ids.
select is(pg_temp.table_doc(pg_temp.kitchen(), -1)->>'reason', 'staff_not_allowed',
  '2: kitchen with an unknown table -> staff_not_allowed, not table_not_found');

-- ===========================================================================
-- 3. waiter_get_tables
-- ===========================================================================
create temp table t71_t on commit drop as select pg_temp.tables_doc(pg_temp.waiter()) as j;

select is(array(select jsonb_object_keys(j) order by 1), array['server_now', 'tables'],
  '3: top level has server_now and tables') from t71_t;
select is(abs(extract(epoch from (j->>'server_now')::timestamptz - now())) < 1, true,
  '3: server_now is the server''s now()') from t71_t;
select is(
  (select array_agg((e->>'table_id')::bigint order by ord) from t71_t, jsonb_array_elements(j->'tables') with ordinality as x(e, ord)),
  (select array_agg(t.id order by t.sort_order, t.id) from public.tables t
   where t.is_active or exists (select 1 from public.bills b where b.table_id = t.id and b.status = 'open')),
  '3: every active table, plus inactive ones with an open bill, sorted by sort_order then id');
select is(
  (select array_agg(e->>'name' order by ord) from t71_t, jsonb_array_elements(j->'tables') with ordinality as x(e, ord)
   where e->>'name' like 't71-%'),
  array['t71-I', 't71-A', 't71-B', 't71-C', 't71-D', 't71-E', 't71-P', 't71-X', 't71-L'],
  '3: the fixtures in order: I (970) first, D before E (same sort order, lower id), J (inactive, no bill) left out');
select is(
  (select count(*)::int from t71_t, jsonb_array_elements(j->'tables') e
   where array(select jsonb_object_keys(e) order by 1) <> array['bill', 'kind', 'name', 'table_id']),
  0, '3: every table entry has exactly bill, kind, name, table_id');
select is(
  (select count(*)::int from t71_t, jsonb_array_elements(j->'tables') e
   where e->'bill' <> 'null'::jsonb
     and array(select jsonb_object_keys(e->'bill') order by 1)
         <> array['active_dishes', 'bill_id', 'cancelled_dishes', 'customer_label', 'last_ordered_at', 'opened_at', 'orders', 'total']),
  0, '3: every bill has exactly active_dishes, bill_id, cancelled_dishes, customer_label, last_ordered_at, opened_at, orders, total');
select is(
  (select count(*)::int from t71_t, jsonb_array_elements(j->'tables') e
   where e->'bill' <> 'null'::jsonb
     and array(select jsonb_object_keys(e->'bill'->'orders') order by 1) <> array['cooking', 'done', 'pending']),
  0, '3: every orders count has exactly cooking, done, pending');
select is(
  (select count(*)::int from t71_t, jsonb_array_elements(j->'tables') e
   where e->'bill' <> 'null'::jsonb
     and (e->'bill'->>'total')::int <> public.bill_total((e->'bill'->>'bill_id')::bigint)),
  0, '3: every card total = bill_total of its bill');
select is(
  (select count(*)::int from t71_t, jsonb_array_elements(j->'tables') e
   where (e->'bill' = 'null'::jsonb)
         <> not exists (select 1 from public.bills b where b.table_id = (e->>'table_id')::bigint and b.status = 'open')),
  0, '3: bill is null exactly for the tables without an open bill');
select is(
  (select count(*)::int from t71_t, jsonb_array_elements(j->'tables') e
   where e->'bill' <> 'null'::jsonb
     and (e->'bill'->>'bill_id')::bigint
         <> (select b.id from public.bills b where b.table_id = (e->>'table_id')::bigint and b.status = 'open')),
  0, '3: bill_id is the table''s open bill');

select is(pg_temp.entry('t71-A')->'table_id', to_jsonb(pg_temp.table_id('t71-A')), '3: A table_id (a number)');
select is(pg_temp.entry('t71-A')->>'kind', 'dine_in', '3: A kind dine_in');
select is(pg_temp.entry('t71-B')->>'kind', 'takeaway', '3: B kind takeaway');
select is(pg_temp.entry('t71-A')->'bill'->'bill_id', to_jsonb(pg_temp.id('billA')), '3: A bill_id');
select is(pg_temp.entry('t71-A')->'bill'->'total', '210'::jsonb, '3: A total 210 (185 + 25)');
select is(pg_temp.entry('t71-A')->'bill'->'active_dishes', '4'::jsonb, '3: A active_dishes 4 (1 + 2 + 1, sum of quantity)');
select is(pg_temp.entry('t71-A')->'bill'->'cancelled_dishes', '0'::jsonb, '3: A cancelled_dishes 0');
select is(pg_temp.entry('t71-A')->'bill'->'orders', '{"pending": 1, "cooking": 1, "done": 0}'::jsonb,
  '3: A orders: 1 pending (round 2), 1 cooking (round 1)');
select is((pg_temp.entry('t71-A')->'bill'->>'opened_at')::timestamptz,
  (select b.opened_at from public.bills b where b.id = pg_temp.id('billA')), '3: A opened_at is the bill''s');
select is((pg_temp.entry('t71-A')->'bill'->>'last_ordered_at')::timestamptz,
  (select max(o.created_at) from public.orders o where o.bill_id = pg_temp.id('billA')), '3: A last_ordered_at = the newest order');
select is(pg_temp.entry('t71-B')->'bill'->'total', '50'::jsonb, '3: B total 50');
select is(pg_temp.entry('t71-B')->'bill'->'orders', '{"pending": 1, "cooking": 0, "done": 1}'::jsonb,
  '3: B orders: 1 pending, 1 done');
select is(pg_temp.entry('t71-B')->'bill'->'active_dishes', '2'::jsonb, '3: B active_dishes 2');
select is(pg_temp.entry('t71-I')->'bill'->'total', '25'::jsonb, '3: I (inactive, open bill) is listed with its bill');
select is(pg_temp.entry('t71-C')->'bill', 'null'::jsonb, '3: C (never ordered) bill null');
select is(pg_temp.entry('t71-P')->'bill', 'null'::jsonb, '3: P (paid) bill null');
select is(pg_temp.entry('t71-X')->'bill', 'null'::jsonb, '3: X (bill cancelled) bill null');
select is(pg_temp.entry('t71-L')->'bill'->'active_dishes', '3'::jsonb, '3: L active_dishes 3 (three lines of 1)');
select is(pg_temp.tables_doc(pg_temp.manager())->'tables', (select j->'tables' from t71_t),
  '3: the manager gets the same tables as the waiter');

-- ===========================================================================
-- 4. waiter_get_table
-- ===========================================================================
create temp table t71_a on commit drop as select pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-A')) as j;

select is(array(select jsonb_object_keys(j) order by 1), array['bill', 'server_now', 'table'],
  '4: top level has bill, server_now, table') from t71_a;
select is(abs(extract(epoch from (j->>'server_now')::timestamptz - now())) < 1, true, '4: server_now is now()') from t71_a;
select is(j->'table', jsonb_build_object('table_id', pg_temp.table_id('t71-A'), 'name', 't71-A', 'kind', 'dine_in'),
  '4: table = {table_id, name, kind}') from t71_a;
select is(array(select jsonb_object_keys(j->'bill') order by 1), array['bill_id', 'customer_label', 'opened_at', 'payments', 'rounds', 'total'],
  '4: bill has bill_id, customer_label, opened_at, payments, rounds, total') from t71_a;
select is(j->'bill'->'bill_id', to_jsonb(pg_temp.id('billA')), '4: bill_id') from t71_a;
select is((j->'bill'->>'opened_at')::timestamptz,
  (select b.opened_at from public.bills b where b.id = pg_temp.id('billA')), '4: opened_at is the bill''s') from t71_a;
select is(j->'bill'->'total', '210'::jsonb, '4: total 210') from t71_a;
select is((j->'bill'->>'total')::int, public.bill_total(pg_temp.id('billA')), '4: total = bill_total') from t71_a;
select is(jsonb_array_length(j->'bill'->'rounds'), 2, '4: two rounds') from t71_a;
select is(
  (select count(*)::int from jsonb_array_elements(j->'bill'->'rounds') r
   where array(select jsonb_object_keys(r) order by 1)
         <> array['items', 'kitchen_status', 'order_id', 'ordered_at', 'ordered_by_name', 'round', 'source']),
  0, '4: every round has exactly items, kitchen_status, order_id, ordered_at, ordered_by_name, round, source') from t71_a;
select is(
  (select count(*)::int from jsonb_array_elements(j->'bill'->'rounds') r, jsonb_array_elements(r->'items') i
   where array(select jsonb_object_keys(i) order by 1)
         <> array['cancelled', 'dining', 'item_name', 'line_total', 'note', 'options', 'order_item_id', 'quantity', 'variant_name']),
  0, '4: every item has exactly the 9 keys') from t71_a;

select is(j->'bill'->'rounds'->0->'round', '1'::jsonb, '4: round 1 first') from t71_a;
select is(j->'bill'->'rounds'->0->'order_id', to_jsonb(pg_temp.id('A1')), '4: round 1 order_id') from t71_a;
select is(j->'bill'->'rounds'->0->>'source', 'customer', '4: round 1 source customer') from t71_a;
select is(j->'bill'->'rounds'->0->>'kitchen_status', 'cooking', '4: round 1 kitchen_status cooking') from t71_a;
select is((j->'bill'->'rounds'->0->>'ordered_at')::timestamptz,
  (select o.created_at from public.orders o where o.id = pg_temp.id('A1')), '4: round 1 ordered_at = created_at') from t71_a;
select is(j->'bill'->'rounds'->1->'round', '2'::jsonb, '4: round 2 second') from t71_a;
select is(j->'bill'->'rounds'->1->'order_id', to_jsonb(pg_temp.id('A2')), '4: round 2 order_id') from t71_a;
select is(j->'bill'->'rounds'->1->>'source', 'staff', '4: round 2 source staff') from t71_a;
select is(j->'bill'->'rounds'->1->>'kitchen_status', 'pending', '4: round 2 kitchen_status pending') from t71_a;

select is(j->'bill'->'rounds'->0->'items'->0->'order_item_id', to_jsonb(pg_temp.id('A1rice')), '4: dish 1 order_item_id') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->>'item_name', 'ข้าวไก่ตุ๋น', '4: dish 1 name') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->>'variant_name', 'พิเศษ', '4: dish 1 variant') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->'options', '["ไก่ตุ๋นเพิ่ม × 2", "ไข่ดาว"]'::jsonb,
  '4: dish 1 options (× N when more than 1)') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->'quantity', '1'::jsonb, '4: dish 1 quantity 1') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->>'dining', 'takeaway', '4: dish 1 dining') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->>'note', 'ไม่ใส่ผัก', '4: dish 1 note') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->'line_total', '135'::jsonb, '4: dish 1 line_total 135') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->0->'cancelled', 'null'::jsonb, '4: dish 1 cancelled null') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->1->'order_item_id', to_jsonb(pg_temp.id('A1tea')), '4: dish 2 order_item_id') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->1->'options', '[]'::jsonb, '4: dish 2 options empty') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->1->'note', 'null'::jsonb, '4: dish 2 note JSON null') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->1->'quantity', '2'::jsonb, '4: dish 2 quantity 2') from t71_a;
select is(j->'bill'->'rounds'->0->'items'->1->'line_total', '50'::jsonb, '4: dish 2 line_total 50') from t71_a;
select is(j->'bill'->'rounds'->1->'items'->0->'line_total', '25'::jsonb, '4: round 2 dish line_total 25') from t71_a;

select is(pg_temp.table_doc(pg_temp.manager(), pg_temp.table_id('t71-A')) - 'server_now', (select j - 'server_now' from t71_a),
  '4: the manager gets the same answer');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-B'))->'table'->>'kind', 'takeaway', '4: B kind takeaway');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-B'))->'bill'->'rounds'->0->>'kitchen_status', 'done',
  '4: B round 1 done (a done round is still listed)');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-I'))->'bill'->'total', '25'::jsonb,
  '4: I (inactive table) still answers with its open bill');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-C')),
  jsonb_build_object('server_now', pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-C'))->'server_now',
                     'table', jsonb_build_object('table_id', pg_temp.table_id('t71-C'), 'name', 't71-C', 'kind', 'dine_in'),
                     'bill', null),
  '4: C (never ordered) -> table + bill null');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-P'))->'bill', 'null'::jsonb, '4: P (paid) -> bill null');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-X'))->'bill', 'null'::jsonb, '4: X (bill cancelled) -> bill null');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-J'))->'bill', 'null'::jsonb, '4: J (inactive, no bill) -> bill null');
select is(pg_temp.table_doc(pg_temp.waiter(), -1), '{"error": "P0001", "reason": "table_not_found"}'::jsonb,
  '4: unknown table id -> table_not_found (P0001)');
select is(pg_temp.table_doc(pg_temp.waiter(), null), '{"error": "P0001", "reason": "table_not_found"}'::jsonb,
  '4: null table id -> table_not_found (P0001)');

-- ===========================================================================
-- 5. After cancels
-- ===========================================================================
-- The waiter cancels the ชาไทย x2 of round 1 (the kitchen is cooking it).
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)',
                                           pg_temp.id('A1tea'), 'สั่งผิด: จะเอาเส้นเล็ก')),
  'ok', '5: the waiter cancels the ชาไทย x2 of round 1');
-- The manager cancels round 2 (still pending).
select is(
  pg_temp.as_user(pg_temp.manager(), format('select public.staff_cancel_order(%s, %L)::text',
                                            pg_temp.id('A2'), 'ลูกค้าเปลี่ยนใจ')),
  '1', '5: the manager cancels round 2 (1 dish)');

create temp table t71_c on commit drop as select pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-A')) as j;

select is(j->'bill'->'total', '135'::jsonb, '5: total 135 (210 - 50 - 25)') from t71_c;
select is((j->'bill'->>'total')::int, public.bill_total(pg_temp.id('billA')), '5: total = bill_total after the cancels') from t71_c;
select is(jsonb_array_length(j->'bill'->'rounds'), 2, '5: both rounds still listed') from t71_c;
select is(j->'bill'->'rounds'->0->'items'->1->'line_total', '50'::jsonb, '5: the cancelled dish keeps its line_total') from t71_c;
select is(array(select jsonb_object_keys(j->'bill'->'rounds'->0->'items'->1->'cancelled') order by 1),
  array['after_cooking', 'at', 'by_name', 'reason'], '5: cancelled has exactly after_cooking, at, by_name, reason') from t71_c;
select is(j->'bill'->'rounds'->0->'items'->1->'cancelled'->>'reason', 'สั่งผิด: จะเอาเส้นเล็ก', '5: reason as recorded') from t71_c;
select is(j->'bill'->'rounds'->0->'items'->1->'cancelled'->>'by_name', 'T71 Waiter', '5: by_name = the waiter') from t71_c;
select is((j->'bill'->'rounds'->0->'items'->1->'cancelled'->>'at')::timestamptz,
  (select i.cancelled_at from public.order_items i where i.id = pg_temp.id('A1tea')), '5: at = cancelled_at') from t71_c;
select is(j->'bill'->'rounds'->0->'items'->1->'cancelled'->'after_cooking', 'true'::jsonb,
  '5: after_cooking true (the kitchen was cooking, C2)') from t71_c;
select is(j->'bill'->'rounds'->0->'items'->0->'cancelled', 'null'::jsonb, '5: the rice is not cancelled') from t71_c;
select is(j->'bill'->'rounds'->1->'items'->0->'cancelled'->>'reason', 'ลูกค้าเปลี่ยนใจ', '5: round 2 reason') from t71_c;
select is(j->'bill'->'rounds'->1->'items'->0->'cancelled'->>'by_name', 'T71 Manager', '5: round 2 by_name = the manager') from t71_c;
select is(j->'bill'->'rounds'->1->'items'->0->'cancelled'->'after_cooking', 'false'::jsonb,
  '5: round 2 after_cooking false (pending)') from t71_c;
select is(pg_temp.entry('t71-A')->'bill'->'total', '135'::jsonb, '5: the card total is 135 too');
select is(pg_temp.entry('t71-A')->'bill'->'active_dishes', '1'::jsonb, '5: card active_dishes 1');
select is(pg_temp.entry('t71-A')->'bill'->'cancelled_dishes', '3'::jsonb, '5: card cancelled_dishes 3 (2 + 1, sum of quantity)');
select is(pg_temp.entry('t71-A')->'bill'->'orders', '{"pending": 0, "cooking": 1, "done": 0}'::jsonb,
  '5: orders are counted by kitchen_status; a round with no active dish is not counted');

-- ===========================================================================
-- 6. Nothing forbidden in either answer
-- ===========================================================================
select is(pg_temp.all_keys((select j from t71_c)),
  array['after_cooking', 'at', 'bill', 'bill_id', 'by_name', 'cancelled', 'customer_label', 'dining', 'item_name', 'items', 'kind',
        'kitchen_status', 'line_total', 'name', 'note', 'opened_at', 'options', 'order_id', 'order_item_id',
        'ordered_at', 'ordered_by_name', 'payments', 'quantity', 'reason', 'round', 'rounds', 'server_now', 'source', 'table', 'table_id',
        'total', 'variant_name'],
  '6: waiter_get_table: every key in the whole document is an allowed one');
select is(pg_temp.all_keys(pg_temp.tables_doc(pg_temp.waiter())),
  array['active_dishes', 'bill', 'bill_id', 'cancelled_dishes', 'cooking', 'customer_label', 'done', 'kind', 'last_ordered_at',
        'name', 'opened_at', 'orders', 'pending', 'server_now', 'table_id', 'tables', 'total'],
  '6: waiter_get_tables: every key in the whole document is an allowed one');
select is(pg_temp.forbidden_keys((select j from t71_c)), 0, '6: waiter_get_table: no forbidden key (recursive)');
select is(pg_temp.forbidden_keys(pg_temp.tables_doc(pg_temp.waiter())), 0, '6: waiter_get_tables: no forbidden key (recursive)');
select is(
  (select count(*)::int from jsonb_path_query((select j from t71_c), 'strict $.**') v
   where jsonb_typeof(v) = 'string'
     and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'),
  0, '6: waiter_get_table: no uuid anywhere');
select is(
  (select count(*)::int from jsonb_path_query(pg_temp.tables_doc(pg_temp.waiter()), 'strict $.**') v
   where jsonb_typeof(v) = 'string'
     and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'),
  0, '6: waiter_get_tables: no uuid anywhere');
select is(pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-B'))::text like '%คุณลับ%', true,
  '6: waiter_get_table: the takeaway t71-B''s customer_label is in the answer (T7.3 Q6ก)');
select is(pg_temp.tables_doc(pg_temp.waiter())::text like '%คุณลับ%', true,
  '6: waiter_get_tables: the takeaway t71-B''s customer_label is in the answer (T7.3 Q6ก)');
select is((select j::text from t71_c) like '%T71 Kitchen%', false, '6: the kitchen''s name (status_events actor) is not in it');
select is(
  (select count(*)::int from jsonb_path_query((select j from t71_c), 'strict $.**') v
   where jsonb_typeof(v) = 'number' and v::text !~ '^[0-9]+$'),
  0, '6: every number is a non-negative integer');

-- ===========================================================================
-- 7. The reads change nothing
-- ===========================================================================
create temp table t71_before on commit drop as select pg_temp.counts() as c, pg_temp.dishes(pg_temp.id('billA')) as d;
select pg_temp.tables_doc(pg_temp.waiter());
select pg_temp.tables_doc(pg_temp.manager());
select pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-A'));
select pg_temp.table_doc(pg_temp.waiter(), pg_temp.table_id('t71-C'));
select pg_temp.table_doc(pg_temp.waiter(), -1);
select pg_temp.tables_doc(pg_temp.kitchen());
select is(pg_temp.counts(), (select c from t71_before), '7: the reads changed no row count of any table (signals included)');
select is(pg_temp.dishes(pg_temp.id('billA')), (select d from t71_before), '7: the dishes of A are unchanged');

-- ===========================================================================
-- 8. Reason length: at most 120 characters
-- ===========================================================================
select is(char_length('ลูกค้าเปลี่ยนใจ: ' || repeat('ก', 100)), 117,
  '8: the longest reason the screen can build (longest label + ": " + 100) is 117 characters');
select is(char_length('ลูกค้าเปลี่ยนใจ: ' || repeat('ก', 100)) <= 120, true, '8: ... which is within 120');

create temp table t71_len on commit drop as select pg_temp.counts() as c, pg_temp.dishes(pg_temp.id('billL')) as d;

-- 121 characters: refused, inside and through staff_*.
select throws_ok(format('select public.cancel_order_item(%s, %L, %L::uuid)', pg_temp.id('L1a'), repeat('ก', 121), pg_temp.waiter()),
  '22023', 'invalid_reason', '8: cancel_order_item with 121 characters -> invalid_reason (22023)');
select throws_ok(format('select public.cancel_order(%s, %L, %L::uuid)', pg_temp.id('L1'), repeat('ก', 121), pg_temp.waiter()),
  '22023', 'invalid_reason', '8: cancel_order with 121 characters -> invalid_reason (22023)');
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)', pg_temp.id('L1a'), repeat('ก', 121))),
  'ERROR 22023 invalid_reason', '8: staff_cancel_order_item with 121 characters -> invalid_reason');
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select public.staff_cancel_order(%s, %L)::text', pg_temp.id('L1'), repeat('ก', 121))),
  'ERROR 22023 invalid_reason', '8: staff_cancel_order with 121 characters -> invalid_reason');
select is(
  pg_temp.as_user(pg_temp.manager(), format('select public.staff_cancel_order(%s, %L)::text', pg_temp.id('L1'), 'ลูกค้าเปลี่ยนใจ: ' || repeat('ก', 104))),
  'ERROR 22023 invalid_reason', '8: a label + ": " + 104 characters (121) -> invalid_reason (manager too)');
-- Spaces count: 121 characters with leading spaces is still too long.
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)', pg_temp.id('L1a'), '  ' || repeat('ก', 119))),
  'ERROR 22023 invalid_reason', '8: 2 spaces + 119 characters (121) -> invalid_reason (the database does not trim)');
-- The format check comes first, as for an empty reason: an unknown dish too.
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)', -1, repeat('ก', 121))),
  'ERROR 22023 invalid_reason', '8: an unknown dish with 121 characters -> invalid_reason (checked before the lookup)');
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select public.staff_cancel_order(%s, %L)::text', -1, repeat('ก', 121))),
  'ERROR 22023 invalid_reason', '8: an unknown order with 121 characters -> invalid_reason (checked before the lookup)');
select is(pg_temp.counts(), (select c from t71_len), '8: the refused cancels changed no row count');
select is(pg_temp.dishes(pg_temp.id('billL')), (select d from t71_len), '8: the dishes of L are unchanged');
-- Existing checks are unchanged: empty and whitespace-only.
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)', pg_temp.id('L1a'), '   ')),
  'ERROR 22023 invalid_reason', '8: whitespace only -> invalid_reason (unchanged)');
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, null)', pg_temp.id('L1a'))),
  'ERROR 22023 invalid_reason', '8: null -> invalid_reason (unchanged)');

-- 120 characters: accepted, stored as given (leading spaces kept).
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)', pg_temp.id('L1a'), '  ' || repeat('ก', 118))),
  'ok', '8: staff_cancel_order_item with 120 characters (2 spaces + 118) is accepted');
select is((select i.cancel_reason from public.order_items i where i.id = pg_temp.id('L1a')), '  ' || repeat('ก', 118),
  '8: ... and stored exactly as given, not trimmed');
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select ''ok'' from public.staff_cancel_order_item(%s, %L)', pg_temp.id('L1b'), 'ลูกค้าเปลี่ยนใจ: ' || repeat('ก', 100))),
  'ok', '8: the longest screen reason (117) is accepted');
select is(
  pg_temp.as_user(pg_temp.waiter(), format('select public.staff_cancel_order(%s, %L)::text', pg_temp.id('L1'), repeat('ข', 120))),
  '1', '8: staff_cancel_order with 120 characters is accepted (the one dish left)');
select is(
  (select string_agg(char_length(i.cancel_reason)::text, ',' order by i.id) from public.order_items i where i.order_id = pg_temp.id('L1')),
  '120,117,120', '8: the three reasons are stored with their full length');
select is(
  (select count(*)::int from public.status_events e
   where e.entity_type = 'order_item' and e.to_status = 'cancelled'
     and e.entity_id in (select i.id from public.order_items i where i.order_id = pg_temp.id('L1'))),
  3, '8: one status_events row per accepted cancel, none for the refused ones');
-- The internal functions accept 120 too.
select pg_temp.save('L2', pg_temp.staff_order('t71-L', pg_temp.lines_tea(2)));
select lives_ok(format('select public.cancel_order_item(%s, %L, %L::uuid)',
    (select min(i.id) from public.order_items i where i.order_id = pg_temp.id('L2')), repeat('ค', 120), pg_temp.waiter()),
  '8: cancel_order_item (internal) with 120 characters lives');
select is(public.cancel_order(pg_temp.id('L2'), repeat('ง', 120), pg_temp.waiter()::uuid), 1,
  '8: cancel_order (internal) with 120 characters cancels the dish left');

select * from finish();
rollback;
