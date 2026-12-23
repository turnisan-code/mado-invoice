// What Mado keeps of Claude's answer for a statement line, and what the row engine reads beside it
// (PR 9c „KI-Vorschläge“):
// - which inputs the answer was given, as one hash (aiInputsHash): stored with the answer
//   (bank_lines.ai_answer.inputs) and compared each time the row is built. Only what the answer
//   rests on counts — the line, the year it is booked in, a debit's receipt; an answer the line
//   has outgrown is not used (the row says so). The Buchungsregeln decide whether a row takes an
//   answer at all, and the vendor hints feed the guards that run on it anyway: neither outdates it;
// - the line's receipt as the classifier and the guards read it (lineReceiptOf): its text and
//   what the PDF reader found;
// - the safety net of decision D15 (1): a debit no Buchungsregel books, on a business
//   Steuerkonto, needs its Beleg or the owner's explicit „ohne Beleg“ (belegRequired) — a fixed
//   rule's row too, once the owner moved it off the Steuerkonto the rule set. The row engine marks
//   such a row „Beleg fehlt“, and the booking route refuses it with the same function: the page's
//   state is never trusted;
// - decision D22: a debit not paid by card that pays the Finanzamt or the Sozialversicherung, or
//   rent, needs no Beleg (belegFree) — neither the safety net nor Claude's requires_invoice asks;
// - how often the page's automatic run asks a line whose asks failed (autoAskAllowed).
//
// Pure and client-safe: no Anthropic SDK, no Supabase, no node module. The page and the server
// compute the same.
import type { BankLine, BankLineAiAnswer, BankLineHandRead, BankLineReview } from '@/types'
import type { BookamatAccounts, MatchedTransaction } from './types'
import type { VendorHint } from './classifier-guards'
import type { ReceiptFacts } from './receipt-facts'
import { resolveExpenseDefaults } from './row-defaults'
import { isOpenRuleChoice } from './rule-match'
import { ownTransfer } from './own-transfer'
import { cardPayment, cardSettlement } from './card-settlement'
import { authorityDebit } from './refunds'
import { handReadOf } from './receipt-state'

// ─── What the row engine is given besides the line ───────────────────────────────

// The vendor hints in effect (the guards' hint country: lib/expenses/vendor-hints.ts
// vendorHintsInEffect). Every caller that builds rows the page shows or the booking books passes
// the same.
export type AiContext = {
  hints: readonly VendorHint[]
}
export const NO_AI_CONTEXT: AiContext = { hints: [] }

// The stored answer as the page gets it (LineView.ai): never the answer itself — the row shows its
// checked suggestion — but which kind, which model, when, its failure and whether the line has
// outgrown it. `attempts`: a failure's asks that failed in a row; `autoAsk`: whether the page's
// automatic run may ask the line again by itself (autoAskAllowed) — „Erneut fragen“ always may.
export type AiView = {
  kind: BankLineAiAnswer['kind']; model: string; at: string; error: string | null; outdated: boolean
  attempts?: number; autoAsk?: boolean
}

// ─── The notes ───────────────────────────────────────────────────────────────────

