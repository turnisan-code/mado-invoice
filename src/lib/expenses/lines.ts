// Statement lines on the server (PR 9a): a stored line read back as the engine's transaction and
// row, the bookings Bookamat has around the lines, and the one duplicate check the page shows and
// the booking applies — the same assignment of bookings to lines, over every open line near them and
// those the owner skipped, never a booking Mado recorded on another line.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankBookingKind, BankLine, BankLineReceiptSearch, BankLineReview, BookingRule } from '@/types'
import { BookamatError, bookamatFetch, type BookamatCredentials } from '@/lib/bookamat'
import { bookingKey, PAGED_ORDERING } from '@/lib/bookamat-search'
import { isImportedPayment } from '@/lib/services/payments'
import { vendorsOf } from './rules'
import {
  analyseCredit, analyseExpense, annotateDuplicates, applyRulePick, askedAbout, duplicateWindow, lineBankName, withRuleFactNotes, withStoredAnswer,
  type AnalysedLine, type StoredGmailFind,
} from './analyse'
import { addressesOnReceipt, recheckRuleChoice, ruleChoiceAddresses, withoutChoiceNote } from './rule-match'
import { withGmailCandidate } from './gmail-attach'
import { handReadOf, photoLike } from './receipt-state'
import { rowWithHandRead, rowWithOtherSplit, rowWithUnreadPhoto } from './hand-receipt'
import { receiptChecks } from './receipt-checks'
import { entryDate, receiptFigures, withReceiptData, type Prepared } from './receipt-data'
import { isForeignCurrency } from './vat-origin'
import { transactionOfCells } from './csv-parser'
import { normTitle, toBookingLite, yearKey, yearsOf, type BookingLike, type BookingLite } from './duplicates'
import { cashHit, cashSide } from './cash-match'
import { bookingOf, cashPaidIn, cashStateOf, cashTitle, type CashRow } from './cash-rows'
import { CLAIM_TTL_MS, liveBooking } from './post-booking'
import { ownTransfer } from './own-transfer'
import { cardSettlement } from './card-settlement'
import { isNonBookable } from './classifier'
import { eur } from './money'
import { bookingDateOf, deDate } from './booking-dates'
import { refundReason, privateDepositKind } from './refunds'
import {
  aiInputsHash, autoAskAllowed, failedAttempts, lineAiInputs, lineReceiptOf, noRuleDebit, AI_UNREADABLE_NOTE, NO_AI_CONTEXT, NO_RECEIPT,
  type AiContext, type AiView,
} from './ai-answer'
import type { BookamatAccounts, DuplicateInfo, EasybankTransaction, MatchedIncomeTransaction, MatchedTransaction, Vendor } from './types'

export const LINE_COLUMNS = 'id, line_key, cells, booked_on, amount, currency, statement_iban, status, review, receipt_path, receipt_name, receipt_search, receipt_gmail, ai_answer, ai_claim, bookamat_claim, bookamat_pending'

export type StoredLine = Pick<BankLine, 'id' | 'line_key' | 'cells' | 'booked_on' | 'amount' | 'currency' | 'statement_iban' | 'status' | 'review' | 'receipt_path' | 'receipt_name' | 'receipt_search' | 'receipt_gmail' | 'ai_answer' | 'ai_claim' | 'bookamat_claim' | 'bookamat_pending'>

export const lineKind = (line: Pick<BankLine, 'amount'>): BankBookingKind => (Number(line.amount) < 0 ? 'expense' : 'bank_income')
export const engineKind = (kind: BankBookingKind): 'expense' | 'income' => (kind === 'expense' ? 'expense' : 'income')

export function lineTransaction(line: Pick<BankLine, 'cells'>): EasybankTransaction {
  const tx = transactionOfCells(line.cells)
  if (!tx) throw new BookamatError('bookamat', 'Diese Kontozeile ist nicht lesbar', 400)
  return tx
}

