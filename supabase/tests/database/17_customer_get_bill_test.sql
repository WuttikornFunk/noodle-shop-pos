-- T5.6: public.customer_get_bill(p_token): the customer sees the open bill
-- of their own table, read only. Run with: npm run test:db
--
-- Written BEFORE the function (red first). Covered:
--   1. grants and kind of function (anon + authenticated only, security
--      definer, stable, search_path '')
--   2. errors: invalid_token_format, invalid_token (unknown, inactive table,
--      takeaway table)
--   3. no open bill -> {"bill": null}
--   4. two rounds (customer, then waiter): the shape, rounds in order of
--      ordering, options / note / dining as copied, line_total from the
--      price copies, total = bill_total, numbers as numbers (SPEC 6)
--   5. a cancelled dish: cancelled true, line_total still there, total lower
--   6. no forbidden key anywhere in the answer (recursive), no staff name,
--      no cancel reason in the text
--   7. paid bill -> bill null; a new order -> only the new bill
--   8. table A's token never shows table B's bill
--   9. the function changes nothing (row counts, rule 6ง)
--
-- Money values are literals from SPEC.md 6 (never computed here):
--   ข้าวไก่ตุ๋น พิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว = 65 + 60 + 10 = 135 (SPEC 6.3)
--   ชาไทย = 25 (x2 = 50)
--   round 1 = 135 + 50 = 185; round 2 = 25; bill = 210; after the cancel 185
begin;
select plan(84);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('56666666-0000-0000-0000-000000000001', 't56-waiter@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('56666666-0000-0000-0000-000000000001', 'waiter', 'T56 Waiter', true);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t56-A', 'dine_in', 961, true),    -- the table under test
  ('t56-B', 'dine_in', 962, true),    -- another table with its own bill
  ('t56-C', 'dine_in', 963, true),    -- never ordered
  ('t56-I', 'dine_in', 964, false),   -- inactive
  ('t56-T', 'takeaway', 965, true);   -- not dine-in
-- A takeaway slot normally has no token; give it one to prove the kind check.
insert into public.table_tokens (table_id, token)
select id, 'abcdef0123456789abcdef0123456789' from public.tables where name = 't56-T';

create temp table t56_ids (k text primary key, v bigint not null) on commit drop;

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
  from public.menu_variants v2 join public.menu_items i on i.id = v2.item_id
  where i.name = p_item and v2.name = p_variant;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: variant % / % not found exactly once', p_item, p_variant;
end $$;

create function pg_temp.opt(p_group text, p_option text, p_quantity int) returns jsonb
language plpgsql as $$
declare v bigint;
begin
  select o.id into strict v
  from public.options o join public.option_groups g on g.id = o.group_id
  where g.name = p_group and o.name = p_option;
  return jsonb_build_object('option_id', v, 'quantity', p_quantity);
exception when no_data_found or too_many_rows then
  raise exception 'test data: option % / % not found exactly once', p_group, p_option;
end $$;

create function pg_temp.table_id(p_name text) returns bigint
language sql as $$ select id from public.tables where name = p_name $$;

create function pg_temp.token(p_table text) returns text
language sql as $$
  select k.token from public.table_tokens k where k.table_id = pg_temp.table_id(p_table)
$$;

-- Round 1 (customer): 135 + 50 = 185
create function pg_temp.lines_r1() returns jsonb
language sql as $$
  select jsonb_build_array(
    jsonb_build_object('item_id', pg_temp.item_id('ข้าวไก่ตุ๋น'),
      'variant_id', pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'),
      'options', jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', 1)),
      'quantity', 1, 'dining', 'takeaway', 'note', 'ไม่ใส่ผัก'),
    jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
      'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
      'options', '[]'::jsonb, 'quantity', 2))
$$;

-- Round 2 (waiter): ชาไทย x1 = 25
create function pg_temp.lines_tea() returns jsonb
language sql as $$
  select jsonb_build_array(jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
    'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'), 'options', '[]'::jsonb, 'quantity', 1))
$$;

