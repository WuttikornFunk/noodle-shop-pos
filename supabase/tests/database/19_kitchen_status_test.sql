-- T6.2: kitchen status buttons.
--   public.kitchen_set_status(order, from, to)  the screen's only way to change
--                                              the kitchen status; refuses when
--                                              the order is no longer in the
--                                              status the screen saw
--   public.kitchen_get_done()                   "เสร็จแล้ววันนี้" (Asia/Bangkok)
-- Run with: npm run test:db
--
-- Covered:
--   1. definitions: definer, search_path '', execute for authenticated only
--   2. who: anon 42501; waiter / no staff row / inactive staff_not_allowed;
--      kitchen and manager allowed; refused calls change nothing (6ง)
--   3. bad statuses -> 22023 invalid_kitchen_status
--   4. p_from not the current status -> P0001 kitchen_status_changed, nothing
--      changes (order, status_events, signals)
--   5. every (from, to) pair through the new function follows rules 1ก / 2ก:
--      allowed pending->cooking, pending->done, cooking->done, done->cooking,
--      cooking->pending; refused the other four
--   6. the answer {order_id, kitchen_status}; status_events actor = auth.uid();
--      a signal for the kitchen board; bill_cancelled; order_not_found
--   7. kitchen_get_done: same rights; keys; done only; cancelled bills out;
--      the Bangkok day (yesterday 23:59 out, today 00:01 in); newest first;
--      at most 50; done -> cooking leaves the list; done_at is the LATEST
--      change to done; no forbidden key anywhere
--
-- done_at comes from status_events (append only, C3): set_kitchen_status is
-- the only code that changes orders.kitchen_status and it logs every change
-- in the same transaction (checked in 7). Some cases below set the status
-- and the event directly as the database owner to place them in time.
begin;
select plan(86);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('62626262-0000-0000-0000-000000000001', 't62-kitchen@test.local'),
  ('62626262-0000-0000-0000-000000000002', 't62-waiter@test.local'),
  ('62626262-0000-0000-0000-000000000003', 't62-manager@test.local'),
  ('62626262-0000-0000-0000-000000000004', 't62-nostaff@test.local'),
  ('62626262-0000-0000-0000-000000000005', 't62-inactive@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('62626262-0000-0000-0000-000000000001', 'kitchen', 'T62 Kitchen', true),
  ('62626262-0000-0000-0000-000000000002', 'waiter',  'T62 Waiter',  true),
  ('62626262-0000-0000-0000-000000000003', 'manager', 'T62 Manager', true),
  ('62626262-0000-0000-0000-000000000005', 'kitchen', 'T62 Inactive', false);

create temp table t62_ids (k text primary key, v bigint not null) on commit drop;

create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t62_ids (k, v) values (p_key, p_value) on conflict (k) do update set v = excluded.v returning v $$;

create function pg_temp.id(p_key text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select t.v into strict v from t62_ids t where t.k = p_key;
  return v;
exception when no_data_found then
  raise exception 'test: no saved id %', p_key;
end $$;

create function pg_temp.kitchen() returns text language sql as $$ select '62626262-0000-0000-0000-000000000001' $$;
create function pg_temp.waiter() returns text language sql as $$ select '62626262-0000-0000-0000-000000000002' $$;
create function pg_temp.manager() returns text language sql as $$ select '62626262-0000-0000-0000-000000000003' $$;
create function pg_temp.nostaff() returns text language sql as $$ select '62626262-0000-0000-0000-000000000004' $$;
create function pg_temp.inactive() returns text language sql as $$ select '62626262-0000-0000-0000-000000000005' $$;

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

-- kitchen_set_status as p_sub; the answer as text or the error.
create function pg_temp.set_as(p_sub text, p_order bigint, p_from text, p_to text) returns text
language sql as $$
  select pg_temp.as_user(p_sub, format('select public.kitchen_set_status(%s, %L, %L)::text', p_order, p_from, p_to))
$$;

create function pg_temp.status(p_order bigint) returns text
language sql as $$ select kitchen_status from public.orders where id = p_order $$;

create function pg_temp.events(p_order bigint) returns int
language sql as $$ select count(*)::int from public.status_events where entity_type = 'order' and entity_id = p_order $$;

create function pg_temp.signals(p_order bigint) returns int
language sql as $$ select count(*)::int from public.kitchen_board_signals where order_id = p_order $$;

-- A fresh table with one waiter order (กะเพรา หมูสับ); returns the order id.
create function pg_temp.new_order(p_key text) returns bigint
language plpgsql as $$
declare v_table bigint; v_item bigint; v_variant bigint; v text;
begin
  insert into public.tables (name, kind, sort_order) values ('t62-' || p_key, 'dine_in', 970) returning id into v_table;
  select i.id, v2.id into strict v_item, v_variant
  from public.menu_variants v2 join public.menu_items i on i.id = v2.item_id
  where i.name = 'กะเพรา' and v2.name = 'หมูสับ';
  v := pg_temp.as_user(pg_temp.waiter(), format(
    $q$select order_id::text from public.staff_place_order(%s, %L::jsonb)$q$, v_table,
    jsonb_build_array(jsonb_build_object('item_id', v_item, 'variant_id', v_variant, 'options', '[]'::jsonb, 'quantity', 1))));
  if v !~ '^[0-9]+$' then raise exception 'test: staff_place_order failed: %', v; end if;
  return pg_temp.save(p_key, v::bigint);
end $$;

-- An order of p_table's open bill (opened here), made by the owner, marked
-- done with a done event at p_done_at (as set_kitchen_status would log it).
create function pg_temp.done_at(p_key text, p_bill bigint, p_done_at timestamptz) returns bigint
language plpgsql as $$
declare v_order bigint;
begin
  insert into public.orders (bill_id, source) values (p_bill, 'customer') returning id into v_order;
  insert into public.order_items (order_id, item_name, variant_name, quantity) values (v_order, 'ผัดซีอิ๊ว', 'หมูสับ', 1);
  update public.orders set kitchen_status = 'done' where id = v_order;
  insert into public.status_events (entity_type, entity_id, from_status, to_status, actor_id, actor_name, created_at)
    values ('order', v_order, 'pending', 'done', '62626262-0000-0000-0000-000000000001', 'T62 Kitchen', p_done_at);
  return pg_temp.save(p_key, v_order);
end $$;

-- The done list as the kitchen.
create function pg_temp.done_list() returns jsonb
language plpgsql as $$
declare v text := pg_temp.as_user(pg_temp.kitchen(), 'select public.kitchen_get_done()::text');
begin
  if v like 'ERROR %' then raise exception 'test: kitchen_get_done failed: %', v; end if;
  return v::jsonb;
end $$;

create function pg_temp.done_entry(p_order bigint) returns jsonb
language sql as $$
  select e from jsonb_array_elements(pg_temp.done_list() -> 'orders') e where (e ->> 'order_id')::bigint = p_order
$$;

create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;

-- Start of today in Bangkok, as a timestamptz.
create function pg_temp.bkk_today() returns timestamptz
language sql as $$ select date_trunc('day', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok' $$;

-- ---------------------------------------------------------------------------
-- 1. Definitions
-- ---------------------------------------------------------------------------
select has_function('public', 'kitchen_set_status', array['bigint', 'text', 'text'], '1: kitchen_set_status(bigint, text, text)');
select function_returns('public', 'kitchen_set_status', array['bigint', 'text', 'text'], 'jsonb', '1: returns jsonb');
select is((select prosecdef from pg_proc where oid = 'public.kitchen_set_status(bigint,text,text)'::regprocedure), true,
  '1: kitchen_set_status is security definer');
select is((select proconfig from pg_proc where oid = 'public.kitchen_set_status(bigint,text,text)'::regprocedure),
  array['search_path=""'], '1: kitchen_set_status search_path is empty');
select is(has_function_privilege('anon', 'public.kitchen_set_status(bigint,text,text)', 'execute'), false,
  '1: anon cannot execute kitchen_set_status');
select is(has_function_privilege('authenticated', 'public.kitchen_set_status(bigint,text,text)', 'execute'), true,
  '1: authenticated can execute kitchen_set_status');
select is(
  (select bool_or(a.grantee = 0) from pg_proc p, aclexplode(p.proacl) a
   where p.oid = 'public.kitchen_set_status(bigint,text,text)'::regprocedure),
  false, '1: PUBLIC has no execute on kitchen_set_status');
select has_function('public', 'kitchen_get_done', array[]::text[], '1: kitchen_get_done()');
select function_returns('public', 'kitchen_get_done', array[]::text[], 'jsonb', '1: returns jsonb');
select is((select prosecdef from pg_proc where oid = 'public.kitchen_get_done()'::regprocedure), true,
  '1: kitchen_get_done is security definer');
select is((select provolatile::text from pg_proc where oid = 'public.kitchen_get_done()'::regprocedure), 's',
  '1: kitchen_get_done is stable');
select is((select proconfig from pg_proc where oid = 'public.kitchen_get_done()'::regprocedure),
  array['search_path=""'], '1: kitchen_get_done search_path is empty');
select is(has_function_privilege('anon', 'public.kitchen_get_done()', 'execute'), false,
  '1: anon cannot execute kitchen_get_done');
select is(has_function_privilege('authenticated', 'public.kitchen_get_done()', 'execute'), true,
  '1: authenticated can execute kitchen_get_done');
select is(
  (select bool_or(a.grantee = 0) from pg_proc p, aclexplode(p.proacl) a
   where p.oid = 'public.kitchen_get_done()'::regprocedure),
  false, '1: PUBLIC has no execute on kitchen_get_done');
select is(
  (select prosrc ~* 'set_kitchen_status\(' from pg_proc where oid = 'public.kitchen_set_status(bigint,text,text)'::regprocedure),
  true, '1: kitchen_set_status calls the existing set_kitchen_status');

-- ---------------------------------------------------------------------------
-- 2. Who may call it
-- ---------------------------------------------------------------------------
select pg_temp.new_order('who');
select pg_temp.save('who_events', pg_temp.events(pg_temp.id('who')));
select pg_temp.save('who_signals', pg_temp.signals(pg_temp.id('who')));
select matches(pg_temp.set_as(null, pg_temp.id('who'), 'pending', 'cooking'), '^ERROR 42501',
  '2: anon cannot call kitchen_set_status (42501)');
select is(pg_temp.set_as(pg_temp.waiter(), pg_temp.id('who'), 'pending', 'cooking'),
  'ERROR P0001 staff_not_allowed', '2: waiter gets staff_not_allowed');
select is(pg_temp.set_as(pg_temp.nostaff(), pg_temp.id('who'), 'pending', 'cooking'),
  'ERROR P0001 staff_not_allowed', '2: no staff row gets staff_not_allowed');
select is(pg_temp.set_as(pg_temp.inactive(), pg_temp.id('who'), 'pending', 'cooking'),
  'ERROR P0001 staff_not_allowed', '2: inactive kitchen account gets staff_not_allowed');
select is(pg_temp.status(pg_temp.id('who')), 'pending', '2: refused calls left the status pending');
select is(pg_temp.events(pg_temp.id('who')), pg_temp.id('who_events')::int, '2: refused calls logged nothing');
select is(pg_temp.signals(pg_temp.id('who')), pg_temp.id('who_signals')::int, '2: refused calls made no signal');
select matches(pg_temp.as_user(null, 'select public.kitchen_get_done()::text'), '^ERROR 42501',
  '2: anon cannot call kitchen_get_done');
select is(pg_temp.as_user(pg_temp.waiter(), 'select public.kitchen_get_done()::text'),
  'ERROR P0001 staff_not_allowed', '2: waiter gets staff_not_allowed from kitchen_get_done');
select is(pg_temp.as_user(pg_temp.nostaff(), 'select public.kitchen_get_done()::text'),
  'ERROR P0001 staff_not_allowed', '2: no staff row gets staff_not_allowed from kitchen_get_done');
select is(pg_temp.as_user(pg_temp.manager(), 'select jsonb_typeof(public.kitchen_get_done() -> ''orders'')'),
  'array', '2: manager gets the done list');

-- ---------------------------------------------------------------------------
-- 3. Bad statuses
-- ---------------------------------------------------------------------------
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('who'), 'waiting', 'cooking'),
  'ERROR 22023 invalid_kitchen_status', '3: unknown p_from -> invalid_kitchen_status');
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('who'), 'pending', 'served'),
  'ERROR 22023 invalid_kitchen_status', '3: unknown p_to -> invalid_kitchen_status');
