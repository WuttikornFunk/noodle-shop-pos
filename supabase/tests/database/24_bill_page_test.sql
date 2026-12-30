-- T7.4 (part 1): the bill page's data (RED until 20261128100000_bill_page.sql).
-- Design: docs/design/waiter-ui.md section 11 (approved by the project
-- owner 28 Nov 2026: Q1ก Q3ก, decisions ก / ข). Run with: npm run test:db
--
-- Contract under test:
--   A  table-level SELECT on public.payments and public.status_events is
--      revoked from authenticated (no column is granted back); anon has
--      none (since T4.3). Every staff role, a user without a staff row and
--      an inactive account get 42501 on a direct read, whole table or one
--      column. The two RLS policies stay (Q3ก).
--   B  everything that reads / writes the two tables still works for the
--      roles allowed to call it: staff_record_payment, manager_void_payment,
--      staff_cancel_order_item, staff_cancel_order, manager_cancel_bill,
--      waiter_place_order, kitchen_set_status, kitchen_get_done (and the
--      guards behind them).
--   C  waiter_get_table (waiter / manager):
--      round.ordered_by_name = orders.created_by_name (null for a customer
--      round); bill.payments = every payment of the open bill, ordered by
--      received_at then id:
--        {method, amount_due, cash_received, change_given,
--         received_by_name, received_at, voided: null | {reason, by_name, at}}
--      read from the payments row (nothing computed). On an open bill every
--      payment is voided (bills_guard). A paid bill is still bill: null.
--      No uuid, no payment id, no status_events.
--   D  the kitchen: waiter_get_table refused; kitchen_get_board /
--      kitchen_get_done carry no money key and no staff name key.
--
-- Times: every function call inside one transaction gets the same now(),
-- so the payments made through the functions tie on received_at. The order
-- "by time" is checked on table t74-T, whose two voided payments are
-- written directly as postgres (fixture only) with received_at set so the
-- later id is the earlier payment.
--
-- Money values are literals from SPEC.md 6 (never computed here):
--   ชาไทย (ราคาเดียว) = 25; cash 500 on 25 -> change 475;
--   t74-A after the second round: 25 + 25 = 50.
begin;
select plan(52);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('74000000-0000-0000-0000-000000000001', 't74-waiter@test.local'),
  ('74000000-0000-0000-0000-000000000002', 't74-manager@test.local'),
  ('74000000-0000-0000-0000-000000000003', 't74-kitchen@test.local'),
  ('74000000-0000-0000-0000-000000000004', 't74-inactive@test.local'),
  ('74000000-0000-0000-0000-000000000005', 't74-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('74000000-0000-0000-0000-000000000001', 'waiter',  'T74 Waiter',   true),
  ('74000000-0000-0000-0000-000000000002', 'manager', 'T74 Manager',  true),
  ('74000000-0000-0000-0000-000000000003', 'kitchen', 'T74 Kitchen',  true),
  ('74000000-0000-0000-0000-000000000004', 'manager', 'T74 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t74-A', 'dine_in', 981, true),   -- customer round + waiter round, paid / voided twice
  ('t74-B', 'dine_in', 982, true),   -- customer round only, never paid
  ('t74-P', 'dine_in', 983, true),   -- paid (live payment)
  ('t74-T', 'dine_in', 984, true),   -- two voided payments written directly (order by time)
  ('t74-C', 'dine_in', 985, true);   -- cancels / cancelled bill (part B)

create temp table t74_ids (k text primary key, v bigint not null) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t74_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t74_ids where k = p_key $$;

create function pg_temp.waiter()   returns text language sql as $$ select '74000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '74000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '74000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '74000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '74000000-0000-0000-0000-000000000005' $$;

create function pg_temp.table_id(p_name text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.tables where name = p_name;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: table % not found exactly once', p_name;
end $$;

create function pg_temp.open_bill(p_table text) returns bigint
language sql as $$
  select b.id from public.bills b where b.table_id = pg_temp.table_id(p_table) and b.status = 'open'
$$;

-- ชาไทย x1 = 25 (SPEC 6.5)
create function pg_temp.tea() returns jsonb
language plpgsql as $$
declare v_item bigint; v_variant bigint;
begin
  select i.id, v.id into strict v_item, v_variant
  from public.menu_items i join public.menu_variants v on v.item_id = i.id
  where i.name = 'ชาไทย' and v.name = 'ราคาเดียว';
  return jsonb_build_array(jsonb_build_object('item_id', v_item, 'variant_id', v_variant,
                                              'options', '[]'::jsonb, 'quantity', 1));
exception when no_data_found or too_many_rows then
  raise exception 'test data: ชาไทย / ราคาเดียว not found exactly once';
end $$;

-- p_expr as authenticated with auth.uid() = p_uid (one value, cast to
-- text), or 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_uid text, p_expr text) returns text
language plpgsql as $$
declare v_result text; v_state text; v_msg text;
begin
  begin
    perform set_config('request.jwt.claim.sub', p_uid, true);
    set local role authenticated;
    execute 'select (' || p_expr || ')::text' into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := format('ERROR %s %s', v_state, v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return coalesce(nullif(v_result, ''), 'ok');
end $$;

-- Just the outcome: 'ok' or the SQLSTATE.
create function pg_temp.state(p_uid text, p_expr text) returns text
language sql as $$
  select case when r like 'ERROR %' then split_part(r, ' ', 2) else 'ok' end
  from (select pg_temp.as_user(p_uid, p_expr) as r) x
$$;

-- The same as anon.
create function pg_temp.anon_state(p_expr text) returns text
language plpgsql as $$
declare v text;
begin
  begin
    set local role anon;
    execute 'select (' || p_expr || ')::text' into v;
    reset role;
    return 'ok';
  exception when others then
    get stacked diagnostics v = returned_sqlstate;
    return v;
  end;
end $$;

create function pg_temp.table_doc(p_uid text, p_table text) returns jsonb
language plpgsql as $$
declare v text;
begin
  v := pg_temp.as_user(p_uid, format('public.waiter_get_table(%s)', pg_temp.table_id(p_table)));
  if v like 'ERROR %' then
    return jsonb_build_object('error', split_part(v, ' ', 2), 'reason', substr(v, length(split_part(v, ' ', 2)) + 8));
  end if;
  return v::jsonb;
end $$;

-- Every key of every object anywhere in the document, as a sorted array.
create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

create function pg_temp.uuid_count(p_doc jsonb) returns int
language sql as $$
  select count(*)::int from jsonb_path_query(p_doc, 'strict $.**') v
  where jsonb_typeof(v) = 'string'
    and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
$$;

-- What the payments rows of a bill should look like in the answer, built
-- from the rows (ordered by received_at, id).
create function pg_temp.rows_of(p_bill bigint) returns jsonb
language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'method', p.method, 'amount_due', p.amount_due,
           'cash_received', p.cash_received, 'change_given', p.change_given,
           'received_by_name', p.received_by_name, 'received_at', p.received_at,
           'voided', case when p.voided_at is not null then jsonb_build_object(
                       'reason', p.void_reason, 'by_name', p.voided_by_name, 'at', p.voided_at) end)
         order by p.received_at, p.id), '[]'::jsonb)
  from public.payments p where p.bill_id = p_bill
