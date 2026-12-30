-- T4.4: column privileges on orders / order_items / bills (RED until the
-- column_privileges migration). Run with: npm run test:db
--
-- Agreed (project owner, 22 Nov 2026):
--   authenticated may SELECT exactly these columns, and has no table-level
--   SELECT on the three tables:
--     orders       id, bill_id, source, kitchen_status, created_at
--     order_items  id, order_id, menu_item_id, variant_id, item_name,
--                  variant_name, quantity, dining, note, status,
--                  cancelled_at, cancelled_after_cooking
--     bills        id, table_id, status, opened_at, closed_at
--   Closed (staff names, reasons, the takeaway customer's name / phone):
--     orders.created_by, orders.created_by_name, order_items.cancel_reason,
--     order_items.cancelled_by, order_items.cancelled_by_name,
--     bills.customer_label                      (SPEC 5, 4.1, 4.2, 4.3)
--   anon: nothing (unchanged since T4.3).
--   staff_set_kitchen_status: no execute for authenticated (no screen calls
--   it since T6.2; kitchen_set_status checks the status the screen saw).
--
-- One Postgres role (authenticated) serves every staff role, so the closed
-- columns are closed for the waiter and the manager too; they will read them
-- through security definer functions when a screen needs them (T7.x).
--
-- Covered:
--   1. structure: no table-level SELECT; the readable column set is exactly
--      the agreed one and the closed set is exactly the rest; anon nothing
--   2. fixtures: an order by the waiter (created_by), a dish cancelled with a
--      reason, a customer_label on the bill
--   3. real roles kitchen / waiter / manager: the allowed columns read every
--      row; each closed column, select *, a whole-row x::text and a closed
--      column in WHERE -> 42501; anon -> 42501 on all three tables
--   4. staff_set_kitchen_status: not executable (42501 for kitchen and
--      manager, nothing changes); kitchen_set_status still works
--   5. the functions still work in their own role: kitchen_get_board,
--      kitchen_get_done (kitchen), customer_place_order, customer_get_bill
--      (anon), staff_bill_total (waiter)
begin;
select plan(50);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('44444444-0000-0000-0000-000000000001', 't44-kitchen@test.local'),
  ('44444444-0000-0000-0000-000000000002', 't44-waiter@test.local'),
  ('44444444-0000-0000-0000-000000000003', 't44-manager@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('44444444-0000-0000-0000-000000000001', 'kitchen', 'T44 Kitchen', true),
  ('44444444-0000-0000-0000-000000000002', 'waiter',  'T44 Waiter',  true),
  ('44444444-0000-0000-0000-000000000003', 'manager', 'T44 Manager', true);

create temp table t44_ids (k text primary key, v bigint not null) on commit drop;

create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t44_ids (k, v) values (p_key, p_value) on conflict (k) do update set v = excluded.v returning v $$;

create function pg_temp.id(p_key text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select t.v into strict v from t44_ids t where t.k = p_key;
  return v;
exception when no_data_found then
  raise exception 'test: no saved id %', p_key;
end $$;

create function pg_temp.kitchen() returns text language sql as $$ select '44444444-0000-0000-0000-000000000001' $$;
create function pg_temp.waiter() returns text language sql as $$ select '44444444-0000-0000-0000-000000000002' $$;
create function pg_temp.manager() returns text language sql as $$ select '44444444-0000-0000-0000-000000000003' $$;

-- p_sql as the user p_sub (null = anon); first column as text, or
-- 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_sub text, p_sql text) returns text
language plpgsql as $$
declare
  v_result text;
  v_state  text;
  v_msg    text;
begin
  begin
    if p_sub is null then
      set local role anon;
    else
      perform set_config('request.jwt.claim.sub', p_sub, true);
      set local role authenticated;
    end if;
    execute p_sql into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := format('ERROR %s %s', v_state, v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

-- Each statement as p_sub: its result ('ok' / the value) is dropped and only
-- 'ok' or the SQLSTATE is kept. Joined with ';' in order.
create function pg_temp.outcomes(p_sub text, p_sqls text[]) returns text
language plpgsql as $$
declare s text; v text; r text := '';
begin
  foreach s in array p_sqls loop
    v := pg_temp.as_user(p_sub, s);
    r := r || case when v like 'ERROR %' then split_part(v, ' ', 2) else 'ok' end || ';';
  end loop;
  return r;
end $$;

-- Columns of public.<p_table> that p_role can (p_can = true) or cannot SELECT,
-- in column order.
create function pg_temp.cols(p_role text, p_table text, p_can boolean) returns text[]
language sql as $$
  select coalesce(array_agg(a.attname::text order by a.attnum), '{}')
  from pg_attribute a
  where a.attrelid = format('public.%I', p_table)::regclass
    and a.attnum > 0 and not a.attisdropped
    and has_column_privilege(p_role, a.attrelid, a.attnum, 'SELECT') = p_can
$$;

create function pg_temp.item_id(p_item text) returns bigint
language sql as $$ select id from public.menu_items where name = p_item $$;

create function pg_temp.variant_id(p_item text, p_variant text) returns bigint
language sql as $$
  select v.id from public.menu_variants v join public.menu_items i on i.id = v.item_id
  where i.name = p_item and v.name = p_variant
$$;

create function pg_temp.line(p_item text, p_variant text) returns jsonb
language sql as $$
  select jsonb_build_object('item_id', pg_temp.item_id(p_item),
    'variant_id', pg_temp.variant_id(p_item, p_variant), 'options', '[]'::jsonb, 'quantity', 1)
$$;

create function pg_temp.token(p_table bigint) returns text
language sql as $$ select token from public.table_tokens where table_id = p_table $$;

-- The agreed column sets (literals, not read from the database).
create function pg_temp.allowed(p_table text) returns text[]
language sql as $$
  select case p_table
    when 'orders' then array['id', 'bill_id', 'source', 'kitchen_status', 'created_at']
    when 'order_items' then array['id', 'order_id', 'menu_item_id', 'variant_id', 'item_name',
      'variant_name', 'quantity', 'dining', 'note', 'status', 'cancelled_at', 'cancelled_after_cooking']
    when 'bills' then array['id', 'table_id', 'status', 'opened_at', 'closed_at']
  end
$$;

create function pg_temp.closed(p_table text) returns text[]
language sql as $$
  select case p_table
    when 'orders' then array['created_by', 'created_by_name']
    when 'order_items' then array['cancel_reason', 'cancelled_by', 'cancelled_by_name']
    when 'bills' then array['customer_label']
  end
$$;

-- ===========================================================================
-- 1. Structure
-- ===========================================================================
select is(has_table_privilege('authenticated', 'public.orders', 'SELECT'), false,
  '1: authenticated has no table-level SELECT on orders');
select is(has_table_privilege('authenticated', 'public.order_items', 'SELECT'), false,
  '1: authenticated has no table-level SELECT on order_items');
select is(has_table_privilege('authenticated', 'public.bills', 'SELECT'), false,
  '1: authenticated has no table-level SELECT on bills');
select is(has_table_privilege('anon', 'public.orders', 'SELECT'), false,
  '1: anon has no table-level SELECT on orders');
select is(has_table_privilege('anon', 'public.order_items', 'SELECT'), false,
  '1: anon has no table-level SELECT on order_items');
select is(has_table_privilege('anon', 'public.bills', 'SELECT'), false,
  '1: anon has no table-level SELECT on bills');

select is(pg_temp.cols('authenticated', 'orders', true), pg_temp.allowed('orders'),
  '1: authenticated can SELECT exactly the agreed columns of orders');
select is(pg_temp.cols('authenticated', 'order_items', true), pg_temp.allowed('order_items'),
  '1: authenticated can SELECT exactly the agreed columns of order_items');
select is(pg_temp.cols('authenticated', 'bills', true), pg_temp.allowed('bills'),
  '1: authenticated can SELECT exactly the agreed columns of bills');
select is(pg_temp.cols('authenticated', 'orders', false), pg_temp.closed('orders'),
  '1: authenticated cannot SELECT exactly created_by, created_by_name of orders');
select is(pg_temp.cols('authenticated', 'order_items', false), pg_temp.closed('order_items'),
  '1: authenticated cannot SELECT exactly cancel_reason, cancelled_by, cancelled_by_name of order_items');
select is(pg_temp.cols('authenticated', 'bills', false), pg_temp.closed('bills'),
  '1: authenticated cannot SELECT exactly customer_label of bills');
select is(pg_temp.cols('anon', 'orders', true), '{}'::text[], '1: anon can SELECT no column of orders');
select is(pg_temp.cols('anon', 'order_items', true), '{}'::text[], '1: anon can SELECT no column of order_items');
select is(pg_temp.cols('anon', 'bills', true), '{}'::text[], '1: anon can SELECT no column of bills');

-- ===========================================================================
-- 2. Fixture data: table t44-A, an order by the waiter (กะเพรา หมูสับ +
--    ชาไทย), the tea cancelled with a reason, a customer_label on the bill
--    (set by the owner: the closed column must hold a value to be worth
--    hiding).
-- ===========================================================================
insert into public.tables (name, kind, sort_order) values ('t44-A', 'dine_in', 944);
select pg_temp.save('table', (select id from public.tables where name = 't44-A'));

select pg_temp.save('order', nullif(pg_temp.as_user(pg_temp.waiter(), format(
  $q$select order_id::text from public.staff_place_order(%s, %L::jsonb)$q$, pg_temp.id('table'),
  jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ'), pg_temp.line('ชาไทย', 'ราคาเดียว')))), '')::bigint);
select pg_temp.save('bill', (select bill_id from public.orders where id = pg_temp.id('order')));
select pg_temp.save('tea', (select id from public.order_items where order_id = pg_temp.id('order') and item_name = 'ชาไทย'));

select is(pg_temp.as_user(pg_temp.waiter(), format(
  $q$select public.staff_cancel_order_item(%s, 'T44 ลูกค้าเปลี่ยนใจ')::text$q$, pg_temp.id('tea'))) not like 'ERROR %',
  true, '2: fixture: the waiter cancels the tea with a reason');

update public.bills set customer_label = 'T44 คุณเอ 081-000-0000' where id = pg_temp.id('bill');

select ok(
  (select o.created_by is not null and o.created_by_name is not null from public.orders o where o.id = pg_temp.id('order'))
  and (select i.cancel_reason is not null and i.cancelled_by is not null and i.cancelled_by_name is not null
       from public.order_items i where i.id = pg_temp.id('tea'))
  and (select b.customer_label is not null from public.bills b where b.id = pg_temp.id('bill')),
  '2: precondition: every closed column holds a value in the fixture');

-- ===========================================================================
-- 3. Reads with the real roles
-- ===========================================================================
-- The allowed columns read every row (RLS lets the three staff roles see all
-- rows of these tables, T4.3). Counts as the owner, now.
select set_config('t44.allowed_sqls', array_to_string(array[
  'select count(*)::text from (select ' || array_to_string(pg_temp.allowed('orders'), ', ') || ' from public.orders) s',
  'select count(*)::text from (select ' || array_to_string(pg_temp.allowed('order_items'), ', ') || ' from public.order_items) s',
  'select count(*)::text from (select ' || array_to_string(pg_temp.allowed('bills'), ', ') || ' from public.bills) s'], E'\n'), true);
select set_config('t44.allowed_want', concat_ws(';',
  (select count(*) from public.orders), (select count(*) from public.order_items), (select count(*) from public.bills)), true);

create function pg_temp.allowed_seen(p_sub text) returns text
language sql as $$
  select concat_ws(';',
    pg_temp.as_user(p_sub, split_part(current_setting('t44.allowed_sqls'), E'\n', 1)),
    pg_temp.as_user(p_sub, split_part(current_setting('t44.allowed_sqls'), E'\n', 2)),
    pg_temp.as_user(p_sub, split_part(current_setting('t44.allowed_sqls'), E'\n', 3)))
$$;

-- Each closed column on its own, in the order of the comment at the top.
create function pg_temp.closed_sqls() returns text[]
language sql as $$
  select array[
    'select created_by::text from public.orders limit 1',
    'select created_by_name from public.orders limit 1',
    'select cancel_reason from public.order_items limit 1',
    'select cancelled_by::text from public.order_items limit 1',
    'select cancelled_by_name from public.order_items limit 1',
    'select customer_label from public.bills limit 1']
$$;

create function pg_temp.star_sqls() returns text[]
language sql as $$
  select array[
    'select (select count(*) from (select * from public.orders) s)::text',
    'select (select count(*) from (select * from public.order_items) s)::text',
    'select (select count(*) from (select * from public.bills) s)::text']
$$;

create function pg_temp.row_sqls() returns text[]
language sql as $$
  select array[
    'select x::text from public.orders x limit 1',
    'select x::text from public.order_items x limit 1',
    'select x::text from public.bills x limit 1']
$$;

create function pg_temp.where_sqls() returns text[]
language sql as $$
  select array[
    'select count(*)::text from public.orders where created_by_name is not null',
    'select count(*)::text from public.order_items where cancel_reason is not null',
    'select count(*)::text from public.bills where customer_label is not null']
$$;

select is(pg_temp.allowed_seen(pg_temp.kitchen()), current_setting('t44.allowed_want'),
  '3: kitchen reads every row through the allowed columns of orders, order_items, bills');
select is(pg_temp.outcomes(pg_temp.kitchen(), pg_temp.closed_sqls()), repeat('42501;', 6),
  '3: kitchen: each of the six closed columns refused with 42501');
select is(pg_temp.outcomes(pg_temp.kitchen(), pg_temp.star_sqls()), repeat('42501;', 3),
  '3: kitchen: select * refused with 42501 on all three tables');
select is(pg_temp.outcomes(pg_temp.kitchen(), pg_temp.row_sqls()), repeat('42501;', 3),
  '3: kitchen: a whole-row x::text refused with 42501 on all three tables');
select is(pg_temp.outcomes(pg_temp.kitchen(), pg_temp.where_sqls()), repeat('42501;', 3),
  '3: kitchen: a closed column in WHERE refused with 42501 on all three tables');

select is(pg_temp.allowed_seen(pg_temp.waiter()), current_setting('t44.allowed_want'),
  '3: waiter reads every row through the allowed columns of orders, order_items, bills');
select is(pg_temp.outcomes(pg_temp.waiter(), pg_temp.closed_sqls()), repeat('42501;', 6),
  '3: waiter: each of the six closed columns refused with 42501');
select is(pg_temp.outcomes(pg_temp.waiter(), pg_temp.star_sqls()), repeat('42501;', 3),
  '3: waiter: select * refused with 42501 on all three tables');
select is(pg_temp.outcomes(pg_temp.waiter(), pg_temp.row_sqls()), repeat('42501;', 3),
  '3: waiter: a whole-row x::text refused with 42501 on all three tables');
select is(pg_temp.outcomes(pg_temp.waiter(), pg_temp.where_sqls()), repeat('42501;', 3),
  '3: waiter: a closed column in WHERE refused with 42501 on all three tables');

select is(pg_temp.allowed_seen(pg_temp.manager()), current_setting('t44.allowed_want'),
  '3: manager reads every row through the allowed columns of orders, order_items, bills');
select is(pg_temp.outcomes(pg_temp.manager(), pg_temp.closed_sqls()), repeat('42501;', 6),
  '3: manager: each of the six closed columns refused with 42501');
select is(pg_temp.outcomes(pg_temp.manager(), pg_temp.star_sqls()), repeat('42501;', 3),
  '3: manager: select * refused with 42501 on all three tables');
select is(pg_temp.outcomes(pg_temp.manager(), pg_temp.row_sqls()), repeat('42501;', 3),
  '3: manager: a whole-row x::text refused with 42501 on all three tables');
select is(pg_temp.outcomes(pg_temp.manager(), pg_temp.where_sqls()), repeat('42501;', 3),
  '3: manager: a closed column in WHERE refused with 42501 on all three tables');

select is(pg_temp.outcomes(null, array[
    'select count(*)::text from public.orders',
    'select count(*)::text from public.order_items',
    'select count(*)::text from public.bills']), repeat('42501;', 3),
  '3: anon: any read of orders, order_items, bills refused with 42501');

-- ===========================================================================
-- 4. staff_set_kitchen_status: no execute; kitchen_set_status works
-- ===========================================================================
select has_function('public', 'staff_set_kitchen_status', array['bigint', 'text'],
  '4: staff_set_kitchen_status still exists (only its execute grant is gone)');
select is(has_function_privilege('authenticated', 'public.staff_set_kitchen_status(bigint,text)', 'EXECUTE'), false,
  '4: authenticated cannot execute staff_set_kitchen_status');
select is(has_function_privilege('anon', 'public.staff_set_kitchen_status(bigint,text)', 'EXECUTE'), false,
  '4: anon cannot execute staff_set_kitchen_status');
select is(has_function_privilege('authenticated', 'public.set_kitchen_status(bigint,text,uuid)', 'EXECUTE'), false,
  '4: the internal set_kitchen_status stays closed to authenticated');

select set_config('t44.events_before', (select count(*) from public.status_events
  where entity_type = 'order' and entity_id = pg_temp.id('order'))::text, true);

select is(pg_temp.outcomes(pg_temp.kitchen(), array[
    format('select public.staff_set_kitchen_status(%s, %L)::text', pg_temp.id('order'), 'cooking')]), '42501;',
  '4: kitchen calling staff_set_kitchen_status: 42501');
select is(pg_temp.outcomes(pg_temp.manager(), array[
    format('select public.staff_set_kitchen_status(%s, %L)::text', pg_temp.id('order'), 'done')]), '42501;',
  '4: manager calling staff_set_kitchen_status: 42501');
select ok(
  (select kitchen_status from public.orders where id = pg_temp.id('order')) = 'pending'
  and (select count(*) from public.status_events where entity_type = 'order' and entity_id = pg_temp.id('order'))::text
      = current_setting('t44.events_before'),
  '4: the refused calls changed nothing (still pending, no status event)');

select is(pg_temp.as_user(pg_temp.kitchen(), format(
    'select public.kitchen_set_status(%s, %L, %L)::text', pg_temp.id('order'), 'pending', 'cooking')),
  jsonb_build_object('order_id', pg_temp.id('order'), 'kitchen_status', 'cooking')::text,
  '4: kitchen_set_status pending -> cooking works for the kitchen');
select is((select kitchen_status from public.orders where id = pg_temp.id('order')), 'cooking',
  '4: the order is now cooking');

-- ===========================================================================
-- 5. The functions still work in their own role
-- ===========================================================================
select is(pg_temp.as_user(pg_temp.kitchen(), format(
    $q$select exists (select 1 from jsonb_array_elements(public.kitchen_get_board() -> 'orders') e
                      where (e ->> 'order_id')::bigint = %s)::text$q$, pg_temp.id('order'))), 'true',
  '5: kitchen_get_board (kitchen) lists the cooking order');
select is(pg_temp.as_user(pg_temp.manager(), format(
    $q$select exists (select 1 from jsonb_array_elements(public.kitchen_get_board() -> 'orders') e
                      where (e ->> 'order_id')::bigint = %s)::text$q$, pg_temp.id('order'))), 'true',
  '5: kitchen_get_board (manager) lists the cooking order');

select is(pg_temp.as_user(pg_temp.kitchen(), format(
    'select public.kitchen_set_status(%s, %L, %L) ->> %L', pg_temp.id('order'), 'cooking', 'done', 'kitchen_status')),
  'done', '5: kitchen_set_status cooking -> done works for the kitchen');
select is(pg_temp.as_user(pg_temp.kitchen(), format(
    $q$select exists (select 1 from jsonb_array_elements(public.kitchen_get_done() -> 'orders') e
                      where (e ->> 'order_id')::bigint = %s and e ? 'done_at')::text$q$, pg_temp.id('order'))), 'true',
  '5: kitchen_get_done (kitchen) lists the order just finished');

select is(pg_temp.as_user(pg_temp.waiter(), format('select public.staff_bill_total(%s)::text', pg_temp.id('bill'))),
  '60', '5: staff_bill_total (waiter) = 60 (กะเพรา หมูสับ 60, SPEC 6.6; the tea is cancelled)');

select pg_temp.save('customer_order', nullif(pg_temp.as_user(null, format(
  $q$select (public.customer_place_order(%L, %L::jsonb, %L::uuid) ->> 'order_id')$q$,
  pg_temp.token(pg_temp.id('table')), jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว')),
  '44444444-0000-0000-0000-0000000000aa')), '')::bigint);
select is((select bill_id from public.orders where id = pg_temp.id('customer_order')), pg_temp.id('bill'),
  '5: customer_place_order (anon) works: the order joins the open bill of t44-A');

select is(pg_temp.as_user(null, format(
    $q$select public.customer_get_bill(%L) -> 'bill' ->> 'total'$q$, pg_temp.token(pg_temp.id('table')))),
  '85', '5: customer_get_bill (anon) works: total 85 (60 + ชาไทย 25, SPEC 6.5 / 6.6)');
select is(pg_temp.as_user(null, format(
    $q$select (public.customer_get_bill(%L)::text ~ '(created_by|cancelled_by|cancel_reason|customer_label|T44 คุณเอ|081-000-0000)')::text$q$,
    pg_temp.token(pg_temp.id('table')))),
  'false', '5: customer_get_bill shows no staff name, reason or customer_label');

select * from finish();
rollback;