select is(pg_temp.as_user(pg_temp.kitchen(),
  format('select public.kitchen_set_status(%s, null, ''cooking'')::text', pg_temp.id('who'))),
  'ERROR 22023 invalid_kitchen_status', '3: null p_from -> invalid_kitchen_status');
select is(pg_temp.as_user(pg_temp.kitchen(),
  format('select public.kitchen_set_status(%s, ''pending'', null)::text', pg_temp.id('who'))),
  'ERROR 22023 invalid_kitchen_status', '3: null p_to -> invalid_kitchen_status');
select is(pg_temp.status(pg_temp.id('who')), 'pending', '3: still pending');

-- ---------------------------------------------------------------------------
-- 4. The screen saw an old status
-- ---------------------------------------------------------------------------
-- Screen A marks it done; screen B (still showing "pending") presses "เริ่มทำ".
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('who'), 'pending', 'done'),
  jsonb_build_object('order_id', pg_temp.id('who'), 'kitchen_status', 'done')::text,
  '4: screen A: pending -> done, answer {order_id, kitchen_status}');
select pg_temp.save('who_events', pg_temp.events(pg_temp.id('who')));
select pg_temp.save('who_signals', pg_temp.signals(pg_temp.id('who')));
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('who'), 'pending', 'cooking'),
  'ERROR P0001 kitchen_status_changed', '4: screen B: pending -> cooking on a done order -> kitchen_status_changed');
