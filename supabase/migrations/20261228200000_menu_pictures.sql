-- Pictures for 12 more dishes. Tested by
-- supabase/tests/database/39_menu_pictures_test.sql; that every file is in
-- public/menu/: tests/unit/menu-pictures.test.ts.
--
-- Same rules as 20261115090000_menu_images.sql: only the file name is stored,
-- a dish is found by category + its name today (never by id), and only a dish
-- that has no picture yet gets one, so a picture the shop has set is never
-- overwritten. A name is unique in its category, so a file goes to one dish.

update public.menu_items i
   set image_path = v.image_path
  from (values
    ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวไก่ฉีก',    'noodle-shred.webp'),
    ('ก๋วยเตี๋ยว',   'ก๋วยเตี๋ยวน่องไก่',   'noodle-drum.webp'),
    ('เกาเหลา',      'เกาเหลาไก่ตุ๋น',     'kaolao-tun.webp'),
    ('เกาเหลา',      'เกาเหลาไก่ฉีก',      'kaolao-shred.webp'),
    ('เกาเหลา',      'เกาเหลาน่องไก่',     'kaolao-drum.webp'),
    ('ข้าว',         'ข้าวเปล่า',          'rice-plain.webp'),
    ('เครื่องดื่ม',   'น้ำเปล่าขวด',        'water.webp'),
    ('อาหารตามสั่ง', 'ผัดคะน้า',           'kana.webp'),
    ('อาหารตามสั่ง', 'ผัดผักบุ้ง',          'pakboong.webp'),
    ('อาหารตามสั่ง', 'ข้าวผัด',            'fried-rice.webp'),
    ('อาหารตามสั่ง', 'ข้าวไข่เจียวหมูสับ',  'omelet-rice.webp'),
    ('อาหารตามสั่ง', 'ข้าวไก่กระเทียม',    'garlic-chicken.webp')
  ) as v(category, item, image_path)
  join public.menu_categories c on c.name = v.category
 where i.category_id = c.id
   and i.name = v.item
   and i.image_path is null;
