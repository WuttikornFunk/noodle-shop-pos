-- T7.2 (part 1): public.waiter_place_order, a waiter / manager orders for a
-- table, with a request id that makes retries safe (RED). Database only, no
-- screen (part 3). Design: docs/design/waiter-ui.md section 9.7. Decided by
-- the project owner (27 Nov 2026, Q1 ก, Q7 ก).
-- Run with: npm run test:db
--
-- Contract under test:
--   public.staff_order_requests(request_id uuid pk, table_id -> tables,
--     order_id -> orders unique, staff_user_id -> staff(user_id),
--     created_at timestamptz default now())
--     RLS on, no policies, nothing granted to anon / authenticated / PUBLIC,
--     no delete / truncate (reject_change, as customer_order_requests).
--   public.waiter_place_order(p_table_id bigint, p_lines jsonb,
--                             p_request_id uuid) returns jsonb
--     security definer, volatile, search_path = '', owner postgres, execute
--     for authenticated only. In this order:
--     1. my_role() waiter / manager, else P0001 staff_not_allowed (before
--        anything else, so a refused caller learns nothing)
--     2. 22023 invalid_request_id   p_request_id is null
--        22023 invalid_lines        p_lines not an array, empty, more than
--                                   customer_order_limits().max_lines
--     3. lock the table row FOR UPDATE (none -> P0001 table_not_found), then
--        the request id: same table and same caller -> the saved order,
--        replayed = true, bill_opened = false, nothing new; another table or
--        another caller -> P0001 invalid_request_id
--     4. bill_opened = the table had no open bill; place_order(table, lines,
--        auth.uid()) unchanged (source staff, created_by(_name),
--        table_inactive, ...); the request row in the same transaction
--     5. 22023 / P0001 pass as they are; 22003 -> 22023 total_over_max; any
--        other error -> XX000 order_failed, no internal text
--     6. no rate limit; customer_order_requests is never written, so the
--        customers' 10-second clock is not touched
--     7. returns {order_id, replayed, bill_opened, items: [{item_name,
--        variant_name, quantity, line_total}], order_total} from the saved
--        copies; no bill_id, table_id or uuid
--
-- Rejections are checked on the DATA (rule 6ง): row counts of every order
-- table, both request tables and kitchen_board_signals before / after.
--
-- Calls go through pg_temp.wplace(), which sets auth.uid() and role
-- authenticated for the call only and turns an error into
-- {"error": SQLSTATE, "reason": message[, "detail": DETAIL]} (no "detail"
-- key when there is none), so each case fails on its own while the function
-- does not exist. Everything that names staff_order_requests is dynamic SQL
-- for the same reason.
--
-- Money values are literals from SPEC.md 6 (ฉบับยืนยันแล้ว 14 พ.ย. 2026,
-- prices of 15 พ.ย. 2026), never computed here:
--   กะเพรา ตับ + พิเศษ = 70 (SPEC 6.7), ชาไทย (ราคาเดียว) = 25 (SPEC 6.5).
--
-- This file is expected to FAIL until the waiter_place_order migration.
begin;
select plan(98);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('72000000-0000-0000-0000-000000000001', 't72-waiter@test.local'),
  ('72000000-0000-0000-0000-000000000002', 't72-manager@test.local'),
  ('72000000-0000-0000-0000-000000000003', 't72-kitchen@test.local'),
  ('72000000-0000-0000-0000-000000000004', 't72-inactive@test.local'),
  ('72000000-0000-0000-0000-000000000005', 't72-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('72000000-0000-0000-0000-000000000001', 'waiter',  'T72 Waiter',   true),
  ('72000000-0000-0000-0000-000000000002', 'manager', 'T72 Manager',  true),
  ('72000000-0000-0000-0000-000000000003', 'kitchen', 'T72 Kitchen',  true),
  ('72000000-0000-0000-0000-000000000004', 'waiter',  'T72 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t72-A',   'dine_in',  981, true),   -- the main table
  ('t72-B',   'dine_in',  982, true),   -- another table (request ids)
  ('t72-E',   'dine_in',  983, true),   -- stays empty: all or nothing
  ('t72-M',   'dine_in',  984, true),   -- the line limit
  ('t72-H',   'takeaway', 985, true),   -- staff may order for takeaway
  ('t72-off', 'dine_in',  986, false);  -- switched off

-- A dish that is switched off, and dishes with huge prices.
insert into public.menu_items (category_id, name, is_available)
select c.id, 't72-หมด', false from public.menu_categories c where c.name = 'เครื่องดื่ม';
insert into public.menu_items (category_id, name)
select c.id, 't72-ใหญ่' from public.menu_categories c where c.name = 'เครื่องดื่ม';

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

create function pg_temp.token(p_table text) returns text
language plpgsql as $$
declare v text;
begin
  select k.token into strict v from public.table_tokens k where k.table_id = pg_temp.table_id(p_table);
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: token of % not found exactly once', p_table;
end $$;

create function pg_temp.line(p_item text, p_variant text, p_options jsonb, p_quantity jsonb)
returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity)
$$;