select is(pg_temp.set_as(pg_temp.manager(), pg_temp.id('who'), 'cooking', 'done'),
  'ERROR P0001 kitchen_status_changed', '4: cooking -> done on a done order -> kitchen_status_changed');
select is(pg_temp.status(pg_temp.id('who')), 'done', '4: the order stays done (did not bounce back to cooking)');
select is(pg_temp.events(pg_temp.id('who')), pg_temp.id('who_events')::int, '4: nothing logged');
select is(pg_temp.signals(pg_temp.id('who')), pg_temp.id('who_signals')::int, '4: no signal');

-- ---------------------------------------------------------------------------
-- 5. Every (from, to) pair, rules 1ก / 2ก
-- ---------------------------------------------------------------------------
create function pg_temp.pair(p_from text, p_to text) returns text
language plpgsql as $$
declare v_order bigint := pg_temp.new_order('pair-' || p_from || '-' || p_to); v text;
begin
  if p_from <> 'pending' then
    v := pg_temp.set_as(pg_temp.kitchen(), v_order, 'pending', p_from);
    if v like 'ERROR %' then raise exception 'test: could not reach %: %', p_from, v; end if;
  end if;
  v := pg_temp.set_as(pg_temp.kitchen(), v_order, p_from, p_to);
  return case when v like 'ERROR %' then v else 'ok ' || pg_temp.status(v_order) end;
