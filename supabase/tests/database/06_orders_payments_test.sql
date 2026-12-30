-- T4.2: orders / order items / chosen options / price copies / payments /
-- status events. Structure and database rules only. Run with: npm run test:db
--
-- Not covered here (later tasks): the functions that place orders, total a
-- bill, take payment or cancel (T3.3-T3.6, T5.4, T7.x), the bill / kitchen
-- state machine (T3.9-T3.10), shifts (phase 2), RLS policies (T4.3).
--
-- Conventions follow 05_tables_bills_test.sql:
--   * constraint errors are checked by SQLSTATE with throws_ok
--     (23514 check, 23502 not null, 23503 foreign key, 23505 unique,
--      P0001 + exact reason code for the no-delete / append-only triggers);
--   * attempts as anon/authenticated run inside DO blocks; assertions run as
--     postgres after `reset role`, and "cannot write" is checked by looking
--     at the data afterwards (SPEC 10), never by expecting an error.
begin;
select plan(99);

-- ---------------------------------------------------------------------------
-- Fixtures that use tables which already exist (T1.3, T2.1, T4.1)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('42424242-0000-0000-0000-000000000001', 't42-waiter@test.local'),
  ('42424242-0000-0000-0000-000000000002', 't42-manager@test.local'),
  ('42424242-0000-0000-0000-000000000003', 't42-kitchen@test.local');
insert into public.staff (user_id, role, display_name) values
  ('42424242-0000-0000-0000-000000000001', 'waiter',  'T42 Waiter'),
  ('42424242-0000-0000-0000-000000000002', 'manager', 'T42 Manager'),
  ('42424242-0000-0000-0000-000000000003', 'kitchen', 'T42 Kitchen');

-- A private menu item, so renaming / repricing / deleting it cannot touch
-- the real menu (everything is rolled back anyway).
insert into public.menu_categories (name) values ('T42 หมวด');
insert into public.menu_items (category_id, name)
  select id, 'ก๋วยเตี๋ยวไก่ T42' from public.menu_categories where name = 'T42 หมวด';
insert into public.menu_variants (item_id, name, price)
  select id, 'พิเศษ', 60 from public.menu_items where name = 'ก๋วยเตี๋ยวไก่ T42';
insert into public.option_groups (name, min_select, max_select) values ('T42 ของเพิ่ม', 0, 5);
insert into public.options (group_id, name, price_delta, max_quantity)
  select id, 'น่องไก่ T42', 15, 2 from public.option_groups where name = 'T42 ของเพิ่ม';

-- Bills at real tables: โต๊ะ 3 (orders), โต๊ะ 4 and โต๊ะ 5 (payments).
insert into public.bills (table_id, status)
  select id, 'open' from public.tables where name in ('โต๊ะ 3', 'โต๊ะ 4', 'โต๊ะ 5');

-- Look-ups by name, never by hard-coded id. plpgsql so that they can be
-- created before the T4.2 tables exist (the red run).
create function pg_temp.bill(p_table text) returns bigint language plpgsql as $$
begin
  return (select b.id from public.bills b join public.tables t on t.id = b.table_id
          where t.name = p_table and b.status = 'open');
end $$;

create function pg_temp.menu_item() returns bigint language plpgsql as $$
begin return (select id from public.menu_items where name = 'ก๋วยเตี๋ยวไก่ T42'); end $$;

create function pg_temp.menu_variant() returns bigint language plpgsql as $$
begin return (select id from public.menu_variants where item_id = pg_temp.menu_item()); end $$;

create function pg_temp.menu_option() returns bigint language plpgsql as $$
begin return (select id from public.options where name = 'น่องไก่ T42'); end $$;

create function pg_temp.order_of(p_source text) returns bigint language plpgsql as $$
begin
  return (select min(id) from public.orders
          where bill_id = pg_temp.bill('โต๊ะ 3') and source = p_source);
end $$;

