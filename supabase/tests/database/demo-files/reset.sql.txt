-- DEMO PROJECT ONLY. Run by hand in the SQL editor of the demo project
-- (noodle-shop-test), as postgres, as often as wanted; best on the day of showing
-- it, because the CSV export is by day. Needs setup.sql first.
--
-- REMOVES EVERY SALE (bills, orders, payments, receipts, their logs), every
-- ingredient cost and every monthly expense, and puts in the made-up costs and
-- the sample bills below. Keeps the tables and their QR tokens, the accounts
-- and shop_settings. Prices and on/off switches go back to what they were when
-- setup.sql ran. history.sql, run afterwards, adds the months before.
--
-- The accounts must be exactly these three, switched on:
--   manager  ตี๋อ้วน
--   kitchen  ป้าหมี่
--   waiter   น้องต้นหอม
--
-- It checks all of this BEFORE it touches a row, and refuses with
--   demo_mark_missing        setup.sql was not run here: maybe a real project
--   demo_no_recipient        shop_settings has no row
--   demo_recipient_not_fake  the number is not one of the three fake ones
--   demo_unexpected_staff    an account that is not one of the three
--   demo_staff_missing       one of the three is not there or is switched off
--   demo_trigger_off         a trigger of the app is off already
--   demo_sample_not_found    a table, dish or option of the samples is gone
--
-- One DO block = one transaction: any error undoes all of it, the triggers too.
-- The samples go through the app's own functions, so every price and total is
-- the database's; no price is written here, only the made-up costs.
-- Tested by supabase/tests/database/37_demo_reset_test.sql.