create function pg_temp.place(p_table text, p_lines jsonb, p_request_id uuid) returns jsonb
language plpgsql as $$
declare v jsonb; v_token text := pg_temp.token(p_table);
begin
  set local role anon;
  v := public.customer_place_order(v_token, p_lines, p_request_id);
  reset role;
  return v;
end $$;

create function pg_temp.as_waiter(p_sql text) returns text
language plpgsql as $$
declare v_result text; v_state text; v_msg text;
begin
  begin
    perform set_config('request.jwt.claim.sub', '56666666-0000-0000-0000-000000000001', true);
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
language sql as $$ select pg_temp.get(pg_temp.token(p_table)) $$;

-- Every key of every object anywhere in the document, as a sorted array.
create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t56_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t56_ids where k = p_key $$;

create function pg_temp.counts() returns text
language sql as $$
  select format('bills=%s orders=%s items=%s opts=%s prices=%s events=%s payments=%s requests=%s',
    (select count(*) from public.bills), (select count(*) from public.orders),
    (select count(*) from public.order_items), (select count(*) from public.order_item_options),
    (select count(*) from public.order_item_prices), (select count(*) from public.status_events),
    (select count(*) from public.payments), (select count(*) from public.customer_order_requests))
$$;

-- ===========================================================================
-- 1. Grants and kind of function
-- ===========================================================================
select has_function('public', 'customer_get_bill', array['text'], '1: customer_get_bill(text) exists');
select is(has_function_privilege('anon', 'public.customer_get_bill(text)', 'execute'), true, '1: anon can execute');
select is(has_function_privilege('authenticated', 'public.customer_get_bill(text)', 'execute'), true, '1: authenticated can execute');
select is(has_function_privilege('service_role', 'public.customer_get_bill(text)', 'execute'), false, '1: service_role cannot execute');
select is(
  (select count(*)::int from information_schema.routine_privileges
   where specific_schema = 'public' and routine_name = 'customer_get_bill' and grantee = 'PUBLIC'),
  0, '1: PUBLIC has no execute');
select is(
  (select p.prosecdef from pg_proc p where p.oid = 'public.customer_get_bill(text)'::regprocedure),
  true, '1: security definer');
select is(
  (select p.provolatile from pg_proc p where p.oid = 'public.customer_get_bill(text)'::regprocedure),
  's', '1: stable');
select is(
  (select p.proconfig = array['search_path=""'] from pg_proc p where p.oid = 'public.customer_get_bill(text)'::regprocedure),
  true, '1: search_path is empty');
select is(
  (select pg_get_userbyid(p.proowner) from pg_proc p where p.oid = 'public.customer_get_bill(text)'::regprocedure),
  'postgres', '1: owner postgres');
select throws_ok(
  $$set local role service_role; select public.customer_get_bill('abcdef0123456789abcdef0123456789')$$,
  '42501', null, '1: service_role is refused (42501)');
reset role;

-- ===========================================================================
-- 2. Token errors (the same as the menu page: resolve_table_token)
-- ===========================================================================
select is(pg_temp.get(null)->>'reason', 'invalid_token_format', '2: null token -> invalid_token_format');
select is(pg_temp.get('')->>'reason', 'invalid_token_format', '2: empty token -> invalid_token_format');
select is(pg_temp.get(repeat('a', 65))->>'reason', 'invalid_token_format', '2: 65 characters -> invalid_token_format');
select is(pg_temp.get(null)->>'error', '22023', '2: ... sqlstate 22023');
select is(pg_temp.get('00000000000000000000000000000000')->>'reason', 'invalid_token', '2: unknown token -> invalid_token');
select is(pg_temp.get('00000000000000000000000000000000')->>'error', 'P0001', '2: ... sqlstate P0001');
select is(pg_temp.get_t('t56-I')->>'reason', 'invalid_token', '2: inactive table -> invalid_token');
select is(pg_temp.get_t('t56-T')->>'reason', 'invalid_token', '2: takeaway table -> invalid_token');
select is(
  (select count(*)::int from jsonb_object_keys(pg_temp.get('00000000000000000000000000000000')) k where k not in ('error', 'reason')),
  0, '2: a refusal carries no other detail');

