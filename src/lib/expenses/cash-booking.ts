// A receipt paid in cash as its booking in Bookamat: what the owner confirmed on the phone, through the
// same rules that prepare a card receipt's line (receipt-data.ts withReceiptData) and the same payload
// and checks as a debit's (booking-payload.ts, booking-validation.ts). No bank line stands behind it, so
// the row it is built from is made of the receipt: its day, its merchant, what was paid.
//
// Pure. `notes`: what the owner has to see before it is booked; a refusal books nothing.
import type { BankLineHandRead, ReceiptEntry } from '@/types'
import type { BookamatAccounts, BookingPayload, MatchedTransaction } from './types'
import { lineReceiptOf } from './ai-answer'
import { buildExpenseBookingPayload, payloadContext } from './booking-payload'
import { blockingProblems, problemText, validatePayload } from './booking-validation'
import { eur } from './money'
import { entryProblems, receiptFigures, withReceiptData } from './receipt-data'
import { receiptChecks } from './receipt-checks'

export type CashBooking = { payload: BookingPayload; year: number; total: number; notes: string[] } | { refused: string }

// From here on a tip is asked about: „Bezahlt“ may be the banknote handed over. A debit would contradict it,
// in cash nothing does
const TIP_ASKED = { euros: 5, share: 0.2 }

export function cashBooking(entry: ReceiptEntry, read: Omit<BankLineHandRead, 'data'>, lists: BookamatAccounts, kassa: number): CashBooking {
  const { bill, charged: total } = receiptFigures(entry, null)
  if (!entry.date || total == null || entryProblems(entry).length) return { refused: 'Am Beleg fehlt noch etwas — bitte nochmals prüfen' }
  if (read.photo?.car_cost === 'running' && !entry.rental) return { refused: 'Kosten des eigenen Autos deckt das Kilometergeld' }
  const year = Number(entry.date.slice(0, 4))
  const hand: BankLineHandRead = { ...read, ...(read.unread === 'failed' ? { unread: null } : {}), data: { v: 1, sha256: read.sha256, not_lines: [], entry } }
  const row: MatchedTransaction = {
    transaction: { date: entry.date, counterparty: entry.merchant ?? '', amount: total, type: 'expense', currency: 'EUR', reference: '', raw: {} },
    vendor: null, confidence: 0, gmail_message_id: null, gmail_subject: null, gmail_date: null, pdf_attachment_name: null, pdf_base64: null,
    extracted_invoice_date: null, extracted_invoice_number: null, extracted_amount: null, title: '', status: 'needs_review',
  }
  // The checks go by the Steuerkonto the entry sets, and their words are one of its holds
  const receipt = lineReceiptOf({ receipt_path: hand.path, receipt_search: { origin: 'hand', hand } as never, receipt_gmail: null } as never)
  const { override } = withReceiptData({}, hand, row, lists).review
  const checks = receiptChecks({ row, override, merchant: entry.merchant ?? '', rental: entry.rental, hand, receipt, lists })
  const { review, prepared } = withReceiptData({}, hand, { ...row, receipt_checks: checks }, lists)

  const notes: string[] = []
  const tip = Math.round((total - (bill ?? total)) * 100) / 100
  if (bill != null && tip >= TIP_ASKED.euros && tip > bill * TIP_ASKED.share) notes.push(`${eur(tip)} Trinkgeld bei ${eur(bill)} Rechnung? „Bezahlt“ heißt: Rückgeld schon abgezogen`)
  for (const h of prepared?.holds ?? []) {
    // A meal with a title of the owner's own needs no guest, as at a line
    if (h.why === 'cash' || h.why === 'name') continue
    // From abroad: one line without Vorsteuer, as the form shows it. Said only against a rate the owner entered
    if (h.why === 'foreign') { if ((entry.rates ?? []).some(r => r.percent > 0)) notes.push('Laut Foto aus dem Ausland — gebucht wird ohne Vorsteuer') }
    else if (h.why === 'photo' || h.why === 'checks') notes.push(h.text)
    else return { refused: h.text }
  }
  const payload = buildExpenseBookingPayload(
    { ...row, override: review.override, ...(review.lines?.length ? { booking_lines: review.lines } : {}) }, review.override as Record<string, string>,
    { ...payloadContext(lists), csvBankId: kassa },
  )
  // A seller with an Austrian UID and an address abroad: Bookamat takes „Vorsteuer Inland“ from Austria
  // only, and the phone has no field to correct it
  if (payload.country && !prepared?.holds.some(h => h.why === 'foreign')) payload.country = 'AT'
  const problems = validatePayload(payload, 'expense', lists, { expectedTotal: total, year })
  const blocking = blockingProblems(problems)
  if (blocking.length) return { refused: problemText(blocking) }
  return { payload, year, total, notes: [...notes, ...problems.map(p => p.message)] }
}
