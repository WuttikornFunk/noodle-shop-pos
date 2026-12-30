-- T9.2 part B2 (Q4 ก): the permission catalog, read from the REAL database and
-- compared with an allowlist written here. Run with: npm run test:db
--
-- What it guards: a new function, table, view or sequence that anon /
-- authenticated (or PUBLIC) can reach, and that nobody wrote down below, makes
-- this test fail. So does a grant that disappears (a stale allowlist row).
--   1. functions (every schema, extension members left out): who can EXECUTE
--   2. tables, views, materialized views (extension members left out): table privileges per role
--   3. sequences: USAGE / SELECT / UPDATE per role
--   4. columns that have a column-level grant but no table-level one
--   5. schemas: USAGE / CREATE per role
--   6. every public table has row level security on; every public view is
--      security_invoker
--   7. default privileges: a function, table or sequence created now (as
--      postgres, like our migrations) must not open to anon / authenticated /
--      PUBLIC by itself
--
-- Reading the allowlist:
--   * schema public = ours. Every row there is a decision of the project.
--   * every other schema (auth, extensions, graphql, graphql_public, realtime,
--     storage, supabase_functions, ...) = the Supabase platform's own grants,
--     recorded as found with the local stack of this repo's CLI version.
--     config.toml [api] schemas = ["public", "graphql_public"], so only those
--     two are reachable through the HTTP API; the rest is reachable only by a
--     direct database login. A Supabase upgrade may change these rows: the
--     test then asks for a human look, which is the point.
--   * the daily partitions of realtime.messages are the one exception to
--     "every table is named here". Supabase Realtime makes them by itself,
--     named after the day the stack runs (realtime.messages_YYYY_MM_DD), so a
--     name written down goes stale the next day. 2b leaves out a table only if
--     it is BOTH a real partition of realtime.messages (pg_inherits) AND in
--     schema realtime with a name of that form; anything else that is new in
--     schema realtime still fails 2b. The partitions left out are not
--     unchecked: 2e requires each of them to be closed to PUBLIC, anon,
--     authenticated and service_role, which is what NULL said when they were
--     listed one by one.
--   * roles: anon, authenticated, service_role, and the pseudo role "public"
--     (PUBLIC). service_role bypasses row level security by design.
--   * letters, tables: r select, a insert, w update, d delete, D truncate,
--     x references, t trigger, m maintain (Postgres 17: VACUUM, ANALYZE,
--     CLUSTER, REINDEX, LOCK TABLE). Sequences: u usage, r select, w update.
--     Schemas: U usage, C create.
--
-- Written as a test, not as a fix: where this file is red, the database has a
-- grant the project never decided on. Nothing here changes a privilege. (The
-- first run found MAINTAIN, sequence and default-privilege grants; they are
-- closed by migration 20261220100000_close_table_sequence_grants.sql.)
--
-- After a Supabase CLI upgrade, if only the PLATFORM checks (1b, 2b, 5) go red:
--   1. read the "object / actual / expected / why" rows in the output; they
--      name every platform function, table or schema that changed
--   2. a platform object that is new or changed in schema auth, storage,
--      realtime, extensions, graphql, graphql_public or supabase_functions is
--      the platform's own: check the CLI release notes, then copy the new
--      "actual" value into the allowlist below
--   3. never copy a row of schema public this way: public is ours, and a red
--      public check (1a, 2a, 3, 6) is a real grant to explain first
--   4. config.toml [api] schemas decides what the HTTP API exposes; if it ever
--      lists a platform schema other than graphql_public, treat 1b / 2b rows
--      of that schema as public too
begin;
select plan(15);

-- ---------------------------------------------------------------------------
-- The state as it is now (read as postgres, same shape as the allowlist)
-- ---------------------------------------------------------------------------
create temp view a_fn as
select * from (
select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as k,
  concat_ws(',',
    case when exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      where a.grantee = 0 and a.privilege_type = 'EXECUTE') then 'public' end,
    case when has_function_privilege('anon', p.oid, 'execute') then 'anon' end,
    case when has_function_privilege('authenticated', p.oid, 'execute') then 'authenticated' end,
    case when has_function_privilege('service_role', p.oid, 'execute') then 'service_role' end) as v
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname !~ '^pg_'
  and p.prokind in ('f', 'p')
  and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) f
