-- T9.5: clearing old rows of public.kitchen_board_signals.
--
-- The table only says "order X changed" (T6.1); the screens never read old
-- rows (they load through rpc, see src/live/connect-live.ts) and listen to
-- INSERT only, so an old row has no use except tracing what happened. It grows
-- by about 4-6 rows per order. This migration lets the database delete rows
-- older than 14 days, and nothing younger.
--
-- A  The "no delete" trigger now fires only for rows YOUNGER than 14 days
--    (WHEN old.at >= now() - 14 days). The same reject_change function and the
--    same message as before; so a row of the last 14 days cannot be deleted by
--    anyone, the database owner and service_role included. `at` cannot be
--    changed (update stays refused) and only the signal triggers insert, so an
--    old row stays old. Why by age and not by "who": the definer function runs
--    as postgres, the same as the owner the T6.1 tests delete as, so
--    current_user cannot tell them apart. Truncate and update are untouched.
-- B  public.kitchen_signals_purge(p_batch): the cleaning. Security definer,
--    search_path '', deletes at most p_batch rows older than 14 days (oldest
--    id first), returns how many. Execute for nobody but the owner
--    (cloud: pg_cron runs it as postgres; by hand from the SQL editor).
--
-- Locks: only row locks on the rows deleted (a delete does not block inserts);
-- no lock on orders (an FK is checked when the PARENT row is deleted); no
-- table, bill, order, dish or money table is touched, so the lock order
-- table -> bill -> order -> dish does not change. The publication still has
-- only this table; a delete sends a DELETE event the screens do not listen to.
--
-- NOT here (T9.2, on the cloud): the schedule. pg_cron is set up by hand in
-- the dashboard, one daily job: select public.kitchen_signals_purge().

-- ---------------------------------------------------------------------------
-- A. Delete refused only for rows of the last 14 days
-- ---------------------------------------------------------------------------
drop trigger kitchen_board_signals_reject_delete on public.kitchen_board_signals;
create trigger kitchen_board_signals_reject_delete before delete on public.kitchen_board_signals
  for each row when (old.at >= now() - interval '14 days')
  execute function public.reject_change('kitchen_board_signal_delete_forbidden');

-- ---------------------------------------------------------------------------
-- B. The cleaning
-- ---------------------------------------------------------------------------
create function public.kitchen_signals_purge(p_batch integer default 5000) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  if p_batch is null or p_batch < 1 then
    raise exception using message = 'invalid_batch', errcode = 'P0001';
  end if;

  -- The 14 days is the same number as in the trigger above: a row this
  -- deletes is exactly a row that trigger lets through.
  with old_rows as (
    select s.id
    from public.kitchen_board_signals as s
    where s.at < now() - interval '14 days'
    order by s.id
    limit p_batch
  )
  delete from public.kitchen_board_signals as t
  using old_rows as o
  where t.id = o.id;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

comment on function public.kitchen_signals_purge(integer) is
  'T9.5. Deletes at most p_batch rows of kitchen_board_signals older than 14 days (oldest first), returns the count. Owner only (pg_cron or the SQL editor).';

revoke all on function public.kitchen_signals_purge(integer) from public, anon, authenticated, service_role;
