-- PR 9c „KI-Vorschläge“: Claude's suggestion for a statement line no Buchungsregel covers, and the
-- owner's vendor hints. Run once in the SQL editor of Mado's project, after
-- 20261118_receipts.sql; it can be run again.
--  - bank_lines.ai_answer: Claude's last answer for the line as it came (the model, when, a hash
--    of what it was given, the structured answer or the error). The guards are not stored: they
--    run each time the row is built, so a new Buchungsregel, vendor hint or account list applies
--    without asking Claude again (lib/expenses/classifier-guards.ts).
--  - settings.vendor_hints: the owner's „Lieferanten-Hinweise (KI)“, a list of
--    { prefix, name, country, note } (decision D17). Claude reads them, and the first prefix found
--    in a line's payee gives the guards its country.
-- The guard bank_lines_booking_guard (20261117) is unchanged: a booked line's answer stays as it is.

alter table bank_lines add column if not exists ai_answer jsonb;
alter table settings add column if not exists vendor_hints jsonb not null default '[]'::jsonb;
