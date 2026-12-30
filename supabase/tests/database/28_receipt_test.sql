-- T7.7 (part 1): receipt tokens (RED until the migration that adds
-- receipt_tokens, customer_get_receipt and waiter_get_receipt_link).
-- Decided by the project owner in step 0 of T7.7 (6 Dec 2026, Q1-Q16, all as
-- recommended). Run with: npm run test:db
--
-- Contract under test:
--   A  public.receipt_tokens (payment_id pk, a trigger checks that the payment exists (no foreign key: it would break truncate payments, 06_orders_payments_test), token unique
--      '^[0-9a-f]{32}$', created_at). RLS on, no policy, every privilege
--      revoked from PUBLIC / anon / authenticated / service_role, delete and
--      truncate refused for everyone (P0001 receipt_token_delete_forbidden),
--      not in the supabase_realtime publication.
--   B  public.new_receipt_token() (internal) = 32 lower-case hex characters
--      from gen_random_bytes(16). AFTER INSERT trigger on payments (definer)
--      gives every new payment one token in the same transaction: cash,
--      transfer, 0-baht bill, a re-payment after a void. Revocation is
--      inferred from payments.voided_at: a voided payment's token stays in
--      the table (never deleted) and just stops working.
--   C  public.customer_get_receipt(p_token text) returns jsonb, stable,
--      security definer, search_path '', owner postgres, execute for anon +
--      authenticated only. Answer {"receipt": null} for EVERY not-found case
--      (null, empty, malformed, too long, unknown, another kind of token,
--      voided payment, bill not paid): same bytes, never an error. Else
--      {"receipt": {paid_at, method 'cash'|'transfer', total, items: [{
--      item_name, variant_name, options, quantity, line_total}]}}: active
--      dishes only, total = payments.amount_due (= bill_total, never summed
--      here). No id, uuid, staff name, customer_label, table name, note,
--      dining, cash received, change, PromptPay data.
--   D  public.waiter_get_receipt_link(p_bill_id bigint) returns jsonb,
--      stable, definer, execute for authenticated only. Role first
--      (staff_not_allowed); then {token} for a paid bill with a live
--      payment, else P0001 bill_not_found (unknown, open, cancelled, voided).
--   Not changed: record_payment, void_payment, waiter_get_bill (same keys),
--   customer_get_bill, bills, payments columns.
--
-- Money values are literals from SPEC.md 6: ชาไทย (ราคาเดียว) = 25; the rich
-- dish of 17_customer_get_bill_test.sql = 135. Numbers: ONLY the fake ones
-- (0000000000 from the seed, 1234567890123 set here).
begin;
select plan(150);

-- ---------------------------------------------------------------------------
-- Fixtures (rolled back with the test)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('77300000-0000-0000-0000-000000000001', 't77-waiter@test.local'),
  ('77300000-0000-0000-0000-000000000002', 't77-manager@test.local'),
  ('77300000-0000-0000-0000-000000000003', 't77-kitchen@test.local'),
  ('77300000-0000-0000-0000-000000000004', 't77-inactive@test.local'),
  ('77300000-0000-0000-0000-000000000005', 't77-nostaff@test.local');
insert into public.staff (user_id, role, display_name, active) values
  ('77300000-0000-0000-0000-000000000001', 'waiter',  'T77 Waiter',   true),
  ('77300000-0000-0000-0000-000000000002', 'manager', 'T77 Manager',  true),
  ('77300000-0000-0000-0000-000000000003', 'kitchen', 'T77 Kitchen',  true),
  ('77300000-0000-0000-0000-000000000004', 'waiter',  'T77 Inactive', false);

insert into public.tables (name, kind, sort_order, is_active) values
  ('t77-A', 'dine_in',  1201, true),   -- 25, cash by the waiter
  ('t77-B', 'dine_in',  1202, true),   -- rich, 3 rounds, one dish cancelled, transfer: 210
  ('t77-Z', 'dine_in',  1203, true),   -- the only dish cancelled: 0 baht, cash 0
  ('t77-V', 'dine_in',  1204, true),   -- cash, voided, then paid again by transfer
  ('t77-X', 'dine_in',  1205, true),   -- bill cancelled by the manager
  ('t77-O', 'dine_in',  1206, true),   -- bill still open
  ('t77-T', 'takeaway', 1207, true),   -- takeaway with a customer name
  ('t77-M', 'dine_in',  1208, true),   -- cash by the manager
  ('t77-C', 'dine_in',  1209, true);   -- paid while the token trigger is off (backfill)

create temp table t77_ids (k text primary key, v bigint not null) on commit drop;
create temp table t77_tok (k text primary key, v text) on commit drop;
create function pg_temp.save(p_key text, p_value bigint) returns bigint
language sql as $$ insert into t77_ids (k, v) values (p_key, p_value) returning v $$;
create function pg_temp.id(p_key text) returns bigint
language sql as $$ select v from t77_ids where k = p_key $$;
create function pg_temp.tok(p_key text) returns text
language sql as $$ select v from t77_tok where k = p_key $$;

create function pg_temp.waiter()   returns text language sql as $$ select '77300000-0000-0000-0000-000000000001' $$;
create function pg_temp.manager()  returns text language sql as $$ select '77300000-0000-0000-0000-000000000002' $$;
create function pg_temp.kitchen()  returns text language sql as $$ select '77300000-0000-0000-0000-000000000003' $$;
create function pg_temp.inactive() returns text language sql as $$ select '77300000-0000-0000-0000-000000000004' $$;
create function pg_temp.nostaff()  returns text language sql as $$ select '77300000-0000-0000-0000-000000000005' $$;

create function pg_temp.table_id(p_name text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.tables where name = p_name;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: table % not found exactly once', p_name;
end $$;

create function pg_temp.open_bill(p_table text) returns bigint
language sql as $$
  select b.id from public.bills b where b.table_id = pg_temp.table_id(p_table) and b.status = 'open'
$$;
create function pg_temp.last_bill(p_table text) returns bigint
language sql as $$
  select max(b.id) from public.bills b where b.table_id = pg_temp.table_id(p_table)
$$;
create function pg_temp.live_payment(p_bill bigint) returns bigint
language sql as $$ select p.id from public.payments p where p.bill_id = p_bill and p.voided_at is null $$;

-- The token of a payment, or null (also when the table does not exist yet:
-- dynamic SQL, so the red run fails one test, not the whole file).
create function pg_temp.token_of(p_payment bigint) returns text
language plpgsql as $$
declare v text;
begin
  execute 'select token from public.receipt_tokens where payment_id = $1' into v using p_payment;
  return v;
exception when others then
  return null;
end $$;
create function pg_temp.keep(p_key text, p_token text) returns text
language sql as $$ insert into t77_tok (k, v) values (p_key, p_token) returning v $$;

create function pg_temp.item_id(p_item text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select id into strict v from public.menu_items where name = p_item;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: item % not found exactly once', p_item;
end $$;
create function pg_temp.variant_id(p_item text, p_variant text) returns bigint
language plpgsql as $$
declare v bigint;
begin
  select v2.id into strict v
  from public.menu_variants v2 join public.menu_items i on i.id = v2.item_id
  where i.name = p_item and v2.name = p_variant;
  return v;
exception when no_data_found or too_many_rows then
  raise exception 'test data: variant % / % not found exactly once', p_item, p_variant;
end $$;
create function pg_temp.opt(p_group text, p_option text, p_quantity int) returns jsonb
language plpgsql as $$
declare v bigint;
begin
  select o.id into strict v
  from public.options o join public.option_groups g on g.id = o.group_id
  where g.name = p_group and o.name = p_option;
  return jsonb_build_object('option_id', v, 'quantity', p_quantity);
exception when no_data_found or too_many_rows then
  raise exception 'test data: option % / % not found exactly once', p_group, p_option;
end $$;

-- ชาไทย x p_qty (25 each)
create function pg_temp.tea(p_qty int default 1) returns jsonb
language sql as $$
  select jsonb_build_array(jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
    'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'), 'options', '[]'::jsonb, 'quantity', p_qty))
