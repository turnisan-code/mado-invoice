// „KI fragen“ for one statement line (PR 9c „KI-Vorschläge“): Claude Opus 5.6 classifies a debit no
// Buchungsregel and no fixed rule books (lib/expenses/classifier.ts), or a credit that pays no Mado
// invoice and follows no fixed rule (lib/expenses/income-classifier.ts). One line per request
// (src/app/api/bank-lines/[id]/classify, maxDuration 60 s).
//
// What Claude is given is read once per request, GET only: the settings (the owner's name, UIDs
// and business IBANs, the vendor hints), the Buchungsregeln, the year's account lists of the year
// the line is booked in, and the past bookings as examples, read as Bookmatic's getRecentBookings
// reads them but each year's newest first (EXAMPLES_ORDERING; Bookmatic asks for no order, so it
// gets each year's oldest): the last 12 months from each year's books the months touch, newest year
// first, 50 for a debit (its expense bookings are taught, their accounts found by title in the
// line's year), 100 for a credit (the first 10 income bookings are taught). The lists and the
// examples one ask read serve the asks after it for up to 10 minutes (reusedRead). The receipt's
// text is the one the line keeps (9b's search, or the PDF attached from its list). Nothing is ever
// written to Bookamat.
//
// Claude's answer is kept on the line as it came (bank_lines.ai_answer) with the hash of what it
// rests on (lib/expenses/ai-answer.ts aiInputsHash); the guards run on it each time the row is
// built. One ask at a time per line: the ask claims the line (bank_lines.ai_claim, on an open line
// with no booking attempt; a claim older than 90 s is taken as gone) and releases it when it ends,
// whatever the outcome; a second ask meanwhile is refused (ai_in_progress). The answer is written
// only to an open line with no booking attempt, under the ask's own claim, and only over the answer
// the ask loaded: a late ask never overwrites a newer answer (line_changed). A failed attempt
// never replaces an answer that can be used; a failure counts the asks that failed in a row. A dry
// run („Probelauf“) writes nothing, not even a claim, and says which examples Claude was given
// (ExamplesSeen). Without the owner's UID (Einstellungen) nothing is asked: the guards that keep
// the owner's own UID off a supplier need it (uid_missing).
// `auto` (the page's run after an upload, decision D14): only from the switch-over date on, and
// only for a line not asked yet or whose last asks failed — at most twice again (AI_AUTO_RETRIES),
// then only „Erneut fragen“ asks it; never again by itself for an answer the line has outgrown.
//
// Server only: it loads the Anthropic SDK (the route passes the classifiers, tests stand-ins).
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankLineAiAnswer, BookingRule } from '@/types'
import { BookamatError, bookamatFetch, credentialsOf, type BookamatCredentials } from '@/lib/bookamat'
import { makeT } from '@/lib/i18n'
import { readExpenseAccounts } from './accounts'
import { vendorsOf } from './rules'
import { engineKind, lineKind, lineRow, lineTransaction, LINE_COLUMNS, type StoredLine } from './lines'
import { CLAIM_TTL_MS, LINE_TEXT, type LineSettings } from './book'
import { accountGate } from './statement'
import { madoDocumentText, namedDocument, readMadoNumbers } from './mado-numbers'
import { bookingDateOf } from './booking-dates'
import { expenseOwnerOf, setExpenseOwner } from './owner'
import { ownTransfer } from './own-transfer'
import { cardSettlement } from './card-settlement'
import { privateDepositKind, refundNote, refundReason } from './refunds'
import { isOpenRuleChoice } from './rule-match'
import { pastYearWindow } from './duplicates'
import { vendorHintsInEffect } from './vendor-hints'
import { aiInputsHash, autoAskAllowed, failedAttempts, lineAiInputs, lineReceiptOf, type AiContext, type AiView } from './ai-answer'
import { classifierOptions } from './analyse-run'
import type { AiCallOptions } from './ai-call'
import {
  classifierConfigured, classifyExpense, expenseExamplesTaught, isNonBookable, CLASSIFIER_MODEL,
  type ClassifyResult, type ExpenseClassifierInput, type PastBooking,
} from './classifier'
import {
  classifyIncome, incomeExamplesTaught, INCOME_CLASSIFIER_MODEL,
  type IncomeClassification, type IncomeClassifierInput, type IncomeExampleBooking,
} from './income-classifier'
import type { BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction } from './types'

