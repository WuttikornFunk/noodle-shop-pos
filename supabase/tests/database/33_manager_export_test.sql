-- T9.4 (part 1): public.manager_export_day(p_day date default null) returns jsonb,
-- the manager's daily CSV export (database only; the screen is part 3).
-- Design: the header of 20261216200000_manager_export_day.sql.
-- Run with: npm run test:db
--
-- Written BEFORE the migration (red first). Covered:
--   1. the function and its helpers: definer, stable, search_path '', owner,
--      who may execute (authenticated only; helpers nobody), no "token" in a name
--   2. who: manager only; waiter, kitchen, inactive manager, no staff row ->
--      staff_not_allowed; anon -> 42501; a future / absurd day -> invalid_day
--   3. the CSV text helper: comma, quote, new line, empty, null, and the
--      CSV-injection guard for = + - @ TAB CR (only a leading one)
--   4. the answer: keys, four files in a fixed order, file names, row counts
--   5. the files byte for byte for 10 Mar 2026 and 11 Mar 2026 (Thai days):
--      columns and their order, escaping, injection guard, Thai times, money
--      as whole baht, no takeaway customer name
--   6. the day edges: closed 23:59:30 Thai (16:59:30 UTC) is the 10th, closed
--      00:30 Thai (17:30 UTC) is the 11th, a bill over midnight is the day it
--      closed, p_day null = today in Thailand, an empty day = headers only
--   7. reconciliation across the four files of one answer: bill total = sum of
--      its active dishes; payments not voided = bills paid, per day; cash:
--      received - change = due; void on another day than the payment; paid
--      again after a void; a cancelled bill; takeaway
--   8. warnings: open_bills (count, oldest) and voided_earlier
--   9. read only: no row of any table changes; nothing a screen must not show
--      (no uuid, no receipt token, no PromptPay number, no takeaway customer
--      name)
--
-- Every row is this file's own, written as the owner with the times set
-- directly, and rolled back. Money values are literals of the fixtures.
-- PromptPay number in the fixtures: the fake 0000000000.
begin;
select plan(89);