where v <> '';

create temp view a_rel as
with l(p, c, ord) as (values ('SELECT', 'r', 1), ('INSERT', 'a', 2), ('UPDATE', 'w', 3), ('DELETE', 'd', 4),
                             ('TRUNCATE', 'D', 5), ('REFERENCES', 'x', 6), ('TRIGGER', 't', 7), ('MAINTAIN', 'm', 8))
select n.nspname || '.' || c.relname as k,
  (select string_agg(r || '=' || x, ';' order by r)
   from (select r, (select string_agg(l.c, '' order by l.ord) from l where has_table_privilege(r, c.oid, l.p)) as x
         from unnest(array['anon', 'authenticated', 'service_role']) r) q
   where x is not null) as v
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname !~ '^pg_'
  and c.relkind in ('r', 'v', 'm', 'p', 'f')
  and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e');

-- The daily partitions of realtime.messages (see "Reading the allowlist").
create temp view a_rt_day as
select c.oid, c.relacl, n.nspname || '.' || c.relname as k
from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_namespace n on n.oid = c.relnamespace
where i.inhparent = to_regclass('realtime.messages') and c.relispartition
  and n.nspname = 'realtime' and c.relname ~ '^messages_[0-9]{4}_[0-9]{2}_[0-9]{2}$';

create temp view a_seq as
with l(p, c, ord) as (values ('USAGE', 'u', 1), ('SELECT', 'r', 2), ('UPDATE', 'w', 3))
select n.nspname || '.' || c.relname as k,
  (select string_agg(r || '=' || x, ';' order by r)
   from (select r, (select string_agg(l.c, '' order by l.ord) from l where has_sequence_privilege(r, c.oid, l.p)) as x
         from unnest(array['anon', 'authenticated', 'service_role']) r) q
   where x is not null) as v
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'S' and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname !~ '^pg_';

create temp view a_sch as
select n.nspname as k,
  (select string_agg(r || '=' || x, ';' order by r)
   from (select r, concat_ws('', case when has_schema_privilege(r, n.oid, 'USAGE') then 'U' end,
                                 case when has_schema_privilege(r, n.oid, 'CREATE') then 'C' end) as x
         from unnest(array['public', 'anon', 'authenticated', 'service_role']) r) q
   where x <> '') as v
from pg_namespace n where n.nspname !~ '^pg_' and n.nspname <> 'information_schema';

create temp view a_col as
select rel || '|' || r as k, cols as v from (
  select n.nspname || '.' || c.relname as rel, r, string_agg(a.attname, ',' order by a.attnum) as cols
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid, unnest(array['anon', 'authenticated']) r
  where c.relkind in ('r', 'v', 'm', 'p', 'f') and a.attnum > 0 and not a.attisdropped
    and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
    and (has_column_privilege(r, c.oid, a.attnum, 'SELECT') and not has_table_privilege(r, c.oid, 'SELECT')
      or has_column_privilege(r, c.oid, a.attnum, 'INSERT') and not has_table_privilege(r, c.oid, 'INSERT')
      or has_column_privilege(r, c.oid, a.attnum, 'UPDATE') and not has_table_privilege(r, c.oid, 'UPDATE'))
  group by 1, 2) q;

-- ---------------------------------------------------------------------------
-- The allowlist
-- ---------------------------------------------------------------------------

