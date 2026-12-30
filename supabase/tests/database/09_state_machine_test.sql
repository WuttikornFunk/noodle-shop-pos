-- T3.9: the state machine of bills, kitchen orders, dishes and payments, and
-- the "copies are never edited" rules (RED). The code comes in T3.10.
-- Run with: npm run test:db
--
-- Rules agreed with the owner:
--
--   bills.status
--     open -> paid       only when the bill has a payment that is not voided
--                        (record_payment inserts the payment first, then
--                        updates the bill)
--     open -> cancelled  manager only, with a reason (SPEC 5); the dishes in
--                        the bill are not touched
--     paid -> open       only when no live payment is left (a manager voids
--                        the payment, C11)
--     cancelled -> any   never (final); every other change: never
--     closed_at follows the existing check (paid / cancelled set, open empty)
--
--   orders.kitchen_status (owner's choices 1ก and 2ก)
--     forward:   pending -> cooking, pending -> done (skip), cooking -> done
--     back one:  done -> cooking, cooking -> pending
--     never:     done -> pending (two steps back), the same status again
--     who:       an active kitchen or manager account (not a waiter), also
--                after the bill is paid (food may be finished after paying),
--                but not when the bill is cancelled
--
--   order_items.status
--     active -> cancelled  an active waiter or manager, with a reason (C2:
--                          any time); cancelled_after_cooking = true when the
--                          order's kitchen_status is not 'pending' at that
--                          moment; the bill must still be open (a dish in a
--                          paid bill cannot be cancelled: void the payment
--                          first, SPEC 5)
--     cancelled -> active  never
--
--   payments: voided once, by an active manager with a reason (C11). The
--     bill must be paid and goes back to open. If the table already has
--     another open bill (new customers ordered after paying) the void is
--     rejected with table_has_open_bill (known phase 1 limit, C11: the
--     manager fixes it in the database; the full button is phase 2).
--
--   Copies are never edited (SPEC 5, prices copied at sale time):
--     order_items: only the status / cancel columns change; order_id,
--       menu_item_id, variant_id, item_name, variant_name, quantity,
--       dining, note never change (except menu_item_id / variant_id emptied
--       by ON DELETE SET NULL when the menu row is deleted)
--     order_item_options, order_item_prices: never change (except
--       option_id emptied by its foreign key)
--     orders: only kitchen_status changes
--     payments: only the one-time void (void columns from empty to filled)
--   Nothing is added to a bill that is not open (orders, dishes, options,
--   prices, payments), enforced on the tables, not only in place_order.
--   payments.voided_by_name (copy of the voiding manager's name, noted in
--   T4.2) is added and is part of the void check.
--
-- Every rule above is enforced by triggers on the tables for EVERY role
-- (postgres included), rejecting with a fixed reason code (P0001).
--
-- Internal functions for the valid changes (security invoker,
-- search_path = '', no execute for public / anon / authenticated; T4.3,
-- T6.2 and T7.x wrap them after checking who is calling). Each one logs
-- status_events (from / to, reason, actor_id, actor_name). Checks run in
-- this order: (1) request format (22023) -> (2) lock, the row exists ->
-- (3) state -> (4) who -> (5) write.
--
--   set_kitchen_status(p_order_id bigint, p_to text, p_staff_user_id uuid)
--     locks the bill FOR SHARE, then the order FOR UPDATE (two kitchen
--     screens pressing at once, T6.2)
--   cancel_order_item(p_order_item_id bigint, p_reason text, p_staff_user_id uuid)
--     locks the bill FOR UPDATE first (cancel vs payment, as in place_order),
--     then the dish
--   cancel_order(p_order_id bigint, p_reason text, p_staff_user_id uuid)
--     returns integer: how many dishes were cancelled; cancels every active
--     dish of the order with the same reason (bill locked first)
--   cancel_bill(p_bill_id bigint, p_reason text, p_staff_user_id uuid)
--     manager only; locks the bill
--   void_payment(p_payment_id bigint, p_reason text, p_staff_user_id uuid)
--     manager only; locks the table, then the bill, then the payment
--
-- Reason codes (the whole error message is exactly one code):
--   22023  invalid_reason        reason null, empty or whitespace only
--          invalid_kitchen_status  p_to not pending / cooking / done (or null)
--   P0001  bill_not_found, order_not_found, order_item_not_found,
--          payment_not_found     unknown or null id
--          staff_not_allowed     not an active account with the right role
--          bill_not_open         cancel a dish / order / bill, or add
--                                anything, when the bill is not open
--          bill_not_paid         void a payment whose bill is not paid
--          bill_cancelled        kitchen change, or any bill change, on a
--                                cancelled bill
--          bill_has_no_payment   bill marked paid without a live payment
--          bill_has_live_payment paid bill reopened while a live payment exists
--          bill_status_transition_not_allowed  paid -> cancelled
--          kitchen_status_transition_not_allowed  not in the list above
--                                (also a new order that does not start pending)
--          item_already_cancelled  cancel again / edit a cancelled dish
--          item_status_transition_not_allowed  cancelled -> active, or a new
--                                dish that does not start active
--          cancelled_after_cooking_required  dish cancelled after the
--                                kitchen started without the flag
--          order_already_cancelled  cancel_order with no active dish left
--          payment_already_voided  void again / edit a voided payment /
--                                insert a payment already voided
--          table_has_open_bill   void while the table has another open bill
--          copy_is_immutable     a copied / fixed column was changed
--          bill_delete_forbidden TRUNCATE bills (T4.1 follow-up, T3.10)
--
-- Expected money values are literals from SPEC.md section 6 ("ฉบับยืนยัน
-- แล้ว 14 พ.ย. 2026"), with the source in a comment; never computed here.
--   Bill A = กะเพรา หมูสับ x2 + ชาไทย = 60 x 2 + 25 = 145  (SPEC 6.6, 6.5)
--   A without ชาไทย = 120; A without กะเพรา หมูสับ x2 = 25
-- Bills are created with public.place_order and paid with
-- public.record_payment, each on its own test table.
--
-- pgTAP notes (same as 07 / 08): every call goes through pg_temp.attempt,
-- which catches errors so each case fails on its own while the functions do
-- not exist. pg_temp.reject also compares a snapshot of every order / bill /
-- payment / log row before and after (SPEC 10: look at the data after
-- the attempt), so "rejected" always means "nothing changed".
--
-- Not tested here (two real connections, npm run test:integration,
-- tests/integration/order-payment-race.int.test.ts): cancelling a dish while
-- a payment is being recorded, and two kitchen screens pressing at once.
--
-- This file is expected to FAIL until T3.10.
begin;
select plan(149);

-- ---------------------------------------------------------------------------
-- Fixtures: staff (T1.3). Rolled back with the test.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('39393939-0000-0000-0000-000000000001', 't39-waiter@test.local'),
  ('39393939-0000-0000-0000-000000000002', 't39-manager@test.local'),
  ('39393939-0000-0000-0000-000000000003', 't39-kitchen@test.local'),
  ('39393939-0000-0000-0000-000000000004', 't39-inactive-manager@test.local'),
  ('39393939-0000-0000-0000-000000000005', 't39-not-staff@test.local'),
  ('39393939-0000-0000-0000-000000000006', 't39-inactive-kitchen@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('39393939-0000-0000-0000-000000000001', 'waiter',  'T39 Waiter',            true),
  ('39393939-0000-0000-0000-000000000002', 'manager', 'T39 Manager',           true),
  ('39393939-0000-0000-0000-000000000003', 'kitchen', 'T39 Kitchen',           true),
  ('39393939-0000-0000-0000-000000000004', 'manager', 'T39 Inactive Manager',  false),
  ('39393939-0000-0000-0000-000000000006', 'kitchen', 'T39 Inactive Kitchen',  false);
-- ...0005 is a logged-in user with NO staff row.

-- ---------------------------------------------------------------------------
-- Helpers (pg_temp). Look-ups raise when the name is not found exactly once,
-- so a typo can never make a rejection test pass.
-- ---------------------------------------------------------------------------
create function pg_temp.s(p_who text) returns uuid
language sql immutable as $$
  select (case p_who
    when 'waiter'           then '39393939-0000-0000-0000-000000000001'
    when 'manager'          then '39393939-0000-0000-0000-000000000002'
    when 'kitchen'          then '39393939-0000-0000-0000-000000000003'
    when 'inactive_manager' then '39393939-0000-0000-0000-000000000004'
    when 'not_staff'        then '39393939-0000-0000-0000-000000000005'
    when 'inactive_kitchen' then '39393939-0000-0000-0000-000000000006'
  end)::uuid
$$;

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

create function pg_temp.table_id(p_table text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.tables where name = p_table;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: table % not found exactly once', p_table;
end $$;

-- An id stored with set_config, or null if nothing was stored yet.
create function pg_temp.cur(p_name text) returns bigint
language sql as $$
  select nullif(current_setting(p_name, true), '')::bigint
$$;

create function pg_temp.line(p_item text, p_variant text, p_quantity integer) returns jsonb
language sql as $$
  select jsonb_build_object('item_id',    pg_temp.item_id(p_item),
                            'variant_id', pg_temp.variant_id(p_item, p_variant),
                            'options',    '[]'::jsonb,
                            'quantity',   p_quantity)
$$;

-- Lines of bill A: กะเพรา หมูสับ x2 + ชาไทย   (SPEC 6.6, 6.5 -> 145)
create function pg_temp.lines_a() returns jsonb
language sql as $$
  select jsonb_build_array(pg_temp.line('กะเพรา', 'หมูสับ', 2),
                           pg_temp.line('ชาไทย', 'ราคาเดียว', 1))
$$;

-- A new test table with one customer order (lines of bill A) placed by
-- place_order. Returns the bill id.
create function pg_temp.fresh_bill(p_table text) returns bigint
language plpgsql as $$
declare v_table bigint; v_bill bigint;
begin
  insert into public.tables (name, kind) values (p_table, 'dine_in')
  returning id into v_table;
  select po.bill_id into strict v_bill from public.place_order(v_table, pg_temp.lines_a()) po;
  return v_bill;
end $$;

-- The first order of a bill: the one placed by fresh_bill. (The first,
-- not "the only": while the code is missing, a rejection case that wrongly
-- succeeds may add a second order, and that must fail its own test, not
-- stop the whole file.)
create function pg_temp.order_of(p_bill bigint) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select min(id) into v from public.orders where bill_id = p_bill;
  if v is null then
    raise exception 'test data: bill % has no order', p_bill;
  end if;
  return v;
end $$;

-- A dish of a bill by its copied name.
create function pg_temp.dish(p_bill bigint, p_item text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select i.id into strict v
  from public.order_items i join public.orders o on o.id = i.order_id
  where o.bill_id = p_bill and i.item_name = p_item;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: dish % in bill % not found exactly once', p_item, p_bill;
end $$;

-- The live (not voided) payment of a bill.
create function pg_temp.live_payment(p_bill bigint) returns bigint
language sql as $$
  select p.id from public.payments p where p.bill_id = p_bill and p.voided_at is null
$$;

-- Pays a bill in cash with exactly its total (record_payment, T3.6).
create function pg_temp.pay_exact(p_bill bigint, p_total integer) returns text
language plpgsql as $$
begin
  perform * from public.record_payment(p_bill, 'cash', p_total,
                                       pg_temp.s('waiter'), p_total);
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

-- Every row the state machine can touch, in one text (md5 per table).
create function pg_temp.snapshot() returns text
language plpgsql as $$
begin
  return format('bills=%s orders=%s items=%s options=%s prices=%s payments=%s events=%s',
    md5(coalesce((select string_agg(t::text, ';' order by t.id) from public.bills t), '')),
    md5(coalesce((select string_agg(t::text, ';' order by t.id) from public.orders t), '')),
    md5(coalesce((select string_agg(t::text, ';' order by t.id) from public.order_items t), '')),
    md5(coalesce((select string_agg(t::text, ';' order by t.id) from public.order_item_options t), '')),
    md5(coalesce((select string_agg(t::text, ';' order by t.order_item_id) from public.order_item_prices t), '')),
    md5(coalesce((select string_agg(t::text, ';' order by t.id) from public.payments t), '')),
    md5(coalesce((select string_agg(t::text, ';' order by t.id) from public.status_events t), '')));
end $$;

-- Runs one SQL statement. Returns 'ok' (or 'ok <first value>' when a
-- SELECT returns a non-empty value) or '<SQLSTATE> <message>'.
-- A caught error rolls back what the statement did (subtransaction).
-- Only a SELECT is run with INTO: plpgsql raises 42601 for EXECUTE ... INTO
-- of an INSERT / UPDATE / DELETE without RETURNING, even when it succeeded.
create function pg_temp.attempt(p_sql text) returns text
language plpgsql as $$
declare v text;
begin
  if p_sql ~* '^\s*select\M' then
    execute p_sql into v;
  else
    execute p_sql;
  end if;
  return 'ok' || coalesce(' ' || nullif(v, ''), '');
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;

-- A statement that must be rejected: its result, plus a complaint if any
-- row of any state machine table differs afterwards. Whatever happened is
-- then rolled back (the block ends with an error that is caught here;
-- plpgsql variables keep their values), so a statement that wrongly
-- succeeds fails only its own test and cannot change the data later tests
-- use.
create function pg_temp.reject(p_sql text) returns text
language plpgsql as $$
declare v_before text := pg_temp.snapshot(); v_result text; v_after text;
begin
  begin
    v_result := pg_temp.attempt(p_sql);
    v_after := pg_temp.snapshot();
    raise exception using errcode = 'P0039', message = 't39_undo';
  exception when sqlstate 'P0039' then
    null;
  end;
  if v_after <> v_before then
    v_result := v_result || ' / rows changed';
  end if;
  return v_result;
end $$;

-- SQL text of each function call (null arguments become NULL).
create function pg_temp.q_kitchen(p_order bigint, p_to text, p_staff uuid) returns text
language sql as $$
  select format('select public.set_kitchen_status(%s, %L, %L)',
                coalesce(p_order::text, 'null'), p_to, p_staff)
$$;
create function pg_temp.q_cancel_item(p_item bigint, p_reason text, p_staff uuid) returns text
language sql as $$
  select format('select public.cancel_order_item(%s, %L, %L)',
                coalesce(p_item::text, 'null'), p_reason, p_staff)
$$;
create function pg_temp.q_cancel_order(p_order bigint, p_reason text, p_staff uuid) returns text
language sql as $$
  select format('select public.cancel_order(%s, %L, %L)',
                coalesce(p_order::text, 'null'), p_reason, p_staff)
$$;
create function pg_temp.q_cancel_bill(p_bill bigint, p_reason text, p_staff uuid) returns text
language sql as $$
  select format('select public.cancel_bill(%s, %L, %L)',
                coalesce(p_bill::text, 'null'), p_reason, p_staff)
$$;
create function pg_temp.q_void(p_payment bigint, p_reason text, p_staff uuid) returns text
language sql as $$
  select format('select public.void_payment(%s, %L, %L)',
                coalesce(p_payment::text, 'null'), p_reason, p_staff)
$$;

-- 'status closed=<true|false>' of one bill.
create function pg_temp.bill_state(p_bill bigint) returns text
language sql as $$
  select format('%s closed=%s', b.status, (b.closed_at is not null)::text)
  from public.bills b where b.id = p_bill
$$;

-- The status_events of one entity, oldest first:
-- 'from>to reason=<r> by=<actor_name>' joined by '; '.
create function pg_temp.events(p_type text, p_id bigint) returns text
language sql as $$
  select coalesce(string_agg(format('%s>%s reason=%s by=%s',
           coalesce(e.from_status, 'null'), e.to_status,
           coalesce(e.reason, 'null'), coalesce(e.actor_name, 'null')),
           '; ' order by e.id), '<none>')
  from public.status_events e
  where e.entity_type = p_type and e.entity_id = p_id
$$;

-- The last status_event of one entity, with the actor id.
create function pg_temp.last_event(p_type text, p_id bigint) returns text
language sql as $$
  select format('%s>%s reason=%s actor=%s/%s',
           coalesce(e.from_status, 'null'), e.to_status, coalesce(e.reason, 'null'),
           coalesce(e.actor_id::text, 'null'), coalesce(e.actor_name, 'null'))
  from public.status_events e
  where e.entity_type = p_type and e.entity_id = p_id
  order by e.id desc limit 1
$$;

-- One dish: status, reason, who, flag, cancelled_at set.
create function pg_temp.dish_state(p_item bigint) returns text
language sql as $$
  select format('%s reason=%s by=%s/%s after_cooking=%s at=%s',
           i.status, coalesce(i.cancel_reason, 'null'),
           coalesce(i.cancelled_by::text, 'null'), coalesce(i.cancelled_by_name, 'null'),
           i.cancelled_after_cooking::text, (i.cancelled_at is not null)::text)
  from public.order_items i where i.id = p_item
$$;

-- One payment's void columns. voided_by_name is read through to_jsonb so
-- that this file runs (and fails case by case) before the column exists.
create function pg_temp.void_state(p_payment bigint) returns text
language sql as $$
  select format('voided=%s by=%s/%s reason=%s',
           (p.voided_at is not null)::text, coalesce(p.voided_by::text, 'null'),
           coalesce(to_jsonb(p) ->> 'voided_by_name', 'null'), coalesce(p.void_reason, 'null'))
  from public.payments p where p.id = p_payment
$$;

-- ---------------------------------------------------------------------------
-- Fixture bills (each on its own new table, rolled back with the test)
-- ---------------------------------------------------------------------------
select set_config('t39.paid',      pg_temp.fresh_bill('T39 PAID')::text, true);      -- paid below
select set_config('t39.open',      pg_temp.fresh_bill('T39 OPEN')::text, true);      -- stays open
select set_config('t39.cancelled', pg_temp.fresh_bill('T39 CANCELLED')::text, true); -- cancelled below
select set_config('t39.kitchen',   pg_temp.fresh_bill('T39 KITCHEN')::text, true);
select set_config('t39.dish',      pg_temp.fresh_bill('T39 DISH')::text, true);
select set_config('t39.flag',      pg_temp.fresh_bill('T39 FLAG')::text, true);
select set_config('t39.corder',    pg_temp.fresh_bill('T39 CORDER')::text, true);
select set_config('t39.cpart',     pg_temp.fresh_bill('T39 CPART')::text, true);
select set_config('t39.void',      pg_temp.fresh_bill('T39 VOID')::text, true);
select set_config('t39.void2',     pg_temp.fresh_bill('T39 VOID2')::text, true);
select set_config('t39.busy',      pg_temp.fresh_bill('T39 BUSY')::text, true);
select set_config('t39.unpaid',    pg_temp.fresh_bill('T39 UNPAID')::text, true);
select set_config('t39.copy',      pg_temp.fresh_bill('T39 COPY')::text, true);
select set_config('t39.menu',      pg_temp.fresh_bill('T39 MENU')::text, true);

-- Preconditions: every fixture bill is bill A = 145 and open.
select is(
  (select string_agg(distinct format('%s/%s', b.status, public.bill_total(b.id)), ',')
   from public.bills b join public.tables t on t.id = b.table_id
   where t.name like 'T39 %'),
  -- SPEC 6.6 กะเพรา หมูสับ 60 x 2 = 120; SPEC 6.5 ชาไทย 25; 120 + 25 = 145
  'open/145',
  'precondition: every fixture bill is open with total 145');

-- ===========================================================================
-- Structure
-- ===========================================================================
select has_function('public', 'set_kitchen_status', array['bigint', 'text', 'uuid'],
  'public.set_kitchen_status(bigint, text, uuid) exists');
select has_function('public', 'cancel_order_item', array['bigint', 'text', 'uuid'],
  'public.cancel_order_item(bigint, text, uuid) exists');
select has_function('public', 'cancel_order', array['bigint', 'text', 'uuid'],
  'public.cancel_order(bigint, text, uuid) exists');
select has_function('public', 'cancel_bill', array['bigint', 'text', 'uuid'],
  'public.cancel_bill(bigint, text, uuid) exists');
select has_function('public', 'void_payment', array['bigint', 'text', 'uuid'],
  'public.void_payment(bigint, text, uuid) exists');

select is(
  (select string_agg(format('%s(%s) -> %s secdef=%s config=%s', p.proname,
            pg_get_function_arguments(p.oid), pg_get_function_result(p.oid),
            p.prosecdef::text, p.proconfig), ' | ' order by p.proname)
   from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.proname in ('set_kitchen_status', 'cancel_order_item', 'cancel_order',
                       'cancel_bill', 'void_payment')),
  'cancel_bill(p_bill_id bigint, p_reason text, p_staff_user_id uuid) -> void secdef=false config={"search_path=\"\""}'
  || ' | cancel_order(p_order_id bigint, p_reason text, p_staff_user_id uuid) -> integer secdef=false config={"search_path=\"\""}'
  || ' | cancel_order_item(p_order_item_id bigint, p_reason text, p_staff_user_id uuid) -> void secdef=false config={"search_path=\"\""}'
  || ' | set_kitchen_status(p_order_id bigint, p_to text, p_staff_user_id uuid) -> void secdef=false config={"search_path=\"\""}'
  || ' | void_payment(p_payment_id bigint, p_reason text, p_staff_user_id uuid) -> void secdef=false config={"search_path=\"\""}',
  'the five functions: arguments, results, security invoker, search_path = '''' (one of each)');

select has_column('public', 'payments', 'voided_by_name',
  'payments.voided_by_name exists (copy of the voiding manager''s name)');

-- ===========================================================================
-- Bills: open -> paid, and paying twice
-- ===========================================================================
select is(pg_temp.pay_exact(pg_temp.cur('t39.paid'), 145), 'ok',
  'open -> paid through record_payment (145, SPEC 6.6 + 6.5)');
select is(pg_temp.bill_state(pg_temp.cur('t39.paid')), 'paid closed=true',
  'the bill is paid with closed_at set');
select is(
  pg_temp.reject(format('select * from public.record_payment(%s, %L, 145, %L, 145)',
    pg_temp.cur('t39.paid'), 'cash', pg_temp.s('waiter'))),
  'P0001 bill_not_open',
  'paying a paid bill again -> bill_not_open (as in 08), nothing changes');

-- Direct writes that would mark a bill paid without a payment.
select is(
  pg_temp.reject(format('update public.bills set status = %L, closed_at = now() where id = %s',
    'paid', pg_temp.cur('t39.open'))),
  'P0001 bill_has_no_payment',
  'UPDATE an open bill to paid with no payment (even as postgres) -> bill_has_no_payment');
select is(
  pg_temp.reject(format('insert into public.bills (table_id, status, closed_at) values (%s, %L, now())',
    pg_temp.table_id('T39 OPEN'), 'paid')),
  'P0001 bill_has_no_payment',
  'INSERT a bill that is already paid (no payment can exist) -> bill_has_no_payment');

-- ===========================================================================
-- Bills: cancel (manager, reason)
-- ===========================================================================
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), 'ลูกค้าไม่มา', pg_temp.s('waiter'))),
  'P0001 staff_not_allowed',
  'a waiter cannot cancel a bill (SPEC 5: manager only) -> staff_not_allowed');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), 'ลูกค้าไม่มา', pg_temp.s('kitchen'))),
  'P0001 staff_not_allowed',
  'the kitchen cannot cancel a bill -> staff_not_allowed');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), 'ลูกค้าไม่มา', pg_temp.s('inactive_manager'))),
  'P0001 staff_not_allowed',
  'a deactivated manager cannot cancel a bill -> staff_not_allowed');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), 'ลูกค้าไม่มา', null)),
  'P0001 staff_not_allowed',
  'no staff id -> staff_not_allowed');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), null, pg_temp.s('manager'))),
  '22023 invalid_reason',
  'cancel a bill without a reason (null) -> invalid_reason');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), '', pg_temp.s('manager'))),
  '22023 invalid_reason',
  'cancel a bill with an empty reason -> invalid_reason');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), E'  \t\n ', pg_temp.s('manager'))),
  '22023 invalid_reason',
  'cancel a bill with a whitespace-only reason -> invalid_reason');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill((select max(id) + 1000 from public.bills), 'x', pg_temp.s('manager'))),
  'P0001 bill_not_found',
  'cancel an unknown bill -> bill_not_found');

select is(
  pg_temp.attempt(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), 'ลูกค้าไม่มา', pg_temp.s('manager'))),
  'ok',
  'a manager cancels an open bill with a reason');
select is(pg_temp.bill_state(pg_temp.cur('t39.cancelled')), 'cancelled closed=true',
  'the cancelled bill has closed_at set');
select is(pg_temp.last_event('bill', pg_temp.cur('t39.cancelled')),
  'open>cancelled reason=ลูกค้าไม่มา actor=39393939-0000-0000-0000-000000000002/T39 Manager',
  'status_events: open -> cancelled with the reason and the manager (C3)');
select is(
  (select format('active=%s total=%s',
     (select count(*) from public.order_items i join public.orders o on o.id = i.order_id
      where o.bill_id = pg_temp.cur('t39.cancelled') and i.status = 'active'),
     public.bill_total(pg_temp.cur('t39.cancelled')))),
  -- the two dishes of bill A are untouched: 145 (SPEC 6.6 + 6.5)
  'active=2 total=145',
  'cancelling a bill does not touch its dishes');

select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.paid'), 'x', pg_temp.s('manager'))),
  'P0001 bill_not_open',
  'a manager cannot cancel a paid bill -> bill_not_open');
select is(
  pg_temp.reject(pg_temp.q_cancel_bill(pg_temp.cur('t39.cancelled'), 'x', pg_temp.s('manager'))),
  'P0001 bill_not_open',
  'cancelling a cancelled bill again -> bill_not_open');

-- Direct writes on bills (every role, postgres included).
select is(
  pg_temp.reject(format('update public.bills set status = %L, closed_at = null where id = %s',
    'open', pg_temp.cur('t39.cancelled'))),
  'P0001 bill_cancelled',
  'UPDATE a cancelled bill back to open -> bill_cancelled');
select is(
  pg_temp.reject(format('update public.bills set status = %L where id = %s',
    'paid', pg_temp.cur('t39.cancelled'))),
  'P0001 bill_cancelled',
  'UPDATE a cancelled bill to paid -> bill_cancelled');
select is(
  pg_temp.reject(format('update public.bills set customer_label = %L where id = %s',
    'แก้หลังยกเลิก', pg_temp.cur('t39.cancelled'))),
  'P0001 bill_cancelled',
  'UPDATE any column of a cancelled bill -> bill_cancelled (final)');
select is(
  pg_temp.reject(format('update public.bills set status = %L where id = %s',
    'cancelled', pg_temp.cur('t39.paid'))),
  'P0001 bill_status_transition_not_allowed',
  'UPDATE a paid bill to cancelled -> bill_status_transition_not_allowed');
select is(
  pg_temp.reject(format('update public.bills set status = %L, closed_at = null where id = %s',
    'open', pg_temp.cur('t39.paid'))),
  'P0001 bill_has_live_payment',
  'UPDATE a paid bill back to open while its payment is live -> bill_has_live_payment');
select is(
  pg_temp.reject('truncate public.bills cascade'),
  'P0001 bill_delete_forbidden',
  'TRUNCATE bills is rejected even as postgres (bill_delete_forbidden, T4.1 follow-up)');

-- ===========================================================================
-- Nothing is added to a bill that is not open (T3.9; on the tables)
-- ===========================================================================
select is(
  pg_temp.reject(format('insert into public.orders (bill_id, source) values (%s, %L)',
    pg_temp.cur('t39.paid'), 'customer')),
  'P0001 bill_not_open',
  'INSERT an order into a paid bill -> bill_not_open');
select is(
  pg_temp.reject(format('insert into public.orders (bill_id, source) values (%s, %L)',
    pg_temp.cur('t39.cancelled'), 'customer')),
  'P0001 bill_not_open',
  'INSERT an order into a cancelled bill -> bill_not_open');
select is(
  pg_temp.reject(format(
    'insert into public.order_items (order_id, item_name, variant_name, quantity) values (%s, %L, %L, 1)',
    pg_temp.order_of(pg_temp.cur('t39.paid')), 'T39 เพิ่มเข้าบิลจ่ายแล้ว', 'ราคาเดียว')),
  'P0001 bill_not_open',
  'INSERT a dish into an order of a paid bill -> bill_not_open');
select is(
  pg_temp.reject(format(
    'insert into public.order_item_options (order_item_id, group_name, option_name, quantity) values (%s, %L, %L, 1)',
    pg_temp.dish(pg_temp.cur('t39.paid'), 'กะเพรา'), 'ไข่', 'ไข่ดาว')),
  'P0001 bill_not_open',
  'INSERT an option for a dish of a paid bill -> bill_not_open');
select is(
  pg_temp.reject(format(
    'insert into public.payments (bill_id, method, amount_due, received_by, received_by_name) values (%s, %L, 145, %L, %L)',
    pg_temp.cur('t39.cancelled'), 'transfer', pg_temp.s('waiter'), 'T39 Waiter')),
  'P0001 bill_not_open',
  'INSERT a payment for a cancelled bill -> bill_not_open');
select is(
  pg_temp.reject(format(
    'insert into public.orders (bill_id, source, kitchen_status) values (%s, %L, %L)',
    pg_temp.cur('t39.open'), 'customer', 'done')),
  'P0001 kitchen_status_transition_not_allowed',
  'INSERT a new order that does not start pending -> kitchen_status_transition_not_allowed');
select is(
  pg_temp.reject(format(
    'insert into public.order_items (order_id, item_name, variant_name, quantity, status, cancel_reason,'
    ' cancelled_by, cancelled_by_name, cancelled_at) values (%s, %L, %L, 1, %L, %L, %L, %L, now())',
    pg_temp.order_of(pg_temp.cur('t39.open')), 'T39 ยกเลิกตั้งแต่ต้น', 'ราคาเดียว', 'cancelled',
    'x', pg_temp.s('waiter'), 'T39 Waiter')),
  'P0001 item_status_transition_not_allowed',
  'INSERT a new dish that is already cancelled -> item_status_transition_not_allowed');

-- C8: ordering at the paid bill's table opens a NEW bill.
select set_config('t39.paid_next',
  (select po.bill_id::text from public.place_order(pg_temp.table_id('T39 PAID'),
     jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', 1))) po), true);
select is(
  format('new_bill=%s new=%s old=%s total=%s',
    (pg_temp.cur('t39.paid_next') <> pg_temp.cur('t39.paid'))::text,
    pg_temp.bill_state(pg_temp.cur('t39.paid_next')),
    pg_temp.bill_state(pg_temp.cur('t39.paid')),
    public.bill_total(pg_temp.cur('t39.paid_next'))),
  -- SPEC 6.5 ชาไทย 25
  'new_bill=true new=open closed=false old=paid closed=true total=25',
  'C8: place_order at a table whose last bill is paid opens a new bill');

-- ===========================================================================
-- Kitchen status: every pair of the 3 x 3 (one order, walked through)
-- ===========================================================================
select set_config('t39.korder', pg_temp.order_of(pg_temp.cur('t39.kitchen'))::text, true);

select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'pending', pg_temp.s('kitchen'))),
  'P0001 kitchen_status_transition_not_allowed', 'kitchen: pending -> pending is rejected');
select is(pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', pg_temp.s('kitchen'))),
  'ok', 'kitchen: pending -> cooking (kitchen account)');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', pg_temp.s('kitchen'))),
  'P0001 kitchen_status_transition_not_allowed', 'kitchen: cooking -> cooking is rejected');
select is(pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'done', pg_temp.s('manager'))),
  'ok', 'kitchen: cooking -> done (manager account)');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'done', pg_temp.s('kitchen'))),
  'P0001 kitchen_status_transition_not_allowed', 'kitchen: done -> done is rejected');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'pending', pg_temp.s('kitchen'))),
  'P0001 kitchen_status_transition_not_allowed', 'kitchen: done -> pending (two steps back) is rejected');
select is(pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', pg_temp.s('kitchen'))),
  'ok', 'kitchen: done -> cooking (one step back)');
select is(pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'pending', pg_temp.s('kitchen'))),
  'ok', 'kitchen: cooking -> pending (one step back)');
select is(pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'done', pg_temp.s('kitchen'))),
  'ok', 'kitchen: pending -> done (skipping cooking)');

select is(
  (select kitchen_status from public.orders where id = pg_temp.cur('t39.korder')),
  'done', 'the order ends done');
select is(pg_temp.events('order', pg_temp.cur('t39.korder')),
  'pending>cooking reason=null by=T39 Kitchen; cooking>done reason=null by=T39 Manager; '
  || 'done>cooking reason=null by=T39 Kitchen; cooking>pending reason=null by=T39 Kitchen; '
  || 'pending>done reason=null by=T39 Kitchen',
  'status_events: one event per change with who did it; none for the rejected ones');
select is(
  (select string_agg(distinct e.actor_id::text, ',')
   from public.status_events e
   where e.entity_type = 'order' and e.entity_id = pg_temp.cur('t39.korder')),
  '39393939-0000-0000-0000-000000000002,39393939-0000-0000-0000-000000000003',
  'status_events: actor_id is the kitchen / manager account');

-- Who.
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', pg_temp.s('waiter'))),
  'P0001 staff_not_allowed', 'a waiter cannot change the kitchen status -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', pg_temp.s('inactive_kitchen'))),
  'P0001 staff_not_allowed', 'a deactivated kitchen account -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', pg_temp.s('not_staff'))),
  'P0001 staff_not_allowed', 'a logged-in user who is not staff -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'cooking', null)),
  'P0001 staff_not_allowed', 'no staff id -> staff_not_allowed');

-- Format and unknown order.
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), 'served', pg_temp.s('kitchen'))),
  '22023 invalid_kitchen_status', 'a status other than pending / cooking / done -> invalid_kitchen_status');
select is(pg_temp.reject(pg_temp.q_kitchen(pg_temp.cur('t39.korder'), null, pg_temp.s('kitchen'))),
  '22023 invalid_kitchen_status', 'status null -> invalid_kitchen_status');
select is(pg_temp.reject(pg_temp.q_kitchen((select max(id) + 1000 from public.orders), 'cooking', pg_temp.s('kitchen'))),
  'P0001 order_not_found', 'an unknown order -> order_not_found');

-- Paid and cancelled bills.
select is(
  pg_temp.attempt(pg_temp.q_kitchen(pg_temp.order_of(pg_temp.cur('t39.paid')), 'cooking', pg_temp.s('kitchen'))),
  'ok', 'the kitchen can still change an order of a PAID bill (food finished after paying)');
select is(
  pg_temp.reject(pg_temp.q_kitchen(pg_temp.order_of(pg_temp.cur('t39.cancelled')), 'cooking', pg_temp.s('kitchen'))),
  'P0001 bill_cancelled', 'an order of a cancelled bill -> bill_cancelled');

-- Direct writes on orders.
select is(
  pg_temp.reject(format('update public.orders set kitchen_status = %L where id = %s',
    'pending', pg_temp.cur('t39.korder'))),
  'P0001 kitchen_status_transition_not_allowed',
  'UPDATE done -> pending directly (even as postgres) -> kitchen_status_transition_not_allowed');
select is(
  pg_temp.reject(format('update public.orders set kitchen_status = kitchen_status where id = %s',
    pg_temp.cur('t39.korder'))),
  'P0001 kitchen_status_transition_not_allowed',
  'UPDATE to the same kitchen status directly -> kitchen_status_transition_not_allowed');
select is(
  pg_temp.reject(format('update public.orders set kitchen_status = %L where id = %s',
    'cooking', pg_temp.order_of(pg_temp.cur('t39.cancelled')))),
  'P0001 bill_cancelled',
  'UPDATE the kitchen status of an order in a cancelled bill directly -> bill_cancelled');
select is(
  pg_temp.reject(format('update public.orders set bill_id = %s where id = %s',
    pg_temp.cur('t39.open'), pg_temp.cur('t39.korder'))),
  'P0001 copy_is_immutable',
  'UPDATE orders.bill_id (moving an order) -> copy_is_immutable');
select is(
  pg_temp.reject(format('update public.orders set source = %L, created_by = %L, created_by_name = %L where id = %s',
    'staff', pg_temp.s('waiter'), 'T39 Waiter', pg_temp.cur('t39.korder'))),
  'P0001 copy_is_immutable',
  'UPDATE who placed an order -> copy_is_immutable');

-- ===========================================================================
-- Cancelling a dish (C2: waiter or manager, reason, any time)
-- ===========================================================================
select set_config('t39.tea', pg_temp.dish(pg_temp.cur('t39.dish'), 'ชาไทย')::text, true);

select is(pg_temp.reject(pg_temp.q_cancel_item(pg_temp.cur('t39.tea'), null, pg_temp.s('waiter'))),
  '22023 invalid_reason', 'cancel a dish without a reason (null) -> invalid_reason');
select is(pg_temp.reject(pg_temp.q_cancel_item(pg_temp.cur('t39.tea'), '   ', pg_temp.s('waiter'))),
  '22023 invalid_reason', 'cancel a dish with a reason of spaces only -> invalid_reason');
select is(pg_temp.reject(pg_temp.q_cancel_item(pg_temp.cur('t39.tea'), 'ลูกค้าเปลี่ยนใจ', pg_temp.s('kitchen'))),
  'P0001 staff_not_allowed', 'the kitchen cannot cancel a dish -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_cancel_item(pg_temp.cur('t39.tea'), 'ลูกค้าเปลี่ยนใจ', pg_temp.s('not_staff'))),
  'P0001 staff_not_allowed', 'a user who is not staff cannot cancel a dish -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_cancel_item((select max(id) + 1000 from public.order_items), 'x', pg_temp.s('waiter'))),
  'P0001 order_item_not_found', 'cancel an unknown dish -> order_item_not_found');

select is(pg_temp.attempt(pg_temp.q_cancel_item(pg_temp.cur('t39.tea'), 'ลูกค้าเปลี่ยนใจ', pg_temp.s('waiter'))),
  'ok', 'a waiter cancels ชาไทย with a reason');
select is(public.bill_total(pg_temp.cur('t39.dish')),
  -- 145 - ชาไทย 25 (SPEC 6.5) = 120
  120,
  'the bill total drops from 145 to 120');
select is(pg_temp.dish_state(pg_temp.cur('t39.tea')),
  'cancelled reason=ลูกค้าเปลี่ยนใจ by=39393939-0000-0000-0000-000000000001/T39 Waiter after_cooking=false at=true',
  'the dish keeps its row with reason, who, when; order still pending -> not flagged');
select is(pg_temp.last_event('order_item', pg_temp.cur('t39.tea')),
  'active>cancelled reason=ลูกค้าเปลี่ยนใจ actor=39393939-0000-0000-0000-000000000001/T39 Waiter',
  'status_events: active -> cancelled with reason and the waiter (C3)');
select is(pg_temp.reject(pg_temp.q_cancel_item(pg_temp.cur('t39.tea'), 'อีกครั้ง', pg_temp.s('waiter'))),
  'P0001 item_already_cancelled', 'cancelling the same dish again -> item_already_cancelled');

-- C2 flag: cancelled after the kitchen started. Bill FLAG gets a second
-- order (one ชาไทย); order 1 goes to cooking, order 2 to done.
select set_config('t39.flag_o1', pg_temp.order_of(pg_temp.cur('t39.flag'))::text, true);
select set_config('t39.flag_o2',
  (select po.order_id::text from public.place_order(pg_temp.table_id('T39 FLAG'),
     jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', 1))) po), true);
select is(
  pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.flag_o1'), 'cooking', pg_temp.s('kitchen')))
  || ' / ' ||
  pg_temp.attempt(pg_temp.q_kitchen(pg_temp.cur('t39.flag_o2'), 'done', pg_temp.s('kitchen'))),
  'ok / ok',
  'precondition: order 1 of FLAG is cooking, order 2 is done');
select is(
  pg_temp.attempt(pg_temp.q_cancel_item(
    (select i.id from public.order_items i
     where i.order_id = pg_temp.cur('t39.flag_o1') and i.item_name = 'กะเพรา'),
    'ลูกค้ารอนาน', pg_temp.s('manager'))),
  'ok', 'a manager cancels a dish of an order that is cooking');
select is(
  (select pg_temp.dish_state(i.id) from public.order_items i
   where i.order_id = pg_temp.cur('t39.flag_o1') and i.item_name = 'กะเพรา'),
  'cancelled reason=ลูกค้ารอนาน by=39393939-0000-0000-0000-000000000002/T39 Manager after_cooking=true at=true',
  'C2: cancelled while cooking -> cancelled_after_cooking = true');
select is(
  pg_temp.attempt(pg_temp.q_cancel_item(
    (select i.id from public.order_items i where i.order_id = pg_temp.cur('t39.flag_o2')),
    'ส่งผิดโต๊ะ', pg_temp.s('waiter'))),
  'ok', 'a waiter cancels a dish of an order that is done');
select is(
  (select i.cancelled_after_cooking from public.order_items i
   where i.order_id = pg_temp.cur('t39.flag_o2')),
  true,
  'C2: cancelled when done -> cancelled_after_cooking = true');
select is(public.bill_total(pg_temp.cur('t39.flag')),
  -- order 1: ชาไทย 25 left (กะเพรา หมูสับ x2 = 120 cancelled); order 2: ชาไทย cancelled
  25,
  'FLAG total: only order 1''s ชาไทย (25) is left');

-- Not open bills.
select is(
  pg_temp.reject(pg_temp.q_cancel_item(pg_temp.dish(pg_temp.cur('t39.paid'), 'ชาไทย'),
    'ลูกค้าเปลี่ยนใจ', pg_temp.s('waiter'))),
  'P0001 bill_not_open',
  'cancel a dish of a PAID bill -> bill_not_open (void the payment first, SPEC 5)');
select is(
  pg_temp.reject(pg_temp.q_cancel_item(pg_temp.dish(pg_temp.cur('t39.cancelled'), 'ชาไทย'),
    'ลูกค้าเปลี่ยนใจ', pg_temp.s('manager'))),
  'P0001 bill_not_open',
  'cancel a dish of a cancelled bill -> bill_not_open');

-- Direct writes on order_items.
select is(
  pg_temp.reject(format(
    'update public.order_items set status = %L, cancel_reason = null, cancelled_by = null,'
    ' cancelled_by_name = null, cancelled_at = null, cancelled_after_cooking = false where id = %s',
    'active', pg_temp.cur('t39.tea'))),
  'P0001 item_status_transition_not_allowed',
  'UPDATE a cancelled dish back to active (all fields cleared) -> item_status_transition_not_allowed');
select is(
  pg_temp.reject(format('update public.order_items set cancel_reason = %L where id = %s',
    'เหตุผลใหม่', pg_temp.cur('t39.tea'))),
  'P0001 item_already_cancelled',
  'UPDATE the reason of a cancelled dish -> item_already_cancelled');
select is(
  pg_temp.reject(format(
    'update public.order_items set status = %L, cancel_reason = %L, cancelled_by = %L,'
    ' cancelled_by_name = %L, cancelled_at = now() where id = %s',
    'cancelled', 'x', pg_temp.s('kitchen'), 'T39 Kitchen',
    pg_temp.dish(pg_temp.cur('t39.dish'), 'กะเพรา'))),
  'P0001 staff_not_allowed',
  'UPDATE a dish to cancelled naming a kitchen account -> staff_not_allowed');
select is(
  pg_temp.reject(format(
    'update public.order_items set status = %L, cancel_reason = %L, cancelled_by = %L,'
    ' cancelled_by_name = %L, cancelled_at = now() where id = %s',
    'cancelled', 'x', pg_temp.s('waiter'), 'T39 Waiter',
    pg_temp.dish(pg_temp.cur('t39.paid'), 'กะเพรา'))),
  'P0001 bill_not_open',
  'UPDATE a dish of a paid bill to cancelled -> bill_not_open');
select is(
  pg_temp.reject(format(
    'update public.order_items set status = %L, cancel_reason = %L, cancelled_by = %L,'
    ' cancelled_by_name = %L, cancelled_at = now(), cancelled_after_cooking = false where id = %s',
    'cancelled', 'x', pg_temp.s('waiter'), 'T39 Waiter',
    (select i.id from public.order_items i
     where i.order_id = pg_temp.cur('t39.flag_o1') and i.item_name = 'ชาไทย'))),
  'P0001 cancelled_after_cooking_required',
  'UPDATE a dish of a cooking order to cancelled without the flag -> cancelled_after_cooking_required');

-- ===========================================================================
-- Cancelling a whole order
-- ===========================================================================
select set_config('t39.corder_o', pg_temp.order_of(pg_temp.cur('t39.corder'))::text, true);

select is(pg_temp.reject(pg_temp.q_cancel_order(pg_temp.cur('t39.corder_o'), ' ', pg_temp.s('waiter'))),
  '22023 invalid_reason', 'cancel an order with a blank reason -> invalid_reason');
select is(pg_temp.reject(pg_temp.q_cancel_order(pg_temp.cur('t39.corder_o'), 'สั่งเล่น', pg_temp.s('kitchen'))),
  'P0001 staff_not_allowed', 'the kitchen cannot cancel an order -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_cancel_order((select max(id) + 1000 from public.orders), 'x', pg_temp.s('waiter'))),
  'P0001 order_not_found', 'cancel an unknown order -> order_not_found');
select is(
  pg_temp.reject(pg_temp.q_cancel_order(pg_temp.order_of(pg_temp.cur('t39.paid')), 'x', pg_temp.s('waiter'))),
  'P0001 bill_not_open', 'cancel an order of a paid bill -> bill_not_open');

select is(pg_temp.attempt(pg_temp.q_cancel_order(pg_temp.cur('t39.corder_o'), 'สั่งเล่น', pg_temp.s('waiter'))),
  'ok 2', 'a waiter cancels the whole order: 2 dishes cancelled (SPEC 4.1)');
select is(
  (select format('active=%s cancelled=%s reasons=%s total=%s',
     count(*) filter (where i.status = 'active'), count(*) filter (where i.status = 'cancelled'),
     string_agg(distinct coalesce(i.cancel_reason, 'null'), ','),
     public.bill_total(pg_temp.cur('t39.corder')))
   from public.order_items i where i.order_id = pg_temp.cur('t39.corder_o')),
  'active=0 cancelled=2 reasons=สั่งเล่น total=0',
  'every dish is cancelled with the same reason and the bill total is 0');
select is(
  (select count(*)::int from public.status_events e
   join public.order_items i on i.id = e.entity_id
   where e.entity_type = 'order_item' and i.order_id = pg_temp.cur('t39.corder_o')
     and e.to_status = 'cancelled' and e.reason = 'สั่งเล่น'
     and e.actor_id = pg_temp.s('waiter') and e.actor_name = 'T39 Waiter'),
  2,
  'one status_event per cancelled dish, with reason and the waiter');
select is(pg_temp.reject(pg_temp.q_cancel_order(pg_temp.cur('t39.corder_o'), 'อีกครั้ง', pg_temp.s('waiter'))),
  'P0001 order_already_cancelled', 'cancelling the same order again -> order_already_cancelled');

-- Only the dishes still active are cancelled; an earlier cancel keeps its reason.
select is(
  pg_temp.attempt(pg_temp.q_cancel_item(pg_temp.dish(pg_temp.cur('t39.cpart'), 'ชาไทย'),
    'หมด', pg_temp.s('waiter'))),
  'ok', 'precondition: ชาไทย of CPART is cancelled first');
select is(
  pg_temp.attempt(pg_temp.q_cancel_order(pg_temp.order_of(pg_temp.cur('t39.cpart')), 'ลูกค้ากลับ', pg_temp.s('manager'))),
  'ok 1', 'cancel_order then cancels only the one dish still active');
select is(
  (select string_agg(format('%s=%s', i.item_name, i.cancel_reason), ',' order by i.item_name)
   from public.order_items i where i.order_id = pg_temp.order_of(pg_temp.cur('t39.cpart'))),
  'กะเพรา=ลูกค้ากลับ,ชาไทย=หมด',
  'the dish cancelled earlier keeps its own reason');

-- ===========================================================================
-- Voiding a payment (C11: manager, reason, once)
-- ===========================================================================
select is(pg_temp.pay_exact(pg_temp.cur('t39.void'), 145) || ' / ' || pg_temp.pay_exact(pg_temp.cur('t39.void2'), 145)
          || ' / ' || pg_temp.pay_exact(pg_temp.cur('t39.busy'), 145),
  'ok / ok / ok', 'precondition: VOID, VOID2 and BUSY are paid (145 each)');
select set_config('t39.void_pay', pg_temp.live_payment(pg_temp.cur('t39.void'))::text, true);
select set_config('t39.void2_pay', pg_temp.live_payment(pg_temp.cur('t39.void2'))::text, true);

select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void_pay'), 'กดผิด', pg_temp.s('waiter'))),
  'P0001 staff_not_allowed', 'a waiter cannot void a payment -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void_pay'), 'กดผิด', pg_temp.s('kitchen'))),
  'P0001 staff_not_allowed', 'the kitchen cannot void a payment -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void_pay'), 'กดผิด', pg_temp.s('inactive_manager'))),
  'P0001 staff_not_allowed', 'a deactivated manager cannot void a payment -> staff_not_allowed');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void_pay'), E'\t', pg_temp.s('manager'))),
  '22023 invalid_reason', 'void with a whitespace-only reason -> invalid_reason');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void_pay'), null, pg_temp.s('manager'))),
  '22023 invalid_reason', 'void without a reason -> invalid_reason');
select is(pg_temp.reject(pg_temp.q_void((select max(id) + 1000 from public.payments), 'x', pg_temp.s('manager'))),
  'P0001 payment_not_found', 'void an unknown payment -> payment_not_found');

select is(pg_temp.attempt(pg_temp.q_void(pg_temp.cur('t39.void_pay'), 'ลูกค้ายังไม่ได้โอน กดผิด', pg_temp.s('manager'))),
  'ok', 'a manager voids the payment with a reason');
select is(pg_temp.void_state(pg_temp.cur('t39.void_pay')),
  'voided=true by=39393939-0000-0000-0000-000000000002/T39 Manager reason=ลูกค้ายังไม่ได้โอน กดผิด',
  'the payment keeps its row with voided_at, voided_by, voided_by_name, void_reason');
select is(
  (select format('%s due=%s received=%s change=%s by=%s', p.method, p.amount_due,
     p.cash_received, p.change_given, p.received_by_name)
   from public.payments p where p.id = pg_temp.cur('t39.void_pay')),
  -- what was recorded by record_payment: cash 145 / 145 / 0
  'cash due=145 received=145 change=0 by=T39 Waiter',
  'the voided payment''s amounts are unchanged');
select is(pg_temp.bill_state(pg_temp.cur('t39.void')), 'open closed=false',
  'the bill is open again with closed_at empty');
select is(pg_temp.last_event('payment', pg_temp.cur('t39.void_pay')),
  'received>voided reason=ลูกค้ายังไม่ได้โอน กดผิด actor=39393939-0000-0000-0000-000000000002/T39 Manager',
  'status_events: payment received -> voided with reason and manager');
select is(pg_temp.last_event('bill', pg_temp.cur('t39.void')),
  'paid>open reason=ลูกค้ายังไม่ได้โอน กดผิด actor=39393939-0000-0000-0000-000000000002/T39 Manager',
  'status_events: bill paid -> open with the same reason and manager');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void_pay'), 'อีกครั้ง', pg_temp.s('manager'))),
  'P0001 payment_already_voided', 'voiding the same payment again -> payment_already_voided');

-- After the void the bill can be paid again (and a dish can be cancelled first).
select is(
  pg_temp.attempt(pg_temp.q_cancel_item(pg_temp.dish(pg_temp.cur('t39.void'), 'ชาไทย'),
    'ลูกค้าไม่เอา', pg_temp.s('waiter'))),
  'ok', 'after the void, a dish of the reopened bill can be cancelled');
select is(
  pg_temp.attempt(format(
    'select format(%L, r.amount_due, coalesce(r.change_given::text, %L))'
    ' from public.record_payment(%s, %L, null, %L, 120) r',
    'due=%s change=%s', '<null>', pg_temp.cur('t39.void'), 'transfer', pg_temp.s('waiter'))),
  -- 145 - ชาไทย 25 = 120
  'ok due=120 change=<null>',
  'after the void, record_payment takes the new total (120) by transfer');
select is(
  format('%s payments=%s live=%s', pg_temp.bill_state(pg_temp.cur('t39.void')),
    (select count(*) from public.payments p where p.bill_id = pg_temp.cur('t39.void')),
    (select count(*) from public.payments p where p.bill_id = pg_temp.cur('t39.void') and p.voided_at is null)),
  'paid closed=true payments=2 live=1',
  'the bill is paid again: two payment rows, one live');

-- Table already has another open bill (C11 known limit).
select is(
  (select count(*)::int from public.place_order(pg_temp.table_id('T39 VOID2'),
     jsonb_build_array(pg_temp.line('ชาไทย', 'ราคาเดียว', 1)))),
  1,
  'precondition: new customers order at VOID2 after it was paid (new open bill)');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.cur('t39.void2_pay'), 'กดผิด', pg_temp.s('manager'))),
  'P0001 table_has_open_bill',
  'void while the table has another open bill -> table_has_open_bill, nothing changes');

-- A payment whose bill is not paid (written directly while the bill was open).
insert into public.payments (bill_id, method, amount_due, received_by, received_by_name)
values (pg_temp.cur('t39.unpaid'), 'transfer', 145, pg_temp.s('waiter'), 'T39 Waiter');
select is(pg_temp.reject(pg_temp.q_void(pg_temp.live_payment(pg_temp.cur('t39.unpaid')), 'x', pg_temp.s('manager'))),
  'P0001 bill_not_paid', 'void a payment whose bill is not paid -> bill_not_paid');

-- Direct writes on payments.
select is(
  pg_temp.reject(format('update public.payments set voided_at = now(), voided_by = %L, void_reason = %L where id = %s',
    pg_temp.s('waiter'), 'x', pg_temp.live_payment(pg_temp.cur('t39.busy')))),
  'P0001 staff_not_allowed', 'UPDATE a payment to voided naming a waiter -> staff_not_allowed');
select is(
  pg_temp.reject(format('update public.payments set void_reason = %L where id = %s',
    'แก้เหตุผล', pg_temp.cur('t39.void_pay'))),
  'P0001 payment_already_voided', 'UPDATE the reason of a voided payment -> payment_already_voided');
select is(
  pg_temp.reject(format('update public.payments set voided_at = now(), voided_by = %L, voided_by_name = %L, void_reason = %L where id = %s',
    pg_temp.s('manager'), '  ', 'x', pg_temp.live_payment(pg_temp.cur('t39.unpaid')))),
  '23514 new row for relation "payments" violates check constraint "payments_void_fields"',
  'a voided payment with a blank voided_by_name breaks the void check (23514)');
select is(
  pg_temp.reject(format(
    'insert into public.payments (bill_id, method, amount_due, received_by, received_by_name,'
    ' voided_at, voided_by, voided_by_name, void_reason) values (%s, %L, 0, %L, %L, now(), %L, %L, %L)',
    pg_temp.cur('t39.open'), 'transfer', pg_temp.s('waiter'), 'T39 Waiter',
    pg_temp.s('manager'), 'T39 Manager', 'x')),
  'P0001 payment_already_voided', 'INSERT a payment that is already voided -> payment_already_voided');

-- ===========================================================================
-- Copies are never edited (SPEC 5)
-- ===========================================================================
select set_config('t39.copy_dish', pg_temp.dish(pg_temp.cur('t39.copy'), 'กะเพรา')::text, true);

select is(pg_temp.reject(format('update public.order_items set item_name = %L where id = %s',
    'กะเพราแก้ชื่อ', pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_items.item_name -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_items set variant_name = %L where id = %s',
    'หมูกรอบ', pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_items.variant_name -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_items set note = %L where id = %s',
    'ไม่เผ็ด', pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_items.note -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_items set dining = %L where id = %s',
    'takeaway', pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_items.dining -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_items set order_id = %s where id = %s',
    pg_temp.order_of(pg_temp.cur('t39.open')), pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_items.order_id (moving a dish) -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_items set menu_item_id = %s where id = %s',
    pg_temp.item_id('ชาไทย'), pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_items.menu_item_id to another item -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_items set menu_item_id = null, variant_id = null where id = %s',
    pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable',
  'emptying the menu links while the menu rows still exist -> copy_is_immutable');

-- quantity: on a priced dish the two-column foreign key from
-- order_item_prices already rejects it (23503, as in 06); on a dish without
-- a price row (written directly) the trigger rejects it.
select is(
  (select split_part(pg_temp.reject(format('update public.order_items set quantity = 3 where id = %s',
     pg_temp.cur('t39.copy_dish'))), ' ', 1)),
  '23503', 'UPDATE the quantity of a priced dish -> rejected by the price foreign key (23503)');
insert into public.order_items (order_id, item_name, variant_name, quantity)
values (pg_temp.order_of(pg_temp.cur('t39.open')), 'T39 ไม่มีราคา', 'ราคาเดียว', 1);
select is(pg_temp.reject(format('update public.order_items set quantity = 2 where id = %s',
    pg_temp.dish(pg_temp.cur('t39.open'), 'T39 ไม่มีราคา'))),
  'P0001 copy_is_immutable', 'UPDATE the quantity of a dish (no price row) -> copy_is_immutable');

select is(pg_temp.reject(format('update public.order_item_prices set unit_price = 0, line_total = 0 where order_item_id = %s',
    pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_item_prices unit_price / line_total -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_item_prices set price_detail = %L where order_item_id = %s',
    '{"edited": true}', pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_item_prices.price_detail -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_item_prices set price_detail = price_detail where order_item_id = %s',
    pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'any UPDATE of order_item_prices, even to the same value -> copy_is_immutable');

-- A dish with an option (written directly into the open bill COPY).
insert into public.order_item_options (order_item_id, option_id, group_name, option_name, quantity)
select pg_temp.cur('t39.copy_dish'), o.id, g.name, o.name, 1
from public.options o join public.option_groups g on g.id = o.group_id
where g.name = 'ไข่' and o.name = 'ไข่ดาว';
select is(pg_temp.reject(format('update public.order_item_options set option_name = %L where order_item_id = %s',
    'ไข่เจียว', pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_item_options.option_name -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_item_options set quantity = 2 where order_item_id = %s',
    pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'UPDATE order_item_options.quantity -> copy_is_immutable');
select is(pg_temp.reject(format('update public.order_item_options set option_id = null where order_item_id = %s',
    pg_temp.cur('t39.copy_dish'))),
  'P0001 copy_is_immutable', 'emptying option_id while the option still exists -> copy_is_immutable');

-- (cash 145 / 145 / 0: change is updated with it so that the row still
--  passes payments_method_amounts and the guard is what rejects it)
select is(pg_temp.reject(format('update public.payments set amount_due = 100, change_given = 45 where id = %s',
    pg_temp.live_payment(pg_temp.cur('t39.busy')))),
  'P0001 copy_is_immutable', 'UPDATE payments.amount_due (145 -> 100, change kept consistent) -> copy_is_immutable');
select is(pg_temp.reject(format('update public.payments set cash_received = 1000, change_given = 855 where id = %s',
    pg_temp.live_payment(pg_temp.cur('t39.busy')))),
  'P0001 copy_is_immutable', 'UPDATE payments.cash_received (and change) -> copy_is_immutable');
select is(pg_temp.reject(format('update public.payments set received_by_name = %L where id = %s',
    'คนอื่น', pg_temp.live_payment(pg_temp.cur('t39.busy')))),
  'P0001 copy_is_immutable', 'UPDATE payments.received_by_name -> copy_is_immutable');

-- Deleting sold menu rows still works: the foreign keys empty the links
-- (ON DELETE SET NULL) even on a paid bill, and the copies stay.
insert into public.menu_categories (name) values ('T39 หมวด');
insert into public.menu_items (category_id, name)
  select id, 'T39 เมนูลบ' from public.menu_categories where name = 'T39 หมวด';
insert into public.menu_variants (item_id, name, price)
  select id, 'ธรรมดา', 50 from public.menu_items where name = 'T39 เมนูลบ';
insert into public.option_groups (name, min_select, max_select) values ('T39 กลุ่มลบ', 0, 1);
insert into public.options (group_id, name, price_delta, max_quantity)
  select id, 'T39 ตัวเลือกลบ', 0, 1 from public.option_groups where name = 'T39 กลุ่มลบ';
insert into public.order_items (order_id, menu_item_id, variant_id, item_name, variant_name, quantity)
select pg_temp.order_of(pg_temp.cur('t39.menu')), i.id, v.id, 'T39 เมนูลบ', 'ธรรมดา', 1
from public.menu_items i join public.menu_variants v on v.item_id = i.id
where i.name = 'T39 เมนูลบ';
insert into public.order_item_options (order_item_id, option_id, group_name, option_name, quantity)
select pg_temp.dish(pg_temp.cur('t39.menu'), 'T39 เมนูลบ'), o.id, 'T39 กลุ่มลบ', 'T39 ตัวเลือกลบ', 1
from public.options o where o.name = 'T39 ตัวเลือกลบ';
-- The unpriced dish is not in the total (bill_total adds price copies): 145.
select is(pg_temp.pay_exact(pg_temp.cur('t39.menu'), 145), 'ok',
  'precondition: MENU (with the extra dish) is paid');

select is(
  pg_temp.attempt('delete from public.options where name = ''T39 ตัวเลือกลบ''') || ' / ' ||
  pg_temp.attempt('delete from public.menu_items where name = ''T39 เมนูลบ'''),
  'ok / ok',
  'deleting a sold option and a sold menu item (with its variant) still works on a paid bill');
select is(
  (select format('%s|%s|%s|%s|%s', (i.menu_item_id is null)::text, (i.variant_id is null)::text,
     i.item_name, i.variant_name, (o.option_id is null)::text || '/' || o.option_name)
   from public.order_items i join public.order_item_options o on o.order_item_id = i.id
   where i.id = pg_temp.dish(pg_temp.cur('t39.menu'), 'T39 เมนูลบ')),
  'true|true|T39 เมนูลบ|ธรรมดา|true/T39 ตัวเลือกลบ',
  'the links are emptied by the foreign keys; the copied names stay');

-- ===========================================================================
-- Access: internal functions (rule 6ค). Attempts run as anon / authenticated
-- in DO blocks; results are checked as postgres afterwards.
-- ===========================================================================
select set_config('t39.snap_before', pg_temp.snapshot(), true);
select set_config('t39.acl_order', pg_temp.order_of(pg_temp.cur('t39.open'))::text, true);
select set_config('t39.acl_item', pg_temp.dish(pg_temp.cur('t39.open'), 'กะเพรา')::text, true);
select set_config('t39.acl_bill', pg_temp.cur('t39.open')::text, true);
select set_config('t39.acl_payment', pg_temp.live_payment(pg_temp.cur('t39.busy'))::text, true);

set local role anon;
do $$
declare
  v_out text := '';
  v_sql text;
begin
  foreach v_sql in array array[
    format('select public.set_kitchen_status(%s, %L, %L)', current_setting('t39.acl_order'), 'cooking', '39393939-0000-0000-0000-000000000003'),
    format('select public.cancel_order_item(%s, %L, %L)', current_setting('t39.acl_item'), 'x', '39393939-0000-0000-0000-000000000001'),
    format('select public.cancel_order(%s, %L, %L)', current_setting('t39.acl_order'), 'x', '39393939-0000-0000-0000-000000000001'),
    format('select public.cancel_bill(%s, %L, %L)', current_setting('t39.acl_bill'), 'x', '39393939-0000-0000-0000-000000000002'),
    format('select public.void_payment(%s, %L, %L)', current_setting('t39.acl_payment'), 'x', '39393939-0000-0000-0000-000000000002')]
  loop
    begin
      execute v_sql;
      v_out := v_out || 'ok ';
    exception when others then
      v_out := v_out || sqlstate || ' ';
    end;
  end loop;
  perform set_config('t39.anon', trim(v_out), true);
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '39393939-0000-0000-0000-000000000002';
do $$
declare
  v_out text := '';
  v_sql text;
begin
  foreach v_sql in array array[
    format('select public.set_kitchen_status(%s, %L, %L)', current_setting('t39.acl_order'), 'cooking', '39393939-0000-0000-0000-000000000003'),
    format('select public.cancel_order_item(%s, %L, %L)', current_setting('t39.acl_item'), 'x', '39393939-0000-0000-0000-000000000001'),
    format('select public.cancel_order(%s, %L, %L)', current_setting('t39.acl_order'), 'x', '39393939-0000-0000-0000-000000000001'),
    format('select public.cancel_bill(%s, %L, %L)', current_setting('t39.acl_bill'), 'x', '39393939-0000-0000-0000-000000000002'),
    format('select public.void_payment(%s, %L, %L)', current_setting('t39.acl_payment'), 'x', '39393939-0000-0000-0000-000000000002')]
  loop
    begin
      execute v_sql;
      v_out := v_out || 'ok ';
    exception when others then
      v_out := v_out || sqlstate || ' ';
    end;
  end loop;
  perform set_config('t39.auth', trim(v_out), true);
end $$;
reset role;

select is(current_setting('t39.anon', true), '42501 42501 42501 42501 42501',
  'anon cannot execute set_kitchen_status / cancel_order_item / cancel_order / cancel_bill / void_payment (42501)');
select is(current_setting('t39.auth', true), '42501 42501 42501 42501 42501',
  'authenticated (a manager) cannot execute any of the five directly (42501)');
select is(pg_temp.snapshot(), current_setting('t39.snap_before'),
  'the denied attempts changed nothing');

select * from finish();
rollback;