// The answer's inputs are no longer the line's (its receipt or its year changed): not used, the
// row is the owner's to fill in or to ask again
export const AI_OUTDATED_NOTE = 'KI-Vorschlag veraltet — erneut fragen'
// The stored answer could not be read when the row was built: the row without it
export const AI_UNREADABLE_NOTE = 'KI-Vorschlag nicht lesbar — erneut fragen'
// Claude found no account for it (skip)
export const AI_SKIPPED_NOTE = 'KI: kein passendes Konto gefunden — Konten selbst wählen'
// An answer the year's lists could not check: never shown unchecked
export const AI_LISTS_MISSING_NOTE = 'Konten von bookamat nicht ladbar — KI-Vorschlag nicht geprüft: Seite neu laden'
// A Beleg the owner uploaded by hand that Mado did not read (D23: not yet, neither PDF nor JPEG/PNG,
// too large, its read failed), so Claude did not see it
export const HAND_RECEIPT_AI_NOTE = '⚠ Beleg von Hand angehängt — von der KI nicht gelesen: Konten und USt mit dem Beleg prüfen'
// D15 (1) on the row: every field to check is named (Bookmatic's audit, a private guess on a
// payment whose purpose Claude could not read: the notes said only „Titel ändern“, never the
// Vorsteuerkonto, the rate from the invoice, BA Betrag or the Beleg)
export const BELEG_NET_NOTE = '⚠ Ohne Buchungsregel auf ein betriebliches Steuerkonto, ohne Beleg — vor dem Buchen prüfen: Steuerkonto, Vorsteuerkonto, USt-Satz laut Rechnung, BA Betrag und Beleg. Beleg anhängen, oder „ohne Beleg“ wählen, wenn es keinen gibt.'
// D15 (1) as the booking route refuses it (code 'receipt_required')
export const BELEG_REQUIRED_TEXT = 'Betriebsausgabe ohne Buchungsregel und ohne Beleg — Beleg anhängen oder „ohne Beleg“ wählen, dann buchen'

// ─── The line's receipt ──────────────────────────────────────────────────────────

// What the classifier and the guards read of a line's receipt:
// - kind: the Gmail search's ('search'), one the owner attached from its list ('list'), one
//   uploaded by hand ('hand'), or none;
// - attached: the line has a Beleg the booking attaches (its copy in the bucket);
// - text: the PDF's text layer as the line keeps it (none for a scan or a hand upload Mado did
//   not read);
// - facts: 'read' with a text, 'unread' for a receipt without one, 'none' without a receipt; the
//   seller's UID as the PDF reader read it (the search's receipt, D23: a hand read's); Job 2: a
//   photo's own — its VAT lines, the seller's country, whether it is a restaurant, a car cost;
// - the search's note and its plain form (said plainly on a row that needs no Beleg);
// - D23, a hand upload Mado read: why it was not read (unread), or that it was read and has no
//   text layer (scan).
export type LineReceipt = {
  kind: 'search' | 'list' | 'hand' | null
  attached: boolean
  text: string | null
  facts: ReceiptFacts
  note: string | null
  plainNote: string | null
  hand?: { unread: BankLineHandRead['unread']; scan: boolean } | null
}

type ReceiptLine = Pick<BankLine, 'receipt_path'> & Partial<Pick<BankLine, 'receipt_search' | 'receipt_gmail'>>

export function lineReceiptOf(line: ReceiptLine): LineReceipt {
  const search = line.receipt_search ?? null
  const notes = { note: search?.note ?? null, plainNote: search?.plain_note ?? null }
  const attached = !!line.receipt_path
  const withText = (text: string | null | undefined) => (text && text.trim() ? text : null)
  if (line.receipt_gmail) {
    const text = withText(line.receipt_gmail.text)
    return { kind: 'list', attached, text, facts: { state: text ? 'read' : 'unread', vatin: null }, ...notes }
  }
  if (search?.chosen) {
    const text = withText(search.text)
    return { kind: 'search', attached, text, facts: { state: text ? 'read' : 'unread', vatin: search.read?.vatin ?? null }, ...notes }
  }
  if (line.receipt_path) {
    // D23: read by Mado (receipt_search.hand); one not read keeps the facts it always had
    const h = handReadOf(line)
    if (!h) return { kind: 'hand', attached, text: null, facts: { state: 'unread' }, ...notes }
    const text = withText(h.text)
    // A PDF was not asked for these: undefined, never „none“ (receipt-facts.ts ReceiptFacts)
    const shown = h.photo ? { vatLines: h.photo.vat_lines, country: h.photo.country, isRestaurant: h.photo.is_restaurant, carCost: h.photo.car_cost } : {}
    return {
      kind: 'hand', attached, text, facts: { state: text ? 'read' : 'unread', vatin: h.read?.vatin ?? null, ...shown }, ...notes,
      hand: { unread: h.unread, scan: !text && !h.unread },
    }
  }
  return { kind: null, attached: false, text: null, facts: { state: 'none' }, ...notes }
}

