-- T2.4 (part 1): the manager switches menu rows on / off and changes prices.
-- Run with: npm run test:db
-- Design: docs/design/manager-ui.md.
--
-- Written BEFORE the migration (red first). Covered:
--   1. menu_changes and the three functions: kind and grants; nobody got a
--      write privilege on the menu tables
--   2. who: manager only; waiter, kitchen, no staff row, inactive and no
--      auth.uid() -> staff_not_allowed (before anything else); anon -> 42501
--   3. a decimal price is refused, never rounded (SPEC 5)
--   4. price range: variant 1..1000, option 0..1000; null
--   5. invalid_kind, invalid_availability, menu_row_not_found
--   6. menu_changed; the same value again = changed false, no history
--   7. history: who, when, old and new; the name is a copy; append only
--   8. manager_get_menu: every key, no uuid, the last change
--   9. old orders, bills and receipts keep their prices; new orders do not
--  10. a closed item / variant / option cannot be ordered by anyone
--
-- The menu rows changed here are this file's own (t24-...) and everything is
-- rolled back. Money values are literals of these fixtures, never computed.
begin;
select plan(74);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('24000000-0000-0000-0000-000000000001', 't24-manager@test.local'),
  ('24000000-0000-0000-0000-000000000002', 't24-manager2@test.local'),
  ('24000000-0000-0000-0000-000000000003', 't24-waiter@test.local'),
  ('24000000-0000-0000-0000-000000000004', 't24-kitchen@test.local'),
  ('24000000-0000-0000-0000-000000000005', 't24-inactive@test.local'),
  ('24000000-0000-0000-0000-000000000006', 't24-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('24000000-0000-0000-0000-000000000001', 'manager', 'T24 Manager',  true),
  ('24000000-0000-0000-0000-000000000002', 'manager', 'T24 Manager2', true),
  ('24000000-0000-0000-0000-000000000003', 'waiter',  'T24 Waiter',   true),
  ('24000000-0000-0000-0000-000000000004', 'kitchen', 'T24 Kitchen',  true),
  ('24000000-0000-0000-0000-000000000005', 'manager', 'T24 Inactive', false);

-- Dine-in tables get their token from the T5.1 trigger. The takeaway slot
-- sorts before the seeded ones, so waiter_open_takeaway picks it.
insert into public.tables (name, kind, sort_order) values
  ('t24-A', 'dine_in', 241), ('t24-B', 'dine_in', 242), ('t24-C', 'dine_in', 243),
  ('t24-D', 'dine_in', 244), ('t24-E', 'dine_in', 245), ('t24-F', 'dine_in', 246),
  ('t24-T', 'takeaway', -2400);

insert into public.menu_categories (name, sort_order) values ('t24-หมวด', 2400);
insert into public.menu_items (category_id, name, sort_order)
select c.id, v.name, v.sort_order from public.menu_categories c,
  (values ('t24-จาน', 1), ('t24-อื่น', 2)) as v(name, sort_order)
where c.name = 't24-หมวด';
insert into public.menu_variants (item_id, name, price, sort_order)
select i.id, v.name, v.price, v.sort_order
from (values ('t24-จาน', 'ธรรมดา', 50, 1), ('t24-จาน', 'พิเศษ', 60, 2),
             ('t24-อื่น', 'ราคาเดียว', 30, 1)) as v(item, name, price, sort_order)
join public.menu_items i on i.name = v.item;
insert into public.option_groups (name, min_select, max_select) values ('t24-ของเพิ่ม', 0, 2);
insert into public.options (group_id, name, price_delta, sort_order)
select g.id, v.name, v.price_delta, v.sort_order from public.option_groups g,
  (values ('t24-ไข่', 10, 1), ('t24-ผัก', 0, 2)) as v(name, price_delta, sort_order)
where g.name = 't24-ของเพิ่ม';
insert into public.menu_item_option_groups (item_id, group_id)
select i.id, g.id from public.menu_items i, public.option_groups g
where i.name = 't24-จาน' and g.name = 't24-ของเพิ่ม';

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create temp table t24_ids (k text primary key, v text not null) on commit drop;
create function pg_temp.save(p_key text, p_value text) returns text
language sql as $$ insert into t24_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.get(p_key text) returns text
language sql as $$ select v from t24_ids where k = p_key $$;

create function pg_temp.manager()  returns text language sql as $$ select '24000000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager2() returns text language sql as $$ select '24000000-0000-0000-0000-000000000002' $$;
create function pg_temp.waiter()   returns text language sql as $$ select '24000000-0000-0000-0000-000000000003' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '24000000-0000-0000-0000-000000000004' $$;
create function pg_temp.inactive() returns text language sql as $$ select '24000000-0000-0000-0000-000000000005' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '24000000-0000-0000-0000-000000000006' $$;

create function pg_temp.item(p_name text) returns bigint
language sql as $$ select id from public.menu_items where name = p_name $$;
create function pg_temp.variant(p_item text, p_name text) returns bigint
language sql as $$ select id from public.menu_variants where item_id = pg_temp.item(p_item) and name = p_name $$;
create function pg_temp.opt(p_name text) returns bigint
language sql as $$ select id from public.options where name = p_name $$;
create function pg_temp.dish() returns bigint language sql as $$ select pg_temp.variant('t24-จาน', 'พิเศษ') $$;
create function pg_temp.plain() returns bigint language sql as $$ select pg_temp.variant('t24-จาน', 'ธรรมดา') $$;
create function pg_temp.price(p_variant bigint) returns integer
language sql as $$ select price from public.menu_variants where id = p_variant $$;
create function pg_temp.delta(p_option bigint) returns integer
language sql as $$ select price_delta from public.options where id = p_option $$;
create function pg_temp.table_id(p_name text) returns bigint
language sql as $$ select id from public.tables where name = p_name $$;
create function pg_temp.token(p_name text) returns text
language sql as $$ select token from public.table_tokens where table_id = pg_temp.table_id(p_name) $$;

-- Runs p_sql as authenticated with auth.uid() = p_uid ('' = no uid), or as
-- anon (p_uid null); the one text value, or 'ERROR <sqlstate> <message>'.
create function pg_temp.as_user(p_uid text, p_sql text) returns text
language plpgsql as $$
declare v_result text; v_state text; v_msg text;
begin
  begin
    if p_uid is null then
      set local role anon;
    else
      perform set_config('request.jwt.claim.sub', p_uid, true);
      set local role authenticated;
    end if;
    execute p_sql into v_result;
    reset role;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    v_result := format('ERROR %s %s', v_state, v_msg);
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  return v_result;
end $$;

-- The answer as jsonb, or {"error": sqlstate, "reason": message}.
create function pg_temp.call(p_uid text, p_sql text) returns jsonb
language plpgsql as $$
declare v_text text;
begin
  v_text := pg_temp.as_user(p_uid, p_sql);
  if v_text like 'ERROR %' then
    return jsonb_build_object('error', split_part(v_text, ' ', 2),
                              'reason', substr(v_text, length(split_part(v_text, ' ', 2)) + 8));
  end if;
  return v_text::jsonb;
end $$;
-- "error reason", or 'ok'.
create function pg_temp.why(p_answer jsonb) returns text
language sql as $$
  select case when p_answer ? 'error' then format('%s %s', p_answer->>'error', p_answer->>'reason') else 'ok' end
$$;

create function pg_temp.set_price(p_uid text, p_kind text, p_id bigint, p_expected int, p_price int) returns jsonb
language sql as $$
  select pg_temp.call(p_uid, format('select public.manager_set_price(%L::text, %L::bigint, %L::integer, %L::integer)::text',
                                    p_kind, p_id, p_expected, p_price))
$$;
create function pg_temp.set_on(p_uid text, p_kind text, p_id bigint, p_expected boolean, p_on boolean) returns jsonb
language sql as $$
  select pg_temp.call(p_uid, format('select public.manager_set_available(%L::text, %L::bigint, %L::boolean, %L::boolean)::text',
                                    p_kind, p_id, p_expected, p_on))
$$;
create function pg_temp.menu(p_uid text) returns jsonb
language sql as $$ select pg_temp.call(p_uid, 'select public.manager_get_menu()::text') $$;

-- The history of one row, oldest first, as jsonb; null while there is no table.
create function pg_temp.history(p_kind text, p_id bigint) returns jsonb
language plpgsql as $$
declare v jsonb;
begin
  if to_regclass('public.menu_changes') is null then return null; end if;
  execute 'select coalesce(jsonb_agg(to_jsonb(c) order by c.id), ''[]''::jsonb)
             from public.menu_changes c where c.kind = $1 and c.target_id = $2'
    into v using p_kind, p_id;
  return v;
end $$;
create function pg_temp.n(p_kind text, p_id bigint) returns int
language sql as $$ select jsonb_array_length(pg_temp.history(p_kind, p_id)) $$;

-- p_sql as the owner: 'ok' or "sqlstate message".
create function pg_temp.try(p_sql text) returns text
language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return format('%s %s', sqlstate, sqlerrm);
end $$;

create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  select coalesce(array_agg(distinct k order by k), '{}')
  from jsonb_path_query(p_doc, 'strict $.**') as v,
       lateral jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) as k
