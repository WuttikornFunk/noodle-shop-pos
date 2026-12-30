-- T5.4a: public.customer_place_order, the customer sends an order from the
-- table's QR page (RED). Database only, no UI (T5.4b).
-- Run with: npm run test:db
--
-- Values decided by the project owner (15 Nov 2026):
--   * at most 1 customer order per 10 seconds per table (staff orders do not
--     count and are not blocked by it);
--   * at most 50 lines per order (the price_cart cap), at most 50 dishes per
--     line (the existing price_line cap, no new cap);
--   * 10 and 50 live in ONE place: public.customer_order_limits(), a small
--     immutable function, changed by one migration.
--
-- Contract under test:
--   public.customer_order_requests(request_id uuid pk, table_id -> tables,
--     order_id -> orders unique, created_at timestamptz default now())
--     RLS on, no policies, nothing granted to anon / authenticated / PUBLIC,
--     no delete / truncate (reject_change, as orders / table_tokens).
--   public.customer_place_order(p_token text, p_lines jsonb,
--                               p_request_id uuid) returns jsonb
--     security definer, search_path = '', execute for anon and
--     authenticated only. In this order:
--     ก. token, same logic as resolve_table_token:
--          22023 invalid_token_format / P0001 invalid_token
--     ข. 22023 invalid_request_id   p_request_id is null
--        22023 invalid_lines        p_lines not an array, empty, > 50 lines
--     ค. lock the table row FOR UPDATE, then look up the request id:
--          same table  -> the saved order again, replayed = true, nothing
--                         new, not counted by the rate limit
--          other table -> P0001 invalid_request_id
--     ง. a new request within 10 s of this table's last customer request
--          -> P0001 too_soon, DETAIL = seconds to wait (rounded up), nothing
--             saved (the same request id succeeds after waiting)
--     จ. place_order(table_id, p_lines) unchanged, then the request row, in
--        the same transaction
--     ฉ. no generic error reaches the customer: 22003 -> 22023 total_over_max
--     ช. returns {order_id, replayed, items: [{item_name, variant_name,
--        quantity, line_total}], order_total}, read from the saved copies
--        (order_items / order_item_prices); no bill_id, table_id, token.
--
-- Rejections are checked on the DATA (rule 6ง): row counts of every order
-- table and customer_order_requests are compared before / after.
--
-- Calls go through pg_temp.place(), which switches to role anon (or the
-- role given) for the call only, and turns an error into
-- {"error": SQLSTATE, "reason": message, "detail": DETAIL}, so each case
-- fails on its own while the function does not exist. Everything that
-- names customer_order_requests is in plpgsql / dynamic SQL for the same
-- reason.
--
-- Time: the function reads the real clock. A test makes an earlier request
-- "older" by moving its created_at back (as postgres), never by sleeping.
--
-- Money values are literals from SPEC.md 6 (ฉบับยืนยันแล้ว 14 พ.ย. 2026,
-- prices of 15 พ.ย. 2026), never computed here:
--   กะเพรา ตับ + พิเศษ = 70 (SPEC 6.7), ชาไทย (ราคาเดียว) = 25 (SPEC 6.5).
--
-- This file is expected to FAIL until the customer_place_order migration.
begin;
select plan(91);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('54a54a54-0000-0000-0000-000000000001', 't54a-waiter@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('54a54a54-0000-0000-0000-000000000001', 'waiter', 'T54a Waiter', true);

-- Our own tables, so nothing else in the database matters. A dine-in table
-- gets its token from the T5.1 trigger.
insert into public.tables (name, kind, sort_order) values
  ('t54a-A', 'dine_in', 901),
  ('t54a-B', 'dine_in', 902),
  ('t54a-C', 'dine_in', 903),
  ('t54a-E', 'dine_in', 904),
  ('t54a-F', 'dine_in', 905),
  ('t54a-G', 'dine_in', 906),
  ('t54a-off', 'dine_in', 907),
  ('t54a-was-dine-in', 'dine_in', 908);
update public.tables set is_active = false where name = 't54a-off';
-- A table that had a token and is no longer dine-in.
update public.tables set kind = 'takeaway' where name = 't54a-was-dine-in';

-- A dish that is switched off, and dishes with huge prices.
insert into public.menu_items (category_id, name, is_available)
select c.id, 't54a-หมด', false from public.menu_categories c where c.name = 'เครื่องดื่ม';
insert into public.menu_items (category_id, name)
select c.id, 't54a-ใหญ่' from public.menu_categories c where c.name = 'เครื่องดื่ม';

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
  from public.menu_variants v2
  join public.menu_items i on i.id = v2.item_id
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
  from public.options o
  join public.option_groups g on g.id = o.group_id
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

create function pg_temp.opt(p_group text, p_option text, p_quantity jsonb) returns jsonb
language sql as $$
  select jsonb_build_object('option_id', pg_temp.option_id(p_group, p_option),
                            'quantity', p_quantity)
$$;

create function pg_temp.line(p_item text, p_variant text, p_options jsonb,
                             p_quantity jsonb, p_extra jsonb default '{}')
returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity) || p_extra
$$;