// The receipt a row no longer keeps (a pick of another rule dropped the Gmail receipt): none
export const NO_RECEIPT: LineReceipt = { kind: null, attached: false, text: null, facts: { state: 'none' }, note: null, plainNote: null }

// Which receipt it is: the Gmail message, part and bytes (never the copy's path, which a new
// search names afresh); a hand upload by its path (D23: and its bytes, once read)
export function receiptIdentity(line: ReceiptLine): string | null {
  if (line.receipt_gmail) {
    const c = line.receipt_gmail.candidate
    return `list:${c.message_id}:${c.part_id ?? ''}:${line.receipt_gmail.sha256 ?? ''}`
  }
  const chosen = line.receipt_search?.chosen
  if (chosen) return `gmail:${chosen.message_id}:${chosen.part_id ?? ''}:${chosen.sha256 ?? ''}`
  if (!line.receipt_path) return null
  const h = handReadOf(line)
  return h ? `hand:${line.receipt_path}:${h.sha256}` : `hand:${line.receipt_path}`
}

// ─── The answer's inputs ─────────────────────────────────────────────────────────

// What the answer rests on, as far as the line decides it: the answer's kind, the line's cells,
// the year it is booked in (that year's lists); for a debit also which receipt Claude read. Not
// the Buchungsregeln (a rule that now takes the line makes it no AI row at all; the ones taught as
// examples only steer) and not the vendor hints (the guards read them again on every build).
export type AiInputs = {
  kind: BankLineAiAnswer['kind']
  cells: readonly string[]
  year: number
  receipt?: string | null
}

export function lineAiInputs(
  line: Pick<BankLine, 'cells'> & ReceiptLine, kind: BankLineAiAnswer['kind'], year: number,
): AiInputs {
  if (kind !== 'expense') return { kind, cells: line.cells, year }
  // Only a receipt whose text Claude reads: a hand upload Mado did not read or a PDF without text
  // tells Claude no more than that one is attached, so attaching the Beleg the safety net asks
  // for keeps the answer (the guards read the receipt again on every build); D23: a hand upload
  // read with its text outdates it, as a Gmail receipt does
  return { kind, cells: line.cells, year, receipt: lineReceiptOf(line).text != null ? receiptIdentity(line) : null }
}

// cyrb53 (a 53-bit string hash): the same in every runtime, no node module
function cyrb53(s: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0')
}

// The inputs as one hash („v3-…“; v2 also counted a receipt Claude did not read, v1 also hashed
// the rules and the hints)
export function aiInputsHash(i: AiInputs): string {
  const s = JSON.stringify([i.kind, [...i.cells], i.year, i.receipt ?? null])
  return `v3-${cyrb53(s, 0)}${cyrb53(s, 1)}`
}

// ─── Asked again by itself ───────────────────────────────────────────────────────

// The page's automatic run (decision D14) asks a line whose asks failed again by itself at most
// this many times; after that only „Erneut fragen“ does
export const AI_AUTO_RETRIES = 2

// How many asks of the line failed in a row: none for an answer that is no failure; a failure
// stored without its count is one
export function failedAttempts(a: Pick<BankLineAiAnswer, 'error' | 'attempts'> | null | undefined): number {
  if (!a?.error) return 0
  const n = Number(a.attempts)
  return Number.isInteger(n) && n > 1 ? n : 1
}

