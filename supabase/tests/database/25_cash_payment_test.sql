-- T7.5 (part 1): cash payment data (RED until 20261128200000_cash_payment.sql).
-- Design: docs/design/waiter-ui.md section 12 (approved by the project
-- owner 28 Nov 2026: Q1ก Q2ก Q3ข Q4ก Q6ก). Run with: npm run test:db
--
-- Contract under test:
--   A  public.cash_change(p_total integer, p_received integer) returns integer
--      internal (no execute for public / anon / authenticated /
--      service_role), immutable, search_path ''. null or negative ->
--      22023 invalid_cash_change_input; received < total -> P0001
--      cash_insufficient; else received - total (never negative).
--      record_payment calls it (Q2ก) and still behaves as before
--      (08_record_payment_test.sql, unchanged).
--   B  public.waiter_preview_cash(p_bill_id bigint, p_cash_received integer)
--      returns jsonb, stable, security definer, search_path '', execute for
--      authenticated only. Checks in this order: role waiter / manager
--      (else staff_not_allowed, before anything else); cash null / < 0 ->
--      22023 invalid_cash_received; bill_not_found; bill_not_open. Returns
--      exactly {amount_due, cash_received, enough, change_given, short_by}:
--      amount_due = bill_total; enough: change_given = cash_change, short_by
--      null; not enough: change_given null, short_by = amount_due - cash.
--      Writes nothing, locks nothing. The preview equals what
--      staff_record_payment then records with expected_total = amount_due;
--      a total changed after the preview -> bill_total_changed, no payment.
--   C  public.waiter_get_bill(p_bill_id bigint) returns jsonb (same
--      attributes as B): {server_now, table: {table_id, name, kind},
--      bill: {bill_id, status, customer_label, opened_at, closed_at, total,
--      rounds, payments}}; rounds and payments have the shape of
--      waiter_get_table (a live payment has voided null). Scope (Q4ก): an
--      open bill, or opened_at / closed_at today in Asia/Bangkok; anything
--      else bill_not_found, the same as an unknown id. No uuid, no payment
--      id, no status_events. The kitchen is refused.
--   D  trigger bills_status_signal: AFTER UPDATE, FOR EACH STATEMENT; one
--      kitchen_board_signals row per bill whose status changed (order_id =
--      the bill's latest order, by created_at then id); none when the
--      status did not change; none (and no error) for a bill without
--      orders. Paying, cancelling and voiding still succeed.
--
-- Times: every call inside one transaction has the same now(). "Two days
-- ago" is always another day in Asia/Bangkok.
--
-- Money values are literals from SPEC.md 6 (never computed here):
--   ชาไทย (ราคาเดียว) = 25; two = 50;
--   cash 500 on 50 -> change 450; 50 on 50 -> 0; 20 on 50 -> short 30;
--   cash 500 on 25 -> change 475; 100 on 25 -> change 75;
--   every dish cancelled -> 0; 100 on 0 -> change 100.
begin;
select plan(134);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('75000000-0000-0000-0000-000000000001', 't75-waiter@test.local'),
  ('75000000-0000-0000-0000-000000000002', 't75-manager@test.local'),
  ('75000000-0000-0000-0000-000000000003', 't75-kitchen@test.local'),
  ('75000000-0000-0000-0000-000000000004', 't75-inactive@test.local'),
  ('75000000-0000-0000-0000-000000000005', 't75-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('75000000-0000-0000-0000-000000000001', 'waiter',  'T75 Waiter',   true),
  ('75000000-0000-0000-0000-000000000002', 'manager', 'T75 Manager',  true),
  ('75000000-0000-0000-0000-000000000003', 'kitchen', 'T75 Kitchen',  true),
  ('75000000-0000-0000-0000-000000000004', 'waiter',  'T75 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t75-A',  'dine_in',  991, true),   -- two rounds (50): previews, then paid with the preview
  ('t75-B',  'dine_in',  992, true),   -- 25, the customer orders more after the preview
  ('t75-C',  'dine_in',  993, true),   -- 50, a dish cancelled after the preview
  ('t75-Z',  'dine_in',  994, true),   -- the only dish cancelled: 0 baht
  ('t75-V',  'dine_in',  995, true),   -- paid, voided, paid again
  ('t75-X',  'dine_in',  996, true),   -- cancelled by the manager
  ('t75-O',  'dine_in',  997, true),   -- open, two rounds (waiter_get_bill = waiter_get_table)
  ('t75-H1', 'dine_in',  998, true),   -- old bills (scope)
  ('t75-H2', 'dine_in',  999, true),
  ('t75-H3', 'dine_in', 1000, true),
  ('t75-H4', 'dine_in', 1001, true),
  ('t75-M1', 'dine_in', 1002, true),   -- one statement over several bills (signals)
  ('t75-M2', 'dine_in', 1003, true),
  ('t75-TK', 'takeaway', 1004, true);  -- takeaway, no order

create temp table t75_ids (k text primary key, v bigint not null) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t75_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t75_ids where k = p_key $$;

create function pg_temp.waiter()   returns text language sql as $$ select '75000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '75000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '75000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '75000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '75000000-0000-0000-0000-000000000005' $$;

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

-- ชาไทย x p_qty = 25 each (SPEC 6.5)
create function pg_temp.tea(p_qty int default 1) returns jsonb
language plpgsql as $$
declare v_item bigint; v_variant bigint;
begin
  select i.id, v.id into strict v_item, v_variant
  from public.menu_items i join public.menu_variants v on v.item_id = i.id
  where i.name = 'ชาไทย' and v.name = 'ราคาเดียว';
  return jsonb_build_array(jsonb_build_object('item_id', v_item, 'variant_id', v_variant,
                                              'options', '[]'::jsonb, 'quantity', p_qty));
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

-- The same as anon: 'ok' or the SQLSTATE.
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

-- p_expr as postgres: the value as text, or 'ERROR <sqlstate> <message>'.
create function pg_temp.pg(p_expr text) returns text
language plpgsql as $$
declare v text; v_state text; v_msg text;
begin
  execute 'select (' || p_expr || ')::text' into v;
  return coalesce(v, 'null');
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
  return format('ERROR %s %s', v_state, v_msg);
end $$;

-- A jsonb answer, or {"error": sqlstate, "reason": message}.
create function pg_temp.doc(p_uid text, p_expr text) returns jsonb
language plpgsql as $$
declare v text;
begin
  v := pg_temp.as_user(p_uid, p_expr);
  if v like 'ERROR %' then
    return jsonb_build_object('error', split_part(v, ' ', 2), 'reason', substr(v, length(split_part(v, ' ', 2)) + 8));
  end if;
  return v::jsonb;
end $$;

create function pg_temp.preview(p_uid text, p_bill bigint, p_cash int) returns jsonb
language sql as $$
  select pg_temp.doc(p_uid, format('public.waiter_preview_cash(%s, %s)',
                                   coalesce(p_bill::text, 'null'), coalesce(p_cash::text, 'null')))
$$;

create function pg_temp.bill_doc(p_uid text, p_bill bigint) returns jsonb
language sql as $$
  select pg_temp.doc(p_uid, format('public.waiter_get_bill(%s)', coalesce(p_bill::text, 'null')))
$$;

create function pg_temp.table_doc(p_uid text, p_table text) returns jsonb
language sql as $$
  select pg_temp.doc(p_uid, format('public.waiter_get_table(%s)', pg_temp.table_id(p_table)))
$$;

create function pg_temp.pay(p_uid text, p_bill bigint, p_cash int, p_expected int) returns jsonb
language sql as $$
  select pg_temp.doc(p_uid, format(
    '(select to_jsonb(r) from public.staff_record_payment(%s, %L, %s, %s) r)',
    p_bill, 'cash', p_cash, p_expected))
$$;

-- Rows in every table of schema public, as one text.
create function pg_temp.counts() returns text
language plpgsql as $$
declare r record; v bigint; v_out text := '';
begin
  for r in select c.oid::regclass::text as t
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind in ('r', 'p')
           order by 1 loop
    execute format('select count(*) from %s', r.t) into v;
    v_out := v_out || r.t || '=' || v || ' ';
  end loop;
  return v_out;
end $$;

create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

create function pg_temp.keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(k order by k), '{}') from jsonb_object_keys(p_doc) as k
$$;

create function pg_temp.uuid_count(p_doc jsonb) returns int
language sql as $$
  select count(*)::int from jsonb_path_query(p_doc, 'strict $.**') v
  where jsonb_typeof(v) = 'string'
    and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
$$;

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

-- Signals written since the mark p_key, as order ids.
create function pg_temp.mark(p_key text) returns bigint
language sql as $$
  select pg_temp.save(p_key, coalesce((select max(id) from public.kitchen_board_signals), 0))
$$;
create function pg_temp.signals_since(p_key text) returns bigint[]
language sql as $$
  select coalesce(array_agg(s.order_id order by s.order_id), '{}')
  from public.kitchen_board_signals s where s.id > pg_temp.id(p_key)
$$;

-- The latest order of a bill (created_at, then id).
create function pg_temp.latest_order(p_bill bigint) returns bigint
language sql as $$
  select o.id from public.orders o where o.bill_id = p_bill order by o.created_at desc, o.id desc limit 1
$$;

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
select public.place_order(pg_temp.table_id('t75-A'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('A2', (select order_id from public.place_order(pg_temp.table_id('t75-A'), pg_temp.tea(), pg_temp.waiter()::uuid)));
select pg_temp.save('billA', pg_temp.open_bill('t75-A'));

select public.place_order(pg_temp.table_id('t75-B'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billB', pg_temp.open_bill('t75-B'));

select pg_temp.save('C1', (select order_id from public.place_order(pg_temp.table_id('t75-C'), pg_temp.tea(2), pg_temp.waiter()::uuid)));
select pg_temp.save('billC', pg_temp.open_bill('t75-C'));

select pg_temp.save('Z1', (select order_id from public.place_order(pg_temp.table_id('t75-Z'), pg_temp.tea(), pg_temp.waiter()::uuid)));
select pg_temp.save('billZ', pg_temp.open_bill('t75-Z'));
select public.cancel_order_item((select min(id) from public.order_items where order_id = pg_temp.id('Z1')),
                                'T75 ลูกค้าไม่เอา', pg_temp.waiter()::uuid);

select public.place_order(pg_temp.table_id('t75-V'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billV', pg_temp.open_bill('t75-V'));

select public.place_order(pg_temp.table_id('t75-X'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billX', pg_temp.open_bill('t75-X'));

select public.place_order(pg_temp.table_id('t75-O'), pg_temp.tea(), pg_temp.waiter()::uuid);
select public.place_order(pg_temp.table_id('t75-O'), pg_temp.tea(), pg_temp.manager()::uuid);
select pg_temp.save('billO', pg_temp.open_bill('t75-O'));

select public.place_order(pg_temp.table_id('t75-M1'), pg_temp.tea(), pg_temp.waiter()::uuid);
select public.place_order(pg_temp.table_id('t75-M1'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billM1', pg_temp.open_bill('t75-M1'));
select public.place_order(pg_temp.table_id('t75-M2'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billM2', pg_temp.open_bill('t75-M2'));

-- Takeaway bill without orders, written directly (fixture).
with x as (
  insert into public.bills (table_id, status, customer_label)
  values (pg_temp.table_id('t75-TK'), 'open', 'T75 คุณเอ') returning id)
select pg_temp.save('billTK', id) from x;

-- Old bills, written directly (fixture):
--   H1 opened and cancelled two days ago        -> out of scope
--   H2 opened and paid two days ago             -> out of scope
--   H3 opened three days ago, still open        -> in scope (open)
--   H4 opened two days ago, cancelled today     -> in scope (closed today)
with x as (
  insert into public.bills (table_id, status, opened_at, closed_at)
  values (pg_temp.table_id('t75-H1'), 'cancelled', now() - interval '2 days', now() - interval '2 days') returning id)
select pg_temp.save('billH1', id) from x;
with x as (
  insert into public.bills (table_id, status, opened_at)
  values (pg_temp.table_id('t75-H2'), 'open', now() - interval '2 days') returning id)
select pg_temp.save('billH2', id) from x;
insert into public.payments (bill_id, method, amount_due, cash_received, change_given,
                             received_by, received_by_name, received_at)
values (pg_temp.id('billH2'), 'transfer', 0, null, null,
        pg_temp.waiter()::uuid, 'T75 Waiter', now() - interval '2 days');
update public.bills set status = 'paid', closed_at = now() - interval '2 days' where id = pg_temp.id('billH2');
with x as (
  insert into public.bills (table_id, status, opened_at)
  values (pg_temp.table_id('t75-H3'), 'open', now() - interval '3 days') returning id)
select pg_temp.save('billH3', id) from x;
with x as (
  insert into public.bills (table_id, status, opened_at)
  values (pg_temp.table_id('t75-H4'), 'open', now() - interval '2 days') returning id)
select pg_temp.save('billH4', id) from x;
update public.bills set status = 'cancelled', closed_at = now() where id = pg_temp.id('billH4');

-- ===========================================================================
-- A. cash_change
-- ===========================================================================
select is(
  (select format('%s -> %s', pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid))
   from pg_proc p where p.oid = to_regprocedure('public.cash_change(integer, integer)')),
  'p_total integer, p_received integer -> integer',
  'A: cash_change(p_total integer, p_received integer) returns integer');
select is(
  (select format('secdef=%s volatile=%s config=%s owner=%s', p.prosecdef::text, p.provolatile, p.proconfig, p.proowner::regrole)
   from pg_proc p where p.oid = to_regprocedure('public.cash_change(integer, integer)')),
  'secdef=false volatile=i config={"search_path=\"\""} owner=postgres',
  'A: cash_change is security invoker, immutable, search_path '''', owned by postgres');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.cash_change(integer, integer)')
     and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  0, 'A: cash_change: execute for nobody but the owner');
select is(
  (select string_agg(r || '=' || has_function_privilege(r, to_regprocedure('public.cash_change(integer,integer)'), 'execute')::text, ' ' order by r)
   from unnest(array['anon', 'authenticated', 'service_role']) r
   where to_regprocedure('public.cash_change(integer,integer)') is not null),
  'anon=false authenticated=false service_role=false',
  'A: anon / authenticated / service_role cannot execute cash_change');
select is(pg_temp.as_user(pg_temp.manager(), 'public.cash_change(25, 500)'),
  'ERROR 42501 permission denied for function cash_change', 'A: even the manager cannot call cash_change (42501)');

-- exact, more, a 0-baht bill
select is(pg_temp.pg('public.cash_change(25, 25)'), '0', 'A: exact: 25 on 25 -> 0');
select is(pg_temp.pg('public.cash_change(25, 500)'), '475', 'A: more: 500 on 25 -> 475');
select is(pg_temp.pg('public.cash_change(0, 0)'), '0', 'A: 0 on 0 -> 0');
select is(pg_temp.pg('public.cash_change(0, 100)'), '100', 'A: 100 on 0 -> 100');
-- short, null, negative
select is(pg_temp.pg('public.cash_change(25, 24)'), 'ERROR P0001 cash_insufficient', 'A: short: 24 on 25 -> cash_insufficient');
select is(pg_temp.pg('public.cash_change(null, 25)'), 'ERROR 22023 invalid_cash_change_input', 'A: null total -> error');
select is(pg_temp.pg('public.cash_change(25, null)'), 'ERROR 22023 invalid_cash_change_input', 'A: null received -> error');
select is(pg_temp.pg('public.cash_change(-1, 0)'), 'ERROR 22023 invalid_cash_change_input', 'A: negative total -> error');
select is(pg_temp.pg('public.cash_change(0, -1)'), 'ERROR 22023 invalid_cash_change_input', 'A: negative received -> error');
select is(pg_temp.pg('public.cash_change(-5, -1)'), 'ERROR 22023 invalid_cash_change_input',
  'A: both negative (received - total = 4) -> error, not a change');

-- record_payment uses it (Q2ก); its own structure is checked by 08.
select ok(
  (select p.prosrc ~ 'public\.cash_change\(\s*v_total\s*,\s*p_cash_received\s*\)'
          and p.prosrc !~ 'p_cash_received\s*-\s*v_total'
   from pg_proc p where p.oid = to_regprocedure('public.record_payment(bigint,text,integer,uuid,integer)')),
  'A: record_payment computes the change with cash_change(v_total, p_cash_received) only');
select ok(
  (select p.prosrc ~ 'public\.cash_change\('
   from pg_proc p where p.oid = to_regprocedure('public.waiter_preview_cash(bigint,integer)')),
  'A: waiter_preview_cash uses cash_change too');

-- ===========================================================================
-- B. waiter_preview_cash
-- ===========================================================================
select is(
  (select format('%s -> %s', pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid))
   from pg_proc p where p.oid = to_regprocedure('public.waiter_preview_cash(bigint, integer)')),
  'p_bill_id bigint, p_cash_received integer -> jsonb',
  'B: waiter_preview_cash(p_bill_id bigint, p_cash_received integer) returns jsonb');
select is(
  (select format('secdef=%s volatile=%s config=%s owner=%s', p.prosecdef::text, p.provolatile, p.proconfig, p.proowner::regrole)
   from pg_proc p where p.oid = to_regprocedure('public.waiter_preview_cash(bigint, integer)')),
  'secdef=true volatile=s config={"search_path=\"\""} owner=postgres',
  'B: waiter_preview_cash is security definer, stable, search_path '''', owned by postgres');
select is(
  (select array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text)
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_preview_cash(bigint, integer)')
     and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  array['authenticated'], 'B: waiter_preview_cash: execute for authenticated only');
select is(
  (select count(*)::int from pg_proc p
   where p.oid = to_regprocedure('public.waiter_preview_cash(bigint, integer)')
     and p.prosrc ~* '(for update|for share|for no key|for key share|lock table|insert |update |delete )'),
  0, 'B: waiter_preview_cash takes no lock and writes nothing (source)');

-- role first, before anything else
select is(pg_temp.preview(pg_temp.kitchen(), pg_temp.id('billA'), 500) ->> 'reason', 'staff_not_allowed',
  'B: the kitchen is refused');
select is(pg_temp.preview(pg_temp.nostaff(), pg_temp.id('billA'), 500) ->> 'reason', 'staff_not_allowed',
  'B: a user without a staff row is refused');
select is(pg_temp.preview(pg_temp.inactive(), pg_temp.id('billA'), 500) ->> 'reason', 'staff_not_allowed',
  'B: an inactive waiter is refused');
select is(pg_temp.preview('', pg_temp.id('billA'), 500) ->> 'reason', 'staff_not_allowed',
  'B: no auth.uid() is refused');
select is(pg_temp.preview(pg_temp.kitchen(), 0, null) ->> 'reason', 'staff_not_allowed',
  'B: the role is checked first (kitchen, unknown bill, null cash -> staff_not_allowed)');
select is(pg_temp.anon_state(format('public.waiter_preview_cash(%s, 500)', pg_temp.id('billA'))), '42501',
  'B: anon cannot execute it (42501)');

-- request shape, bill
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), null),
  '{"error": "22023", "reason": "invalid_cash_received"}'::jsonb, 'B: null cash -> 22023 invalid_cash_received');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), -1),
  '{"error": "22023", "reason": "invalid_cash_received"}'::jsonb, 'B: cash -1 -> 22023 invalid_cash_received');
select is(pg_temp.preview(pg_temp.waiter(), 0, -1) ->> 'reason', 'invalid_cash_received',
  'B: the cash is checked before the bill');
select is(pg_temp.preview(pg_temp.waiter(), 0, 500),
  '{"error": "P0001", "reason": "bill_not_found"}'::jsonb, 'B: unknown bill -> bill_not_found');
select is(pg_temp.preview(pg_temp.waiter(), null, 500) ->> 'reason', 'bill_not_found',
  'B: null bill -> bill_not_found');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billH4'), 500),
  '{"error": "P0001", "reason": "bill_not_open"}'::jsonb, 'B: cancelled bill -> bill_not_open');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billH2'), 500) ->> 'reason', 'bill_not_open',
  'B: paid bill -> bill_not_open');

-- values (A = 50)
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 500),
  '{"amount_due": 50, "cash_received": 500, "enough": true, "change_given": 450, "short_by": null}'::jsonb,
  'B: 500 on 50 -> enough, change 450, short_by null');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 50),
  '{"amount_due": 50, "cash_received": 50, "enough": true, "change_given": 0, "short_by": null}'::jsonb,
  'B: exact 50 on 50 -> enough, change 0');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 20),
  '{"amount_due": 50, "cash_received": 20, "enough": false, "change_given": null, "short_by": 30}'::jsonb,
  'B: 20 on 50 -> not enough, change null, short_by 30');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 49) -> 'short_by', '1'::jsonb,
  'B: 49 on 50 -> short_by 1');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 0) - 'cash_received',
  '{"amount_due": 50, "enough": false, "change_given": null, "short_by": 50}'::jsonb,
  'B: 0 on 50 -> short_by 50');