// The route's time (maxDuration), the time the year's lists and the examples may take, and the
// time Claude's answer must be in by — all counted from the request
export const CLASSIFY_MAX_DURATION_S = 60
export const READS_BUDGET_MS = 20_000
export const CLASSIFY_BUDGET_MS = 50_000
// Past bookings read as examples: a debit's (its expense bookings taught), a credit's (10 taught)
export const EXPENSE_EXAMPLES = 50
export const INCOME_EXAMPLES = 100
// The examples are the newest: Bookamat lists bookings oldest first unless told otherwise (by
// date only, read on 14 Dec 2026: until then Claude was taught the year's first ones); the id
// orders the bookings of one day
export const EXAMPLES_ORDERING = '-date,-id'
// An ask's claim on its line (bank_lines.ai_claim) this old is taken as gone: the route ends at 60 s
export const AI_CLAIM_TTL_MS = 90_000
// How long the year's lists and the examples one ask read serve the asks after it (reusedRead)
export const READS_REUSE_MS = 10 * 60_000

export const CLASSIFY_TEXT = {
  booked: 'Diese Zeile ist schon gebucht — nichts gefragt',
  skipped: 'Diese Zeile ist übersprungen — nichts gefragt',
  pending: 'Ein Buchungsversuch dieser Zeile ist offen oder läuft — nichts gefragt',
  ownTransfer: 'Überweisung auf dein eigenes Konto — feste Regel, keine KI',
  cardSettlement: 'Kreditkartenabrechnung — feste Regel, keine KI',
  privateDeposit: 'Privateinlage — feste Regel, keine KI',
  refund: (reason: string) => `${refundNote(reason)} — keine KI`,
  anonymous: 'Kartenzahlung ohne Händlernamen — nichts zu fragen: Konten selbst wählen',
  ruleRow: 'Eine Buchungsregel bucht diese Zeile — keine KI',
  ruleChoice: 'Mehrere Buchungsregeln passen — Regel wählen, keine KI',
  notConfigured: 'Claude ist nicht eingerichtet (ANTHROPIC_API_KEY fehlt) — nichts gefragt',
  notSwitched: 'Noch kein Umstellungsdatum (Einstellungen → Buchungsregeln) — die KI wird nur auf „KI fragen“ gefragt',
  beforeSwitch: 'Vor dem Umstellungsdatum wird die KI nur auf „KI fragen“ gefragt',
  askedBefore: 'Schon von der KI eingeschätzt — „Erneut fragen“ fragt nochmals',
  failedTooOften: 'Die KI-Anfrage ist mehrmals nacheinander fehlgeschlagen — nur „Erneut fragen“ fragt nochmals',
  inProgress: 'Die KI wird zu dieser Zeile gerade gefragt — die Antwort abwarten, dann die Seite neu laden',
  uidMissing: 'Deine UID-Nummer fehlt in den Einstellungen (Firmendaten) — die KI braucht sie, damit deine eigene UID nie als die eines Lieferanten oder Kunden gilt: nichts gefragt',
  accounts: (year: number, err: unknown) => (err instanceof BookamatError && err.code === 'year_missing'
    ? makeT('de')('expenses.yearMissing', { year }) : `Konten von Bookamat ${year} nicht ladbar — nichts gefragt (${(err instanceof Error ? err.message : String(err)).slice(0, 200)})`),
  noTime: 'Keine Zeit mehr für die KI in dieser Anfrage — nichts gefragt, erneut fragen',
  timeout: 'Zeit aufgebraucht — kein KI-Vorschlag erhalten: erneut fragen oder Konten selbst wählen',
  changed: 'Die Zeile hat sich inzwischen geändert (gebucht, übersprungen, ein Buchungsversuch läuft oder eine neuere KI-Antwort ist da) — nichts gespeichert, Seite neu laden',
} as const

export type ClassifyCode =
  | 'line_booked' | 'line_skipped' | 'line_pending' | 'mado_document' | 'invoice_payment' | 'fixed_rule' | 'anonymous_card'
  | 'not_bookable' | 'rule_row' | 'line_changed' | 'ai_not_configured' | 'accounts' | 'no_time' | 'ai_in_progress' | 'uid_missing'