// `ai`: Claude's last answer for the line as the page sees it (LineView.ai), when the row takes
// answers (no Buchungsregel, no fixed rule); null else. A debit's `review`: the owner's with what they
// prepared on the phone for its photo laid under it (`prepared`), as `row` has its fields; the line's
// own `review` holds only what they set at the line
export type LineRow =
  | { kind: 'expense'; row: MatchedTransaction; ai?: AiView | null; review: BankLineReview; prepared: Prepared | null }
  | { kind: 'bank_income'; row: MatchedIncomeTransaction; ai?: AiView | null }

// A line as the engine books it: the Analyse (lib/expenses/analyse.ts) with what the owner set
// on it — the rule picked, the fields, the split lines, the bookings said not to be it —, what they
// prepared on the phone for its photo (receipt-data.ts), and Claude's stored answer (PR 9c),
// checked with `ai` (the owner's vendor hints in effect): every caller that builds rows for the page
// or the booking passes the same. A stored answer that cannot be read never takes the row
// down, nor the statement or the booking it is part of: the row is built without it, with ai_error
// AI_UNREADABLE_NOTE, and the failure is logged.
export function lineRow(
  line: Pick<BankLine, 'cells' | 'amount' | 'review' | 'receipt_path'> & Partial<Pick<BankLine, 'receipt_search' | 'receipt_gmail' | 'ai_answer'>>,
  vendors: readonly Vendor[], lists: BookamatAccounts | null, ai: AiContext = NO_AI_CONTEXT,
): LineRow {
  const tx = lineTransaction(line)
  const review = line.review ?? {}
  const override = review.override ?? {}
  const ack = review.ack_duplicate_ids ?? []
  const kind = lineKind(line)
  // Claude's last answer, and whether the line has outgrown it: its cells, its year (the
  // Buchungsdatum as the owner set it), its receipt (ai-answer.ts)
  const answerKind = kind === 'expense' ? 'expense' : 'income'
  const stored = line.ai_answer && line.ai_answer.kind === answerKind ? line.ai_answer : null
  const year = Number(bookingDateOf(tx, override, answerKind).slice(0, 4))
  let unreadable = false
  // The step with the stored answer, or the row without it when that step throws
  const withAnswer = <T>(step: () => T, without: () => T): T => {
    if (!stored) return step()
    try {
      return step()
    } catch (err) {
      unreadable = true
      console.error('[expenses] stored AI answer not readable:', err instanceof Error ? err.message : String(err))
      return without()
    }
  }
  const outdated = withAnswer(() => !!stored && stored.inputs !== aiInputsHash(lineAiInputs(line, answerKind, year)), () => false)
  const view = (takes: boolean): AiView | null =>
    stored && takes
      ? {
        kind: stored.kind, model: stored.model, at: stored.at, error: unreadable ? AI_UNREADABLE_NOTE : stored.error, outdated,
        ...(stored.error ? { attempts: failedAttempts(stored) } : {}), autoAsk: autoAskAllowed(stored),
      }
      : null
  if (kind === 'expense') {
    // The receipt the line's Gmail search attached, with what it found (PR 9b); a PDF of its list
    // the owner attached („Anhängen“) as Bookmatic's page made it the row's (lib/expenses/gmail-attach.ts),
    // its invoice address deciding among the rules the row was chosen among (recheckRuleChoice);
    // then the rule the owner picked — a receipt its sender did not send drops out
    const found = storedFind(line.receipt_search ?? null)
    const fromList = line.receipt_gmail ?? null
    const hand = !!line.receipt_path && !fromList && !found?.chosen
    let row = analyseExpense(tx, vendors, lists, { receipt: hand, found })
    if (fromList) {
      row = withGmailCandidate(row, fromList.candidate, { name: fromList.name, extracted: fromList.extracted, unreadable: fromList.unreadable })
      row = recheckRuleChoice(row, addressesOnReceipt(fromList.text, ruleChoiceAddresses(row))).row
    }
    row = applyRulePick(row, review.rule_id, hand)
    // D23: what Mado read of a Beleg by hand — its fields, and a note when it speaks against it
    const handRead = hand ? handReadOf(line) : null
    // What the owner prepared on the phone, laid over the review from here on. Its figures stand for
    // those read
    let laid = withReceiptData(review, handRead, row, lists)
    const entry = laid.prepared ? handRead?.data?.entry ?? null : null
    if (handRead) {
      // `extracted_amount` is in euros
      const paid = entry && !isForeignCurrency(entry.currency ?? handRead.read?.currency) ? receiptFigures(entry, handRead.photo ?? null).charged : null
      row = rowWithHandRead(row, handRead, entry ? { paid, date: entryDate(entry, handRead) } : null)
    }
    // Job 2: with a rule only — Claude's answer is „Prüfen“ by itself
    if (row.vendor && photoLike(line)) row = rowWithUnreadPhoto(row)
    // Claude's answer once the receipt is settled (a row no rule takes), then D20's notes on a
    // Buchungsregel's row with the receipt it keeps (lib/expenses/analyse.ts) — last, so no later
    // step makes such a row „Bereit“ again
    const receipt = lineReceiptOf(line)
    const before = row
    // Where the phone names the Steuerkonto, Claude's answer is not used
    const answer = laid.prepared?.accountFound ? { stored: null, outdated: false } : { stored, outdated }
    const booked = laid.review
    row = withAnswer(
      () => withStoredAnswer(before, lists, { ...answer, receipt, hints: ai.hints, review: booked }),
      // As a row never asked (the safety net still says what it needs), else as it was
      () => {
        try {
          return { ...withStoredAnswer(before, lists, { stored: null, outdated: false, receipt, hints: ai.hints, review: booked }), ai_error: AI_UNREADABLE_NOTE }
        } catch {
          return { ...before, ai_error: AI_UNREADABLE_NOTE }
        }
      },
    )
    row = withRuleFactNotes(row, lists, receiptKept(line, row) ? receipt : NO_RECEIPT)
    // Nor does it wait for a rule to be chosen where several fit: the phone's answer books it
    if (laid.prepared?.accountFound && row.match_note) row = { ...row, match_note: withoutChoiceNote(row.match_note) || null }
    if (entry && handRead && laid.prepared) {
      row = { ...row, receipt_checks: receiptChecks({ row, override: booked.override, merchant: laid.prepared.merchant, rental: entry.rental, hand: handRead, receipt, lists }) }
      // Again, with the checks, and with Claude's Steuerkonto where the phone's is none
      laid = withReceiptData(review, handRead, row, lists)
    }
    // Job 2: „Beleg entfernen“ takes a photo's split with it (receipt-back.ts), but not one the owner
    // changed, and a tab open since before can save it again
    if (review.split_from && review.split_from !== handRead?.sha256) row = rowWithOtherSplit(row)
    return {
      kind: 'expense',
      row: { ...row, override: laid.review.override ?? {}, ...(laid.review.lines?.length ? { booking_lines: laid.review.lines } : {}), ack_duplicate_ids: ack },
      ai: view(noRuleDebit(row) && !laid.prepared?.accountFound),
      ...laid,
    }
  }
  const credit = withAnswer(
    () => analyseCredit(tx, vendors, lists, { ai: { stored, outdated } }),
    () => ({ ...analyseCredit(tx, vendors, lists), ai_error: AI_UNREADABLE_NOTE }),
  )
  return {
    kind: 'bank_income',
    row: { ...credit, override, ack_duplicate_ids: ack },
    // A refund and a Privateinlage follow their fixed rules: no answer of Claude's is theirs
    ai: view(!refundReason(tx, [...vendors]) && !privateDepositKind(tx)),
  }
}