-- The standard two-line order: กะเพรา ตับ พิเศษ × 1, ชาไทย × 2.
create function pg_temp.std_lines() returns jsonb
language sql as $$
  select jsonb_build_array(
    pg_temp.line('กะเพรา', 'ตับ',
                 jsonb_build_array(jsonb_build_object('option_id', pg_temp.option_id('พิเศษ', 'พิเศษ'),
                                                      'quantity', 1)), '1'),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '2'))
$$;

-- ชาไทย × 1 = 25 (SPEC 6.5), one line.
create function pg_temp.tea() returns jsonb
language sql as $$ select jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')) $$;

-- p_n separate ชาไทย × 1 lines.
create function pg_temp.teas(p_n int) returns jsonb
language sql as $$
  select coalesce(jsonb_agg(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')), '[]'::jsonb)
  from generate_series(1, p_n)
$$;

-- The expected result of std_lines without order_id.
-- SPEC 6.7: กะเพราตับพิเศษ 70; SPEC 6.5: ชาไทย 25 × 2 = 50; 70 + 50 = 120.
create function pg_temp.std_result(p_replayed boolean, p_bill_opened boolean) returns jsonb
language sql as $$
  select jsonb_build_object(
    'replayed', p_replayed,
    'bill_opened', p_bill_opened,
    'items', jsonb_build_array(
      jsonb_build_object('item_name', 'กะเพรา', 'variant_name', 'ตับ',
                         'quantity', 1, 'line_total', 70),
      jsonb_build_object('item_name', 'ชาไทย', 'variant_name', 'ราคาเดียว',
                         'quantity', 2, 'line_total', 50)),
    'order_total', 120)
$$;

create function pg_temp.waiter()   returns text language sql as $$ select '72000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '72000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '72000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '72000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '72000000-0000-0000-0000-000000000005' $$;

-- Calls waiter_place_order as authenticated with auth.uid() = p_uid ('' =
-- no uid) and returns its result, or {"error", "reason"[, "detail"]}.
create function pg_temp.wplace(p_uid text, p_table bigint, p_lines jsonb, p_request_id uuid)
returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
  v_state  text;
  v_msg    text;
  v_detail text;
begin
  begin
    perform set_config('request.jwt.claim.sub', p_uid, true);
    set local role authenticated;
    execute 'select public.waiter_place_order($1, $2, $3)'
      into v_result using p_table, p_lines, p_request_id;
    reset role;
  exception when others then
    get stacked diagnostics v_state  = returned_sqlstate,
                            v_msg    = message_text,
                            v_detail = pg_exception_detail;
    v_result := jsonb_strip_nulls(jsonb_build_object('error', v_state, 'reason', v_msg,
                                                     'detail', nullif(v_detail, '')));
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

-- customer_place_order as anon (for the "customer clock" checks).
create function pg_temp.cplace(p_token text, p_lines jsonb, p_request_id uuid)
returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
  v_state  text;
  v_msg    text;
begin
  begin
    set local role anon;
    v_result := public.customer_place_order(p_token, p_lines, p_request_id);
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := jsonb_build_object('error', v_state, 'reason', v_msg);
  end;
  return v_result;
end $$;

-- Row count of a table by name (-1 if it does not exist).
create function pg_temp.n(p_table text) returns text
language plpgsql as $$
declare v text;
begin
  execute format('select count(*)::text from public.%I', p_table) into v;
  return v;
exception when undefined_table then
  return 'missing';
end $$;

-- Row counts of every table an order touches, both request tables and the
-- kitchen signals.
create function pg_temp.counts() returns text
language sql as $$
  select format('bills=%s orders=%s order_items=%s order_item_options=%s order_item_prices=%s status_events=%s payments=%s customer_order_requests=%s staff_order_requests=%s kitchen_board_signals=%s',
    pg_temp.n('bills'), pg_temp.n('orders'), pg_temp.n('order_items'), pg_temp.n('order_item_options'),
    pg_temp.n('order_item_prices'), pg_temp.n('status_events'), pg_temp.n('payments'),
    pg_temp.n('customer_order_requests'), pg_temp.n('staff_order_requests'),
    pg_temp.n('kitchen_board_signals'))
$$;

-- Bills / orders of a table.
create function pg_temp.bills_of(p_table text) returns int
language sql as $$ select count(*)::int from public.bills where table_id = pg_temp.table_id(p_table) $$;
create function pg_temp.orders_of(p_table text) returns int
language sql as $$
  select count(*)::int from public.orders o join public.bills b on b.id = o.bill_id
  where b.table_id = pg_temp.table_id(p_table)
$$;

-- The saved request row of a request id, as jsonb (without created_at).
create function pg_temp.request_row(p_request_id uuid) returns jsonb
language plpgsql as $$
declare v jsonb;
begin
  execute 'select to_jsonb(q) from (select request_id, table_id, order_id, staff_user_id
                                    from public.staff_order_requests where request_id = $1) q'
    into v using p_request_id;
  return v;
exception when undefined_table then
  return '"missing"'::jsonb;
end $$;

-- The order id of a result.
create function pg_temp.oid_of(p_result jsonb) returns bigint
language sql as $$ select (p_result ->> 'order_id')::bigint $$;

-- Big-price fixtures need the helpers.
insert into public.menu_variants (item_id, name, price) values
  (pg_temp.item_id('t72-หมด'), 'ราคาเดียว', 30),
  (pg_temp.item_id('t72-ใหญ่'), 'v1500m', 1500000000),
  (pg_temp.item_id('t72-ใหญ่'), 'v1000m', 1000000000);

-- ===========================================================================
-- 1. Shape and rights
-- ===========================================================================
select ok(to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)') is not null,
  '1: public.waiter_place_order(bigint, jsonb, uuid) exists');
