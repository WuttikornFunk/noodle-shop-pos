-- T3.3: placing an order into a bill + bill total + price copies (RED).
-- The functions come in T3.4. Run with: npm run test:db
--
-- Contracts under test (agreed with the owner before T3.3):
--
-- (A) public.price_line gets a cap of 50 dishes per line (owner's choice ข).
--     p_quantity > 50 -> 22023 quantity_over_max (checked in Part A, right
--     after invalid_quantity). 04_price_line_test.sql stays unchanged.
--
-- (B) public.place_order(p_table_id bigint, p_lines jsonb,
--                        p_staff_user_id uuid default null)
--     returns table (bill_id bigint, order_id bigint)
--   * p_staff_user_id null  = customer order (orders.source 'customer');
--     not null = staff order (source 'staff'): must be an ACTIVE staff row
--     with role waiter or manager (3ก: kitchen does not take orders);
--     created_by_name = display_name at that moment.
--   * p_lines = non-empty JSON array of
--       {"item_id", "variant_id", "options" (same format as price_line),
--        "quantity", "dining" ('dine_in' default | 'takeaway'),
--        "note" (optional)}
--   * locks the table row, needs an existing active table, reuses the
--     table's open bill or opens a new one (C8) and logs it in
--     status_events (bill: null -> open, who); one orders row; each line is
--     checked and priced by price_line ONLY, then order_items,
--     order_item_options and order_item_prices are written as copies.
--   * price_detail format (contract of this test):
--       {"variant": {"name": <variant name>, "price": <variant price>},
--        "options": [{"group_name", "name", "price_delta", "quantity"}, ...]}
--     ("options": [] when the dish has no options)
--   * all or nothing: a failure on any line leaves no row behind, not even
--     the bill it just opened.
--   * internal: security invoker, search_path = '', no execute for
--     anon / authenticated (T5.4 / T7.2 wrap it after checking who calls).
--
-- (C) public.bill_total(p_bill_id bigint) returns integer
--   * sum of order_item_prices.line_total of the bill's dishes with
--     order_items.status = 'active'; reads the copies only, never the menu.
--     Empty bill = 0. Stable, security invoker, no execute for
--     anon / authenticated.
--
-- Rejections: the error message is EXACTLY one reason code.
--   22023  invalid_lines     p_lines not a non-empty array, an element is not
--                            an object, or item_id / variant_id is not a
--                            whole JSON number
--          invalid_quantity  quantity missing, not a JSON number, decimal
--                            (rule 6จ: rejected, never rounded) or <= 0
--          quantity_over_max quantity > 50 (A)
--          invalid_dining    dining not 'dine_in' / 'takeaway'
--          invalid_note      note not a string, blank, or > 100 characters
--   P0001  table_not_found, table_inactive, staff_not_allowed,
--          bill_not_found (bill_total)
--   line errors from price_line pass through unchanged
--   (e.g. P0001 variant_not_sold, P0001 option_unavailable).
--
-- Expected money values are literals from SPEC.md section 6 ("ฉบับยืนยัน
-- แล้ว 14 พ.ย. 2026"), with the source in a comment; never computed here.
-- Menu rows and tables come from the real migrations, looked up by name
-- with helpers that raise when the name is not found exactly once.
--
-- pgTAP notes: place_order / bill_total are called through pg_temp helpers
-- that catch errors, so each case fails on its own while the functions do
-- not exist. A caught error rolls back everything done inside the helper's
-- block (a subtransaction), so the "row counts unchanged" checks prove that
-- the function did not swallow the error and keep partial rows; they cannot
-- prove what a client sees across a network call (left for Vitest).
--
-- This file is expected to FAIL until T3.4.
begin;
select plan(90);

-- ---------------------------------------------------------------------------
-- Fixtures: staff (T1.3). Rolled back with the test.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('33333333-0000-0000-0000-000000000001', 't33-waiter@test.local'),
  ('33333333-0000-0000-0000-000000000002', 't33-manager@test.local'),
  ('33333333-0000-0000-0000-000000000003', 't33-kitchen@test.local'),
  ('33333333-0000-0000-0000-000000000004', 't33-inactive@test.local'),
  ('33333333-0000-0000-0000-000000000005', 't33-not-staff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('33333333-0000-0000-0000-000000000001', 'waiter',  'T33 Waiter',   true),
  ('33333333-0000-0000-0000-000000000002', 'manager', 'T33 Manager',  true),
  ('33333333-0000-0000-0000-000000000003', 'kitchen', 'T33 Kitchen',  true),
  ('33333333-0000-0000-0000-000000000004', 'waiter',  'T33 Inactive', false);
-- ...0005 is a logged-in user with NO staff row.

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp). Look-ups raise when the name is not found exactly once,
-- so a typo can never make a rejection test pass.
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

create function pg_temp.table_id(p_table text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.tables where name = p_table;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: table % not found exactly once', p_table;
end $$;

-- The open bill of a table, or null if it has none (at most one can exist:
-- bills_one_open_per_table). Null rather than an error, so that while
-- place_order does not exist each case still fails on its own instead of
-- aborting the file. The table name itself is still looked up strictly.
create function pg_temp.open_bill(p_table text) returns bigint
language plpgsql as $$
begin
  return (select b.id from public.bills b
          where b.table_id = pg_temp.table_id(p_table) and b.status = 'open');
end $$;

-- An id stored with set_config, or null if nothing was stored yet (same
-- reason as above). Not for use inside the anon / authenticated blocks:
-- those roles cannot execute pg_temp functions.
create function pg_temp.cur(p_name text) returns bigint
language sql as $$
  select nullif(current_setting(p_name, true), '')::bigint
$$;

-- One element of a line's "options".
create function pg_temp.opt(p_group text, p_option text, p_quantity integer) returns jsonb
language sql as $$
  select jsonb_build_object('option_id', pg_temp.option_id(p_group, p_option),
                            'quantity', p_quantity)
$$;

-- One element of p_lines. p_extra adds / overrides keys (dining, note, ...).
create function pg_temp.line(p_item text, p_variant text, p_options jsonb,
                             p_quantity integer, p_extra jsonb default '{}')
returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity) || p_extra
$$;

-- Row counts of every table place_order may write.
create function pg_temp.counts() returns text
language plpgsql as $$
begin
  return format('bills=%s orders=%s items=%s options=%s prices=%s events=%s',
    (select count(*) from public.bills),
    (select count(*) from public.orders),
    (select count(*) from public.order_items),
    (select count(*) from public.order_item_options),
    (select count(*) from public.order_item_prices),
    (select count(*) from public.status_events));
end $$;

-- Calls place_order. Returns 'ok' and stores the returned ids in
-- t33.bill / t33.order, or returns '<SQLSTATE> <message>'.
create function pg_temp.place(p_table_id bigint, p_lines jsonb,
                              p_staff uuid default null) returns text
language plpgsql as $$
declare r record; n integer := 0;
begin
  for r in select * from public.place_order(p_table_id, p_lines, p_staff) loop
    n := n + 1;
    perform set_config('t33.bill',  r.bill_id::text,  true);
    perform set_config('t33.order', r.order_id::text, true);
  end loop;
  if n <> 1 then
    return format('%s rows returned', n);
  end if;
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

-- A call that must be rejected: returns '<SQLSTATE> <message>', plus a
-- complaint if any row count differs afterwards (SPEC 10: look at the
-- data after the attempt).
create function pg_temp.reject(p_table_id bigint, p_lines jsonb,
                               p_staff uuid default null) returns text
language plpgsql as $$
declare v_before text := pg_temp.counts(); v_result text; v_after text;
begin
  v_result := pg_temp.place(p_table_id, p_lines, p_staff);
  v_after := pg_temp.counts();
  if v_after <> v_before then
    v_result := v_result || format(' / rows changed: %s -> %s', v_before, v_after);
  end if;
  return v_result;
end $$;

-- Calls bill_total; returns the total as text or '<SQLSTATE> <message>'.
create function pg_temp.total(p_bill_id bigint) returns text
language plpgsql as $$
begin
  return public.bill_total(p_bill_id)::text;
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

-- The order_items row of an order, found by copied item name. A null order
-- (no order placed yet, e.g. the red run) gives null; for a real order the
-- dish must exist exactly once.
create function pg_temp.dish(p_order bigint, p_item text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  if p_order is null then
    return null;
  end if;
  select i.id into strict v from public.order_items i
  where i.order_id = p_order and i.item_name = p_item;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: order % has no single dish %', p_order, p_item;
end $$;

-- ===========================================================================
-- Structure
-- ===========================================================================
select has_function('public', 'place_order', array['bigint', 'jsonb', 'uuid'],
  'public.place_order(bigint, jsonb, uuid) exists');

select is(
  pg_get_function_arguments(to_regprocedure('public.place_order(bigint,jsonb,uuid)')),
  'p_table_id bigint, p_lines jsonb, p_staff_user_id uuid DEFAULT NULL::uuid',
  'place_order arguments: p_staff_user_id defaults to null (customer order)');

select is(
  pg_get_function_result(to_regprocedure('public.place_order(bigint,jsonb,uuid)')),
  'TABLE(bill_id bigint, order_id bigint)',
  'place_order returns table (bill_id bigint, order_id bigint)');

select is(
  (select format('secdef=%s volatile=%s config=%s', p.prosecdef::text, p.provolatile, p.proconfig)
   from pg_proc p where p.oid = to_regprocedure('public.place_order(bigint,jsonb,uuid)')),
  'secdef=false volatile=v config={"search_path=\"\""}',
  'place_order is security invoker, volatile, search_path = ''''');

select has_function('public', 'bill_total', array['bigint'],
  'public.bill_total(bigint) exists');

select is(
  pg_get_function_result(to_regprocedure('public.bill_total(bigint)')),
  'integer',
  'bill_total returns integer (whole baht)');

select is(
  (select format('secdef=%s volatile=%s config=%s', p.prosecdef::text, p.provolatile, p.proconfig)
   from pg_proc p where p.oid = to_regprocedure('public.bill_total(bigint)')),
  'secdef=false volatile=s config={"search_path=\"\""}',
  'bill_total is security invoker, stable, search_path = ''''');

-- ===========================================================================
-- (A) price_line: at most 50 dishes per line (owner's choice ข)
-- ===========================================================================
select is(
  (select format('unit=%s total=%s', unit_price, line_total)
   from public.price_line(pg_temp.item_id('กะเพรา'),
                          pg_temp.variant_id('กะเพรา', 'หมูสับ'), '[]', 50)),
  -- SPEC 6.6: กะเพรา หมูสับ 60; 50 dishes -> 3000
  'unit=60 total=3000',
  'price_line: กะเพรา หมูสับ x 50 dishes is allowed (unit 60, total 3000)');

select throws_ok(
  $$ select * from public.price_line(pg_temp.item_id('กะเพรา'),
                                     pg_temp.variant_id('กะเพรา', 'หมูสับ'), '[]', 51) $$,
  '22023', 'quantity_over_max',
  'price_line: 51 dishes is rejected (quantity_over_max)');

select throws_ok(
  $$ select * from public.price_line(pg_temp.item_id('กะเพรา'),
                                     pg_temp.variant_id('กะเพรา', 'หมูสับ'), '[]', 2147483647) $$,
  '22023', 'quantity_over_max',
  'price_line: a huge dish count gets quantity_over_max, not integer overflow 22003');

-- ===========================================================================
-- (T3.3) Several dishes, several rounds, one bill (SPEC 4.1 ข้อ 5, C8)
-- ===========================================================================
select is(
  (select count(*)::int from public.bills where table_id = pg_temp.table_id('โต๊ะ 1')),
  0,
  'precondition: โต๊ะ 1 has no bill yet');

-- Round 1 (customer): กะเพรา หมูสับ x2 + ชาไทย
select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 1'), jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 2),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))),
  'ok',
  'round 1 at โต๊ะ 1: กะเพรา หมูสับ x2 + ชาไทย is accepted');

select set_config('t33.t1_bill',   current_setting('t33.bill', true),  true);
select set_config('t33.t1_order1', current_setting('t33.order', true), true);

select is(
  current_setting('t33.t1_bill', true),
  (select b.id::text from public.bills b
   where b.table_id = pg_temp.table_id('โต๊ะ 1') and b.status = 'open'),
  'round 1 opened a new open bill for โต๊ะ 1 and returned its id');

select is(
  pg_temp.total(pg_temp.cur('t33.t1_bill')),
  -- SPEC 6.6 กะเพรา หมูสับ 60 x 2 = 120; SPEC 6.5 ชาไทย 25; 120 + 25 = 145
  '145',
  'bill_total after round 1 = 145');

select is(
  (select format('%s/%s/%s', (o.bill_id = pg_temp.cur('t33.t1_bill'))::text,
                 o.source, coalesce(o.created_by::text, '<null>'))
   from public.orders o where o.id = pg_temp.cur('t33.t1_order1')),
  'true/customer/<null>',
  'round 1 is one customer order on that bill, nobody named');

-- Round 2 (customer): ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว
select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 1'), jsonb_build_array(
    pg_temp.line('ข้าวไก่ตุ๋น', 'พิเศษ',
                 jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', 1)), 1))),
  'ok',
  'round 2 at โต๊ะ 1: ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว is accepted');

select set_config('t33.t1_order2', current_setting('t33.order', true), true);

select is(
  current_setting('t33.bill', true),
  current_setting('t33.t1_bill', true),
  'round 2 went into the SAME bill (same bill_id returned)');

select is(
  pg_temp.total(pg_temp.cur('t33.t1_bill')),
  -- 145 (round 1) + SPEC 6.7: 65 + 30 x 2 + 10 = 135 -> 280
  '280',
  'bill_total after round 2 = 280');

select is(
  (select format('bills=%s orders=%s',
     (select count(*) from public.bills where table_id = pg_temp.table_id('โต๊ะ 1')),
     (select count(*) from public.orders where bill_id = pg_temp.cur('t33.t1_bill')))),
  'bills=1 orders=2',
  'โต๊ะ 1 still has one bill, now with two orders');

-- status_events: opening the bill logs one event; ordering more does not.
select is(
  (select string_agg(format('%s>%s actor=%s/%s', coalesce(e.from_status, 'null'), e.to_status,
                            coalesce(e.actor_id::text, 'null'), coalesce(e.actor_name, 'null')),
                     '; ' order by e.id)
   from public.status_events e
   where e.entity_type = 'bill' and e.entity_id = pg_temp.cur('t33.t1_bill')),
  'null>open actor=null/null',
  'exactly one bill event (null -> open, customer = no actor), none added by round 2');

-- ===========================================================================
-- Copies at sale time (SPEC 5)
-- ===========================================================================
select is(
  (select format('%s/%s/%s/%s/%s/%s', i.item_name, i.variant_name, i.quantity, i.dining,
                 coalesce(i.note, '<null>'), i.status)
   from public.order_items i
   where i.id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')),
  'ข้าวไก่ตุ๋น/พิเศษ/1/dine_in/<null>/active',
  'dish copies item and variant names; dining defaults to dine_in; no note; active');

select is(
  (select format('%s/%s', (i.menu_item_id = pg_temp.item_id('ข้าวไก่ตุ๋น'))::text,
                 (i.variant_id = pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'))::text)
   from public.order_items i
   where i.id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')),
  'true/true',
  'dish keeps the menu links (for reports)');

select is(
  (select format('%s:%s x%s link=%s', o.group_name, o.option_name, o.quantity,
                 (o.option_id = pg_temp.option_id('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม'))::text)
   from public.order_item_options o
   where o.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')
     and o.option_name = 'ไก่ตุ๋นเพิ่ม'),
  'ไก่ตุ๋นเพิ่ม:ไก่ตุ๋นเพิ่ม x2 link=true',
  'option copy: group / option names, 2 pieces of ไก่ตุ๋นเพิ่ม');

select is(
  (select format('%s:%s x%s link=%s', o.group_name, o.option_name, o.quantity,
                 (o.option_id = pg_temp.option_id('ไข่', 'ไข่ดาว'))::text)
   from public.order_item_options o
   where o.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')
     and o.option_name = 'ไข่ดาว'),
  'ไข่:ไข่ดาว x1 link=true',
  'option copy: group / option names, 1 ไข่ดาว');

select is(
  (select count(*)::int from public.order_item_options o
   where o.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')),
  2,
  'exactly the two chosen options are copied');

select is(
  (select format('qty=%s unit=%s total=%s', p.quantity, p.unit_price, p.line_total)
   from public.order_item_prices p
   where p.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')),
  -- SPEC 6.7: 65 + 30 x 2 + 10 = 135
  'qty=1 unit=135 total=135',
  'price copy of ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว = 135');

select is(
  (select p.price_detail -> 'variant'
   from public.order_item_prices p
   where p.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')),
  -- SPEC 6.3: ข้าวไก่ตุ๋น พิเศษ 65
  '{"name": "พิเศษ", "price": 65}'::jsonb,
  'price_detail copies the variant name and price (65)');

select is(
  (select format('n=%s egg=%s chicken=%s',
     jsonb_array_length(p.price_detail -> 'options'),
     -- SPEC 6.6 / 6.3: ไข่ดาว +10, 1 piece
     (p.price_detail @> '{"options": [{"group_name": "ไข่", "name": "ไข่ดาว", "price_delta": 10, "quantity": 1}]}')::text,
     -- SPEC 6.3: ไก่ตุ๋นเพิ่ม +30, 2 pieces
     (p.price_detail @> '{"options": [{"group_name": "ไก่ตุ๋นเพิ่ม", "name": "ไก่ตุ๋นเพิ่ม", "price_delta": 30, "quantity": 2}]}')::text)
   from public.order_item_prices p
   where p.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order2'), 'ข้าวไก่ตุ๋น')),
  'n=2 egg=true chicken=true',
  'price_detail copies each option price used (ไข่ดาว +10 x1, ไก่ตุ๋นเพิ่ม +30 x2)');

select is(
  (select format('item_qty=%s price_qty=%s unit=%s total=%s', i.quantity, p.quantity,
                 p.unit_price, p.line_total)
   from public.order_items i join public.order_item_prices p on p.order_item_id = i.id
   where i.id = pg_temp.dish(pg_temp.cur('t33.t1_order1'), 'กะเพรา')),
  -- SPEC 6.6: หมูสับ 60, 2 dishes -> 120
  'item_qty=2 price_qty=2 unit=60 total=120',
  'กะเพรา x2: quantity on the price row equals the dish (unit 60, total 120)');

select is(
  (select p.price_detail
   from public.order_item_prices p
   where p.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order1'), 'ชาไทย')),
  -- SPEC 6.5: ชาไทย 25, no options
  '{"variant": {"name": "ราคาเดียว", "price": 25}, "options": []}'::jsonb,
  'price_detail of a dish without options: variant copy and empty options list');

-- ===========================================================================
-- Empty bill, unknown bill
-- ===========================================================================
insert into public.bills (table_id, status) values (pg_temp.table_id('โต๊ะ 3'), 'open');

select is(pg_temp.total(pg_temp.open_bill('โต๊ะ 3')), '0',
  'bill_total of a bill with no orders = 0');

select is(pg_temp.total((select coalesce(max(id), 0) + 1000 from public.bills)),
  'P0001 bill_not_found',
  'bill_total of a bill that does not exist is rejected (bill_not_found)');

select is(pg_temp.total(null), 'P0001 bill_not_found',
  'bill_total(null) is rejected (bill_not_found)');

-- ===========================================================================
-- Dine in / takeaway: same price (SPEC has no takeaway charge)
-- ===========================================================================
select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 4'), jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"dining": "dine_in"}'),
    pg_temp.line('กะเพรา', 'ไก่',    '[]', 1, '{"dining": "takeaway"}'))),
  'ok',
  'โต๊ะ 4: one dish eaten here and one taken away in the same order');

select is(
  (select string_agg(format('%s=%s', i.dining, p.line_total), ';' order by i.dining)
   from public.order_items i join public.order_item_prices p on p.order_item_id = i.id
   where i.order_id = pg_temp.cur('t33.order')),
  -- SPEC 6.6: หมูสับ 60, ไก่ 60; SPEC 4.1: no takeaway charge
  'dine_in=60;takeaway=60',
  'dine_in and takeaway dishes cost the same (60 each)');

select is(pg_temp.total(pg_temp.open_bill('โต๊ะ 4')),
  -- 60 + 60
  '120',
  'bill_total of โต๊ะ 4 = 120');

-- ===========================================================================
-- Cancelled dishes are not counted
-- ===========================================================================
update public.order_items
set status = 'cancelled', cancel_reason = 'T33 ลูกค้าเปลี่ยนใจ',
    cancelled_by = '33333333-0000-0000-0000-000000000001',
    cancelled_by_name = 'T33 Waiter', cancelled_at = now()
where id = pg_temp.dish(pg_temp.cur('t33.t1_order1'), 'ชาไทย');

select is(pg_temp.total(pg_temp.cur('t33.t1_bill')),
  -- 280 - ชาไทย 25 (SPEC 6.5) = 255
  '255',
  'cancelling ชาไทย (25) lowers โต๊ะ 1 to 255');

-- ===========================================================================
-- Menu price edited after ordering (SPEC 5: copies; new price for new orders)
-- ===========================================================================
update public.menu_variants set price = 65
where id = pg_temp.variant_id('กะเพรา', 'หมูสับ');

select is(pg_temp.total(pg_temp.cur('t33.t1_bill')),
  '255',
  'after กะเพรา หมูสับ goes 60 -> 65, the existing bill total stays 255');

select is(
  (select format('unit=%s variant_price=%s', p.unit_price, p.price_detail #>> '{variant,price}')
   from public.order_item_prices p
   where p.order_item_id = pg_temp.dish(pg_temp.cur('t33.t1_order1'), 'กะเพรา')),
  'unit=60 variant_price=60',
  'the old dish keeps its copied price 60');

select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 1'), jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1))),
  'ok',
  'round 3 at โต๊ะ 1 after the price change is accepted');

select is(
  (select format('unit=%s variant_price=%s', p.unit_price, p.price_detail #>> '{variant,price}')
   from public.order_item_prices p
   where p.order_item_id = pg_temp.dish(pg_temp.cur('t33.order'), 'กะเพรา')),
  -- new price set by this test: 65
  'unit=65 variant_price=65',
  'the new dish uses the new price 65');

select is(pg_temp.total(pg_temp.cur('t33.t1_bill')),
  -- 255 + 65
  '320',
  'โต๊ะ 1 total after round 3 = 320');

update public.menu_variants set price = 60
where id = pg_temp.variant_id('กะเพรา', 'หมูสับ');

-- ===========================================================================
-- All or nothing: a failing line leaves no rows (not even a new bill)
-- ===========================================================================
select is(
  (select count(*)::int from public.bills where table_id = pg_temp.table_id('โต๊ะ 5')),
  0,
  'precondition: โต๊ะ 5 has no bill');

-- Line 3: ต้มยำรวมมิตร is not sold as กะเพรา's หมูสับ variant.
select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 5'), jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1),
    jsonb_build_object('item_id', pg_temp.item_id('ต้มยำรวมมิตร'),
                       'variant_id', pg_temp.variant_id('กะเพรา', 'หมูสับ'),
                       'options', '[]'::jsonb, 'quantity', 1))),
  'P0001 variant_not_sold',
  '3 lines, line 3 not sold: variant_not_sold passes through, no bill / order / dish / event left');

-- Line 2: ไข่ดาว switched off (sold out).
update public.options set is_available = false where id = pg_temp.option_id('ไข่', 'ไข่ดาว');

select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 5'), jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1),
    pg_temp.line('กะเพรา', 'หมูสับ', jsonb_build_array(pg_temp.opt('ไข่', 'ไข่ดาว', 1)), 1),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))),
  'P0001 option_unavailable',
  'line 2 with a sold-out option: option_unavailable passes through, no rows left');

update public.options set is_available = true where id = pg_temp.option_id('ไข่', 'ไข่ดาว');

-- Same on a table that already has an open bill: the bill stays, nothing added.
select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 1'), jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1),
    jsonb_build_object('item_id', pg_temp.item_id('ต้มยำรวมมิตร'),
                       'variant_id', pg_temp.variant_id('กะเพรา', 'หมูสับ'),
                       'options', '[]'::jsonb, 'quantity', 1))),
  'P0001 variant_not_sold',
  'failing order on โต๊ะ 1 (bill already open) adds no order / dish');

