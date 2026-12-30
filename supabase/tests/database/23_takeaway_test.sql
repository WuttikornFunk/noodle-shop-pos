-- T7.3 (part 1): takeaway customers by name or queue number (RED).
-- public.waiter_open_takeaway picks a free takeaway slot, opens its bill with
-- the customer's name and places the first order in one transaction;
-- waiter_place_order refuses a takeaway slot without an open bill; the
-- waiter and kitchen reads return the name for takeaway slots only.
-- Database only, no screen (part 2). Design: docs/design/waiter-ui.md
-- section 10.7, docs/design/kitchen-ui.md "ชื่อลูกค้าห่อกลับ (T7.3)".
-- Decided by the project owner (27 Nov 2026: Q1ก Q2ก Q3ก Q4ก Q4bก Q5ก Q6ก Q7ก).
-- Run with: npm run test:db
--
-- Contract under test:
--   public.staff_takeaway_requests(request_id uuid pk (also in
--     staff_order_requests, no foreign key), bill_id -> bills unique, created_at), every column not null, RLS on,
--     no policies, nothing granted, no delete / truncate, not in Realtime.
--   public.waiter_open_takeaway(p_customer_label text, p_lines jsonb,
--                               p_request_id uuid) returns jsonb
--     security definer, volatile, search_path = '', owner postgres, execute
--     for authenticated only. In this order:
--     1. my_role() waiter / manager, else P0001 staff_not_allowed
--     2. 22023 invalid_request_id (null id); 22023 invalid_lines (not an
--        array, empty, more than customer_order_limits().max_lines);
--        22023 invalid_customer_label: after trimming spaces at both ends,
--        null / empty / more than 20 characters / any control character
--        (new line, tab, ...) anywhere. The trimmed name is saved.
--     3. every takeaway table row locked FOR UPDATE in id order, then the
--        request id under that lock: same caller + opened by this function
--        -> the saved order, replayed = true, nothing written; anything else
--        -> P0001 invalid_request_id
--     4. the first active takeaway slot by sort_order, id without an open
--        bill; none -> P0001 takeaway_full
--     5. place_order(slot, lines, auth.uid()) unchanged, the name on the new
--        bill, the request rows, all in one transaction; errors as
--        waiter_place_order (22023 / P0001 pass, 22003 -> total_over_max,
--        any other -> XX000 order_failed, no internal text)
--     6. answer {order_id, replayed, table_id, table_name, customer_label,
--        items: [{item_name, variant_name, quantity, line_total}],
--        order_total} from the saved copies; no bill_id, no uuid
--   waiter_place_order on a takeaway table with no open bill -> P0001
--   takeaway_needs_label (Q4ก); nothing else of it changes.
--   waiter_get_tables / waiter_get_table: bill.customer_label = the bill's
--   name for a takeaway table, null for a dine-in table.
--   kitchen_get_board / kitchen_get_done: order.customer_label, the same rule.
--   Customers never get the name, and cannot use a takeaway slot even with
--   a token; authenticated still cannot select bills.customer_label (T4.4).
--
-- The seeded takeaway slots (ห่อกลับ 1-3) and any other takeaway table are
-- switched off inside this transaction, so the slots below are the only
-- ones the function can choose. Rejections are checked on the DATA (rule
-- 6ง): row counts before / after.
--
-- Calls go through pg_temp.call(), which sets auth.uid() and role
-- authenticated for the call only and turns an error into
-- {"error": SQLSTATE, "reason": message}, so each case fails on its own
-- while the function does not exist. Everything that names
-- staff_takeaway_requests is dynamic SQL for the same reason.
--
-- Money values are literals from SPEC.md 6 (ฉบับยืนยันแล้ว 14 พ.ย. 2026,
-- prices of 15 พ.ย. 2026), never computed here:
--   กะเพรา ตับ + พิเศษ = 70 (SPEC 6.7), ชาไทย (ราคาเดียว) = 25 (SPEC 6.5).
--
-- This file is expected to FAIL until the T7.3 migration.
begin;
select plan(121);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('73000000-0000-0000-0000-000000000001', 't73-waiter@test.local'),
  ('73000000-0000-0000-0000-000000000002', 't73-manager@test.local'),
  ('73000000-0000-0000-0000-000000000003', 't73-kitchen@test.local'),
  ('73000000-0000-0000-0000-000000000004', 't73-inactive@test.local'),
  ('73000000-0000-0000-0000-000000000005', 't73-nostaff@test.local'),
  ('73000000-0000-0000-0000-000000000006', 't73-waiter2@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('73000000-0000-0000-0000-000000000001', 'waiter',  'T73 Waiter',   true),
  ('73000000-0000-0000-0000-000000000002', 'manager', 'T73 Manager',  true),
  ('73000000-0000-0000-0000-000000000003', 'kitchen', 'T73 Kitchen',  true),
  ('73000000-0000-0000-0000-000000000004', 'waiter',  'T73 Inactive', false),
  ('73000000-0000-0000-0000-000000000006', 'waiter',  'T73 Waiter 2', true);

-- Only these takeaway slots are on. Expected order of choice:
-- S2 (991), then S1 (992, lower id), then S3 (992); Soff (990) is off.
update public.tables set is_active = false where kind = 'takeaway';
insert into public.tables (name, kind, sort_order, is_active) values
  ('t73-S1',   'takeaway', 992, true),
  ('t73-S2',   'takeaway', 991, true),
  ('t73-S3',   'takeaway', 992, true),
  ('t73-Soff', 'takeaway', 990, false),
  ('t73-D',    'dine_in',  993, true);   -- a dine-in table (labels stay hidden)

-- A dish that is switched off.
insert into public.menu_items (category_id, name, is_available)
select c.id, 't73-หมด', false from public.menu_categories c where c.name = 'เครื่องดื่ม';

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp). Look-ups raise when the name is not found exactly once.
-- ---------------------------------------------------------------------------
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

