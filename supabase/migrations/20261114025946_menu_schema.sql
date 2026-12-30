-- T2.1: menu schema (price variants + option groups). Structure only:
-- no menu data (T2.3), no price function (T3.2), no write policies (T2.4).
--
-- ---------------------------------------------------------------------------
-- Model chosen by the owner: "one variant + optional options"
--
--   menu_categories ─< menu_items ─< menu_variants        (pick exactly 1)
--                          │
--                          └─< menu_item_option_groups >─ option_groups ─< options
--
-- * A customer always picks exactly ONE variant of an item. Each variant row
--   carries the item's full price for that variant. A variant that is not
--   sold simply has no row (no price tiers such as A/B/C are stored).
--   Every item needs at least one variant; that is enforced when ordering
--   (later task), not by a constraint here.
-- * Option groups are shared between items through menu_item_option_groups.
--   min_select / max_select say how many different options of the group
--   the customer must / may pick. Each option adds price_delta (may be 0)
--   per piece, and may be ordered up to max_quantity pieces per dish.
--
-- Dish price (computed later by the single price function, T3.2):
--
--   price = variant.price + sum(option.price_delta * quantity)
--
-- Examples (illustrative; real data comes in T2.3):
--   Noodle soup "chicken noodle":
--     variants  regular 50, special 60
--     groups    noodle type (min 1, max 1): thin 0, wide 0, ...   <- required
--               vegetables  (min 0, max 3): kale 0, sprouts 0, ...
--               extras      (min 0, max 5): drumstick +15 (max_quantity 2), ...
--     special + thin + 2 x drumstick = 60 + 0 + 15*2 = 90
--   Made-to-order "basil stir-fry":
--     variants  minced pork 60, crispy pork 70, seafood 70
--     groups    extras (min 0, max ...): special +10, fried egg +10, ...
--     ("special +10" is an option here, not a variant)
--     crispy pork + special + fried egg = 70 + 10 + 10 = 90
--   An item with one price (e.g. a drink) has a single variant row.
--
-- Money: prices are whole baht stored as integer, never negative. Old bills
-- keep their own copy of prices (T4.2), so editing or deleting menu rows
-- never changes an existing bill.
--
-- Flags on items / variants / options (and groups):
--   is_available   false = sold out / switched off (C6). Still readable by
--                  customers so the page can show "sold out".
--   needs_confirm  true = data not yet confirmed by the manager (T0.2). Hidden from customers; staff can see it.
--   option_groups also has needs_confirm (not in the original column list)
--   so a whole unconfirmed group, e.g. the vegetable list, can be hidden.
--
-- Deleting (normally use is_available instead):
--   owned parts CASCADE   item -> its variants and its group links,
--                         group -> its options
--   shared parents RESTRICT  category that still has items,
--                            group still linked to any item
--   so one delete can never silently strip many items of their menu or of
--   a required group such as noodle type.
-- ---------------------------------------------------------------------------

create table public.menu_categories (
  id         bigint generated always as identity primary key,
  name       text not null unique,
  sort_order integer not null default 0
);

create table public.menu_items (
  id            bigint generated always as identity primary key,
  category_id   bigint not null references public.menu_categories (id) on delete restrict,
  name          text not null,
  sort_order    integer not null default 0,
  is_available  boolean not null default true,
  needs_confirm boolean not null default false,
  unique (category_id, name)
);

create table public.menu_variants (
  id            bigint generated always as identity primary key,
  item_id       bigint not null references public.menu_items (id) on delete cascade,
  name          text not null,
  price         integer not null check (price >= 0),
  sort_order    integer not null default 0,
  is_available  boolean not null default true,
  needs_confirm boolean not null default false,
  unique (item_id, name)
);

-- Group names are not unique: two groups may show the same label to
-- customers (e.g. "extras" for noodles and for stir-fries) with different
-- options.
create table public.option_groups (
  id            bigint generated always as identity primary key,
  name          text not null,
  min_select    integer not null default 0,
  max_select    integer not null default 1,
  needs_confirm boolean not null default false,
  check (min_select >= 0),
  check (max_select >= 1),
  check (min_select <= max_select)
);