-- 1. functions: who can execute. Project functions (public.*) are NOT open to
--    PUBLIC; the customer functions (token, no login) are open to anon.
create temp table e_fn on commit drop as
select * from (values
  ('auth.email()', 'public,anon,authenticated,service_role'),
  ('auth.jwt()', 'public,anon,authenticated,service_role'),
  ('auth.role()', 'public,anon,authenticated,service_role'),
  ('auth.uid()', 'public,anon,authenticated,service_role'),
  ('extensions.grant_pg_cron_access()', 'public,anon,authenticated,service_role'),
  ('extensions.grant_pg_graphql_access()', 'public,anon,authenticated,service_role'),
  ('extensions.grant_pg_net_access()', 'public,anon,authenticated,service_role'),
  ('extensions.pgrst_ddl_watch()', 'public,anon,authenticated,service_role'),
  ('extensions.pgrst_drop_watch()', 'public,anon,authenticated,service_role'),
  ('extensions.set_graphql_placeholder()', 'public,anon,authenticated,service_role'),
  ('graphql_public.graphql("operationName" text, query text, variables jsonb, extensions jsonb)', 'public,anon,authenticated,service_role'),
  ('public.bill_total(p_bill_id bigint)', 'service_role'),
  ('public.bills_guard()', 'service_role'),
  ('public.bills_reject_delete()', 'service_role'),
  ('public.cancel_bill(p_bill_id bigint, p_reason text, p_staff_user_id uuid)', 'service_role'),
  ('public.cancel_order(p_order_id bigint, p_reason text, p_staff_user_id uuid)', 'service_role'),
  ('public.cancel_order_item(p_order_item_id bigint, p_reason text, p_staff_user_id uuid)', 'service_role'),
  ('public.customer_get_bill(p_token text)', 'anon,authenticated'),
  ('public.customer_get_receipt(p_token text)', 'anon,authenticated'),
  ('public.customer_order_limits()', 'service_role'),
  ('public.customer_place_order(p_token text, p_lines jsonb, p_request_id uuid)', 'anon,authenticated'),
  ('public.kitchen_get_board()', 'authenticated'),
  ('public.kitchen_get_done()', 'authenticated'),
  ('public.kitchen_set_status(p_order_id bigint, p_from text, p_to text)', 'authenticated'),
  ('public.kitchen_signal_order_items()', 'service_role'),
  ('public.kitchen_signal_orders()', 'service_role'),
  ('public.manager_cancel_bill(p_bill_id bigint, p_reason text)', 'authenticated,service_role'),
  ('public.manager_export_day(p_day date)', 'authenticated'),
  ('public.manager_get_costs()', 'authenticated'),
  ('public.manager_get_menu()', 'authenticated'),
  ('public.manager_get_table_tokens()', 'authenticated,service_role'),
  ('public.manager_report_day(p_day date)', 'authenticated'),
  ('public.manager_report_month(p_month date)', 'authenticated'),
  ('public.manager_report_year(p_year integer)', 'authenticated'),
  ('public.manager_rotate_table_token(p_table_id bigint)', 'authenticated,service_role'),
  ('public.manager_set_available(p_kind text, p_id bigint, p_expected boolean, p_available boolean)', 'authenticated'),
  ('public.manager_set_cost(p_kind text, p_id bigint, p_expected_cost integer, p_cost integer)', 'authenticated'),
  ('public.manager_set_expenses(p_month date, p_expected jsonb, p_amounts jsonb)', 'authenticated'),
  ('public.manager_set_price(p_kind text, p_id bigint, p_expected_price integer, p_price integer)', 'authenticated'),
  ('public.manager_void_payment(p_payment_id bigint, p_reason text)', 'authenticated,service_role'),
  ('public.my_role()', 'authenticated,service_role'),
  ('public.new_table_token()', 'service_role'),
  ('public.order_item_options_guard()', 'service_role'),
  ('public.order_item_prices_guard()', 'service_role'),
  ('public.order_items_guard()', 'service_role'),
  ('public.order_line_check(p_line jsonb)', 'anon,authenticated,service_role'),
  ('public.orders_guard()', 'service_role'),
  ('public.payments_fill_voided_by_name()', 'service_role'),
  ('public.payments_guard()', 'service_role'),
  ('public.place_order(p_table_id bigint, p_lines jsonb, p_staff_user_id uuid)', 'service_role'),
  ('public.price_cart(p_lines jsonb)', 'anon,authenticated,service_role'),
  ('public.price_line(p_item_id bigint, p_variant_id bigint, p_options jsonb, p_quantity integer)', 'anon,authenticated,service_role'),
  ('public.record_payment(p_bill_id bigint, p_method text, p_cash_received integer, p_staff_user_id uuid, p_expected_total integer)', 'service_role'),
  ('public.reject_change()', 'service_role'),
  ('public.resolve_table_token(p_token text)', 'anon,authenticated,service_role'),
  ('public.set_kitchen_status(p_order_id bigint, p_to text, p_staff_user_id uuid)', 'service_role'),
  ('public.staff_bill_total(p_bill_id bigint)', 'authenticated,service_role'),
  ('public.staff_cancel_order(p_order_id bigint, p_reason text)', 'authenticated,service_role'),
  ('public.staff_cancel_order_item(p_order_item_id bigint, p_reason text)', 'authenticated,service_role'),
  ('public.staff_has_role(p_user_id uuid, p_roles text[])', 'service_role'),
  ('public.staff_place_order(p_table_id bigint, p_lines jsonb)', 'authenticated,service_role'),
  ('public.staff_record_payment(p_bill_id bigint, p_method text, p_cash_received integer, p_expected_total integer)', 'authenticated,service_role'),
  ('public.staff_set_kitchen_status(p_order_id bigint, p_to text)', 'service_role'),
  ('public.table_tokens_on_table_insert()', 'service_role'),
  ('public.void_payment(p_payment_id bigint, p_reason text, p_staff_user_id uuid)', 'service_role'),
  ('public.waiter_confirm_transfer(p_bill_id bigint, p_expected_total integer)', 'authenticated'),
  ('public.waiter_get_bill(p_bill_id bigint)', 'authenticated'),
  ('public.waiter_get_new_orders()', 'authenticated'),
  ('public.waiter_get_receipt_link(p_bill_id bigint)', 'authenticated'),
  ('public.waiter_get_table(p_table_id bigint)', 'authenticated'),
  ('public.waiter_get_tables()', 'authenticated'),
  ('public.waiter_open_takeaway(p_customer_label text, p_lines jsonb, p_request_id uuid)', 'authenticated'),
  ('public.waiter_place_order(p_table_id bigint, p_lines jsonb, p_request_id uuid)', 'authenticated'),
  ('public.waiter_preview_cash(p_bill_id bigint, p_cash_received integer)', 'authenticated'),
  ('public.waiter_preview_transfer(p_bill_id bigint)', 'authenticated'),
  ('realtime.apply_rls(wal jsonb, max_record_bytes integer)', 'public,anon,authenticated,service_role'),
  ('realtime.authorize(role_name text, topic_name text, claims text, sub text, headers text, read_extensions text[], write_extensions text[], OUT read_allowed boolean[], OUT write_allowed boolean[])', 'public,anon,authenticated,service_role'),
  ('realtime.broadcast_changes(topic_name text, event_name text, operation text, table_name text, table_schema text, new record, old record, level text)', 'public,anon,authenticated,service_role'),
  ('realtime.build_prepared_statement_sql(prepared_statement_name text, entity regclass, columns realtime.wal_column[])', 'public,anon,authenticated,service_role'),
  ('realtime.cast(val text, type_ regtype)', 'public,anon,authenticated,service_role'),
  ('realtime.check_equality_op(op realtime.equality_op, type_ regtype, val_1 text, val_2 text)', 'public,anon,authenticated,service_role'),
  ('realtime.check_equality_op(op realtime.equality_op, type_ regtype, val_1 text, val_2 text, negate boolean)', 'public,anon,authenticated,service_role'),
  ('realtime.filters_hash(filters realtime.user_defined_filter[])', 'public,anon,authenticated,service_role'),
  ('realtime.is_visible_through_filters(columns realtime.wal_column[], filters realtime.user_defined_filter[])', 'public,anon,authenticated,service_role'),
  ('realtime.list_changes(publication name, slot_name name, max_changes integer, max_record_bytes integer)', 'public,anon,authenticated,service_role'),
  ('realtime.list_changes_sync(publication name, slot_name name, max_changes integer, max_record_bytes integer)', 'public,anon,authenticated,service_role'),
  ('realtime.quote_wal2json(entity regclass)', 'public,anon,authenticated,service_role'),
  ('realtime.send(payload jsonb, event text, topic text, private boolean)', 'public,anon,authenticated,service_role'),
  ('realtime.send_binary(payload bytea, event text, topic text, private boolean)', 'public,anon,authenticated,service_role'),
  ('realtime.settled_changes(slot_name name, max_changes integer, VARIADIC opts text[])', 'public,anon,authenticated,service_role'),
  ('realtime.subscription_check_filters()', 'public,anon,authenticated,service_role'),
  ('realtime.to_regrole(role_name text)', 'public,anon,authenticated,service_role'),
  ('realtime.topic()', 'public,anon,authenticated,service_role'),
  ('realtime.wal2json_escape_identifier(name text)', 'public,anon,authenticated,service_role'),
  ('storage.allow_any_operation(expected_operations text[])', 'public,anon,authenticated,service_role'),
  ('storage.allow_only_operation(expected_operation text)', 'public,anon,authenticated,service_role'),
  ('storage.can_insert_object(bucketid text, name text, owner uuid, metadata jsonb)', 'public,anon,authenticated,service_role'),
  ('storage.delete_lifecycle_objects(object_ids uuid[])', 'service_role'),
  ('storage.enforce_bucket_lifecycle_service_role()', 'public,anon,authenticated,service_role'),
  ('storage.enforce_bucket_name_length()', 'public,anon,authenticated,service_role'),
  ('storage.enforce_versioning_status_transition()', 'public,anon,authenticated,service_role'),
  ('storage.extension(name text)', 'public,anon,authenticated,service_role'),
  ('storage.filename(name text)', 'public,anon,authenticated,service_role'),
  ('storage.foldername(name text)', 'public,anon,authenticated,service_role'),
  ('storage.get_common_prefix(p_key text, p_prefix text, p_delimiter text)', 'public,anon,authenticated,service_role'),
  ('storage.get_size_by_bucket(noncurrent_versions text, delete_markers text)', 'public,anon,authenticated,service_role'),
  ('storage.list_multipart_uploads_with_delimiter(bucket_id text, prefix_param text, delimiter_param text, max_keys integer, next_key_token text, next_upload_token text, raw_prefix_param text)', 'public,anon,authenticated,service_role'),
  ('storage.list_objects_with_delimiter(_bucket_id text, prefix_param text, delimiter_param text, max_keys integer, start_after text, next_token text, sort_order text, noncurrent_versions text, delete_markers text, next_token_archived_at timestamp with time zone, next_token_version text)', 'public,anon,authenticated,service_role'),
  ('storage.operation()', 'public,anon,authenticated,service_role'),
  ('storage.protect_bucket_control_columns()', 'public,anon,authenticated,service_role'),
  ('storage.protect_delete()', 'public,anon,authenticated,service_role'),
  ('storage.reconcile_lifecycle_state(target_bucket_id text, policy_changed boolean)', 'service_role'),
  ('storage.search(prefix text, bucketname text, limits integer, levels integer, offsets integer, search text, sortcolumn text, sortorder text, noncurrent_versions text, delete_markers text)', 'public,anon,authenticated,service_role'),
  ('storage.search_by_timestamp(p_prefix text, p_bucket_id text, p_limit integer, p_level integer, p_start_after text, p_sort_order text, p_sort_column text, p_sort_column_after text, noncurrent_versions text, delete_markers text, p_start_after_version text)', 'public,anon,authenticated,service_role'),
  ('storage.search_v2(prefix text, bucket_name text, limits integer, levels integer, start_after text, sort_order text, sort_column text, sort_column_after text, noncurrent_versions text, delete_markers text, start_after_archived_at timestamp with time zone, start_after_version text, start_after_is_continuation boolean)', 'public,anon,authenticated,service_role'),
  ('storage.update_updated_at_column()', 'public,anon,authenticated,service_role'),
  ('supabase_functions.http_request()', 'anon,authenticated,service_role')
) as t(k, v);

