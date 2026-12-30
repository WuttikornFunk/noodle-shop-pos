-- T3.10 (part A): the state machine and the "copies are never edited" rules
-- as triggers on the tables, for EVERY role (the database owner included).
-- Tested by supabase/tests/database/09_state_machine_test.sql (T3.9); the
-- rules are in the header of that file (agreed with the
-- owner). The functions that make the valid changes are in part B
-- (20261114080100_state_machine_functions.sql).
--
-- Why AFTER ROW triggers (not BEFORE): a BEFORE trigger runs before the
-- table's CHECK constraints and before the foreign key checks, so its
-- reason code would replace the 23514 / 23503 errors that tests 05 and 06
-- already expect (e.g. "cancelling without a reason" -> 23514, "changing
-- the quantity of a priced dish" -> 23503). An AFTER ROW trigger runs after
-- the row passed its checks; raising there still undoes the whole
-- statement. Non-deferrable foreign key triggers are also AFTER ROW and
-- fire first, because triggers on one table fire in name order and their
-- names start with "RI_ConstraintTrigger" (upper case sorts before the
-- lower-case names used here). The only BEFORE trigger here fills in a
-- value (payments.voided_by_name) and never rejects.
--
-- The guard functions are SECURITY DEFINER: they read staff, bills and
-- payments to decide, and must see the real rows whatever row-level
-- security the caller has (T4.3 will add policies). They take nothing from
-- the caller but the row being written, set search_path = '', and nobody
-- may call them directly (they are trigger functions).
--
-- Reason codes (SQLSTATE P0001, the whole message):
--   bill_has_no_payment, bill_has_live_payment, bill_cancelled,
--   bill_status_transition_not_allowed, bill_not_open,
--   kitchen_status_transition_not_allowed, item_status_transition_not_allowed,
--   item_already_cancelled, cancelled_after_cooking_required,
--   payment_already_voided, staff_not_allowed, copy_is_immutable,
--   bill_delete_forbidden (TRUNCATE bills).
--
-- ON DELETE SET NULL and "copies are never edited": deleting a sold menu
-- item / variant / option makes its foreign key run
--   UPDATE ... SET menu_item_id (variant_id, option_id) = NULL
-- on the sold rows. The guards allow exactly that: a link may change only
-- from a value to NULL, and only when the row it pointed to no longer
-- exists (the deleted parent is already gone when the cascaded update's
-- triggers run). Emptying a link to a menu row that still exists is
-- copy_is_immutable. This is allowed in any state (paid bill, cancelled
-- dish), because the copies themselves do not change.
--
-- Not here: RLS policies and the functions screens call (T4.3+).

-- ---------------------------------------------------------------------------
-- payments.voided_by_name: copy of the voiding manager's name (noted in
-- T4.2 / T7.6), part of the void check.
-- ---------------------------------------------------------------------------
alter table public.payments add column voided_by_name text;

alter table public.payments drop constraint payments_void_fields;
alter table public.payments add constraint payments_void_fields check (
  (voided_at is null and voided_by is null and voided_by_name is null and void_reason is null)
  or (voided_at is not null and voided_by is not null
      and voided_by_name is not null and voided_by_name ~ '[^[:space:]]'
      and void_reason is not null and void_reason ~ '[^[:space:]]')
);

-- A direct void that names the manager but not the name (e.g. test 06,
-- written before this column) gets the manager's current display name, as
-- every other *_name column copies it. Never rejects: the AFTER guard and
-- the check decide.
create function public.payments_fill_voided_by_name() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.voided_at is null and new.voided_by is not null and new.voided_by_name is null then
    select s.display_name into new.voided_by_name
    from public.staff as s
    where s.user_id = new.voided_by;
  end if;
  return new;
end;
$$;

create trigger payments_fill_voided_by_name
  before update on public.payments
  for each row execute function public.payments_fill_voided_by_name();

-- ---------------------------------------------------------------------------
-- Helper: is this an active staff account with one of these roles?
-- ---------------------------------------------------------------------------
create function public.staff_has_role(p_user_id uuid, p_roles text[]) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.staff as s
    where s.user_id = p_user_id and s.active and s.role::text = any (p_roles))
$$;

