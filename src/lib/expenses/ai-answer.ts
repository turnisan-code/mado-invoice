// What Mado keeps of Claude's answer for a statement line, and what the row engine reads beside it
// (PR 9c „KI-Vorschläge“):
// - which inputs the answer was given, as one hash (aiInputsHash): stored with the answer
//   (bank_lines.ai_answer.inputs) and compared each time the row is built, so an answer the line
//   has outgrown is shown as outdated;
// - the line's receipt as the classifier and the guards read it (lineReceiptOf): its text and
//   what the PDF reader found;
// - the safety net of decision D15 (1): a debit no Buchungsregel and no fixed rule books, on a
//   business Steuerkonto, needs its Beleg or the owner's explicit „ohne Beleg“ (belegRequired).
//   The row engine marks such a row „Beleg fehlt“, and the booking route refuses it with the same
//   function: the page's state is never trusted.
//
// Pure and client-safe: no Anthropic SDK, no Supabase, no node module. The page and the server
// compute the same.
import type { BankLine, BankLineAiAnswer, BankLineReview, BookingRule } from '@/types'
import type { BookamatAccounts, MatchedTransaction } from './types'
import type { VendorHint } from './classifier-guards'
import type { ReceiptFacts } from './receipt-facts'
import { resolveExpenseDefaults } from './row-defaults'
import { isOpenRuleChoice } from './rule-match'
import { ownTransfer } from './own-transfer'
import { cardSettlement } from './card-settlement'

// ─── What the row engine is given besides the line ───────────────────────────────

// The Buchungsregeln as read (their ids and when each was changed: the hash) and the owner's
// vendor hints (the guards' hint country, the hash). Every caller that builds rows the page
// shows or the booking books passes the same.
export type AiContext = {
  rules: readonly Pick<BookingRule, 'id' | 'updated_at'>[]
  hints: readonly VendorHint[]
}
export const NO_AI_CONTEXT: AiContext = { rules: [], hints: [] }

// The stored answer as the page gets it (LineView.ai): never the answer itself — the row shows its
// checked suggestion — but which kind, which model, when, its failure and whether the line has
// outgrown it
export type AiView = { kind: BankLineAiAnswer['kind']; model: string; at: string; error: string | null; outdated: boolean }

// ─── The notes ───────────────────────────────────────────────────────────────────

// The answer's inputs are no longer the line's: still shown
export const AI_OUTDATED_NOTE = 'KI-Vorschlag veraltet — erneut fragen'
// Claude found no account for it (skip)
export const AI_SKIPPED_NOTE = 'KI: kein passendes Konto gefunden — Konten selbst wählen'
// An answer the year's lists could not check: never shown unchecked
export const AI_LISTS_MISSING_NOTE = 'Konten von bookamat nicht ladbar — KI-Vorschlag nicht geprüft: Seite neu laden'
// A Beleg the owner uploaded by hand: Mado does not read it, so Claude did not see it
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
// - text: the PDF's text layer as the line keeps it (none for a scan or a hand upload);
// - facts: 'read' with a text, 'unread' for a receipt without one (Mado reads no hand upload),
//   'none' without a receipt; the seller's UID as the PDF reader read it (the search's receipt);
// - the search's note and its plain form (said plainly on a row that needs no Beleg).
export type LineReceipt = {
  kind: 'search' | 'list' | 'hand' | null
  attached: boolean
  text: string | null
  facts: ReceiptFacts
  note: string | null
  plainNote: string | null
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
  if (line.receipt_path) return { kind: 'hand', attached, text: null, facts: { state: 'unread' }, ...notes }
  return { kind: null, attached: false, text: null, facts: { state: 'none' }, ...notes }
}

// The receipt a row no longer keeps (a pick of another rule dropped the Gmail receipt): none
export const NO_RECEIPT: LineReceipt = { kind: null, attached: false, text: null, facts: { state: 'none' }, note: null, plainNote: null }

// Which receipt it is: the Gmail message, part and bytes (never the copy's path, which a new
// search names afresh); a hand upload by its path
export function receiptIdentity(line: ReceiptLine): string | null {
  if (line.receipt_gmail) {
    const c = line.receipt_gmail.candidate
    return `list:${c.message_id}:${c.part_id ?? ''}:${line.receipt_gmail.sha256 ?? ''}`
  }
  const chosen = line.receipt_search?.chosen
  if (chosen) return `gmail:${chosen.message_id}:${chosen.part_id ?? ''}:${chosen.sha256 ?? ''}`
  return line.receipt_path ? `hand:${line.receipt_path}` : null
}

