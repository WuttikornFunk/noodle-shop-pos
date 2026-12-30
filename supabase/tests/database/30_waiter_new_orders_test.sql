-- T6.3 (part 1): the kitchen chips of public.waiter_get_tables() and the new
-- read public.waiter_get_new_orders(). Run with: npm run test:db
-- Design: docs/design/waiter-ui.md section 15.
--
-- Written BEFORE the migration (red first). Covered:
--   1. chips (orders.pending / cooking / done): a round with no active dish is
--      not counted (cancelled dish by dish, a done round, a cooking round,
--      3 rounds with 2 cancelled = pending 1); a round with some dishes
--      cancelled still counts; last_ordered_at unchanged (Q11)
--   2. waiter_get_new_orders: signature, security definer, stable,
--      search_path '', owner postgres, execute for authenticated only
--   3. who: waiter and manager; kitchen, no staff row, inactive and no
--      auth.uid() -> staff_not_allowed; anon -> 42501
--   4. every key of the answer; which orders (open bill, at least one active
--      dish), values, mine, customer_label for takeaway only
--   5. no uuid, staff name, money, payment or cancel data anywhere
--   6. cancelled / paid / bill cancelled -> gone from the answer
--   7. the read writes nothing; no new trigger, column or publication table
begin;
select plan(58);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('63000000-0000-0000-0000-000000000001', 't63-waiter@test.local'),
  ('63000000-0000-0000-0000-000000000002', 't63-manager@test.local'),
  ('63000000-0000-0000-0000-000000000003', 't63-kitchen@test.local'),
  ('63000000-0000-0000-0000-000000000004', 't63-inactive@test.local'),
  ('63000000-0000-0000-0000-000000000005', 't63-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('63000000-0000-0000-0000-000000000001', 'waiter',  'T63 Waiter',   true),
  ('63000000-0000-0000-0000-000000000002', 'manager', 'T63 Manager',  true),
  ('63000000-0000-0000-0000-000000000003', 'kitchen', 'T63 Kitchen',  true),
  ('63000000-0000-0000-0000-000000000004', 'waiter',  'T63 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t63-A', 'dine_in',  631, true),    -- 3 rounds, 2 cancelled
  ('t63-B', 'dine_in',  632, true),    -- one round cancelled dish by dish
  ('t63-C', 'dine_in',  633, true),    -- done and cooking rounds cancelled
  ('t63-D', 'dine_in',  634, true),    -- some dishes cancelled in each round
  ('t63-N', 'dine_in',  635, true),    -- customer, waiter and manager orders
  ('t63-H', 'takeaway', 636, true),    -- takeaway with a customer name
  ('t63-P', 'dine_in',  637, true),    -- will be paid
  ('t63-X', 'dine_in',  638, true);    -- its bill will be cancelled

create temp table t63_ids (k text primary key, v bigint not null) on commit drop;

create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t63_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t63_ids where k = p_key $$;

create function pg_temp.waiter()   returns text language sql as $$ select '63000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '63000000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '63000000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '63000000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '63000000-0000-0000-0000-000000000005' $$;

create function pg_temp.table_id(p_name text) returns bigint
language sql as $$ select id from public.tables where name = p_name $$;

-- ชาไทย, p_n separate lines of p_qty
create function pg_temp.lines_tea(p_n int, p_qty int default 1) returns jsonb
language sql as $$
  select jsonb_agg(jsonb_build_object('item_id', i.id, 'variant_id', v.id,
                                      'options', '[]'::jsonb, 'quantity', p_qty))
  from public.menu_items i
  join public.menu_variants v on v.item_id = i.id and v.name = 'ราคาเดียว',
  generate_series(1, p_n)
  where i.name = 'ชาไทย'
$$;

-- Runs p_sql as authenticated with auth.uid() = p_uid ('' = no uid); the one
-- text value, or 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_uid text, p_sql text) returns text
language plpgsql as $$
declare v_result text; v_state text; v_msg text;
begin
  begin
    perform set_config('request.jwt.claim.sub', p_uid, true);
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

