import './owner'
// Job 2: a photo of a Beleg on a debit (lib/expenses/photo-split.ts, hand-receipt.ts, lines.ts), as
// Mado read it (photo-reader.ts photoFields): a Buchungsregel's row is „Bereit“, and so ticked by the
// page, only when the photo shows the rule's one rate and exactly the debit — never with several
// rates, a tip (also one only the debit shows), a rate not read, a card slip, or a photo not read.
// „So buchen“ then offers it as one line per rate and the tip, or says why not.
// Made-up receipts, rules, names and IBANs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { lineRow } from '../lines'
import { lineOnPage } from '../line-state'
import { vendorsOf } from '../rules'
import { aiInputsHash, lineAiInputs, lineReceiptOf } from '../ai-answer'
import { photoFields, photoText } from '../photo-reader'
import { lineAtRate, photoAsks, photoSplit, possibleTip, reviewWithField, reviewWithSplit, splitRates, type RateValues } from '../photo-split'
import {
  abroadNote, CARD_SLIP_NOTE, chargedAmount, handAmountNote, handNotInvoiceNote, handReadNote, HAND_CREDIT_NOTE, HAND_UNREAD_NOTE, noRateNote, noteOfSplit, PHOTO_NO_TOTAL_NOTE, PHOTO_UNREAD_NOTE,
  rateNote, SPLIT_OTHER_NOTE,
} from '../hand-receipt'
import { currencyGate, needsOf, placeOf, say, type PlaceCtx } from '../line-place'
import { blockingProblems } from '../booking-validation'
import { parseReview } from '../review'
import { makeT } from '@/lib/i18n'
import type { LineView } from '../statement'
import type { BookamatAccounts, MatchedTransaction } from '../types'
import type { BankLine, BankLineHandRead, BankLineReview, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-12-09T08:00:00Z'
const LINE_ID = '11111111-1111-4111-8111-111111111111'
const PHOTO = `${LINE_ID}/hand-0000aaaa-IMG_0001.jpg`
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [
    { id: 11, name: 'Besprechungskosten', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 22, name: 'IG Erwerb von Leistungen' }, { id: 23, name: 'Keine Vorsteuer' }] },
    { id: 12, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }] },
    { id: 13, name: 'Versicherungen', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }] },
  ],
  revenue_accounts: [],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00'] },
    { id: 22, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
  ],
  bank_accounts: [{ id: 41, name: 'Geschäftskonto', iban: OWN }],
}
const rule = (tax_percent: number, o: Partial<BookingRule> = {}): BookingRule => ({
  id: 'r-wirt', name: 'Testwirt', active: true, category: '', match_strings: ['TESTWIRT AM ECK'], email_sender: '', email_body_keywords: [],
  cost_account: 'Besprechungskosten', tax_account: tax_percent ? 'Vorsteuer Inland' : 'Keine Vorsteuer', bank_account: '', tax_percent, ba_amount: 50, ba_tax: 100, country: '', vatin: '',
  title_template: 'Testwirt {month_short}', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: false,
  created_at: NOW, updated_at: NOW, ...o,
})
// A supplier in Germany that charges no USt: 20 % on „IG Erwerb“
const REVERSE = rule(20, { tax_account: 'IG Erwerb von Leistungen', country: 'DE', vatin: 'DE123456789' })
const FOOD = { label: 'Speisen', vat_percent: 10, amount_gross: 27.5, amount_net: null, amount_vat: null }
const DRINKS = { label: 'Getränke', vat_percent: 20, amount_gross: 12.5, amount_net: null, amount_vat: null }
const only = (vat_percent: number, amount_gross = 40) => ({ label: 'Umsatz', vat_percent, amount_gross, amount_net: null, amount_vat: null })
// The reader's answer for a bill of 40,00 in one rate of a shop that is no restaurant
const reading = (over: Record<string, unknown> = {}) => photoFields({
  merchant: 'Testwirt am Eck', date: '2026-12-02', invoice_number: 'A-0042/7', amount: 40, tip: null, paid_total: null, cash_given: null, change: null,
  currency: 'EUR', payment_words: 'Bankomat', vatin: 'ATU12345675', country: 'AT', is_restaurant: false, car_cost: 'none', card_slip_only: false,
  document_type: 'receipt', vat_lines: [only(20)], ...over,
})
// … and for a photo that shows nothing readable
const PHOTO_NOTHING = {
  merchant: '', date: '', invoice_number: '', amount: null, tip: null, paid_total: null, cash_given: null, change: null, currency: '', payment_words: '',
  vatin: '', country: '', is_restaurant: false, car_cost: 'none', card_slip_only: false, document_type: 'other', vat_lines: [],
}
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
// The line as the page shows it, with a Buchungsregel, or one at that rate (null: none)
function onPage(line: BankLine, percent: number | BookingRule | null = 20) {
  const rules = percent == null ? [] : [typeof percent === 'number' ? rule(percent) : percent]
  const r = lineRow(line, vendorsOf(rules, LISTS), LISTS, { hints: [] })
  assert.equal((r.row as MatchedTransaction).vendor?.id, percent == null ? undefined : 'r-wirt')
  const v = {
    line, kind: r.kind, year: 2026, row: r.row, madoDocument: null, gate: null, accountGate: null, invoicePayment: false, receiptDropped: false,
  } as unknown as LineView
  return lineOnPage(v, line.review ?? {}, () => LISTS, y => `Konten ${y} fehlen`)
}
// … ticked by itself or not, its status and its notes
function page(line: BankLine, percent: number | BookingRule = 20) {
  const p = onPage(line, percent)
  return { ticked: p.ticked, status: p.row.status, note: p.row.match_note ?? null }
}
const shown = (debit: number, r: ReturnType<typeof reading>, percent: number | BookingRule = 20) => page(bankLine(debit, handOf(r)), percent)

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
    // left out without a word: the one read is not all of the bill
    assert.deepEqual(shown(40, reading({ vat_lines: [only(20, 30)] })), { ticked: false, status: 'needs_review', note: null })
    assert.equal(shown(40, reading({ vat_lines: [only(20, 39.98)] })).ticked, true)
    // printed with nothing on it, it is no rate of the bill's
    assert.deepEqual(shown(40, reading({ vat_lines: [only(20), { ...only(10, 0), amount_net: 0, amount_vat: 0 }] })), { ticked: true, status: 'ready', note: null })
    assert.equal(shown(40, reading({ is_restaurant: true, vat_lines: [] })).ticked, false)
    assert.equal(shown(40, reading({ is_restaurant: true, amount: null })).ticked, false)
  })
  test('the total not read: the rates must add up to the debit, and with none nothing says it is the debit', () => {
    const noTotal = (over: Record<string, unknown> = {}) => reading({ amount: null, ...over })
    assert.deepEqual(shown(40, noTotal()), { ticked: true, status: 'ready', note: null })
    // a hairdresser's 40,00, and a slip of 44,00; a second rate left out
    assert.equal(shown(44, noTotal({ paid_total: 44 })).ticked, false)
    assert.deepEqual(shown(40, noTotal({ vat_lines: [only(20, 30)] })), { ticked: false, status: 'needs_review', note: PHOTO_NO_TOTAL_NOTE })
    // nothing readable on it at all, whatever the rule's rate
    const dark = photoFields({ ...PHOTO_NOTHING })
    for (const percent of [20, 0]) assert.equal(shown(40, dark, percent).ticked, false, String(percent))
    // said where nothing else says why the line waits, and only there
    assert.equal(shown(40, dark, 0).note, PHOTO_NO_TOTAL_NOTE)
    assert.equal(shown(40, dark, 20).note, noRateNote(20))
    assert.equal(shown(40, noTotal({ is_restaurant: true })).note, PHOTO_NO_TOTAL_NOTE)
    for (const over of [{ vat_lines: [FOOD, DRINKS] }, { tip: 4 }, { paid_total: 44 }, { vat_lines: [{ ...only(20), vat_percent: null }] }]) {
      assert.equal(shown(44, noTotal(over)).note?.includes(PHOTO_NO_TOTAL_NOTE) ?? false, false, JSON.stringify(over))
    }
    assert.equal(PHOTO_NO_TOTAL_NOTE, '⚠ Gesamtbetrag auf dem Foto nicht gelesen — bitte prüfen')
  })
  test('no USt on it (a Kleinunternehmer, its table not read): said where the rule reclaims Austrian VAT', () => {
    const none = reading({ vat_lines: [] })
    assert.deepEqual(shown(40, none), { ticked: false, status: 'needs_review', note: noRateNote(20) })
    assert.equal(noRateNote(20), '⚠ Kein Steuersatz vom Beleg gelesen, die Regel bucht 20 %')
    assert.deepEqual(shown(40, none, 0), { ticked: true, status: 'ready', note: null })
    // a rate not readable is another thing
    assert.equal(shown(40, reading({ vat_lines: [{ ...only(20), vat_percent: null }] })).note, null)
  })
  test('a reverse charge: a bill that rightly shows none, or 0 %, fits; one with the supplier’s own USt does not', () => {
    for (const vat_lines of [[], [only(0)]]) {
      const bill = reading({ country: 'DE', vatin: 'DE123456789', vat_lines })
      assert.deepEqual(shown(40, bill, REVERSE), { ticked: true, status: 'ready', note: null })
    }
    const charged = shown(40, reading({ country: 'DE', vatin: 'DE123456789', vat_lines: [only(19)] }), REVERSE)
    assert.deepEqual([charged.ticked, charged.note?.includes(rateNote(19, 20))], [false, true])
  })
  test('a bill from abroad at the rule’s own rate: said, also without a UID; an ATU number is Austrian', () => {
    for (const [country, rate] of [['FR', 20], ['IT', 10], ['HR', 13]] as const) {
      const bill = (vatin: string) => shown(40, reading({ country, vatin, vat_lines: [only(rate)] }), rate)
      // „P.IVA 01234567890“, a UID without its „IT“, is none
      for (const vatin of ['', '01234567890']) assert.deepEqual(bill(vatin), { ticked: false, status: 'needs_review', note: abroadNote(country) }, country)
      // by its UID the rule's own check says it (rule-facts.ts), once
      const known = bill(`${country}12345678901`)
      assert.deepEqual([known.ticked, known.note?.split('Ausländischer Beleg').length], [false, 2], country)
    }
    assert.equal(abroadNote('FR'), '⚠ Ausländischer Beleg (FR) — keine Vorsteuer Inland')
    // that check leaves out a car's costs
    assert.equal(shown(40, reading({ country: 'FR', vatin: 'FR12345678901', car_cost: 'running' })).note, abroadNote('FR'))
    // and a rule that has an Austrian UID of its own (one made from a row booked before)
    const known = { ...rule(10), vatin: 'ATU87654321' }
    assert.deepEqual(shown(40, reading({ country: 'IT', vatin: 'IT12345678901', vat_lines: [only(10)] }), known), { ticked: false, status: 'needs_review', note: abroadNote('IT') })
    assert.equal(shown(40, reading({ country: 'AT', vatin: 'ATU87654321', vat_lines: [only(10)] }), known).ticked, true)
    assert.deepEqual(shown(40, reading({ country: 'LU', vatin: 'ATU87654321' })), { ticked: true, status: 'ready', note: null })
    assert.equal(shown(40, reading({ country: 'FR', vatin: '' }), 0).ticked, true)
  })
  test('a bill in pounds the card’s stamp proves: none of a rule’s that reclaims Austrian VAT; a reverse charge’s fits', () => {
    const pounds = (over: Record<string, unknown>) => {
      const line = bankLine(40, handOf(reading({ amount: 34, currency: 'GBP', vatin: '', ...over })))
      line.cells = line.cells.map((c, i) => (i === 1 ? 'Bezahlung Karte MC/900002046|POS          34,00 GBP K002 02.12. 10:51|TESTWIRT AM ECK\\\\LONDON' : c))
      return line
    }
    assert.deepEqual(page(pounds({ country: 'GB', vat_lines: [only(20, 34)] })), { ticked: false, status: 'needs_review', note: abroadNote('GB') })
    // where it is from not read
    assert.equal(page(pounds({ country: '', vat_lines: [only(20, 34)] })).ticked, false)
    assert.deepEqual(page(pounds({ country: 'DE', vatin: 'DE123456789', vat_lines: [] }), REVERSE), { ticked: true, status: 'ready', note: null })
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

// ─── „So buchen“ ────────────────────────────────────────────────────────────────

type SplitInput = Parameters<typeof photoSplit>[0]
// What is offered for a debit: its lines as [label, rate, amount], or why not and the Beleg's figure
function offered(debit: number, r: ReturnType<typeof reading>, over: Partial<SplitInput> = {}) {
  const s = photoSplit({ hand: handOf(r), tx: { amount: debit }, review: {}, costAccountId: 11, country: '', vatin: '', lists: LISTS, ...over })
  return !s ? null : s.kind === 'offer' ? s.lines.map(l => [l.label, l.vat_percent, l.amount_gross]) : [s.why, s.receipt]
}
const EATEN = [['Speisen', 10, 27.5], ['Getränke', 20, 12.5]]

describe('„So buchen“: the lines (splitRates, photoSplit)', () => {
  test('one line per rate, and the tip as the bill names it or as paid', () => {
    assert.deepEqual(offered(44, lunch({ tip: 4 })), [...EATEN, ['Trinkgeld', 0, 4]])
    assert.deepEqual(offered(44, lunch({ paid_total: 44 })), [...EATEN, ['Trinkgeld', 0, 4]])
    assert.deepEqual(offered(40, lunch()), EATEN)
    // one rate, and a tip: named (at a hairdresser's too), or only in a restaurant's debit
    assert.deepEqual(offered(44, reading({ tip: 4 })), [['Umsatz', 20, 40], ['Trinkgeld', 0, 4]])
    assert.deepEqual(offered(44, reading({ is_restaurant: true })), [['Umsatz', 20, 40], ['Trinkgeld', 0, 4]])
    // a shop's bill with a deposit
    assert.deepEqual(offered(40, reading({ vat_lines: [only(20, 39), { ...only(0, 1), label: 'Pfand' }] })), [['Umsatz', 20, 39], ['Pfand', 0, 1]])
  })
  test('a tip only the debit shows: up to 25 % above a restaurant’s bill, and said to be worked out', () => {
    assert.deepEqual(offered(50, lunch()), [...EATEN, ['Trinkgeld', 0, 10]])
    assert.deepEqual(offered(50.01, lunch()), ['tip_high', 40])
    const from = (debit: number, over: Record<string, unknown>) => {
      const s = photoSplit({ hand: handOf(lunch(over)), tx: { amount: debit }, review: {}, costAccountId: 11, country: '', vatin: '', lists: LISTS })
      return s?.kind === 'offer' ? s.tipFrom : s
    }
    assert.deepEqual([from(44, {}), from(44, { tip: 4 }), from(44, { paid_total: 44 }), from(40, {})], ['debit', 'receipt', 'receipt', null])
    // none in a shop, nor above 25 % because it was paid
    assert.deepEqual(offered(44, lunch({ is_restaurant: false })), ['sum', 40])
    assert.deepEqual(offered(52, lunch({ paid_total: 52 })), ['sum', 40])
  })
  test('the bill, the tip, what was paid and the debit must fit: else the figure that does not', () => {
    // paid 44, debited 40: also where the bill alone is the debit
    assert.deepEqual(offered(40, lunch({ paid_total: 44 })), ['sum', 44])
    assert.deepEqual(offered(40, lunch({ tip: 4 })), ['sum', 44])
    assert.deepEqual(offered(45, lunch({ tip: 4 })), ['sum', 44])
    // paid what was debited, but not with the tip it names
    assert.deepEqual(offered(45, lunch({ tip: 4, paid_total: 45 })), ['sum', 44])
    // … of one rate too, in a shop too: another rate the reader left out
    assert.deepEqual(offered(40, reading({ vat_lines: [only(20, 30)] })), ['sum', 30])
    assert.deepEqual(offered(40, reading({ vat_lines: [only(0, 30)] })), ['sum', 30])
    // one rate too: more paid in a shop than its bill
    assert.deepEqual(offered(44, reading({ paid_total: 44 })), ['sum', 40])
    // less paid than billed: a voucher, no tip
    assert.deepEqual(offered(36, lunch({ paid_total: 36 })), ['sum', 40])
    // the rates are not all of the bill: never the bill, where that is the debit
    assert.deepEqual(offered(40, lunch({ vat_lines: [FOOD, { ...DRINKS, amount_gross: 2.5 }] })), ['sum', 30])
    assert.deepEqual(offered(30, lunch({ vat_lines: [FOOD, { ...DRINKS, amount_gross: 2.5 }] })), ['sum', 40])
  })
  test('the bill’s total not read: no tip is worked out', () => {
    const noTotal = { amount: null, vat_lines: [{ ...FOOD, amount_gross: 20 }, { ...DRINKS, amount_gross: 7.5 }] }
    assert.deepEqual(offered(32, lunch(noTotal)), ['sum', 27.5])
    assert.deepEqual(offered(27.5, lunch(noTotal)), [['Speisen', 10, 20], ['Getränke', 20, 7.5]])
    assert.deepEqual(offered(31.5, lunch({ ...noTotal, tip: 4 })), [['Speisen', 10, 20], ['Getränke', 20, 7.5], ['Trinkgeld', 0, 4]])
  })
  test('in whole cents the debit, exactly: up to 2 cents of rounding go onto the largest taxed line', () => {
    const cent = [{ ...FOOD, amount_gross: 27.49 }, DRINKS]
    assert.deepEqual(offered(40, lunch({ vat_lines: cent })), EATEN)
    assert.deepEqual(offered(44, lunch({ vat_lines: cent, tip: 4 })), [...EATEN, ['Trinkgeld', 0, 4]])
    // never onto the untaxed one, however large
    assert.deepEqual(offered(40, reading({ vat_lines: [only(0, 30), only(20, 9.98)] })), [['Umsatz', 0, 30], ['Umsatz', 20, 10]])
    for (const debit of [43.98, 44, 44.02]) {
      const s = photoSplit({ hand: handOf(lunch({ tip: 4 })), tx: { amount: debit }, review: {}, costAccountId: 11, country: '', vatin: '', lists: LISTS })
      assert.equal(s?.kind === 'offer' && Math.round(s.lines.reduce((sum, l) => sum + l.amount_gross, 0) * 100) / 100, debit)
    }
  })
  test('a rate printed twice is one line, its labels joined up to what a split line takes', () => {
    const soup = { ...FOOD, label: 'Suppe', amount_gross: 7.5 }
    assert.deepEqual(offered(40, lunch({ vat_lines: [{ ...FOOD, amount_gross: 20 }, soup, DRINKS] })), [['Speisen, Suppe', 10, 27.5], ['Getränke', 20, 12.5]])
    const long = offered(40, lunch({ vat_lines: [{ ...FOOD, label: 'x'.repeat(90), amount_gross: 20 }, { ...soup, label: 'y'.repeat(90) }, DRINKS] })) as [string, number, number][]
    assert.equal(long[0][0].length, 100)
  })
  test('splitRates alone, for values the owner gives (PR 2): no rate, or one with nothing on it, is not booked', () => {
    const values: RateValues = { bill: 40, tip: null, paid: null, restaurant: true, lines: [] }
    assert.deepEqual(splitRates(values, 40), { kind: 'refused', why: 'no_rates', receipt: 40 })
    const zero = [{ label: 'Speisen', vat_percent: 10, amount_gross: 40 }, { label: 'Getränke', vat_percent: 20, amount_gross: 0 }]
    assert.deepEqual(splitRates({ ...values, lines: zero }, 40), { kind: 'refused', why: 'no_rates', receipt: 40 })
    assert.deepEqual(splitRates({ ...values, lines: zero.slice(0, 1) }, 44), {
      kind: 'lines', tipFrom: 'debit', lines: [{ label: 'Speisen', amount_gross: 40, vat_percent: 10 }, { label: 'Trinkgeld', amount_gross: 4, vat_percent: 0 }],
    })
  })
})

describe('„So buchen“: nothing to split, or not offered', () => {
  test('none for one rate and no tip, a bill without USt, or nothing read of either', () => {
    assert.equal(offered(40, reading()), null)
    assert.equal(offered(40, reading({ is_restaurant: true })), null)
    assert.equal(offered(44, reading()), null)
    assert.equal(offered(44, reading({ is_restaurant: true, vat_lines: [only(0)], tip: 4 })), null)
    assert.equal(offered(40, reading({ vat_lines: [] })), null)
    // the bank's SPESEN are no tip
    assert.equal(offered(41, reading({ is_restaurant: true }), { tx: { amount: 41, fee: 1 } }), null)
    // 2 cents between what was paid and the rates are rounding
    assert.equal(offered(40.02, reading({ paid_total: 40.03 })), null)
    assert.equal(photoSplit({ hand: null, tx: { amount: 40 }, review: {}, costAccountId: 11, country: '', vatin: '', lists: LISTS }), null)
    assert.equal(offered(44, lunch({ tip: 4 }), { hand: { ...handOf(lunch()), photo: undefined } }), null)
  })
  test('none once the owner decided it: a split, or a rate by hand — a rate cleared is none', () => {
    const lines = [{ label: 'a', amount_gross: 40, vat_percent: 10 }, { label: 'b', amount_gross: 4, vat_percent: 0 }]
    assert.equal(offered(44, lunch(), { review: { lines } }), null)
    assert.equal(offered(44, lunch(), { review: { override: { tax_percent: '10' } } }), null)
    assert.equal(offered(44, lunch(), { review: { override: { tax_percent: '', title: 'Muster' } } })?.length, 3)
  })
  test('none once the owner chose another Vorsteuerkonto: „Vorsteuer Inland“ is what it books', () => {
    const chosen = (purchasetax_account_id: string) => offered(44, lunch(), { review: { override: { purchasetax_account_id } } })
    assert.deepEqual([chosen('23'), chosen('22')], [null, null])
    assert.deepEqual([chosen('21')?.length, chosen('')?.length], [3, 3])
  })
  test('none of a credit note or of no invoice: the row asks whether it is the right Beleg; a kind not known is one', () => {
    for (const [document_type, note] of [['credit_note', HAND_CREDIT_NOTE], ['reminder', handNotInvoiceNote('Mahnung')]] as const) {
      const p = onPage(bankLine(44, handOf(lunch({ tip: 4, document_type }))))
      assert.deepEqual([p.photoSplit, p.ticked, p.row.match_note], [null, false, note])
    }
    assert.equal(offered(44, lunch({ document_type: 'other' }))?.length, 3)
  })
  test('each refusal, in its order', () => {
    const why = (r: ReturnType<typeof reading>, over: Partial<SplitInput> = {}, debit = 40) => offered(debit, r, over)?.[0]
    assert.equal(why(reading({ card_slip_only: true, vat_lines: [] })), 'card_slip')
    // abroad: by its country or UID, a rate Austria has not, or its currency
    assert.equal(why(lunch({ country: 'DE', vatin: null })), 'foreign')
    assert.equal(why(lunch({ country: null, vatin: 'DE123456789' })), 'foreign')
    assert.equal(why(lunch({ country: null, vatin: null, vat_lines: [{ ...FOOD, vat_percent: 7 }, { ...DRINKS, vat_percent: 19 }] })), 'foreign')
    assert.equal(why(lunch({ currency: 'CHF', country: null, vatin: null })), 'foreign')
    // what the photo does not show is the row's
    assert.equal(why(lunch({ country: null, vatin: null }), { country: 'DE' }), 'foreign')
    assert.equal(why(lunch({ country: null, vatin: null }), { vatin: 'DE123456789' }), 'foreign')
    assert.deepEqual(offered(40, lunch(), { country: 'DE', vatin: 'DE123456789' }), EATEN)
    assert.deepEqual(offered(40, lunch({ vat_lines: [{ ...FOOD, vat_percent: 4.9 }, { ...DRINKS, vat_percent: 13 }] })), [['Speisen', 4.9, 27.5], ['Getränke', 13, 12.5]])
    for (const car_cost of ['running', 'rental']) assert.equal(why(lunch({ car_cost })), 'car')
    assert.equal(why(lunch(), { tx: { amount: 41, fee: 1 } }), 'fee')
    assert.equal(why(lunch({ vat_lines: [FOOD, { ...DRINKS, vat_percent: null }] })), 'no_rates')
    assert.equal(why(reading({ is_restaurant: true, vat_lines: [] })), 'no_rates')
    assert.equal(why(lunch(), { costAccountId: 0 }), 'no_account')
    assert.equal(why(lunch(), { costAccountId: 12 }), 'private')
    assert.equal(why(lunch(), { costAccountId: 13 }), 'no_tax_account')
    // a sum that does not fit is said before the Steuerkonto is asked for
    assert.equal(why(lunch(), { costAccountId: 0 }, 38), 'sum')
    // the year's lists not loaded: the row says so
    assert.equal(why(lunch(), { lists: null }), undefined)
  })
  test('the row’s own note says the same as a refusal: listed once', () => {
    const noteBy = (debit: number, r: ReturnType<typeof reading>) => {
      const p = onPage(bankLine(debit, handOf(r)))
      return [p.photoSplit && noteOfSplit(p.photoSplit), p.row.match_note]
    }
    assert.deepEqual(noteBy(40, reading({ card_slip_only: true, vat_lines: [] })), [CARD_SLIP_NOTE, CARD_SLIP_NOTE])
    assert.deepEqual(noteBy(40, lunch({ paid_total: 44 })), [handAmountNote(44, 40), handAmountNote(44, 40)])
    assert.deepEqual(noteBy(50.01, lunch()), [handAmountNote(40, 50.01), handAmountNote(40, 50.01)])
    assert.deepEqual([noteBy(44, lunch())[0], noteBy(40, lunch({ car_cost: 'rental' }))[0]], [null, null])
  })
})

describe('„So buchen“ on the line', () => {
  const LUNCH = lunch({ tip: 4 })
  const withReview = (review: BankLineReview, o: Partial<BankLine> = {}) => bankLine(44, handOf(LUNCH), { review, ...o })
  // What the button saves
  const tapped = (percent: number | null = 20, review: BankLineReview = {}): BankLineReview => {
    const s = onPage(withReview(review), percent).photoSplit
    assert.equal(s?.kind, 'offer')
    return s?.kind === 'offer' ? { ...review, lines: s.lines, split_from: s.sha256 } : {}
  }
  test('while it is offered the line is not booked as one; its split, the owner’s own or a rate by hand lets it, never ticked by itself', () => {
    const state = (review: BankLineReview) => {
      const p = onPage(withReview(review))
      return [p.photoSplit?.kind ?? null, p.bookable, p.ticked]
    }
    assert.deepEqual(state({}), ['offer', false, false])
    assert.deepEqual(state(tapped()), [null, true, false])
    assert.deepEqual(state({ lines: [{ label: 'a', amount_gross: 40, vat_percent: 10 }, { label: 'b', amount_gross: 4, vat_percent: 0 }] }), [null, true, false])
    assert.deepEqual(state({ override: { tax_percent: '10' } }), [null, true, false])
    // a refusal holds nothing: the owner looks and ticks
    const slip = onPage(bankLine(40, handOf(reading({ card_slip_only: true, vat_lines: [] }))))
    assert.deepEqual([slip.photoSplit?.kind, slip.bookable, slip.ticked], ['refused', true, false])
  })
  test('its payload: 50 % / 100 % on each line, the food on „Vorsteuer Inland“ also where the row is on none, the tip on „Keine Vorsteuer“', () => {
    for (const percent of [20, 0]) {
      const p = onPage(withReview(tapped(percent)), percent)
      assert.deepEqual(p.payload.amounts.map(a => [a.costaccount, a.purchasetaxaccount, a.amount, Number(a.tax_percent), Number(a.deductibility_amount_percent), Number(a.deductibility_tax_percent)]), [
        [11, 21, '27.50', 10, 50, 100], [11, 21, '12.50', 20, 50, 100], [11, 23, '4.00', 0, 50, 100],
      ], `rule at ${percent} %`)
      assert.deepEqual(blockingProblems(p.problems), [])
    }
    assert.doesNotMatch(JSON.stringify(onPage(withReview(tapped())).payload), /split_from|aaaaaaaa/)
  })
  test('the owner’s Vorsteuerkonto for the row after the tap is its lines’ too', () => {
    const chosen = (id: string | null) => {
      const p = onPage(withReview(parseReview(JSON.parse(JSON.stringify(reviewWithField(tapped(), 'purchasetax_account_id', id))))!))
      return { accounts: p.payload.amounts.map(a => a.purchasetaxaccount), bookable: p.bookable, problems: blockingProblems(p.problems).map(x => x.message) }
    }
    // no Vorsteuer from this bill: the taxed lines are not booked before their rates say so
    const none = chosen('23')
    assert.deepEqual([none.accounts, none.bookable], [[23, 23, 23], false])
    assert.match(none.problems.join('\n'), /Zeile 1: „Keine Vorsteuer“ wird mit 0 % gebucht/)
    assert.deepEqual([chosen('22').accounts.slice(0, 2), chosen('22').bookable], [[22, 22], false])
    assert.deepEqual(chosen('21'), { accounts: [21, 21, 23], bookable: true, problems: [] })
    // any other field leaves them
    const title = reviewWithField(tapped(), 'title', 'Muster')
    assert.deepEqual([title.lines, title.override], [tapped().lines, { title: 'Muster' }])
    assert.deepEqual(reviewWithField({ override: { title: 'Muster', vatin: '' } }, 'title', null), { override: { vatin: '' } })
  })
  test('a rate the owner corrects in it takes its Vorsteuerkonto along, also on a row on „Keine Vorsteuer“; a line of their own takes the row’s', () => {
    for (const percent of [20, 0]) {
      const corrected = (at: number, rate: number) => {
        const review = tapped(percent)
        const p = onPage(withReview(reviewWithSplit(review, review.lines!.map((l, i) => (i === at ? lineAtRate(l, rate, LISTS, 11) : l)))), percent)
        return [p.payload.amounts[at].purchasetaxaccount, Number(p.payload.amounts[at].tax_percent), blockingProblems(p.problems).map(x => x.message)]
      }
      assert.deepEqual(corrected(2, 20), [21, 20, []], `the tip taxed, rule at ${percent} %`)
      assert.deepEqual(corrected(0, 0), [23, 0, []], `the food at 0 %, rule at ${percent} %`)
      assert.deepEqual(corrected(0, 13), [21, 13, []], `the food at 13 %, rule at ${percent} %`)
    }
    assert.deepEqual(lineAtRate({ label: 'a', amount_gross: 4, vat_percent: 0 }, 20, LISTS, 11), { label: 'a', amount_gross: 4, vat_percent: 20 })
  })
  test('none on a line that is not open, has an attempt open, an edit that can’t be saved or a rule to choose', () => {
    const at = (o: Partial<BankLine>) => onPage(withReview({}, o)).photoSplit
    assert.equal(at({ status: 'skipped' }), null)
    assert.equal(at({ bookamat_pending: { year: 2026, kind: 'expense', booking_id: null, amount: -44, date: '2026-12-03', title: 'Testwirt', at: NOW } }), null)
    assert.equal(at({ review: { override: { title: 'x'.repeat(600) } } }), null)
    const line = withReview({})
    const rules = [rule(20), { ...rule(10), id: 'r-wirt-2' }]
    const r = lineRow(line, vendorsOf(rules, LISTS), LISTS, { hints: [] })
    const v = { line, kind: r.kind, year: 2026, row: r.row, madoDocument: null, gate: null, accountGate: null, invoicePayment: false, receiptDropped: false } as unknown as LineView
    const p = lineOnPage(v, {}, () => LISTS, y => `Konten ${y} fehlen`)
    assert.deepEqual([p.choice, p.photoSplit], [true, null])
  })
  test('the split of another photo: a rule’s row is „Prüfen“, not booked by itself', () => {
    const review = tapped()
    const pdf = `${LINE_ID}/hand-0000bbbb-Beleg.pdf`
    // a PDF since, not read yet: „Bereit“ but for the old photo's split
    const other = { receipt_path: pdf, receipt_name: 'Beleg.pdf' }
    const held = page(bankLine(44, null, { ...other, review }))
    assert.deepEqual(held, { ticked: false, status: 'needs_review', note: SPLIT_OTHER_NOTE })
    assert.deepEqual(page(bankLine(44, null, { ...other, review: { lines: review.lines } })), { ticked: true, status: 'ready', note: null })
    // no Beleg any more, and another photo
    assert.equal(page(bankLine(44, null, { receipt_path: null, receipt_name: null, review })).note, SPLIT_OTHER_NOTE)
    assert.equal(page(bankLine(44, handOf(LUNCH, { sha256: 'b'.repeat(64) }), { review })).note, SPLIT_OTHER_NOTE)
    // the same one: as it was
    assert.equal(page(bankLine(44, handOf(LUNCH), { review })).note, null)
  })
  test('… also once the owner changed it: with the right Beleg, which fits the rule, its rates are still the other photo’s', () => {
    const review = tapped()
    const renamed = review.lines!.map((l, i) => (i ? l : { ...l, label: 'Mittagessen' }))
    const edited = parseReview(reviewWithSplit(review, renamed))!
    assert.deepEqual(edited, { lines: renamed, split_from: 'a'.repeat(64), split_edited: true })
    const right = handOf(reading({ amount: 44, vat_lines: [only(20, 44)] }), { sha256: 'b'.repeat(64) })
    assert.equal(page(bankLine(44, right)).ticked, true)
    assert.deepEqual(page(bankLine(44, right, { review: edited })), { ticked: false, status: 'needs_review', note: SPLIT_OTHER_NOTE })
    assert.equal(page(bankLine(44, handOf(LUNCH), { review: edited })).note, null)
    // removed whole, then one of the owner's own: no photo's
    const own = reviewWithSplit(reviewWithSplit(edited, []), renamed)
    assert.deepEqual(parseReview(own), { lines: renamed })
  })

  const ctx: PlaceCtx = { switchFrom: '2026-11-10', claudeReady: true, lastResults: null, day: iso => iso, pageHints: null }
  const de = makeT('de')
  const hint = (p: ReturnType<typeof onPage>) => placeOf(p, ctx).hint.map(h => say(de, h.text))
  test('its hint and its item come first; a refused one says to look at the photo', () => {
    const p = onPage(withReview({}))
    assert.deepEqual([placeOf(p, ctx).kind, hint(p)], ['review', ['Mehrere Steuersätze oder Trinkgeld — „So buchen“']])
    assert.deepEqual(needsOf(p, placeOf(p, ctx), ctx), [{ kind: 'photoSplit', split: p.photoSplit }])
    const slip = onPage(bankLine(40, handOf(reading({ card_slip_only: true, vat_lines: [] }))))
    assert.deepEqual([hint(slip), needsOf(slip, placeOf(slip, ctx), ctx).map(x => x.kind)], [['Foto prüfen, dann ankreuzen'], ['photoSplit']])
    // once tapped: as any other row to look at
    assert.deepEqual(hint(onPage(withReview(tapped()))), ['Prüfen, dann ankreuzen'])
    // a line in „Braucht dich“ that Mado does not book, in another currency: no „So buchen“
    const gate = currencyGate('USD')
    const abroad = { ...p, v: { ...p.v, gate, accountGate: gate }, row: { ...p.row, transaction: { ...p.row.transaction, currency: 'USD' } } } as ReturnType<typeof onPage>
    assert.deepEqual(needsOf(abroad, placeOf(abroad, ctx), ctx).map(x => x.kind), ['currency'])
  })
  test('a line nothing recognises: „So buchen“ once its Steuerkonto is there, the accounts first until then', () => {
    const withCost = onPage(withReview({ override: { cost_account_id: '11' } }), null)
    assert.deepEqual([withCost.pill, withCost.bookable, hint(withCost)], ['unknown', false, ['Mehrere Steuersätze oder Trinkgeld — „So buchen“']])
    assert.deepEqual(needsOf(withCost, placeOf(withCost, ctx), ctx).map(x => x.kind), ['photoSplit', 'unknown'])
    const bare = onPage(withReview({}), null)
    assert.deepEqual([bare.photoSplit?.kind === 'refused' && bare.photoSplit.why, hint(bare)], ['no_account', ['Konten wählen oder KI fragen']])
    // its accounts set, and a photo that gives no split
    const slip = onPage(bankLine(40, handOf(reading({ card_slip_only: true, vat_lines: [] })), {
      review: { override: { cost_account_id: '11', purchasetax_account_id: '21' } } }), null)
    assert.deepEqual([slip.pill, slip.bookable, hint(slip)], ['unknown', true, ['Foto prüfen, dann ankreuzen']])
  })
})