end $$;

select is(pg_temp.pair('pending', 'cooking'), 'ok cooking', '5: pending -> cooking allowed');
select is(pg_temp.pair('pending', 'done'),    'ok done',    '5: pending -> done allowed (skip)');
select is(pg_temp.pair('cooking', 'done'),    'ok done',    '5: cooking -> done allowed');
select is(pg_temp.pair('done', 'cooking'),    'ok cooking', '5: done -> cooking allowed (back one step, the undo)');
select is(pg_temp.pair('cooking', 'pending'), 'ok pending', '5: cooking -> pending allowed (back one step)');
select is(pg_temp.pair('done', 'pending'),    'ERROR P0001 kitchen_status_transition_not_allowed', '5: done -> pending refused (2ก)');
select is(pg_temp.pair('pending', 'pending'), 'ERROR P0001 kitchen_status_transition_not_allowed', '5: pending -> pending refused');
select is(pg_temp.pair('cooking', 'cooking'), 'ERROR P0001 kitchen_status_transition_not_allowed', '5: cooking -> cooking refused');
select is(pg_temp.pair('done', 'done'),       'ERROR P0001 kitchen_status_transition_not_allowed', '5: done -> done refused');
select is(pg_temp.status(pg_temp.id('pair-done-pending')), 'done', '5: a refused pair changed nothing');