-- The standard two-line order: กะเพรา ตับ พิเศษ × 1, ชาไทย × 2.
create function pg_temp.std_lines() returns jsonb
language sql as $$
  select jsonb_build_array(
    pg_temp.line('กะเพรา', 'ตับ', jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1')), '1'),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '2'))
$$;

-- The expected result of std_lines without order_id.
-- SPEC 6.7: กะเพราตับพิเศษ 70; SPEC 6.5: ชาไทย 25 × 2 = 50; 70 + 50 = 120.
create function pg_temp.std_result(p_replayed boolean) returns jsonb
language sql as $$
  select jsonb_build_object(
    'replayed', p_replayed,
    'items', jsonb_build_array(
      jsonb_build_object('item_name', 'กะเพรา', 'variant_name', 'ตับ',
                         'quantity', 1, 'line_total', 70),
      jsonb_build_object('item_name', 'ชาไทย', 'variant_name', 'ราคาเดียว',
                         'quantity', 2, 'line_total', 50)),
    'order_total', 120)
$$;

-- Calls customer_place_order as p_role (anon by default) and returns its
-- result, or {"error", "reason", "detail"}. The role switch is undone on
-- both paths (reset role / subtransaction rollback).
create function pg_temp.place(p_token text, p_lines jsonb, p_request_id uuid,
                              p_role text default 'anon')
returns jsonb
language plpgsql as $$
declare
  v_result jsonb;
  v_state  text;
  v_msg    text;
  v_detail text;
begin
  begin
    execute format('set local role %I', p_role);
    v_result := public.customer_place_order(p_token, p_lines, p_request_id);
    reset role;
  exception when others then
    get stacked diagnostics v_state  = returned_sqlstate,
                            v_msg    = message_text,
                            v_detail = pg_exception_detail;
    v_result := jsonb_build_object('error', v_state, 'reason', v_msg,
                                   'detail', nullif(v_detail, ''));
  end;
  return v_result;
end $$;

-- Error part only (error, reason), for rejections whose DETAIL is not tested.
create function pg_temp.err(p_result jsonb) returns jsonb
language sql as $$ select p_result - 'detail' $$;

-- Row counts of every table an order touches, plus the request table.
create function pg_temp.counts() returns text
language plpgsql as $$
declare v_req text;
begin
  begin
    execute 'select count(*)::text from public.customer_order_requests' into v_req;
  exception when others then
    v_req := 'missing';
  end;
  return format('bills=%s orders=%s order_items=%s order_item_options=%s order_item_prices=%s status_events=%s payments=%s customer_order_requests=%s',
    (select count(*) from public.bills),
    (select count(*) from public.orders),
    (select count(*) from public.order_items),
    (select count(*) from public.order_item_options),
    (select count(*) from public.order_item_prices),
    (select count(*) from public.status_events),
    (select count(*) from public.payments),
    v_req);
end $$;

-- Rows of customer_order_requests for a table (-1 if the table is missing).
create function pg_temp.requests_of(p_table text) returns int
language plpgsql as $$
declare v int;
begin
  execute 'select count(*)::int from public.customer_order_requests where table_id = $1'
    into v using pg_temp.table_id(p_table);
  return v;
exception when others then
  return -1;
end $$;

-- Move a table's customer requests back in time by p_seconds (a test can
-- not wait 10 seconds; the function reads the real clock).
create function pg_temp.age_requests(p_table text, p_seconds numeric) returns void
language plpgsql as $$
begin
  execute 'update public.customer_order_requests
              set created_at = created_at - make_interval(secs => $2)
            where table_id = $1'
    using pg_temp.table_id(p_table), p_seconds;
exception when undefined_table then
  null;
end $$;

-- Orders of a table (through its bills).
create function pg_temp.orders_of(p_table text) returns int
language sql as $$
  select count(*)::int from public.orders o join public.bills b on b.id = o.bill_id
  where b.table_id = pg_temp.table_id(p_table)
$$;

-- Big-price fixtures need the helpers.
insert into public.menu_variants (item_id, name, price) values
  (pg_temp.item_id('t54a-หมด'), 'ราคาเดียว', 30),
  (pg_temp.item_id('t54a-ใหญ่'), 'v1500m', 1500000000),
  (pg_temp.item_id('t54a-ใหญ่'), 'v1000m', 1000000000);

-- ===========================================================================
-- 1. Shape and rights
-- ===========================================================================
select ok(to_regprocedure('public.customer_place_order(text, jsonb, uuid)') is not null,
  'public.customer_place_order(text, jsonb, uuid) exists');
select is(
  (select pg_get_function_result(p.oid) from pg_proc p
   where p.oid = to_regprocedure('public.customer_place_order(text, jsonb, uuid)')),
  'jsonb', 'customer_place_order returns jsonb');
select ok(
  coalesce((select p.prosecdef and p.proconfig @> array['search_path=""']
            from pg_proc p
            where p.oid = to_regprocedure('public.customer_place_order(text, jsonb, uuid)')), false),
  'customer_place_order is security definer with search_path empty');
select is(
  (select array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text)
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.customer_place_order(text, jsonb, uuid)')
     and a.privilege_type = 'EXECUTE'
     and a.grantee <> p.proowner),
  array['anon', 'authenticated'],
  'customer_place_order: execute granted to anon and authenticated only (not PUBLIC, not service_role)');