-- ---------------------------------------------------------------------------
-- Fixtures: staff
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('94000000-0000-0000-0000-000000000001', 't94-manager@test.local'),
  ('94000000-0000-0000-0000-000000000002', 't94-waiter@test.local'),
  ('94000000-0000-0000-0000-000000000003', 't94-kitchen@test.local'),
  ('94000000-0000-0000-0000-000000000004', 't94-inactive@test.local'),
  ('94000000-0000-0000-0000-000000000005', 't94-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('94000000-0000-0000-0000-000000000001', 'manager', 'T94 Manager',  true),
  ('94000000-0000-0000-0000-000000000002', 'waiter',  'T94 Waiter',   true),
  ('94000000-0000-0000-0000-000000000003', 'kitchen', 'T94 Kitchen',  true),
  ('94000000-0000-0000-0000-000000000004', 'manager', 'T94 Inactive', false);

-- The shop's PromptPay number: the fake one. It must never be in an export.
insert into public.shop_settings (id, promptpay_kind, promptpay_id)
values (true, 'mobile', '0000000000')
on conflict (id) do update set promptpay_kind = 'mobile', promptpay_id = '0000000000';

insert into public.tables (name, kind, sort_order) values
  ('t94-A', 'dine_in', 941), ('t94-B', 'dine_in', 942), ('t94-T', 'takeaway', 943),
  ('t94-E', 'dine_in', 944), ('t94-G', 'dine_in', 945), ('t94-F', 'dine_in', 946),
  ('t94-K', 'dine_in', 947), ('t94-I', 'dine_in', 948), ('t94-J', 'dine_in', 949);

create temp table t94_ids (k text primary key, v bigint not null) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t94_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t94_ids where k = p_key $$;

create function pg_temp.manager()  returns text language sql as $$ select '94000000-0000-0000-0000-000000000001' $$;
create function pg_temp.waiter()   returns text language sql as $$ select '94000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '94000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '94000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '94000000-0000-0000-0000-000000000005' $$;

-- A Thai wall-clock time as an instant.
create function pg_temp.bkk(p_text text) returns timestamptz
language sql as $$ select p_text::timestamp at time zone 'Asia/Bangkok' $$;

-- Runs p_sql as authenticated with auth.uid() = p_uid (null = as anon); the one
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

-- ---------------------------------------------------------------------------
-- Fixtures: bills, orders, dishes, payments (the owner writes them directly so
-- every time is set; the guards stay on). Thai days: D = 10 Mar 2026, D+1.
-- ---------------------------------------------------------------------------
create function pg_temp.mk_bill(p_table text, p_opened timestamptz, p_label text default null) returns bigint
language sql as $$
  insert into public.bills (table_id, status, opened_at, customer_label)
  select t.id, 'open', p_opened, p_label from public.tables t where t.name = p_table
  returning id
$$;

create function pg_temp.mk_order(p_bill bigint, p_source text, p_at timestamptz, p_kitchen text) returns bigint
language plpgsql as $$
declare v_id bigint;
begin
  insert into public.orders (bill_id, source, created_by, created_by_name, created_at)
  values (p_bill, p_source,
          case when p_source = 'staff' then '94000000-0000-0000-0000-000000000002'::uuid end,
          case when p_source = 'staff' then 'T94 Waiter' end,
          p_at)
  returning id into v_id;
  if p_kitchen <> 'pending' then
    update public.orders set kitchen_status = p_kitchen where id = v_id;
  end if;
  return v_id;
end $$;

create function pg_temp.mk_item(p_order bigint, p_item text, p_variant text, p_qty int, p_dining text,
                                p_note text, p_unit int) returns bigint
language plpgsql as $$
declare v_id bigint;
begin
  insert into public.order_items (order_id, item_name, variant_name, quantity, dining, note)
  values (p_order, p_item, p_variant, p_qty, p_dining, p_note)
  returning id into v_id;
  insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
  values (v_id, p_qty, p_unit, p_unit * p_qty, '{"variant": {"name": "x", "price": 1}}'::jsonb);
  return v_id;
end $$;

create function pg_temp.mk_opt(p_item bigint, p_group text, p_option text, p_qty int) returns void
language sql as $$
  insert into public.order_item_options (order_item_id, group_name, option_name, quantity)
  values (p_item, p_group, p_option, p_qty)
$$;

create function pg_temp.cancel_item(p_item bigint, p_at timestamptz, p_reason text, p_after boolean) returns void
language sql as $$
  update public.order_items
     set status = 'cancelled', cancel_reason = p_reason,
         cancelled_by = '94000000-0000-0000-0000-000000000002', cancelled_by_name = 'T94 Waiter',
         cancelled_at = p_at, cancelled_after_cooking = p_after
   where id = p_item
$$;

-- A payment, then the bill is paid and closed at the same instant.
create function pg_temp.pay(p_bill bigint, p_method text, p_due int, p_received int, p_change int,
                            p_at timestamptz, p_name text default 'T94 Waiter') returns bigint
language plpgsql as $$
declare v_id bigint;
begin
  insert into public.payments (bill_id, method, amount_due, cash_received, change_given,
                               received_by, received_by_name, received_at)
  values (p_bill, p_method, p_due, p_received, p_change,
          '94000000-0000-0000-0000-000000000002', p_name, p_at)
  returning id into v_id;
  update public.bills set status = 'paid', closed_at = p_at where id = p_bill;
  return v_id;
end $$;

-- A: dine-in, paid cash 10 Mar 12:30. Two dishes; a comma and quotes in a note.
select pg_temp.save('A', pg_temp.mk_bill('t94-A', pg_temp.bkk('2026-03-10 12:00:00')));
select pg_temp.save('oA', pg_temp.mk_order(pg_temp.id('A'), 'staff', pg_temp.bkk('2026-03-10 12:05:00'), 'done'));
select pg_temp.save('A1', pg_temp.mk_item(pg_temp.id('oA'), 'ก๋วยเตี๋ยวไก่ตุ๋น', 'พิเศษ', 1, 'dine_in', 'ไม่ใส่ผัก, "เผ็ด"', 60));
select pg_temp.mk_opt(pg_temp.id('A1'), 'เส้น', 'เส้นเล็ก', 1);
select pg_temp.mk_opt(pg_temp.id('A1'), 'ของเพิ่ม', 'ไข่', 2);
select pg_temp.save('A2', pg_temp.mk_item(pg_temp.id('oA'), 'ชาไทย', 'ราคาเดียว', 2, 'takeaway', null, 35));
select pg_temp.save('pA', pg_temp.pay(pg_temp.id('A'), 'cash', 130, 200, 70, pg_temp.bkk('2026-03-10 12:30:00')));

-- B: customer order, 3 dishes, one cancelled after cooking (its reason starts
--    with =); paid by transfer 13:40. Total = the two active dishes = 105.
select pg_temp.save('B', pg_temp.mk_bill('t94-B', pg_temp.bkk('2026-03-10 13:00:00')));
select pg_temp.save('oB', pg_temp.mk_order(pg_temp.id('B'), 'customer', pg_temp.bkk('2026-03-10 13:02:00'), 'done'));
select pg_temp.save('B1', pg_temp.mk_item(pg_temp.id('oB'), 'ข้าวผัด', 'ธรรมดา', 1, 'dine_in', null, 50));
select pg_temp.save('B2', pg_temp.mk_item(pg_temp.id('oB'), '@ผัดกะเพรา', 'หมูสับ', 1, 'dine_in', null, 55));
select pg_temp.save('B3', pg_temp.mk_item(pg_temp.id('oB'), 'น้ำเปล่า', 'ขวด', 1, 'dine_in', null, 10));
select pg_temp.cancel_item(pg_temp.id('B3'), pg_temp.bkk('2026-03-10 13:20:00'), '=SUM(1+1)', true);
select pg_temp.save('pB', pg_temp.pay(pg_temp.id('B'), 'transfer', 105, null, null, pg_temp.bkk('2026-03-10 13:40:00')));

-- T: takeaway slot with a customer name that must NEVER be exported; cash 18:00.
select pg_temp.save('T', pg_temp.mk_bill('t94-T', pg_temp.bkk('2026-03-10 17:50:00'), 'ชื่อลับ94'));
select pg_temp.save('oT', pg_temp.mk_order(pg_temp.id('T'), 'customer', pg_temp.bkk('2026-03-10 17:51:00'), 'done'));
select pg_temp.save('T1', pg_temp.mk_item(pg_temp.id('oT'), 'ชาไทย', 'ราคาเดียว', 1, 'takeaway', null, 35));
select pg_temp.save('pT', pg_temp.pay(pg_temp.id('T'), 'cash', 35, 40, 5, pg_temp.bkk('2026-03-10 18:00:00')));

-- E: a bill cancelled by the manager 14:30 (dishes untouched, total 50).
select pg_temp.save('E', pg_temp.mk_bill('t94-E', pg_temp.bkk('2026-03-10 14:00:00')));
select pg_temp.save('oE', pg_temp.mk_order(pg_temp.id('E'), 'staff', pg_temp.bkk('2026-03-10 14:01:00'), 'pending'));
select pg_temp.save('E1', pg_temp.mk_item(pg_temp.id('oE'), 'ข้าวผัด', 'ธรรมดา', 1, 'dine_in', null, 50));
update public.bills set status = 'cancelled', closed_at = pg_temp.bkk('2026-03-10 14:30:00') where id = pg_temp.id('E');
insert into public.status_events (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name)
values ('bill', pg_temp.id('E'), 'open', 'cancelled', '+เปลี่ยนใจ',
        '94000000-0000-0000-0000-000000000001', 'T94 Manager');

-- G: closed 16:59:30 UTC = 23:59:30 Thai, the 10th. The name starts with -.
select pg_temp.save('G', pg_temp.mk_bill('t94-G', pg_temp.bkk('2026-03-10 23:50:00')));
select pg_temp.save('oG', pg_temp.mk_order(pg_temp.id('G'), 'customer', pg_temp.bkk('2026-03-10 23:51:00'), 'done'));
select pg_temp.save('G1', pg_temp.mk_item(pg_temp.id('oG'), 'ชาไทย', 'ราคาเดียว', 1, 'dine_in', null, 35));
select pg_temp.save('pG', pg_temp.pay(pg_temp.id('G'), 'cash', 35, 35, 0, '2026-03-10 16:59:30+00', '-T94 Dash'));

-- F: opened 23:40 on the 10th, paid 00:20 on the 11th (over midnight): the 11th.
select pg_temp.save('F', pg_temp.mk_bill('t94-F', pg_temp.bkk('2026-03-10 23:40:00')));
select pg_temp.save('oF', pg_temp.mk_order(pg_temp.id('F'), 'customer', pg_temp.bkk('2026-03-10 23:41:00'), 'done'));
select pg_temp.save('F1', pg_temp.mk_item(pg_temp.id('oF'), 'ข้าวผัด', 'ธรรมดา', 1, 'dine_in', null, 50));
select pg_temp.save('pF', pg_temp.pay(pg_temp.id('F'), 'transfer', 50, null, null, pg_temp.bkk('2026-03-11 00:20:00')));

-- K: closed 17:30 UTC on the 10th = 00:30 Thai on the 11th: the 11th.
select pg_temp.save('K', pg_temp.mk_bill('t94-K', '2026-03-10 17:10:00+00'));
select pg_temp.save('oK', pg_temp.mk_order(pg_temp.id('K'), 'customer', '2026-03-10 17:11:00+00', 'done'));
select pg_temp.save('K1', pg_temp.mk_item(pg_temp.id('oK'), 'ชาไทย', 'ราคาเดียว', 1, 'dine_in', null, 35));
select pg_temp.save('pK', pg_temp.pay(pg_temp.id('K'), 'cash', 35, 35, 0, '2026-03-10 17:30:00+00'));

-- I: paid cash on the 10th 15:00, voided on the 11th 09:00 (bill open again),
--    paid again on the 11th 09:10.
select pg_temp.save('I', pg_temp.mk_bill('t94-I', pg_temp.bkk('2026-03-10 14:50:00')));
select pg_temp.save('oI', pg_temp.mk_order(pg_temp.id('I'), 'customer', pg_temp.bkk('2026-03-10 14:51:00'), 'done'));
select pg_temp.save('I1', pg_temp.mk_item(pg_temp.id('oI'), 'ข้าวผัด', 'ธรรมดา', 1, 'dine_in', null, 50));
select pg_temp.save('p1', pg_temp.pay(pg_temp.id('I'), 'cash', 50, 100, 50, pg_temp.bkk('2026-03-10 15:00:00')));
update public.payments
   set voided_at = pg_temp.bkk('2026-03-11 09:00:00'), voided_by = '94000000-0000-0000-0000-000000000001',
       voided_by_name = 'T94 Manager', void_reason = 'กดผิดบิล'
 where id = pg_temp.id('p1');
update public.bills set status = 'open', closed_at = null where id = pg_temp.id('I');
select pg_temp.save('p2', pg_temp.pay(pg_temp.id('I'), 'cash', 50, 50, 0, pg_temp.bkk('2026-03-11 09:10:00')));

-- J: a bill still open; a dish of it cancelled on the 11th 10:00.
select pg_temp.save('J', pg_temp.mk_bill('t94-J', pg_temp.bkk('2026-03-10 20:00:00')));
select pg_temp.save('oJ', pg_temp.mk_order(pg_temp.id('J'), 'customer', pg_temp.bkk('2026-03-10 20:01:00'), 'pending'));
select pg_temp.save('J1', pg_temp.mk_item(pg_temp.id('oJ'), 'ชาไทย', 'ราคาเดียว', 1, 'dine_in', null, 35));
select pg_temp.save('J2', pg_temp.mk_item(pg_temp.id('oJ'), 'ข้าวผัด', 'ธรรมดา', 1, 'dine_in', null, 50));
select pg_temp.cancel_item(pg_temp.id('J2'), pg_temp.bkk('2026-03-11 10:00:00'), 'ลูกค้าเปลี่ยนใจ', false);

-- ---------------------------------------------------------------------------
-- Helpers for reading the answer
-- ---------------------------------------------------------------------------
create function pg_temp.crlf() returns text language sql as $$ select E'\r\n' $$;

-- The answer for a day as the manager, jsonb (the text of an error if it fails).
create function pg_temp.export(p_day text) returns jsonb
language plpgsql as $$
declare v_text text;
begin
  v_text := pg_temp.as_user(pg_temp.manager(),
    case when p_day is null then 'select public.manager_export_day()::text'
         else format('select public.manager_export_day(%L::date)::text', p_day) end);
  if v_text like 'ERROR %' then
    return jsonb_build_object('error', v_text);
  end if;
  return v_text::jsonb;
end $$;

-- The csv text of one file of an answer (by key).
create function pg_temp.csv(p_answer jsonb, p_key text) returns text
language sql as $$
  select f ->> 'csv' from jsonb_array_elements(p_answer -> 'files') as f where f ->> 'key' = p_key
$$;

-- A quote-aware CSV reader: one text[] per record, the header first.
create function pg_temp.records(p_csv text) returns setof text[]
language plpgsql as $$
declare
  i int := 1; n int := length(p_csv); c text;
  v_field text := ''; v_row text[] := '{}'; v_quoted boolean := false;
begin
  while i <= n loop
    c := substr(p_csv, i, 1);
    if v_quoted then
      if c = '"' then
        if substr(p_csv, i + 1, 1) = '"' then v_field := v_field || '"'; i := i + 1;
        else v_quoted := false; end if;
      else v_field := v_field || c; end if;
    elsif c = '"' then v_quoted := true;
    elsif c = ',' then v_row := v_row || v_field; v_field := '';
    elsif c = E'\r' and substr(p_csv, i + 1, 1) = E'\n' then
      v_row := v_row || v_field; v_field := ''; return next v_row; v_row := '{}'; i := i + 1;
    else v_field := v_field || c; end if;
    i := i + 1;
  end loop;
end $$;

-- Every table's row count, as one text (read-only proof).
create function pg_temp.counts() returns text
language sql as $$
  select format('bills=%s orders=%s items=%s prices=%s opts=%s payments=%s events=%s signals=%s tokens=%s tables=%s settings=%s',
    (select count(*) from public.bills), (select count(*) from public.orders),
    (select count(*) from public.order_items), (select count(*) from public.order_item_prices),
    (select count(*) from public.order_item_options), (select count(*) from public.payments),
    (select count(*) from public.status_events), (select count(*) from public.kitchen_board_signals),
    (select count(*) from public.receipt_tokens), (select count(*) from public.tables),
    (select count(*) from public.shop_settings))
$$;

-- ---------------------------------------------------------------------------
-- 1. The function and its helpers
-- ---------------------------------------------------------------------------
select has_function('public', 'manager_export_day', array['date'], '1: manager_export_day(date) exists');
select function_returns('public', 'manager_export_day', array['date'], 'jsonb', '1: returns jsonb');
select is(
  (select p.prosecdef from pg_proc p where p.oid = 'public.manager_export_day(date)'::regprocedure),
  true, '1: security definer');
select is(
  (select p.provolatile from pg_proc p where p.oid = 'public.manager_export_day(date)'::regprocedure),
  's', '1: stable (the four files are of one snapshot)');
select is(
  (select p.proconfig from pg_proc p where p.oid = 'public.manager_export_day(date)'::regprocedure),
  array['search_path=""'], '1: search_path is empty');
select is(
  (select p.proowner::regrole::text from pg_proc p where p.oid = 'public.manager_export_day(date)'::regprocedure),
  'postgres', '1: owner postgres');
select ok(
  has_function_privilege('authenticated', 'public.manager_export_day(date)', 'execute')
  and not has_function_privilege('anon', 'public.manager_export_day(date)', 'execute')
  and not has_function_privilege('service_role', 'public.manager_export_day(date)', 'execute')
  and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                  where p.oid = 'public.manager_export_day(date)'::regprocedure and a.grantee = 0),
  '1: execute for authenticated only (not anon, service_role or PUBLIC)');