create function pg_temp.option_id(p_group text, p_option text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select o.id into strict v
  from public.options o join public.option_groups g on g.id = o.group_id
  where g.name = p_group and o.name = p_option;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: option % / % not found exactly once', p_group, p_option;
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

create function pg_temp.line(p_item text, p_variant text, p_options jsonb, p_quantity jsonb)
returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity)
$$;

-- กะเพรา ตับ พิเศษ × 1 (70) + ชาไทย × 2 (50) = 120.
create function pg_temp.std_lines() returns jsonb
language sql as $$
  select jsonb_build_array(
    pg_temp.line('กะเพรา', 'ตับ',
                 jsonb_build_array(jsonb_build_object('option_id', pg_temp.option_id('พิเศษ', 'พิเศษ'),
                                                      'quantity', 1)), '1'),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '2'))
$$;

-- ชาไทย × 1 = 25.
create function pg_temp.tea() returns jsonb
language sql as $$ select jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')) $$;

create function pg_temp.teas(p_n int) returns jsonb
language sql as $$
  select coalesce(jsonb_agg(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')), '[]'::jsonb)
  from generate_series(1, p_n)
$$;

create function pg_temp.waiter()   returns text language sql as $$ select '73000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '73000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '73000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '73000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '73000000-0000-0000-0000-000000000005' $$;
create function pg_temp.waiter2()  returns text language sql as $$ select '73000000-0000-0000-0000-000000000006' $$;

-- Runs "select <p_expr>" as authenticated with auth.uid() = p_uid ('' = no
-- uid) and returns the jsonb result, or {"error", "reason"}.
create function pg_temp.call(p_uid text, p_expr text) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
  v_state  text;
  v_msg    text;
begin
  begin
    perform set_config('request.jwt.claim.sub', p_uid, true);
    set local role authenticated;
    execute 'select (' || p_expr || ')::jsonb' into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := jsonb_build_object('error', v_state, 'reason', v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

-- The same as anon (customers).
create function pg_temp.anon_call(p_expr text) returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
  v_state  text;
  v_msg    text;
begin
  begin
    set local role anon;
    execute 'select (' || p_expr || ')::jsonb' into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := jsonb_build_object('error', v_state, 'reason', v_msg);
  end;
  return v_result;
end $$;

create function pg_temp.wopen(p_uid text, p_label text, p_lines jsonb, p_request_id uuid) returns jsonb
language sql as $$
  select pg_temp.call(p_uid, format('public.waiter_open_takeaway(%L::text, %L::jsonb, %L::uuid)',
                                    p_label, p_lines, p_request_id))
$$;

create function pg_temp.wplace(p_uid text, p_table bigint, p_lines jsonb, p_request_id uuid) returns jsonb
language sql as $$
  select pg_temp.call(p_uid, format('public.waiter_place_order(%L::bigint, %L::jsonb, %L::uuid)',
                                    p_table, p_lines, p_request_id))
$$;

create function pg_temp.n(p_table text) returns text
language plpgsql as $$
declare v text;
begin
  execute format('select count(*)::text from public.%I', p_table) into v;
  return v;
exception when undefined_table then
  return 'missing';
end $$;

-- Row counts of every table an order touches, the request tables, the
-- kitchen signals, and the bills that carry a name (as jsonb text).
create function pg_temp.counts() returns text
language sql as $$
  select jsonb_build_object(
    'bills', pg_temp.n('bills'),
    'labelled', (select count(*)::text from public.bills where customer_label is not null),
    'orders', pg_temp.n('orders'), 'order_items', pg_temp.n('order_items'),
    'order_item_options', pg_temp.n('order_item_options'), 'order_item_prices', pg_temp.n('order_item_prices'),
    'status_events', pg_temp.n('status_events'), 'payments', pg_temp.n('payments'),
    'customer_order_requests', pg_temp.n('customer_order_requests'),
    'staff_order_requests', pg_temp.n('staff_order_requests'),
    'staff_takeaway_requests', pg_temp.n('staff_takeaway_requests'),
    'kitchen_board_signals', pg_temp.n('kitchen_board_signals'))::text
$$;

-- How much each count grew since p_before (a counts() value).
create function pg_temp.grew(p_before text, p_keys text[]) returns jsonb
language sql as $$
  select jsonb_object_agg(k, case when (pg_temp.counts()::jsonb ->> k) ~ '^[0-9]+$'
                                    and (p_before::jsonb ->> k) ~ '^[0-9]+$'
                               then to_jsonb((pg_temp.counts()::jsonb ->> k)::int - (p_before::jsonb ->> k)::int)
                               else to_jsonb('missing'::text) end)
  from unnest(p_keys) k
$$;

-- The staff request row of a request id (without request_id, created_at).
create function pg_temp.request_check(p_request_id uuid) returns jsonb
language sql as $$
  select to_jsonb(q) from (select table_id, order_id, staff_user_id
                           from public.staff_order_requests where request_id = p_request_id) q
$$;

-- The open bill of a table (null when none).
create function pg_temp.open_bill(p_table text) returns bigint
language sql as $$
  select b.id from public.bills b where b.table_id = pg_temp.table_id(p_table) and b.status = 'open'
$$;

create function pg_temp.bills_of(p_table text) returns int
language sql as $$ select count(*)::int from public.bills where table_id = pg_temp.table_id(p_table) $$;

-- Frees a slot: its open bill is cancelled (as the owner).
create function pg_temp.free(p_table text) returns void
language sql as $$
  update public.bills set status = 'cancelled', closed_at = now()
  where table_id = pg_temp.table_id(p_table) and status = 'open'
$$;

create function pg_temp.oid_of(p_result jsonb) returns bigint
language sql as $$ select (p_result ->> 'order_id')::bigint $$;

-- The bill of an order.
create function pg_temp.bill_of(p_order_id bigint) returns bigint
language sql as $$ select o.bill_id from public.orders o where o.id = p_order_id $$;

-- The takeaway request row of a request id, as jsonb (without created_at).
create function pg_temp.takeaway_row(p_request_id uuid) returns jsonb
language plpgsql as $$
declare v jsonb;
begin
  execute 'select to_jsonb(q) from (select request_id, bill_id
                                    from public.staff_takeaway_requests where request_id = $1) q'
    into v using p_request_id;
  return v;
exception when undefined_table then
  return '"missing"'::jsonb;
end $$;

create function pg_temp.err(p_state text, p_reason text) returns jsonb
language sql as $$ select jsonb_build_object('error', p_state, 'reason', p_reason) $$;

-- The expected answer of std_lines without order_id.
create function pg_temp.std_result(p_replayed boolean, p_table text, p_label text) returns jsonb
language sql as $$
  select jsonb_build_object(
    'replayed', p_replayed,
    'table_id', pg_temp.table_id(p_table),
    'table_name', p_table,
    'customer_label', p_label,
    'items', jsonb_build_array(
      jsonb_build_object('item_name', 'กะเพรา', 'variant_name', 'ตับ',
                         'quantity', 1, 'line_total', 70),
      jsonb_build_object('item_name', 'ชาไทย', 'variant_name', 'ราคาเดียว',
                         'quantity', 2, 'line_total', 50)),
    'order_total', 120)
$$;

insert into public.menu_variants (item_id, name, price) values
  (pg_temp.item_id('t73-หมด'), 'ราคาเดียว', 30);

-- ===========================================================================
-- 1. Shape and rights
-- ===========================================================================
select ok(to_regprocedure('public.waiter_open_takeaway(text, jsonb, uuid)') is not null,
  '1: public.waiter_open_takeaway(text, jsonb, uuid) exists');
select is(
  (select pg_get_function_result(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.waiter_open_takeaway(text, jsonb, uuid)')),
  'jsonb', '1: waiter_open_takeaway returns jsonb');
select is(
  (select pg_get_function_identity_arguments(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.waiter_open_takeaway(text, jsonb, uuid)')),
  'p_customer_label text, p_lines jsonb, p_request_id uuid', '1: argument names');
select ok(
  coalesce((select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
            from pg_proc p
            where p.oid = to_regprocedure('public.waiter_open_takeaway(text, jsonb, uuid)')), false),
  '1: waiter_open_takeaway is security definer, volatile, search_path empty');
select is(
  (select p.proowner::regrole::text from pg_proc p
   where p.oid = to_regprocedure('public.waiter_open_takeaway(text, jsonb, uuid)')),
  'postgres', '1: waiter_open_takeaway is owned by postgres');
select is(
  (select array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text)
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_open_takeaway(text, jsonb, uuid)')
     and a.privilege_type = 'EXECUTE'
     and a.grantee <> p.proowner),
  array['authenticated'],
  '1: waiter_open_takeaway: execute granted to authenticated only (not anon, PUBLIC or service_role)');

select ok(to_regclass('public.staff_takeaway_requests') is not null,
  '1: table public.staff_takeaway_requests exists');
select is(
  (select array_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) order by a.attnum)
   from pg_attribute a
   where a.attrelid = to_regclass('public.staff_takeaway_requests')
     and a.attnum > 0 and not a.attisdropped),
  array['request_id uuid', 'bill_id bigint', 'created_at timestamp with time zone'],
  '1: staff_takeaway_requests columns: request_id, bill_id, created_at');
select is(
  (select array_agg(a.attname::text order by a.attnum)
   from pg_attribute a
   where a.attrelid = to_regclass('public.staff_takeaway_requests')
     and a.attnum > 0 and not a.attisdropped and a.attnotnull),
  array['request_id', 'bill_id', 'created_at'],
  '1: every column of staff_takeaway_requests is not null');
select is(
  (select array_agg(pg_get_constraintdef(c.oid) order by pg_get_constraintdef(c.oid))
   from pg_constraint c
   where c.conrelid = to_regclass('public.staff_takeaway_requests') and c.contype in ('p', 'u', 'f')),
  array['FOREIGN KEY (bill_id) REFERENCES bills(id) ON DELETE RESTRICT',
        'PRIMARY KEY (request_id)',
        'UNIQUE (bill_id)'],
  '1: staff_takeaway_requests: request_id pk (no foreign key: truncate of staff_order_requests keeps its own guard), bill_id unique -> bills');
select ok(
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.staff_takeaway_requests')), false),
  '1: staff_takeaway_requests: row level security is on');
select is(
  (select count(*)::int from pg_policy p where p.polrelid = to_regclass('public.staff_takeaway_requests')),
  0, '1: staff_takeaway_requests: no policies');
select ok(
  coalesce((select c.relacl is not null
                   and not exists (select 1 from aclexplode(c.relacl) a
                                   where a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
            from pg_class c where c.oid = to_regclass('public.staff_takeaway_requests')), false),
  '1: staff_takeaway_requests: explicit ACL, nothing for anon, authenticated or PUBLIC');
select is(
  (select count(*)::int from pg_publication_tables
   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'staff_takeaway_requests'),
  0, '1: staff_takeaway_requests is not in the Realtime publication');
select ok(
  not has_column_privilege('authenticated', 'public.bills', 'customer_label', 'select')
  and not has_column_privilege('anon', 'public.bills', 'customer_label', 'select'),
  '1: T4.4 unchanged: neither authenticated nor anon may select bills.customer_label');

-- ===========================================================================
-- 2. Who may call it (checked before anything else)
-- ===========================================================================
select set_config('t73.counts', pg_temp.counts(), true);
select is(pg_temp.wopen(pg_temp.kitchen(), 'คุณเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000001'),
  pg_temp.err('P0001', 'staff_not_allowed'), '2: kitchen -> staff_not_allowed');
select is(pg_temp.wopen(pg_temp.nostaff(), 'คุณเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000001'),
  pg_temp.err('P0001', 'staff_not_allowed'), '2: a user without a staff row -> staff_not_allowed');
select is(pg_temp.wopen(pg_temp.inactive(), 'คุณเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000001'),
  pg_temp.err('P0001', 'staff_not_allowed'), '2: an inactive waiter -> staff_not_allowed');
select is(pg_temp.wopen('', 'คุณเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000001'),
  pg_temp.err('P0001', 'staff_not_allowed'), '2: no auth.uid() -> staff_not_allowed');
select is(pg_temp.wopen(pg_temp.kitchen(), null, '"x"'::jsonb, null),
  pg_temp.err('P0001', 'staff_not_allowed'),
  '2: kitchen with every argument wrong -> still staff_not_allowed (checked first)');
select is(pg_temp.anon_call(format('public.waiter_open_takeaway(%L, %L::jsonb, %L::uuid)',
                                   'คุณเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000001')) ->> 'error',
  '42501', '2: anon cannot call waiter_open_takeaway (42501)');
select is(pg_temp.counts(), current_setting('t73.counts'), '2: the refused calls wrote nothing');

-- ===========================================================================
-- 3. The request and the name (Q2ก)
-- ===========================================================================
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณเอ', pg_temp.tea(), null),
  pg_temp.err('22023', 'invalid_request_id'), '3: null request id -> 22023 invalid_request_id');
select is(pg_temp.wopen(pg_temp.waiter(), null, '"x"'::jsonb, null),
  pg_temp.err('22023', 'invalid_request_id'), '3: the request id is checked before the lines and the name');
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณเอ', '{"a": 1}'::jsonb, '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_lines'), '3: lines not an array -> 22023 invalid_lines');
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณเอ', '[]'::jsonb, '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_lines'), '3: empty lines -> 22023 invalid_lines');
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณเอ',
                        pg_temp.teas((select l.max_lines from public.customer_order_limits() l) + 1),
                        '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_lines'), '3: one line more than customer_order_limits().max_lines -> invalid_lines');
select is(pg_temp.wopen(pg_temp.waiter(), null, '[]'::jsonb, '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_lines'), '3: the lines are checked before the name');
select is(pg_temp.wopen(pg_temp.waiter(), null, pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: null name -> 22023 invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), '', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: empty name -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), '     ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: spaces only -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), repeat('ก', 21), pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: 21 characters -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), ' ' || repeat('ก', 21) || ' ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: 21 characters inside spaces -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), E'คุณ\nเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: a new line inside -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), E'คุณเอ\n', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: a new line at the end (not trimmed) -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), E'คุณเอ\r', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: a carriage return -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), E'\tคุณเอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: a tab -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณ' || chr(1) || 'เอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: a control character (U+0001) -> invalid_customer_label');
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณ' || chr(127) || 'เอ', pg_temp.tea(), '73a00000-0000-0000-0000-000000000002'),
  pg_temp.err('22023', 'invalid_customer_label'), '3: DEL (U+007F) -> invalid_customer_label');
