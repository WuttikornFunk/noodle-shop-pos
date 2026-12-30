-- T9.2 part B2 (Q4 ก): who can call each user-callable function, with REAL
-- roles and REAL rows (fixtures below, rolled back at the end).
-- Run with: npm run test:db
--
-- Roles in the matrix (the database knows these; nothing else):
--   anon       not logged in. The customer is anon: the QR token is an
--              argument, there is no customer account (T4.3 design A).
--   kitchen / waiter / manager   a logged in active staff row
--   nostaff    logged in (authenticated) but no staff row
--   inactive   a staff row with active = false
--   "owner" is NOT a database role: staff_role has kitchen, waiter, manager
--   only (checked in the catalog), so the owner acts as manager.
--
-- Each cell is one outcome of really calling the function as that role:
--   G  denied by the grant (42501 "permission denied for function")
--   S  denied by the function itself (staff_not_allowed)
--   R  reached: the call ran, success or any other error (not found,
--      invalid argument, ...), so the permission check let it through
--   X  anything else: a 42501 that is not the function grant, which means a
--      table privilege failed INSIDE a function, an unexpected hole
-- The expected string lists the six roles in this order:
--   anon, kitchen, waiter, manager, nostaff, inactive
--
-- Expected by group (from the T4.3 design and the role check each function
-- has in its body):
--   customer functions (token, no login)   RRRRRR
--   my_role()                              GRRRRR   (logged in only)
--   waiter functions (staff_*, waiter_*)   GSRRSS   waiter, manager
--   kitchen functions (kitchen_*)          GRSRSS   kitchen, manager
--   manager functions (manager_*)          GSSRSS   manager only
--
-- Covered besides the matrix:
--   * every function that anon or authenticated can execute has a row here
--     (a new open function fails until someone decides who may call it)
--   * the customer functions really work for anon with a real table token
--
-- Written as a test, not as a fix: a red cell is a hole to report, never a
-- privilege to change here.
begin;
select plan(11);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('92000000-0000-0000-0000-000000000001', 't92-kitchen@test.local'),
  ('92000000-0000-0000-0000-000000000002', 't92-waiter@test.local'),
  ('92000000-0000-0000-0000-000000000003', 't92-manager@test.local'),
  ('92000000-0000-0000-0000-000000000004', 't92-nostaff@test.local'),
  ('92000000-0000-0000-0000-000000000005', 't92-inactive@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('92000000-0000-0000-0000-000000000001', 'kitchen', 'T92 Kitchen',  true),
  ('92000000-0000-0000-0000-000000000002', 'waiter',  'T92 Waiter',   true),
  ('92000000-0000-0000-0000-000000000003', 'manager', 'T92 Manager',  true),
  ('92000000-0000-0000-0000-000000000005', 'waiter',  'T92 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t92-A', 'dine_in', 990, true),
  ('t92-B', 'dine_in', 991, true);

-- One 25 baht dish from the seeded menu (SPEC 6: ชาไทย = 25)
create temp table m_ids (k text primary key, v text not null) on commit drop;
insert into m_ids
select 'item', id::text from public.menu_items where name = 'ชาไทย';
insert into m_ids
select 'variant', v.id::text from public.menu_variants v join public.menu_items i on i.id = v.item_id
where i.name = 'ชาไทย' and v.name = 'ราคาเดียว';
insert into m_ids select 'tbl',  id::text from public.tables where name = 't92-A';
insert into m_ids select 'tblB', id::text from public.tables where name = 't92-B';
insert into m_ids select 'tok',  k.token   from public.table_tokens k join public.tables t on t.id = k.table_id where t.name = 't92-A';
insert into m_ids select 'lines',
  jsonb_build_array(jsonb_build_object('item_id', (select v::bigint from m_ids where k = 'item'),
    'variant_id', (select v::bigint from m_ids where k = 'variant'), 'options', '[]'::jsonb, 'quantity', 1))::text;
insert into m_ids select 'line',
  jsonb_build_object('item_id', (select v::bigint from m_ids where k = 'item'),
    'variant_id', (select v::bigint from m_ids where k = 'variant'), 'options', '[]'::jsonb, 'quantity', 1)::text;

-- Table A: an open bill with one round (waiter's order). Table B: a bill paid in cash.
insert into m_ids
select 'bill', bill_id::text from public.place_order(
  (select v::bigint from m_ids where k = 'tbl'), (select v::jsonb from m_ids where k = 'lines'),
  '92000000-0000-0000-0000-000000000002'::uuid);
insert into m_ids
select 'ord', id::text from public.orders where bill_id = (select v::bigint from m_ids where k = 'bill');
insert into m_ids
select 'oitem', min(i.id)::text from public.order_items i where i.order_id = (select v::bigint from m_ids where k = 'ord');
insert into m_ids
select 'billB', bill_id::text from public.place_order(
  (select v::bigint from m_ids where k = 'tblB'), (select v::jsonb from m_ids where k = 'lines'),
  '92000000-0000-0000-0000-000000000002'::uuid);
insert into m_ids
select 'pay', payment_id::text from public.record_payment(
  (select v::bigint from m_ids where k = 'billB'), 'cash', 25, '92000000-0000-0000-0000-000000000002'::uuid, 25);

select isnt((select count(*) from m_ids where k in ('bill', 'ord', 'oitem', 'billB', 'pay', 'tok')), 0::bigint,
  '0 fixtures exist: tokens, bills, an order, a dish and a payment, made with the real functions');

-- ---------------------------------------------------------------------------
-- The calls: one per function that anon or authenticated can execute
-- ---------------------------------------------------------------------------
create temp table m_calls (fn text primary key, sql text not null, expect text not null, ord serial) on commit drop;
insert into m_calls (fn, sql, expect) values
  -- customer functions: first, so the real-data checks below see fresh rows
  ('resolve_table_token',     $$select public.resolve_table_token('{tok}')$$, 'RRRRRR'),
  ('customer_get_bill',       $$select public.customer_get_bill('{tok}')$$, 'RRRRRR'),
  ('customer_get_receipt',    $$select public.customer_get_receipt('{tok}')$$, 'RRRRRR'),
  ('price_cart',              $$select public.price_cart('{lines}'::jsonb)$$, 'RRRRRR'),
  ('price_line',              $$select public.price_line({item}, {variant}, '[]'::jsonb, 1)$$, 'RRRRRR'),
  ('order_line_check',        $$select public.order_line_check('{line}'::jsonb)$$, 'RRRRRR'),
  ('customer_place_order',    $$select public.customer_place_order('{tok}', '{lines}'::jsonb, gen_random_uuid())$$, 'RRRRRR'),
  ('my_role',                 $$select public.my_role()$$, 'GRRRRR'),
  -- waiter functions: waiter, manager
  ('waiter_get_tables',       $$select public.waiter_get_tables()$$, 'GSRRSS'),
  ('waiter_get_table',        $$select public.waiter_get_table({tbl})$$, 'GSRRSS'),
  ('waiter_get_bill',         $$select public.waiter_get_bill({bill})$$, 'GSRRSS'),
  ('waiter_get_new_orders',   $$select public.waiter_get_new_orders()$$, 'GSRRSS'),
  ('waiter_get_receipt_link', $$select public.waiter_get_receipt_link({billB})$$, 'GSRRSS'),
  ('waiter_preview_cash',     $$select public.waiter_preview_cash({bill}, 100)$$, 'GSRRSS'),
  ('waiter_preview_transfer', $$select public.waiter_preview_transfer({bill})$$, 'GSRRSS'),
  ('waiter_place_order',      $$select public.waiter_place_order({tbl}, '{lines}'::jsonb, gen_random_uuid())$$, 'GSRRSS'),
  ('waiter_open_takeaway',    $$select public.waiter_open_takeaway('t92', '{lines}'::jsonb, gen_random_uuid())$$, 'GSRRSS'),
  ('waiter_confirm_transfer', $$select public.waiter_confirm_transfer({bill}, 25)$$, 'GSRRSS'),
  ('staff_bill_total',        $$select public.staff_bill_total({bill})$$, 'GSRRSS'),
  ('staff_place_order',       $$select * from public.staff_place_order({tbl}, '{lines}'::jsonb)$$, 'GSRRSS'),
  ('staff_record_payment',    $$select * from public.staff_record_payment({bill}, 'cash', 100, 25)$$, 'GSRRSS'),
  ('staff_cancel_order_item', $$select public.staff_cancel_order_item({oitem}, 't92')$$, 'GSRRSS'),
  ('staff_cancel_order',      $$select public.staff_cancel_order({ord}, 't92')$$, 'GSRRSS'),
  -- kitchen functions: kitchen, manager
  ('kitchen_get_board',       $$select public.kitchen_get_board()$$, 'GRSRSS'),
  ('kitchen_get_done',        $$select public.kitchen_get_done()$$, 'GRSRSS'),
  ('kitchen_set_status',      $$select public.kitchen_set_status({ord}, 'pending', 'cooking')$$, 'GRSRSS'),
  -- manager functions: manager only
  ('manager_get_menu',        $$select public.manager_get_menu()$$, 'GSSRSS'),
  ('manager_get_table_tokens', $$select public.manager_get_table_tokens()$$, 'GSSRSS'),
  ('manager_export_day',      $$select public.manager_export_day(current_date)$$, 'GSSRSS'),
  ('manager_get_costs',       $$select public.manager_get_costs()$$, 'GSSRSS'),
  ('manager_set_cost',        $$select public.manager_set_cost('variant', {variant}, null, null)$$, 'GSSRSS'),
  ('manager_set_expenses',    $$select public.manager_set_expenses('2024-01-01', '{"rent": null, "wages": null, "utilities": null, "other": null}', '{"rent": null, "wages": null, "utilities": null, "other": null}')$$, 'GSSRSS'),
  ('manager_report_day',      $$select public.manager_report_day('2024-01-01')$$, 'GSSRSS'),
  ('manager_report_month',    $$select public.manager_report_month('2024-01-01')$$, 'GSSRSS'),
  ('manager_report_year',     $$select public.manager_report_year(2024)$$, 'GSSRSS'),
  ('manager_set_available',   $$select public.manager_set_available('item', {item}, true, true)$$, 'GSSRSS'),
  ('manager_set_price',       $$select public.manager_set_price('variant', {variant}, 25, 25)$$, 'GSSRSS'),
  ('manager_rotate_table_token', $$select public.manager_rotate_table_token({tblB})$$, 'GSSRSS'),
  ('manager_void_payment',    $$select public.manager_void_payment({pay}, 't92')$$, 'GSSRSS'),
  ('manager_cancel_bill',     $$select public.manager_cancel_bill({bill}, 't92')$$, 'GSSRSS');

-- ---------------------------------------------------------------------------
-- Run every call as every role (as postgres, switching role inside)
-- ---------------------------------------------------------------------------
create function pg_temp.fill(p_sql text) returns text language sql as $$
  select replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(p_sql,
    '{tok}', (select v from m_ids where k = 'tok')),
    '{lines}', (select v from m_ids where k = 'lines')),
    '{line}', (select v from m_ids where k = 'line')),
    '{item}', (select v from m_ids where k = 'item')),
    '{variant}', (select v from m_ids where k = 'variant')),
    '{tblB}', (select v from m_ids where k = 'tblB')),
    '{tbl}', (select v from m_ids where k = 'tbl')),
    '{billB}', (select v from m_ids where k = 'billB')),
    '{bill}', (select v from m_ids where k = 'bill')),
    '{ord}', (select v from m_ids where k = 'ord')),
    '{oitem}', (select v from m_ids where k = 'oitem')),
    '{pay}', (select v from m_ids where k = 'pay'))
