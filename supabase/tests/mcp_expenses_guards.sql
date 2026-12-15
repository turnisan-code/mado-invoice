-- Checks the database rules for Claude's batches of statement lines (9d, kind 'book_expenses',
-- supabase/migrations/20261215_mcp_expenses.sql): always approved in Mado, never claimed by Claude,
-- never 'chat' in the owner's policy, and approved only with a fresh authenticator code, also while
-- the owner has switched the code off for other approvals.
-- Run it in the Supabase SQL editor (postgres role) after the migration, while no action runs (an
-- action claimed in the last ten minutes refuses the approvals here, MI047, and the script stops on
-- that error). The owner must be in app_users. Everything happens in one transaction that is rolled
-- back, so nothing stays behind (the owner's policy and its check, and the approval-code setting
-- included).
-- Sessions are simulated with `set local role` and request.jwt.claims, as in mcp_guards.sql:
--   browser        the owner's browser at aal2, authenticator code entered a minute ago
--   browser_stale  the same session, code entered an hour ago
--   claude         the session of a seeded claude.ai grant, at aal2 (seeded in auth.sessions too)
-- The first failed check stops the script with "FAIL <check>"; a clean run ends with the row
-- 'all MCP expense guard checks passed', selected after the rollback so the SQL editor shows it.

begin;