select is(pg_temp.total(pg_temp.cur('t33.t1_bill')), '320',
  'โต๊ะ 1 total unchanged (320) after the failed order');

-- ===========================================================================
-- Staff orders (SPEC 4.2, 3ก)
-- ===========================================================================
select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 2'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)),
    '33333333-0000-0000-0000-000000000001'),
  'ok',
  'waiter orders for a customer at โต๊ะ 2');

select set_config('t33.t2_bill', current_setting('t33.bill', true), true);

select is(
  (select format('%s/%s/%s', o.source, o.created_by, o.created_by_name)
   from public.orders o where o.id = pg_temp.cur('t33.order')),
  'staff/33333333-0000-0000-0000-000000000001/T33 Waiter',
  'waiter order: source staff, who pressed is recorded with the name at that moment');

select is(
  (select string_agg(format('%s>%s actor=%s/%s', coalesce(e.from_status, 'null'), e.to_status,
                            e.actor_id, e.actor_name), '; ' order by e.id)
   from public.status_events e
   where e.entity_type = 'bill' and e.entity_id = pg_temp.cur('t33.t2_bill')),
  'null>open actor=33333333-0000-0000-0000-000000000001/T33 Waiter',
  'the bill opened by the waiter is logged with the waiter as actor');

select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 2'),
    jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1)),
    '33333333-0000-0000-0000-000000000002'),
  'ok',
  'manager can order too (3ก: manager does what waiter does)');

