-- T3.10 (part B): internal functions for the valid state changes. The
-- table triggers of part A (20261114080000_state_machine_guards.sql)
-- enforce the rules for every writer; these functions add who may do it,
-- the reason, the locks and the status_events log (C3). Tested by
-- supabase/tests/database/09_state_machine_test.sql and
-- tests/integration/order-payment-race.int.test.ts.
--
--   set_kitchen_status(order, to, staff)     kitchen / manager
--   cancel_order_item(dish, reason, staff)   waiter / manager
--   cancel_order(order, reason, staff)       waiter / manager -> dishes cancelled
--   cancel_bill(bill, reason, staff)         manager
--   void_payment(payment, reason, staff)     manager
--
-- Every function checks in this order (as record_payment does):
--   (1) request format (SQLSTATE 22023): invalid_reason (null, empty or
--       whitespace only), invalid_kitchen_status
--   (2) lock the rows and check that they exist (*_not_found)
--   (3) state (bill_not_open, bill_not_paid, bill_cancelled,
--       item_already_cancelled, order_already_cancelled,
--       payment_already_voided, kitchen_status_transition_not_allowed)
--   (4) who: an ACTIVE staff account with the right role, else
--       staff_not_allowed (the display name is copied as it is now)
--   (5) write the change and its status_events row(s)
--   void_payment adds (6) table_has_open_bill before writing.
--
-- Locks (Read Committed). The bill row is where changes to one bill meet:
--   * place_order, record_payment, cancel_order_item,
--     cancel_order, cancel_bill and void_payment lock the bill FOR UPDATE,
--     so a dish cannot be cancelled while its bill is being paid (the one
--     that waits sees the other's result: bill_not_open, or
--     bill_total_changed in record_payment);
--   * set_kitchen_status locks the bill FOR SHARE (two kitchen screens do
--     not block each other on it, but a cancel / payment does), then the
--     order FOR UPDATE, so two screens pressing at once run one after the
--     other and the second sees the new status (T6.2);
--   * the cancel functions read kitchen_status while holding the bill FOR
--     UPDATE, which set_kitchen_status's FOR SHARE waits for, so the C2 flag
--     is decided on a status that cannot change under them;
--   * void_payment locks the table first, then the bill (the same order as
--     place_order: table, then bill), so the open-bill check cannot race a
--     new order at the same table.
-- Lock order is always table -> bill -> order -> dish / payment.
--
-- Internal: security invoker, search_path = '', no execute for public /
-- anon / authenticated (rule 6ค). T4.3, T6.2 and T7.x wrap them with
-- functions that check who is calling. All or nothing: no EXCEPTION
-- blocks, so any failure undoes everything the call wrote.
--
-- Not here: RLS policies, screen-facing functions (T4.3+), and
-- place_order / record_payment / price_line / bill_total (unchanged).

-- ---------------------------------------------------------------------------
-- set_kitchen_status
-- ---------------------------------------------------------------------------
create function public.set_kitchen_status(
  p_order_id      bigint,
  p_to            text,
  p_staff_user_id uuid
)
returns void
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_bill_id     bigint;
  v_bill_status text;
  v_from        text;
  v_staff_name  text;
