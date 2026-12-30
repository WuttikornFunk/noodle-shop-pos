-- T5.5: several rounds of ordering on one table go into ONE bill, through
-- public.customer_place_order (the customer's QR page), and the bill life
-- cycle of C8 (decided 11 Nov 2026): the bill opens with the table's first
-- order, closes when paid; ordering after that opens a NEW bill.
-- Run with: npm run test:db
--
-- Test only: nothing here is expected to need a new migration. The system
-- should already do this (place_order opens the bill, the unique index
-- bills_one_open_per_table, customer_place_order's request id).
--
-- Covered:
--   1. three customer rounds (different request ids, > 10 s apart) -> one
--      open bill, 3 orders in it, bill_total = the literal sum
--   2. customer + staff_place_order (waiter, at once: staff orders are not
--      rate limited) + customer again -> one bill, 3 orders
--   3. staff_cancel_order_item -> bill_total without that dish; the dish
--      row stays (status cancelled, not deleted)
--   4. C8: staff_record_payment closes the bill; the customer orders again
--      with the same token (new request id, > 10 s later) -> a NEW open
--      bill; the old bill stays paid with its old total; the new order is
--      in the new bill only
--   5. C8: the request id of an order in the PAID bill again -> replayed =
--      true, the same order; no bill opened, no order made (checked on the
--      data, rule 6ง)
--   6. tables ordering in between each other never share a bill
--   7. after everything: at most one open bill per table
--
-- Time (as file 15): customer_place_order reads the real clock, so a test
-- makes the earlier requests of a table "older" by moving their
-- created_at back (as postgres), never by sleeping.
--
-- Money values are literals from SPEC.md 6 (ฉบับยืนยันแล้ว 14 พ.ย. 2026,
-- prices of 15 พ.ย. 2026), never computed here:
--   กะเพรา ตับ + พิเศษ = 70           (SPEC 6.7)
--   กะเพรา หมูสับ = 60                (SPEC 6.6)
--   ชาไทย = 25                        (SPEC 6.5)
-- Sums are written out as numbers in the assertion messages.
begin;
select plan(64);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('55555555-0000-0000-0000-000000000001', 't55-waiter@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('55555555-0000-0000-0000-000000000001', 'waiter', 'T55 Waiter', true);

-- Our own dine-in tables (tokens from the T5.1 trigger).
insert into public.tables (name, kind, sort_order) values
  ('t55-A', 'dine_in', 951),   -- 1, 3, 4, 5
  ('t55-B', 'dine_in', 952),   -- 2
  ('t55-C', 'dine_in', 953),   -- 6
  ('t55-D', 'dine_in', 954);   -- 6

-- Ids saved along the way (order ids, bill ids).
create temp table t55_ids (k text primary key, v bigint not null) on commit drop;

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

create function pg_temp.line(p_item text, p_variant text, p_options jsonb, p_quantity int)
returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity)
$$;

-- กะเพรา ตับ พิเศษ × 1 (70) + ชาไทย × 2 (50): 120.
create function pg_temp.lines_120() returns jsonb
language sql as $$
  select jsonb_build_array(
    pg_temp.line('กะเพรา', 'ตับ',
      jsonb_build_array(jsonb_build_object('option_id', pg_temp.option_id('พิเศษ', 'พิเศษ'), 'quantity', 1)), 1),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 2))
$$;

-- ชาไทย × 1: 25.
create function pg_temp.lines_25() returns jsonb
language sql as $$
  select jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))
$$;

-- กะเพรา หมูสับ × 1: 60.
create function pg_temp.lines_60() returns jsonb
language sql as $$
  select jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', '[]', 1))
$$;

-- customer_place_order as anon; an error comes back as
-- {"error": SQLSTATE, "reason": message}, so each case fails on its own.
create function pg_temp.place(p_table text, p_lines jsonb, p_request_id uuid)
returns jsonb
language plpgsql as $$
declare
  v_token  text := pg_temp.token(p_table);
  v_result jsonb;
  v_state  text;
  v_msg    text;
