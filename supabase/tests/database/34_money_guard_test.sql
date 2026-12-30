-- Point A guard: money is computed only in the
-- database functions listed below. This test reads the source of every
-- function in schema public (comments removed) and fails when a function
-- that is not listed reads a menu price or does arithmetic with money.
--
-- It is a tripwire, not a proof: money held in a variable with an unrelated
-- name, dynamic SQL and views are not seen.
--
-- Red here? Do not just add the name. Decide first whether the new code may
-- compute money (rule D3: it should call price_line / bill_total /
-- cash_change), then add the row WITH its reason.

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(3);

create temporary table money_allowed (fn text, kind text, reason text) on commit drop;
insert into money_allowed values
  -- the three sources
  ('price_line',  'menu price',  'THE price formula: variant price + option price_delta x pieces'),
  ('price_line',  'arithmetic',  'unit_price and line_total of one dish'),
  ('price_line',  'sum',         'adds price_delta x pieces of the chosen options'),
  ('bill_total',  'sum',         'THE bill total: sum of the price copies of active dishes'),
  ('cash_change', 'arithmetic',  'THE change formula: received - total'),
  -- recorded exceptions (decided 17 Dec 2026, Q1 and Q2)
  ('price_cart',            'arithmetic', 'D-4: adds the price_line results of the cart'),
  ('customer_place_order',  'sum',        'D-1: order_total of one order, from the saved copies'),
  ('waiter_place_order',    'sum',        'D-2: the same for a staff order'),
  ('waiter_open_takeaway',  'sum',        'D-3: the same for a takeaway order'),
  ('waiter_preview_cash',   'arithmetic', 'D-5: short_by = total - received'),
  -- reads or writes menu prices without computing with them
  ('place_order',      'menu price', 'copies the locked price rows into order_item_prices.price_detail'),
  ('manager_get_menu', 'menu price', 'shows the menu prices to the manager'),
  ('manager_set_price','menu price', 'writes a new menu price'),
  -- costs and the report (approved 29 Dec 2026): manager only, never what a customer pays
  ('manager_get_costs', 'menu price', 'shows each menu price beside its ingredient cost; writes nothing'),
  ('manager_get_costs', 'arithmetic', 'profit of one piece = menu price - cost, shown to the manager; in no bill'),
  ('manager_set_cost',  'menu price', 'locks the menu row and gives its price back in the answer; writes the cost, never the price'),
  ('manager_set_cost',  'arithmetic', 'profit of one piece = menu price - new cost, in its answer only; not saved'),
  ('order_item_costs_remember', 'menu price', 'looks if price_delta > 0 to count the paid options without a cost; adds costs only, no price'),
  ('manager_report_month', 'menu price', 'names the variants and paid options without a cost, with the price_delta of the option; sales come from the price copies'),
  -- name menu_variants without touching a price
  ('manager_set_available', 'menu price', 'switches is_available of a variant, no price'),
  ('order_items_guard',     'menu price', 'checks that the variant row still exists, no price');

create temporary view money_found as
with f as (
  select p.proname as fn,
         regexp_replace(
           regexp_replace(
             coalesce(nullif(p.prosrc, ''), pg_get_functiondef(p.oid)),
             '/\*.*?\*/', ' ', 'g'),
           '--[^\n]*', ' ', 'g') as src
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
),
word as (select '[a-z0-9_]*(price|total|amount|cash|change|received|delta)[a-z0-9_]*' as w),
kinds(kind, pattern) as (
  select 'menu price', '\m(menu_variants|price_delta)\M'
  union all
  select 'sum', '\msum\s*\([^)]*(line_total|unit_price|price|amount)'
  union all
  -- money name, then an operator ("->" of jsonb is not one) ...
  select 'arithmetic', '\m' || w || '\s*([+*/%]|-(?!>))' from word
  union all
  -- ... or an operator, then a money name
  select 'arithmetic', '([+*/%]|-(?!>))\s*\(?\s*([a-z0-9_]+\.)?\m' || w from word
)
select distinct f.fn, k.kind
from f
join kinds k on f.src ~* k.pattern;

select cmp_ok(
  (select count(*)::int from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'),
  '>=', 50, 'the scan sees the functions of schema public');

select is(
  (select string_agg(x.fn || ' (' || x.kind || ')', ', ' order by x.fn, x.kind)
   from money_found x
   where not exists (select 1 from money_allowed a where a.fn = x.fn and a.kind = x.kind)),
  null,
  'no unlisted function computes money: a new one must be decided on purpose, then listed with its reason in 34_money_guard_test.sql');

select is(
  (select string_agg(a.fn || ' (' || a.kind || ')', ', ' order by a.fn, a.kind)
   from money_allowed a
   where not exists (select 1 from money_found x where x.fn = a.fn and x.kind = a.kind)),
  null,
  'no stale entry: every listed function still does what it is listed for');

select * from finish();
rollback;