select is(
  (select count(*)::int from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname like 'export\_%'
     and (has_function_privilege('anon', p.oid, 'execute')
          or has_function_privilege('authenticated', p.oid, 'execute')
          or has_function_privilege('service_role', p.oid, 'execute'))),
  0, '1: the export_* helpers are executable by no API role');
select is(
  (select count(*)::int from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and (p.proname like 'export\_%' or p.proname like 'manager\_export%') and p.proname like '%token%'),
  0, '1: no export function has "token" in its name (11_table_tokens_test.sql:190-195)');

-- ---------------------------------------------------------------------------
-- 2. Who
-- ---------------------------------------------------------------------------
select is(pg_temp.as_user(pg_temp.manager(), $q$select public.manager_export_day('2026-03-10')->>'day'$q$),
  '2026-03-10', '2: a manager gets the day');
select is(pg_temp.as_user(pg_temp.waiter(), $q$select public.manager_export_day('2026-03-10')::text$q$),
  'ERROR P0001 staff_not_allowed', '2: a waiter is refused');
select is(pg_temp.as_user(pg_temp.kitchen(), $q$select public.manager_export_day('2026-03-10')::text$q$),
  'ERROR P0001 staff_not_allowed', '2: the kitchen is refused');
select is(pg_temp.as_user(pg_temp.inactive(), $q$select public.manager_export_day('2026-03-10')::text$q$),
  'ERROR P0001 staff_not_allowed', '2: an inactive manager is refused');