-- ─── Helpers (rolled back with everything else) ──────────────────────────────
create function public.mcp_test_ok(p_label text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'FAIL %', p_label; end if;
  raise notice 'ok   %', p_label;
end $$;

-- p_expected is a SQLSTATE (MI041, 23514, …).
create function public.mcp_test_raises(p_label text, p_sql text, p_expected text) returns void language plpgsql as $$
declare
  v_state text;
  v_msg   text;
begin
  begin
    execute p_sql;
  exception when others then
    v_state := sqlstate;
    v_msg := sqlerrm;
  end;
  if v_state is null then raise exception 'FAIL %: succeeded, expected %', p_label, p_expected; end if;
  if v_state <> p_expected and v_msg <> p_expected then
    raise exception 'FAIL %: expected %, got % (%)', p_label, p_expected, v_state, v_msg;
  end if;
  raise notice 'ok   %', p_label;
end $$;

create function public.mcp_test_h(p_value text) returns text language sql immutable as $$
  select encode(sha256(convert_to(p_value, 'UTF8')), 'hex')
$$;

grant execute on function public.mcp_test_ok(text, boolean), public.mcp_test_raises(text, text, text), public.mcp_test_h(text)
  to anon, authenticated, service_role;

-- ─── Fixture ─────────────────────────────────────────────────────────────────
do $$
declare
  v_owner   uuid := (select user_id from public.app_users limit 1);
  v_now     numeric := extract(epoch from now());
  v_grant   uuid := gen_random_uuid();
  v_browser uuid := gen_random_uuid();
  v_claude  uuid := gen_random_uuid();
  v_base    jsonb;
begin
  if v_owner is null then raise exception 'FAIL setup: app_users is empty; add the owner first'; end if;

  insert into auth.sessions (id, user_id, created_at, updated_at) values (v_claude, v_owner, now(), now());
  insert into public.mcp_grants (id, user_id, client_id, client_name, redirect_uri, client_kind, scopes, resource,
    consent_hash, sb_session_id, sb_access_enc, sb_refresh_enc, idle_expires_at, expires_at)
  values (v_grant, v_owner, 'https://claude.ai/oauth/mcp-oauth-client-metadata', 'Claude (expense guard test)', 'https://claude.ai/api/mcp/auth_callback',
    'claude_ai', array['mado:read', 'mado:write', 'mado:irreversible'], 'https://mado.test/api/mcp',
    public.mcp_test_h('consent_expense_guard'), v_claude, 'v1.secret-access', 'v1.secret-refresh', now() + interval '30 days', now() + interval '90 days');
  update public.settings set mcp_confirm_policy = '{}', mcp_approval_totp = true where id is not null;

  v_base := jsonb_build_object('sub', v_owner, 'role', 'authenticated', 'aud', 'authenticated');
  perform set_config('mcp_test.grant', v_grant::text, true);
  perform set_config('mcp_test.browser', (v_base || jsonb_build_object('aal', 'aal2', 'session_id', v_browser,
    'amr', jsonb_build_array(jsonb_build_object('method', 'totp', 'timestamp', v_now - 60), jsonb_build_object('method', 'password', 'timestamp', v_now - 3600))))::text, true);
  perform set_config('mcp_test.browser_stale', (v_base || jsonb_build_object('aal', 'aal2', 'session_id', v_browser,
    'amr', jsonb_build_array(jsonb_build_object('method', 'totp', 'timestamp', v_now - 3600), jsonb_build_object('method', 'password', 'timestamp', v_now - 3600))))::text, true);
  perform set_config('mcp_test.claude', (v_base || jsonb_build_object('aal', 'aal2', 'session_id', v_claude,
    'amr', jsonb_build_array(jsonb_build_object('method', 'totp', 'timestamp', v_now - 30), jsonb_build_object('method', 'otp', 'timestamp', v_now - 30))))::text, true);
end $$;

-- ─── The owner's policy (browser) ────────────────────────────────────────────
select set_config('request.jwt.claims', current_setting('mcp_test.browser'), true);
set local role authenticated;

do $$ begin
  perform public.mcp_test_raises('policy: a batch cannot be confirmed in Claude (23514)',
    $q$update public.settings set mcp_confirm_policy = '{"book_expenses": "chat"}' where id is not null$q$, '23514');
  perform public.mcp_test_raises('policy: not even beside other kinds (23514)',
    $q$update public.settings set mcp_confirm_policy = '{"issue": "chat", "book_expenses": "chat"}' where id is not null$q$, '23514');
  update public.settings set mcp_confirm_policy = '{"book_expenses": "app"}' where id is not null;
  perform public.mcp_test_ok('policy: a batch approved in Mado may be written', (select mcp_confirm_policy ->> 'book_expenses' from public.settings) = 'app');
  perform public.mcp_test_raises('policy values are still app or chat (23514)',
    $q$update public.settings set mcp_confirm_policy = '{"issue": "yes"}' where id is not null$q$, '23514');
  -- As loose as the owner can make it: other kinds confirmed in Claude, no approval code
  update public.settings set mcp_confirm_policy = '{"issue": "chat", "cancel": "chat"}', mcp_approval_totp = false where id is not null;
  perform public.mcp_test_ok('policy: issue in Claude, the approval code off',
    (select mcp_confirm_policy ->> 'issue' = 'chat' and not mcp_approval_totp from public.settings));
end $$;

-- ─── Preparing (Claude) ──────────────────────────────────────────────────────
-- The checks below test mcp_create_action's and mcp_claim_action's own rule for a batch, not the
-- policy's check (tested above): with that check dropped as the SQL editor's role, the policy says
-- 'chat' for batches too, so the functions' generic branches would let one through (9d review).
reset role;
alter table public.settings drop constraint settings_mcp_confirm_policy_check;
update public.settings set mcp_confirm_policy = '{"issue": "chat", "cancel": "chat", "book_expenses": "chat"}' where id is not null;
select set_config('request.jwt.claims', current_setting('mcp_test.claude'), true);
set local role authenticated;

do $$
declare
  v record;
begin
  perform public.mcp_test_ok('claude: recognised', public.is_mcp_session() and public.mcp_session_grant() = current_setting('mcp_test.grant')::uuid);

  select * into v from public.mcp_create_action(public.mcp_test_h('mca_issue'), 'issue', '{"document_ids": []}', 'ah', 'fp', 'Issue 1 draft', '{}', false);
  perform public.mcp_test_ok('control: issue, not forced, policy chat → chat', v.approval = 'chat');

  select * into v from public.mcp_create_action(public.mcp_test_h('mca_batch'), 'book_expenses',
    '{"lines": [{"id": "00000000-0000-4000-8000-000000000001", "fingerprint": "0a1b2c3d"}]}', 'ah', 'fp', 'Book 1 statement line', '{}', false);
  perform public.mcp_test_ok('batch accepted, not forced → app', v.approval = 'app');
  perform public.mcp_test_ok('batch valid 15 minutes', v.expires_at between now() + interval '14 minutes' and now() + interval '16 minutes');
  perform set_config('mcp_test.batch', v.id::text, true);

  select * into v from public.mcp_create_action(public.mcp_test_h('mca_batch_null'), 'book_expenses', '{"lines": []}', 'ah', 'fp', 'Book', '{}', null);
  perform public.mcp_test_ok('batch with no force flag at all → app', v.approval = 'app');
  select * into v from public.mcp_create_action(public.mcp_test_h('mca_batch_chat'), 'book_expenses', '{"lines": []}', 'ah', 'fp', 'Book', '{}', false);
  perform set_config('mcp_test.batch_chat', v.id::text, true);
  select * into v from public.mcp_create_action(public.mcp_test_h('mca_cancel'), 'cancel', '{}', 'ah', 'fp', 'Cancel', '{}', false);
  perform public.mcp_test_ok('control: cancel, policy chat → chat', v.approval = 'chat');
  perform set_config('mcp_test.cancel', v.id::text, true);

  perform public.mcp_test_raises('unknown kind refused (23514)',
    $q$select public.mcp_create_action('h-x', 'book_everything', '{}', 'a', 'f', 'l', '{}', false)$q$, '23514');

  perform public.mcp_test_raises('claude cannot claim a batch (MI041)', format('select public.mcp_claim_action(%L)', public.mcp_test_h('mca_batch')), 'MI041');
  perform public.mcp_test_ok('the batch is still pending in Mado',
    (select approval = 'app' and status = 'pending' and claimed_at is null from public.mcp_actions where handle_hash = public.mcp_test_h('mca_batch')));
  perform public.mcp_test_raises('claude cannot approve a batch (MI041)', format('select public.mcp_approve_action(%L)', current_setting('mcp_test.batch')), 'MI041');
  perform public.mcp_test_raises('claude cannot reject a batch (MI041)', format('select public.mcp_reject_action(%L)', current_setting('mcp_test.batch')), 'MI041');
  perform public.mcp_test_raises('claude cannot allow batches in Claude (MI040)',
    $q$update public.settings set mcp_confirm_policy = '{"book_expenses": "chat"}' where id is not null$q$, 'MI040');
end $$;

-- ─── A batch stored as 'chat' some other way is still not claimed ────────────
-- Nothing the app or Claude can do stores one so: the table is written only through the functions
-- above. Here it is forced as the SQL editor's role.
reset role;
update public.mcp_actions set approval = 'chat' where id = current_setting('mcp_test.batch_chat')::uuid;

select set_config('request.jwt.claims', current_setting('mcp_test.claude'), true);
set local role authenticated;
do $$
declare
  v       record;
  v_found boolean;
begin
  select * into v from public.mcp_claim_action(public.mcp_test_h('mca_batch_chat'));
  v_found := found;
  perform public.mcp_test_ok('claim a batch stored as chat: nothing claimed, no error', not v_found);
  perform public.mcp_test_ok('claim a batch stored as chat: it moves to Mado, still pending',
    (select approval = 'app' and status = 'pending' and claimed_at is null and claimed_via is null
       from public.mcp_actions where handle_hash = public.mcp_test_h('mca_batch_chat')));
  perform public.mcp_test_raises('claim it again (MI041)', format('select public.mcp_claim_action(%L)', public.mcp_test_h('mca_batch_chat')), 'MI041');

  select * into v from public.mcp_claim_action(public.mcp_test_h('mca_issue'));
  perform public.mcp_test_ok('control: an issue set to chat is claimed', v.status = 'running' and v.claimed_via = 'chat');
  perform public.mcp_finish_action(v.id, true, '{}', null);
  perform public.mcp_test_ok('control: finished', (select status = 'done' from public.mcp_actions where id = v.id));
end $$;

-- ─── Approving in Mado: a fresh code, whatever the setting ───────────────────
reset role;
select set_config('request.jwt.claims', current_setting('mcp_test.browser_stale'), true);
set local role authenticated;
do $$
declare
  v record;
begin
  perform public.mcp_test_ok('the approval code is switched off', (select not mcp_approval_totp from public.settings));
  perform public.mcp_test_raises('a batch without a fresh code, the setting off (MI043)',
    format('select public.mcp_approve_action(%L)', current_setting('mcp_test.batch')), 'MI043');
  perform public.mcp_test_ok('refused: the batch is still pending',
    (select status = 'pending' and claimed_at is null from public.mcp_actions where id = current_setting('mcp_test.batch')::uuid));

  -- The setting still holds for other kinds
  select * into v from public.mcp_approve_action(current_setting('mcp_test.cancel')::uuid);
  perform public.mcp_test_ok('control: another kind with an older code, the setting off', v.status = 'running' and v.claimed_via = 'app');
  perform public.mcp_finish_action(v.id, true, '{}', null);
end $$;

reset role;
select set_config('request.jwt.claims', current_setting('mcp_test.browser'), true);
set local role authenticated;
do $$
declare
  v record;
begin
  select * into v from public.mcp_approve_action(current_setting('mcp_test.batch')::uuid);
  perform public.mcp_test_ok('a batch with a fresh code: running via app', v.status = 'running' and v.claimed_via = 'app' and v.kind = 'book_expenses');
  perform public.mcp_test_raises('approve it twice (MI041)', format('select public.mcp_approve_action(%L)', current_setting('mcp_test.batch')), 'MI041');
  perform public.mcp_finish_action(v.id, true, '{"data": {"booked": 1}}', null);
  perform public.mcp_test_ok('finished: done with the result',
    (select status = 'done' and result -> 'data' ->> 'booked' = '1' from public.mcp_actions where id = v.id));

  update public.settings set mcp_approval_totp = true where id is not null;
end $$;

reset role;
select set_config('request.jwt.claims', current_setting('mcp_test.browser_stale'), true);
set local role authenticated;
do $$ begin
  perform public.mcp_test_raises('a batch without a fresh code, the setting on (MI043)',
    format('select public.mcp_approve_action(%L)', current_setting('mcp_test.batch_chat')), 'MI043');
end $$;

reset role;
rollback;

select 'all MCP expense guard checks passed' as result;