$$;
-- 135 (rich dish: options, note, takeaway) + 50 (tea x 2)
create function pg_temp.rich() returns jsonb
language sql as $$
  select jsonb_build_array(
    jsonb_build_object('item_id', pg_temp.item_id('ข้าวไก่ตุ๋น'),
      'variant_id', pg_temp.variant_id('ข้าวไก่ตุ๋น', 'พิเศษ'),
      'options', jsonb_build_array(pg_temp.opt('ไก่ตุ๋นเพิ่ม', 'ไก่ตุ๋นเพิ่ม', 2),
                                   pg_temp.opt('ไข่', 'ไข่ดาว', 1)),
      'quantity', 1, 'dining', 'takeaway', 'note', 'ไม่ใส่ผักลับ'),
    jsonb_build_object('item_id', pg_temp.item_id('ชาไทย'),
      'variant_id', pg_temp.variant_id('ชาไทย', 'ราคาเดียว'),
      'options', '[]'::jsonb, 'quantity', 2))
$$;
-- two separate tea lines (25 + 25)
create function pg_temp.two_teas() returns jsonb
language sql as $$ select pg_temp.tea(1) || pg_temp.tea(1) $$;

-- p_expr as authenticated with auth.uid() = p_uid ('' = no uid), or as anon
-- when p_uid is 'anon'. The value as text, or 'ERROR <sqlstate> <message> |
-- detail: .. | hint: ..'.
create function pg_temp.call(p_uid text, p_expr text) returns text
language plpgsql as $$
declare v text; s text; m text; d text; h text;
begin
  begin
    if p_uid = 'anon' then
      set local role anon;
    else
      perform set_config('request.jwt.claim.sub', p_uid, true);
      set local role authenticated;
    end if;
    execute 'select (' || p_expr || ')::text' into v;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return coalesce(v, 'null');
  exception when others then
    get stacked diagnostics s = returned_sqlstate, m = message_text, d = pg_exception_detail,
                            h = pg_exception_hint;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return format('ERROR %s %s | detail: %s | hint: %s', s, m, coalesce(d, ''), coalesce(h, ''));
  end;
end $$;
create function pg_temp.res(p_uid text, p_expr text) returns text
language plpgsql as $$
declare v text;
begin
  v := pg_temp.call(p_uid, p_expr);
  return case when v like 'ERROR %' then split_part(v, ' | ', 1) else v end;
end $$;

-- p_sql as p_role (anon / authenticated with p_uid / service_role): 'ok' or the SQLSTATE.
create function pg_temp.stmt(p_role text, p_uid text, p_sql text) returns text
language plpgsql as $$
declare s text;
begin
  begin
    perform set_config('request.jwt.claim.sub', p_uid, true);
    execute format('set local role %I', p_role);
    execute p_sql;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return 'ok';
  exception when others then
    get stacked diagnostics s = returned_sqlstate;
    reset role;
    perform set_config('request.jwt.claim.sub', '', true);
    return s;
  end;
end $$;

-- p_sql as postgres: 'ok' or 'ERROR <sqlstate> <message>'.
create function pg_temp.pg_do(p_sql text) returns text
language plpgsql as $$
declare s text; m text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics s = returned_sqlstate, m = message_text;
  return format('ERROR %s %s', s, m);
end $$;

create function pg_temp.j(p_text text) returns jsonb
language plpgsql as $$
begin
  return p_text::jsonb;
exception when others then
  return jsonb_build_object('error', p_text);
end $$;

-- customer_get_receipt as anon (or as p_uid), as jsonb
create function pg_temp.rc(p_uid text, p_token text) returns jsonb
language sql as $$
  select pg_temp.j(pg_temp.call(p_uid, format('public.customer_get_receipt(%L)', p_token)))
$$;
create function pg_temp.link(p_uid text, p_bill bigint) returns text
language sql as $$
  select pg_temp.res(p_uid, format('public.waiter_get_receipt_link(%s)', coalesce(p_bill::text, 'null')))
$$;
create function pg_temp.bill_doc(p_uid text, p_bill bigint) returns jsonb
language sql as $$ select pg_temp.j(pg_temp.call(p_uid, format('public.waiter_get_bill(%s)', p_bill))) $$;

create function pg_temp.keys(p_doc jsonb) returns text[]
language sql as $$ select coalesce(array_agg(k order by k), '{}') from jsonb_object_keys(p_doc) as k $$;
-- every key at every level, sorted, distinct
create function pg_temp.all_keys(p_doc jsonb) returns text[]
language sql as $$
  with recursive walk(v) as (
    select p_doc
    union all
    select c.v from walk w,
      lateral (select e.value as v from jsonb_each(case when jsonb_typeof(w.v) = 'object' then w.v else '{}'::jsonb end) e
               union all
               select e.value from jsonb_array_elements(case when jsonb_typeof(w.v) = 'array' then w.v else '[]'::jsonb end) e) c)
  select coalesce(array_agg(distinct k order by k), '{}')
  from walk w, lateral jsonb_object_keys(case when jsonb_typeof(w.v) = 'object' then w.v else '{}'::jsonb end) k
$$;
create function pg_temp.uuid_count(p_doc jsonb) returns int
language sql as $$
  select count(*)::int from jsonb_path_query(p_doc, 'strict $.**') v
  where jsonb_typeof(v) = 'string'
    and v #>> '{}' ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
$$;

-- Rows in every table of schema public except receipt_tokens, as one text.
create function pg_temp.counts() returns text
language plpgsql as $$
declare r record; v bigint; v_out text := '';
begin
  for r in select c.oid::regclass::text as t
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relname <> 'receipt_tokens'
           order by 1 loop
    execute format('select count(*) from %s', r.t) into v;
    v_out := v_out || r.t || '=' || v || ' ';
  end loop;
  return v_out;
end $$;

create function pg_temp.set_recipient(p_kind text, p_value text) returns void
language sql as $$
  insert into public.shop_settings (promptpay_kind, promptpay_id) values (p_kind, p_value)
  on conflict (id) do update set promptpay_kind = excluded.promptpay_kind, promptpay_id = excluded.promptpay_id
$$;

