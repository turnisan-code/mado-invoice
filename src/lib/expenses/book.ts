// Booking statement lines in Bookamat (PR 9a): Bookmatic's booking route (app/api/bookings/
// route.ts) per line — the refusals, the payload and its checks, the duplicate check that
// books nothing while it cannot run. How a booking is posted only once and recorded (the claim, an
// earlier attempt settled first, the journal, the self-heal of a refused booking, the Beleg) is
// lib/expenses/post-booking.ts; bank_lines_booking_guard keeps cells and status meanwhile. A line
// the safety net of D15 (1) covers needs its Beleg or the owner's „ohne Beleg“; with a Beleg it is
// posted only once that Beleg is loaded and with time left to attach it (PR 9c). A Buchungsregel's
// Beleg is attached after the post, as time allows (9b): the booking does not require it. The page
// never ticks a rule's line without its proven Beleg by itself („Beleg fehlt“, „Prüfen“), and
// Claude's batches refuse it (9d, lib/expenses/batch.ts); the owner may still tick it and book it.
//
// Only the owner books: from the „Kontoauszug“ page, or by approving in Mado a batch Claude
// prepared (9d, decision D9 (b)): no daily job, and nothing booked from the chat. Mado books
// statement lines only from the switch-over date the owner set (until then Bookmatic does,
// decision D2), from the owner's business accounts, in euros.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankBookingKind, BankLine, BookingRule } from '@/types'
import { BookamatError, credentialsOf, type BookamatCredentials, type BookamatSettings } from '@/lib/bookamat'
import { readExpenseAccounts } from './accounts'
import { vendorsOf } from './rules'
import { lineBankAccountId } from './analyse'
import { buildExpenseBookingPayload, buildIncomeBookingPayload, payloadContext } from './booking-payload'
import { blockingProblems, problemText, validatePayload, type BookingProblem } from './booking-validation'
import { bookingDateOf, payDay } from './booking-dates'
import { ruleChoiceReason } from './rule-match'
import { resolveIncomeDefaults } from './row-defaults'
import { refundNote } from './refunds'
import { normIban } from './own-transfer'
import { expenseOwnerOf, setExpenseOwner, type OwnerSettings } from './owner'
import { madoDocumentText, namedDocument, readMadoNumbers, type MadoNumber } from './mado-numbers'
import { payloadFingerprint } from './fingerprint'
import { lineSplit } from './photo-split'
import { checkDuplicates, engineKind, lineKind, lineRow, lineTransaction, receiptKept, LINE_COLUMNS, type DuplicateCheck, type LineRow, type StoredLine } from './lines'
import { belegRequired, BELEG_REQUIRED_TEXT, type AiContext } from './ai-answer'
import { vendorHintsInEffect } from './vendor-hints'
import { MAX_BOOK } from './limits'
import {
  attachLater, discardAttempt, errorText, forgetBooking, postBooking, refuseOutsideProduction, settleAttempt, underClaim, MIN_POST_MS, POST_TEXT,
  type BookableRow, type Booked, type LoadReceipt, type NotBooked,
} from './post-booking'
import { makeT } from '@/lib/i18n'
import type { BookamatAccounts, BookingPayload, DuplicateInfo, EasybankTransaction } from './types'

export { lineKind, lineRow, lineTransaction } from './lines'
export { CLAIM_TTL_MS, MIN_ATTACH_MS, MIN_POST_MS, UNCONFIRMED_MS, findLostBooking as findLineBooking } from './post-booking'
export type { LoadedReceipt, LoadReceipt, ReceiptLoadFailure } from './post-booking'

// `vendor_hints`: the owner's „Lieferanten-Hinweise (KI)“ as stored (lib/expenses/vendor-hints.ts)
export type LineSettings = BookamatSettings & OwnerSettings & { expenses_from?: string | null; vendor_hints?: unknown }