$$;
create function pg_temp.keys(p_doc jsonb) returns text
language sql as $$
  select string_agg(k, ',' order by k) from jsonb_object_keys(
    case when jsonb_typeof(p_doc) = 'object' then p_doc else '{}'::jsonb end) as k
$$;

-- One line of t24-จาน พิเศษ, p_qty dishes, with one egg when p_egg.
create function pg_temp.lines(p_qty int default 1, p_egg boolean default false) returns jsonb
language sql as $$
  select jsonb_build_array(jsonb_build_object(
    'item_id', pg_temp.item('t24-จาน'), 'variant_id', pg_temp.dish(),
    'options', case when p_egg then jsonb_build_array(jsonb_build_object('option_id', pg_temp.opt('t24-ไข่'), 'quantity', 1))
                    else '[]'::jsonb end,
    'quantity', p_qty))
$$;
create function pg_temp.customer(p_table text, p_lines jsonb) returns jsonb
language sql as $$
  select pg_temp.call(null, format('select public.customer_place_order(%L, %L::jsonb, %L::uuid)::text',
                                   pg_temp.token(p_table), p_lines, gen_random_uuid()))
$$;
create function pg_temp.waiter_order(p_table text, p_lines jsonb) returns jsonb
language sql as $$
  select pg_temp.call(pg_temp.waiter(), format('select public.waiter_place_order(%L::bigint, %L::jsonb, %L::uuid)::text',
                                               pg_temp.table_id(p_table), p_lines, gen_random_uuid()))