select is(pg_temp.counts(), current_setting('t73.counts'), '3: the refused requests wrote nothing');
select is(pg_temp.request_check('73a00000-0000-0000-0000-000000000002'), null,
  '3: a refused request id is not saved');

-- ===========================================================================
-- 4. A successful opening (waiter, "  คุณเอ  " trimmed, S2 first)
-- ===========================================================================
select set_config('t73.counts', pg_temp.counts(), true);
select set_config('t73.r1',
  pg_temp.wopen(pg_temp.waiter(), '  คุณเอ  ', pg_temp.std_lines(), '73a00000-0000-0000-0000-0000000000a1')::text, true);
select is(current_setting('t73.r1')::jsonb - 'order_id', pg_temp.std_result(false, 't73-S2', 'คุณเอ'),
  '4: answer: slot t73-S2 (lowest sort_order), name trimmed to คุณเอ, items 70 + 50, order_total 120, replayed false');
select is(
  (select array_agg(k order by k) from jsonb_object_keys(current_setting('t73.r1')::jsonb) k),
  array['customer_label', 'items', 'order_id', 'order_total', 'replayed', 'table_id', 'table_name'],
  '4: the answer has exactly customer_label, items, order_id, order_total, replayed, table_id, table_name');
select ok(current_setting('t73.r1') !~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  '4: no uuid anywhere in the answer');
select is(
  (select jsonb_build_object('label', b.customer_label, 'status', b.status, 'table', b.table_id,
                             'source', o.source, 'created_by', o.created_by, 'created_by_name', o.created_by_name,
                             'kitchen_status', o.kitchen_status)
   from public.orders o join public.bills b on b.id = o.bill_id
   where o.id = pg_temp.oid_of(current_setting('t73.r1')::jsonb)),
  jsonb_build_object('label', 'คุณเอ', 'status', 'open', 'table', pg_temp.table_id('t73-S2'),
                     'source', 'staff', 'created_by', pg_temp.waiter(), 'created_by_name', 'T73 Waiter',
                     'kitchen_status', 'pending'),
  '4: an open bill on S2 named คุณเอ (trimmed), a pending staff order by the waiter');