// Why a line is not classified, as the route answers it (lib/expenses/api.ts expenseError): its
// own code, the German reason the page shows as it is, and the HTTP status
export class ClassifyError extends Error {
  constructor(readonly code: ClassifyCode, message: string, readonly status: number) {
    super(message)
    this.name = 'ClassifyError'
    Object.setPrototypeOf(this, ClassifyError.prototype)
  }
}

// What the service asks Claude with: the classifiers (tests pass stand-ins) and whether Claude can
// be asked at all (ANTHROPIC_API_KEY)
export type ClassifyDeps = {
  configured: () => boolean
  expense: (input: ExpenseClassifierInput, opts: AiCallOptions) => Promise<ClassifyResult | null>
  income: (input: IncomeClassifierInput, opts: AiCallOptions) => Promise<IncomeClassification>
}
export const classifyDeps = (): ClassifyDeps => ({
  configured: classifierConfigured,
  expense: (input, opts) => classifyExpense(input, opts),
  income: (input, opts) => classifyIncome(input, opts),
})

export type ClassifySettings = LineSettings

// What a „Probelauf“ says of the past bookings Claude was given as examples: how many were read,
// how many of them the prompt teaches (a debit: its expense bookings; a credit: its first 10
// income bookings; none when Claude is not asked), and the booking dates of those taught (null:
// none taught)
export type ExamplesSeen = { read: number; taught: number; from: string | null; until: string | null }

export type ClassifyLineResult =
  // `auto` only: nothing asked, and why
  | { status: 'not_classified'; reason: string }
  | {
    // 'failed': Claude gave no answer that can be used (`error` says why)
    status: 'classified' | 'failed'
    kind: 'expense' | 'bank_income'
    dryRun: boolean
    // Whether the answer was kept on the line: never on a dry run; a failure only where the line
    // had no answer that can be used
    saved: boolean
    // Claude's answer as kept (on a dry run: as it would be), with the hash of its inputs
    answer: BankLineAiAnswer
    error?: string
    // The line's row as the engine builds it with the answer the line now has (on a dry run: this
    // one), and that answer as the page sees it. Without the duplicate check: the page reads the
    // statement again for that.
    row: MatchedTransaction | MatchedIncomeTransaction
    ai: AiView | null
    ms: number
    // A dry run only: the examples Claude was given; null when none: Bookamat could not give them
    // („Buchungshistorie nicht abrufbar“), or the prompt could not read them (the ask then fails as
    // a real one does). Never kept, and not part of the answer's inputs hash.
    examples?: ExamplesSeen | null
  }

// A value the database takes as jsonb: no NUL character, no lone surrogate (as lib/expenses/receipts.ts)
const jsonSafe = <T>(v: T): T =>
  JSON.parse(JSON.stringify(v), (_k, x: unknown) => (typeof x === 'string' ? x.replace(/\u0000/g, '').toWellFormed() : x)) as T

type ListPage = { results?: unknown; next?: unknown } | unknown[] | string | null

/**
 * Up to `limit` bookings of the 12 months up to `today`, read as Bookmatic's getRecentBookings
 * (lib/bookamat.ts) reads them: from each year's books the months touch, the newest year first,
 * until there are `limit`. Unlike Bookmatic, which asks for no order and so gets each year's
 * oldest, each year's newest bookings first (EXAMPLES_ORDERING). A year Bookamat does not have has
 * none; any other failure throws (the caller then gives Claude none: „Buchungshistorie nicht
 * abrufbar“). Deleted bookings are left out after the read: the ones they leave missing come from
 * the next older year's books, not from the same year's next bookings. GET only.
 */
export async function readRecentBookings(creds: BookamatCredentials, limit: number, today: string, deadline?: number): Promise<Record<string, unknown>[]> {
  const w = pastYearWindow(today)
  const out: Record<string, unknown>[] = []
  for (const y of w.years) {
    const want = limit - out.length
    if (want <= 0) break
    const from = w.from > `${y}-01-01` ? w.from : `${y}-01-01`
    const until = w.until < `${y}-12-31` ? w.until : `${y}-12-31`
    let res: ListPage
    try {
      res = await bookamatFetch<ListPage>(creds, y, `bookings/?date_from=${from}&date_until=${until}&limit=${want}&ordering=${EXAMPLES_ORDERING}&format=json`, { deadline })
    } catch (err) {
      if (err instanceof BookamatError && err.code === 'year_missing') continue
      throw err
    }
    const list = Array.isArray(res) ? res : res && typeof res === 'object' && Array.isArray(res.results) ? res.results : null
    if (!list) throw new BookamatError('bookamat', `Bookamat ${y} hat keine Liste von Buchungen geliefert`)
    const live = (list as unknown[]).filter((b): b is Record<string, unknown> =>
      !!b && typeof b === 'object' && typeof (b as { title?: unknown }).title === 'string' && String((b as { status?: unknown }).status ?? '1') !== '3')
    out.push(...live.slice(0, want))
  }
  return out
}

