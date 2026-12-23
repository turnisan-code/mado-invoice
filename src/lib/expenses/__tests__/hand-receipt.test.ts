import './owner'
// D23: a Beleg uploaded by hand, as the row reads what Mado read of it (lib/expenses/hand-receipt.ts,
// through lib/expenses/lines.ts lineRow): the invoice number only when the PDF prints it whole, its
// date and total, and the notes when it speaks against the debit — a Buchungsregel's „Bereit“ then
// „Prüfen“. Made-up rules, names, invoice numbers, amounts and IBANs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  handAmountNote, handCurrencyNote, handNotInvoiceNote, handPhotoNote, handReadNote, printedInvoiceNumber, rowWithHandRead, CARD_SLIP_NOTE, HAND_CREDIT_NOTE, HAND_UNREAD_NOTE,
} from '../hand-receipt'
import { lineRow } from '../lines'
import { vendorsOf } from '../rules'
import { transactionOfCells } from '../csv-parser'
import type { MatchedTransaction } from '../types'
import type { BankLine, BankLineHandRead, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-11-18T08:00:00Z'
const LINE_ID = '11111111-1111-4111-8111-111111111111'
const HAND = `${LINE_ID}/hand-0000aaaa-Beleg.pdf`
const TEXT = 'Abbuchung SEPA-Lastschrift OG/900002030|BKAUATWWXXX AT000000000000000020 Muster Telekom GmbH|Rechnung Juli 2026'
const cells = (amount: number) => [OWN, TEXT, '16.07.2026', '16.07.2026', amount.toFixed(2).replace('.', ','), 'EUR']
const tx = (amount = -23.45) => transactionOfCells(cells(amount))!

const read = (o: Partial<NonNullable<BankLineHandRead['read']>> = {}): NonNullable<BankLineHandRead['read']> => ({
  amount: 23.45, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: 'RE-2026-00123', date: '2026-07-10', vatin: null, document_type: 'invoice', ...o,
})
const hand = (o: Partial<BankLineHandRead> = {}): BankLineHandRead => ({
  path: HAND, sha256: 'a'.repeat(64), at: NOW, via: 'upload', pages: 1, text: 'Muster Telekom GmbH\nRechnung RE-2026-00123\nGesamt 23,45 EUR', read: read(), unread: null, ...o,
})

const rule: BookingRule = {
  id: 'r-tel', name: 'Telefon Büro', active: true, category: '', match_strings: ['MUSTER TELEKOM'], email_sender: 'rechnung@muster.example', email_body_keywords: [],
  cost_account: 'Internet', tax_account: 'Vorsteuer Inland', bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '',
  title_template: 'Telefon Büro {month_short}', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: false,
  created_at: NOW, updated_at: NOW,
}
const bankLine = (o: Partial<BankLine> = {}, amount = -23.45): BankLine => ({
  id: LINE_ID, line_key: 'key-1', cells: cells(amount), statement_iban: OWN, booked_on: '2026-07-16', value_on: '2026-07-16', amount, currency: 'EUR',
  counterparty: '', bank_text: TEXT, fee: null, status: 'open', review: {}, receipt_path: HAND, receipt_name: 'Beleg.pdf', receipt_search: null,
  receipt_gmail: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
})
const withRead = (h: BankLineHandRead): Partial<BankLine> => ({
  receipt_search: { at: h.at, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand: h },
})
const ruleRow = (line: BankLine) => {
  const built = lineRow(line, vendorsOf([rule], null), null)
  assert.equal(built.kind, 'expense')
  return built.row as MatchedTransaction
}

describe('printedInvoiceNumber — the reader’s number only when the PDF prints it whole', () => {
  test('digits read out of a longer code are no invoice number; one printed with its dashes, or as it is, stays', () => {
    assert.equal(printedInvoiceNumber('6167', 'Kundennummer AT6167UXABEI\nGesamt 23,45 EUR'), null)
    assert.equal(printedInvoiceNumber('202600123', 'Rechnung RE-2026-00123'), '202600123')
    assert.equal(printedInvoiceNumber('12345', 'Rechnung Nr. 12345 vom 10.07.2026'), '12345')
    assert.equal(printedInvoiceNumber('RE-2026-00123', 'rechnung re 2026 00123'), 'RE-2026-00123')
    // part of a longer number
    assert.equal(printedInvoiceNumber('12345', 'Nr. 123456'), null)
  })
  test('no text layer (a scan) cannot say: kept; nothing read: none', () => {
    assert.equal(printedInvoiceNumber('6167', null), '6167')
    assert.equal(printedInvoiceNumber('6167', '  \n'), '6167')
    assert.equal(printedInvoiceNumber(null, 'Rechnung 12345'), null)
    assert.equal(printedInvoiceNumber('—', 'Rechnung 12345'), null)
  })
})

describe('handReadNote — what speaks against a Beleg by hand', () => {
  test('a failed read; a credit note (or a negative total); no invoice; another total; a foreign total nothing proves', () => {
    assert.equal(handReadNote(hand({ read: null, unread: 'failed' }), tx()), HAND_UNREAD_NOTE)
    assert.equal(HAND_UNREAD_NOTE, '⚠ Hochgeladener Beleg nicht lesbar — „Beleg lesen“ versucht es nochmals')
    assert.equal(handReadNote(hand({ read: read({ document_type: 'credit_note' }) }), tx()), HAND_CREDIT_NOTE)
    assert.equal(handReadNote(hand({ read: read({ amount: -23.45 }) }), tx()), HAND_CREDIT_NOTE)
    assert.equal(HAND_CREDIT_NOTE, '⚠ Der hochgeladene Beleg ist eine Gutschrift — richtiger Beleg?')
    assert.equal(handReadNote(hand({ read: read({ document_type: 'order_confirmation' }) }), tx()), handNotInvoiceNote('Bestellbestätigung'))
    assert.equal(handNotInvoiceNote('Bestellbestätigung'), '⚠ Der hochgeladene Beleg ist keine Rechnung (Bestellbestätigung) — richtiger Beleg?')
    assert.equal(handReadNote(hand({ read: read({ amount: 30 }) }), tx()), handAmountNote(30, 23.45))
    assert.equal(handAmountNote(30, 23.45), '⚠ Beleg über 30,00 €, abgebucht 23,45 € — richtiger Beleg?')
    assert.equal(handReadNote(hand({ read: read({ amount: null, currency: 'USD', foreign_total: 25 }) }), tx()), handCurrencyNote('USD'))
    assert.equal(handCurrencyNote('USD'), '⚠ Beleg in USD — Betrag nicht geprüft')
  })
  test('nothing against it: the total or the amount due is the debit’s; nothing read; not read (not a PDF, too large, too many pages); a euro total not read', () => {
    assert.equal(handReadNote(hand(), tx()), null)
    assert.equal(handReadNote(hand({ read: read({ amount: 30, amount_due: 23.45 }) }), tx()), null)
    for (const unread of ['not_pdf', 'too_large', 'pages'] as const) assert.equal(handReadNote(hand({ read: null, unread }), tx()), null, unread)
    assert.equal(handReadNote(hand({ read: read({ amount: null }) }), tx()), null)
  })
})

describe('rowWithHandRead — the row with what was read (lineRow)', () => {
  test('a Buchungsregel’s row: „Bereit“ with a Beleg by hand; a read of another total says so and makes it „Prüfen“', () => {
    const unread = ruleRow(bankLine())
    assert.deepEqual([unread.vendor?.id, unread.status, unread.match_note ?? null], ['r-tel', 'ready', null])
    const same = ruleRow(bankLine(withRead(hand())))
    assert.deepEqual([same.status, same.extracted_invoice_number, same.extracted_invoice_date, same.extracted_amount], ['ready', 'RE-2026-00123', '2026-07-10', 23.45])
    const other = ruleRow(bankLine(withRead(hand({ read: read({ amount: 30 }) }))))
    assert.deepEqual([other.status, other.match_note], ['needs_review', handAmountNote(30, 23.45)])
    // the read of the Beleg it replaced: nothing of it
    const stale = ruleRow(bankLine({ ...withRead(hand({ read: read({ amount: 30 }) })), receipt_path: `${LINE_ID}/hand-1111bbbb-Neu.pdf` }))
    assert.deepEqual([stale.status, stale.extracted_amount], ['ready', null])
  })
  test('a number the PDF does not print whole is not the row’s; a failed read says „Beleg lesen“ again; notes after the row’s own', () => {
    const coded = ruleRow(bankLine(withRead(hand({ text: 'Kundennummer AT6167UXABEI\nGesamt 23,45 EUR', read: read({ invoice_number: '6167' }) }))))
    assert.deepEqual([coded.extracted_invoice_number, coded.status], [null, 'ready'])
    const failed = ruleRow(bankLine(withRead(hand({ read: null, unread: 'failed' }))))
    assert.deepEqual([failed.status, failed.match_note], ['needs_review', HAND_UNREAD_NOTE])
    const base: MatchedTransaction = { ...ruleRow(bankLine()), match_note: 'Regel: Telefon Büro', status: 'needs_review', extracted_invoice_number: '910000000123' }
    const r = rowWithHandRead(base, hand({ read: read({ amount: 30, invoice_number: null }) }))
    assert.deepEqual([r.match_note, r.status, r.extracted_invoice_number], [`Regel: Telefon Büro · ${handAmountNote(30, 23.45)}`, 'needs_review', '910000000123'])
  })
})

test('handPhotoNote: what the Beleg itself says, whatever was debited', () => {
  const photo = { merchant: null, country: null, is_restaurant: false, car_cost: null, bill: null, tip: null, paid_total: null, cash_given: null, change: null, payment_words: null, vat_lines: [], vat_unread: false }
  const says = (o: Partial<BankLineHandRead>) => handPhotoNote(hand(o))
  assert.equal(says({ read: null, unread: 'failed' }), HAND_UNREAD_NOTE)
  assert.equal(says({ read: null, unread: null }), null)
  assert.equal(says({ read: read({ amount: 999, currency: 'USD' }) }), null)
  assert.equal(says({ read: read({ document_type: 'credit_note' }) }), HAND_CREDIT_NOTE)
  assert.equal(says({ read: read({ amount: -5 }) }), HAND_CREDIT_NOTE)
  assert.equal(says({ read: read({ document_type: 'reminder' }) }), handNotInvoiceNote('Mahnung'))
  assert.equal(says({ photo: { ...photo, card_slip_only: true } }), CARD_SLIP_NOTE)
  // Beside the debit, a slip whose amount is another says the amount first
  assert.equal(handReadNote(hand({ photo: { ...photo, card_slip_only: true } }), tx(-30)), handAmountNote(23.45, 30))
  assert.equal(handReadNote(hand({ photo: { ...photo, card_slip_only: true } }), tx()), CARD_SLIP_NOTE)
})