-- A read as p_uid: the answer, or {"error": sqlstate, "reason": message}.
create function pg_temp.read(p_uid text, p_sql text) returns jsonb
language plpgsql as $$
declare v_text text;
begin
  v_text := pg_temp.as_user(p_uid, p_sql);
  if v_text like 'ERROR %' then
    return jsonb_build_object('error', split_part(v_text, ' ', 2),
                              'reason', substr(v_text, length(split_part(v_text, ' ', 2)) + 8));
  end if;
  return v_text::jsonb;
end $$;

-- The kitchen chips of one table's card.
create function pg_temp.chips(p_name text) returns jsonb
language sql as $$
  select e->'bill'->'orders'
  from jsonb_array_elements(
         pg_temp.read(pg_temp.waiter(), 'select public.waiter_get_tables()::text')->'tables') as e
  where e->>'name' = p_name
$$;
create function pg_temp.card(p_name text) returns jsonb
language sql as $$
  select e->'bill'
  from jsonb_array_elements(
         pg_temp.read(pg_temp.waiter(), 'select public.waiter_get_tables()::text')->'tables') as e
  where e->>'name' = p_name
$$;

create function pg_temp.news(p_uid text) returns jsonb
language sql as $$ select pg_temp.read(p_uid, 'select public.waiter_get_new_orders()::text') $$;
-- The fixtures' entries only, in the answer's order.
create function pg_temp.mine_news(p_uid text) returns jsonb
language sql as $$
  select coalesce(jsonb_agg(e order by n), '[]'::jsonb)
  from jsonb_array_elements(pg_temp.news(p_uid)->'orders') with ordinality as x(e, n)
  where e->>'table_name' like 't63-%'
$$;
create function pg_temp.entry(p_uid text, p_order bigint) returns jsonb
language sql as $$
  select e from jsonb_array_elements(pg_temp.news(p_uid)->'orders') as e
  where (e->>'order_id')::bigint = p_order
$$;
-- Is the order in the waiter's answer? null when the read itself failed.
create function pg_temp.listed(p_order bigint) returns boolean
language sql as $$
  select case when d ? 'orders' then
           exists (select 1 from jsonb_array_elements(d->'orders') e
                   where (e->>'order_id')::bigint = p_order) end
  from (select pg_temp.news(pg_temp.waiter()) as d) s
$$;

create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

-- An order on p_table by p_uid; its id.
create function pg_temp.order_by(p_uid text, p_table text, p_lines jsonb) returns bigint
language sql as $$
  select pg_temp.as_user(p_uid,
    format('select order_id::text from public.staff_place_order(%s, %L::jsonb)',
           pg_temp.table_id(p_table), p_lines))::bigint
$$;
create function pg_temp.dish(p_order bigint, p_nth int) returns bigint
language sql as $$
  select id from public.order_items where order_id = p_order order by id offset p_nth - 1 limit 1
$$;
create function pg_temp.cancel_dish(p_dish bigint) returns text
language sql as $$
  select pg_temp.as_user(pg_temp.waiter(),
    format('select ''cancelled'' from public.staff_cancel_order_item(%s, %L)', p_dish, 'T63 เหตุผลลับ'))
$$;
create function pg_temp.cancel_round(p_order bigint) returns text
language sql as $$
  select pg_temp.as_user(pg_temp.waiter(),
    format('select public.staff_cancel_order(%s, %L)::text', p_order, 'T63 เหตุผลลับ'))
$$;
create function pg_temp.open_bill(p_table text) returns bigint
language sql as $$
  select b.id from public.bills b where b.table_id = pg_temp.table_id(p_table) and b.status = 'open'
$$;

create function pg_temp.counts() returns text
language sql as $$
  select format('bills=%s orders=%s items=%s events=%s payments=%s signals=%s',
    (select count(*) from public.bills), (select count(*) from public.orders),
    (select count(*) from public.order_items), (select count(*) from public.status_events),
    (select count(*) from public.payments), (select count(*) from public.kitchen_board_signals))
$$;

