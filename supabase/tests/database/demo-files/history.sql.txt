-- DEMO PROJECT ONLY. Run by hand in the SQL editor of the demo project
-- (noodle-shop-test), as postgres, right AFTER reset.sql. Optional: without it the
-- manager's report has today's sample bills only.
--
-- Adds closed bills from the first day of the month five months ago up to
-- YESTERDAY (Thai time), about 5,000, and the expenses of the first five of
-- those six months; this month's are left out, to show "not entered yet".
-- Everything in it is made up. The same day gives the same bills on every run
-- (they are picked with md5, nothing is random).
--
-- It checks the same things as reset.sql before it touches a row (the same
-- lines; tests/unit/demo-history.test.ts keeps them equal), see there for the
-- reason codes, and
--   demo_sample_not_found  a dish, variant or option of the list below is gone
--   demo_history_wrong     a total does not agree (nothing is kept)
-- If there is a bill from before today already, it changes nothing: a second
-- run does not double the bills. Run reset.sql first to make them again.
--
-- One DO block = one transaction. The bills are put in already closed, with the
-- dates of their days, which the app's functions cannot do: the guards of the
-- sales tables are off for that, and on again before the end. Every price comes
-- from price_line and every payment from bill_total.
-- Tested by supabase/tests/database/43_demo_history_test.sql.