select is(
  (select pg_get_function_result(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)')),
  'jsonb', '1: waiter_place_order returns jsonb');
select ok(
  coalesce((select p.prosecdef and p.proconfig @> array['search_path=""'] and p.provolatile = 'v'
            from pg_proc p
            where p.oid = to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)')), false),
  '1: waiter_place_order is security definer, volatile, search_path empty');
select is(
  (select p.proowner::regrole::text from pg_proc p
   where p.oid = to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)')),
  'postgres', '1: waiter_place_order is owned by postgres');
select is(
  (select array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text)
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)')
     and a.privilege_type = 'EXECUTE'
     and a.grantee <> p.proowner),
  array['authenticated'],
  '1: waiter_place_order: execute granted to authenticated only (not anon, PUBLIC or service_role)');
select ok(
  coalesce(not has_function_privilege('anon', to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)'), 'execute')
           and not has_function_privilege('service_role', to_regprocedure('public.waiter_place_order(bigint, jsonb, uuid)'), 'execute'),
           false),
  '1: anon and service_role cannot execute waiter_place_order');
select is(
  (select count(*)::int from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.proname in ('waiter_place_order') and p.proname like '%token%')
  + (select count(*)::int from pg_class c
     where c.relnamespace = 'public'::regnamespace
       and c.relname = 'staff_order_requests' and c.relname like '%token%'),
  0, '1: neither the function nor the table has "token" in its name (test 11 checks token functions)');

select ok(to_regclass('public.staff_order_requests') is not null,
  '1: table public.staff_order_requests exists');
select is(
  (select array_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) order by a.attnum)
   from pg_attribute a
   where a.attrelid = to_regclass('public.staff_order_requests')
     and a.attnum > 0 and not a.attisdropped),
  array['request_id uuid', 'table_id bigint', 'order_id bigint', 'staff_user_id uuid',
        'created_at timestamp with time zone'],
  '1: staff_order_requests columns: request_id, table_id, order_id, staff_user_id, created_at');
select is(
  (select array_agg(a.attname::text order by a.attnum)
   from pg_attribute a
   where a.attrelid = to_regclass('public.staff_order_requests')
     and a.attnum > 0 and not a.attisdropped and a.attnotnull),
  array['request_id', 'table_id', 'order_id', 'staff_user_id', 'created_at'],
  '1: every column of staff_order_requests is not null');
select is(
  (select array_agg(pg_get_constraintdef(c.oid) order by pg_get_constraintdef(c.oid))
   from pg_constraint c
   where c.conrelid = to_regclass('public.staff_order_requests') and c.contype in ('p', 'u', 'f')),
  array['FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT',
        'FOREIGN KEY (staff_user_id) REFERENCES staff(user_id) ON DELETE RESTRICT',
        'FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE RESTRICT',
        'PRIMARY KEY (request_id)',
        'UNIQUE (order_id)'],
  '1: staff_order_requests: request_id pk, order_id unique, three foreign keys');
select ok(
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.staff_order_requests')), false),
  '1: staff_order_requests: row level security is on');
select is(
  (select count(*)::int from pg_policy p where p.polrelid = to_regclass('public.staff_order_requests')),
  0, '1: staff_order_requests: no policies');