select is(pg_temp.preview(pg_temp.manager(), pg_temp.id('billA'), 500),
  pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 500), 'B: the manager gets the same preview');
select is((pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 500) ->> 'amount_due')::int,
  public.bill_total(pg_temp.id('billA')), 'B: amount_due = bill_total');
select is(pg_temp.keys(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 20)),
  array['amount_due', 'cash_received', 'change_given', 'enough', 'short_by'],
  'B: exactly the 5 keys');
-- 0-baht bill (Z)
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billZ'), 0),
  '{"amount_due": 0, "cash_received": 0, "enough": true, "change_given": 0, "short_by": null}'::jsonb,
  'B: 0-baht bill, 0 received -> enough, change 0');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billZ'), 100) -> 'change_given', '100'::jsonb,
  'B: 0-baht bill, 100 received -> change 100');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billTK'), 0) -> 'amount_due', '0'::jsonb,
  'B: a bill without orders -> amount_due 0');

-- writes nothing
create temp table t75_counts on commit drop as select pg_temp.counts() as before;
select pg_temp.preview(pg_temp.waiter(), pg_temp.id(k), c)
from (values ('billA'), ('billB'), ('billZ'), ('billH2'), ('billH4')) b(k), (values (0), (20), (50), (500), (-1)) x(c);
select pg_temp.preview(pg_temp.kitchen(), pg_temp.id('billA'), 500);
select is(pg_temp.counts(), before, 'B: 26 previews: the row count of every table in public is the same') from t75_counts;
select is((select status from public.bills where id = pg_temp.id('billA')), 'open', 'B: the bill is still open after previews');