// ─── The answer's inputs ─────────────────────────────────────────────────────────

// What Claude was given, as far as the line decides it: the line's cells, the year it is booked
// in (that year's lists); for a debit also its receipt, the Buchungsregeln (taught as examples)
// and the vendor hints. A credit's prompt has no receipt, rule or hint: they don't count for it.
export type AiInputs = {
  kind: BankLineAiAnswer['kind']
  cells: readonly string[]
  year: number
  receipt?: string | null
  rules?: readonly Pick<BookingRule, 'id' | 'updated_at'>[]
  hints?: readonly VendorHint[]
}

export function lineAiInputs(
  line: Pick<BankLine, 'cells'> & ReceiptLine, kind: BankLineAiAnswer['kind'], year: number, ctx: AiContext,
): AiInputs {
  return kind === 'expense'
    ? { kind, cells: line.cells, year, receipt: receiptIdentity(line), rules: ctx.rules, hints: ctx.hints }
    : { kind, cells: line.cells, year }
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

// The inputs as one hash („v1-…“): the rules by id (their order as read does not count), each
// with when it was changed; the hints in the owner's order (the first that fits counts)
export function aiInputsHash(i: AiInputs): string {
  const rules = (i.rules ?? []).map(r => `${r.id}@${r.updated_at ?? ''}`).sort()
  const hints = (i.hints ?? []).map(h => [h.prefix, h.name, h.country, h.note ?? ''])
  const s = JSON.stringify([i.kind, [...i.cells], i.year, i.receipt ?? null, rules, hints])
  return `v1-${cyrb53(s, 0)}${cyrb53(s, 1)}`
}

// ─── D15 (1): the safety net ─────────────────────────────────────────────────────

// A debit one of the fixed rules books: a transfer to the owner's own account, a card issuer's
// settlement (lib/expenses/analyse.ts analyseExpense)
export const fixedRuleDebit = (row: Pick<MatchedTransaction, 'transaction'>): boolean =>
  !!ownTransfer(row.transaction) || !!cardSettlement(row.transaction)

// A debit neither a Buchungsregel (one applied, or several to choose among) nor a fixed rule
// books: Claude's suggestion and the owner's fields decide it
export const noRuleDebit = (row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices'>): boolean =>
  !row.vendor && !isOpenRuleChoice(row) && !fixedRuleDebit(row)

// A Steuerkonto that books a private payment („Privatentnahmen (allgemein)“ and the like): never
// a Betriebsausgabe, needs no Beleg
const privateAccount = (lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined, id: number): boolean =>
  /privat/i.test((lists?.cost_accounts ?? []).find(a => Number(a.id) === id)?.name ?? '')

/**
 * Whether a debit books a business Steuerkonto: the Steuerkonto it books as the payload resolves
 * it — the owner's (review.override) before Claude's — or, split, any line's own. One no list
 * knows counts as business; none at all (0) books nothing and is the validation's to refuse.
 */
export function bookedOnBusinessAccount(
  row: Pick<MatchedTransaction, 'vendor' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
): boolean {
  const d = resolveExpenseDefaults({ vendor: row.vendor, ai_suggested: row.ai_suggested }, review?.override)
  const split = review?.lines ?? []
  const ids = (split.length ? split.map(l => l.cost_account_id ?? d.costAccountId) : [d.costAccountId]).map(Number).filter(id => id > 0)
  return ids.some(id => !privateAccount(lists, id))
}

/**
 * D15 (1): a debit no Buchungsregel and no fixed rule books, on a business Steuerkonto
 * (bookedOnBusinessAccount), without a Beleg the booking attaches (`attached`) and without the
 * owner's „ohne Beleg“ (review.no_receipt): the row is „Beleg fehlt“ and the booking refuses it.
 */
export function belegRequired(
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines' | 'no_receipt'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
  attached: boolean,
): boolean {
  return !attached && !review?.no_receipt && noRuleDebit(row) && bookedOnBusinessAccount(row, review, lists)
}