$$;

-- ---------------------------------------------------------------------------
-- Orders and payments
-- ---------------------------------------------------------------------------
-- A: round 1 by the customer (QR), round 2 by the waiter (waiter_place_order).
select set_config('t74.token_a',
  (select k.token from public.table_tokens k where k.table_id = pg_temp.table_id('t74-A')), true);
select set_config('t74.tea', pg_temp.tea()::text, true);
set local role anon;
select public.customer_place_order(current_setting('t74.token_a'), current_setting('t74.tea')::jsonb,
                                   '74000000-0000-0000-0000-0000000000a1');
reset role;
select pg_temp.save('billA', pg_temp.open_bill('t74-A'));
select pg_temp.save('A2', (pg_temp.as_user(pg_temp.waiter(),
  format('public.waiter_place_order(%s, %L::jsonb, %L::uuid)', pg_temp.table_id('t74-A'),
         current_setting('t74.tea'), '74000000-0000-0000-0000-0000000000a2'))::jsonb ->> 'order_id')::bigint);

-- B: one customer round.
select set_config('t74.token_b',
  (select k.token from public.table_tokens k where k.table_id = pg_temp.table_id('t74-B')), true);
set local role anon;
select public.customer_place_order(current_setting('t74.token_b'), current_setting('t74.tea')::jsonb,
                                   '74000000-0000-0000-0000-0000000000b1');
reset role;
select pg_temp.save('billB', pg_temp.open_bill('t74-B'));