select is(pg_temp.as_user(pg_temp.nostaff(), $q$select public.manager_export_day('2026-03-10')::text$q$),
  'ERROR P0001 staff_not_allowed', '2: an account with no staff row is refused');
select is(pg_temp.as_user('', $q$select public.manager_export_day('2026-03-10')::text$q$),
  'ERROR P0001 staff_not_allowed', '2: no auth.uid() is refused');
select matches(pg_temp.as_user(null, $q$select public.manager_export_day('2026-03-10')::text$q$),
  '^ERROR 42501', '2: anon cannot execute (42501)');
select matches(pg_temp.as_user(pg_temp.manager(), $q$select public.manager_export_day((now() + interval '3 days')::date)::text$q$),
  '^ERROR 22023 invalid_day', '2: a day in the future is refused (invalid_day)');
select matches(pg_temp.as_user(pg_temp.manager(), $q$select public.manager_export_day('2019-12-31')::text$q$),
  '^ERROR 22023 invalid_day', '2: a day before 2020 is refused (invalid_day)');

-- ---------------------------------------------------------------------------
-- 3. The CSV text helper
-- ---------------------------------------------------------------------------
select is(public.export_csv_text('abc'), '"abc"', '3: plain text is quoted');
select is(public.export_csv_text('a,b'), '"a,b"', '3: a comma stays inside the quotes');
select is(public.export_csv_text('say "hi"'), '"say ""hi"""', '3: a quote is doubled');
select is(public.export_csv_text(E'a\nb'), E'"a\nb"', '3: a new line stays inside the quotes');
select is(public.export_csv_text(''), '""', '3: an empty text is ""');
select is(public.export_csv_text(null), '', '3: null is nothing (not even quotes)');
select is(public.export_csv_text('=1+1'), $$"'=1+1"$$, '3: = at the start gets a leading apostrophe');
select is(public.export_csv_text('+1'), $$"'+1"$$, '3: + at the start');
select is(public.export_csv_text('-1'), $$"'-1"$$, '3: - at the start');
select is(public.export_csv_text('@x'), $$"'@x"$$, '3: @ at the start');
select is(public.export_csv_text(E'\tx'), E'"\'\tx"', '3: TAB at the start');
select is(public.export_csv_text(E'\rx'), E'"\'\rx"', '3: CR at the start');
select is(public.export_csv_text('="x",y'), $$"'=""x"",y"$$, '3: injection guard and escaping together');
select is(public.export_csv_text(' =1'), '" =1"', '3: only the FIRST character counts');
select is(public.export_csv_text('a=b-c+d@e'), '"a=b-c+d@e"', '3: the characters inside are untouched');

