-- Seed data for the LOCAL database only.
--
-- `supabase db reset` runs this file after applying all migrations
-- (configured by [db.seed] sql_paths in supabase/config.toml).
-- It is not run on the production database.
--
-- The menu is seeded by migrations (T2.x), not here.

-- T7.6: the shop's PromptPay recipient for local development and tests.
-- FAKE NUMBER ONLY (0000000000, see tests/unit/fake-numbers.test.ts). The
-- real number is set by hand on production, with SQL, and never
-- written in any file.
insert into public.shop_settings (promptpay_kind, promptpay_id)
values ('mobile', '0000000000');
