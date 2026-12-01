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
  belegRequired, noRuleDebit, AI_LISTS_MISSING_NOTE, AI_OUTDATED_NOTE, AI_SKIPPED_NOTE, BELEG_NET_NOTE, HAND_RECEIPT_AI_NOTE,
} from './ai-answer'
import { RECEIPT_NO_TEXT_NOTE } from './receipt-match'
import { privateDepositKind } from './refunds'

type Row = MatchedTransaction | MatchedIncomeTransaction
export type AiLine = Pick<LineView, 'kind' | 'line' | 'madoDocument' | 'accountGate' | 'invoicePayment' | 'ai'>

/**
 * Whether Claude can be asked about the line („KI fragen“), as the classify route takes it: an
 * open line with no booking attempt, not a Mado document's money, on a business account in euro
 * (the switch-over date aside: asked on a click, a line before it is answered too). A debit no
 * Buchungsregel (one applied, or several to choose among: the owner's pick counts) and no fixed
 * rule books; a credit that pays no invoice and is neither a refund nor a Privateinlage. (An
 * anonymous card payment is the server's to refuse, with its words.)
 */
export function aiAskable(v: AiLine, row: Row): boolean {
  if (v.line.status !== 'open' || v.line.bookamat_pending || v.madoDocument || v.accountGate) return false
  if (v.kind === 'expense') return noRuleDebit(row as MatchedTransaction)
  const credit = row as MatchedIncomeTransaction
  return !v.invoicePayment && !credit.refund && !privateDepositKind(credit.transaction)
}

/**
 * D14: whether the page asks Claude about the line by itself — a debit Claude can be asked about,
 * from the switch-over date on, never asked or whose last attempt failed (the route's `auto` takes
 * no other). A credit only on a click. None without a switch-over date.
 */
export function autoAskDue(v: AiLine, row: Row, switchFrom: string | null | undefined): boolean {
  return v.kind === 'expense' && !!switchFrom && String(v.line.booked_on) >= switchFrom
    && (!v.ai || !!v.ai.error) && aiAskable(v, row)
}

// Whether the booking attaches the line's Beleg (lib/expenses/lines.ts receiptKept, as the server
// read the line): one it has and the row did not drop
export const receiptAttached = (v: Pick<LineView, 'line' | 'receiptDropped'>): boolean =>
  !!v.line.receipt_path && !v.receiptDropped

/**
 * D15 (1) for the line's editor: whether the safety net applies to the debit as the owner set it —
 * no Buchungsregel, a business Steuerkonto, no Beleg attached — whatever the owner said about a
 * Beleg (`applies`: the „ohne Beleg“ box is shown), and whether it keeps the line from being booked
 * (`required`: neither a Beleg nor „ohne Beleg“). The booking route asks the same
 * (lib/expenses/ai-answer.ts belegRequired).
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

// The notes the page words itself (each a constant of lib/expenses/ai-answer.ts or receipt-match.ts),
// a Buchungsregel's fact check (decision D20: „⚠ Buchungsregel „…““), any other warning (⚠), and
// the rest
export type NoteKind = 'outdated' | 'belegNet' | 'skipped' | 'handReceipt' | 'noText' | 'listsMissing' | 'ruleFact' | 'warn' | 'info'

const KNOWN: ReadonlyMap<string, NoteKind> = new Map<string, NoteKind>([
  [AI_OUTDATED_NOTE, 'outdated'],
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