$$;
create function pg_temp.takeaway(p_lines jsonb) returns jsonb
language sql as $$
  select pg_temp.call(pg_temp.waiter(), format('select public.waiter_open_takeaway(%L, %L::jsonb, %L::uuid)::text',
                                               'T24', p_lines, gen_random_uuid()))
$$;
create function pg_temp.staff_order(p_table text, p_lines jsonb) returns jsonb
language sql as $$
  select pg_temp.call(pg_temp.waiter(), format(
    'select to_jsonb(r)::text from public.staff_place_order(%L::bigint, %L::jsonb) r', pg_temp.table_id(p_table), p_lines))
$$;
create function pg_temp.bill(p_table text) returns bigint
language sql as $$ select id from public.bills where table_id = pg_temp.table_id(p_table) order by id desc limit 1 $$;
create function pg_temp.copies(p_table text) returns jsonb
language sql as $$
  select jsonb_agg(to_jsonb(p) order by p.order_item_id)
  from public.order_item_prices p
  join public.order_items i on i.id = p.order_item_id
  join public.orders o on o.id = i.order_id
  where o.bill_id = pg_temp.bill(p_table)
$$;
create function pg_temp.orders() returns text
language sql as $$
  select format('bills=%s orders=%s items=%s prices=%s',
    (select count(*) from public.bills), (select count(*) from public.orders),
    (select count(*) from public.order_items), (select count(*) from public.order_item_prices))
$$;

-- ===========================================================================
-- 1. Structure and grants
-- ===========================================================================
select has_table('public', 'menu_changes', '1: table public.menu_changes exists');
select columns_are('public', 'menu_changes',
  array['id', 'kind', 'target_id', 'old_price', 'new_price', 'old_available', 'new_available',
        'changed_by', 'changed_by_name', 'changed_at'], '1: its columns');
select ok((select relrowsecurity from pg_class where oid = to_regclass('public.menu_changes')),
  '1: row level security is on');
select ok(to_regclass('public.menu_changes') is not null
  and not exists (select 1 from pg_policy where polrelid = to_regclass('public.menu_changes')),
  '1: no policy');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) as r(role),
          unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
   where to_regclass('public.menu_changes') is null
      or has_table_privilege(r.role, to_regclass('public.menu_changes'), p.priv)),
  0, '1: no table privilege for anon, authenticated or service_role');
