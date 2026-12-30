-- Dish names (owner's decision 15 Nov 2026). Tested by
-- supabase/tests/database/14_menu_names_test.sql.
--
-- In the category อาหารตามสั่ง only:
--   คะน้า  -> ผัดคะน้า
--   ผักบุ้ง -> ผัดผักบุ้ง
-- Only the name changes: the row (id), its variants, prices and option
-- groups stay. Old bills keep their own copy of the name (order_items).
-- The vegetable OPTION คะน้า (options, groups ผักก๋วยเตี๋ยว and
-- ผักข้าวไก่ตุ๋น) is a different table and is not touched.
--
-- Found by category + old name. If the new name is already there in the
-- same category (unique (category_id, name)), nothing is done for it.

update public.menu_items as i
set name = r.new_name
from (values ('คะน้า', 'ผัดคะน้า'),
             ('ผักบุ้ง', 'ผัดผักบุ้ง')) as r(old_name, new_name),
     public.menu_categories as c
where c.id = i.category_id
  and c.name = 'อาหารตามสั่ง'
  and i.name = r.old_name
  and not exists (
    select 1
    from public.menu_items as x
    where x.category_id = i.category_id
      and x.name = r.new_name
  );
