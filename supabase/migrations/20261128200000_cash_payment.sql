-- T7.5 (part 1): cash payment data. Tested by
-- supabase/tests/database/25_cash_payment_test.sql and
-- tests/integration/cash-payment.int.test.ts. Design:
-- docs/design/waiter-ui.md section 12 (project owner, 28 Nov 2026:
-- Q1ก Q2ก Q3ข Q4ก Q6ก).
--
-- A  public.cash_change(p_total, p_received): the ONE change formula
--    (Q2ก), received - total. Internal: immutable, search_path '', no
--    execute for public / anon / authenticated / service_role. null or a
--    negative input -> 22023 invalid_cash_change_input; received < total
--    -> P0001 cash_insufficient; so it never returns a negative change.
--
-- B  public.record_payment: create or replace, copied from
--    20261114072257_record_payment.sql (the only definition). The only
--    change is the change expression in step (6):
--      -    v_change := p_cash_received - v_total;
--      +    v_change := public.cash_change(v_total, p_cash_received);
--    It runs after the function's own cash_insufficient check, so the
--    result and every reason code are the same. Steps, lock, reason codes,
--    signature, security invoker, volatile, search_path, comment and
--    grants are unchanged (create or replace keeps the comment and the
--    privileges).
--
-- C  public.waiter_preview_cash(p_bill_id, p_cash_received) (Q1ก): what
--    the cash sheet shows before "confirm". stable, security definer,
--    search_path '', execute for authenticated only. Role first (waiter /
--    manager, else staff_not_allowed); cash null / < 0 -> 22023
--    invalid_cash_received; bill_not_found; bill_not_open. Returns
--    {amount_due, cash_received, enough, change_given, short_by} with
--    amount_due = bill_total; enough: change_given = cash_change, short_by
--    null; not enough: change_given null, short_by = amount_due - cash.
--    Reads only: no row lock, no write. The screen confirms with
--    staff_record_payment(..., expected_total = amount_due), which
--    rejects bill_total_changed if the total moved in between.
--
-- D  public.waiter_get_bill(p_bill_id) (Q2ก of T7.4, Q4ก): the bill page.
--    Same attributes as C. {server_now, table: {table_id, name, kind},
--    bill: {bill_id, status, customer_label, opened_at, closed_at, total,
--    rounds, payments}}; rounds and payments are built exactly as in
--    waiter_get_table (20261128100000_bill_page.sql); a live payment has
--    voided null. Scope: an open bill, or a bill opened or closed today in
--    Asia/Bangkok; anything else is bill_not_found, the same answer as an
--    unknown id. No uuid, no payment id, nothing from status_events (the
--    cancel reason is not shown, Q8ก).
--
-- E  Trigger bills_status_signal (Q6ก): AFTER UPDATE ON bills, FOR EACH
--    STATEMENT with transition tables (as the T6.1 signal triggers). For
--    each bill whose status changed (pay, cancel, void back to open) it
--    writes ONE kitchen_board_signals row, order_id = the bill's latest
--    order (created_at, id). A bill without orders gets no signal (the
--    column is not null) and no error. The waiter and kitchen screens
--    already listen to this table and reload; no screen code changes.
--    Locks: it reads orders and inserts signals, nothing else; the foreign
--    key check takes FOR KEY SHARE on that one order row. Every caller
--    already holds the bill FOR UPDATE (record_payment, cancel_bill,
--    void_payment), and the only function that locks an order FOR UPDATE
--    (set_kitchen_status) takes that bill FOR SHARE first, so the lock
--    order table -> bill -> order is kept. The insert cannot fail on a
--    valid order, so paying, cancelling and voiding cannot fail because of
--    it.
--
-- Not changed: staff_record_payment, void_payment, cancel_bill, the
-- guards, waiter_get_table, kitchen_*, customer_*. Q7 (reason length for
-- cancel_bill / void_payment) is carried to the manager screen.