select is(
  (select string_agg(format('%s(%s) -> %s secdef=%s volatile=%s config=%s owner=%s', p.proname,
            pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid), p.prosecdef::text,
            p.provolatile, p.proconfig, pg_get_userbyid(p.proowner)), ' | ' order by p.proname)
   from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('manager_get_menu', 'manager_set_price', 'manager_set_available')),
  'manager_get_menu() -> jsonb secdef=true volatile=s config={"search_path=\"\""} owner=postgres'
  || ' | manager_set_available(p_kind text, p_id bigint, p_expected boolean, p_available boolean) -> jsonb secdef=true volatile=v config={"search_path=\"\""} owner=postgres'
  || ' | manager_set_price(p_kind text, p_id bigint, p_expected_price integer, p_price integer) -> jsonb secdef=true volatile=v config={"search_path=\"\""} owner=postgres',
  '1: the three functions: security definer, search_path empty, integer prices');
select is(
  (select string_agg(format('%s %s%s%s', p.proname,
            has_function_privilege('anon', p.oid, 'execute')::int,
            has_function_privilege('authenticated', p.oid, 'execute')::int,
            has_function_privilege('service_role', p.oid, 'execute')::int), ' ' order by p.proname)
   from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('manager_get_menu', 'manager_set_price', 'manager_set_available')),
  'manager_get_menu 010 manager_set_available 010 manager_set_price 010',
  '1: execute for authenticated only');
select is(
  (select count(*)::int from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.proname in ('manager_get_menu', 'manager_set_price', 'manager_set_available')
     and p.proacl is not null
     and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)),
  3, '1: PUBLIC has no execute');
select is(
  (select count(*)::int
   from unnest(array['menu_categories', 'menu_items', 'menu_variants', 'option_groups', 'options',
                     'menu_item_option_groups']) as t(name),
        unnest(array['anon', 'authenticated']) as r(role),
        unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(priv)
   where has_table_privilege(r.role, 'public.' || t.name, p.priv))
  + (select count(*)::int from pg_policies where schemaname = 'public'
       and tablename in ('menu_categories', 'menu_items', 'menu_variants', 'option_groups', 'options',
                         'menu_item_option_groups') and cmd <> 'SELECT'),
  0, '1: still no write privilege or write policy on the menu tables');

-- ===========================================================================
-- 2. Who
-- ===========================================================================
create function pg_temp.three(p_uid text) returns text
language sql as $$
  select concat_ws(' / ',
    pg_temp.why(pg_temp.menu(p_uid)),
    pg_temp.why(pg_temp.set_price(p_uid, 'variant', pg_temp.plain(), 50, 55)),
    pg_temp.why(pg_temp.set_on(p_uid, 'item', pg_temp.item('t24-จาน'), true, false)))
$$;
create function pg_temp.refused() returns text
language sql as $$ select 'P0001 staff_not_allowed / P0001 staff_not_allowed / P0001 staff_not_allowed' $$;

select is(pg_temp.three(pg_temp.waiter()),   pg_temp.refused(), '2: waiter -> staff_not_allowed');
select is(pg_temp.three(pg_temp.kitchen()),  pg_temp.refused(), '2: kitchen -> staff_not_allowed');
select is(pg_temp.three(pg_temp.nostaff()),  pg_temp.refused(), '2: no staff row -> staff_not_allowed');
select is(pg_temp.three(pg_temp.inactive()), pg_temp.refused(), '2: inactive manager -> staff_not_allowed');
select is(pg_temp.three(''),                 pg_temp.refused(), '2: no auth.uid() -> staff_not_allowed');
select is(
  concat_ws(' / ',
    pg_temp.menu(null)->>'error',
    pg_temp.set_price(null, 'variant', pg_temp.plain(), 50, 55)->>'error',
    pg_temp.set_on(null, 'item', pg_temp.item('t24-จาน'), true, false)->>'error'),
  '42501 / 42501 / 42501', '2: anon -> 42501 on all three');
select is(pg_temp.why(pg_temp.set_price(pg_temp.waiter(), 'nonsense', null, null, null)),
  'P0001 staff_not_allowed', '2: who is checked before the request');
select is(
  format('%s %s %s', pg_temp.price(pg_temp.plain()),
         (select is_available from public.menu_items where id = pg_temp.item('t24-จาน')),
         pg_temp.n('variant', pg_temp.plain()) + pg_temp.n('item', pg_temp.item('t24-จาน'))),
  '50 t 0', '2: nothing changed and nothing was recorded');

-- ===========================================================================
-- 3. A decimal is refused, never rounded (rule 6จ)
-- ===========================================================================
-- "exists sqlstate": 42883 alone would also be the answer with no function.
create function pg_temp.decimal(p_args text) returns text
language sql as $$
  select format('%s %s',
    to_regprocedure('public.manager_set_price(text,bigint,integer,integer)') is not null,
    pg_temp.call(pg_temp.manager(), format('select public.manager_set_price(%s)::text', p_args))->>'error')