// What the booking says about a line, in the words the page shows; 9d's own in de.ts
const de = makeT('de')
const deDay = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`
export const LINE_TEXT = {
  ...POST_TEXT, // what is said the same whatever is booked
  notSwitched: 'Mado bucht Kontozeilen erst ab dem Umstellungsdatum (Einstellungen → Buchungsregeln) — bis dahin bucht Bookmatic',
  beforeSwitch: (from: string) => `Vor der Umstellung am ${deDay(from)} — diese Zeile bucht Bookmatic`,
  notBusiness: (iban: string) => `Konto ${iban || '—'} ist keines deiner Geschäftskonten (Einstellungen → Buchungsregeln) — nicht gebucht`,
  currency: (currency: string) => `In ${currency}, nicht in Euro — in Bookamat selbst buchen`,
  accounts: (year: number, err?: unknown) => (err instanceof BookamatError && err.code === 'year_missing'
    ? de('expenses.yearMissing', { year }) : `Konten von Bookamat ${year} nicht ladbar — nichts gebucht`),
  // D15 (1): a debit no Buchungsregel and no fixed rule books, on a business Steuerkonto, without
  // a Beleg and without „ohne Beleg“ (lib/expenses/ai-answer.ts belegRequired)
  receiptRequired: BELEG_REQUIRED_TEXT,
  split: 'Eine Aufteilung braucht mindestens zwei Zeilen',
  changed: 'Die Zeile hat sich seit der Anzeige geändert — Seite neu laden, prüfen, dann buchen',
  receiptDropped: 'Der Beleg aus Gmail gehört nach der gewählten Regel nicht zu dieser Zeile — nicht angehängt',
  noTime: 'Keine Zeit mehr in diesem Durchgang — nichts gesendet, erneut buchen',
  // A line that needs its Beleg (D15 (1)) with one to attach: posted only once the Beleg is loaded
  // and with time left for the post and the attach
  receiptNoTime: 'Keine Zeit mehr, um zu buchen und den Beleg anzuhängen — nichts gesendet, erneut buchen',
  receiptUnavailable: (why: string) => `Der Beleg lässt sich nicht anhängen (${why}) — nichts gebucht: Beleg neu anhängen, dann buchen`,
  // A booking found from an earlier attempt (its answer was lost): its Beleg was not attached then
  receiptNotAttached: 'Beleg nicht angehängt — „Beleg anhängen“ an der Zeile',
  // A Beleg attached after the post (a Buchungsregel's, „Beleg anhängen“) that did not load
  receiptAttachNoTime: 'Beleg nicht angehängt (keine Zeit mehr) — „Beleg anhängen“ an der Zeile',
  receiptNotLoaded: (detail: string) => `Beleg nicht angehängt (Speicher nicht erreichbar: ${detail}) — später „Beleg anhängen“ an der Zeile`,
  inProgress: 'Diese Zeile wird gerade gebucht, oder sie ist nicht mehr offen',
  madoBooking: (title: string, id: number) => `In Bookamat schon für einen Beleg aus Mado gebucht („${title}“, #${id}) — dort erfasst, hier nicht buchen`,
  noRevenueAccount: 'Kein Ertragskonto gewählt',
  invoicePayment: 'Zahlung auf eine Rechnung — im Tab „Einnahmen“ erfasst, hier nicht buchen',
  checkFailed: 'Duplikatprüfung fehlgeschlagen — nicht gebucht',
  recordedElsewhere: (id: string) => `Buchung #${id} ist in Mado schon bei einem Beleg oder einer anderen Kontozeile vermerkt — in Bookamat prüfen`,
  // A refusal Bookamat names the cause of, not corrected and posted again (`heal: false`, 9d Q9 (a))
  notHealed: (said: string, corrections: readonly string[]) => de('expenses.batch.notHealed', { said, corrections: corrections.join('; ') }),
}
// A line as a row that can be booked (post-booking.ts), all but its id and its Beleg
const LINE_ROW: Omit<BookableRow, 'id' | 'receipt'> = {
  table: 'bank_lines',
  column: 'bank_line_id',
  text: {
    ...LINE_TEXT,
    notRecorded: (id, why) => `In Bookamat gebucht (#${id}), in Mado aber nicht vermerkt (${why}) — erneut buchen vermerkt sie`,
    notMarked: (id, why) => `In Bookamat gebucht (#${id}) und vermerkt, die Zeile aber nicht als gebucht markiert (${why}) — erneut buchen markiert sie`,
    nothingToAttach: 'Diese Zeile hat keine Buchung mit Beleg zum Anhängen',
    nothingToForget: 'Diese Zeile hat keine Buchung zum Vergessen',
    accepted: id => `Bookamat hat Buchung #${id} dieser Zeile angenommen — erneut buchen erfasst sie`,
    inBookamat: id => `Bookamat hat Buchung #${id} dieser Zeile — erneut buchen erfasst sie`,
  },
}