select is(pg_temp.grew(current_setting('t73.counts'),
                      array['bills', 'labelled', 'orders', 'order_items', 'order_item_prices', 'payments',
                            'customer_order_requests', 'staff_order_requests', 'staff_takeaway_requests']),
  '{"bills": 1, "labelled": 1, "orders": 1, "order_items": 2, "order_item_prices": 2, "payments": 0,
    "customer_order_requests": 0, "staff_order_requests": 1, "staff_takeaway_requests": 1}'::jsonb,
  '4: exactly one new bill (named), one order with 2 dishes and 2 prices, one request + one takeaway request; no payment, no customer request');
select ok(coalesce((pg_temp.grew(current_setting('t73.counts'), array['kitchen_board_signals']) ->> 'kitchen_board_signals') ~ '^[1-9]', false),
  '4: the kitchen got a signal (straight to the kitchen)');
select is(
  (select count(*)::int from public.status_events e
   where e.entity_type = 'bill' and e.entity_id = pg_temp.open_bill('t73-S2') and e.to_status = 'open'
     and e.actor_id = pg_temp.waiter()::uuid and e.actor_name = 'T73 Waiter'),
  1, '4: C3: opening the bill is logged once, by the waiter');
select is(pg_temp.request_check('73a00000-0000-0000-0000-0000000000a1'),
  jsonb_build_object('table_id', pg_temp.table_id('t73-S2'),
                     'order_id', pg_temp.oid_of(current_setting('t73.r1')::jsonb),
                     'staff_user_id', pg_temp.waiter()),
  '4: the staff request row links the id, slot S2, the order and the waiter');