begin
  begin
    set local role anon;
    v_result := public.customer_place_order(v_token, p_lines, p_request_id);
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := jsonb_build_object('error', v_state, 'reason', v_msg);
  end;
  return v_result;
end $$;

-- Runs p_sql as the waiter (authenticated + JWT sub) and returns the first
-- column of the first row as text, or 'ERROR <sqlstate> <message>'.
create function pg_temp.as_waiter(p_sql text) returns text
language plpgsql as $$
declare
  v_result text;
  v_state  text;
  v_msg    text;
begin
  begin
    perform set_config('request.jwt.claim.sub', '55555555-0000-0000-0000-000000000001', true);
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

-- Move a table's customer requests back by p_seconds (instead of waiting).
create function pg_temp.age_requests(p_table text, p_seconds numeric) returns void
language sql as $$
  update public.customer_order_requests
     set created_at = created_at - make_interval(secs => p_seconds)
   where table_id = pg_temp.table_id(p_table)
$$;

create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$
  insert into t55_ids (k, v) values (p_key, p_value) returning v
$$;

create function pg_temp.id(p_key text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select t.v into strict v from t55_ids t where t.k = p_key;
  return v;
exception when no_data_found then
  raise exception 'test: no saved id %', p_key;
end $$;

-- Places a customer order; on success saves its order id under p_key and
-- returns 'ok', otherwise returns the answer (so the assertion shows it).
create function pg_temp.place_ok(p_key text, p_table text, p_lines jsonb, p_request_id uuid)
returns text
language plpgsql as $$
declare v jsonb := pg_temp.place(p_table, p_lines, p_request_id);
begin
  if v ? 'error' or (v->>'replayed')::boolean then
    return v::text;
  end if;
  perform pg_temp.save(p_key, (v->>'order_id')::bigint);
  return 'ok';
end $$;

-- Bill of an order (null if the order does not exist).
create function pg_temp.bill_of(p_order_id bigint) returns bigint
language sql as $$ select o.bill_id from public.orders o where o.id = p_order_id $$;

-- The table's bills: 'open:1 paid:0 ...' style summary.
create function pg_temp.bills_of(p_table text) returns text
language sql as $$
  select format('open=%s paid=%s cancelled=%s',
    count(*) filter (where b.status = 'open'),
    count(*) filter (where b.status = 'paid'),
    count(*) filter (where b.status = 'cancelled'))
  from public.bills b where b.table_id = pg_temp.table_id(p_table)
$$;

create function pg_temp.open_bill(p_table text) returns bigint
language sql as $$
  select b.id from public.bills b
  where b.table_id = pg_temp.table_id(p_table) and b.status = 'open'
$$;

create function pg_temp.orders_in(p_bill_id bigint) returns int
language sql as $$ select count(*)::int from public.orders o where o.bill_id = p_bill_id $$;

-- Row counts of every table an order touches (rule 6ง: compare before/after).
create function pg_temp.counts() returns text
language sql as $$
  select format('bills=%s orders=%s order_items=%s order_item_options=%s order_item_prices=%s status_events=%s payments=%s customer_order_requests=%s',
    (select count(*) from public.bills),
    (select count(*) from public.orders),
    (select count(*) from public.order_items),
    (select count(*) from public.order_item_options),
    (select count(*) from public.order_item_prices),
    (select count(*) from public.status_events),
    (select count(*) from public.payments),
    (select count(*) from public.customer_order_requests))
$$;

-- ===========================================================================
-- 1. Three customer rounds on table A -> one bill
-- ===========================================================================
select is(pg_temp.bills_of('t55-A'), 'open=0 paid=0 cancelled=0', '1: table A starts with no bill');

select is(pg_temp.place_ok('A1', 't55-A', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000a1'), 'ok',
  '1: round 1 (customer) succeeds');
select is(pg_temp.bills_of('t55-A'), 'open=1 paid=0 cancelled=0', '1: round 1 opened one bill');
select pg_temp.save('billA', pg_temp.bill_of(pg_temp.id('A1')));

select pg_temp.age_requests('t55-A', 11);
select is(pg_temp.place_ok('A2', 't55-A', pg_temp.lines_25(), '55000000-0000-0000-0000-0000000000a2'), 'ok',
  '1: round 2 (customer, new request id, 11 s later) succeeds');

select pg_temp.age_requests('t55-A', 11);
select is(pg_temp.place_ok('A3', 't55-A', pg_temp.lines_60(), '55000000-0000-0000-0000-0000000000a3'), 'ok',
  '1: round 3 (customer, new request id, 11 s later) succeeds');

select is(pg_temp.bills_of('t55-A'), 'open=1 paid=0 cancelled=0', '1: still one bill on table A, open');
select is(pg_temp.bill_of(pg_temp.id('A2')), pg_temp.id('billA'), '1: round 2 is in the same bill as round 1');
select is(pg_temp.bill_of(pg_temp.id('A3')), pg_temp.id('billA'), '1: round 3 is in the same bill as round 1');
select is(pg_temp.orders_in(pg_temp.id('billA')), 3, '1: the bill has exactly 3 orders');
select isnt(pg_temp.id('A1'), pg_temp.id('A2'), '1: rounds 1 and 2 are different orders');
select isnt(pg_temp.id('A2'), pg_temp.id('A3'), '1: rounds 2 and 3 are different orders');
-- 120 + 25 + 60 = 205
select is(public.bill_total(pg_temp.id('billA')), 205, '1: bill_total = 205 (120 + 25 + 60)');
select is(
  (select count(*)::int from public.customer_order_requests where table_id = pg_temp.table_id('t55-A')),
  3, '1: three customer requests saved for table A');

-- ===========================================================================
-- 2. Customer + waiter (at once) + customer on table B -> one bill
-- ===========================================================================
select is(pg_temp.place_ok('B1', 't55-B', pg_temp.lines_25(), '55000000-0000-0000-0000-0000000000b1'), 'ok',
  '2: customer round on table B succeeds');
select pg_temp.save('billB', pg_temp.bill_of(pg_temp.id('B1')));

-- Right away, no ageing: staff orders are not rate limited.
select is(
  pg_temp.as_waiter(format('select bill_id::text from public.staff_place_order(%s, %L::jsonb)',
                           pg_temp.table_id('t55-B'), pg_temp.lines_60())),
  pg_temp.id('billB')::text,
  '2: staff_place_order (waiter) right after the customer succeeds, into the same bill');

-- The waiter's order did not reset the customer clock either way: the next
-- customer round still needs 10 s after the FIRST customer round.
select is(
  (select r->>'reason' from pg_temp.place('t55-B', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000b3') r),
  'too_soon', '2: a customer round right after is still too_soon (customer clock)');

select pg_temp.age_requests('t55-B', 11);
select is(pg_temp.place_ok('B3', 't55-B', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000b3'), 'ok',
  '2: customer round again (11 s later) succeeds');

select is(pg_temp.bills_of('t55-B'), 'open=1 paid=0 cancelled=0', '2: one bill on table B, open');
select is(pg_temp.orders_in(pg_temp.id('billB')), 3, '2: the bill has exactly 3 orders (customer, waiter, customer)');
select is(pg_temp.bill_of(pg_temp.id('B3')), pg_temp.id('billB'), '2: the second customer round is in the same bill');
select is(
  (select count(*)::int from public.orders o
   where o.bill_id = pg_temp.id('billB') and o.source = 'staff'),
  1, '2: exactly one of the 3 orders is a staff order');
-- 25 + 60 + 120 = 205
select is(public.bill_total(pg_temp.id('billB')), 205, '2: bill_total = 205 (25 + 60 + 120)');

-- ===========================================================================
-- 3. Cancel one dish (staff_cancel_order_item) on bill A
-- ===========================================================================
select pg_temp.save('A2tea', (select i.id from public.order_items i where i.order_id = pg_temp.id('A2')));
select is(
  (select count(*)::int from public.order_items i join public.orders o on o.id = i.order_id
   where o.bill_id = pg_temp.id('billA')),
  4, '3: bill A has 4 dish rows before the cancel');

select is(
  pg_temp.as_waiter(format('select ''ok'' from public.staff_cancel_order_item(%s, %L)',
                           pg_temp.id('A2tea'), 'ลูกค้าเปลี่ยนใจ')),
  'ok', '3: staff_cancel_order_item (waiter) on the ชาไทย of round 2 succeeds');

-- 205 - ชาไทย 25 = 180
select is(public.bill_total(pg_temp.id('billA')), 180, '3: bill_total = 180 (the cancelled ชาไทย 25 no longer counts)');
select is(
  (select i.status from public.order_items i where i.id = pg_temp.id('A2tea')),
  'cancelled', '3: the dish row is still there, status cancelled');
select is(
  (select count(*)::int from public.order_items i join public.orders o on o.id = i.order_id
   where o.bill_id = pg_temp.id('billA')),
  4, '3: bill A still has 4 dish rows (nothing deleted)');
select is(
  (select count(*)::int from public.order_item_prices p where p.order_item_id = pg_temp.id('A2tea')),
  1, '3: the price copy of the cancelled dish is still there');
select is(pg_temp.bills_of('t55-A'), 'open=1 paid=0 cancelled=0', '3: bill A is still open');

-- ===========================================================================
-- 4 + 5. C8: pay bill A, replay an old request, then order again
-- ===========================================================================
select is(
  pg_temp.as_waiter(format('select amount_due::text from public.staff_record_payment(%s, %L, 200, 180)',
                           pg_temp.id('billA'), 'cash')),
  '180', '4: staff_record_payment (cash 200, expected 180) succeeds, amount due 180');
select is(pg_temp.bills_of('t55-A'), 'open=0 paid=1 cancelled=0', '4: bill A is paid; table A has no open bill');

-- 5. Replay round 1 (its order is in the PAID bill), while the table has no
--    open bill: nothing may be opened or written.
select pg_temp.age_requests('t55-A', 11);
create temp table t55_before on commit drop as select pg_temp.counts() as c;
select pg_temp.save('replayA1', (select (r->>'order_id')::bigint
  from pg_temp.place('t55-A', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000a1') r));
select is(pg_temp.id('replayA1'), pg_temp.id('A1'), '5: replaying round 1''s request id answers with round 1''s order');
select is(
  (select r->'replayed' from pg_temp.place('t55-A', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000a1') r),
  'true'::jsonb, '5: ... with replayed = true');
-- SPEC 6.7 + 6.5: 70 + 50 = 120 (the saved order, not repriced)
select is(
  (select r->'order_total' from pg_temp.place('t55-A', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000a1') r),
  '120'::jsonb, '5: ... and round 1''s total 120');
select is(pg_temp.counts(), (select c from t55_before), '5: replay wrote nothing (row counts of every order table unchanged)');
select is(pg_temp.bills_of('t55-A'), 'open=0 paid=1 cancelled=0', '5: replay opened no bill on table A');
select is(pg_temp.bill_of(pg_temp.id('A1')), pg_temp.id('billA'), '5: round 1 is still in the paid bill');

-- 4. A new request with the same token, 11 s later -> a new bill.
select is(pg_temp.place_ok('A4', 't55-A', pg_temp.lines_25(), '55000000-0000-0000-0000-0000000000a4'), 'ok',
  '4: after payment, the customer orders again with the same token (new request id) and succeeds');
select is(pg_temp.bills_of('t55-A'), 'open=1 paid=1 cancelled=0', '4: table A now has a new open bill and the old paid one');
select pg_temp.save('billA2', pg_temp.open_bill('t55-A'));
select isnt(pg_temp.id('billA2'), pg_temp.id('billA'), '4: the new bill is not the paid bill');
select is(pg_temp.bill_of(pg_temp.id('A4')), pg_temp.id('billA2'), '4: the new order is in the new bill');
select is(pg_temp.orders_in(pg_temp.id('billA2')), 1, '4: the new bill has only the new order');
select is(pg_temp.orders_in(pg_temp.id('billA')), 3, '4: the paid bill still has its 3 orders');
select is(public.bill_total(pg_temp.id('billA2')), 25, '4: new bill total = 25 (ชาไทย)');
select is(public.bill_total(pg_temp.id('billA')), 180, '4: paid bill total still 180');
select is(
  (select b.status from public.bills b where b.id = pg_temp.id('billA')),
  'paid', '4: the old bill is still paid');
select is(
  (select array_agg(p.amount_due) from public.payments p where p.bill_id = pg_temp.id('billA')),
  array[180], '4: the old bill''s payment is unchanged (one payment, 180)');

-- 5 again, now that the table HAS an open bill: replay still points at the
-- old order and does not touch the new bill.
create temp table t55_before2 on commit drop as select pg_temp.counts() as c;
select is(
  (select (r->>'order_id')::bigint from pg_temp.place('t55-A', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000a1') r),
  pg_temp.id('A1'), '5: replaying round 1 after the new bill opened still answers with round 1''s order');
select is(pg_temp.counts(), (select c from t55_before2), '5: ... and writes nothing');
select is(pg_temp.orders_in(pg_temp.id('billA2')), 1, '5: ... the new bill still has only its one order');

-- ===========================================================================
-- 6. Two tables ordering in between each other never share a bill
-- ===========================================================================
-- C and D right after each other (different tables: no too_soon), a waiter
-- order on C in between, and a second customer round on D.
select is(pg_temp.place_ok('C1', 't55-C', pg_temp.lines_120(), '55000000-0000-0000-0000-0000000000c1'), 'ok',
  '6: customer order on C succeeds');
select is(pg_temp.place_ok('D1', 't55-D', pg_temp.lines_25(), '55000000-0000-0000-0000-0000000000d1'), 'ok',
  '6: customer order on D right after C succeeds (another table: no too_soon)');
select is(pg_temp.as_waiter(format(
  'select bill_id::text from public.staff_place_order(%s, %L::jsonb)',
  pg_temp.table_id('t55-C'), pg_temp.lines_60())),
  pg_temp.bill_of(pg_temp.id('C1'))::text, '6: waiter order for C goes into C''s bill');
select pg_temp.age_requests('t55-D', 11);
select is(pg_temp.place_ok('D2', 't55-D', pg_temp.lines_60(), '55000000-0000-0000-0000-0000000000d2'), 'ok',
  '6: second customer round on D succeeds');

select is(pg_temp.bills_of('t55-C'), 'open=1 paid=0 cancelled=0', '6: table C has one open bill');
select is(pg_temp.bills_of('t55-D'), 'open=1 paid=0 cancelled=0', '6: table D has one open bill');
select isnt(pg_temp.open_bill('t55-C'), pg_temp.open_bill('t55-D'), '6: C and D have different bills');
select is(pg_temp.bill_of(pg_temp.id('C1')), pg_temp.open_bill('t55-C'), '6: C''s customer order is in C''s bill');
select is(pg_temp.bill_of(pg_temp.id('D2')), pg_temp.bill_of(pg_temp.id('D1')), '6: both D rounds are in D''s bill');
select is(pg_temp.orders_in(pg_temp.open_bill('t55-C')), 2, '6: C''s bill has exactly its 2 orders (customer, waiter)');
select is(pg_temp.orders_in(pg_temp.open_bill('t55-D')), 2, '6: D''s bill has exactly its 2 orders');
-- C: 120 + 60 = 180; D: 25 + 60 = 85
select is(public.bill_total(pg_temp.open_bill('t55-C')), 180, '6: C total = 180 (120 + 60)');
select is(public.bill_total(pg_temp.open_bill('t55-D')), 85, '6: D total = 85 (25 + 60)');

-- ===========================================================================
-- 7. At most one open bill per table
-- ===========================================================================
select is(
  (select count(*)::int from (
     select b.table_id from public.bills b where b.status = 'open'
     group by b.table_id having count(*) > 1) x),
  0, '7: no table (in the whole database) has more than one open bill');

select * from finish();
rollback;