// Kept for the tests
export const CHECK_FAILED = LINE_TEXT.checkFailed
export const INVOICE_PAYMENT_TEXT = LINE_TEXT.invoicePayment

export type LineResult =
  | { id: string; status: 'booked'; bookingId: string; year: number; date: string; title: string; corrections: string[]; receiptError: string | null; recovered?: true; problems?: BookingProblem[] }
  | { id: string; status: 'duplicate'; existing: DuplicateInfo }
  | { id: string; status: 'dry_run'; payload: BookingPayload; problems: BookingProblem[]; wouldDuplicate: DuplicateInfo | { error: string } | null }
  | { id: string; status: 'skipped'; reason: string }
  // `reason`: why, in plain words, where the page words the error itself (receipt_unavailable;
  // D24: receipt_load_failed, the storage's own words), or Bookamat's own words for a refusal not
  // posted again (`heal: false`: code 'refused', with the `corrections` Mado would have made)
  | { id: string; status: 'error'; error: string; code?: string; problems?: BookingProblem[]; reason?: string; corrections?: string[] }

// A line to book, with the fingerprint of the booking the page showed for it
export type BookEntry = { id: string; fingerprint?: string | null }

const notBooked = (problems: BookingProblem[]) => `Nicht gebucht — ${problemText(blockingProblems(problems))}`
const error = (id: string, text: string, code?: string, problems?: BookingProblem[]): LineResult =>
  ({ id, status: 'error', error: text, ...(code ? { code } : {}), ...(problems ? { problems } : {}) })

// The business accounts a statement may come from: the IBAN on the owner's invoices, the other
// business accounts, and any Zahlungsmittelkonto Bookamat keeps with its IBAN
function isBusinessAccount(iban: string, settings: OwnerSettings, lists: BookamatAccounts | null): boolean {
  const own = [settings.iban ?? '', ...(settings.own_ibans ?? [])].map(normIban)
  return !!iban && (own.includes(iban) || (lists?.bank_accounts ?? []).some(a => normIban(a.iban) === iban))
}

// What a booking reads before it checks a line, once for all the lines asked for (PR 9a): the
// lines (with their updated_at, 9d), the Buchungsregeln, the credits recorded on invoices, Mado's
// numbers, each year's Bookamat lists, and the duplicate check the page showed. „N buchen“ books
// from it (bookLines) and Claude's batch is checked from it (lib/expenses/batch.ts, 9d): checking
// and booking are one code path.
export type LoadedLine = StoredLine & Partial<Pick<BankLine, 'updated_at'>>
export type BookingLoad = {
  settings: LineSettings
  creds: BookamatCredentials
  ai: AiContext
  lines: Map<string, LoadedLine>
  rules: BookingRule[]
  invoicePaid: Set<string>
  madoNumbers: MadoNumber[]
  // The year a line is booked in (its Buchungsdatum as the owner set it)
  yearOf: (l: StoredLine, tx: EasybankTransaction) => number
  // Each year's lists, null when Bookamat did not give them; and why (`listErrors`)
  listsOf: (year: number) => BookamatAccounts | null
  listErrors: Map<number, unknown>
  dup: DuplicateCheck
  // The open lines' rows as the duplicate check built them
  builtOf: Map<string, LineRow>
}