select is(pg_temp.takeaway_row('73a00000-0000-0000-0000-0000000000a1'),
  jsonb_build_object('request_id', '73a00000-0000-0000-0000-0000000000a1',
                     'bill_id', pg_temp.open_bill('t73-S2')),
  '4: the takeaway request row links the id and the new bill');

-- ===========================================================================
-- 5. Choosing slots; full; never two customers in one bill
-- ===========================================================================
select set_config('t73.r2',
  pg_temp.wopen(pg_temp.waiter2(), 'คิว 12', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000a2')::text, true);
select is(current_setting('t73.r2')::jsonb ->> 'table_name', 't73-S1',
  '5: the second customer gets t73-S1 (same sort_order as S3, lower id)');
select set_config('t73.r3',
  pg_temp.wopen(pg_temp.manager(), repeat('ข', 20), pg_temp.tea(), '73a00000-0000-0000-0000-0000000000a3')::text, true);
select is(current_setting('t73.r3')::jsonb - 'order_id' - 'items' - 'order_total',
  jsonb_build_object('replayed', false, 'table_id', pg_temp.table_id('t73-S3'), 'table_name', 't73-S3',
                     'customer_label', repeat('ข', 20)),
  '5: the third (a manager, a 20-character name: accepted) gets t73-S3');
select is(pg_temp.bills_of('t73-Soff'), 0, '5: the switched-off slot is never chosen');
select is(
  (select count(distinct o.bill_id)::int from public.orders o
   where o.id in (pg_temp.oid_of(current_setting('t73.r1')::jsonb),
                  pg_temp.oid_of(current_setting('t73.r2')::jsonb),
                  pg_temp.oid_of(current_setting('t73.r3')::jsonb))),
  3, '5: three customers, three bills');
select is(
  (select array_agg(b.customer_label order by b.table_id) from public.bills b
   where b.status = 'open' and b.table_id in (pg_temp.table_id('t73-S1'), pg_temp.table_id('t73-S2'), pg_temp.table_id('t73-S3'))),
  array['คิว 12', 'คุณเอ', repeat('ข', 20)],
  '5: each bill carries its own name (S1 คิว 12, S2 คุณเอ, S3 the 20-character name)');

select set_config('t73.counts', pg_temp.counts(), true);
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณดี', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000a4'),
  pg_temp.err('P0001', 'takeaway_full'), '5: every active slot has an open bill -> P0001 takeaway_full (Q4bก)');