-- ---- orders (all as postgres through place_order) --------------------------
select public.place_order(pg_temp.table_id('t77-A'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billA', pg_temp.open_bill('t77-A'));

select pg_temp.save('B1', (select order_id from public.place_order(pg_temp.table_id('t77-B'), pg_temp.rich(), pg_temp.waiter()::uuid)));
select pg_temp.save('billB', pg_temp.open_bill('t77-B'));
select pg_temp.save('B2', (select order_id from public.place_order(pg_temp.table_id('t77-B'), pg_temp.two_teas(), pg_temp.manager()::uuid)));
select pg_temp.save('B3', (select order_id from public.place_order(pg_temp.table_id('t77-B'), pg_temp.tea(), pg_temp.waiter()::uuid)));
-- the first dish of round 2 and the whole of round 3 are cancelled
select public.cancel_order_item((select min(id) from public.order_items where order_id = pg_temp.id('B2')),
                                'T77 ลูกค้าไม่เอา', pg_temp.waiter()::uuid);
select public.cancel_order(pg_temp.id('B3'), 'T77 สั่งผิดโต๊ะ', pg_temp.waiter()::uuid);

select pg_temp.save('Z1', (select order_id from public.place_order(pg_temp.table_id('t77-Z'), pg_temp.tea(), pg_temp.waiter()::uuid)));
select pg_temp.save('billZ', pg_temp.open_bill('t77-Z'));
select public.cancel_order_item((select min(id) from public.order_items where order_id = pg_temp.id('Z1')),
                                'T77 ลูกค้าไม่เอา', pg_temp.waiter()::uuid);

select public.place_order(pg_temp.table_id('t77-V'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billV', pg_temp.open_bill('t77-V'));

select public.place_order(pg_temp.table_id('t77-X'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billX', pg_temp.open_bill('t77-X'));
select public.cancel_bill(pg_temp.id('billX'), 'T77 ลูกค้าไม่มา', pg_temp.manager()::uuid);

select public.place_order(pg_temp.table_id('t77-O'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billO', pg_temp.open_bill('t77-O'));

select public.place_order(pg_temp.table_id('t77-T'), pg_temp.rich(), pg_temp.waiter()::uuid);
select pg_temp.save('billT', pg_temp.open_bill('t77-T'));
update public.bills set customer_label = 'สมชาย #12' where id = pg_temp.id('billT');

select public.place_order(pg_temp.table_id('t77-M'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billM', pg_temp.open_bill('t77-M'));

select public.place_order(pg_temp.table_id('t77-C'), pg_temp.tea(), pg_temp.waiter()::uuid);
select pg_temp.save('billC', pg_temp.open_bill('t77-C'));

-- A fake PromptPay number on top of the seed's fake one (never a real one).
select pg_temp.set_recipient('nationalId', '1234567890123');

-- ---- payments through every path --------------------------------------------
-- A: cash by the waiter (staff_record_payment)
select pg_temp.res(pg_temp.waiter(), format('(select to_jsonb(r) - ''payment_id'' from public.staff_record_payment(%s, ''cash'', 100, 25) r)', pg_temp.id('billA')));
select pg_temp.save('payA', pg_temp.live_payment(pg_temp.id('billA')));
select pg_temp.keep('A', pg_temp.token_of(pg_temp.id('payA')));
-- B: transfer by the waiter (waiter_confirm_transfer), total 210
select pg_temp.res(pg_temp.waiter(), format('public.waiter_confirm_transfer(%s, 210)', pg_temp.id('billB')));
select pg_temp.save('payB', pg_temp.live_payment(pg_temp.id('billB')));
select pg_temp.keep('B', pg_temp.token_of(pg_temp.id('payB')));
-- Z: 0 baht, cash 0
select pg_temp.res(pg_temp.waiter(), format('(select to_jsonb(r) - ''payment_id'' from public.staff_record_payment(%s, ''cash'', 0, 0) r)', pg_temp.id('billZ')));
select pg_temp.save('payZ', pg_temp.live_payment(pg_temp.id('billZ')));
select pg_temp.keep('Z', pg_temp.token_of(pg_temp.id('payZ')));
-- T: takeaway, transfer by the manager
select pg_temp.res(pg_temp.manager(), format('public.waiter_confirm_transfer(%s, 185)', pg_temp.id('billT')));
select pg_temp.save('payT', pg_temp.live_payment(pg_temp.id('billT')));
select pg_temp.keep('T', pg_temp.token_of(pg_temp.id('payT')));
-- M: cash by the manager
select pg_temp.res(pg_temp.manager(), format('(select to_jsonb(r) - ''payment_id'' from public.staff_record_payment(%s, ''cash'', 25, 25) r)', pg_temp.id('billM')));
select pg_temp.save('payM', pg_temp.live_payment(pg_temp.id('billM')));
select pg_temp.keep('M', pg_temp.token_of(pg_temp.id('payM')));
-- V: cash (first payment), kept for the void section
select pg_temp.res(pg_temp.waiter(), format('(select to_jsonb(r) - ''payment_id'' from public.staff_record_payment(%s, ''cash'', 50, 25) r)', pg_temp.id('billV')));
select pg_temp.save('payV1', pg_temp.live_payment(pg_temp.id('billV')));
select pg_temp.keep('V1', pg_temp.token_of(pg_temp.id('payV1')));

-- pg_temp.rtk reads receipt_tokens as the owner. Before the migration the
-- table does not exist: an empty stand-in keeps the file running (red run).
do $$
begin
  if to_regclass('public.receipt_tokens') is null then
    create temp table rtk (payment_id bigint, token text, created_at timestamptz) on commit drop;
  else
    execute 'create temp view rtk as select payment_id, token, created_at from public.receipt_tokens';
  end if;
end $$;

-- ===========================================================================
-- A. The table and its privileges
-- ===========================================================================
select has_table('public', 'receipt_tokens', 'A1: table public.receipt_tokens exists');
select columns_are('public', 'receipt_tokens', array['payment_id', 'token', 'created_at'], 'A2: columns payment_id, token, created_at');
select is((select relrowsecurity from pg_class where oid = to_regclass('public.receipt_tokens')), true, 'A3: row level security is on');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'receipt_tokens'), 0, 'A4: no policy');
select is(
  (select count(*)::int
   from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name),
        unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
   where has_table_privilege(r.role_name, to_regclass('public.receipt_tokens'), p.priv)),
  0, 'A5: anon / authenticated / service_role hold no table privilege');
select is(
  (select count(*)::int
   from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name),
        unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) as p(priv)
   where has_any_column_privilege(r.role_name, to_regclass('public.receipt_tokens'), p.priv)),
  0, 'A6: ... nor any column privilege');
select is(
  (select count(*)::int from pg_class c, aclexplode(c.relacl) a
   where c.oid = to_regclass('public.receipt_tokens') and a.grantee = 0),
  0, 'A7: nothing granted to PUBLIC');
select is(
  (select count(*)::int from pg_class c, aclexplode(c.relacl) a
   where c.oid = to_regclass('public.receipt_tokens')
     and a.grantee not in (select oid from pg_roles where rolname = 'postgres')),
  0, 'A8: the owner is the only grantee');
select is(
  (select count(*)::int from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'receipt_tokens'),
  0, 'A9: not in the Realtime publication');
select is(
  (select array_agg(tablename::text order by tablename) from pg_publication_tables where pubname = 'supabase_realtime'),
  array['kitchen_board_signals'], 'A10: Realtime still publishes kitchen_board_signals and nothing else');

-- every API role: the five statements, all 42501
select is(pg_temp.stmt('anon', '', 'select * from public.receipt_tokens') || ';' ||
          pg_temp.stmt('anon', '', 'insert into public.receipt_tokens (payment_id, token) values (1, repeat(''a'', 32))') || ';' ||
          pg_temp.stmt('anon', '', 'update public.receipt_tokens set token = token') || ';' ||
          pg_temp.stmt('anon', '', 'delete from public.receipt_tokens') || ';' ||
          pg_temp.stmt('anon', '', 'truncate public.receipt_tokens'),
  '42501;42501;42501;42501;42501', 'A11: anon: select / insert / update / delete / truncate refused (42501)');
select is(pg_temp.stmt('authenticated', pg_temp.waiter(), 'select * from public.receipt_tokens') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.waiter(), 'insert into public.receipt_tokens (payment_id, token) values (1, repeat(''a'', 32))') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.waiter(), 'update public.receipt_tokens set token = token') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.waiter(), 'delete from public.receipt_tokens') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.waiter(), 'truncate public.receipt_tokens'),
  '42501;42501;42501;42501;42501', 'A12: waiter: all five refused');
select is(pg_temp.stmt('authenticated', pg_temp.manager(), 'select * from public.receipt_tokens') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.manager(), 'insert into public.receipt_tokens (payment_id, token) values (1, repeat(''a'', 32))') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.manager(), 'update public.receipt_tokens set token = token') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.manager(), 'delete from public.receipt_tokens') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.manager(), 'truncate public.receipt_tokens'),
  '42501;42501;42501;42501;42501', 'A13: manager: all five refused');
