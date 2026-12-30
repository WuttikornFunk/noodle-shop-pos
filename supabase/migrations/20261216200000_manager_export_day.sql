-- T9.4 (part 1): the manager's daily CSV export (database only; the screen is
-- part 3, the download with its UTF-8 BOM is the web page's job, part 2).
-- Tested by supabase/tests/database/33_manager_export_test.sql and
-- tests/integration/manager-export.int.test.ts. Design and the owner's
-- answers (Q1-Q10): the first option of each question.
--
--   public.manager_export_day(p_day date default null) returns jsonb
--     {day, server_now, files: [{key, filename, row_count, csv} x 4],
--      open_bills: {count, oldest_opened_at}, voided_earlier: [{day, count}]}
--   files, in this order:
--     bills          one row per bill CLOSED (paid or cancelled) on the day
--     items          the dishes of those bills, with the price copies of
--                    order_item_prices; cancelled dishes too (status column)
--     payments       one row per payment RECEIVED on the day, voided ones too
--     cancellations  one row per dish CANCELLED on the day (of any bill)
--   p_day null = today in Thailand (the database clock, not the browser's).
--
-- "Day" is a Thai calendar day (Asia/Bangkok, midnight to midnight). The
-- database runs in UTC, so every boundary is an instant: [00:00 Thai, next
-- 00:00 Thai). A bill belongs to the day it was closed, a payment to the day
-- it was received, a cancelled dish to the day it was cancelled. record_payment
-- sets bills.closed_at = now() in the transaction that writes the payment, so
-- a paid bill and its payment are always in the same day. A bill still open is
-- in no file; open_bills tells the screen how many there are. A payment
-- voided on a later day stays in the file of the day it was received (with
-- its void columns); voided_earlier tells the screen which earlier days are
-- out of date now (the void was made on p_day).
--
-- No money is computed here (SPEC 5). The bill total is
-- bill_total(), the dish amounts are the copies in order_item_prices, the
-- payment amounts are the copies in payments. Whole baht, no decimals. Times
-- are Thai wall-clock text YYYY-MM-DD HH:MM:SS.
--
-- Left out on purpose: the takeaway customer name (bills.customer_label, owner
-- Q1), every uuid (staff ids), receipt tokens, the PromptPay number, shift_id,
-- the raw price_detail. Staff are named by the display name copied on the row.
--
-- CSV: header line then one line per row, every line ends with CRLF (a file
-- with no rows is the header line only). Text columns are always in double
-- quotes with " doubled; a null text is nothing (no quotes); numbers and
-- times are not quoted. CSV injection (Q7): a text that starts with = + - @
-- TAB or CR gets a leading ' (inside the quotes). Every text column goes
-- through export_csv_text, the codes (status, method) too.
--
-- Read only and one snapshot: the function is STABLE, so every query in it
-- sees the snapshot of the calling statement, and the four files are
-- composed in one SQL statement. It takes no lock (no FOR UPDATE / FOR
-- SHARE), writes nothing, and touches no table in an order other than the
-- readers' (the lock order table -> bill -> order -> dish is not involved).
--
-- Reason codes:
--   P0001 staff_not_allowed  not an active manager (also no auth.uid())
--   22023 invalid_day        a day after today (Thai) or before 2020-01-01

-- ---------------------------------------------------------------------------
-- A. Helpers (internal: no API role can execute them)
-- ---------------------------------------------------------------------------
create function public.export_csv_text(p_text text)
returns text
language sql
immutable
security invoker
set search_path = ''
as $$
  select case
    when p_text is null then ''
    else '"' || replace(
           case when left(p_text, 1) in ('=', '+', '-', '@', E'\t', E'\r')
                then '''' || p_text
                else p_text end,
           '"', '""') || '"'
  end
$$;

comment on function public.export_csv_text(text) is
  'T9.4. One CSV text field: null = nothing, otherwise in double quotes with " doubled, and a leading apostrophe when it starts with = + - @ TAB or CR (CSV injection). Internal.';

create function public.export_csv_time(p_at timestamptz)
returns text
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(to_char(p_at at time zone 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS'), '')
$$;

comment on function public.export_csv_time(timestamptz) is
  'T9.4. A time as Thai wall-clock text YYYY-MM-DD HH24:MI:SS, nothing for null. Internal.';

revoke all on function public.export_csv_text(text) from public, anon, authenticated, service_role;
revoke all on function public.export_csv_time(timestamptz) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- B. public.manager_export_day
-- ---------------------------------------------------------------------------
create function public.manager_export_day(p_day date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_crlf    constant text := E'\r\n';
  v_h_bills constant text :=
    'รหัสบิล,โต๊ะ,ประเภทโต๊ะ,สถานะ,เปิดบิล,ปิดบิล,ยอดบิล (บาท),ยกเลิกโดย,เหตุผลที่ยกเลิก';
  v_h_items constant text :=
    'รหัสบิล,รหัสออเดอร์,รหัสรายการ,เวลาสั่ง,ช่องทางสั่ง,ผู้สั่ง,โต๊ะ,ทานที่ร้าน/ห่อกลับ,เมนู,แบบ,ตัวเลือก,หมายเหตุ,จำนวน,ราคาต่อหน่วย (บาท),ยอดรายการ (บาท),สถานะรายการ,สถานะครัว';
  v_h_pay   constant text :=
    'รหัสการจ่าย,รหัสบิล,โต๊ะ,วิธี,ยอดที่ต้องจ่าย (บาท),รับมา (บาท),ทอน (บาท),ผู้รับเงิน,เวลารับเงิน,สถานะ,เวลา void,ผู้ void,เหตุผล void';
  v_h_can   constant text :=
    'รหัสรายการ,รหัสบิล,รหัสออเดอร์,โต๊ะ,เมนู,แบบ,จำนวน,มูลค่า (บาท),เวลายกเลิก,ผู้ยกเลิก,เหตุผล,ยกเลิกหลังครัวเริ่มทำ';
  v_today   date;
  v_day     date;
  v_start   timestamptz;
  v_end     timestamptz;
  v_label   text;
  v_files   jsonb;
  v_open_count  integer;
  v_open_oldest timestamptz;
  v_voided  jsonb;
begin
  if public.my_role() is distinct from 'manager' then
    raise exception 'staff_not_allowed' using errcode = 'P0001';
  end if;

  v_today := (now() at time zone 'Asia/Bangkok')::date;
  v_day := coalesce(p_day, v_today);
  if v_day > v_today or v_day < date '2020-01-01' then
    raise exception 'invalid_day' using errcode = '22023';
  end if;
  v_label := to_char(v_day, 'YYYY-MM-DD');
  v_start := v_day::timestamp at time zone 'Asia/Bangkok';
  v_end   := (v_day + 1)::timestamp at time zone 'Asia/Bangkok';

  -- The four files in ONE statement.
  with b as (
    select bl.id, tb.name as table_name, tb.kind, bl.status, bl.opened_at, bl.closed_at,
           public.bill_total(bl.id) as total, ev.actor_name, ev.reason
    from public.bills as bl
    join public.tables as tb on tb.id = bl.table_id
    left join lateral (
      select e.actor_name, e.reason
      from public.status_events as e
      where bl.status = 'cancelled' and e.entity_type = 'bill' and e.entity_id = bl.id
        and e.to_status = 'cancelled'
      order by e.id desc
      limit 1) as ev on true
    where bl.status in ('paid', 'cancelled')
      and bl.closed_at >= v_start and bl.closed_at < v_end
  ),
  it as (
    select b.id as bill_id, b.table_name, o.id as order_id, o.created_at, o.source,
           o.created_by_name, o.kitchen_status,
           i.id as item_id, i.item_name, i.variant_name, i.dining, i.note, i.status,
           p.quantity, p.unit_price, p.line_total,
           (select string_agg(x.group_name || ': ' || x.option_name
                              || case when x.quantity > 1 then ' ×' || x.quantity::text else '' end,
                              '; ' order by x.id)
            from public.order_item_options as x
            where x.order_item_id = i.id) as options
    from b
    join public.orders as o on o.bill_id = b.id
    join public.order_items as i on i.order_id = o.id
    left join public.order_item_prices as p on p.order_item_id = i.id
  ),
  pay as (
    select py.id, py.bill_id, tb.name as table_name, py.method, py.amount_due,
           py.cash_received, py.change_given, py.received_by_name, py.received_at,
           py.voided_at, py.voided_by_name, py.void_reason
    from public.payments as py
    join public.bills as bl on bl.id = py.bill_id
    join public.tables as tb on tb.id = bl.table_id
    where py.received_at >= v_start and py.received_at < v_end
  ),
  can as (
    select i.id as item_id, o.bill_id, o.id as order_id, tb.name as table_name,
           i.item_name, i.variant_name, i.quantity, p.line_total, i.cancelled_at,
           i.cancelled_by_name, i.cancel_reason, i.cancelled_after_cooking
    from public.order_items as i
    join public.orders as o on o.id = i.order_id
    join public.bills as bl on bl.id = o.bill_id
    join public.tables as tb on tb.id = bl.table_id
    left join public.order_item_prices as p on p.order_item_id = i.id
    where i.status = 'cancelled'
      and i.cancelled_at >= v_start and i.cancelled_at < v_end
  )
  select jsonb_build_array(
    jsonb_build_object(
      'key', 'bills',
      'filename', 'noodle-shop-' || v_label || '-bills.csv',
      'row_count', (select count(*) from b),
      'csv', v_h_bills || v_crlf || coalesce((
        select string_agg(
                 b.id::text || ',' || public.export_csv_text(b.table_name) || ','
                 || public.export_csv_text(b.kind) || ',' || public.export_csv_text(b.status) || ','
                 || public.export_csv_time(b.opened_at) || ',' || public.export_csv_time(b.closed_at) || ','
                 || b.total::text || ',' || public.export_csv_text(b.actor_name) || ','
                 || public.export_csv_text(b.reason) || v_crlf,
                 '' order by b.closed_at, b.id)
        from b), '')),
    jsonb_build_object(
      'key', 'items',
      'filename', 'noodle-shop-' || v_label || '-items.csv',
      'row_count', (select count(*) from it),
      'csv', v_h_items || v_crlf || coalesce((
        select string_agg(
                 it.bill_id::text || ',' || it.order_id::text || ',' || it.item_id::text || ','
                 || public.export_csv_time(it.created_at) || ',' || public.export_csv_text(it.source) || ','
                 || public.export_csv_text(it.created_by_name) || ',' || public.export_csv_text(it.table_name) || ','
                 || public.export_csv_text(it.dining) || ',' || public.export_csv_text(it.item_name) || ','
                 || public.export_csv_text(it.variant_name) || ',' || public.export_csv_text(it.options) || ','
                 || public.export_csv_text(it.note) || ',' || coalesce(it.quantity::text, '') || ','
                 || coalesce(it.unit_price::text, '') || ',' || coalesce(it.line_total::text, '') || ','
                 || public.export_csv_text(it.status) || ',' || public.export_csv_text(it.kitchen_status) || v_crlf,
                 '' order by it.bill_id, it.order_id, it.item_id)
        from it), '')),
    jsonb_build_object(
      'key', 'payments',
      'filename', 'noodle-shop-' || v_label || '-payments.csv',
      'row_count', (select count(*) from pay),
      'csv', v_h_pay || v_crlf || coalesce((
        select string_agg(
                 pay.id::text || ',' || pay.bill_id::text || ',' || public.export_csv_text(pay.table_name) || ','
                 || public.export_csv_text(pay.method) || ',' || pay.amount_due::text || ','
                 || coalesce(pay.cash_received::text, '') || ',' || coalesce(pay.change_given::text, '') || ','
                 || public.export_csv_text(pay.received_by_name) || ',' || public.export_csv_time(pay.received_at) || ','
                 || public.export_csv_text(case when pay.voided_at is null then 'valid' else 'voided' end) || ','
                 || public.export_csv_time(pay.voided_at) || ',' || public.export_csv_text(pay.voided_by_name) || ','
                 || public.export_csv_text(pay.void_reason) || v_crlf,
                 '' order by pay.received_at, pay.id)
        from pay), '')),
    jsonb_build_object(
      'key', 'cancellations',
      'filename', 'noodle-shop-' || v_label || '-cancellations.csv',
      'row_count', (select count(*) from can),
      'csv', v_h_can || v_crlf || coalesce((
        select string_agg(
                 can.item_id::text || ',' || can.bill_id::text || ',' || can.order_id::text || ','
                 || public.export_csv_text(can.table_name) || ',' || public.export_csv_text(can.item_name) || ','
                 || public.export_csv_text(can.variant_name) || ',' || can.quantity::text || ','
                 || coalesce(can.line_total::text, '') || ',' || public.export_csv_time(can.cancelled_at) || ','
                 || public.export_csv_text(can.cancelled_by_name) || ',' || public.export_csv_text(can.cancel_reason) || ','
                 || public.export_csv_text(case when can.cancelled_after_cooking then 'yes' else 'no' end) || v_crlf,
                 '' order by can.cancelled_at, can.item_id)
        from can), '')))
  into v_files;

  select count(*), min(bl.opened_at)
    into v_open_count, v_open_oldest
  from public.bills as bl
  where bl.status = 'open';

  -- Payments voided on p_day that were received on an earlier day: those
  -- days' files are out of date (they show the payment as not voided).
  select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'count', d.n) order by d.day), '[]'::jsonb)
    into v_voided
  from (
    select to_char(py.received_at at time zone 'Asia/Bangkok', 'YYYY-MM-DD') as day, count(*) as n
    from public.payments as py
    where py.voided_at >= v_start and py.voided_at < v_end
      and py.received_at < v_start
    group by 1
  ) as d;

  return jsonb_build_object(
    'day', v_label,
    'server_now', now(),
    'files', v_files,
    'open_bills', jsonb_build_object(
      'count', v_open_count,
      'oldest_opened_at', case when v_open_oldest is null then null
                               else public.export_csv_time(v_open_oldest) end),
    'voided_earlier', v_voided);
end;
$$;

comment on function public.manager_export_day(date) is
  'T9.4. Manager only. The CSV files of one Thai day: {day, server_now, files: [{key, filename, row_count, csv}] (bills, items, payments, cancellations), open_bills: {count, oldest_opened_at}, voided_earlier: [{day, count}]}. p_day null = today (Thai). Reads only; no uuid, token or customer name.';

revoke all on function public.manager_export_day(date) from public, anon, authenticated, service_role;
grant execute on function public.manager_export_day(date) to authenticated;
