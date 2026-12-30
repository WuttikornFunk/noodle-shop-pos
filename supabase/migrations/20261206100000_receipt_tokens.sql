-- T7.7 (part 1): receipt tokens. Tested by
-- supabase/tests/database/28_receipt_test.sql and
-- tests/integration/receipt.int.test.ts. Decided by the project owner in
-- step 0 of T7.7 (6 Dec 2026, Q1-Q16, all as recommended).
--
-- A paid bill gets a secret link the customer can open without logging in
-- (SPEC 4.7, C14). The link carries a receipt token. This migration is the
-- database half only: the receipt page (T8.1) and the customer bill page
-- (C14, customer_get_bill) come in later parts.
--
-- * public.receipt_tokens: one row per PAYMENT (not per bill), token = 32
--   lower-case hex characters = 128 random bits from pgcrypto's CSPRNG, the
--   same recipe as the table tokens (T5.1). Stored as it is (not hashed):
--   the staff screen and the customer's bill page must show the link again
--   later. Nobody reads the table directly: RLS on, no policy, every
--   privilege revoked from PUBLIC / anon / authenticated / service_role, not
--   in the Realtime publication, no delete / truncate for anyone.
--
-- * An AFTER INSERT trigger on payments gives every new payment its token in
--   the same transaction (cash, transfer, 0-baht bill, a payment after a
--   void), whatever function inserted it. record_payment, void_payment,
--   bills and waiter_get_bill are NOT changed.
--
-- * Revoking is inferred, nothing is stored: a token works only while its
--   payment is not voided (payments.voided_at is null) AND its bill is paid.
--   void_payment sets voided_at, so the old link stops at once; paying again
--   makes a NEW payment with a NEW token; the old one never comes back. A
--   cancelled or open bill has no live payment, so no receipt.
--
-- * customer_get_receipt(p_token): anon + authenticated. Answers
--   {"receipt": null} for every case that is not a working token (null,
--   empty, wrong length, not hex, unknown, a table token, voided, bill not
--   paid): the same bytes, never an error, so a guess learns nothing. Else
--   {"receipt": {paid_at, method, total, items: [{item_name, variant_name,
--   options, quantity, line_total}]}}: active dishes only, in order of
--   ordering; total is the amount saved with the payment (bill_total at the
--   moment of payment; a paid bill cannot change), nothing is added up here.
--   Nothing about staff, the customer's name, the table, notes, cash given,
--   change, the shop's transfer details or any id.
--
-- * waiter_get_receipt_link(p_bill_id): waiter / manager only. {token} of a
--   paid bill that has a live payment, else bill_not_found (unknown, open,
--   cancelled and voided look the same). The screen asks for it only when
--   the waiter presses a button; waiter_get_bill does not carry it.
--
-- * Existing paid bills: the statement at the end gives every payment that is
--   not voided and has no token one. Safe to run again.
--
-- Reason codes: staff_not_allowed, bill_not_found (P0001);
-- receipt_token_delete_forbidden (P0001, the owner too).
--
-- Not here: the receipt page, customer_get_bill, any change to the screens.

-- ---------------------------------------------------------------------------
-- 1. Table
-- ---------------------------------------------------------------------------
create table public.receipt_tokens (
  payment_id bigint      primary key,
  token      text        not null unique
             constraint receipt_tokens_token_format check (token ~ '^[0-9a-f]{32}$'),
  created_at timestamptz not null default now()
);

comment on table public.receipt_tokens is
  'T7.7. Secret receipt-link token of each payment (32 hex, 128 random bits, stored as it is). Never read directly: customer_get_receipt / waiter_get_receipt_link. Works only while the payment is not voided and its bill is paid.';

alter table public.receipt_tokens enable row level security;
revoke all on table public.receipt_tokens from public, anon, authenticated, service_role;

-- No foreign key to payments on purpose: a table referenced by a foreign key
-- cannot be truncated (0A000, raised before the guard of payments runs), which
-- 06_orders_payments_test.sql expects to be refused with P0001. A trigger
-- checks that the payment exists instead; payments are never deleted.
create function public.receipt_tokens_check_payment() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.payments as p where p.id = new.payment_id) then
    raise exception 'receipt_token_payment_missing' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.receipt_tokens_check_payment() from public, anon, authenticated, service_role;

create trigger receipt_tokens_check_payment before insert on public.receipt_tokens
  for each row execute function public.receipt_tokens_check_payment();

create trigger receipt_tokens_reject_delete before delete on public.receipt_tokens
  for each row execute function public.reject_change('receipt_token_delete_forbidden');
create trigger receipt_tokens_reject_truncate before truncate on public.receipt_tokens
  for each statement execute function public.reject_change('receipt_token_delete_forbidden');

