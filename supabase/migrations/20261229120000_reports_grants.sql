-- The rights of the tables and functions of 20261229100000 and 20261229110000,
-- for every role, all written down (see 20261228100000_explicit_grants.sql).
-- A file of its own so that it can run again:
-- supabase/tests/database/38_explicit_grants_test.sql does, from the local, the
-- cloud and a wide open start.
--
-- Nobody, service_role included, has a right on the tables or the sequences.
-- Realtime: the tables are in no publication.

revoke all on table
  public.menu_costs, public.menu_cost_changes, public.order_item_costs,
  public.monthly_expenses, public.monthly_expense_changes
from public, anon, authenticated, service_role;

revoke all on sequence
  public.menu_cost_changes_id_seq, public.monthly_expense_changes_id_seq
from public, anon, authenticated, service_role;

revoke all on function
  public.order_item_costs_remember(),
  public.expense_amounts_check(jsonb),
  public.thai_midnight(date),
  public.report_dishes(date, date),
  public.report_totals(date, date),
  public.report_change(bigint, bigint),
  public.report_expenses(date),
  public.manager_get_costs(),
  public.manager_set_cost(text, bigint, integer, integer),
  public.manager_set_expenses(date, jsonb, jsonb),
  public.manager_report_month(date)
from public, anon, authenticated, service_role;

-- Logged-in accounts may call these four; my_role() = 'manager' decides inside.
grant execute on function
  public.manager_get_costs(),
  public.manager_set_cost(text, bigint, integer, integer),
  public.manager_set_expenses(date, jsonb, jsonb),
  public.manager_report_month(date)
to authenticated;