// A line's stored search as the row reads it (lib/expenses/analyse.ts StoredGmailFind); D23: one
// kept only for a hand read is no search
export function storedFind(search: BankLineReceiptSearch | null): StoredGmailFind | null {
  if (!search || search.origin === 'hand') return null
  const c = search.chosen
  return {
    chosen: c ? { messageId: c.message_id, partId: c.part_id, fileName: c.file_name, subject: c.subject, date: c.date, via: c.via, bodyText: c.body_text ?? '' } : null,
    check: c ? search.check : null,
    read: c ? search.read : null,
    text: c ? search.text : null,
    note: search.note,
    plainNote: search.plain_note,
    candidates: search.candidates ?? [],
    failed: search.failed ?? [],
  }
}

type ListPage = { results?: unknown; next?: unknown } | unknown[] | string | null

// Every booking dated in the window, year by year (Bookmatic lib/bookamat.ts
// getBookingsInWindow), every page in the same order (lib/bookamat-search.ts PAGED_ORDERING); a
// year Bookamat does not have has none. Deleted ones are left out. An answer that is no list of
// bookings with their lines fails the check: a duplicate check that cannot read Bookamat books
// nothing.
export async function readBookingsInWindow(creds: BookamatCredentials, w: { from: string; until: string }, deadline?: number): Promise<BookingLite[]> {
  const out: BookingLite[] = []
  for (const y of yearsOf(w)) {
    const from = w.from > `${y}-01-01` ? w.from : `${y}-01-01`
    const until = w.until < `${y}-12-31` ? w.until : `${y}-12-31`
    for (let page = 1; ; page++) {
      if (page > 20) throw new BookamatError('bookamat', `Zu viele Buchungen zwischen ${from} und ${until}`)
      let res: ListPage
      try {
        res = await bookamatFetch<ListPage>(creds, y, `bookings/?date_from=${from}&date_until=${until}&limit=500&ordering=${PAGED_ORDERING}${page > 1 ? `&page=${page}` : ''}&format=json`, { deadline })
      } catch (err) {
        if (page === 1 && err instanceof BookamatError && err.code === 'year_missing') break
        throw err
      }
      const list = Array.isArray(res) ? res : res && typeof res === 'object' && Array.isArray(res.results) ? res.results : null
      if (!list) throw new BookamatError('bookamat', `Bookamat ${y} hat keine Liste von Buchungen geliefert`)
      for (const raw of list as (BookingLike & { status?: unknown })[]) {
        if (!raw || typeof raw !== 'object' || !Number.isInteger(Number(raw.id)) || typeof raw.title !== 'string' || typeof raw.date !== 'string') {
          throw new BookamatError('bookamat', `Bookamat ${y} hat eine Buchung geliefert, die nicht lesbar ist`)
        }
        if (String(raw.status ?? '1') === '3') continue
        if (!Array.isArray(raw.amounts)) throw new BookamatError('bookamat', `Bookamat ${y} hat Buchung #${raw.id} ohne ihre Zeilen geliefert`)
        out.push(toBookingLite({ ...raw, id: Number(raw.id) }))
      }
      const next = Array.isArray(res) ? null : (res as { next?: unknown }).next
      if (!next || !list.length) break
    }
  }
  return out
}