select is(pg_temp.wopen(pg_temp.waiter(), '', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000a4'),
  pg_temp.err('22023', 'invalid_customer_label'), '5: when full, a bad name is still reported as a bad name');
select is(pg_temp.counts(), current_setting('t73.counts'), '5: takeaway_full wrote nothing');
select is(
  (select count(*)::int from public.orders o where o.bill_id = pg_temp.open_bill('t73-S2')),
  1, '5: S2''s bill still has only คุณเอ''s order (nothing was added to another customer''s bill)');

-- A slot whose open bill has no name (opened before T7.3) is not free either.
select pg_temp.free('t73-S1');
select pg_temp.free('t73-S2');
select public.place_order(pg_temp.table_id('t73-S2'), pg_temp.tea(), pg_temp.waiter()::uuid);
select set_config('t73.r5',
  pg_temp.wopen(pg_temp.waiter(), 'คุณอี', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000a5')::text, true);
select is(current_setting('t73.r5')::jsonb ->> 'table_name', 't73-S1',
  '5: S2 (lower sort_order) has an open bill without a name, so the free S1 is chosen');
select is(
  (select count(*)::int from public.orders o where o.bill_id = pg_temp.open_bill('t73-S2')),
  1, '5: the unnamed S2 bill got nothing added');
select is((select customer_label from public.bills where id = pg_temp.open_bill('t73-S2')), null,
  '5: and its name was not touched');

-- ===========================================================================
-- 6. Replay (same request id), under the slot lock
-- ===========================================================================
select set_config('t73.counts', pg_temp.counts(), true);
select set_config('t73.rr',
  pg_temp.wopen(pg_temp.waiter(), 'อื่น', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000a1')::text, true);
select is(current_setting('t73.rr')::jsonb - 'order_id', pg_temp.std_result(true, 't73-S2', 'คุณเอ'),
  '6: same id, same waiter (other name and lines, every slot full) -> the saved order: S2, คุณเอ, 120, replayed true');
select is(pg_temp.oid_of(current_setting('t73.rr')::jsonb), pg_temp.oid_of(current_setting('t73.r1')::jsonb),
  '6: the replay answers with the first order''s id (its bill was cancelled meanwhile)');
select is(pg_temp.counts(), current_setting('t73.counts'), '6: the replay wrote nothing');
select is(pg_temp.wopen(pg_temp.manager(), 'คุณเอ', pg_temp.std_lines(), '73a00000-0000-0000-0000-0000000000a1'),
  pg_temp.err('P0001', 'invalid_request_id'), '6: the same id from another staff member -> P0001 invalid_request_id');
select is(pg_temp.wopen(pg_temp.kitchen(), 'คุณเอ', pg_temp.std_lines(), '73a00000-0000-0000-0000-0000000000a1'),
  pg_temp.err('P0001', 'staff_not_allowed'), '6: kitchen with a used id -> staff_not_allowed (no replay)');

-- An id used by waiter_place_order (dine-in) is not a takeaway request.
select set_config('t73.rd',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t73-D'), pg_temp.tea(), '73a00000-0000-0000-0000-0000000000d1')::text, true);
select is(current_setting('t73.rd')::jsonb ->> 'bill_opened', 'true', '6: the waiter orders for dine-in t73-D (waiter_place_order)');
select pg_temp.free('t73-S3');
select set_config('t73.counts', pg_temp.counts(), true);
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณเอฟ', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000d1'),
  pg_temp.err('P0001', 'invalid_request_id'),
  '6: the id of that waiter_place_order call, sent to waiter_open_takeaway -> invalid_request_id (S3 is free)');
select is(pg_temp.counts(), current_setting('t73.counts'), '6: the refused ids wrote nothing');

-- ===========================================================================
-- 7. All or nothing
-- ===========================================================================
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณจี',
                        pg_temp.tea() || jsonb_build_array(pg_temp.line('t73-หมด', 'ราคาเดียว', '[]', '1')),
                        '73a00000-0000-0000-0000-0000000000e1'),
  pg_temp.err('P0001', 'item_unavailable'), '7: good line + switched-off line -> P0001 item_unavailable (passes as it is)');
select is(pg_temp.wopen(pg_temp.waiter(), 'คุณจี',
                        jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '0')),
                        '73a00000-0000-0000-0000-0000000000e2'),
  pg_temp.err('22023', 'invalid_quantity'), '7: quantity 0 -> 22023 invalid_quantity');

-- Saving the name fails (a trigger as the owner, rolled back with the test).
create function public.t73_fail_label() returns trigger
language plpgsql as $$
begin
  if new.customer_label is distinct from old.customer_label then
    raise exception 't73 internal secret' using errcode = '55000';
  end if;
  return new;
end $$;
create trigger t73_fail_label before update on public.bills
  for each row execute function public.t73_fail_label();