-- the preview is what gets recorded
select set_config('t75.prevA', pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 500)::text, true);
select pg_temp.mark('before_payA');
select is(pg_temp.pay(pg_temp.waiter(), pg_temp.id('billA'), 500,
                      (current_setting('t75.prevA')::jsonb ->> 'amount_due')::int) - 'payment_id',
  jsonb_build_object('amount_due', current_setting('t75.prevA')::jsonb -> 'amount_due',
                     'change_given', current_setting('t75.prevA')::jsonb -> 'change_given'),
  'B: staff_record_payment with expected_total = the preview''s amount_due records the preview''s change (450)');
select is((select change_given from public.payments where bill_id = pg_temp.id('billA') and voided_at is null),
  (current_setting('t75.prevA')::jsonb ->> 'change_given')::int, 'B: the payments row has the preview''s change');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'), 500) ->> 'reason', 'bill_not_open',
  'B: after payment the preview says bill_not_open');

-- the total changes after the preview: the customer orders more (B)
select set_config('t75.prevB', pg_temp.preview(pg_temp.waiter(), pg_temp.id('billB'), 100)::text, true);
select is(current_setting('t75.prevB')::jsonb -> 'change_given', '75'::jsonb, 'B: t75-B preview: 100 on 25 -> 75');
select set_config('t75.token_b',
  (select k.token from public.table_tokens k where k.table_id = pg_temp.table_id('t75-B')), true);
