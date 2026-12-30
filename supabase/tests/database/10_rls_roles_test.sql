-- T4.3: row level security for tables / bills / orders / payments, and the
-- staff-facing wrapper functions, tested with REAL roles (RED until the
-- rls_roles migration). Run with: npm run test:db
--
-- Agreed design (project owner, T4.3):
--   A  anon (customer, not logged in) reads / writes none of the eight
--      tables directly and calls none of the new functions. "A customer sees
--      only their own table" is done later by functions that check the QR
--      token (T5.4-T5.6): a customer has no identity in the database
--      (auth.uid() is empty for anon), so no row policy could tell one
--      table's customer from another's.
--   B  reads (policies "to authenticated", using public.my_role(), rule 6ก;
--      manager can do what waiter does, rule 6ข):
--        tables, bills, orders, order_items, order_item_options
--                                         -> kitchen, waiter, manager
--        order_item_prices, payments, status_events
--                                         -> waiter, manager (kitchen sees no
--                                            money and no reasons, SPEC 5)
--      logged in but not staff, or active = false: nothing.
--   C  writes: nobody writes these tables directly (no insert / update /
--      delete policy, table write privileges stay revoked); every change
--      goes through a wrapper function.
--   D  wrappers: security definer, search_path = '', identity ONLY from
--      auth.uid() (no staff-id parameter), staff_not_allowed when the
--      caller's role is not allowed, then the existing internal function
--      with auth.uid() as the actor. Execute: authenticated only.
--        staff_place_order(table, lines)                    waiter, manager
--        staff_bill_total(bill)                             waiter, manager
--        staff_record_payment(bill, method, cash, expected) waiter, manager
--        staff_cancel_order_item(dish, reason)              waiter, manager
--        staff_cancel_order(order, reason)                  waiter, manager
--        staff_set_kitchen_status(order, to)                kitchen, manager
--        manager_cancel_bill(bill, reason)                  manager
--        manager_void_payment(payment, reason)              manager
--
-- How users are simulated (as in 01): set local role anon | authenticated
-- and set local request.jwt.claim.sub. Every attempt runs in a DO block that
-- records its outcome with set_config(); assertions run as postgres after
-- `reset role`. Outcomes of a call: 'ok', the reason code (P0001 message,
-- e.g. staff_not_allowed) or the SQLSTATE of any other error (e.g. 42501).
-- "Cannot write" is checked by comparing a snapshot of every row before and
-- after the attempts (rule 6ง), never by expecting an error.
--
-- Money values are literals from SPEC.md section 6 (ฉบับยืนยันแล้ว 14 พ.ย.
-- 2026), never computed here:
--   lines A = กะเพรา หมูสับ x2 + ชาไทย = 60 x 2 + 25 = 145  (SPEC 6.6, 6.5)
--   lines B = A + ข้าวไก่ตุ๋น พิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว
--           = 145 + 135 = 280                                   (SPEC 6.7)
--   cash 500 on 145 -> change 355
--
-- This file is expected to FAIL until the rls_roles migration.
begin;
select plan(72);

-- ---------------------------------------------------------------------------
-- Fixtures: staff (T1.3). Rolled back with the test.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('43434343-0000-0000-0000-000000000001', 't43-kitchen@test.local'),
  ('43434343-0000-0000-0000-000000000002', 't43-waiter@test.local'),
  ('43434343-0000-0000-0000-000000000003', 't43-manager@test.local'),
  ('43434343-0000-0000-0000-000000000004', 't43-not-staff@test.local'),
  ('43434343-0000-0000-0000-000000000005', 't43-inactive@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('43434343-0000-0000-0000-000000000001', 'kitchen', 'T43 Kitchen',  true),
  ('43434343-0000-0000-0000-000000000002', 'waiter',  'T43 Waiter',   true),
  ('43434343-0000-0000-0000-000000000003', 'manager', 'T43 Manager',  true),
  -- the strongest role, switched off: must get nothing
  ('43434343-0000-0000-0000-000000000005', 'manager', 'T43 Inactive', false);
-- ...0004 is a logged-in user with NO staff row.

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp, used as postgres only). Look-ups raise when the name is
-- not found exactly once, so a typo can never make a test pass.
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

-- Lines A: กะเพรา หมูสับ x2 + ชาไทย   (SPEC 6.6, 6.5 -> 145)
create function pg_temp.lines_a() returns jsonb
language sql as $$
  select jsonb_build_array(
    pg_temp.line('กะเพรา', 'หมูสับ', '[]', 2),
    pg_temp.line('ชาไทย', 'ราคาเดียว', '[]', 1))
$$;

