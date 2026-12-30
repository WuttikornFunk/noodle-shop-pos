-- What a dish costs the shop, and what the shop spends in a month (database
-- only; the screen comes later). Tested by
-- supabase/tests/database/40_costs_test.sql, 41_expenses_test.sql and
-- tests/integration/manager-reports.int.test.ts.
--
--   menu_costs            the ingredient cost of one piece of a variant or an
--                         option, whole baht. No row = not entered (unknown),
--                         which is not the same as 0.
--   menu_cost_changes     who changed it, append only
--   order_item_costs      the cost each dish had when it was ordered. A dish
--                         without a row was ordered before this migration:
--                         unknown too.
--   monthly_expenses      rent, wages, utilities and other of a Thai calendar
--                         month. null = not entered.
--   monthly_expense_changes   who changed it, append only
--
-- Why tables of their own: anon reads the menu tables whole, and every staff
-- account reads order_item_prices. Nobody but the owner has a right on these
-- five: the only way in is the security definer functions below, which ask for
-- my_role() = 'manager' first, and the trigger. The rights are written down in
-- 20261229120000_reports_grants.sql.
--
-- place_order is not changed, and answers what it always did: a trigger on
-- order_item_prices, the last row place_order writes for a dish, remembers the
-- cost.
--
-- Reason codes:
--   P0001 staff_not_allowed    not an active manager
--   22023 invalid_kind         not variant / option
--   22023 invalid_cost         outside 0..1000
--   P0001 menu_row_not_found
--   P0001 cost_changed         the cost is not the expected one any more
--   22023 invalid_month        not a month from January 2020 to this one
--   22023 invalid_amounts      not {rent, wages, utilities, other}, each null
--                              or a whole number 0..10000000
--   P0001 expenses_changed     the month is not as expected any more
--   P0001 cost_change_forbidden, order_item_cost_change_forbidden,
--         expense_change_forbidden   the history and the copies stay

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
create table public.menu_costs (
  kind      text not null check (kind in ('variant', 'option')),
  target_id bigint not null,
  cost      integer not null check (cost between 0 and 1000),
  primary key (kind, target_id)
);
comment on table public.menu_costs is
  'Ingredient cost of one piece of a menu variant or an option, whole baht. No row = not entered, which is not 0. Written by manager_set_cost only; read by the manager functions only.';

create table public.menu_cost_changes (
  id              bigint generated always as identity primary key,
  kind            text not null check (kind in ('variant', 'option')),
  target_id       bigint not null,
  old_cost        integer,
  new_cost        integer,
  changed_by      uuid not null,
  changed_by_name text not null,
  changed_at      timestamptz not null default now(),
  constraint menu_cost_changes_differ check (old_cost is distinct from new_cost)
);
create index menu_cost_changes_target_idx on public.menu_cost_changes (kind, target_id, id desc);
comment on table public.menu_cost_changes is
  'Who changed a cost, when, from what to what (null = not entered). Append only.';

create table public.order_item_costs (
  order_item_id             bigint primary key,
  quantity                  integer not null,
  unit_cost                 integer check (unit_cost >= 0),
  line_cost                 integer,
  -- Pieces of options that cost the customer money and had no cost entered:
  -- they are counted as 0 in unit_cost.
  paid_options_without_cost integer not null check (paid_options_without_cost >= 0),
  constraint order_item_costs_line_cost check (line_cost is not distinct from unit_cost * quantity),
  constraint order_item_costs_item_fkey
    foreign key (order_item_id, quantity)
    references public.order_items (id, quantity) on delete restrict
);
comment on table public.order_item_costs is
  'The cost of each dish, copied when it was ordered: variant + options. null = the variant had no cost then. No row = ordered before costs existed. Never changed.';

create table public.monthly_expenses (
  month     date primary key check (month = date_trunc('month', month::timestamp)::date),
  rent      integer check (rent between 0 and 10000000),
  wages     integer check (wages between 0 and 10000000),
  utilities integer check (utilities between 0 and 10000000),
  other     integer check (other between 0 and 10000000)
);
comment on table public.monthly_expenses is
  'What the shop spent in a Thai calendar month, whole baht. null (or no row) = not entered, which is not 0. Written by manager_set_expenses only.';