-- Order items are told apart by their (copied) item_name.
create function pg_temp.item(p_name text) returns bigint language plpgsql as $$
begin return (select id from public.order_items where item_name = p_name); end $$;

-- One-line picture of every row in the six T4.2 tables.
create function pg_temp.snapshot() returns text language plpgsql as $$
begin
  return concat_ws(' # ',
    coalesce((select string_agg(t::text, ';' order by t.id) from public.orders t), '<none>'),
    coalesce((select string_agg(t::text, ';' order by t.id) from public.order_items t), '<none>'),
    coalesce((select string_agg(t::text, ';' order by t.id) from public.order_item_options t), '<none>'),
    coalesce((select string_agg(t::text, ';' order by t.order_item_id) from public.order_item_prices t), '<none>'),
    coalesce((select string_agg(t::text, ';' order by t.id) from public.payments t), '<none>'),
    coalesce((select string_agg(t::text, ';' order by t.id) from public.status_events t), '<none>'));
end $$;

-- ---------------------------------------------------------------------------
-- Structure
-- ---------------------------------------------------------------------------
select has_table('public', 'orders', 'table public.orders exists');
select has_table('public', 'order_items', 'table public.order_items exists');
select has_table('public', 'order_item_options', 'table public.order_item_options exists');
select has_table('public', 'order_item_prices', 'table public.order_item_prices exists');
select has_table('public', 'payments', 'table public.payments exists');
select has_table('public', 'status_events', 'table public.status_events exists');

select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relrowsecurity
     and c.relname in ('orders', 'order_items', 'order_item_options',
                       'order_item_prices', 'payments', 'status_events')),
  6,
  'row level security is enabled on all six T4.2 tables'
);

-- Money is whole baht (SPEC 5).
select col_type_is('public', 'order_item_prices', 'unit_price', 'integer', 'order_item_prices.unit_price is integer');
select col_type_is('public', 'order_item_prices', 'line_total', 'integer', 'order_item_prices.line_total is integer');
select col_type_is('public', 'payments', 'amount_due', 'integer', 'payments.amount_due is integer');
select col_type_is('public', 'payments', 'cash_received', 'integer', 'payments.cash_received is integer');
select col_type_is('public', 'payments', 'change_given', 'integer', 'payments.change_given is integer');

-- ---------------------------------------------------------------------------
-- orders: one press of "send"; customer or staff
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.orders (bill_id, source)
     values (pg_temp.bill('โต๊ะ 3'), 'customer') $$,
  'a customer order (no created_by) can be recorded'
);

select is(
  (select kitchen_status from public.orders where id = pg_temp.order_of('customer')),
  'pending',
  'kitchen_status starts as pending'
);

