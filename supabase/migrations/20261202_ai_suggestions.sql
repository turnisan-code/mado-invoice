-- PR 9c „KI-Vorschläge“: Claude's suggestion for a statement line no Buchungsregel covers, and the
-- owner's vendor hints. Run once in the SQL editor of Mado's project, after
-- 20261118_receipts.sql; it can be run again.
--
-- RUN IT BEFORE THE MERGE. Every read of the statement selects bank_lines.ai_answer and
-- bank_lines.ai_claim (lib/expenses/statement.ts LINE_SELECT, lib/expenses/lines.ts LINE_COLUMNS),
-- and every read of the settings for the statement selects settings.vendor_hints
-- (lib/expenses/input.ts LINE_SETTINGS_COLUMNS). Deployed without these columns, the
-- „Kontoauszug“ page, the booking and „KI fragen“ all fail.
--
--  - bank_lines.ai_answer: Claude's last answer for the line as it came (the model, when, a hash
--    of what it was given, the structured answer or the error, and how many asks in a row
--    failed). The guards are not stored: they run each time the row is built, so a new
--    Buchungsregel, vendor hint or account list applies without asking Claude again
--    (lib/expenses/classifier-guards.ts).
--  - bank_lines.ai_claim: one ask at a time per line (lib/expenses/classify.ts). Set when an ask
--    starts, cleared when it ends; an ask whose claim is older than 90 seconds is taken as gone.
--  - settings.vendor_hints: the owner's „Lieferanten-Hinweise (KI)“, a list of
--    { prefix, name, country, note } (decision D17). Claude reads them, and the first prefix found
--    in a line's payee gives the guards its country. Left empty, Bookmatic's built-in list applies
--    (lib/expenses/vendor-hints.ts DEFAULT_VENDOR_HINTS).
-- The guard bank_lines_booking_guard (20261117) is unchanged: a booked line's answer stays as it is.

alter table bank_lines add column if not exists ai_answer jsonb;
alter table bank_lines add column if not exists ai_claim timestamptz;
alter table settings add column if not exists vendor_hints jsonb not null default '[]'::jsonb;
