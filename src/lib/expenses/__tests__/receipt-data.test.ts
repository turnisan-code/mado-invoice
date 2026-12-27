import './owner'
// Job 2: a card receipt prepared on the phone (lib/expenses/receipt-data.ts): what the owner may send,
// what keeps „Passt“ grey, the title, and the line it fills in — ticked only when the debit is to the
// cent what they confirmed and nothing speaks against it, booked in lines that make up the debit.
// Made-up receipts, names, accounts and IBANs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  entryProblems, linkTipPaid, noDebitYet, parseReceiptEntry, photoState, receiptFigures, receiptTitle, withReceiptData, type InboxPhoto,
} from '../receipt-data'
import { buildExpenseBookingPayload, payloadContext } from '../booking-payload'
import { blockingProblems, validatePayload } from '../booking-validation'
import { payDay } from '../booking-dates'
import { transactionOfCells } from '../csv-parser'
import { CARD_SLIP_NOTE, HAND_CREDIT_NOTE, HAND_UNREAD_NOTE, handNotInvoiceNote, PHOTO_UNREAD_NOTE } from '../hand-receipt'
import type { BookamatAccounts, MatchedTransaction, Vendor } from '../types'
import type { BankLineHandRead, BankLineReview, PhotoRead, ReceiptEntry } from '@/types'

const OWN = 'AT611904300234573201'
const SHA = 'a'.repeat(64)
const TAXES = [
  { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '13.00', '10.00'] },
  { id: 22, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00'] },
  { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
]
type Account = BookamatAccounts['cost_accounts'][number]
const MEAL: Account = { id: 11, name: 'Besprechungskosten', purchasetaxaccounts: TAXES }
const OFFICE: Account = { id: 14, name: 'Büromaterial', purchasetaxaccounts: TAXES }
const PRIVATE: Account = { id: 16, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [TAXES[2]], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' }
const TRAVEL: Account = { id: 17, name: 'Reisekosten (Fahrtkosten)', purchasetaxaccounts: TAXES }
const lists = (o: Partial<BookamatAccounts> = {}): BookamatAccounts => ({
  year: 2026, cost_accounts: [MEAL, OFFICE, PRIVATE, TRAVEL], revenue_accounts: [], purchasetax_accounts: TAXES,
  bank_accounts: [{ id: 41, name: 'Geschäftskonto', iban: OWN }], ...o,
})

// easybank's card line: the stamp's day, and the day it is posted
const card = (amount: number, stamp = '03.12. 20:15', posted = '04.12.2026', at = 'POS 2900 D002') => transactionOfCells([
  OWN, `Bezahlung Karte MC/000000700|${at} ${stamp}|MUSTERWIRT\\\\WIEN\\1020`, posted, posted, `-${amount.toFixed(2).replace('.', ',')}`, 'EUR',
])!
const row = (tx = card(44), o: Partial<MatchedTransaction> = {}): MatchedTransaction => ({
  transaction: tx, vendor: null, confidence: 0, gmail_message_id: null, gmail_subject: null, gmail_date: null, pdf_attachment_name: null, pdf_base64: null,
  extracted_invoice_date: null, extracted_invoice_number: null, extracted_amount: null, title: 'MUSTERWIRT', status: 'unknown_vendor', receipt_checks: [], ...o,
})
const vendor = (o: Partial<Vendor> = {}): Vendor => ({
  id: 'r1', name: 'Regel', match_strings: ['MUSTERWIRT'], email_sender: '', cost_account_id: 14, purchasetax_account_id: 21, bank_account_id: 0, tax_percent: 20,
  deductibility_tax_percent: 100, deductibility_amount_percent: 100, country: '', vatin: '', title_template: 'Regel {month_short}', category: '', active: true,
  amount_min: null, amount_max: null, invoice_address_match: '', email_body_keywords: [], notes_template: '', skip_invoice_search: false, ...o,
})

const FOOD = { percent: 10, gross: 27.5, label: 'Speisen' }
const DRINKS = { percent: 20, gross: 12.5, label: 'Getränke' }
const photo = (o: Partial<PhotoRead> = {}): PhotoRead => ({
  merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: 4, paid_total: 44, cash_given: null, change: null, payment_words: 'Visa',
  card_slip_only: false, vat_lines: [FOOD, DRINKS].map(r => ({ label: r.label, vat_percent: r.percent, amount_gross: r.gross })), vat_unread: false, ...o,
})
const READ: NonNullable<BankLineHandRead['read']> = {
  amount: 44, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-03', vatin: null, document_type: 'receipt',
}
const BODY = {
  confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-12-03', currency: 'EUR', bill: 40, tip: 4, paid: 44, rates: [FOOD, DRINKS],
  with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false,
}
const entry = (o: Partial<ReceiptEntry> = {}): ReceiptEntry => ({ at: '2026-12-03T21:00:00Z', ...BODY, ...o })
// A shop's receipt: one rate, no tip
const shop = (o: Partial<ReceiptEntry> = {}) => entry({
  merchant: 'Musterpapier', bill: 18.9, tip: null, paid: null, rates: [{ percent: 20, gross: 18.9, label: '' }], with: '', account: 'Büromaterial', ba_amount: 100, ...o,
})
const SHOP_PHOTO = photo({ merchant: 'Musterpapier', is_restaurant: false, bill: 18.9, tip: null, paid_total: null, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 18.9 }] })
const hand = (e: ReceiptEntry | null, o: Partial<BankLineHandRead> = {}): BankLineHandRead => ({
  path: 'l1/hand-0000aaaa-foto-karte.jpg', sha256: SHA, at: '2026-12-05T08:00:00Z', via: 'drop', pages: null, text: null, read: READ, unread: null, photo: photo(),
  data: { v: 1, sha256: SHA, not_lines: [], entry: e }, ...o,
})