-- ---------------------------------------------------------------------------
-- 6. Answer, who, signal, cancelled bill, unknown order
-- ---------------------------------------------------------------------------
select pg_temp.new_order('act');
select pg_temp.save('act_signals', pg_temp.signals(pg_temp.id('act')));
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('act'), 'pending', 'cooking'),
  jsonb_build_object('order_id', pg_temp.id('act'), 'kitchen_status', 'cooking')::text,
  '6: kitchen: the answer has exactly order_id and the new status');
select is(
  (select format('%s>%s by %s', from_status, to_status, actor_id) from public.status_events
   where entity_type = 'order' and entity_id = pg_temp.id('act') order by id desc limit 1),
  'pending>cooking by 62626262-0000-0000-0000-000000000001', '6: status_events actor = the kitchen''s auth.uid()');
select is(pg_temp.signals(pg_temp.id('act')) - pg_temp.id('act_signals')::int, 1, '6: one signal for the kitchen board');
select is(pg_temp.set_as(pg_temp.manager(), pg_temp.id('act'), 'cooking', 'done'),
  jsonb_build_object('order_id', pg_temp.id('act'), 'kitchen_status', 'done')::text, '6: manager: cooking -> done');
select is(
  (select format('%s>%s by %s', from_status, to_status, actor_id) from public.status_events
   where entity_type = 'order' and entity_id = pg_temp.id('act') order by id desc limit 1),
  'cooking>done by 62626262-0000-0000-0000-000000000003', '6: status_events actor = the manager''s auth.uid()');

select pg_temp.new_order('cancelled');
select is(pg_temp.as_user(pg_temp.manager(), format(
  $q$select public.manager_cancel_bill(%s, 'T62 secret reason')::text$q$,
  (select bill_id from public.orders where id = pg_temp.id('cancelled')))) not like 'ERROR %',
  true, '6: fixture: the bill is cancelled');
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('cancelled'), 'pending', 'done'),
  'ERROR P0001 bill_cancelled', '6: an order of a cancelled bill -> bill_cancelled (the existing rule)');
select is(pg_temp.status(pg_temp.id('cancelled')), 'pending', '6: still pending');
select is(pg_temp.set_as(pg_temp.kitchen(), 999999999999, 'pending', 'done'),
  'ERROR P0001 order_not_found', '6: an unknown order -> order_not_found');

-- ---------------------------------------------------------------------------
-- 7. kitchen_get_done
-- ---------------------------------------------------------------------------
-- set_kitchen_status is the only function that changes orders.kitchen_status,
-- and it logs every change: done_at can come from status_events.
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
   join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prosrc ~* 'update\s+public\.orders'),
  'set_kitchen_status', '7: only set_kitchen_status updates orders');
select is(
  (select prosrc ~* 'insert\s+into\s+public\.status_events' from pg_proc where oid = 'public.set_kitchen_status(bigint,text,uuid)'::regprocedure),
  true, '7: and it writes status_events');