-- ---------------------------------------------------------------------------
-- bills
--   insert: never already paid (no payment can exist for a new id)
--   open -> paid       needs a live payment
--   open -> cancelled  allowed here (who and why: cancel_bill)
--   paid -> open       needs no live payment left
--   cancelled -> any change: never; anything else: never
-- ---------------------------------------------------------------------------
create function public.bills_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_live boolean;
begin
  v_live := exists (select 1 from public.payments as p
                    where p.bill_id = new.id and p.voided_at is null);

  if tg_op = 'INSERT' then
    if new.status = 'paid' and not v_live then
      raise exception 'bill_has_no_payment' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if old.status = 'cancelled' then
    if new is distinct from old then
      raise exception 'bill_cancelled' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if new.status = old.status then
    return null;
  elsif old.status = 'open' and new.status = 'paid' then
    if not v_live then
      raise exception 'bill_has_no_payment' using errcode = 'P0001';
    end if;
  elsif old.status = 'open' and new.status = 'cancelled' then
    null;
  elsif old.status = 'paid' and new.status = 'open' then
    if v_live then
      raise exception 'bill_has_live_payment' using errcode = 'P0001';
    end if;
  else
    raise exception 'bill_status_transition_not_allowed' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger bills_guard
  after insert or update on public.bills
  for each row execute function public.bills_guard();

-- T4.1 follow-up (T3.10): TRUNCATE skips row triggers, so bills gets a
-- statement-level guard like the T4.2 tables.
create trigger bills_reject_truncate before truncate on public.bills
  for each statement execute function public.reject_change('bill_delete_forbidden');

-- ---------------------------------------------------------------------------
-- orders: added only to an open bill, starting pending; afterwards only
-- kitchen_status changes, by the rules (1ก / 2ก), never on a cancelled bill.
-- ---------------------------------------------------------------------------
create function public.orders_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bill_status text;
begin
  select b.status into v_bill_status from public.bills as b where b.id = new.bill_id;

  if tg_op = 'INSERT' then
    if v_bill_status is distinct from 'open' then
      raise exception 'bill_not_open' using errcode = 'P0001';
    end if;
    if new.kitchen_status <> 'pending' then
      raise exception 'kitchen_status_transition_not_allowed' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if (new.id, new.bill_id, new.source, new.created_by, new.created_by_name, new.created_at)
     is distinct from
     (old.id, old.bill_id, old.source, old.created_by, old.created_by_name, old.created_at) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;

  if v_bill_status = 'cancelled' then
    raise exception 'bill_cancelled' using errcode = 'P0001';
  end if;

  -- Forward (skip allowed) and back one step; never the same status again
  -- and never done -> pending.
  if (old.kitchen_status, new.kitchen_status) not in (
       ('pending', 'cooking'), ('pending', 'done'), ('cooking', 'done'),
       ('done', 'cooking'), ('cooking', 'pending')) then
    raise exception 'kitchen_status_transition_not_allowed' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger orders_guard
  after insert or update on public.orders
  for each row execute function public.orders_guard();

-- ---------------------------------------------------------------------------
-- order_items: added only to an open bill, starting active; copies never
-- change (menu links may only be emptied by their foreign key);
-- active -> cancelled by an active waiter / manager while the bill is open,
-- flagged when the kitchen had started (C2); cancelled is final.
-- ---------------------------------------------------------------------------
create function public.order_items_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bill_status    text;
  v_kitchen_status text;
begin
  select b.status, o.kitchen_status
    into v_bill_status, v_kitchen_status
  from public.orders as o
  join public.bills as b on b.id = o.bill_id
  where o.id = new.order_id;

  if tg_op = 'INSERT' then
    if v_bill_status is distinct from 'open' then
      raise exception 'bill_not_open' using errcode = 'P0001';
    end if;
    if new.status <> 'active' then
      raise exception 'item_status_transition_not_allowed' using errcode = 'P0001';
    end if;
    return null;
  end if;

  -- Menu links: unchanged, or emptied because the menu row is gone.
  if new.menu_item_id is distinct from old.menu_item_id
     and not (new.menu_item_id is null
              and not exists (select 1 from public.menu_items as m
                              where m.id = old.menu_item_id)) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;
  if new.variant_id is distinct from old.variant_id
     and not (new.variant_id is null
              and not exists (select 1 from public.menu_variants as v
                              where v.id = old.variant_id)) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;

  -- Copies.
  if (new.id, new.order_id, new.item_name, new.variant_name, new.quantity, new.dining, new.note)
     is distinct from
     (old.id, old.order_id, old.item_name, old.variant_name, old.quantity, old.dining, old.note) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;

  -- Status and cancel columns.
  if old.status = 'cancelled' then
    if new.status <> 'cancelled' then
      raise exception 'item_status_transition_not_allowed' using errcode = 'P0001';
    end if;
    if (new.cancel_reason, new.cancelled_by, new.cancelled_by_name,
        new.cancelled_at, new.cancelled_after_cooking)
       is distinct from
       (old.cancel_reason, old.cancelled_by, old.cancelled_by_name,
        old.cancelled_at, old.cancelled_after_cooking) then
      raise exception 'item_already_cancelled' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if new.status = 'active' then
    -- Still active: the check keeps every cancel column empty.
    return null;
  end if;

  -- active -> cancelled
  if v_bill_status is distinct from 'open' then
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;
  if not public.staff_has_role(new.cancelled_by, array['waiter', 'manager']) then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;
  if v_kitchen_status <> 'pending' and not new.cancelled_after_cooking then
    raise exception 'cancelled_after_cooking_required' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger order_items_guard
  after insert or update on public.order_items
  for each row execute function public.order_items_guard();