// A dry run's ExamplesSeen: the examples read (null: none) and the ones the prompt teaches of them
// (`teach`); examples the prompt cannot read either: null, as a real ask then fails
function examplesSeenOf(read: readonly unknown[] | null, teach: () => readonly object[]): ExamplesSeen | null {
  if (read === null) return null
  let taught: readonly object[]
  try {
    taught = teach()
  } catch {
    return null
  }
  const dates = taught.map(b => (b as { date?: unknown }).date)
    .filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort()
  return { read: read.length, taught: taught.length, from: dates[0] ?? null, until: dates.at(-1) ?? null }
}

// What the asks read from Bookamat, reused between them (the owner's „go easy“ for 9c, under
// Bookamat's limit of one request at a time): the year's lists and the examples one ask read serve
// the asks after it for up to 10 minutes while this server instance stays warm — one read for a
// run of asks, where each ask read four lists and the examples. Kept as the promise, so asks at
// the same moment share one read. A read that fails is dropped at once (the next ask reads again);
// an ask that joined a read another ask started, which then failed, reads on its own. Nothing else
// reuses them: a booking (lib/expenses/book.ts) and the statement page read the lists afresh. The
// asks only read them and never change them (one ask's lists are the next one's).
type KeptRead = { at: number; read: Promise<unknown> }
const KEPT_READS = new Map<string, KeptRead>()

/** Forgets what was read (tests: a new stand-in Bookamat) */
export function forgetKeptReads(): void {
  KEPT_READS.clear()
}

async function reusedRead<T>(key: string, now: () => number, read: () => Promise<T>): Promise<T> {
  const t = now()
  const fresh = (k: KeptRead) => k.at <= t && t - k.at < READS_REUSE_MS
  const kept = KEPT_READS.get(key)
  if (kept && fresh(kept)) {
    try {
      return await (kept.read as Promise<T>)
    } catch {
      // That read failed (perhaps another ask's, timed by that ask): this ask reads on its own
    }
  }
  for (const [k, v] of KEPT_READS) if (!fresh(v)) KEPT_READS.delete(k)
  const entry: KeptRead = { at: t, read: read() }
  KEPT_READS.set(key, entry)
  entry.read.catch(() => {
    if (KEPT_READS.get(key) === entry) KEPT_READS.delete(key)
  })
  return entry.read as Promise<T>
}
const listsKey = (creds: BookamatCredentials, year: number) => JSON.stringify(['lists', creds.username, creds.country, year])
const examplesKey = (creds: BookamatCredentials, limit: number, today: string) => JSON.stringify(['examples', creds.username, creds.country, limit, today])

async function loadLine(supabase: SupabaseClient, lineId: string): Promise<StoredLine> {
  const { data, error } = await supabase.from('bank_lines').select(LINE_COLUMNS).eq('id', lineId).maybeSingle()
  if (error) throw new BookamatError('database', error.message)
  if (!data) throw new BookamatError('not_found', 'Kontozeile nicht gefunden', 404)
  return data as StoredLine
}

const refuse = (code: ClassifyCode, message: string, status = 409) => new ClassifyError(code, message, status)

// The answer an ask loaded, as the claim and the write find it: none, or the one asked at that time
const loadedAnswerAt = (loaded: BankLineAiAnswer | null | undefined): string | null | undefined =>
  !loaded ? undefined : typeof loaded.at === 'string' && loaded.at ? loaded.at : null
const sameAnswer = (stored: BankLineAiAnswer | null | undefined, loaded: BankLineAiAnswer | null | undefined): boolean =>
  loadedAnswerAt(stored) === loadedAnswerAt(loaded)

