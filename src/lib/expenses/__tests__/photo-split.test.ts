import './owner'
// Job 2: a photo of a Beleg on a debit (lib/expenses/photo-split.ts, hand-receipt.ts, lines.ts), as
// Mado read it (photo-reader.ts photoFields): a Buchungsregel's row is „Bereit“, and so ticked by the
// page, only when the photo shows the rule's one rate and exactly the debit — never with several
// rates, a tip (also one only the debit shows), a rate not read, a card slip, or a photo not read.
// Made-up receipts, rules, names and IBANs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { lineRow } from '../lines'
import { lineOnPage } from '../line-state'
import { vendorsOf } from '../rules'
import { aiInputsHash, lineAiInputs, lineReceiptOf } from '../ai-answer'
import { photoFields, photoText } from '../photo-reader'
import { photoAsks, possibleTip } from '../photo-split'
import { CARD_SLIP_NOTE, chargedAmount, handAmountNote, handReadNote, HAND_UNREAD_NOTE, PHOTO_UNREAD_NOTE, rateNote } from '../hand-receipt'
import type { LineView } from '../statement'
import type { BookamatAccounts, MatchedTransaction } from '../types'
import type { BankLine, BankLineHandRead, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-12-09T08:00:00Z'
const LINE_ID = '11111111-1111-4111-8111-111111111111'
const PHOTO = `${LINE_ID}/hand-0000aaaa-IMG_0001.jpg`
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [{ id: 11, name: 'Besprechungskosten', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 23, name: 'Keine Vorsteuer' }] }],
  revenue_accounts: [],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
  ],
  bank_accounts: [{ id: 41, name: 'Geschäftskonto', iban: OWN }],
}
const rule = (tax_percent: number): BookingRule => ({
  id: 'r-wirt', name: 'Testwirt', active: true, category: '', match_strings: ['TESTWIRT AM ECK'], email_sender: '', email_body_keywords: [],
  cost_account: 'Besprechungskosten', tax_account: tax_percent ? 'Vorsteuer Inland' : 'Keine Vorsteuer', bank_account: '', tax_percent, ba_amount: 50, ba_tax: 100, country: '', vatin: '',
  title_template: 'Testwirt {month_short}', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: false,
  created_at: NOW, updated_at: NOW,
})
const FOOD = { label: 'Speisen', vat_percent: 10, amount_gross: 27.5, amount_net: null, amount_vat: null }
const DRINKS = { label: 'Getränke', vat_percent: 20, amount_gross: 12.5, amount_net: null, amount_vat: null }
const only = (vat_percent: number, amount_gross = 40) => ({ label: 'Umsatz', vat_percent, amount_gross, amount_net: null, amount_vat: null })
// The reader's answer for a bill of 40,00 in one rate of a shop that is no restaurant
const reading = (over: Record<string, unknown> = {}) => photoFields({
  merchant: 'Testwirt am Eck', date: '2026-12-02', invoice_number: 'A-0042/7', amount: 40, tip: null, paid_total: null, cash_given: null, change: null,
  currency: 'EUR', payment_words: 'Bankomat', vatin: 'ATU12345675', country: 'AT', is_restaurant: false, car_cost: 'none', card_slip_only: false,
  document_type: 'receipt', vat_lines: [only(20)], ...over,
})
const lunch = (over: Record<string, unknown> = {}) => reading({ is_restaurant: true, vat_lines: [FOOD, DRINKS], ...over })
const handOf = (r: ReturnType<typeof reading> | null, o: Partial<BankLineHandRead> = {}): BankLineHandRead => ({
  path: PHOTO, sha256: 'a'.repeat(64), at: NOW, via: 'upload', pages: null, text: r && photoText(r), read: r?.read ?? null, unread: null, photo: r?.photo ?? null, ...o,
})
const bankLine = (debit: number, hand: BankLineHandRead | null, o: Partial<BankLine> = {}): BankLine => {
  const text = 'Bezahlung Karte MC/900002046|TESTWIRT AM ECK\\\\WIEN'
  return {
    id: LINE_ID, line_key: 'key-1', cells: [OWN, text, '03.12.2026', '03.12.2026', (-debit).toFixed(2).replace('.', ','), 'EUR'], statement_iban: OWN,
    booked_on: '2026-12-03', value_on: null, amount: -debit, currency: 'EUR', counterparty: '', bank_text: text, fee: null, status: 'open', review: {},
    receipt_path: PHOTO, receipt_name: 'IMG_0001.jpg', receipt_gmail: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW,
    receipt_search: hand && { at: NOW, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand },
    ...o,
  }
}
// The line as the page shows it: ticked by itself or not, its status and its notes
function page(line: BankLine, percent = 20) {
  const r = lineRow(line, vendorsOf([rule(percent)], LISTS), LISTS, { hints: [] })
  const row = r.row as MatchedTransaction
  assert.equal(row.vendor?.id, 'r-wirt')
  const v = {
    line, kind: r.kind, year: 2026, row, madoDocument: null, gate: null, accountGate: null, invoicePayment: false, receiptDropped: false,
  } as unknown as LineView
  const p = lineOnPage(v, line.review ?? {}, () => LISTS, y => `Konten ${y} fehlen`)
  return { ticked: p.ticked, status: row.status, note: row.match_note ?? null }
}
const shown = (debit: number, r: ReturnType<typeof reading>, percent = 20) => page(bankLine(debit, handOf(r)), percent)

