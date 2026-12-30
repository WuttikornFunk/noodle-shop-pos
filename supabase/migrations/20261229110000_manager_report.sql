-- The manager's report of one month: one call, one jsonb (database only; the
-- screen comes later). Tested by supabase/tests/database/42_report_test.sql
-- and tests/integration/manager-reports.int.test.ts.
--
-- What counts
--   * a bill counts when it is paid and has a payment that is not voided. It
--     belongs to the month that payment was received, in Thai time
--     (Asia/Bangkok), whatever day it was opened. A bill paid again after a
--     void belongs to the second payment.
--   * cancelled dishes do not count: bill_total leaves them out too, so the
--     sales here are the same money as the payments.
--   * cost: the copy made when the dish was ordered (order_item_costs), never
--     today's cost. A dish without one is "unknown": its sales are told apart
--     and it is in no profit.
--         sales = gross_profit + known_cost + sales_unknown_cost
--   * net_profit = gross_profit - expenses, and null until all four expenses
--     of the month are entered (0 is entered): with the rent missing it would
--     look better than it is.
--   * a month that is not over is compared with the same days of the month
--     before (1 to today; a shorter month ends at its last day). The dates
--     used are in the answer.
--   * averages and percentages are rounded to a whole number (average bills
--     an hour: one decimal). Nothing is divided by zero: null instead.

-- The report reads payments by the time they were received.
create index payments_received_live_idx on public.payments (received_at) where voided_at is null;