-- ===========================================================================
-- 3. No open bill -> {"bill": null}
-- ===========================================================================
select is(pg_temp.get_t('t56-C'), '{"bill": null, "receipt": null}'::jsonb, '3: a table that never ordered -> {"bill": null, "receipt": null}');
select is(pg_temp.get_t('t56-A'), '{"bill": null, "receipt": null}'::jsonb, '3: table A before any order -> {"bill": null, "receipt": null}');

-- ===========================================================================
-- 4. Two rounds: customer, then waiter
-- ===========================================================================
select is((pg_temp.place('t56-A', pg_temp.lines_r1(), '56000000-0000-0000-0000-0000000000a1')->>'order_total')::int,
  185, '4: round 1 (customer) placed, order total 185 (135 + 50)');
select pg_temp.save('billA', (select b.id from public.bills b where b.table_id = pg_temp.table_id('t56-A') and b.status = 'open'));
select pg_temp.save('A1', (select o.id from public.orders o where o.bill_id = pg_temp.id('billA')));

select is(
  pg_temp.as_waiter(format('select order_id::text from public.staff_place_order(%s, %L::jsonb)',
                           pg_temp.table_id('t56-A'), pg_temp.lines_tea())) ~ '^[0-9]+$',
  true, '4: round 2 (waiter) placed');
select pg_temp.save('A2', (select max(o.id) from public.orders o where o.bill_id = pg_temp.id('billA')));
select pg_temp.save('A2tea', (select i.id from public.order_items i where i.order_id = pg_temp.id('A2')));

-- Another table with its own bill (used in 8).
select pg_temp.place('t56-B', pg_temp.lines_tea(), '56000000-0000-0000-0000-0000000000b1');

create temp table t56_r on commit drop as select pg_temp.get_t('t56-A') as j;

select is(jsonb_typeof(j->'bill'), 'object', '4: bill is an object') from t56_r;
select is(jsonb_typeof(j->'bill'->'opened_at'), 'string', '4: opened_at is a string') from t56_r;
select is(jsonb_typeof(j->'bill'->'rounds'), 'array', '4: rounds is an array') from t56_r;
select is(jsonb_array_length(j->'bill'->'rounds'), 2, '4: two rounds') from t56_r;
select is(array(select jsonb_object_keys(j) order by 1), array['bill','receipt'], '4: top level has "bill" and "receipt"') from t56_r;
select is(array(select jsonb_object_keys(j->'bill') order by 1), array['opened_at','rounds','total'],
  '4: bill has opened_at, rounds, total') from t56_r;
select is(array(select jsonb_object_keys(j->'bill'->'rounds'->0) order by 1), array['items','ordered_at','round'],
  '4: a round has round, ordered_at, items') from t56_r;
select is(array(select jsonb_object_keys(j->'bill'->'rounds'->0->'items'->0) order by 1),
  array['cancelled','dining','item_name','line_total','note','options','quantity','variant_name'],
  '4: an item has exactly the 8 allowed keys') from t56_r;

select is(j->'bill'->'rounds'->0->'round', '1'::jsonb, '4: first round is number 1') from t56_r;
select is(j->'bill'->'rounds'->1->'round', '2'::jsonb, '4: second round is number 2 (the waiter''s order counts)') from t56_r;
select is(jsonb_typeof(j->'bill'->'rounds'->0->'ordered_at'), 'string', '4: ordered_at is a string') from t56_r;
select is(jsonb_array_length(j->'bill'->'rounds'->0->'items'), 2, '4: round 1 has 2 dishes') from t56_r;
select is(jsonb_array_length(j->'bill'->'rounds'->1->'items'), 1, '4: round 2 has 1 dish') from t56_r;

select is(j->'bill'->'rounds'->0->'items'->0->>'item_name', 'ข้าวไก่ตุ๋น', '4: dish 1 name') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->0->>'variant_name', 'พิเศษ', '4: dish 1 variant') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->0->'options', '["ไก่ตุ๋นเพิ่ม × 2", "ไข่ดาว"]'::jsonb,
  '4: dish 1 options (quantity shown only when more than 1, as the cart does)') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->0->>'note', 'ไม่ใส่ผัก', '4: dish 1 note') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->0->>'dining', 'takeaway', '4: dish 1 dining') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->0->'quantity', '1'::jsonb, '4: dish 1 quantity 1') from t56_r;