describe('a Buchungsregel’s row with a photo (Job 2)', () => {
  test('the rule’s one rate and exactly the debit: „Bereit“, ticked', () => {
    assert.deepEqual(shown(40, reading()), { ticked: true, status: 'ready', note: null })
    // a restaurant too, and the bank's SPESEN are no difference
    assert.deepEqual(shown(40, reading({ is_restaurant: true, vat_lines: [only(10)] }), 10), { ticked: true, status: 'ready', note: null })
    const fee = bankLine(41, handOf(reading()))
    fee.cells = fee.cells.map((c, i) => (i === 1 ? `${c} SPESEN: 1,00` : c))
    assert.deepEqual([(lineRow(fee, vendorsOf([rule(20)], LISTS), LISTS).row as MatchedTransaction).transaction.net_amount, page(fee).ticked], [40, true])
  })
  test('several rates and a tip: never ticked by itself, and no amount note', () => {
    assert.deepEqual(shown(44, lunch({ tip: 4 })), { ticked: false, status: 'needs_review', note: null })
    assert.equal(shown(40, lunch()).ticked, false)
    // one rate only: the tip alone is enough, read or only charged
    for (const over of [{ tip: 4 }, { paid_total: 44 }]) assert.deepEqual(shown(44, reading({ vat_lines: [only(20)], ...over })), { ticked: false, status: 'needs_review', note: null })
    // a deposit at 0 % beside the 20 %
    assert.equal(shown(40, reading({ vat_lines: [only(20, 39), only(0, 1)] })).ticked, false)
  })
  test('a rate or amount not read; a restaurant’s bill without its rates, or without its total', () => {
    assert.equal(shown(40, reading({ vat_lines: [only(20), { ...only(10), vat_percent: null }] })).ticked, false)
    assert.equal(shown(40, reading({ is_restaurant: true, vat_lines: [] })).ticked, false)
    assert.equal(shown(40, reading({ is_restaurant: true, amount: null })).ticked, false)
  })
  test('a card slip that fits: „bitte die Rechnung fotografieren“; one of another amount: that', () => {
    const slip = { card_slip_only: true, vat_lines: [] }
    assert.deepEqual(shown(40, reading(slip)), { ticked: false, status: 'needs_review', note: CARD_SLIP_NOTE })
    assert.equal(CARD_SLIP_NOTE, '⚠ Nur Kartenbeleg — bitte die Rechnung fotografieren')
    // it prints what was charged: nothing above it is a tip
    assert.equal(shown(44, reading({ ...slip, is_restaurant: true })).note, handAmountNote(40, 44))
    // its total not readable
    assert.equal(shown(40, reading({ ...slip, amount: null })).note, CARD_SLIP_NOTE)
  })
  test('one rate that is not the rule’s: said; none for a rule at 0 %, which reclaims nothing', () => {
    assert.deepEqual(shown(40, reading({ vat_lines: [only(10)] })), { ticked: false, status: 'needs_review', note: rateNote(10, 20) })
    assert.equal(rateNote(4.9, 20), '⚠ Beleg zeigt 4,9 %, die Regel bucht 20 %')
    assert.equal(shown(40, reading({ vat_lines: [only(0)] })).note, rateNote(0, 20))
    assert.equal(shown(40, reading({ vat_lines: [only(10)] }), 0).note, null)
  })
  test('a photo not read (not yet, too large, no format Mado reads): „Prüfen“; an unread PDF as before', () => {
    const unread = { ticked: false, status: 'needs_review', note: PHOTO_UNREAD_NOTE }
    assert.deepEqual(page(bankLine(40, null)), unread)
    for (const why of ['image_too_large', 'not_pdf'] as const) assert.deepEqual(page(bankLine(40, handOf(null, { unread: why }))), unread, why)
    // from before Mado read photos
    assert.deepEqual(page(bankLine(40, handOf(null, { unread: 'not_pdf', photo: undefined }))), unread)
    assert.equal(PHOTO_UNREAD_NOTE, '⚠ Foto nicht gelesen — Steuersätze und Trinkgeld selbst prüfen')
    // its read failed: the note that says how to read it again, that one only
    assert.deepEqual(page(bankLine(40, handOf(null, { unread: 'failed' }))), { ...unread, note: HAND_UNREAD_NOTE })
    const pdf = `${LINE_ID}/hand-0000aaaa-Beleg.pdf`
    assert.deepEqual(page(bankLine(40, null, { receipt_path: pdf, receipt_name: 'Beleg.pdf' })), { ticked: true, status: 'ready', note: null })
  })
})