select ok(to_regclass('public.customer_order_requests') is not null,
  'table public.customer_order_requests exists');
select is(
  (select array_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) order by a.attnum)
   from pg_attribute a
   where a.attrelid = to_regclass('public.customer_order_requests')
     and a.attnum > 0 and not a.attisdropped),
  array['request_id uuid', 'table_id bigint', 'order_id bigint', 'created_at timestamp with time zone'],
  'customer_order_requests columns: request_id uuid, table_id bigint, order_id bigint, created_at timestamptz');
select is(
  (select array_agg(pg_get_constraintdef(c.oid) order by pg_get_constraintdef(c.oid))
   from pg_constraint c
   where c.conrelid = to_regclass('public.customer_order_requests') and c.contype in ('p', 'u', 'f')),
  array['FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT',
        'FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE RESTRICT',
        'PRIMARY KEY (request_id)',
        'UNIQUE (order_id)'],
  'customer_order_requests: request_id pk, order_id unique, both foreign keys');
select ok(
  coalesce((select c.relrowsecurity from pg_class c
            where c.oid = to_regclass('public.customer_order_requests')), false),
  'customer_order_requests: row level security is on');
select is(
  (select count(*)::int from pg_policy p where p.polrelid = to_regclass('public.customer_order_requests')),
  0, 'customer_order_requests: no policies');
select is(
  (select count(*)::int from pg_class c, aclexplode(c.relacl) a
   where c.oid = to_regclass('public.customer_order_requests')
     and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid)),
  0, 'customer_order_requests: no privilege for anon, authenticated or PUBLIC');
select ok(
  coalesce((select c.relacl is not null from pg_class c
            where c.oid = to_regclass('public.customer_order_requests')), false),
  'customer_order_requests has an explicit ACL (default grants were revoked)');

-- Limits: one place, immutable, 10 seconds and 50 lines.
select ok(
  coalesce((select p.provolatile = 'i' from pg_proc p
            where p.oid = to_regprocedure('public.customer_order_limits()')), false),
  'public.customer_order_limits() exists and is immutable');
do $$ begin
  perform set_config('t54a.limits',
    (select to_jsonb(l) from public.customer_order_limits() as l)::text, true);
exception when others then
  perform set_config('t54a.limits', 'error ' || sqlstate, true);
end $$;
select is(current_setting('t54a.limits', true),
  '{"max_lines": 50, "min_seconds_between_orders": 10}',
  'customer_order_limits(): 10 seconds between customer orders, 50 lines per order');

-- ===========================================================================
-- 2. A successful order (anon, table A, no open bill yet: C8)
-- ===========================================================================
select is(
  (select count(*)::int from public.bills where table_id = pg_temp.table_id('t54a-A')),
  0, 'table A has no bill before the first order');

