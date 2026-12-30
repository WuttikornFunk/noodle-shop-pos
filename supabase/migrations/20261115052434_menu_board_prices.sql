-- Menu data corrected (SPEC 6), with the answers to the questions the
-- first menu left open. Checked by supabase/tests/database/03_menu_golden_test.sql
-- and 04_price_line_test.sql.
--
--   1. ตับ 50 -> 60 on every made-to-order dish that has it.
--      (พิเศษ +10 stays the existing group, so ตับ + พิเศษ = 70.)
--   2. ต้มยำรวมมิตร is sold as ทะเล 70 only: the ตับ variant is DELETED.
--   3. New group ไข่ต้ม (min 0, max 1, confirmed), option ไข่ต้ม +10,
--      max 1 piece, linked to every item of every category except
--      เครื่องดื่ม (ข้าวไก่ตุ๋น and ข้าวเปล่า included).
--   4. ข้าวต้มหมูสับ and สุกี้น้ำ take no ไข่ดาว / ไข่เจียว (only ไข่ต้ม):
--      their links to the needs_confirm group 'ไข่ (รอยืนยัน)' are removed,
--      then the group itself is DELETED (its two options go with it,
--      ON DELETE CASCADE). No other item used it.
--   Unchanged, confirmed correct: หมูสับ / หมูชิ้น / ไก่ 60, หมูกรอบ 70 on all
--   15 dishes, ทะเล / กุ้ง / หมึก 70, พิเศษ +10.
--
-- Why delete rather than is_available = false (agreed with the project
-- owner): these rows are gone from the menu for good, not sold out for a
-- day. A switched-off row is still shown to customers as "sold out" (T2.1),
-- which the menu does not have. Deleting is safe for bills: order rows
-- keep their own copy of names and prices, and their links to the menu are
-- ON DELETE SET NULL, which the copy guards allow (T3.9). When this was
-- written no environment had orders (local only; the cloud project has no
-- migrations yet).
--
-- Like the seed, this never overwrites a manager's later change:
--   * the price update only touches ตับ rows that still have the seed
--     price 50;
--   * inserts skip rows that already exist (on conflict do nothing /
--     where not exists).
-- Rows are found by name, never by id.

-- ---------------------------------------------------------------------------
-- 1. ตับ 60
-- ---------------------------------------------------------------------------
update public.menu_variants v
   set price = 60
  from public.menu_items i
  join public.menu_categories c on c.id = i.category_id
 where v.item_id = i.id
   and c.name = 'อาหารตามสั่ง'
   and v.name = 'ตับ'
   and v.price = 50;

-- ---------------------------------------------------------------------------
-- 2. ต้มยำรวมมิตร: no ตับ
-- ---------------------------------------------------------------------------
delete from public.menu_variants v
 using public.menu_items i, public.menu_categories c
 where v.item_id = i.id
   and c.id = i.category_id
   and c.name = 'อาหารตามสั่ง'
   and i.name = 'ต้มยำรวมมิตร'
   and v.name = 'ตับ';

-- ---------------------------------------------------------------------------
-- 4. Remove the unconfirmed egg group (links first: the link's FK to the
--    group is ON DELETE RESTRICT)
-- ---------------------------------------------------------------------------
delete from public.menu_item_option_groups l
 using public.option_groups g
 where l.group_id = g.id
   and g.name = 'ไข่ (รอยืนยัน)';

delete from public.option_groups g
 where g.name = 'ไข่ (รอยืนยัน)';

-- ---------------------------------------------------------------------------
-- 3. ไข่ต้ม +10, one per dish, on every non-drink item
-- ---------------------------------------------------------------------------
insert into public.option_groups (name, min_select, max_select, needs_confirm)
select 'ไข่ต้ม', 0, 1, false
where not exists (select 1 from public.option_groups g where g.name = 'ไข่ต้ม');

insert into public.options (group_id, name, price_delta, max_quantity, is_default, sort_order)
select g.id, 'ไข่ต้ม', 10, 1, false, 1
from public.option_groups g
where g.name = 'ไข่ต้ม'
on conflict (group_id, name) do nothing;

-- Shown after the item's existing groups.
insert into public.menu_item_option_groups (item_id, group_id, sort_order)
select i.id, g.id,
       coalesce((select max(l.sort_order) from public.menu_item_option_groups l
                 where l.item_id = i.id), 0) + 1
from public.menu_items i
join public.menu_categories c on c.id = i.category_id
join public.option_groups g on g.name = 'ไข่ต้ม'
where c.name <> 'เครื่องดื่ม'
on conflict (item_id, group_id) do nothing;