select lives_ok(
  $$ insert into public.orders (bill_id, source, created_by, created_by_name)
     values (pg_temp.bill('โต๊ะ 3'), 'staff',
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  'a staff order with created_by and created_by_name can be recorded'
);

select throws_ok(
  $$ insert into public.orders (bill_id, source, created_by_name)
     values (pg_temp.bill('โต๊ะ 3'), 'staff', 'T42 Waiter') $$,
  '23514', null,
  'a staff order without created_by is rejected'
);

select throws_ok(
  $$ insert into public.orders (bill_id, source, created_by)
     values (pg_temp.bill('โต๊ะ 3'), 'staff', '42424242-0000-0000-0000-000000000001') $$,
  '23514', null,
  'a staff order without created_by_name is rejected'
);

select throws_ok(
  $$ insert into public.orders (bill_id, source, created_by, created_by_name)
     values (pg_temp.bill('โต๊ะ 3'), 'customer',
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'a customer order that names a staff member is rejected'
);

select throws_ok(
  $$ insert into public.orders (bill_id, source, kitchen_status)
     values (pg_temp.bill('โต๊ะ 3'), 'customer', 'served') $$,
  '23514', null,
  'a kitchen_status other than pending / cooking / done is rejected'
);

select throws_ok(
  $$ insert into public.orders (bill_id, source)
     values (pg_temp.bill('โต๊ะ 3'), 'robot') $$,
  '23514', null,
  'a source other than customer / staff is rejected'
);

select throws_ok(
  $$ insert into public.orders (bill_id, source) values (-1, 'customer') $$,
  '23503', null,
  'an order must belong to an existing bill'
);

-- ---------------------------------------------------------------------------
-- order_items: one dish x quantity, no money here
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.order_items
       (order_id, menu_item_id, variant_id, item_name, variant_name, quantity)
     values (pg_temp.order_of('customer'), pg_temp.menu_item(), pg_temp.menu_variant(),
             'ก๋วยเตี๋ยวไก่ T42', 'พิเศษ', 2) $$,
  'an order item (2 dishes, no note) can be recorded'
);

select is(
  (select concat_ws('|', dining, status, cancelled_after_cooking::text, coalesce(note, '<null>'))
   from public.order_items where id = pg_temp.item('ก๋วยเตี๋ยวไก่ T42')),
  'dine_in|active|false|<null>',
  'defaults: dining = dine_in, status = active, not flagged, note empty'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity)
     values (pg_temp.order_of('customer'), 'T42 zero', 'ธรรมดา', 0) $$,
  '23514', null,
  'quantity 0 is rejected'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity)
     values (pg_temp.order_of('customer'), 'T42 negative', 'ธรรมดา', -1) $$,
  '23514', null,
  'a negative quantity is rejected'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, dining)
     values (pg_temp.order_of('customer'), 'T42 dining', 'ธรรมดา', 1, 'delivery') $$,
  '23514', null,
  'dining other than dine_in / takeaway is rejected'
);

select lives_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, dining, note)
     values (pg_temp.order_of('staff'), 'T42 takeaway', 'ธรรมดา', 1, 'takeaway',
             repeat('ก', 100)) $$,
  'a takeaway item with a 100-character Thai note can be recorded'
);

select is(
  (select char_length(note) from public.order_items where id = pg_temp.item('T42 takeaway')),
  100,
  'the 100-character Thai note is stored whole'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, note)
     values (pg_temp.order_of('staff'), 'T42 long note', 'ธรรมดา', 1, repeat('ก', 101)) $$,
  '23514', null,
  'a 101-character note is rejected'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, note)
     values (pg_temp.order_of('staff'), 'T42 blank note', 'ธรรมดา', 1, '   ') $$,
  '23514', null,
  'a note of spaces only is rejected'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, note)
     values (pg_temp.order_of('staff'), 'T42 blank note 2', 'ธรรมดา', 1, E' \t\n ') $$,
  '23514', null,
  'a note of tabs / newlines only is rejected'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity)
     values (pg_temp.order_of('staff'), null, 'ธรรมดา', 1) $$,
  '23502', null,
  'item_name (copy of the menu name) is required'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, status)
     values (pg_temp.order_of('staff'), 'T42 bad status', 'ธรรมดา', 1, 'void') $$,
  '23514', null,
  'an item status other than active / cancelled is rejected'
);

-- Cancelling
select lives_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity)
     values (pg_temp.order_of('staff'), 'T42 cancel-me', 'ธรรมดา', 1) $$,
  'an item to cancel later can be recorded'
);

select throws_ok(
  $$ update public.order_items
        set status = 'cancelled', cancelled_by = '42424242-0000-0000-0000-000000000001',
            cancelled_by_name = 'T42 Waiter', cancelled_at = now()
      where id = pg_temp.item('T42 cancel-me') $$,
  '23514', null,
  'cancelling without a reason is rejected'
);