export async function loadBooking(
  supabase: SupabaseClient, settings: LineSettings, ids: readonly string[], opts: { deadline?: number } = {},
): Promise<BookingLoad> {
  setExpenseOwner(expenseOwnerOf(settings))
  const creds = credentialsOf(settings)

  const { data: lineData, error: lineErr } = await supabase.from('bank_lines').select(`${LINE_COLUMNS}, updated_at`).in('id', [...ids])
  if (lineErr) throw new BookamatError('database', lineErr.message)
  const byId = new Map(((lineData ?? []) as LoadedLine[]).map(l => [l.id, l]))

  const { data: ruleData, error: ruleErr } = await supabase.from('booking_rules').select('*').order('name').order('id')
  if (ruleErr) throw new BookamatError('database', ruleErr.message)
  const rules = (ruleData ?? []) as BookingRule[]
  // Claude's stored answers are checked as the page checked them: the vendor hints in effect
  const ai: AiContext = { hints: vendorHintsInEffect(settings.vendor_hints) }

  // Credits recorded on an invoice in the „Einnahmen“ tab are that invoice's money (8b books it)
  const keys = [...byId.values()].map(l => l.line_key)
  const { data: payData, error: payErr } = keys.length
    ? await supabase.from('payments').select('import_ref').in('import_ref', keys)
    : { data: [], error: null }
  if (payErr) throw new BookamatError('database', payErr.message)
  const invoicePaid = new Set(((payData ?? []) as { import_ref: string }[]).map(p => p.import_ref))
  const madoNumbers = await readMadoNumbers(supabase)

  // Each line against the books of the year it is booked in
  const yearOf = (l: StoredLine, tx: EasybankTransaction) => Number(bookingDateOf(tx, l.review?.override, engineKind(lineKind(l))).slice(0, 4))
  const lists = new Map<number, BookamatAccounts | null>()
  const listErrors = new Map<number, unknown>()
  for (const l of byId.values()) {
    let year: number
    try { year = yearOf(l, lineTransaction(l)) } catch { continue }
    if (lists.has(year)) continue
    try { lists.set(year, await readExpenseAccounts(creds, year, opts.deadline)) } catch (err) { lists.set(year, null); listErrors.set(year, err) }
  }
  const listsOf = (year: number) => lists.get(year) ?? null

  // The duplicate check the page showed: over every open line but those credits, read once
  const open = [...byId.values()].filter(l => l.status === 'open' && !(lineKind(l) === 'bank_income' && invoicePaid.has(l.line_key))).flatMap(l => {
    try {
      const l2 = listsOf(yearOf(l, lineTransaction(l)))
      return [{ ...l, built: lineRow(l, vendorsOf(rules, l2), l2, ai) }]
    } catch { return [] }
  })
  const dup = await checkDuplicates(supabase, creds, open, rules, listsOf, opts.deadline, ai)
  const builtOf = new Map(open.map(o => [o.id, o.built]))
  return { settings, creds, ai, lines: byId, rules, invoicePaid, madoNumbers, yearOf, listsOf, listErrors, dup, builtOf }
}

// Everything the booking checks before anything is posted: a refusal, or the payload. `receipt`:
// the line has a Beleg the booking attaches; `beleg`: the safety net of D15 (1) covers the line as
// the owner left it, so that Beleg is loaded before the post and the post waits for time to attach
// it. The booking requires a Beleg only there: a Buchungsregel's is attached after the post, as
// time allows (9b). A rule's row without its proven Beleg is „Beleg fehlt“ or „Prüfen“
// (lib/expenses/rule-match.ts ruleRowStatus): never ticked by the page by itself, and refused in
// Claude's batches (9d, lib/expenses/batch.ts), but booked when the owner ticks it. `built` and
// `lists`: the row and the year's lists it was built with (a batch's preview, 9d).
export type Prepared =
  | { result: LineResult }
  | { payload: BookingPayload; problems: BookingProblem[]; year: number; kind: BankBookingKind; receipt: boolean; beleg: boolean; built: LineRow; lists: BookamatAccounts }