-- ---------------------------------------------------------------------------
-- 1. Helpers (only the owner's functions call them)
-- ---------------------------------------------------------------------------
create function public.thai_midnight(p_day date)
returns timestamptz
language sql
immutable
set search_path = ''
as $$ select p_day::timestamp at time zone 'Asia/Bangkok' $$;
comment on function public.thai_midnight(date) is 'The instant a Thai calendar day starts.';

-- The dishes that were paid for, from p_from to p_to (both days included).
create function public.report_dishes(p_from date, p_to date)
returns table (
  day date, menu_item_id bigint, item_name text, quantity integer,
  sales integer, cost integer, paid_options_without_cost integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select (y.received_at at time zone 'Asia/Bangkok')::date,
         i.menu_item_id, i.item_name, i.quantity, p.line_total, c.line_cost,
         coalesce(c.paid_options_without_cost, 0)
  from public.payments as y
  join public.bills as b on b.id = y.bill_id and b.status = 'paid'
  join public.orders as o on o.bill_id = b.id
  join public.order_items as i on i.order_id = o.id and i.status = 'active'
  join public.order_item_prices as p on p.order_item_id = i.id
  left join public.order_item_costs as c on c.order_item_id = i.id
  where y.voided_at is null
    and y.received_at >= public.thai_midnight(p_from)
    and y.received_at <  public.thai_midnight(p_to + 1)
$$;

-- The figures of a stretch of days.
create function public.report_totals(p_from date, p_to date)
returns table (
  sales bigint, known_cost bigint, sales_unknown_cost bigint, gross_profit bigint,
  bills bigint, average_bill bigint, paid_options_without_cost bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select d.sales, d.known_cost, d.unknown, d.sales - d.unknown - d.known_cost,
         n.bills, round(d.sales::numeric / nullif(n.bills, 0))::bigint, d.options
  from (
    select coalesce(sum(x.sales), 0) as sales,
           coalesce(sum(x.cost), 0) as known_cost,
           coalesce(sum(x.sales) filter (where x.cost is null), 0) as unknown,
           coalesce(sum(x.paid_options_without_cost), 0) as options
    from public.report_dishes(p_from, p_to) as x) as d
  cross join (
    select count(*) as bills
    from public.payments as y
    join public.bills as b on b.id = y.bill_id and b.status = 'paid'
    where y.voided_at is null
      and y.received_at >= public.thai_midnight(p_from)
      and y.received_at <  public.thai_midnight(p_to + 1)) as n
$$;

-- By how many percent p_now is above (below: negative) p_before.
create function public.report_change(p_now bigint, p_before bigint)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when p_before > 0 then round((p_now - p_before) * 100.0 / p_before)::integer end
$$;

-- The expenses of a month: {rent, wages, utilities, other, total, missing}.
create function public.report_expenses(p_month date)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'rent', e.rent, 'wages', e.wages, 'utilities', e.utilities, 'other', e.other,
    'total', case when num_nonnulls(e.rent, e.wages, e.utilities, e.other) > 0
                  then coalesce(e.rent, 0) + coalesce(e.wages, 0) + coalesce(e.utilities, 0) + coalesce(e.other, 0) end,
    'missing', to_jsonb(array_remove(array[
      case when e.rent is null then 'rent' end, case when e.wages is null then 'wages' end,
      case when e.utilities is null then 'utilities' end, case when e.other is null then 'other' end], null)))
  from (select 1) as one
  left join public.monthly_expenses as e on e.month = p_month
$$;

-- ---------------------------------------------------------------------------
-- 2. public.manager_report_month
-- ---------------------------------------------------------------------------
create function public.manager_report_month(p_month date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today      date := (now() at time zone 'Asia/Bangkok')::date;
  v_this       date := date_trunc('month', (now() at time zone 'Asia/Bangkok'))::date;
  v_month      date;
  v_to         date;      -- the last day that counts: today, or the month's last
  v_before     date;      -- the month before
  v_before_to  date;
  v_last       date;      -- the last of the six months
  v_now        record;
  v_old        record;
  v_expenses   jsonb;
  v_months     jsonb;
  v_items      jsonb;
  v_categories jsonb;
  v_hours      jsonb;
  v_open_days  integer;
  v_missing    jsonb;
  v_options    jsonb;
  v_slowest    jsonb;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  v_month := date_trunc('month', coalesce(p_month, v_today)::timestamp)::date;
  if v_month < date '2020-01-01' or v_month > v_this then
    raise exception 'invalid_month' using errcode = '22023';
  end if;

  v_to        := least(v_today, (v_month + interval '1 month')::date - 1);
  v_before    := (v_month - interval '1 month')::date;
  v_before_to := case when v_month = v_this
                      then least(v_before + (v_to - v_month), v_month - 1)
                      else v_month - 1 end;

  select * into v_now from public.report_totals(v_month, v_to);
  select * into v_old from public.report_totals(v_before, v_before_to);
  v_expenses := public.report_expenses(v_month);

  -- Six months: up to this month, or up to the month asked for when it is
  -- further back.
  v_last := case when v_month > v_this - interval '6 months' then v_this else v_month end;
  select jsonb_agg(jsonb_build_object(
           'month', to_char(m.month, 'YYYY-MM'),
           'complete', m.month < v_this,
           'sales', t.sales, 'known_cost', t.known_cost, 'sales_unknown_cost', t.sales_unknown_cost,
           'gross_profit', t.gross_profit, 'bills', t.bills,
           'expenses', x.e -> 'total',
           'net_profit', case when x.e -> 'missing' = '[]'::jsonb
                              then t.gross_profit - (x.e ->> 'total')::bigint end)
         order by m.month)
    into v_months
  from (select (v_last - make_interval(months => n))::date as month from generate_series(0, 5) as n) as m
  cross join lateral public.report_totals(m.month, (m.month + interval '1 month')::date - 1) as t
  cross join lateral (select public.report_expenses(m.month) as e) as x;

  -- By dish, by category, and what sells least. A dish that is gone from the
  -- menu keeps its copied name and has no id and no category.
  with sold as (
    select d.menu_item_id,
           case when d.menu_item_id is null then d.item_name end as old_name,
           sum(d.quantity) as quantity,
           sum(d.sales) as sales,
           coalesce(sum(d.sales) filter (where d.cost is null), 0) as sales_unknown_cost,
           sum(d.sales - d.cost) as profit,
           sum(d.quantity) filter (where d.cost is not null) as known_quantity
    from public.report_dishes(v_month, v_to) as d
    group by 1, 2
  ),
  dish as (
    select s.*, coalesce(i.name, s.old_name) as name, i.category_id
    from sold as s
    left join public.menu_items as i on i.id = s.menu_item_id
  ),
  category as (
    select d.category_id, sum(d.quantity) as quantity, sum(d.sales) as sales,
           sum(d.sales_unknown_cost) as sales_unknown_cost, sum(d.profit) as profit
    from dish as d
    group by 1
  )
  select
    (select coalesce(jsonb_agg(jsonb_build_object(
        'item_id', d.menu_item_id, 'name', d.name, 'category_id', d.category_id,
        'quantity', d.quantity, 'sales', d.sales, 'sales_unknown_cost', d.sales_unknown_cost,
        'gross_profit', d.profit,
        'profit_per_piece', round(d.profit::numeric / nullif(d.known_quantity, 0)))
      order by d.sales desc, d.quantity desc, d.name), '[]'::jsonb) from dish as d),
    (select coalesce(jsonb_agg(jsonb_build_object(
        'category_id', c.category_id, 'name', k.name,
        'quantity', c.quantity, 'sales', c.sales, 'sales_unknown_cost', c.sales_unknown_cost,
        'gross_profit', c.profit,
        'share_percent', round(c.sales * 100.0 / nullif(v_now.sales, 0)))
      order by c.sales desc, k.sort_order, c.category_id), '[]'::jsonb)
     from category as c left join public.menu_categories as k on k.id = c.category_id),
    -- Dishes customers can order now, the ones nobody ordered included.
    (select coalesce(jsonb_agg(jsonb_build_object(
        'item_id', w.id, 'name', w.name, 'quantity', w.quantity, 'sales', w.sales)
      order by w.quantity, w.sales, w.id), '[]'::jsonb)
     from (
       select i.id, i.name, coalesce(d.quantity, 0) as quantity, coalesce(d.sales, 0) as sales
       from public.menu_items as i
       left join dish as d on d.menu_item_id = i.id
       where i.is_available and not i.needs_confirm
         and exists (select 1 from public.menu_variants as v
                     where v.item_id = i.id and v.is_available and not v.needs_confirm)
       order by 3, 4, 1
       limit 5) as w),
    -- Dishes with a variant that has no cost now: what to fill in, the most
    -- sold first.
    (select coalesce(jsonb_agg(jsonb_build_object(
        'item_id', w.id, 'name', w.name, 'variants', w.variants, 'sales_unknown_cost', w.unknown)
      order by w.unknown desc, w.id), '[]'::jsonb)
     from (
       select i.id, i.name, coalesce(max(d.sales_unknown_cost), 0) as unknown,
              jsonb_agg(v.name order by v.sort_order, v.id) as variants
       from public.menu_items as i
       join public.menu_variants as v on v.item_id = i.id and not v.needs_confirm
       left join public.menu_costs as c on c.kind = 'variant' and c.target_id = v.id
       left join dish as d on d.menu_item_id = i.id
       where not i.needs_confirm and c.cost is null
       group by i.id, i.name) as w)
  into v_items, v_categories, v_slowest, v_missing;

  select coalesce(jsonb_agg(jsonb_build_object(
           'option_id', o.id, 'group_name', g.name, 'name', o.name, 'price', o.price_delta)
         order by g.id, o.sort_order, o.id), '[]'::jsonb)
    into v_options
  from public.options as o
  join public.option_groups as g on g.id = o.group_id
  left join public.menu_costs as c on c.kind = 'option' and c.target_id = o.id
  where o.price_delta > 0 and c.cost is null and not o.needs_confirm and not g.needs_confirm;

  -- Bills by the hour the money was received, on an average day that had any.
  with paid as (
    select y.received_at at time zone 'Asia/Bangkok' as at
    from public.payments as y
    join public.bills as b on b.id = y.bill_id and b.status = 'paid'
    where y.voided_at is null
      and y.received_at >= public.thai_midnight(v_month)
      and y.received_at <  public.thai_midnight(v_to + 1)
  ),
  open_days as (select count(distinct p.at::date)::integer as n from paid as p)
  select (select n from open_days),
         (select jsonb_agg(jsonb_build_object(
             'hour', h.hour, 'bills', h.bills,
             'average', coalesce(round(h.bills::numeric / nullif((select n from open_days), 0), 1), 0))
           order by h.hour)
          from (select s.hour, count(p.at) as bills
                from generate_series(0, 23) as s(hour)
                left join paid as p on extract(hour from p.at) = s.hour
                group by s.hour) as h)
    into v_open_days, v_hours;

  return jsonb_build_object(
    'month', to_char(v_month, 'YYYY-MM'),
    'server_now', now(),
    'complete', v_month < v_this,
    'from', v_month,
    'to', v_to,
    'sales', v_now.sales,
    'known_cost', v_now.known_cost,
    'sales_unknown_cost', v_now.sales_unknown_cost,
    'gross_profit', v_now.gross_profit,
    'bills', v_now.bills,
    'average_bill', v_now.average_bill,
    'paid_options_without_cost', v_now.paid_options_without_cost,
    'expenses', v_expenses || jsonb_build_object('last_change', (
      select jsonb_build_object('by_name', c.changed_by_name, 'at', c.changed_at)
      from public.monthly_expense_changes as c where c.month = v_month order by c.id desc limit 1)),
    'net_profit', case when v_expenses -> 'missing' = '[]'::jsonb
                       then v_now.gross_profit - (v_expenses ->> 'total')::bigint end,
    'previous_expenses', public.report_expenses(v_before),
    'compare', jsonb_build_object(
      'month', to_char(v_before, 'YYYY-MM'),
      'from', v_before,
      'to', v_before_to,
      'sales', v_old.sales,
      'gross_profit', v_old.gross_profit,
      'bills', v_old.bills,
      'average_bill', v_old.average_bill,
      'sales_percent', public.report_change(v_now.sales, v_old.sales),
      'gross_profit_percent', public.report_change(v_now.gross_profit, v_old.gross_profit),
      'bills_percent', public.report_change(v_now.bills, v_old.bills),
      'average_bill_percent', public.report_change(v_now.average_bill, v_old.average_bill)),
    'months', v_months,
    'items', v_items,
    'categories', v_categories,
    'open_days', v_open_days,
    'hours', v_hours,
    'items_without_cost', v_missing,
    'options_without_cost', v_options,
    'slowest', v_slowest);
end;
$$;
comment on function public.manager_report_month(date) is
  'Manager only. The report of the Thai calendar month p_month is in (null = this month): sales, costs, profit, bills, expenses, the month before on the same days, six months, by dish, category and hour, what has no cost and what sells least. Paid bills only, by the time the money was received. sales = gross_profit + known_cost + sales_unknown_cost. Reads only.';
