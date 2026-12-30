-- The manager's report of one day and of one year, and the days of a month:
-- one call, one jsonb each. Tested by
-- supabase/tests/database/44_report_periods_test.sql and
-- tests/integration/manager-reports.int.test.ts.
--
-- What counts is written in 20261229110000_manager_report.sql and is the same
-- here: paid bills by the Thai time their money was received, no cancelled
-- dishes, the cost copied when the dish was ordered, null instead of a
-- division by zero.
--
-- Compared with
--   * a day: the whole day before it, also when the day is today and not over
--     (complete = false says so).
--   * a year: the whole year before. A year that is not over: 1 January to the
--     same date of the year before (29 February: the 28th), as a month that is
--     not over is compared with the same days. The dates are in the answer.
--
-- net_profit of a year: gross_profit - expenses, and null while a month that
-- was in use has not all four expenses (months_missing_expenses names them). A
-- month is in use when it has a paid bill or any expense entered: the months
-- before the shop opened keep nothing back.

-- ---------------------------------------------------------------------------
-- 1. Helpers (only the owner's functions call them)
-- ---------------------------------------------------------------------------
-- What was sold from p_from to p_to, by dish. A dish that is gone from the
-- menu keeps its copied name and has no id and no category.
create function public.report_sold(p_from date, p_to date)
returns table (
  menu_item_id bigint, name text, category_id bigint, quantity bigint, sales bigint,
  sales_unknown_cost bigint, profit bigint, known_quantity bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.menu_item_id, coalesce(i.name, s.old_name), i.category_id, s.quantity, s.sales,
         s.sales_unknown_cost, s.profit, s.known_quantity
  from (
    select d.menu_item_id,
           case when d.menu_item_id is null then d.item_name end as old_name,
           sum(d.quantity) as quantity,
           sum(d.sales) as sales,
           coalesce(sum(d.sales) filter (where d.cost is null), 0) as sales_unknown_cost,
           sum(d.sales - d.cost) as profit,
           sum(d.quantity) filter (where d.cost is not null) as known_quantity
    from public.report_dishes(p_from, p_to) as d
    group by 1, 2) as s
  left join public.menu_items as i on i.id = s.menu_item_id
$$;

-- The same as the reports answer it: {items, categories}.
create function public.report_sold_answer(p_from date, p_to date)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with dish as (select * from public.report_sold(p_from, p_to)),
  category as (
    select d.category_id, sum(d.quantity) as quantity, sum(d.sales) as sales,
           sum(d.sales_unknown_cost) as sales_unknown_cost, sum(d.profit) as profit
    from dish as d
    group by 1
  )
  select jsonb_build_object(
    'items', (select coalesce(jsonb_agg(jsonb_build_object(
        'item_id', d.menu_item_id, 'name', d.name, 'category_id', d.category_id,
        'quantity', d.quantity, 'sales', d.sales, 'sales_unknown_cost', d.sales_unknown_cost,
        'gross_profit', d.profit,
        'profit_per_piece', round(d.profit::numeric / nullif(d.known_quantity, 0)))
      order by d.sales desc, d.quantity desc, d.name), '[]'::jsonb) from dish as d),
    'categories', (select coalesce(jsonb_agg(jsonb_build_object(
        'category_id', c.category_id, 'name', k.name,
        'quantity', c.quantity, 'sales', c.sales, 'sales_unknown_cost', c.sales_unknown_cost,
        'gross_profit', c.profit,
        'share_percent', round(c.sales * 100.0 / nullif((select sum(x.sales) from category as x), 0)))
      order by c.sales desc, k.sort_order, c.category_id), '[]'::jsonb)
     from category as c left join public.menu_categories as k on k.id = c.category_id))
$$;

-- Every day from p_from to p_to, the ones without a bill included:
-- [{date, sales, bills}]. One pass over the stretch, not one for each day.
create function public.report_days(p_from date, p_to date)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with sold as (
    select d.day, sum(d.sales) as sales from public.report_dishes(p_from, p_to) as d group by 1
  ),
  paid as (
    select (y.received_at at time zone 'Asia/Bangkok')::date as day, count(*) as bills
    from public.payments as y
    join public.bills as b on b.id = y.bill_id and b.status = 'paid'
    where y.voided_at is null
      and y.received_at >= public.thai_midnight(p_from)
      and y.received_at <  public.thai_midnight(p_to + 1)
    group by 1
  )
  select jsonb_agg(jsonb_build_object(
           'date', p_from + g.n, 'sales', coalesce(s.sales, 0), 'bills', coalesce(p.bills, 0))
         order by g.n)
  from generate_series(0, p_to - p_from) as g(n)
  left join sold as s on s.day = p_from + g.n
  left join paid as p on p.day = p_from + g.n
$$;

-- ---------------------------------------------------------------------------
-- 2. public.manager_report_month: as it was, and the days of the month
-- ---------------------------------------------------------------------------
create or replace function public.manager_report_month(p_month date default null)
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
  v_sold       jsonb;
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

  -- By dish, by category, and what sells least.
  v_sold := public.report_sold_answer(v_month, v_to);
  with dish as (select * from public.report_sold(v_month, v_to))
  select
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
  into v_slowest, v_missing;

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
    'days', public.report_days(v_month, v_to),
    'months', v_months,
    'items', v_sold -> 'items',
    'categories', v_sold -> 'categories',
    'open_days', v_open_days,
    'hours', v_hours,
    'items_without_cost', v_missing,
    'options_without_cost', v_options,
    'slowest', v_slowest);
end;
$$;
comment on function public.manager_report_month(date) is
  'Manager only. The report of the Thai calendar month p_month is in (null = this month): sales, costs, profit, bills, expenses, the month before on the same days, each day, six months, by dish, category and hour, what has no cost and what sells least. Paid bills only, by the time the money was received. sales = gross_profit + known_cost + sales_unknown_cost. Reads only.';

-- ---------------------------------------------------------------------------
-- 3. public.manager_report_day
-- ---------------------------------------------------------------------------
create function public.manager_report_day(p_day date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'Asia/Bangkok')::date;
  v_day   date := coalesce(p_day, (now() at time zone 'Asia/Bangkok')::date);
  v_now   record;
  v_old   record;
  v_hours jsonb;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if v_day < date '2020-01-01' or v_day > v_today then
    raise exception 'invalid_day' using errcode = '22023';
  end if;

  select * into v_now from public.report_totals(v_day, v_day);
  select * into v_old from public.report_totals(v_day - 1, v_day - 1);

  -- What each hour of this day took: no average.
  with paid as (
    select extract(hour from y.received_at at time zone 'Asia/Bangkok') as hour,
           public.bill_total(b.id) as sales
    from public.payments as y
    join public.bills as b on b.id = y.bill_id and b.status = 'paid'
    where y.voided_at is null
      and y.received_at >= public.thai_midnight(v_day)
      and y.received_at <  public.thai_midnight(v_day + 1)
  )
  select jsonb_agg(jsonb_build_object('hour', h.hour, 'bills', h.bills, 'sales', h.sales) order by h.hour)
    into v_hours
  from (select s.hour, count(p.hour) as bills, coalesce(sum(p.sales), 0) as sales
        from generate_series(0, 23) as s(hour)
        left join paid as p on p.hour = s.hour
        group by s.hour) as h;

  return jsonb_build_object(
    'day', v_day,
    'server_now', now(),
    'complete', v_day < v_today,
    'sales', v_now.sales,
    'known_cost', v_now.known_cost,
    'sales_unknown_cost', v_now.sales_unknown_cost,
    'gross_profit', v_now.gross_profit,
    'bills', v_now.bills,
    'average_bill', v_now.average_bill,
    'paid_options_without_cost', v_now.paid_options_without_cost,
    'compare', jsonb_build_object(
      'day', v_day - 1,
      'sales', v_old.sales,
      'gross_profit', v_old.gross_profit,
      'bills', v_old.bills,
      'average_bill', v_old.average_bill,
      'sales_percent', public.report_change(v_now.sales, v_old.sales),
      'gross_profit_percent', public.report_change(v_now.gross_profit, v_old.gross_profit),
      'bills_percent', public.report_change(v_now.bills, v_old.bills),
      'average_bill_percent', public.report_change(v_now.average_bill, v_old.average_bill)),
    'hours', v_hours)
    || public.report_sold_answer(v_day, v_day);
end;
$$;
comment on function public.manager_report_day(date) is
  'Manager only. The report of the Thai calendar day p_day (null = today): sales, costs, profit, bills, the whole day before, bills and sales of each hour, by dish and by category. The same rules as manager_report_month. Reads only.';

-- ---------------------------------------------------------------------------
-- 4. public.manager_report_year
-- ---------------------------------------------------------------------------
create function public.manager_report_year(p_year integer default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today     date := (now() at time zone 'Asia/Bangkok')::date;
  v_this      integer := extract(year from now() at time zone 'Asia/Bangkok');
  v_year      integer := coalesce(p_year, extract(year from now() at time zone 'Asia/Bangkok')::integer);
  v_from      date;
  v_to        date;      -- the last day that counts: today, or 31 December
  v_before    date;      -- 1 January of the year before
  v_before_to date;
  v_now       record;
  v_old       record;
  v_months    jsonb;
  v_expenses  bigint;    -- null: none entered
  v_missing   jsonb;
  v_used      boolean;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  if v_year < 2020 or v_year > v_this then
    raise exception 'invalid_year' using errcode = '22023';
  end if;

  v_from      := make_date(v_year, 1, 1);
  v_to        := least(v_today, make_date(v_year, 12, 31));
  v_before    := make_date(v_year - 1, 1, 1);
  v_before_to := case when v_year = v_this then (v_to - interval '1 year')::date else v_from - 1 end;

  select * into v_now from public.report_totals(v_from, v_to);
  select * into v_old from public.report_totals(v_before, v_before_to);

  -- Twelve months, the ones to come included (zeros, complete = false).
  with month as (
    select m.month, t.*, x.e, x.e -> 'missing' = '[]'::jsonb as entered,
           t.bills > 0 or x.e ->> 'total' is not null as used
    from (select make_date(v_year, n, 1) as month from generate_series(1, 12) as n) as m
    cross join lateral public.report_totals(m.month, (m.month + interval '1 month')::date - 1) as t
    cross join lateral (select public.report_expenses(m.month) as e) as x
  )
  select jsonb_agg(jsonb_build_object(
           'month', to_char(m.month, 'YYYY-MM'),
           'complete', (m.month + interval '1 month')::date <= v_today,
           'sales', m.sales, 'known_cost', m.known_cost, 'sales_unknown_cost', m.sales_unknown_cost,
           'gross_profit', m.gross_profit, 'bills', m.bills,
           'expenses', m.e -> 'total',
           'net_profit', case when m.entered then m.gross_profit - (m.e ->> 'total')::bigint end)
         order by m.month),
         sum((m.e ->> 'total')::bigint),
         coalesce(jsonb_agg(to_char(m.month, 'YYYY-MM') order by m.month) filter (where m.used and not m.entered), '[]'::jsonb),
         bool_or(m.used)
    into v_months, v_expenses, v_missing, v_used
  from month as m;

  return jsonb_build_object(
    'year', v_year,
    'server_now', now(),
    'complete', v_year < v_this,
    'from', v_from,
    'to', v_to,
    'sales', v_now.sales,
    'known_cost', v_now.known_cost,
    'sales_unknown_cost', v_now.sales_unknown_cost,
    'gross_profit', v_now.gross_profit,
    'bills', v_now.bills,
    'average_bill', v_now.average_bill,
    'paid_options_without_cost', v_now.paid_options_without_cost,
    'expenses', v_expenses,
    'months_missing_expenses', v_missing,
    'net_profit', case when v_used and v_missing = '[]'::jsonb then v_now.gross_profit - v_expenses end,
    'compare', jsonb_build_object(
      'year', v_year - 1,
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
    'months', v_months);
end;
$$;
comment on function public.manager_report_year(integer) is
  'Manager only. The report of the year p_year, a Western one such as 2026 (null = this year): sales, costs, profit, bills, expenses, the year before (the same dates while the year is not over), and its twelve months. The same rules as manager_report_month. Reads only.';