-- A bill for the timed orders.
insert into public.tables (name, kind, sort_order) values ('t62-time', 'dine_in', 971);
insert into public.bills (table_id, status) select id, 'open' from public.tables where name = 't62-time';
select pg_temp.save('time_bill', (select b.id from public.bills b join public.tables t on t.id = b.table_id where t.name = 't62-time'));

select pg_temp.done_at('yesterday', pg_temp.id('time_bill'), pg_temp.bkk_today() - interval '1 minute');
select pg_temp.done_at('early', pg_temp.id('time_bill'), pg_temp.bkk_today() + interval '1 minute');
select pg_temp.done_at('later', pg_temp.id('time_bill'), pg_temp.bkk_today() + interval '2 minutes');

select is(pg_temp.done_entry(pg_temp.id('yesterday')), null, '7: done at 23:59 yesterday (Bangkok) is not in the list');
select isnt(pg_temp.done_entry(pg_temp.id('early')), null, '7: done at 00:01 today (Bangkok) is in the list');
select is((pg_temp.done_entry(pg_temp.id('early')) ->> 'done_at')::timestamptz, pg_temp.bkk_today() + interval '1 minute',
  '7: done_at is the time of the done event');

-- Done through the function now: newest first.
select pg_temp.new_order('now');
select pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('now'), 'pending', 'done');
select is(
  array(select (e ->> 'order_id')::bigint from jsonb_array_elements(pg_temp.done_list() -> 'orders') with ordinality x(e, n)
        where (e ->> 'order_id')::bigint in (pg_temp.id('now'), pg_temp.id('later'), pg_temp.id('early')) order by n),
  array[pg_temp.id('now'), pg_temp.id('later'), pg_temp.id('early')], '7: newest first (now, 00:02, 00:01)');
select is(
  (select bool_and(a >= b) from (
     select (e ->> 'done_at')::timestamptz a, lead((e ->> 'done_at')::timestamptz) over (order by n) b
     from jsonb_array_elements(pg_temp.done_list() -> 'orders') with ordinality x(e, n)) s where b is not null),
  true, '7: the whole list is in done_at order, newest first');

-- done -> cooking leaves the list; done again -> back, with the LATEST done_at.
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('early'), 'done', 'cooking'),
  jsonb_build_object('order_id', pg_temp.id('early'), 'kitchen_status', 'cooking')::text, '7: "ย้อนกลับไปกำลังทำ": done -> cooking');
select is(pg_temp.done_entry(pg_temp.id('early')), null, '7: an order back to cooking is not in the done list');
select is(pg_temp.set_as(pg_temp.kitchen(), pg_temp.id('early'), 'cooking', 'done'),
  jsonb_build_object('order_id', pg_temp.id('early'), 'kitchen_status', 'done')::text, '7: done again');
select is((pg_temp.done_entry(pg_temp.id('early')) ->> 'done_at')::timestamptz, now(),
  '7: done_at is the latest change to done, not the first');

-- Cancelled bills are left out (its order made done directly, then the bill cancelled).
select pg_temp.done_at('x_done', pg_temp.id('time_bill'), now());
select isnt(pg_temp.done_entry(pg_temp.id('x_done')), null, '7: (control) done order of an open bill is listed');
update public.bills set status = 'cancelled', closed_at = now() where id = pg_temp.id('time_bill');
select is(pg_temp.done_entry(pg_temp.id('x_done')), null, '7: a done order of a cancelled bill is not listed');

-- Shape and forbidden keys.
create temp table t62_done on commit drop as select pg_temp.done_list() as j;
select is(array(select jsonb_object_keys(j) order by 1), array['orders', 'server_now'],
  '7: top level has exactly orders and server_now') from t62_done;
select is(array(select jsonb_object_keys(pg_temp.done_entry(pg_temp.id('now'))) order by 1),
  array['customer_label', 'done_at', 'items', 'kitchen_status', 'order_id', 'ordered_at', 'table_kind', 'table_name'],
  '7: an order has the board''s 7 keys + done_at');