select throws_ok(
  $$ update public.order_items
        set status = 'cancelled', cancel_reason = '   ',
            cancelled_by = '42424242-0000-0000-0000-000000000001',
            cancelled_by_name = 'T42 Waiter', cancelled_at = now()
      where id = pg_temp.item('T42 cancel-me') $$,
  '23514', null,
  'cancelling with a reason of spaces only is rejected'
);

select throws_ok(
  $$ update public.order_items
        set status = 'cancelled', cancel_reason = 'ลูกค้าเปลี่ยนใจ', cancelled_at = now()
      where id = pg_temp.item('T42 cancel-me') $$,
  '23514', null,
  'cancelling without who cancelled is rejected'
);

select throws_ok(
  $$ update public.order_items
        set status = 'cancelled', cancel_reason = 'ลูกค้าเปลี่ยนใจ',
            cancelled_by = '42424242-0000-0000-0000-000000000001',
            cancelled_by_name = 'T42 Waiter'
      where id = pg_temp.item('T42 cancel-me') $$,
  '23514', null,
  'cancelling without cancelled_at is rejected'
);

select lives_ok(
  $$ update public.order_items
        set status = 'cancelled', cancel_reason = 'ลูกค้าเปลี่ยนใจ',
            cancelled_by = '42424242-0000-0000-0000-000000000001',
            cancelled_by_name = 'T42 Waiter', cancelled_at = now(),
            cancelled_after_cooking = true
      where id = pg_temp.item('T42 cancel-me') $$,
  'cancelling with reason, who and when (flagged after cooking) is accepted'
);

select is(
  (select concat_ws('|', status, cancel_reason, cancelled_by_name, cancelled_after_cooking::text)
   from public.order_items where id = pg_temp.item('T42 cancel-me')),
  'cancelled|ลูกค้าเปลี่ยนใจ|T42 Waiter|true',
  'the cancelled item keeps its row, reason, who and flag'
);

select throws_ok(
  $$ insert into public.order_items (order_id, item_name, variant_name, quantity, cancel_reason)
     values (pg_temp.order_of('staff'), 'T42 active+reason', 'ธรรมดา', 1, 'ทำไม') $$,
  '23514', null,
  'an active item with a cancel reason is rejected'
);

select throws_ok(
  $$ insert into public.order_items
       (order_id, item_name, variant_name, quantity, cancelled_after_cooking)
     values (pg_temp.order_of('staff'), 'T42 active+flag', 'ธรรมดา', 1, true) $$,
  '23514', null,
  'an active item flagged cancelled_after_cooking is rejected'
);

-- ---------------------------------------------------------------------------
-- order_item_options: chosen options of one dish, no money
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.order_item_options
       (order_item_id, option_id, group_name, option_name, quantity)
     values (pg_temp.item('ก๋วยเตี๋ยวไก่ T42'), pg_temp.menu_option(),
             'T42 ของเพิ่ม', 'น่องไก่ T42', 2) $$,
  'a chosen option (2 pieces) can be recorded'
);

select throws_ok(
  $$ insert into public.order_item_options
       (order_item_id, option_id, group_name, option_name, quantity)
     values (pg_temp.item('ก๋วยเตี๋ยวไก่ T42'), pg_temp.menu_option(),
             'T42 ของเพิ่ม', 'น่องไก่ T42', 1) $$,
  '23505', null,
  'the same option twice on one dish is rejected'
);

select throws_ok(
  $$ insert into public.order_item_options
       (order_item_id, option_id, group_name, option_name, quantity)
     values (pg_temp.item('T42 takeaway'), pg_temp.menu_option(),
             'T42 ของเพิ่ม', 'น่องไก่ T42', 0) $$,
  '23514', null,
  'option quantity 0 is rejected'
);

-- ---------------------------------------------------------------------------
-- order_item_prices: the money of each dish, copied at sale time
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('ก๋วยเตี๋ยวไก่ T42'), 2, 90, 180,
             '{"variant": {"name": "พิเศษ", "price": 60},
               "options": [{"name": "น่องไก่ T42", "price_delta": 15, "quantity": 2}]}') $$,
  'a price copy (2 x 90 = 180) can be recorded'
);

