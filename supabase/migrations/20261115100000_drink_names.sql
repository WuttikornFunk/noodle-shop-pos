-- Drink names without "(แก้ว)", decided by the project owner on
-- 15 พ.ย. 2026 (SPEC 6.5):
--   น้ำลำไย (แก้ว) -> น้ำลำไย
--   ชาไทย (แก้ว)   -> ชาไทย
-- Price, variant, option groups and photo stay as they are (same rows,
-- only the name changes). น้ำเปล่าขวด is unchanged.
--
-- Rows are found by category เครื่องดื่ม + the old name, never by id. If
-- the category already has an item with the new name, that rename is
-- skipped, so unique (category_id, name) is never hit.
--
-- Bills keep their own copy of the dish name (T4.2): order rows written
-- before this keep the old name. No environment had orders when this was
-- written (local only).

update public.menu_items i
   set name = v.new_name
  from (values
    ('น้ำลำไย (แก้ว)', 'น้ำลำไย'),
    ('ชาไทย (แก้ว)',   'ชาไทย')
  ) as v(old_name, new_name)
  join public.menu_categories c on c.name = 'เครื่องดื่ม'
 where i.category_id = c.id
   and i.name = v.old_name
   and not exists (
     select 1 from public.menu_items x
      where x.category_id = c.id
        and x.name = v.new_name
   );
