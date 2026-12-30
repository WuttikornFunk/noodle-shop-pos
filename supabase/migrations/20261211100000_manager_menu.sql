-- T2.4 (part 1): the manager switches menu rows on / off and changes prices
-- (database only; the screen is part 2). Design: docs/design/manager-ui.md.
-- Tested by supabase/tests/database/31_manager_menu_test.sql and
-- tests/integration/manager-menu.int.test.ts.
--
-- Nobody gets a write privilege or a write policy on the menu tables (T2.1
-- stays as it is): the only way in is the two security definer functions
-- below, which check my_role() = 'manager' first.
--
-- No money is computed here. The only arithmetic on money is the range
-- check of a new price: variant 1..1000, option 0..1000 (owner, Q3). Prices
-- are integer parameters, so a decimal never reaches the function: it is
-- refused with 22P02 / 42883, never rounded (SPEC 5, Q2).
--
-- Old orders keep their prices: place_order holds FOR SHARE on the menu rows
-- it copies into order_item_prices, which can never be changed. The FOR
-- UPDATE below therefore waits for an order being placed, and an order
-- placed meanwhile waits and reads the new row. Each call locks one menu row
-- only, so it cannot deadlock with place_order.
--
-- Order of one change: who -> the request itself -> lock the row -> already
-- the new value? (answer changed false, nothing recorded: pressing again
-- after a lost answer is safe) -> still the value the screen showed? (else
-- menu_changed) -> update -> history.
--
-- Reason codes:
--   P0001 staff_not_allowed     not an active manager
--   22023 invalid_kind          price: variant / option; on-off: item /
--                               variant / option
--   22023 invalid_price         null, or a new price outside the range
--   22023 invalid_availability  null
--   P0001 menu_row_not_found
--   P0001 menu_changed          the current value is not the expected one

-- ---------------------------------------------------------------------------
-- 1. History: append only
-- ---------------------------------------------------------------------------
-- A table rather than columns on the menu tables: anon reads those whole, so
-- a "changed_by" column would show the manager's id to customers, and would
-- keep the last change only. No foreign key to the row: three tables.
create table public.menu_changes (
  id              bigint generated always as identity primary key,
  kind            text not null check (kind in ('item', 'variant', 'option')),
  target_id       bigint not null,
  old_price       integer,
  new_price       integer,
  old_available   boolean,
  new_available   boolean,
  changed_by      uuid not null,
  changed_by_name text not null,
  changed_at      timestamptz not null default now(),
  -- one change is either a price or on / off, with both its values
  constraint menu_changes_one_field check (
    (old_price is not null and new_price is not null
       and old_available is null and new_available is null and kind <> 'item')
    or
    (old_available is not null and new_available is not null
       and old_price is null and new_price is null)
  )
);

create index menu_changes_target_idx on public.menu_changes (kind, target_id, id desc);

comment on table public.menu_changes is
  'T2.4. Who changed a price or switched a menu row, when, from what to what. Written only by manager_set_price / manager_set_available (a change made with SQL by hand is not recorded). Append only. Read through manager_get_menu.';

alter table public.menu_changes enable row level security;

revoke all on table public.menu_changes from public, anon, authenticated, service_role;

create trigger menu_changes_reject_change before update or delete on public.menu_changes
  for each row execute function public.reject_change('menu_change_forbidden');
create trigger menu_changes_reject_truncate before truncate on public.menu_changes
  for each statement execute function public.reject_change('menu_change_forbidden');

-- ---------------------------------------------------------------------------
-- 2. public.manager_get_menu
-- ---------------------------------------------------------------------------
create function public.manager_get_menu()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_categories jsonb;
  v_groups     jsonb;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  -- One statement, so categories and groups are of the same moment.
  with latest as (
    select distinct on (c.kind, c.target_id)
           c.kind, c.target_id,
           jsonb_build_object('by_name', c.changed_by_name, 'at', c.changed_at) as change
    from public.menu_changes as c
    order by c.kind, c.target_id, c.id desc
  )
  select
    (select coalesce(jsonb_agg(jsonb_build_object(
        'category_id', k.id,
        'name', k.name,
        'items', (
          select coalesce(jsonb_agg(jsonb_build_object(
              'item_id', i.id,
              'name', i.name,
              'is_available', i.is_available,
              'needs_confirm', i.needs_confirm,
              'last_change', (select l.change from latest as l where l.kind = 'item' and l.target_id = i.id),
              'variants', (
                select coalesce(jsonb_agg(jsonb_build_object(
                    'variant_id', v.id,
                    'name', v.name,
                    'price', v.price,
                    'is_available', v.is_available,
                    'needs_confirm', v.needs_confirm,
                    'last_change', (select l.change from latest as l where l.kind = 'variant' and l.target_id = v.id))
                  order by v.sort_order, v.id), '[]'::jsonb)
                from public.menu_variants as v
                where v.item_id = i.id))
            order by i.sort_order, i.id), '[]'::jsonb)
          from public.menu_items as i
          where i.category_id = k.id))
      order by k.sort_order, k.id), '[]'::jsonb)
     from public.menu_categories as k),
    (select coalesce(jsonb_agg(jsonb_build_object(
        'group_id', g.id,
        'name', g.name,
        'min_select', g.min_select,
        'max_select', g.max_select,
        'needs_confirm', g.needs_confirm,
        'item_count', (select count(*) from public.menu_item_option_groups as x where x.group_id = g.id),
        'options', (
          select coalesce(jsonb_agg(jsonb_build_object(
              'option_id', o.id,
              'name', o.name,
              'price_delta', o.price_delta,
              'is_available', o.is_available,
              'needs_confirm', o.needs_confirm,
              'last_change', (select l.change from latest as l where l.kind = 'option' and l.target_id = o.id))
            order by o.sort_order, o.id), '[]'::jsonb)
          from public.options as o
          where o.group_id = g.id))
      order by g.id), '[]'::jsonb)
     from public.option_groups as g)
  into v_categories, v_groups;

  return jsonb_build_object(
    'server_now', now(),
    'categories', v_categories,
    'option_groups', v_groups);