-- ---------------------------------------------------------------------------
-- 4. The answer
-- ---------------------------------------------------------------------------
select pg_temp.save('t', 0);
create temp table t94_answer on commit drop as select pg_temp.export('2026-03-10') as d10, pg_temp.export('2026-03-11') as d11,
  pg_temp.export('2026-03-20') as empty_day;

select is((select array(select jsonb_object_keys(d10) order by 1) from t94_answer),
  array['day', 'files', 'open_bills', 'server_now', 'voided_earlier'], '4: the keys of the answer');
select is((select array(select f ->> 'key' from jsonb_array_elements(d10 -> 'files') f) from t94_answer),
  array['bills', 'items', 'payments', 'cancellations'], '4: four files in the agreed order');
select is((select array(select f ->> 'filename' from jsonb_array_elements(d10 -> 'files') f) from t94_answer),
  array['noodle-shop-2026-03-10-bills.csv', 'noodle-shop-2026-03-10-items.csv',
        'noodle-shop-2026-03-10-payments.csv', 'noodle-shop-2026-03-10-cancellations.csv'],
  '4: the file names');
select is((select array(select (f -> 'row_count')::text from jsonb_array_elements(d10 -> 'files') f) from t94_answer),
  array['5', '8', '5', '1'], '4: row counts of the 10th (5 bills, 8 dishes, 5 payments, 1 cancelled dish)');
select is((select array(select (f -> 'row_count')::text from jsonb_array_elements(d11 -> 'files') f) from t94_answer),
  array['3', '3', '3', '1'], '4: row counts of the 11th');
select is((select array(select jsonb_object_keys(f) order by 1)
           from t94_answer, jsonb_array_elements(d10 -> 'files') f limit 1),
  array['csv', 'filename', 'key', 'row_count'], '4: the keys of a file');

-- ---------------------------------------------------------------------------
-- 5. The files byte for byte
-- ---------------------------------------------------------------------------
select is(
  (select pg_temp.csv(d10, 'bills') from t94_answer),
  'รหัสบิล,โต๊ะ,ประเภทโต๊ะ,สถานะ,เปิดบิล,ปิดบิล,ยอดบิล (บาท),ยกเลิกโดย,เหตุผลที่ยกเลิก' || E'\r\n'
  || format('%s,"t94-A","dine_in","paid",2026-03-10 12:00:00,2026-03-10 12:30:00,130,,' || E'\r\n', pg_temp.id('A'))
  || format('%s,"t94-B","dine_in","paid",2026-03-10 13:00:00,2026-03-10 13:40:00,105,,' || E'\r\n', pg_temp.id('B'))
  || format($f$%s,"t94-E","dine_in","cancelled",2026-03-10 14:00:00,2026-03-10 14:30:00,50,"T94 Manager","'+เปลี่ยนใจ"$f$ || E'\r\n', pg_temp.id('E'))
  || format('%s,"t94-T","takeaway","paid",2026-03-10 17:50:00,2026-03-10 18:00:00,35,,' || E'\r\n', pg_temp.id('T'))
  || format('%s,"t94-G","dine_in","paid",2026-03-10 23:50:00,2026-03-10 23:59:30,35,,' || E'\r\n', pg_temp.id('G')),
  '5: bills of the 10th, byte for byte (cancelled bill with who and why; no customer name)');

select is(
  (select pg_temp.csv(d10, 'items') from t94_answer),
  'รหัสบิล,รหัสออเดอร์,รหัสรายการ,เวลาสั่ง,ช่องทางสั่ง,ผู้สั่ง,โต๊ะ,ทานที่ร้าน/ห่อกลับ,เมนู,แบบ,ตัวเลือก,หมายเหตุ,จำนวน,ราคาต่อหน่วย (บาท),ยอดรายการ (บาท),สถานะรายการ,สถานะครัว' || E'\r\n'
  || format($f$%s,%s,%s,2026-03-10 12:05:00,"staff","T94 Waiter","t94-A","dine_in","ก๋วยเตี๋ยวไก่ตุ๋น","พิเศษ","เส้น: เส้นเล็ก; ของเพิ่ม: ไข่ ×2","ไม่ใส่ผัก, ""เผ็ด""",1,60,60,"active","done"$f$ || E'\r\n',
            pg_temp.id('A'), pg_temp.id('oA'), pg_temp.id('A1'))
  || format('%s,%s,%s,2026-03-10 12:05:00,"staff","T94 Waiter","t94-A","takeaway","ชาไทย","ราคาเดียว",,,2,35,70,"active","done"' || E'\r\n',
            pg_temp.id('A'), pg_temp.id('oA'), pg_temp.id('A2'))
  || format('%s,%s,%s,2026-03-10 13:02:00,"customer",,"t94-B","dine_in","ข้าวผัด","ธรรมดา",,,1,50,50,"active","done"' || E'\r\n',
            pg_temp.id('B'), pg_temp.id('oB'), pg_temp.id('B1'))
  || format($f$%s,%s,%s,2026-03-10 13:02:00,"customer",,"t94-B","dine_in","'@ผัดกะเพรา","หมูสับ",,,1,55,55,"active","done"$f$ || E'\r\n',
            pg_temp.id('B'), pg_temp.id('oB'), pg_temp.id('B2'))
  || format('%s,%s,%s,2026-03-10 13:02:00,"customer",,"t94-B","dine_in","น้ำเปล่า","ขวด",,,1,10,10,"cancelled","done"' || E'\r\n',
            pg_temp.id('B'), pg_temp.id('oB'), pg_temp.id('B3'))
  || format('%s,%s,%s,2026-03-10 17:51:00,"customer",,"t94-T","takeaway","ชาไทย","ราคาเดียว",,,1,35,35,"active","done"' || E'\r\n',
            pg_temp.id('T'), pg_temp.id('oT'), pg_temp.id('T1'))
  || format('%s,%s,%s,2026-03-10 14:01:00,"staff","T94 Waiter","t94-E","dine_in","ข้าวผัด","ธรรมดา",,,1,50,50,"active","pending"' || E'\r\n',
            pg_temp.id('E'), pg_temp.id('oE'), pg_temp.id('E1'))
  || format('%s,%s,%s,2026-03-10 23:51:00,"customer",,"t94-G","dine_in","ชาไทย","ราคาเดียว",,,1,35,35,"active","done"' || E'\r\n',
            pg_temp.id('G'), pg_temp.id('oG'), pg_temp.id('G1')),
  '5: dishes of the 10th, byte for byte (options, price copies, cancelled dish, escaping, @ guard)');

