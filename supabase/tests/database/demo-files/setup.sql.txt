-- DEMO PROJECT ONLY. Run ONCE, by hand, in the SQL editor of the demo project
-- (noodle-shop-test), as postgres. Look at the project's name on the screen first.
-- This is not a migration: it never reaches the real project by itself.
--
-- Before: the migrations are pushed, a FAKE PromptPay number is in
-- shop_settings, and nobody has ordered yet.
--
-- It marks this database as a demo, and keeps a copy of the menu's prices and
-- on/off switches, which reset.sql puts back. It changes no table of the app.
--
-- It refuses (and leaves nothing behind) when
--   demo_no_recipient        shop_settings has no row: a real project that was
--                            just created has neither a number nor a bill
--   demo_recipient_not_fake  the number is not one of the three fake ones
--   demo_bills_exist         there is a bill, of any status
--   demo_costs_exist         an ingredient cost or a monthly expense is entered
--   demo_already_set_up      it was run here before
--
-- One DO block = one transaction: all of it, or none.
-- Tested by supabase/tests/database/37_demo_reset_test.sql.

do $setup$
begin
  if not exists (select 1 from public.shop_settings) then
    raise exception 'demo_no_recipient' using errcode = 'P0001',
      hint = 'ยังไม่ได้ตั้งเลขพร้อมเพย์สมมติ ตรวจว่าเปิดถูกโปรเจกต์';
  end if;
  if exists (select 1 from public.shop_settings
              where promptpay_id not in ('0000000000', '1234567890123', '0123456789012')) then
    raise exception 'demo_recipient_not_fake' using errcode = 'P0001',
      hint = 'เลขพร้อมเพย์ไม่ใช่เลขสมมติ นี่อาจเป็นโปรเจกต์จริง หยุด';
  end if;
  if exists (select 1 from public.bills) then
    raise exception 'demo_bills_exist' using errcode = 'P0001',
      hint = 'มีบิลอยู่แล้ว นี่อาจเป็นโปรเจกต์จริง หยุด';
  end if;
  if exists (select 1 from public.menu_costs) or exists (select 1 from public.monthly_expenses) then
    raise exception 'demo_costs_exist' using errcode = 'P0001',
      hint = 'มีต้นทุนหรือค่าใช้จ่ายอยู่แล้ว นี่อาจเป็นโปรเจกต์จริง หยุด';
  end if;
  if to_regnamespace('demo') is not null then
    raise exception 'demo_already_set_up' using errcode = 'P0001',
      hint = 'เคยรันแล้ว ใช้ reset.sql ได้เลย';
  end if;

  create schema demo;

  create table demo.mark (
    only_one   boolean primary key default true check (only_one),
    created_at timestamptz not null default now()
  );
  insert into demo.mark default values;

  -- price is null for a dish: its variants have the prices.
  create table demo.menu_copy (
    kind         text not null check (kind in ('item', 'variant', 'option')),
    id           bigint not null,
    price        integer,
    is_available boolean not null,
    primary key (kind, id)
  );
  insert into demo.menu_copy (kind, id, price, is_available)
    select 'item', i.id, null, i.is_available from public.menu_items i
    union all
    select 'variant', v.id, v.price, v.is_available from public.menu_variants v
    union all
    select 'option', o.id, o.price_delta, o.is_available from public.options o;

  -- Nobody but the owner: not in the API, and no rights either.
  alter table demo.mark enable row level security;
  alter table demo.menu_copy enable row level security;
  revoke all on schema demo from public, anon, authenticated, service_role;
  revoke all on all tables in schema demo from public, anon, authenticated, service_role;
end
$setup$;

select 'ทำเครื่องหมายเดโมแล้ว รัน reset.sql ต่อได้' as result,
       (select count(*) from demo.menu_copy) as menu_rows_copied;