select throws_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('T42 takeaway'), 1, 60, 70, '{"variant": {"price": 60}}') $$,
  '23514', null,
  'line_total other than unit_price x quantity is rejected'
);

select throws_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('T42 takeaway'), 2, 60, 120, '{"variant": {"price": 60}}') $$,
  '23503', null,
  'a price quantity that differs from the item quantity is rejected'
);

select throws_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('T42 takeaway'), 1, -10, -10, '{"variant": {"price": -10}}') $$,
  '23514', null,
  'a negative price is rejected'
);

select throws_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('T42 takeaway'), 1, 60, 60, null) $$,
  '23502', null,
  'price_detail is required'
);

select throws_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('T42 takeaway'), 1, 60, 60, '{}') $$,
  '23514', null,
  'an empty price_detail is rejected'
);

select throws_ok(
  $$ insert into public.order_item_prices
       (order_item_id, quantity, unit_price, line_total, price_detail)
     values (pg_temp.item('ก๋วยเตี๋ยวไก่ T42'), 2, 90, 180, '{"again": true}') $$,
  '23505', null,
  'a dish has at most one price row'
);

select throws_ok(
  $$ update public.order_items set quantity = 3
      where id = pg_temp.item('ก๋วยเตี๋ยวไก่ T42') $$,
  '23503', null,
  'the quantity of a priced dish cannot be changed behind its price row'
);

-- ---------------------------------------------------------------------------
-- SPEC 5: changing the menu later does not change what was sold
-- ---------------------------------------------------------------------------
update public.menu_items set name = 'ก๋วยเตี๋ยวไก่ T42 (ใหม่)' where id = pg_temp.menu_item();
update public.menu_variants set name = 'พิเศษใหม่', price = 99 where id = pg_temp.menu_variant();
update public.options set name = 'น่องไก่ใหม่', price_delta = 50 where id = pg_temp.menu_option();

select is(
  (select item_name || '|' || variant_name from public.order_items
   where id = pg_temp.item('ก๋วยเตี๋ยวไก่ T42')),
  'ก๋วยเตี๋ยวไก่ T42|พิเศษ',
  'renaming the menu item / variant does not change the copied names'
);

select is(
  (select concat_ws('|', p.unit_price, p.line_total,
                    p.price_detail -> 'variant' ->> 'price',
                    p.price_detail -> 'options' -> 0 ->> 'price_delta')
   from public.order_item_prices p where p.order_item_id = pg_temp.item('ก๋วยเตี๋ยวไก่ T42')),
  '90|180|60|15',
  'repricing the menu does not change the copied prices'
);

select is(
  (select option_name from public.order_item_options
   where order_item_id = pg_temp.item('ก๋วยเตี๋ยวไก่ T42')),
  'น่องไก่ T42',
  'renaming the option does not change the copied option name'
);

-- Deleting menu rows leaves the sold rows, with the menu link emptied.
-- (Found by their new names: the look-up helpers use the old ones.)
delete from public.options where name = 'น่องไก่ใหม่';
delete from public.menu_items where name = 'ก๋วยเตี๋ยวไก่ T42 (ใหม่)';

select is(
  (select concat_ws('|', (menu_item_id is null)::text, (variant_id is null)::text, item_name, variant_name)
   from public.order_items where item_name = 'ก๋วยเตี๋ยวไก่ T42'),
  'true|true|ก๋วยเตี๋ยวไก่ T42|พิเศษ',
  'deleting the menu item empties the menu links but keeps the copied names'
);

select is(
  (select concat_ws('|', (option_id is null)::text, option_name, quantity)
   from public.order_item_options where option_name = 'น่องไก่ T42'),
  'true|น่องไก่ T42|2',
  'deleting the option empties option_id but keeps the copied option'
);