select set_config('t75.tea', pg_temp.tea()::text, true);
set local role anon;
select public.customer_place_order(current_setting('t75.token_b'), current_setting('t75.tea')::jsonb,
                                   '75000000-0000-0000-0000-0000000000b1');
reset role;
select is(pg_temp.pay(pg_temp.waiter(), pg_temp.id('billB'), 100,
                      (current_setting('t75.prevB')::jsonb ->> 'amount_due')::int),
  '{"error": "P0001", "reason": "bill_total_changed"}'::jsonb,
  'B: the customer ordered after the preview -> bill_total_changed');
select is((select count(*)::int from public.payments where bill_id = pg_temp.id('billB')), 0,
  'B: t75-B: no payment');
select is((select status from public.bills where id = pg_temp.id('billB')), 'open', 'B: t75-B is still open');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billB'), 100) -> 'amount_due', '50'::jsonb,
  'B: a new preview shows the new total (50)');

-- a dish is cancelled after the preview (C)
select set_config('t75.prevC', pg_temp.preview(pg_temp.waiter(), pg_temp.id('billC'), 50)::text, true);
select is(current_setting('t75.prevC')::jsonb -> 'amount_due', '50'::jsonb, 'B: t75-C preview: 50');
select is(pg_temp.as_user(pg_temp.waiter(), format('public.staff_cancel_order_item(%s, %L)',
  (select min(id) from public.order_items where order_id = pg_temp.id('C1')), 'T75 สั่งเกิน')),
  'ok', 'B: t75-C: a dish is cancelled');