do $history$
declare
  -- weight: how often it is picked. one_of: one is always chosen. extra: one
  -- of them, on some of the dishes. Repeating a name makes it more common.
  c_dishes constant jsonb := $json$[
    {"item": "ก๋วยเตี๋ยวไก่ตุ๋น", "weight": 20, "variants": ["ธรรมดา", "ธรรมดา", "พิเศษ"], "one_of": ["เส้นเล็ก", "เส้นเล็ก", "บะหมี่", "เส้นใหญ่", "หมี่ขาว"], "extra": ["น่อง", "ไข่ต้ม", "เลือด", "ข้อ"]},
    {"item": "ก๋วยเตี๋ยวน่องไก่", "weight": 13, "variants": ["ธรรมดา", "พิเศษ"], "one_of": ["เส้นเล็ก", "บะหมี่", "วุ้นเส้น"], "extra": ["ไข่ต้ม", "ขา (ตีนไก่)"]},
    {"item": "ก๋วยเตี๋ยวไก่ฉีก", "weight": 9, "variants": ["ธรรมดา", "ธรรมดา", "พิเศษ"], "one_of": ["เส้นเล็ก", "หมี่ขาว", "มาม่า"], "extra": ["ไก่ฉีก", "ไข่ต้ม"]},
    {"item": "ก๋วยเตี๋ยวไก่ตุ๋นแห้ง", "weight": 8, "variants": ["ธรรมดา", "พิเศษ"], "one_of": ["บะหมี่", "เส้นใหญ่"], "extra": ["น่อง", "ไข่ต้ม"]},
    {"item": "เกาเหลาไก่ตุ๋น", "weight": 6, "variants": ["ธรรมดา", "พิเศษ"], "extra": ["เลือด", "ข้อ"]},
    {"item": "เกาเหลาน่องไก่", "weight": 4, "variants": ["ธรรมดา", "พิเศษ"], "extra": ["ไข่ต้ม"]},
    {"item": "เกาเหลาไก่ฉีก", "weight": 2, "variants": ["ธรรมดา"], "extra": ["ไข่ต้ม"]},
    {"item": "ข้าวไก่ตุ๋น", "weight": 14, "variants": ["ธรรมดา", "ธรรมดา", "พิเศษ"], "extra": ["ไข่ดาว", "ไก่ตุ๋นเพิ่ม", "ไข่ต้ม"]},
    {"item": "ข้าวเปล่า", "weight": 7, "variants": ["ราคาเดียว"]},
    {"item": "กะเพรา", "weight": 16, "variants": ["หมูสับ", "หมูสับ", "หมูกรอบ", "ไก่", "ทะเล", "กุ้ง"], "extra": ["ไข่ดาว", "ไข่ดาว", "พิเศษ"]},
    {"item": "ผัดคะน้า", "weight": 4, "variants": ["หมูกรอบ", "หมูชิ้น"], "extra": ["ไข่ดาว"]},
    {"item": "ผัดผักบุ้ง", "weight": 2, "variants": ["หมูกรอบ", "หมูสับ"], "extra": ["ไข่เจียว"]},
    {"item": "ผัดผงกะหรี่", "weight": 2, "variants": ["ทะเล", "กุ้ง"], "extra": ["พิเศษ"]},
    {"item": "ผัดพริกแกง", "weight": 3, "variants": ["หมูชิ้น", "ไก่", "หมูกรอบ"], "extra": ["ไข่ดาว"]},
    {"item": "ข้าวผัด", "weight": 8, "variants": ["ไก่", "หมูชิ้น", "กุ้ง"], "extra": ["ไข่ดาว", "พิเศษ"]},
    {"item": "ผัดมาม่า", "weight": 3, "variants": ["หมูสับ", "ทะเล"], "extra": ["ไข่ดาว"]},
    {"item": "ผัดซีอิ๊ว", "weight": 5, "variants": ["หมูชิ้น", "ไก่"], "extra": ["พิเศษ"]},
    {"item": "สุกี้น้ำ", "weight": 2, "variants": ["ไก่", "ทะเล"]},
    {"item": "สุกี้แห้ง", "weight": 3, "variants": ["ไก่", "ทะเล", "หมึก"]},
    {"item": "ราดหน้า", "weight": 3, "variants": ["หมูชิ้น", "ทะเล"]},
    {"item": "ต้มยำน้ำข้น", "weight": 3, "variants": ["กุ้ง", "ทะเล"]},
    {"item": "ต้มยำรวมมิตร", "weight": 3, "variants": ["ทะเล"]},
    {"item": "ยำวุ้นเส้น", "weight": 4, "variants": ["หมูสับ", "ทะเล"]},
    {"item": "ข้าวหมูกระเทียม", "weight": 7, "variants": ["ราคาเดียว"], "extra": ["ไข่ดาว"]},
    {"item": "ข้าวไก่กระเทียม", "weight": 5, "variants": ["ราคาเดียว"], "extra": ["ไข่ดาว"]},
    {"item": "ข้าวไข่เจียวหมูสับ", "weight": 6, "variants": ["ราคาเดียว"]},
    {"item": "ข้าวต้มหมูสับ", "weight": 1, "variants": ["ราคาเดียว"]},
    {"item": "น้ำลำไย", "weight": 16, "variants": ["ราคาเดียว"], "drink": true},
    {"item": "ชาไทย", "weight": 20, "variants": ["ราคาเดียว"], "drink": true},
    {"item": "น้ำเปล่าขวด", "weight": 14, "variants": ["ราคาเดียว"], "drink": true}
  ]$json$;
  -- The hour a bill is paid: lunch and supper are busy.
  c_hours constant integer[] := array[
    10, 10, 11, 11, 11, 11, 11, 11, 12, 12, 12, 12, 12, 12, 12, 12, 12, 13, 13, 13, 13, 13, 14, 14, 15, 16, 16,
    17, 17, 17, 17, 18, 18, 18, 18, 18, 18, 18, 18, 19, 19, 19, 19, 19, 19, 20, 20, 20];
  -- Rent, wages, utilities, other: of the first five months, oldest first.
  c_expenses constant jsonb := '[
    {"rent": 12000, "wages": 30000, "utilities": 7850, "other": 2400},
    {"rent": 12000, "wages": 30000, "utilities": 8120, "other": 0},
    {"rent": 12000, "wages": 31500, "utilities": 7640, "other": 5200},
    {"rent": 12000, "wages": 31500, "utilities": 7380, "other": 1850},
    {"rent": 12000, "wages": 33000, "utilities": 7090, "other": 3100}]';
  c_guards constant text[] := array[
    'bills_guard', 'orders_guard', 'order_items_guard', 'order_item_options_guard', 'order_item_prices_guard',
    'payments_guard', 'orders_kitchen_signal_insert', 'order_items_kitchen_signal_insert'];

  v_today   date := (now() at time zone 'Asia/Bangkok')::date;
  v_first   date := (date_trunc('month', now() at time zone 'Asia/Bangkok') - interval '5 months')::date;
  v_manager uuid;
  v_kitchen uuid;
  v_waiter  uuid;
  v_trigger record;
  v_bad     integer;