begin
  -- (1)
  if p_to is null or p_to not in ('pending', 'cooking', 'done') then
    raise exception 'invalid_kitchen_status' using errcode = '22023';
  end if;

  -- (2) bill FOR SHARE, then the order FOR UPDATE (its current status is
  --     read after any other screen's change has committed).
  select o.bill_id into v_bill_id from public.orders as o where o.id = p_order_id;
  if not found then
    raise exception 'order_not_found' using errcode = 'P0001';
  end if;

  select b.status into v_bill_status from public.bills as b where b.id = v_bill_id for share;

  select o.kitchen_status into v_from
  from public.orders as o where o.id = p_order_id
  for update;

  -- (3)
  if v_bill_status = 'cancelled' then
    raise exception 'bill_cancelled' using errcode = 'P0001';
  end if;
  if (v_from, p_to) not in (
       ('pending', 'cooking'), ('pending', 'done'), ('cooking', 'done'),
       ('done', 'cooking'), ('cooking', 'pending')) then
    raise exception 'kitchen_status_transition_not_allowed' using errcode = 'P0001';
  end if;

  -- (4) kitchen or manager (a waiter does not run the kitchen screen)
  select s.display_name into v_staff_name
  from public.staff as s
  where s.user_id = p_staff_user_id and s.active and s.role in ('kitchen', 'manager');
  if not found then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- (5)
  update public.orders as o set kitchen_status = p_to where o.id = p_order_id;

  insert into public.status_events
    (entity_type, entity_id, from_status, to_status, actor_id, actor_name)
  values ('order', p_order_id, v_from, p_to, p_staff_user_id, v_staff_name);
end;
$$;

comment on function public.set_kitchen_status(bigint, text, uuid) is
  'Internal (T3.10). Kitchen status of one order: forward (skip allowed) or back one step, by an active kitchen / manager account; not on a cancelled bill. Logged in status_events. Wrapped by T6.2.';

-- ---------------------------------------------------------------------------
-- cancel_order_item
-- ---------------------------------------------------------------------------
create function public.cancel_order_item(
  p_order_item_id bigint,
  p_reason        text,
  p_staff_user_id uuid
)
returns void
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_bill_id        bigint;
  v_order_id       bigint;
  v_bill_status    text;
  v_item_status    text;
  v_kitchen_status text;
  v_staff_name     text;
begin
  -- (1)
  if p_reason is null or p_reason !~ '[^[:space:]]' then
    raise exception 'invalid_reason' using errcode = '22023';
  end if;

  -- (2) bill FOR UPDATE first (cancel vs payment, as in place_order), then the dish.
  select o.bill_id, o.id into v_bill_id, v_order_id
  from public.order_items as i
  join public.orders as o on o.id = i.order_id
  where i.id = p_order_item_id;
  if not found then
    raise exception 'order_item_not_found' using errcode = 'P0001';
  end if;

  select b.status into v_bill_status from public.bills as b where b.id = v_bill_id for update;

  select i.status into v_item_status
  from public.order_items as i where i.id = p_order_item_id
  for update;

  -- (3) a dish of a paid bill: void the payment first (SPEC 5)
  if v_bill_status <> 'open' then
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;
  if v_item_status = 'cancelled' then
    raise exception 'item_already_cancelled' using errcode = 'P0001';
  end if;

  -- (4) waiter or manager (C2; 3ก)
  select s.display_name into v_staff_name
  from public.staff as s
  where s.user_id = p_staff_user_id and s.active and s.role in ('waiter', 'manager');
  if not found then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- (5) C2: flagged when the kitchen had started.
  select o.kitchen_status into v_kitchen_status from public.orders as o where o.id = v_order_id;

  update public.order_items as i
  set status                  = 'cancelled',
      cancel_reason           = p_reason,
      cancelled_by            = p_staff_user_id,
      cancelled_by_name       = v_staff_name,
      cancelled_at            = now(),
      cancelled_after_cooking = (v_kitchen_status <> 'pending')
  where i.id = p_order_item_id;

  insert into public.status_events
    (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name)
  values ('order_item', p_order_item_id, 'active', 'cancelled', p_reason,
          p_staff_user_id, v_staff_name);
end;
$$;

comment on function public.cancel_order_item(bigint, text, uuid) is
  'Internal (T3.10). Cancels one dish with a reason, by an active waiter / manager, while the bill is open (C2: flagged if the kitchen had started). Locks the bill first. Logged in status_events. Wrapped by T7.1.';

-- ---------------------------------------------------------------------------
-- cancel_order: every dish of the order that is still active
-- ---------------------------------------------------------------------------
create function public.cancel_order(
  p_order_id      bigint,
  p_reason        text,
  p_staff_user_id uuid
)
returns integer
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_bill_id        bigint;
  v_bill_status    text;
  v_kitchen_status text;
  v_item_ids       bigint[];
  v_staff_name     text;
begin
  -- (1)
  if p_reason is null or p_reason !~ '[^[:space:]]' then
    raise exception 'invalid_reason' using errcode = '22023';
  end if;

  -- (2) bill FOR UPDATE first, then the active dishes.
  select o.bill_id into v_bill_id from public.orders as o where o.id = p_order_id;
  if not found then
    raise exception 'order_not_found' using errcode = 'P0001';
  end if;

  select b.status into v_bill_status from public.bills as b where b.id = v_bill_id for update;

  -- (3)
  if v_bill_status <> 'open' then
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;

  select coalesce(array_agg(s.id order by s.id), '{}')
    into v_item_ids
  from (select i.id
        from public.order_items as i
        where i.order_id = p_order_id and i.status = 'active'
        order by i.id
        for update) as s;

  if cardinality(v_item_ids) = 0 then
    raise exception 'order_already_cancelled' using errcode = 'P0001';
  end if;

  -- (4)
  select s.display_name into v_staff_name
  from public.staff as s
  where s.user_id = p_staff_user_id and s.active and s.role in ('waiter', 'manager');
  if not found then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- (5)
  select o.kitchen_status into v_kitchen_status from public.orders as o where o.id = p_order_id;

  update public.order_items as i
  set status                  = 'cancelled',
      cancel_reason           = p_reason,
      cancelled_by            = p_staff_user_id,
      cancelled_by_name       = v_staff_name,
      cancelled_at            = now(),
      cancelled_after_cooking = (v_kitchen_status <> 'pending')
  where i.id = any (v_item_ids);

  insert into public.status_events
    (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name)
  select 'order_item', x.id, 'active', 'cancelled', p_reason, p_staff_user_id, v_staff_name
  from unnest(v_item_ids) as x(id)
  order by x.id;

  return cardinality(v_item_ids);
end;
$$;

comment on function public.cancel_order(bigint, text, uuid) is
  'Internal (T3.10). Cancels every active dish of one order with the same reason (as cancel_order_item); returns how many. order_already_cancelled if none is left. Wrapped by T7.1.';

-- ---------------------------------------------------------------------------
-- cancel_bill: manager only (SPEC 5); the dishes are not touched
-- ---------------------------------------------------------------------------
create function public.cancel_bill(
  p_bill_id       bigint,
  p_reason        text,
  p_staff_user_id uuid
)
returns void
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_bill_status text;
  v_staff_name  text;
begin
  -- (1)
  if p_reason is null or p_reason !~ '[^[:space:]]' then
    raise exception 'invalid_reason' using errcode = '22023';
  end if;

  -- (2)
  select b.status into v_bill_status from public.bills as b where b.id = p_bill_id for update;
  if not found then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;

  -- (3)
  if v_bill_status <> 'open' then
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;

  -- (4)
  select s.display_name into v_staff_name
  from public.staff as s
  where s.user_id = p_staff_user_id and s.active and s.role = 'manager';
  if not found then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- (5)
  update public.bills as b
  set status = 'cancelled', closed_at = now()
  where b.id = p_bill_id;

  insert into public.status_events
    (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name)
  values ('bill', p_bill_id, 'open', 'cancelled', p_reason, p_staff_user_id, v_staff_name);
end;
$$;

comment on function public.cancel_bill(bigint, text, uuid) is
  'Internal (T3.10). Cancels an open bill with a reason, by an active manager (SPEC 5); dishes untouched. Logged in status_events (who / why). Wrapped by a manager screen later.';

-- ---------------------------------------------------------------------------
-- void_payment: manager only (C11); the bill goes back to open
-- ---------------------------------------------------------------------------
create function public.void_payment(
  p_payment_id    bigint,
  p_reason        text,
  p_staff_user_id uuid
)
returns void
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_bill_id     bigint;
  v_table_id    bigint;
  v_bill_status text;
  v_voided_at   timestamptz;
  v_staff_name  text;
begin
  -- (1)
  if p_reason is null or p_reason !~ '[^[:space:]]' then
    raise exception 'invalid_reason' using errcode = '22023';
  end if;

  -- (2) table FOR UPDATE (as place_order), then the bill, then the payment.
  select p.bill_id, b.table_id into v_bill_id, v_table_id
  from public.payments as p
  join public.bills as b on b.id = p.bill_id
  where p.id = p_payment_id;
  if not found then
    raise exception 'payment_not_found' using errcode = 'P0001';
  end if;

  perform 1 from public.tables as t where t.id = v_table_id for update;
  select b.status into v_bill_status from public.bills as b where b.id = v_bill_id for update;
  select p.voided_at into v_voided_at from public.payments as p where p.id = p_payment_id for update;

  -- (3)
  if v_voided_at is not null then
    raise exception 'payment_already_voided' using errcode = 'P0001';
  end if;
  if v_bill_status <> 'paid' then
    raise exception 'bill_not_paid' using errcode = 'P0001';
  end if;

  -- (4)
  select s.display_name into v_staff_name
  from public.staff as s
  where s.user_id = p_staff_user_id and s.active and s.role = 'manager';
  if not found then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- (6) New customers already ordered at this table after paying: the
  --     paid bill cannot be reopened beside their open bill (one open bill
  --     per table). Known phase 1 limit (C11): the manager fixes it in the
  --     database; the full button is phase 2.
  if exists (select 1 from public.bills as b
             where b.table_id = v_table_id and b.status = 'open' and b.id <> v_bill_id) then
    raise exception 'table_has_open_bill' using errcode = 'P0001';
  end if;

  -- (5) void the payment FIRST, then reopen the bill (the bills trigger
  --     allows paid -> open only when no live payment is left).
  update public.payments as p
  set voided_at      = now(),
      voided_by      = p_staff_user_id,
      voided_by_name = v_staff_name,
      void_reason    = p_reason
  where p.id = p_payment_id;

  update public.bills as b
  set status = 'open', closed_at = null
  where b.id = v_bill_id;

  insert into public.status_events
    (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name)
  values
    ('payment', p_payment_id, 'received', 'voided', p_reason, p_staff_user_id, v_staff_name),
    ('bill',    v_bill_id,    'paid',     'open',   p_reason, p_staff_user_id, v_staff_name);
end;
$$;

comment on function public.void_payment(bigint, text, uuid) is
  'Internal (T3.10). Voids a payment once, with a reason, by an active manager (C11); the paid bill goes back to open. table_has_open_bill if the table already has another open bill. Logged for the payment and the bill.';

-- Internal: nobody but the owner (and service_role via the owner's
-- defaults) may call them directly (rule 6ค).
revoke execute on function public.set_kitchen_status(bigint, text, uuid) from public, anon, authenticated;
revoke execute on function public.cancel_order_item(bigint, text, uuid)  from public, anon, authenticated;
revoke execute on function public.cancel_order(bigint, text, uuid)       from public, anon, authenticated;
revoke execute on function public.cancel_bill(bigint, text, uuid)        from public, anon, authenticated;
revoke execute on function public.void_payment(bigint, text, uuid)       from public, anon, authenticated;