/**
 * The ask's claim on its line: set only on an open line with no booking attempt whose claim is
 * none or older than AI_CLAIM_TTL_MS — one ask at a time — and that still has the answer the ask
 * loaded (an ask that another one has answered meanwhile asks Claude for nothing). Not taken:
 * another ask holds it (ai_in_progress), or the line changed meanwhile (line_changed). The
 * claim's value, to release it and to write under it.
 */
async function claimLine(supabase: SupabaseClient, line: Pick<StoredLine, 'id' | 'ai_answer'>, now: () => number): Promise<string> {
  const claimedAt = new Date(now()).toISOString()
  const cutoff = new Date(now() - AI_CLAIM_TTL_MS).toISOString()
  let claim = supabase.from('bank_lines').update({ ai_claim: claimedAt })
    .eq('id', line.id).eq('status', 'open').is('bookamat_pending', null)
    .or(`ai_claim.is.null,ai_claim.lt."${cutoff}"`)
  const loadedAt = loadedAnswerAt(line.ai_answer)
  claim = loadedAt === undefined ? claim.is('ai_answer', null) : loadedAt ? claim.eq('ai_answer->>at', loadedAt) : claim.is('ai_answer->>at', null)
  const { data, error } = await claim.select('id')
  if (error) throw new BookamatError('database', error.message)
  if (data?.length) return claimedAt
  const { data: held, error: heldErr } = await supabase.from('bank_lines').select('status, bookamat_pending, ai_answer').eq('id', line.id).maybeSingle()
  if (heldErr) throw new BookamatError('database', heldErr.message)
  const state = held as { status: string; bookamat_pending: unknown; ai_answer: BankLineAiAnswer | null } | null
  if (state?.status === 'open' && !state.bookamat_pending && sameAnswer(state.ai_answer, line.ai_answer)) throw refuse('ai_in_progress', CLASSIFY_TEXT.inProgress)
  throw refuse('line_changed', CLASSIFY_TEXT.changed)
}