$$;

-- One call as one role: K ok, G grant, S staff_not_allowed, R other error, X other 42501
create function pg_temp.probe(p_db_role text, p_uid text, p_sql text) returns text
language plpgsql as $$
declare v_state text; v_msg text;
begin
  begin
    perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
    execute format('set local role %I', p_db_role);
    execute p_sql;
    reset role;
    return 'K';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    reset role;
    if v_state = '42501' and v_msg like 'permission denied for function%' then return 'G'; end if;
    if v_state = '42501' then return 'X'; end if;
    if v_msg = 'staff_not_allowed' then return 'S'; end if;
    return 'R';
  end;
end $$;

create temp table m_result (fn text, role text, expected text, actual text) on commit drop;

do $$
declare
  c record;
  r record;
begin
  for c in select * from m_calls order by ord loop
    for r in select * from (values
        (1, 'anon',     'anon',          null),
        (2, 'kitchen',  'authenticated', '92000000-0000-0000-0000-000000000001'),
        (3, 'waiter',   'authenticated', '92000000-0000-0000-0000-000000000002'),
        (4, 'manager',  'authenticated', '92000000-0000-0000-0000-000000000003'),
        (5, 'nostaff',  'authenticated', '92000000-0000-0000-0000-000000000004'),
        (6, 'inactive', 'authenticated', '92000000-0000-0000-0000-000000000005')) as t(pos, role, db_role, uid) loop
      insert into m_result values (c.fn, r.role, substr(c.expect, r.pos, 1),
        replace(pg_temp.probe(r.db_role, r.uid, pg_temp.fill(c.sql)), 'K', 'R'));
    end loop;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- The matrix: one assertion per role, listing every cell that differs