create table public.monthly_expense_changes (
  id              bigint generated always as identity primary key,
  month           date not null,
  kind            text not null check (kind in ('rent', 'wages', 'utilities', 'other')),
  old_amount      integer,
  new_amount      integer,
  changed_by      uuid not null,
  changed_by_name text not null,
  changed_at      timestamptz not null default now(),
  constraint monthly_expense_changes_differ check (old_amount is distinct from new_amount)
);
create index monthly_expense_changes_month_idx on public.monthly_expense_changes (month, id desc);
comment on table public.monthly_expense_changes is
  'Who changed an expense of a month, when, from what to what (null = not entered). Append only.';

alter table public.menu_costs              enable row level security;
alter table public.menu_cost_changes       enable row level security;
alter table public.order_item_costs        enable row level security;
alter table public.monthly_expenses        enable row level security;
alter table public.monthly_expense_changes enable row level security;

create trigger menu_cost_changes_reject_change before update or delete on public.menu_cost_changes
  for each row execute function public.reject_change('cost_change_forbidden');
create trigger menu_cost_changes_reject_truncate before truncate on public.menu_cost_changes
  for each statement execute function public.reject_change('cost_change_forbidden');
create trigger order_item_costs_reject_change before update or delete on public.order_item_costs
  for each row execute function public.reject_change('order_item_cost_change_forbidden');
create trigger order_item_costs_reject_truncate before truncate on public.order_item_costs
  for each statement execute function public.reject_change('order_item_cost_change_forbidden');
create trigger monthly_expense_changes_reject_change before update or delete on public.monthly_expense_changes
  for each row execute function public.reject_change('expense_change_forbidden');
create trigger monthly_expense_changes_reject_truncate before truncate on public.monthly_expense_changes
  for each statement execute function public.reject_change('expense_change_forbidden');

-- ---------------------------------------------------------------------------
-- 2. The cost of a dish, remembered when it is ordered
-- ---------------------------------------------------------------------------
-- place_order writes order_items, then order_item_options, then
-- order_item_prices: when this runs, the dish and its options are there.
-- Security definer: whoever orders has no right on the costs. It takes no
-- lock, so it cannot hold up an order.
create function public.order_item_costs_remember() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_variant_cost integer;
  v_options_cost integer;
  v_without      integer;
begin
  select c.cost into v_variant_cost
  from public.order_items as i
  join public.menu_costs as c on c.kind = 'variant' and c.target_id = i.variant_id
  where i.id = new.order_item_id;

  select coalesce(sum(coalesce(c.cost, 0) * x.quantity), 0),
         coalesce(sum(x.quantity) filter (where c.cost is null and o.price_delta > 0), 0) * new.quantity
    into v_options_cost, v_without
  from public.order_item_options as x
  left join public.options as o on o.id = x.option_id
  left join public.menu_costs as c on c.kind = 'option' and c.target_id = x.option_id
  where x.order_item_id = new.order_item_id;

  insert into public.order_item_costs
    (order_item_id, quantity, unit_cost, line_cost, paid_options_without_cost)
  values
    (new.order_item_id, new.quantity, v_variant_cost + v_options_cost,
     (v_variant_cost + v_options_cost) * new.quantity, v_without);
  return null;
end;
$$;

-- After order_item_prices_guard (triggers run in the order of their names).
create trigger order_item_prices_remember_cost
  after insert on public.order_item_prices
  for each row execute function public.order_item_costs_remember();