-- ---------------------------------------------------------------------------
-- payments (C9 one method per bill, C10 shift_id may be empty, C11 void)
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, cash_received, change_given, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 4'), 'cash', 180, 200, 20,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  'a cash payment (180 due, 200 received, 20 change) can be recorded'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 4'), 'transfer', 180,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23505', null,
  'a second payment that is not voided on the same bill is rejected'
);

select throws_ok(
  $$ update public.payments set voided_at = now(), void_reason = 'กดผิด'
      where bill_id = pg_temp.bill('โต๊ะ 4') $$,
  '23514', null,
  'voiding without who voided is rejected'
);

select throws_ok(
  $$ update public.payments
        set voided_at = now(), voided_by = '42424242-0000-0000-0000-000000000002', void_reason = '  '
      where bill_id = pg_temp.bill('โต๊ะ 4') $$,
  '23514', null,
  'voiding with a reason of spaces only is rejected'
);

select lives_ok(
  $$ update public.payments
        set voided_at = now(), voided_by = '42424242-0000-0000-0000-000000000002',
            void_reason = 'ลูกค้ายังไม่ได้จ่าย กดผิด'
      where bill_id = pg_temp.bill('โต๊ะ 4') $$,
  'a payment can be voided with reason, who and when'
);

select lives_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 4'), 'transfer', 180,
             '42424242-0000-0000-0000-000000000002', 'T42 Manager') $$,
  'after the void, a new payment can be recorded on the same bill'
);

select is(
  (select count(*)::int from public.payments
   where bill_id = pg_temp.bill('โต๊ะ 4') and shift_id is null),
  2,
  'both payments keep their row and shift_id may be empty (C10)'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, cash_received, change_given, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'cash', 180, 150, -30,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'cash received less than the amount due is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, cash_received, change_given, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'cash', 180, 200, 10,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'cash with the wrong change is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'cash', 180,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'cash without cash_received is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, cash_received, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'transfer', 180, 180,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'a transfer with cash_received is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, change_given, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'transfer', 180, 0,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'a transfer with change_given is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'card', 180,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'a method other than cash / transfer is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'transfer', -10,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  '23514', null,
  'a negative amount_due is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by_name)
     values (pg_temp.bill('โต๊ะ 5'), 'transfer', 180, 'T42 Waiter') $$,
  '23502', null,
  'a payment without received_by is rejected'
);

select throws_ok(
  $$ insert into public.payments
       (bill_id, method, amount_due, received_by, received_by_name, voided_at)
     values (pg_temp.bill('โต๊ะ 5'), 'transfer', 180,
             '42424242-0000-0000-0000-000000000001', 'T42 Waiter', now()) $$,
  '23514', null,
  'a payment with only some void fields is rejected'
);

-- ---------------------------------------------------------------------------
-- status_events: append-only (C3)
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.status_events
       (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name)
     values
       ('order', pg_temp.order_of('customer'), null, 'pending', null, null, null),
       ('order_item', pg_temp.item('T42 cancel-me'), 'active', 'cancelled', 'ลูกค้าเปลี่ยนใจ',
        '42424242-0000-0000-0000-000000000001', 'T42 Waiter') $$,
  'status events (by a customer and by a waiter) can be recorded'
);

select throws_ok(
  $$ insert into public.status_events (entity_type, entity_id, to_status)
     values ('menu', 1, 'x') $$,
  '23514', null,
  'an entity_type other than bill / order / order_item / payment is rejected'
);

select set_config('t42.events_before',
  (select string_agg(t::text, ';' order by t.id) from public.status_events t), true);

select throws_ok(
  $$ update public.status_events set reason = 'แก้ประวัติ' $$,
  'P0001', 'status_event_update_forbidden',
  'updating a status event is rejected even as postgres (status_event_update_forbidden)'
);

select throws_ok(
  $$ delete from public.status_events $$,
  'P0001', 'status_event_delete_forbidden',
  'deleting a status event is rejected even as postgres (status_event_delete_forbidden)'
);

