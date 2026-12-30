-- The rights of schema public, all written down.
--
-- Why: the earlier migrations took rights away from what a new object gets by
-- itself, and leaned on the rest. That start is not the same everywhere. The
-- local stack gives service_role every right on a new table; a cloud project
-- with "Grant API access to new tables automatically" switched off does not,
-- and gave authenticated nothing either. On such a project (noodle-shop-test,
-- 28 Dec 2026) the staff could not read staff, tables, order_item_options or
-- order_item_prices, and service_role could not read or write a table.
--
-- After this file the rights are the allowlist of
-- supabase/tests/database/35_permissions_catalog_test.sql, whatever they were
-- before. Locally nothing changes but the default privileges (part 4). It can
-- run again with the same result. Tested from the local, the cloud and a wide
-- open start by supabase/tests/database/38_explicit_grants_test.sql.
--
-- Not touched: data, row level security and policies, the function rights of
-- PUBLIC, anon and authenticated (every migration that made a function set
-- them already), and Supabase's own function rls_auto_enable. That is why
-- every object is named here and "all tables / functions in schema" is not
-- used.

-- ---------------------------------------------------------------------------
-- 1. Tables. The revoke also takes away the column rights, so the three
--    column lists of 20261122300000_column_privileges.sql are given again.
--    Nobody gets anything on menu_changes, receipt_tokens, shop_settings.
-- ---------------------------------------------------------------------------
revoke all on table
  public.bills, public.customer_order_requests, public.kitchen_board_signals,
  public.menu_categories, public.menu_changes, public.menu_item_option_groups, public.menu_items,
  public.menu_variants, public.option_groups, public.options, public.order_item_options,
  public.order_item_prices, public.order_items, public.orders, public.payments,
  public.receipt_tokens, public.shop_settings, public.staff, public.staff_order_requests,
  public.staff_takeaway_requests, public.status_events, public.table_tokens, public.tables
from public, anon, authenticated, service_role;

-- The menu, for the customer's page.
grant select on table
  public.menu_categories, public.menu_item_option_groups, public.menu_items,
  public.menu_variants, public.option_groups, public.options
to anon;

-- Row policies still decide which rows.
grant select on table
  public.kitchen_board_signals, public.menu_categories, public.menu_item_option_groups,
  public.menu_items, public.menu_variants, public.option_groups, public.options,
  public.order_item_options, public.order_item_prices, public.staff, public.tables
to authenticated;

grant select (
  id, bill_id, source, kitchen_status, created_at
) on table public.orders to authenticated;

grant select (
  id, order_id, menu_item_id, variant_id, item_name, variant_name, quantity, dining, note,
  status, cancelled_at, cancelled_after_cooking
) on table public.order_items to authenticated;

grant select (
  id, table_id, status, opened_at, closed_at
) on table public.bills to authenticated;

grant all on table
  public.bills, public.customer_order_requests, public.kitchen_board_signals,
  public.menu_categories, public.menu_item_option_groups, public.menu_items,
  public.menu_variants, public.option_groups, public.options, public.order_item_options,
  public.order_item_prices, public.order_items, public.orders, public.payments, public.staff,
  public.staff_order_requests, public.staff_takeaway_requests, public.status_events,
  public.table_tokens, public.tables
to service_role;

-- ---------------------------------------------------------------------------
-- 2. Sequences: service_role only (ours are used inside security definer
--    functions).
-- ---------------------------------------------------------------------------
revoke all on sequence
  public.bills_id_seq, public.kitchen_board_signals_id_seq, public.menu_categories_id_seq,
  public.menu_changes_id_seq, public.menu_items_id_seq, public.menu_variants_id_seq,
  public.option_groups_id_seq, public.options_id_seq, public.order_item_options_id_seq,
  public.order_items_id_seq, public.orders_id_seq, public.payments_id_seq,
  public.status_events_id_seq, public.tables_id_seq
from public, anon, authenticated, service_role;

grant all on sequence
  public.bills_id_seq, public.kitchen_board_signals_id_seq, public.menu_categories_id_seq,
  public.menu_changes_id_seq, public.menu_items_id_seq, public.menu_variants_id_seq,
  public.option_groups_id_seq, public.options_id_seq, public.order_item_options_id_seq,
  public.order_items_id_seq, public.orders_id_seq, public.payments_id_seq,
  public.status_events_id_seq, public.tables_id_seq