const PAGE = 1000

// The bookings Mado recorded, by `yearKey`
export type Recorded = {
  // Receipts paid in cash that were booked from the phone
  onCash: Set<string>
  // Bookings Mado recorded on a document (an invoice's payment, a credit note's refund)
  onDocuments: Set<string>
  // Bookings Mado recorded on a statement line, by line
  onLines: Map<string, string>
  // Those document bookings whose payment the statement import recorded (payments.import_ref), with that
  // line's key: the money of that statement line, accounted for there, and no other line's
  ofImportedPayment: Map<string, string>
}

// The bookings Mado recorded in these years, read page by page
export async function readRecorded(supabase: SupabaseClient, years: readonly number[]): Promise<Recorded> {
  const onDocuments = new Set<string>()
  const onCash = new Set<string>()
  const onLines = new Map<string, string>()
  const ofImportedPayment = new Map<string, string>()
  if (!years.length) return { onDocuments, onLines, onCash, ofImportedPayment }
  const byPayment = new Map<string, string>()
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from('bookamat_bookings').select('id, year, booking_id, bank_line_id, document_id, payment_id')
      .in('year', [...years]).order('id').range(from, from + PAGE - 1)
    if (error) throw new BookamatError('database', error.message)
    const rows = (data ?? []) as { year: number; booking_id: string; bank_line_id: string | null; document_id: string | null; payment_id: string | null }[]
    for (const r of rows) {
      const id = bookingKey(r.year, r.booking_id)
      if (r.bank_line_id) onLines.set(id, r.bank_line_id)
      else if (r.document_id) {
        onDocuments.add(id)
        if (r.payment_id) byPayment.set(r.payment_id, id)
      } else onCash.add(id)
    }
    if (rows.length < PAGE) break
  }
  const paymentIds = [...byPayment.keys()]
  for (let i = 0; i < paymentIds.length; i += 200) {
    const { data, error } = await supabase.from('payments').select('id, import_ref').in('id', paymentIds.slice(i, i + 200))
    if (error) throw new BookamatError('database', error.message)
    for (const p of (data ?? []) as { id: string; import_ref: string | null }[]) {
      if (isImportedPayment(p)) ofImportedPayment.set(byPayment.get(p.id)!, p.import_ref!)
    }
  }
  return { onDocuments, onLines, onCash, ofImportedPayment }
}

