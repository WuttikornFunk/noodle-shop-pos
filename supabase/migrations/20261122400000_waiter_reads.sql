-- T7.1 (part 1): the waiter screen's reads, and a length limit on the cancel
-- reason. Tested by supabase/tests/database/21_waiter_reads_test.sql and
-- tests/integration/waiter-reads.int.test.ts. Design:
-- docs/design/waiter-ui.md (section 6). Decided by the project owner
-- (22 Nov 2026, T7.1 step 0: Q1-Q8).
--
-- A  public.waiter_get_tables(): one entry per table for the card page
--    {"server_now",
--     "tables": [{"table_id", "name", "kind",
--                 "bill": null | {"bill_id", "opened_at", "total",
--                                 "active_dishes", "cancelled_dishes",
--                                 "orders": {"pending", "cooking", "done"},
--                                 "last_ordered_at"}}]}
--    * every active table, and an inactive one that still has an open bill
--      (it must still be paid), sorted by sort_order then id. Tables
--      without an open bill come back with bill null: the T7.1 screen hides
--      them, T7.2 (ordering for a table) uses them (owner's Q3)
--    * total = bill_total(bill) (owner's Q2: shown on the card); dish counts
--      are sums of quantity; orders are counted by kitchen_status (a fully
--      cancelled round still counts in its kitchen status)
--
-- B  public.waiter_get_table(p_table_id): one table's open bill
--    {"server_now", "table": {"table_id", "name", "kind"},
--     "bill": null | {"bill_id", "opened_at", "total",
--       "rounds": [{"round", "order_id", "ordered_at", "source", "kitchen_status",
--                   "items": [{"order_item_id", "item_name", "variant_name",
--                              "options", "quantity", "dining", "note", "line_total",
--                              "cancelled": null | {"reason", "by_name", "at",
--                                                   "after_cooking"}}]}]}}
--    * unknown or null id -> P0001 table_not_found (after the role check, so
--      a refused caller learns nothing about ids); an inactive table still
--      answers; no open bill -> bill null (paid / cancelled meanwhile)
--    * rounds and options as customer_get_bill (T5.6) / kitchen_get_board
--      (T6.1): round = 1, 2, ... by (created_at, id), "name × N" when N > 1
--    * line_total from order_item_prices, total = bill_total: no money is
--      computed here (D3). A stable function reads one snapshot, so the
--      total always matches the items in the same answer
--    * the cancel reason and the canceller's display name are shown to the
--      waiter / manager here (owner's 2ก); the kitchen still cannot read
--      those columns (T4.4 column privileges are not changed)
--
-- Both: security definer (they read columns authenticated may not select
-- since T4.4), stable, search_path '', owner postgres, execute for
-- authenticated only; my_role() must be waiter or manager, else P0001
-- staff_not_allowed. They write nothing and take no row lock. Never in the
-- answer: customer_label (T7.3), payments (T7.4-T7.6), staff uuids,
-- created_by / created_by_name (T7.2).
--
-- C  Reason length (owner's Q1): cancel_order_item and cancel_order refuse
--    a reason longer than 120 characters with invalid_reason (22023), at
--    the same check as null / whitespace only. The screen builds "label" or
--    "label: text" with at most 100 typed characters (at most 117). Nothing
--    else in the two functions changes: the bodies below are copied from
--    20261114080100_state_machine_functions.sql with only that condition
--    added (same signature, steps, locks, codes; create or replace keeps
--    the owner, the grants and the comments). The database does not trim;
--    no check constraint is added on the table. cancel_bill / void_payment
--    are not changed (no length limit yet; T7.5-T7.6).
--
-- Not here: a signal when a bill is paid / cancelled / voided (owner's Q5:
-- the screen polls every 30 s; T7.5 adds it), the screen (T7.1 part 2).

-- ---------------------------------------------------------------------------
-- A. waiter_get_tables
-- ---------------------------------------------------------------------------
create function public.waiter_get_tables()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tables jsonb;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'table_id', t.id,
           'name',     t.name,
           'kind',     t.kind,
           'bill',
             case when b.id is null then null else jsonb_build_object(
               'bill_id',          b.id,
               'opened_at',        b.opened_at,
               'total',            public.bill_total(b.id),
               'active_dishes',    (select coalesce(sum(i.quantity), 0)
                                    from public.orders as o
                                    join public.order_items as i on i.order_id = o.id
                                    where o.bill_id = b.id and i.status = 'active'),
               'cancelled_dishes', (select coalesce(sum(i.quantity), 0)
                                    from public.orders as o
                                    join public.order_items as i on i.order_id = o.id
                                    where o.bill_id = b.id and i.status = 'cancelled'),
               'orders',           (select jsonb_build_object(
                                             'pending', count(*) filter (where o.kitchen_status = 'pending'),
                                             'cooking', count(*) filter (where o.kitchen_status = 'cooking'),
                                             'done',    count(*) filter (where o.kitchen_status = 'done'))
                                    from public.orders as o
                                    where o.bill_id = b.id),
               'last_ordered_at',  (select max(o.created_at)
                                    from public.orders as o
                                    where o.bill_id = b.id))
             end)
         order by t.sort_order, t.id), '[]'::jsonb)
    into v_tables
  from public.tables as t
  left join public.bills as b
    on b.table_id = t.id and b.status = 'open'
  where t.is_active or b.id is not null;

  return jsonb_build_object('server_now', now(), 'tables', v_tables);
end;
$$;

comment on function public.waiter_get_tables() is
  'T7.1. Waiter card page (waiter / manager): {server_now, tables: [{table_id, name, kind, bill: null | {bill_id, opened_at, total, active_dishes, cancelled_dishes, orders: {pending, cooking, done}, last_ordered_at}}]}. Active tables + inactive ones with an open bill, by sort_order, id. total = bill_total. No customer_label, payments or staff data. Read only.';

-- ---------------------------------------------------------------------------
-- B. waiter_get_table
-- ---------------------------------------------------------------------------
create function public.waiter_get_table(p_table_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_table  record;
  v_bill   record;
  v_rounds jsonb;
begin
  if auth.uid() is null
     or public.my_role() is null
     or public.my_role() not in ('waiter', 'manager') then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  select t.id, t.name, t.kind
    into v_table
  from public.tables as t
  where t.id = p_table_id;

  if not found then
    raise exception 'table_not_found' using errcode = 'P0001';
  end if;

  select b.id, b.opened_at
    into v_bill
  from public.bills as b
  where b.table_id = v_table.id
    and b.status = 'open';

  if not found then
    return jsonb_build_object(
      'server_now', now(),
      'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
      'bill',       null);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'round',          x.n,
           'order_id',       x.id,
           'ordered_at',     x.created_at,
           'source',         x.source,
           'kitchen_status', x.kitchen_status,
           'items',          x.items) order by x.n), '[]'::jsonb)
    into v_rounds
  from (
    select o.id, o.created_at, o.source, o.kitchen_status,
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

  return jsonb_build_object(
    'server_now', now(),
    'table',      jsonb_build_object('table_id', v_table.id, 'name', v_table.name, 'kind', v_table.kind),
    'bill',       jsonb_build_object(
                    'bill_id',   v_bill.id,
                    'opened_at', v_bill.opened_at,
                    'total',     public.bill_total(v_bill.id),
                    'rounds',    v_rounds));
end;
$$;

comment on function public.waiter_get_table(bigint) is
  'T7.1. Waiter table page (waiter / manager): {server_now, table: {table_id, name, kind}, bill: null | {bill_id, opened_at, total, rounds: [{round, order_id, ordered_at, source, kitchen_status, items: [{order_item_id, item_name, variant_name, options, quantity, dining, note, line_total, cancelled: null | {reason, by_name, at, after_cooking}}]}]}}. total = bill_total. table_not_found for an unknown id. No customer_label, payments or staff uuids. Read only.';

-- Execute (rule 6ค): authenticated only.
revoke all on function public.waiter_get_tables()        from public, anon, authenticated, service_role;
revoke all on function public.waiter_get_table(bigint)   from public, anon, authenticated, service_role;
grant execute on function public.waiter_get_tables()      to authenticated;
grant execute on function public.waiter_get_table(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- C. Reason length: cancel_order_item and cancel_order, copied from
--    20261114080100_state_machine_functions.sql; the only change is
--    "or char_length(p_reason) > 120" in check (1).
-- ---------------------------------------------------------------------------
create or replace function public.cancel_order_item(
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
  if p_reason is null or p_reason !~ '[^[:space:]]' or char_length(p_reason) > 120 then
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

create or replace function public.cancel_order(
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
  if p_reason is null or p_reason !~ '[^[:space:]]' or char_length(p_reason) > 120 then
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

-- create or replace keeps the grants; stated again (internal, rule 6ค).
revoke execute on function public.cancel_order_item(bigint, text, uuid)  from public, anon, authenticated;
revoke execute on function public.cancel_order(bigint, text, uuid)       from public, anon, authenticated;
