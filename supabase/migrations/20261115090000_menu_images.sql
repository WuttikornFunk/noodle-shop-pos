-- T5.2: dish photos for the customer menu page. Tested by
-- supabase/tests/database/12_menu_images_test.sql.
--
-- Photos are static files of the web app (public/menu/*.webp). The database
-- stores only the file name; the page shows /menu/{image_path}. null = no
-- photo (the page draws a plain placeholder).
--
-- The check keeps it a bare lower-case .webp file name, so a path
-- ('../x.webp'), an outside URL ('https://x/y.webp') or any other format can
-- never be stored, whoever writes the row (the manager screen comes later).
--
-- Access: unchanged. The column falls under the existing table-level
-- SELECT for anon / authenticated and the "public read confirmed" policy
-- (T2.1); writes stay revoked.
--
-- Data: set by item NAME (never by id), and only where image_path is still
-- null, so a later change by a manager is never overwritten.

alter table public.menu_items
  add column image_path text
  constraint menu_items_image_path_format check (image_path ~ '^[a-z0-9-]+\.webp$');

comment on column public.menu_items.image_path is
  'T5.2. File name of the dish photo in the web app''s public/menu/ (e.g. kaprao.webp), or null = no photo.';

update public.menu_items i
   set image_path = v.image_path
  from (values
    ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ตุ๋น',     'noodle-soup.webp'),
    ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ตุ๋นแห้ง',  'noodle-dry.webp'),
    ('ข้าว',         'ข้าวไก่ตุ๋น',          'rice-chicken.webp'),
    ('อาหารตามสั่ง', 'กะเพรา',              'kaprao.webp'),
    ('เครื่องดื่ม',   'น้ำลำไย (แก้ว)',       'longan.webp'),
    ('เครื่องดื่ม',   'ชาไทย (แก้ว)',         'thai-tea.webp')
  ) as v(category, item, image_path)
  join public.menu_categories c on c.name = v.category
 where i.category_id = c.id
   and i.name = v.item
   and i.image_path is null;
