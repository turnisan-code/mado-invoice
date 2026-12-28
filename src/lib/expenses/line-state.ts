// A statement line as the „Kontoauszug“ page shows it (PR 9a; moved here from
// src/components/bank/ExpenseLines.tsx in 9d): the booking it would post, built and checked with
// the server's engine from the line as the owner set it; its state („Bereit“, „Beleg fehlt“, …);
// whether it can be booked; whether the page ticks it by itself; and Claude's „Unsicher“ (PR 9c).
// The page and the batches Claude prepares (lib/expenses/batch.ts) read the same rules, so Claude
// batches only what the page ticks by itself (the owner's answer to 9d's Q2: „Bereit“ only).
//
// Pure and client-safe.
import type { BankLineReview } from '@/types'
import type { TFn } from '@/lib/i18n'
import type { LineView } from './statement'
import type { AccountLookup } from './row-defaults'
import type {
  AiIncomeRowSuggestion, AiSuggestion, BookamatAccount, BookamatAccounts, BookingPayload, MatchedIncomeTransaction, MatchedTransaction, UncertainPart,
} from './types'
import { parseReview } from './review'
import { pickRule, isOpenRuleChoice, ownerSetRuleFields } from './rule-match'
import { bookingDateOf, fifteenDay, payDay } from './booking-dates'
import { statementBankAccountId } from './bank-account'
import { buildExpenseBookingPayload, buildIncomeBookingPayload, payloadContext } from './booking-payload'
import { blockingProblems, bookingYearProblem, validatePayload, type BookingProblem } from './booking-validation'
import { resolveExpenseDefaults } from './row-defaults'
import { isPrivateAccountName } from './ai-answer'
import { aiAskable, aiSuggestionOf, receiptAttached, receiptNet } from './ai-page'
import { lineSplit, reviewWithField } from './photo-split'
import { isMealAccount, withReceiptData } from './receipt-data'
import { handReadOf } from './receipt-state'

type Row = MatchedTransaction | MatchedIncomeTransaction

// The state a line shows (de.ts expenses.pill)
export type LinePill = 'ready' | 'receipt' | 'choice' | 'review' | 'unknown' | 'duplicate' | 'possible' | 'booked' | 'skipped' | 'pending' | 'blocked' | 'failed'

// What the page reads of a line (lib/expenses/statement.ts LineView); a batch builds the same from
// what its booking loaded (lib/expenses/batch.ts)
export type PageLineInput = Pick<LineView, 'kind' | 'year' | 'row' | 'madoDocument' | 'gate' | 'accountGate' | 'invoicePayment' | 'receiptDropped'> & {
  line: Pick<LineView['line'], 'status' | 'bookamat_pending' | 'receipt_path'> & Partial<Pick<LineView['line'], 'receipt_search' | 'receipt_gmail' | 'review'>>
}

// The line as the owner set it: the rule picked, the fields, the split lines
export function rowWithReview(v: Pick<PageLineInput, 'kind' | 'row'>, review: BankLineReview): Row {
  const base = v.row as Row
  if (v.kind !== 'expense') return { ...base, override: review.override ?? {} }
  const row = base as MatchedTransaction
  const picked = review.rule_id && row.rule_choices?.some(r => r.id === review.rule_id) && row.vendor?.id !== review.rule_id
    ? pickRule(row, review.rule_id, 'owner') : row
  return { ...picked, override: review.override ?? {}, booking_lines: review.lines?.length ? review.lines : undefined }
}

/**
 * The line's booking as it would be posted, and what stops it, from the review the owner set
 * (`typed`: what they typed, saved or not): what the server will store of it (`stored`; an edit it
 * would refuse is `invalid` and keeps the line from being booked), what they prepared on the phone
 * for its photo laid under it (`review`, never saved; `prepared`: receipt-data.ts), the year of its
 * Buchungsdatum and that year's lists (`listsOf`; none: `listsMissing` says why, and nothing is
 * booked), whether it waits to be read again for another year (`rereads`), the payload and its
 * problems, a booking Bookamat has of it that the owner did not set
 * aside, a refund, an open rule choice, Claude's suggestion and its „Unsicher“ parts, whether Claude
 * can be asked, and D15 (1) as the owner set the line now; what a photo of its Beleg asks (`photoSplit`, Job 2: „So
 * buchen“, or why not); whether it may still belong to the year before (`fifteen`, the 15-day question).
 * Its state (`pill`), „Prüfen“ in place of „Bereit“ while that is open (`ready`: „Bereit“ but for it);
 * whether it can be booked (`bookable`: a line with an open
 * attempt always, as the server settles the attempt first; never as one line while „So buchen“ is
 * offered); whether the page ticks it by itself (`ticked`: „Bereit“ and bookable). `v` comes back as
 * it was given.
 */