select set_config('t54a.counts0', pg_temp.counts(), true);
select set_config('t54a.r1',
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(),
                '54a00000-0000-0000-0000-0000000000a1')::text, true);

select is(current_setting('t54a.r1')::jsonb - 'order_id', pg_temp.std_result(false),
  'anon orders กะเพราตับพิเศษ ×1 + ชาไทย ×2: items 70 and 50, order_total 120, replayed false');
select is(
  (select array_agg(k order by k) from jsonb_object_keys(current_setting('t54a.r1')::jsonb) k),
  array['items', 'order_id', 'order_total', 'replayed'],
  'the result has exactly order_id, replayed, items, order_total (no bill_id, table_id, token)');
select is(
  (select array_agg(distinct k order by k)
   from jsonb_array_elements(current_setting('t54a.r1')::jsonb -> 'items') i,
        jsonb_object_keys(i) k),
  array['item_name', 'line_total', 'quantity', 'variant_name'],
  'each item has exactly item_name, variant_name, quantity, line_total');

select is(
  (select jsonb_build_object('source', o.source, 'created_by', o.created_by,
                             'bill_status', b.status, 'bill_table', b.table_id)
   from public.orders o join public.bills b on b.id = o.bill_id
   where o.id = (current_setting('t54a.r1')::jsonb ->> 'order_id')::bigint),
  jsonb_build_object('source', 'customer', 'created_by', null,
                     'bill_status', 'open', 'bill_table', pg_temp.table_id('t54a-A')),
  'the order is a customer order with no staff, in an open bill of table A');
select is(
  (select count(*)::int from public.bills where table_id = pg_temp.table_id('t54a-A')),
  1, 'C8: the first order opened exactly one bill for table A');
select is(
  (select count(*)::int from public.status_events e
   join public.bills b on b.id = e.entity_id and e.entity_type = 'bill'
   where b.table_id = pg_temp.table_id('t54a-A') and e.to_status = 'open' and e.actor_id is null),
  1, 'C3: opening the bill is logged once, with no staff actor');
select is(
  (select jsonb_agg(jsonb_build_object('item', oi.item_name, 'variant', oi.variant_name,
                                       'quantity', oi.quantity, 'unit', p.unit_price,
                                       'line_total', p.line_total)
                    order by oi.id)
   from public.order_items oi join public.order_item_prices p on p.order_item_id = oi.id
   where oi.order_id = (current_setting('t54a.r1')::jsonb ->> 'order_id')::bigint),
  -- SPEC 6.7 / 6.5
  '[{"item": "กะเพรา", "variant": "ตับ", "quantity": 1, "unit": 70, "line_total": 70},
    {"item": "ชาไทย", "variant": "ราคาเดียว", "quantity": 2, "unit": 25, "line_total": 50}]'::jsonb,
  'saved lines and price copies: กะเพราตับพิเศษ 70, ชาไทย 25 × 2 = 50');
select is(
  (select jsonb_agg(oio.option_name)
   from public.order_item_options oio join public.order_items oi on oi.id = oio.order_item_id
   where oi.order_id = (current_setting('t54a.r1')::jsonb ->> 'order_id')::bigint),
  '["พิเศษ"]'::jsonb, 'the chosen option (พิเศษ) is copied');
select is(pg_temp.requests_of('t54a-A'), 1, 'one request row for table A');
do $$ begin
  perform set_config('t54a.req1', (
    select to_jsonb(q) - 'created_at'
    from (select request_id, table_id, order_id from public.customer_order_requests
          where request_id = '54a00000-0000-0000-0000-0000000000a1') q)::text, true);
exception when others then
  perform set_config('t54a.req1', 'error ' || sqlstate, true);
end $$;
select is(current_setting('t54a.req1', true)::text,
  jsonb_build_object('request_id', '54a00000-0000-0000-0000-0000000000a1',
                     'table_id', pg_temp.table_id('t54a-A'),
                     'order_id', (current_setting('t54a.r1')::jsonb ->> 'order_id')::bigint)::text,
  'the request row links the request id, table A and the new order');
select is(
  (select public.bill_total(b.id) from public.bills b where b.table_id = pg_temp.table_id('t54a-A')),
  120, 'bill_total of table A = 120 (from the copies)');

