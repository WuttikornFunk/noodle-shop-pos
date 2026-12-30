-- T7.7 part 3 (C14): customer_get_bill also answers "receipt", the link to the
-- receipt of the bill just paid. Run with: npm run test:db
--
-- Written BEFORE the migration (red first).
--   {"bill": ..., "receipt": null | {"token": <32 hex>, "paid_at": <time>}}
-- receipt is not null only when ALL are true: the table token is good, the
-- latest bill of the table is paid with a working receipt token, the table has
-- no open bill, and the token is younger than customer_receipt_window()
-- (15 minutes from receipt_tokens.created_at).
--
-- Time is moved by updating receipt_tokens.created_at as the owner (as
-- 16_multi_round_bill_test.sql does with the order requests). now() is fixed
-- inside this transaction, so the edge of the window is exact.
begin;
select plan(43);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('77330000-0000-0000-0000-000000000001', 't77c-waiter@test.local'),
  ('77330000-0000-0000-0000-000000000002', 't77c-manager@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('77330000-0000-0000-0000-000000000001', 'waiter',  'T77C Waiter',  true),
  ('77330000-0000-0000-0000-000000000002', 'manager', 'T77C Manager', true);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t77c-A', 'dine_in',  1301, true),   -- the window
  ('t77c-B', 'dine_in',  1302, true),   -- transfer, then a new bill
  ('t77c-V', 'dine_in',  1303, true),   -- void, pay again, void and cancel
  ('t77c-R', 'dine_in',  1304, true),   -- an older bill reopened by a void
  ('t77c-E', 'dine_in',  1305, true),   -- never ordered
  ('t77c-I', 'dine_in',  1306, true),   -- paid, then switched off
  ('t77c-T', 'takeaway', 1307, true);   -- paid takeaway
-- A takeaway slot has no token; give it one to prove the kind check.
insert into public.table_tokens (table_id, token)
select id, '7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c' from public.tables where name = 't77c-T';

create function pg_temp.waiter()  returns uuid language sql as $$ select '77330000-0000-0000-0000-000000000001'::uuid $$;
create function pg_temp.manager() returns uuid language sql as $$ select '77330000-0000-0000-0000-000000000002'::uuid $$;

create function pg_temp.table_id(p_name text) returns bigint
language sql as $$ select id from public.tables where name = p_name $$;
create function pg_temp.table_token(p_name text) returns text
language sql as $$ select k.token from public.table_tokens k where k.table_id = pg_temp.table_id(p_name) $$;

-- ชาไทย x1 = 25 (SPEC 6.5)
create function pg_temp.tea() returns jsonb
language sql as $$
  select jsonb_build_array(jsonb_build_object('item_id', i.id, 'variant_id', v.id,
    'options', '[]'::jsonb, 'quantity', 1))
  from public.menu_variants v join public.menu_items i on i.id = v.item_id
  where i.name = 'ชาไทย' and v.name = 'ราคาเดียว'
$$;

-- One tea ordered on the table; the open bill.
create function pg_temp.order_tea(p_table text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  perform public.place_order(pg_temp.table_id(p_table), pg_temp.tea(), pg_temp.waiter());
  select b.id into strict v from public.bills b
  where b.table_id = pg_temp.table_id(p_table) and b.status = 'open';
  return v;
end $$;

-- Pays the bill (25); the payment id.
create function pg_temp.pay(p_bill bigint, p_method text default 'cash') returns bigint
language sql as $$
  select payment_id from public.record_payment(
    p_bill, p_method, case when p_method = 'cash' then 100 end, pg_temp.waiter(), 25)
$$;

create function pg_temp.token_of(p_payment bigint) returns text
language sql as $$ select token from public.receipt_tokens where payment_id = p_payment $$;

create function pg_temp.age(p_payment bigint, p_age interval) returns void
language sql as $$ update public.receipt_tokens set created_at = now() - p_age where payment_id = p_payment $$;

-- customer_get_bill as anon: the answer, or {"error": sqlstate, "reason": message}.
create function pg_temp.get(p_token text) returns jsonb
language plpgsql as $$
declare v jsonb; v_state text; v_msg text;
begin
  begin
    set local role anon;
    v := public.customer_get_bill(p_token);
    reset role;
  exception when others then
    reset role;
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v := jsonb_build_object('error', v_state, 'reason', v_msg);
  end;
  return v;
end $$;
create function pg_temp.get_t(p_table text) returns jsonb
language sql as $$ select pg_temp.get(pg_temp.table_token(p_table)) $$;

-- The window, or null while the function does not exist (red run).
create function pg_temp.window_value() returns interval
language plpgsql as $$
declare v interval;
begin
  execute 'select public.customer_receipt_window()' into v;
  return v;
exception when undefined_function then
  return null;
end $$;

create temp table t77c (k text primary key, v bigint) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t77c (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t77c where k = p_key $$;

create function pg_temp.nothing() returns jsonb
language sql as $$ select '{"bill": null, "receipt": null}'::jsonb $$;

-- ===========================================================================
-- 1. The window, and who may call what
-- ===========================================================================
select is(pg_temp.window_value(), interval '15 minutes', '1: customer_receipt_window() = 15 minutes');
select is(
  (select p.provolatile::text || ' ' || array_to_string(p.proconfig, ',') from pg_proc p
   where p.oid = to_regprocedure('public.customer_receipt_window()')),
  'i search_path=""', '1: immutable, empty search_path');
select is(has_function_privilege('anon', to_regprocedure('public.customer_receipt_window()'), 'execute'),
  false, '1: anon cannot call the window function');
select is(has_function_privilege('authenticated', to_regprocedure('public.customer_receipt_window()'), 'execute'),
  false, '1: authenticated cannot call it');
select is(has_function_privilege('service_role', to_regprocedure('public.customer_receipt_window()'), 'execute'),
  false, '1: service_role cannot call it');
select is(
  (select array_agg(r order by r) from unnest(array['anon', 'authenticated', 'service_role']) r
   where has_function_privilege(r, 'public.customer_get_bill(text)', 'execute')),
  array['anon', 'authenticated'], '1: customer_get_bill: anon and authenticated, as before');
select is(
  (select p.prosecdef::text || ' ' || p.provolatile::text || ' ' || array_to_string(p.proconfig, ',')
   from pg_proc p where p.oid = 'public.customer_get_bill(text)'::regprocedure),
  'true s search_path=""', '1: customer_get_bill is still definer, stable, empty search_path');
select throws_ok($$set local role anon; select * from public.receipt_tokens$$, '42501', null,
  '1: anon still cannot read receipt_tokens');
reset role;

-- ===========================================================================
-- 2. Nothing paid -> receipt null
-- ===========================================================================
select is(pg_temp.get_t('t77c-E'), pg_temp.nothing(), '2: a table that never ordered');
select pg_temp.save('billA', pg_temp.order_tea('t77c-A'));
select is(pg_temp.get_t('t77c-A')->'receipt', 'null'::jsonb, '2: an open bill: receipt is JSON null');
select is(jsonb_typeof(pg_temp.get_t('t77c-A')->'bill'), 'object', '2: ... and the bill is there');

-- ===========================================================================
-- 3. Just paid -> the link
-- ===========================================================================
select pg_temp.save('payA', pg_temp.pay(pg_temp.id('billA')));
create temp table t77c_a on commit drop as select pg_temp.get_t('t77c-A') as j;

select is((select array(select jsonb_object_keys(j) order by 1) from t77c_a), array['bill', 'receipt'],
  '3: top level is bill and receipt');
select is((select j->'bill' from t77c_a), 'null'::jsonb, '3: bill is null');
select is((select jsonb_typeof(j->'receipt') from t77c_a), 'object', '3: receipt is an object');
select is(
  (select array(select jsonb_object_keys(case when jsonb_typeof(j->'receipt') = 'object' then j->'receipt' else '{}' end) order by 1) from t77c_a),
  array['paid_at', 'token'], '3: receipt has paid_at and token only');
select is((select j->'receipt'->>'token' from t77c_a), pg_temp.token_of(pg_temp.id('payA')),
  '3: the token of this payment');
select matches((select j->'receipt'->>'token' from t77c_a), '^[0-9a-f]{32}$', '3: 32 hex');
select is((select (j->'receipt'->>'paid_at')::timestamptz from t77c_a),
  (select p.received_at from public.payments p where p.id = pg_temp.id('payA')),
  '3: paid_at is the payment''s received_at');
select is((select j::text ~ 'T77C|method|total|amount|"id"|_id|t77c-A' from t77c_a), false,
  '3: no staff name, method, money, id or table name');

-- ===========================================================================
-- 4. The window: 15 minutes from receipt_tokens.created_at
-- ===========================================================================
select pg_temp.age(pg_temp.id('payA'), interval '14 minutes 59 seconds');
select is(pg_temp.get_t('t77c-A')->'receipt'->>'token', pg_temp.token_of(pg_temp.id('payA')),
  '4: 14:59 old: still shown');
select pg_temp.age(pg_temp.id('payA'), interval '15 minutes');
select is(pg_temp.get_t('t77c-A'), pg_temp.nothing(), '4: exactly 15 minutes: gone');
select pg_temp.age(pg_temp.id('payA'), interval '15 minutes 1 second');
select is(pg_temp.get_t('t77c-A'), pg_temp.nothing(), '4: 15:01: gone');
select pg_temp.age(pg_temp.id('payA'), interval '1 day');
select is(pg_temp.get_t('t77c-A'), pg_temp.nothing(), '4: the next day: gone');
select is(
  jsonb_typeof(public.customer_get_receipt(pg_temp.token_of(pg_temp.id('payA')))->'receipt'),
  'object', '4: the receipt link itself does not expire');

-- ===========================================================================
-- 5. A new bill hides the old receipt
-- ===========================================================================
select pg_temp.save('billB1', pg_temp.order_tea('t77c-B'));
select pg_temp.save('payB1', pg_temp.pay(pg_temp.id('billB1'), 'transfer'));
select is(pg_temp.get_t('t77c-B')->'receipt'->>'token', pg_temp.token_of(pg_temp.id('payB1')),
  '5: paid by transfer: shown too');
select is(pg_temp.get_t('t77c-E'), pg_temp.nothing(), '5: another table''s token sees nothing of it');
select pg_temp.save('billB2', pg_temp.order_tea('t77c-B'));
select is(pg_temp.get_t('t77c-B')->'receipt', 'null'::jsonb, '5: a new bill is open: no receipt');
select is(pg_temp.get_t('t77c-B')->'bill'->'total', '25'::jsonb, '5: ... the new bill is shown');
select pg_temp.save('payB2', pg_temp.pay(pg_temp.id('billB2')));
select is(pg_temp.get_t('t77c-B')->'receipt'->>'token', pg_temp.token_of(pg_temp.id('payB2')),
  '5: the new bill paid: its receipt, not the older one');
select pg_temp.save('billB3', pg_temp.order_tea('t77c-B'));
select public.cancel_bill(pg_temp.id('billB3'), 'T77C ลูกค้าไม่เอา', pg_temp.manager());
select is(pg_temp.get_t('t77c-B'), pg_temp.nothing(),
  '5: the latest bill is cancelled: not the receipt of the one before');

-- ===========================================================================
-- 6. Void
-- ===========================================================================
select pg_temp.save('billV', pg_temp.order_tea('t77c-V'));
select pg_temp.save('payV1', pg_temp.pay(pg_temp.id('billV')));
select public.void_payment(pg_temp.id('payV1'), 'T77C กดผิด', pg_temp.manager());
select is(pg_temp.get_t('t77c-V')->'receipt', 'null'::jsonb, '6: voided: no receipt');
select is(jsonb_typeof(pg_temp.get_t('t77c-V')->'bill'), 'object', '6: ... the bill is open again');
select pg_temp.save('payV2', pg_temp.pay(pg_temp.id('billV')));
select is(pg_temp.get_t('t77c-V')->'receipt'->>'token', pg_temp.token_of(pg_temp.id('payV2')),
  '6: paid again: the new token');
select isnt(pg_temp.token_of(pg_temp.id('payV2')), pg_temp.token_of(pg_temp.id('payV1')),
  '6: ... not the old one');
select public.void_payment(pg_temp.id('payV2'), 'T77C กดผิด', pg_temp.manager());
select public.cancel_bill(pg_temp.id('billV'), 'T77C ยกเลิก', pg_temp.manager());
select is(pg_temp.get_t('t77c-V'), pg_temp.nothing(), '6: voided then cancelled: nothing');

-- An older bill reopened by a void while the newer one is paid.
select pg_temp.save('billR1', pg_temp.order_tea('t77c-R'));
select pg_temp.save('payR1', pg_temp.pay(pg_temp.id('billR1')));
select pg_temp.save('billR2', pg_temp.order_tea('t77c-R'));
select pg_temp.save('payR2', pg_temp.pay(pg_temp.id('billR2')));
select public.void_payment(pg_temp.id('payR1'), 'T77C กดผิด', pg_temp.manager());
select is(pg_temp.get_t('t77c-R')->'receipt', 'null'::jsonb,
  '6: the table has an open bill (an older one): no receipt');
select is(jsonb_typeof(pg_temp.get_t('t77c-R')->'bill'), 'object', '6: ... and that bill is shown');

-- ===========================================================================
-- 7. A table token that does not work gets no receipt, only the old errors
-- ===========================================================================
select pg_temp.save('billI', pg_temp.order_tea('t77c-I'));
select pg_temp.save('payI', pg_temp.pay(pg_temp.id('billI')));
update public.tables set is_active = false where name = 't77c-I';
select is(pg_temp.get_t('t77c-I'), '{"error": "P0001", "reason": "invalid_token"}'::jsonb,
  '7: a switched-off table with a paid bill: invalid_token, nothing else');
select pg_temp.save('billT', pg_temp.order_tea('t77c-T'));
select pg_temp.save('payT', pg_temp.pay(pg_temp.id('billT')));
select is(pg_temp.get_t('t77c-T'), '{"error": "P0001", "reason": "invalid_token"}'::jsonb,
  '7: a takeaway slot with a paid bill: invalid_token');
select is(pg_temp.get('00000000000000000000000000000000'), '{"error": "P0001", "reason": "invalid_token"}'::jsonb,
  '7: an unknown token: invalid_token');
select is(pg_temp.get(pg_temp.token_of(pg_temp.id('payI'))), '{"error": "P0001", "reason": "invalid_token"}'::jsonb,
  '7: a receipt token is not a table token');
select is(pg_temp.get(null)->>'reason', 'invalid_token_format', '7: null: invalid_token_format');

-- ===========================================================================
-- 8. Reading changes nothing
-- ===========================================================================
create temp table t77c_before on commit drop as
  select string_agg(payment_id || ':' || token || ':' || created_at, ',' order by payment_id) as c from public.receipt_tokens;
select pg_temp.get_t('t77c-A');
select pg_temp.get_t('t77c-B');
select is(
  (select string_agg(payment_id || ':' || token || ':' || created_at, ',' order by payment_id) from public.receipt_tokens),
  (select c from t77c_before), '8: receipt_tokens unchanged by reading');

select * from finish();
rollback;