select is(pg_temp.stmt('authenticated', pg_temp.kitchen(), 'select * from public.receipt_tokens') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.kitchen(), 'insert into public.receipt_tokens (payment_id, token) values (1, repeat(''a'', 32))') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.kitchen(), 'update public.receipt_tokens set token = token') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.kitchen(), 'delete from public.receipt_tokens') || ';' ||
          pg_temp.stmt('authenticated', pg_temp.kitchen(), 'truncate public.receipt_tokens'),
  '42501;42501;42501;42501;42501', 'A14: kitchen: all five refused');
select is(pg_temp.stmt('service_role', '', 'select * from public.receipt_tokens') || ';' ||
          pg_temp.stmt('service_role', '', 'insert into public.receipt_tokens (payment_id, token) values (1, repeat(''a'', 32))') || ';' ||
          pg_temp.stmt('service_role', '', 'update public.receipt_tokens set token = token') || ';' ||
          pg_temp.stmt('service_role', '', 'delete from public.receipt_tokens') || ';' ||
          pg_temp.stmt('service_role', '', 'truncate public.receipt_tokens'),
  '42501;42501;42501;42501;42501', 'A15: service_role: all five refused');
select is(pg_temp.stmt('authenticated', pg_temp.waiter(), 'select token from public.receipt_tokens') , '42501',
  'A16: a column select is refused too (waiter)');

-- nobody deletes, not even the owner
select is(pg_temp.pg_do('delete from public.receipt_tokens'), 'ERROR P0001 receipt_token_delete_forbidden',
  'A17: delete refused for the owner (receipt_token_delete_forbidden)');
select is(pg_temp.pg_do('truncate public.receipt_tokens'), 'ERROR P0001 receipt_token_delete_forbidden',
  'A18: truncate refused for the owner');

-- constraints
select is(pg_temp.pg_do('insert into public.receipt_tokens (payment_id, token) values (' || pg_temp.id('payA') || ', repeat(''b'', 32))'),
  'ERROR 23505 duplicate key value violates unique constraint "receipt_tokens_pkey"',
  'A19: one token per payment (primary key)');
select is(pg_temp.pg_do('insert into public.receipt_tokens (payment_id, token) values (-1, repeat(''c'', 32))'),
  'ERROR P0001 receipt_token_payment_missing',
  'A21: a token needs a payment (a trigger, not a foreign key: a foreign key would make truncate payments fail with 0A000 before its guard, 06_orders_payments_test)');