end;
$$;

comment on function public.manager_get_menu() is
  'T2.4. Manager only. The whole menu, rows switched off or unconfirmed included: {server_now, categories: [{category_id, name, items: [{item_id, name, is_available, needs_confirm, last_change, variants: [{variant_id, name, price, is_available, needs_confirm, last_change}]}]}], option_groups: [{group_id, name, min_select, max_select, needs_confirm, item_count, options: [{option_id, name, price_delta, is_available, needs_confirm, last_change}]}]}. last_change = null or {by_name, at}; no account id.';

-- ---------------------------------------------------------------------------
-- 3. public.manager_set_price
-- ---------------------------------------------------------------------------
create function public.manager_set_price(
  p_kind           text,
  p_id             bigint,
  p_expected_price integer,
  p_price          integer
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
  if p_expected_price is null
     or p_price is null
     or p_price < (case p_kind when 'variant' then 1 else 0 end)
     or p_price > 1000 then
    raise exception 'invalid_price' using errcode = '22023';
  end if;

  if p_kind = 'variant' then
    select v.price into v_current
    from public.menu_variants as v where v.id = p_id for update;
  else
    select o.price_delta into v_current
    from public.options as o where o.id = p_id for update;
  end if;
  if not found then
    raise exception 'menu_row_not_found' using errcode = 'P0001';
  end if;

  if v_current <> p_price then
    if v_current <> p_expected_price then
      raise exception 'menu_changed' using errcode = 'P0001';
    end if;

    if p_kind = 'variant' then
      update public.menu_variants set price = p_price where id = p_id;
    else
      update public.options set price_delta = p_price where id = p_id;
    end if;

    select s.display_name into v_name from public.staff as s where s.user_id = v_uid;
    v_at := clock_timestamp();
    insert into public.menu_changes
      (kind, target_id, old_price, new_price, changed_by, changed_by_name, changed_at)
    values
      (p_kind, p_id, v_current, p_price, v_uid, v_name, v_at);
    v_changed := true;
  end if;

  return jsonb_build_object(
    'kind', p_kind, 'id', p_id, 'changed', v_changed, 'price', p_price, 'changed_at', v_at);
end;
$$;

comment on function public.manager_set_price(text, bigint, integer, integer) is
  'T2.4. Manager only. Sets menu_variants.price (1..1000) or options.price_delta (0..1000) if it still is p_expected_price (else menu_changed); already p_price = changed false. Recorded in menu_changes. Only orders placed afterwards pay it. Returns {kind, id, changed, price, changed_at}.';

-- ---------------------------------------------------------------------------
-- 4. public.manager_set_available
-- ---------------------------------------------------------------------------
create function public.manager_set_available(
  p_kind      text,
  p_id        bigint,
  p_expected  boolean,
  p_available boolean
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
  v_current boolean;
  v_changed boolean := false;
  v_at      timestamptz;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if p_kind is null or p_kind not in ('item', 'variant', 'option') then
    raise exception 'invalid_kind' using errcode = '22023';
  end if;
  if p_expected is null or p_available is null then
    raise exception 'invalid_availability' using errcode = '22023';
  end if;

  if p_kind = 'item' then
    select i.is_available into v_current
    from public.menu_items as i where i.id = p_id for update;
  elsif p_kind = 'variant' then
    select v.is_available into v_current
    from public.menu_variants as v where v.id = p_id for update;
  else
    select o.is_available into v_current
    from public.options as o where o.id = p_id for update;
  end if;
  if not found then
    raise exception 'menu_row_not_found' using errcode = 'P0001';
  end if;

  if v_current <> p_available then
    if v_current <> p_expected then
      raise exception 'menu_changed' using errcode = 'P0001';
    end if;

    if p_kind = 'item' then
      update public.menu_items set is_available = p_available where id = p_id;
    elsif p_kind = 'variant' then
      update public.menu_variants set is_available = p_available where id = p_id;
    else
      update public.options set is_available = p_available where id = p_id;
    end if;

    select s.display_name into v_name from public.staff as s where s.user_id = v_uid;
    v_at := clock_timestamp();
    insert into public.menu_changes
      (kind, target_id, old_available, new_available, changed_by, changed_by_name, changed_at)
    values
      (p_kind, p_id, v_current, p_available, v_uid, v_name, v_at);
    v_changed := true;
  end if;

  return jsonb_build_object(
    'kind', p_kind, 'id', p_id, 'changed', v_changed, 'is_available', p_available, 'changed_at', v_at);
end;
$$;

comment on function public.manager_set_available(text, bigint, boolean, boolean) is
  'T2.4. Manager only. Sets is_available of a menu item, variant or option if it still is p_expected (else menu_changed); already p_available = changed false. Off = customers see "หมด" and nobody can order it. Orders already placed are not cancelled. Recorded in menu_changes. Returns {kind, id, changed, is_available, changed_at}.';

-- ---------------------------------------------------------------------------
-- 5. Execute (rule 6ค): logged-in users only; my_role() decides inside.
-- ---------------------------------------------------------------------------
revoke all on function public.manager_get_menu() from public, anon, authenticated, service_role;
revoke all on function public.manager_set_price(text, bigint, integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.manager_set_available(text, bigint, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.manager_get_menu() to authenticated;
grant execute on function public.manager_set_price(text, bigint, integer, integer) to authenticated;
grant execute on function public.manager_set_available(text, bigint, boolean, boolean) to authenticated;