-- ---------------------------------------------------------------------------
-- 3. public.manager_get_costs
-- ---------------------------------------------------------------------------
create function public.manager_get_costs()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  with latest as (
    select distinct on (c.kind, c.target_id)
           c.kind, c.target_id,
           jsonb_build_object('by_name', c.changed_by_name, 'at', c.changed_at) as change
    from public.menu_cost_changes as c
    order by c.kind, c.target_id, c.id desc
  )
  select jsonb_build_object(
    'server_now', now(),
    'variants', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'variant_id', v.id, 'price', v.price, 'cost', c.cost, 'profit', v.price - c.cost,
          'last_change', l.change) order by v.id), '[]'::jsonb)
      from public.menu_variants as v
      left join public.menu_costs as c on c.kind = 'variant' and c.target_id = v.id
      left join latest as l on l.kind = 'variant' and l.target_id = v.id),
    'options', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'option_id', o.id, 'price', o.price_delta, 'cost', c.cost, 'profit', o.price_delta - c.cost,
          'last_change', l.change) order by o.id), '[]'::jsonb)
      from public.options as o
      left join public.menu_costs as c on c.kind = 'option' and c.target_id = o.id
      left join latest as l on l.kind = 'option' and l.target_id = o.id))
  into v_result;
  return v_result;
end;
$$;
comment on function public.manager_get_costs() is
  'Manager only. {server_now, variants: [{variant_id, price, cost, profit, last_change}], options: [{option_id, price, cost, profit, last_change}]}. profit = price - cost of one piece; cost and profit are null when no cost is entered. last_change = null or {by_name, at}.';