-- P: the manager orders (place_order as postgres, the manager as actor), the
-- waiter takes the cash. Paid, not voided.
select public.place_order(pg_temp.table_id('t74-P'), pg_temp.tea(), pg_temp.manager()::uuid);
select pg_temp.save('billP', pg_temp.open_bill('t74-P'));

-- T: a waiter round, then two voided payments written directly (fixture):
-- the first id was received 1 h ago, the second id 3 h ago.
select public.place_order(pg_temp.table_id('t74-T'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billT', pg_temp.open_bill('t74-T'));
insert into public.payments (bill_id, method, amount_due, cash_received, change_given,
                             received_by, received_by_name, received_at)
values (pg_temp.id('billT'), 'transfer', 25, null, null,
        pg_temp.waiter()::uuid, 'T74 Waiter', now() - interval '1 hour');
update public.payments set voided_at = now() - interval '50 minutes', voided_by = pg_temp.manager()::uuid,
       void_reason = 'T74 โอนไม่เข้า'
where bill_id = pg_temp.id('billT') and voided_at is null;
insert into public.payments (bill_id, method, amount_due, cash_received, change_given,
                             received_by, received_by_name, received_at)
values (pg_temp.id('billT'), 'cash', 25, 100, 75,
        pg_temp.manager()::uuid, 'T74 Manager', now() - interval '3 hours');
update public.payments set voided_at = now() - interval '170 minutes', voided_by = pg_temp.manager()::uuid,
       void_reason = 'T74 กดผิดโต๊ะ'
where bill_id = pg_temp.id('billT') and voided_at is null;

-- C: for the cancel wrappers.
select pg_temp.save('C1', (select order_id from public.place_order(pg_temp.table_id('t74-C'),
  pg_temp.tea() || pg_temp.tea() || pg_temp.tea(), pg_temp.waiter()::uuid)));
select pg_temp.save('billC', pg_temp.open_bill('t74-C'));

-- ===========================================================================
-- A. Privileges
-- ===========================================================================
select is(has_table_privilege('authenticated', 'public.payments', 'SELECT'), false,
  'A: authenticated has no table-level SELECT on payments');
select is(has_table_privilege('authenticated', 'public.status_events', 'SELECT'), false,
  'A: authenticated has no table-level SELECT on status_events');
select is(has_any_column_privilege('authenticated', 'public.payments', 'SELECT')
          or has_any_column_privilege('authenticated', 'public.status_events', 'SELECT'), false,
  'A: authenticated has no column granted back on either table');
select is(has_any_column_privilege('anon', 'public.payments', 'SELECT')
          or has_any_column_privilege('anon', 'public.status_events', 'SELECT'), false,
  'A: anon has no SELECT on either table (unchanged since T4.3)');
select is(
  (select string_agg(tablename || ':' || policyname, ',' order by tablename)
   from pg_policies where schemaname = 'public' and tablename in ('payments', 'status_events')),
  'payments:waiter read: payments,status_events:waiter read: status_events',
  'A: the two RLS policies stay (Q3ก)');

select is(
  (select string_agg(r.who || '=' || pg_temp.state(r.uid, 'select count(*) from public.payments'), ' ' order by r.n)
   from (values (1, 'kitchen', pg_temp.kitchen()), (2, 'waiter', pg_temp.waiter()),
                (3, 'manager', pg_temp.manager()), (4, 'nostaff', pg_temp.nostaff()),
                (5, 'inactive', pg_temp.inactive())) as r(n, who, uid)),
  'kitchen=42501 waiter=42501 manager=42501 nostaff=42501 inactive=42501',
  'A: count(*) of payments refused for every logged-in user');
select is(
  (select string_agg(r.who || '=' || pg_temp.state(r.uid, 'select count(*) from public.status_events'), ' ' order by r.n)
   from (values (1, 'kitchen', pg_temp.kitchen()), (2, 'waiter', pg_temp.waiter()),
                (3, 'manager', pg_temp.manager()), (4, 'nostaff', pg_temp.nostaff()),
                (5, 'inactive', pg_temp.inactive())) as r(n, who, uid)),
  'kitchen=42501 waiter=42501 manager=42501 nostaff=42501 inactive=42501',
  'A: count(*) of status_events refused for every logged-in user');
select is(pg_temp.state(pg_temp.waiter(), 'select string_agg(amount_due::text, '','') from public.payments'), '42501',
  'A: the waiter cannot read one column of payments (amount_due)');
select is(pg_temp.state(pg_temp.manager(), 'select string_agg(received_by_name, '','') from public.payments'), '42501',
  'A: the manager cannot read payments.received_by_name');
select is(pg_temp.state(pg_temp.manager(), 'select string_agg(reason, '','') from public.status_events'), '42501',
  'A: the manager cannot read status_events.reason');
select is(pg_temp.state(pg_temp.waiter(), 'select string_agg(actor_name, '','') from public.status_events'), '42501',
  'A: the waiter cannot read status_events.actor_name');
select is(pg_temp.anon_state('select count(*) from public.payments') || ' ' ||
          pg_temp.anon_state('select count(*) from public.status_events'), '42501 42501',
  'A: anon is refused on both');

-- ===========================================================================
-- B. The functions behind the screens still work
-- ===========================================================================
-- t74-A: cash 500 by the waiter, voided by the manager, then a transfer by
-- the manager, voided by the manager: two voided payments, bill open.
select is(pg_temp.as_user(pg_temp.waiter(),
  format('(select change_given from public.staff_record_payment(%s, %L, 500, 50))', pg_temp.id('billA'), 'cash')),
  '450', 'B: staff_record_payment (waiter, cash 500 on bill 50) works: change 450');
select is((select status from public.bills where id = pg_temp.id('billA')), 'paid',
  'B: the bill is paid (bills_guard read payments)');
select pg_temp.save('A_pay1', (select max(id) from public.payments where bill_id = pg_temp.id('billA')));
select is(pg_temp.as_user(pg_temp.manager(),
  format('public.manager_void_payment(%s, %L)', pg_temp.id('A_pay1'), 'T74 ทอนผิด')),
  'ok', 'B: manager_void_payment works');
select is((select status from public.bills where id = pg_temp.id('billA')), 'open',
  'B: the bill is open again');
select is(pg_temp.as_user(pg_temp.manager(),
  format('(select amount_due from public.staff_record_payment(%s, %L, null, 50))', pg_temp.id('billA'), 'transfer')),
  '50', 'B: staff_record_payment (manager, transfer) works again on the reopened bill');
select pg_temp.save('A_pay2', (select max(id) from public.payments where bill_id = pg_temp.id('billA')));
select is(pg_temp.as_user(pg_temp.manager(),
  format('public.manager_void_payment(%s, %L)', pg_temp.id('A_pay2'), 'T74 โอนผิดบัญชี')),
  'ok', 'B: manager_void_payment works a second time');
select is(pg_temp.as_user(pg_temp.waiter(),
  format('public.manager_void_payment(%s, %L)', pg_temp.id('A_pay2'), 'x')),
  'ERROR P0001 staff_not_allowed', 'B: the waiter still cannot void');

-- t74-P: paid and stays paid.
select is(pg_temp.as_user(pg_temp.waiter(),
  format('(select change_given from public.staff_record_payment(%s, %L, 100, 25))', pg_temp.id('billP'), 'cash')),
  '75', 'B: staff_record_payment on t74-P (cash 100 on 25): change 75');

-- t74-C: cancels write status_events.
select is(pg_temp.as_user(pg_temp.waiter(),
  format('public.staff_cancel_order_item(%s, %L)',
         (select min(id) from public.order_items where order_id = pg_temp.id('C1')), 'T74 สั่งผิด')),
  'ok', 'B: staff_cancel_order_item works');
select is(pg_temp.as_user(pg_temp.waiter(),
  format('public.staff_cancel_order(%s, %L)', pg_temp.id('C1'), 'T74 ลูกค้าเปลี่ยนใจ')),
  '2', 'B: staff_cancel_order works (2 dishes left)');
select is(pg_temp.as_user(pg_temp.kitchen(),
  format('public.kitchen_set_status(%s, %L, %L)', pg_temp.id('A2'), 'pending', 'done')) like 'ERROR%', false,
  'B: kitchen_set_status works (writes status_events)');
select is(pg_temp.as_user(pg_temp.manager(),
  format('public.manager_cancel_bill(%s, %L)', pg_temp.id('billC'), 'T74 ปิดร้าน')),
  'ok', 'B: manager_cancel_bill works');
select is((pg_temp.as_user(pg_temp.kitchen(), 'public.kitchen_get_done()')::jsonb -> 'orders') @>
          jsonb_build_array(jsonb_build_object('order_id', pg_temp.id('A2'))), true,
  'B: kitchen_get_done (reads status_events) lists the done order');

select is(
  (select string_agg(e.entity_type || ':' || e.to_status || ':' || coalesce(e.actor_name, '-'), ',' order by e.id)
   from public.status_events e
   where (e.entity_type = 'payment' and e.entity_id in (pg_temp.id('A_pay1'), pg_temp.id('A_pay2')))
      or (e.entity_type = 'bill' and e.entity_id in (pg_temp.id('billA'), pg_temp.id('billC'))
          and e.from_status is not null)),
  'bill:paid:T74 Waiter,payment:voided:T74 Manager,bill:open:T74 Manager,'
  'bill:paid:T74 Manager,payment:voided:T74 Manager,bill:open:T74 Manager,'
  'bill:cancelled:T74 Manager',
  'B: the functions still log who did what in status_events');

-- ===========================================================================
-- C. waiter_get_table
-- ===========================================================================
create temp table t74_docs on commit drop as
select pg_temp.table_doc(pg_temp.waiter(),  't74-A') as a,
       pg_temp.table_doc(pg_temp.manager(), 't74-A') as a_m,
       pg_temp.table_doc(pg_temp.waiter(),  't74-B') as b,
       pg_temp.table_doc(pg_temp.waiter(),  't74-P') as p,
       pg_temp.table_doc(pg_temp.waiter(),  't74-T') as t;

select is(a ? 'error', false, 'C: the waiter reads t74-A') from t74_docs;
select is(a_m - 'server_now', a - 'server_now', 'C: the manager gets the same answer') from t74_docs;

-- ordered_by_name
select is(jsonb_path_query_array(a, '$.bill.rounds[*].ordered_by_name'), '[null, "T74 Waiter"]'::jsonb,
  'C: ordered_by_name: null for the customer round, the waiter''s name for the waiter round') from t74_docs;
select is(jsonb_path_query_array(a, '$.bill.rounds[*].source'), '["customer", "staff"]'::jsonb,
  'C: the two rounds are customer then staff') from t74_docs;
select is(jsonb_path_query_array(t, '$.bill.rounds[*].ordered_by_name'), '["T74 Waiter"]'::jsonb,
  'C: t74-T: place_order with the waiter as actor -> the waiter''s name') from t74_docs;
select is(a -> 'bill' -> 'rounds' -> 1 ->> 'ordered_by_name',
  (select o.created_by_name from public.orders o where o.id = pg_temp.id('A2')),
  'C: ordered_by_name is orders.created_by_name') from t74_docs;
select is(
  (select count(*)::int from jsonb_array_elements(a -> 'bill' -> 'rounds') r
   where (r ->> 'source' = 'customer') <> (r -> 'ordered_by_name' = 'null'::jsonb)),
  0, 'C: ordered_by_name is null exactly when the customer ordered') from t74_docs;

-- payments of the open bill t74-A
select is(jsonb_typeof(a -> 'bill' -> 'payments'), 'array', 'C: bill.payments is an array') from t74_docs;
select is(jsonb_array_length(a -> 'bill' -> 'payments'), 2, 'C: both voided payments of t74-A are listed (Q5ก)') from t74_docs;
select is(
  (select count(*)::int from jsonb_array_elements(a -> 'bill' -> 'payments') pay
   where array(select jsonb_object_keys(pay) order by 1)
         <> array['amount_due', 'cash_received', 'change_given', 'method', 'received_at', 'received_by_name', 'voided']),
  0, 'C: every payment has exactly the 7 keys') from t74_docs;
select is(
  (select count(*)::int from jsonb_array_elements(a -> 'bill' -> 'payments') pay
   where jsonb_typeof(pay -> 'voided') <> 'object'
      or array(select jsonb_object_keys(pay -> 'voided') order by 1) <> array['at', 'by_name', 'reason']),
  0, 'C: every payment of the open bill is voided, voided has exactly at, by_name, reason') from t74_docs;
select is(a -> 'bill' -> 'payments', pg_temp.rows_of(pg_temp.id('billA')),
  'C: t74-A payments are the payments rows, in order') from t74_docs;
select is(a -> 'bill' -> 'payments' -> 0,
  jsonb_build_object('method', 'cash', 'amount_due', 50, 'cash_received', 500, 'change_given', 450,
                     'received_by_name', 'T74 Waiter',
                     'received_at', (select received_at from public.payments where id = pg_temp.id('A_pay1')),
                     'voided', jsonb_build_object('reason', 'T74 ทอนผิด', 'by_name', 'T74 Manager',
                       'at', (select voided_at from public.payments where id = pg_temp.id('A_pay1')))),
  'C: first payment: cash 50, received 500, change 450, by T74 Waiter, voided by T74 Manager with the reason') from t74_docs;
select is(((a -> 'bill' -> 'payments' -> 1) - 'received_at') - 'voided',
  '{"method": "transfer", "amount_due": 50, "cash_received": null, "change_given": null, "received_by_name": "T74 Manager"}'::jsonb,
  'C: second payment: transfer 50, no cash / change, by T74 Manager') from t74_docs;
select is(a -> 'bill' -> 'payments' -> 1 -> 'voided' -> 'reason', '"T74 โอนผิดบัญชี"'::jsonb,
  'C: second payment voided with its own reason') from t74_docs;
select is((a -> 'bill' ->> 'total')::int, public.bill_total(pg_temp.id('billA')), 'C: total is still bill_total (50)') from t74_docs;

-- ordered by received_at, not by id
select is(jsonb_path_query_array(t, '$.bill.payments[*].voided.reason'), '["T74 กดผิดโต๊ะ", "T74 โอนไม่เข้า"]'::jsonb,
  'C: t74-T: the payment received 3 h ago comes before the one received 1 h ago (by time, not id)') from t74_docs;
select is(t -> 'bill' -> 'payments', pg_temp.rows_of(pg_temp.id('billT')),
  'C: t74-T payments are the rows, cash 100 / change 75 as written') from t74_docs;

-- B never paid; P paid
select is(b -> 'bill' -> 'payments', '[]'::jsonb, 'C: t74-B (never paid): payments []') from t74_docs;
select is(jsonb_path_query_array(b, '$.bill.rounds[*].ordered_by_name'), '[null]'::jsonb,
  'C: t74-B: the customer round has ordered_by_name null') from t74_docs;
select is(p -> 'bill', 'null'::jsonb, 'C: t74-P (paid): bill null, the live payment is not shown here (T7.5)') from t74_docs;

-- nothing forbidden
select is(pg_temp.uuid_count(a) + pg_temp.uuid_count(t), 0, 'C: no uuid anywhere') from t74_docs;
select is(
  (select count(*)::int from unnest(pg_temp.all_keys(a) || pg_temp.all_keys(t)) k
   where k in ('id', 'payment_id', 'received_by', 'voided_by', 'voided_by_name', 'void_reason', 'shift_id',
               'created_by', 'created_by_name', 'actor_id', 'actor_name', 'entity_type', 'from_status', 'to_status')),
  0, 'C: no payment id, staff id, raw column name or status_events key') from t74_docs;
select is(pg_temp.all_keys(a),
  array['amount_due', 'at', 'bill', 'bill_id', 'by_name', 'cancelled', 'cash_received', 'change_given', 'customer_label',
        'dining', 'item_name', 'items', 'kind', 'kitchen_status', 'line_total', 'method', 'name', 'note',
        'opened_at', 'options', 'order_id', 'order_item_id', 'ordered_at', 'ordered_by_name', 'payments',
        'quantity', 'reason', 'received_at', 'received_by_name', 'round', 'rounds', 'server_now', 'source',
        'table', 'table_id', 'total', 'variant_name', 'voided'],
  'C: every key in the t74-A answer is an allowed one') from t74_docs;

-- ===========================================================================
-- D. The kitchen
-- ===========================================================================
select is(pg_temp.table_doc(pg_temp.kitchen(), 't74-A') ->> 'reason', 'staff_not_allowed',
  'D: the kitchen cannot call waiter_get_table');
select is(
  (select count(*)::int
   from unnest(pg_temp.all_keys(pg_temp.as_user(pg_temp.kitchen(), 'public.kitchen_get_board()')::jsonb)
            || pg_temp.all_keys(pg_temp.as_user(pg_temp.kitchen(), 'public.kitchen_get_done()')::jsonb)) k
   where k in ('payments', 'method', 'amount_due', 'cash_received', 'change_given', 'received_by_name',
               'received_at', 'voided', 'total', 'line_total', 'unit_price', 'ordered_by_name', 'by_name')),
  0, 'D: kitchen_get_board / kitchen_get_done carry no money key and no staff name key');

select * from finish();
rollback;