select is(
  (select format('%s/%s/%s same_bill=%s', o.source, o.created_by, o.created_by_name,
                 (o.bill_id = pg_temp.cur('t33.t2_bill'))::text)
   from public.orders o where o.id = pg_temp.cur('t33.order')),
  'staff/33333333-0000-0000-0000-000000000002/T33 Manager same_bill=true',
  'manager order: source staff, name recorded, same bill of โต๊ะ 2');

select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)),
    '33333333-0000-0000-0000-000000000003'),
  'P0001 staff_not_allowed',
  'kitchen cannot take orders (staff_not_allowed), no rows');

select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)),
    '33333333-0000-0000-0000-000000000004'),
  'P0001 staff_not_allowed',
  'deactivated waiter account cannot order (staff_not_allowed), no rows');

select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)),
    '33333333-0000-0000-0000-000000000005'),
  'P0001 staff_not_allowed',
  'a logged-in user who is not staff cannot order as staff (staff_not_allowed), no rows');

select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)),
    '33333333-9999-9999-9999-999999999999'),
  'P0001 staff_not_allowed',
  'an unknown uuid cannot order as staff (staff_not_allowed), no rows');

-- ===========================================================================
-- Tables (T4.1, C8)
-- ===========================================================================
select is(
  pg_temp.reject((select max(id) + 1000 from public.tables),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1))),
  'P0001 table_not_found',
  'unknown table is rejected (table_not_found), no rows');