create table public.options (
  id            bigint generated always as identity primary key,
  group_id      bigint not null references public.option_groups (id) on delete cascade,
  name          text not null,
  price_delta   integer not null default 0 check (price_delta >= 0),
  max_quantity  integer not null default 1 check (max_quantity >= 1),
  is_default    boolean not null default false,
  sort_order    integer not null default 0,
  is_available  boolean not null default true,
  needs_confirm boolean not null default false,
  unique (group_id, name)
);

create table public.menu_item_option_groups (
  item_id    bigint not null references public.menu_items (id) on delete cascade,
  group_id   bigint not null references public.option_groups (id) on delete restrict,
  sort_order integer not null default 0,
  primary key (item_id, group_id)
);

create index menu_item_option_groups_group_id_idx
  on public.menu_item_option_groups (group_id);

comment on table public.menu_variants is
  'Pick exactly one per dish. price = full price of the item in this variant (whole baht). No row = not sold that way.';
comment on table public.options is
  'Optional add-ons in a group. Dish price = variant.price + sum(price_delta * quantity); quantity <= max_quantity.';
comment on table public.menu_item_option_groups is
  'Which option groups an item offers. Groups are shared between items.';

-- ---------------------------------------------------------------------------
-- Access (SPEC 5)
--
-- Read:
--   * "public" policies (anon AND authenticated) show confirmed rows only;
--     a variant/option/link is hidden too when its item or group is
--     unconfirmed. They do not call my_role() (rule 6ก), so a logged-in
--     non-staff user gets exactly the anon view, without permission errors.
--   * "staff" policies (authenticated only, rule 6ก) show every row to any
--     user with a staff role. Policies are OR-ed.
-- Write: no policies and no table privileges for anon/authenticated.
--   Manager edits come in T2.4.
-- ---------------------------------------------------------------------------
alter table public.menu_categories         enable row level security;
alter table public.menu_items              enable row level security;
alter table public.menu_variants           enable row level security;
alter table public.option_groups           enable row level security;
alter table public.options                 enable row level security;
alter table public.menu_item_option_groups enable row level security;

create policy "menu_categories: public read"
  on public.menu_categories for select to anon, authenticated
  using (true);

create policy "menu_items: public read confirmed"
  on public.menu_items for select to anon, authenticated
  using (not needs_confirm);

create policy "menu_items: staff read all"
  on public.menu_items for select to authenticated
  using ((select public.my_role()) is not null);

create policy "menu_variants: public read confirmed"
  on public.menu_variants for select to anon, authenticated
  using (
    not needs_confirm
    and exists (
      select 1 from public.menu_items i
      where i.id = menu_variants.item_id and not i.needs_confirm
    )
  );

create policy "menu_variants: staff read all"
  on public.menu_variants for select to authenticated
  using ((select public.my_role()) is not null);

create policy "option_groups: public read confirmed"
  on public.option_groups for select to anon, authenticated
  using (not needs_confirm);

create policy "option_groups: staff read all"
  on public.option_groups for select to authenticated
  using ((select public.my_role()) is not null);

create policy "options: public read confirmed"
  on public.options for select to anon, authenticated
  using (
    not needs_confirm
    and exists (
      select 1 from public.option_groups g
      where g.id = options.group_id and not g.needs_confirm
    )
  );

create policy "options: staff read all"
  on public.options for select to authenticated
  using ((select public.my_role()) is not null);

create policy "menu_item_option_groups: public read confirmed"
  on public.menu_item_option_groups for select to anon, authenticated
  using (
    exists (
      select 1 from public.menu_items i
      where i.id = menu_item_option_groups.item_id and not i.needs_confirm
    )
    and exists (
      select 1 from public.option_groups g
      where g.id = menu_item_option_groups.group_id and not g.needs_confirm
    )
  );

create policy "menu_item_option_groups: staff read all"
  on public.menu_item_option_groups for select to authenticated
  using ((select public.my_role()) is not null);

-- Table privileges: the schema defaults grant anon/authenticated everything.
-- Keep SELECT only. TRUNCATE is not subject to RLS, so it must go too.
revoke insert, update, delete, truncate, references, trigger
  on table public.menu_categories, public.menu_items, public.menu_variants,
           public.option_groups, public.options, public.menu_item_option_groups
  from anon, authenticated;

grant select
  on table public.menu_categories, public.menu_items, public.menu_variants,
           public.option_groups, public.options, public.menu_item_option_groups
  to anon, authenticated;