select is(pg_temp.pay(pg_temp.waiter(), pg_temp.id('billC'), 50,
                      (current_setting('t75.prevC')::jsonb ->> 'amount_due')::int) ->> 'reason',
  'bill_total_changed', 'B: a dish cancelled after the preview -> bill_total_changed');
select is((select count(*)::int from public.payments where bill_id = pg_temp.id('billC')), 0,
  'B: t75-C: no payment');

-- ===========================================================================
-- C. waiter_get_bill
-- ===========================================================================
select is(
  (select format('%s -> %s', pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid))
   from pg_proc p where p.oid = to_regprocedure('public.waiter_get_bill(bigint)')),
  'p_bill_id bigint -> jsonb', 'C: waiter_get_bill(p_bill_id bigint) returns jsonb');
select is(
  (select format('secdef=%s volatile=%s config=%s owner=%s', p.prosecdef::text, p.provolatile, p.proconfig, p.proowner::regrole)
   from pg_proc p where p.oid = to_regprocedure('public.waiter_get_bill(bigint)')),
  'secdef=true volatile=s config={"search_path=\"\""} owner=postgres',
  'C: waiter_get_bill is security definer, stable, search_path '''', owned by postgres');
select is(
  (select array_agg(distinct a.grantee::regrole::text order by a.grantee::regrole::text)
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_get_bill(bigint)')
     and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  array['authenticated'], 'C: waiter_get_bill: execute for authenticated only');
select is(
  (select count(*)::int from pg_proc p
   where p.oid = to_regprocedure('public.waiter_get_bill(bigint)')
     and p.prosrc ~* '(status_events|for update|for share|lock table|insert |update |delete )'),
  0, 'C: waiter_get_bill reads no status_events, takes no lock, writes nothing (source)');

-- who
select is(pg_temp.bill_doc(pg_temp.kitchen(), pg_temp.id('billA')) ->> 'reason', 'staff_not_allowed',
  'C: the kitchen cannot call waiter_get_bill');
select is(pg_temp.bill_doc(pg_temp.kitchen(), 0) ->> 'reason', 'staff_not_allowed',
  'C: the role is checked first (kitchen, unknown bill)');
select is(pg_temp.bill_doc(pg_temp.nostaff(), pg_temp.id('billA')) ->> 'reason', 'staff_not_allowed',
  'C: a user without a staff row is refused');
select is(pg_temp.bill_doc(pg_temp.inactive(), pg_temp.id('billA')) ->> 'reason', 'staff_not_allowed',
  'C: an inactive waiter is refused');
select is(pg_temp.bill_doc('', pg_temp.id('billA')) ->> 'reason', 'staff_not_allowed', 'C: no auth.uid() is refused');
select is(pg_temp.anon_state(format('public.waiter_get_bill(%s)', pg_temp.id('billA'))), '42501',
  'C: anon cannot execute it (42501)');

-- t75-V: cash 100 by the waiter, voided by the manager, paid again by the manager.
select is(pg_temp.pay(pg_temp.waiter(), pg_temp.id('billV'), 100, 25) -> 'change_given', '75'::jsonb,
  'C: t75-V first payment: 100 on 25 -> 75');
select pg_temp.save('V_pay1', (select max(id) from public.payments where bill_id = pg_temp.id('billV')));
select pg_temp.mark('before_voidV');
select is(pg_temp.as_user(pg_temp.manager(), format('public.manager_void_payment(%s, %L)', pg_temp.id('V_pay1'), 'T75 ทอนผิด')),
  'ok', 'C/D: manager_void_payment still works with the signal trigger');
create temp table t75_sig_void on commit drop as select pg_temp.signals_since('before_voidV') as s;
select is(pg_temp.pay(pg_temp.manager(), pg_temp.id('billV'), 500, 25) -> 'change_given', '475'::jsonb,
  'C: t75-V second payment: 500 on 25 -> 475');

-- t75-X: cancelled by the manager.
select pg_temp.mark('before_cancelX');
select is(pg_temp.as_user(pg_temp.manager(), format('public.manager_cancel_bill(%s, %L)', pg_temp.id('billX'), 'T75 ลูกค้าไม่มา')),
  'ok', 'C/D: manager_cancel_bill still works with the signal trigger');
create temp table t75_sig_cancel on commit drop as select pg_temp.signals_since('before_cancelX') as s;

create temp table t75_docs on commit drop as
select pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billA'))  as a,
       pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billA'))  as a_m,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billV'))  as v,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billX'))  as x,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billO'))  as o,
       pg_temp.table_doc(pg_temp.waiter(), 't75-O')              as o_t,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billTK')) as tk,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billH1')) as h1,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billH2')) as h2,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billH3')) as h3,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billH4')) as h4,
       pg_temp.bill_doc(pg_temp.waiter(),  0)                    as unknown,
       pg_temp.bill_doc(pg_temp.waiter(),  null)                 as nul;

-- shape
select is(a ? 'error', false, 'C: the waiter reads the paid bill t75-A') from t75_docs;
select is((a_m - 'server_now') #- '{bill,received_by_me}', (a - 'server_now') #- '{bill,received_by_me}',
  'C: the manager gets the same answer, except received_by_me') from t75_docs;
select is(pg_temp.keys(a), array['bill', 'server_now', 'table'], 'C: top keys: bill, server_now, table') from t75_docs;
select is(pg_temp.keys(a -> 'table'), array['kind', 'name', 'table_id'], 'C: table keys: kind, name, table_id') from t75_docs;
select is(pg_temp.keys(a -> 'bill'),
  array['bill_id', 'closed_at', 'customer_label', 'opened_at', 'payments', 'received_by_me', 'rounds', 'status', 'total'],
  'C: bill keys: bill_id, closed_at, customer_label, opened_at, payments, received_by_me, rounds, status, total') from t75_docs;
select is(a -> 'table', jsonb_build_object('table_id', pg_temp.table_id('t75-A'), 'name', 't75-A', 'kind', 'dine_in'),
  'C: table is the bill''s table') from t75_docs;
select is((a ->> 'server_now')::timestamptz, now(), 'C: server_now is now()') from t75_docs;

-- paid bill (A)
select is((a -> 'bill') - 'rounds' - 'payments',
  (select jsonb_build_object('bill_id', b.id, 'status', 'paid', 'customer_label', null,
                             'opened_at', b.opened_at, 'closed_at', b.closed_at, 'total', 50,
                             'received_by_me', true)
   from public.bills b where b.id = pg_temp.id('billA')),
  'C: t75-A: paid, closed_at from the row, total 50') from t75_docs;
select is(jsonb_array_length(a -> 'bill' -> 'payments'), 1, 'C: t75-A: one payment') from t75_docs;
select is((a -> 'bill' -> 'payments' -> 0) - 'received_at',
  '{"method": "cash", "amount_due": 50, "cash_received": 500, "change_given": 450, "received_by_name": "T75 Waiter", "voided": null}'::jsonb,
  'C: t75-A: the live payment: cash 50, 500, change 450, by T75 Waiter, voided null') from t75_docs;
select is(a -> 'bill' -> 'payments', pg_temp.rows_of(pg_temp.id('billA')), 'C: t75-A payments are the rows') from t75_docs;
select is(jsonb_array_length(a -> 'bill' -> 'rounds'), 2, 'C: t75-A: both rounds') from t75_docs;
select is(jsonb_path_query_array(a, '$.bill.rounds[*].order_id') -> 1, to_jsonb(pg_temp.id('A2')),
  'C: t75-A: round 2 is the second order') from t75_docs;

-- paid again after a void (V)
select is(jsonb_path_query_array(v, '$.bill.payments[*].voided.reason'), '["T75 ทอนผิด"]'::jsonb,
  'C: t75-V: the voided payment carries its reason') from t75_docs;
select is(jsonb_path_query_array(v, '$.bill.payments[*].received_by_name'), '["T75 Waiter", "T75 Manager"]'::jsonb,
  'C: t75-V: two payments, oldest first') from t75_docs;
select is(v -> 'bill' -> 'payments' -> 1 -> 'voided', 'null'::jsonb, 'C: t75-V: the live payment has voided null') from t75_docs;
select is(v -> 'bill' -> 'payments', pg_temp.rows_of(pg_temp.id('billV')), 'C: t75-V payments are the rows') from t75_docs;
select is(v -> 'bill' ->> 'status', 'paid', 'C: t75-V: paid') from t75_docs;

-- cancelled (X)
select is(x -> 'bill' ->> 'status', 'cancelled', 'C: t75-X: cancelled') from t75_docs;
select is((x -> 'bill' ->> 'closed_at')::timestamptz, (select closed_at from public.bills where id = pg_temp.id('billX')),
  'C: t75-X: closed_at from the row') from t75_docs;
select is(x -> 'bill' -> 'payments', '[]'::jsonb, 'C: t75-X: no payment') from t75_docs;
select is(x::text like '%T75 ลูกค้าไม่มา%', false, 'C: t75-X: the cancel reason is not in the answer (Q8ก)') from t75_docs;

-- open bill (O): rounds / payments / table exactly as waiter_get_table
select is(o -> 'bill' ->> 'status', 'open', 'C: t75-O: open') from t75_docs;
select is(o -> 'bill' -> 'closed_at', 'null'::jsonb, 'C: t75-O: closed_at null') from t75_docs;
select is((o -> 'bill') - 'status' - 'closed_at' - 'received_by_me', o_t -> 'bill',
  'C: t75-O: the bill is waiter_get_table''s bill plus status, closed_at and received_by_me') from t75_docs;
select is(o -> 'table', o_t -> 'table', 'C: t75-O: the table is waiter_get_table''s') from t75_docs;
select is(jsonb_path_query_array(o, '$.bill.rounds[*].ordered_by_name'), '["T75 Waiter", "T75 Manager"]'::jsonb,
  'C: t75-O: ordered_by_name per round') from t75_docs;

-- takeaway, no order
select is((tk -> 'bill') - 'opened_at' - 'bill_id',
  '{"status": "open", "customer_label": "T75 คุณเอ", "closed_at": null, "total": 0, "rounds": [], "payments": [], "received_by_me": null}'::jsonb,
  'C: takeaway bill without orders: its customer_label, total 0, no rounds') from t75_docs;

-- scope (Q4ก)
select is(h1, '{"error": "P0001", "reason": "bill_not_found"}'::jsonb,
  'C: opened and cancelled two days ago -> bill_not_found') from t75_docs;
select is(h2, '{"error": "P0001", "reason": "bill_not_found"}'::jsonb,
  'C: opened and paid two days ago -> bill_not_found') from t75_docs;
select is(h2, unknown, 'C: an old bill and an unknown id get the same answer') from t75_docs;
select is(nul ->> 'reason', 'bill_not_found', 'C: null id -> bill_not_found') from t75_docs;
select is(h3 -> 'bill' ->> 'status', 'open', 'C: opened three days ago, still open -> shown') from t75_docs;
select is(h4 -> 'bill' ->> 'status', 'cancelled', 'C: opened two days ago, closed today -> shown') from t75_docs;

-- nothing forbidden
select is(pg_temp.uuid_count(a) + pg_temp.uuid_count(v) + pg_temp.uuid_count(x) + pg_temp.uuid_count(o), 0,
  'C: no uuid anywhere') from t75_docs;
select is(
  (select count(*)::int from unnest(pg_temp.all_keys(a) || pg_temp.all_keys(v) || pg_temp.all_keys(x) || pg_temp.all_keys(o)) k
   where k in ('id', 'payment_id', 'received_by', 'voided_by', 'voided_by_name', 'void_reason', 'shift_id',
               'created_by', 'created_by_name', 'actor_id', 'actor_name', 'entity_type', 'from_status', 'to_status',
               'cancel_reason', 'cancelled_by')),
  0, 'C: no payment id, staff id, raw column name or status_events key') from t75_docs;
select is(pg_temp.all_keys(v),
  array['amount_due', 'at', 'bill', 'bill_id', 'by_name', 'cancelled', 'cash_received', 'change_given', 'closed_at',
        'customer_label', 'dining', 'item_name', 'items', 'kind', 'kitchen_status', 'line_total', 'method', 'name',
        'note', 'opened_at', 'options', 'order_id', 'order_item_id', 'ordered_at', 'ordered_by_name', 'payments',
        'quantity', 'reason', 'received_at', 'received_by_me', 'received_by_name', 'round', 'rounds', 'server_now', 'source',
        'status', 'table', 'table_id', 'total', 'variant_name', 'voided'],
  'C: every key in the t75-V answer is an allowed one') from t75_docs;

-- ===========================================================================
-- D. The signal trigger on bills
-- ===========================================================================
select is(
  (select format('timing=%s events=%s level=%s', case when (t.tgtype & 2) <> 0 then 'before' else 'after' end,
                 case when (t.tgtype & 16) <> 0 then 'update' else 'other' end,
                 case when (t.tgtype & 1) <> 0 then 'row' else 'statement' end)
   from pg_trigger t where t.tgrelid = 'public.bills'::regclass and t.tgname = 'bills_status_signal'),
  'timing=after events=update level=statement', 'D: bills_status_signal is AFTER UPDATE FOR EACH STATEMENT');
select is(
  (select (t.tgtype & (4 | 8 | 32))::int from pg_trigger t
   where t.tgrelid = 'public.bills'::regclass and t.tgname = 'bills_status_signal'),
  0, 'D: it does not fire on insert, delete or truncate');
select is(
  (select format('secdef=%s config=%s', p.prosecdef::text, p.proconfig) from pg_trigger t join pg_proc p on p.oid = t.tgfoid
   where t.tgrelid = 'public.bills'::regclass and t.tgname = 'bills_status_signal'),
  'secdef=true config={"search_path=\"\""}', 'D: its function is security definer, search_path ''''');