select is(
  (select count(*)::int from unnest(array['ABCDEF0123456789ABCDEF0123456789', 'abcdef0123456789abcdef012345678', 'abcdef0123456789abcdef01234567890',
                                          'abcdef0123456789abcdef012345678g', ' bcdef0123456789abcdef0123456789']) as t(v)
   where pg_temp.pg_do('insert into public.receipt_tokens (payment_id, token) values (' || pg_temp.id('payM') || ', ''' || t.v || ''')') like 'ERROR 23514 %'),
  5, 'A22: the format check refuses upper case, 31 / 33 characters, a non-hex character, a space');

-- ===========================================================================
-- B. Functions: kind, owner, privileges
-- ===========================================================================
select is((select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=""']
                  and pg_get_userbyid(p.proowner) = 'postgres' and p.prorettype = 'jsonb'::regtype
           from pg_proc p where p.oid = to_regprocedure('public.customer_get_receipt(text)')),
  true, 'B1: customer_get_receipt is stable security definer, search_path empty, owner postgres, returns jsonb');
select is((select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=""']
                  and pg_get_userbyid(p.proowner) = 'postgres' and p.prorettype = 'jsonb'::regtype
           from pg_proc p where p.oid = to_regprocedure('public.waiter_get_receipt_link(bigint)')),
  true, 'B2: waiter_get_receipt_link is stable security definer, search_path empty, owner postgres, returns jsonb');
select is(
  (select has_function_privilege('anon', to_regprocedure('public.customer_get_receipt(text)'), 'execute')
      and has_function_privilege('authenticated', to_regprocedure('public.customer_get_receipt(text)'), 'execute')
      and not has_function_privilege('service_role', to_regprocedure('public.customer_get_receipt(text)'), 'execute')),
  true, 'B3: customer_get_receipt: execute for anon and authenticated, not service_role');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.customer_get_receipt(text)') and a.grantee = 0),
  0, 'B4: customer_get_receipt: not for PUBLIC');
select is(
  (select has_function_privilege('authenticated', to_regprocedure('public.waiter_get_receipt_link(bigint)'), 'execute')
      and not has_function_privilege('anon', to_regprocedure('public.waiter_get_receipt_link(bigint)'), 'execute')
      and not has_function_privilege('service_role', to_regprocedure('public.waiter_get_receipt_link(bigint)'), 'execute')),
  true, 'B5: waiter_get_receipt_link: authenticated only');
select is(
  (select count(*)::int from pg_proc p, aclexplode(p.proacl) a
   where p.oid = to_regprocedure('public.waiter_get_receipt_link(bigint)') and a.grantee = 0),
  0, 'B6: waiter_get_receipt_link: not for PUBLIC');
select is(
  (select count(*)::int
   from unnest(array['public.new_receipt_token()', 'public.receipt_tokens_on_payment_insert()']) as f(sig),
        unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
   where to_regprocedure(f.sig) is not null
     and has_function_privilege(r.role_name, to_regprocedure(f.sig), 'execute')),
  0, 'B7: the generator and the trigger function: no execute for any API role');
select is(
  (select count(*)::int from unnest(array['public.new_receipt_token()', 'public.receipt_tokens_on_payment_insert()']) as f(sig)
   where to_regprocedure(f.sig) is not null),
  2, 'B8: both internal functions exist');
select is(pg_temp.stmt('anon', '', 'select public.customer_get_receipt(''abcdef0123456789abcdef0123456789'')'), 'ok',
  'B9: anon can call customer_get_receipt');
select is(pg_temp.stmt('service_role', '', 'select public.customer_get_receipt(''abcdef0123456789abcdef0123456789'')'), '42501',
  'B10: service_role cannot (42501)');
select is(pg_temp.stmt('anon', '', 'select public.waiter_get_receipt_link(1)'), '42501', 'B11: anon cannot call waiter_get_receipt_link (42501)');
select is(pg_temp.stmt('anon', '', 'select public.new_receipt_token()'), '42501', 'B12: anon cannot call new_receipt_token (42501)');
select is(pg_temp.stmt('authenticated', pg_temp.manager(), 'select public.new_receipt_token()'), '42501',
  'B13: the manager cannot call new_receipt_token (42501)');

-- the trigger: AFTER INSERT, row level, definer
select is(
  (select (t.tgtype & 63)::int from pg_trigger t
   where t.tgrelid = 'public.payments'::regclass and t.tgname = 'receipt_tokens_on_payment_insert'),
  5, 'B14: trigger receipt_tokens_on_payment_insert on payments is AFTER INSERT FOR EACH ROW');
select is(
  (select p.prosecdef and p.proconfig = array['search_path=""'] and pg_get_userbyid(p.proowner) = 'postgres'
   from pg_trigger t join pg_proc p on p.oid = t.tgfoid
   where t.tgrelid = 'public.payments'::regclass and t.tgname = 'receipt_tokens_on_payment_insert'),
  true, 'B15: ... its function is security definer, search_path empty, owner postgres');
select is(
  (select array_agg(t.tgname::text order by t.tgname) from pg_trigger t
   where t.tgrelid = 'public.bills'::regclass and not t.tgisinternal),
  array['bills_guard', 'bills_reject_delete', 'bills_reject_truncate', 'bills_status_signal'],
  'B16: bills triggers unchanged');
select is(
  (select array_agg(c.column_name::text order by c.ordinal_position) from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = 'payments'),
  array['id', 'bill_id', 'method', 'amount_due', 'cash_received', 'change_given', 'received_by', 'received_by_name',
        'received_at', 'shift_id', 'voided_at', 'voided_by', 'void_reason', 'voided_by_name'],
  'B17: payments has no new column');
select is(
  (select array_agg(c.column_name::text order by c.ordinal_position) from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = 'bills'),
  array['id', 'table_id', 'status', 'opened_at', 'closed_at', 'customer_label'],
  'B18: bills has no new column');

-- ===========================================================================
-- C. Tokens appear with every payment
-- ===========================================================================
select is(
  (select count(*)::int from unnest(array['A', 'B', 'Z', 'T', 'M', 'V1']) as k where pg_temp.tok(k) ~ '^[0-9a-f]{32}$'),
  6, 'C1: cash (waiter), transfer (waiter), 0 baht, takeaway transfer (manager), cash (manager), cash: every payment has a 32-hex token');
select is((select count(*)::int from pg_temp.rtk where payment_id = pg_temp.id('payA')), 1, 'C2: exactly one token for payment A');
select is((select count(distinct v)::int from t77_tok), 6, 'C3: the six tokens are all different');
select is(
  (select count(*)::int from t77_tok k
   where k.v = (select token from public.table_tokens limit 1)
      or k.v in (select token from public.table_tokens)),
  0, 'C4: none of them is a table token');
select is(
  (select count(*)::int from t77_tok k, t77_ids i
   where k.v ~ '^0+[0-9a-f]{1,8}$' or k.v = lpad(to_hex(i.v), 32, '0') or k.v = lpad(i.v::text, 32, '0')
      or k.v = md5(i.v::text)),
  0, 'C5: not a zero-padded number, not the hex or md5 of any id used here');
select is(
  (select count(*)::int from pg_temp.rtk t join public.payments p on p.id = t.payment_id
   where t.token like '%' || p.id::text || '%' and length(p.id::text) > 6),
  0, 'C6: a token is not made of its payment number');
select is((select count(*)::int from pg_temp.rtk t
           where t.payment_id in (select v from t77_ids where k like 'pay%') and t.created_at <> now()),
  0, 'C7: created in the transaction of the payment (created_at = now())');
select is(
  (select count(*)::int from public.bills b
   where b.status = 'paid'
     and (select count(*) from public.payments p join pg_temp.rtk t on t.payment_id = p.id
          where p.bill_id = b.id and p.voided_at is null) <> 1),
  0, 'C8: invariant: every paid bill in the database has exactly one token on its live payment');
select is(
  (select count(*)::int from pg_temp.rtk t join public.payments p on p.id = t.payment_id
   join public.bills b on b.id = p.bill_id where p.voided_at is null and b.status <> 'paid'),
  0, 'C9: invariant: no live token on a bill that is not paid');
select is(
  (select count(*)::int from pg_temp.rtk t
   where not exists (select 1 from public.payments p where p.id = t.payment_id)),
  0, 'C10: invariant: every token has its payment');
select is(
  (select count(*)::int from pg_temp.rtk t join public.payments p on p.id = t.payment_id
   where p.bill_id in (pg_temp.id('billX'), pg_temp.id('billO'))),
  0, 'C11: a cancelled bill and an open bill have no token');

-- a payment that fails leaves no token
select set_config('t77.tokens_before', (select count(*)::text from pg_temp.rtk), true);
select is(pg_temp.pg_do(format('select public.record_payment(%s, ''cash'', 100, %L::uuid, 999)', pg_temp.id('billO'), pg_temp.waiter())),
  'ERROR P0001 bill_total_changed', 'C12: a payment refused with bill_total_changed ...');
select is((select count(*)::text from pg_temp.rtk), current_setting('t77.tokens_before'),
  'C13: ... leaves no token behind');
select is(pg_temp.pg_do(format('select public.record_payment(%s, ''cash'', 5, %L::uuid, 25)', pg_temp.id('billO'), pg_temp.waiter())),
  'ERROR P0001 cash_insufficient', 'C14: cash_insufficient ...');
select is((select count(*)::text from pg_temp.rtk), current_setting('t77.tokens_before'),
  'C15: ... leaves no token behind');

-- ===========================================================================
-- D. customer_get_receipt: the answer
-- ===========================================================================
create temp table t77_a on commit drop as select pg_temp.rc('anon', pg_temp.tok('A')) as j;
create temp table t77_b on commit drop as select pg_temp.rc('anon', pg_temp.tok('B')) as j;
create temp table t77_z on commit drop as select pg_temp.rc('anon', pg_temp.tok('Z')) as j;
create temp table t77_t on commit drop as select pg_temp.rc('anon', pg_temp.tok('T')) as j;
create temp table t77_m on commit drop as select pg_temp.rc('anon', pg_temp.tok('M')) as j;

select is(pg_temp.keys((select j from t77_a)), array['receipt'], 'D1: top level: only "receipt" (cash receipt)');
select is(pg_temp.keys((select j->'receipt' from t77_a)), array['items', 'method', 'paid_at', 'total'],
  'D2: receipt keys: items, method, paid_at, total (exactly)');
select is((select j->'receipt'->>'method' from t77_a), 'cash', 'D3: method cash');
select is((select j->'receipt'->>'method' from t77_b), 'transfer', 'D4: method transfer');
select is((select j->'receipt'->'total' from t77_a), '25'::jsonb, 'D5: total 25');
select is((select (j->'receipt'->>'paid_at')::timestamptz from t77_a), (select received_at from public.payments where id = pg_temp.id('payA')),
  'D6: paid_at = the payment''s time');
select is((select jsonb_typeof(j->'receipt'->'paid_at') from t77_a), 'string', 'D7: paid_at is a string');
select is((select j->'receipt'->'items' from t77_a),
  '[{"item_name": "ชาไทย", "variant_name": "ราคาเดียว", "options": [], "quantity": 1, "line_total": 25}]'::jsonb,
  'D8: items of a simple bill');
select is((select j->'receipt'->'total' from t77_b), '210'::jsonb, 'D9: rich bill: total 210');
select is((select j->'receipt'->>'total' from t77_b)::int, public.bill_total(pg_temp.id('billB')),
  'D10: total = bill_total (cancelled dishes not counted)');
select is((select j->'receipt'->'items' from t77_b),
  '[{"item_name": "ข้าวไก่ตุ๋น", "variant_name": "พิเศษ", "options": ["ไก่ตุ๋นเพิ่ม × 2", "ไข่ดาว"], "quantity": 1, "line_total": 135},
    {"item_name": "ชาไทย", "variant_name": "ราคาเดียว", "options": [], "quantity": 2, "line_total": 50},
    {"item_name": "ชาไทย", "variant_name": "ราคาเดียว", "options": [], "quantity": 1, "line_total": 25}]'::jsonb,
  'D11: rich bill: 3 active dishes in order, options as the bill shows them; the cancelled dish and the cancelled round are not listed');
select is((select jsonb_array_length(j->'receipt'->'items') from t77_b), 3, 'D12: 3 items (5 were ordered, 2 cancelled)');
select is((select sum((i->>'line_total')::int)::int from t77_b, jsonb_array_elements(j->'receipt'->'items') i),
  (select (j->'receipt'->>'total')::int from t77_b), 'D13: the lines add up to the total');
select is(pg_temp.keys((select j->'receipt'->'items'->0 from t77_b)), array['item_name', 'line_total', 'options', 'quantity', 'variant_name'],
  'D14: an item has exactly 5 keys');
select is(pg_temp.all_keys((select j from t77_b)),
  array['item_name', 'items', 'line_total', 'method', 'options', 'paid_at', 'quantity', 'receipt', 'total', 'variant_name'],
  'D15: every key in the whole document is one of the 10 allowed keys');
select is(
  (select count(*)::int from unnest(pg_temp.all_keys((select j from t77_b))) k
   where k in ('id', 'bill_id', 'payment_id', 'order_id', 'order_item_id', 'table_id', 'table_name', 'name', 'token', 'created_by', 'created_by_name',
               'cancelled_by', 'cancelled_by_name', 'cancel_reason', 'cancelled', 'cancelled_at', 'customer_label', 'received_by',
               'received_by_name', 'cash_received', 'change_given', 'amount_due', 'note', 'dining', 'status', 'source', 'kitchen_status',
               'recipient', 'promptpay', 'promptpay_id', 'kind', 'value', 'voided_at', 'void_reason', 'shift_id', 'rounds', 'payments')),
  0, 'D16: none of the forbidden keys is present (recursive)');
select is(pg_temp.uuid_count((select j from t77_b)) + pg_temp.uuid_count((select j from t77_a)) + pg_temp.uuid_count((select j from t77_t)), 0,
  'D17: no uuid anywhere in the answers');
select is((select j::text from t77_b) ~ '(T77|ไม่ใส่ผักลับ|ลูกค้าไม่เอา|สั่งผิดโต๊ะ|t77-|โต๊ะ|ห่อกลับ)', false,
  'D18: no staff name, note, cancel reason or table name in the text');
select is((select j::text from t77_b) like '%' || pg_temp.tok('B') || '%', false, 'D19: the token itself is not echoed');

-- 0 baht
select is((select j->'receipt'->'total' from t77_z), '0'::jsonb, 'D20: 0-baht bill: total 0');
select is((select j->'receipt'->'items' from t77_z), '[]'::jsonb, 'D21: ... no items (the only dish was cancelled)');
select is((select j->'receipt'->>'method' from t77_z), 'cash', 'D22: ... method cash');

-- takeaway (Q7ก): no name, no queue number, no slot name, no dining
select is(pg_temp.keys((select j->'receipt' from t77_t)), array['items', 'method', 'paid_at', 'total'],
  'D23: takeaway receipt: the same four keys as a table receipt');
select is((select j::text from t77_t) ~ '(สมชาย|#12|ห่อกลับ|t77-T|customer_label|takeaway|dine_in)', false,
  'D24: takeaway: no customer name or number, no slot name, no dining in the text');
select is((select j->'receipt'->'total' from t77_t), '185'::jsonb, 'D25: takeaway total 185');
select is(pg_temp.all_keys((select j from t77_t)),
  array['item_name', 'items', 'line_total', 'method', 'options', 'paid_at', 'quantity', 'receipt', 'total', 'variant_name'],
  'D26: takeaway: the same 10 keys');

-- the manager's cash receipt is the same shape; no staff name
select is((select j::text from t77_m) like '%T77%', false, 'D27: no staff name (payment taken by the manager)');
select is(pg_temp.keys((select j->'receipt' from t77_m)), array['items', 'method', 'paid_at', 'total'], 'D28: same four keys');
-- a staff caller gets the same answer as anon (it is the same public function)
select is(pg_temp.rc(pg_temp.waiter(), pg_temp.tok('B')), (select j from t77_b), 'D29: a logged-in waiter gets the same answer as anon');
-- reading writes nothing and holds no row lock
select set_config('t77.counts', pg_temp.counts() || (select count(*)::text from pg_temp.rtk), true);
select pg_temp.rc('anon', pg_temp.tok('A')), pg_temp.rc('anon', pg_temp.tok('B')), pg_temp.rc('anon', 'nope'),
       pg_temp.rc('anon', pg_temp.tok('Z')), pg_temp.rc('anon', pg_temp.tok('T')), pg_temp.rc('anon', null);
select is(pg_temp.counts() || (select count(*)::text from pg_temp.rtk), current_setting('t77.counts'),
  'D30: calling it leaves every row count unchanged');
select is((select count(*)::int from public.payments where bill_id = pg_temp.id('billB') and voided_at is null), 1, 'D31: (control) one live payment on bill B');

-- ===========================================================================
-- E. Void and pay again (Q4ก)
-- ===========================================================================
select pg_temp.pg_do(format('select public.void_payment(%s, ''T77 กดผิด'', %L::uuid)', pg_temp.id('payV1'), pg_temp.manager())) is not null;
select is((select status from public.bills where id = pg_temp.id('billV')), 'open', 'E1: after the void the bill is open again');
select is(pg_temp.rc('anon', pg_temp.tok('V1')), '{"receipt": null}'::jsonb, 'E2: the old token answers null at once');
select is((select count(*)::int from pg_temp.rtk where payment_id = pg_temp.id('payV1') and token = pg_temp.tok('V1')), 1,
  'E3: its row is still there (never deleted)');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billV')), 'ERROR P0001 bill_not_found', 'E4: waiter_get_receipt_link: bill_not_found for the open bill');
select is((select count(*)::int from pg_temp.rtk t join public.payments p on p.id = t.payment_id
           where p.bill_id = pg_temp.id('billV') and p.voided_at is null), 0, 'E5: no live token while the bill is open');

select pg_temp.res(pg_temp.waiter(), format('public.waiter_confirm_transfer(%s, 25)', pg_temp.id('billV')));
select pg_temp.save('payV2', pg_temp.live_payment(pg_temp.id('billV')));
select pg_temp.keep('V2', pg_temp.token_of(pg_temp.id('payV2')));
select is(pg_temp.tok('V2') ~ '^[0-9a-f]{32}$', true, 'E6: the new payment got a token');
select is(pg_temp.tok('V2') <> pg_temp.tok('V1'), true, 'E7: ... a new one, not the old one');
select is(pg_temp.id('payV2') <> pg_temp.id('payV1'), true, 'E8: (control) a new payment');
select is(pg_temp.rc('anon', pg_temp.tok('V1')), '{"receipt": null}'::jsonb, 'E9: the old token does NOT come back after the new payment');
select is((select j->'receipt'->>'method' from (select pg_temp.rc('anon', pg_temp.tok('V2')) as j) x), 'transfer',
  'E10: the new token shows the new payment (transfer)');
select is((select j->'receipt'->'total' from (select pg_temp.rc('anon', pg_temp.tok('V2')) as j) x), '25'::jsonb, 'E11: ... total 25');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billV')), format('{"token": "%s"}', pg_temp.tok('V2')),
  'E12: waiter_get_receipt_link gives the new token');
select is((select count(*)::int from pg_temp.rtk t join public.payments p on p.id = t.payment_id where p.bill_id = pg_temp.id('billV')), 2,
  'E13: two token rows for the bill (one dead, one live)');
select is(
  (select count(*)::int from pg_temp.rtk t join public.payments p on p.id = t.payment_id
   where p.bill_id = pg_temp.id('billV') and p.voided_at is null), 1, 'E14: exactly one live');

-- ===========================================================================
-- F. Every not-found case answers the same bytes (Q7ก)
-- ===========================================================================
create temp table t77_cases (label text primary key, token text) on commit drop;
insert into t77_cases (label, token) values
  ('null',               null),
  ('empty',              ''),
  ('letters',            'not-a-token'),
  ('unknown 32 hex',     '00000000000000000000000000000000'),
  ('all f',              'ffffffffffffffffffffffffffffffff'),
  ('31 characters',      repeat('a', 31)),
  ('33 characters',      repeat('a', 33)),
  ('64 characters',      repeat('a', 64)),
  ('65 characters',      repeat('a', 65)),
  ('100000 characters',  repeat('a', 100000)),
  ('upper case',         upper(pg_temp.tok('A'))),
  ('trailing newline',   pg_temp.tok('A') || E'\n'),
  ('leading space',      ' ' || pg_temp.tok('A')),
  ('sql quote',          pg_temp.tok('A') || ''' or ''1''=''1'),
  ('like wildcard',      '%'),
  ('table token of A',   (select token from public.table_tokens where table_id = pg_temp.table_id('t77-A'))),
  ('table token of B',   (select token from public.table_tokens where table_id = pg_temp.table_id('t77-B'))),
  ('voided token',       pg_temp.tok('V1')),
  ('next bill id, hex',  lpad(to_hex(pg_temp.id('billA') + 1), 32, '0')),
  ('previous bill id, hex', lpad(to_hex(pg_temp.id('billA') - 1), 32, '0')),
  ('bill id, decimal',   lpad(pg_temp.id('billA')::text, 32, '0')),
  ('next bill id, decimal', lpad((pg_temp.id('billA') + 1)::text, 32, '0')),
  ('md5 of bill id',     md5(pg_temp.id('billA')::text)),
  ('md5 of next bill id', md5((pg_temp.id('billA') + 1)::text)),
  ('md5 of payment id',  md5(pg_temp.id('payA')::text)),
  ('next payment id, hex', lpad(to_hex(pg_temp.id('payA') + 1), 32, '0')),
  ('open bill id, hex',  lpad(to_hex(pg_temp.id('billO')), 32, '0')),
  ('cancelled bill id, hex', lpad(to_hex(pg_temp.id('billX')), 32, '0'));
select is(
  (select array_agg(label order by label) from t77_cases c
   where pg_temp.rc('anon', c.token) is distinct from '{"receipt": null}'::jsonb),
  null, 'F1: every one of the 28 not-found cases answers exactly {"receipt": null} (no error, no other shape)');
select is(
  (select count(distinct pg_temp.call('anon', format('public.customer_get_receipt(%L)', c.token)))::int from t77_cases c),
  1, 'F2: ... and the answers are byte for byte the same text');
select is((select count(*)::int from t77_cases), 28, 'F3: (control) 28 cases');
select is(
  (select array_agg(label order by label) from t77_cases c
   where pg_temp.rc(pg_temp.waiter(), c.token) is distinct from '{"receipt": null}'::jsonb),
  null, 'F4: the same for a logged-in waiter');
select is(pg_temp.call('anon', 'public.customer_get_receipt(null)'), '{"receipt": null}', 'F5: null token as plain text: {"receipt": null}');
-- the other doors do not open with a receipt token, nor this one with a table token
select is(pg_temp.res('anon', format('public.resolve_table_token(%L)', pg_temp.tok('A'))), 'ERROR P0001 invalid_token',
  'F6: resolve_table_token refuses a receipt token (invalid_token)');
select is(pg_temp.res('anon', format('public.customer_get_bill(%L)', pg_temp.tok('A'))), 'ERROR P0001 invalid_token',
  'F7: customer_get_bill refuses a receipt token');
select is(pg_temp.res('anon', format('public.customer_get_bill(%L)', pg_temp.tok('B'))), 'ERROR P0001 invalid_token',
  'F8: ... also for the rich bill''s token');
select is(pg_temp.rc('anon', (select token from public.table_tokens where table_id = pg_temp.table_id('t77-A'))), '{"receipt": null}'::jsonb,
  'F9: a table token opens no receipt');
select is(
  (select count(*)::int from pg_temp.rtk t join public.table_tokens k on k.token = t.token), 0,
  'F10: no receipt token equals a table token');

-- ===========================================================================
-- G. waiter_get_receipt_link
-- ===========================================================================
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billA')), format('{"token": "%s"}', pg_temp.tok('A')), 'G1: waiter: {token} of a paid bill');
select is(pg_temp.link(pg_temp.manager(), pg_temp.id('billA')), format('{"token": "%s"}', pg_temp.tok('A')), 'G2: manager: the same');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billB')), format('{"token": "%s"}', pg_temp.tok('B')), 'G3: the bill of another waiter''s payment too');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billZ')), format('{"token": "%s"}', pg_temp.tok('Z')), 'G4: a 0-baht bill has a link');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billT')), format('{"token": "%s"}', pg_temp.tok('T')), 'G5: a takeaway bill has a link');
select is(pg_temp.keys(pg_temp.j(pg_temp.call(pg_temp.waiter(), format('public.waiter_get_receipt_link(%s)', pg_temp.id('billA'))))), array['token'],
  'G6: the answer has only "token"');
