-- T3.5: recording a payment (cash with change, or transfer) and closing the
-- bill (RED). The function comes in T3.6. Run with: npm run test:db
--
-- Contract under test (agreed with the owner before T3.5):
--
--   public.record_payment(p_bill_id bigint, p_method text,
--                         p_cash_received integer, p_staff_user_id uuid,
--                         p_expected_total integer)
--   returns table (payment_id bigint, amount_due integer, change_given integer)
--
--   Steps, in this order:
--   (1) request format (22023): method, cash_received, expected_total
--   (2) lock the bill FOR UPDATE
--   (3) the bill exists and its status is 'open'
--   (4) the receiver is an ACTIVE staff row with role waiter or manager (3ก)
--   (5) actual total = bill_total(bill) must equal p_expected_total, the
--       total the staff member saw on screen (T7.5 / T7.6: if the dishes
--       changed while they were pressing, reject; never close on an old total)
--   (6) cash: p_cash_received given and >= total, change = received - total;
--       transfer: p_cash_received must be empty, change_given is returned empty
--   (7) insert into payments first (amount_due = actual total,
--       received_by_name = display_name at that moment)
--   (8) then update the bill to 'paid' with closed_at
--   (9) log status_events for the bill: open -> paid, with who did it
--   (10) return payment_id, amount_due, change_given (the screen shows these
--        values and never computes change itself; T3.6, T7.5)
--
--   Owner's policies:
--   * 1ก a 0-baht bill (every dish cancelled) is closed by receiving 0
--        (cash: received 0, change 0; or transfer)
--   * 2ข no limit on change (e.g. bill 145, received 2000, change 1855)
--   * C9 no split payments: the staff member picks ONE method; "received
--        less than the total is rejected" applies to cash only
--   * internal function: security invoker, search_path = '', no execute for
--     public / anon / authenticated (T7.5 / T7.6 wrap it after checking who
--     is calling)
--
-- Rejections: the error message is EXACTLY one reason code.
--   22023  invalid_method             method not 'cash' / 'transfer' (incl. null)
--          invalid_cash_received      cash and received is null or negative
--          cash_received_not_allowed  transfer and received is given (even 0)
--          invalid_expected_total     expected total null or negative
--   P0001  bill_not_found             unknown or null bill id
--          bill_not_open              bill is paid or cancelled
--          staff_not_allowed          not an active waiter / manager (incl. null)
--          bill_total_changed         actual total <> expected total
--          cash_insufficient          cash and received < total
--   Rule 6จ: a decimal amount never reaches the function (no numeric
--   overload exists): 100.5 -> 42883 (no such function), '100.5' -> 22P02.
--
-- Expected money values are literals from SPEC.md section 6 ("ฉบับยืนยัน
-- แล้ว 14 พ.ย. 2026"), with the source in a comment; never computed here.
--   Bill A = กะเพรา หมูสับ x2 + ชาไทย
--          = 60 x 2 + 25 = 145                    (SPEC 6.6, 6.5)
--   Bill B = A + ข้าวไก่ตุ๋น พิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว
--          = 145 + 135 = 280                      (SPEC 6.7: 65 + 30 x 2 + 10)
-- Bills are created with public.place_order (callable as postgres), each on
-- its own test table so that every bill is independent even while
-- record_payment does not exist yet.
--
-- pgTAP notes (same as 07): record_payment is called through pg_temp
-- helpers that catch errors, so each case fails on its own while the
-- function does not exist. A caught error rolls back what was done inside
-- the helper's block (a subtransaction), so "row counts unchanged" proves
-- the function did not swallow an error and keep partial rows; it cannot
-- prove what a client sees across a network call (left for Vitest, T7.5).
--
-- This file is expected to FAIL until T3.6.
begin;
select plan(63);

-- ---------------------------------------------------------------------------
-- Fixtures: staff (T1.3). Rolled back with the test.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('35353535-0000-0000-0000-000000000001', 't35-waiter@test.local'),
  ('35353535-0000-0000-0000-000000000002', 't35-manager@test.local'),
  ('35353535-0000-0000-0000-000000000003', 't35-kitchen@test.local'),
  ('35353535-0000-0000-0000-000000000004', 't35-inactive@test.local'),
  ('35353535-0000-0000-0000-000000000005', 't35-not-staff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('35353535-0000-0000-0000-000000000001', 'waiter',  'T35 Waiter',   true),
  ('35353535-0000-0000-0000-000000000002', 'manager', 'T35 Manager',  true),
  ('35353535-0000-0000-0000-000000000003', 'kitchen', 'T35 Kitchen',  true),
  ('35353535-0000-0000-0000-000000000004', 'waiter',  'T35 Inactive', false);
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

-- An id stored with set_config, or null if nothing was stored yet. Not for
-- use inside the anon / authenticated blocks (they cannot run pg_temp code).
create function pg_temp.cur(p_name text) returns bigint
language sql as $$
  select nullif(current_setting(p_name, true), '')::bigint
$$;

create function pg_temp.opt(p_group text, p_option text, p_quantity integer) returns jsonb
language sql as $$
  select jsonb_build_object('option_id', pg_temp.option_id(p_group, p_option),
                            'quantity', p_quantity)
$$;

create function pg_temp.line(p_item text, p_variant text, p_options jsonb,
                             p_quantity integer) returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    p_options,
                            'quantity',   p_quantity)
$$;

-- Lines of bill A: กะเพรา หมูสับ x2 + ชาไทย   (SPEC 6.6, 6.5 -> 145)
create function pg_temp.lines_a() returns jsonb
language sql as $$
  select jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 2),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))