-- SPEC 6.3: 65 + 30 x 2 + 10 = 135
select is(j->'bill'->'rounds'->0->'items'->0->'line_total', '135'::jsonb, '4: dish 1 line_total 135 (a number)') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->0->'cancelled', 'false'::jsonb, '4: dish 1 not cancelled') from t56_r;

select is(j->'bill'->'rounds'->0->'items'->1->>'item_name', 'ชาไทย', '4: dish 2 name') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->1->>'variant_name', 'ราคาเดียว', '4: dish 2 variant (the screen hides it)') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->1->'options', '[]'::jsonb, '4: dish 2 no options: empty array') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->1->'note', 'null'::jsonb, '4: dish 2 note is JSON null') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->1->>'dining', 'dine_in', '4: dish 2 dining (default)') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->1->'quantity', '2'::jsonb, '4: dish 2 quantity 2') from t56_r;
select is(j->'bill'->'rounds'->0->'items'->1->'line_total', '50'::jsonb, '4: dish 2 line_total 50 (25 x 2)') from t56_r;
select is(j->'bill'->'rounds'->1->'items'->0->>'item_name', 'ชาไทย', '4: round 2 dish name') from t56_r;
select is(j->'bill'->'rounds'->1->'items'->0->'line_total', '25'::jsonb, '4: round 2 dish line_total 25') from t56_r;

select is(j->'bill'->'total', '210'::jsonb, '4: total 210 (185 + 25), a number') from t56_r;
select is((j->'bill'->>'total')::int, public.bill_total(pg_temp.id('billA')), '4: total = bill_total') from t56_r;
select is((j->'bill'->>'opened_at')::timestamptz,
  (select b.opened_at from public.bills b where b.id = pg_temp.id('billA')), '4: opened_at is the bill''s') from t56_r;
select is((j->'bill'->'rounds'->0->>'ordered_at')::timestamptz,
  (select o.created_at from public.orders o where o.id = pg_temp.id('A1')), '4: round 1 ordered_at is the order''s created_at') from t56_r;

-- Also as a signed-in phone (authenticated), same answer.
select is(
  (pg_temp.as_waiter(format('select public.customer_get_bill(%L)::text', pg_temp.token('t56-A'))))::jsonb,
  (select j from t56_r), '4: the same answer for an authenticated caller');

-- ===========================================================================
-- 5. Cancel the waiter's tea (staff function)
-- ===========================================================================
select is(
  pg_temp.as_waiter(format('select ''ok'' from public.staff_cancel_order_item(%s, %L)',
                           pg_temp.id('A2tea'), 'ลูกค้าเปลี่ยนใจ')),
  'ok', '5: the waiter cancels the round 2 tea');

create temp table t56_c on commit drop as select pg_temp.get_t('t56-A') as j;

select is(j->'bill'->'rounds'->1->'items'->0->'cancelled', 'true'::jsonb, '5: the dish shows cancelled = true') from t56_c;
select is(j->'bill'->'rounds'->1->'items'->0->'line_total', '25'::jsonb, '5: its line_total is still there (25)') from t56_c;
select is(jsonb_array_length(j->'bill'->'rounds'), 2, '5: the round is still listed') from t56_c;
select is(j->'bill'->'rounds'->0->'items'->0->'cancelled', 'false'::jsonb, '5: other dishes not cancelled') from t56_c;
select is(j->'bill'->'total', '185'::jsonb, '5: total 185 (the cancelled 25 does not count)') from t56_c;
select is((j->'bill'->>'total')::int, public.bill_total(pg_temp.id('billA')), '5: total = bill_total after the cancel') from t56_c;

-- ===========================================================================
-- 6. No forbidden key anywhere; no staff data in the text
-- ===========================================================================
select is(pg_temp.all_keys((select j from t56_c)),
  array['bill','cancelled','dining','item_name','items','line_total','note','opened_at','options',
        'ordered_at','quantity','receipt','round','rounds','total','variant_name'],
  '6: every key in the whole document is one of the 16 allowed keys');