select is(pg_temp.link(pg_temp.kitchen(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'G7: kitchen: staff_not_allowed');
select is(pg_temp.link(pg_temp.inactive(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'G8: inactive waiter: staff_not_allowed');
select is(pg_temp.link(pg_temp.nostaff(), pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'G9: a login that is not staff: staff_not_allowed');
select is(pg_temp.link('', pg_temp.id('billA')), 'ERROR P0001 staff_not_allowed', 'G10: no uid: staff_not_allowed');
select is(pg_temp.link(pg_temp.kitchen(), 0), 'ERROR P0001 staff_not_allowed', 'G11: the role is checked before the bill (kitchen, unknown bill)');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billO')), 'ERROR P0001 bill_not_found', 'G12: open bill: bill_not_found');
select is(pg_temp.link(pg_temp.waiter(), pg_temp.id('billX')), 'ERROR P0001 bill_not_found', 'G13: cancelled bill: bill_not_found');
select is(pg_temp.link(pg_temp.waiter(), 0), 'ERROR P0001 bill_not_found', 'G14: unknown id: bill_not_found');
select is(pg_temp.link(pg_temp.waiter(), -5), 'ERROR P0001 bill_not_found', 'G15: negative id: bill_not_found');
select is(pg_temp.link(pg_temp.waiter(), null), 'ERROR P0001 bill_not_found', 'G16: null id: bill_not_found');
select is(pg_temp.link(pg_temp.waiter(), (select max(id) + 1000 from public.bills)), 'ERROR P0001 bill_not_found', 'G17: an id beyond the last bill: bill_not_found');
select is(pg_temp.call(pg_temp.waiter(), 'public.waiter_get_receipt_link(0)') like '%detail: ' || '' || ' | hint: ',
  true, 'G18: an error carries no detail and no hint');
select is(pg_temp.call(pg_temp.kitchen(), format('public.waiter_get_receipt_link(%s)', pg_temp.id('billA'))) like '%' || pg_temp.tok('A') || '%',
  false, 'G19: a refusal never carries the token');
-- the link is not part of the bill page's answer
select is(pg_temp.keys(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA'))), array['bill', 'server_now', 'table'], 'G20: waiter_get_bill: same top keys');
select is(pg_temp.keys(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA')) -> 'bill'),
  array['bill_id', 'closed_at', 'customer_label', 'opened_at', 'payments', 'received_by_me', 'rounds', 'status', 'total'],
  'G21: waiter_get_bill: same bill keys (no token)');
select is(pg_temp.bill_doc(pg_temp.waiter(), pg_temp.id('billA'))::text like '%' || pg_temp.tok('A') || '%', false,
  'G22: waiter_get_bill does not contain the token anywhere');
select is(pg_temp.bill_doc(pg_temp.manager(), pg_temp.id('billB'))::text like '%' || pg_temp.tok('B') || '%', false,
  'G23: ... nor for the manager');

-- ===========================================================================
-- H. No PromptPay data, no shop settings, ever (rule: the real number never leaks)
-- ===========================================================================
select is((select count(*)::int from public.shop_settings where promptpay_id = '1234567890123'), 1, 'H1: (control) the fake recipient is set');
select is(
  (select count(*)::int from (
     select j::text as t from t77_a union all select j::text from t77_b union all select j::text from t77_z
     union all select j::text from t77_t union all select j::text from t77_m
     union all select pg_temp.rc('anon', pg_temp.tok('V2'))::text) x
   where x.t ~ '(1234567890123|0000000000|nationalId|mobile|promptpay|recipient)'),
  0, 'H2: no receipt text (transfer receipts included) holds a PromptPay number or word');
select is(
  (select count(*)::int from unnest(array[
     pg_temp.link(pg_temp.waiter(), pg_temp.id('billB')), pg_temp.link(pg_temp.manager(), pg_temp.id('billT')),
     pg_temp.link(pg_temp.waiter(), pg_temp.id('billV'))]) l(t)
   where l.t ~ '(1234567890123|0000000000|nationalId|mobile|promptpay|recipient)'),
  0, 'H3: no staff link answer holds one');
select is(
  (select count(*)::int from pg_proc p
   where p.oid in (to_regprocedure('public.customer_get_receipt(text)'), to_regprocedure('public.waiter_get_receipt_link(bigint)'),
                   to_regprocedure('public.new_receipt_token()'), to_regprocedure('public.receipt_tokens_on_payment_insert()'))
     and p.prosrc ~* 'shop_settings'),
  0, 'H4: no new function mentions shop_settings (source text)');
select is(
  (select count(*)::int from pg_proc p
   where p.oid = to_regprocedure('public.customer_get_receipt(text)')
     and p.prosrc ~* '(customer_label|received_by|public\.tables|table_tokens|cash_received|change_given|\mnote\M|dining)'),
  0, 'H5: customer_get_receipt''s source never reads the name, the staff, the table, the cash fields, the note or dining');
select is(
  (select count(*)::int from pg_proc p
   where p.oid = to_regprocedure('public.customer_get_receipt(text)') and p.prosrc ~* 'raise exception'),
  0, 'H6: customer_get_receipt never raises (every case is an answer)');
select is(
  (select count(*)::int from pg_depend d join pg_proc p on p.oid = d.objid
   where d.refobjid = to_regclass('public.shop_settings') and p.proname in ('customer_get_receipt', 'waiter_get_receipt_link')),
  0, 'H7: no dependency of these functions on shop_settings');

-- ===========================================================================
-- I. Backfill (the statement of the migration, run again)
-- ===========================================================================
-- t77-C is paid with the token trigger switched off: a payment from before the migration
select pg_temp.pg_do('alter table public.payments disable trigger receipt_tokens_on_payment_insert') is not null;
select pg_temp.res(pg_temp.waiter(), format('(select to_jsonb(r) - ''payment_id'' from public.staff_record_payment(%s, ''cash'', 25, 25) r)', pg_temp.id('billC')));
select pg_temp.pg_do('alter table public.payments enable trigger receipt_tokens_on_payment_insert') is not null;
select pg_temp.save('payC', pg_temp.live_payment(pg_temp.id('billC')));
select is(pg_temp.token_of(pg_temp.id('payC')), null, 'I1: (control) a payment made with the trigger off has no token');
-- the token of the voided payment V1 and of payment M are taken away by hand
-- (owner, delete guard off for a moment)
select pg_temp.pg_do('alter table public.receipt_tokens disable trigger receipt_tokens_reject_delete') is not null;
select pg_temp.pg_do(format('delete from public.receipt_tokens where payment_id in (%s, %s)', pg_temp.id('payV1'), pg_temp.id('payM'))) is not null;
select pg_temp.pg_do('alter table public.receipt_tokens enable trigger receipt_tokens_reject_delete') is not null;
select is(pg_temp.token_of(pg_temp.id('payV1')), null, 'I2: (control) the voided payment has no token now');
select is(pg_temp.pg_do('delete from public.receipt_tokens'), 'ERROR P0001 receipt_token_delete_forbidden', 'I3: (control) the delete guard is back on');
select is(pg_temp.rc('anon', pg_temp.tok('M')), '{"receipt": null}'::jsonb, 'I4: a deleted token opens nothing');

create function pg_temp.backfill() returns bigint
language plpgsql as $$
declare n bigint;
begin
  with ins as (
    insert into public.receipt_tokens (payment_id, token)
    select p.id, public.new_receipt_token()
    from public.payments p
    where p.voided_at is null
      and not exists (select 1 from public.receipt_tokens t where t.payment_id = p.id)
    on conflict do nothing
    returning 1)
  select count(*) into n from ins;
  return n;
exception when others then
  return -1;
end $$;
select set_config('t77.token_A_before', coalesce(pg_temp.tok('A'), ''), true);
select is(pg_temp.backfill(), 2::bigint, 'I5: the backfill statement adds exactly two tokens (the live payments C and M that had none)');
select is(pg_temp.token_of(pg_temp.id('payC')) ~ '^[0-9a-f]{32}$', true, 'I6: ... a valid one for C');
select is((select j->'receipt'->'total' from (select pg_temp.rc('anon', pg_temp.token_of(pg_temp.id('payC'))) as j) x), '25'::jsonb,
  'I7: ... and the receipt of payment C works');
select is(pg_temp.token_of(pg_temp.id('payM')) <> pg_temp.tok('M'), true, 'I8: payment M got a new token, not the deleted one');
select is(pg_temp.token_of(pg_temp.id('payA')), current_setting('t77.token_A_before'), 'I9: existing tokens are not changed');
select is(pg_temp.token_of(pg_temp.id('payV1')), null, 'I10: the voided payment got none');
select is(pg_temp.backfill(), 0::bigint, 'I11: running it again adds nothing');

select * from finish();
rollback;