-- ---------------------------------------------------------------------------
-- A. cash_change
-- ---------------------------------------------------------------------------
create function public.cash_change(p_total integer, p_received integer)
returns integer
language plpgsql
immutable
security invoker
set search_path = ''
as $$
begin
  if p_total is null or p_received is null or p_total < 0 or p_received < 0 then
    raise exception 'invalid_cash_change_input' using errcode = '22023';
  end if;
  if p_received < p_total then
    raise exception 'cash_insufficient' using errcode = 'P0001';
  end if;
  return p_received - p_total;
end;
$$;

comment on function public.cash_change(integer, integer) is
  'Internal (T7.5). The one change formula: received - total, never negative. null / negative -> invalid_cash_change_input, received < total -> cash_insufficient. Used by record_payment and waiter_preview_cash.';

revoke all on function public.cash_change(integer, integer) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- B. record_payment (only the change expression differs)
-- ---------------------------------------------------------------------------
create or replace function public.record_payment(
  p_bill_id        bigint,
  p_method         text,
  p_cash_received  integer,
  p_staff_user_id  uuid,
  p_expected_total integer
)
returns table (payment_id bigint, amount_due integer, change_given integer)
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_bill_status text;
  v_staff_name  text;
  v_total       integer;   -- the real total, from bill_total
  v_change      integer;   -- cash: received - total; transfer: empty
  v_payment_id  bigint;
begin
  -- =========================================================================
  -- (1) Is the request well-formed? (SQLSTATE 22023)
  --     Checked before anything is locked or read.
  -- =========================================================================

  -- 1a. Exactly one of the two methods (C9). null / 'card' / 'CASH' -> no.
  if p_method is null or p_method not in ('cash', 'transfer') then
    raise exception 'invalid_method' using errcode = '22023';
  end if;

  -- 1b. Cash needs the amount received, zero or more.
  --     Transfer must NOT carry an amount received (not even 0).
  if p_method = 'cash' then
    if p_cash_received is null or p_cash_received < 0 then
      raise exception 'invalid_cash_received' using errcode = '22023';
    end if;
  else
    if p_cash_received is not null then
      raise exception 'cash_received_not_allowed' using errcode = '22023';
    end if;
  end if;

  -- 1c. The total the staff member saw on screen, zero or more.
  if p_expected_total is null or p_expected_total < 0 then
    raise exception 'invalid_expected_total' using errcode = '22023';
  end if;

  -- (Decimals such as 100.5 never get here: every money parameter is
  --  integer and there is no numeric version of this function, rule 6จ.)

  -- =========================================================================
  -- (2) Lock the bill row (FOR UPDATE), so two presses of "received" on the
  --     same bill run one after the other: the second one waits, then sees
  --     the bill already paid and stops at (3).
  -- (3) The bill must exist and still be open.
  -- =========================================================================
  select b.status
    into v_bill_status
  from public.bills as b
  where b.id = p_bill_id
  for update;

  if not found then                       -- unknown id, or null id
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;
  if v_bill_status <> 'open' then         -- 'paid' or 'cancelled'
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;

  -- =========================================================================
  -- (4) Who received the money: an ACTIVE staff account with role waiter or
  --     manager (3ก; the kitchen does not take money). The display name is
  --     copied as it is now.
  -- =========================================================================
  select s.display_name
    into v_staff_name
  from public.staff as s
  where s.user_id = p_staff_user_id
    and s.active
    and s.role in ('waiter', 'manager');

  if not found then                       -- kitchen, inactive, not staff, null
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- =========================================================================
  -- (5) The real total comes from the single total function, never from the
  --     caller. It must equal the total the staff member saw on screen.
  -- =========================================================================
  v_total := public.bill_total(p_bill_id);

  if v_total <> p_expected_total then
    raise exception 'bill_total_changed' using errcode = 'P0001';
  end if;

  -- =========================================================================
  -- (6) Change.
  --     cash:     received must cover the total; change = received - total
  --               (no upper limit, 2ข; 0-baht bill: received 0, change 0, 1ก)
  --     transfer: no change (empty)
  -- =========================================================================
  if p_method = 'cash' then
    if p_cash_received < v_total then
      raise exception 'cash_insufficient' using errcode = 'P0001';
    end if;
    v_change := public.cash_change(v_total, p_cash_received);
  else
    v_change := null;
  end if;

  -- =========================================================================
  -- (7) Record the payment FIRST. amount_due = the real total; the
  --     receiver's name is copied. (The payments table checks again that
  --     cash amounts add up and that a bill has at most one live payment.)
  -- =========================================================================
  insert into public.payments as p
    (bill_id, method, amount_due, cash_received, change_given,
     received_by, received_by_name)
  values
    (p_bill_id, p_method, v_total, p_cash_received, v_change,
     p_staff_user_id, v_staff_name)
  returning p.id into v_payment_id;

  -- =========================================================================
  -- (8) THEN close the bill.
  -- =========================================================================
  update public.bills as b
  set status    = 'paid',
      closed_at = now()
  where b.id = p_bill_id;

  -- =========================================================================
  -- (9) Log the bill's status change with who did it (C3).
  -- =========================================================================
  insert into public.status_events
    (entity_type, entity_id, from_status, to_status, actor_id, actor_name)
  values
    ('bill', p_bill_id, 'open', 'paid', p_staff_user_id, v_staff_name);

  -- =========================================================================
  -- (10) Return what the screen shows (it never computes change itself).
  -- =========================================================================
  payment_id   := v_payment_id;
  amount_due   := v_total;
  change_given := v_change;
  return next;