// The line as it would be booked: its lines, what holds it, what stops it
function line(a: { debit?: MatchedTransaction; entry?: ReceiptEntry | null; stored?: BankLineReview; hand?: Partial<BankLineHandRead>; lists?: BookamatAccounts | null }) {
  const debit = a.debit ?? row()
  const l = a.lists === undefined ? lists() : a.lists
  const { review, prepared } = withReceiptData(a.stored ?? {}, hand(a.entry === undefined ? entry() : a.entry, a.hand), debit, l)
  const ov = review.override ?? {}
  const payload = buildExpenseBookingPayload({ ...debit, override: ov, booking_lines: review.lines?.length ? review.lines : undefined }, ov, { ...payloadContext(l), csvBankId: 41 })
  const year = Number(payload.date.slice(0, 4))
  const problems = blockingProblems(validatePayload(payload, 'expense', l, { expectedTotal: debit.transaction.amount, year, pay: payDay(debit.transaction) })).map(p => p.message)
  return {
    review, prepared, payload, problems, ready: prepared?.ready ?? null,
    why: prepared?.holds.map(h => h.why) ?? null, holds: prepared?.holds.map(h => h.text) ?? null,
    booked: payload.amounts.map(x => `${x.amount} ${Number(x.tax_percent)}% ${x.costaccount}/${x.purchasetaxaccount ?? '-'}`),
  }
}
const MEAL_LINES = ['27.50 10% 11/21', '12.50 20% 11/21', '4.00 0% 11/23']

describe('what the owner sends', () => {
  test('a full entry comes back as sent; a field missing, unknown or out of its form is refused', () => {
    assert.deepEqual(parseReceiptEntry(BODY), BODY)
    assert.deepEqual(parseReceiptEntry({ ...BODY, merchant: null, date: null, currency: null, bill: null, tip: null, paid: null, rates: null })?.rates, null)
    // Taken as typed: the phone finds its own entry again in an answer
    assert.equal(parseReceiptEntry({ ...BODY, with: ' Anna  Muster ' })?.with, ' Anna  Muster ')
    // A discount read as a rate below 0 is no rate to book, but the entry isn't lost for it
    assert.equal(parseReceiptEntry({ ...BODY, rates: [{ percent: 20, gross: -2, label: 'Rabatt' }] })?.rates?.[0].gross, -2)
    const without = Object.fromEntries(Object.entries(BODY).filter(([k]) => k !== 'with'))
    const bad: Record<string, unknown>[] = [
      { ...BODY, at: '2026-12-03T21:00:00Z' }, { ...BODY, paid_by: 'Karte' }, without,
      { ...BODY, bill: -1 }, { ...BODY, bill: 40.005 }, { ...BODY, paid: 1_000_000.01 }, { ...BODY, tip: '4' }, { ...BODY, bill: NaN },
      { ...BODY, date: '2026-02-30' }, { ...BODY, date: '3.12.2026' }, { ...BODY, title: 'x'.repeat(51) }, { ...BODY, with: 'x'.repeat(121) },
      { ...BODY, merchant: 'x'.repeat(121) }, { ...BODY, account: 'x'.repeat(121) }, { ...BODY, ba_amount: 101 }, { ...BODY, ba_tax: -1 }, { ...BODY, confirmed: 1 },
      { ...BODY, rates: Array(7).fill(FOOD) }, { ...BODY, rates: [{ ...FOOD, label: 'x'.repeat(101) }] }, { ...BODY, rates: [{ ...FOOD, net: 25 }] }, { ...BODY, rates: [null] },
    ]
    for (const v of bad) assert.equal(parseReceiptEntry(v), null, JSON.stringify(v).slice(0, 300))
    for (const v of [null, undefined, 'x', [BODY], 7]) assert.equal(parseReceiptEntry(v), null)
  })

  test('„Passt“: date, total and rates are there and add up; unseen amounts only where entered; another currency needs its date only', () => {
    const says = (o: Partial<typeof BODY> | object) => entryProblems({ ...BODY, ...o })
    assert.deepEqual(says({}), [])
    assert.deepEqual(says({ bill: 40.02, paid: 44.02 }), [])
    assert.deepEqual(says({ date: null }), ['date'])
    assert.deepEqual(says({ bill: null, tip: null, paid: null }), ['total'])
    assert.deepEqual(says({ bill: 0, tip: null, paid: null }), ['total', 'sum'])
    assert.deepEqual(says({ bill: null }), [])
    assert.deepEqual(says({ rates: null }), ['rate'])
    assert.deepEqual(says({ rates: [] }), ['rate'])
    assert.deepEqual(says({ rates: [{ ...FOOD, percent: 19 }, DRINKS] }), ['rate'])
    assert.deepEqual(says({ rates: [{ percent: 0, gross: 40, label: '' }] }), [])
    assert.deepEqual(says({ rates: [FOOD] }), ['sum'])
    assert.deepEqual(says({ rates: [{ percent: 20, gross: 42, label: '' }, { percent: 10, gross: -2, label: '' }] }), ['rate'])
    assert.deepEqual(says({ paid: 45 }), ['sum'])
    // Each within 2 cents of the bill, but 4 cents apart: the debit's lines would not add up
    assert.deepEqual(says({ bill: 40, paid: 44.02, rates: [{ ...FOOD, gross: 27.48 }, DRINKS] }), ['sum'])
    // Before the reading: the name alone, and nothing is missing — but what was typed is checked
    const nothing = { amounts_seen: false, date: null, currency: null, bill: null, tip: null, paid: null, rates: null }
    assert.deepEqual(says(nothing), [])
    assert.deepEqual(says({ ...nothing, rates: [{ ...FOOD, percent: 19 }] }), ['rate'])
    assert.deepEqual(says({ ...nothing, bill: 40, tip: 4, paid: 50 }), ['sum'])
    assert.deepEqual(says({ currency: 'USD', bill: null, tip: null, paid: null, rates: null }), [])
    assert.deepEqual(says({ currency: 'USD', date: null, rates: null }), ['date'])
    // A rental car is booked at 0 %
    assert.deepEqual(says({ rental: true, rates: null }), [])
    assert.deepEqual(says({ rental: true, rates: null, bill: null, tip: null, paid: null }), ['total'])
  })

  test('„Trinkgeld“ and „Bezahlt“ hang together', () => {
    assert.deepEqual(linkTipPaid(40, 'tip', 4), { tip: 4, paid: 44 })
    assert.deepEqual(linkTipPaid(39.9, 'tip', 0.2), { tip: 0.2, paid: 40.1 })
    assert.deepEqual(linkTipPaid(40.1, 'paid', 44.3), { tip: 4.2, paid: 44.3 })
    assert.deepEqual(linkTipPaid(40, 'paid', 40), { tip: 0, paid: 40 })
    assert.deepEqual(linkTipPaid(40, 'paid', 39), { tip: null, paid: 39 })
    assert.deepEqual([linkTipPaid(40, 'tip', null), linkTipPaid(40, 'paid', null)], [{ tip: null, paid: null }, { tip: null, paid: null }])
  })

  test('the figures: seen amounts stand alone; before that the reading fills in, but not a total read beside another bill or tip', () => {
    const p = photo()
    assert.deepEqual(receiptFigures(null, p), { bill: 40, tip: 4, paid: 44, charged: 44 })
    assert.deepEqual(receiptFigures(entry({ bill: 40, tip: null, paid: null }), p), { bill: 40, tip: null, paid: null, charged: 40 })
    const early = (o: Partial<ReceiptEntry>) => receiptFigures(entry({ amounts_seen: false, bill: null, tip: null, paid: null, ...o }), p)
    assert.deepEqual(early({}), { bill: 40, tip: 4, paid: 44, charged: 44 })
    assert.deepEqual(early({ tip: 5 }), { bill: 40, tip: 5, paid: null, charged: 45 })
    assert.deepEqual(early({ bill: 50 }), { bill: 50, tip: 4, paid: null, charged: 54 })
    assert.deepEqual(early({ bill: 40, tip: 4 }), { bill: 40, tip: 4, paid: 44, charged: 44 })
    assert.deepEqual(early({ paid: 46 }), { bill: 40, tip: 4, paid: 46, charged: 46 })
    assert.equal(receiptFigures(null, null).charged, null)
  })
})