// Whether the page's automatic run may ask the line (lib/expenses/classify.ts `auto`): never asked,
// or its last asks failed — at most AI_AUTO_RETRIES times again. An answer that is no failure is
// never asked again by itself, outdated or not.
export const autoAskAllowed = (a: Pick<BankLineAiAnswer, 'error' | 'attempts'> | null | undefined): boolean =>
  !a || (!!a.error && failedAttempts(a) <= AI_AUTO_RETRIES)

// ─── D15 (1): the safety net ─────────────────────────────────────────────────────

// A debit one of the fixed rules books: a transfer to the owner's own account, a card issuer's
// settlement (lib/expenses/analyse.ts analyseExpense)
export const fixedRuleDebit = (row: Pick<MatchedTransaction, 'transaction'>): boolean =>
  !!ownTransfer(row.transaction) || !!cardSettlement(row.transaction)

// A debit neither a Buchungsregel (one applied, or several to choose among) nor a fixed rule
// books: Claude's suggestion and the owner's fields decide it
export const noRuleDebit = (row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices'>): boolean =>
  !row.vendor && !isOpenRuleChoice(row) && !fixedRuleDebit(row)

// A Steuerkonto that books a private payment: Bookamat's „Privatentnahmen …“ accounts —
// „Privatentnahmen (allgemein)“, the one the own-transfer rule books, and the like — by the start
// of the title. Never any title that merely holds „privat“ (a business account the owner named
// „Versicherung privat/betrieblich“ needs its Beleg).
export const isPrivateAccountName = (name: string | null | undefined): boolean => /^privatentnahme/i.test((name ?? '').trim())
// A Steuerkonto's name in the year's lists (undefined: none knows it)
const accountName = (lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined, id: number): string | undefined =>
  (lists?.cost_accounts ?? []).find(a => Number(a.id) === id)?.name
const privateAccount = (lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined, id: number): boolean =>
  isPrivateAccountName(accountName(lists, id))

// The Steuerkonten a debit books, as the payload resolves them: the owner's (review.override)
// before the rule's or Claude's — or, split, each line's own (else that). None set (0) is left out.
export function bookedCostAccountIds(
  row: Pick<MatchedTransaction, 'vendor' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines'> | null | undefined,
): number[] {
  const d = resolveExpenseDefaults({ vendor: row.vendor, ai_suggested: row.ai_suggested }, review?.override)
  const split = review?.lines ?? []
  return (split.length ? split.map(l => l.cost_account_id ?? d.costAccountId) : [d.costAccountId]).map(Number).filter(id => id > 0)
}

/**
 * Whether a debit books a business Steuerkonto (bookedCostAccountIds): any that is no
 * „Privatentnahmen …“ account (isPrivateAccountName). One no list knows counts as business; none
 * at all (0) books nothing and is the validation's to refuse.
 */
export function bookedOnBusinessAccount(
  row: Pick<MatchedTransaction, 'vendor' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
): boolean {
  return bookedCostAccountIds(row, review).some(id => !privateAccount(lists, id))
}

/**
 * D23: whether a debit books a private Steuerkonto only (bookedCostAccountIds, each a
 * „Privatentnahmen …“ account; none set: not): its Beleg by hand is not sent to Claude by itself
 * (the owner's „Beleg lesen“ still is).
 */
export function bookedPrivately(
  row: Pick<MatchedTransaction, 'vendor' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
): boolean {
  const ids = bookedCostAccountIds(row, review)
  return ids.length > 0 && ids.every(id => privateAccount(lists, id))
}

// The Steuerkonto a fixed rule set on its row (an own transfer's „Privatentnahmen (allgemein)“, a
// card settlement's „Geschäftskonto & Geldverkehr“), or null: no fixed rule's row, or one whose
// year lacks the account (the owner picks the accounts then)
export function fixedRuleAccountOf(row: Pick<MatchedTransaction, 'transaction' | 'ai_suggested'>): number | null {
  if (row.ai_suggested?.source !== 'rule' || !fixedRuleDebit(row)) return null
  return Number(row.ai_suggested.cost_account_id) || null
}

/**
 * Whether the safety net of D15 (1) covers a debit as it is booked: no Buchungsregel (none applied,
 * none to choose among), and a business Steuerkonto among those booked (bookedCostAccountIds) —
 * for a fixed rule's row (an own transfer, a card settlement) one other than the Steuerkonto the
 * rule set (fixedRuleAccountOf): the rule's own exempts it only while it is the one booked. Then
 * the booking needs the Beleg it attaches, or the owner's „ohne Beleg“ (belegRequired). Never a
 * debit that needs no Beleg (D22, belegFree).
 */
export function belegNetCovers(
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
): boolean {
  if (row.vendor || isOpenRuleChoice(row) || belegFree(row, review, lists)) return false
  const fixed = fixedRuleAccountOf(row)
  return bookedCostAccountIds(row, review).some(id => id !== fixed && !privateAccount(lists, id))
}

/**
 * D15 (1): a debit the safety net covers (belegNetCovers), without a Beleg the booking attaches
 * (`attached`) and without the owner's „ohne Beleg“ (review.no_receipt): the row is „Beleg fehlt“
 * and the booking refuses it.
 */
export function belegRequired(
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines' | 'no_receipt'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
  attached: boolean,
): boolean {
  return !attached && !review?.no_receipt && belegNetCovers(row, review, lists)
}

// ─── D22: the Finanzamt, the Sozialversicherung and rent ─────────────────────────

// A rent Steuerkonto (D22): „Miete“ as a word or ending a compound, or „Pacht“ — „Miete und Pacht“,
// „Büromiete“, „Raummiete“, „Pachtzins“; never „Mietwagen“, „Mietkauf“ or „Leasing“ — nor a
// vehicle's or a lease's account with „Miete“ in it („Kfz-Miete“, „Miete/Leasing“). No u flag.
const RENT_ACCOUNT = /miete(?![a-zäöüß])|(?:^|[^a-zäöüß])pacht|pacht(?![a-zäöüß])/i
const NOT_RENT_ACCOUNT = /leasing|kfz|pkw|lkw|fahrzeug|wagen|auto/i
export const isRentAccountName = (name: string | null | undefined): boolean =>
  RENT_ACCOUNT.test((name ?? '').trim()) && !NOT_RENT_ACCOUNT.test(name ?? '')

/**
 * Decision D22 (16 Dec 2026, the owner: „things like finanzamt, svs and rent doent need a beleg, so
 * dont ask for it“ — only these three: the Wirtschaftskammer needs one): a debit no Buchungsregel
 * and no fixed rule books (noRuleDebit), not paid by card (lib/expenses/card-settlement.ts
 * cardPayment: the two authorities are never paid so, and rent paid so is gear hired in a shop),
 * that needs no Beleg —
 * - it pays the Finanzamt or the Sozialversicherung (lib/expenses/refunds.ts authorityDebit: who is
 *   paid decides, never a purpose line), whatever Steuerkonto it books;
 * - rent: every Steuerkonto it books (bookedCostAccountIds, each split line's) is a rent account
 *   (isRentAccountName) or a private one, one at least rent — paid by transfer, Dauerauftrag or
 *   Lastschrift. A split with any other business line needs one.
 * Then neither the safety net of D15 (1) (belegNetCovers) nor Claude's requires_invoice
 * (lib/expenses/analyse.ts withStoredAnswer) asks for a Beleg. A Buchungsregel's row follows its
 * rule's receipt setting, a fixed rule's row its own handling; a Beleg attached stays attached.
 */
export function belegFree(
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
): boolean {
  if (!noRuleDebit(row) || cardPayment(row.transaction)) return false
  if (authorityDebit(row.transaction)) return true
  const names = bookedCostAccountIds(row, review).map(id => accountName(lists, id))
  return names.some(isRentAccountName) && names.every(n => isRentAccountName(n) || isPrivateAccountName(n))
}