export function lineOnPage<V extends PageLineInput>(
  v: V, typed: BankLineReview, listsOf: (year: number) => BookamatAccounts | null, listsMissing: (year: number) => string,
) {
  // What the server will store of it: the preview (and its fingerprint) is built from that; an
  // edit it would refuse is said on the line and keeps the line from being booked
  const parsed = parseReview(typed)
  const invalid = !parsed
  const stored = parsed ?? typed
  const own = rowWithReview(v, stored)
  const tx = own.transaction
  const engineKind = v.kind === 'expense' ? 'expense' : 'income'
  // The year of the Buchungsdatum as the owner set it. Set to another year than the line was read with (`v.year`),
  // it is read again with that year's accounts: until then it shows its own, and nothing of it can be booked
  const year = Number(bookingDateOf(tx, stored.override, engineKind).slice(0, 4)) || v.year
  const moved = year !== v.year
  const lists = listsOf(v.year)
  // What the phone fills in, as the server laid it over the row (lines.ts lineRow): all below is of
  // that review, so the page, the batch and the booking build one payload
  const { review, prepared } = v.kind === 'expense'
    ? withReceiptData(stored, handReadOf(v.line), own as MatchedTransaction, lists) : { review: stored, prepared: null }
  const ov = (review.override ?? {}) as Record<string, string>
  const row: Row = v.kind === 'expense' ? { ...own as MatchedTransaction, override: ov, booking_lines: review.lines?.length ? review.lines : undefined } : own
  const ctx = { ...payloadContext(lists), csvBankId: statementBankAccountId(lists?.bank_accounts, tx.raw?.col0) }
  const payload = v.kind === 'expense'
    ? buildExpenseBookingPayload(row as MatchedTransaction, ov, ctx)
    : buildIncomeBookingPayload(row as MatchedIncomeTransaction, ov, ctx)
  // A mistyped year has no accounts either: it is one to correct, not one to read or to create in Bookamat
  const wrongYear = lists && !moved ? null : mistyped(payload.date, payDay(tx, engineKind))
  // An edit that can't be saved is said on its own: the line is read again once it can. One read with this very
  // date would only be read for ever
  const rereads = moved && !wrongYear && !invalid && dateOf(stored) !== dateOf(v.line.review)
  const problems: BookingProblem[] = wrongYear ? [wrongYear]
    : moved && invalid ? []
    : moved || !lists ? [{ message: listsMissing(year), blocking: true }]
    : validatePayload(payload, engineKind, lists, { ...(v.kind === 'expense' ? { expectedTotal: tx.amount } : {}), year, pay: payDay(tx, engineKind) })
  const acked = new Set(stored.ack_duplicate_ids ?? [])
  const dup = row.duplicate_of && !acked.has(row.duplicate_of.id) ? row.duplicate_of : null
  const refund = v.kind === 'bank_income' ? (row as MatchedIncomeTransaction).refund ?? null : null
  const choice = v.kind === 'expense' && isOpenRuleChoice(row as MatchedTransaction) && !ownerSetRuleFields(ov)
  // PR 9c: Claude's suggestion on the row; whether Claude can be asked about the line; D15 (1) as
  // the owner set the line now — the „ohne Beleg“ box shown, the line held without a Beleg
  const ai = aiSuggestionOf(row)
  // Not where the phone names the Steuerkonto: its answer would not be used
  const askable = aiAskable(v, row) && !prepared?.accountFound
  const net = v.kind === 'expense' ? receiptNet(row as MatchedTransaction, review, lists, receiptAttached(v)) : { applies: false, required: false }
  const status = (row.duplicate_of ? (row as { own_status?: string }).own_status : row.status) ?? row.status
  const pendingLine = !!v.line.bookamat_pending
  let pill: LinePill
  if (v.line.status === 'booked') pill = 'booked'
  else if (v.line.status === 'skipped') pill = 'skipped'
  else if (pendingLine) pill = 'pending'
  else if (v.madoDocument || refund || v.gate) pill = 'blocked'
  else if (row.duplicate_check_failed) pill = 'failed'
  else if (dup) pill = dup.certain ? 'duplicate' : 'possible'
  else if (choice) pill = 'choice'
  else if (prepared) pill = prepared.ready ? 'ready' : 'review'
  else if (status === 'ready') pill = 'ready'
  else if (status === 'no_invoice' || status === 'missing_invoice' || net.required) pill = 'receipt'
  else if (status === 'needs_review') pill = 'review'
  else pill = 'unknown'
  // Paid 1.–15. January and perhaps December's (booking-dates.ts fifteenDay): asked until the owner sets the
  // Buchungsdatum, either way. Not where it can't matter — a private payment, a restaurant's bill, a receipt
  // from the phone (bought that day) — nor where the line isn't booked here, or is already
  const fifteen = v.kind === 'expense' && v.line.status === 'open' && !stored.override?.date && !prepared
    && !['pending', 'blocked', 'failed', 'duplicate'].includes(pill) && asksForYear(payload, ctx.costAccountName)
    ? fifteenDay(payload, id => ctx.purchaseTaxAccount?.(id), { payDate: payDay(tx).payDate, regular: !!(row as MatchedTransaction).vendor }) : null
  const ready = pill === 'ready'
  if (fifteen && ready) pill = 'review'
  const blocking = blockingProblems(problems).length > 0
  const split = v.kind === 'expense' && v.line.status === 'open' && !pendingLine && !invalid && !choice
    ? lineSplit(v.line, tx, stored, payload, lists, prepared) : null
  // A line with an open attempt can be booked again whatever it shows now: the server settles
  // the attempt before anything else
  const bookable = v.line.status === 'open'
    && (pendingLine || (!v.madoDocument && !refund && !v.gate && !invalid && !row.duplicate_check_failed && !dup && !choice && !blocking && !net.required
      && split?.kind !== 'offer'))
  const unsure: readonly UncertainPart[] = ai?.uncertain ?? []
  return { v, typed, stored, review, prepared, row, year, rereads, lists, payload, problems, dup, refund, choice, pill, bookable, pendingLine, invalid, ai, unsure, askable, net, photoSplit: split, fifteen, ready, photoWaits: false, ticked: pill === 'ready' && bookable }
}