describe('the title', () => {
  const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember']
  const title = (o: Partial<Parameters<typeof receiptTitle>[0]>) => receiptTitle({ meal: true, merchant: 'Musterwirt', with: 'Anna Muster', date: '2026-12-03', ...o })
  test('a meal\'s with its guest, a shop\'s with its name, both by the receipt\'s month', () => {
    assert.deepEqual(title({}), { title: 'Besprechungskosten - Anna Muster – Dezember 2026', shortened: false })
    assert.equal(title({ with: '' }).title, 'Besprechungskosten – Dezember 2026')
    assert.deepEqual(title({ meal: false, merchant: 'Musterpapier' }), { title: 'Musterpapier – Dezember 2026', shortened: false })
    assert.equal(title({ meal: false, merchant: ' ' }).title, '')
    assert.equal(title({ date: '' }).title, '')
  })
  test('at most 50 characters in every month, the month whole: first names as initials, then the name is cut', () => {
    MONTHS.forEach((month, i) => {
      for (const [who, meal] of [['Alexandra Beispielhofer-Mustermann', true], ['Muster & Beispiel Bürobedarf Handelsgesellschaft mbH', false]] as const) {
        const t = title({ meal, with: who, merchant: who, date: `2026-${String(i + 1).padStart(2, '0')}-03` })
        assert.ok(t.shortened && t.title.length <= 50 && t.title.endsWith(` – ${month} 2026`), t.title)
      }
    })
    assert.equal(title({ with: 'Alexandra Muster', date: '2026-09-03' }).title, 'Besprechungskosten - A. Muster – September 2026')
    assert.equal(title({ with: 'Anna Muster, Ben Test' }).title, 'Besprechungskosten - A. Muster, B. – Dezember 2026')
    // Never half a character
    assert.doesNotMatch(title({ with: `${'x'.repeat(12)}😀Muster` }).title, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })
})

describe('where a photo stands', () => {
  const item = (o: Partial<InboxPhoto> = {}): InboxPhoto => ({
    path: 'inbox/0123456789abcdef-foto-karte.jpg', name: 'foto-karte.jpg', added: '2026-12-03T20:30:00Z', sha256: SHA, read: READ, photo: photo(), unread: null, data: null, chips: [], ...o,
  })
  const data = (o: Partial<ReceiptEntry>, sha256 = SHA) => ({ v: 1 as const, sha256, not_lines: [], entry: entry(o) })
  const unread = { read: null, photo: null, unread: 'failed' as const }
  test('each state, the first that applies', () => {
    assert.deepEqual([photoState(null, 'uploading'), photoState(null), photoState(item({ data: data({}) }), 'uploading')], ['uploading', 'uploading', 'uploading'])
    assert.equal(photoState(item({ data: data({}), line: { id: 'l1', label: 'Musterwirt' } })), 'attached')
    assert.equal(photoState(item({ data: data({}) })), 'ready')
    assert.equal(photoState(item({ ...unread, data: data({}) })), 'ready')
    assert.equal(photoState(item({ read: null, photo: null }), 'reading'), 'reading')
    assert.equal(photoState(item({ read: null, photo: null })), 'unread')
    assert.equal(photoState(item(unread)), 'unread')
    assert.equal(photoState(item({ data: data({}), load_failed: true })), 'unread')
    // „Passt“ with a name only, before the reading: kept, its amounts to be checked
    assert.equal(photoState(item({ data: data({ amounts_seen: false, bill: null, tip: null, paid: null, rates: null }) })), 'check')
    assert.deepEqual([photoState(item()), photoState(item({ data: data({ confirmed: false }) }))], ['missing', 'missing'])
    // Another file's entry is none of this photo's
    assert.equal(photoState(item({ data: data({}, 'b'.repeat(64)) })), 'missing')
  })
  test('no debit yet: 8 days after the receipt on the newest statement', () => {
    assert.deepEqual([noDebitYet('2026-12-03', '2026-12-11'), noDebitYet('2026-12-03', '2026-12-10'), noDebitYet('2026-12-28', '2027-01-05')], [true, false, true])
    assert.deepEqual([noDebitYet(null, '2026-12-11'), noDebitYet('2026-12-03', null)], [false, false])
  })
})

describe('the line filled in from the phone', () => {
  test('a restaurant, exactly what was confirmed: three lines, title, accounts, date; ticked', () => {
    const l = line({})
    assert.deepEqual([l.ready, l.holds, l.problems], [true, [], []])
    assert.deepEqual(l.booked, MEAL_LINES)
    assert.deepEqual([l.payload.title, l.payload.date_invoice, l.payload.country], ['Besprechungskosten - Anna Muster – Dezember 2026', '2026-12-03', 'AT'])
    assert.deepEqual(l.payload.amounts.map(a => [a.deductibility_amount_percent, a.deductibility_tax_percent]), Array(3).fill(['50.00', '100.00']))
    assert.deepEqual([l.prepared?.merchant, l.prepared?.with, l.prepared?.accountFound, l.prepared?.offer, l.prepared?.at], ['Musterwirt', 'Anna Muster', true, null, '2026-12-03T21:00:00Z'])
    // The statement's own line keeps its text: the name is in the title
    assert.equal(l.review.override?.description, undefined)
  })

  test('the debit against what was confirmed, bill by bill', () => {
    const debits: [number, string[], string[], boolean][] = [
      // debit, booked, holds, an offer with the bank's tip
      [44, MEAL_LINES, [], false],
      [44.01, ['27.51 10% 11/21', '12.50 20% 11/21', '4.00 0% 11/23'], ['Am Handy 44,00 €, abgebucht 44,01 €'], false],
      [43.98, ['27.48 10% 11/21', '12.50 20% 11/21', '4.00 0% 11/23'], ['Am Handy 44,00 €, abgebucht 43,98 €'], false],
      [45, ['45.00 0% 11/23'], ['Trinkgeld am Handy 4,00 €, laut Abbuchung 5,00 €'], true],
      [50, ['50.00 0% 11/23'], ['Trinkgeld am Handy 4,00 €, laut Abbuchung 10,00 €'], true],
      [40, ['27.50 10% 11/21', '12.50 20% 11/21'], ['Trinkgeld am Handy 4,00 €, laut Abbuchung 0,00 €'], false],
      [50.01, ['50.01 0% 11/23'], ['Am Handy 44,00 €, abgebucht 50,01 €'], false],
      [39, ['39.00 0% 11/23'], ['Am Handy 44,00 €, abgebucht 39,00 €'], false],
    ]
    for (const [debit, booked, holds, offer] of debits) {
      const l = line({ debit: row(card(debit)) })
      assert.deepEqual([l.booked, l.holds, !!l.prepared?.offer, l.ready], [booked, holds, offer, !holds.length], String(debit))
      assert.deepEqual(l.problems, [], String(debit))
    }
    assert.deepEqual(line({ debit: row(card(45)) }).prepared?.offer, {
      bill: 40, tip: null, paid: null, restaurant: true, lines: [FOOD, DRINKS].map(r => ({ label: r.label, vat_percent: r.percent, amount_gross: r.gross })),
    })
  })

  test('no tip entered: the bill exactly is ticked, a tip only the bank knows is offered', () => {
    const e = entry({ tip: null, paid: null })
    assert.deepEqual([line({ debit: row(card(40)), entry: e }).booked, line({ debit: row(card(40)), entry: e }).ready], [MEAL_LINES.slice(0, 2), true])
    const more = line({ debit: row(card(45)), entry: e })
    assert.deepEqual([more.why, more.holds, !!more.prepared?.offer], [['tip'], ['Trinkgeld am Handy 0,00 €, laut Abbuchung 5,00 €'], true])
    // Figures that don't add up are never ticked, even at the exact debit
    const off = line({ entry: entry({ tip: null, paid: 44 }) })
    assert.deepEqual([off.booked, off.holds], [MEAL_LINES, ['Beträge am Handy passen nicht zusammen — bitte prüfen']])
  })

  test('a shop: one line at its rate; another amount: one line at 0 %, never a tip', () => {
    const at = (debit: number) => line({ debit: row(card(debit)), entry: shop(), hand: { photo: SHOP_PHOTO, read: { ...READ, amount: 18.9 } } })
    assert.deepEqual([at(18.9).booked, at(18.9).ready, at(18.9).payload.title], [['18.90 20% 14/21'], true, 'Musterpapier – Dezember 2026'])
    assert.deepEqual([at(19.9).booked, at(19.9).why, at(19.9).prepared?.offer], [['19.90 0% 14/23'], ['amount'], null])
  })

  test('no rate, or rates that are not the bill: 0 %, never the row\'s own 20 %', () => {
    const none = line({ entry: entry({ rates: null }) })
    assert.deepEqual([none.booked, none.holds], [['44.00 0% 11/23'], ['Kein Steuersatz am Handy — gebucht mit 0 %']])
    const off = line({ entry: entry({ rates: [FOOD] }) })
    assert.deepEqual([off.booked, off.holds], [['44.00 0% 11/23'], ['Steuersätze ergeben nicht den Betrag — gebucht mit 0 %']])
    const noTotal = line({ entry: entry({ bill: null, tip: null, paid: null }) })
    assert.deepEqual([noTotal.booked, noTotal.why], [['44.00 0% 11/23'], ['amount']])
  })

  test('„Passt“ before the reading: filled in from it, not ticked', () => {
    const l = line({ entry: entry({ amounts_seen: false, merchant: null, date: null, currency: null, bill: null, tip: null, paid: null, rates: null }) })
    assert.deepEqual([l.booked, l.holds, l.payload.title], [MEAL_LINES, ['Beträge am Handy nicht bestätigt'], 'Besprechungskosten - Anna Muster – Dezember 2026'])
  })

  test('a bill from abroad: the bank\'s euros at 0 %, not ticked — by currency, stamp, SPESEN, country, UID or rate', () => {
    const FOREIGN = 'Ausländischer Beleg — Konten und Satz prüfen'
    const abroad = (o: Parameters<typeof line>[0], amount = '44.00') => {
      const l = line(o)
      assert.deepEqual([l.booked, l.holds, l.prepared?.offer], [[`${amount} 0% 11/23`], [FOREIGN], null])
    }
    abroad({ entry: entry({ currency: 'USD', bill: null, tip: null, paid: null, rates: null }) })
    abroad({ debit: row(card(44, '03.12. 20:15', '04.12.2026', 'POS 44,00 GBP K002')) })
    abroad({ debit: row(transactionOfCells([OWN, 'Bezahlung Karte MC/000000700|POS 2900 D002 03.12. 20:15|MUSTERWIRT\\\\WIEN\\1020|SPESEN: 1,00', '04.12.2026', '04.12.2026', '-45,00', 'EUR'])!) }, '45.00')
    abroad({ hand: { photo: photo({ country: 'IT' }) } })
    abroad({ hand: { photo: photo({ country: null }), read: { ...READ, vatin: 'DE123456789' } } })
    const german = (o: Partial<PhotoRead> = {}) => photo({ country: null, vat_lines: [{ label: 'Speisen', vat_percent: 19, amount_gross: 40 }], ...o })
    abroad({ entry: entry({ rates: [{ percent: 0, gross: 40, label: '' }] }), hand: { photo: german() } })
    abroad({ entry: entry({ rates: [{ percent: 19, gross: 40, label: '' }] }), hand: { photo: photo({ country: null }) } })
    const unseen = line({ entry: entry({ amounts_seen: false, rates: null }), hand: { photo: german() } })
    assert.deepEqual([unseen.booked, unseen.why], [['44.00 0% 11/23'], ['unseen', 'foreign']])
    // Nothing on the photo names a country, but the card stamp does (Ireland)
    abroad({ debit: row(card(44, '03.12. 20:15', '04.12.2026', 'E-COMM 44,00 372 D002')), hand: { photo: photo({ country: null }) } })
    // 19 % misread, corrected to Austria's; the stamp's country on a bill from Austria; Austria's own code
    assert.equal(line({ hand: { photo: german() } }).ready, true)
    assert.equal(line({ debit: row(card(44, '03.12. 20:15', '04.12.2026', 'E-COMM 44,00 372 D002')) }).ready, true)
    assert.equal(line({ debit: row(card(44, '03.12. 20:15', '04.12.2026', 'POS 44,00 040 K002')), hand: { photo: photo({ country: null }) } }).ready, true)
  })

  test('the country and UID of the row count too: a rule from abroad, the owner\'s own field', () => {
    const e = shop({ bill: 24, rates: [{ percent: 20, gross: 24, label: '' }] })
    const at = { photo: { ...SHOP_PHOTO, country: null }, read: { ...READ, amount: 24 } }
    const french = row(card(24), { vendor: vendor({ country: 'FR', purchasetax_account_id: 23, tax_percent: 0 }) })
    const byRule = line({ debit: french, entry: e, hand: at })
    assert.deepEqual([byRule.booked, byRule.why], [['24.00 0% 14/23'], ['foreign']])
    const own = line({ debit: row(card(24)), entry: e, hand: at, stored: { override: { country: 'FR' } } })
    assert.deepEqual([own.booked, own.why], [['24.00 0% 14/23'], ['foreign', 'edited']])
    assert.equal(line({ debit: row(card(24)), entry: e, hand: at }).ready, true)
    // The bill is Austrian, the rule is not: booked with the rule's country, so the owner looks
    const mixed = line({ debit: french, entry: e, hand: { ...at, photo: SHOP_PHOTO } })
    assert.deepEqual([mixed.booked, mixed.holds], [['24.00 20% 14/21'], ['Die Buchungsregel nennt ein anderes Land (FR) als der Beleg — bitte prüfen']])
  })

  test('a private Steuerkonto and a rental car: one line at 0 % whatever the photo shows; ticked only at the exact debit', () => {
    const priv = { account: 'Privatentnahmen (allgemein)', with: '', ba_amount: 0, ba_tax: 0 }
    for (const [e, id, checks] of [[entry(priv), 16, ['amount']], [entry({ account: 'Reisekosten (Fahrtkosten)', with: '', ba_amount: 100, rental: true }), 17, ['amount']]] as const) {
      const exact = line({ entry: e })
      assert.deepEqual([exact.booked, exact.ready, exact.problems], [[`44.00 0% ${id}/23`], true, []])
      const other = line({ entry: e, debit: row(card(45)) })
      assert.deepEqual([other.booked, other.why, other.prepared?.offer], [[`45.00 0% ${id}/23`], checks, null])
      assert.deepEqual(line({ entry: { ...e, bill: null, tip: null, paid: null } }).why, ['amount'])
    }
    assert.equal(line({ entry: entry({ account: 'Reisekosten (Fahrtkosten)', with: '', rental: true, rates: [{ percent: 20, gross: 40, label: '' }] }) }).ready, true)
  })
})

describe('what else keeps the line from being ticked', () => {
  test('the days: the card\'s on the receipt\'s day, or the next before six; without a stamp, posted within 7 days', () => {
    const why = (tx: ReturnType<typeof card>, date = '2026-12-03') => line({ debit: row(tx), entry: entry({ date }) }).why
    const DAYS = 'Belegdatum und Kartenzahlung passen nicht zusammen'
    assert.deepEqual([why(card(44)), why(card(44, '04.12. 00:10'))], [[], []])
    // The next day's lunch at the same price, chosen for it
    assert.deepEqual([why(card(44, '04.12. 06:00')), why(card(44, '04.12. 13:05'))], [['card_day'], ['card_day']])
    assert.deepEqual([why(card(44, '05.12. 12:00', '07.12.2026')), why(card(44, '02.12. 12:00'))], [['card_day'], ['card_day']])
    assert.deepEqual(line({ debit: row(card(44, '05.12. 12:00', '07.12.2026')) }).holds, [DAYS])
    // Posted four days after the card's day: the stamp counts, not the bank's date
    assert.deepEqual(why(card(44, '03.12. 20:15', '07.12.2026')), [])
    const plain = (posted: string) => transactionOfCells([OWN, 'Bezahlung Karte MC/000000700|MUSTERWIRT WIEN', posted, posted, '-44,00', 'EUR'])!
    assert.deepEqual([why(plain('03.12.2026')), why(plain('10.12.2026')), why(plain('11.12.2026')), why(plain('02.12.2026'))], [[], [], ['card_day'], ['card_day']])
    assert.deepEqual(line({ entry: entry({ date: null }) }).holds, ['Kein Belegdatum am Handy'])
  })

  test('the year: a card payment of 30.12. posted in January is booked in December; another year is said', () => {
    const turn = line({ debit: row(card(44, '30.12. 20:15', '04.01.2027')), entry: entry({ date: '2026-12-30' }) })
    assert.deepEqual([turn.ready, turn.payload.date, turn.payload.title], [true, '2026-12-30', 'Besprechungskosten - Anna Muster – Dezember 2026'])
    const next = line({ debit: row(card(44, '01.01. 00:20', '04.01.2027')), entry: entry({ date: '2026-12-31' }), lists: lists({ year: 2027 }) })
    assert.deepEqual([next.payload.date, next.holds], ['2027-01-04', ['Beleg von 2026, gebucht wird 2027']])
  })

  test('the accounts: each exactly once, by its exact title, in the year\'s lists', () => {
    const of = (cost_accounts: Account[], e = entry()) => line({ entry: e, lists: lists({ cost_accounts }) })
    const missing = of([OFFICE])
    assert.deepEqual([missing.holds, missing.prepared?.accountFound, missing.payload.amounts[0].costaccount], [['Steuerkonto „Besprechungskosten“ gibt es in Bookamat 2026 nicht — bitte wählen'], false, 0])
    // A similar title is another account
    assert.deepEqual(of([{ ...MEAL, name: 'Besprechungsraum Miete' }]).payload.amounts[0].costaccount, 0)
    const twice = of([MEAL, { ...MEAL, id: 99 }])
    assert.deepEqual([twice.holds, twice.payload.amounts[0].costaccount], [['Steuerkonto „Besprechungskosten“ gibt es in Bookamat 2026 zweimal — bitte wählen'], 0])
    assert.deepEqual(line({ entry: entry({ account: '', with: '' }) }).holds, ['Steuerkonto wählen'])
    // None named on the phone, but the row fills one in: to look at, not to choose
    const none = shop({ account: '' })
    const at = (o: Partial<MatchedTransaction>) => line({ debit: row(card(18.9), o), entry: none, hand: { photo: SHOP_PHOTO, read: { ...READ, amount: 18.9 } } })
    const byRule = at({ vendor: vendor() })
    assert.deepEqual([byRule.booked, byRule.holds], [['18.90 20% 14/21'], ['Steuerkonto von der Buchungsregel — bitte prüfen']])
    assert.deepEqual(at({ ai_suggested: { cost_account_id: 14 } as MatchedTransaction['ai_suggested'] }).holds, ['Steuerkonto von Claude — bitte prüfen'])
    assert.deepEqual(at({}).holds, ['Steuerkonto wählen'])
    assert.deepEqual(line({ lists: null }).why, ['account'])
    // The tax accounts: only those the Steuerkonto allows
    const noTaxed = of([{ ...MEAL, purchasetaxaccounts: [TAXES[2]] }])
    assert.deepEqual(noTaxed.holds, ['Vorsteuerkonto „Vorsteuer Inland“ gibt es beim Steuerkonto in Bookamat 2026 nicht — bitte wählen'])
    const similar = [{ ...TAXES[0], name: 'Vorsteuer Inland alt' }, TAXES[2]]
    assert.deepEqual(line({ lists: lists({ cost_accounts: [{ ...MEAL, purchasetaxaccounts: similar }], purchasetax_accounts: similar }) }).why, ['account'])
    const double = [...TAXES, { ...TAXES[2], id: 29 }]
    assert.deepEqual(line({ lists: lists({ cost_accounts: [{ ...MEAL, purchasetaxaccounts: double }], purchasetax_accounts: double }) }).holds,
      ['Vorsteuerkonto „Keine Vorsteuer“ gibt es beim Steuerkonto in Bookamat 2026 zweimal — bitte wählen'])
  })

  test('the BA values: the phone’s, held where the rule that books the same Steuerkonto has others', () => {
    const at = (o: { vendor?: Vendor; e?: Partial<ReceiptEntry>; stored?: BankLineReview; lists?: BookamatAccounts }) => {
      const l = line({ debit: row(card(18.9), { vendor: o.vendor ?? null }), entry: shop(o.e), stored: o.stored, lists: o.lists, hand: { photo: SHOP_PHOTO, read: { ...READ, amount: 18.9 } } })
      return [Number(l.payload.amounts[0].deductibility_amount_percent), Number(l.payload.amounts[0].deductibility_tax_percent), l.holds]
    }
    const partly = (amount: number, tax: number, o: Partial<Vendor> = {}) => vendor({ deductibility_amount_percent: amount, deductibility_tax_percent: tax, ...o })
    assert.deepEqual(at({ vendor: partly(60, 60) }), [100, 100, ['Die Buchungsregel rechnet mit 60 % / 60 % — bitte prüfen']])
    assert.deepEqual(at({ vendor: partly(100, 62.5) }), [100, 100, ['Die Buchungsregel rechnet mit 100 % / 62,5 % — bitte prüfen']])
    assert.deepEqual([at({ vendor: partly(60, 60), e: { ba_amount: 60, ba_tax: 60 } }), at({ vendor: vendor() }), at({})], [[60, 60, []], [100, 100, []], [100, 100, []]])
    // Another Steuerkonto than the rule's, or one that fixes both: the rule's say nothing
    assert.deepEqual(at({ vendor: partly(60, 60, { cost_account_id: 17 }) })[2], [])
    const fixed = lists({ cost_accounts: [{ ...OFFICE, deductibility_tax_percent: '100.00', deductibility_amount_percent: '100.00' }] })
    assert.deepEqual(at({ vendor: partly(60, 60), lists: fixed })[2], [])
    // Set at the line, they are the owner's
    assert.deepEqual(at({ vendor: partly(60, 60), stored: { override: { deductibility_amount_percent: '80' } } }), [80, 80, ['An der Zeile geändert — prüfen und ankreuzen']])
  })

  test('a private share typed at the line takes BA USt with it, as on any line — not one set apart, nor a meal’s', () => {
    const ba = (e: ReceiptEntry, override: Record<string, string>) => {
      const o = line({ entry: e, stored: { override } }).review.override
      return [o?.deductibility_amount_percent, o?.deductibility_tax_percent]
    }
    assert.deepEqual([ba(shop(), { deductibility_amount_percent: '60' }), ba(shop({ ba_amount: 80, ba_tax: 80 }), { deductibility_amount_percent: '60' })], [['60', '60'], ['60', '60']])
    assert.deepEqual([ba(shop({ ba_amount: 60 }), { deductibility_amount_percent: '40' }), ba(shop(), { deductibility_amount_percent: '60', deductibility_tax_percent: '90' })], [['40', '100'], ['60', '90']])
    assert.deepEqual([ba(entry(), { deductibility_amount_percent: '30' }), ba(entry(), { deductibility_amount_percent: '0' })], [['30', '100'], ['0', '0']])
  })

  test('a meal needs its guest', () => {
    assert.deepEqual(line({ entry: entry({ with: '  ' }) }).holds, ['„Mit wem?“ fehlt — im Titel ergänzen'])
    // Written there it is no longer said, the line is still the owner's to tick
    assert.deepEqual(line({ entry: entry({ with: '' }), stored: { override: { title: 'Besprechungskosten - Dora Beispiel' } } }).why, ['edited'])
    assert.deepEqual(line({ entry: entry({ with: '' }), stored: { override: { description: 'Notiz' } } }).why, ['name', 'edited'])
  })

  test('anything set at the line is the owner\'s to tick; „Trotzdem buchen“ is not', () => {
    const EDITED = 'An der Zeile geändert — prüfen und ankreuzen'
    const split = [{ label: 'a', amount_gross: 22, vat_percent: 10 }, { label: 'b', amount_gross: 22, vat_percent: 20 }]
    for (const stored of [{ override: { title: 'Essen' } }, { override: { title: '' } }, { lines: split }, { lines: split, split_from: SHA }, { rule_id: '11111111-1111-4111-8111-111111111111' }] as BankLineReview[]) {
      assert.deepEqual(line({ stored }).holds?.includes(EDITED), true, JSON.stringify(stored))
    }
    assert.equal(line({ stored: { ack_duplicate_ids: [7001] } }).ready, true)
  })

  test('what the photo itself says: a failed read, a credit note, no invoice, only a card slip, never read', () => {
    const says = (o: Partial<BankLineHandRead>) => line({ hand: o }).holds
    assert.deepEqual(says({ read: null, photo: null, unread: 'failed' }), [HAND_UNREAD_NOTE])
    assert.deepEqual(says({ read: null, photo: null, unread: 'image_too_large' }), [PHOTO_UNREAD_NOTE])
    assert.deepEqual(says({ read: { ...READ, document_type: 'credit_note' } }), [HAND_CREDIT_NOTE])
    assert.deepEqual(says({ read: { ...READ, document_type: 'order_confirmation' } }), [handNotInvoiceNote('Bestellbestätigung')])
    assert.deepEqual(says({ photo: photo({ card_slip_only: true }) }), [CARD_SLIP_NOTE])
  })

  test('the server\'s checks, each said; not checked is no tick', () => {
    assert.deepEqual(line({ debit: row(card(44), { receipt_checks: ['Kfz-Kosten', 'Anlage'] }) }).holds, ['Kfz-Kosten', 'Anlage'])
    assert.deepEqual(line({ debit: row(card(44), { receipt_checks: undefined }) }).holds, ['Noch nicht geprüft — Seite neu laden'])
  })
})

describe('who wins: the owner at the line, the phone, the rule, Claude', () => {
  const RULE = '11111111-1111-4111-8111-111111111111'
  const AI = { cost_account_id: 14, purchasetax_account_id: 21, bank_account_id: 0, tax_percent: 20, deductibility_amount_percent: 100, country: 'DE', vatin: 'DE123456789', title: 'KI', category: '', reasoning: '', requires_invoice: true } as MatchedTransaction['ai_suggested']

  test('field by field: an edit changes its field only; an empty one is not set, an account cleared is', () => {
    const l = line({ stored: { override: { title: 'Essen mit Anna', deductibility_amount_percent: '40' } } })
    assert.deepEqual([l.payload.title, l.booked, l.payload.amounts[0].deductibility_amount_percent], ['Essen mit Anna', MEAL_LINES, '40.00'])
    assert.equal(line({ stored: { override: { title: '' } } }).payload.title, 'Besprechungskosten - Anna Muster – Dezember 2026')
    assert.equal(line({ stored: { override: { cost_account_id: '' } } }).payload.amounts[0].costaccount, 0)
    // Another Steuerkonto: its own Vorsteuerkonten, and nothing more to say about the phone's
    const moved = line({ stored: { override: { cost_account_id: '14' } }, lists: lists({ cost_accounts: [OFFICE] }) })
    assert.deepEqual([moved.booked, moved.why], [['27.50 10% 14/21', '12.50 20% 14/21', '4.00 0% 14/23'], ['edited']])
  })

  test('a rate the owner sets: one line at it, on its Vorsteuerkonto; their own lines and Vorsteuerkonto stay', () => {
    assert.deepEqual(line({ stored: { override: { tax_percent: '0' } } }).booked, ['44.00 0% 11/23'])
    assert.deepEqual(line({ stored: { override: { tax_percent: '20' } } }).booked, ['44.00 20% 11/21'])
    const mine = line({ stored: { lines: [{ label: 'a', amount_gross: 40, vat_percent: 20 }, { label: 'b', amount_gross: 4, vat_percent: 0 }] } })
    assert.deepEqual([mine.booked, mine.problems], [['40.00 20% 11/21', '4.00 0% 11/23'], []])
    assert.deepEqual(line({ stored: { override: { purchasetax_account_id: '22' } } }).booked, ['27.50 10% 11/22', '12.50 20% 11/22', '4.00 0% 11/23'])
  })

  test('the phone before a Buchungsregel and Claude: its Steuerkonto and BA values; a shop\'s title stays the rule\'s', () => {
    const e = shop({ account: 'Büromaterial', ba_amount: 60, ba_tax: 100 })
    const at = { photo: SHOP_PHOTO, read: { ...READ, amount: 18.9 } }
    const byRule = line({ debit: row(card(18.9), { vendor: vendor({ cost_account_id: 17, purchasetax_account_id: 23, tax_percent: 0 }), title: 'Regel 12/2026' }), entry: e, hand: at })
    assert.deepEqual([byRule.booked, byRule.payload.amounts[0].deductibility_amount_percent, byRule.payload.amounts[0].deductibility_tax_percent, byRule.payload.title, byRule.ready],
      [['18.90 20% 14/21'], '60.00', '100.00', 'Regel 12/2026', true])
    // Typed on the phone, or a meal: the phone's
    const titled = line({ debit: row(card(18.9), { vendor: vendor(), title: 'Regel 12/2026' }), entry: { ...e, title: 'Toner' }, hand: at })
    assert.equal(titled.payload.title, 'Toner')
    assert.equal(line({ debit: row(card(44), { vendor: vendor(), title: 'Regel 12/2026' }) }).payload.title, 'Besprechungskosten - Anna Muster – Dezember 2026')
    const claude = line({ debit: row(card(44), { ai_suggested: AI }) })
    assert.deepEqual([claude.booked, claude.payload.country], [MEAL_LINES, 'AT'])
  })

  test('a rule the owner picked keeps its accounts, BA values and title; the phone gives rates, date and the guest', () => {
    const l = line({ debit: row(card(44), { vendor: vendor(), title: 'Regel 12/2026' }), stored: { rule_id: RULE } })
    assert.deepEqual([l.booked, l.payload.title, l.payload.amounts[0].deductibility_amount_percent, l.payload.date_invoice, l.prepared?.accountFound],
      [['27.50 10% 14/21', '12.50 20% 14/21', '4.00 0% 14/23'], 'Regel 12/2026', '100.00', '2026-12-03', false])
    assert.match(l.payload.description ?? '', /^Anna Muster · Bezahlung Karte/)
    assert.deepEqual(l.why, ['edited'])
  })

  test('a name cut in the title, or missing from one typed, stands in full before the bank\'s text', () => {
    const long = line({ entry: entry({ with: 'Alexandra Beispielhofer-Mustermann' }) })
    assert.ok(long.payload.title.length <= 50)
    assert.match(long.payload.description ?? '', /^Alexandra Beispielhofer-Mustermann · Bezahlung Karte/)
    assert.match(line({ entry: entry({ title: 'Mittagessen' }) }).payload.description ?? '', /^Anna Muster · /)
  })

  test('the owner\'s own UID on the bill is never the seller\'s', () => {
    assert.equal(line({ hand: { read: { ...READ, vatin: 'ATU12345675' } } }).review.override?.vatin, undefined)
    assert.equal(line({ hand: { read: { ...READ, vatin: 'ATU87654321' } } }).payload.vatin, 'ATU87654321')
  })

  test('only a confirmed entry of exactly this photo: a draft gives title and guest once „So buchen“ took its lines', () => {
    const plain = { review: {}, prepared: null }
    assert.deepEqual(withReceiptData({}, null, row(), lists()), plain)
    assert.deepEqual(withReceiptData({}, hand(null), row(), lists()), plain)
    assert.deepEqual(withReceiptData({}, hand(entry({ confirmed: false })), row(), lists()), plain)
    assert.deepEqual(withReceiptData({}, hand(entry(), { data: { v: 1, sha256: 'b'.repeat(64), not_lines: [], entry: entry() } }), row(), lists()), plain)
    const taken: BankLineReview = { split_from: SHA, lines: [{ label: 'Speisen', amount_gross: 40, vat_percent: 10 }, { label: 'Trinkgeld', amount_gross: 4, vat_percent: 0 }] }
    const draft = withReceiptData(taken, hand(entry({ confirmed: false })), row(), lists())
    assert.deepEqual(draft, { review: { ...taken, override: { title: 'Besprechungskosten - Anna Muster – Dezember 2026' } }, prepared: null })
  })

  test('„Bar“ said on one device while another gave this debit the photo: never ticked, also from a draft', () => {
    assert.deepEqual([line({}).ready, line({}).why], [true, []])
    for (const confirmed of [true, false]) {
      const a = line({ entry: entry({ cash: true, confirmed }) })
      assert.equal(a.ready, false)
      assert.ok(a.why?.includes('cash'), String(a.why))
    }
  })

  test('nothing stored is changed: the review comes back as another object, and the same twice', () => {
    const stored: BankLineReview = Object.freeze({ override: Object.freeze({ vatin: '' }) as Record<string, string>, ack_duplicate_ids: [1] })
    const a = withReceiptData(stored, hand(entry()), row(), lists())
    assert.deepEqual(a, withReceiptData(stored, hand(entry()), row(), lists()))
    assert.deepEqual([stored.override, a.review.override?.vatin, a.review.ack_duplicate_ids], [{ vatin: '' }, '', [1]])
  })
})

test('receipt-data.ts and photo-match.ts run in the browser: nothing they import is the server\'s', () => {
  const src = join(process.cwd(), 'src')
  const seen = new Set<string>()
  const packages = new Set<string>()
  const walk = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const code = readFileSync(file, 'utf8')
    for (const m of code.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
      if (m[1].startsWith('@/')) walk(join(src, `${m[1].slice(2)}.ts`))
      else if (m[1].startsWith('.')) walk(join(file, '..', `${m[1]}.ts`))
      else packages.add(m[1])
    }
    assert.doesNotMatch(code, /process\.env|from 'server-only'/, file)
  }
  for (const f of ['receipt-data', 'photo-match']) walk(join(src, 'lib/expenses', `${f}.ts`))
  assert.deepEqual([...packages], [])
  assert.ok(seen.size > 5)
})