select is(
  (select count(*)::int from pg_class c, aclexplode(c.relacl) a
   where c.oid = to_regclass('public.staff_order_requests')
     and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid)),
  0, '1: staff_order_requests: no privilege for anon, authenticated or PUBLIC');
select ok(
  coalesce((select c.relacl is not null from pg_class c
            where c.oid = to_regclass('public.staff_order_requests')), false),
  '1: staff_order_requests has an explicit ACL (default grants were revoked)');

-- ===========================================================================
-- 2. Who may call it (checked before anything else)
-- ===========================================================================
select set_config('t72.counts', pg_temp.counts(), true);

select is(pg_temp.wplace(pg_temp.kitchen(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000001'),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb, '2: kitchen -> staff_not_allowed');
select is(pg_temp.wplace(pg_temp.nostaff(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000001'),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb, '2: a user without a staff row -> staff_not_allowed');
select is(pg_temp.wplace(pg_temp.inactive(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000001'),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb, '2: an inactive waiter -> staff_not_allowed');
select is(pg_temp.wplace('', pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000001'),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb, '2: no auth.uid() -> staff_not_allowed');
select is(pg_temp.wplace(pg_temp.kitchen(), -1, '"x"'::jsonb, null),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: kitchen with a null request id, bad lines and an unknown table -> still staff_not_allowed (checked first)');
select is(pg_temp.wplace('', null, null, null),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '2: no uid and every argument null -> staff_not_allowed');
do $$ begin
  set local role anon;
  perform public.waiter_place_order(1, '[]'::jsonb, '72a00000-0000-0000-0000-000000000001');
  reset role;
  perform set_config('t72.anon', 'no error', true);
exception when others then
  perform set_config('t72.anon', sqlstate, true);
end $$;
select is(current_setting('t72.anon'), '42501', '2: anon cannot call waiter_place_order (42501)');
select is(pg_temp.counts(), current_setting('t72.counts'), '2: the refused calls wrote nothing');

-- ===========================================================================
-- 3. The request (after the role, before the table)
-- ===========================================================================
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.std_lines(), null),
  '{"error": "22023", "reason": "invalid_request_id"}'::jsonb, '3: null request id -> 22023 invalid_request_id');
select is(pg_temp.wplace(pg_temp.waiter(), -1, '"x"'::jsonb, null),
  '{"error": "22023", "reason": "invalid_request_id"}'::jsonb,
  '3: null request id is checked before the lines and the table');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), '{"a": 1}'::jsonb,
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, '3: lines not an array -> 22023 invalid_lines');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), null,
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, '3: lines null -> 22023 invalid_lines');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), '[]'::jsonb,
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, '3: empty lines -> 22023 invalid_lines');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-M'),
                         pg_temp.teas((select l.max_lines from public.customer_order_limits() l) + 1),
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb,
  '3: one line more than customer_order_limits().max_lines -> 22023 invalid_lines');
select is(pg_temp.wplace(pg_temp.waiter(), -1, pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "P0001", "reason": "table_not_found"}'::jsonb, '3: unknown table -> P0001 table_not_found');
select is(pg_temp.wplace(pg_temp.waiter(), null, pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "P0001", "reason": "table_not_found"}'::jsonb, '3: null table -> P0001 table_not_found');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-off'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-000000000002'),
  '{"error": "P0001", "reason": "table_inactive"}'::jsonb, '3: switched-off table -> P0001 table_inactive');
select is(pg_temp.counts(), current_setting('t72.counts'), '3: the refused requests wrote nothing');
select is(pg_temp.request_row('72a00000-0000-0000-0000-000000000002'), null,
  '3: a refused request id is not saved (the same id can be used again)');

-- Exactly max_lines lines is accepted.
select set_config('t72.rm',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-M'),
                 pg_temp.teas((select l.max_lines from public.customer_order_limits() l)),
                 '72a00000-0000-0000-0000-0000000000d1')::text, true);
select is(jsonb_array_length(current_setting('t72.rm')::jsonb -> 'items'),
  (select l.max_lines from public.customer_order_limits() l),
  '3: exactly customer_order_limits().max_lines lines -> one order with that many items');

-- ===========================================================================
-- 4. A successful order (waiter, table A, no open bill yet: C8)
-- ===========================================================================
select is(pg_temp.bills_of('t72-A'), 0, '4: table A has no bill before the first order');
select set_config('t72.counts', pg_temp.counts(), true);
select set_config('t72.r1',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                 '72a00000-0000-0000-0000-0000000000a1')::text, true);

select is(current_setting('t72.r1')::jsonb - 'order_id', pg_temp.std_result(false, true),
  '4: waiter orders กะเพราตับพิเศษ ×1 + ชาไทย ×2: items 70 and 50, order_total 120, replayed false, bill_opened true');
select is(
  (select array_agg(k order by k) from jsonb_object_keys(current_setting('t72.r1')::jsonb) k),
  array['bill_opened', 'items', 'order_id', 'order_total', 'replayed'],
  '4: the result has exactly order_id, replayed, bill_opened, items, order_total (no bill_id, table_id)');
select is(
  (select array_agg(distinct k order by k)
   from jsonb_array_elements(current_setting('t72.r1')::jsonb -> 'items') i,
        jsonb_object_keys(i) k),
  array['item_name', 'line_total', 'quantity', 'variant_name'],
  '4: each item has exactly item_name, variant_name, quantity, line_total');
select ok(jsonb_typeof(current_setting('t72.r1')::jsonb -> 'order_id') = 'number',
  '4: order_id is a number');
select ok(current_setting('t72.r1') !~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  '4: no uuid anywhere in the result');
select is(
  (select jsonb_build_object('source', o.source, 'created_by', o.created_by,
                             'created_by_name', o.created_by_name, 'kitchen_status', o.kitchen_status,
                             'bill_status', b.status, 'bill_table', b.table_id)
   from public.orders o join public.bills b on b.id = o.bill_id
   where o.id = pg_temp.oid_of(current_setting('t72.r1')::jsonb)),
  jsonb_build_object('source', 'staff', 'created_by', pg_temp.waiter(),
                     'created_by_name', 'T72 Waiter', 'kitchen_status', 'pending',
                     'bill_status', 'open', 'bill_table', pg_temp.table_id('t72-A')),
  '4: the order is a staff order by the caller (created_by, created_by_name), pending, in an open bill of table A');
select is(pg_temp.bills_of('t72-A'), 1, '4: C8: the first order opened exactly one bill for table A');
select is(
  (select count(*)::int from public.status_events e
   join public.bills b on b.id = e.entity_id and e.entity_type = 'bill'
   where b.table_id = pg_temp.table_id('t72-A') and e.to_status = 'open'
     and e.actor_id = pg_temp.waiter()::uuid and e.actor_name = 'T72 Waiter'),
  1, '4: C3: opening the bill is logged once, by the waiter');
select is(
  (select jsonb_agg(jsonb_build_object('item', oi.item_name, 'variant', oi.variant_name,
                                       'quantity', oi.quantity, 'line_total', p.line_total)
                    order by oi.id)
   from public.order_items oi join public.order_item_prices p on p.order_item_id = oi.id
   where oi.order_id = pg_temp.oid_of(current_setting('t72.r1')::jsonb)),
  '[{"item": "กะเพรา", "variant": "ตับ", "quantity": 1, "line_total": 70},
    {"item": "ชาไทย", "variant": "ราคาเดียว", "quantity": 2, "line_total": 50}]'::jsonb,
  '4: saved lines and price copies: กะเพราตับพิเศษ 70, ชาไทย 25 × 2 = 50 (SPEC 6.7 / 6.5)');
select is(
  (select jsonb_agg(p.line_total order by oi.id)
   from public.order_items oi join public.order_item_prices p on p.order_item_id = oi.id
   where oi.order_id = pg_temp.oid_of(current_setting('t72.r1')::jsonb)),
  (select jsonb_agg(i -> 'line_total') from jsonb_array_elements(current_setting('t72.r1')::jsonb -> 'items') i),
  '4: every line_total in the result is the saved order_item_prices.line_total');
select is(
  (select sum(p.line_total)::int
   from public.order_items oi join public.order_item_prices p on p.order_item_id = oi.id
   where oi.order_id = pg_temp.oid_of(current_setting('t72.r1')::jsonb)),
  (current_setting('t72.r1')::jsonb ->> 'order_total')::int,
  '4: order_total is the sum of the saved line_total copies');
select is(pg_temp.request_row('72a00000-0000-0000-0000-0000000000a1'),
  jsonb_build_object('request_id', '72a00000-0000-0000-0000-0000000000a1',
                     'table_id', pg_temp.table_id('t72-A'),
                     'order_id', pg_temp.oid_of(current_setting('t72.r1')::jsonb),
                     'staff_user_id', pg_temp.waiter()),
  '4: the request row links the request id, table A, the new order and the waiter');
select ok(
  (select count(*) > 0 from public.kitchen_board_signals
   where order_id = pg_temp.oid_of(current_setting('t72.r1')::jsonb)),
  '4: the kitchen got a signal for the new order (straight to the kitchen)');
select is(pg_temp.n('customer_order_requests'),
  split_part(split_part(current_setting('t72.counts'), 'customer_order_requests=', 2), ' ', 1),
  '4: customer_order_requests is not written by a staff order');

-- ===========================================================================
-- 5. bill_opened false, no rate limit, manager
-- ===========================================================================
select set_config('t72.r2',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000a2')::text, true);
select is(current_setting('t72.r2')::jsonb - 'order_id',
  '{"replayed": false, "bill_opened": false, "order_total": 25,
    "items": [{"item_name": "ชาไทย", "variant_name": "ราคาเดียว", "quantity": 1, "line_total": 25}]}'::jsonb,
  '5: a second order right after the first (no rate limit): ชาไทย 25, bill_opened false');
select set_config('t72.r3',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000a3')::text, true);
select is((current_setting('t72.r3')::jsonb ->> 'bill_opened'), 'false',
  '5: a third order straight away also goes through, bill_opened false');
select is(
  (select count(distinct o.bill_id)::int from public.orders o
   where o.id in (pg_temp.oid_of(current_setting('t72.r1')::jsonb),
                  pg_temp.oid_of(current_setting('t72.r2')::jsonb),
                  pg_temp.oid_of(current_setting('t72.r3')::jsonb))),
  1, '5: all three orders are in the same bill');
select is(pg_temp.bills_of('t72-A'), 1, '5: table A still has one bill');

select set_config('t72.rmgr',
  pg_temp.wplace(pg_temp.manager(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000b1')::text, true);
select is(
  (select jsonb_build_object('source', o.source, 'created_by', o.created_by, 'created_by_name', o.created_by_name)
   from public.orders o where o.id = pg_temp.oid_of(current_setting('t72.rmgr')::jsonb)),
  jsonb_build_object('source', 'staff', 'created_by', pg_temp.manager(), 'created_by_name', 'T72 Manager'),
  '5: a manager may order too; the order carries the manager''s id and name');
select is(pg_temp.request_row('72a00000-0000-0000-0000-0000000000b1') ->> 'staff_user_id', pg_temp.manager(),
  '5: the manager''s request row has the manager as staff_user_id');

select set_config('t72.rh',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-H'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000f1')::text, true);
select is(current_setting('t72.rh')::jsonb, jsonb_build_object('error', 'P0001', 'reason', 'takeaway_needs_label'),
  '5: a takeaway table without an open bill -> takeaway_needs_label (T7.3 Q4ก: open it with waiter_open_takeaway)');

-- ===========================================================================
-- 6. Replay (same request id)
-- ===========================================================================
select set_config('t72.counts', pg_temp.counts(), true);
select set_config('t72.rr',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                 '72a00000-0000-0000-0000-0000000000a1')::text, true);
select is(current_setting('t72.rr')::jsonb - 'order_id', pg_temp.std_result(true, false),
  '6: same id, same table, same waiter -> the same items and total, replayed true, bill_opened false');
select is(pg_temp.oid_of(current_setting('t72.rr')::jsonb), pg_temp.oid_of(current_setting('t72.r1')::jsonb),
  '6: the replay answers with the first order''s id');
select is(pg_temp.counts(), current_setting('t72.counts'),
  '6: the replay wrote nothing (no bill, order, dish, price, event, request or signal)');

select set_config('t72.rr2',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000a1')::text, true);
select is(pg_temp.oid_of(current_setting('t72.rr2')::jsonb), pg_temp.oid_of(current_setting('t72.r1')::jsonb),
  '6: same id with OTHER lines still answers with the saved order (the screen ties an id to one cart)');
select is(current_setting('t72.rr2')::jsonb ->> 'order_total', '120',
  '6: ... and its saved total (120), not the new lines');
select is(pg_temp.counts(), current_setting('t72.counts'), '6: that replay wrote nothing either');

select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-B'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-0000000000a1'),
  '{"error": "P0001", "reason": "invalid_request_id"}'::jsonb,
  '6: same id for another table -> P0001 invalid_request_id');
select is(pg_temp.wplace(pg_temp.manager(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-0000000000a1'),
  '{"error": "P0001", "reason": "invalid_request_id"}'::jsonb,
  '6: same id and table but another staff member (manager) -> P0001 invalid_request_id');
select is(pg_temp.wplace(pg_temp.manager(), pg_temp.table_id('t72-B'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-0000000000a1'),
  '{"error": "P0001", "reason": "invalid_request_id"}'::jsonb,
  '6: another table and another staff member -> P0001 invalid_request_id');
select is(pg_temp.counts(), current_setting('t72.counts'), '6: the refused request ids wrote nothing');
select is(pg_temp.bills_of('t72-B'), 0, '6: table B got no bill');

-- A refused id is checked before the role? No: the role is first. A kitchen
-- account sending a used id still gets staff_not_allowed.
select is(pg_temp.wplace(pg_temp.kitchen(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                         '72a00000-0000-0000-0000-0000000000a1'),
  '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '6: kitchen with a used request id -> staff_not_allowed (no replay for a refused caller)');

-- ===========================================================================
-- 7. Customers and staff do not share request ids or the 10-second clock
-- ===========================================================================
select set_config('t72.counts', pg_temp.counts(), true);
select set_config('t72.c1',
  pg_temp.cplace(pg_temp.token('t72-A'), pg_temp.tea(), '72c00000-0000-0000-0000-000000000001')::text, true);
select is(current_setting('t72.c1')::jsonb ->> 'replayed', 'false',
  '7: a customer orders for table A right after the staff orders (not too_soon)');
select is(pg_temp.n('customer_order_requests')::int,
  split_part(split_part(current_setting('t72.counts'), 'customer_order_requests=', 2), ' ', 1)::int + 1,
  '7: the customer order wrote one customer_order_requests row');
select set_config('t72.r4',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000a4')::text, true);
select is(current_setting('t72.r4')::jsonb ->> 'replayed', 'false',
  '7: the waiter orders again right after the customer (staff not blocked by the customers'' clock)');
select is(
  (pg_temp.cplace(pg_temp.token('t72-A'), pg_temp.tea(), '72c00000-0000-0000-0000-000000000002')) - 'detail',
  '{"error": "P0001", "reason": "too_soon"}'::jsonb,
  '7: the customers'' clock still counts only the customer order (a second customer order now is too_soon)');
select set_config('t72.rc',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72c00000-0000-0000-0000-000000000001')::text, true);
select ok(
  (current_setting('t72.rc')::jsonb ->> 'replayed') = 'false'
  and pg_temp.oid_of(current_setting('t72.rc')::jsonb) <> pg_temp.oid_of(current_setting('t72.c1')::jsonb),
  '7: a uuid already used by a customer request is a new staff request (the two id lists are separate)');

-- ===========================================================================
-- 8. Reason codes: all or nothing, no internal text
-- ===========================================================================
select set_config('t72.counts', pg_temp.counts(), true);
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'),
                         jsonb_build_array(pg_temp.line('t72-หมด', 'ราคาเดียว', '[]', '1')),
                         '72a00000-0000-0000-0000-0000000000e1'),
  '{"error": "P0001", "reason": "item_unavailable"}'::jsonb,
  '8: a dish that is switched off -> P0001 item_unavailable (passes as it is)');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'),
                         pg_temp.tea() || jsonb_build_array(pg_temp.line('t72-หมด', 'ราคาเดียว', '[]', '1')),
                         '72a00000-0000-0000-0000-0000000000e2'),
  '{"error": "P0001", "reason": "item_unavailable"}'::jsonb,
  '8: good line 1 + switched-off line 2 -> P0001 item_unavailable');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'),
                         jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '0')),
                         '72a00000-0000-0000-0000-0000000000e3'),
  '{"error": "22023", "reason": "invalid_quantity"}'::jsonb,
  '8: quantity 0 -> 22023 invalid_quantity (a line check of place_order, as it is)');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'),
                         jsonb_build_array(pg_temp.line('t72-ใหญ่', 'v1500m', '[]', '1'),
                                           pg_temp.line('t72-ใหญ่', 'v1500m', '[]', '1')),
                         '72a00000-0000-0000-0000-0000000000e4'),
  '{"error": "22023", "reason": "total_over_max"}'::jsonb,
  '8: two 1,500,000,000 lines: order total over the integer range -> 22023 total_over_max');
