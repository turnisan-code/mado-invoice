// Claude's suggestions as the „Kontoauszug“ page shows and asks for them (PR 9c „KI-Vorschläge“):
// which lines „KI fragen“ / „Erneut fragen“ can ask about, which the page asks about by itself after
// an upload (decision D14), the safety net of D15 (1) as the line's editor shows it (the „ohne
// Beleg“ box), and the parts of a row's notes the page words itself. The server decides again on
// every request (lib/expenses/classify.ts classifyLine, lib/expenses/book.ts): what is said here
// only spares the owner a request that would be refused.
//
// Pure and client-safe.
import type { BankLineReview } from '@/types'
import type { LineView } from './statement'
import type { AiIncomeRowSuggestion, AiSuggestion, BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction } from './types'
import {
  belegRequired, noRuleDebit, AI_AUTO_RETRIES, AI_LISTS_MISSING_NOTE, AI_OUTDATED_NOTE, AI_SKIPPED_NOTE, AI_UNREADABLE_NOTE, BELEG_NET_NOTE,
  HAND_RECEIPT_AI_NOTE, type AiView,
} from './ai-answer'
import { RECEIPT_NO_TEXT_NOTE } from './receipt-match'
import { privateDepositKind } from './refunds'
import { amazonRefOf } from './amazon-ref'

type Row = MatchedTransaction | MatchedIncomeTransaction
export type AiLine = Pick<LineView, 'kind' | 'line' | 'madoDocument' | 'accountGate' | 'invoicePayment' | 'ai'>
// What aiAskable reads of a line (a batch's line too, lib/expenses/line-state.ts)
type AskLine = Pick<LineView, 'kind' | 'madoDocument' | 'accountGate' | 'invoicePayment'> & { line: Pick<LineView['line'], 'status' | 'bookamat_pending'> }

/**
 * Whether Claude can be asked about the line („KI fragen“), as the classify route takes it: an
 * open line with no booking attempt, not a Mado document's money, on a business account in euro
 * (the switch-over date aside: asked on a click, a line before it is answered too). A debit no
 * Buchungsregel (one applied, or several to choose among: the owner's pick counts) and no fixed
 * rule books; a credit that pays no invoice and is neither a refund nor a Privateinlage. (An
 * anonymous card payment is the server's to refuse, with its words.)
 */
export function aiAskable(v: AskLine, row: Row): boolean {
  if (v.line.status !== 'open' || v.line.bookamat_pending || v.madoDocument || v.accountGate) return false
  if (v.kind === 'expense') return noRuleDebit(row as MatchedTransaction)
  const credit = row as MatchedIncomeTransaction
  return !v.invoicePayment && !credit.refund && !privateDepositKind(credit.transaction)
}

// A debit D14 would ask about, its Beleg aside
const autoAskable = (v: AiLine, row: Row, switchFrom: string | null | undefined): boolean =>
  v.kind === 'expense' && !!switchFrom && String(v.line.booked_on) >= switchFrom
    && (!v.ai || (!!v.ai.error && v.ai.autoAsk !== false)) && aiAskable(v, row)

// D23 (owner decision 10): an Amazon debit without its Beleg waits for it — asked by itself once
// one is attached (dropped, uploaded, found in Gmail; the re-ask after a read), or on „KI fragen“:
// one paid ask, not one without the Beleg and one again with it
const waitsForBeleg = (v: AiLine, row: Row): boolean =>
  v.kind === 'expense' && !v.line.receipt_path && !!amazonRefOf((row as MatchedTransaction).transaction)

/**
 * D14: whether the page asks Claude about the line by itself — a debit Claude can be asked about,
 * from the switch-over date on, never asked or whose last attempt failed, and not failed so often
 * that only „Erneut fragen“ asks again (the server's `ai.autoAsk`, lib/expenses/ai-answer.ts
 * autoAskAllowed: the route's `auto` takes no other). A credit only on a click. None without a
 * switch-over date. D23: not an Amazon debit without its Beleg (waitsForBeleg).
 */
export function autoAskDue(v: AiLine, row: Row, switchFrom: string | null | undefined): boolean {
  return autoAskable(v, row, switchFrom) && !waitsForBeleg(v, row)
}

// D23: an Amazon debit D14 leaves until its Beleg is there (the drop's note counts them)
export const amazonWaiting = (v: AiLine, row: Row, switchFrom: string | null | undefined): boolean =>
  autoAskable(v, row, switchFrom) && waitsForBeleg(v, row)

/**
 * D23: whether the page asks Claude again about a line whose Beleg Mado read on this visit (owner
 * decision 1): one Claude can be asked about, with a Beleg, never answered, answered before the
 * read (outdated), or whose last ask failed and may be asked again by itself. A normal ask: the
 * route's `auto` takes only lines without an answer. D23 review: from the switch-over date on, as
 * D14 — before it (or with none) Claude is asked only on „KI fragen“, as the route says.
 */
export function rereadDue(v: AiLine, row: Row, switchFrom: string | null | undefined): boolean {
  return aiAskable(v, row) && !!switchFrom && String(v.line.booked_on) >= switchFrom && !!v.line.receipt_path
    && (!v.ai || v.ai.outdated || (!!v.ai.error && v.ai.autoAsk !== false))
}

/**
 * D14 asks Claude by itself only where the owner has not decided yet: not on a line they ticked,
 * set a field of by hand (any of the review's fields, a split) or said „ohne Beleg“ for. „KI
 * fragen“ asks about it all the same.
 */