-- ---------------------------------------------------------------------------
-- order_item_options: added only to an open bill; never changed, except
-- option_id emptied by its foreign key.
-- ---------------------------------------------------------------------------
create function public.order_item_options_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1
                   from public.order_items as i
                   join public.orders as o on o.id = i.order_id
                   join public.bills as b on b.id = o.bill_id
                   where i.id = new.order_item_id and b.status = 'open') then
      raise exception 'bill_not_open' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if new.option_id is distinct from old.option_id
     and not (new.option_id is null
              and not exists (select 1 from public.options as op
                              where op.id = old.option_id)) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;
  if (new.id, new.order_item_id, new.group_name, new.option_name, new.quantity)
     is distinct from
     (old.id, old.order_item_id, old.group_name, old.option_name, old.quantity) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger order_item_options_guard
  after insert or update on public.order_item_options
  for each row execute function public.order_item_options_guard();

-- ---------------------------------------------------------------------------
-- order_item_prices: added only to an open bill; never changed at all.
-- ---------------------------------------------------------------------------
create function public.order_item_prices_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1
                   from public.order_items as i
                   join public.orders as o on o.id = i.order_id
                   join public.bills as b on b.id = o.bill_id
                   where i.id = new.order_item_id and b.status = 'open') then
      raise exception 'bill_not_open' using errcode = 'P0001';
    end if;
    return null;
  end if;

  raise exception 'copy_is_immutable' using errcode = 'P0001';
end;
$$;

create trigger order_item_prices_guard
  after insert or update on public.order_item_prices
  for each row execute function public.order_item_prices_guard();

-- ---------------------------------------------------------------------------
-- payments: added only to an open bill and not already voided; afterwards
-- only the one-time void (void columns from empty to filled) by an active
-- manager (C11). Whether the bill is paid and goes back to open is
-- void_payment's job (part B).
-- ---------------------------------------------------------------------------
create function public.payments_guard() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.bills as b
                   where b.id = new.bill_id and b.status = 'open') then
      raise exception 'bill_not_open' using errcode = 'P0001';
    end if;
    if new.voided_at is not null then
      raise exception 'payment_already_voided' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if old.voided_at is not null then
    if new is distinct from old then
      raise exception 'payment_already_voided' using errcode = 'P0001';
    end if;
    return null;
  end if;

  if (new.id, new.bill_id, new.method, new.amount_due, new.cash_received, new.change_given,
      new.received_by, new.received_by_name, new.received_at, new.shift_id)
     is distinct from
     (old.id, old.bill_id, old.method, old.amount_due, old.cash_received, old.change_given,
      old.received_by, old.received_by_name, old.received_at, old.shift_id) then
    raise exception 'copy_is_immutable' using errcode = 'P0001';
  end if;

  if new.voided_at is null then
    return null;   -- nothing changed (the check keeps the void columns empty)
  end if;

  if not public.staff_has_role(new.voided_by, array['manager']) then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger payments_guard
  after insert or update on public.payments
  for each row execute function public.payments_guard();

comment on column public.payments.voided_by_name is
  'Display name of the manager who voided the payment, copied at that moment (C11).';

-- Trigger / helper functions: nobody calls them directly (rule 6ค).
revoke execute on function public.payments_fill_voided_by_name() from public, anon, authenticated;
revoke execute on function public.staff_has_role(uuid, text[]) from public, anon, authenticated;
revoke execute on function public.bills_guard() from public, anon, authenticated;
revoke execute on function public.orders_guard() from public, anon, authenticated;
revoke execute on function public.order_items_guard() from public, anon, authenticated;
revoke execute on function public.order_item_options_guard() from public, anon, authenticated;
revoke execute on function public.order_item_prices_guard() from public, anon, authenticated;
revoke execute on function public.payments_guard() from public, anon, authenticated;