-- ===========================================================================
-- 3. Prices sent by the phone are never used; unknown keys
-- ===========================================================================
-- order_line_check reads only item_id, variant_id, quantity, dining, note;
-- an unknown key such as "price" is IGNORED (not rejected). This pins the
-- current behaviour; the saved price always comes from the database.
select is(
  (select to_jsonb(c) from public.order_line_check(
     pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1', '{"price": 1, "unit_price": 1, "line_total": 1}')) c),
  jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
                     'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
                     'quantity', 1, 'dining', 'dine_in', 'note', null),
  'order_line_check ignores unknown keys ("price", "unit_price", "line_total"): no error, same parsed line');

select set_config('t54a.r_price',
  pg_temp.place(pg_temp.token('t54a-B'),
    jsonb_build_array(
      pg_temp.line('กะเพรา', 'ตับ',
                   jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1') || '{"price_delta": 0}'),
                   '1', '{"price": 1, "unit_price": 1, "line_total": 1}'),
      pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '2', '{"price": 0, "line_total": 0}')),
    '54a00000-0000-0000-0000-0000000000b1')::text, true);
select is(current_setting('t54a.r_price')::jsonb - 'order_id', pg_temp.std_result(false),
  'prices sent in the lines are ignored: the result is 70 + 50 = 120');
select is(
  (select jsonb_agg(jsonb_build_array(p.unit_price, p.line_total) order by oi.id)
   from public.order_items oi join public.order_item_prices p on p.order_item_id = oi.id
   where oi.order_id = (current_setting('t54a.r_price')::jsonb ->> 'order_id')::bigint),
  -- SPEC 6.7 / 6.5
  '[[70, 70], [25, 50]]'::jsonb,
  'the saved price copies come from the database (70 / 25), not from the phone (1 / 0)');

-- ===========================================================================
-- 4. Rejections: reason code, and NO new row in any table (rule 6ง)
-- ===========================================================================
select set_config('t54a.counts', pg_temp.counts(), true);

select is(pg_temp.err(pg_temp.place(repeat('f', 32), pg_temp.std_lines(), gen_random_uuid())),
  '{"error": "P0001", "reason": "invalid_token"}'::jsonb, 'unknown token -> P0001 invalid_token');
select is(pg_temp.err(pg_temp.place('', pg_temp.std_lines(), gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_token_format"}'::jsonb, 'empty token -> 22023 invalid_token_format');
select is(pg_temp.err(pg_temp.place(null, pg_temp.std_lines(), gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_token_format"}'::jsonb, 'null token -> 22023 invalid_token_format');
select is(pg_temp.err(pg_temp.place(repeat('a', 65), pg_temp.std_lines(), gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_token_format"}'::jsonb, '65-character token -> 22023 invalid_token_format');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-off'), pg_temp.std_lines(), gen_random_uuid())),
  '{"error": "P0001", "reason": "invalid_token"}'::jsonb, 'token of a switched-off table -> P0001 invalid_token');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-was-dine-in'), pg_temp.std_lines(), gen_random_uuid())),
  '{"error": "P0001", "reason": "invalid_token"}'::jsonb, 'token of a table that is not dine-in -> P0001 invalid_token');
select is(pg_temp.err(pg_temp.place(repeat('f', 32), pg_temp.std_lines(), null)),
  '{"error": "P0001", "reason": "invalid_token"}'::jsonb, 'the token is checked first (bad token + null request id -> invalid_token)');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'token rejections wrote nothing');

select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'), pg_temp.std_lines(), null)),
  '{"error": "22023", "reason": "invalid_request_id"}'::jsonb, 'null request id -> 22023 invalid_request_id');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'), '[]', gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, 'empty array -> 22023 invalid_lines');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'), '{"item_id": 1}', gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, 'an object, not an array -> 22023 invalid_lines');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'), 'null', gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, 'JSON null -> 22023 invalid_lines');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'), null, gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, 'SQL null -> 22023 invalid_lines');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'),
    (select jsonb_agg(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')) from generate_series(1, 51)),
    gen_random_uuid())),
  '{"error": "22023", "reason": "invalid_lines"}'::jsonb, '51 lines -> 22023 invalid_lines');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'request id / lines rejections wrote nothing');