const dateOf = (review: BankLineReview | null | undefined): string => review?.override?.date ?? ''

/**
 * The line couldn't be read again for the Buchungsdatum it was set to (`stored`): its review now (`latest`) with the
 * one it was read with last (`read`), and so with the 15-day question again. Null where another was set since, or
 * it was read with this one after all.
 */
export function dateBack(latest: BankLineReview | null, stored: BankLineReview, read: BankLineReview | null | undefined): BankLineReview | null {
  return latest && dateOf(latest) === dateOf(stored) && dateOf(read) !== dateOf(stored) ? reviewWithField(latest, 'date', dateOf(read) || null) : null
}

/** StatementView.accountsErrors of a year that isn't in Bookamat yet; else what failed, in its words. */
export const YEAR_MISSING = 'year_missing'
/** Why nothing of `year` can be booked now (lineOnPage `listsMissing`). */
export const accountsErrorText = (t: TFn, year: number | string, error: string): string =>
  error === YEAR_MISSING ? t('expenses.yearMissing', { year }) : t('expenses.accountsMissing', { year, error })

const mistyped = (date: string, pay: ReturnType<typeof payDay>): BookingProblem | null => {
  const problem = bookingYearProblem(date, { pay })
  return problem && { ...problem, code: 'year' }
}

// Whether the year of a debit counts: any of its amounts on a Steuerkonto neither private nor a meal's
const asksForYear = (payload: Pick<BookingPayload, 'amounts'>, nameOf: ((id: number) => string | undefined) | undefined): boolean =>
  payload.amounts.some(a => { const name = nameOf?.(Number(a.costaccount) || 0); return !!name && !isPrivateAccountName(name) && !isMealAccount(name) })

/**
 * A „Bereit“ line without a Beleg that a photo under „Belege“ may belong to (`waits`: photo-match.ts
 * photoLines): booked now, it would go without the photo and what the owner entered for it, and a
 * booked debit takes none. So the page doesn't tick it by itself, nor does a batch of Claude's take
 * it; the owner's own tick counts.
 */
export function heldForPhoto<P extends { v: { line: { id: string; receipt_path: string | null } }; pill: LinePill; ready: boolean; photoWaits: boolean; ticked: boolean }>(p: P, waits: ReadonlySet<string>): P {
  return p.ready && !p.v.line.receipt_path && waits.has(p.v.line.id) ? { ...p, pill: 'review', photoWaits: true, ticked: false } : p
}

// ─── „Unsicher“ (PR 9c) ──────────────────────────────────────────────────────────

/**
 * The editor's fields that show Claude's value, each with the parts of Claude's doubt it shows: a
 * debit's Steuerkonto (the accounts, and whether the payment is private), Vorsteuerkonto, rate
 * and BA Betrag; a credit's Ertragskonto, Umsatzsteuerkonto and rate.
 */