select is(
  (select string_agg(t::text, ';' order by t.id) from public.status_events t),
  current_setting('t42.events_before'),
  'every status event is still there, unchanged'
);

-- ---------------------------------------------------------------------------
-- No real deletes on any T4.2 table (C3), even for the database owner
-- ---------------------------------------------------------------------------
select set_config('t42.before', pg_temp.snapshot(), true);

select throws_ok($$ delete from public.orders $$,
  'P0001', 'order_delete_forbidden',
  'deleting an order is rejected even as postgres (order_delete_forbidden)');
select throws_ok($$ delete from public.order_items $$,
  'P0001', 'order_item_delete_forbidden',
  'deleting an order item is rejected even as postgres (order_item_delete_forbidden)');
select throws_ok($$ delete from public.order_item_options $$,
  'P0001', 'order_item_option_delete_forbidden',
  'deleting a chosen option is rejected even as postgres (order_item_option_delete_forbidden)');
select throws_ok($$ delete from public.order_item_prices $$,
  'P0001', 'order_item_price_delete_forbidden',
  'deleting a price copy is rejected even as postgres (order_item_price_delete_forbidden)');
select throws_ok($$ delete from public.payments $$,
  'P0001', 'payment_delete_forbidden',
  'deleting a payment is rejected even as postgres (payment_delete_forbidden)');

-- TRUNCATE skips row triggers, so it is blocked by its own trigger.
select throws_ok($$ truncate public.orders cascade $$, 'P0001', null,
  'truncating orders is rejected even as postgres');
select throws_ok($$ truncate public.order_items cascade $$, 'P0001', null,
  'truncating order_items is rejected even as postgres');
select throws_ok($$ truncate public.order_item_options $$, 'P0001', null,
  'truncating order_item_options is rejected even as postgres');
select throws_ok($$ truncate public.order_item_prices $$, 'P0001', null,
  'truncating order_item_prices is rejected even as postgres');
select throws_ok($$ truncate public.payments $$, 'P0001', null,
  'truncating payments is rejected even as postgres');
select throws_ok($$ truncate public.status_events $$, 'P0001', null,
  'truncating status_events is rejected even as postgres');

select throws_ok(
  $$ delete from public.bills where id = pg_temp.bill('โต๊ะ 3') $$,
  'P0001', 'bill_delete_forbidden',
  'a bill with orders still cannot be deleted'
);

select is(pg_temp.snapshot(), current_setting('t42.before'),
  'every row of every T4.2 table is still there, unchanged, after the delete attempts');

-- ---------------------------------------------------------------------------
-- No access yet for anon or any staff role (policies come in T4.3)
-- ---------------------------------------------------------------------------
-- Write attempts that WOULD succeed for the owner (real ids, valid values).
-- Each runs in its own exception block, so one refusal does not skip the rest.
select set_config('t42.attacks', array_to_string(array[
  format($f$insert into public.orders (bill_id, source) values (%s, 'customer')$f$, pg_temp.bill('โต๊ะ 3')),
  $f$update public.orders set kitchen_status = 'done'$f$,
  $f$delete from public.orders$f$,
  $f$truncate public.orders cascade$f$,
  format($f$insert into public.order_items (order_id, item_name, variant_name, quantity) values (%s, 'x', 'y', 1)$f$, pg_temp.order_of('customer')),
  $f$update public.order_items set note = 'hacked'$f$,
  $f$delete from public.order_items$f$,
  $f$truncate public.order_items cascade$f$,
  format($f$insert into public.order_item_options (order_item_id, group_name, option_name, quantity) values (%s, 'g', 'o', 1)$f$, pg_temp.item('T42 takeaway')),
  $f$update public.order_item_options set option_name = 'hacked'$f$,
  $f$delete from public.order_item_options$f$,
  $f$truncate public.order_item_options$f$,
  format($f$insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail) values (%s, 1, 0, 0, '{"x": 1}')$f$, pg_temp.item('T42 takeaway')),
  $f$update public.order_item_prices set unit_price = 0, line_total = 0$f$,
  $f$delete from public.order_item_prices$f$,
  $f$truncate public.order_item_prices$f$,
  format($f$insert into public.payments (bill_id, method, amount_due, received_by, received_by_name) values (%s, 'transfer', 1, '42424242-0000-0000-0000-000000000001', 'x')$f$, pg_temp.bill('โต๊ะ 5')),
  $f$update public.payments set voided_at = now(), voided_by = '42424242-0000-0000-0000-000000000001', void_reason = 'hacked' where voided_at is null$f$,
  $f$delete from public.payments$f$,
  $f$truncate public.payments$f$,
  $f$insert into public.status_events (entity_type, entity_id, to_status) values ('bill', 1, 'paid')$f$,
  $f$update public.status_events set reason = 'hacked'$f$,
  $f$delete from public.status_events$f$,
  $f$truncate public.status_events$f$
], E'\n'), true);