$$;

-- Lines of bill B: A + ข้าวไก่ตุ๋น พิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว (SPEC 6.7 -> 280)
create function pg_temp.lines_b() returns jsonb
language sql as $$
  select pg_temp.lines_a() || jsonb_build_array(
    pg_temp.line('ข้าวไก่ตุ๋น', 'พิเศษ',
                 jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', 1)), 1))
$$;

-- A new test table with one customer order placed by place_order (T3.4).
-- Returns the bill id.
create function pg_temp.fresh_bill(p_table text, p_lines jsonb) returns bigint
language plpgsql as $$
declare v_table bigint; v_bill bigint;
begin
  insert into public.tables (name, kind) values (p_table, 'dine_in')
  returning id into v_table;
  select po.bill_id into strict v_bill from public.place_order(v_table, p_lines) po;
  return v_bill;
end $$;

-- Row counts that record_payment may change.
create function pg_temp.counts() returns text
language plpgsql as $$
begin
  return format('payments=%s events=%s bills open=%s paid=%s cancelled=%s',
    (select count(*) from public.payments),
    (select count(*) from public.status_events),
    (select count(*) from public.bills where status = 'open'),
    (select count(*) from public.bills where status = 'paid'),
    (select count(*) from public.bills where status = 'cancelled'));
end $$;

-- Calls record_payment. Returns 'due=<amount_due> change=<change_given>'
-- (change '<null>' when empty) and stores payment_id in t35.payment, or
-- returns '<SQLSTATE> <message>'.
create function pg_temp.pay(p_bill bigint, p_method text, p_cash integer,
                            p_staff uuid, p_expected integer) returns text
language plpgsql as $$
declare r record; n integer := 0; v text;
begin
  perform set_config('t35.payment', '', true);
  begin
    for r in select * from public.record_payment(p_bill, p_method, p_cash, p_staff, p_expected) loop
      n := n + 1;
      perform set_config('t35.payment', r.payment_id::text, true);
      v := format('due=%s change=%s', coalesce(r.amount_due::text, '<null>'),
                  coalesce(r.change_given::text, '<null>'));
    end loop;
    if n <> 1 then
      return format('%s rows returned', n);
    end if;
    return v;
  exception when others then
    return sqlstate || ' ' || sqlerrm;
  end;
end $$;

-- A call that must be rejected: returns '<SQLSTATE> <message>', plus a
-- complaint if any row count or bill status count differs afterwards
-- (SPEC 10: look at the data after the attempt).
create function pg_temp.reject(p_bill bigint, p_method text, p_cash integer,
                               p_staff uuid, p_expected integer) returns text
language plpgsql as $$
declare v_before text := pg_temp.counts(); v_result text; v_after text;
begin
  v_result := pg_temp.pay(p_bill, p_method, p_cash, p_staff, p_expected);
  v_after := pg_temp.counts();
  if v_after <> v_before then
    v_result := v_result || format(' / rows changed: %s -> %s', v_before, v_after);
  end if;
  return v_result;
end $$;

-- Runs one SQL statement that must fail; returns its SQLSTATE (or 'ok'),
-- plus a complaint if any row count differs afterwards. For calls whose
-- argument types the helpers above cannot express (decimals, text).
create function pg_temp.reject_sql(p_sql text) returns text
language plpgsql as $$
declare v_before text := pg_temp.counts(); v_result text; v_after text;
begin
  begin
    execute p_sql;
    v_result := 'ok';
  exception when others then
    v_result := sqlstate;
  end;
  v_after := pg_temp.counts();
  if v_after <> v_before then
    v_result := v_result || format(' / rows changed: %s -> %s', v_before, v_after);
  end if;
  return v_result;
end $$;

-- 'status closed=<true|false>' of one bill.
create function pg_temp.bill_state(p_bill bigint) returns text
language sql as $$
  select format('%s closed=%s', b.status, (b.closed_at is not null)::text)
  from public.bills b where b.id = p_bill
$$;

-- The payments row returned by the last successful pay().
create function pg_temp.payment_row() returns text
language sql as $$
  select format('%s due=%s received=%s change=%s by=%s/%s voided=%s shift=%s',
                p.method, p.amount_due, coalesce(p.cash_received::text, '<null>'),
                coalesce(p.change_given::text, '<null>'), p.received_by, p.received_by_name,
                (p.voided_at is not null)::text, coalesce(p.shift_id::text, '<null>'))
  from public.payments p where p.id = pg_temp.cur('t35.payment')
$$;

-- ---------------------------------------------------------------------------
-- Fixture bills (each on its own new table, rolled back with the test)
-- ---------------------------------------------------------------------------
select set_config('t35.a1', pg_temp.fresh_bill('T35 A1', pg_temp.lines_a())::text, true);
select set_config('t35.a2', pg_temp.fresh_bill('T35 A2', pg_temp.lines_a())::text, true);
select set_config('t35.a3', pg_temp.fresh_bill('T35 A3', pg_temp.lines_a())::text, true);
select set_config('t35.a4', pg_temp.fresh_bill('T35 A4', pg_temp.lines_a())::text, true);
select set_config('t35.a5', pg_temp.fresh_bill('T35 A5', pg_temp.lines_a())::text, true);
select set_config('t35.a6', pg_temp.fresh_bill('T35 A6', pg_temp.lines_a())::text, true);
select set_config('t35.a7', pg_temp.fresh_bill('T35 A7', pg_temp.lines_a())::text, true);
select set_config('t35.b1', pg_temp.fresh_bill('T35 B1', pg_temp.lines_b())::text, true);
select set_config('t35.b2', pg_temp.fresh_bill('T35 B2', pg_temp.lines_b())::text, true);
select set_config('t35.c1', pg_temp.fresh_bill('T35 C1', pg_temp.lines_a())::text, true);
select set_config('t35.c2', pg_temp.fresh_bill('T35 C2', pg_temp.lines_a())::text, true);
select set_config('t35.tx', pg_temp.fresh_bill('T35 TX', pg_temp.lines_a())::text, true);
select set_config('t35.z1', pg_temp.fresh_bill('T35 Z1',
  jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1)))::text, true);