$$;
select is(pg_temp.decimal(format('''variant'', %s, 50, 50.5', pg_temp.plain())),
  't 42883', '3: a numeric 50.5 does not match any function');
select is(pg_temp.decimal(format('''variant'', %s, 50, ''50.5''', pg_temp.plain())),
  't 22P02', '3: the text ''50.5'' is not an integer');
select is(pg_temp.decimal(format('''variant'', %s, 50.5, 55', pg_temp.plain())),
  't 42883', '3: a decimal expected price is refused too');
select is(pg_temp.decimal(format('''option'', %s, ''10'', ''10.5''', pg_temp.opt('t24-ไข่'))),
  't 22P02', '3: an option''s 10.5');
select is(
  format('%s %s %s', pg_temp.price(pg_temp.plain()), pg_temp.delta(pg_temp.opt('t24-ไข่')),
         pg_temp.n('variant', pg_temp.plain()) + pg_temp.n('option', pg_temp.opt('t24-ไข่'))),
  '50 10 0', '3: no price changed, nothing recorded');

-- ===========================================================================
-- 4. The range: variant 1..1000, option 0..1000
-- ===========================================================================
select is(
  (select string_agg(pg_temp.why(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 50, v)), ' | ' order by n)
   from unnest(array[0, 1001, -1, null]::int[]) with ordinality as x(v, n)),
  '22023 invalid_price | 22023 invalid_price | 22023 invalid_price | 22023 invalid_price',
  '4: variant 0, 1001, -1 and null are refused');
select is(pg_temp.why(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), null, 55)),
  '22023 invalid_price', '4: a null expected price is refused');
select is(
  (select string_agg(pg_temp.why(pg_temp.set_price(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), 10, v)), ' | ' order by n)
   from unnest(array[-1, 1001, null]::int[]) with ordinality as x(v, n)),
  '22023 invalid_price | 22023 invalid_price | 22023 invalid_price',
  '4: option -1, 1001 and null are refused');
select is(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 50, 1)->>'price', '1', '4: variant 1 is accepted');
select is(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 1, 1000)->>'price', '1000', '4: variant 1000 is accepted');
select is(pg_temp.set_price(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), 10, 0)->>'price', '0', '4: option 0 is accepted');
select is(pg_temp.set_price(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), 0, 1000)->>'price', '1000', '4: option 1000 is accepted');
select is(
  format('%s %s %s %s', pg_temp.price(pg_temp.plain()), pg_temp.delta(pg_temp.opt('t24-ไข่')),
         pg_temp.n('variant', pg_temp.plain()), pg_temp.n('option', pg_temp.opt('t24-ไข่'))),
  '1000 1000 2 2', '4: only the accepted changes are saved and recorded');

-- ===========================================================================
-- 5. Kind, availability, unknown row
-- ===========================================================================
select is(
  (select string_agg(pg_temp.why(pg_temp.set_price(pg_temp.manager(), k, pg_temp.plain(), 1000, 55)), ' | ' order by n)
   from unnest(array['item', 'group', null]) with ordinality as x(k, n)),
  '22023 invalid_kind | 22023 invalid_kind | 22023 invalid_kind', '5: a price kind is variant or option');
select is(
  (select string_agg(pg_temp.why(pg_temp.set_on(pg_temp.manager(), k, pg_temp.plain(), true, false)), ' | ' order by n)
   from unnest(array['category', 'group', null]) with ordinality as x(k, n)),
  '22023 invalid_kind | 22023 invalid_kind | 22023 invalid_kind', '5: an availability kind is item, variant or option');
select is(
  concat_ws(' | ',
    pg_temp.why(pg_temp.set_on(pg_temp.manager(), 'item', pg_temp.item('t24-จาน'), null, false)),
    pg_temp.why(pg_temp.set_on(pg_temp.manager(), 'item', pg_temp.item('t24-จาน'), true, null))),
  '22023 invalid_availability | 22023 invalid_availability', '5: null availability is refused');
select is(
  concat_ws(' | ',
    pg_temp.why(pg_temp.set_price(pg_temp.manager(), 'variant', -5, 50, 55)),
    pg_temp.why(pg_temp.set_price(pg_temp.manager(), 'option', null, 10, 15)),
    pg_temp.why(pg_temp.set_on(pg_temp.manager(), 'item', -5, true, false))),
  'P0001 menu_row_not_found | P0001 menu_row_not_found | P0001 menu_row_not_found', '5: no such row');

