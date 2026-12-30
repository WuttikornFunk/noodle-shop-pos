-- T4.1: tables + bills. Structure, starting table rows, and the database
-- rules that must hold whatever code writes to them:
--   * at most one open bill per table (partial unique index);
--   * status = 'open' exactly when closed_at is empty;
--   * bills are never deleted, by any role (C3: cancel = change status).
--
-- Not here (later tasks): orders / order items / payments (T4.2), functions
-- that open and close bills and the status transition rules (T3.9-T3.10),
-- table QR tokens (T5.1), receipt tokens (T7.7 / T8.1), RLS policies (T4.3).
-- No columns are added in advance for any of these.
--
-- SPEC 4.3 / 4.5: a takeaway customer gets a "special table" (ห่อกลับ 1-3)
-- with its own bill, exactly like a dine-in table. The customer's name or
-- queue number goes on the BILL (customer_label), not on the table, because
-- the same takeaway slot serves a different customer on every bill. More
-- tables or takeaway slots are added later by inserting rows.

create table public.tables (
  id         bigint generated always as identity primary key,
  name       text not null unique,
  kind       text not null check (kind in ('dine_in', 'takeaway')),
  is_active  boolean not null default true,
  sort_order integer not null default 0
);

create table public.bills (
  id             bigint generated always as identity primary key,
  -- RESTRICT: a table that has (or had) bills cannot be deleted; switch it
  -- off with is_active instead.
  table_id       bigint not null references public.tables (id) on delete restrict,
  status         text not null check (status in ('open', 'paid', 'cancelled')),
  opened_at      timestamptz not null default now(),
  closed_at      timestamptz,
  customer_label text,
  constraint bills_open_iff_not_closed
    check ((status = 'open') = (closed_at is null))
);

-- At most one open bill per table (T4.1 pass criterion). Paid and
-- cancelled bills are not in the index, so a table can have many of them.
create unique index bills_one_open_per_table
  on public.bills (table_id) where status = 'open';

comment on table public.tables is
  'Dine-in tables and takeaway slots (SPEC 4.3). Deactivate with is_active; tables with bills cannot be deleted.';
comment on table public.bills is
  'One bill per table visit. At most one open bill per table. Never deleted (C3).';
comment on column public.bills.customer_label is
  'Optional customer name / queue number, used for takeaway (SPEC 4.3).';

-- ---------------------------------------------------------------------------
-- No real deletes (SPEC 5, C3). Applies to every role, including the
-- database owner; a bill is cancelled by changing its status.
-- Reason code (the whole error message): bill_delete_forbidden, SQLSTATE P0001.
-- ---------------------------------------------------------------------------
create function public.bills_reject_delete() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'bill_delete_forbidden' using errcode = 'P0001';
end;
$$;

revoke execute on function public.bills_reject_delete() from public, anon, authenticated;

create trigger bills_reject_delete
  before delete on public.bills
  for each row execute function public.bills_reject_delete();

-- ---------------------------------------------------------------------------
-- Starting rows (SPEC 4.3). A migration, not seed.sql, so the cloud database
-- gets them too. Safe to run again: on conflict (name) do nothing, never
-- "do update", so a rerun cannot undo later changes.
-- ---------------------------------------------------------------------------
insert into public.tables (name, kind, sort_order) values
  ('โต๊ะ 1',    'dine_in',  1),
  ('โต๊ะ 2',    'dine_in',  2),
  ('โต๊ะ 3',    'dine_in',  3),
  ('โต๊ะ 4',    'dine_in',  4),
  ('โต๊ะ 5',    'dine_in',  5),
  ('โต๊ะ 6',    'dine_in',  6),
  ('ห่อกลับ 1', 'takeaway', 7),
  ('ห่อกลับ 2', 'takeaway', 8),
  ('ห่อกลับ 3', 'takeaway', 9)
on conflict (name) do nothing;

-- ---------------------------------------------------------------------------
-- Access: RLS is on and there are NO policies yet, so anon and
-- authenticated (every staff role included) can neither read nor write
-- these tables. The real access rules (customer sees own table, kitchen sees
-- no money, waiter / manager rights) come in T4.3.
--
-- Table privileges: the schema defaults grant anon/authenticated
-- everything. Write privileges are revoked now, as on the menu tables;
-- TRUNCATE is not subject to RLS (or to the row delete trigger), so it must
-- go too. SELECT stays granted and returns no rows until T4.3 adds policies.
-- ---------------------------------------------------------------------------
alter table public.tables enable row level security;
alter table public.bills  enable row level security;

revoke insert, update, delete, truncate, references, trigger
  on table public.tables, public.bills
  from anon, authenticated;