select set_config('t73.rf',
  pg_temp.wopen(pg_temp.waiter(), 'คุณจี', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000e3')::text, true);
drop trigger t73_fail_label on public.bills;
drop function public.t73_fail_label();
select is(current_setting('t73.rf')::jsonb, pg_temp.err('XX000', 'order_failed'),
  '7: the name cannot be saved -> XX000 order_failed');
select ok(current_setting('t73.rf') !~ 'secret', '7: no internal text reaches the caller');
select is(pg_temp.counts(), current_setting('t73.counts'),
  '7: every failed opening wrote nothing (no bill, no name, no order, no request, no signal)');
select is(pg_temp.open_bill('t73-S3'), null, '7: S3 is still free');
select is(pg_temp.request_check('73a00000-0000-0000-0000-0000000000e3'), null, '7: the failed id is not saved');

-- The same id works once the problem is gone.
select set_config('t73.re',
  pg_temp.wopen(pg_temp.waiter(), 'คุณจี', pg_temp.tea(), '73a00000-0000-0000-0000-0000000000e3')::text, true);
select is(current_setting('t73.re')::jsonb - 'order_id' - 'items',
  jsonb_build_object('replayed', false, 'table_id', pg_temp.table_id('t73-S3'), 'table_name', 't73-S3',
                     'customer_label', 'คุณจี', 'order_total', 25),
  '7: the same id succeeds afterwards: S3, คุณจี, 25');

-- ===========================================================================
-- 8. waiter_place_order and takeaway slots (Q4ก)
-- ===========================================================================
select pg_temp.free('t73-S3');
select set_config('t73.counts', pg_temp.counts(), true);
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t73-S3'), pg_temp.tea(), '73a00000-0000-0000-0000-0000000000f1'),
  pg_temp.err('P0001', 'takeaway_needs_label'), '8: waiter_place_order on a free takeaway slot -> P0001 takeaway_needs_label');
select is(pg_temp.wplace(pg_temp.manager(), pg_temp.table_id('t73-S3'), pg_temp.tea(), '73a00000-0000-0000-0000-0000000000f2'),
  pg_temp.err('P0001', 'takeaway_needs_label'), '8: ... for a manager too');
select is(pg_temp.counts(), current_setting('t73.counts'), '8: takeaway_needs_label wrote nothing');
select is(pg_temp.request_check('73a00000-0000-0000-0000-0000000000f1'), null, '8: the refused id is not saved');

-- "สั่งเพิ่ม" on a takeaway slot that has its named bill: joins that bill.
select set_config('t73.rm',
  pg_temp.wplace(pg_temp.waiter2(), pg_temp.table_id('t73-S1'), pg_temp.tea(), '73a00000-0000-0000-0000-0000000000f3')::text, true);
select is(current_setting('t73.rm')::jsonb ->> 'bill_opened', 'false',
  '8: waiter_place_order on a slot with an open bill works as before, bill_opened false');
select is(pg_temp.bill_of(pg_temp.oid_of(current_setting('t73.rm')::jsonb)), pg_temp.open_bill('t73-S1'),
  '8: the order is in that customer''s bill');
select is((select customer_label from public.bills where id = pg_temp.open_bill('t73-S1')), 'คุณอี',
  '8: the name is unchanged');

-- ===========================================================================
-- 9. Who sees the name: waiter / manager / kitchen, takeaway slots only (Q6ก)
-- ===========================================================================
-- A name on a dine-in bill (as the owner) must stay hidden everywhere.
update public.bills set customer_label = 'T73 ลับในร้าน' where id = pg_temp.open_bill('t73-D');

create temp table t73_reads on commit drop as
select pg_temp.call(pg_temp.waiter(), 'public.waiter_get_tables()') as tables_w,
       pg_temp.call(pg_temp.manager(), 'public.waiter_get_tables()') as tables_m,
       pg_temp.call(pg_temp.waiter(), format('public.waiter_get_table(%s)', pg_temp.table_id('t73-S1'))) as s1,
       pg_temp.call(pg_temp.waiter(), format('public.waiter_get_table(%s)', pg_temp.table_id('t73-D'))) as d,
       pg_temp.call(pg_temp.waiter(), format('public.waiter_get_table(%s)', pg_temp.table_id('t73-S3'))) as s3,
       pg_temp.call(pg_temp.kitchen(), 'public.kitchen_get_board()') as board_k,
       pg_temp.call(pg_temp.manager(), 'public.kitchen_get_board()') as board_m;

select is(
  (select e -> 'bill' ->> 'customer_label' from t73_reads, jsonb_array_elements(tables_w -> 'tables') e
   where e ->> 'name' = 't73-S1'),
  'คุณอี', '9: waiter_get_tables (waiter): the S1 bill has customer_label คุณอี');
select is(
  (select e -> 'bill' ->> 'customer_label' from t73_reads, jsonb_array_elements(tables_m -> 'tables') e
   where e ->> 'name' = 't73-S1'),
  'คุณอี', '9: waiter_get_tables (manager): the same');
select is(
  (select e -> 'bill' -> 'customer_label' from t73_reads, jsonb_array_elements(tables_w -> 'tables') e
   where e ->> 'name' = 't73-S2'),
  'null'::jsonb, '9: waiter_get_tables: the unnamed S2 bill -> customer_label null');
select is(
  (select e -> 'bill' -> 'customer_label' from t73_reads, jsonb_array_elements(tables_w -> 'tables') e
   where e ->> 'name' = 't73-D'),
  'null'::jsonb, '9: waiter_get_tables: a dine-in bill -> customer_label null even with a name saved');
select is(
  (select e -> 'bill' from t73_reads, jsonb_array_elements(tables_w -> 'tables') e where e ->> 'name' = 't73-S3'),
  'null'::jsonb, '9: waiter_get_tables: a free slot -> bill null (no name)');
select is((select tables_w::text like '%T73 ลับในร้าน%' from t73_reads), false,
  '9: waiter_get_tables: the dine-in name text is nowhere');
select is((select s1 -> 'bill' ->> 'customer_label' from t73_reads), 'คุณอี',
  '9: waiter_get_table(S1): bill.customer_label คุณอี');
select is((select d -> 'bill' -> 'customer_label' from t73_reads), 'null'::jsonb,
  '9: waiter_get_table(dine-in): bill.customer_label null');
select is((select d::text like '%T73 ลับในร้าน%' from t73_reads), false,
  '9: waiter_get_table(dine-in): the name text is nowhere');
select is((select s3 -> 'bill' from t73_reads), 'null'::jsonb, '9: waiter_get_table(free slot): bill null');

select is(
  (select array_agg(e ->> 'customer_label' order by (e ->> 'order_id')::bigint)
   from t73_reads, jsonb_array_elements(board_k -> 'orders') e
   where e ->> 'table_name' = 't73-S1'),
  array['คุณอี', 'คุณอี'], '9: kitchen_get_board (kitchen): both S1 orders carry คุณอี');
select is(
  (select array_agg(e ->> 'customer_label' order by (e ->> 'order_id')::bigint)
   from t73_reads, jsonb_array_elements(board_m -> 'orders') e
   where e ->> 'table_name' = 't73-S1'),
  array['คุณอี', 'คุณอี'], '9: kitchen_get_board (manager): the same');
select is(
  (select count(*)::int from t73_reads, jsonb_array_elements(board_k -> 'orders') e
   where e ->> 'table_name' = 't73-D' and e -> 'customer_label' = 'null'::jsonb),
  1, '9: kitchen_get_board: the dine-in order has customer_label null');
select is((select board_k::text like '%T73 ลับในร้าน%' from t73_reads), false,
  '9: kitchen_get_board: the dine-in name text is nowhere');
select is(
  (select count(*)::int from t73_reads, jsonb_array_elements(board_k -> 'orders') e
   where e ->> 'table_name' = 't73-S2' and e -> 'customer_label' = 'null'::jsonb),
  1, '9: kitchen_get_board: the unnamed takeaway bill -> customer_label null');

-- The done tab: S1's first order is done.
-- (as the owner; an order that does not exist yet while RED is skipped)
create function pg_temp.done(p_order_id bigint) returns void
language plpgsql as $$
begin
  perform public.set_kitchen_status(p_order_id, 'done', pg_temp.kitchen()::uuid);
exception when others then
  null;
end $$;
select pg_temp.done(pg_temp.oid_of(current_setting('t73.r5')::jsonb));
select pg_temp.done(pg_temp.oid_of(current_setting('t73.rd')::jsonb));
create temp table t73_done on commit drop as
select pg_temp.call(pg_temp.kitchen(), 'public.kitchen_get_done()') as j;
select is(
  (select e ->> 'customer_label' from t73_done, jsonb_array_elements(j -> 'orders') e
   where (e ->> 'order_id')::bigint = pg_temp.oid_of(current_setting('t73.r5')::jsonb)),
  'คุณอี', '9: kitchen_get_done: the done S1 order carries คุณอี');
select is(
  (select e -> 'customer_label' from t73_done, jsonb_array_elements(j -> 'orders') e
   where (e ->> 'order_id')::bigint = pg_temp.oid_of(current_setting('t73.rd')::jsonb)),
  'null'::jsonb, '9: kitchen_get_done: the done dine-in order -> customer_label null');
select is((select j::text like '%T73 ลับในร้าน%' from t73_done), false,
  '9: kitchen_get_done: the dine-in name text is nowhere');

-- Still no direct read of the column, for any staff role (T4.4).
create function pg_temp.direct(p_uid text) returns text
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_uid, true);
  set local role authenticated;
  perform b.customer_label from public.bills b limit 1;
  reset role;
  perform set_config('request.jwt.claim.sub', '', true);
  return 'no error';
