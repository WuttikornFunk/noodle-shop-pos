-- T9.2 B2: close the table / sequence grants the permission catalog test
-- (supabase/tests/database/35_permissions_catalog_test.sql) found open.
--
--   1. MAINTAIN (Postgres 17: VACUUM, ANALYZE, CLUSTER, REINDEX, LOCK TABLE)
--      stays with anon / authenticated on the public tables: the earlier
--      migrations revoked the other letters of the default ACL, not this one.
--      Only MAINTAIN is revoked here. SELECT / INSERT / UPDATE on tables and on
--      columns (20_column_privileges_test.sql) are not touched.
--   2. No function of ours needs anon / authenticated to use a sequence
--      directly (inserts run inside security definer functions owned by
--      postgres), so every privilege on the public sequences is revoked from
--      them. service_role keeps its grants.
--   3. Default privileges of postgres (the role our migrations run as) in
--      schema public: tables and sequences created from now on are no longer
--      opened to anon / authenticated by themselves. A migration that creates
--      a table or sequence has to grant what it needs, explicitly.
--
-- Not done, and not possible from a migration: the default privileges owned
-- by supabase_admin ("permission denied to change default privileges" for
-- postgres, which is not a member of that role). They only apply to objects
-- that supabase_admin itself creates (the dashboard SQL editor, platform
-- tooling), never to ours. Function privileges and data are not touched.

revoke maintain on all tables in schema public from anon, authenticated;

revoke all on all sequences in schema public from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated;