select is(
  (select pg_temp.csv(d10, 'payments') from t94_answer),
  'รหัสการจ่าย,รหัสบิล,โต๊ะ,วิธี,ยอดที่ต้องจ่าย (บาท),รับมา (บาท),ทอน (บาท),ผู้รับเงิน,เวลารับเงิน,สถานะ,เวลา void,ผู้ void,เหตุผล void' || E'\r\n'
  || format('%s,%s,"t94-A","cash",130,200,70,"T94 Waiter",2026-03-10 12:30:00,"valid",,,' || E'\r\n', pg_temp.id('pA'), pg_temp.id('A'))
  || format('%s,%s,"t94-B","transfer",105,,,"T94 Waiter",2026-03-10 13:40:00,"valid",,,' || E'\r\n', pg_temp.id('pB'), pg_temp.id('B'))
  || format('%s,%s,"t94-I","cash",50,100,50,"T94 Waiter",2026-03-10 15:00:00,"voided",2026-03-11 09:00:00,"T94 Manager","กดผิดบิล"' || E'\r\n', pg_temp.id('p1'), pg_temp.id('I'))
  || format('%s,%s,"t94-T","cash",35,40,5,"T94 Waiter",2026-03-10 18:00:00,"valid",,,' || E'\r\n', pg_temp.id('pT'), pg_temp.id('T'))
  || format($f$%s,%s,"t94-G","cash",35,35,0,"'-T94 Dash",2026-03-10 23:59:30,"valid",,,$f$ || E'\r\n', pg_temp.id('pG'), pg_temp.id('G')),
  '5: payments of the 10th, byte for byte (transfer, void shown on the day of the payment, - guard)');

select is(
  (select pg_temp.csv(d10, 'cancellations') from t94_answer),
  'รหัสรายการ,รหัสบิล,รหัสออเดอร์,โต๊ะ,เมนู,แบบ,จำนวน,มูลค่า (บาท),เวลายกเลิก,ผู้ยกเลิก,เหตุผล,ยกเลิกหลังครัวเริ่มทำ' || E'\r\n'
  || format($f$%s,%s,%s,"t94-B","น้ำเปล่า","ขวด",1,10,2026-03-10 13:20:00,"T94 Waiter","'=SUM(1+1)","yes"$f$ || E'\r\n',
            pg_temp.id('B3'), pg_temp.id('B'), pg_temp.id('oB')),
  '5: cancelled dishes of the 10th, byte for byte (the = guard, the after-cooking flag)');

select is(
  (select pg_temp.csv(d11, 'bills') from t94_answer),
  'รหัสบิล,โต๊ะ,ประเภทโต๊ะ,สถานะ,เปิดบิล,ปิดบิล,ยอดบิล (บาท),ยกเลิกโดย,เหตุผลที่ยกเลิก' || E'\r\n'
  || format('%s,"t94-F","dine_in","paid",2026-03-10 23:40:00,2026-03-11 00:20:00,50,,' || E'\r\n', pg_temp.id('F'))
  || format('%s,"t94-K","dine_in","paid",2026-03-11 00:10:00,2026-03-11 00:30:00,35,,' || E'\r\n', pg_temp.id('K'))
  || format('%s,"t94-I","dine_in","paid",2026-03-10 14:50:00,2026-03-11 09:10:00,50,,' || E'\r\n', pg_temp.id('I')),
  '5: bills of the 11th (over midnight 00:20, 17:30 UTC = 00:30 Thai, paid again after a void)');
select is(
  (select pg_temp.csv(d11, 'payments') from t94_answer),
  'รหัสการจ่าย,รหัสบิล,โต๊ะ,วิธี,ยอดที่ต้องจ่าย (บาท),รับมา (บาท),ทอน (บาท),ผู้รับเงิน,เวลารับเงิน,สถานะ,เวลา void,ผู้ void,เหตุผล void' || E'\r\n'
  || format('%s,%s,"t94-F","transfer",50,,,"T94 Waiter",2026-03-11 00:20:00,"valid",,,' || E'\r\n', pg_temp.id('pF'), pg_temp.id('F'))
  || format('%s,%s,"t94-K","cash",35,35,0,"T94 Waiter",2026-03-11 00:30:00,"valid",,,' || E'\r\n', pg_temp.id('pK'), pg_temp.id('K'))
  || format('%s,%s,"t94-I","cash",50,50,0,"T94 Waiter",2026-03-11 09:10:00,"valid",,,' || E'\r\n', pg_temp.id('p2'), pg_temp.id('I')),
  '5: payments of the 11th (the second payment of the voided bill)');