-- ===========================================================================
-- 1. The chips of waiter_get_tables
-- ===========================================================================
-- A: three rounds, two of them cancelled.
select pg_temp.save('A1', pg_temp.order_by(pg_temp.waiter(), 't63-A', pg_temp.lines_tea(1)));
select pg_temp.save('A2', pg_temp.order_by(pg_temp.waiter(), 't63-A', pg_temp.lines_tea(1)));
select pg_temp.save('A3', pg_temp.order_by(pg_temp.waiter(), 't63-A', pg_temp.lines_tea(1)));
select is(pg_temp.chips('t63-A'), '{"pending": 3, "cooking": 0, "done": 0}'::jsonb, '1: A before: pending 3');
select pg_temp.cancel_round(pg_temp.id('A1'));
select pg_temp.cancel_round(pg_temp.id('A2'));
select is(pg_temp.chips('t63-A'), '{"pending": 1, "cooking": 0, "done": 0}'::jsonb,
  '1: A: 3 rounds, 2 cancelled -> pending 1');

-- B: one round of three dishes, cancelled one by one.
select pg_temp.save('B1', pg_temp.order_by(pg_temp.waiter(), 't63-B', pg_temp.lines_tea(3)));
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('B1'), 1));
select is(pg_temp.chips('t63-B'), '{"pending": 1, "cooking": 0, "done": 0}'::jsonb,
  '1: B: 1 of 3 dishes cancelled -> still counted');
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('B1'), 2));
select is(pg_temp.chips('t63-B'), '{"pending": 1, "cooking": 0, "done": 0}'::jsonb,
  '1: B: 2 of 3 cancelled -> still counted');
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('B1'), 3));
select is(pg_temp.chips('t63-B'), '{"pending": 0, "cooking": 0, "done": 0}'::jsonb,
  '1: B: the last dish cancelled -> not counted');
select is(jsonb_typeof(pg_temp.card('t63-B')), 'object', '1: B: the open bill keeps its card');
select is(pg_temp.card('t63-B')->'cancelled_dishes', '3'::jsonb, '1: B: cancelled_dishes 3 as before');
select is((pg_temp.card('t63-B')->>'last_ordered_at')::timestamptz,
  (select created_at from public.orders where id = pg_temp.id('B1')),
  '1: B: last_ordered_at still includes the cancelled round (Q11)');

-- C: a done round and a cooking round, both cancelled; one pending stays.
select pg_temp.save('C1', pg_temp.order_by(pg_temp.waiter(), 't63-C', pg_temp.lines_tea(2)));
select pg_temp.save('C2', pg_temp.order_by(pg_temp.waiter(), 't63-C', pg_temp.lines_tea(1)));
select pg_temp.save('C3', pg_temp.order_by(pg_temp.waiter(), 't63-C', pg_temp.lines_tea(1)));
select public.set_kitchen_status(pg_temp.id('C1'), 'done', pg_temp.kitchen()::uuid);
select public.set_kitchen_status(pg_temp.id('C2'), 'cooking', pg_temp.kitchen()::uuid);
select is(pg_temp.chips('t63-C'), '{"pending": 1, "cooking": 1, "done": 1}'::jsonb, '1: C before');
select pg_temp.cancel_round(pg_temp.id('C1'));
select is(pg_temp.chips('t63-C'), '{"pending": 1, "cooking": 1, "done": 0}'::jsonb,
  '1: C: a done round with every dish cancelled -> not counted');
select pg_temp.cancel_round(pg_temp.id('C2'));
select is(pg_temp.chips('t63-C'), '{"pending": 1, "cooking": 0, "done": 0}'::jsonb,
  '1: C: a cooking round with every dish cancelled -> not counted');
select is((select kitchen_status from public.orders where id = pg_temp.id('C1')), 'done',
  '1: C: the cancelled round keeps its kitchen_status');

-- D: some dishes cancelled in a round of every status.
select pg_temp.save('D1', pg_temp.order_by(pg_temp.waiter(), 't63-D', pg_temp.lines_tea(2)));
select pg_temp.save('D2', pg_temp.order_by(pg_temp.waiter(), 't63-D', pg_temp.lines_tea(2)));
select pg_temp.save('D3', pg_temp.order_by(pg_temp.waiter(), 't63-D', pg_temp.lines_tea(2)));
select public.set_kitchen_status(pg_temp.id('D2'), 'cooking', pg_temp.kitchen()::uuid);
select public.set_kitchen_status(pg_temp.id('D3'), 'done', pg_temp.kitchen()::uuid);
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('D1'), 1));
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('D2'), 1));
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('D3'), 1));
select is(pg_temp.chips('t63-D'), '{"pending": 1, "cooking": 1, "done": 1}'::jsonb,
  '1: D: rounds with one of two dishes cancelled still count');