select is(pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'),
                         jsonb_build_array(pg_temp.line('t72-ใหญ่', 'v1000m', '[]', '3')),
                         '72a00000-0000-0000-0000-0000000000e5'),
  '{"error": "22023", "reason": "total_over_max"}'::jsonb,
  '8: 1,000,000,000 × 3 overflows inside price_line (22003) -> 22023 total_over_max, not 22003');

-- Any other error: a trigger on orders that fails with an internal message
-- (as the owner, rolled back with the test).
create function public.t72_fail_order() returns trigger
language plpgsql as $$
begin
  raise exception 't72 internal secret' using errcode = '55000', detail = 't72 detail secret';
end $$;
create trigger t72_fail_order before insert on public.orders
  for each row execute function public.t72_fail_order();
select set_config('t72.rf',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000e6')::text, true);
drop trigger t72_fail_order on public.orders;
drop function public.t72_fail_order();
select is(current_setting('t72.rf')::jsonb, '{"error": "XX000", "reason": "order_failed"}'::jsonb,
  '8: any other error -> XX000 order_failed, no detail');
select ok(current_setting('t72.rf') !~ 'secret',
  '8: the internal message and detail do not reach the caller');

select is(pg_temp.counts(), current_setting('t72.counts'), '8: every refused order wrote nothing');
select is(pg_temp.bills_of('t72-E'), 0, '8: table E has no bill (not even half an order)');
select is(pg_temp.request_row('72a00000-0000-0000-0000-0000000000e6'), null,
  '8: a failed request id is not saved');

-- The same id works once the problem is gone.
select set_config('t72.re',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-E'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000e6')::text, true);
select is(current_setting('t72.re')::jsonb - 'order_id',
  '{"replayed": false, "bill_opened": true, "order_total": 25,
    "items": [{"item_name": "ชาไทย", "variant_name": "ราคาเดียว", "quantity": 1, "line_total": 25}]}'::jsonb,
  '8: the same request id succeeds after the failure, bill_opened true');