export function prepareLine(load: BookingLoad, line: StoredLine, entry: BookEntry): Prepared {
  const { settings, rules, ai, invoicePaid, madoNumbers, listsOf, dup, builtOf } = load
  const kind = lineKind(line)
  const ek = engineKind(kind)
  const tx = lineTransaction(line)
  const named = namedDocument(tx, madoNumbers)
  if (named) return { result: { id: line.id, status: 'skipped', reason: madoDocumentText(named, kind === 'bank_income') } }
  if (kind === 'bank_income' && invoicePaid.has(line.line_key)) return { result: { id: line.id, status: 'skipped', reason: LINE_TEXT.invoicePayment } }
  // The switch-over: until the owner's date Bookmatic books the statement (D2)
  if (!settings.expenses_from) return { result: error(line.id, LINE_TEXT.notSwitched, 'not_switched') }
  if (String(line.booked_on) < settings.expenses_from) return { result: error(line.id, LINE_TEXT.beforeSwitch(settings.expenses_from), 'before_switch') }
  const year = load.yearOf(line, tx)
  const yearLists = listsOf(year)
  if (!yearLists) return { result: error(line.id, LINE_TEXT.accounts(year, load.listErrors.get(year)), 'accounts') }
  const iban = normIban(tx.raw?.col0)
  if (!isBusinessAccount(iban, settings, yearLists)) return { result: error(line.id, LINE_TEXT.notBusiness(iban), 'not_business_account') }
  const currency = (tx.currency || 'EUR').trim().toUpperCase()
  if (currency !== 'EUR') return { result: error(line.id, LINE_TEXT.currency(currency), 'currency') }

  const vendors = vendorsOf(rules, yearLists)
  const built: LineRow = builtOf.get(line.id) ?? lineRow(line, vendors, yearLists, ai)
  const ov = (built.row.override ?? {}) as Record<string, string>
  if (built.kind === 'expense') {
    if ((built.row.booking_lines?.length ?? 0) === 1) return { result: error(line.id, LINE_TEXT.split, 'split') }
    const choice = ruleChoiceReason(built.row, ov, vendors)
    if (choice) return { result: error(line.id, choice, 'rule_choice') }
  } else {
    if (built.row.refund) return { result: { id: line.id, status: 'skipped', reason: refundNote(built.row.refund) } }
    if (!resolveIncomeDefaults(built.row, ov, lineBankAccountId(tx, yearLists)).revenueAccountId) return { result: error(line.id, LINE_TEXT.noRevenueAccount, 'no_revenue_account') }
  }

  const ctx = { ...payloadContext(yearLists), csvBankId: lineBankAccountId(tx, yearLists) }
  const payload = built.kind === 'expense' ? buildExpenseBookingPayload(built.row, ov, ctx) : buildIncomeBookingPayload(built.row, ov, ctx)
  const problems = validatePayload(payload, ek, yearLists, { ...(built.kind === 'expense' ? { expectedTotal: tx.amount } : {}), year, pay: payDay(tx, ek) })
  // What the page showed is what is booked, or nothing
  if (entry.fingerprint && payloadFingerprint(payload) !== entry.fingerprint) return { result: error(line.id, LINE_TEXT.changed, 'changed') }
  // Job 2: a page opened before the photo was read may book the same (its date not readable, say),
  // but as one line at one rate, where the page offers „So buchen“ now
  if (entry.fingerprint && built.kind === 'expense' && lineSplit(line, tx, line.review ?? {}, payload, yearLists, built.prepared)?.kind === 'offer') {
    return { result: error(line.id, LINE_TEXT.changed, 'changed') }
  }

  // Bookamat's bookings of this payment, as the page showed them
  const checked = dup.rows.get(line.id)
  if (dup.failed || !checked || checked.duplicate_check_failed) {
    return { result: error(line.id, `${LINE_TEXT.checkFailed} (${dup.failed ?? checked?.duplicate_check_failed ?? '—'})`, 'duplicate_check_failed') }
  }
  // A booking Mado recorded on a document is that document's money, whatever the owner said
  const docBooking = dup.documentMatches.get(line.id)
  if (docBooking) return { result: error(line.id, LINE_TEXT.madoBooking(docBooking.title, docBooking.id), 'mado_booking') }
  const match = checked.duplicate_of ?? null
  if (match) return { result: { id: line.id, status: 'duplicate', existing: match } }
  if (blockingProblems(problems).length) return { result: error(line.id, notBooked(problems), 'problems', problems) }
  // D15 (1), checked here whatever the page showed: a debit no Buchungsregel and no fixed rule
  // books, on a business Steuerkonto as it is booked (the owner's fields, each split line's),
  // needs the Beleg the booking attaches or the owner's „ohne Beleg“ (review.no_receipt) — not
  // one that pays the Finanzamt or the Sozialversicherung, nor rent not paid by card (D22)
  const receipt = receiptKept(line, built.kind === 'expense' ? built.row : null)
  if (built.kind === 'expense' && belegRequired(built.row, built.review, yearLists, receipt)) {
    return { result: error(line.id, LINE_TEXT.receiptRequired, 'receipt_required') }
  }
  // The Beleg the safety net asks for goes with the booking or nothing is posted; a Buchungsregel's
  // receipt is attached after the post as before (9b: as time allows, said in the result). A photo
  // prepared on the phone goes with it too: the net leaves out a line whose rules tie, which the
  // phone's Steuerkonto answers
  const beleg = receipt && built.kind === 'expense'
    && (belegRequired(built.row, built.review, yearLists, false) || (!!built.prepared && !built.row.vendor))
  return { payload, problems, year, kind, receipt, beleg, built, lists: yearLists }
}