-- ===========================================================================
-- 6. Stale value and repeated press
-- ===========================================================================
select pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 1000, 50);
select pg_temp.set_price(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), 1000, 10);

select is(pg_temp.why(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 49, 55)),
  'P0001 menu_changed', '6: the expected price is not the current one');
select is(
  format('%s %s', pg_temp.price(pg_temp.plain()), pg_temp.n('variant', pg_temp.plain())),
  '50 3', '6: nothing changed, nothing recorded');
select is(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 50, 50) - 'id',
  '{"kind": "variant", "changed": false, "price": 50, "changed_at": null}'::jsonb,
  '6: the current price again: changed false');
select is(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 50, 55)->>'changed', 'true', '6: 50 -> 55');
select is(
  format('%s %s', pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 50, 55)->>'changed',
         pg_temp.n('variant', pg_temp.plain())),
  'false 4', '6: the same request again (answer lost): changed false, recorded once');
select is(pg_temp.why(pg_temp.set_on(pg_temp.manager(), 'item', pg_temp.item('t24-อื่น'), false, true)),
  'ok', '6: already on, whatever was expected: not an error');
select is(pg_temp.n('item', pg_temp.item('t24-อื่น')), 0, '6: and not recorded');
select is(pg_temp.why(pg_temp.set_on(pg_temp.manager(), 'item', pg_temp.item('t24-อื่น'), false, false)),
  'P0001 menu_changed', '6: the expected availability is not the current one');

-- ===========================================================================
-- 7. History
-- ===========================================================================
select is(
  pg_temp.keys(pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.plain(), 55, 50)),
  'changed,changed_at,id,kind,price', '7: the keys of a price answer');
select is(
  pg_temp.keys(pg_temp.set_on(pg_temp.manager2(), 'item', pg_temp.item('t24-อื่น'), true, false)),
  'changed,changed_at,id,is_available,kind', '7: the keys of an availability answer');
select is(
  (pg_temp.history('variant', pg_temp.plain())->-1) - 'id' - 'changed_at',
  jsonb_build_object('kind', 'variant', 'target_id', pg_temp.plain(), 'old_price', 55, 'new_price', 50,
    'old_available', null, 'new_available', null,
    'changed_by', pg_temp.manager(), 'changed_by_name', 'T24 Manager'),
  '7: a price change: who, old and new');
select is(
  (pg_temp.history('item', pg_temp.item('t24-อื่น'))->-1) - 'id' - 'changed_at',
  jsonb_build_object('kind', 'item', 'target_id', pg_temp.item('t24-อื่น'), 'old_price', null, 'new_price', null,
    'old_available', true, 'new_available', false,
    'changed_by', pg_temp.manager2(), 'changed_by_name', 'T24 Manager2'),
  '7: an availability change by the other manager');
select ok(
  (select bool_and((e->>'changed_at')::timestamptz between now() and clock_timestamp())
   from jsonb_array_elements(pg_temp.history('variant', pg_temp.plain())) e),
  '7: changed_at is the time of the change');

update public.staff set display_name = 'T24 Renamed' where user_id = pg_temp.manager()::uuid;
select pg_temp.set_on(pg_temp.manager(), 'variant', pg_temp.plain(), true, false);
select pg_temp.set_on(pg_temp.manager(), 'variant', pg_temp.plain(), false, true);
select is(
  (select string_agg(distinct e->>'changed_by_name', ',' order by e->>'changed_by_name')
   from jsonb_array_elements(pg_temp.history('variant', pg_temp.plain())) e),
  'T24 Manager,T24 Renamed', '7: the name is copied at the time: old rows keep the old name');

select is(pg_temp.try('update public.menu_changes set changed_by_name = ''x'''),
  'P0001 menu_change_forbidden', '7: a history row cannot be changed');
select is(pg_temp.try('delete from public.menu_changes'),
  'P0001 menu_change_forbidden', '7: nor deleted');
select is(pg_temp.try('truncate public.menu_changes'),
  'P0001 menu_change_forbidden', '7: nor truncated');
select is(pg_temp.call(pg_temp.manager(), 'select count(*)::text from public.menu_changes')->>'error',
  '42501', '7: a manager cannot read the table directly');

-- ===========================================================================
-- 8. manager_get_menu
-- ===========================================================================
select pg_temp.save('menu', pg_temp.menu(pg_temp.manager())::text);
create function pg_temp.m() returns jsonb language sql as $$ select pg_temp.get('menu')::jsonb $$;
create function pg_temp.m_item(p_name text) returns jsonb
language sql as $$
  select i from jsonb_array_elements(pg_temp.m()->'categories') c, jsonb_array_elements(c->'items') i
  where i->>'name' = p_name