-- ===========================================================================
-- 9. A paid bill (C8) and the request rows themselves
-- ===========================================================================
-- Table A's bill is paid (as the owner, through the internal function).
select set_config('t72.billA', (select b.id::text from public.bills b
                                where b.table_id = pg_temp.table_id('t72-A') and b.status = 'open'), true);
select lives_ok(
  format($$select public.record_payment(%s, 'cash', public.bill_total(%s) + 100, %L::uuid, public.bill_total(%s))$$,
         current_setting('t72.billA'), current_setting('t72.billA'), pg_temp.waiter(), current_setting('t72.billA')),
  '9: table A''s bill is paid');
select set_config('t72.counts', pg_temp.counts(), true);
select set_config('t72.rp',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.std_lines(),
                 '72a00000-0000-0000-0000-0000000000a1')::text, true);
select ok(
  (current_setting('t72.rp')::jsonb ->> 'replayed') = 'true'
  and (current_setting('t72.rp')::jsonb ->> 'bill_opened') = 'false'
  and pg_temp.oid_of(current_setting('t72.rp')::jsonb) = pg_temp.oid_of(current_setting('t72.r1')::jsonb),
  '9: replaying an order of the paid bill answers with that order, bill_opened false');
select is(pg_temp.counts(), current_setting('t72.counts'), '9: ... and opens nothing');
select set_config('t72.rn',
  pg_temp.wplace(pg_temp.waiter(), pg_temp.table_id('t72-A'), pg_temp.tea(),
                 '72a00000-0000-0000-0000-0000000000a5')::text, true);