exception when others then
  perform set_config('request.jwt.claim.sub', '', true);
  return sqlstate;
end $$;
select is(pg_temp.direct(pg_temp.waiter()), '42501', '9: a waiter cannot select bills.customer_label (42501)');
select is(pg_temp.direct(pg_temp.kitchen()), '42501', '9: the kitchen cannot select bills.customer_label (42501)');
select is(pg_temp.direct(pg_temp.manager()), '42501', '9: a manager cannot select bills.customer_label directly (42501)');

-- ===========================================================================
-- 10. Customers never get the name, and cannot use a takeaway slot
-- ===========================================================================
select is(
  (select count(*)::int from public.table_tokens k
   where k.table_id in (pg_temp.table_id('t73-S1'), pg_temp.table_id('t73-S2'), pg_temp.table_id('t73-S3'))),
  0, '10: takeaway slots have no QR token (T5.1)');
select is(pg_temp.anon_call(format('public.customer_get_bill(%L)',
                                   (select token from public.table_tokens where table_id = pg_temp.table_id('t73-D'))))::text
          ~ '(customer_label|T73 ลับในร้าน|คุณอี)',
  false, '10: customer_get_bill of the dine-in table has no customer_label key or name');
select is(pg_temp.anon_call(format('public.customer_place_order(%L, %L::jsonb, %L::uuid)',
                                   (select token from public.table_tokens where table_id = pg_temp.table_id('t73-D')),
                                   pg_temp.tea(), '73c00000-0000-0000-0000-000000000001'))::text
          ~ '(customer_label|T73 ลับในร้าน|คุณอี|error)',
  false, '10: customer_place_order for the dine-in table succeeds without any name in the answer');
select is(pg_temp.anon_call(format('public.price_cart(%L::jsonb)', pg_temp.tea()))::text
          ~ '(customer_label|T73 ลับในร้าน|คุณอี|error)',
  false, '10: price_cart answers without any name');

-- Even a token planted on a takeaway slot (as the owner) is refused.
insert into public.table_tokens (table_id, token)
values (pg_temp.table_id('t73-S1'), repeat('7a', 16));
select set_config('t73.counts', pg_temp.counts(), true);
select is(pg_temp.anon_call(format('public.customer_get_bill(%L)', repeat('7a', 16))),
  pg_temp.err('P0001', 'invalid_token'), '10: customer_get_bill with a takeaway slot''s token -> invalid_token');
select is(pg_temp.anon_call(format('public.customer_place_order(%L, %L::jsonb, %L::uuid)',
                                   repeat('7a', 16), pg_temp.tea(), '73c00000-0000-0000-0000-000000000002')),
  pg_temp.err('P0001', 'invalid_token'), '10: customer_place_order with a takeaway slot''s token -> invalid_token');
select is(pg_temp.counts(), current_setting('t73.counts'), '10: ... and nothing was written');

-- ===========================================================================
-- 11. The rows stay; nothing else changed
-- ===========================================================================
select throws_ok(
  $$delete from public.staff_takeaway_requests$$,
  'P0001', 'staff_takeaway_request_delete_forbidden',
  '11: delete from staff_takeaway_requests is rejected for the owner too');
select throws_ok(
  $$truncate public.staff_takeaway_requests$$,
  'P0001', 'staff_takeaway_request_delete_forbidden',
  '11: truncate staff_takeaway_requests is rejected');
create function pg_temp.direct_requests(p_uid text) returns text
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_uid, true);
  set local role authenticated;
  perform count(*) from public.staff_takeaway_requests;
  reset role;
  perform set_config('request.jwt.claim.sub', '', true);
  return 'no error';
exception when others then
  perform set_config('request.jwt.claim.sub', '', true);
  return sqlstate;
end $$;
select is(pg_temp.direct_requests(pg_temp.manager()), '42501',
  '11: a manager cannot read staff_takeaway_requests directly (42501)');
select is(
  (select pg_get_function_identity_arguments(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)')),
  'p_table_id bigint, p_lines jsonb, p_request_id uuid', '11: waiter_place_order keeps its signature');
select is(
  (select array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text)
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)')
     and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  array['authenticated'], '11: waiter_place_order: execute still for authenticated only');
select ok(
  has_function_privilege('authenticated', 'public.staff_place_order(bigint,jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'public.place_order(bigint,jsonb,uuid)', 'execute'),
  '11: staff_place_order still granted, place_order still internal');
select is(
  (select array_agg(t.tgname::text order by t.tgname) from pg_trigger t
   where t.tgrelid = 'public.bills'::regclass and not t.tgisinternal),
  array['bills_guard', 'bills_reject_delete', 'bills_reject_truncate', 'bills_status_signal'],
  '11: no new trigger on bills but the status signal (T7.5)');
select is(
  (select array_agg(c.conname::text order by c.conname) from pg_constraint c
   where c.conrelid = 'public.bills'::regclass and c.contype = 'c'),
  array['bills_open_iff_not_closed', 'bills_status_check'],
  '11: no check constraint added on bills (the name is checked in the function)');

select * from finish();
rollback;
