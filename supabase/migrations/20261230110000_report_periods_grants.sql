-- The rights of the functions of 20261230100000_report_periods.sql, for every
-- role, all written down (see 20261229120000_reports_grants.sql). A file of
-- its own so that it can run again: 38_explicit_grants_test.sql does.
-- manager_report_month was replaced there, which keeps the rights it had.

revoke all on function
  public.report_sold(date, date),
  public.report_sold_answer(date, date),
  public.report_days(date, date),
  public.manager_report_day(date),
  public.manager_report_year(integer)
from public, anon, authenticated, service_role;

-- Logged-in accounts may call these two; my_role() = 'manager' decides inside.
grant execute on function
  public.manager_report_day(date),
  public.manager_report_year(integer)
to authenticated;
