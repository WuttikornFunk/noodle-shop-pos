-- T3.6: public.record_payment, take payment for one bill (cash with change,
-- or transfer) and close the bill. Tested by
-- supabase/tests/database/08_record_payment_test.sql (T3.5); the contract,
-- the steps (1)-(10) and the reason codes are in the header of that file.
--
-- Money: this function does NOT price anything. The amount due is what
-- public.bill_total returns (the sum of the price copies made at sale time).
-- The ONLY money arithmetic here is the change:
--     change = cash received - amount due        (cash only)
-- The screen shows the change this function returns and never computes it
-- itself (T3.6, T7.5).
--
-- Why p_expected_total: the staff member sees a total on screen and presses
-- "received". If dishes were added or cancelled in between, the real total
-- differs; the payment is then rejected (bill_total_changed) so the screen
-- can show the new total, instead of closing the bill on an old total
-- (T7.5 / T7.6).
--
-- Policies agreed with the owner:
--   1ก a 0-baht bill (every dish cancelled) closes by receiving 0
--      (cash 0 / change 0, or transfer);
--   2ข no upper limit on change;
--   C9 one method per bill, no split; "received less than the total is
--      rejected" applies to cash only.
--
-- All or nothing: the whole call is one statement of the caller's
-- transaction; there is no EXCEPTION block here, so if any step fails
-- (even after the payment row was inserted) everything this call wrote is
-- undone. The payment row is written BEFORE the bill is marked paid
-- (steps 7 then 8), as agreed in the contract.
--
-- Internal function: security invoker, no execute for anon / authenticated.
-- T7.5 / T7.6 will wrap it with a function that checks who is calling.
--
-- Not here: voiding a payment (C11), cancelling dishes (T7.1), the bill /
-- kitchen state machine (T3.9-T3.10), RLS policies (T4.3).

create function public.record_payment(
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
    v_change := p_cash_received - v_total;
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

comment on function public.record_payment(bigint, text, integer, uuid, integer) is
  'Internal (T3.6). Takes payment for an open bill (cash with change, or transfer) and closes it. Amount due = bill_total; rejects if it differs from the total the staff saw. Change computed only here. All or nothing. Called by wrappers that check the caller (T7.5, T7.6).';

-- Internal: nobody but the owner (and service_role via the owner's
-- defaults) may call it directly (rule 6ค).
revoke execute on function public.record_payment(bigint, text, integer, uuid, integer)
  from public, anon, authenticated;