-- ---------------------------------------------------------------------------
-- 2. Generator (internal) and the trigger on payments
-- ---------------------------------------------------------------------------
create function public.new_receipt_token()
returns text
language sql
volatile
set search_path = ''
as $$
  select encode(extensions.gen_random_bytes(16), 'hex')
$$;

comment on function public.new_receipt_token() is
  'T7.7. Internal. 128 random bits (pgcrypto CSPRNG) as 32 lower-case hex characters.';

create function public.receipt_tokens_on_payment_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.receipt_tokens (payment_id, token)
  values (new.id, public.new_receipt_token());
  return null;
end;
$$;

comment on function public.receipt_tokens_on_payment_insert() is
  'T7.7. AFTER INSERT on payments: every payment gets one receipt token in the same transaction.';

revoke all on function public.new_receipt_token()                from public, anon, authenticated, service_role;
revoke all on function public.receipt_tokens_on_payment_insert() from public, anon, authenticated, service_role;

create trigger receipt_tokens_on_payment_insert
  after insert on public.payments
  for each row execute function public.receipt_tokens_on_payment_insert();

-- ---------------------------------------------------------------------------
-- 3. Existing payments that are not voided
-- ---------------------------------------------------------------------------
insert into public.receipt_tokens (payment_id, token)
select p.id, public.new_receipt_token()
from public.payments p
where p.voided_at is null
  and not exists (select 1 from public.receipt_tokens t where t.payment_id = p.id)
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- 4. customer_get_receipt (customer, no login)
-- ---------------------------------------------------------------------------
create function public.customer_get_receipt(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_pay   record;
  v_items jsonb;
begin
  if p_token is null or length(p_token) <> 32 or p_token !~ '^[0-9a-f]{32}$' then
    return jsonb_build_object('receipt', null);
  end if;

  select p.bill_id, p.method, p.amount_due, p.received_at
    into v_pay
  from public.receipt_tokens as k
  join public.payments as p on p.id = k.payment_id
  join public.bills as b on b.id = p.bill_id
  where k.token = p_token
    and p.voided_at is null
    and b.status = 'paid';

  if not found then
    return jsonb_build_object('receipt', null);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'item_name',    oi.item_name,
           'variant_name', oi.variant_name,
           'options',      (select coalesce(jsonb_agg(
                              case when oo.quantity > 1
                                   then oo.option_name || ' × ' || oo.quantity::text
                                   else oo.option_name end
                              order by oo.id), '[]'::jsonb)
                            from public.order_item_options as oo
                            where oo.order_item_id = oi.id),
           'quantity',     oi.quantity,
           'line_total',   pr.line_total) order by o.created_at, o.id, oi.id), '[]'::jsonb)
    into v_items
  from public.orders as o
  join public.order_items as oi on oi.order_id = o.id
  join public.order_item_prices as pr on pr.order_item_id = oi.id
  where o.bill_id = v_pay.bill_id
    and oi.status = 'active';

  return jsonb_build_object('receipt', jsonb_build_object(
    'paid_at', v_pay.received_at,
    'method',  v_pay.method,
    'total',   v_pay.amount_due,
    'items',   v_items));
end;
$$;

comment on function public.customer_get_receipt(text) is
  'T7.7. Customer (receipt page): {receipt: null} for every token that does not work (any reason, same bytes, never an error), else {receipt: {paid_at, method cash|transfer, total, items: [{item_name, variant_name, options, quantity, line_total}]}}. Active dishes only; total = the payment''s amount_due. No staff, name, table, note, cash, change, shop transfer details or id. Read only.';

revoke all on function public.customer_get_receipt(text) from public, anon, authenticated, service_role;
grant execute on function public.customer_get_receipt(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. waiter_get_receipt_link (waiter / manager)
-- ---------------------------------------------------------------------------
create function public.waiter_get_receipt_link(p_bill_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_token text;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select k.token
    into v_token
  from public.bills as b
  join public.payments as p on p.bill_id = b.id and p.voided_at is null
  join public.receipt_tokens as k on k.payment_id = p.id
  where b.id = p_bill_id
    and b.status = 'paid';

  if not found then
    raise exception 'bill_not_found' using errcode = 'P0001';
  end if;

  return jsonb_build_object('token', v_token);
end;
$$;

comment on function public.waiter_get_receipt_link(bigint) is
  'T7.7. Waiter / manager: {token} of a paid bill with a live payment. staff_not_allowed first; bill_not_found for unknown, open, cancelled or voided (the same). Called when the waiter presses the receipt button; not part of waiter_get_bill.';

revoke all on function public.waiter_get_receipt_link(bigint) from public, anon, authenticated, service_role;
grant execute on function public.waiter_get_receipt_link(bigint) to authenticated;
