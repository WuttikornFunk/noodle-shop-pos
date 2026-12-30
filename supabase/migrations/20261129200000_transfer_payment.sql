-- T7.6 (part 2): transfer preview and "received". Tested by
-- supabase/tests/database/27_transfer_test.sql and
-- tests/integration/transfer.int.test.ts. Design:
-- docs/design/waiter-ui.md 13.2-13.3 (project owner, 29 Nov 2026: Q3ก Q4ก).
--
-- A  public.waiter_preview_transfer(p_bill_id): what the transfer sheet
--    shows before the QR is drawn. stable, security definer,
--    search_path '', execute for authenticated only. Checks in this order,
--    stopping at the first that fails:
--      1 not an active waiter / manager            P0001 staff_not_allowed
--      2 no such bill                              P0001 bill_not_found
--      3 bill not open                             P0001 bill_not_open
--      4 bill_total = 0                            P0001 transfer_amount_zero
--      5 bill_total > 99999                        P0001 transfer_amount_too_large
--      6 no shop_settings row                      P0001 promptpay_not_configured
--    Returns {amount_due, recipient: {kind, value}}, amount_due =
--    bill_total. The amount is checked before the setting, so a 0-baht bill
--    goes to cash even when nothing is set. 99999 is the cap of
--    src/lib/promptpay.ts (it would refuse silently with invalid_amount).
--    Reads only: no row lock, no write. The recipient leaves the database
--    in this answer only: no parameter carries it and no error message
--    holds it (every error is a bare reason code).
--
-- B  public.waiter_confirm_transfer(p_bill_id, p_expected_total): the
--    "received" button. volatile, same attributes as A. Role first; then
--    p_expected_total null / negative -> 22023 invalid_expected_total,
--    0 -> transfer_amount_zero, > 99999 -> transfer_amount_too_large; then
--    public.record_payment(p_bill_id, 'transfer', null, auth.uid(),
--    p_expected_total), unchanged, which locks the bill FOR UPDATE and
--    answers bill_not_found / bill_not_open / staff_not_allowed /
--    bill_total_changed (Q4ก: the screen then previews again; nothing is
--    written). Returns {amount_due}: no payment id, no uuid. It does not
--    read shop_settings: the money has already come in, and a setting
--    removed in between must not stop it being recorded.
--    p_expected_total is integer and there is no numeric version, so 25.5
--    is refused (no such function), never rounded (rule 6จ).
--
-- The COMMENTs below never name the settings table: PostgREST serves
-- function comments in its OpenAPI schema to every role that may call the
-- function, and shop-settings.int.test.ts checks that the schema does not
-- name it.
--
-- Not changed: record_payment, staff_record_payment (it still records a
-- 0-baht transfer, known, Q3ก), waiter_get_bill, waiter_get_table, the
-- guards, shop_settings.

-- ---------------------------------------------------------------------------
-- A. waiter_preview_transfer
-- ---------------------------------------------------------------------------
create function public.waiter_preview_transfer(p_bill_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_total  integer;
  v_kind   text;
  v_value  text;
begin
  -- 1. Who: before anything else.
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- 2-3. A plain read (no row lock): the real check is record_payment's.
  select b.status into v_status from public.bills as b where b.id = p_bill_id;
  if not found then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;
  if v_status <> 'open' then
    raise exception 'bill_not_open' using errcode = 'P0001';
  end if;

  -- 4-5. The amount, from the single total function.
  v_total := public.bill_total(p_bill_id);
  if v_total = 0 then
    raise exception 'transfer_amount_zero' using errcode = 'P0001';
  end if;
  if v_total > 99999 then
    raise exception 'transfer_amount_too_large' using errcode = 'P0001';
  end if;

  -- 6. The shop's recipient (one row at most; none = not configured).
  select s.promptpay_kind, s.promptpay_id
    into v_kind, v_value
  from public.shop_settings as s
  where s.id;
  if not found then
    raise exception 'promptpay_not_configured' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'amount_due', v_total,
    'recipient',  jsonb_build_object('kind', v_kind, 'value', v_value));
end;
$$;

comment on function public.waiter_preview_transfer(bigint) is
  'T7.6. Transfer sheet preview (waiter / manager): {amount_due, recipient: {kind, value}}, amount_due = bill_total. staff_not_allowed, bill_not_found, bill_not_open, transfer_amount_zero, transfer_amount_too_large (> 99999), promptpay_not_configured, in that order. Read only. The recipient appears in this answer only. Confirm with waiter_confirm_transfer(expected_total = amount_due).';

revoke all on function public.waiter_preview_transfer(bigint) from public, anon, authenticated, service_role;
grant execute on function public.waiter_preview_transfer(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- B. waiter_confirm_transfer
-- ---------------------------------------------------------------------------
create function public.waiter_confirm_transfer(p_bill_id bigint, p_expected_total integer)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_due integer;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if p_expected_total is null or p_expected_total < 0 then
    raise exception 'invalid_expected_total' using errcode = '22023';
  end if;
  if p_expected_total = 0 then
    raise exception 'transfer_amount_zero' using errcode = 'P0001';
  end if;
  if p_expected_total > 99999 then
    raise exception 'transfer_amount_too_large' using errcode = 'P0001';
  end if;

  -- The bill lock, the total check and the payment are record_payment's.
  select rp.amount_due
    into v_due
  from public.record_payment(p_bill_id, 'transfer', null, auth.uid(), p_expected_total) as rp;

  return jsonb_build_object('amount_due', v_due);
end;
$$;

comment on function public.waiter_confirm_transfer(bigint, integer) is
  'T7.6. "Received" for a transfer (waiter / manager): staff_not_allowed; expected null / < 0 invalid_expected_total (22023), 0 transfer_amount_zero, > 99999 transfer_amount_too_large; then record_payment(bill, transfer, null, auth.uid(), expected): bill_not_found, bill_not_open, bill_total_changed. Returns {amount_due}. Does not read the shop''s PromptPay setting.';

revoke all on function public.waiter_confirm_transfer(bigint, integer) from public, anon, authenticated, service_role;
grant execute on function public.waiter_confirm_transfer(bigint, integer) to authenticated;