-- Lines B: A + ข้าวไก่ตุ๋น พิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว (SPEC 6.7 -> 280).
-- Has options, so order_item_options gets rows.
create function pg_temp.lines_b() returns jsonb
language sql as $$
  select pg_temp.lines_a() || jsonb_build_array(
    pg_temp.line('ข้าวไก่ตุ๋น', 'พิเศษ',
                 jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', 1)), 1))
$$;

create function pg_temp.new_table(p_name text) returns bigint
language sql as $$
  insert into public.tables (name, kind) values (p_name, 'dine_in') returning id
$$;

-- An id stored with set_config, or null.
create function pg_temp.cur(p_name text) returns bigint
language sql as $$
  select nullif(current_setting(p_name, true), '')::bigint
$$;

-- The dish of an order with this item name (exactly one).
create function pg_temp.dish(p_order_id bigint, p_item text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.order_items
  where order_id = p_order_id and item_name = p_item;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: dish % of order % not found exactly once', p_item, p_order_id;
end $$;

-- Every row of the eight tables, as one hash (rule 6ง: compare data).
create function pg_temp.snapshot() returns text
language sql as $$
  select md5(concat_ws('|',
    (select string_agg(x::text, ',' order by x.id) from public.tables x),
    (select string_agg(x::text, ',' order by x.id) from public.bills x),
    (select string_agg(x::text, ',' order by x.id) from public.orders x),
    (select string_agg(x::text, ',' order by x.id) from public.order_items x),
    (select string_agg(x::text, ',' order by x.id) from public.order_item_options x),
    (select string_agg(x::text, ',' order by x.order_item_id) from public.order_item_prices x),
    (select string_agg(x::text, ',' order by x.id) from public.payments x),
    (select string_agg(x::text, ',' order by x.id) from public.status_events x)))
$$;

-- What a role should see: real row counts for the visible tables, p_hidden
-- ('0' or '42501') for the others. Same format as the visibility blocks.
create function pg_temp.vis_expect(p_visible text[], p_hidden text) returns text
language plpgsql as $$
declare t text; n bigint; r text := '';
begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events']
  loop
    if t = any (p_visible) then
      execute format('select count(*) from public.%I', t) into n;
      r := r || t || '=' || n || ' ';
    else
      r := r || t || '=' || p_hidden || ' ';
    end if;
  end loop;
  return rtrim(r);
end $$;

-- ---------------------------------------------------------------------------
-- Fixture data, made as postgres with the INTERNAL functions:
--   'T43 K': open bill, customer order, lines A (145)  -> target of denials
--   'T43 P': paid bill, customer order, lines B (280), paid cash 500 by the
--            manager -> a live payment (target of void denials), options rows
-- ---------------------------------------------------------------------------
select set_config('t43.k_table', pg_temp.new_table('T43 K')::text, true);
select set_config('t43.k_bill',  po.bill_id::text,  true),
       set_config('t43.k_order', po.order_id::text, true)
from public.place_order(pg_temp.cur('t43.k_table'), pg_temp.lines_a()) as po;
select set_config('t43.k_tea', pg_temp.dish(pg_temp.cur('t43.k_order'), 'ชาไทย')::text, true);

select set_config('t43.p_table', pg_temp.new_table('T43 P')::text, true);
select set_config('t43.p_bill', po.bill_id::text, true)
from public.place_order(pg_temp.cur('t43.p_table'), pg_temp.lines_b()) as po;
select set_config('t43.p_payment', rp.payment_id::text, true)
from public.record_payment(pg_temp.cur('t43.p_bill'), 'cash', 500,
                           '43434343-0000-0000-0000-000000000003',
                           280) as rp;   -- SPEC 6.7: 280

select set_config('t43.w_table', pg_temp.new_table('T43 W')::text, true);
select set_config('t43.m_table', pg_temp.new_table('T43 M')::text, true);
select set_config('t43.lines_a', pg_temp.lines_a()::text, true);

select ok(
  (select count(*) from public.tables) > 0 and (select count(*) from public.bills) > 0
  and (select count(*) from public.orders) > 0 and (select count(*) from public.order_items) > 0
  and (select count(*) from public.order_item_options) > 0
  and (select count(*) from public.order_item_prices) > 0
  and (select count(*) from public.payments) > 0 and (select count(*) from public.status_events) > 0,
  'precondition: every one of the eight tables has rows (so "sees 0" means something)');

-- The calls every role except the allowed ones must be refused, with fixed
-- ids from the fixtures. One statement per line; order is fixed.
select set_config('t43.call_place',  format('select * from public.staff_place_order(%s, %L::jsonb)',
                                            pg_temp.cur('t43.k_table'), current_setting('t43.lines_a')), true);
select set_config('t43.call_total',  format('select public.staff_bill_total(%s)', pg_temp.cur('t43.k_bill')), true);
select set_config('t43.call_pay',    format('select * from public.staff_record_payment(%s, %L, 500, 145)',
                                            pg_temp.cur('t43.k_bill'), 'cash'), true);
select set_config('t43.call_item',   format('select public.staff_cancel_order_item(%s, %L)',
                                            pg_temp.cur('t43.k_tea'), 'T43 attempt'), true);
select set_config('t43.call_order',  format('select public.staff_cancel_order(%s, %L)',
                                            pg_temp.cur('t43.k_order'), 'T43 attempt'), true);
select set_config('t43.call_kitchen', format('select public.staff_set_kitchen_status(%s, %L)',
                                            pg_temp.cur('t43.k_order'), 'cooking'), true);
select set_config('t43.call_cbill',  format('select public.manager_cancel_bill(%s, %L)',
                                            pg_temp.cur('t43.k_bill'), 'T43 attempt'), true);
select set_config('t43.call_void',   format('select public.manager_void_payment(%s, %L)',
                                            pg_temp.cur('t43.p_payment'), 'T43 attempt'), true);

select set_config('t43.calls_all', concat_ws(E'\n',
  current_setting('t43.call_place'), current_setting('t43.call_total'),
  current_setting('t43.call_pay'), current_setting('t43.call_item'),
  current_setting('t43.call_order'), current_setting('t43.call_kitchen'),
  current_setting('t43.call_cbill'), current_setting('t43.call_void')), true);
-- kitchen: everything except staff_set_kitchen_status
select set_config('t43.calls_kitchen_denied', concat_ws(E'\n',
  current_setting('t43.call_place'), current_setting('t43.call_total'),
  current_setting('t43.call_pay'), current_setting('t43.call_item'),
  current_setting('t43.call_order'),
  current_setting('t43.call_cbill'), current_setting('t43.call_void')), true);
-- waiter: kitchen status and the manager functions
select set_config('t43.calls_waiter_denied', concat_ws(E'\n',
  current_setting('t43.call_kitchen'),
  current_setting('t43.call_cbill'), current_setting('t43.call_void')), true);

-- Direct write attempts on all eight tables (each in its own subtransaction).
-- Each would change data if it were allowed.
select set_config('t43.attacks', array_to_string(array[
  $f$insert into public.tables (name, kind) values ('T43 attack', 'dine_in')$f$,
  $f$update public.tables set is_active = false$f$,
  $f$delete from public.tables$f$,
  $f$truncate public.tables cascade$f$,
  $f$insert into public.bills (table_id, status) select id, 'open' from public.tables$f$,
  $f$update public.bills set customer_label = 'hacked'$f$,
  $f$delete from public.bills$f$,
  $f$truncate public.bills cascade$f$,
  $f$insert into public.orders (bill_id, source) select id, 'customer' from public.bills$f$,
  $f$update public.orders set kitchen_status = 'done'$f$,
  $f$delete from public.orders$f$,
  $f$truncate public.orders cascade$f$,
  $f$insert into public.order_items (order_id, item_name, variant_name, quantity) select id, 'x', 'x', 1 from public.orders$f$,
  $f$update public.order_items set note = 'hacked'$f$,
  $f$delete from public.order_items$f$,
  $f$truncate public.order_items cascade$f$,
  $f$update public.order_item_options set option_name = 'hacked'$f$,
  $f$delete from public.order_item_options$f$,
  $f$truncate public.order_item_options$f$,
  $f$update public.order_item_prices set unit_price = 0, line_total = 0$f$,
  $f$delete from public.order_item_prices$f$,
  $f$truncate public.order_item_prices$f$,
  $f$update public.payments set voided_at = now(), voided_by = received_by, void_reason = 'hacked' where voided_at is null$f$,
  $f$delete from public.payments$f$,
  $f$truncate public.payments$f$,
  $f$insert into public.status_events (entity_type, entity_id, to_status) values ('bill', 1, 'paid')$f$,
  $f$update public.status_events set reason = 'hacked'$f$,
  $f$delete from public.status_events$f$,
  $f$truncate public.status_events$f$
], E'\n'), true);

-- ===========================================================================
-- 1. Structure: wrapper functions (rule 6ค, D) and table privileges (C)
-- ===========================================================================
select set_config('t43.wrappers', array_to_string(array[
  'public.staff_place_order(bigint,jsonb)',
  'public.staff_bill_total(bigint)',
  'public.staff_record_payment(bigint,text,integer,integer)',
  'public.staff_cancel_order_item(bigint,text)',
  'public.staff_cancel_order(bigint,text)',
  'public.staff_set_kitchen_status(bigint,text)',
  'public.manager_cancel_bill(bigint,text)',
  'public.manager_void_payment(bigint,text)'], ';'), true);

select is(
  (select count(*)::int from unnest(string_to_array(current_setting('t43.wrappers'), ';')) as f(sig)
   where to_regprocedure(f.sig) is not null),
  8, 'all eight wrapper functions exist with the agreed signatures');

select is(
  (select count(*)::int from pg_proc p
   where p.oid in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t43.wrappers'), ';')) as f(sig))
     and p.prosecdef
     and p.proconfig @> array['search_path=""']),
  8, 'every wrapper is security definer with search_path set to empty (pg_proc)');

select is(
  (select count(*)::int from pg_proc p
   where p.oid in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t43.wrappers'), ';')) as f(sig))
     and 'uuid'::regtype = any (p.proargtypes::regtype[])),
  0, 'no wrapper takes a uuid parameter (the actor can only come from auth.uid())');

select is(
  (select count(*)::int from pg_proc p
   where p.oid in (select to_regprocedure(f.sig) from unnest(string_to_array(current_setting('t43.wrappers'), ';')) as f(sig))
     and pg_get_userbyid(p.proowner) = 'postgres'),
  8, 'every wrapper is owned by postgres (it needs FOR UPDATE / FOR SHARE rights)');

select is(
  (select count(*)::int from unnest(string_to_array(current_setting('t43.wrappers'), ';')) as f(sig)
   where to_regprocedure(f.sig) is not null
     and has_function_privilege('authenticated', to_regprocedure(f.sig), 'execute')
     and not has_function_privilege('anon', to_regprocedure(f.sig), 'execute')
     and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                     where p.oid = to_regprocedure(f.sig) and a.grantee = 0)),
  7, 'every wrapper except staff_set_kitchen_status: execute for authenticated, not for anon, not for PUBLIC (T4.4)');

-- T4.4: no screen calls staff_set_kitchen_status since T6.2 (the kitchen
-- uses kitchen_set_status); execute was revoked from authenticated.
select ok(
  not has_function_privilege('authenticated', 'public.staff_set_kitchen_status(bigint,text)', 'execute')
  and not has_function_privilege('anon', 'public.staff_set_kitchen_status(bigint,text)', 'execute')
  and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                  where p.oid = 'public.staff_set_kitchen_status(bigint,text)'::regprocedure and a.grantee = 0),
  'staff_set_kitchen_status: no execute for authenticated, anon or PUBLIC (T4.4)');

select is(
  (select count(*)::int
   from unnest(array['public.place_order(bigint,jsonb,uuid)', 'public.bill_total(bigint)',
                     'public.record_payment(bigint,text,integer,uuid,integer)',
                     'public.set_kitchen_status(bigint,text,uuid)',
                     'public.cancel_order_item(bigint,text,uuid)', 'public.cancel_order(bigint,text,uuid)',
                     'public.cancel_bill(bigint,text,uuid)', 'public.void_payment(bigint,text,uuid)']) as f(sig)
   where has_function_privilege('authenticated', f.sig::regprocedure, 'execute')
      or has_function_privilege('anon', f.sig::regprocedure, 'execute')),
  0, 'the eight internal functions stay closed to anon and authenticated');

select is(
  (select count(*)::int
   from unnest(array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                     'order_item_prices', 'payments', 'status_events']) as t(name),
        unnest(array['anon', 'authenticated']) as r(role),
        unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(priv)
   where has_table_privilege(r.role, 'public.' || t.name, p.priv)),
  0, 'anon and authenticated have no insert / update / delete / truncate privilege on the eight tables');