end;
$$;

-- ---------------------------------------------------------------------------
-- C. waiter_preview_cash
-- ---------------------------------------------------------------------------
create function public.waiter_preview_cash(p_bill_id bigint, p_cash_received integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_total  integer;
begin
  -- Who: before anything else.
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if p_cash_received is null or p_cash_received < 0 then
    raise exception 'invalid_cash_received' using errcode = '22023';
  end if;

  -- A plain read (no row lock): the real check is record_payment's.
  select b.status into v_status from public.bills as b where b.id = p_bill_id;
  if not found then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;
  if v_status <> 'open' then
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;

  v_total := public.bill_total(p_bill_id);

  if p_cash_received >= v_total then
    return jsonb_build_object(
      'amount_due',    v_total,
      'cash_received', p_cash_received,
      'enough',        true,
      'change_given',  public.cash_change(v_total, p_cash_received),
      'short_by',      null);
  end if;

  return jsonb_build_object(
    'amount_due',    v_total,
    'cash_received', p_cash_received,
    'enough',        false,
    'change_given',  null,
    'short_by',      v_total - p_cash_received);
end;
$$;

comment on function public.waiter_preview_cash(bigint, integer) is
  'T7.5. Cash sheet preview (waiter / manager): {amount_due, cash_received, enough, change_given, short_by}. amount_due = bill_total; change from cash_change; short_by = amount_due - cash when not enough. staff_not_allowed first, then invalid_cash_received, bill_not_found, bill_not_open. Read only: no lock, no write. Confirm with staff_record_payment(expected_total = amount_due).';

revoke all on function public.waiter_preview_cash(bigint, integer) from public, anon, authenticated, service_role;
grant execute on function public.waiter_preview_cash(bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- D. waiter_get_bill
-- ---------------------------------------------------------------------------
create function public.waiter_get_bill(p_bill_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_bill     record;
  v_table    record;
  v_rounds   jsonb;
  v_payments jsonb;
  v_today    date := (now() at time zone 'Asia/Bangkok')::date;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- Scope (Q4ก): open, or opened / closed today in Asia/Bangkok. Anything
  -- else is answered exactly as an unknown id.
  select b.id, b.table_id, b.status, b.opened_at, b.closed_at, b.customer_label
    into v_bill
  from public.bills as b
  where b.id = p_bill_id
    and (b.status = 'open'
         or (b.opened_at at time zone 'Asia/Bangkok')::date = v_today
         or (b.closed_at at time zone 'Asia/Bangkok')::date = v_today);

  if not found then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;

  select t.id, t.name, t.kind
    into v_table
  from public.tables as t
  where t.id = v_bill.table_id;

  -- rounds and payments: as waiter_get_table (20261128100000_bill_page.sql).
  select coalesce(jsonb_agg(jsonb_build_object(
           'round',          x.n,
           'order_id',       x.id,
           'ordered_at',     x.created_at,
           'source',         x.source,
           'ordered_by_name', x.created_by_name,
           'kitchen_status', x.kitchen_status,
           'items',          x.items) order by x.n), '[]'::jsonb)
    into v_rounds
  from (
    select o.id, o.created_at, o.source, o.created_by_name, o.kitchen_status,
           row_number() over (order by o.created_at, o.id) as n,
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'order_item_id', oi.id,
                     'item_name',     oi.item_name,
                     'variant_name',  oi.variant_name,
                     'options',       (select coalesce(jsonb_agg(
                                          case when oo.quantity > 1
                                               then oo.option_name || ' × ' || oo.quantity::text
                                               else oo.option_name end
                                          order by oo.id), '[]'::jsonb)
                                       from public.order_item_options as oo
                                       where oo.order_item_id = oi.id),
                     'quantity',      oi.quantity,
                     'dining',        oi.dining,
                     'note',          oi.note,
                     'line_total',    p.line_total,
                     'cancelled',
                       case when oi.status = 'cancelled' then jsonb_build_object(
                         'reason',        oi.cancel_reason,
                         'by_name',       oi.cancelled_by_name,
                         'at',            oi.cancelled_at,
                         'after_cooking', oi.cancelled_after_cooking)
                       end) order by oi.id), '[]'::jsonb)
            from public.order_items as oi
            join public.order_item_prices as p
              on p.order_item_id = oi.id
            where oi.order_id = o.id) as items
    from public.orders as o
    where o.bill_id = v_bill.id
  ) as x;

  select coalesce(jsonb_agg(jsonb_build_object(
           'method',           p.method,
           'amount_due',       p.amount_due,
           'cash_received',    p.cash_received,
           'change_given',     p.change_given,
           'received_by_name', p.received_by_name,
           'received_at',      p.received_at,
           'voided',
             case when p.voided_at is not null then jsonb_build_object(
               'reason',  p.void_reason,
               'by_name', p.voided_by_name,
               'at',      p.voided_at)
             end) order by p.received_at, p.id), '[]'::jsonb)
    into v_payments
  from public.payments as p
  where p.bill_id = v_bill.id;

  return jsonb_build_object(
    'server_now', now(),
    'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
    'bill',       jsonb_build_object(
                    'bill_id',   v_bill.id,
                    'status',    v_bill.status,
                    'customer_label',
                      case when v_table.kind = 'takeaway' then v_bill.customer_label end,
                    'opened_at', v_bill.opened_at,
                    'closed_at', v_bill.closed_at,
                    'total',     public.bill_total(v_bill.id),
                    'rounds',    v_rounds,
                    'payments',  v_payments));