-- ===========================================================================
-- 2. The new function: kind and grants
-- ===========================================================================
select has_function('public', 'waiter_get_new_orders', array[]::text[], '2: waiter_get_new_orders() exists');
select is(
  (select format('%s -> %s secdef=%s volatile=%s config=%s owner=%s',
            pg_get_function_arguments(p.oid), pg_get_function_result(p.oid), p.prosecdef::text,
            p.provolatile, p.proconfig, pg_get_userbyid(p.proowner))
   from pg_proc p where p.oid = to_regprocedure('public.waiter_get_new_orders()')),
  ' -> jsonb secdef=true volatile=s config={"search_path=\"\""} owner=postgres',
  '2: jsonb, security definer, stable, search_path empty, owner postgres');
select is(
  (select format('anon=%s authenticated=%s service_role=%s',
            has_function_privilege('anon', f, 'execute')::text,
            has_function_privilege('authenticated', f, 'execute')::text,
            has_function_privilege('service_role', f, 'execute')::text)
   from to_regprocedure('public.waiter_get_new_orders()') as f where f is not null),
  'anon=false authenticated=true service_role=false', '2: execute for authenticated only');
select is(
  (select count(*) filter (where a.grantee = 0)::text || ' ' || (count(*) > 0)::text
   from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_get_new_orders()')),
  '0 true', '2: an explicit ACL without PUBLIC');

-- ===========================================================================
-- 3. Who may read
-- ===========================================================================
-- N: the customer (QR), the waiter and the manager each order once.
select set_config('t63.token', (select token from public.table_tokens where table_id = pg_temp.table_id('t63-N')), true);
select set_config('t63.lines', pg_temp.lines_tea(1, 2)::text, true);
set local role anon;
select public.customer_place_order(current_setting('t63.token'), current_setting('t63.lines')::jsonb,
                                   '63000000-0000-0000-0000-0000000000a1');
reset role;
select pg_temp.save('N1', (select max(o.id) from public.orders o where o.bill_id = pg_temp.open_bill('t63-N')));
select pg_temp.save('N2', pg_temp.order_by(pg_temp.waiter(), 't63-N', pg_temp.lines_tea(3)));
select pg_temp.save('N3', pg_temp.order_by(pg_temp.manager(), 't63-N', pg_temp.lines_tea(1)));
select pg_temp.cancel_dish(pg_temp.dish(pg_temp.id('N2'), 1));
select public.set_kitchen_status(pg_temp.id('N3'), 'done', pg_temp.kitchen()::uuid);
-- H: takeaway with a name. N: a name saved on a dine-in bill must not show.
select pg_temp.save('H1', pg_temp.order_by(pg_temp.waiter(), 't63-H', pg_temp.lines_tea(1)));
update public.bills set customer_label = 'T63 คุณเอ' where id = pg_temp.open_bill('t63-H');
update public.bills set customer_label = 'T63 ชื่อโต๊ะนั่ง' where id = pg_temp.open_bill('t63-N');
select pg_temp.save('P1', pg_temp.order_by(pg_temp.waiter(), 't63-P', pg_temp.lines_tea(1)));
select pg_temp.save('X1', pg_temp.order_by(pg_temp.waiter(), 't63-X', pg_temp.lines_tea(1)));

select is(jsonb_typeof(pg_temp.news(pg_temp.waiter())->'orders'), 'array', '3: the waiter reads');
select is(jsonb_typeof(pg_temp.news(pg_temp.manager())->'orders'), 'array', '3: the manager reads');
select is(pg_temp.news(pg_temp.kitchen()), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '3: kitchen -> staff_not_allowed');
select is(pg_temp.news(pg_temp.nostaff()), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '3: no staff row -> staff_not_allowed');
select is(pg_temp.news(pg_temp.inactive()), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '3: inactive waiter -> staff_not_allowed');
select is(pg_temp.news(''), '{"error": "P0001", "reason": "staff_not_allowed"}'::jsonb,
  '3: no auth.uid() -> staff_not_allowed');
select throws_ok($$set local role anon; select public.waiter_get_new_orders()$$, '42501', null,
  '3: anon -> 42501 (no execute)');
reset role;

-- ===========================================================================
-- 4. The answer
-- ===========================================================================
create temp table t63_w on commit drop as select pg_temp.news(pg_temp.waiter()) as j;

select is(array(select jsonb_object_keys(j) order by 1), array['orders', 'server_now'],
  '4: top level has orders and server_now') from t63_w;
select is(abs(extract(epoch from (j->>'server_now')::timestamptz - now())) < 1, true,
  '4: server_now is now()') from t63_w;
select is(pg_temp.all_keys((select j from t63_w)),
  array['active_dishes', 'customer_label', 'mine', 'order_id', 'ordered_at', 'orders', 'server_now',
        'source', 'table_id', 'table_kind', 'table_name'],
  '4: every key in the whole document is an allowed one');
select is(
  (select count(*)::int from jsonb_array_elements(j->'orders') e
   where array(select jsonb_object_keys(e) order by 1)
         <> array['active_dishes', 'customer_label', 'mine', 'order_id', 'ordered_at', 'source',
                  'table_id', 'table_kind', 'table_name']),
  0, '4: every order has exactly the 9 keys') from t63_w;
select is(
  array(select (e->>'order_id')::bigint from jsonb_array_elements(pg_temp.mine_news(pg_temp.waiter())) e),
  array(select o.id from public.orders o
        join public.bills b on b.id = o.bill_id
        join public.tables t on t.id = b.table_id
        where t.name like 't63-%' and b.status = 'open'
          and exists (select 1 from public.order_items i where i.order_id = o.id and i.status = 'active')
        order by o.created_at, o.id),
  '4: open bills, rounds with an active dish, oldest first');
select is(jsonb_array_length(pg_temp.mine_news(pg_temp.waiter())), 11,
  '4: 11 of the fixtures'' rounds (A3, C3, D1-D3, N1-N3, H1, P1, X1)');
select is(pg_temp.listed(pg_temp.id('A1')), false, '4: a cancelled round (A1) is not listed');
select is(pg_temp.listed(pg_temp.id('B1')), false, '4: cancelled dish by dish (B1) is not listed');
select is(pg_temp.listed(pg_temp.id('C1')), false, '4: a cancelled done round (C1) is not listed');
select is(pg_temp.listed(pg_temp.id('N3')), true, '4: a done round with active dishes is listed');

select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('N1')),
  jsonb_build_object('order_id', pg_temp.id('N1'), 'table_id', pg_temp.table_id('t63-N'),
    'table_name', 't63-N', 'table_kind', 'dine_in', 'customer_label', null,
    'source', 'customer', 'mine', false, 'active_dishes', 2,
    'ordered_at', (select created_at from public.orders where id = pg_temp.id('N1'))),
  '4: the customer''s order: mine false (not null), 2 dishes, no name on a dine-in bill');
