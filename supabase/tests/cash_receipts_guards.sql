-- Checks the database rules for receipts paid in cash (supabase/migrations/20261226_cash_receipts.sql):
-- one photo, one holder; booked only with its booking in the ledger; unchanged while a booking of it
-- is open and once it is booked; „Buchung vergessen“ frees the photo; statement lines as before.
-- Run it in the Supabase SQL editor (postgres role) after the migration. The owner must be in
-- app_users. Everything happens in one transaction that is rolled back, so nothing stays behind.
-- The first failed check stops the script with "FAIL <check>"; a clean run ends with the row
-- 'all cash receipt guard checks passed', selected after the rollback so the SQL editor shows it.

begin;

create function public.cash_test_ok(p_label text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'FAIL %', p_label; end if;
  raise notice 'ok   %', p_label;
end $$;

-- p_expected is a SQLSTATE (MI052, 23505, …).
create function public.cash_test_raises(p_label text, p_sql text, p_expected text) returns void language plpgsql as $$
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
  if v_state <> p_expected then raise exception 'FAIL %: expected %, got % (%)', p_label, p_expected, v_state, v_msg; end if;
  raise notice 'ok   % (%)', p_label, v_state;
end $$;
grant execute on function public.cash_test_ok(text, boolean), public.cash_test_raises(text, text, text) to anon, authenticated;

select set_config('request.jwt.claims', json_build_object('sub', (select user_id from public.app_users limit 1), 'role', 'authenticated', 'aal', 'aal2')::text, true);
set local role authenticated;

-- A = a cash receipt, B = a statement line; made-up photos aaa…, bbb…, ccc…
insert into cash_receipts (id, sha256, path, paid_on, total, read, data) values
  ('00000000-0000-4000-8000-00000000000a', repeat('a', 64), 'inbox/aaaaaaaaaaaaaaaa-foto-karte.jpg', '2026-12-01', 12.50, '{"merchant":"Musterladen"}', '{"v":1}');
insert into bank_lines (id, line_key, cells, booked_on, amount) values
  ('00000000-0000-4000-8000-00000000000b', 'cash-test-1', '{}', '2026-12-02', -12.50),
  ('00000000-0000-4000-8000-00000000000c', 'cash-test-2', '{}', '2026-12-02', -7.00);

-- ─── One photo, one holder ───────────────────────────────────────────────────
select cash_test_ok('its photo is claimed', (select count(*) = 1 from receipt_claims where key = 'sha:' || repeat('a', 64) and cash_receipt_id = '00000000-0000-4000-8000-00000000000a' and bank_line_id is null and label = 'einem Barbeleg'));
select cash_test_raises('the same photo twice', $$insert into cash_receipts (sha256, path, paid_on, total, data) values (repeat('a', 64), 'inbox/aaaaaaaaaaaaaaaa-foto-karte.jpg', '2026-12-01', 12.50, '{}')$$, '23505');
select cash_test_ok('a line does not take it', set_line_receipt('00000000-0000-4000-8000-00000000000b', null, null, false, array['sha:' || repeat('a', 64)], 'x', 'p', 'n', null, null) = '{"status":"held","label":""}'::jsonb);
select cash_test_ok('the line is as it was', (select receipt_path is null from bank_lines where line_key = 'cash-test-1'));
select cash_test_ok('a line takes another photo', set_line_receipt('00000000-0000-4000-8000-00000000000b', null, null, false, array['sha:' || repeat('b', 64)], 'Musterladen', 'p', 'n', null, null) ->> 'status' = 'ok');
select cash_test_ok('another line does not take that one, and is told whose it is', set_line_receipt('00000000-0000-4000-8000-00000000000c', null, null, false, array['sha:' || repeat('b', 64)], 'x', 'p', 'n', null, null) = '{"status":"held","label":"Musterladen"}'::jsonb);
select cash_test_raises('a photo on a line is no cash receipt', $$insert into cash_receipts (sha256, path, paid_on, total, data) values (repeat('b', 64), 'inbox/bbbbbbbbbbbbbbbb-foto-karte.jpg', '2026-12-01', 12.50, '{}')$$, '23505');
select cash_test_ok('… and no row of it stays', (select count(*) = 0 from cash_receipts where sha256 = repeat('b', 64)));
select cash_test_raises('a claim with two holders', $$insert into receipt_claims (key, bank_line_id, cash_receipt_id) values ('x', '00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-00000000000a')$$, '23514');
select cash_test_raises('a claim without a holder', $$insert into receipt_claims (key) values ('x')$$, '23514');

-- ─── An attempt runs, or its outcome is open ─────────────────────────────────
select cash_test_raises('a total of 0', $$insert into cash_receipts (sha256, path, paid_on, total, data) values (repeat('c', 64), 'inbox/cccccccccccccccc-foto-karte.jpg', '2026-12-01', 0, '{}')$$, '23514');
select cash_test_raises('its total changed', $$update cash_receipts set total = 13 where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('its day changed', $$update cash_receipts set paid_on = '2026-12-02' where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('its photo changed', $$update cash_receipts set sha256 = repeat('d', 64) where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('its place in the inbox changed', $$update cash_receipts set path = 'inbox/dddddddddddddddd-foto-karte.jpg' where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('what was read changed', $$update cash_receipts set read = null where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('what was entered changed', $$update cash_receipts set data = '{"v":2}' where sha256 = repeat('a', 64)$$, 'P0001');
update cash_receipts set bookamat_claim = now() where sha256 = repeat('a', 64);
select cash_test_raises('deleted while a booking of it runs', $$delete from cash_receipts where sha256 = repeat('a', 64)$$, 'MI053');
update cash_receipts set bookamat_claim = now() - interval '4 minutes', bookamat_pending = '{"title":"t"}' where sha256 = repeat('a', 64);
select cash_test_raises('deleted while an attempt is open', $$delete from cash_receipts where sha256 = repeat('a', 64)$$, 'MI053');
select cash_test_raises('marked booked beside the open attempt', $$update cash_receipts set status = 'booked' where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('marked booked without a booking', $$update cash_receipts set status = 'booked', bookamat_pending = null, bookamat_claim = null where sha256 = repeat('a', 64)$$, 'P0001');

-- ─── Booked ──────────────────────────────────────────────────────────────────
select cash_test_raises('a cash receipt is an expense', $$insert into bookamat_bookings (cash_receipt_id, year, booking_id, amount, kind) values ('00000000-0000-4000-8000-00000000000a', 2026, 'cash-test-0', -12.50, 'bank_income')$$, '23514');
select cash_test_raises('a booking has one source', $$insert into bookamat_bookings (cash_receipt_id, bank_line_id, year, booking_id, amount, kind) values ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b', 2026, 'cash-test-0', -12.50, 'expense')$$, '23514');
select cash_test_raises('… and never none', $$insert into bookamat_bookings (year, booking_id, amount, kind) values (2026, 'cash-test-0', -12.50, 'expense')$$, '23514');
insert into bookamat_bookings (cash_receipt_id, year, booking_id, amount, kind, booked_on) values ('00000000-0000-4000-8000-00000000000a', 2026, 'cash-test-1', -12.50, 'expense', '2026-12-01');
select cash_test_raises('marked booked with its attempt still open', $$update cash_receipts set status = 'booked' where sha256 = repeat('a', 64)$$, 'MI053');
update cash_receipts set status = 'booked', bookamat_pending = null, bookamat_claim = null where sha256 = repeat('a', 64);
select cash_test_raises('booked twice', $$insert into bookamat_bookings (cash_receipt_id, year, booking_id, amount, kind) values ('00000000-0000-4000-8000-00000000000a', 2026, 'cash-test-2', -12.50, 'expense')$$, '23505');
select cash_test_raises('changed once booked', $$update cash_receipts set data = '{"v":2}' where sha256 = repeat('a', 64)$$, 'P0001');
select cash_test_raises('opened again while the ledger has its booking', $$update cash_receipts set status = 'open' where sha256 = repeat('a', 64)$$, 'MI052');
select cash_test_raises('deleted once booked', $$delete from cash_receipts where sha256 = repeat('a', 64)$$, 'MI052');
select cash_test_raises('the same Bookamat booking on a line', $$insert into bookamat_bookings (bank_line_id, year, booking_id, amount, kind) values ('00000000-0000-4000-8000-00000000000b', 2026, 'cash-test-1', -12.50, 'expense')$$, '23505');

-- ─── „Buchung vergessen“, and a row whose booking never began ────────────────
delete from bookamat_bookings where cash_receipt_id = '00000000-0000-4000-8000-00000000000a';
update cash_receipts set status = 'open' where sha256 = repeat('a', 64);
delete from cash_receipts where sha256 = repeat('a', 64);
select cash_test_ok('its photo is free again', (select count(*) = 0 from receipt_claims where key = 'sha:' || repeat('a', 64)));
select cash_test_ok('… also for a line', set_line_receipt('00000000-0000-4000-8000-00000000000c', null, null, false, array['sha:' || repeat('a', 64)], 'x', 'p', 'n', null, null) ->> 'status' = 'ok');
insert into cash_receipts (sha256, path, paid_on, total, data, bookamat_claim) values (repeat('c', 64), 'inbox/cccccccccccccccc-foto-karte.jpg', '2026-12-01', 5, '{}', now() - interval '4 minutes');
delete from cash_receipts where sha256 = repeat('c', 64);
select cash_test_ok('a row left without an attempt goes', (select count(*) = 0 from cash_receipts where sha256 = repeat('c', 64)));

-- ─── A statement line books as before ────────────────────────────────────────
update bank_lines set bookamat_claim = now(), bookamat_pending = '{"title":"t"}' where line_key = 'cash-test-1';
select cash_test_raises('a line with an open attempt', $$update bank_lines set status = 'skipped' where line_key = 'cash-test-1'$$, 'MI051');
insert into bookamat_bookings (bank_line_id, year, booking_id, amount, kind, booked_on) values ('00000000-0000-4000-8000-00000000000b', 2026, 'cash-test-3', -12.50, 'expense', '2026-12-02');
update bank_lines set status = 'booked', bookamat_pending = null, bookamat_claim = null where line_key = 'cash-test-1';
select cash_test_raises('a booked line', $$update bank_lines set status = 'open' where line_key = 'cash-test-1'$$, 'MI050');
select cash_test_raises('a line booked twice', $$insert into bookamat_bookings (bank_line_id, year, booking_id, amount, kind) values ('00000000-0000-4000-8000-00000000000b', 2026, 'cash-test-4', -12.50, 'expense')$$, '23505');
insert into bookamat_bookings (bank_line_id, year, booking_id, amount, kind, booked_on) values ('00000000-0000-4000-8000-00000000000c', 2026, 'cash-test-5', 7.00, 'bank_income', '2026-12-02');

-- ─── The owner only, with their second factor ────────────────────────────────
insert into cash_receipts (sha256, path, paid_on, total, data) values (repeat('d', 64), 'inbox/dddddddddddddddd-foto-karte.jpg', '2026-12-01', 5, '{}');
select set_config('request.jwt.claims', (current_setting('request.jwt.claims')::jsonb || '{"aal":"aal1"}')::text, true);
select cash_test_ok('not without the second factor', (select count(*) = 0 from cash_receipts));
select cash_test_raises('… nor written', $$insert into cash_receipts (sha256, path, paid_on, total, data) values (repeat('e', 64), 'inbox/eeeeeeeeeeeeeeee-foto-karte.jpg', '2026-12-01', 5, '{}')$$, '42501');
reset role;
-- Not every project grants a new table by itself: with the right to read, the policy alone decides
grant select on cash_receipts to anon;
set local role anon;
select cash_test_ok('nor by others', (select count(*) = 0 from cash_receipts));

reset role;
rollback;

select 'all cash receipt guard checks passed' as result;