select is(
  pg_temp.reject(null, jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1))),
  'P0001 table_not_found',
  'null table is rejected (table_not_found), no rows');

update public.tables set is_active = false where id = pg_temp.table_id('โต๊ะ 6');
select is(
  pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1))),
  'P0001 table_inactive',
  'table switched off (is_active = false) is rejected (table_inactive), no rows');
update public.tables set is_active = true where id = pg_temp.table_id('โต๊ะ 6');

select is(
  pg_temp.place(pg_temp.table_id('ห่อกลับ 1'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"dining": "takeaway"}')),
    '33333333-0000-0000-0000-000000000001'),
  'ok',
  'waiter orders at takeaway slot ห่อกลับ 1 (SPEC 4.3)');

select is(
  (select format('%s/%s/%s', t.name, b.status, (b.id <> all (array[
            pg_temp.cur('t33.t1_bill'), pg_temp.cur('t33.t2_bill')]))::text)
   from public.bills b join public.tables t on t.id = b.table_id
   where b.id = pg_temp.cur('t33.bill')),
  'ห่อกลับ 1/open/true',
  'ห่อกลับ 1 gets its own open bill');

-- C8: after โต๊ะ 2's bill is paid, the next order opens a new bill.
-- (T3.10, owner's rule: a bill becomes paid only when it has a
-- payment that is not voided, so the fixture records one first. The
-- expected values below are unchanged.)
insert into public.payments (bill_id, method, amount_due, received_by, received_by_name)
values (pg_temp.cur('t33.t2_bill'), 'transfer', public.bill_total(pg_temp.cur('t33.t2_bill')),
        '33333333-0000-0000-0000-000000000001', 'T33 Waiter');