export function ownerDecided(
  review: Pick<BankLineReview, 'override' | 'lines' | 'no_receipt'> | null | undefined,
  ticked: boolean,
): boolean {
  return ticked || !!review?.no_receipt || Object.keys(review?.override ?? {}).length > 0 || (review?.lines?.length ?? 0) > 0
}

/**
 * Whether the automatic run asks the line no more because its asks failed too often in a row
 * (lib/expenses/ai-answer.ts autoAskAllowed: more than AI_AUTO_RETRIES) — not an answer that could
 * not be read, nor one that is no failure: those are asked again only on a click anyway.
 */
export const askCapped = (ai: Pick<AiView, 'attempts'> | null | undefined): boolean => (ai?.attempts ?? 0) > AI_AUTO_RETRIES

// Whether the booking attaches the line's Beleg (lib/expenses/lines.ts receiptKept, as the server
// read the line): one it has and the row did not drop
export const receiptAttached = (v: Pick<LineView, 'receiptDropped'> & { line: Pick<LineView['line'], 'receipt_path'> }): boolean =>
  !!v.line.receipt_path && !v.receiptDropped

/**
 * D15 (1) for the line's editor: whether the safety net applies to the debit as the owner set it —
 * no Buchungsregel, a business Steuerkonto (on a fixed rule's row: one other than the Steuerkonto
 * the rule set), no Beleg attached — whatever the owner said about a Beleg (`applies`: the „ohne
 * Beleg“ box is shown), and whether it keeps the line from being booked (`required`: neither a
 * Beleg nor „ohne Beleg“). The booking route asks the same (lib/expenses/ai-answer.ts
 * belegRequired). Neither on a debit that needs no Beleg (D22: the Finanzamt, the
 * Sozialversicherung, rent not paid by card): the box is not shown.
 */
export function receiptNet(
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices' | 'ai_suggested'>,
  review: Pick<BankLineReview, 'override' | 'lines' | 'no_receipt'> | null | undefined,
  lists: Pick<BookamatAccounts, 'cost_accounts'> | null | undefined,
  attached: boolean,
): { applies: boolean; required: boolean } {
  const applies = belegRequired(row, { override: review?.override, lines: review?.lines, no_receipt: false }, lists, attached)
  return { applies, required: applies && !review?.no_receipt }
}

// Claude's suggestion on the row, never a fixed rule's (an own transfer, a Privateinlage)
export function aiSuggestionOf(row: MatchedTransaction): AiSuggestion | null
export function aiSuggestionOf(row: MatchedIncomeTransaction): AiIncomeRowSuggestion | null
export function aiSuggestionOf(row: Row): AiSuggestion | AiIncomeRowSuggestion | null
export function aiSuggestionOf(row: Row): AiSuggestion | AiIncomeRowSuggestion | null {
  return row.ai_suggested?.source === 'ai' ? row.ai_suggested : null
}

// ─── The row's notes ─────────────────────────────────────────────────────────────

// The parts of a row's note (the engine joins them with „ · “)
export const noteParts = (note: string | null | undefined): string[] =>
  (note ?? '').split(' · ').map(p => p.trim()).filter(Boolean)

// The notes the page words itself (each a constant of lib/expenses/ai-answer.ts or receipt-match.ts;
// a row's ai_error may be one too), a Buchungsregel's fact check (decision D20: „⚠ Buchungsregel
// „…““), any other warning (⚠), and the rest
export type NoteKind = 'outdated' | 'unreadable' | 'belegNet' | 'skipped' | 'handReceipt' | 'noText' | 'listsMissing' | 'ruleFact' | 'warn' | 'info'

const KNOWN: ReadonlyMap<string, NoteKind> = new Map<string, NoteKind>([
  [AI_OUTDATED_NOTE, 'outdated'],
  [AI_UNREADABLE_NOTE, 'unreadable'],
  [BELEG_NET_NOTE, 'belegNet'],
  [AI_SKIPPED_NOTE, 'skipped'],
  [HAND_RECEIPT_AI_NOTE, 'handReceipt'],
  [RECEIPT_NO_TEXT_NOTE, 'noText'],
  [AI_LISTS_MISSING_NOTE, 'listsMissing'],
])

export function noteKind(part: string): NoteKind {
  const text = part.trim()
  const known = KNOWN.get(text)
  if (known) return known
  if (text.startsWith('⚠ Buchungsregel „')) return 'ruleFact'
  return text.startsWith('⚠') ? 'warn' : 'info'
}

/**
 * A row's note as the page shows it, line by line: each note the page words itself and each
 * Buchungsregel's fact check on a line of its own; every other run of parts joined again as the
 * engine joined it (some notes hold „ · “ themselves: „Regel: Privateinlagen (allgemein) · Keine
 * Umsatzsteuer · 0%“), a warning when one of its parts is one (⚠).
 */
export function noteLines(note: string | null | undefined): { kind: NoteKind; text: string }[] {
  const out: { kind: NoteKind; text: string; run?: boolean }[] = []
  for (const part of noteParts(note)) {
    const kind = noteKind(part)
    const last = out[out.length - 1]
    if (kind !== 'info' && kind !== 'warn') out.push({ kind, text: part })
    else if (last?.run) {
      last.text = `${last.text} · ${part}`
      if (kind === 'warn') last.kind = 'warn'
    } else out.push({ kind, text: part, run: true })
  }
  return out.map(({ kind, text }) => ({ kind, text }))
}