select set_config('t35.z2', pg_temp.fresh_bill('T35 Z2',
  jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1)))::text, true);

-- Zero bills (1ก): the only dish is cancelled (all cancel fields filled).
update public.order_items
set status = 'cancelled', cancel_reason = 'T35 ลูกค้าเปลี่ยนใจ',
    cancelled_by = '35353535-0000-0000-0000-000000000001',
    cancelled_by_name = 'T35 Waiter', cancelled_at = now()
where order_id in (select o.id from public.orders o
                   where o.bill_id in (pg_temp.cur('t35.z1'), pg_temp.cur('t35.z2')));

-- A cancelled bill (status 'cancelled' needs closed_at: bills_open_iff_not_closed).
insert into public.tables (name, kind) values ('T35 X1', 'dine_in');
insert into public.bills (table_id, status, closed_at)
values (pg_temp.table_id('T35 X1'), 'cancelled', now());
select set_config('t35.x1',
  (select b.id::text from public.bills b where b.table_id = pg_temp.table_id('T35 X1')), true);

-- Preconditions: the fixture totals come out as SPEC says.
select is(public.bill_total(pg_temp.cur('t35.a1')),
  -- SPEC 6.6 กะเพรา หมูสับ 60 x 2 = 120; SPEC 6.5 ชาไทย 25; 120 + 25 = 145
  145,
  'precondition: bill A = 145');
