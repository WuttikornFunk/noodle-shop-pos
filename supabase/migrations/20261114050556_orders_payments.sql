-- T4.2: orders, order items, chosen options, price copies, payments and a
-- minimal status log. Structure and the database rules that must hold
-- whatever code writes to them. Tested by
-- supabase/tests/database/06_orders_payments_test.sql.
--
--   bills ─< orders ─< order_items ─< order_item_options
--     │                    │
--     │                    └── order_item_prices   (1:1, the money)
--     └─< payments                                  (at most 1 not voided)
--   status_events  (append-only log for bill / order / order_item / payment)
--
-- Not here (later tasks): functions that place orders, total a bill, take
-- payment, cancel or void (T3.3-T3.6, T5.4, T7.x); the bill / kitchen state
-- machine (T3.9-T3.10); shifts (phase 2, C10); tokens (T5.1, T7.7); RLS
-- policies (T4.3). No columns are added in advance for any of these.
--
-- Why prices are a separate table: the kitchen must read orders and items
-- (T4.3) but must not see money (SPEC 5). RLS filters rows, not columns, so
-- the money lives in its own table that T4.3 can hide from the kitchen.
--
-- Copies (SPEC 5): names and prices are copied at sale time. Menu links
-- (menu_item_id, variant_id, option_id) are kept for reports only and are
-- emptied (ON DELETE SET NULL) if the menu row is deleted; the copies stay.
--
-- Who: staff columns (created_by, cancelled_by, received_by, voided_by,
-- actor_id) reference public.staff and RESTRICT, so they always name a real
-- staff account and an account with history cannot be deleted (deactivate it
-- instead). *_name columns copy the display name at that moment.
--
-- "Not blank" below means: contains at least one non-whitespace character.