do $reset$
declare
  -- The sales, their logs, and nothing else. Every table that refers to one of
  -- them is in the list, or truncate refuses.
  c_tables constant text[] := array[
    'bills', 'orders', 'order_items', 'order_item_options', 'order_item_prices', 'payments',
    'status_events', 'customer_order_requests', 'staff_order_requests', 'staff_takeaway_requests',
    'kitchen_board_signals', 'receipt_tokens', 'menu_changes',
    'order_item_costs', 'menu_costs', 'menu_cost_changes', 'monthly_expenses', 'monthly_expense_changes'];

  -- by: customer / waiter / takeaway (a new takeaway bill, with its label).
  -- cancel: the number of the line that is cancelled. pay: closes the bill.
  -- Table 1 is left free for a visitor.
  c_samples constant jsonb := $json$[
    {"table": "โต๊ะ 2", "by": "customer", "lines": [
      {"item": "ก๋วยเตี๋ยวไก่ตุ๋น", "variant": "ธรรมดา", "options": ["เส้นเล็ก", "ถั่วงอก"], "quantity": 1, "note": "ไม่เผ็ด"},
      {"item": "ชาไทย", "variant": "ราคาเดียว", "options": [], "quantity": 1}]},
    {"table": "โต๊ะ 3", "by": "waiter", "kitchen": "cooking", "cancel": 3, "reason": "ลูกค้าเปลี่ยนใจ", "lines": [
      {"item": "ก๋วยเตี๋ยวน่องไก่", "variant": "พิเศษ", "options": ["บะหมี่", "คะน้า"], "quantity": 2},
      {"item": "ข้าวไก่กระเทียม", "variant": "ราคาเดียว", "options": ["ไข่ดาว"], "quantity": 1},
      {"item": "น้ำลำไย", "variant": "ราคาเดียว", "options": [], "quantity": 1}]},
    {"table": "โต๊ะ 4", "by": "customer", "kitchen": "done", "lines": [
      {"item": "ก๋วยเตี๋ยวไก่ตุ๋นแห้ง", "variant": "พิเศษ", "options": ["เส้นใหญ่", "ถั่วงอก"], "quantity": 1},
      {"item": "เกาเหลาไก่ตุ๋น", "variant": "ธรรมดา", "options": [], "quantity": 1},
      {"item": "ข้าวเปล่า", "variant": "ราคาเดียว", "options": [], "quantity": 1}]},
    {"table": "โต๊ะ 4", "by": "waiter", "kitchen": "done", "lines": [
      {"item": "ชาไทย", "variant": "ราคาเดียว", "options": ["แยกน้ำแข็ง"], "quantity": 2}]},
    {"table": "โต๊ะ 5", "by": "customer", "kitchen": "done", "pay": "cash", "lines": [
      {"item": "ข้าวไก่ตุ๋น", "variant": "ธรรมดา", "options": ["ไข่ดาว"], "quantity": 1},
      {"item": "น้ำลำไย", "variant": "ราคาเดียว", "options": [], "quantity": 1}]},
    {"table": "โต๊ะ 5", "by": "waiter", "kitchen": "done", "pay": "transfer", "lines": [
      {"item": "ก๋วยเตี๋ยวไก่ฉีก", "variant": "ธรรมดา", "options": ["เส้นเล็ก"], "quantity": 2},
      {"item": "น้ำเปล่าขวด", "variant": "ราคาเดียว", "options": [], "quantity": 2}]},
    {"by": "takeaway", "label": "คุณหมูแดง", "lines": [
      {"item": "ข้าวไข่เจียวหมูสับ", "variant": "ราคาเดียว", "options": [], "quantity": 2, "dining": "takeaway"}]}
  ]$json$;

  -- What a piece costs the shop, in whole baht: made up. Two dishes are left
  -- out on purpose, to show "not entered yet": ต้มยำรวมมิตร and ยำวุ้นเส้น.
  c_costs constant jsonb := $json$[
    {"items": ["ก๋วยเตี๋ยวไก่ตุ๋น", "ก๋วยเตี๋ยวไก่ตุ๋นแห้ง"], "costs": {"ธรรมดา": 21, "พิเศษ": 27}},
    {"items": ["ก๋วยเตี๋ยวไก่ฉีก"], "costs": {"ธรรมดา": 18, "พิเศษ": 23}},
    {"items": ["ก๋วยเตี๋ยวน่องไก่"], "costs": {"ธรรมดา": 23, "พิเศษ": 30}},
    {"items": ["เกาเหลาไก่ตุ๋น"], "costs": {"ธรรมดา": 24, "พิเศษ": 30}},
    {"items": ["เกาเหลาไก่ฉีก"], "costs": {"ธรรมดา": 20, "พิเศษ": 25}},
    {"items": ["เกาเหลาน่องไก่"], "costs": {"ธรรมดา": 26, "พิเศษ": 33}},
    {"items": ["ข้าวไก่ตุ๋น"], "costs": {"ธรรมดา": 20, "พิเศษ": 28}},
    {"items": ["ข้าวเปล่า"], "costs": {"ราคาเดียว": 4}},
    {"items": ["น้ำลำไย"], "costs": {"ราคาเดียว": 7}},
    {"items": ["ชาไทย"], "costs": {"ราคาเดียว": 9}},
    {"items": ["น้ำเปล่าขวด"], "costs": {"ราคาเดียว": 5}},
    {"items": ["กะเพรา", "ผัดคะน้า", "ผัดผักบุ้ง", "ผัดผงกะหรี่", "ผัดพริกแกง", "ข้าวผัด", "ผัดมาม่า", "ผัดซีอิ๊ว",
               "สุกี้น้ำ", "สุกี้แห้ง", "ราดหน้า", "ต้มยำน้ำข้น", "ต้มยำน้ำใส", "ยำมาม่า"],
     "costs": {"หมูสับ": 23, "หมูชิ้น": 25, "ไก่": 21, "ตับ": 19, "หมูกรอบ": 33, "ทะเล": 36, "กุ้ง": 38, "หมึก": 35}},
    {"items": ["ข้าวหมูกระเทียม", "ข้าวไก่กระเทียม", "ข้าวไข่เจียวหมูสับ", "ข้าวต้มหมูสับ", "ต้มจืดหมูสับ"],
     "costs": {"ราคาเดียว": 22}}
  ]$json$;
  -- The options that cost the customer money.
  c_option_costs constant jsonb := '{"น่อง": 8, "ขา (ตีนไก่)": 5, "เลือด": 3, "ไก่ฉีก": 5, "ข้อ": 4,
    "ไก่ตุ๋นเพิ่ม": 14, "ไข่ดาว": 5, "ไข่เจียว": 6, "ไข่ต้ม": 5, "พิเศษ": 6}';

  v_manager uuid;
  v_kitchen uuid;
  v_waiter  uuid;
  v_costs   jsonb;           -- [{kind, id, cost}]
  v_ready   jsonb := '[]';   -- the samples with ids instead of names
  v_sample  jsonb;
  v_lines   jsonb;
  v_table   bigint;
  v_bad     integer;
  v_trigger record;
  v_bill    bigint;
  v_order   bigint;
  v_item    bigint;
  v_total   integer;