update public.bills set status = 'paid', closed_at = now()
where id = pg_temp.cur('t33.t2_bill');

select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 2'),
    jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))),
  'ok',
  'customer orders at โต๊ะ 2 after its bill was paid');

select is(
  (select format('new_bill=%s new_status=%s old_status=%s bills_at_table=%s',
     (pg_temp.cur('t33.bill') <> pg_temp.cur('t33.t2_bill'))::text,
     (select status from public.bills where id = pg_temp.cur('t33.bill')),
     (select status from public.bills where id = pg_temp.cur('t33.t2_bill')),
     (select count(*) from public.bills where table_id = pg_temp.table_id('โต๊ะ 2')))),
  'new_bill=true new_status=open old_status=paid bills_at_table=2',
  'C8: a new open bill was opened; the paid bill is untouched');

select is(pg_temp.total(pg_temp.cur('t33.bill')),
  -- SPEC 6.5: ชาไทย 25
  '25',
  'the new bill of โต๊ะ 2 holds only the new order (25)');

select is(
  (select count(*)::int from public.status_events e
   where e.entity_type = 'bill' and e.entity_id = pg_temp.cur('t33.bill')
     and e.from_status is null and e.to_status = 'open'),
  1,
  'the new bill of โต๊ะ 2 has its own open event');