describe('a tip only the debit shows (possibleTip)', () => {
  test('up to 25 % above a restaurant’s bill: no amount note, but not ticked; above that another amount', () => {
    const bill = reading({ is_restaurant: true })
    assert.deepEqual(shown(50, bill), { ticked: false, status: 'needs_review', note: null })
    assert.deepEqual(shown(50.01, bill), { ticked: false, status: 'needs_review', note: handAmountNote(40, 50.01) })
  })
  test('none in a shop, below the bill, or with a tip or a paid total read: that must be the debit', () => {
    const { photo } = lunch()
    assert.equal(possibleTip(photo, 44), true)
    assert.equal(possibleTip(photo, 40.02), false)
    assert.equal(possibleTip({ ...photo, bill: null }, 44), false)
    assert.equal(shown(44, reading()).note, handAmountNote(40, 44))
    assert.equal(shown(38, lunch()).note, handAmountNote(40, 38))
    assert.equal(shown(45, lunch({ tip: 4 })).note, handAmountNote(44, 45))
    assert.equal(shown(45, lunch({ paid_total: 44 })).note, handAmountNote(44, 45))
    assert.equal(shown(40, lunch({ tip: 4 })).note, handAmountNote(44, 40))
  })
  test('photoAsks: a bill other than the debit asks, whatever is between; 2 cents are none', () => {
    const { photo } = reading()
    assert.deepEqual([40, 40.02, 40.03, 39.97, 44].map(debit => photoAsks(photo, debit)), [false, false, true, true, true])
    // a card slip and a tip each by itself: also where the bill is the debit, or was not read
    assert.deepEqual([{ card_slip_only: true }, { tip: 4 }, { tip: 4, bill: null }, { bill: null }].map(o => photoAsks({ ...photo, ...o }, 40)), [true, true, true, false])
  })
})

test('handReadNote compares what was charged, or the total the owner confirmed (Job 2, PR 2)', () => {
  const hand = handOf(lunch({ tip: 4 }))
  const tx = { date: '2026-12-03', amount: 45, counterparty: 'Testwirt', reference: '', raw: {} } as unknown as Parameters<typeof handReadNote>[1]
  assert.equal(chargedAmount(hand), 44)
  assert.equal(handReadNote(hand, tx), handAmountNote(44, 45))
  assert.equal(handReadNote(hand, tx, 45), null)
  // confirmed: nothing above it is taken for a tip
  assert.equal(handReadNote(handOf(lunch()), tx), null)
  assert.equal(handReadNote(handOf(lunch()), tx, 40), handAmountNote(40, 45))
})

describe('what Claude and the guards read of a photo', () => {
  test('four facts of its own; of a PDF none, not even „none“', () => {
    const r = lunch({ car_cost: 'rental', country: 'de' })
    assert.deepEqual(lineReceiptOf(bankLine(40, handOf(r))).facts, {
      state: 'read', vatin: 'ATU12345675', country: 'DE', isRestaurant: true, carCost: 'rental',
      vatLines: [{ label: 'Speisen', vat_percent: 10, amount_gross: 27.5 }, { label: 'Getränke', vat_percent: 20, amount_gross: 12.5 }],
    })
    assert.deepEqual(lineReceiptOf(bankLine(40, handOf(r, { photo: undefined }))).facts, { state: 'read', vatin: 'ATU12345675' })
    assert.deepEqual(lineReceiptOf(bankLine(40, handOf(null, { unread: 'not_pdf' }))).facts, { state: 'unread', vatin: null })
  })
  test('an answer from before the read is outdated by it', () => {
    const before = bankLine(40, null)
    const answered = (line: BankLine): BankLine => ({
      ...line, ai_answer: { kind: 'expense', model: 'claude-test', at: NOW, inputs: aiInputsHash(lineAiInputs(before, 'expense', 2026)), answer: {}, error: null },
    })
    const outdated = (line: BankLine) => lineRow(answered(line), [], LISTS, { hints: [] }).ai?.outdated
    assert.deepEqual([outdated(before), outdated(bankLine(40, handOf(lunch())))], [false, true])
  })
})
