# Mado Invoice

Quotes, invoices and credit notes for one Austrian freelancer (VAT-registered, Ist-Besteuerung,
EUR only): numbered issuing with a frozen PDF, client portal, payment reminders (Mahnungen),
recurring invoices, bank-statement import, e-invoices (ebInterface, Peppol UBL), Gmail and
Google Drive, and booking export to Bookamat, which stays the bookkeeping system. A wrong issued
invoice is cancelled with a Storno credit note. The UI switches between German and English;
each document (PDF, portal, email, e-invoice) uses its own language.

## Stack

Next.js 16 (App Router, React 19, TypeScript, Tailwind 4), Supabase (Postgres with row-level
security, Auth, Storage), `@react-pdf/renderer`, deployed on Vercel with Vercel Cron.

This Next.js version differs from older ones (for example `src/proxy.ts` instead of middleware).
Read the guides in `node_modules/next/dist/docs/` before changing Next-specific code.

## Setup

1. `npm install`
2. Copy `.env.example` to `.env.local` and fill it in (see [Environment](#environment)).
3. Create the database (see [Database](#database)).
4. Configure Supabase Auth (see [Supabase Auth](#supabase-auth)) and create the owner account
   under Authentication → Users. Then run the `insert into app_users ...` line from
   `supabase/schema.sql`: only users listed in `app_users` can read or change data.
5. `npm run dev` and sign in at <http://localhost:3000/login>. Fill in Settings (company,
   address, UID, IBAN) before issuing the first document.

## Environment

All keys are listed in `.env.example`; on Vercel set the same keys in the project settings.

| Variable | Used for |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL (Project Settings → API). Shipped to the browser. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon key. Shipped to the browser; data access is enforced by RLS (`is_app_user()`). |
| `SUPABASE_SERVICE_ROLE_KEY` | Server only. Bypasses RLS for the client portal, the two crons and the Claude connector (its sign-in at consent, OAuth codes and tokens, connections and request log; Claude's own queries run as the owner under RLS). |
| `CRON_SECRET` | Bearer token Vercel Cron sends; both cron routes refuse to run without it. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth client for Gmail (sending, and reading the Belege of the statement's debits) and the Drive archive. |
| `ANTHROPIC_API_KEY` | Server only. Claude Opus 5.6 reads the receipt PDFs a Gmail search finds and those uploaded on a line, dropped under „Belege ablegen“ (Kontoauszug → Ausgaben) or photographed under „Belege“; the files go to Anthropic's API. Without it receipts are found and listed but not read, and the page says so. Opus 5.6 needs 30-day data retention on the key's Anthropic organization and workspace: under zero data retention every read and KI-Vorschlag fails (HTTP 400), unless Anthropic has authorized the organization for Opus 5.6. |
| `NEXT_PUBLIC_APP_URL` | Public origin, no trailing slash (`http://localhost:3000` locally). Builds the OAuth redirect, links in emails and the Claude connector's URLs. |
| `MCP_SECRET` | Server only. Secret of the Claude connector, at least 32 random bytes in base64 (`openssl rand -base64 48`). Changing it disconnects Claude. |

`NODE_ENV` is set by Next.js itself; do not set it.

## Database

Run SQL in the Supabase SQL editor (the storage policies need the `postgres` role).

- **New, empty project:** run `supabase/schema.sql` once. It is a snapshot of the current schema:
  tables, RPCs (`issue_document`, `create_credit_note`, `convert_quote_to_invoice`, …), RLS pinned
  to `app_users`, the public `logos` bucket, the private `documents` bucket for frozen PDFs and
  the private `receipts` bucket for the Belege of statement lines (uploaded on the Kontoauszug page,
  photographed on the phone or copied from Gmail) and for the receipts booked as paid in cash (`cash/`).
  The settings table holds exactly one row (`settings_singleton`).
- **Existing database:** run the files in `supabase/migrations/` that are not applied yet, in
  filename order (they are dated, e.g. `20261030_lifecycle.sql` before `20261031_editor.sql`).
  A database from before October 2026 starts at the four `20261019_*` files: they create
  `app_users`, `is_app_user()` and `replace_document_items`, which everything after relies on.
  Then `20261020_schema_alignment.sql` and the rest in filename order. From `20261019_*` on each
  file can be run again (`create table if not exists`, `create or replace`,
  `drop policy if exists`), but only together with every later file, in order: later files change
  some function signatures and return types (e.g. `convert_quote_to_invoice`, `catalogue_usage`),
  so re-running an older file on its own can fail or leave an old overload behind until the later
  files run again. `supabase/add_reminders.sql` and
  `BOOKAMAT_MIGRATION.sql` are history and are never run on their own.
- A new migration also updates `supabase/schema.sql`, so both stay in step. A function that is
  redefined starts from its latest definition (later files win).
- A page's reads throw when they fail (`.throwOnError()`), so the page says that it could not be
  loaded and offers „Erneut versuchen“. Taken as "no rows", a failed read said „Nicht gefunden“ for an
  invoice that is there, or left VAT out of the report. `page-reads.test.ts` holds every loader and
  page to it. A result told only once before such a reload is kept with `useShownOnce`.
- Next shows a page on Back and Forward as it was loaded. `src/lib/kept-pages.ts` notes what this tab
  saved, and a page older than the last save is loaded again when one comes back to it. A part that
  copies what was loaded into its own state goes into `<AsStored>`: a new load does not reach the
  copy, and the settings wrote an old IBAN back.
- A sorted read ends in a column that never ties (`id`, or an issued document's `number`). Rows that
  tie come back in any order, so invoices of one date swapped places from one load to the next.
  `list-order.test.ts` holds every read to it.
- Money, hours, clients and projects the page stores itself get their `id` there (`tryIds`, `newId`). An
  answer can get lost after the row was stored: pressed again, the button finds that row and stores no
  second one. To hours, clients and projects it writes only what was typed differently since. The payment
  “Bezahlt” records gets an `id` that follows from the invoice, the payments counted and how many the
  history says were recorded or removed (`closingPaymentId`): two requests at the same moment store it
  once, and a removed payment's `id` does not come back.
- The settings and a project write only what was changed in them (`changedOnly`), so a page left open
  doesn't put an old IBAN or hourly rate back. A client is written whole, because saving it confirms what
  Claude changed on it; its form starts from what is stored at that moment.

## Supabase Auth

Authentication → URL Configuration:

- **Site URL:** the value of `NEXT_PUBLIC_APP_URL`.
- **Redirect URLs:** `https://<your-app>/auth/callback` and, for local development,
  `http://localhost:3000/auth/callback`. Password-reset links land there and continue to
  `/reset-password`.
- Optional: in the “Reset password” email template, link to
  `{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=recovery&next=/reset-password`
  so the link also works in another browser or on another device than the one that asked for it.

Turn off public sign-ups (Authentication → Providers → Email); only the owner is listed in
`app_users` anyway. Two-factor sign-in (TOTP) is optional and set up under Account.

Mado asks the Auth server on every request who is signed in, the proxy first and then the page or the
request itself. When it fails or has said nothing after ten seconds (`CHECK_MS`; the Auth server gives a
request ten itself, and Vercel waits 25 s for the proxy), nobody is let in, but nobody is told to sign in
again either: a page offers „Erneut versuchen“, a request of the app gets the code `sign_in_unchecked`,
and a session that could not be renewed just then is kept (`src/app/auth/unchecked.ts`). An open page
renews its session itself and keeps it the same way. Without one it asks the database for nothing: as the
public it would change no row, get no error and say „Gespeichert“. „Abmelden“ takes the session off the
device even when the Auth server can't be told, and no other open tab keeps what its own renewal brings
later (`signOutHere`, all in `src/lib/supabase/client.ts`). One case is left open: a request of another
tab for which the proxy is renewing the session at that very moment sets the cookie again with its
answer.

## Google

Create an OAuth client (type “Web application”) in Google Cloud and register
`${NEXT_PUBLIC_APP_URL}/api/gmail/callback` as an authorized redirect URI. The app asks for
`gmail.send`, `gmail.readonly`, `userinfo.email` and `drive`. Connect the account and choose the
Drive folder in Settings → Google. Gmail read access finds the Belege of the statement's debits
(see [Kontoauszug](#kontoauszug-payments-and-expenses)); a connection made before it was asked for
asks once more: „neu verbinden“ under Einstellungen → Integrationen keeps the Drive folder,
„Trennen“ forgets it.

The PDF of each issued document goes into that folder under `<year>/<type>`: the year of the
document date, then `Invoices`, `Credit notes` or `Quotes` (`Rechnungen`, `Gutschriften`,
`Angebote` when the app is in German). A missing folder is created in the app's language, and an
existing one in either language is used, so switching the language never splits a year; where two
folders have the same name, the oldest is used. Drive files are never overwritten or moved: PDFs
uploaded before these folders existed stay in the Drive folder itself and still count as the
document's copy, so nothing is uploaded twice. When the account may not add folders to the chosen
folder, the PDF is saved in the chosen folder itself. Gmail attaches the same stored PDF; the
browser never sends one.

“Senden” tapped again because the first answer got lost sends nothing twice, nor the next level of a
reminder under the same text: an email from the editor is known by the id its history keeps, a
reminder by the last one recorded. Once the page is loaded anew that id is forgotten, and an email goes
out again; the history on the page then shows the first one.

## A document open in the editor

The editor saves two seconds after a change and writes only what was changed on that page. What another device, another
tab or Claude changed meanwhile stays, and the open page takes it over, field by field and line by line, and says so; it
looks at what is stored when the document is opened and when one comes back to it, at most every five seconds. A draft
issued elsewhere meanwhile takes nothing more: what was typed is offered under „Wiederherstellen“.

## Issued PDFs

Issuing stores the document's PDF once, in the `documents` bucket (the archive copy). Every later
copy is that file: the download in Mado, emails and reminders, the client portal, the Drive copy, the Bookamat
attachment, the PDF inside a Peppol e-invoice and the ZIP of a period's PDFs under Reports.
Before that the issue dialogs and what Claude prepares point out, and never refuse, a due date before the
document's own date or already over, and a business without its UID on an invoice of more than €10,000 with Austrian VAT
(§ 11 UStG; a final invoice counts with the whole service, before its deductions). The editor, the status menu
and Claude also point out a line with 0 % beside Austrian VAT whose reason stands neither in the invoice's lines nor
in its notes (the PDF footer is not read).

A cancelled document (an invoice cancelled by its Storno credit note, a cancelled quote) is shown
and sent with a red stamp across its first page, in the document's language: “STORNIERT” with
“Storno GS-… vom …” on an invoice, “CANCELLED” with “Cancelled by GS-… on …” in English (a quote
has no Storno, so only the first line), and a small line at the top of every further page. That
holds for the PDF opened or downloaded in Mado and the editor's preview, the portal's PDF (the
portal page also names the Storno under the status), an emailed PDF and the PDF inside a Peppol
e-invoice. The stamp is laid over the stored copy each time the PDF goes out
(`src/lib/pdf/stamp.ts`); the stored copy itself, the Drive copy, the Bookamat attachment and the
ZIP export stay exactly as issued. Should stamping fail, the PDF goes out unstamped and the server
log says so.

The PDFs print in Noto Sans, which has Latin, Greek and Cyrillic letters. A sign it lacks is spelled
with signs it has (`→` as `->`, `≤` as `<=`, `✓` as `[x]`), an emoji is left out, and anything else
(Hebrew, Chinese, `∞`) shows as `�`, in the editor's preview as in the issued PDF. Before
issuing, the editor and the page that approves what Claude prepared name the signs that go missing.
Emails and e-invoices keep the text as typed.

The PDF footer (Settings → PDF Footer) takes the variables of the document's email plus
`{{vat}}`. On a credit note the amounts (`{{total}}`, `{{subtotal}}`, `{{balance_due}}`,
`{{vat}}`) print with a minus, as the credit note's own totals do; the credit note email keeps them
positive.

## Claude connector

Claude (claude.ai on the web, desktop and mobile, and Claude Code) works with Mado through the MCP
server at `${NEXT_PUBLIC_APP_URL}/api/mcp`. Mado is its own sign-in server: connecting needs the
owner's password, the authenticator code (a verified TOTP factor is required) and then a fresh
code on the consent page. Each connection gets its own Supabase session, kept encrypted on the
server, so Claude only ever reads and writes what RLS lets the owner do. Claude edits drafts only;
issued documents are corrected with a Storno or a credit note. Issuing, sending, issuing and
sending a draft in one approval, reminders, Storno, cancelling, deleting and the Bookamat sync are
prepared by Claude and wait for the owner's approval.

Setup:

1. Supabase: leave Authentication → OAuth Server off (it is not used). Keep refresh-token
   rotation and reuse detection on, and set no session time-box or inactivity timeout shorter
   than a Claude connection should last. Keep the Email provider enabled: each connection is a
   server-side magic-link session, no email is sent.
2. Database: run `supabase/migrations/20261105_mcp.sql`, `20261105_mcp_drafts.sql` and
   `20261215_mcp_expenses.sql`, then `supabase/tests/mcp_guards.sql`,
   `supabase/tests/mcp_drafts_guards.sql` and `supabase/tests/mcp_expenses_guards.sql`. Each test
   rolls back on its own; the SQL editor shows the row `all MCP guard checks passed` (`all MCP
   draft guard checks passed`, `all MCP expense guard checks passed`), or the first failed check
   as an error (`FAIL …`). Where an earlier
   version of `20261105_mcp_drafts.sql` was applied (one without `clients.mcp_written_at`), the
   migration treats every client with an address Claude wrote, and every client created since the
   first Claude connection, as changed by Claude until the owner saves it. A change Claude made
   under that version to another client's name, company, VAT ID or terms alone left no trace:
   check and save the clients Claude worked on then.
3. Vercel: add `MCP_SECRET` (Production) and check that `NEXT_PUBLIC_APP_URL` is exactly the
   production origin without a trailing slash; redeploy. Locally, put both in `.env.local`.
4. Check the deployment: `curl -si -X POST https://<your-app>/api/mcp` answers 401 with
   `WWW-Authenticate: Bearer resource_metadata=...`, and
   `/.well-known/oauth-protected-resource/api/mcp` and `/.well-known/oauth-authorization-server`
   return their JSON documents.
5. claude.ai: Customize → Connectors → Add custom connector, name `Mado Invoice`, URL
   `https://<your-app>/api/mcp`, “Sign in now” with Claude's published identity. On Mado's consent
   page check that the client is Claude, choose the scopes, type a fresh authenticator code and
   approve. In the connector's tool permissions set `confirm_action` to “Needs approval”, never
   “Always allow”.
6. Claude Code: use the synced claude.ai connector, or
   `claude mcp add --transport http mado https://<your-app>/api/mcp` and `/mcp` → Authenticate
   (the consent page warns about the local redirect; that is expected). Never put
   `confirm_action` in a permission allow rule.
7. If signing in fails with “unknown client”, remove the connector and add it again with “Use
   your own OAuth client”, client ID `mado-claude`, no secret.

Approvals: by default every irreversible action is approved in Mado. Claude shows a link to
`/mcp/approve/<id>` with the summary; the page shows exactly what will happen and asks for a
current authenticator code. Pending approvals are also listed at `/mcp/approve` and under Account
→ Connected apps, where each action kind can be switched to “Confirm in Claude” (then the Claude
app's prompt is the only gate). Loosening these settings (a kind to “Confirm in Claude”, or the
approval code off) asks for a current authenticator code; tightening them does not. Whatever a kind
is set to, these are always approved in Mado:

- an email or reminder to an address that is not on the client record;
- one to an address Claude wrote onto a client (`create_client`, `update_client`), until the owner
  saves that client in Mado;
- one to an address on the client record that the owner has never emailed from Mado for that client;
- on Claude Code connections (and an own OAuth client, which has Claude Code's shorter time limit):
  a Bookamat sync, and issuing more than 3 documents at once;
- deleting the template of a recurring schedule. Claude cannot change what the template of any
  schedule bills (issuing automatically or creating drafts, active or paused alike: a schedule that
  creates drafts can be switched to issue them without the template being opened again); the
  owner sets up a new price in Mado (see “Crons”);
- a batch of bank statement lines to book (`prepare_expense_booking`, 9d): it is not among the
  kinds that can be switched, and it asks for a current authenticator code also with the approval
  code off (`20261215_mcp_expenses.sql`).

A client Claude created or changed (`create_client`, `update_client`, any field) also stays
unconfirmed until the owner saves it in Mado, and its page says so: meanwhile the automatic
reminders skip its invoices, the automatic Bookamat sync skips its documents, and a recurring
schedule that issues invoices automatically creates its invoices as drafts, each with the reason
in the cron log (or the warning of “Generate now”), since a Mahnung, a booking or an issued
invoice would carry the name, recipient block, VAT ID and payment terms Claude wrote. The schedule
checks the client again just before the number is taken and when the archive copy is rendered: a
change Claude makes while the invoice is being issued leaves it a draft, or, once numbered,
without an archive copy until the client is saved (the cron log says which). For the
same reason no archive copy (the frozen PDF of an issued document that has none yet, e.g. one
issued before archive copies existed) is rendered from such a client: downloads, emails and the
portal's PDF of that document fail with a notice until the client is saved (a copy already stored
at issue whose link to the document was not saved is still used), and the portal page
leaves the recipient block out. Addresses Claude wrote are skipped by the reminders on their own
as well (a client whose email Claude wrote gets none, a CC Claude wrote is left out, and until the
client is saved any address on it that is not plain ASCII, as the app cannot match it against the
marks for certain). The pages of its issued invoices, credit notes and quotes say so as well, with
a link to the client. A reminder sent from Gmail, a Storno, a Bookamat sync or an email with an
e-invoice that Claude prepares is refused for such a client until it is saved: the Mahnung prints
its name and address, the Storno credit note is archived with its name, address and VAT ID for
good, the bookings carry its name and VAT ID, the e-invoice its name, address, VAT ID and buyer
reference, and the approval page shows only its name. A change Claude makes to the client after
preparing one of these makes the approval page say so, with a link to the client, and the action
cannot run. A reminder only recorded as sent another way prints nothing of the client, so it is not
refused, and neither a change to the client nor the owner saving it stops it.
Issuing (also issue-and-send without an e-invoice) is not refused, as issuing for a
client Claude has just created is the usual way; the approval page then shows the recipient block
and VAT ID the document is numbered and archived with for good, and the buyer reference the PDF
prints from the client (or a credit note's invoice) when the draft has none of its own, each in
full, however long. A Peppol UBL downloaded in Mado for a document without an archive copy goes
without its PDF while such a client is not saved, and the download says why.

An invoice on which Claude recorded, changed or removed a payment, fee, Skonto, write-off or
applied credit (`record_payment`, `remove_payment`, `settle_balance`, `apply_credit_note`), and a
credit note on which it recorded or removed a refund (`record_refund`, `remove_payment`), stays
unconfirmed until the owner confirms its payments on its page (“Payments are correct”, “Refunds are
correct”; the notice shows whatever the status, also on a paid invoice). Confirming covers what the
page showed: should Claude change the payments again after the page was loaded, nothing is
confirmed and the page reloads with them; payments already confirmed in another tab or on another
device are said to be so. Meanwhile the automatic reminders skip the invoice and the automatic
Bookamat sync skips the document, each with the reason
in the cron log: removing a payment reopens a paid invoice or raises what is open, so the Mahnung
would ask the client, unattended, for money it paid, and a booking takes its date, its amount and
its account (bank or Kassa) from those rows (one booking per payment), so Claude's payments would become Bookamat
bookings no one approved (a write-off or Skonto alone makes an invoice paid, so bookable). No
archive copy is made of such a document either (downloads, emails and the portal's PDF of one that
has none yet fail with a notice), as the copy keeps the payments up to its issue date for good, and
its share link shows the issued total only, without the payments, the balance due, a paid or
overdue status and the payment details. Nor can Claude email such an invoice with an e-invoice
(`prepare_send_email` is refused, and a change after preparing is shown on the approval page with a
link to the invoice), as the e-invoice states the payments up to its issue date as already paid. A
credit note Claude applied to its invoice (`apply_credit_note`) is held the same way as the
invoice: the credit settles the credit note, and
the Bookamat sync books a credit note's refunds (what it did not credit). Where an earlier version of
`20261105_mcp_drafts.sql` was applied (no mark yet, or invoices only), the migration marks every
invoice and credit note with a payment or refund recorded or removed from a Claude connection
once; where any earlier version was applied, also every credit note applied from a Claude
connection.

While an action approved in Mado runs (issuing takes seconds per draft: the number, the PDF, the
Drive copy), Claude cannot change the documents it names, the invoice a credit note among them
corrects, their lines and payments, the advance and partial invoices a final invoice among them
deducts (no linking or unlinking one, no payment on one), or their clients: the database refuses
(MI046) until the action has finished, ten minutes after the approval at most. The run also
compares each draft, with its client, once more just before its number is taken, and an
issue-and-send the document and client before the email goes out; one that changed after the
approval stops the run there, what was issued before stays issued and the result lists the rest as
not issued. An action Claude confirms in chat runs on Claude's own connection, which the database
cannot tell apart from Claude's other changes, so there that comparison is the check. Once a
document is numbered (also a Storno credit note), its archive copy is made with the client as it was
when the action started (the owner's own issuing or Storno: when the number was taken) and only if
no payment was recorded on it from Claude since: a client Claude changes or a payment it records on
the document in the meantime (in parallel with an action confirmed in chat) leaves the document
without a copy until the owner saves the client or confirms the payments, and the result says so.
Likewise, an email's e-invoice is built as it is sent: should Claude have changed the client, or an
invoice's payments, since the action started, the email is not sent and the result says why (an
issue-and-send stays issued). A Bookamat sync stops before it books when Claude changed the client,
or the payments, since the action started. A reminder compares the invoice its Mahnung is rendered
from (lines, payments and, from Gmail, the client) with the approved state once more and stops on
any change, before anything is sent or the level moves.

One action runs at a time, approved in Mado or confirmed in chat. While one runs, Claude's
confirmation does not start another and an approval in Mado is refused (“Another action is still
running”; MI047); that action stays prepared, to be confirmed or approved again once the first has
finished (ten minutes after it started at most, should it have stopped without reporting back).
Two at once would get in each other's way: one confirmed in chat runs on Claude's own connection,
where the database refuses what it records while one approved in Mado holds the same invoice (the
email's sent date, the reminder's level, a credit note's credit), and the automatic reminders would
then send the same Mahnung again.

Issuing a credit note (also a Storno) applies it to the invoice it corrects; should that fail, the
toast in Mado, the approval page and Claude's result say so, and the credit note's page offers to
apply it.

An action prepared while its kind was set to “Confirm in Claude” moves to Mado when the kind is set
back to “Approve in Mado” before Claude confirms it. A prepared action expires after 15 minutes.

A quote's status is Claude's to set without an approval in Mado (`set_quote_status`, and
`convert_quote`, which accepts a sent quote), as the owner's or the client's decision it records:
the share link shows it at once and no longer takes the client's own answer, and a sent quote
never becomes sent again. Nothing is numbered, sent, booked or asked for by it. Both tools are
marked destructive, and their descriptions tell Claude to set a status only on the owner's word.

Each document's History marks the entries a Claude connection wrote with “via Claude” or “via
Claude Code” (“über Claude” in German); the database sets the mark from the session that wrote
the entry, whatever the writer sends. An action the owner approves in Mado runs as the owner and
has no mark; one confirmed in Claude's chat has it.

Disconnecting: Account → Connected apps → Revoke takes effect at once; what that connection
prepared can then only be rejected. Signing out in the sidebar ends only this device's session;
“Sign out everywhere” and removing the connector in Claude also disconnect Claude; so does a
password change, on Claude's next request. Limits per connection: an access token lasts 1 hour; the connection ends after 30 days without
use and after 90 days at most; 120 calls a minute and 3000 a day. An action a connection prepared
(its preview included) is kept for 90 days at most: the daily reminders run deletes older ones of
every connection.

## Reminders

Settings → Reminders sets the grace period, the interval, the highest level, the fee and the
interest rate. The daily run, or the reminder dialog on the invoice page, escalates an overdue
invoice level by level:

- level 1, the Zahlungserinnerung, asks for the open balance only: no fee and no interest;
- level 2, the 1. Mahnung, and every later level add the fee (Mahnspesen) and the late payment
  interest (Verzugszinsen) on the open balance for the days since the due date.

Every reminder sent from Gmail has the Mahnung and the invoice as issued attached, as its text says.
When one of the two PDFs cannot be made, nothing is sent and the level stays; the daily run tries
again the next day.

An invoice is overdue from the day after its due date. The daily run sets the status for every
invoice; when the due date of an issued invoice is changed in the editor, that invoice gets its
status (overdue or sent) right after the save, by the same rule. A paid or cancelled invoice is
never touched. When the due date of an open invoice moves to a later date that is today or later
(Vienna time), its reminders start over: the next one is a Zahlungserinnerung again, once the new
due date and the grace period have passed, and the invoice's history says so. A new due date that
is still in the past keeps the level. The reminders already sent stay listed. The editor saves
two seconds after a change, so a due date that stood only for a moment (a typo, arrow keys, an
extension taken back) starts the reminders over too: moving the due date back into the past before
another reminder went out brings the level reached and the date of the last reminder back, and the
history says so. That holds while the extended due date has not passed yet. Once it has passed (the
invoice was marked overdue again), only a due date set back to the one the reminders started over
from, or an earlier one, brings the level back; a later date that stood only for a moment in between
does not. Both need `supabase/migrations/20261107_dunning.sql` (the trigger
`documents_due_date_reminders`).

## Kontoauszug: payments and expenses

The **Kontoauszug** page (`/bank`, sidebar; `/invoices/import` leads there) reads a bank statement
once, in the browser (CAMT.053-XML, a CSV with its columns mapped, or easybank's CSV read
directly). The upload box and the dashboard („Kontoauszug bis …“) name the day of the newest line
stored so far, so the next export can start there; with several accounts read it is the one on the
invoices, or else the first business account with lines (`src/lib/expenses/read-until.ts`). Only
easybank's lines are stored.

- **Einnahmen** — the credits are matched to open invoices and recorded as payments once
  confirmed (Mado then books them in Bookamat, one booking per payment). Below them, **Andere
  Gutschriften**: the credits that pay no invoice, booked straight into Bookamat (a Privateinlage
  by its fixed rule, any other by hand); a refund of an expense is shown and not booked.
- **Ausgaben** — the debits, booked straight into Bookamat. A transfer to the owner's own account
  is a Privatentnahme by a fixed rule, a card issuer's settlement follows its own; a debit the
  Buchungsregeln recognise is booked on the rule's accounts; any other is filled in by hand
  (Steuerkonto, Vorsteuerkonto — only those Bookamat links to it —, rate, BA Betrag/USt, dates,
  UID, country, split lines — each booked at the row's BA Betrag and BA USt, a restaurant's at
  50 / 100). A Beleg can be uploaded per line (private `receipts` bucket) and is attached to the
  booking; „Beleg entfernen“ deletes nothing, it puts the Beleg back under „Belege ablegen“
  (a photo from the phone under „Belege“).
  „Ansehen“ opens a line's Beleg as Mado keeps it, uploaded or from Gmail
  (`GET /api/bank-lines/[id]/receipt`): a link of the bucket's, signed for ten minutes, since a Beleg
  can be larger than the 4.5 MB a Vercel function may answer.

Apart from receipts paid in cash („Bar“, below), expenses are booked from an easybank statement
only: its lines are stored in Mado (`bank_lines`, one row per line, keyed by the line as the bank
wrote it), so a line not booked today is still there tomorrow without the file, and what the owner
sets on a line is saved as it changes. Only the owner books them: from this page, or by approving in
Mado a batch Claude prepared (9d). Claude may prepare batches of up to 25 lines the page ticks by
itself („Bereit“: never a KI-Vorschlag, never a Buchungsregel's line in „Beleg fehlt“ or „Prüfen“,
never one without a Beleg that a photo under „Belege“ may belong to, also one taken before the
approval); the owner checks each batch in Mado and approves it with a current authenticator code, or
rejects it, and Mado books it with this page's own code (`bookLines`), each line only as approved and
without correcting a booking Bookamat refuses (`src/lib/expenses/batch.ts`). In the chat Claude reads
the open debits with `list_statement_lines` (each line as the page shows it, its state and whether it
can be batched, without IBANs, the bank's cells, receipt texts or Claude's stored answers) and
prepares a batch with `prepare_expense_booking` (`src/lib/mcp/tools/expenses.ts`).
Both need the connection's permission „Kontoauszug“ (`mado:statement`), the second also
„Endgültige Aktionen vorbereiten“ (`mado:irreversible`); a connection made before has it once
Claude is connected again and the owner keeps it ticked on the consent page. There is no daily
job for expenses, and nothing is booked from the chat. A Buchungsregel's Beleg is attached after
the post, as time allows: a rule's line without it, or with a Beleg from Gmail not
proven, is never ticked by itself nor batched, but the owner may tick and book it. Only the „Ohne
Beleg“ safety net (D15, below) makes the booking itself refuse a line without its Beleg.

**Belege aus Gmail.** A debit's receipt is searched in Gmail on Mado's Google connection, as
Bookmatic's Job 1 searched it (`src/lib/expenses/gmail*.ts`, `receipt-match.ts`):

- **Where:** the Buchungsregel's sender, else a payment service's (Paddle, Klarna, Stripe, PayPal),
  else the vendor's name; from ten days before the payment to three days after the bank date. An
  Amazon debit is also searched by its order number and Zahlungsreferenz (D23): after the rule's
  sender, or first without a rule; from 45 days before the payment to 90 days after the bank date.
- **When:** on „In Gmail suchen“ for a line, and by itself after a statement upload for the open
  debits from the switch-over date on, once per line (a line whose search only failed is tried
  again).
- **Read:** Claude Opus 5.6 reads at most four of the PDFs found (total, amount due, invoice number
  and date, the seller's UID, what the document is). The PDFs go to Anthropic's API, as do PDFs
  and photos uploaded on a line or dropped (D23, below).
- **Attached only when proven:** its total is the debit (gross, net of SPESEN, the amount due, or
  the foreign total on the card stamp), it carries no other line's invoice number, and it is no
  credit note, order confirmation or reminder. One attached without that proof shows „Beleg
  prüfen“ and is not ticked. What was found and not attached is listed under the line, with
  „Vorschau“ and „Anhängen“; the one attached opens with „Ansehen“.
- **One line per receipt:** `receipt_claims` holds each receipt by its Gmail part, its bytes and
  its sender's invoice number. One booked as paid in cash is held there too, so no line takes it as
  well. A copy goes into the `receipts` bucket, and the booking attaches that copy. A line's
  receipt and its claims change in one step (`set_line_receipt`), only while the line is open and
  as it was read; a booking claims its line only with the receipt it was prepared with.
- **Never searched:** own transfers, card settlements, credits, a line that names a Mado document,
  lines booked, skipped or with a booking attempt open, lines on an account Mado does not book or
  in another currency, and a line with a Beleg uploaded by hand.
- **„Probelauf“:** `POST /api/bank-lines/[id]/receipts` with `{ "dryRun": true }` searches and reads
  as a search does and keeps nothing.
- **Limits:** a line's search has the route's 60 s (later PDFs are left unread, and the line says
  so); PDFs over 10 MB or with more than 10 pages are not read.

**KI-Vorschläge.** A line that no Buchungsregel and no fixed rule books gets a suggestion from
Claude Opus 5.6, as Bookmatic's Job 1 made one (`src/lib/expenses/classifier*.ts`,
`income-classifier.ts`, ported from Bookmatic main with its tests):

- **What goes to Anthropic's API:**
  - for every line: its booking date, amount, payee's or payer's name and bank text (without the
    statement's own IBAN); the owner's name and UID; the year's Bookamat accounts; past bookings as
    examples;
  - for a debit, also: its receipt's text, the IBANs of the owner's other business accounts, up to
    12 Buchungsregeln as examples, and the vendor hints.

  The upload's privacy note says so (in full behind „Datenschutz“ in the file card).
- **Model (D25):** Claude Opus 5.6 at low effort, for the KI-Vorschläge and the PDF reader alike
  (`CLASSIFIER_MODEL`, `INCOME_CLASSIFIER_MODEL`, `PDF_READER_MODEL`), with the token limits set for
  Opus 5.5. An answer that never matched its schema („schema_enforcement_failed“) is asked once
  more, within the time the call was given and by its route's or Analyse's deadline
  (`src/lib/expenses/ai-call.ts` `withSchemaRetry`: no second try when the caller allows no retry or
  less than 5 s is left, 15 s for a PDF read in Analyse). The JSON is read from the answer's last
  text block. A KI-Vorschlag that misses again says „KI-Vorschlag nicht lesbar — Antwort der KI
  passte nicht zum Format“ and is asked again by itself like any failed ask; a PDF read that misses
  again is „nicht lesbar“ like any other failed read. Each suggestion keeps the model that gave it
  (with the refusal fallback, the fallback's own, for credits too); one asked before keeps its own.
- **Past bookings as examples:**
  - **Which ones:** from the last 12 months, the newest first. Mado asks each year's books those
    months touch for their newest bookings, the newest year first, until it has 50 for a debit or
    100 for a credit.
    - It leaves out deleted bookings after reading them, and fills the gap from the older year,
      not from the same year's next bookings.
    - Bookamat lists bookings oldest first unless asked, so Mado asks with `ordering=-date,-id`.
      Before December 2026 it didn't, and Claude was taught the year's first bookings.
  - **What Claude is taught:**
    - for a debit, the expense bookings among them;
    - for a credit, the first 10 income bookings among them.

    Neither teaches a booking whose Steuerkonto is on the other side. Claude sees each one's
    title, accounts, rates and country, but not its date or amount.
- **When:**
  - on „KI fragen“ for a line;
  - by itself, after a statement upload, for the open debits without a rule, from the
    switch-over date on, once the line's Gmail search has ended, one line at a time. A line the
    owner has decided (ticked, filled in, „ohne Beleg“) is left alone. A failed ask is tried again
    at most twice;
  - credits only on „KI fragen“.

  One ask per line runs at a time (`bank_lines.ai_claim`).
- **Bookamat read once per run:** the year's account lists and the past bookings that one ask
  reads are reused by the asks after it, whether automatic, „KI fragen“ or „Probelauf“. They stay
  reused for up to 10 minutes while the server stays warm. A read that fails isn't kept. So an
  account just added in Bookamat, or a booking just made, can take up to 10 minutes to reach
  Claude. Booking and the statement page always read the lists afresh, so the guards check each
  answer against the current lists.
- **Kept:** Claude's answer as it came (`bank_lines.ai_answer`, `20261202_ai_suggestions.sql`).
  Mado's restaurant guard (D21) and then Bookmatic's 14 guards, in its order, run every time the
  row is built, so a new rule, vendor hint or account list applies without asking again. An answer
  whose line changed (its cells, its year or the receipt text Claude read) shows no suggestion,
  only „KI-Vorschlag veraltet — erneut fragen“.
- **Never „Bereit“:** a row with Claude's suggestion shows:
  - „Unsicher“ on each field Claude was unsure of;
  - its reasoning;
  - the guards' notes.

  It is booked only once the owner ticks it. „Als Buchungsregel speichern“ makes a rule from the
  row (its accounts, rate, BA, country, UID and the receipt's sender), editable before saving.
- **„Ohne Beleg“ safety net (D15):** a debit without a Buchungsregel that books a business
  Steuerkonto needs a Beleg, or the owner's „Ohne Beleg buchen“, unless it pays the Finanzamt, the
  Sozialversicherung or rent (D22, below). Otherwise the booking refuses it, and it is posted only
  together with its Beleg. The fact guards check Buchungsregel rows too, as notes (D20).
- **No Beleg for the Finanzamt, the Sozialversicherung and rent (D22):** such a debit without a
  Buchungsregel is never „Beleg fehlt“. Neither the safety net nor Claude's answer
  (`requires_invoice`) asks for one, the „Ohne Beleg“ box is not shown, and the booking takes it
  without a Beleg (`src/lib/expenses/ai-answer.ts` `belegFree`).
  - Never paid by card: a card purchase, or a shop purchase PayPal or Klarna collect by Lastschrift
    („Ihr Einkauf bei …“), needs its Beleg, whoever the merchant.
  - Finanzamt and SVS: who is paid decides, never a purpose line. That is the account holder in the
    bank text, read from its start: the SVS by its name („Sozialvers…“) or its acronym alone, the
    Finanzamt by its name, its account „Wien 3/6/7/11/15 Schwechat Gerasd“ or its payment reference
    („2607/09+48210U“, U or E at the end). „Abgabenkonto“ or the reference elsewhere in the text
    count only where no payee can be read. A Steuerberater's „Vertretung Finanzamt“ or „Honorar
    Abgabenkonto“ and a firm like „SVS Mustertech GmbH“ still need their Beleg.
  - Rent: every Steuerkonto the line books, each split line's too, is a rent account („Miete“ as a
    word or at the end of a compound, or „Pacht“: „Miete und Pacht“, „Büromiete“; not
    „Mietwagen“, „Mietkauf“, „Leasing“, „Kfz-Miete“) or a private one. It is paid by transfer,
    Dauerauftrag or Lastschrift. Rent paid by card (gear hired in a shop) needs its Beleg, and so
    does a split with any other business line.
  - Only these three: a Wirtschaftskammer payment needs its Beleg. A Buchungsregel's row follows
    its own receipt setting, and a fixed rule's row (own transfer, card settlement) its own. A Beleg
    already attached is still attached, after the post as a rule's.
- **Restaurants (D21):** a payment at a restaurant, café, bar or Imbiss (eaten or drunk there; not
  a supermarket or a delivery) is a business meal: „Besprechungskosten“, BA Betrag 50 %, BA USt
  100 %, Beleg needed, never a Privatentnahme. Claude is told so, and this rests on Claude: Mado
  does not tell a restaurant from the bank text itself. A guard, with a note, turns an answer that
  names the meal (category „Bewirtung“ or a Bewirtung Steuerkonto) but books it private into the
  business meal. Claude's plain „Privatentnahme“ stays one, with the private note. A meal Claude
  books on another Bewirtung Steuerkonto (category „Bewirtung“ or e.g. „Bewirtungskosten“; not
  „Repräsentation“ alone, which holds gifts too) moves to „Besprechungskosten“ (only an account of
  that name; without one it stays), with a note that says only that („Bewirtung als Besprechung
  vorgeschlagen“) and how to undo it. A Steuerkonto the owner set stays. If it was private, pick
  „Privatentnahmen (allgemein)“ by hand.
- **Amazon and Belege by hand (D23):**
  - **A PDF uploaded on a line is read as one from Gmail is:** its text layer, then Claude Opus 5.6
    (total, invoice number and date, the seller's UID, what the document is).
    - Claude's suggestion then reads its text. A suggestion given before goes „veraltet“, and the
      page asks again (from the switch-over date on) unless you decided the line yourself.
    - An invoice number is kept only if the PDF prints it whole.
    - „Beleg lesen“ reads a PDF or photo uploaded earlier. A line booked on a Privatentnahme is not
      read by itself.
    - If the total is not the debit, or the PDF is a credit note or no invoice, the line says so,
      and a Buchungsregel's „Bereit“ becomes „Prüfen“.
  - **A photo (JPEG, PNG) is read too:** also its VAT rates, the tip, what was charged, whether it
    is a restaurant, a car cost or only a card slip. HEIC, WebP and GIF are kept, not read. A photo
    over 3.7 MB, too large for the reader, is made smaller in the browser before the upload; if that
    fails, the original is kept, not read. So is a picture over 8000 px long or wide.
    - A Buchungsregel's row with a photo is „Bereit“ only if the photo shows nothing but the rule's
      rate and its total is the debit. Several rates, a tip (also one only the debit shows, up to
      25 % above a restaurant's bill), a rate not read (or rates that don't add up to the bill),
      only a card slip or a photo not read: „Prüfen“. A rate printed with 0,00 is none. If the
      total can't be read, the rates must add up to the debit.
    - If the rule reclaims Austrian VAT, a bill that shows no VAT rate or comes from abroad is
      „Prüfen“ too, and the line says so. A reverse-charge rule fits a bill with no VAT or 0 %.
      A line that waits only because no total could be read says that.
    - **„So buchen: Speisen 10 % 27,50 · Getränke 20 % 12,50 · Trinkgeld 4,00“** books such a bill
      as split lines: one per VAT rate on „Vorsteuer Inland“, the tip at 0 % on „Keine Vorsteuer“,
      each with the Steuerkonto's 50 % / 100 %. The lines make up the debit exactly. Your tap ticks
      the line; it is never ticked by itself, and while the button is there the line can't be booked
      as one. Your own split, or a rate you set, does the same. A page opened before the photo was
      read can't book it as one either.
    - Correct a rate in the split, and its Vorsteuerkonto follows. Set the line's own Vorsteuerkonto,
      and it counts for the split too; with one other than „Vorsteuer Inland“ there is no button.
    - A tip not on the bill is the debit minus the bill („Trinkgeld = Abbuchung minus Rechnung“),
      only in a restaurant and up to 25 %.
    - No button, but the reason: only a card slip, a foreign bill, a car cost, bank fees in the
      debit, rates not fully read, a sum that is not the debit, no Steuerkonto yet or a private one,
      no Vorsteuerkonto. Then split it by hand („Aufteilung“) or tick it as it is. A credit note or
      a paper that is no invoice gets no button: the line asks if it is the right Beleg.
  - **„Belege“ (`/receipts`) takes a receipt as you pay, by card or in cash.** What follows is a card
    receipt; „Bar“ comes after it.
    - On a phone „Beleg fotografieren“ opens the camera and „Aus Fotos“ takes up to 30 photos taken
      before; on a wide screen there is one button, „Foto hinzufügen“. Claude reads each. Until a photo
      is up, the phone keeps it and says so („Am Handy gesichert — wartet auf Netz“). If an upload is
      refused, the page says why and „Erneut versuchen“ sends the same photo again, never a second
      one. A photo that is there already is not added twice.
    - A photo taken with „Beleg fotografieren“ is in Mado only, not in the phone's Photos. If the phone
      ends Mado while the camera is open, the photo is lost, and Mado says so for a week: „Letztes Foto
      fehlt — bitte nochmals aufnehmen“ with the time, until ✕ or until the camera or „Aus Fotos“ is
      opened again. A photo that came with nothing in it is „Foto fehlt — bitte nochmals hinzufügen“,
      until one added later is safe; with something entered for it, until „Verwerfen“.
    - The phone's dashboard has the same two buttons, and the form opens right there. Under them stand
      what the phone still has to bring up and „2 prüfen · 3 warten“, the link to „Belege“. Nothing is
      attached there: a photo whose debit has come counts as waiting until „Belege“ or „Kontoauszug“ is
      opened. Numbers that aren't known for sure are left out. A wide screen shows none of this.
    - Enter „Mit wem?“, check the amounts and tap „Passt“; also before the photo is read: it
      then says „Beträge prüfen“, since you haven't seen them. „Später“, „‹ Belege“ or leaving the page keeps
      what you typed as a draft. While a value is missing or can't be, „Passt“ is grey and it says
      why („Datum liegt in der Zukunft“); a rate line Mado read too much is emptied under „Ändern“.
    - „Nicht lesbar“ is said of the photo only. Where the reading didn't go through (no network,
      signed out, Claude not reachable), it says that; „Nochmals lesen“ tries again.
    - „Zu prüfen“ lists what needs you, „Warten auf den Kontoauszug“ what is ready. As soon as the
      statement has the debit, opening „Belege“ or „Kontoauszug“ attaches the photo and it leaves the
      list. Where several debits match, or none for sure, „Zeile wählen“ offers them, with the day
      and time the card was used. Where its debit already has a Beleg, is skipped or booked, it says
      so and names the line; if the bank names another merchant there, it may be another shop's:
      „Schon gebucht?“ is then a question, and „Zeile wählen“ stays.
    - A change to a receipt you confirmed counts only with „Passt“; until then it says „Änderung
      nicht übernommen“. If another device changed it too, you choose which one counts.
    - Signed out or offline, nothing is dropped: photos and what you entered are stored on the phone
      until the server has them, also when Mado is closed. The entry alone stays about a day longer, so
      a later change is recognised; signing out deletes none of it. They go up by themselves once Mado is open
      on any page (on a wide screen any but the dashboard), online and signed in to the same account.
      Opening Mado itself needs network: without, take the photo with the phone's own camera and add
      it later with „Aus Fotos“.
    - Where the phone can't store them, it says „Beleg behalten, bis „Gespeichert ✓“ steht“ and the
      browser asks before closing a tab that still has something to send. A private window forgets
      them when it is closed, and Mado can't tell that it is one. In a tab, Safari may delete them
      after 7 days of use without a visit to Mado; not so for Mado on the Home Screen.
    - „Verwerfen“ asks first, since it deletes the photo and what you entered.
  - **„Bar“ books a receipt you paid in cash right from the phone.**
    - „Wie bezahlt?“ stands at the top of the form: „Karte“ until you tap „Bar“. What the receipt itself
      says is only a hint („Am Beleg steht eine Barzahlung — bar bezahlt?“).
    - „44,00 € bar buchen“ books what the form shows, with the photo, under the day and the title shown: on
      the Kassa of the settings, or on „Barzahlung“ where none is set. A meal is Besprechungskosten, as by
      card. The button is grey while Mado still reads the photo, and while something is missing: the
      Steuerkonto, „Mit wem?“ or a title of your own, the shop, in another currency the euros.
    - One tap is one booking, and nothing is booked later by itself. Without network, or when it takes too
      long to get there, it says so and whether everything is kept, and waits for another tap.
    - Mado asks first where something speaks against it: the receipt names a card, a debit of the
      statement fits, another receipt of that day with the same total or bill is booked as cash or may be,
      the receipt is of another year, the tip is more than a fifth of the bill (from 5 € on: „Bezahlt“ may
      be the banknote you handed over), Bookamat has such a booking already (tap it: Mado records it with
      the photo and books nothing), or what would hold a statement line too, like a photo it couldn't read
      or something for the Anlagenverzeichnis. An answer counts for that entry only. A bill from abroad is
      booked without Vorsteuer, and asked about only if you enter a rate.
    - „Unklar, ob gebucht“: no answer came. Don't book it again or by hand; „In Bookamat nachsehen“ tells,
      or „Erneut versuchen“ where Mado itself didn't answer. If Bookamat doesn't have it, that is certain
      after two to three minutes, and the receipt is free again.
    - If Bookamat refuses a receipt for something the phone can't change, book it there by hand under the
      same date and amount, tap again and choose that booking.
    - „Bar gebucht“ lists the last 60 days; what has no photo in Bookamat yet stays under „Zu prüfen“
      („Foto anhängen“). „Buchung vergessen“ frees a receipt whose booking you deleted in Bookamat.
    - Tapped „Bar“ for a card payment? Its debit asks at its line: „… als bar bezahlt — dieselbe Zahlung?“,
      up to a week later. Skip the line and change the Zahlungsmittelkonto in Bookamat, and the amount if it
      differs; or delete the booking there, tap „Buchung vergessen“, „Karte“ and „Passt“, and the photo goes
      to its debit.
    - Money you got back in cash, and a receipt from before the switch-over date, you book by hand in
      Bookamat.
  - **A receipt prepared on the phone fills in its line.** Its Steuerkonto, rates, tip, title and
    guest are the line's as soon as the photo is on it; Claude isn't asked for a Steuerkonto then.
    - The line is ticked only when the debit is, to the cent, what you confirmed and nothing speaks
      against it. Otherwise it says why: „Am Handy 44,00 €, abgebucht 44,01 €“, a Steuerkonto that
      this year's Bookamat doesn't have or that you didn't name, other BA values than your
      Buchungsregel's, a foreign bill, a car cost or something for the Anlagenverzeichnis, a card
      payment on another day.
    - Another tip than on the phone, up to 25 %: „So buchen“ takes the one that was debited, and
      that settles it: the line is „Bereit“ until you change it.
    - Lower BA Betrag for a private share, on the phone or at the line, and BA USt goes with it,
      unless you set it apart. A meal keeps its 100 %.
    - What you set at the line wins over the phone, and you tick that line yourself. The phone's
      values are read from the photo each time, so they go with it on „Beleg entfernen“.
    - Without a Buchungsregel, it is booked together with its photo or not at all.
    - The page does this by itself as you open it: it reads up to 5 photos nobody read yet, matches
      them all and puts each on its debit („Vom Handy zugeordnet: 3“). Gmail is searched and Claude
      asked only after that; if it fails, the page says so and they go on. „N buchen“ waits for it
      as well: a line booked before takes no photo any more.
    - A line a photo may belong to that didn't go there — two debits fit, or you had the line open —
      is not ticked by itself: „Foto wartet unter „Belege““. Assign it there, or tick the line and
      book it without the photo. Claude's batches leave it out.
    - A tick you gave goes when a photo comes; a line you took out stays out. Nothing is booked
      before you tap „Buchen“.
    - Change the phone's split and it is yours; remove it („Aufteilung entfernen“) and the line is
      one row with one rate. While the split is the phone's, the row's own rate can't be changed.
    - It is attached by itself only while nothing else can be meant: the card was used on the
      receipt's day or before six the next morning, the amount is what you confirmed (in a restaurant
      a tip up to 25 % more, at the same merchant), and there is no second such debit or photo. Nor
      when the bank names the restaurant at another debit that fits with a tip, or the merchant at an
      equal one that has its Beleg (a receipt photographed twice), or when an Austrian bill meets
      another merchant's debit abroad. Else it is offered.
    - What you enter goes with the photo wherever it is: also while it is being attached or removed.
      An entry changed on another device in the meantime is shown, never overwritten. A line that is
      booked or being booked doesn't change any more.
    - Claude may batch such a line once it is „Bereit“: the card in Mado then says „Am Handy
      vorbereitet“. One that is held is refused with its reason. The chat gets neither the title nor
      the guest of an open line.
  - **„Belege ablegen“ takes up to 30 PDFs or photos at once.**
    - Each is read and attached to the open debit (from the switch-over date on, no Beleg yet) whose
      Amazon order number („303-1234567-1234567“, also inside „Invoice # DE-…“) or invoice number is
      on it and whose amount is its total.
    - Anything else is listed with the lines it may belong to, to assign („Zu …“) or discard.
      What is unassigned stays in Mado's private storage and is listed again on the page until
      discarded, also without the PDF reader or the switch-over date. „Verwerfen“ asks first, since
      it deletes the file.
    - Photos from the phone are not listed here: „Fotos warten: 3 · Belege“ leads to them.
    - Each goes to one line only. A copy left behind of one that is on its line is cleared away.
    - Several invoices for one debit are said; merge them into one PDF first.
    - While they are being assigned, „N buchen“ waits.
    - Amazon debits without a Beleg are asked of Claude only once their Beleg is there.
  - **A Beleg is never lost, nor on two lines by mistake:**
    - An uploaded Beleg is claimed at once, read or not: the same photo on a second line is refused,
      with the line that has it. Only a PDF may go to a second line (one invoice paid in two
      debits); Mado says so when it reads it.
    - „Beleg entfernen“ puts a Beleg uploaded or dropped back under „Belege ablegen“, a photo from
      the phone under „Belege“, with what was read of it. It never goes back to that line by itself, but the line is offered first („Zu …“),
      also a credit or a debit before the switch-over date. A receipt from Gmail is only taken off
      the line; Gmail still has it. If the storage doesn't give Mado the file, it stays in the
      storage and only the line is freed; the server log names the line.
    - A page opened before the line changed can't replace or remove its Beleg; it says to load the
      page again.
    - A split „So buchen“ made goes with its photo, unless you changed it. If the line then has
      another Beleg, or none, and still that split, it is „Prüfen“ and says whose split it has.
    - A line's tick goes when its Beleg by hand comes, is read or is removed: it was given for what
      the line was before.
  - **A credit Amazon pays that names an Amazon order is a refund:** „Nicht hier buchen“, never
    „Einnahmen“, with a note to book it in Bookamat as a reduction of the expense. A credit that
    names an order but is paid by someone else is not.
  - **Gmail is searched for an Amazon debit by its order number and Zahlungsreferenz:** after a
    Buchungsregel's sender, before the name search, from 45 days before to 90 days after, never a
    bank statement. Of several PDFs of the amount, the one that shows the order is attached
    („Bestellnr. …“); the order without the amount never is. A PDF that shows another line's order
    number is that line's.
  - **No more Amazon Business tip:** Amazon Business EU S.à r.l. charges Austrian VAT to Austrian
    businesses too; with its ATU number it is „Vorsteuer Inland“.
  - **No migration:** a read is kept in `bank_lines.receipt_search.hand`, and a dropped PDF's read in
    a `.read.json` file beside it in the inbox; the lines a Beleg was removed from and what
    you entered on the phone in a `.data.json` file there, and in `receipt_search.hand.data` once it is
    on a line.
- **Credits:** Claude is offered only income accounts and their VAT accounts.
- **Lieferanten-Hinweise (KI)** (on the Buchungsregeln page, `settings.vendor_hints`): a payee
  prefix's name and country, for Claude and the guards. While none is saved, Bookmatic's 7
  built-in hints apply.
- **Without `ANTHROPIC_API_KEY`:** the ask buttons are hidden and the page says why.
- **„Probelauf“:** `POST /api/bank-lines/[id]/classify` with `{ "dryRun": true }` asks Claude and
  keeps nothing. Its answer's `examples` says which past bookings Claude was given:
  - `read`: how many were read;
  - `taught`: how many of them Claude was taught (0 when Claude isn't asked, as for a credit in a
    year without Ertragskonten);
  - `from` and `until`: the booking dates of those taught (`null` when none was taught).

  It is `null` when Claude was given none: Bookamat couldn't give them („Buchungshistorie nicht
  abrufbar“), or the prompt couldn't read them, in which case the ask fails too.

Mado books a statement line only when:

- it lies on or after the switch-over date (Buchungsregeln, `settings.expenses_from`). Until the
  date is set, and for the lines before it, Bookmatic books the statement and each line says so;
- it is on one of the owner's business accounts: the IBAN on Mado's invoices, one listed under
  „Eigene Konten“, or one Bookamat keeps on a Zahlungsmittelkonto (Bookamat's own list may carry
  none);
- it is in euro;
- the app runs in production. A preview, and a local server without `BOOKAMAT_ALLOW_WRITES=1`,
  refuse before anything is claimed or journaled, as the daily sync does (`src/lib/deployment.ts`).

Before a line is booked, the server checks it again with the same engine the page shows it
with (`src/lib/expenses`, ported from Bookmatic's Job 1 with its tests): the payload and
Bookamat's account rules (linked Vorsteuerkonten, allowed rates, locked BA values, the UID a
reverse charge needs), a booking Bookamat already has of the payment (held until the owner books
it anyway; while the check cannot run nothing is booked), and that the line names no Mado
invoice or credit note (that money belongs to the document). A booking found is only asked
about, never taken for certain, when it is of neither the bank date, the day of payment nor the
Buchungsdatum the owner set, when it has another title than the debit gets from its Buchungsregel
or the owner, when it is on another Zahlungsmittelkonto, when the owner has said of another one
that it is not this payment, or when it may be another line's: the credit a Mado document was paid
with, one they skipped, or one the statement import recorded on an invoice while Mado knows no booking
of it (unless another certain booking is left for this line). A credit recorded that way takes no
booking from another line. After „Trotzdem
buchen“ a line is asked about the next booking it may be, also one another line is put away for, and
is free only when there is none; no other line loses its booking by it. After an „Überspringen“ an
equal line of the days before may come back with a question about its own booking, and after its
„Überspringen“ the one before it: one of them may be the payment nobody booked. Of equal credits, the
one whose bank text names an invoice has the booking that names it. A booking is posted
once: a claim per line, a journal written before the post, a lost answer looked up in Bookamat
before anything is posted again (never a booking Mado saw there before the post, nor one recorded
elsewhere since), the booking recorded on the line (`bookamat_bookings.bank_line_id`, unique). A receipt
paid in cash is booked the same way (`post-booking.ts`), recorded by `cash_receipt_id`.
A booked line stays as it was booked (MI050) until its booking is deleted in Bookamat
and „Buchung vergessen…“ is chosen; while an attempt's outcome is open the line is held
(MI051, „Offenen Versuch verwerfen“ once Bookamat has no booking of it). A booking Bookamat
refuses for a cause it names (a blocked BA value on the line it names — by its position, or since
30 Nov 2026 by its number from 0 —, a missing invoice or delivery date) is corrected and posted
again, and every correction is listed; a line number the booking does not have corrects nothing.
A country Bookamat refuses (since 30 Nov 2026 it must match the VAT accounts) is not changed, and
nothing else is corrected: the line says
„Land „DE“ nimmt Bookamat nicht an — Land oder Vorsteuer- bzw. Umsatzsteuerkonto prüfen“ with
Bookamat's own words, and nothing is booked. A booking of more than 10 lines (Bookamat takes 10)
is blocked before it is sent.

- **„N buchen“ goes on by itself (D24):** a request has 50 s; a line it has no time left for
  („Keine Zeit mehr …“: nothing sent, its claim and journal cleared) is sent again in a new
  request, with the fingerprint the page showed, until none is left. Only while the request
  before settled a line, and at most three more requests per 15 lines; a line still without time
  keeps its „Keine Zeit mehr …“; a line a request ran for but did not answer has no result. An
  open outcome, a changed line or any other answer is never sent again by itself. Claude's
  batches are not affected: they run with 4 minutes.
- **The Lieferdatum up front (D24):** a debit on a reverse-charge Vorsteuerkonto („IG Erwerb von
  Lieferungen/Leistungen“, „Drittland Erwerb …“, on any of its lines) is posted with its
  Lieferdatum: the one you set, else the invoice date read from its Beleg (from Gmail or uploaded
  by hand), else the Buchungsdatum. The editor shows it (a cleared field shows the date that is
  sent), a December invoice paid in January keeps its date, and nothing is healed or noted for
  it. Any other account Bookamat asks one of is still
  healed with the Buchungsdatum („Lieferdatum fehlte …“). A batch Claude prepared before this
  change is refused for such a line („Die Zeile hat sich … geändert“), never booked otherwise.
- **A payment of 1.–15. January is asked for its year:** a regular payment made within 15 days of New
  Year counts for income tax in the year it belongs to (§ 19 EStG). A debit paid then is not ticked
  by itself when its invoice is one of December, or when a Buchungsregel books it without Austrian
  Vorsteuer and its invoice has no date or one of January up to the payment (billed afterwards, as
  Google does): the line says „Noch für 2026?“, and „Zu tun“ offers „Auf 31.12.2026 setzen“ and „Beim
  04.01.2027 lassen“. Either sets the Buchungsdatum, which ends the question (cleared, it is asked
  again, and a tick given meanwhile is gone). Until then „Passt — ankreuzen“ is off and „Trotzdem
  buchen“ doesn't tick the line; only its own box does. With Austrian Vorsteuer a December invoice is
  asked about too, but the line is never moved: the Vorsteuer stays in the month of payment. A batch
  of Claude's leaves such a line to the owner. Not asked about: a private payment, a restaurant's
  bill, a receipt prepared on the phone, a credit. Such a bill may be in Bookamat already, booked by
  hand on 31.12.: a booking of that day and amount is asked about („Möglicherweise gebucht“), however
  late the bank posted the payment, and never taken for certain. Where two debits have that amount,
  one set to 31.12. is asked about it even where the booking is the other's.
- **A Buchungsdatum of another year:** the line is read again with that year's accounts. Until it is,
  it keeps its own, says „Konten von Bookamat 2026 werden geladen …“ and can't be booked; the page
  reads once for all that are set meanwhile. Where that fails, or the date can't be saved, the date
  goes back, and with it the question; the line's tick is gone, and it isn't ticked by itself again
  until a date is set. A Buchungsdatum almost a year from the bank's day has its year mistyped: the
  line is held („Jahr im Buchungsdatum prüfen“), also where Bookamat has no such year. So it is for a
  Rechnungsdatum that long after the payment, or typed as the year 26; one a year before it is only
  noted.
- **The month in a title is the month it is booked in:** a rule's title, Claude's and a
  Privateinlage's name the month of the posting; where the Buchungsdatum lies in the month before (a
  card payment of 30.12. posted on 04.01., a bill set to 31.12.), „Januar 2027“ becomes „Dezember
  2026“ — „12/2026“ where the longer name would pass Bookamat's 50 characters. In Claude's words only
  a month written out changes, and none where they name a day, or another month as well: „Rechnung
  01/2027“ is a number, „Dezember 2026 – Januar 2027“ a period. A title you typed stays. A booking of
  the title made with the posting's month is still found. The row shows the bank's day; booked in
  another month, it says „Buchungsdatum 31.12.2026“ in grey, ready or booked, the Ergebnis card lists
  it by that day, and Claude's list and batches have it as `books_on`.
- **A Beleg that does not load is tried again, and its error said (D24):** Mado's copy of a Beleg
  (the booking, „Beleg anhängen“, Claude's batches, „Beleg lesen“, „Belege ablegen“) is loaded
  once more half a second after the storage failed it, never more often, and never in the time a
  booking keeps for its post and attach (none left: „Keine Zeit mehr …“, sent again by itself).
  Still not loaded: „nicht gefunden — Beleg neu anhängen“ only when both tries were told it is not
  there; else the storage's own words and „später erneut buchen“ (`receipt_load_failed`: nothing
  sent, never sent again by itself). Each failed try is logged (`[receipts]`, the line's folder,
  the status and message — never the file's name). A try the storage leaves unanswered for 10 s is
  such a failure (tried again, „keine Antwort in 10 s“); „Beleg anhängen“, „Beleg lesen“ and
  „Belege ablegen“ load within their request's 50 s. A file stored empty (0 bytes) is never
  attached: „leere Datei — Beleg neu anhängen“, and „kein PDF“ for a read.
- **The Ausgaben list in three groups:** where each debit stands is decided in one place
  (`src/lib/expenses/line-place.ts`). „Braucht dich“ holds the lines Mado cannot book without
  the owner (a booking that was not posted, a problem, no account, no Beleg), the most urgent
  first; „Bereit zum Buchen“ the lines that can be booked as they are — „alle“ ticks only this
  group's lines that can be booked, and „⚠ n Hinweise“ marks what the check noticed; „Erledigt“
  (folded, 8 rows per part and „n weitere anzeigen“) the rest: schon in Bookamat, gebucht,
  übersprungen, nicht hier zu buchen, and the lines before the switch-over date that Bookmatic
  books, with „Alle n überspringen…“ (one confirmation, then each line saved and skipped, one
  reload; a line whose edit cannot be saved is left, and the lines not skipped are named in one
  message with why). Above the groups: a headline, the counts and a bar. The tab „Ausgaben“
  counts „Braucht dich“ and „Bereit“ (amber while a line needs the owner, else blue). A line stays
  where it is while it is open or Gmail, Claude or a Beleg read works on it, and moves when it is
  let go — at once when it is booked, skipped or opened again („In „…“ verschoben“ is announced;
  an open row's focus goes with it, or to the next row). A booked line whose Beleg is missing in
  Bookamat („Gebucht, aber der Beleg fehlt in Bookamat — Beleg anhängen“) shows only with a
  statement file: without one the page lists the open debits of earlier statements, which never
  include a booked line.
- **The open row:** the bank's line and the Beleg (attached, read, or „keiner“) on top; for a
  line in „Braucht dich“, „Zu tun“ lists what still stops the booking, numbered, each with its fix
  beside it („{Feld} eintragen ↓“ brings the field into view); the fields a problem names are
  ringed. Claude's suggestion, „Hinweise“ and „Beschreibung, Aufteilung“ are folds. „Passt —
  ankreuzen“ (only once the line can be booked) ticks it, closes the row and moves the focus to the
  next row in „Braucht dich“ — nothing is booked before „N buchen“.
- **The book bar and the Ergebnis card:** while a line is ticked or a booking runs, „N Zeilen in
  Bookamat buchen“ sits in a bar at the bottom of the screen (above a phone's tab bar) with the
  sum of the ticked lines — „Buchen…“ only while the booking runs, „Keine Zeit mehr in diesem
  Durchgang — …“ between its requests, the re-check behind ⓘ. After a booking the Ergebnis card
  under the summary says the outcome (✓ all booked, ⚠ some not, ⊗ none) and, in this order, the
  lines not booked by reason (each opens its row; „Die n wieder ankreuzen“ for those out of time),
  the ones to look up in Bookamat, the duplicates with „Trotzdem buchen“, the lines left out, each
  correction once with its lines, and the bookings folded. ✕ hides it; a line not booked keeps its
  „Nicht gebucht: …“ until it is edited or booked again, or until Mado no longer finds for it the
  booking it was refused for.
- **The file card, „Belege ablegen“ and „Wie funktioniert das?“:** with a statement the file card
  is one line (name, format and number of lines, „Datenschutz“, ✕). Before a file is chosen, one
  sentence under the drop zone says what is read where; „Datenschutz“ opens the full privacy text,
  word for word as before. What the parser could not read is one amber line („Hinweise beim Lesen
  der Datei (n)“) that opens to the list. „Belege ablegen“ is a one-line strip at the top of
  „Braucht dich“ — „Belege auswählen“ on the right, the long hint as its tooltip and „n
  Amazon-Abbuchungen warten auf ihren Beleg“ under it, and „Fotos warten: n · Belege“ while photos
  from the phone wait there, a link to that page; the PDFs' results, the leftovers and the
  versions without the reader or the switch-over date are as before. The page's explanations —
  what it does, from when Mado books (or, with Gmail connected, that Gmail is searched by itself
  only from the switch-over date), the three groups, the re-check before booking and how „Belege
  ablegen“ assigns PDFs (where the strip reads them) — are behind „Wie funktioniert das?“ beside
  the title.

**Buchungsregeln** (Einstellungen → Buchungsregeln, `/settings/rules`): keywords that recognise a
recurring debit (and an amount range), its accounts by their Bookamat title — looked up in each
year's books, so nothing is picked again in January —, rate, BA Betrag and BA USt, title and
description templates (`{vendor}`, `{month}`, `{month_short}`), and whether it needs a Beleg.
Rules that fit a debit equally ask „Regel wählen“. The same page keeps the owner's other
business accounts (`settings.own_ibans`): a transfer to or from one is no Privatentnahme or
Privateinlage.

## Bookamat: one request at a time

Since 30 Nov 2026 Bookamat answers one request per user at a time, refuses an overlapping one with a
429, and counts requests per hour and per day. Every request Mado sends waits for its Bookamat
user's turn (`src/lib/bookamat-gate.ts`: first come, first served, per Vercel instance), and Mado
reads account lists and a document's payments one after another. A request with a deadline gets its
turn only while enough of it is left (8 s for a booking, 1 s for a read), else it ends unsent; a
request without one has its own timeout as its deadline, so waiting, sending and any resend together
take no longer than the request did before. A 429 for an overlap (Bookmatic, another instance) is
sent again after Bookamat's Retry-After of up to 5 s, or after 1 s, then 2 s; a limit only after a
Retry-After of up to 5 s, else the instance remembers it (an hour at most). At most three sends.
What could not be sent ends as `busy` or `rate_limited`: nothing is booked and the journal goes, the
routes answer 503, the documents and the statement page say so (the limit with its time in Vienna),
and so does Claude; the daily job stops until its next run. Every 429 is logged (`[bookamat] 429 …`,
with its Retry-After and any rate-limit headers).

## Bookamat: a new year

Each year's books have their own accounts with their own ids. Settings keep the chosen ids with the
year they are of (`bookamat_accounts_year`), and a booking of another year goes to the accounts of the
same title there, so nothing has to be chosen again in January. Loaded again in a new year („Konten
laden“), each picker holds the account of the same title in that year; where there is none it is empty
and says so („In 2027 nicht gefunden …“). While the old year's lists can't be read nothing is loaded,
and what is chosen stays. „Verbindung testen“ looks for each account in the year it is of and, once
that is over, in this one: it names the year all were found in, or what is missing — also a bank or an
income account that isn't chosen, because without them no invoice is booked and the statement page lists
nothing to book.

Create the new year in Bookamat before its first booking. Until then nothing dated in it is booked: the
statement page and Claude's list say „Jahr 2027 fehlt in Bookamat — dort anlegen, dann den Kontoauszug
neu hochladen“ (the page without a file shows debits only: a credit needs its statement),
„Buchungsregeln“, a receipt's form and a document's sync „In Bookamat gibt es das Wirtschaftsjahr 2027
noch nicht“, and the old year's payments are booked as before. Until then „Buchungsregeln“ and „Konten
laden“ offer the old year's accounts: a rule names its accounts, and Settings keep the ids with their
year. „Mit Bookamat abgleichen“ (Einstellungen → Integrationen) checks what Mado booked of invoices and
credit notes, not the expenses.

From 1 to 15 January the date of a payment or refund entered by hand asks for December („Schon im Dezember
eingegangen?“): it starts with today, and it decides the year and the VAT quarter. A payment dated before
its invoice (a mistyped year) is pointed out under the date all year round, and taken all the same.

## Crons

`vercel.json` schedules two daily runs (the Vercel Hobby plan allows two, once a day each):

| Path | Schedule (UTC) | Does |
|---|---|---|
| `/api/cron/recurring` | `0 6 * * *` | Creates (and optionally issues) the invoices of due recurring schedules; a period that overlaps one an invoice of the schedule already covers is skipped and logged, so no day is billed twice (see below); a client changed from a Claude connection and not saved in Mado since gets drafts (checked again just before numbering, and no archive copy is made from it). |
| `/api/cron/reminders` | `0 8 * * *` | Books payments (part payments too, one booking each) and refunds in Bookamat when automatic sync is on — money from 1 January of last year on; a document with older money still to book is logged as held for the owner; when Bookamat is busy or at its request limit the run books no more and the rest waits for the next day — marks past-due invoices overdue (and overdue ones whose due date now lies ahead sent again) and sends the reminders that are due, none of them started later than 45 seconds into the run (the rest waits for the next day); a client changed from a Claude connection and not saved in Mado since gets neither a booking nor a reminder, nor does an address Claude wrote get a reminder, nor an invoice or credit note whose payments or refunds Claude changed a booking or a reminder until the owner confirms them. |

Vercel sends `Authorization: Bearer $CRON_SECRET`; a call without it gets 401.

Recurring schedules: what a schedule has billed is the service periods of the invoices it generated
(drafts and cancelled ones included), not its dates. Changing its interval, next date (and with it
the day of the month) or billing in advance changes the periods it creates from then on, so the
generator (cron and “Generate now” alike) skips every period that shares a day with one of those
invoices. The schedule editor shows, before saving, the invoice the schedule creates next (date and
service period), the periods it skips, the days no invoice of the schedule covers (with “Bill
from”, which starts the next period on the first of them), how many invoices are already due, and
later periods that will be skipped too; it saves the date of that next invoice, and refuses a save
from an editor opened before a run moved the schedule on. It also names another schedule of the client
with the same name that bills days this one still bills, as far as both go, and “Resume” in the list
asks first then: a resumed schedule catches up on every period it missed. The schedule list, the template banner
on the invoice page and Claude's `list_recurring` show the same next invoice and uncovered days.
A run that finds the schedule changed under it (an edit while it generates) stops and leaves the
edit in place. The same skip happens when a generated invoice's service period is moved into the
next period (in the invoice editor or by Claude's `update_document`): the whole next period is
skipped, so no day is billed twice. The days such a run leaves unbilled are recorded on the
schedule (`recurring_schedules.unbilled`, `20261107_recurring.sql`): the schedule list
(“Not billed by this schedule: …”) and `list_recurring` (`not_covered`) show them until an invoice of the
schedule covers them or the owner clicks “Dismiss” in the list; bill them with a separate invoice
if needed. Days the schedule's next invoice, or a later one, will bill (after “Bill from” in the
editor, for example) are not shown. A run creates at most 12 invoices per schedule; a longer backlog follows with the next
runs, as the editor says. “Generate now” while another run is creating the same upcoming period
creates nothing (“this period already exists”) rather than the period after it. An invoice whose
lines could not be written holds no period: the run removes it again, or the next one does, and the
period is created afresh (a draft the owner saved without lines stays). An invoice of a schedule that
issues them stays a draft when issuing fails twice or its run is cut off before it. No later run issues
it, as the owner may have changed it or left it so: “Generate now” and the cron log say that it is a
draft, and the schedule list shows it as the last invoice. A generated invoice names only its own
period: the service dates of the template's lines are not copied, and a duplicate keeps none either.

A schedule bills whole periods up to its end date. In arrears those are the periods that are over by
then, each billed by an invoice dated the day after it: with 31 December as the end date the last
invoice is dated 1 January and bills December. In advance they are the periods that have started by
then, billed in full. The editor names the last invoice, the days of an unfinished period that stay
unbilled and the days after the end date that are billed all the same; the run that ends the schedule
keeps the unbilled ones, up to the end date as it stands now, on the schedule list until they are
dismissed. Past its last invoice a schedule is ended; an existing one can also be ended with what it has
billed so far, by an end date before its next period is over (in advance: before it starts). Whether an
invoice still comes is decided in one place, `pastEnd` in `src/lib/utils/recurring.ts`.

Cancelling its template (with a Storno, or as a draft) stops a schedule for good, a paused one too. The
dialog says so before, and from then on the schedule list, the invoice page and `list_recurring` say that
it stopped and why, instead of naming a next invoice. It can't be resumed or get another template: another
invoice, e.g. a copy, is made recurring. One that had ended before stays ended.

A new price: a template that is still a draft is edited, and the next invoice has the new price. An
issued template stays as it is, because editing it changes that invoice's own amount in Mado: end its
schedule with the last day at the old price, duplicate it, change the price in the copy and make the
copy recurring from the day after (“Edit schedule” says so). The dialog opens with the interval and
the billing in advance of the client's newest schedule of the same name; issuing automatically is
chosen anew. It names every other schedule of the client that bills days of the first period too, or
that stopped up to three months before it and leaves days unbilled, and offers to start right after
it (“Bill from”), unless that one goes on without an end date. Days since the template that a schedule
of the same name bills are not named as unbilled. Invoices that belong to no schedule it doesn't know,
so it asks to check for one before such days are billed. The service period in the
header of an issued template (from–to) is not billed by its new schedule again: that one starts after
it. “Select all” in the invoice list leaves template drafts out.

## Checks

```bash
npm test
npx tsc --noEmit
npm run lint
```

`npm test` runs the tests in `src/**/__tests__/` with Node's own test runner (no extra dependency;
`scripts/test-hooks.mjs` resolves `@/`). They use synthetic data only and stand-ins for the
database, Bookamat, Gmail and Claude, so they never reach any of them.

## Deploy

Vercel, with the environment variables above. Every push to a branch builds a preview.