select is(
  (select count(*)::int
   from unnest(array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                     'order_item_prices', 'payments', 'status_events']) as t(name)
   where has_table_privilege('anon', 'public.' || t.name, 'SELECT')),
  0, 'anon has no select privilege on the eight tables (design A: reads go through token functions later)');

select is(
  (select count(*)::int from pg_policies
   where schemaname = 'public'
     and tablename in ('tables', 'bills', 'orders', 'order_items', 'order_item_options',
                       'order_item_prices', 'payments', 'status_events')
     and (cmd <> 'SELECT' or roles <> array['authenticated']::name[])),
  0, 'every policy on the eight tables is a SELECT policy for authenticated only (no write policies)');

select is(
  (select count(distinct tablename)::int from pg_policies
   where schemaname = 'public' and cmd = 'SELECT'
     and tablename in ('tables', 'bills', 'orders', 'order_items', 'order_item_options',
                       'order_item_prices', 'payments', 'status_events')),
  8, 'each of the eight tables has a SELECT policy');

-- ===========================================================================
-- 2. my_role() for the waiter (criterion carried over from T1.3)
-- ===========================================================================
set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ begin
  perform set_config('t43.waiter_role', coalesce(public.my_role()::text, '<null>'), true);
exception when others then
  perform set_config('t43.waiter_role', sqlstate, true);