export const UNSURE_FIELDS = {
  expense: {
    cost_account_id: ['accounts', 'private'],
    purchasetax_account_id: ['accounts'],
    tax_percent: ['vat_rate'],
    deductibility_amount_percent: ['ba'],
  },
  bank_income: {
    revenue_account_id: ['accounts'],
    vat_account_id: ['vat_rate'],
    vat_percent: ['vat_rate'],
  },
} as const satisfies Record<'expense' | 'bank_income', Record<string, readonly UncertainPart[]>>

export type UnsureField<K extends 'expense' | 'bank_income'> = keyof (typeof UNSURE_FIELDS)[K] & string

type Suggestion = Pick<AiSuggestion | AiIncomeRowSuggestion, 'uncertain' | 'certainty'>

/**
 * „Unsicher“ on a field while it shows Claude's value and Claude was unsure of a part it shows.
 * A field shows Claude's value while the owner has not set it: a rate or BA value left empty is
 * still Claude's, an account cleared on purpose is not. (The editor also leaves it off a BA value
 * the Steuerkonto locks: that value is the account's, openUnsure.)
 */
export function fieldUnsure<K extends 'expense' | 'bank_income'>(
  ai: Suggestion | null | undefined, ov: Record<string, string>, kind: K, key: UnsureField<K>,
): boolean {
  if (!ai) return false
  const claudes = ov[key] === undefined || (!key.endsWith('_account_id') && ov[key] === '')
  const parts = (UNSURE_FIELDS[kind] as Record<string, readonly UncertainPart[]>)[key] ?? []
  return claudes && parts.some(x => (ai.uncertain ?? []).includes(x))
}

// „Unsicher, ob ein Beleg nötig ist“, at the „ohne Beleg“ box
export const receiptUnsure = (ai: Suggestion | null | undefined): boolean => (ai?.uncertain ?? []).includes('receipt_needed')

// The whole suggestion marked „Unsicher“: Claude's evidence was thin, or a guard doubted it
export const wholeUnsure = (ai: Suggestion | null | undefined): boolean => ai?.certainty === 'niedrig'

/**
 * Every „Unsicher“ still open on a line, as the page shows it (`p`: the line as lineOnPage built
 * it): the editor's fields that still show Claude's value of a part it was unsure of (not a BA
 * Betrag the Steuerkonto locks), „Unsicher, ob ein Beleg nötig ist“ while the „ohne Beleg“ box is
 * shown (an open debit without its Beleg that the safety net covers, or that the owner said „ohne
 * Beleg“ for), and the whole suggestion marked „Unsicher“. None on a row without Claude's
 * suggestion (a Buchungsregel's, a fixed rule's, the owner's own).
 */
export function openUnsure(
  p: Pick<ReturnType<typeof lineOnPage>, 'v' | 'row' | 'typed' | 'review' | 'lists' | 'net' | 'ai' | 'pendingLine'>,
): { fields: string[]; receipt: boolean; whole: boolean; any: boolean } {
  const { v, row, ai } = p
  if (!ai) return { fields: [], receipt: false, whole: false, any: false }
  const ov = (p.review.override ?? {}) as Record<string, string>
  let fields: string[]
  if (v.kind === 'expense') {
    // As the editor resolves the fields (its BA Betrag locked or not)
    const costs: BookamatAccount[] = p.lists?.cost_accounts ?? []
    const byId = new Map(costs.map(a => [a.id, a]))
    const lookup: AccountLookup = id => byId.get(id)
    const baLocked = resolveExpenseDefaults(row as MatchedTransaction, ov, id => costs.find(a => a.id === id)?.name, 0, lookup).locks.amount !== null
    fields = (Object.keys(UNSURE_FIELDS.expense) as UnsureField<'expense'>[])
      .filter(k => fieldUnsure(ai, ov, 'expense', k) && !(k === 'deductibility_amount_percent' && baLocked))
  } else {
    fields = (Object.keys(UNSURE_FIELDS.bank_income) as UnsureField<'bank_income'>[]).filter(k => fieldUnsure(ai, ov, 'bank_income', k))
  }
  const box = v.kind === 'expense' && v.line.status === 'open' && !p.pendingLine && !receiptAttached(v) && (p.net.applies || !!p.typed.no_receipt)
  const receipt = box && receiptUnsure(ai)
  const whole = wholeUnsure(ai)
  return { fields, receipt, whole, any: fields.length > 0 || receipt || whole }
}