export type DuplicateCheck = {
  // Each given line's row with the booking it most likely repeats (lib/expenses/analyse.ts)
  rows: Map<string, MatchedTransaction | MatchedIncomeTransaction>
  // The lines whose booking — as if the owner had said nothing about it — is one Mado recorded on
  // a document: that document's money, never booked from the line. Not one on another
  // Zahlungsmittelkonto (an invoice paid in cash): the owner is asked
  documentMatches: Map<string, DuplicateInfo>
  // The bookings each given line's owner said are not its payment („Trotzdem buchen“), as the
  // window read has them (one Bookamat no longer has, or outside the window, is not there): what
  // Claude's batch shows on its card (9d)
  acknowledged: Map<string, BookingLite[]>
  // Every booking the window read has: what Bookamat had before a line of this run is posted
  bookings: BookingLite[]
  failed: string | null
  // The failure's code (a BookamatError's: 'busy', 'rate_limited' …), null when none or unknown
  failedCode: string | null
}

const dayBefore = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10)
const dayAfter = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

// How far before the first day of the window a debit's cash receipt can lie: up to a week before the debit
// where the bank names no card day (the window looks five days back), else the day before the card day
const CASH_DAYS = 3

// A debit beside the receipts the owner paid in cash and booked from the phone: „Bar“ may have been the
// wrong tap. Only asked, also of the booking the check found by itself; not once the owner said „not
// this one“ (`ack`). One being booked, or whose outcome nobody knows yet, lets no debit it may be
// through: this check may have missed it by a moment. `bank`: the line's own account; a booking the owner
// moved there in Bookamat, as the question says, is paid in cash no more and asked about like any other. One
// the check didn't find by itself only once its amount is right too, or a skipped line has it
function withCash(row: MatchedTransaction, ack: readonly number[], cash: readonly CashRow[], onCash: ReadonlySet<string>, bank: string | null | undefined, bookings: readonly BookingLite[], theirs: ReadonlySet<number>): MatchedTransaction {
  const idOf = (c: CashRow) => Number(bookingOf(c)?.booking_id) || 0
  const found = row.duplicate_of
  const moved = !!bank && normTitle(found?.bank) === normTitle(bank)
  if (found) return onCash.has(yearKey(found)) ? askedAbout({ ...row, duplicate_of: { ...found, ...(moved ? {} : { cash: true as const }) } }) : row
  const tx = row.transaction
  if (!cash.length || ownTransfer(tx) || cardSettlement(tx) || isNonBookable(tx)) return row
  const hits = cash.filter(c => (idOf(c) || ['running', 'unclear'].includes(cashStateOf(c, Date.now()))) && !ack.includes(idOf(c))
    && cashHit(cashSide(c), tx))
    .sort((a, b) => (a.paid_on < b.paid_on ? 1 : -1))
  const open = hits.find(c => !idOf(c))
  if (open) return { ...row, duplicate_check_failed: `Barbeleg vom ${deDate(open.paid_on)} über ${eur(Number(open.total))} unklar: unter „Belege“ nachsehen` }
  const [c] = hits
  if (!c) return row
  // As Bookamat has it by now. On the line's account, and its amount right or a skipped line's: nothing is left to change there
  const b = bookings.find(x => x.id === idOf(c)), total = b?.total ?? Number(c.total)
  const skipped = theirs.has(idOf(c)), done = !!b && !!bank && normTitle(b.bank) === normTitle(bank) && (skipped || Math.abs(total - Math.abs(tx.amount)) < 0.005)
  return { ...row, duplicate_of: { id: idOf(c), title: b?.title ?? cashTitle(c), date: b?.date ?? c.paid_on, total, certain: false, ...(done ? (skipped ? { skipped: true as const } : {}) : { cash: true as const }) } }
}

