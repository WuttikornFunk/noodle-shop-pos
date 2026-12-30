-- T4.3: row level security for tables / bills / orders / payments, and the
-- functions the staff screens call. Tested by
-- supabase/tests/database/10_rls_roles_test.sql (with real roles).
--
-- Design agreed with the project owner:
--
-- A  Customers (anon) cannot read or write any of these eight tables
--    directly, and cannot call any function made here. "A customer sees only
--    their own table" is NOT a row policy: a customer does not log in, so
--    auth.uid() is empty for every customer and no policy could tell one
--    table's customer from another's. It is done later by functions that
--    check the table's QR token (T5.4-T5.6). SELECT is therefore revoked
--    from anon as well (a policy added by mistake without "to authenticated"
--    still gives anon nothing).
--
-- B  Reads, staff only. Every policy is "for select to authenticated" and
--    asks public.my_role() (rule 6ก); a manager can read whatever a waiter
--    can (rule 6ข). my_role() is null for a logged-in user without a staff
--    row and for an account with active = false, so they see nothing.
--      tables, bills, orders, order_items, order_item_options
--                                      kitchen, waiter, manager
--      order_item_prices, payments, status_events
--                                      waiter, manager
--    The kitchen sees no money and no reasons / who-did-what (SPEC 5). That
--    is why money lives in its own tables (T4.2): RLS hides rows, not
--    columns.
--
-- C  Writes: none directly, for any role. No insert / update / delete
--    policy is created and the table write privileges revoked in T4.1 /
--    T4.2 stay revoked. Every change goes through a function below, which
--    calls the internal function that holds the rules (T3.x). So the T4.3
--    criterion "RLS on tables authenticated can write" has no table to apply
--    to; 10_rls_roles_test.sql checks instead that no role has a write
--    privilege and that every direct write attempt leaves the data
--    unchanged (rule 6ง).
--
-- D  Wrapper functions for the staff screens. For each one:
--    * security definer, owned by postgres, search_path = '' and every name
--      schema-qualified. Definer because the internal functions take row
--      locks (FOR UPDATE / FOR SHARE), which need UPDATE rights on the
--      tables that authenticated does not have (T3.4 note), and write rows
--      authenticated may not write directly. (Supabase docs, Database
--      Functions: "When you use security definer, you must set the
--      search_path" and name the schema of every relation; PostgreSQL 17
--      CREATE FUNCTION, "Writing SECURITY DEFINER Functions Safely".)
--    * WHO comes only from auth.uid(). There is no staff-id parameter, so a
--      waiter cannot send a manager's id. auth.uid() reads the request's JWT
--      setting, which security definer does not change.
--    * First step: the caller must be an active staff account with an
--      allowed role (public.my_role()), else P0001 staff_not_allowed, before
--      the internal function is called. An empty auth.uid() gives a null
--      role and is refused the same way.
--    * Then the existing internal function runs with auth.uid() as the
--      actor. No money or state rule is written again here; the internal
--      function checks the role a second time against public.staff.
--    * Execute: revoked from PUBLIC and anon, granted to authenticated only
--      (rule 6ค). The internal functions stay revoked from anon and
--      authenticated, unchanged.
--
--      staff_place_order(table, lines)                -> place_order        waiter, manager (T7.2)
--      staff_bill_total(bill)                         -> bill_total         waiter, manager
--      staff_record_payment(bill, method, cash, total)-> record_payment     waiter, manager
--      staff_cancel_order_item(dish, reason)          -> cancel_order_item  waiter, manager
--      staff_cancel_order(order, reason)              -> cancel_order       waiter, manager
--      staff_set_kitchen_status(order, to)            -> set_kitchen_status kitchen, manager
--      manager_cancel_bill(bill, reason)              -> cancel_bill        manager
--      manager_void_payment(payment, reason)          -> void_payment       manager
--
--    Every wrapper is one call into the internal function, so the call is
--    still all or nothing (no EXCEPTION blocks anywhere).
--
-- Realtime (T6.1, not enabled here): Postgres Changes checks every change
-- against each subscriber's SELECT policies, as that subscriber (role and
-- request.jwt.claims, which auth.uid() falls back to). The kitchen screen
-- can therefore listen to orders / order_items with these policies; a
-- policy calls my_role() once per change per subscriber, so it is kept to
-- one indexed primary-key look-up on public.staff. DELETE events are not
-- filtered by RLS, but no row of these tables can be deleted (T4.2 / T4.1
-- triggers).
--
-- Not here: customer functions and QR tokens (T5.x), enabling Realtime
-- (T6.1), screens, public.staff (T1.3, unchanged), the internal functions
-- and triggers (unchanged).

-- ---------------------------------------------------------------------------
-- A. anon: no direct read either
-- ---------------------------------------------------------------------------
revoke select on table
  public.tables, public.bills, public.orders, public.order_items,
  public.order_item_options, public.order_item_prices, public.payments,
  public.status_events
  from anon;

-- ---------------------------------------------------------------------------
-- B. Read policies (select only, authenticated only)
-- ---------------------------------------------------------------------------
create policy "staff read: tables"
  on public.tables for select to authenticated
  using ((select public.my_role()) in ('kitchen', 'waiter', 'manager'));

create policy "staff read: bills"
  on public.bills for select to authenticated
  using ((select public.my_role()) in ('kitchen', 'waiter', 'manager'));

create policy "staff read: orders"
  on public.orders for select to authenticated
  using ((select public.my_role()) in ('kitchen', 'waiter', 'manager'));

create policy "staff read: order_items"
  on public.order_items for select to authenticated
  using ((select public.my_role()) in ('kitchen', 'waiter', 'manager'));