$$;
create function pg_temp.m_group() returns jsonb
language sql as $$
  select g from jsonb_array_elements(pg_temp.m()->'option_groups') g where g->>'name' = 't24-ของเพิ่ม'
$$;

select is(pg_temp.keys(pg_temp.m()), 'categories,option_groups,server_now', '8: the top keys');
select is(
  pg_temp.all_keys(pg_temp.m()),
  array['at', 'by_name', 'categories', 'category_id', 'group_id', 'is_available', 'item_count', 'item_id',
        'items', 'last_change', 'max_select', 'min_select', 'name', 'needs_confirm', 'option_groups',
        'option_id', 'options', 'price', 'price_delta', 'server_now', 'variant_id', 'variants'],
  '8: no other key anywhere');
select is(
  concat_ws(' | ',
    pg_temp.keys(pg_temp.m()->'categories'->0),
    pg_temp.keys(pg_temp.m_item('t24-จาน')),
    pg_temp.keys(pg_temp.m_item('t24-จาน')->'variants'->0),
    pg_temp.keys(pg_temp.m_group()),
    pg_temp.keys(pg_temp.m_group()->'options'->0)),
  'category_id,items,name'
  || ' | is_available,item_id,last_change,name,needs_confirm,variants'
  || ' | is_available,last_change,name,needs_confirm,price,variant_id'
  || ' | group_id,item_count,max_select,min_select,name,needs_confirm,options'
  || ' | is_available,last_change,name,needs_confirm,option_id,price_delta',
  '8: the keys of every level');
select ok(pg_temp.get('menu') !~ '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  '8: no uuid (nobody''s account) in the answer');
select is(
  (select format('items=%s variants=%s groups=%s options=%s',
     (select count(*) from jsonb_path_query(pg_temp.m(), '$.categories[*].items[*]')),
     (select count(*) from jsonb_path_query(pg_temp.m(), '$.categories[*].items[*].variants[*]')),
     (select count(*) from jsonb_path_query(pg_temp.m(), '$.option_groups[*]')),
     (select count(*) from jsonb_path_query(pg_temp.m(), '$.option_groups[*].options[*]')))),
  (select format('items=%s variants=%s groups=%s options=%s',
     (select count(*) from public.menu_items), (select count(*) from public.menu_variants),
     (select count(*) from public.option_groups), (select count(*) from public.options))),
  '8: every row, switched off ones included');
select is(
  (select string_agg(v->>'name' || '=' || (v->>'price') || ':' || (v->>'is_available'), ',' order by n)
   from jsonb_array_elements(pg_temp.m_item('t24-จาน')->'variants') with ordinality as x(v, n)),
  'ธรรมดา=50:true,พิเศษ=60:true', '8: variants in sort order with current values');
select is(
  format('%s %s', pg_temp.m_item('t24-อื่น')->>'is_available', pg_temp.m_item('t24-อื่น')->'last_change'->>'by_name'),
  'false T24 Manager2', '8: a switched-off item and who did it');
select is(
  format('%s %s %s', pg_temp.m_item('t24-จาน')->'variants'->0->'last_change'->>'by_name',
         (pg_temp.m_item('t24-จาน')->'variants'->0->'last_change'->>'at')::timestamptz
           = (pg_temp.history('variant', pg_temp.plain())->-1->>'changed_at')::timestamptz,
         pg_temp.m_item('t24-จาน')->'variants'->1->>'last_change' is null),
  'T24 Renamed t t', '8: last_change is the latest one; null when never changed');
select is(
  format('%s %s %s', pg_temp.m_group()->>'item_count', pg_temp.m_group()->>'min_select', pg_temp.m_group()->>'max_select'),
  '1 0 2', '8: a group with the number of items that use it');

-- ===========================================================================
-- 9. Old prices stay (SPEC 5), new orders pay the new ones
-- ===========================================================================
-- A: customer order of 2 x (60 + egg 10) = 140, then paid in cash.
-- B: customer order of 1 x 60, bill left open.
select is(pg_temp.customer('t24-A', pg_temp.lines(2, true))->>'order_total', '140', '9: A orders 140');
select is(pg_temp.customer('t24-B', pg_temp.lines(1))->>'order_total', '60', '9: B orders 60');
select pg_temp.save('payment', pg_temp.call(pg_temp.waiter(), format(
  'select to_jsonb(r)::text from public.staff_record_payment(%s, ''cash'', 140, 140) r', pg_temp.bill('t24-A')))->>'payment_id');
create function pg_temp.snapshot() returns jsonb
language sql as $$
  select jsonb_build_object(
    'copies_a', pg_temp.copies('t24-A'), 'copies_b', pg_temp.copies('t24-B'),
    'total_a', public.bill_total(pg_temp.bill('t24-A')), 'total_b', public.bill_total(pg_temp.bill('t24-B')),
    'receipt', pg_temp.call(null, format('select public.customer_get_receipt(%L)::text',
        (select token from public.receipt_tokens where payment_id = pg_temp.get('payment')::bigint))),
    'staff_bill', pg_temp.call(pg_temp.waiter(),
        format('select public.waiter_get_bill(%s)::text', pg_temp.bill('t24-A'))) - 'server_now',
    'staff_table', pg_temp.call(pg_temp.waiter(),
        format('select public.waiter_get_table(%s)::text', pg_temp.table_id('t24-B'))) - 'server_now',
    'customer_bill', pg_temp.call(null, format('select public.customer_get_bill(%L)::text', pg_temp.token('t24-B'))) - 'server_now')
$$;
select pg_temp.save('before', pg_temp.snapshot()::text);

select is(
  concat_ws(' ',
    pg_temp.set_price(pg_temp.manager(), 'variant', pg_temp.dish(), 60, 65)->>'changed',
    pg_temp.set_price(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), 10, 15)->>'changed'),
  'true true', '9: 60 -> 65 and egg 10 -> 15');
