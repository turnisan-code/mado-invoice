// D23: a Beleg uploaded by hand on a debit's row, as Mado read it (lib/expenses/receipts.ts
// readHandReceipt): the reader's invoice number (only one the PDF prints whole), date and total,
// and what speaks against it — a credit note, no invoice, another amount. With such a note a
// Buchungsregel's „Bereit“ becomes „Prüfen“ (owner decision 6). Job 2: so does a photo Mado did not
// read, and one that asks something first (photo-split.ts photoAsks): the page ticks what is
// „Bereit“, and the whole debit, tip included, would be booked at the rule's one rate.
//
// Pure and client-safe.
import type { BankLineHandRead, PhotoRead } from '@/types'
import type { EasybankTransaction, MatchedTransaction, Vendor } from './types'
import { amountEvidence, isNegative, NOT_INVOICE, NOT_INVOICE_KIND } from './receipt-match'
import { eur } from './money'
import { photoAsks, possibleTip, type PhotoSplit } from './photo-split'
import { countryFromVatin, isForeignCurrency, regionOfCountry, vatOrigin } from './vat-origin'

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
export const noRateNote = (rule: number): string => `⚠ Kein Steuersatz vom Beleg gelesen, die Regel bucht ${pct(rule)} %`
export const PHOTO_NO_TOTAL_NOTE = '⚠ Gesamtbetrag auf dem Foto nicht gelesen — bitte prüfen'
export const abroadNote = (country: string): string => `⚠ Ausländischer Beleg (${country}) — keine Vorsteuer Inland`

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

// What the read says against the Beleg itself, whatever was debited: it failed, a credit note, no
// invoice, only a card slip; null when nothing does (or nothing was read)
export function handPhotoNote(hand: Pick<BankLineHandRead, 'read' | 'unread' | 'photo'>): string | null {
  if (hand.unread === 'failed') return HAND_UNREAD_NOTE
  const read = hand.read
  if (!read) return null
  if (read.document_type === 'credit_note' || isNegative(read)) return HAND_CREDIT_NOTE
  if (read.document_type && NOT_INVOICE.includes(read.document_type)) return handNotInvoiceNote(NOT_INVOICE_KIND[read.document_type] ?? read.document_type)
  return hand.photo?.card_slip_only ? CARD_SLIP_NOTE : null
}

// What the row says of the read: it failed, a credit note, no invoice, another total, a total in
// another currency that nothing proves, only a card slip; null when nothing speaks against it (or
// nothing was read). A tip only the debit shows (none where the owner confirmed the total) is no
// other total: „Prüfen“ all the same (photoAsks), but the Beleg is the right one
export function handReadNote(
  hand: Pick<BankLineHandRead, 'read' | 'unread' | 'photo'>, tx: TxLike, confirmed: number | null = null,
): string | null {
  const said = handPhotoNote(hand)
  const read = hand.read
  if (!read || (said && said !== CARD_SLIP_NOTE)) return said
  const charged = chargedAmount(hand, confirmed)
  if (amountEvidence({ ...read, amount: charged }, tx)) return said
  if (charged != null) {
    const tip = confirmed == null && hand.photo && possibleTip(hand.photo, tx.net_amount ?? tx.amount)
    return tip ? null : handAmountNote(charged, tx.amount)
  }
  const currency = (read.currency ?? '').trim().toUpperCase()
  return isForeignCurrency(currency) ? handCurrencyNote(currency) : said
}

// Whether a Buchungsregel reclaims Austrian VAT: a rate above 0, and a supplier in Austria (one whose
// Vorsteuerkonto does not fit its country is „Prüfen“ anyway, rule-facts.ts). The others reclaim
// nothing, or are a reverse charge: 20 % on a bill that rightly shows none, or 0 %
const reclaims = (rule: Pick<Vendor, 'tax_percent' | 'country'>): boolean => Number(rule.tax_percent) > 0 && regionOfCountry(rule.country) === 'AT'