-- ===========================================================================
-- Request format (22023), checked on โต๊ะ 6 (no bill)
-- ===========================================================================
select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'), '[]'),
  '22023 invalid_lines', 'empty p_lines is rejected (invalid_lines)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)),
  '22023 invalid_lines', 'p_lines that is an object, not an array, is rejected (invalid_lines)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'), null),
  '22023 invalid_lines', 'null p_lines is rejected (invalid_lines)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'), '[1]'),
  '22023 invalid_lines', 'a line that is not an object is rejected (invalid_lines)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1) - 'item_id')),
  '22023 invalid_lines', 'a line without item_id is rejected (invalid_lines)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1)
      || jsonb_build_object('variant_id', pg_temp.variant_id('กะเพรา', 'หมูสับ')::text))),
  '22023 invalid_lines', 'variant_id given as a JSON string is rejected (invalid_lines)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"quantity": 1.5}'))),
  '22023 invalid_quantity', 'rule 6จ: 1.5 dishes is rejected, not rounded (invalid_quantity)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"quantity": "2"}'))),
  '22023 invalid_quantity', 'dish count given as a JSON string is rejected (invalid_quantity)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1) - 'quantity')),
  '22023 invalid_quantity', 'a line without quantity is rejected (invalid_quantity)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 0))),
  '22023 invalid_quantity', '0 dishes is rejected (invalid_quantity)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 51))),
  '22023 quantity_over_max', '51 dishes in one line is rejected (quantity_over_max)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"dining": "delivery"}'))),
  '22023 invalid_dining', 'dining "delivery" is rejected (invalid_dining)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"dining": 1}'))),
  '22023 invalid_dining', 'dining that is not a string is rejected (invalid_dining)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1,
      jsonb_build_object('note', repeat('ก', 101))))),
  '22023 invalid_note', 'a note of 101 characters is rejected (invalid_note)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"note": "   "}'))),
  '22023 invalid_note', 'a blank note is rejected (invalid_note)');