-- ---------------------------------------------------------------------------
select is_empty($$select fn as "function", expected, actual from m_result where role = 'anon' and expected <> actual order by fn$$,
  '1 anon (and so every customer): only the customer functions reach, all others are denied by the grant');
select is_empty($$select fn as "function", expected, actual from m_result where role = 'kitchen' and expected <> actual order by fn$$,
  '2 kitchen: reaches the customer, kitchen functions and my_role; staff_not_allowed on the rest');
select is_empty($$select fn as "function", expected, actual from m_result where role = 'waiter' and expected <> actual order by fn$$,
  '3 waiter: reaches the customer and waiter functions and my_role; staff_not_allowed on kitchen and manager functions');
select is_empty($$select fn as "function", expected, actual from m_result where role = 'manager' and expected <> actual order by fn$$,
  '4 manager (the owner acts as manager): reaches every function');
select is_empty($$select fn as "function", expected, actual from m_result where role = 'nostaff' and expected <> actual order by fn$$,
  '5 logged in without a staff row: staff_not_allowed on every staff function');
select is_empty($$select fn as "function", expected, actual from m_result where role = 'inactive' and expected <> actual order by fn$$,
  '6 inactive staff account: staff_not_allowed on every staff function');

-- every function anon or authenticated can execute has a row in the matrix
select is_empty($$
  select p.proname::text as "function", 'open to anon / authenticated, but not in the matrix' as why
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
    and p.proname not in (select fn from m_calls)
  union all
  select c.fn, 'in the matrix, but no longer open to anon / authenticated'
  from m_calls c
  where not exists (select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = c.fn
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')))
  order by 1$$,
  '7 the matrix covers exactly the public functions that anon or authenticated can execute');

-- the customer functions work with real data, not only "reach"
select is(pg_temp.probe('anon', null, pg_temp.fill($$select 1 / (select count(*) from public.resolve_table_token('{tok}') r where r.table_name = 't92-A')$$)),
  'K', '8 anon with a real table token: resolve_table_token answers');
select is(pg_temp.probe('anon', null, pg_temp.fill($$select 1 / (select count(*) where public.customer_get_bill('{tok}') is not null)$$)),
  'K', '9 anon with a real table token: customer_get_bill answers with that table''s bill');
select is(pg_temp.probe('anon', null, pg_temp.fill($$select 1 / (select count(*) where public.price_cart('{lines}'::jsonb) is not null)$$)),
  'K', '10 anon: price_cart prices a real dish');

select * from finish();
rollback;