select is(
  (select pg_temp.csv(d11, 'cancellations') from t94_answer),
  'รหัสรายการ,รหัสบิล,รหัสออเดอร์,โต๊ะ,เมนู,แบบ,จำนวน,มูลค่า (บาท),เวลายกเลิก,ผู้ยกเลิก,เหตุผล,ยกเลิกหลังครัวเริ่มทำ' || E'\r\n'
  || format('%s,%s,%s,"t94-J","ข้าวผัด","ธรรมดา",1,50,2026-03-11 10:00:00,"T94 Waiter","ลูกค้าเปลี่ยนใจ","no"' || E'\r\n',
            pg_temp.id('J2'), pg_temp.id('J'), pg_temp.id('oJ')),
  '5: cancelled dish of the 11th (by the day it was cancelled, of a bill still open)');
select is(
  (select array(select r[3] from t94_answer, pg_temp.records(pg_temp.csv(d11, 'items')) r offset 1)),
  array[pg_temp.id('F1')::text, pg_temp.id('K1')::text, pg_temp.id('I1')::text],
  '5: dishes of the 11th are those of the bills closed that day only (none of the open bill)');

-- ---------------------------------------------------------------------------
-- 6. Day edges, empty day, today
-- ---------------------------------------------------------------------------
select ok((select pg_temp.csv(d10, 'bills') like '%"t94-G"%' and pg_temp.csv(d10, 'bills') not like '%"t94-K"%'
           and pg_temp.csv(d10, 'bills') not like '%"t94-F"%' from t94_answer),
  '6: 23:59:30 Thai (16:59:30 UTC) is the 10th; 00:20 and 00:30 Thai are not');
select ok((select pg_temp.csv(d11, 'bills') like '%"t94-K"%' and pg_temp.csv(d11, 'bills') like '%"t94-F"%'
           and pg_temp.csv(d11, 'bills') not like '%"t94-G"%' from t94_answer),
  '6: 00:30 Thai (17:30 UTC of the 10th) and a bill closed after midnight are the 11th');
select is((select empty_day -> 'day' from t94_answer), '"2026-03-20"'::jsonb, '6: an empty day answers with that day');
select is((select array(select (f -> 'row_count')::text from jsonb_array_elements(empty_day -> 'files') f) from t94_answer),
  array['0', '0', '0', '0'], '6: an empty day has no rows');
select is((select pg_temp.csv(empty_day, 'bills') from t94_answer),
  'รหัสบิล,โต๊ะ,ประเภทโต๊ะ,สถานะ,เปิดบิล,ปิดบิล,ยอดบิล (บาท),ยกเลิกโดย,เหตุผลที่ยกเลิก' || E'\r\n',
  '6: an empty day is the header line only, with no error');
select is((select pg_temp.csv(empty_day, 'items') from t94_answer),
  'รหัสบิล,รหัสออเดอร์,รหัสรายการ,เวลาสั่ง,ช่องทางสั่ง,ผู้สั่ง,โต๊ะ,ทานที่ร้าน/ห่อกลับ,เมนู,แบบ,ตัวเลือก,หมายเหตุ,จำนวน,ราคาต่อหน่วย (บาท),ยอดรายการ (บาท),สถานะรายการ,สถานะครัว' || E'\r\n',
  '6: the items header of an empty day');
select is((select pg_temp.csv(empty_day, 'payments') from t94_answer),
  'รหัสการจ่าย,รหัสบิล,โต๊ะ,วิธี,ยอดที่ต้องจ่าย (บาท),รับมา (บาท),ทอน (บาท),ผู้รับเงิน,เวลารับเงิน,สถานะ,เวลา void,ผู้ void,เหตุผล void' || E'\r\n',
  '6: the payments header of an empty day');
select is((select pg_temp.csv(empty_day, 'cancellations') from t94_answer),
  'รหัสรายการ,รหัสบิล,รหัสออเดอร์,โต๊ะ,เมนู,แบบ,จำนวน,มูลค่า (บาท),เวลายกเลิก,ผู้ยกเลิก,เหตุผล,ยกเลิกหลังครัวเริ่มทำ' || E'\r\n',
  '6: the cancellations header of an empty day');
select is(pg_temp.export(null) ->> 'day', (now() at time zone 'Asia/Bangkok')::date::text,
  '6: no day = today in Thailand (from the database clock)');
select is(pg_temp.export(null) -> 'files', pg_temp.export((now() at time zone 'Asia/Bangkok')::date::text) -> 'files',
  '6: no day gives the same files as today named');
select is(pg_temp.export('2026-03-10') -> 'files', (select d10 -> 'files' from t94_answer),
  '6: asking again for the same day gives the same files');

-- ---------------------------------------------------------------------------
-- 7. Reconciliation across the four files of one answer
-- ---------------------------------------------------------------------------
-- bills: [1] id, [4] status, [7] total. items: [1] bill, [13] qty, [15] line, [16] status.
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'bills')) b
   where b[1] ~ '^[0-9]+$'
     and b[7]::int is distinct from (
       select coalesce(sum(i[15]::int), 0) from pg_temp.records(pg_temp.csv(a.d10, 'items')) i
       where i[1] = b[1] and i[16] = 'active')),
  0, '7: every bill of the 10th: total = sum of its active dishes in the items file');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d11, 'bills')) b
   where b[1] ~ '^[0-9]+$'
     and b[7]::int is distinct from (
       select coalesce(sum(i[15]::int), 0) from pg_temp.records(pg_temp.csv(a.d11, 'items')) i
       where i[1] = b[1] and i[16] = 'active')),
  0, '7: the same for the 11th (paid again after a void, over midnight)');
select is(
  (select sum(b[7]::int) from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'bills')) b where b[4] = 'paid'),
  305::bigint, '7: bills paid on the 10th: 130 + 105 + 35 + 35 (the voided one is not there, the cancelled one is not paid)');