// A line's dry run: what it would book, or why not — a booking Bookamat has of it is only said
// (`wouldDuplicate`), as the page shows it. Nothing is claimed or written.
export function dryRunLine(load: BookingLoad, line: StoredLine, entry: BookEntry): LineResult {
  if (line.status === 'booked') return { id: line.id, status: 'skipped', reason: 'Bereits gebucht' }
  if (line.status === 'skipped') return { id: line.id, status: 'skipped', reason: 'Übersprungen' }
  const prep = prepareLine(load, line, entry)
  if ('result' in prep) {
    const r = prep.result
    return r.status === 'duplicate'
      ? { id: line.id, status: 'dry_run', payload: emptyPayload(), problems: [], wouldDuplicate: r.existing }
      : r
  }
  return { id: line.id, status: 'dry_run', payload: prep.payload, problems: prep.problems, wouldDuplicate: null }
}

// A booking that must keep to what the owner approved (`pinned`: Claude's batch, 9d) takes each
// line once, each with the fingerprint of the booking approved, at most MAX_BOOK: anything else
// is refused before anything is read, claimed or posted. „N buchen“ takes a line sent twice once.
export class EntryError extends Error {
  constructor(readonly code: 'too_many' | 'repeated' | 'fingerprint_missing', message: string) {
    super(message)
  }
}
const FINGERPRINT = /^[0-9a-f]{8}$/

// 1–MAX_BOOK lines, each once (a batch Claude prepares takes its lines so too)
export function checkLineIds(ids: readonly string[]): void {
  if (!ids.length || ids.length > MAX_BOOK) throw new EntryError('too_many', de('expenses.batch.tooMany', { max: MAX_BOOK }))
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) throw new EntryError('repeated', de('expenses.batch.repeated', { id }))
    seen.add(id)
  }
}