// The claim released, only while it is still this ask's; a failure is logged (it lapses anyway)
async function releaseClaim(supabase: SupabaseClient, lineId: string, claimedAt: string): Promise<void> {
  try {
    const { error } = await supabase.from('bank_lines').update({ ai_claim: null }).eq('id', lineId).eq('ai_claim', claimedAt)
    if (error) console.error('[expenses] AI claim not released:', error.message)
  } catch (err) {
    console.error('[expenses] AI claim not released:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * Asks Claude for line `lineId` and keeps the answer (a dry run keeps nothing). Refused (409, its
 * own code): a line booked, skipped or held by a booking attempt; one Mado never books here (a
 * Mado document's money, an invoice's payment, an account that is no business account or another
 * currency); one a fixed rule books (an own transfer, a card settlement, a refund, a
 * Privateinlage); an anonymous card payment; one a Buchungsregel books or whose rules tie (as its
 * row is built: the receipt's address, the owner's pick); the owner's UID not set (uid_missing);
 * another ask of the line running (ai_in_progress). `auto`: see the module's comment.
 */
export async function classifyLine(
  supabase: SupabaseClient,
  lineId: string,
  settings: ClassifySettings,
  deps: ClassifyDeps,
  opts: { dryRun?: boolean; auto?: boolean; startedAt?: number; now?: () => number } = {},
): Promise<ClassifyLineResult> {
  const now = opts.now ?? Date.now
  const started = opts.startedAt ?? now()
  setExpenseOwner(expenseOwnerOf(settings))
  const creds = credentialsOf(settings)
  const hints = vendorHintsInEffect(settings.vendor_hints)

  // The line and its state
  const line = await loadLine(supabase, lineId)
  const tx = lineTransaction(line)
  const kind = lineKind(line)
  const debit = kind === 'expense'
  if (line.status === 'booked') throw refuse('line_booked', CLASSIFY_TEXT.booked)
  if (line.status === 'skipped') throw refuse('line_skipped', CLASSIFY_TEXT.skipped)
  if (line.bookamat_pending || (line.bookamat_claim && Date.parse(line.bookamat_claim) > now() - CLAIM_TTL_MS)) {
    throw refuse('line_pending', CLASSIFY_TEXT.pending)
  }

  // The rules (their keywords decide a refund; their accounts are found once the year's lists are read)
  const { data: ruleData, error: ruleErr } = await supabase.from('booking_rules').select('*').order('name').order('id')
  if (ruleErr) throw new BookamatError('database', ruleErr.message)
  const rules = (ruleData ?? []) as BookingRule[]

  // What Mado never books from here: a Mado document's money, a credit recorded on an invoice
  const named = namedDocument(tx, await readMadoNumbers(supabase))
  if (named) throw refuse('mado_document', madoDocumentText(named, !debit))
  if (!debit) {
    const { data: paid, error: paidErr } = await supabase.from('payments').select('import_ref').eq('import_ref', line.line_key)
    if (paidErr) throw new BookamatError('database', paidErr.message)
    if ((paid ?? []).length) throw refuse('invoice_payment', LINE_TEXT.invoicePayment)
  }

  // The fixed rules book these without Claude
  if (debit) {
    if (ownTransfer(tx)) throw refuse('fixed_rule', CLASSIFY_TEXT.ownTransfer)
    if (cardSettlement(tx)) throw refuse('fixed_rule', CLASSIFY_TEXT.cardSettlement)
    if (isNonBookable(tx)) throw refuse('anonymous_card', CLASSIFY_TEXT.anonymous)
  } else {
    const refund = refundReason(tx, vendorsOf(rules, null))
    if (refund) throw refuse('fixed_rule', CLASSIFY_TEXT.refund(refund))
    if (privateDepositKind(tx)) throw refuse('fixed_rule', CLASSIFY_TEXT.privateDeposit)
  }

  // By itself only from the switch-over date on (D14), and only once
  if (opts.auto) {
    if (!settings.expenses_from) return { status: 'not_classified', reason: CLASSIFY_TEXT.notSwitched }
    if (String(line.booked_on) < settings.expenses_from) return { status: 'not_classified', reason: CLASSIFY_TEXT.beforeSwitch }
    if (line.ai_answer && !line.ai_answer.error) return { status: 'not_classified', reason: CLASSIFY_TEXT.askedBefore }
    if (!autoAskAllowed(line.ai_answer)) return { status: 'not_classified', reason: CLASSIFY_TEXT.failedTooOften }
  }
  if (!deps.configured()) throw refuse('ai_not_configured', CLASSIFY_TEXT.notConfigured, 503)
  // The guards keep the owner's own UID off a supplier and a client: without it nothing is asked
  if (!(settings.uid_number ?? '').trim()) throw refuse('uid_missing', CLASSIFY_TEXT.uidMissing)

  // The year the line is booked in (the Buchungsdatum as the owner set it), its lists
  const answerKind = debit ? 'expense' : 'income'
  const year = Number(bookingDateOf(tx, line.review?.override, engineKind(kind)).slice(0, 4))
  const readsUntil = started + READS_BUDGET_MS
  let lists: BookamatAccounts
  try {
    lists = await reusedRead(listsKey(creds, year), now, () => readExpenseAccounts(creds, year, readsUntil))
  } catch (err) {
    throw refuse('accounts', CLASSIFY_TEXT.accounts(year, err), 502)
  }
  // A business account, in euro (as the booking checks it): no other line goes to Claude
  const gate = accountGate(settings, tx, lists)
  if (gate) throw refuse('not_bookable', gate)

  // A Buchungsregel's row, or rules to choose among, as the row is built
  const ctx: AiContext = { hints }
  const vendors = vendorsOf(rules, lists)
  const built = lineRow(line, vendors, lists, ctx)
  if (built.kind === 'expense' && built.row.vendor) throw refuse('rule_row', CLASSIFY_TEXT.ruleRow)
  if (built.kind === 'expense' && isOpenRuleChoice(built.row)) throw refuse('rule_row', CLASSIFY_TEXT.ruleChoice)

  // One ask at a time: claimed once nothing refuses the line any more (a dry run writes nothing,
  // not even the claim), released however the ask ends
  const claimedAt = opts.dryRun ? null : await claimLine(supabase, line, now)
  try {
    return await askClaude(claimedAt)
  } finally {
    if (claimedAt) await releaseClaim(supabase, line.id, claimedAt)
  }

  // The ask itself: the examples, Claude, the answer kept
  async function askClaude(claimedAt: string | null): Promise<ClassifyLineResult> {
    // The examples, once (or as an ask before read them); unreadable: none („Buchungshistorie nicht abrufbar“)
    const today = new Date(now()).toISOString().slice(0, 10)
    const limit = debit ? EXPENSE_EXAMPLES : INCOME_EXAMPLES
    const examples = await reusedRead(examplesKey(creds, limit, today), now, () => readRecentBookings(creds, limit, today, readsUntil)).catch(() => null)

    // Claude, within the request's time
    const deadline = started + CLASSIFY_BUDGET_MS
    const signal = AbortSignal.timeout(Math.max(1, deadline - now()))
    const call = classifierOptions({ deadline, now, signal })
    if (!call) throw refuse('no_time', CLASSIFY_TEXT.noTime, 504)
    const receipt = lineReceiptOf(line)
    const at = new Date(now()).toISOString()
    const inputs = aiInputsHash(lineAiInputs(line, answerKind, year))
    let answer: BankLineAiAnswer
    // A dry run says which examples Claude was given: those the prompt teaches, worked out from
    // the very input the classifier gets (classifier.ts expenseExamplesTaught, income-classifier.ts
    // incomeExamplesTaught)
    let seen: ExamplesSeen | null = null
    if (debit) {
      const input: ExpenseClassifierInput = {
        transaction: tx, accounts: lists, vendors, pastBookings: examples as PastBooking[] | null, vendorHints: hints,
        invoiceText: receipt.text, receipt: receipt.facts,
      }
      if (opts.dryRun) seen = examplesSeenOf(examples, () => expenseExamplesTaught(input))
      const r = await deps.expense(input, call)
      if (!r) throw refuse('ai_not_configured', CLASSIFY_TEXT.notConfigured, 503)
      answer = 'error' in r
        ? { kind: 'expense', model: CLASSIFIER_MODEL, at, inputs, answer: null, error: signal.aborted ? CLASSIFY_TEXT.timeout : r.error }
        : { kind: 'expense', model: r.model, at, inputs, answer: r.answer as Record<string, unknown>, error: null }
    } else {
      const input: IncomeClassifierInput = { tx, lists, vendors, examples: examples as IncomeExampleBooking[] | null }
      if (opts.dryRun) seen = examplesSeenOf(examples, () => incomeExamplesTaught(input))
      const r = await deps.income(input, call)
      answer = 'error' in r
        ? { kind: 'income', model: INCOME_CLASSIFIER_MODEL, at, inputs, answer: null, error: signal.aborted ? CLASSIFY_TEXT.timeout : r.error }
        : { kind: 'income', model: r.model, at, inputs, answer: r.answer as Record<string, unknown>, error: null }
    }
    // A failure counts the asks of the line that failed in a row (`auto` stops after three)
    if (answer.error) answer.attempts = failedAttempts(line.ai_answer?.kind === answer.kind ? line.ai_answer : null) + 1
    answer = jsonSafe(answer)

    // Kept on an open line with no booking attempt, under this ask's claim, over the answer the ask
    // loaded (none, or the one of that time) — a late ask never overwrites a newer one; a failure
    // never replaces an answer that can be used
    const saved = !!claimedAt && (!answer.error || !line.ai_answer?.answer)
    if (saved) {
      let write = supabase.from('bank_lines').update({ ai_answer: answer })
        .eq('id', line.id).eq('status', 'open').is('bookamat_pending', null).eq('ai_claim', claimedAt)
      const loadedAt = loadedAnswerAt(line.ai_answer)
      write = loadedAt === undefined ? write.is('ai_answer', null) : loadedAt ? write.eq('ai_answer->>at', loadedAt) : write.is('ai_answer->>at', null)
      const { data, error } = await write.select('id')
      if (error) throw new BookamatError('database', error.message)
      if (!data?.length) throw refuse('line_changed', CLASSIFY_TEXT.changed)
    }

    // The row with the answer the line now has
    const shown = saved || opts.dryRun ? answer : line.ai_answer ?? null
    const row = lineRow({ ...line, ai_answer: shown }, vendors, lists, ctx)
    return {
      status: answer.error ? 'failed' : 'classified',
      kind,
      dryRun: !!opts.dryRun,
      saved,
      answer,
      ...(answer.error ? { error: answer.error } : {}),
      row: row.row,
      ai: row.ai ?? null,
      ms: now() - started,
      ...(opts.dryRun ? { examples: seen } : {}),
    }
  }
}