-- ---------------------------------------------------------------------------
-- orders: one press of "send" (ordering more = a new order on the same bill)
-- ---------------------------------------------------------------------------
create table public.orders (
  id              bigint generated always as identity primary key,
  bill_id         bigint not null references public.bills (id) on delete restrict,
  source          text not null check (source in ('customer', 'staff')),
  created_by      uuid references public.staff (user_id) on delete restrict,
  created_by_name text,
  -- Kitchen status per order, not per dish (owner's choice 1ก).
  kitchen_status  text not null default 'pending'
                  check (kitchen_status in ('pending', 'cooking', 'done')),
  created_at      timestamptz not null default now(),
  -- staff order  <=> who pressed is recorded (SPEC 4.2);
  -- customer order => nobody is named.
  constraint orders_creator_matches_source check (
    (source = 'staff' and created_by is not null
       and created_by_name is not null and created_by_name ~ '[^[:space:]]')
    or (source = 'customer' and created_by is null and created_by_name is null)
  )
);

create index orders_bill_id_idx on public.orders (bill_id);

-- ---------------------------------------------------------------------------
-- order_items: one dish x quantity. No money here (the kitchen reads it).
-- ---------------------------------------------------------------------------
create table public.order_items (
  id                      bigint generated always as identity primary key,
  order_id                bigint not null references public.orders (id) on delete restrict,
  menu_item_id            bigint references public.menu_items (id) on delete set null,
  variant_id              bigint references public.menu_variants (id) on delete set null,
  item_name               text not null check (item_name ~ '[^[:space:]]'),
  variant_name            text not null check (variant_name ~ '[^[:space:]]'),
  quantity                integer not null check (quantity > 0),
  dining                  text not null default 'dine_in'
                          check (dining in ('dine_in', 'takeaway')),   -- SPEC 4.1
  -- Free text from customer / staff, no effect on price (owner's choice 2ข).
  note                    text check (note ~ '[^[:space:]]' and char_length(note) <= 100),
  status                  text not null default 'active'
                          check (status in ('active', 'cancelled')),
  cancel_reason           text,
  cancelled_by            uuid references public.staff (user_id) on delete restrict,
  cancelled_by_name       text,
  cancelled_at            timestamptz,
  -- C2: cancelled after the kitchen started; flagged for review.
  cancelled_after_cooking boolean not null default false,
  constraint order_items_cancel_fields check (
    (status = 'active'
       and cancel_reason is null and cancelled_by is null
       and cancelled_by_name is null and cancelled_at is null
       and not cancelled_after_cooking)
    or (status = 'cancelled'
       and cancel_reason is not null and cancel_reason ~ '[^[:space:]]'
       and cancelled_by is not null
       and cancelled_by_name is not null and cancelled_by_name ~ '[^[:space:]]'
       and cancelled_at is not null)
  ),
  -- Target of the two-column foreign key from order_item_prices, so the
  -- price row's quantity is always the dish's quantity.
  constraint order_items_id_quantity_key unique (id, quantity)
);

create index order_items_order_id_idx on public.order_items (order_id);

-- ---------------------------------------------------------------------------
-- order_item_options: options chosen for one dish. No money here.
-- ---------------------------------------------------------------------------
create table public.order_item_options (
  id            bigint generated always as identity primary key,
  order_item_id bigint not null references public.order_items (id) on delete restrict,
  option_id     bigint references public.options (id) on delete set null,
  group_name    text not null check (group_name ~ '[^[:space:]]'),
  option_name   text not null check (option_name ~ '[^[:space:]]'),
  quantity      integer not null check (quantity > 0),
  -- The same option at most once per dish (pieces go in quantity). Rows
  -- whose option was later deleted (option_id null) do not clash.
  -- This index also serves look-ups by order_item_id.
  constraint order_item_options_one_per_dish unique (order_item_id, option_id)
);

-- ---------------------------------------------------------------------------
-- order_item_prices: the money of each dish, copied at sale time (SPEC 5).
-- Whole baht, never negative (SPEC 5).
-- ---------------------------------------------------------------------------
create table public.order_item_prices (
  order_item_id bigint primary key,
  quantity      integer not null check (quantity > 0),
  unit_price    integer not null check (unit_price >= 0),
  line_total    integer not null check (line_total >= 0),
  -- Copy of the variant price and option prices used, e.g.
  -- {"variant": {"name": ..., "price": 60},
  --  "options": [{"name": ..., "price_delta": 15, "quantity": 2}]}
  price_detail  jsonb not null
                check (jsonb_typeof(price_detail) = 'object' and price_detail <> '{}'::jsonb),
  constraint order_item_prices_line_total check (line_total = unit_price * quantity),
  -- quantity must equal order_items.quantity: the pair must exist there.
  -- ON UPDATE NO ACTION: a priced dish's quantity cannot be changed alone.
  constraint order_item_prices_item_fkey
    foreign key (order_item_id, quantity)
    references public.order_items (id, quantity) on delete restrict
);

-- ---------------------------------------------------------------------------
-- payments: one confirmed payment per bill (C9), voidable by a manager (C11)
-- ---------------------------------------------------------------------------
create table public.payments (
  id               bigint generated always as identity primary key,
  bill_id          bigint not null references public.bills (id) on delete restrict,
  method           text not null check (method in ('cash', 'transfer')),
  amount_due       integer not null check (amount_due >= 0),     -- bill total when confirmed
  cash_received    integer check (cash_received >= 0),
  change_given     integer check (change_given >= 0),
  received_by      uuid not null references public.staff (user_id) on delete restrict,
  received_by_name text not null check (received_by_name ~ '[^[:space:]]'),
  received_at      timestamptz not null default now(),
  -- C10: shifts arrive in phase 2; no foreign key until that table exists.
  shift_id         bigint,
  voided_at        timestamptz,
  voided_by        uuid references public.staff (user_id) on delete restrict,
  void_reason      text,
  constraint payments_method_amounts check (
    (method = 'cash'
       and cash_received is not null and cash_received >= amount_due
       and change_given is not null and change_given = cash_received - amount_due)
    or (method = 'transfer' and cash_received is null and change_given is null)
  ),
  constraint payments_void_fields check (
    (voided_at is null and voided_by is null and void_reason is null)
    or (voided_at is not null and voided_by is not null
        and void_reason is not null and void_reason ~ '[^[:space:]]')
  )
);

create index payments_bill_id_idx on public.payments (bill_id);

-- At most one payment per bill that is not voided.
create unique index payments_one_live_per_bill
  on public.payments (bill_id) where voided_at is null;

-- ---------------------------------------------------------------------------
-- status_events: minimal append-only log (C3: status + reason + who + when).
-- actor_id empty = customer or system.
-- ---------------------------------------------------------------------------
create table public.status_events (
  id          bigint generated always as identity primary key,
  entity_type text not null check (entity_type in ('bill', 'order', 'order_item', 'payment')),
  entity_id   bigint not null,
  from_status text,
  to_status   text not null,
  reason      text,
  actor_id    uuid references public.staff (user_id) on delete restrict,
  actor_name  text,
  created_at  timestamptz not null default now()
);

create index status_events_entity_idx on public.status_events (entity_type, entity_id);

comment on table public.orders is
  'One press of "send". More orders on the same bill = ordering more. Never deleted (C3).';
comment on table public.order_items is
  'One dish x quantity with copied names. No money (kitchen reads it). Cancel = status + reason/who/when. Never deleted.';
comment on table public.order_item_options is
  'Options chosen for a dish, names copied. No money. Never deleted.';
comment on table public.order_item_prices is
  'Money of each dish, copied at sale time. Separate so RLS can hide it from the kitchen (T4.3). Never deleted.';
comment on table public.payments is
  'Confirmed payments. At most one not voided per bill (C9). shift_id empty until phase 2 (C10). Void = manager with reason (C11). Never deleted.';
comment on table public.status_events is
  'Append-only status log (C3). Never updated or deleted.';

-- ---------------------------------------------------------------------------
-- No real deletes (SPEC 5, C3) and an append-only log, for every role
-- including the database owner. One shared trigger function; each trigger
-- passes its own fixed reason code, which becomes the whole error message
-- (SQLSTATE P0001):
--   order_delete_forbidden, order_item_delete_forbidden,
--   order_item_option_delete_forbidden, order_item_price_delete_forbidden,
--   payment_delete_forbidden, status_event_delete_forbidden,
--   status_event_update_forbidden
-- TRUNCATE skips row triggers, so each table also has a statement-level
-- BEFORE TRUNCATE trigger with the same delete code.
-- ---------------------------------------------------------------------------
create function public.reject_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception using message = tg_argv[0], errcode = 'P0001';
end;
$$;

revoke execute on function public.reject_change() from public, anon, authenticated;

create trigger orders_reject_delete before delete on public.orders
  for each row execute function public.reject_change('order_delete_forbidden');
create trigger orders_reject_truncate before truncate on public.orders
  for each statement execute function public.reject_change('order_delete_forbidden');

create trigger order_items_reject_delete before delete on public.order_items
  for each row execute function public.reject_change('order_item_delete_forbidden');
create trigger order_items_reject_truncate before truncate on public.order_items
  for each statement execute function public.reject_change('order_item_delete_forbidden');

create trigger order_item_options_reject_delete before delete on public.order_item_options
  for each row execute function public.reject_change('order_item_option_delete_forbidden');
create trigger order_item_options_reject_truncate before truncate on public.order_item_options
  for each statement execute function public.reject_change('order_item_option_delete_forbidden');

create trigger order_item_prices_reject_delete before delete on public.order_item_prices
  for each row execute function public.reject_change('order_item_price_delete_forbidden');
create trigger order_item_prices_reject_truncate before truncate on public.order_item_prices
  for each statement execute function public.reject_change('order_item_price_delete_forbidden');

create trigger payments_reject_delete before delete on public.payments
  for each row execute function public.reject_change('payment_delete_forbidden');
create trigger payments_reject_truncate before truncate on public.payments
  for each statement execute function public.reject_change('payment_delete_forbidden');

create trigger status_events_reject_update before update on public.status_events
  for each row execute function public.reject_change('status_event_update_forbidden');
create trigger status_events_reject_delete before delete on public.status_events
  for each row execute function public.reject_change('status_event_delete_forbidden');
create trigger status_events_reject_truncate before truncate on public.status_events
  for each statement execute function public.reject_change('status_event_delete_forbidden');

-- ---------------------------------------------------------------------------
-- Access: RLS is on and there are NO policies yet, so anon and
-- authenticated (every staff role) can neither read nor write these tables.
-- The real rules come in T4.3: customer sees own table's bill, kitchen sees
-- orders / items / options but NOT order_item_prices or payments, waiter
-- takes orders and payments, manager sees everything and voids payments.
--
-- Table privileges: the schema defaults grant anon/authenticated
-- everything. Write privileges are revoked now (writes will go through
-- functions in T3.x / T4.3); TRUNCATE is not subject to RLS, so it goes too.
-- SELECT stays granted and returns no rows until T4.3 adds policies.
-- ---------------------------------------------------------------------------
alter table public.orders             enable row level security;
alter table public.order_items        enable row level security;
alter table public.order_item_options enable row level security;
alter table public.order_item_prices  enable row level security;
alter table public.payments           enable row level security;
alter table public.status_events      enable row level security;

revoke insert, update, delete, truncate, references, trigger
  on table public.orders, public.order_items, public.order_item_options,
           public.order_item_prices, public.payments, public.status_events
  from anon, authenticated;