select is(
  (select count(*)::int from unnest(pg_temp.all_keys((select j from t56_c))) k
   where k in ('id','bill_id','order_id','order_item_id','table_id','request_id','item_id','variant_id','option_id',
               'created_by','created_by_name','cancelled_by','cancelled_by_name','cancel_reason',
               'cancelled_after_cooking','cancelled_at','source','kitchen_status','customer_label',
               'method','amount_due','cash_received','change_given','received_by','status','payments','unit_price','price_detail')),
  0, '6: none of the forbidden keys is present (recursive check)');
select is((select j::text from t56_c) like '%T56 Waiter%', false, '6: the waiter''s name is not in the answer');
select is((select j::text from t56_c) like '%ลูกค้าเปลี่ยนใจ%', false, '6: the cancel reason is not in the answer');
select is((select j::text from t56_c) like '%' || pg_temp.token('t56-A') || '%', false, '6: the token is not echoed');
select is(
  (select count(*)::int from jsonb_path_query((select j from t56_c), 'strict $.**') v
   where jsonb_typeof(v) = 'number'
     and v::text !~ '^[0-9]+$'),
  0, '6: every number is a non-negative integer');

-- ===========================================================================
-- 8. Table isolation
-- ===========================================================================
select is(pg_temp.get_t('t56-B')->'bill'->'total', '25'::jsonb, '8: table B''s token sees only its own bill (25)');
select is(jsonb_array_length(pg_temp.get_t('t56-B')->'bill'->'rounds'), 1, '8: table B has 1 round');
select is(pg_temp.get_t('t56-B')->'bill'->'rounds'->0->'items'->0->'cancelled', 'false'::jsonb, '8: ... and B''s dish is not cancelled');
select is(pg_temp.get_t('t56-A')->'bill'->'total', '185'::jsonb, '8: table A''s answer is not changed by table B''s bill');

-- ===========================================================================
-- 9. The function changes nothing
-- ===========================================================================
create temp table t56_before on commit drop as select pg_temp.counts() as c;
select pg_temp.get_t('t56-A');
select pg_temp.get_t('t56-C');
select pg_temp.get('00000000000000000000000000000000');
select is(pg_temp.counts(), (select c from t56_before), '9: three calls changed no row count');
select is(
  (select count(*)::int from public.order_items i
   where i.order_id = pg_temp.id('A2') and i.status = 'cancelled'), 1, '9: the cancelled dish is still cancelled, not touched');

-- ===========================================================================
-- 7. Paid bill -> null; a new order -> only the new bill
-- ===========================================================================
select is(
  pg_temp.as_waiter(format('select amount_due::text from public.staff_record_payment(%s, %L, 200, 185)',
                           pg_temp.id('billA'), 'cash')),
  '185', '7: the waiter takes the payment (cash 200, bill 185)');
select is(pg_temp.get_t('t56-A')->'bill', 'null'::jsonb, '7: after payment -> bill is null');

update public.customer_order_requests set created_at = created_at - interval '11 seconds'
  where table_id = pg_temp.table_id('t56-A');
select is((pg_temp.place('t56-A', pg_temp.lines_tea(), '56000000-0000-0000-0000-0000000000a9')->>'order_total')::int,
  25, '7: the customer orders again (a new bill)');

create temp table t56_n on commit drop as select pg_temp.get_t('t56-A') as j;
select is(jsonb_array_length(j->'bill'->'rounds'), 1, '7: only one round (the new bill)') from t56_n;
select is(j->'bill'->'rounds'->0->'round', '1'::jsonb, '7: it is round 1 again') from t56_n;
select is(j->'bill'->'total', '25'::jsonb, '7: total 25 (the paid bill is not mixed in)') from t56_n;
select is((j->'bill'->>'opened_at')::timestamptz,
  (select b.opened_at from public.bills b where b.table_id = pg_temp.table_id('t56-A') and b.status = 'open'),
  '7: opened_at is the new bill''s') from t56_n;

select * from finish();
rollback;