select is(
  (select count(*)::int from pg_trigger t join pg_proc p on p.oid = t.tgfoid, aclexplode(p.proacl) a
   where t.tgrelid = 'public.bills'::regclass and t.tgname = 'bills_status_signal'
     and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  0, 'D: its function: execute for nobody but the owner');

-- pay (A, at section B), void (V), cancel (X)
select is(pg_temp.signals_since('before_payA') @> array[pg_temp.latest_order(pg_temp.id('billA'))]
          and (select count(*)::int from public.kitchen_board_signals s
               where s.id > pg_temp.id('before_payA') and s.order_id in
                     (select id from public.orders where bill_id = pg_temp.id('billA'))) = 1,
  true, 'D: paying t75-A (two rounds) -> one signal, for its latest order');
select is(s, array[pg_temp.latest_order(pg_temp.id('billV'))], 'D: voiding t75-V -> one signal, its order') from t75_sig_void;
select is(s, array[pg_temp.latest_order(pg_temp.id('billX'))], 'D: cancelling t75-X -> one signal, its order') from t75_sig_cancel;

-- no status change: no signal
select pg_temp.mark('before_label');
update public.bills set customer_label = 'T75 โต๊ะริม' where id in (pg_temp.id('billO'), pg_temp.id('billM1'));
select is(pg_temp.signals_since('before_label'), '{}'::bigint[],
  'D: changing customer_label on two open bills (status unchanged) -> no signal');
select pg_temp.mark('before_noop');
update public.bills set status = status where id in (pg_temp.id('billO'), pg_temp.id('billM1'), pg_temp.id('billA'));
select is(pg_temp.signals_since('before_noop'), '{}'::bigint[], 'D: status = status over three bills -> no signal');

-- one statement, three bills change status: one signal per bill with orders
select pg_temp.mark('before_many');
update public.bills set status = 'cancelled', closed_at = now()
where id in (pg_temp.id('billM1'), pg_temp.id('billM2'), pg_temp.id('billTK'));
select is(pg_temp.signals_since('before_many'),
  (select array_agg(x order by x) from unnest(array[pg_temp.latest_order(pg_temp.id('billM1')),
                                                    pg_temp.latest_order(pg_temp.id('billM2'))]) x),
  'D: one statement cancelling M1 (two rounds), M2 and a bill without orders -> one signal each for M1, M2');
select is((select string_agg(status, ',' order by id) from public.bills
           where id in (pg_temp.id('billM1'), pg_temp.id('billM2'), pg_temp.id('billTK'))),
  'cancelled,cancelled,cancelled', 'D: the statement succeeded for all three (no order is not an error)');

-- the kitchen can read the signals as before (RLS of the signal table)
select is(pg_temp.as_user(pg_temp.kitchen(),
  format('(select count(*) from public.kitchen_board_signals where id > %s)', pg_temp.id('before_many')))::int, 2,
  'D: the kitchen reads the two new signals (staff read policy, unchanged)');

-- ===========================================================================
-- E. received_by_me (T7.5 fix, owner 28 Nov 2026): did the CALLER receive
--    the live payment? true / false, null without a live payment. Computed
--    in the database (received_by = auth.uid()); no uuid in the answer.
-- ===========================================================================
-- t75-R: paid by the waiter, voided by the manager: open, every payment voided.
insert into public.tables (name, kind, sort_order, is_active) values ('t75-R', 'dine_in', 1005, true);
select public.place_order(pg_temp.table_id('t75-R'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billR', pg_temp.open_bill('t75-R'));
select pg_temp.pay(pg_temp.waiter(), pg_temp.id('billR'), 25, 25);
-- (compared, so the output is t / f: a bare "ok" line would confuse the TAP reader)
select pg_temp.as_user(pg_temp.manager(), format('public.manager_void_payment(%s, %L)',
  (select max(id) from public.payments where bill_id = pg_temp.id('billR')), 'T75 กดผิด')) = 'ok' as voided;

create temp table t75_me on commit drop as
select pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billA')) as a_w,
       pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billA')) as a_m,
       pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billV')) as v_m,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billV')) as v_w,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billO')) as o_w,
       pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billO')) as o_m,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billX')) as x_w,
       pg_temp.bill_doc(pg_temp.waiter(),  pg_temp.id('billR')) as r_w,
       pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billR')) as r_m;