-- 2. tables and views. In public: anon reads only the menu; authenticated
--    reads what a row policy lets it read; everything else goes through the
--    functions above. Nobody but service_role has write privileges. anon and
--    authenticated never hold MAINTAIN (m).
create temp table e_rel on commit drop as
select * from (values
  ('_realtime.extensions', NULL),
  ('_realtime.feature_flags', NULL),
  ('_realtime.schema_migrations', NULL),
  ('_realtime.tenants', NULL),
  ('auth.audit_log_entries', NULL),
  ('auth.custom_oauth_providers', NULL),
  ('auth.flow_state', NULL),
  ('auth.identities', NULL),
  ('auth.instances', NULL),
  ('auth.mfa_amr_claims', NULL),
  ('auth.mfa_challenges', NULL),
  ('auth.mfa_factors', NULL),
  ('auth.mfa_recovery_code_sets', NULL),
  ('auth.mfa_recovery_codes', NULL),
  ('auth.oauth_authorizations', NULL),
  ('auth.oauth_client_states', NULL),
  ('auth.oauth_clients', NULL),
  ('auth.oauth_consents', NULL),
  ('auth.one_time_tokens', NULL),
  ('auth.refresh_tokens', NULL),
  ('auth.saml_providers', NULL),
  ('auth.saml_relay_states', NULL),
  ('auth.schema_migrations', NULL),
  ('auth.scim_tokens', NULL),
  ('auth.scim_users', NULL),
  ('auth.sessions', NULL),
  ('auth.sso_domains', NULL),
  ('auth.sso_providers', NULL),
  ('auth.users', NULL),
  ('auth.webauthn_challenges', NULL),
  ('auth.webauthn_credentials', NULL),
  ('public.bills', 'service_role=rawdDxtm'),
  ('public.customer_order_requests', 'service_role=rawdDxtm'),
  ('public.kitchen_board_signals', 'authenticated=r;service_role=rawdDxtm'),
  ('public.menu_categories', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('public.menu_changes', NULL),
  ('public.menu_cost_changes', NULL),
  ('public.menu_costs', NULL),
  ('public.menu_item_option_groups', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('public.menu_items', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('public.menu_variants', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('public.monthly_expense_changes', NULL),
  ('public.monthly_expenses', NULL),
  ('public.option_groups', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('public.options', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('public.order_item_costs', NULL),
  ('public.order_item_options', 'authenticated=r;service_role=rawdDxtm'),
  ('public.order_item_prices', 'authenticated=r;service_role=rawdDxtm'),
  ('public.order_items', 'service_role=rawdDxtm'),
  ('public.orders', 'service_role=rawdDxtm'),
  ('public.payments', 'service_role=rawdDxtm'),
  ('public.receipt_tokens', NULL),
  ('public.shop_settings', NULL),
  ('public.staff', 'authenticated=r;service_role=rawdDxtm'),
  ('public.staff_order_requests', 'service_role=rawdDxtm'),
  ('public.staff_takeaway_requests', 'service_role=rawdDxtm'),
  ('public.status_events', 'service_role=rawdDxtm'),
  ('public.table_tokens', 'service_role=rawdDxtm'),
  ('public.tables', 'authenticated=r;service_role=rawdDxtm'),
  ('realtime.messages', 'anon=raw;authenticated=raw;service_role=raw'),
  ('realtime.schema_migrations', NULL),
  ('realtime.subscription', 'anon=r;authenticated=r;service_role=r'),
  ('storage.bucket_lifecycle_states', 'service_role=rawdDxtm'),
  ('storage.buckets', 'anon=rawd;authenticated=rawd;service_role=rawdDxtm'),
  ('storage.buckets_analytics', 'anon=rawd;authenticated=rawd;service_role=rawdDxtm'),
  ('storage.buckets_vectors', 'anon=r;authenticated=r;service_role=r'),
  ('storage.iceberg_namespaces', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('storage.iceberg_tables', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('storage.lifecycle_abandoned_artifacts', 'service_role=rawdDxtm'),
  ('storage.migrations', NULL),
  ('storage.objects', 'anon=rawd;authenticated=rawd;service_role=rawdDxtm'),
  ('storage.s3_multipart_uploads', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('storage.s3_multipart_uploads_parts', 'anon=r;authenticated=r;service_role=rawdDxtm'),
  ('storage.vector_indexes', 'anon=r;authenticated=r;service_role=r'),
  ('supabase_functions.hooks', 'anon=rawdDxtm;authenticated=rawdDxtm;service_role=rawdDxtm'),
  ('supabase_functions.migrations', 'anon=rawdDxtm;authenticated=rawdDxtm;service_role=rawdDxtm'),
  ('supabase_migrations.schema_migrations', NULL),
  ('supabase_migrations.seed_files', NULL)
) as t(k, v);

-- 3. sequences: no function of ours needs anon / authenticated to touch a
--    sequence directly (inserts happen inside security definer functions).
create temp table e_seq on commit drop as
select * from (values
  ('auth.refresh_tokens_id_seq', NULL),
  ('public.bills_id_seq', 'service_role=urw'),
  ('public.kitchen_board_signals_id_seq', 'service_role=urw'),
  ('public.menu_categories_id_seq', 'service_role=urw'),
  ('public.menu_changes_id_seq', 'service_role=urw'),
  ('public.menu_cost_changes_id_seq', NULL),
  ('public.menu_items_id_seq', 'service_role=urw'),
  ('public.menu_variants_id_seq', 'service_role=urw'),
  ('public.monthly_expense_changes_id_seq', NULL),
  ('public.option_groups_id_seq', 'service_role=urw'),
  ('public.options_id_seq', 'service_role=urw'),
  ('public.order_item_options_id_seq', 'service_role=urw'),
  ('public.order_items_id_seq', 'service_role=urw'),
  ('public.orders_id_seq', 'service_role=urw'),
  ('public.payments_id_seq', 'service_role=urw'),
  ('public.status_events_id_seq', 'service_role=urw'),
  ('public.tables_id_seq', 'service_role=urw'),
  ('realtime.subscription_id_seq', 'anon=u;authenticated=u;service_role=u'),
  ('supabase_functions.hooks_id_seq', 'anon=urw;authenticated=urw;service_role=urw')
) as t(k, v);

-- 4. column-level grants (authenticated reads only these columns of three
--    tables; row policies still apply)
create temp table e_col on commit drop as
select rel || '|' || r as k, cols as v from (values
  ('public.bills', 'authenticated', 'id,table_id,status,opened_at,closed_at'),
  ('public.order_items', 'authenticated', 'id,order_id,menu_item_id,variant_id,item_name,variant_name,quantity,dining,note,status,cancelled_at,cancelled_after_cooking'),
  ('public.orders', 'authenticated', 'id,bill_id,source,kitchen_status,created_at')
) as t(rel, r, cols);

-- 5. schemas: nobody but the owners can CREATE anywhere
create temp table e_sch on commit drop as
select * from (values
  ('_realtime', NULL),
  ('auth', 'anon=U;authenticated=U;service_role=U'),
  ('extensions', 'anon=U;authenticated=U;service_role=U'),
  ('graphql', 'anon=U;authenticated=U;service_role=U'),
  ('graphql_public', 'anon=U;authenticated=U;service_role=U'),
  ('pgbouncer', NULL),
  ('public', 'anon=U;authenticated=U;public=U;service_role=U'),
  ('realtime', 'anon=U;authenticated=U;service_role=U'),
  ('storage', 'anon=U;authenticated=U;service_role=U'),
  ('supabase_functions', 'anon=U;authenticated=U;service_role=U'),
  ('supabase_migrations', NULL),
  ('vault', 'service_role=U')
) as t(k, v);

-- A difference in either direction: an object or grant that is new, one that
-- is gone, or one that changed. Rows are (object, actual, expected).
create function pg_temp.diff(p_actual regclass, p_expected regclass, p_where text) returns text
language plpgsql as $$
declare v_sql text;
begin
  v_sql := format($f$
    select coalesce(a.k, e.k) as object, a.v as actual, e.v as expected,
           case when a.k is null then 'in the allowlist but not in the database'
                when e.k is null then 'in the database but not in the allowlist'
                else 'differs' end as why
    from %s a full join %s e on a.k = e.k
    where (a.k is null or e.k is null or a.v is distinct from e.v) and (%s)
    order by 1$f$, p_actual, p_expected, p_where);
  return v_sql;
end $$;

-- ---------------------------------------------------------------------------
-- 1. functions
-- ---------------------------------------------------------------------------
select is_empty(pg_temp.diff('a_fn', 'e_fn', $$coalesce(a.k, e.k) like 'public.%'$$),
  '1a functions in schema public: the grants equal the allowlist (a new open function fails here)');
select is_empty(pg_temp.diff('a_fn', 'e_fn', $$coalesce(a.k, e.k) not like 'public.%'$$),
  '1b functions in the platform schemas: the grants equal the allowlist');
select is_empty($$select k as object, v as actual from a_fn where k like 'public.%' and v like '%public%'$$,
  '1c no function in schema public is executable by PUBLIC');

-- ---------------------------------------------------------------------------
-- 2. tables and views
-- ---------------------------------------------------------------------------
select is_empty(pg_temp.diff('a_rel', 'e_rel', $$coalesce(a.k, e.k) like 'public.%'$$),
  '2a tables and views in schema public: privileges equal the allowlist');
select is_empty(pg_temp.diff('a_rel', 'e_rel', $$coalesce(a.k, e.k) not like 'public.%'
    and not exists (select 1 from a_rt_day d where d.k = a.k)$$),
  '2b tables and views in the platform schemas: privileges equal the allowlist (daily partitions of realtime.messages: 2e)');
select is_empty(
  $$select c.relname as object from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity$$,
  '2c every table in schema public has row level security enabled');
select is_empty(
  $$select c.relname as object from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
      and not coalesce('security_invoker=true' = any (c.reloptions), false)$$,
  '2d every view in schema public is security_invoker');
-- Table and column privileges. The three roles are checked by what they can
-- really do; PUBLIC is not a role, so it is read from the grants themselves.
select is_empty(
  $$select d.k as object, r as open_to from a_rt_day d, unnest(array['anon', 'authenticated', 'service_role']) r
    where exists (select 1 from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) p
                  where has_table_privilege(r, d.oid, p))
       or exists (select 1 from unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) p
                  where has_any_column_privilege(r, d.oid, p))
    union all
    select d.k, 'public' from a_rt_day d
    where exists (select 1 from aclexplode(d.relacl) a where a.grantee = 0)
       or exists (select 1 from pg_attribute t, aclexplode(t.attacl) a where t.attrelid = d.oid and a.grantee = 0)
    order by 1, 2$$,
  '2e every daily partition of realtime.messages is closed to PUBLIC, anon, authenticated and service_role');

-- ---------------------------------------------------------------------------
-- 3. sequences, 4. columns, 5. schemas
-- ---------------------------------------------------------------------------
select is_empty(pg_temp.diff('a_seq', 'e_seq', 'true'),
  '3 sequences: privileges equal the allowlist (public: service_role only)');
select is_empty(pg_temp.diff('a_col', 'e_col', 'true'),
  '4 column-level grants equal the allowlist');
select is_empty(pg_temp.diff('a_sch', 'e_sch', 'true'),
  '5 schema USAGE / CREATE equal the allowlist (nobody but the owners creates anything)');

-- ---------------------------------------------------------------------------
-- 6. default privileges (as postgres, the role our migrations run as)
-- ---------------------------------------------------------------------------
create function pg_temp.fn_open(p_fn regprocedure) returns text language sql as $$
  select coalesce(string_agg(r, ',' order by r), '') from (
    select r from unnest(array['anon', 'authenticated']) r where has_function_privilege(r, p_fn, 'execute')
    union all
    select 'public' from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where p.oid = p_fn and a.grantee = 0 and a.privilege_type = 'EXECUTE') q
$$;

create function pg_temp.rel_open(p_rel regclass) returns text language sql as $$
  select coalesce(string_agg(r, ',' order by r), '') from unnest(array['anon', 'authenticated']) r
  where exists (select 1 from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) p
                where has_table_privilege(r, p_rel, p))
$$;

create function pg_temp.seq_open(p_seq regclass) returns text language sql as $$
  select coalesce(string_agg(r, ',' order by r), '') from unnest(array['anon', 'authenticated']) r
  where exists (select 1 from unnest(array['USAGE', 'SELECT', 'UPDATE']) p where has_sequence_privilege(r, p_seq, p))
$$;

create function public.t92_probe_fn() returns int language sql as $$ select 1 $$;
create schema t92_probe_schema;
create function t92_probe_schema.t92_probe_fn() returns int language sql as $$ select 1 $$;
create table public.t92_probe_table (id serial primary key, label text);

select is(pg_temp.fn_open('public.t92_probe_fn()'::regprocedure), '',
  '6a a function created now in schema public is open to nobody (roles that can execute it: none)');
select is(pg_temp.fn_open('t92_probe_schema.t92_probe_fn()'::regprocedure), '',
  '6b a function created now in another schema is open to nobody');
select is(pg_temp.rel_open('public.t92_probe_table'), '',
  '6c a table created now in schema public is open to nobody (roles with any privilege: none)');
select is(pg_temp.seq_open('public.t92_probe_table_id_seq'), '',
  '6d a sequence created now in schema public is open to nobody');

select * from finish();
rollback;