select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'),
    jsonb_build_array(pg_temp.line('t54a-หมด', 'ราคาเดียว', '[]', '1')), gen_random_uuid())),
  '{"error": "P0001", "reason": "item_unavailable"}'::jsonb, 'a dish that is switched off -> P0001 item_unavailable');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'),
    jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว',
                                   jsonb_build_array(pg_temp.opt('พิเศษ', 'พิเศษ', '1')), '1')),
    gen_random_uuid())),
  '{"error": "P0001", "reason": "option_not_on_item"}'::jsonb, 'an option that is not on the dish -> P0001 option_not_on_item');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'),
    jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '51')), gen_random_uuid())),
  '{"error": "22023", "reason": "quantity_over_max"}'::jsonb, '51 dishes on a line -> 22023 quantity_over_max (the price_line cap)');
-- Line 1 is good, line 2 fails in place_order Part D, after the bill was
-- opened and line 1 was written: everything must be undone.
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'),
    jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1'),
                      pg_temp.line('t54a-หมด', 'ราคาเดียว', '[]', '1')),
    gen_random_uuid())),
  '{"error": "P0001", "reason": "item_unavailable"}'::jsonb, 'good line 1 + switched-off line 2 -> P0001 item_unavailable');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'menu rejections wrote nothing (not even the bill line 1 opened)');
select is((select count(*)::int from public.bills where table_id = pg_temp.table_id('t54a-C')), 0,
  'table C still has no bill');

-- ===========================================================================
-- 5. The same request again (double tap / retry)
-- ===========================================================================
select set_config('t54a.counts', pg_temp.counts(), true);
select set_config('t54a.r1_again',
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(),
                '54a00000-0000-0000-0000-0000000000a1')::text, true);
select is(current_setting('t54a.r1_again')::jsonb,
  (current_setting('t54a.r1')::jsonb - 'replayed') || '{"replayed": true}',
  'same request id, same table -> the same order again (same order_id, items, total), replayed true');
select is(pg_temp.counts(), current_setting('t54a.counts'),
  'the replay wrote nothing (no order, no request row)');
select is(pg_temp.orders_of('t54a-A'), 1, 'table A still has exactly one order');

-- A replay reads the saved order: different lines with the same id still
-- answer with the saved order.
select is(
  pg_temp.place(pg_temp.token('t54a-A'),
                jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '5')),
                '54a00000-0000-0000-0000-0000000000a1') - 'order_id',
  pg_temp.std_result(true),
  'a replay answers with the SAVED order, whatever lines are sent with the same id');

-- As authenticated (a staff phone that opened the QR page) it works the same.
select is(
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(),
                '54a00000-0000-0000-0000-0000000000a1', 'authenticated') - 'order_id',
  pg_temp.std_result(true),
  'authenticated may call it too (replay of the same request)');

select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-C'), pg_temp.std_lines(),
                                    '54a00000-0000-0000-0000-0000000000a1')),
  '{"error": "P0001", "reason": "invalid_request_id"}'::jsonb,
  'the request id of table A sent with the token of table C -> P0001 invalid_request_id');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'invalid_request_id wrote nothing');

-- ===========================================================================
-- 6. Rate limit: 1 customer order per 10 seconds per table
-- ===========================================================================
-- Table A's order is "3.5 seconds old": a new request must wait 7 seconds
-- (10 - 3.5 = 6.5, rounded up).
select pg_temp.age_requests('t54a-A', 3.5);
select set_config('t54a.counts', pg_temp.counts(), true);
select is(
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000a2'),
  '{"error": "P0001", "reason": "too_soon", "detail": "7"}'::jsonb,
  'a new request 3.5 s after the last one -> P0001 too_soon, DETAIL "7" (seconds to wait, rounded up)');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'too_soon wrote nothing');

-- The replays in section 5 were not counted: the last request is still
-- the first one (3.5 s old), not one from a moment ago.
select is(pg_temp.requests_of('t54a-A'), 1, 'replays added no request row for table A');