begin
  -- =========================================================================
  -- 1. Checks: the same as reset.sql.
  -- =========================================================================
  if to_regclass('demo.mark') is null or to_regclass('demo.menu_copy') is null then
    raise exception 'demo_mark_missing' using errcode = 'P0001',
      hint = 'โปรเจกต์นี้ไม่มีเครื่องหมายเดโม นี่อาจเป็นโปรเจกต์จริง หยุด';
  end if;
  if not exists (select 1 from demo.mark) then
    raise exception 'demo_mark_missing' using errcode = 'P0001',
      hint = 'โปรเจกต์นี้ไม่มีเครื่องหมายเดโม นี่อาจเป็นโปรเจกต์จริง หยุด';
  end if;

  if not exists (select 1 from public.shop_settings) then
    raise exception 'demo_no_recipient' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.shop_settings
              where promptpay_id not in ('0000000000', '1234567890123', '0123456789012')) then
    raise exception 'demo_recipient_not_fake' using errcode = 'P0001',
      hint = 'เลขพร้อมเพย์ไม่ใช่เลขสมมติ นี่อาจเป็นโปรเจกต์จริง หยุด';
  end if;

  if exists (select 1 from public.staff s
              where (s.role::text, s.display_name) not in
                    (('manager', 'ตี๋อ้วน'), ('kitchen', 'ป้าหมี่'), ('waiter', 'น้องต้นหอม')))
     or exists (select 1 from public.staff s group by s.role, s.display_name having count(*) > 1) then
    raise exception 'demo_unexpected_staff' using errcode = 'P0001',
      hint = 'มีบัญชีพนักงานนอกรายการเดโม ดูรายชื่อที่หัวไฟล์นี้';
  end if;
  select s.user_id into v_manager from public.staff s where s.role = 'manager' and s.active;
  select s.user_id into v_kitchen from public.staff s where s.role = 'kitchen' and s.active;
  select s.user_id into v_waiter  from public.staff s where s.role = 'waiter'  and s.active;
  if v_manager is null or v_kitchen is null or v_waiter is null then
    raise exception 'demo_staff_missing' using errcode = 'P0001',
      hint = 'ต้องมีบัญชีเดโมครบสามบัญชีและเปิดใช้งาน ดูรายชื่อที่หัวไฟล์นี้';
  end if;

  if exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
              where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'O') then
    raise exception 'demo_trigger_off' using errcode = 'P0001';
  end if;

  -- Bills from before today: this ran already. Nothing to do.
  if exists (select 1 from public.bills b where b.opened_at < v_today::timestamp at time zone 'Asia/Bangkok') then
    raise notice 'demo history: there are bills from before today, nothing added';
    return;
  end if;

  -- =========================================================================
  -- 2. What was sold, picked with md5.
  -- =========================================================================
  -- 0 .. p_n - 1, always the same for the same key.
  create or replace function pg_temp.pick(p_key text, p_n integer) returns integer language sql immutable as
    $pick$ select ('x' || substr(md5('noodle-shop ' || p_key), 1, 7))::bit(28)::integer % p_n $pick$;

  drop table if exists pg_temp.h_choice, pg_temp.h_bill, pg_temp.h_order, pg_temp.h_line, pg_temp.h_price;

  -- One row for each time a dish is in the draw.
  create temp table h_choice on commit drop as
    select row_number() over (partition by coalesce((d.value -> 'drink')::boolean, false) order by d.ordinality, n) - 1 as no,
           coalesce((d.value -> 'drink')::boolean, false) as drink, d.value as dish
      from jsonb_array_elements(c_dishes) with ordinality d
     cross join generate_series(1, (d.value ->> 'weight')::integer) n;

  create temp table h_bill on commit drop as
    select nextval(pg_get_serial_sequence('public.bills', 'id')) as id, x.*
      from (
        select k.key, d.day::date as day,
               ((d.day::date + make_time(c_hours[1 + pg_temp.pick(k.key || ' hour', cardinality(c_hours))],
                                         pg_temp.pick(k.key || ' minute', 60), 0)) at time zone 'Asia/Bangkok') as closed_at,
               make_interval(mins => 20 + pg_temp.pick(k.key || ' stay', 40)) as stay,
               pg_temp.pick(k.key || ' cancelled', 60) = 0 as cancelled,
               case when pg_temp.pick(k.key || ' method', 100) < 58 then 'transfer' else 'cash' end as method,
               pg_temp.pick(k.key || ' table', 1000) as table_pick
          from generate_series(v_first::timestamp, v_today::timestamp - interval '1 day', interval '1 day') d(day)
         cross join lateral generate_series(1,
                 20 + pg_temp.pick(d.day::date || ' bills', 9)
                 + case when extract(isodow from d.day) >= 6 then 7 else 0 end
                 + (extract(month from age(d.day, v_first::timestamp)))::integer) s(n)
         cross join lateral (select d.day::date || ' ' || s.n as key) k
         order by 3, 1) x;

  alter table h_bill add column table_id bigint, add column kind text;
  update h_bill b set table_id = t.id, kind = t.kind
    from (select t.id, t.kind, row_number() over (order by t.sort_order, t.id) - 1 as no, count(*) over () as n
            from public.tables t
           where t.is_active) t
   where t.no = b.table_pick % t.n;

  -- One round; one bill in five has a second.
  create temp table h_order on commit drop as
    select nextval(pg_get_serial_sequence('public.orders', 'id')) as id, x.*
      from (select b.id as bill_id, b.key || ' round ' || r as key, b.kind,
                   pg_temp.pick(b.key || r || ' by', 10) < 4 or b.kind = 'takeaway' as by_waiter,
                   b.closed_at - b.stay + make_interval(mins => case when r = 2 then 10 else 0 end) as created_at
              from h_bill b
             cross join generate_series(1, case when pg_temp.pick(b.key || ' rounds', 5) = 0 then 2 else 1 end) r
             order by b.id, r) x;

  create temp table h_line on commit drop as
    select nextval(pg_get_serial_sequence('public.order_items', 'id')) as id, x.*
      from (
        select o.id as order_id, o.kind, o.created_at, l.n,
               -- the first dish of a round is never cancelled
               l.n > 1 and pg_temp.pick(l.key || ' cancelled', 40) = 0 as cancelled,
               case when pg_temp.pick(l.key || ' quantity', 7) = 0 then 2 else 1 end as quantity,
               c.dish ->> 'item' as item,
               c.dish -> 'variants' ->> pg_temp.pick(l.key || ' variant', jsonb_array_length(c.dish -> 'variants')) as variant,
               array_remove(array[
                 c.dish -> 'one_of' ->> pg_temp.pick(l.key || ' one of', coalesce(jsonb_array_length(c.dish -> 'one_of'), 1)),
                 case when pg_temp.pick(l.key || ' with extra', 4) = 0
                      then c.dish -> 'extra' ->> pg_temp.pick(l.key || ' extra', coalesce(jsonb_array_length(c.dish -> 'extra'), 1)) end
               ], null) as options
          from h_order o
         cross join generate_series(1, 4) l0(n)
         cross join lateral (select l0.n, o.key || ' line ' || l0.n as key) l
         cross join lateral (select l.n = 4 as drink) w
          join h_choice c on c.drink = w.drink
                         and c.no = pg_temp.pick(l.key, (select count(*)::integer from h_choice z where z.drink = w.drink))
         where case when l.n = 4 then pg_temp.pick(l.key || ' drink', 100) < 55
                    else l.n <= 1 + pg_temp.pick(o.key || ' lines', 3) end
         order by o.id, l.n) x;

  -- Each different dish is priced once, by the app's own function.
  create temp table h_price on commit drop as
    select q.item, q.variant, q.options, q.quantity, i.id as item_id, v.id as variant_id, v.price as variant_price, g.list, g.names
      from (select distinct item, variant, options, quantity from h_line) q
      left join public.menu_items i on i.name = q.item
      left join public.menu_variants v on v.item_id = i.id and v.name = q.variant
     cross join lateral (
       select coalesce(jsonb_agg(jsonb_build_object('option_id', p.id, 'quantity', 1) order by p.id), '[]') as list,
              coalesce(jsonb_agg(jsonb_build_object('option_id', p.id, 'group_name', gr.name, 'name', p.name,
                                                    'price_delta', p.price_delta, 'quantity', 1) order by p.id), '[]') as names
         from public.menu_item_option_groups m
         join public.option_groups gr on gr.id = m.group_id and not gr.needs_confirm
         join public.options p on p.group_id = gr.id
        where m.item_id = i.id and p.name = any (q.options)) g;
  select count(*) into v_bad from h_price h
   where h.variant_id is null or jsonb_array_length(h.list) <> cardinality(h.options);
  if v_bad > 0 then
    raise exception 'demo_sample_not_found' using errcode = 'P0001', detail = (
      select concat_ws(' ', h.item, h.variant, h.options::text) from h_price h
       where h.variant_id is null or jsonb_array_length(h.list) <> cardinality(h.options) limit 1);
  end if;
  alter table h_price add column unit_price integer, add column line_total integer;
  update h_price h set (unit_price, line_total) =
    (select p.unit_price, p.line_total from public.price_line(h.item_id, h.variant_id, h.list, h.quantity) p);

  -- =========================================================================
  -- 3. Put it in. The guards (they want an open bill, and today) and the
  --    kitchen's signals are off.
  -- =========================================================================
  for v_trigger in
    select t.tgname, c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where c.relnamespace = 'public'::regnamespace and t.tgname = any (c_guards)
  loop
    execute format('alter table public.%I disable trigger %I', v_trigger.relname, v_trigger.tgname);
  end loop;

  insert into public.bills (id, table_id, status, opened_at, closed_at, customer_label) overriding system value
    select b.id, b.table_id, case when b.cancelled then 'cancelled' else 'paid' end,
           b.closed_at - b.stay, b.closed_at, case when b.kind = 'takeaway' then 'ลูกค้าตัวอย่าง' end
      from h_bill b order by b.id;

  insert into public.orders (id, bill_id, source, created_by, created_by_name, kitchen_status, created_at) overriding system value
    select o.id, o.bill_id, case when o.by_waiter then 'staff' else 'customer' end,
           case when o.by_waiter then v_waiter end, case when o.by_waiter then 'น้องต้นหอม' end, 'done', o.created_at
      from h_order o order by o.id;

  insert into public.order_items (id, order_id, menu_item_id, variant_id, item_name, variant_name, quantity, dining, status,
                                  cancel_reason, cancelled_by, cancelled_by_name, cancelled_at) overriding system value
    select l.id, l.order_id, h.item_id, h.variant_id, l.item, l.variant, l.quantity,
           case when l.kind = 'takeaway' then 'takeaway' else 'dine_in' end,
           case when l.cancelled then 'cancelled' else 'active' end,
           case when l.cancelled then 'ลูกค้าเปลี่ยนใจ' end, case when l.cancelled then v_waiter end,
           case when l.cancelled then 'น้องต้นหอม' end, case when l.cancelled then l.created_at + interval '3 minutes' end
      from h_line l join h_price h using (item, variant, options, quantity) order by l.id;

  insert into public.order_item_options (order_item_id, option_id, group_name, option_name, quantity)
    select l.id, (n.value ->> 'option_id')::bigint, n.value ->> 'group_name', n.value ->> 'name', 1
      from h_line l join h_price h using (item, variant, options, quantity)
     cross join jsonb_array_elements(h.names) n order by l.id;

  -- This one also remembers the cost of each dish (the trigger stays on).
  insert into public.order_item_prices (order_item_id, quantity, unit_price, line_total, price_detail)
    select l.id, l.quantity, h.unit_price, h.line_total,
           jsonb_build_object('variant', jsonb_build_object('name', l.variant, 'price', h.variant_price), 'options', h.names)
      from h_line l join h_price h using (item, variant, options, quantity) order by l.id;

  -- A new database knows nothing about the rows above yet, and bill_total,
  -- called for each bill below, would read whole tables (29 s, not 5).
  analyze public.bills, public.orders, public.order_items, public.order_item_prices;

  -- Cash: the next hundred-baht note above the total, as in reset.sql.
  insert into public.payments (bill_id, method, amount_due, cash_received, change_given, received_by, received_by_name, received_at)
    select b.id, b.method, t.total,
           case when b.method = 'cash' then (t.total / 100 + 1) * 100 end,
           case when b.method = 'cash' then public.cash_change(t.total, (t.total / 100 + 1) * 100) end,
           v_waiter, 'น้องต้นหอม', b.closed_at
      from h_bill b cross join lateral (select public.bill_total(b.id) as total offset 0) t
     where not b.cancelled order by b.id;

  insert into public.status_events (entity_type, entity_id, from_status, to_status, reason, actor_id, actor_name, created_at)
    select 'bill', b.id, null, 'open', null, null, null, b.closed_at - b.stay from h_bill b
    union all
    select 'bill', b.id, 'open', case when b.cancelled then 'cancelled' else 'paid' end,
           case when b.cancelled then 'ลูกค้ายกเลิก' end,
           case when b.cancelled then v_manager else v_waiter end,
           case when b.cancelled then 'ตี๋อ้วน' else 'น้องต้นหอม' end, b.closed_at from h_bill b
    order by 8, 2;

  for v_trigger in
    select t.tgname, c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where c.relnamespace = 'public'::regnamespace and t.tgname = any (c_guards)
  loop
    execute format('alter table public.%I enable trigger %I', v_trigger.relname, v_trigger.tgname);
  end loop;

  -- =========================================================================
  -- 4. The expenses, through the manager's own function. This month: none.
  -- =========================================================================
  perform set_config('request.jwt.claim.sub', v_manager::text, true);
  perform public.manager_set_expenses((v_first + make_interval(months => (e.ordinality - 1)::integer))::date,
            '{"rent": null, "wages": null, "utilities": null, "other": null}', e.value)
     from jsonb_array_elements(c_expenses) with ordinality e;
  perform set_config('request.jwt.claim.sub', '', true);

  -- =========================================================================
  -- 5. What the guards would have looked at.
  -- =========================================================================
  if exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
              where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'O') then
    raise exception 'demo_trigger_off' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.bills b left join public.payments y on y.bill_id = b.id and y.voided_at is null
              where (b.status = 'paid') <> (y.id is not null)
                 or (b.status = 'paid' and y.amount_due <> public.bill_total(b.id)))
     or exists (select 1 from h_order o where not exists (select 1 from public.order_items i where i.order_id = o.id)) then
    raise exception 'demo_history_wrong' using errcode = 'P0001';
  end if;
end
$history$;

select to_char(date_trunc('month', y.received_at at time zone 'Asia/Bangkok'), 'YYYY-MM') as "เดือน",
       count(*) as "บิล", sum(y.amount_due) as "ยอด"
  from public.payments y
 where y.voided_at is null
 group by 1
 order by 1;