select is(public.bill_total(pg_temp.cur('t35.b1')),
  -- 145 + SPEC 6.7 (65 + 30 x 2 + 10 = 135) = 280
  280,
  'precondition: bill B = 280');
select is(public.bill_total(pg_temp.cur('t35.z1')),
  -- the only dish (ชาไทย 25) is cancelled
  0,
  'precondition: a bill whose only dish is cancelled = 0');

-- ===========================================================================
-- Structure
-- ===========================================================================
select has_function('public', 'record_payment',
  array['bigint', 'text', 'integer', 'uuid', 'integer'],
  'public.record_payment(bigint, text, integer, uuid, integer) exists');

select is(
  pg_get_function_arguments(to_regprocedure('public.record_payment(bigint,text,integer,uuid,integer)')),
  'p_bill_id bigint, p_method text, p_cash_received integer, p_staff_user_id uuid, p_expected_total integer',
  'record_payment arguments (no defaults; money is integer, rule 6จ)');

select is(
  pg_get_function_result(to_regprocedure('public.record_payment(bigint,text,integer,uuid,integer)')),
  'TABLE(payment_id bigint, amount_due integer, change_given integer)',
  'record_payment returns table (payment_id bigint, amount_due integer, change_given integer)');

select is(
  (select format('secdef=%s volatile=%s config=%s', p.prosecdef::text, p.provolatile, p.proconfig)
   from pg_proc p where p.oid = to_regprocedure('public.record_payment(bigint,text,integer,uuid,integer)')),
  'secdef=false volatile=v config={"search_path=\"\""}',
  'record_payment is security invoker, volatile, search_path = ''''');

-- ===========================================================================
-- Cash
-- ===========================================================================
-- Exact amount: bill A 145, received 145.
select is(
  pg_temp.pay(pg_temp.cur('t35.a1'), 'cash', 145, '35353535-0000-0000-0000-000000000001', 145),
  -- 145 - 145 = 0
  'due=145 change=0',
  'cash, exact: bill 145, received 145 -> amount_due 145, change 0');

select is(pg_temp.payment_row(),
  'cash due=145 received=145 change=0 by=35353535-0000-0000-0000-000000000001/T35 Waiter voided=false shift=<null>',
  'payments row: cash 145 / 145 / 0, received by the waiter with the name at that moment, not voided, no shift (C10)');

select is(
  (select p.bill_id from public.payments p where p.id = pg_temp.cur('t35.payment')),
  pg_temp.cur('t35.a1'),
  'the returned payment_id is the payments row of that bill');

select is(pg_temp.bill_state(pg_temp.cur('t35.a1')), 'paid closed=true',
  'after paying, the bill is paid and closed_at is set');

select is(
  (select string_agg(format('%s>%s actor=%s/%s', coalesce(e.from_status, 'null'), e.to_status,
                            coalesce(e.actor_id::text, 'null'), coalesce(e.actor_name, 'null')),
                     '; ' order by e.id)
   from public.status_events e
   where e.entity_type = 'bill' and e.entity_id = pg_temp.cur('t35.a1')),
  'null>open actor=null/null; open>paid actor=35353535-0000-0000-0000-000000000001/T35 Waiter',
  'bill events: opened by the customer order, then open -> paid by the waiter');

-- Change in several notes.
select is(
  pg_temp.pay(pg_temp.cur('t35.a2'), 'cash', 500, '35353535-0000-0000-0000-000000000001', 145),
  -- 500 - 145 = 355
  'due=145 change=355',
  'cash: bill 145, received 500 -> change 355');

select is(
  pg_temp.pay(pg_temp.cur('t35.a3'), 'cash', 1000, '35353535-0000-0000-0000-000000000002', 145),
  -- 1000 - 145 = 855
  'due=145 change=855',
  'cash: bill 145, received 1000 -> change 855 (received by the manager)');

select is(pg_temp.payment_row(),
  'cash due=145 received=1000 change=855 by=35353535-0000-0000-0000-000000000002/T35 Manager voided=false shift=<null>',
  'payments row: manager can receive (3ก), name copied');

select is(
  pg_temp.pay(pg_temp.cur('t35.b1'), 'cash', 1000, '35353535-0000-0000-0000-000000000001', 280),
  -- 1000 - 280 = 720
  'due=280 change=720',
  'cash: bill 280, received 1000 -> change 720');

-- 2ข: no limit on change.
select is(
  pg_temp.pay(pg_temp.cur('t35.a4'), 'cash', 2000, '35353535-0000-0000-0000-000000000001', 145),
  -- 2000 - 145 = 1855
  'due=145 change=1855',
  'cash (2ข, no change limit): bill 145, received 2000 -> change 1855');

-- Received = total, bill B.
select is(
  pg_temp.pay(pg_temp.cur('t35.b2'), 'cash', 280, '35353535-0000-0000-0000-000000000001', 280),
  -- 280 - 280 = 0
  'due=280 change=0',
  'cash: bill 280, received 280 -> change 0');

-- Rejections (bill A5 stays open throughout this file until the very end).
select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 140, '35353535-0000-0000-0000-000000000001', 145),
  'P0001 cash_insufficient',
  'cash: bill 145, received 140 -> cash_insufficient; no payment, bill still open');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', null, '35353535-0000-0000-0000-000000000001', 145),
  '22023 invalid_cash_received',
  'cash without the amount received (null) -> invalid_cash_received, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', -1, '35353535-0000-0000-0000-000000000001', 145),
  '22023 invalid_cash_received',
  'cash, received -1 -> invalid_cash_received, no rows');

-- Rule 6จ: a decimal amount is rejected, never rounded (100.5 -> 101 would
-- otherwise "succeed"). The function must exist for this check to mean
-- anything, so its existence is part of the expected value.
select is(
  format('%s / function_exists=%s',
    pg_temp.reject_sql(format(
      'select * from public.record_payment(%s, %L, 100.5, %L, 145)',
      pg_temp.cur('t35.a5'), 'cash', '35353535-0000-0000-0000-000000000001')),
    (to_regprocedure('public.record_payment(bigint,text,integer,uuid,integer)') is not null)::text),
  '42883 / function_exists=true',
  'rule 6จ: received 100.5 (numeric) finds no function (42883), not rounded; no rows');

select is(
  pg_temp.reject_sql(format(
    'select * from public.record_payment(%s, %L, %L, %L, 145)',
    pg_temp.cur('t35.a5'), 'cash', '100.5', '35353535-0000-0000-0000-000000000001')),
  '22P02',
  'rule 6จ: received ''100.5'' (text) is not a whole number (22P02); no rows');

select is(
  format('%s / function_exists=%s',
    pg_temp.reject_sql(format(
      'select * from public.record_payment(%s, %L, 145, %L, 145.5)',
      pg_temp.cur('t35.a5'), 'cash', '35353535-0000-0000-0000-000000000001')),
    (to_regprocedure('public.record_payment(bigint,text,integer,uuid,integer)') is not null)::text),
  '42883 / function_exists=true',
  'rule 6จ: expected total 145.5 (numeric) finds no function (42883); no rows');

-- ===========================================================================
-- Transfer (C9: one method per bill)
-- ===========================================================================
select is(
  pg_temp.pay(pg_temp.cur('t35.a6'), 'transfer', null, '35353535-0000-0000-0000-000000000001', 145),
  'due=145 change=<null>',
  'transfer: bill 145 -> amount_due 145, change empty');

select is(pg_temp.payment_row(),
  'transfer due=145 received=<null> change=<null> by=35353535-0000-0000-0000-000000000001/T35 Waiter voided=false shift=<null>',
  'payments row: transfer 145, no cash amounts, receiver recorded');

select is(pg_temp.bill_state(pg_temp.cur('t35.a6')), 'paid closed=true',
  'transfer closes the bill too (paid, closed_at set)');

select is(
  pg_temp.reject(pg_temp.cur('t35.a7'), 'transfer', 145, '35353535-0000-0000-0000-000000000001', 145),
  '22023 cash_received_not_allowed',
  'transfer with an amount received (145) -> cash_received_not_allowed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a7'), 'transfer', 0, '35353535-0000-0000-0000-000000000001', 145),
  '22023 cash_received_not_allowed',
  'transfer with an amount received of 0 -> cash_received_not_allowed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a7'), 'card', null, '35353535-0000-0000-0000-000000000001', 145),
  '22023 invalid_method',
  'method ''card'' -> invalid_method, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a7'), null, 145, '35353535-0000-0000-0000-000000000001', 145),
  '22023 invalid_method',
  'method null -> invalid_method, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a7'), 'CASH', 145, '35353535-0000-0000-0000-000000000001', 145),
  '22023 invalid_method',
  'method ''CASH'' (wrong case) -> invalid_method, no rows');

-- ===========================================================================
-- 0-baht bill (owner's choice 1ก)
-- ===========================================================================
select is(
  pg_temp.pay(pg_temp.cur('t35.z1'), 'cash', 0, '35353535-0000-0000-0000-000000000001', 0),
  'due=0 change=0',
  '1ก: 0-baht bill, cash received 0 -> amount_due 0, change 0');

select is(pg_temp.bill_state(pg_temp.cur('t35.z1')), 'paid closed=true',
  '1ก: the 0-baht bill is paid after cash 0');

select is(
  pg_temp.pay(pg_temp.cur('t35.z2'), 'transfer', null, '35353535-0000-0000-0000-000000000001', 0),
  'due=0 change=<null>',
  '1ก: another 0-baht bill closed by transfer -> amount_due 0, change empty');

select is(pg_temp.bill_state(pg_temp.cur('t35.z2')), 'paid closed=true',
  '1ก: the 0-baht bill is paid after transfer');

-- ===========================================================================
-- Total changed while pressing (T7.5 / T7.6)
-- ===========================================================================
-- Bill C1 (145): the customer orders another ชาไทย before the waiter presses.
select is(
  (select count(*)::int from public.place_order(pg_temp.table_id('T35 C1'),
     jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1)))),
  1,
  'precondition: one more ชาไทย is ordered at T35 C1');

select is(public.bill_total(pg_temp.cur('t35.c1')),
  -- 145 + SPEC 6.5 ชาไทย 25 = 170
  170,
  'precondition: bill C1 is now 170');

select is(
  pg_temp.reject(pg_temp.cur('t35.c1'), 'cash', 500, '35353535-0000-0000-0000-000000000001', 145),
  'P0001 bill_total_changed',
  'screen showed 145, actual 170 -> bill_total_changed; no payment, bill still open');

select is(
  pg_temp.pay(pg_temp.cur('t35.c1'), 'cash', 200, '35353535-0000-0000-0000-000000000001', 170),
  -- 200 - 170 = 30
  'due=170 change=30',
  'pressed again with the new total 170, received 200 -> change 30');

-- Bill C2 (145): a dish is cancelled before the waiter presses (total drops).
update public.order_items
set status = 'cancelled', cancel_reason = 'T35 ลูกค้าเปลี่ยนใจ',
    cancelled_by = '35353535-0000-0000-0000-000000000001',
    cancelled_by_name = 'T35 Waiter', cancelled_at = now()
where item_name = 'ชาไทย'
  and order_id in (select o.id from public.orders o where o.bill_id = pg_temp.cur('t35.c2'));

select is(
  pg_temp.reject(pg_temp.cur('t35.c2'), 'transfer', null, '35353535-0000-0000-0000-000000000001', 145),
  -- actual: 145 - ชาไทย 25 = 120
  'P0001 bill_total_changed',
  'screen showed 145, a dish was cancelled (actual 120) -> transfer rejected with bill_total_changed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, '35353535-0000-0000-0000-000000000001', null),
  '22023 invalid_expected_total',
  'expected total null -> invalid_expected_total, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, '35353535-0000-0000-0000-000000000001', -1),
  '22023 invalid_expected_total',
  'expected total -1 -> invalid_expected_total, no rows');

-- ===========================================================================
-- Bill status
-- ===========================================================================
select is(
  pg_temp.reject(pg_temp.cur('t35.a1'), 'cash', 145, '35353535-0000-0000-0000-000000000001', 145),
  'P0001 bill_not_open',
  'paying a bill that is already paid -> bill_not_open, no second payment');

select is(
  (select count(*)::int from public.payments p where p.bill_id = pg_temp.cur('t35.a1')),
  1,
  'the paid bill still has exactly one payment');

select is(
  pg_temp.reject(pg_temp.cur('t35.x1'), 'cash', 0, '35353535-0000-0000-0000-000000000001', 0),
  'P0001 bill_not_open',
  'paying a cancelled bill -> bill_not_open, no rows');

select is(
  pg_temp.reject((select max(id) + 1000 from public.bills), 'cash', 145,
                 '35353535-0000-0000-0000-000000000001', 145),
  'P0001 bill_not_found',
  'unknown bill id -> bill_not_found, no rows');

select is(
  pg_temp.reject(null, 'cash', 145, '35353535-0000-0000-0000-000000000001', 145),
  'P0001 bill_not_found',
  'null bill id -> bill_not_found, no rows');

-- C8: after paying, the same table gets a NEW bill on its next order.
select set_config('t35.a1_next',
  (select po.bill_id::text from public.place_order(pg_temp.table_id('T35 A1'),
     jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))) po), true);

select is(
  format('new_bill=%s new=%s old=%s',
    (pg_temp.cur('t35.a1_next') <> pg_temp.cur('t35.a1'))::text,
    pg_temp.bill_state(pg_temp.cur('t35.a1_next')),
    pg_temp.bill_state(pg_temp.cur('t35.a1'))),
  'new_bill=true new=open closed=false old=paid closed=true',
  'C8: ordering at the same table after payment opens a new bill; the paid one is untouched');

-- ===========================================================================
-- Receiver (3ก: an active waiter or manager)
-- ===========================================================================
select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, '35353535-0000-0000-0000-000000000003', 145),
  'P0001 staff_not_allowed',
  'kitchen cannot receive payment -> staff_not_allowed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, '35353535-0000-0000-0000-000000000004', 145),
  'P0001 staff_not_allowed',
  'deactivated waiter (active = false) -> staff_not_allowed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, '35353535-0000-0000-0000-000000000005', 145),
  'P0001 staff_not_allowed',
  'logged-in user who is not staff -> staff_not_allowed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, '35353535-9999-9999-9999-999999999999', 145),
  'P0001 staff_not_allowed',
  'unknown uuid -> staff_not_allowed, no rows');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 145, null, 145),
  'P0001 staff_not_allowed',
  'no receiver (null) -> staff_not_allowed, no rows');

-- ===========================================================================
-- Order of the checks (contract steps 1 -> 3 -> 4 -> 5 -> 6)
-- ===========================================================================
select is(
  pg_temp.reject((select max(id) + 1000 from public.bills), 'card', null,
                 '35353535-0000-0000-0000-000000000001', 145),
  '22023 invalid_method',
  'order: format (1) before bill (3): bad method on an unknown bill -> invalid_method');

select is(
  pg_temp.reject(pg_temp.cur('t35.a1'), 'cash', 145, '35353535-0000-0000-0000-000000000003', 145),
  'P0001 bill_not_open',
  'order: bill (3) before receiver (4): kitchen on a paid bill -> bill_not_open');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 100, '35353535-0000-0000-0000-000000000003', 100),
  'P0001 staff_not_allowed',
  'order: receiver (4) before total (5): kitchen with a wrong expected total -> staff_not_allowed');

select is(
  pg_temp.reject(pg_temp.cur('t35.a5'), 'cash', 50, '35353535-0000-0000-0000-000000000001', 100),
  'P0001 bill_total_changed',
  'order: total (5) before cash (6): wrong expected total and too little cash -> bill_total_changed');

-- ===========================================================================
-- All or nothing (T3.5: NOT YET CONFIRMED that one call is one
-- transaction). A temporary trigger makes step (8) fail after step (7) has
-- inserted the payment; the trigger reports how many live payments the bill
-- had at that moment, which also checks that (7) runs before (8).
-- Created and dropped inside this test's transaction only.
-- ===========================================================================
create function pg_temp.t35_fail_on_paid() returns trigger
language plpgsql as $$
begin
  if new.status = 'paid' and old.status is distinct from 'paid' then
    raise exception using errcode = 'P0001', message = format(
      't35_forced_failure payments_seen=%s',
      (select count(*) from public.payments p
       where p.bill_id = new.id and p.voided_at is null));
  end if;
  return new;
end $$;

create trigger t35_fail_on_paid before update on public.bills
  for each row execute function pg_temp.t35_fail_on_paid();

select is(
  pg_temp.reject(pg_temp.cur('t35.tx'), 'cash', 500, '35353535-0000-0000-0000-000000000001', 145),
  'P0001 t35_forced_failure payments_seen=1',
  'failure at step 8 (after the payment insert) surfaces as an error; no payment / event left, bill still open');

drop trigger t35_fail_on_paid on public.bills;

select is(
  pg_temp.pay(pg_temp.cur('t35.tx'), 'cash', 500, '35353535-0000-0000-0000-000000000001', 145),
  -- 500 - 145 = 355
  'due=145 change=355',
  'after the temporary trigger is dropped, the same bill pays normally (change 355)');

-- ===========================================================================
-- Access: internal function (rule 6ค). Attempts run as anon / authenticated
-- in DO blocks; results are checked as postgres afterwards.
-- ===========================================================================
select set_config('t35.before', pg_temp.counts(), true);

set local role anon;
do $$
begin
  perform * from public.record_payment(nullif(current_setting('t35.a5', true), '')::bigint,
                                       'cash', 145, '35353535-0000-0000-0000-000000000001', 145);
  perform set_config('t35.anon_pay', 'no error', true);
exception when others then
  perform set_config('t35.anon_pay', sqlstate, true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '35353535-0000-0000-0000-000000000001';
do $$
begin
  perform * from public.record_payment(nullif(current_setting('t35.a5', true), '')::bigint,
                                       'cash', 145, '35353535-0000-0000-0000-000000000001', 145);
  perform set_config('t35.auth_pay', 'no error', true);
exception when others then
  perform set_config('t35.auth_pay', sqlstate, true);
end $$;
reset role;

select is(current_setting('t35.anon_pay', true), '42501',
  'anon cannot execute record_payment (42501)');
select is(current_setting('t35.auth_pay', true), '42501',
  'authenticated (waiter) cannot execute record_payment directly (42501)');
select is(pg_temp.counts(), current_setting('t35.before'),
  'the denied attempts wrote no rows');

select * from finish();
rollback;