// What the photo's VAT says against a Buchungsregel's rate: one other rate, or none read (a slip, or
// a rate not readable, is said or asked by itself)
function rateSaid(photo: PhotoRead, rule: Vendor): string | null {
  const percent = Number(rule.tax_percent)
  const rates = [...new Set(photo.vat_lines.map(l => l.vat_percent))]
  if (!rates.length) return reclaims(rule) && !photo.card_slip_only && !photo.vat_unread ? noRateNote(percent) : null
  return rates.length === 1 && percent > 0 && rates[0] !== percent && (rates[0] > 0 || reclaims(rule)) ? rateNote(rates[0], percent) : null
}

// A bill from abroad, at whatever rate, where the rule reclaims Austrian VAT. By a foreign UID D20's
// note says it (expense-guards.ts foreignVatVerdict), but not of a car cost, nor where the rule has an
// Austrian UID of its own
function abroadSaid(photo: PhotoRead, vatin: string | null | undefined, rule: Vendor): string | null {
  const from = vatOrigin(photo.country, vatin)
  const unsaid = !from.uidCountry || photo.car_cost || countryFromVatin(rule.vatin) === 'AT'
  return reclaims(rule) && from.origin === 'foreign' && unsaid ? abroadNote(from.country) : null
}

// A photo that asks (photoAsks) only because no total was read: nothing else on the page says why.
// Several rates, a tip, a rate not read and a slip are said by „Zu tun“ (photo-split.ts photoSplit)
function noTotalSaid(photo: PhotoRead, read: BankLineHandRead['read']): string | null {
  const oneRate = new Set(photo.vat_lines.map(l => l.vat_percent)).size <= 1
  return oneRate && !photo.vat_unread && !photo.card_slip_only && photo.tip == null && read?.amount == null && read?.foreign_total == null
    ? PHOTO_NO_TOTAL_NOTE : null
}

const joined = (...notes: (string | null | undefined)[]): string | null => notes.filter(Boolean).join(' · ') || null

/**
 * The row with what was read of its Beleg by hand: the invoice number (printedInvoiceNumber),
 * date and euro total read, else the row's; the notes last. With a note, or a photo that asks
 * something first (photoAsks; the bank's SPESEN are no difference; a bill in another currency is
 * none of a rule's that reclaims Austrian VAT), „Bereit“ is „Prüfen“ (a duplicate's hold is set
 * later, lib/expenses/analyse.ts annotateDuplicates).
 *
 * `confirmed`: the figures the owner confirmed on the phone. They stand for those read, and what the
 * amounts and rates say against the debit is receipt-data.ts withReceiptData's: only what the Beleg
 * itself is stays a note here.
 */
export function rowWithHandRead(
  row: MatchedTransaction, hand: BankLineHandRead, confirmed: { paid: number | null; date: string | null } | null = null,
): MatchedTransaction {
  const read = hand.read
  if (confirmed) {
    return {
      ...row,
      extracted_invoice_number: printedInvoiceNumber(read?.invoice_number, hand.text) || row.extracted_invoice_number,
      extracted_invoice_date: confirmed.date || row.extracted_invoice_date,
      extracted_amount: confirmed.paid ?? row.extracted_amount,
      match_note: joined(row.match_note, handPhotoNote(hand)),
    }
  }
  const photo = hand.photo ?? null
  const tx = row.transaction
  const rule = row.vendor
  const said = joined(handReadNote(hand, tx), ...(photo && rule ? [rateSaid(photo, rule), abroadSaid(photo, read?.vatin, rule)] : []))
  const foreign = read?.foreign_total != null && !(rule && reclaims(rule))
  const asks = !!photo && [tx.amount, tx.net_amount ?? tx.amount].every(debit => photoAsks(photo, debit, foreign))
  const note = said ?? (asks ? noTotalSaid(photo, read) : null)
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