select is(pg_temp.snapshot(), pg_temp.get('before')::jsonb,
  '9: copies, bill totals, receipt, staff bill, table page and customer bill are unchanged');
select is(
  format('%s %s', pg_temp.get('before')::jsonb->>'total_a', pg_temp.get('before')::jsonb->>'total_b'),
  '140 60', '9: (and they were the old totals)');
select is(pg_temp.customer('t24-C', pg_temp.lines(1, true))->>'order_total', '80', '9: a new order pays 65 + 15');
select pg_temp.waiter_order('t24-B', pg_temp.lines(1));
select is(public.bill_total(pg_temp.bill('t24-B')), 125, '9: the open bill: old dish 60 + new dish 65');

-- ===========================================================================
-- 10. Switched off = nobody can order it
-- ===========================================================================
-- "customer / waiter / takeaway / staff", each 'ok' or the reason.
create function pg_temp.everyone(p_lines jsonb) returns text
language sql as $$
  select concat_ws(' / ',
    coalesce(pg_temp.customer('t24-D', p_lines)->>'reason', 'ok'),
    coalesce(pg_temp.waiter_order('t24-E', p_lines)->>'reason', 'ok'),
    coalesce(pg_temp.takeaway(p_lines)->>'reason', 'ok'),
    coalesce(pg_temp.staff_order('t24-F', p_lines)->>'reason', 'ok'))
$$;
create function pg_temp.all_four(p_reason text) returns text
language sql as $$ select concat_ws(' / ', p_reason, p_reason, p_reason, p_reason) $$;
select pg_temp.save('orders', pg_temp.orders());

select pg_temp.set_on(pg_temp.manager(), 'item', pg_temp.item('t24-จาน'), true, false);
select is(pg_temp.everyone(pg_temp.lines(1)), pg_temp.all_four('item_unavailable'), '10: item off');
select is(
  pg_temp.call(null, format('select public.price_cart(%L::jsonb)::text', pg_temp.lines(1)))->'lines'->0->>'reason',
  'item_unavailable', '10: a dish already in a cart is marked');
select pg_temp.set_on(pg_temp.manager(), 'item', pg_temp.item('t24-จาน'), false, true);

select pg_temp.set_on(pg_temp.manager(), 'variant', pg_temp.dish(), true, false);
select is(pg_temp.everyone(pg_temp.lines(1)), pg_temp.all_four('variant_unavailable'), '10: variant off');
select pg_temp.set_on(pg_temp.manager(), 'variant', pg_temp.dish(), false, true);

select pg_temp.set_on(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), true, false);
select is(pg_temp.everyone(pg_temp.lines(1, true)), pg_temp.all_four('option_unavailable'), '10: option off');
select pg_temp.set_on(pg_temp.manager(), 'option', pg_temp.opt('t24-ไข่'), false, true);

select is(pg_temp.orders(), pg_temp.get('orders'), '10: the refused orders left no row');
select is(pg_temp.everyone(pg_temp.lines(1, true)), 'ok / ok / ok / ok', '10: switched on again, all four order');

select * from finish();
rollback;
