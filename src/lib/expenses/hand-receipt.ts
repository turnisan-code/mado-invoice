// D23: a Beleg uploaded by hand on a debit's row, as Mado read it (lib/expenses/receipts.ts
// readHandReceipt): the reader's invoice number (only one the PDF prints whole), date and total,
// and what speaks against it — a credit note, no invoice, another amount. With such a note a
// Buchungsregel's „Bereit“ becomes „Prüfen“ (owner decision 6). Job 2: so does a photo Mado did not
// read, and one that asks something first (photo-split.ts photoAsks): the page ticks what is
// „Bereit“, and the whole debit, tip included, would be booked at the rule's one rate.
//
// Pure and client-safe.
import type { BankLineHandRead, PhotoRead } from '@/types'
import type { EasybankTransaction, MatchedTransaction } from './types'
import { amountEvidence, isNegative, NOT_INVOICE, NOT_INVOICE_KIND } from './receipt-match'
import { eur } from './money'
import { photoAsks, possibleTip, type PhotoSplit } from './photo-split'
import { isForeignCurrency } from './vat-origin'

export const HAND_UNREAD_NOTE = '⚠ Hochgeladener Beleg nicht lesbar — „Beleg lesen“ versucht es nochmals'
export const HAND_CREDIT_NOTE = '⚠ Der hochgeladene Beleg ist eine Gutschrift — richtiger Beleg?'
export const handNotInvoiceNote = (kind: string): string => `⚠ Der hochgeladene Beleg ist keine Rechnung (${kind}) — richtiger Beleg?`
export const handAmountNote = (read: number, debit: number): string => `⚠ Beleg über ${eur(read)}, abgebucht ${eur(debit)} — richtiger Beleg?`
export const handCurrencyNote = (currency: string): string => `⚠ Beleg in ${currency} — Betrag nicht geprüft`
// Job 2: no Vorsteuer from a card terminal's slip (§ 11 UStG asks for a Rechnung)
export const CARD_SLIP_NOTE = '⚠ Nur Kartenbeleg — bitte die Rechnung fotografieren'
export const PHOTO_UNREAD_NOTE = '⚠ Foto nicht gelesen — Steuersätze und Trinkgeld selbst prüfen'
export const SPLIT_OTHER_NOTE = '⚠ Aufteilung stammt von einem anderen Beleg — prüfen'
const pct = (n: number) => String(n).replace('.', ',')
export const rateNote = (shown: number, rule: number): string => `⚠ Beleg zeigt ${pct(shown)} %, die Regel bucht ${pct(rule)} %`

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

// What was charged, as the debit is compared with it: the total the owner confirmed (`confirmed`,
// Job 2's PR 2; none yet), else as read — a PDF's total, a photo's with its tip (photo-reader.ts
// photoFields)
export const chargedAmount = (hand: Pick<BankLineHandRead, 'read'>, confirmed: number | null = null): number | null =>
  confirmed ?? hand.read?.amount ?? null

// What the row says of the read: it failed, a credit note, no invoice, another total, a total in
// another currency that nothing proves, only a card slip; null when nothing speaks against it (or
// nothing was read). A tip only the debit shows (none where the owner confirmed the total) is no
// other total: „Prüfen“ all the same (photoAsks), but the Beleg is the right one
export function handReadNote(
  hand: Pick<BankLineHandRead, 'read' | 'unread' | 'photo'>, tx: TxLike, confirmed: number | null = null,
): string | null {
  if (hand.unread === 'failed') return HAND_UNREAD_NOTE
  const read = hand.read
  if (!read) return null
  if (read.document_type === 'credit_note' || isNegative(read)) return HAND_CREDIT_NOTE
  if (read.document_type && NOT_INVOICE.includes(read.document_type)) return handNotInvoiceNote(NOT_INVOICE_KIND[read.document_type] ?? read.document_type)
  const slip = hand.photo?.card_slip_only ? CARD_SLIP_NOTE : null
  const charged = chargedAmount(hand, confirmed)
  if (amountEvidence({ ...read, amount: charged }, tx)) return slip
  if (charged != null) {
    const tip = confirmed == null && hand.photo && possibleTip(hand.photo, tx.net_amount ?? tx.amount)
    return tip ? null : handAmountNote(charged, tx.amount)
  }
  const currency = (read.currency ?? '').trim().toUpperCase()
  return isForeignCurrency(currency) ? handCurrencyNote(currency) : slip
}

// The photo's one rate, when a Buchungsregel books another (above 0: one at 0 % reclaims nothing)
function rateSaid(photo: PhotoRead, rule: number): string | null {
  const rates = [...new Set(photo.vat_lines.map(l => l.vat_percent))]
  return rates.length === 1 && rule > 0 && rates[0] !== rule ? rateNote(rates[0], rule) : null
}

const joined = (...notes: (string | null | undefined)[]): string | null => notes.filter(Boolean).join(' · ') || null

/**
 * The row with what was read of its Beleg by hand: the invoice number (printedInvoiceNumber),
 * date and euro total read, else the row's; the notes last. With a note, or a photo that asks
 * something first (photoAsks; the bank's SPESEN are no difference), „Bereit“ is „Prüfen“ (a
 * duplicate's hold is set later, lib/expenses/analyse.ts annotateDuplicates).
 */
export function rowWithHandRead(row: MatchedTransaction, hand: BankLineHandRead): MatchedTransaction {
  const read = hand.read
  const photo = hand.photo ?? null
  const tx = row.transaction
  const note = joined(handReadNote(hand, tx), photo && row.vendor ? rateSaid(photo, Number(row.vendor.tax_percent)) : null)
  const asks = !!photo && [tx.amount, tx.net_amount ?? tx.amount].every(debit => photoAsks(photo, debit))
  return {
    ...row,
    extracted_invoice_number: printedInvoiceNumber(read?.invoice_number, hand.text) || row.extracted_invoice_number,
    extracted_invoice_date: read?.date || row.extracted_invoice_date,
    extracted_amount: read?.amount ?? row.extracted_amount,
    match_note: joined(row.match_note, note),
    status: (note || asks) && row.status === 'ready' ? 'needs_review' : row.status,
  }
}

// A Buchungsregel's row whose Beleg is a photo Mado has not read (receipt-state.ts photoLike): never
// „Bereit“, or it is booked at the rule's rate before anyone saw its rates and tip
export const rowWithUnreadPhoto = (row: MatchedTransaction): MatchedTransaction => ({
  ...row, match_note: joined(row.match_note, PHOTO_UNREAD_NOTE), status: row.status === 'ready' ? 'needs_review' : row.status,
})

// A row whose split „So buchen“ took from another photo than the Beleg it has now (review.split_from):
// never „Bereit“, or another Beleg's rates are booked
export const rowWithOtherSplit = (row: MatchedTransaction): MatchedTransaction => ({
  ...row, match_note: joined(row.match_note, SPLIT_OTHER_NOTE), status: row.status === 'ready' ? 'needs_review' : row.status,
})

// The row's note that says the same as „Zu tun“ why no split is offered: the page lists it once
export function noteOfSplit(split: PhotoSplit): string | null {
  if (split.kind === 'offer') return null
  if (split.why === 'card_slip') return CARD_SLIP_NOTE
  return (split.why === 'sum' || split.why === 'tip_high') && split.receipt != null ? handAmountNote(split.receipt, split.debit) : null
}