select is(pg_temp.reject(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1, '{"note": 5}'))),
  '22023 invalid_note', 'a note that is not a string is rejected (invalid_note)');

select is(
  pg_temp.place(pg_temp.table_id('โต๊ะ 6'),
    jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1,
      jsonb_build_object('note', repeat('ก', 100))))),
  'ok',
  'a note of exactly 100 Thai characters is accepted');

select is(
  (select format('len=%s same=%s', char_length(i.note), (i.note = repeat('ก', 100))::text)
   from public.order_items i where i.id = pg_temp.dish(pg_temp.cur('t33.order'), 'กะเพรา')),
  'len=100 same=true',
  'the 100-character note is stored as sent');

-- ===========================================================================
-- Access: internal functions (rule 6ค). Attempts run as anon / authenticated
-- in DO blocks; results are checked as postgres afterwards.
-- ===========================================================================
select set_config('t33.lines', jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1))::text, true);
select set_config('t33.t6', pg_temp.table_id('โต๊ะ 6')::text, true);
select set_config('t33.kp_item', pg_temp.item_id('กะเพรา')::text, true);
select set_config('t33.kp_variant', pg_temp.variant_id('กะเพรา', 'หมูสับ')::text, true);
select set_config('t33.before', pg_temp.counts(), true);