-- Another table is not affected: B ordered (section 3) at about the same
-- moment as A; table E has never ordered.
select is(
  pg_temp.place(pg_temp.token('t54a-E'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000e1') - 'order_id',
  pg_temp.std_result(false),
  'table E orders while table A must wait: the limit is per table');

-- A staff order is not blocked by the limit and does not count.
-- (Waiter through staff_place_order, T4.3, right after E's customer order.)
set local role authenticated;
set local request.jwt.claim.sub = '54a54a54-0000-0000-0000-000000000001';
do $$ begin
  perform public.staff_place_order(
    (select id from public.tables where name = 't54a-E'),
    jsonb_build_array(jsonb_build_object(
      'item_id', (select i.id from public.menu_items i where i.name = 'ชาไทย'),
      'variant_id', (select v.id from public.menu_variants v join public.menu_items i on i.id = v.item_id
                     where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'),
      'options', '[]'::jsonb, 'quantity', 1)));
  perform set_config('t54a.staff_e', 'ok', true);
exception when others then
  perform set_config('t54a.staff_e', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;
select is(current_setting('t54a.staff_e', true), 'ok',
  'a waiter orders for table E right after its customer order: not blocked');
select is(pg_temp.orders_of('t54a-E'), 2, 'table E has 2 orders (customer + staff), same bill');
select is((select count(*)::int from public.bills where table_id = pg_temp.table_id('t54a-E')), 1,
  'table E: both orders went into one open bill');

-- Table F: a staff order first; the customer may order right away.
select ok((select po.order_id is not null
           from public.place_order(pg_temp.table_id('t54a-F'),
                                   jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')),
                                   '54a54a54-0000-0000-0000-000000000001') po),
  'a staff order on table F (place_order as postgres, staff id given)');
select is(
  pg_temp.place(pg_temp.token('t54a-F'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000f1') - 'order_id',
  pg_temp.std_result(false),
  'the customer of table F orders right after a staff order: staff orders do not count');

-- After the wait, the request that was refused succeeds (same id).
select pg_temp.age_requests('t54a-A', 7);   -- now 10.5 s old
select is(
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000a2') - 'order_id',
  pg_temp.std_result(false),
  'after 10 seconds the refused request id succeeds: a new order, replayed false');
select is(pg_temp.orders_of('t54a-A'), 2, 'table A now has 2 orders');
select is((select count(*)::int from public.bills where table_id = pg_temp.table_id('t54a-A')), 1,
  'table A: the second order went into the same open bill (C8)');
select is(pg_temp.requests_of('t54a-A'), 2, 'table A has 2 request rows');

-- Exactly at the limit: 10 seconds ago is allowed (>= 10 s), 9.5 is not.
select pg_temp.age_requests('t54a-A', 9.5);  -- the newest is 9.5 s old
select is(
  pg_temp.err(pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000a3')),
  '{"error": "P0001", "reason": "too_soon"}'::jsonb, '9.5 s after the last request -> too_soon');
select is(
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000a3') ->> 'detail',
  '1', 'DETAIL is rounded up: 0.5 s left -> "1"');
select pg_temp.age_requests('t54a-A', 0.6);  -- now 10.1 s old
select is(
  pg_temp.place(pg_temp.token('t54a-A'), pg_temp.std_lines(), '54a00000-0000-0000-0000-0000000000a3') -> 'replayed',
  'false'::jsonb, '10.1 s after the last request -> accepted');

-- ===========================================================================
-- 7. Line cap (50 accepted) and totals over the integer range
-- ===========================================================================
select is(
  pg_temp.place(pg_temp.token('t54a-C'),
    (select jsonb_agg(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1')) from generate_series(1, 50)),
    '54a00000-0000-0000-0000-0000000000c1') -> 'order_total',
  -- SPEC 6.5: ชาไทย 25; 50 lines × 25 = 1250
  '1250'::jsonb, '50 lines (the cap) are accepted: order_total 1250');

select set_config('t54a.counts', pg_temp.counts(), true);
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-G'),
    jsonb_build_array(pg_temp.line('t54a-ใหญ่', 'v1500m', '[]', '1'),
                      pg_temp.line('t54a-ใหญ่', 'v1500m', '[]', '1')),
    gen_random_uuid())),
  '{"error": "22023", "reason": "total_over_max"}'::jsonb,
  'two 1,500,000,000 lines: order total over the integer range -> 22023 total_over_max');
select is(pg_temp.err(pg_temp.place(pg_temp.token('t54a-G'),
    jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', '1'),
                      pg_temp.line('t54a-ใหญ่', 'v1000m', '[]', '3')),
    gen_random_uuid())),
  '{"error": "22023", "reason": "total_over_max"}'::jsonb,
  '1,000,000,000 × 3 overflows inside price_line (22003) -> 22023 total_over_max, not 22003');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'total_over_max wrote nothing');
select is(
  pg_temp.place(pg_temp.token('t54a-G'),
    jsonb_build_array(pg_temp.line('t54a-ใหญ่', 'v1500m', '[]', '1')),
    '54a00000-0000-0000-0000-0000000000d1') -> 'order_total',
  '1500000000'::jsonb, 'one 1,500,000,000 line fits: accepted');

-- ===========================================================================
-- 8. No direct access for customers or staff (42501), data unchanged (6ง)
-- ===========================================================================
select set_config('t54a.counts', pg_temp.counts(), true);

-- Each attempt records its SQLSTATE (or 'ok').
create function pg_temp.attempt(p_role text, p_sql text) returns text
language plpgsql as $$
begin
  begin
    execute format('set local role %I', p_role);
    perform set_config('request.jwt.claim.sub',
      case when p_role = 'authenticated' then '54a54a54-0000-0000-0000-000000000001' else '' end, true);
    execute p_sql;
    reset role;
    return 'ok';
  exception when others then
    return sqlstate;
  end;
end $$;

select is(pg_temp.attempt('anon', 'select * from public.customer_order_requests'), '42501',
  'anon cannot read customer_order_requests (42501)');
select is(pg_temp.attempt('authenticated', 'select * from public.customer_order_requests'), '42501',
  'a waiter (authenticated) cannot read customer_order_requests (42501)');
select is(pg_temp.attempt('anon', format(
    'insert into public.customer_order_requests (request_id, table_id, order_id) values (gen_random_uuid(), %s, %s)',
    pg_temp.table_id('t54a-B'), (current_setting('t54a.r_price')::jsonb ->> 'order_id'))), '42501',
  'anon cannot insert into customer_order_requests (42501)');
select is(pg_temp.attempt('authenticated', format(
    'insert into public.customer_order_requests (request_id, table_id, order_id) values (gen_random_uuid(), %s, %s)',
    pg_temp.table_id('t54a-B'), (current_setting('t54a.r_price')::jsonb ->> 'order_id'))), '42501',
  'a waiter cannot insert into customer_order_requests (42501)');
select is(pg_temp.attempt('anon',
    'update public.customer_order_requests set created_at = created_at - interval ''1 hour'''), '42501',
  'anon cannot update customer_order_requests (42501)');
select is(pg_temp.attempt('authenticated', 'delete from public.customer_order_requests'), '42501',
  'a waiter cannot delete from customer_order_requests (42501)');
select is(pg_temp.attempt('anon', format(
    'select public.place_order(%s, %L::jsonb)', pg_temp.table_id('t54a-B'), pg_temp.std_lines())), '42501',
  'anon cannot call place_order directly (42501)');
select is(pg_temp.attempt('authenticated', format(
    'select public.place_order(%s, %L::jsonb)', pg_temp.table_id('t54a-B'), pg_temp.std_lines())), '42501',
  'authenticated cannot call place_order directly either (42501)');
select is(pg_temp.attempt('anon', 'select public.customer_order_limits()'), '42501',
  'anon cannot call customer_order_limits (internal)');
select is(pg_temp.counts(), current_setting('t54a.counts'), 'the direct attempts changed nothing');

-- Rows are never deleted, not even by the owner.
select throws_ok(
  $$delete from public.customer_order_requests where table_id = pg_temp.table_id('t54a-B')$$,
  'P0001', 'customer_order_request_delete_forbidden',
  'delete is rejected for the owner too');
select throws_ok(
  $$truncate public.customer_order_requests$$,
  'P0001', 'customer_order_request_delete_forbidden',
  'truncate is rejected');

-- ===========================================================================
-- 9. Nothing outside our fixtures changed
-- ===========================================================================
select is(
  (select count(*)::int from public.bills b join public.tables t on t.id = b.table_id
   where t.name not like 't54a-%' and b.opened_at = now()),
  0, 'no bill was opened for any table outside the test tables');
select is(
  (select count(*)::int from public.orders o join public.bills b on b.id = o.bill_id
   join public.tables t on t.id = b.table_id
   where t.name like 't54a-%' and o.source = 'customer'),
  pg_temp.requests_of('t54a-A') + pg_temp.requests_of('t54a-B') + pg_temp.requests_of('t54a-C')
  + pg_temp.requests_of('t54a-E') + pg_temp.requests_of('t54a-F') + pg_temp.requests_of('t54a-G'),
  'every customer order of the test tables has exactly one request row');

select * from finish();
rollback;