select is(a_w -> 'bill' -> 'received_by_me', 'true'::jsonb,
  'E: t75-A paid by the waiter, read by the waiter -> true') from t75_me;
select is(a_m -> 'bill' -> 'received_by_me', 'false'::jsonb,
  'E: t75-A paid by the waiter, read by the manager -> false') from t75_me;
select is(v_m -> 'bill' -> 'received_by_me', 'true'::jsonb,
  'E: t75-V live payment by the manager, read by the manager -> true') from t75_me;
select is(v_w -> 'bill' -> 'received_by_me', 'false'::jsonb,
  'E: t75-V read by the waiter, who received only the VOIDED payment -> false') from t75_me;
select is(jsonb_typeof(a_w -> 'bill' -> 'received_by_me') || ' ' || jsonb_typeof(a_m -> 'bill' -> 'received_by_me'),
  'boolean boolean', 'E: on a paid bill it is a boolean') from t75_me;
select is((o_w -> 'bill' -> 'received_by_me') || (o_m -> 'bill' -> 'received_by_me'), 'null'::jsonb || 'null'::jsonb,
  'E: t75-O open, never paid -> null for the waiter and the manager') from t75_me;
select is(x_w -> 'bill' -> 'received_by_me', 'null'::jsonb, 'E: t75-X cancelled -> null') from t75_me;
select is(jsonb_build_array(r_w -> 'bill' ->> 'status', jsonb_array_length(r_w -> 'bill' -> 'payments')),
  '["open", 1]'::jsonb, 'E: t75-R is open again with its one voided payment') from t75_me;
select is((r_w -> 'bill' -> 'received_by_me') || (r_m -> 'bill' -> 'received_by_me'), 'null'::jsonb || 'null'::jsonb,
  'E: t75-R every payment voided -> null, also for the waiter who received the voided one') from t75_me;
select is(
  (select count(*)::int from jsonb_array_elements(a_m -> 'bill' -> 'payments') pay
   where array(select jsonb_object_keys(pay) order by 1)
         <> array['amount_due', 'cash_received', 'change_given', 'method', 'received_at', 'received_by_name', 'voided']),
  0, 'E: the payment rows keep exactly their 7 keys (no received_by)') from t75_me;
select is(pg_temp.uuid_count(a_w) + pg_temp.uuid_count(a_m) + pg_temp.uuid_count(v_m) + pg_temp.uuid_count(v_w)
          + pg_temp.uuid_count(r_w) + pg_temp.uuid_count(r_m), 0,
  'E: still no uuid anywhere') from t75_me;
select is((pg_temp.table_doc(pg_temp.waiter(), 't75-O') -> 'bill') ? 'received_by_me', false,
  'E: waiter_get_table is unchanged (no received_by_me)');

select * from finish();
rollback;
