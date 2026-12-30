-- Are the rights of this database the ones the project decided on?
-- Paste in the SQL editor (any project) and run. Read only: one SELECT.
-- Every line must say OK; another line names the object, what it has and what
-- was expected. No secret is in the answer.
--
-- The expected rows (e_*) are those of schema public in
-- supabase/tests/database/35_permissions_catalog_test.sql, where the letters
-- are explained; tests/unit/cloud-rights.test.ts keeps the two equal. Change
-- file 35 first, then copy its rows here.
--
-- Left out: rls_auto_enable, only while it returns event_trigger. Supabase adds
-- it ("Enable RLS automatically") and nobody can call such a function directly.
with
  e_fn(k, v) as (values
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
    ('public.waiter_preview_transfer(p_bill_id bigint)', 'authenticated')
),
  e_rel(k, v) as (values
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
    ('public.tables', 'authenticated=r;service_role=rawdDxtm')
),
  e_seq(k, v) as (values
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
    ('public.tables_id_seq', 'service_role=urw')
),
  e_col(rel, r, cols) as (values
    ('public.bills', 'authenticated', 'id,table_id,status,opened_at,closed_at'),
    ('public.order_items', 'authenticated', 'id,order_id,menu_item_id,variant_id,item_name,variant_name,quantity,dining,note,status,cancelled_at,cancelled_after_cooking'),
    ('public.orders', 'authenticated', 'id,bill_id,source,kitchen_status,created_at')
),
  e_sch(k, v) as (values
    ('public', 'anon=U;authenticated=U;public=U;service_role=U')
),
  -- As left by 20261228100000_explicit_grants.sql (38_explicit_grants_test.sql).
  e_def(k, v) as (values
    ('every schema, functions', '{postgres=X/postgres}'),
    ('public, functions', '{postgres=X/postgres}'),
    ('public, sequences', '{postgres=rwU/postgres}'),
    ('public, tables', '{postgres=arwdDxtm/postgres}')
),
  -- 20261122100000_kitchen_board.sql: this table and no other.
  e_pub(k, v) as (values ('public.kitchen_board_signals', 'insert,update,delete,truncate')),

  api_role(r) as (values ('anon'), ('authenticated'), ('service_role')),
  a_fn as (
    select * from (
      select 'public.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as k,
             concat_ws(',',
               case when exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                  where a.grantee = 0 and a.privilege_type = 'EXECUTE') then 'public' end,
               case when has_function_privilege('anon', p.oid, 'EXECUTE') then 'anon' end,
               case when has_function_privilege('authenticated', p.oid, 'EXECUTE') then 'authenticated' end,
               case when has_function_privilege('service_role', p.oid, 'EXECUTE') then 'service_role' end) as v
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
         and not (p.proname = 'rls_auto_enable' and p.prorettype = 'pg_catalog.event_trigger'::regtype)
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) f
     where v <> ''),
  rel as (
    select c.oid, 'public.' || c.relname as k, c.relkind, c.relrowsecurity from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'p', 'f')
       and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')),
  rel_right(p, c, ord) as (values ('SELECT', 'r', 1), ('INSERT', 'a', 2), ('UPDATE', 'w', 3), ('DELETE', 'd', 4),
                                  ('TRUNCATE', 'D', 5), ('REFERENCES', 'x', 6), ('TRIGGER', 't', 7), ('MAINTAIN', 'm', 8)),
  a_rel as (
    select rel.k, (select string_agg(q.r || '=' || q.x, ';' order by q.r)
                     from (select api_role.r, (select string_agg(l.c, '' order by l.ord) from rel_right l
                                                where has_table_privilege(api_role.r, rel.oid, l.p)) as x from api_role) q
                    where q.x is not null) as v
      from rel),
  seq_right(p, c, ord) as (values ('USAGE', 'u', 1), ('SELECT', 'r', 2), ('UPDATE', 'w', 3)),
  a_seq as (
    select 'public.' || c.relname as k,
           (select string_agg(q.r || '=' || q.x, ';' order by q.r)
              from (select api_role.r, (select string_agg(l.c, '' order by l.ord) from seq_right l
                                         where has_sequence_privilege(api_role.r, c.oid, l.p)) as x from api_role) q
             where q.x is not null) as v
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'),
  a_col as (
    select rel.k || '|' || r.r as k, string_agg(a.attname, ',' order by a.attnum) as v
      from rel join pg_attribute a on a.attrelid = rel.oid and a.attnum > 0 and not a.attisdropped
     cross join api_role r
     where r.r <> 'service_role'
       and exists (select 1 from (values ('SELECT'), ('INSERT'), ('UPDATE')) p(p)
                    where has_column_privilege(r.r, rel.oid, a.attnum, p.p) and not has_table_privilege(r.r, rel.oid, p.p))
     group by 1),
  a_sch as (
    select 'public' as k, string_agg(q.r || '=' || q.x, ';' order by q.r) as v
      from (select r.r, concat_ws('', case when has_schema_privilege(r.r, 'public', 'USAGE') then 'U' end,
                                      case when has_schema_privilege(r.r, 'public', 'CREATE') then 'C' end) as x
              from (select r from api_role union all select 'public') r) q
     where q.x <> ''),
  a_def as (
    select case when d.defaclnamespace = 0 then 'every schema, ' else 'public, ' end
             || case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
                     else d.defaclobjtype::text end as k,
           d.defaclacl::text as v
      from pg_default_acl d
     where d.defaclrole = 'postgres'::regrole and d.defaclnamespace in (0, 'public'::regnamespace)),
  a_pub as (
    select t.schemaname || '.' || t.tablename as k,
           concat_ws(',', case when p.pubinsert then 'insert' end, case when p.pubupdate then 'update' end,
                          case when p.pubdelete then 'delete' end, case when p.pubtruncate then 'truncate' end) as v
      from pg_publication p join pg_publication_tables t on t.pubname = p.pubname
     where p.pubname = 'supabase_realtime' and t.schemaname = 'public'),

  diff(no, k, why) as (
    select 1, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_rel a full join e_rel e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v
    union all
    select 2, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_col a full join (select rel || '|' || r as k, cols as v from e_col) e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v
    union all
    select 3, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_seq a full join e_seq e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v
    union all
    select 4, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_fn a full join e_fn e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v
    union all
    select 5, rel.k, 'off, expected on' from rel where rel.relkind in ('r', 'p') and not rel.relrowsecurity
    union all
    select 6, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_def a full join e_def e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v
    union all
    select 7, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_sch a full join e_sch e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v
    union all
    select 8, coalesce(a.k, e.k), coalesce(a.v, 'nothing') || ', expected ' || case when e.k is null then 'not to be there' else coalesce(e.v, 'nothing') end
      from a_pub a full join e_pub e on a.k = e.k
     where a.k is null or e.k is null or a.v is distinct from e.v),
  line(no, what) as (values (1, 'tables'), (2, 'columns'), (3, 'sequences'), (4, 'functions'),
                            (5, 'row level security'), (6, 'default privileges'), (7, 'schema public'), (8, 'realtime'))
select line.no, line.what,
       coalesce((select string_agg(diff.k || ': ' || diff.why, '; ' order by diff.k) from diff where diff.no = line.no), 'OK') as result
  from line
 order by line.no;