create policy "staff read: order_item_options"
  on public.order_item_options for select to authenticated
  using ((select public.my_role()) in ('kitchen', 'waiter', 'manager'));

-- Money and the log of reasons / who: not the kitchen (SPEC 5).
create policy "waiter read: order_item_prices"
  on public.order_item_prices for select to authenticated
  using ((select public.my_role()) in ('waiter', 'manager'));

create policy "waiter read: payments"
  on public.payments for select to authenticated
  using ((select public.my_role()) in ('waiter', 'manager'));

create policy "waiter read: status_events"
  on public.status_events for select to authenticated
  using ((select public.my_role()) in ('waiter', 'manager'));

-- ---------------------------------------------------------------------------
-- D. Wrapper functions
-- ---------------------------------------------------------------------------

-- Order for a table, pressed by a waiter / manager (T7.2).
create function public.staff_place_order(p_table_id bigint, p_lines jsonb)
returns table (bill_id bigint, order_id bigint)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  return query
    select po.bill_id, po.order_id
    from public.place_order(p_table_id, p_lines, auth.uid()) as po;
end;
$$;

-- Bill total for the staff screen (the screen never adds prices itself).
create function public.staff_bill_total(p_bill_id bigint)
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  return public.bill_total(p_bill_id);
end;
$$;

-- Take payment; the receiver is the caller.
create function public.staff_record_payment(
  p_bill_id        bigint,
  p_method         text,
  p_cash_received  integer,
  p_expected_total integer
)
returns table (payment_id bigint, amount_due integer, change_given integer)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  return query
    select rp.payment_id, rp.amount_due, rp.change_given
    from public.record_payment(p_bill_id, p_method, p_cash_received,
                               auth.uid(), p_expected_total) as rp;
end;
$$;

create function public.staff_cancel_order_item(p_order_item_id bigint, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  perform public.cancel_order_item(p_order_item_id, p_reason, auth.uid());
end;
$$;

create function public.staff_cancel_order(p_order_id bigint, p_reason text)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  return public.cancel_order(p_order_id, p_reason, auth.uid());
end;
$$;

-- Kitchen screen (T6.2): kitchen or manager, not the waiter.
create function public.staff_set_kitchen_status(p_order_id bigint, p_to text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('kitchen', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  perform public.set_kitchen_status(p_order_id, p_to, auth.uid());
end;
$$;

-- Manager only (SPEC 5: cancelling a bill needs the manager).
create function public.manager_cancel_bill(p_bill_id bigint, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() <> 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  perform public.cancel_bill(p_bill_id, p_reason, auth.uid());
end;
$$;

-- Manager only (C11). Always through this function, never UPDATE payments
-- (T7.6 note): void_payment also reopens the bill.
create function public.manager_void_payment(p_payment_id bigint, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() <> 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  perform public.void_payment(p_payment_id, p_reason, auth.uid());
end;
$$;

comment on function public.staff_place_order(bigint, jsonb) is
  'T4.3. Staff order (waiter / manager) via place_order; the creator is auth.uid().';
comment on function public.staff_bill_total(bigint) is
  'T4.3. Bill total for waiter / manager via bill_total.';
comment on function public.staff_record_payment(bigint, text, integer, integer) is
  'T4.3. Payment taken by the caller (waiter / manager) via record_payment; the receiver is auth.uid().';
comment on function public.staff_cancel_order_item(bigint, text) is
  'T4.3. Cancel one dish (waiter / manager) via cancel_order_item; cancelled_by is auth.uid().';
comment on function public.staff_cancel_order(bigint, text) is
  'T4.3. Cancel an order''s active dishes (waiter / manager) via cancel_order; returns how many.';
comment on function public.staff_set_kitchen_status(bigint, text) is
  'T4.3. Kitchen status (kitchen / manager) via set_kitchen_status; the actor is auth.uid().';
comment on function public.manager_cancel_bill(bigint, text) is
  'T4.3. Cancel an open bill (manager) via cancel_bill; the actor is auth.uid().';
comment on function public.manager_void_payment(bigint, text) is
  'T4.3. Void a payment, bill back to open (manager) via void_payment; voided_by is auth.uid().';

-- Execute: authenticated only (rule 6ค). PUBLIC and anon are already left
-- out by the default privileges of the staff_roles migration; restated.
revoke all on function public.staff_place_order(bigint, jsonb)                          from public, anon;
revoke all on function public.staff_bill_total(bigint)                                  from public, anon;
revoke all on function public.staff_record_payment(bigint, text, integer, integer)      from public, anon;
revoke all on function public.staff_cancel_order_item(bigint, text)                     from public, anon;
revoke all on function public.staff_cancel_order(bigint, text)                          from public, anon;
revoke all on function public.staff_set_kitchen_status(bigint, text)                    from public, anon;
revoke all on function public.manager_cancel_bill(bigint, text)                         from public, anon;
revoke all on function public.manager_void_payment(bigint, text)                        from public, anon;

grant execute on function public.staff_place_order(bigint, jsonb)                       to authenticated;
grant execute on function public.staff_bill_total(bigint)                               to authenticated;
grant execute on function public.staff_record_payment(bigint, text, integer, integer)   to authenticated;
grant execute on function public.staff_cancel_order_item(bigint, text)                  to authenticated;
grant execute on function public.staff_cancel_order(bigint, text)                       to authenticated;
grant execute on function public.staff_set_kitchen_status(bigint, text)                 to authenticated;
grant execute on function public.manager_cancel_bill(bigint, text)                      to authenticated;
grant execute on function public.manager_void_payment(bigint, text)                     to authenticated;