set local role anon;
do $$
begin
  perform * from public.place_order(nullif(current_setting('t33.t6', true), '')::bigint,
                                    current_setting('t33.lines')::jsonb, null);
  perform set_config('t33.anon_place', 'no error', true);
exception when others then
  perform set_config('t33.anon_place', sqlstate, true);
end $$;
do $$
begin
  perform public.bill_total(nullif(current_setting('t33.t1_bill', true), '')::bigint);
  perform set_config('t33.anon_total', 'no error', true);
exception when others then
  perform set_config('t33.anon_total', sqlstate, true);
end $$;
do $$
declare r record;
begin
  select * into strict r from public.price_line(nullif(current_setting('t33.kp_item', true), '')::bigint,
                                                nullif(current_setting('t33.kp_variant', true), '')::bigint, '[]', 1);
  perform set_config('t33.anon_price', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t33.anon_price', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '33333333-0000-0000-0000-000000000001';
do $$
begin
  perform * from public.place_order(nullif(current_setting('t33.t6', true), '')::bigint,
                                    current_setting('t33.lines')::jsonb,
                                    '33333333-0000-0000-0000-000000000001');
  perform set_config('t33.auth_place', 'no error', true);
exception when others then
  perform set_config('t33.auth_place', sqlstate, true);
end $$;
do $$
begin
  perform public.bill_total(nullif(current_setting('t33.t1_bill', true), '')::bigint);
  perform set_config('t33.auth_total', 'no error', true);
exception when others then
  perform set_config('t33.auth_total', sqlstate, true);
end $$;
do $$
declare r record;
begin
  select * into strict r from public.price_line(nullif(current_setting('t33.kp_item', true), '')::bigint,
                                                nullif(current_setting('t33.kp_variant', true), '')::bigint, '[]', 1);
  perform set_config('t33.auth_price', format('unit=%s total=%s', r.unit_price, r.line_total), true);
exception when others then
  perform set_config('t33.auth_price', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t33.anon_place', true), '42501',
  'anon cannot execute place_order (42501)');
select is(current_setting('t33.anon_total', true), '42501',
  'anon cannot execute bill_total (42501)');
select is(current_setting('t33.auth_place', true), '42501',
  'authenticated (waiter) cannot execute place_order directly (42501)');
select is(current_setting('t33.auth_total', true), '42501',
  'authenticated (waiter) cannot execute bill_total directly (42501)');
select is(current_setting('t33.anon_price', true), 'unit=60 total=60',
  'anon can still call price_line (SPEC 6.6 กะเพรา หมูสับ 60)');
select is(current_setting('t33.auth_price', true), 'unit=60 total=60',
  'authenticated can still call price_line (SPEC 6.6 กะเพรา หมูสับ 60)');
select is(pg_temp.counts(), current_setting('t33.before'),
  'the denied attempts wrote no rows');

select * from finish();
rollback;