select is(current_setting('t72.rn')::jsonb ->> 'bill_opened', 'true',
  '9: a new order after the bill was paid opens a new bill (C8), bill_opened true');
select is(pg_temp.bills_of('t72-A'), 2, '9: table A now has the paid bill and a new one');

-- Rows are never deleted, not even by the owner.
select throws_ok(
  $$delete from public.staff_order_requests where table_id = pg_temp.table_id('t72-A')$$,
  'P0001', 'staff_order_request_delete_forbidden',
  '9: delete from staff_order_requests is rejected for the owner too');
select throws_ok(
  $$truncate public.staff_order_requests$$,
  'P0001', 'staff_order_request_delete_forbidden',
  '9: truncate staff_order_requests is rejected');
do $$ begin
  perform set_config('request.jwt.claim.sub', '72000000-0000-0000-0000-000000000001', true);
  set local role authenticated;
  perform count(*) from public.staff_order_requests;
  reset role;
  perform set_config('t72.direct', 'no error', true);
exception when others then
  perform set_config('t72.direct', sqlstate, true);
end $$;
select is(current_setting('t72.direct'), '42501', '9: a waiter cannot read staff_order_requests directly (42501)');

-- ===========================================================================
-- 10. Nothing else changed
-- ===========================================================================
select is(
  (select pg_get_function_identity_arguments(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.staff_place_order(bigint, jsonb)')),
  'p_table_id bigint, p_lines jsonb', '10: staff_place_order(bigint, jsonb) is still there, unchanged signature');
select ok(
  has_function_privilege('authenticated', 'public.staff_place_order(bigint,jsonb)', 'execute'),
  '10: staff_place_order is still executable by authenticated');
select ok(
  not has_function_privilege('authenticated', 'public.place_order(bigint,jsonb,uuid)', 'execute')
  and not has_function_privilege('anon', 'public.place_order(bigint,jsonb,uuid)', 'execute'),
  '10: place_order stays internal');
select ok(
  not has_function_privilege('authenticated', 'public.customer_order_limits()', 'execute')
  and not has_function_privilege('anon', 'public.customer_order_limits()', 'execute'),
  '10: customer_order_limits stays internal');
select is(
  (select count(*)::int from pg_publication_tables
   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'staff_order_requests'),
  0, '10: staff_order_requests is not in the Realtime publication');

select * from finish();
rollback;