select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('N2'))->'mine', 'true'::jsonb, '4: the waiter''s own order: mine true');
select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('N2'))->>'source', 'staff', '4: source staff');
select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('N2'))->'active_dishes', '2'::jsonb,
  '4: active_dishes counts the active ones only (3 - 1)');
select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('N3'))->'mine', 'false'::jsonb,
  '4: the manager''s order is not the waiter''s');
select is(pg_temp.entry(pg_temp.manager(), pg_temp.id('N3'))->'mine', 'true'::jsonb, '4: it is the manager''s');
select is(pg_temp.entry(pg_temp.manager(), pg_temp.id('N2'))->'mine', 'false'::jsonb,
  '4: the waiter''s order is not the manager''s');
select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('H1'))->>'table_kind', 'takeaway', '4: takeaway kind');
select is(pg_temp.entry(pg_temp.waiter(), pg_temp.id('H1'))->>'customer_label', 'T63 คุณเอ',
  '4: the takeaway customer''s name');
update public.tables set is_active = false where name = 't63-H';
select is(pg_temp.listed(pg_temp.id('H1')), true, '4: a switched-off table with an open bill is still listed');

-- ===========================================================================
-- 5. Nothing else in it
-- ===========================================================================
select is(
  (select count(*)::int from t63_w, jsonb_path_query(j, 'strict $.**') v
   where jsonb_typeof(v) = 'string'
     and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'),
  0, '5: no uuid anywhere');
select is((select j ? 'orders' and j::text !~ 'T63 (Waiter|Manager|Kitchen)' from t63_w), true, '5: no staff name');
select is((select j ? 'orders' and j::text !~ 'เหตุผลลับ' from t63_w), true, '5: no cancel reason');
select is((select j ? 'orders' and j::text !~ 'ชื่อโต๊ะนั่ง' from t63_w), true, '5: no name of a dine-in bill');
select is(
  (select count(*)::int from unnest(pg_temp.all_keys((select j from t63_w))) k
   where k ~* '(total|price|amount|cash|change|pay|method|cancel|reason|created_by|received|token|bill)'),
  0, '5: no money, payment, cancel, staff or token key');

-- ===========================================================================
-- 6. Gone from the answer
-- ===========================================================================
select is(pg_temp.listed(pg_temp.id('N2')), true, '6: N2 listed before');
select pg_temp.cancel_round(pg_temp.id('N2'));
select is(pg_temp.listed(pg_temp.id('N2')), false, '6: the whole round cancelled -> gone');
select pg_temp.as_user(pg_temp.waiter(),
  format('select amount_due::text from public.staff_record_payment(%s, %L, 100, 25)', pg_temp.open_bill('t63-P'), 'cash'));
select is((select b.status from public.bills b join public.orders o on o.bill_id = b.id where o.id = pg_temp.id('P1')),
  'paid', '6: P is paid');
select is(pg_temp.listed(pg_temp.id('P1')), false, '6: paid bill -> gone');
select public.cancel_bill(pg_temp.open_bill('t63-X'), 'T63 เหตุผลลับ', pg_temp.manager()::uuid);
select is(pg_temp.listed(pg_temp.id('X1')), false, '6: cancelled bill -> gone');

-- ===========================================================================
-- 7. Read only; the schema around it unchanged
-- ===========================================================================
create temp table t63_before on commit drop as select pg_temp.counts() as c;
select pg_temp.news(pg_temp.waiter());
select pg_temp.news(pg_temp.manager());
select pg_temp.news(pg_temp.kitchen());
select is(pg_temp.counts(), (select c from t63_before), '7: the reads write nothing');
select is(
  (select array_agg(tablename::text order by tablename) from pg_publication_tables where pubname = 'supabase_realtime'),
  array['kitchen_board_signals'], '7: Realtime publishes kitchen_board_signals only');
select is(
  (select string_agg(c.relname || '.' || t.tgname, ' ' order by c.relname, t.tgname)
   from pg_trigger t join pg_class c on c.oid = t.tgrelid
   where not t.tgisinternal and c.relnamespace = 'public'::regnamespace
     and c.relname in ('bills', 'orders', 'order_items')),
  'bills.bills_guard bills.bills_reject_delete bills.bills_reject_truncate bills.bills_status_signal order_items.order_items_guard order_items.order_items_kitchen_signal_insert order_items.order_items_kitchen_signal_update order_items.order_items_reject_delete order_items.order_items_reject_truncate orders.orders_guard orders.orders_kitchen_signal_insert orders.orders_kitchen_signal_update orders.orders_reject_delete orders.orders_reject_truncate', '7: no new trigger on bills / orders / order_items');
select is(
  (select string_agg(table_name || '.' || column_name, ' ' order by table_name, ordinal_position)
   from information_schema.columns
   where table_schema = 'public' and table_name in ('bills', 'orders', 'order_items')),
  'bills.id bills.table_id bills.status bills.opened_at bills.closed_at bills.customer_label order_items.id order_items.order_id order_items.menu_item_id order_items.variant_id order_items.item_name order_items.variant_name order_items.quantity order_items.dining order_items.note order_items.status order_items.cancel_reason order_items.cancelled_by order_items.cancelled_by_name order_items.cancelled_at order_items.cancelled_after_cooking orders.id orders.bill_id orders.source orders.created_by orders.created_by_name orders.kitchen_status orders.created_at', '7: no new column on bills / orders / order_items');

select * from finish();
rollback;