-- ---------------------------------------------------------------------------
-- 4. public.manager_set_cost
-- ---------------------------------------------------------------------------
-- The same order as manager_set_price: who -> the request -> lock -> already
-- the new value? -> still what the screen showed? -> write -> history. The
-- menu row is what is locked: a cost that is not entered has no row of its own.
create function public.manager_set_cost(
  p_kind          text,
  p_id            bigint,
  p_expected_cost integer,
  p_cost          integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_name    text;
  v_price   integer;
  v_current integer;
  v_changed boolean := false;
  v_at      timestamptz;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if p_kind is null or p_kind not in ('variant', 'option') then
    raise exception 'invalid_kind' using errcode = '22023';
  end if;
  if p_cost not between 0 and 1000 or p_expected_cost not between 0 and 1000 then
    raise exception 'invalid_cost' using errcode = '22023';
  end if;

  if p_kind = 'variant' then
    select v.price into v_price from public.menu_variants as v where v.id = p_id for update;
  else
    select o.price_delta into v_price from public.options as o where o.id = p_id for update;
  end if;
  if not found then
    raise exception 'menu_row_not_found' using errcode = 'P0001';
  end if;

  select c.cost into v_current
  from public.menu_costs as c where c.kind = p_kind and c.target_id = p_id;

  if v_current is distinct from p_cost then
    if v_current is distinct from p_expected_cost then
      raise exception 'cost_changed' using errcode = 'P0001';
    end if;

    if p_cost is null then
      delete from public.menu_costs as c where c.kind = p_kind and c.target_id = p_id;
    else
      insert into public.menu_costs (kind, target_id, cost) values (p_kind, p_id, p_cost)
      on conflict (kind, target_id) do update set cost = excluded.cost;
    end if;

    select s.display_name into v_name from public.staff as s where s.user_id = v_uid;
    v_at := clock_timestamp();
    insert into public.menu_cost_changes
      (kind, target_id, old_cost, new_cost, changed_by, changed_by_name, changed_at)
    values
      (p_kind, p_id, v_current, p_cost, v_uid, v_name, v_at);
    v_changed := true;
  end if;

  return jsonb_build_object(
    'kind', p_kind, 'id', p_id, 'changed', v_changed, 'cost', p_cost,
    'price', v_price, 'profit', v_price - p_cost, 'changed_at', v_at);
end;
$$;
comment on function public.manager_set_cost(text, bigint, integer, integer) is
  'Manager only. Sets the cost of a variant or an option (0..1000, null = not entered) if it still is p_expected_cost (else cost_changed); already p_cost = changed false. Recorded in menu_cost_changes. Only dishes ordered afterwards get it. Returns {kind, id, changed, cost, price, profit, changed_at}.';

-- ---------------------------------------------------------------------------
-- 5. public.manager_set_expenses
-- ---------------------------------------------------------------------------
-- The four amounts of a month are one press of "save": all of them, or none.
create function public.expense_amounts_check(p_amounts jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_entry record;
begin
  if jsonb_typeof(p_amounts) is distinct from 'object' then
    raise exception 'invalid_amounts' using errcode = '22023';
  end if;
  if (select array_agg(k order by k) from jsonb_object_keys(p_amounts) as k)
     is distinct from array['other', 'rent', 'utilities', 'wages'] then
    raise exception 'invalid_amounts' using errcode = '22023';
  end if;
  for v_entry in select e.value from jsonb_each(p_amounts) as e
  loop
    continue when jsonb_typeof(v_entry.value) = 'null';
    if jsonb_typeof(v_entry.value) <> 'number' then
      raise exception 'invalid_amounts' using errcode = '22023';
    end if;
    if v_entry.value::numeric <> trunc(v_entry.value::numeric)
       or v_entry.value::numeric not between 0 and 10000000 then
      raise exception 'invalid_amounts' using errcode = '22023';
    end if;
  end loop;
end;
$$;
comment on function public.expense_amounts_check(jsonb) is
  'invalid_amounts unless p_amounts is {rent, wages, utilities, other}, each null or a whole number 0..10000000 (never rounded).';

create function public.manager_set_expenses(
  p_month    date,
  p_expected jsonb,
  p_amounts  jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_name    text;
  v_row     public.monthly_expenses%rowtype;
  v_current jsonb;
  v_changed boolean := false;
  v_at      timestamptz;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if p_month is null
     or p_month <> date_trunc('month', p_month::timestamp)::date
     or p_month < date '2020-01-01'
     or p_month > (now() at time zone 'Asia/Bangkok')::date then
    raise exception 'invalid_month' using errcode = '22023';
  end if;
  perform public.expense_amounts_check(p_expected);
  perform public.expense_amounts_check(p_amounts);

  -- An empty row first, so that two devices filling in the same new month
  -- also wait for each other.
  insert into public.monthly_expenses (month) values (p_month) on conflict (month) do nothing;
  select * into v_row from public.monthly_expenses as e where e.month = p_month for update;
  v_current := to_jsonb(v_row) - 'month';

  if v_current <> p_amounts then
    if v_current <> p_expected then
      raise exception 'expenses_changed' using errcode = 'P0001';
    end if;

    update public.monthly_expenses as e
    set rent      = (p_amounts ->> 'rent')::numeric::integer,
        wages     = (p_amounts ->> 'wages')::numeric::integer,
        utilities = (p_amounts ->> 'utilities')::numeric::integer,
        other     = (p_amounts ->> 'other')::numeric::integer
    where e.month = p_month;

    select s.display_name into v_name from public.staff as s where s.user_id = v_uid;
    v_at := clock_timestamp();
    insert into public.monthly_expense_changes
      (month, kind, old_amount, new_amount, changed_by, changed_by_name, changed_at)
    select p_month, k.kind,
           (v_current ->> k.kind)::numeric::integer, (p_amounts ->> k.kind)::numeric::integer,
           v_uid, v_name, v_at
    from unnest(array['rent', 'wages', 'utilities', 'other']) with ordinality as k(kind, n)
    where v_current -> k.kind <> p_amounts -> k.kind
    order by k.n;
    v_changed := true;
  end if;

  return jsonb_build_object(
    'month', to_char(p_month, 'YYYY-MM'), 'changed', v_changed, 'amounts', p_amounts, 'changed_at', v_at);
end;
$$;
comment on function public.manager_set_expenses(date, jsonb, jsonb) is
  'Manager only. Sets rent, wages, utilities and other of a month (first day, up to this month) in one go, if the four still are p_expected (else expenses_changed); already p_amounts = changed false. null = not entered, not 0. Recorded in monthly_expense_changes. Returns {month, changed, amounts, changed_at}.';
