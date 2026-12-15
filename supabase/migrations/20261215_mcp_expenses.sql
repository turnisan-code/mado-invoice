-- 9d „Claude prepares expense bookings, you approve them in Mado“ (decision D9 (b)): the action
-- kind 'book_expenses', a batch of 1–25 statement lines Claude prepared and Mado books with
-- „N buchen“'s own code once the owner approved it (src/lib/mcp/actions/book-expenses.ts). Run
-- once in the SQL editor of Mado's project, after 20261105_mcp.sql and 20261105_mcp_drafts.sql;
-- it can be run again.
--
-- RUN IT BEFORE THE MERGE. Without it, preparing a batch fails on mcp_actions_kind_check, and the
-- rules below, which make a batch an owner-only approval whatever the app sends, are missing.
--
-- Expenses are booked only when the owner approves them in Mado, with a fresh authenticator code
-- (the owner's answers to Q4 (a) of the 9d spec). The database decides this, not the app's flag:
--  - mcp_actions_kind_check takes 'book_expenses';
--  - mcp_create_action stores a 'book_expenses' action as 'app' whatever p_force_app and the
--    owner's policy say;
--  - mcp_claim_action never claims one: Claude's confirm_action never runs a batch. One found as
--    'chat' (none can be stored so) is moved to Mado, as a kind switched back to Mado is;
--  - settings_mcp_confirm_policy_check refuses 'chat' for 'book_expenses' (a policy that holds it
--    is cleared of it first, so the check can be added);
--  - mcp_approve_action asks for an authenticator code entered in the last five minutes (the amr
--    check it has for mcp_approval_totp) for a 'book_expenses' action also while the owner has
--    switched the code off for other approvals.
-- Everything else of 20261105_mcp.sql and 20261105_mcp_drafts.sql stays as it is: approving is
-- refused from a Claude session (MI041), one action runs at a time (MI047), 15 minutes' expiry
-- and 20 pending per grant. Nothing on bank_lines or its RLS changes. Mirrored in
-- supabase/schema.sql; supabase/tests/mcp_expenses_guards.sql checks it and rolls back.
-- Idempotent — safe to re-run.

-- ─── The kind ────────────────────────────────────────────────────────────────
alter table public.mcp_actions drop constraint if exists mcp_actions_kind_check;
alter table public.mcp_actions add constraint mcp_actions_kind_check check (kind in (
  'issue', 'issue_and_send', 'send_email', 'send_reminder', 'storno', 'cancel', 'delete', 'bookamat_sync', 'book_expenses'));

-- ─── The policy never lets Claude confirm a batch ────────────────────────────
-- The app's policy editor never writes the kind (it lists ACTION_KINDS, src/lib/mcp/types.ts);
-- one written another way is dropped here. A Claude session cannot change the policy anyway
-- (settings_mcp_guard, MI040); this runs as the SQL editor's role.
update public.settings set mcp_confirm_policy = mcp_confirm_policy - 'book_expenses'
where mcp_confirm_policy ->> 'book_expenses' = 'chat';

alter table public.settings drop constraint if exists settings_mcp_confirm_policy_check;
alter table public.settings add constraint settings_mcp_confirm_policy_check check (
  jsonb_typeof(mcp_confirm_policy) = 'object'
  and not jsonb_path_exists(mcp_confirm_policy, '$.* ? (@.type() != "string" || (@ != "app" && @ != "chat"))')
  and (mcp_confirm_policy ->> 'book_expenses') is distinct from 'chat');

-- ─── Preparing: a batch is always approved in Mado ───────────────────────────
-- Stores what Claude prepared. The channel comes from the owner's policy: 'chat' only when the
-- kind is set to 'chat' and the app did not force approval in Mado (an address not on the client
-- record, an action Claude Code's timeout could cut short). A batch of statement lines
-- ('book_expenses') is approved in Mado whatever the app and the policy say.
create or replace function public.mcp_create_action(
  p_handle_hash text,
  p_kind        text,
  p_args        jsonb,
  p_args_hash   text,
  p_fingerprint text,
  p_label       text,
  p_preview     jsonb,
  p_force_app   boolean
)
returns table (id uuid, approval text, expires_at timestamptz)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_grant    uuid := public.mcp_session_grant();
  v_approval text;
  v_row      public.mcp_actions%rowtype;
begin
  if v_grant is null or not public.is_app_user() then
    raise exception using errcode = 'MI042', message = 'Only a Claude connection can prepare actions.';
  end if;

  -- What never ran goes after a week, what ran stays on record for 90 days.
  delete from public.mcp_actions a
  where a.grant_id = v_grant
    and ((a.status in ('pending', 'rejected') and a.created_at < now() - interval '7 days')
      or a.created_at < now() - interval '90 days');

  if (select count(*) from public.mcp_actions a
      where a.grant_id = v_grant and a.status = 'pending' and a.expires_at > now()) >= 20 then
    raise exception using message = 'too_many_pending';
  end if;

  v_approval := case
    when p_kind = 'book_expenses' then 'app'
    when coalesce(p_force_app, true) then 'app'
    when coalesce((select s.mcp_confirm_policy ->> p_kind from public.settings s limit 1), 'app') = 'chat' then 'chat'
    else 'app' end;

  insert into public.mcp_actions (handle_hash, grant_id, kind, args, args_hash, fingerprint, label, preview, approval, expires_at)
  values (p_handle_hash, v_grant, p_kind, p_args, p_args_hash, p_fingerprint, p_label, coalesce(p_preview, '{}'), v_approval, now() + interval '15 minutes')
  returning * into v_row;

  return query select v_row.id, v_row.approval, v_row.expires_at;
end;
$$;

-- ─── Claude never runs a batch ───────────────────────────────────────────────
-- Claude runs a 'chat' action: only the grant that prepared it, only once, only while pending
-- and unexpired, and only while the owner's policy still lets Claude confirm its kind. A kind
-- switched back to approval in Mado since moves the pending action there: its approval becomes
-- 'app', nothing is claimed and no row is returned (raising would undo the move), so the app
-- answers with the approval link. A batch of statement lines ('book_expenses') is never claimed
-- here: one found as 'chat' is moved to Mado the same way.
create or replace function public.mcp_claim_action(p_handle_hash text)
returns setof public.mcp_actions
language plpgsql security definer
set search_path = ''
as $$
declare
  v_grant uuid := public.mcp_session_grant();
  v_row   public.mcp_actions%rowtype;
begin
  if v_grant is not null and public.is_app_user() then
    update public.mcp_actions a set approval = 'app'
    where a.handle_hash = p_handle_hash and a.grant_id = v_grant and a.approval = 'chat'
      and a.status = 'pending' and a.expires_at > now()
      and (a.kind = 'book_expenses'
        or coalesce((select s.mcp_confirm_policy ->> a.kind from public.settings s limit 1), 'app') <> 'chat');
    if found then return; end if;

    update public.mcp_actions a set
      status = 'running', claimed_at = now(), claimed_via = 'chat', claimed_session = public.mcp_jwt_session_id()
    where a.handle_hash = p_handle_hash and a.grant_id = v_grant and a.approval = 'chat'
      and a.kind <> 'book_expenses'
      and a.status = 'pending' and a.expires_at > now()
    returning * into v_row;
  end if;
  if v_row.id is null then
    raise exception using errcode = 'MI041', message = 'The action is unknown, expired, already used or not executable here.';
  end if;
  return next v_row;
end;
$$;

-- ─── Approving a batch always needs a fresh code ─────────────────────────────
-- The owner approves in Mado: never from a Claude session, and with mcp_approval_totp on only
-- with an authenticator code entered in the last five minutes. A batch of statement lines
-- ('book_expenses') needs that code also with mcp_approval_totp off: a click in the owner's
-- signed-in browser alone, by the owner or by an agent acting there, books nothing. What a revoked
-- connection prepared (refresh-token reuse revokes it as theft) can only be rejected.
create or replace function public.mcp_approve_action(p_id uuid)
returns setof public.mcp_actions
language plpgsql security definer
set search_path = ''
as $$
declare
  v_claims jsonb := auth.jwt();
  v_kind   text;
  v_row    public.mcp_actions%rowtype;
begin
  if not public.is_app_user() or public.is_mcp_session() or public.mcp_jwt_session_id() is null then
    raise exception using errcode = 'MI041', message = 'The action is unknown, expired, already used or not executable here.';
  end if;

  select a.kind into v_kind from public.mcp_actions a where a.id = p_id;
  if (v_kind = 'book_expenses' or coalesce((select s.mcp_approval_totp from public.settings s limit 1), true)) and not exists (
    select 1
    from jsonb_array_elements(case when jsonb_typeof(v_claims -> 'amr') = 'array' then v_claims -> 'amr' else '[]'::jsonb end) e
    where e ->> 'method' = 'totp'
      and case when (e ->> 'timestamp') ~ '^[0-9]+(\.[0-9]+)?$' then (e ->> 'timestamp')::numeric end
        >= extract(epoch from now()) - 300
  ) then
    raise exception using errcode = 'MI043', message = 'Approving needs a fresh authenticator code.';
  end if;

  update public.mcp_actions a set
    status = 'running', claimed_at = now(), claimed_via = 'app', claimed_session = public.mcp_jwt_session_id()
  where a.id = p_id and a.status = 'pending' and a.expires_at > now()
    and exists (select 1 from public.mcp_grants g where g.id = a.grant_id and g.revoked_at is null)
  returning * into v_row;
  if v_row.id is null then
    raise exception using errcode = 'MI041', message = 'The action is unknown, expired, already used or not executable here.';
  end if;
  return next v_row;
end;
$$;
