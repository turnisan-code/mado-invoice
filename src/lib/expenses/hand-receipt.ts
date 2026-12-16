// D23: a Beleg uploaded by hand on a debit's row, as Mado read it (lib/expenses/receipts.ts
// readHandReceipt): the reader's invoice number (only one the PDF prints whole), date and total,
// and what speaks against it — a credit note, no invoice, another amount. With such a note a
// Buchungsregel's „Bereit“ becomes „Prüfen“ (owner decision 6).
//
// Pure and client-safe: imports only ./receipt-match, ./money, ./vat-origin and types.
import type { BankLineHandRead } from '@/types'
import type { EasybankTransaction, MatchedTransaction } from './types'
import { amountEvidence, isNegative, NOT_INVOICE, NOT_INVOICE_KIND } from './receipt-match'
import { eur } from './money'
import { isForeignCurrency } from './vat-origin'

export const HAND_UNREAD_NOTE = '⚠ Hochgeladener Beleg nicht lesbar — „Beleg lesen“ versucht es nochmals'
export const HAND_CREDIT_NOTE = '⚠ Der hochgeladene Beleg ist eine Gutschrift — richtiger Beleg?'
export const handNotInvoiceNote = (kind: string): string => `⚠ Der hochgeladene Beleg ist keine Rechnung (${kind}) — richtiger Beleg?`
export const handAmountNote = (read: number, debit: number): string => `⚠ Beleg über ${eur(read)}, abgebucht ${eur(debit)} — richtiger Beleg?`
export const handCurrencyNote = (currency: string): string => `⚠ Beleg in ${currency} — Betrag nicht geprüft`

const escape = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The invoice number the reader read, only if the PDF's text prints it whole: its letters and
 * digits in order, one space, dot, hyphen or slash allowed between them, no letter or digit
 * before or after (the reader gives „digits only“: „6167“ of „AT6167UXABEI“ is no number of
 * it). A PDF without a text layer cannot say: the number is kept.
 */
export function printedInvoiceNumber(n: string | null | undefined, text: string | null | undefined): string | null {
  const chars = String(n ?? '').replace(/[^A-Za-z0-9]/g, '')
  if (!chars) return null
  if (!text || !text.trim()) return n ?? null
  const re = new RegExp(`(?<![A-Za-z0-9])${[...chars].map(escape).join('[ .\\-/]?')}(?![A-Za-z0-9])`, 'i')
  return re.test(text) ? n ?? null : null
}

type TxLike = Pick<EasybankTransaction, 'date' | 'amount' | 'counterparty' | 'reference' | 'raw'> & Partial<Pick<EasybankTransaction, 'fee' | 'net_amount'>>

// What the row says of the read: it failed, a credit note, no invoice, another total, a total in
// another currency that nothing proves; null when nothing speaks against it (or nothing was read)
export function handReadNote(hand: Pick<BankLineHandRead, 'read' | 'unread'>, tx: TxLike): string | null {
  if (hand.unread === 'failed') return HAND_UNREAD_NOTE
  const read = hand.read
  if (!read) return null
  if (read.document_type === 'credit_note' || isNegative(read)) return HAND_CREDIT_NOTE
  if (read.document_type && NOT_INVOICE.includes(read.document_type)) return handNotInvoiceNote(NOT_INVOICE_KIND[read.document_type] ?? read.document_type)
  if (amountEvidence(read, tx)) return null
  if (read.amount != null) return handAmountNote(read.amount, tx.amount)
  const currency = (read.currency ?? '').trim().toUpperCase()
  return isForeignCurrency(currency) ? handCurrencyNote(currency) : null
}

/**
 * The row with what was read of its Beleg by hand: the invoice number (printedInvoiceNumber),
 * date and euro total read, else the row's; the note last. With a note, „Bereit“ is „Prüfen“
 * (a duplicate's hold is set later, lib/expenses/analyse.ts annotateDuplicates).
 */
export function rowWithHandRead(row: MatchedTransaction, hand: BankLineHandRead): MatchedTransaction {
  const read = hand.read
  const note = handReadNote(hand, row.transaction)
  return {
    ...row,
    extracted_invoice_number: printedInvoiceNumber(read?.invoice_number, hand.text) || row.extracted_invoice_number,
    extracted_invoice_date: read?.date || row.extracted_invoice_date,
    extracted_amount: read?.amount ?? row.extracted_amount,
    match_note: [row.match_note, note].filter(Boolean).join(' · ') || null,
    status: note && row.status === 'ready' ? 'needs_review' : row.status,
  }
}