// The duplicate check of `lines` (open, with their rows built): over these and every other open or
// skipped line of the store whose window meets theirs, in one fixed order, so the page and the
// booking give each booking to the same line. Bookings recorded on other lines are none of theirs.
export async function checkDuplicates(
  supabase: SupabaseClient,
  creds: BookamatCredentials,
  lines: readonly (StoredLine & { built: LineRow })[],
  rules: readonly BookingRule[],
  accounts: (year: number) => BookamatAccounts | null,
  deadline?: number,
  // The rows' AI context (lineRow): the other open lines' rows are built as the page's are
  ai: AiContext = NO_AI_CONTEXT,
): Promise<DuplicateCheck> {
  const rows = new Map<string, MatchedTransaction | MatchedIncomeTransaction>()
  const toAnalysed = (l: StoredLine, b: LineRow): AnalysedLine => {
    // A booking reads its own lines' years only, the page every line's: a year beside names the account too
    const year = Number(String(l.booked_on).slice(0, 4))
    const said = { ack: l.review?.ack_duplicate_ids, bank: [year, year - 1, year + 1].map(y => lineBankName(b.row.transaction, accounts(y))).find(Boolean) }
    return b.kind === 'expense'
      ? { kind: 'expense', row: b.row, override: b.row.override, ...said }
      : { kind: 'income', row: b.row, override: l.review?.override, ...said }
  }
  const given = lines.map(l => ({ line: l as StoredLine, built: l.built }))
  const w0 = duplicateWindow(given.map(g => toAnalysed(g.line, g.built)))
  if (!w0) {
    for (const g of given) rows.set(g.line.id, g.built.row)
    return { rows, documentMatches: new Map(), acknowledged: new Map(), bookings: [], failed: null, failedCode: null }
  }
  try {
    // The other lines whose own window meets this one (5 days of card lag, the month back
    // of a day of payment)
    const near = async (status: BankLine['status']) => {
      const { data, error } = await supabase.from('bank_lines').select(LINE_COLUMNS).eq('status', status)
        .gte('booked_on', dayBefore(w0.from, 40)).lte('booked_on', dayAfter(w0.until, 40)).order('booked_on').order('id').limit(3000)
      if (error) throw new BookamatError('database', error.message)
      return (data ?? []) as StoredLine[]
    }
    const [openLines, skippedLines] = await Promise.all([near('open'), near('skipped')])
    // A credit the statement import recorded is its invoice's payment, never booked from its line: it stays open,
    // and takes no booking another credit may have. A debit meets no credit: nothing to read for it
    const credits = given.some(g => g.built.kind === 'bank_income') ? openLines.filter(l => lineKind(l) === 'bank_income').map(l => l.line_key) : []
    const onInvoices = new Set<string>()
    for (let i = 0; i < credits.length; i += 200) {
      const { data, error } = await supabase.from('payments').select('import_ref').in('import_ref', credits.slice(i, i + 200))
      if (error) throw new BookamatError('database', error.message)
      for (const p of (data ?? []) as { import_ref: string }[]) onInvoices.add(p.import_ref)
    }
    const ids = new Set(given.map(g => g.line.id))
    const withRows = (lines: readonly StoredLine[]) => lines.filter(l => !ids.has(l.id)).flatMap(l => {
      try {
        // Their titles need no accounts: a rule's comes from its template, an AI row's from
        // Claude's answer (lib/expenses/analyse.ts withStoredAnswer), lists or not
        const lists = accounts(Number(String(l.booked_on).slice(0, 4)))
        return [{ line: l, built: lineRow(l, vendorsOf(rules, lists), lists, ai) }]
      } catch { return [] }
    })
    const all = [...given, ...withRows(openLines.filter(l => !onInvoices.has(l.line_key)))].sort((a, b) => String(a.line.booked_on).localeCompare(String(b.line.booked_on)) || a.line.id.localeCompare(b.line.id))
    const analysed = all.map(a => toAnalysed(a.line, a.built))
    const skipped = withRows(skippedLines).map(a => toAnalysed(a.line, a.built))
    const w = duplicateWindow([...analysed, ...skipped])!
    const [bookings, paid, recorded] = await Promise.all([
      readBookingsInWindow(creds, w, deadline), cashPaidIn(supabase, dayBefore(w0.from, CASH_DAYS), w0.until), readRecorded(supabase, yearsOf(w)),
    ])
    // None whose booking the owner deleted in Bookamat. One that wasn't read may only have another day by now:
    // Bookamat is asked for its number, where a debit may be it. No answer: it counts as there. One of the
    // last minutes may have been booked after that
    const mayBe = (c: CashRow) => given.some(g => g.built.kind === 'expense' && cashHit(cashSide(c), (g.built.row as MatchedTransaction).transaction))
    const asked = await Promise.all(paid.map(async c => {
      const b = bookingOf(c)
      if (!b || bookings.some(x => x.id === Number(b.booking_id)) || Date.parse(c.created_at) > Date.now() - CLAIM_TTL_MS || !mayBe(c)) return undefined
      return liveBooking(creds, b, deadline).catch(() => undefined)
    }))
    const cash = paid.filter((_, k) => asked[k] !== null)
    const live = [...bookings, ...(asked as (Partial<BookingLike> | null | undefined)[]).flatMap(b => (typeof b?.title === 'string' && typeof b.date === 'string' && Array.isArray(b.amounts) && b.amounts.length && b.amounts.every(a => a?.amount) ? [toBookingLite({ ...b, id: Number(b.id) } as BookingLike)] : []))]
    // Bookings recorded on a line, or of a payment the statement import recorded, are those lines'
    const index = bookings.filter(b => !recorded.onLines.has(yearKey(b)) && !recorded.ofImportedPayment.has(yearKey(b)))
    const checked = annotateDuplicates(analysed, index)
    // A line the owner skipped may be booked: one of these is then its booking, and an open line put away
    // for it would be booked by nobody. Those told „not this one“ have fewer left to choose from: they go
    // first, so that two skipped lines seldom count one booking. `left`: what the open lines have beside those
    // A purchase paid in cash is not the booking of a bank line, and puts no other away
    const here = index.filter(b => !b.bank || skipped.some(l => !l.bank || normTitle(l.bank) === normTitle(b.bank!)))
    const theirs = new Set<number>()
    for (const told of [true, false]) {
      const free = here.filter(b => !theirs.has(b.id))
      for (const r of annotateDuplicates(skipped.filter(l => !!l.ack?.length === told), free)) if (r.duplicate_of) theirs.add(r.duplicate_of.id)
    }
    const left = theirs.size ? annotateDuplicates(analysed, index.filter(b => !theirs.has(b.id))) : checked
    // So may a credit recorded on an invoice while Mado knows no booking of it: made by hand, that booking waits
    // for the transfer's question, and an equal credit put away for it would be booked by nobody. `beside`: what
    // the open lines have beside those too
    const booked = new Set(recorded.ofImportedPayment.values())
    const unbooked = withRows(openLines.filter(l => onInvoices.has(l.line_key) && !booked.has(l.line_key))).map(a => toAnalysed(a.line, a.built))
    const invoices = new Set(annotateDuplicates(unbooked, index.filter(b => !theirs.has(b.id) && !recorded.onDocuments.has(yearKey(b)))).flatMap(r => (r.duplicate_of?.certain ? [r.duplicate_of.id] : [])))
    const beside = invoices.size ? annotateDuplicates(analysed, index.filter(b => !theirs.has(b.id) && !invoices.has(b.id))) : left
    // The same assignment without what the owner said: a document's booking stays its own line's, also once that
    // one is skipped. An equal line is then only asked about it: held for it, it would be booked by nobody
    const unsaid = [...skipped, ...analysed].map(a => ({ ...a, ack: [] }))
    const bare = annotateDuplicates(unsaid, index).slice(skipped.length)
    // Given another booking of its amount there (a purchase paid in cash, say), a skipped one may be a document's
    // money all the same: that is seen where only the documents' bookings are given
    const ofSkipped = new Set(annotateDuplicates(unsaid, index.filter(b => recorded.onDocuments.has(yearKey(b)))).slice(0, skipped.length).flatMap(r => (r.duplicate_of ? [yearKey(r.duplicate_of)] : [])))
    const ofDocument = bare.map(({ duplicate_of: m }) => (m && !m.elsewhere && !m.onlyAsked && recorded.onDocuments.has(yearKey(m)) && !ofSkipped.has(yearKey(m)) ? m : null))
    const documentMatches = new Map<string, DuplicateInfo>()
    const acknowledged = new Map<string, BookingLite[]>()
    const byId = new Map(bookings.map(b => [b.id, b]))
    all.forEach((a, k) => {
      if (!ids.has(a.line.id)) return
      // „Bereits gebucht“ puts a line away unseen. It is only asked where another line may stand for the
      // booking: a document's own, one the owner skipped or one recorded on an invoice, unless a certain one is
      // left beside that
      const found = checked[k].duplicate_of
      const skippedOnes = !!found && !left[k].duplicate_of?.certain && (found.certain || theirs.has(found.id))
      const invoiceOnes = !!found?.certain && !beside[k].duplicate_of?.certain
      const m = ofDocument[k]
      rows.set(a.line.id, found && (skippedOnes || invoiceOnes || (recorded.onDocuments.has(yearKey(found)) && m?.id !== found.id)) ? askedAbout(checked[k], skippedOnes) : checked[k])
      if (m) documentMatches.set(a.line.id, m)
      if (a.built.kind === 'expense') rows.set(a.line.id, withCash(rows.get(a.line.id) as MatchedTransaction, a.line.review?.ack_duplicate_ids ?? [], cash, recorded.onCash, analysed[k].bank, live, theirs))
      const acked = (a.line.review?.ack_duplicate_ids ?? []).flatMap(id => byId.get(Number(id)) ?? [])
      if (acked.length) acknowledged.set(a.line.id, acked)
    })
    return { rows, documentMatches, acknowledged, bookings, failed: null, failedCode: null }
  } catch (err) {
    const failed = err instanceof Error ? err.message : String(err)
    for (const g of given) rows.set(g.line.id, { ...g.built.row, duplicate_check_failed: failed })
    return { rows, documentMatches: new Map(), acknowledged: new Map(), bookings: [], failed, failedCode: err instanceof BookamatError ? err.code : null }
  }
}

// Whether the booking attaches the line's Beleg: one uploaded by hand always; one from Gmail only
// while the row keeps it (a pick of another rule drops a receipt its sender did not send,
// lib/expenses/rule-match.ts pickRule)
export function receiptKept(
  line: Pick<BankLine, 'receipt_path'> & Partial<Pick<BankLine, 'receipt_search' | 'receipt_gmail'>>,
  row: { gmail_message_id?: string | null } | null | undefined,
): boolean {
  if (!line.receipt_path) return false
  if (!line.receipt_search?.chosen && !line.receipt_gmail) return true
  return !!row?.gmail_message_id
}