select is(array(select jsonb_object_keys(pg_temp.done_entry(pg_temp.id('now')) -> 'items' -> 0) order by 1),
  array['cancelled', 'dining', 'item_name', 'note', 'options', 'quantity', 'variant_name'],
  '7: an item has the board''s 7 keys');
select is(pg_temp.done_entry(pg_temp.id('now')) - 'ordered_at' - 'done_at',
  jsonb_build_object('order_id', pg_temp.id('now'), 'table_name', 't62-now', 'table_kind', 'dine_in',
    'customer_label', null, 'kitchen_status', 'done', 'items', jsonb_build_array(jsonb_build_object(
      'item_name', 'กะเพรา', 'variant_name', 'หมูสับ', 'options', '[]'::jsonb, 'quantity', 1,
      'dining', 'dine_in', 'note', null, 'cancelled', false))),
  '7: the entry of "now"');
select ok(
  pg_temp.all_keys((select j from t62_done)) <@ array[
    'orders', 'server_now', 'order_id', 'table_name', 'table_kind', 'customer_label', 'ordered_at', 'kitchen_status', 'done_at', 'items',
    'item_name', 'variant_name', 'options', 'quantity', 'dining', 'note', 'cancelled'],
  '7: every key anywhere is one of the 17 allowed keys');
select is(
  (select count(*)::int from t62_done, jsonb_path_query(j, 'strict $.**') as v,
        lateral jsonb_each(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as e
   where jsonb_typeof(e.value) = 'number' and e.key not in ('order_id', 'quantity')),
  0, '7: the only numbers are order_id and quantity');
select is((select j::text ~ '(T62 Kitchen|T62 Manager|T62 Waiter|secret reason|actor|reason)' from t62_done), false,
  '7: no staff name, actor or reason in the text');
select is((select count(*)::int from jsonb_array_elements((select j from t62_done) -> 'orders') e
           where e ->> 'kitchen_status' <> 'done'), 0, '7: done orders only');

-- At most 50 (55 more done today).
insert into public.tables (name, kind, sort_order) values ('t62-cap', 'dine_in', 972);
insert into public.bills (table_id, status) select id, 'open' from public.tables where name = 't62-cap';
select pg_temp.save('cap_bill', (select b.id from public.bills b join public.tables t on t.id = b.table_id where t.name = 't62-cap'));
select count(pg_temp.done_at('cap' || g, pg_temp.id('cap_bill'), pg_temp.bkk_today() + make_interval(secs => 10 + g)))
from generate_series(1, 55) g;
select is(jsonb_array_length(pg_temp.done_list() -> 'orders'), 50, '7: at most 50 orders');
select isnt(pg_temp.done_entry(pg_temp.id('now')), null, '7: the newest are kept (the one done now)');
select is(pg_temp.done_entry(pg_temp.id('cap1')), null, '7: the oldest are cut (cap1, 00:00:11)');

-- No data change by kitchen_get_done.
select pg_temp.save('ev_total', (select count(*) from public.status_events));
select pg_temp.save('sig_total', (select count(*) from public.kitchen_board_signals));
select is(pg_temp.as_user(pg_temp.kitchen(), 'select jsonb_typeof(public.kitchen_get_done())'), 'object', '7: call');
select is((select count(*) from public.status_events), pg_temp.id('ev_total'), '7: kitchen_get_done logs nothing (6ง)');
select is((select count(*) from public.kitchen_board_signals), pg_temp.id('sig_total'), '7: and makes no signal');
select is(
  (select prosrc ~* '(insert |update |delete |for update|for share|lock table)' from pg_proc where oid = 'public.kitchen_get_done()'::regprocedure),
  false, '7: kitchen_get_done has no write and no lock');

-- The board does not show done orders (T6.1, unchanged).
select is(
  (select count(*)::int from jsonb_array_elements(
     (pg_temp.as_user(pg_temp.kitchen(), 'select public.kitchen_get_board()::text'))::jsonb -> 'orders') e
   where (e ->> 'order_id')::bigint = pg_temp.id('now')),
  0, '7: a done order is not on the board');

select * from finish();
rollback;