begin
  -- =========================================================================
  -- 1. Checks. Nothing is touched before the end of this part.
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

  -- The samples' names -> ids.
  for v_sample in select x.value from jsonb_array_elements(c_samples) with ordinality x order by x.ordinality
  loop
    v_table := null;
    if v_sample ->> 'by' <> 'takeaway' then
      select t.id into v_table from public.tables t
       where t.name = v_sample ->> 'table' and t.kind = 'dine_in' and t.is_active;
      if v_table is null then
        raise exception 'demo_sample_not_found' using errcode = 'P0001', detail = v_sample ->> 'table';
      end if;
    end if;

    select jsonb_agg(jsonb_build_object(
             'item_id', v.item_id, 'variant_id', v.id, 'options', o.list,
             'quantity', l.value -> 'quantity',
             'dining', coalesce(l.value ->> 'dining', 'dine_in'),
             'note', l.value ->> 'note') order by l.ordinality),
           count(*) filter (where v.id is null
                               or jsonb_array_length(o.list) <> jsonb_array_length(l.value -> 'options'))
      into v_lines, v_bad
      from jsonb_array_elements(v_sample -> 'lines') with ordinality l
      left join public.menu_items i on i.name = l.value ->> 'item'
      left join public.menu_variants v on v.item_id = i.id and v.name = l.value ->> 'variant'
      cross join lateral (
        select coalesce(jsonb_agg(jsonb_build_object('option_id', p.id, 'quantity', 1) order by p.id), '[]') as list
          from public.menu_item_option_groups g
          join public.options p on p.group_id = g.group_id
         where g.item_id = i.id and l.value -> 'options' ? p.name) o;
    if v_bad > 0 or jsonb_array_length(v_lines) <> jsonb_array_length(v_sample -> 'lines') then
      raise exception 'demo_sample_not_found' using errcode = 'P0001', detail = v_sample ->> 'lines';
    end if;

    v_ready := v_ready || jsonb_build_array(v_sample || jsonb_build_object('table_id', v_table, 'lines', v_lines));
  end loop;

  -- The costs' names -> ids.
  select jsonb_agg(jsonb_build_object('kind', 'variant', 'id', v.id, 'cost', c.value)),
         count(*) filter (where v.id is null)
    into v_costs, v_bad
    from jsonb_array_elements(c_costs) g
   cross join jsonb_array_elements_text(g.value -> 'items') n
   cross join jsonb_each(g.value -> 'costs') c
    left join public.menu_items i on i.name = n.value
    left join public.menu_variants v on v.item_id = i.id and v.name = c.key;
  if v_bad > 0 then
    raise exception 'demo_sample_not_found' using errcode = 'P0001', detail = 'c_costs';
  end if;
  select v_costs || jsonb_agg(jsonb_build_object('kind', 'option', 'id', o.id, 'cost', c.value)),
         count(*) filter (where o.id is null)
    into v_costs, v_bad
    from jsonb_each(c_option_costs) c
    left join public.options o on o.name = c.key and o.price_delta > 0;
  if v_bad > 0 then
    raise exception 'demo_sample_not_found' using errcode = 'P0001', detail = 'c_option_costs';
  end if;

  -- =========================================================================
  -- 2. Remove the sales. Only the triggers that refuse TRUNCATE are off, and
  --    only for this one statement.
  -- =========================================================================
  for v_trigger in
    select t.tgname, c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where c.relnamespace = 'public'::regnamespace and c.relname = any (c_tables)
       and not t.tgisinternal and t.tgtype::integer & 32 <> 0   -- 32 = on truncate
  loop
    execute format('alter table public.%I disable trigger %I', v_trigger.relname, v_trigger.tgname);
  end loop;

  -- The ids go on counting: a phone remembers the order ids it has seen, and
  -- would keep quiet about a new order that has an old id.
  execute 'truncate table '
    || (select string_agg(format('public.%I', x), ', ') from unnest(c_tables) x)
    || ' continue identity restrict';

  for v_trigger in
    select t.tgname, c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where c.relnamespace = 'public'::regnamespace and c.relname = any (c_tables)
       and not t.tgisinternal and t.tgenabled <> 'O'
  loop
    execute format('alter table public.%I enable trigger %I', v_trigger.relname, v_trigger.tgname);
  end loop;

  if exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
              where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'O') then
    raise exception 'demo_trigger_off' using errcode = 'P0001';
  end if;

  -- =========================================================================
  -- 3. The menu's prices and switches, as setup.sql copied them.
  -- =========================================================================
  update public.menu_items i set is_available = c.is_available
    from demo.menu_copy c
   where c.kind = 'item' and c.id = i.id and i.is_available <> c.is_available;
  update public.menu_variants v set price = c.price, is_available = c.is_available
    from demo.menu_copy c
   where c.kind = 'variant' and c.id = v.id and (v.price, v.is_available) <> (c.price, c.is_available);
  update public.options o set price_delta = c.price, is_available = c.is_available
    from demo.menu_copy c
   where c.kind = 'option' and c.id = o.id and (o.price_delta, o.is_available) <> (c.price, c.is_available);

  -- The costs, before the samples: an order remembers the cost of its day. The
  -- function asks who is logged in: the manager.
  perform set_config('request.jwt.claim.sub', v_manager::text, true);
  perform public.manager_set_cost(x.value ->> 'kind', (x.value ->> 'id')::bigint, null, (x.value ->> 'cost')::integer)
     from jsonb_array_elements(v_costs) x;
  perform set_config('request.jwt.claim.sub', '', true);

  -- =========================================================================
  -- 4. The samples, through the app's own functions.
  -- =========================================================================
  for v_sample in select x.value from jsonb_array_elements(v_ready) with ordinality x order by x.ordinality
  loop
    if v_sample ->> 'by' = 'takeaway' then
      -- This function asks who is logged in: the waiter, for this one call.
      perform set_config('request.jwt.claim.sub', v_waiter::text, true);
      perform public.waiter_open_takeaway(v_sample ->> 'label', v_sample -> 'lines', gen_random_uuid());
      perform set_config('request.jwt.claim.sub', '', true);
      continue;
    end if;

    select p.bill_id, p.order_id into v_bill, v_order
      from public.place_order((v_sample ->> 'table_id')::bigint, v_sample -> 'lines',
                              case when v_sample ->> 'by' = 'waiter' then v_waiter end) p;

    if v_sample ? 'cancel' then
      select i.id into v_item from public.order_items i
       where i.order_id = v_order order by i.id offset (v_sample ->> 'cancel')::integer - 1 limit 1;
      perform public.cancel_order_item(v_item, v_sample ->> 'reason', v_waiter);
    end if;

    if v_sample ? 'kitchen' then
      perform public.set_kitchen_status(v_order, 'cooking', v_kitchen);
      if v_sample ->> 'kitchen' = 'done' then
        perform public.set_kitchen_status(v_order, 'done', v_kitchen);
      end if;
    end if;

    if v_sample ? 'pay' then
      v_total := public.bill_total(v_bill);
      -- Cash: the next hundred-baht note above the total, so there is change.
      perform public.record_payment(v_bill, v_sample ->> 'pay',
        case when v_sample ->> 'pay' = 'cash' then (v_total / 100 + 1) * 100 end, v_waiter, v_total);
    end if;
  end loop;
end
$reset$;

select t.name as "โต๊ะ", b.status as "บิล", count(distinct o.id) as "ออเดอร์", public.bill_total(b.id) as "ยอด"
  from public.bills b
  join public.tables t on t.id = b.table_id
  join public.orders o on o.bill_id = b.id
 group by t.sort_order, t.name, b.id, b.status
 order by t.sort_order, b.id;
