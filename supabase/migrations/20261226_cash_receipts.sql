-- „Bar“: receipts paid in cash, booked in Bookamat from the phone („Belege“). Run once in the SQL
-- editor of Mado's project, after 20261118_receipts.sql; it can be run again. All or nothing.
--
-- RUN IT BEFORE THE MERGE. Without it everything else works as before, and „bar buchen“ says that
-- the database is not ready.
--
--  - cash_receipts: a cash receipt that is booked or being booked, as it was confirmed on the phone.
--    Until then its photo lies in the inbox of the private 'receipts' bucket like any other
--    (src/lib/expenses/inbox-files.ts); once booked, at cash/<id>.jpg there.
--  - bookamat_bookings: a booking is one document's, one statement line's or one cash receipt's.
--  - receipt_claims: a photo is on one statement line or is one cash receipt, never both.
--  - cash_receipts_booking_guard: one booked, or with a booking attempt open, stays as it is.
-- Statement lines and Mado's own sync book as before. Mirrored in supabase/schema.sql;
-- supabase/tests/cash_receipts_guards.sql checks it and rolls back.

begin;
-- A table in use: nothing changes, run it again
set local lock_timeout = '5s';

-- ─── Cash receipts ───────────────────────────────────────────────────────────
create table if not exists cash_receipts (
  id                uuid primary key default uuid_generate_v4(),
  sha256            text not null unique check (sha256 ~ '^[0-9a-f]{64}$'),
  -- Where the photo lay in the inbox: the name the phone knows it by, and goes back to
  path              text not null,
  paid_on           date not null,
  -- Euros paid, the tip included
  total             numeric(12,2) not null check (total > 0),
  -- What Mado read of the photo, and what the owner confirmed: the two files beside it in the inbox
  read              jsonb,
  data              jsonb not null,
  status            text not null default 'open' check (status in ('open','booked')),
  bookamat_claim    timestamptz,
  bookamat_pending  jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

alter table cash_receipts enable row level security;
drop policy if exists "owner" on cash_receipts;
create policy "owner" on cash_receipts for all to authenticated using (is_app_user()) with check (is_app_user());
-- Not every Supabase project grants a new table by itself
grant select, insert, update, delete on cash_receipts to authenticated, service_role;

-- ─── The ledger ──────────────────────────────────────────────────────────────
alter table bookamat_bookings add column if not exists cash_receipt_id uuid references cash_receipts(id);
alter table bookamat_bookings drop constraint if exists bookamat_bookings_source_check;
alter table bookamat_bookings add constraint bookamat_bookings_source_check check (
  num_nonnulls(document_id, bank_line_id, cash_receipt_id) = 1
  and (document_id is null or kind in ('income','refund'))
  and (bank_line_id is null or (kind in ('expense','bank_income') and payment_id is null))
  and (cash_receipt_id is null or (kind = 'expense' and payment_id is null))
);
create unique index if not exists bookamat_bookings_cash_receipt_key
  on bookamat_bookings (cash_receipt_id) where cash_receipt_id is not null;

-- ─── One photo, one holder ───────────────────────────────────────────────────
alter table receipt_claims alter column bank_line_id drop not null;
alter table receipt_claims add column if not exists cash_receipt_id uuid references cash_receipts(id) on delete cascade;
alter table receipt_claims drop constraint if exists receipt_claims_holder_check;
alter table receipt_claims add constraint receipt_claims_holder_check check (num_nonnulls(bank_line_id, cash_receipt_id) = 1);
create unique index if not exists receipt_claims_cash_receipt_key
  on receipt_claims (cash_receipt_id) where cash_receipt_id is not null;

-- The key as shaKey() writes it (src/lib/expenses/receipt-match.ts). A photo a line holds: 23505, no row
create or replace function cash_receipts_claim()
returns trigger language plpgsql as $$
begin
  insert into receipt_claims (key, cash_receipt_id, label) values ('sha:' || new.sha256, new.id, 'einem Barbeleg');
  return null;
end;
$$;
drop trigger if exists cash_receipts_claim on cash_receipts;
create trigger cash_receipts_claim
  after insert on cash_receipts
  for each row execute function cash_receipts_claim();

-- ─── A booked cash receipt stays as it was booked ────────────────────────────
create or replace function cash_receipts_booking_guard()
returns trigger language plpgsql as $$
declare
  booked text;
begin
  select b.booking_id into booked from bookamat_bookings b where b.cash_receipt_id = old.id limit 1;
  if tg_op = 'UPDATE' then
    new.updated_at := now();
    if (new.sha256, new.path, new.paid_on, new.total, new.read, new.data) is distinct from (old.sha256, old.path, old.paid_on, old.total, old.read, old.data) then
      raise exception 'A cash receipt stays as it was confirmed.';
    end if;
    if new.status = old.status then return new; end if;
    if new.status = 'booked' then
      if booked is null then raise exception 'A cash receipt is marked booked only once its booking is recorded.'; end if;
      -- The booking sets the status and clears its journal in one update
      if new.bookamat_pending is null then return new; end if;
    end if;
  end if;
  -- Opened again, or deleted
  if old.bookamat_pending is not null or old.bookamat_claim > now() - interval '3 minutes' then
    raise exception using errcode = 'MI053',
      message = 'A Bookamat booking of this cash receipt is not settled yet. Look it up in Bookamat first.';
  end if;
  if booked is not null then
    raise exception using errcode = 'MI052', detail = booked,
      message = format('This cash receipt is booked in Bookamat (#%s). Delete the booking there and use "Buchung vergessen" first.', booked);
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
drop trigger if exists cash_receipts_booking_guard on cash_receipts;
create trigger cash_receipts_booking_guard
  before update or delete on cash_receipts
  for each row execute function cash_receipts_booking_guard();

notify pgrst, 'reload schema';
commit;
select 'Bar: Datenbank bereit' as ergebnis;
