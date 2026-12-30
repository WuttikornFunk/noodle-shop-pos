-- T7.6 (part 2): transfer preview and "received" (RED until the migration
-- that adds waiter_preview_transfer and waiter_confirm_transfer). Design:
-- docs/design/waiter-ui.md 13.2-13.3 (approved by the project owner
-- 29 Nov 2026: Q3ก Q4ก). Run with: npm run test:db
--
-- Contract under test:
--   A  public.waiter_preview_transfer(p_bill_id bigint) returns jsonb
--      stable, security definer, search_path '', owner postgres, execute
--      for authenticated only (not PUBLIC / anon / service_role). Checks in
--      this order, stopping at the first that fails:
--        1 not an active waiter / manager (kitchen, not staff, inactive,
--          no uid)                                   P0001 staff_not_allowed
--        2 no such bill                              P0001 bill_not_found
--        3 bill not open (paid, cancelled)           P0001 bill_not_open
--        4 bill_total = 0                            P0001 transfer_amount_zero
--        5 bill_total > 99999                        P0001 transfer_amount_too_large
--        6 no shop_settings row                      P0001 promptpay_not_configured
--      else exactly {amount_due, recipient: {kind, value}}, amount_due =
--      bill_total. Writes nothing, locks nothing. The recipient appears in
--      this answer only: never in an error, never in any other function.
--   B  public.waiter_confirm_transfer(p_bill_id bigint, p_expected_total
--      integer) returns jsonb, volatile, same attributes as A. Role first
--      (staff_not_allowed); p_expected_total null / negative -> 22023
--      invalid_expected_total, 0 -> transfer_amount_zero, > 99999 ->
--      transfer_amount_too_large; then record_payment(bill, 'transfer',
--      null, auth.uid(), expected) with its own codes (bill_not_found,
--      bill_not_open, bill_total_changed). Returns exactly {amount_due}: no
--      payment id, no uuid. Does not look at shop_settings.
--   Not changed: record_payment, staff_record_payment, waiter_get_bill
--   (same keys), waiter_get_table.
--
-- Money values are literals (never computed here): ชาไทย (ราคาเดียว) = 25
-- (SPEC.md 6), two = 50. For the limits the tea's price is set by hand in
-- this transaction before ordering (prices are copied at order time):
-- 1, 99999, 100000. Everything is rolled back.
--
-- Numbers: ONLY the fake ones (0000000000 from the seed, 1234567890123 set
-- here because it cannot be mistaken for part of a uuid or a time).
begin;
select plan(107);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('76200000-0000-0000-0000-000000000001', 't76b-waiter@test.local'),
  ('76200000-0000-0000-0000-000000000002', 't76b-manager@test.local'),
  ('76200000-0000-0000-0000-000000000003', 't76b-kitchen@test.local'),
  ('76200000-0000-0000-0000-000000000004', 't76b-inactive@test.local'),
  ('76200000-0000-0000-0000-000000000005', 't76b-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('76200000-0000-0000-0000-000000000001', 'waiter',  'T76 Waiter',   true),
  ('76200000-0000-0000-0000-000000000002', 'manager', 'T76 Manager',  true),
  ('76200000-0000-0000-0000-000000000003', 'kitchen', 'T76 Kitchen',  true),
  ('76200000-0000-0000-0000-000000000004', 'waiter',  'T76 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t76-A',   'dine_in', 1101, true),  -- 25: preview, then received
  ('t76-B',   'dine_in', 1102, true),  -- 25: the customer orders more after the preview
  ('t76-C',   'dine_in', 1103, true),  -- 50: a dish cancelled after the preview
  ('t76-Z',   'dine_in', 1104, true),  -- the only dish cancelled: 0 baht
  ('t76-P',   'dine_in', 1105, true),  -- paid in cash
  ('t76-X',   'dine_in', 1106, true),  -- cancelled by the manager
  ('t76-ONE', 'dine_in', 1107, true),  -- 1 baht
  ('t76-MAX', 'dine_in', 1108, true),  -- 99999 baht
  ('t76-OVR', 'dine_in', 1109, true),  -- 100000 baht
  ('t76-M',   'dine_in', 1110, true),  -- received by the manager
  ('t76-N',   'dine_in', 1111, true),  -- received with no shop_settings row
  ('t76-V',   'dine_in', 1112, true);  -- cash, voided, then received by transfer

create temp table t76_ids (k text primary key, v bigint not null) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t76_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t76_ids where k = p_key $$;

create function pg_temp.waiter()   returns text language sql as $$ select '76200000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '76200000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '76200000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '76200000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '76200000-0000-0000-0000-000000000005' $$;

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

-- ชาไทย x p_qty (25 each at the menu price)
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

create function pg_temp.set_tea_price(p_price int) returns void
language sql as $$
  update public.menu_variants v set price = p_price
  from public.menu_items i where i.id = v.item_id and i.name = 'ชาไทย' and v.name = 'ราคาเดียว'
$$;

-- p_expr as authenticated with auth.uid() = p_uid ('' = no uid), or as
-- anon when p_uid is 'anon'. Returns the value as text, or
-- 'ERROR <sqlstate> <message> | detail: .. | hint: .. | context: ..'
-- (the context is cut before 'SQL statement', which comes from this
-- harness's own EXECUTE, see 26_shop_settings_test.sql).
create function pg_temp.call(p_uid text, p_expr text) returns text
language plpgsql as $$
declare v text; s text; m text; d text; h text; c text;
begin
  begin
    if p_uid = 'anon' then
      set local role anon;
    else
      perform set_config('request.jwt.claim.sub', p_uid, true);
      set local role authenticated;
    end if;
    execute 'select (' || p_expr || ')::text' into v;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return coalesce(v, 'null');
  exception when others then
    get stacked diagnostics s = returned_sqlstate, m = message_text, d = pg_exception_detail,
                            h = pg_exception_hint, c = pg_exception_context;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return format('ERROR %s %s | detail: %s | hint: %s | context: %s', s, m, coalesce(d, ''), coalesce(h, ''),
                  split_part(coalesce(c, ''), E'\nSQL statement', 1));
  end;
end $$;

-- 'ERROR <sqlstate> <message>' or the value: the short form.
-- (Runs p_expr once: a confirm must not be sent twice.)
create function pg_temp.res(p_uid text, p_expr text) returns text
language plpgsql as $$
declare v text;
begin
  v := pg_temp.call(p_uid, p_expr);
  return case when v like 'ERROR %' then split_part(v, ' | ', 1) else v end;
end $$;

-- p_sql as postgres: 'ok' or 'ERROR <sqlstate> <message>' (kept).
create function pg_temp.pg_do(p_sql text) returns text
language plpgsql as $$
declare s text; m text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics s = returned_sqlstate, m = message_text;
  return format('ERROR %s %s', s, m);
end $$;

-- A text answer as jsonb; an error (or anything that is not json) as
-- {"error": text}, so a missing function fails one test, not the file.
create function pg_temp.j(p_text text) returns jsonb
language plpgsql as $$
begin
  return p_text::jsonb;
exception when others then
  return jsonb_build_object('error', p_text);
end $$;

create function pg_temp.preview(p_uid text, p_bill bigint) returns text
language sql as $$ select pg_temp.res(p_uid, format('public.waiter_preview_transfer(%s)', coalesce(p_bill::text, 'null'))) $$;
create function pg_temp.confirm(p_uid text, p_bill bigint, p_expected text) returns text
language sql as $$
  select pg_temp.res(p_uid, format('public.waiter_confirm_transfer(%s, %s)', coalesce(p_bill::text, 'null'), p_expected))
$$;
create function pg_temp.bill_doc(p_uid text, p_bill bigint) returns jsonb
language sql as $$ select pg_temp.j(pg_temp.call(p_uid, format('public.waiter_get_bill(%s)', p_bill))) $$;

create function pg_temp.keys(p_doc jsonb) returns text[]
language sql as $$ select coalesce(array_agg(k order by k), '{}') from jsonb_object_keys(p_doc) as k $$;
create function pg_temp.uuid_count(p_doc jsonb) returns int
language sql as $$
  select count(*)::int from jsonb_path_query(p_doc, 'strict $.**') v
  where jsonb_typeof(v) = 'string'
    and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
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

create function pg_temp.set_recipient(p_kind text, p_value text) returns void
language sql as $$
  insert into public.shop_settings (promptpay_kind, promptpay_id) values (p_kind, p_value)
  on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id
$$;

-- Orders (25 each unless the price is set by hand first)
select public.place_order(pg_temp.table_id('t76-A'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billA', pg_temp.open_bill('t76-A'));
select public.place_order(pg_temp.table_id('t76-B'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billB', pg_temp.open_bill('t76-B'));
select pg_temp.save('C1', (select order_id from public.place_order(pg_temp.table_id('t76-C'), pg_temp.tea(2), pg_temp.waiter()::uuid)));
select public.place_order(pg_temp.table_id('t76-C'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billC', pg_temp.open_bill('t76-C'));
select pg_temp.save('Z1', (select order_id from public.place_order(pg_temp.table_id('t76-Z'), pg_temp.tea(), pg_temp.waiter()::uuid)));
select pg_temp.save('billZ', pg_temp.open_bill('t76-Z'));
select public.cancel_order_item((select min(id) from public.order_items where order_id = pg_temp.id('Z1')),
                                'T76 ลูกค้าไม่เอา', pg_temp.waiter()::uuid);
select public.place_order(pg_temp.table_id('t76-P'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billP', pg_temp.open_bill('t76-P'));
select public.record_payment(pg_temp.id('billP'), 'cash', 100, pg_temp.waiter()::uuid, 25);
select public.place_order(pg_temp.table_id('t76-X'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billX', pg_temp.open_bill('t76-X'));
select public.cancel_bill(pg_temp.id('billX'), 'T76 ลูกค้าไม่มา', pg_temp.manager()::uuid);
select public.place_order(pg_temp.table_id('t76-M'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billM', pg_temp.open_bill('t76-M'));
select public.place_order(pg_temp.table_id('t76-N'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billN', pg_temp.open_bill('t76-N'));
select public.place_order(pg_temp.table_id('t76-V'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billV', pg_temp.open_bill('t76-V'));
select pg_temp.set_tea_price(1);
select public.place_order(pg_temp.table_id('t76-ONE'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billONE', pg_temp.open_bill('t76-ONE'));
select pg_temp.set_tea_price(99999);
select public.place_order(pg_temp.table_id('t76-MAX'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billMAX', pg_temp.open_bill('t76-MAX'));
select pg_temp.set_tea_price(100000);
select public.place_order(pg_temp.table_id('t76-OVR'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billOVR', pg_temp.open_bill('t76-OVR'));
select pg_temp.set_tea_price(25);

select is((select string_agg(public.bill_total(pg_temp.id(k))::text, ',' order by k)
           from unnest(array['billA', 'billB', 'billC', 'billMAX', 'billONE', 'billOVR', 'billZ']) as k),
  '25,25,75,99999,1,100000,0', 'fixture: totals A 25, B 25, C 75, MAX 99999, ONE 1, OVR 100000, Z 0');

-- ===========================================================================
-- A. Attributes and privileges
-- ===========================================================================
select is((select count(*)::int from pg_proc where proname = 'waiter_preview_transfer'
             and pronamespace = 'public'::regnamespace), 1, 'A: one waiter_preview_transfer (no overload)');
select is((select count(*)::int from pg_proc where proname = 'waiter_confirm_transfer'
             and pronamespace = 'public'::regnamespace), 1, 'A: one waiter_confirm_transfer (no numeric overload)');
select is((select format('%s|%s|%s|%s|%s', pg_get_function_result(p.oid), p.provolatile, p.prosecdef,
                         array_to_string(p.proconfig, ','), pg_get_userbyid(p.proowner))
           from pg_proc p where p.oid = to_regprocedure('public.waiter_preview_transfer(bigint)')),
  'jsonb|s|t|search_path=""|postgres', 'A: preview returns jsonb, stable, security definer, search_path empty, owner postgres');
select is((select format('%s|%s|%s|%s|%s', pg_get_function_result(p.oid), p.provolatile, p.prosecdef,
                         array_to_string(p.proconfig, ','), pg_get_userbyid(p.proowner))
           from pg_proc p where p.oid = to_regprocedure('public.waiter_confirm_transfer(bigint,integer)')),
  'jsonb|v|t|search_path=""|postgres', 'A: confirm returns jsonb, volatile, security definer, search_path empty, owner postgres');
select is((select string_agg(format('%s:%s:%s:%s', f.n,
                    has_function_privilege('authenticated', to_regprocedure(f.sig), 'execute'),
                    has_function_privilege('anon', to_regprocedure(f.sig), 'execute'),
                    has_function_privilege('service_role', to_regprocedure(f.sig), 'execute')), ' ' order by f.n)
           from (values ('preview', 'public.waiter_preview_transfer(bigint)'),
                        ('confirm', 'public.waiter_confirm_transfer(bigint,integer)')) as f(n, sig)),
  'confirm:t:f:f preview:t:f:f',
  'A: execute for authenticated only (not anon, not service_role)');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a
           where p.oid in (to_regprocedure('public.waiter_preview_transfer(bigint)'),
                           to_regprocedure('public.waiter_confirm_transfer(bigint,integer)'))
             and a.grantee = 0), 0, 'A: not executable by PUBLIC');
select is((select coalesce(string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text), '<none>')
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_temp%'
             and p.prosrc ilike '%shop_settings%'),
  'shop_settings_check(), waiter_preview_transfer(bigint)',
  'A: the only functions that mention shop_settings are its trigger and the preview');

-- ===========================================================================
-- B. Preview: the order of the checks (13.2)
-- ===========================================================================
select is(pg_temp.preview(pg_temp.kitchen(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'B1: kitchen -> staff_not_allowed');
select is(pg_temp.preview(pg_temp.nostaff(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'B1: logged in, not staff -> staff_not_allowed');
select is(pg_temp.preview(pg_temp.inactive(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'B1: inactive waiter -> staff_not_allowed');
select is(pg_temp.preview('', pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'B1: no uid -> staff_not_allowed');
select is(split_part(pg_temp.preview('anon', pg_temp.id('billA')), ' ', 2), '42501', 'B1: anon (customer) -> 42501, cannot call it');
select is(pg_temp.preview(pg_temp.kitchen(), -1), 'ERROR P0001 staff_not_allowed', 'B1: the role is checked first (kitchen, unknown bill)');
select is(pg_temp.preview(pg_temp.kitchen(), pg_temp.id('billZ')), 'ERROR P0001 staff_not_allowed', 'B1: ... and before the amount (kitchen, 0 baht)');
select is(pg_temp.preview(pg_temp.waiter(), -1), 'ERROR P0001 bill_not_found', 'B2: unknown bill -> bill_not_found');
select is(pg_temp.preview(pg_temp.waiter(), null), 'ERROR P0001 bill_not_found', 'B2: null bill -> bill_not_found');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billP')), 'ERROR P0001 bill_not_open', 'B3: paid bill -> bill_not_open');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billX')), 'ERROR P0001 bill_not_open', 'B3: cancelled bill -> bill_not_open');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billZ')), 'ERROR P0001 transfer_amount_zero', 'B4: 0-baht bill -> transfer_amount_zero');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billOVR')), 'ERROR P0001 transfer_amount_too_large', 'B5: 100000 -> transfer_amount_too_large');
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billMAX')))) -> 'amount_due', '99999'::jsonb, 'B5: 99999 passes');
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billONE')))) -> 'amount_due', '1'::jsonb, 'B5: 1 passes');

-- 6: no shop_settings row (in a subtransaction-free way: delete, check, put back)
delete from public.shop_settings;
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA')), 'ERROR P0001 promptpay_not_configured', 'B6: no shop_settings row -> promptpay_not_configured');
select is(pg_temp.preview(pg_temp.manager(), pg_temp.id('billA')), 'ERROR P0001 promptpay_not_configured', 'B6: the same for the manager');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billZ')), 'ERROR P0001 transfer_amount_zero', 'B6: not configured but 0 baht -> transfer_amount_zero (the amount first)');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billOVR')), 'ERROR P0001 transfer_amount_too_large', 'B6: not configured but 100000 -> transfer_amount_too_large');
select is(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billP')), 'ERROR P0001 bill_not_open', 'B6: not configured, paid -> bill_not_open');
select is(pg_temp.preview(pg_temp.kitchen(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'B6: not configured, kitchen -> staff_not_allowed');
select pg_temp.set_recipient('mobile', '0000000000');

-- ===========================================================================
-- C. Preview: the answer
-- ===========================================================================
select is(pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'))),
  '{"amount_due": 25, "recipient": {"kind": "mobile", "value": "0000000000"}}'::jsonb,
  'C: 25-baht bill with the seeded fake mobile -> exactly {amount_due 25, recipient {mobile, 0000000000}}');
select is(pg_temp.keys(pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA')))), array['amount_due', 'recipient'],
  'C: exactly the keys amount_due, recipient');
select is(pg_temp.keys(pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'))) -> 'recipient'), array['kind', 'value'],
  'C: recipient has exactly kind, value');
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billC')))) -> 'amount_due',
  (pg_temp.call(pg_temp.waiter(), format('public.waiter_preview_cash(%s, 0)', pg_temp.id('billC')))::jsonb) -> 'amount_due',
  'C: amount_due is the same as waiter_preview_cash''s (75)');
select is(((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billC')))) ->> 'amount_due')::int,
  public.bill_total(pg_temp.id('billC')), 'C: amount_due = bill_total');
select is(pg_temp.preview(pg_temp.manager(), pg_temp.id('billC')), pg_temp.preview(pg_temp.waiter(), pg_temp.id('billC')),
  'C: the manager gets the same answer as the waiter');
select is(pg_temp.uuid_count(pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA')))), 0, 'C: no uuid in the answer');
select is(jsonb_typeof(pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'))) -> 'amount_due'), 'number', 'C: amount_due is a number');

select pg_temp.set_recipient('nationalId', '1234567890123');
select is(pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billA'))) -> 'recipient',
  '{"kind": "nationalId", "value": "1234567890123"}'::jsonb, 'C: a 13-digit id is returned as it is set (nationalId)');

-- Writes nothing: 30 previews of every kind, then the same row counts.
select set_config('t76.before', pg_temp.counts(), true);
select set_config('t76.pay_before', (select count(*)::text from public.payments), true);
select set_config('t76.ev_before', (select count(*)::text from public.status_events), true);
select count(*) from (
  select pg_temp.preview(u, pg_temp.id(b))
  from unnest(array[pg_temp.waiter(), pg_temp.manager(), pg_temp.kitchen()]) as u,
       unnest(array['billA', 'billB', 'billC', 'billZ', 'billP', 'billX', 'billMAX', 'billOVR', 'billONE', 'billM']) as b
) x;
select is(pg_temp.counts(), current_setting('t76.before'), 'C: 30 previews later every table in public has the same number of rows');
select is((select count(*)::text from public.payments), current_setting('t76.pay_before'), 'C: no payment written');
select is((select count(*)::text from public.status_events), current_setting('t76.ev_before'), 'C: no status_events written');
select is((select status from public.bills where id = pg_temp.id('billA')), 'open', 'C: the bill is still open');

-- ===========================================================================
-- D. The recipient appears in the preview answer only
-- ===========================================================================
-- (shop_settings holds 1234567890123 from here on)
create temp table t76_err on commit drop as
select label, pg_temp.call(uid, expr) as err from (values
  ('preview kitchen',        pg_temp.kitchen(),  format('public.waiter_preview_transfer(%s)', pg_temp.id('billA'))),
  ('preview anon',           'anon',             format('public.waiter_preview_transfer(%s)', pg_temp.id('billA'))),
  ('preview not found',      pg_temp.waiter(),   'public.waiter_preview_transfer(-1)'),
  ('preview not open',       pg_temp.waiter(),   format('public.waiter_preview_transfer(%s)', pg_temp.id('billP'))),
  ('preview zero',           pg_temp.waiter(),   format('public.waiter_preview_transfer(%s)', pg_temp.id('billZ'))),
  ('preview too large',      pg_temp.waiter(),   format('public.waiter_preview_transfer(%s)', pg_temp.id('billOVR'))),
  ('confirm kitchen',        pg_temp.kitchen(),  format('public.waiter_confirm_transfer(%s, 25)', pg_temp.id('billA'))),
  ('confirm anon',           'anon',             format('public.waiter_confirm_transfer(%s, 25)', pg_temp.id('billA'))),
  ('confirm null',           pg_temp.waiter(),   format('public.waiter_confirm_transfer(%s, null)', pg_temp.id('billA'))),
  ('confirm zero',           pg_temp.waiter(),   format('public.waiter_confirm_transfer(%s, 0)', pg_temp.id('billA'))),
  ('confirm too large',      pg_temp.waiter(),   format('public.waiter_confirm_transfer(%s, 100000)', pg_temp.id('billA'))),
  ('confirm changed',        pg_temp.waiter(),   format('public.waiter_confirm_transfer(%s, 30)', pg_temp.id('billA'))),
  ('confirm not open',       pg_temp.waiter(),   format('public.waiter_confirm_transfer(%s, 25)', pg_temp.id('billP'))),
  ('confirm not found',      pg_temp.waiter(),   'public.waiter_confirm_transfer(-1, 25)')
) as t(label, uid, expr);
select is((select count(*)::int from t76_err where err like 'ERROR %'), 14, 'D: 14 refusals collected (every one is an error)');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_err
           where position('1234567890123' in err) > 0 or position('0000000000' in err) > 0),
  '<none>', 'D: no refusal carries the number in message, detail, hint or context');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_err
           where err not like '%| detail:  | hint:  |%'),
  '<none>', 'D: no refusal has a detail or a hint');
-- Every other read function, in the role that may call it: never the number.
select set_config('t76.token', (select k.token from public.table_tokens k where k.table_id = pg_temp.table_id('t76-B')), true);
create temp table t76_other on commit drop as
select label, pg_temp.call(uid, expr) as out from (values
  ('waiter_get_bill',          pg_temp.waiter(),  format('public.waiter_get_bill(%s)', pg_temp.id('billA'))),
  ('waiter_get_bill paid',     pg_temp.waiter(),  format('public.waiter_get_bill(%s)', pg_temp.id('billP'))),
  ('waiter_get_table',         pg_temp.waiter(),  format('public.waiter_get_table(%s)', pg_temp.table_id('t76-A'))),
  ('waiter_get_tables',        pg_temp.waiter(),  'public.waiter_get_tables()'),
  ('waiter_preview_cash',      pg_temp.waiter(),  format('public.waiter_preview_cash(%s, 100)', pg_temp.id('billA'))),
  ('staff_bill_total',         pg_temp.waiter(),  format('public.staff_bill_total(%s)', pg_temp.id('billA'))),
  ('manager_get_table_tokens', pg_temp.manager(), 'public.manager_get_table_tokens()'),
  ('kitchen_get_board',        pg_temp.kitchen(), 'public.kitchen_get_board()'),
  ('kitchen_get_done',         pg_temp.kitchen(), 'public.kitchen_get_done()'),
  ('customer_get_bill',        'anon',            format('public.customer_get_bill(%L)', current_setting('t76.token'))),
  ('resolve_table_token',      'anon',            format('public.resolve_table_token(%L)', current_setting('t76.token'))),
  ('price_cart',               'anon',            format('public.price_cart(%L::jsonb)', pg_temp.tea()))
) as t(label, uid, expr);
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_other where out like 'ERROR %'),
  '<none>', 'D: control: the 12 other read functions answer in their own role');
select is((select coalesce(string_agg(label, ', '), '<none>') from t76_other where position('1234567890123' in out) > 0),
  '<none>', 'D: none of them returns the number (waiter_get_*, kitchen_*, customer_*, tokens, totals)');
select is((select coalesce(string_agg(u, ', '), '<none>')
           from unnest(array['anon', pg_temp.kitchen(), pg_temp.waiter(), pg_temp.manager()]) as u
           where split_part(pg_temp.call(u, '(select promptpay_id from public.shop_settings)'), ' ', 2) <> '42501'),
  '<none>', 'D: shop_settings is still not readable directly by anon, kitchen, waiter, manager (42501)');

select pg_temp.set_recipient('mobile', '0000000000');

-- ===========================================================================
-- E. Confirm: refusals before record_payment
-- ===========================================================================
select is(pg_temp.confirm(pg_temp.kitchen(), pg_temp.id('billA'), '25'), 'ERROR P0001 staff_not_allowed', 'E: kitchen -> staff_not_allowed');
select is(pg_temp.confirm(pg_temp.nostaff(), pg_temp.id('billA'), '25'), 'ERROR P0001 staff_not_allowed', 'E: logged in, not staff -> staff_not_allowed');
select is(pg_temp.confirm(pg_temp.inactive(), pg_temp.id('billA'), '25'), 'ERROR P0001 staff_not_allowed', 'E: inactive waiter -> staff_not_allowed');
select is(pg_temp.confirm('', pg_temp.id('billA'), '25'), 'ERROR P0001 staff_not_allowed', 'E: no uid -> staff_not_allowed');
select is(split_part(pg_temp.confirm('anon', pg_temp.id('billA'), '25'), ' ', 2), '42501', 'E: anon (customer) -> 42501');
select is(pg_temp.confirm(pg_temp.kitchen(), pg_temp.id('billA'), 'null'), 'ERROR P0001 staff_not_allowed', 'E: the role is checked before the amount');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), 'null'), 'ERROR 22023 invalid_expected_total', 'E: expected null -> 22023 invalid_expected_total');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '-1'), 'ERROR 22023 invalid_expected_total', 'E: expected -1 -> 22023 invalid_expected_total');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '0'), 'ERROR P0001 transfer_amount_zero', 'E: expected 0 -> transfer_amount_zero');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '100000'), 'ERROR P0001 transfer_amount_too_large', 'E: expected 100000 -> transfer_amount_too_large');
select is(split_part(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '25.5'), ' ', 2), '42883',
  'E: expected 25.5 -> no such function (refused, not rounded; rule 6จ)');
select is(split_part(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '25.0'), ' ', 2), '42883',
  'E: expected 25.0 (numeric) -> no such function either');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billZ'), '0'), 'ERROR P0001 transfer_amount_zero', 'E: 0-baht bill with expected 0 -> transfer_amount_zero');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billOVR'), '100000'), 'ERROR P0001 transfer_amount_too_large', 'E: 100000-baht bill -> transfer_amount_too_large');
select is(pg_temp.confirm(pg_temp.waiter(), -1, '25'), 'ERROR P0001 bill_not_found', 'E: unknown bill -> bill_not_found');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billP'), '25'), 'ERROR P0001 bill_not_open', 'E: paid (cash) bill -> bill_not_open');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billX'), '25'), 'ERROR P0001 bill_not_open', 'E: cancelled bill -> bill_not_open');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '30'), 'ERROR P0001 bill_total_changed', 'E: expected 30 on a 25 bill -> bill_total_changed');
select is(pg_temp.counts(), current_setting('t76.before'), 'E: every refusal above wrote nothing');

-- ===========================================================================
-- F. Confirm: received
-- ===========================================================================
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '25')), '{"amount_due": 25}'::jsonb,
  'F: waiter1 confirms 25 -> exactly {amount_due: 25}');
select is((select format('%s|%s|%s|%s|%s|%s', p.method, p.amount_due, coalesce(p.cash_received::text, 'null'),
                         coalesce(p.change_given::text, 'null'), p.received_by, p.received_by_name)
           from public.payments p where p.bill_id = pg_temp.id('billA')),
  'transfer|25|null|null|76200000-0000-0000-0000-000000000001|T76 Waiter',
  'F: the payment: transfer 25, no cash received, no change, received by the caller');
select is((select format('%s|%s', b.status, b.closed_at is not null) from public.bills b where b.id = pg_temp.id('billA')),
  'paid|t', 'F: the bill is paid and closed');
select is((select string_agg(format('%s>%s|%s', e.from_status, e.to_status, e.actor_name), ',') from public.status_events e
           where e.entity_type = 'bill' and e.entity_id = pg_temp.id('billA') and e.to_status = 'paid'),
  'open>paid|T76 Waiter', 'F: one status event open -> paid by the caller');
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billA'), '25'), 'ERROR P0001 bill_not_open', 'F: confirming again -> bill_not_open');
select is(pg_temp.confirm(pg_temp.manager(), pg_temp.id('billA'), '25'), 'ERROR P0001 bill_not_open', 'F: ... from the manager too');
select is((select count(*)::int from public.payments where bill_id = pg_temp.id('billA')), 1, 'F: still one payment');
select is(pg_temp.res(pg_temp.manager(), format('(select to_jsonb(r) from public.staff_record_payment(%s, ''cash'', 100, 25) r)', pg_temp.id('billA'))),
  'ERROR P0001 bill_not_open', 'F: cash after the transfer -> bill_not_open (one live payment)');

-- received_by_me and the bill page after a transfer
select is(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA')) -> 'bill' -> 'received_by_me', 'true'::jsonb,
  'F: waiter_get_bill: received_by_me true for the one who received');
select is(pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billA')) -> 'bill' -> 'received_by_me', 'false'::jsonb,
  'F: ... false for another staff member');
select is((pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA')) -> 'bill' -> 'payments' -> 0) - 'received_at',
  '{"method": "transfer", "amount_due": 25, "cash_received": null, "change_given": null, "received_by_name": "T76 Waiter", "voided": null}'::jsonb,
  'F: the payment row on the bill page: transfer 25, no cash, no change');
select is(pg_temp.keys(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA')) -> 'bill'),
  array['bill_id', 'closed_at', 'customer_label', 'opened_at', 'payments', 'received_by_me', 'rounds', 'status', 'total'],
  'F: waiter_get_bill keeps exactly its bill keys');
select is(pg_temp.keys(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA')) -> 'bill' -> 'payments' -> 0),
  array['amount_due', 'cash_received', 'change_given', 'method', 'received_at', 'received_by_name', 'voided'],
  'F: ... and exactly its 7 payment keys');
select is(pg_temp.keys(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA'))), array['bill', 'server_now', 'table'],
  'F: ... and its top keys');
select is(pg_temp.uuid_count(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA'))), 0, 'F: no uuid on the bill page');

-- The manager can receive too
select is(pg_temp.j(pg_temp.confirm(pg_temp.manager(), pg_temp.id('billM'), '25')), '{"amount_due": 25}'::jsonb, 'F: the manager confirms');
select is((select received_by_name from public.payments where bill_id = pg_temp.id('billM')), 'T76 Manager', 'F: received by the manager');
select is(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billM')) -> 'bill' -> 'received_by_me', 'false'::jsonb,
  'F: received_by_me false for the waiter on the manager''s transfer');

-- No shop_settings row: confirm still works (13.3)
delete from public.shop_settings;
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billN'), '25')), '{"amount_due": 25}'::jsonb,
  'F: without a shop_settings row the confirm still records the transfer');
select is((select status from public.bills where id = pg_temp.id('billN')), 'paid', 'F: ... and the bill is paid');
select pg_temp.set_recipient('mobile', '0000000000');

-- The limits pass on confirm too
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billMAX'), '99999')), '{"amount_due": 99999}'::jsonb, 'F: 99999 is received');
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billONE'), '1')), '{"amount_due": 1}'::jsonb, 'F: 1 is received');

-- Void (manager) then received again by transfer: one live payment
select public.record_payment(pg_temp.id('billV'), 'cash', 100, pg_temp.waiter()::uuid, 25);
select public.void_payment((select id from public.payments where bill_id = pg_temp.id('billV')), 'T76 รับผิดวิธี', pg_temp.manager()::uuid);
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billV'), '25')), '{"amount_due": 25}'::jsonb,
  'F: after the void the bill is received by transfer');
select is((select string_agg(format('%s:%s', method, voided_at is not null), ',' order by id) from public.payments
           where bill_id = pg_temp.id('billV')), 'cash:t,transfer:f', 'F: one voided cash payment, one live transfer');
select is(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billV')) -> 'bill' -> 'received_by_me', 'true'::jsonb,
  'F: received_by_me looks at the live payment only');
select is(pg_temp.pg_do(format('select public.void_payment((select id from public.payments where bill_id = %s and voided_at is null), %L, %L::uuid)',
                               pg_temp.id('billV'), 'T76 กดผิด', pg_temp.manager())),
  'ok', 'F: void_payment voids a transfer too (C11)');
select is((select status from public.bills where id = pg_temp.id('billV')), 'open', 'F: ... and the bill is open again');

-- ===========================================================================
-- G. The total changes after the preview: nothing is written
-- ===========================================================================
-- B: 25, the customer orders one more tea (a round from the customer).
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billB')))) -> 'amount_due', '25'::jsonb, 'G: t76-B preview 25');
select public.place_order(pg_temp.table_id('t76-B'), pg_temp.tea(), null);
select set_config('t76.before_g', pg_temp.counts(), true);
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billB'), '25'), 'ERROR P0001 bill_total_changed',
  'G: the customer ordered more -> confirm with the preview''s 25 is bill_total_changed');
select is(pg_temp.counts(), current_setting('t76.before_g'), 'G: nothing written');
select is((select status from public.bills where id = pg_temp.id('billB')), 'open', 'G: the bill is still open');
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billB')))) -> 'amount_due', '50'::jsonb, 'G: a new preview: 50');
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billB'), '50')), '{"amount_due": 50}'::jsonb, 'G: confirm 50 is received');

-- C: 75, a dish is cancelled after the preview.
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billC')))) -> 'amount_due', '75'::jsonb, 'G: t76-C preview 75');
select public.cancel_order((select o.id from public.orders o where o.bill_id = pg_temp.id('billC') and o.id <> pg_temp.id('C1')),
                           'T76 ลูกค้าไม่เอา', pg_temp.waiter()::uuid);
select set_config('t76.before_g2', pg_temp.counts(), true);
select is(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billC'), '75'), 'ERROR P0001 bill_total_changed',
  'G: a dish was cancelled -> confirm with 75 is bill_total_changed');
select is(pg_temp.counts(), current_setting('t76.before_g2'), 'G: nothing written');
select is((pg_temp.j(pg_temp.preview(pg_temp.waiter(), pg_temp.id('billC')))) -> 'amount_due', '50'::jsonb, 'G: a new preview: 50');
select is(pg_temp.j(pg_temp.confirm(pg_temp.waiter(), pg_temp.id('billC'), '50')), '{"amount_due": 50}'::jsonb, 'G: confirm 50 is received');

-- ===========================================================================
-- H. Not changed
-- ===========================================================================
select is((select count(*)::int from pg_proc where proname in ('record_payment', 'staff_record_payment', 'waiter_get_bill', 'waiter_get_table')
             and pronamespace = 'public'::regnamespace), 4, 'H: record_payment, staff_record_payment, waiter_get_bill, waiter_get_table: one each');
select is(pg_temp.res(pg_temp.waiter(), format('(select to_jsonb(r) - ''payment_id'' from public.staff_record_payment(%s, ''transfer'', null, 0) r)', pg_temp.id('billZ'))),
  '{"amount_due": 0, "change_given": null}', 'H: staff_record_payment still records a 0-baht transfer (known, Q3ก)');

select * from finish();
rollback;