export function checkPinned(entries: readonly BookEntry[]): void {
  checkLineIds(entries.map(e => e.id))
  const bare = entries.find(e => !e.fingerprint || !FINGERPRINT.test(e.fingerprint))
  if (bare) throw new EntryError('fingerprint_missing', de('expenses.batch.fingerprintMissing', { id: bare.id }))
}

export async function bookLines(
  supabase: SupabaseClient,
  settings: LineSettings,
  entries: readonly BookEntry[],
  // `heal`: a booking Bookamat refuses for a cause it names is corrected and posted again (the
  // default, „N buchen“); false (Claude's batch, 9d, the owner's answer to Q9): not posted again —
  // the line is not booked, its result says Bookamat's reason and the correction Mado would have
  // made. `pinned`: every line once, each with its fingerprint (checkPinned).
  opts: { dryRun?: boolean; deadline?: number; loadReceipt?: LoadReceipt; heal?: boolean; pinned?: boolean } = {},
): Promise<LineResult[]> {
  if (opts.pinned) checkPinned(entries)
  // A preview (or a local server without BOOKAMAT_ALLOW_WRITES) writes nothing — no claim, no
  // journal, no booking — as 8b's sync; a dry run only reads
  if (!opts.dryRun) refuseOutsideProduction()
  const heal = opts.heal ?? true
  // One attempt per line, whatever the page sent twice
  const wanted = [...new Map(entries.map(e => [e.id, e])).values()]
  const load = await loadBooking(supabase, settings, wanted.map(e => e.id), { deadline: opts.deadline })
  const { creds } = load

  const results: LineResult[] = []
  for (const entry of wanted) {
    const line = load.lines.get(entry.id)
    if (!line) { results.push(error(entry.id, 'Kontozeile nicht gefunden', 'not_found')); continue }
    try {
      results.push(await bookLine(line, entry))
    } catch (err) {
      results.push(error(line.id, errorText(err), err instanceof BookamatError ? err.code : undefined))
    }
  }
  // Asked about a booking this run has just recorded on another line (the check was read before): looked at anew
  const recorded = new Set(results.flatMap(r => (r.status === 'booked' ? [Number(r.bookingId)] : [])))
  return results.map(r => (r.status === 'duplicate' && recorded.has(r.existing.id) ? error(r.id, LINE_TEXT.changed, 'changed') : r))

  async function bookLine(line: StoredLine, entry: BookEntry): Promise<LineResult> {
    // A booked or skipped line is said as the dry run says it; a dry run books nothing
    if (opts.dryRun || line.status === 'booked' || line.status === 'skipped') return dryRunLine(load, line, entry)

    // Nothing is claimed or sent in a run's last seconds
    if (opts.deadline && opts.deadline - Date.now() < MIN_POST_MS) return error(line.id, LINE_TEXT.noTime, 'timeout')

    // `problems`: what the checks only warned about
    const lineResult = (r: Booked | NotBooked, problems: BookingProblem[] = []): LineResult => (r.status === 'booked'
      ? { id: line.id, ...r, date: r.date ?? String(line.booked_on), ...(problems.length ? { problems } : {}) }
      : { id: line.id, ...r })

    // A Beleg from Gmail the row dropped (another rule picked) is none of this line's booking, nor
    // said to be missing from one an earlier attempt made: „Beleg anhängen“ refuses it
    const built = load.builtOf.get(line.id)
    const kept = !built || receiptKept(line, built.kind === 'expense' ? built.row : null)
    const receipt = kept ? line : { ...line, receipt_path: null }

    const result = await underClaim(supabase, creds, { ...LINE_ROW, id: line.id, receipt }, {
      deadline: opts.deadline,
      // Only with the receipt it was loaded with: one a Gmail search or „Anhängen“ put there
      // meanwhile is not the one this booking was prepared with (PR 9b)
      where: query => {
        let claim = line.receipt_path ? query.eq('receipt_path', line.receipt_path) : query.is('receipt_path', null)
        claim = line.receipt_gmail ? claim.not('receipt_gmail', 'is', null) : claim.is('receipt_gmail', null)
        return line.receipt_search?.at ? claim.eq('receipt_search->>at', line.receipt_search.at) : claim.is('receipt_search', null)
      },
    }, async claim => {
      const settled = await settleAttempt(claim)
      if (settled) return lineResult(settled)

      const prep = prepareLine(load, line, entry)
      if ('result' in prep) return prep.result

      const posted = await postBooking(claim, prep, {
        aside: line.review?.ack_duplicate_ids ?? [], seen: load.dup.bookings, loadReceipt: opts.loadReceipt, heal,
      })
      if (posted === 'no_time') return prep.beleg ? error(line.id, LINE_TEXT.receiptNoTime, 'receipt_no_time') : error(line.id, LINE_TEXT.noTime, 'timeout')
      return lineResult(posted, prep.problems)
    })
    if (result !== 'busy') return result

    // Not claimed: its receipt is another one by now, an attempt runs, or it is no longer open
    const { data: now } = await supabase.from('bank_lines').select('receipt_path, receipt_gmail, receipt_search').eq('id', line.id).maybeSingle()
    const r = now as Pick<BankLine, 'receipt_path' | 'receipt_gmail' | 'receipt_search'> | null
    const changed = !!r && (r.receipt_path !== line.receipt_path || !!r.receipt_gmail !== !!line.receipt_gmail || (r.receipt_search?.at ?? null) !== (line.receipt_search?.at ?? null))
    return changed ? error(line.id, LINE_TEXT.changed, 'changed') : error(line.id, LINE_TEXT.inProgress, 'in_progress')
  }
}