-- Anonymous customer.
set local role anon;
do $$ begin
  perform set_config('t42.anon_read', concat_ws('/',
    (select count(*) from public.orders), (select count(*) from public.order_items),
    (select count(*) from public.order_item_options), (select count(*) from public.order_item_prices),
    (select count(*) from public.payments), (select count(*) from public.status_events)), true);
exception when others then
  perform set_config('t42.anon_read', sqlstate, true);
end $$;
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t42.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;

select ok(current_setting('t42.anon_read', true) in ('0/0/0/0/0/0', '42501'),
  'anon cannot read any T4.2 table (got ' || current_setting('t42.anon_read', true) || ')');
select is(pg_temp.snapshot(), current_setting('t42.before'),
  'anon write attempts left every T4.2 row unchanged');

-- Kitchen: must not see money (T4.2 criterion moved from T1.3). What staff
-- CAN read is tested in 10_rls_roles_test.sql since T4.3, which replaced the
-- "cannot read yet" placeholders that were here.
set local role authenticated;
set local request.jwt.claim.sub = '42424242-0000-0000-0000-000000000003';
do $$ begin
  perform set_config('t42.kitchen_payments', (select count(*)::text from public.payments), true);
exception when others then
  perform set_config('t42.kitchen_payments', sqlstate, true);
end $$;
do $$ begin
  perform set_config('t42.kitchen_prices', (select count(*)::text from public.order_item_prices), true);
exception when others then
  perform set_config('t42.kitchen_prices', sqlstate, true);
end $$;
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t42.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;

select ok(current_setting('t42.kitchen_payments', true) in ('0', '42501'),
  'kitchen cannot read payments (got ' || current_setting('t42.kitchen_payments', true) || ')');
select ok(current_setting('t42.kitchen_prices', true) in ('0', '42501'),
  'kitchen cannot read order_item_prices (got ' || current_setting('t42.kitchen_prices', true) || ')');
select is(pg_temp.snapshot(), current_setting('t42.before'),
  'kitchen write attempts left every T4.2 row unchanged');

-- Waiter.
set local role authenticated;
set local request.jwt.claim.sub = '42424242-0000-0000-0000-000000000001';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t42.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;

select is(pg_temp.snapshot(), current_setting('t42.before'),
  'waiter write attempts left every T4.2 row unchanged');

-- Manager.
set local role authenticated;
set local request.jwt.claim.sub = '42424242-0000-0000-0000-000000000002';
do $$ declare s text; begin
  foreach s in array string_to_array(current_setting('t42.attacks'), E'\n') loop
    begin execute s; exception when others then null; end;
  end loop;
end $$;
reset role;

select is(pg_temp.snapshot(), current_setting('t42.before'),
  'manager write attempts left every T4.2 row unchanged');

select * from finish();
rollback;