select is(
  (select sum(p[5]::int) from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'payments')) p where p[10] = 'valid'),
  305::bigint, '7: payments not voided on the 10th = the bills paid on the 10th');
select is(
  (select sum(b[7]::int) from t94_answer a, pg_temp.records(pg_temp.csv(a.d11, 'bills')) b where b[4] = 'paid'),
  135::bigint, '7: bills paid on the 11th: 50 + 35 + 50');
select is(
  (select sum(p[5]::int) from t94_answer a, pg_temp.records(pg_temp.csv(a.d11, 'payments')) p where p[10] = 'valid'),
  135::bigint, '7: payments not voided on the 11th = the bills paid on the 11th');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'payments')) p
   where p[10] = 'valid' and p[4] = 'cash' and p[6]::int - p[7]::int is distinct from p[5]::int),
  0, '7: cash: received - change = due, on every row');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'payments')) p
   where p[4] = 'transfer' and (p[6] <> '' or p[7] <> '')),
  0, '7: transfer: no received / change');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'payments')) p
   where p[10] = 'voided'),
  1, '7: the voided payment is in the file of the day it was received');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d11, 'payments')) p
   where p[10] = 'voided'),
  0, '7: and not in the file of the day it was voided');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'bills')) b
   where b[4] = 'cancelled' and b[8] = 'T94 Manager' and b[9] = $$'+เปลี่ยนใจ$$),
  1, '7: the cancelled bill: who and why from the log');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'items')) i
   where i[8] = 'takeaway'),
  2, '7: dishes eaten away (a takeaway dish at a table and a dish of the takeaway slot)');
select is(
  (select b[3] from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'bills')) b where b[2] = 't94-T'),
  'takeaway', '7: the takeaway slot is marked takeaway');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'items')) i
   where i[1] ~ '^[0-9]+$' and i[1] not in (select b[1] from pg_temp.records(pg_temp.csv(a.d10, 'bills')) b)),
  0, '7: every dish belongs to a bill in the same answer');
select is(
  (select count(*)::int from t94_answer a, pg_temp.records(pg_temp.csv(a.d10, 'payments')) p
   where p[10] = 'valid' and p[2] not in (select b[1] from pg_temp.records(pg_temp.csv(a.d10, 'bills')) b where b[4] = 'paid')),
  0, '7: every payment not voided belongs to a paid bill of the same answer');

-- ---------------------------------------------------------------------------
-- 8. Warnings
-- ---------------------------------------------------------------------------
select is((select (d10 -> 'open_bills' ->> 'count')::int from t94_answer),
  (select count(*)::int from public.bills where status = 'open'),
  '8: open_bills.count = the bills open now (the one still open here included)');
select is((select d10 -> 'open_bills' ->> 'oldest_opened_at' from t94_answer),
  (select to_char(min(opened_at) at time zone 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS') from public.bills where status = 'open'),
  '8: open_bills.oldest_opened_at = the oldest, Thai time');
select is((select d11 -> 'voided_earlier' from t94_answer),
  jsonb_build_array(jsonb_build_object('day', '2026-03-10', 'count', 1)),
  '8: the 11th: one payment of the 10th was voided that day, so the 10th must be exported again');
select is((select d10 -> 'voided_earlier' from t94_answer), '[]'::jsonb,
  '8: the 10th: nothing of an earlier day was voided on it');
select is((select empty_day -> 'voided_earlier' from t94_answer), '[]'::jsonb, '8: an empty day: no warning');
select is(
  (select (jsonb_path_query_array(pg_temp.export('2026-03-10'), '$.files[*].csv')::text) like '%t94-J%'),
  false, '8: the bill still open is not in any file of the 10th');

-- ---------------------------------------------------------------------------
-- 9. Read only, and what must not leak
-- ---------------------------------------------------------------------------
select pg_temp.save('n', 0);
create temp table t94_counts (v text) on commit drop;
insert into t94_counts values (pg_temp.counts());
select pg_temp.export('2026-03-10');
select pg_temp.export('2026-03-11');
select pg_temp.export(null);
select is(pg_temp.counts(), (select v from t94_counts), '9: calling it three times changed no row of any table');
select is(
  (select count(*)::int from pg_proc p
   where p.oid = 'public.manager_export_day(date)'::regprocedure
     and p.prosrc ~* '(insert into|update public|delete from|for update|for share|for no key|lock table|set_config)'),
  0, '9: the source writes nothing and takes no lock');
select is(
  (select count(*)::int from pg_proc p
   where p.oid = 'public.manager_export_day(date)'::regprocedure
     and p.prosrc ~* '(price_line|menu_variants|menu_items|price_delta)'),
  0, '9: no price is computed or read from the menu (copies and bill_total only)');

create temp table t94_all (txt text) on commit drop;
insert into t94_all
select string_agg(f ->> 'csv', E'\n') from (
  select jsonb_array_elements(pg_temp.export('2026-03-10') -> 'files') f
  union all select jsonb_array_elements(pg_temp.export('2026-03-11') -> 'files')
  union all select jsonb_array_elements(pg_temp.export(null) -> 'files')) x;
select ok((select txt !~ '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-' from t94_all), '9: no uuid anywhere');
select ok((select txt !~ '[0-9a-f]{32}' from t94_all), '9: no 32-hex string (a receipt token) anywhere');
select is(
  (select count(*)::int from public.receipt_tokens t, t94_all a where position(t.token in a.txt) > 0),
  0, '9: no receipt token of any payment is in the files');
select ok((select position('94000000-0000-0000-0000' in txt) = 0 from t94_all), '9: no staff id');
select ok((select position('0000000000' in txt) = 0 from t94_all), '9: the PromptPay number (the fake 0000000000) is not in the files');
select ok((select position('ชื่อลับ94' in txt) = 0 from t94_all), '9: the takeaway customer name is not in the files');
select ok((select txt not like '%promptpay%' and txt not like '%token%' from t94_all), '9: no such words as column names');

select * from finish();
rollback;