to service_role;

-- ---------------------------------------------------------------------------
-- 3. Functions: service_role only, see the top.
-- ---------------------------------------------------------------------------
grant execute on function
  public.my_role(),
  public.price_line(bigint,bigint,jsonb,integer),
  public.bills_reject_delete(),
  public.reject_change(),
  public.place_order(bigint,jsonb,uuid),
  public.bill_total(bigint),
  public.record_payment(bigint,text,integer,uuid,integer),
  public.payments_fill_voided_by_name(),
  public.staff_has_role(uuid,text[]),
  public.bills_guard(),
  public.orders_guard(),
  public.order_items_guard(),
  public.order_item_options_guard(),
  public.order_item_prices_guard(),
  public.payments_guard(),
  public.set_kitchen_status(bigint,text,uuid),
  public.cancel_order_item(bigint,text,uuid),
  public.cancel_order(bigint,text,uuid),
  public.cancel_bill(bigint,text,uuid),
  public.void_payment(bigint,text,uuid),
  public.staff_place_order(bigint,jsonb),
  public.staff_bill_total(bigint),
  public.staff_record_payment(bigint,text,integer,integer),
  public.staff_cancel_order_item(bigint,text),
  public.staff_cancel_order(bigint,text),
  public.staff_set_kitchen_status(bigint,text),
  public.manager_cancel_bill(bigint,text),
  public.manager_void_payment(bigint,text),
  public.new_table_token(),
  public.table_tokens_on_table_insert(),
  public.resolve_table_token(text),
  public.manager_rotate_table_token(bigint),
  public.manager_get_table_tokens(),
  public.order_line_check(jsonb),
  public.price_cart(jsonb),
  public.customer_order_limits(),
  public.kitchen_signal_orders(),
  public.kitchen_signal_order_items()
to service_role;

-- Screens and customers only (they ask who is logged in, or for a token), and
-- helpers that only the owner's functions call.
revoke all on function
  public.customer_place_order(text,jsonb,uuid),
  public.customer_get_bill(text),
  public.kitchen_get_board(),
  public.kitchen_set_status(bigint,text,text),
  public.kitchen_get_done(),
  public.waiter_get_tables(),
  public.waiter_get_table(bigint),
  public.waiter_place_order(bigint,jsonb,uuid),
  public.waiter_open_takeaway(text,jsonb,uuid),
  public.cash_change(integer,integer),
  public.waiter_preview_cash(bigint,integer),
  public.waiter_get_bill(bigint),
  public.bills_status_signal(),
  public.shop_settings_check(),
  public.waiter_preview_transfer(bigint),
  public.waiter_confirm_transfer(bigint,integer),
  public.receipt_tokens_check_payment(),
  public.new_receipt_token(),
  public.receipt_tokens_on_payment_insert(),
  public.customer_get_receipt(text),
  public.waiter_get_receipt_link(bigint),
  public.customer_receipt_window(),
  public.waiter_get_new_orders(),
  public.manager_get_menu(),
  public.manager_set_price(text,bigint,integer,integer),
  public.manager_set_available(text,bigint,boolean,boolean),
  public.kitchen_signals_purge(integer),
  public.export_csv_text(text),
  public.export_csv_time(timestamp with time zone),
  public.manager_export_day(date)
from service_role;

-- ---------------------------------------------------------------------------
-- 4. What an object made from now on gets by itself: nothing, for anybody but
--    its owner. service_role is in the list too, so that a migration that
--    forgets a grant fails locally and in CI, not first on the cloud.
--    A migration that makes a table, sequence or function grants it to every
--    role that uses it, service_role included.
-- ---------------------------------------------------------------------------
alter default privileges for role postgres
  revoke execute on functions from public;

alter default privileges for role postgres in schema public
  revoke all on tables from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on sequences from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on functions from public, anon, authenticated, service_role;

-- The owner's own line, so that the list reads the same on every project.
alter default privileges for role postgres in schema public grant all on tables to postgres;
alter default privileges for role postgres in schema public grant all on sequences to postgres;
alter default privileges for role postgres in schema public grant all on functions to postgres;