end $$;
reset role;
select is(current_setting('t43.waiter_role', true), 'waiter',
  'my_role() returns waiter for the logged-in waiter user');

-- ===========================================================================
-- 3. Visibility (B). Each table counted in its own subtransaction, so a
--    refused table shows its SQLSTATE and the others still count.
-- ===========================================================================
-- T7.4 (owner, 28 Nov 2026): table-level SELECT on payments / status_events
-- is revoked from authenticated, so every staff role is refused (42501) on
-- those two; waiter / manager read them through waiter_get_table only.
select set_config('t43.vis_staff', regexp_replace(pg_temp.vis_expect(
  array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
        'order_item_prices'], '0'), '(payments|status_events)=0', '\1=42501', 'g'), true);
select set_config('t43.vis_kitchen', regexp_replace(pg_temp.vis_expect(
  array['tables', 'bills', 'orders', 'order_items', 'order_item_options'], '0'),
  '(payments|status_events)=0', '\1=42501', 'g'), true);
select set_config('t43.vis_none', regexp_replace(pg_temp.vis_expect(array[]::text[], '0'),
  '(payments|status_events)=0', '\1=42501', 'g'), true);
select set_config('t43.vis_anon', pg_temp.vis_expect(array[]::text[], '42501'), true);

set local role anon;
do $$ declare t text; n bigint; r text := ''; begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events'] loop
    begin execute format('select count(*) from public.%I', t) into n; r := r || t || '=' || n || ' ';
    exception when others then r := r || t || '=' || sqlstate || ' '; end;
  end loop;
  perform set_config('t43.seen_anon', rtrim(r), true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000001';
do $$ declare t text; n bigint; r text := ''; begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events'] loop
    begin execute format('select count(*) from public.%I', t) into n; r := r || t || '=' || n || ' ';
    exception when others then r := r || t || '=' || sqlstate || ' '; end;
  end loop;
  perform set_config('t43.seen_kitchen', rtrim(r), true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ declare t text; n bigint; r text := ''; begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events'] loop
    begin execute format('select count(*) from public.%I', t) into n; r := r || t || '=' || n || ' ';
    exception when others then r := r || t || '=' || sqlstate || ' '; end;
  end loop;
  perform set_config('t43.seen_waiter', rtrim(r), true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000003';
do $$ declare t text; n bigint; r text := ''; begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events'] loop
    begin execute format('select count(*) from public.%I', t) into n; r := r || t || '=' || n || ' ';
    exception when others then r := r || t || '=' || sqlstate || ' '; end;
  end loop;
  perform set_config('t43.seen_manager', rtrim(r), true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000004';
do $$ declare t text; n bigint; r text := ''; begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events'] loop
    begin execute format('select count(*) from public.%I', t) into n; r := r || t || '=' || n || ' ';
    exception when others then r := r || t || '=' || sqlstate || ' '; end;
  end loop;
  perform set_config('t43.seen_not_staff', rtrim(r), true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000005';
do $$ declare t text; n bigint; r text := ''; begin
  foreach t in array array['tables', 'bills', 'orders', 'order_items', 'order_item_options',
                           'order_item_prices', 'payments', 'status_events'] loop
    begin execute format('select count(*) from public.%I', t) into n; r := r || t || '=' || n || ' ';
    exception when others then r := r || t || '=' || sqlstate || ' '; end;
  end loop;
  perform set_config('t43.seen_inactive', rtrim(r), true);
end $$;
reset role;

select is(current_setting('t43.seen_anon', true), current_setting('t43.vis_anon'),
  'anon: every one of the eight tables is refused with 42501');
select is(current_setting('t43.seen_kitchen', true), current_setting('t43.vis_kitchen'),
  'kitchen: sees all tables / bills / orders / order_items / order_item_options; order_item_prices shows 0 rows (RLS); payments and status_events refused 42501 (T7.4)');
select is(current_setting('t43.seen_waiter', true), current_setting('t43.vis_staff'),
  'waiter: sees every row of the first six tables; payments and status_events refused 42501 (T7.4)');
select is(current_setting('t43.seen_manager', true), current_setting('t43.vis_staff'),
  'manager: sees every row of the first six tables; payments and status_events refused 42501 (T7.4)');
select is(current_setting('t43.seen_not_staff', true), current_setting('t43.vis_none'),
  'logged in but not staff: 0 rows in the first six tables; payments and status_events refused 42501 (T7.4)');
select is(current_setting('t43.seen_inactive', true), current_setting('t43.vis_none'),
  'staff with active = false (a manager): 0 rows in the first six tables; payments and status_events refused 42501 (T7.4)');

-- ===========================================================================
-- 4. Direct writes (C, rule 6ง): every role tries every attack; the data
--    must be exactly the same afterwards.
-- ===========================================================================
select set_config('t43.before_attacks', pg_temp.snapshot(), true);

set local role anon;
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t43.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;
select is(pg_temp.snapshot(), current_setting('t43.before_attacks'),
  'anon: direct insert / update / delete / truncate changed no row');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000001';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t43.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;
select is(pg_temp.snapshot(), current_setting('t43.before_attacks'),
  'kitchen: direct insert / update / delete / truncate changed no row');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t43.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;
select is(pg_temp.snapshot(), current_setting('t43.before_attacks'),
  'waiter: direct insert / update / delete / truncate changed no row');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000003';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t43.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;
select is(pg_temp.snapshot(), current_setting('t43.before_attacks'),
  'manager: direct insert / update / delete / truncate changed no row');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000004';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t43.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;
select is(pg_temp.snapshot(), current_setting('t43.before_attacks'),
  'logged in but not staff: direct writes changed no row');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000005';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t43.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;
select is(pg_temp.snapshot(), current_setting('t43.before_attacks'),
  'inactive staff: direct writes changed no row');

-- ===========================================================================
-- 5. Wrapper calls refused by role (D). Outcome per call, in list order.
-- ===========================================================================
select set_config('t43.before_denials', pg_temp.snapshot(), true);

set local role anon;
do $$ declare s text; r text := ''; begin
  foreach s in array string_to_array(current_setting('t43.calls_all'), E'\n') loop
    begin execute s; r := r || 'ok;';
    exception when others then
      r := r || case when sqlstate = 'P0001' then sqlerrm else sqlstate end || ';';
    end;
  end loop;
  perform set_config('t43.out_anon', r, true);
end $$;
reset role;
select is(current_setting('t43.out_anon', true), repeat('42501;', 8),
  'anon: all eight wrappers refused with 42501 (no execute privilege)');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000004';
do $$ declare s text; r text := ''; begin
  foreach s in array string_to_array(current_setting('t43.calls_all'), E'\n') loop
    begin execute s; r := r || 'ok;';
    exception when others then
      r := r || case when sqlstate = 'P0001' then sqlerrm else sqlstate end || ';';
    end;
  end loop;
  perform set_config('t43.out_not_staff', r, true);
end $$;
reset role;
-- The 6th call (staff_set_kitchen_status) has no execute grant since T4.4: 42501.
select is(current_setting('t43.out_not_staff', true),
  repeat('staff_not_allowed;', 5) || '42501;' || repeat('staff_not_allowed;', 2),
  'logged in but not staff: all eight wrappers refused (staff_not_allowed; staff_set_kitchen_status 42501, T4.4)');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000005';
do $$ declare s text; r text := ''; begin
  foreach s in array string_to_array(current_setting('t43.calls_all'), E'\n') loop
    begin execute s; r := r || 'ok;';
    exception when others then
      r := r || case when sqlstate = 'P0001' then sqlerrm else sqlstate end || ';';
    end;
  end loop;
  perform set_config('t43.out_inactive', r, true);
end $$;
reset role;
select is(current_setting('t43.out_inactive', true),
  repeat('staff_not_allowed;', 5) || '42501;' || repeat('staff_not_allowed;', 2),
  'inactive manager: all eight wrappers refused (staff_not_allowed; staff_set_kitchen_status 42501, T4.4)');

-- authenticated role but no user id at all (auth.uid() is null)
set local role authenticated;
set local request.jwt.claim.sub = '';
do $$ declare s text; r text := ''; begin
  foreach s in array string_to_array(current_setting('t43.calls_all'), E'\n') loop
    begin execute s; r := r || 'ok;';
    exception when others then
      r := r || case when sqlstate = 'P0001' then sqlerrm else sqlstate end || ';';
    end;
  end loop;
  perform set_config('t43.out_no_uid', r, true);
end $$;
reset role;
select is(current_setting('t43.out_no_uid', true),
  repeat('staff_not_allowed;', 5) || '42501;' || repeat('staff_not_allowed;', 2),
  'authenticated with an empty auth.uid(): all eight wrappers refused (staff_not_allowed; staff_set_kitchen_status 42501, T4.4)');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000001';
do $$ declare s text; r text := ''; begin
  foreach s in array string_to_array(current_setting('t43.calls_kitchen_denied'), E'\n') loop
    begin execute s; r := r || 'ok;';
    exception when others then
      r := r || case when sqlstate = 'P0001' then sqlerrm else sqlstate end || ';';
    end;
  end loop;
  perform set_config('t43.out_kitchen', r, true);
end $$;
reset role;
select is(current_setting('t43.out_kitchen', true), repeat('staff_not_allowed;', 7),
  'kitchen: staff_place_order, staff_bill_total, staff_record_payment, staff_cancel_order_item, staff_cancel_order, manager_cancel_bill, manager_void_payment all refused with staff_not_allowed');

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ declare s text; r text := ''; begin
  foreach s in array string_to_array(current_setting('t43.calls_waiter_denied'), E'\n') loop
    begin execute s; r := r || 'ok;';
    exception when others then
      r := r || case when sqlstate = 'P0001' then sqlerrm else sqlstate end || ';';
    end;
  end loop;
  perform set_config('t43.out_waiter', r, true);
end $$;
reset role;
select is(current_setting('t43.out_waiter', true), '42501;' || repeat('staff_not_allowed;', 2),
  'waiter: staff_set_kitchen_status refused with 42501 (no execute, T4.4); manager_cancel_bill, manager_void_payment refused with staff_not_allowed');

select is(pg_temp.snapshot(), current_setting('t43.before_denials'),
  'the refused wrapper calls (anon, not staff, inactive, no uid, kitchen, waiter) changed no row');

-- ===========================================================================
-- 6. Waiter, with the real role: order -> total -> cash payment (T3.4, T3.6)
-- ===========================================================================
set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ declare r record; begin
  select * into r from public.staff_place_order(current_setting('t43.w_table')::bigint,
                                                current_setting('t43.lines_a')::jsonb);
  perform set_config('t43.w1_bill',  r.bill_id::text,  true);
  perform set_config('t43.w1_order', r.order_id::text, true);
  perform set_config('t43.w1_place', 'ok', true);
exception when others then
  perform set_config('t43.w1_place', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t43.w1_total',
    public.staff_bill_total(nullif(current_setting('t43.w1_bill', true), '')::bigint)::text, true);
exception when others then
  perform set_config('t43.w1_total', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ declare r record; begin
  select * into r from public.staff_record_payment(
    nullif(current_setting('t43.w1_bill', true), '')::bigint, 'cash', 500, 145);
  perform set_config('t43.w1_payment', r.payment_id::text, true);
  perform set_config('t43.w1_pay', 'due=' || r.amount_due || ' change=' || r.change_given, true);
exception when others then
  perform set_config('t43.w1_pay', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t43.w1_place', true), 'ok',
  'waiter: staff_place_order (กะเพรา หมูสับ x2 + ชาไทย) succeeds');
select is(
  (select source || '/' || created_by || '/' || created_by_name from public.orders
   where id = pg_temp.cur('t43.w1_order')),
  'staff/43434343-0000-0000-0000-000000000002/T43 Waiter',
  'waiter order: source staff, created_by = the caller''s auth.uid(), name copied');
select is(current_setting('t43.w1_total', true), '145',
  -- SPEC 6.6 กะเพรา หมูสับ 60 x 2 + SPEC 6.5 ชาไทย 25 = 145
  'waiter: staff_bill_total = 145');
select is(current_setting('t43.w1_pay', true), 'due=145 change=355',
  -- cash 500 on 145 -> change 355
  'waiter: staff_record_payment cash 500, expected 145 -> due 145, change 355');
select is(
  (select method || '/' || cash_received || '/' || change_given || '/' || received_by || '/' || received_by_name
   from public.payments where id = pg_temp.cur('t43.w1_payment')),
  'cash/500/355/43434343-0000-0000-0000-000000000002/T43 Waiter',
  'waiter payment row: received_by = the caller''s auth.uid(), name copied');
select is((select status from public.bills where id = pg_temp.cur('t43.w1_bill')), 'paid',
  'waiter: the bill is paid');
select is(
  (select string_agg(to_status || ':' || actor_id, ',' order by id) from public.status_events
   where entity_type = 'bill' and entity_id = pg_temp.cur('t43.w1_bill')),
  'open:43434343-0000-0000-0000-000000000002,paid:43434343-0000-0000-0000-000000000002',
  'waiter bill events: open and paid, both with actor_id = the caller');

-- Waiter: a new order at the same table opens a new bill (C8); cancel one dish,
-- then the rest of the order.
set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ declare r record; begin
  select * into r from public.staff_place_order(current_setting('t43.w_table')::bigint,
                                                current_setting('t43.lines_a')::jsonb);
  perform set_config('t43.w2_bill',  r.bill_id::text,  true);
  perform set_config('t43.w2_order', r.order_id::text, true);
exception when others then
  perform set_config('t43.w2_bill', '', true);
end $$;
reset role;

select ok(pg_temp.cur('t43.w2_bill') is not null
          and pg_temp.cur('t43.w2_bill') <> pg_temp.cur('t43.w1_bill')
          and (select status from public.bills where id = pg_temp.cur('t43.w2_bill')) = 'open',
  'waiter: ordering again after payment opens a new open bill (C8)');

select set_config('t43.w2_tea',
  coalesce((select id::text from public.order_items
            where order_id = pg_temp.cur('t43.w2_order') and item_name = 'ชาไทย'), ''), true);

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ begin
  perform public.staff_cancel_order_item(nullif(current_setting('t43.w2_tea', true), '')::bigint,
                                         'T43 ลูกค้าเปลี่ยนใจ');
  perform set_config('t43.w2_cancel_item', 'ok', true);
exception when others then
  perform set_config('t43.w2_cancel_item', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t43.w2_total_after_item',
    public.staff_bill_total(nullif(current_setting('t43.w2_bill', true), '')::bigint)::text, true);
exception when others then
  perform set_config('t43.w2_total_after_item', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t43.w2_cancel_order',
    public.staff_cancel_order(nullif(current_setting('t43.w2_order', true), '')::bigint,
                              'T43 ลูกค้าไม่รอ')::text, true);
exception when others then
  perform set_config('t43.w2_cancel_order', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t43.w2_total_after_order',
    public.staff_bill_total(nullif(current_setting('t43.w2_bill', true), '')::bigint)::text, true);
exception when others then
  perform set_config('t43.w2_total_after_order', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t43.w2_cancel_item', true), 'ok',
  'waiter: staff_cancel_order_item succeeds');
select is(current_setting('t43.w2_total_after_item', true), '120',
  -- 145 - ชาไทย 25 (SPEC 6.5) = SPEC 6.6 กะเพรา หมูสับ 60 x 2 = 120
  'waiter: bill total after cancelling ชาไทย = 120');
select is(current_setting('t43.w2_cancel_order', true), '1',
  'waiter: staff_cancel_order cancels the one active dish left and returns 1');
select is(current_setting('t43.w2_total_after_order', true), '0',
  'waiter: bill total after cancelling the order = 0');
select is(
  (select string_agg(distinct cancelled_by::text, ',') from public.order_items
   where order_id = pg_temp.cur('t43.w2_order')),
  '43434343-0000-0000-0000-000000000002',
  'waiter cancellations: cancelled_by = the caller''s auth.uid() on every dish');
select is(
  (select count(*)::int from public.status_events
   where entity_type = 'order_item' and to_status = 'cancelled'
     and entity_id in (select id from public.order_items where order_id = pg_temp.cur('t43.w2_order'))
     and actor_id = '43434343-0000-0000-0000-000000000002'),
  2, 'waiter cancellations: both status events have actor_id = the caller');

-- ===========================================================================
-- 7. Kitchen, with the real role: kitchen status (allowed even on a paid bill)
-- ===========================================================================
set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000001';
do $$ begin
  -- T4.4: the kitchen screen's call (staff_set_kitchen_status has no execute grant).
  perform public.kitchen_set_status(nullif(current_setting('t43.w1_order', true), '')::bigint,
                                    'pending', 'cooking');
  perform set_config('t43.k_status', 'ok', true);
exception when others then
  perform set_config('t43.k_status', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t43.k_status', true), 'ok',
  'kitchen: kitchen_set_status pending -> cooking succeeds (T4.4: was staff_set_kitchen_status)');
select is((select kitchen_status from public.orders where id = pg_temp.cur('t43.w1_order')), 'cooking',
  'kitchen: the order is now cooking');
select is(
  (select actor_id::text from public.status_events
   where entity_type = 'order' and entity_id = pg_temp.cur('t43.w1_order') and to_status = 'cooking'),
  '43434343-0000-0000-0000-000000000001',
  'kitchen status event: actor_id = the caller''s auth.uid()');

-- ===========================================================================
-- 8. Manager, with the real role: everything the waiter does (3ก), kitchen
--    status, void a payment (bill back to open), cancel the bill.
-- ===========================================================================
set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000003';
do $$ declare r record; begin
  select * into r from public.staff_place_order(current_setting('t43.m_table')::bigint,
                                                current_setting('t43.lines_a')::jsonb);
  perform set_config('t43.m_bill',  r.bill_id::text,  true);
  perform set_config('t43.m_order', r.order_id::text, true);
  perform set_config('t43.m_place', 'ok', true);
exception when others then
  perform set_config('t43.m_place', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t43.m_total',
    public.staff_bill_total(nullif(current_setting('t43.m_bill', true), '')::bigint)::text, true);
exception when others then
  perform set_config('t43.m_total', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ declare r record; begin
  select * into r from public.staff_record_payment(
    nullif(current_setting('t43.m_bill', true), '')::bigint, 'cash', 500, 145);
  perform set_config('t43.m_payment', r.payment_id::text, true);
  perform set_config('t43.m_pay', 'due=' || r.amount_due || ' change=' || r.change_given, true);
exception when others then
  perform set_config('t43.m_pay', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform public.manager_void_payment(nullif(current_setting('t43.m_payment', true), '')::bigint,
                                      'T43 กดรับเงินผิดโต๊ะ');
  perform set_config('t43.m_void', 'ok', true);
exception when others then
  perform set_config('t43.m_void', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t43.m_place', true), 'ok', 'manager: staff_place_order succeeds');
select is(
  (select source || '/' || created_by from public.orders where id = pg_temp.cur('t43.m_order')),
  'staff/43434343-0000-0000-0000-000000000003',
  'manager order: created_by = the caller''s auth.uid()');
select is(current_setting('t43.m_total', true), '145',
  -- SPEC 6.6 + 6.5: 60 x 2 + 25 = 145
  'manager: staff_bill_total = 145');
select is(current_setting('t43.m_pay', true), 'due=145 change=355',
  'manager: staff_record_payment cash 500, expected 145 -> due 145, change 355');
select is(
  (select received_by::text from public.payments where id = pg_temp.cur('t43.m_payment')),
  '43434343-0000-0000-0000-000000000003',
  'manager payment row: received_by = the caller''s auth.uid()');
select is(current_setting('t43.m_void', true), 'ok', 'manager: manager_void_payment succeeds');
select is(
  (select voided_by || '/' || void_reason from public.payments where id = pg_temp.cur('t43.m_payment')),
  '43434343-0000-0000-0000-000000000003/T43 กดรับเงินผิดโต๊ะ',
  'voided payment: voided_by = the caller''s auth.uid(), reason kept');
select is((select status from public.bills where id = pg_temp.cur('t43.m_bill')), 'open',
  'after the void the bill is open again');

select set_config('t43.m_tea',
  coalesce((select id::text from public.order_items
            where order_id = pg_temp.cur('t43.m_order') and item_name = 'ชาไทย'), ''), true);

set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000003';
do $$ begin
  -- T4.4: the kitchen screen's call (staff_set_kitchen_status has no execute grant).
  perform public.kitchen_set_status(nullif(current_setting('t43.m_order', true), '')::bigint,
                                    'pending', 'cooking');
  perform set_config('t43.m_kitchen', 'ok', true);
exception when others then
  perform set_config('t43.m_kitchen', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform public.staff_cancel_order_item(nullif(current_setting('t43.m_tea', true), '')::bigint,
                                         'T43 หมด');
  perform set_config('t43.m_cancel_item', 'ok', true);
exception when others then
  perform set_config('t43.m_cancel_item', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform set_config('t43.m_cancel_order',
    public.staff_cancel_order(nullif(current_setting('t43.m_order', true), '')::bigint,
                              'T43 ลูกค้ากลับ')::text, true);
exception when others then
  perform set_config('t43.m_cancel_order', sqlstate || ' ' || sqlerrm, true);
end $$;
do $$ begin
  perform public.manager_cancel_bill(nullif(current_setting('t43.m_bill', true), '')::bigint,
                                     'T43 ลูกค้ากลับโดยไม่ทาน');
  perform set_config('t43.m_cancel_bill', 'ok', true);
exception when others then
  perform set_config('t43.m_cancel_bill', sqlstate || ' ' || sqlerrm, true);
end $$;
reset role;

select is(current_setting('t43.m_kitchen', true), 'ok',
  'manager: kitchen_set_status pending -> cooking succeeds (T4.4: was staff_set_kitchen_status)');
select is(current_setting('t43.m_cancel_item', true), 'ok',
  'manager: staff_cancel_order_item succeeds');
select is(current_setting('t43.m_cancel_order', true), '1',
  'manager: staff_cancel_order cancels the one active dish left and returns 1');
select is(
  (select string_agg(distinct cancelled_by::text, ',') from public.order_items
   where order_id = pg_temp.cur('t43.m_order')),
  '43434343-0000-0000-0000-000000000003',
  'manager cancellations: cancelled_by = the caller''s auth.uid()');
select is(current_setting('t43.m_cancel_bill', true), 'ok',
  'manager: manager_cancel_bill succeeds');
select is((select status from public.bills where id = pg_temp.cur('t43.m_bill')), 'cancelled',
  'the bill is cancelled');
select is(
  (select string_agg(coalesce(from_status || '>', '') || to_status || ':' || actor_id, ',' order by id)
   from public.status_events
   where entity_type = 'bill' and entity_id = pg_temp.cur('t43.m_bill')),
  'open:43434343-0000-0000-0000-000000000003,'
  || 'open>paid:43434343-0000-0000-0000-000000000003,'
  || 'paid>open:43434343-0000-0000-0000-000000000003,'
  || 'open>cancelled:43434343-0000-0000-0000-000000000003',
  'manager bill events: open, paid, back to open (void), cancelled; every actor_id = the caller');
select is(
  (select actor_id::text from public.status_events
   where entity_type = 'order' and entity_id = pg_temp.cur('t43.m_order') and to_status = 'cooking'),
  '43434343-0000-0000-0000-000000000003',
  'manager kitchen status event: actor_id = the caller');

-- ===========================================================================
-- 9. Identity cannot be borrowed: every "who" column written through the
--    wrappers in this file names the account that made the call.
-- ===========================================================================
select is(
  (select count(*)::int from public.orders
   where id in (pg_temp.cur('t43.w1_order'), pg_temp.cur('t43.w2_order'), pg_temp.cur('t43.m_order'))
     and created_by is distinct from case when id = pg_temp.cur('t43.m_order')
                                          then '43434343-0000-0000-0000-000000000003'::uuid
                                          else '43434343-0000-0000-0000-000000000002'::uuid end),
  0, 'no wrapper-made order names anyone but its caller');
select is(
  (select count(*)::int from public.status_events
   where actor_id is not null
     and actor_id not in ('43434343-0000-0000-0000-000000000001',
                          '43434343-0000-0000-0000-000000000002',
                          '43434343-0000-0000-0000-000000000003')),
  0, 'every status event actor is one of the three callers (none forged, none from the inactive / non-staff accounts)');
select is(
  (select count(*)::int from public.status_events
   where actor_id = '43434343-0000-0000-0000-000000000003'
     and entity_type = 'bill' and entity_id = pg_temp.cur('t43.p_bill')),
  1, 'the only manager event on the fixture bill is the one made as postgres for the fixture (paid), not from a refused call');
select is(
  (select voided_at is null from public.payments where id = pg_temp.cur('t43.p_payment')),
  true, 'the fixture payment is still live (every refused manager_void_payment left it alone)');
select is(
  (select status from public.bills where id = pg_temp.cur('t43.k_bill')),
  'open', 'the fixture bill T43 K is still open and unpaid (refused calls left it alone)');
select is(
  (select kitchen_status from public.orders where id = pg_temp.cur('t43.k_order')),
  'pending', 'the fixture order T43 K is still pending (the waiter could not change kitchen status)');

-- Same eight wrappers, nothing else new: the waiter cannot reach the
-- internal functions through PostgREST by name either (checked above with
-- has_function_privilege); a direct call is refused with 42501.
set local role authenticated;
set local request.jwt.claim.sub = '43434343-0000-0000-0000-000000000002';
do $$ begin
  perform * from public.record_payment(nullif(current_setting('t43.k_bill', true), '')::bigint,
                                       'cash', 500, '43434343-0000-0000-0000-000000000003', 145);
  perform set_config('t43.w_internal', 'ok', true);
exception when others then
  perform set_config('t43.w_internal', sqlstate, true);
end $$;
reset role;
select is(current_setting('t43.w_internal', true), '42501',
  'waiter cannot call the internal record_payment with the manager''s id (42501)');

select * from finish();
rollback;