end;
$$;

comment on function public.waiter_get_bill(bigint) is
  'T7.5. Bill page (waiter / manager): {server_now, table: {table_id, name, kind}, bill: {bill_id, status, customer_label, opened_at, closed_at, total, rounds, payments}}, rounds / payments as waiter_get_table (a live payment has voided null). Scope: open, or opened / closed today (Asia/Bangkok); else bill_not_found, as an unknown id. No staff uuids, no payment ids, no status_events. Read only.';

revoke all on function public.waiter_get_bill(bigint) from public, anon, authenticated, service_role;
grant execute on function public.waiter_get_bill(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- E. Signal when a bill's status changes
-- ---------------------------------------------------------------------------
create function public.bills_status_signal() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.kitchen_board_signals (order_id)
  select x.order_id
  from (
    select distinct on (o.bill_id) o.id as order_id
    from new_rows as n
    join old_rows as d on d.id = n.id
    join public.orders as o on o.bill_id = n.id
    where n.status is distinct from d.status
    order by o.bill_id, o.created_at desc, o.id desc
  ) as x
  order by x.order_id;
  return null;
end;
$$;

comment on function public.bills_status_signal() is
  'T7.5. Trigger: one kitchen_board_signals row (the latest order) per bill whose status changed in the statement; none for a bill without orders.';

revoke all on function public.bills_status_signal() from public, anon, authenticated, service_role;

create trigger bills_status_signal
  after update on public.bills
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.bills_status_signal();

-- create or replace keeps record_payment's comment and its grants (internal).