const emptyPayload = (): BookingPayload => ({ title: '', date: '', date_invoice: null, amounts: [], vatin: '', country: '', description: '' })

// „Beleg anhängen“: a booked line's Beleg that was not attached when it was booked. D24 review:
// `deadline` (the route's 50 s) — the load and its retry keep MIN_POST_MS for the attachment's post
export async function attachLineReceipt(
  supabase: SupabaseClient, settings: BookamatSettings, lineId: string, loadReceipt: LoadReceipt, opts: { deadline?: number } = {},
): Promise<{ attached: true }> {
  refuseOutsideProduction()
  const { data: line, error: lineErr } = await supabase.from('bank_lines').select(LINE_COLUMNS).eq('id', lineId).maybeSingle()
  if (lineErr) throw new BookamatError('database', lineErr.message)
  const l = line as StoredLine | null
  if (!l || l.status !== 'booked' || !l.receipt_path) throw new BookamatError('not_found', LINE_ROW.text.nothingToAttach, 404)
  // A receipt from Gmail the row dropped (another rule picked) is not this booking's (PR 9b)
  if (l.receipt_search?.chosen || l.receipt_gmail) {
    const { data: ruleData, error: ruleErr } = await supabase.from('booking_rules').select('*').order('name').order('id')
    if (ruleErr) throw new BookamatError('database', ruleErr.message)
    const built = lineRow(l, vendorsOf((ruleData ?? []) as BookingRule[], null), null)
    if (!receiptKept(l, built.kind === 'expense' ? built.row : null)) throw new BookamatError('held', LINE_TEXT.receiptDropped, 409)
  }
  return attachLater(supabase, credentialsOf(settings), { ...LINE_ROW, id: lineId, receipt: l }, loadReceipt, opts)
}

// ─── „Buchung vergessen“ and „Offenen Versuch verwerfen“ ──────────────────────

export async function forgetLineBooking(supabase: SupabaseClient, settings: BookamatSettings, lineId: string): Promise<{ forgotten: string | null }> {
  return forgetBooking(supabase, credentialsOf(settings), { ...LINE_ROW, id: lineId })
}

export async function discardLinePending(
  supabase: SupabaseClient, settings: BookamatSettings, lineId: string, opts: { force?: boolean } = {},
): Promise<{ discarded: boolean }> {
  return discardAttempt(supabase, credentialsOf(settings), { ...LINE_ROW, id: lineId }, opts)
}
