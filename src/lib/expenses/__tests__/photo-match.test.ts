import './owner'
// Job 2: which debit a card receipt photographed on the phone belongs to (lib/expenses/photo-match.ts).
// Attached only when nothing else can be meant; else offered, with the reason. Made-up receipts and
// merchants, a made-up IBAN.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { matchPhotos } from '../photo-match'
import { transactionOfCells } from '../csv-parser'
import type { DropCandidate } from '../drop-match'
import type { InboxPhoto } from '../receipt-data'
import type { ReceiptRead } from '../receipt-match'
import type { PhotoRead, ReceiptEntry } from '@/types'

const SHA = 'a'.repeat(64)
// easybank's card line: what follows the reference, then the payee
const debit = (id: string, amount: number, o: { stamp?: string; at?: string; payee?: string; posted?: string; currency?: string } & Partial<DropCandidate> = {}): DropCandidate => {
  const { stamp = '19.11. 14:09', at = 'POS 2900 D002', payee = 'MUSTERWIRT\\\\WIEN\\1020', posted = '21.11.2026', currency = 'EUR', ...rest } = o
  return {
    id, state: 'free', label: `${payee} ${amount}`, ...rest,
    tx: transactionOfCells(['AT611904300234573201', `Bezahlung Karte MC/000000700|${at} ${stamp}|${payee}`, posted, posted, `-${amount.toFixed(2).replace('.', ',')}`, currency])!,
  }
}
// A row without a card stamp
const plain = (id: string, amount: number, posted: string): DropCandidate => ({
  id, state: 'free', label: `Musterwirt ${amount}`,
  tx: transactionOfCells(['AT611904300234573201', 'Bezahlung Karte MC/000000700|MUSTERWIRT WIEN', posted, posted, `-${amount.toFixed(2).replace('.', ',')}`, 'EUR'])!,
})
const read = (o: Partial<ReceiptRead> = {}): ReceiptRead => ({
  amount: 44, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-11-19', vatin: null, document_type: 'receipt', ...o,
} as ReceiptRead)
const facts = (o: Partial<PhotoRead> = {}): PhotoRead => ({
  merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: 4, paid_total: 44, cash_given: null, change: null, payment_words: 'Visa',
  card_slip_only: false, vat_lines: [], vat_unread: false, ...o,
})
const path = (n: string) => `inbox/${n.padEnd(16, '0')}-foto-karte.jpg`
const photo = (n: string, o: { read?: Partial<ReceiptRead>; photo?: Partial<PhotoRead>; entry?: Partial<ReceiptEntry>; not_lines?: string[] } = {}, rest: Partial<InboxPhoto> = {}): InboxPhoto => ({
  path: path(n), name: 'foto-karte.jpg', added: '2026-11-19T13:30:00Z', sha256: SHA, read: read(o.read), photo: facts(o.photo), unread: null, chips: [],
  data: o.entry || o.not_lines ? { v: 1, sha256: SHA, not_lines: o.not_lines ?? [], entry: o.entry ? { ...ENTRY, ...o.entry } : null } : null, ...rest,
})
const ENTRY: ReceiptEntry = {
  at: '2026-11-19T14:00:00Z', confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-11-19', currency: 'EUR', bill: 40, tip: 4, paid: 44, rates: null,
  with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false,
}
// Not a word was read: only the photo is there
const blank = (n: string, rest: Partial<InboxPhoto> = {}) => photo(n, {}, { read: null, photo: null, unread: 'failed', ...rest })
// „a1→l1 card“ and „a1 several: l1,l2“
const said = (photos: InboxPhoto[], debits: DropCandidate[]) => {
  const { pairs, open } = matchPhotos(photos, debits)
  const n = (p: string) => p.slice(6).replace(/0*-foto-karte\.jpg$/, '')
  return [...pairs.map(x => `${n(x.path)}→${x.lineId} ${x.on}`), ...open.map(x => `${n(x.path)} ${x.why}: ${x.lineIds.join(',')}`)]
}

describe('a card receipt and its debit', () => {
  test('the receipt\'s day or the next, to the cent: attached', () => {
    assert.deepEqual(said([photo('a')], [debit('l1', 44), debit('l2', 12)]), ['a→l1 card'])
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { stamp: '20.11. 00:20' })]), ['a→l1 card'])
    // Posted four days later: the card's own day counts
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { posted: '23.11.2026' })]), ['a→l1 card'])
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { stamp: '21.11. 14:09' })]), ['a none: '])
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { stamp: '18.11. 14:09' })]), ['a none: '])
    // Paid online: the stamp names amount and country too, and the bank's fees follow the merchant
    const online = (amount: number, stamp: string) => debit('l1', amount, { at: 'E-COMM 44,00 372 D002', stamp, payee: 'MUSTER SOFTWARE\\\\DUBLIN|SPESEN: 0,00', posted: '23.11.2026' })
    const software = photo('a', { photo: { merchant: 'Muster Software', is_restaurant: false } })
    assert.deepEqual(said([software], [online(44, '19.11. 20:59')]), ['a→l1 card'])
    assert.deepEqual(said([software], [online(44, '21.11. 20:59')]), ['a none: '])
    assert.deepEqual(said([software], [online(45, '19.11. 20:59')]), ['a none: '])
    // Across the year
    assert.deepEqual(said([photo('a', { read: { date: '2026-12-30' } })], [debit('l1', 44, { stamp: '30.12. 20:15', posted: '04.01.2027' })]), ['a→l1 card'])
  })

  test('the next day only before six in the morning: by day it is another payment, and only offered', () => {
    assert.deepEqual(['20.11. 05:59', '20.11. 06:00', '20.11. 13:05'].map(stamp => said([photo('a')], [debit('l1', 44, { stamp })])[0]), ['a→l1 card', 'a none: l1', 'a none: l1'])
    // The day's own debit has its Beleg, is skipped or booked: tomorrow's at the same price is not this photo's
    for (const state of ['has_receipt', 'skipped', 'booked'] as const) {
      const [r] = said([photo('a')], [debit('l1', 44, { state, ...(state === 'has_receipt' ? { beleg: true as const } : {}) }), debit('l2', 44, { stamp: '20.11. 13:05' })])
      assert.doesNotMatch(r, /→/, state)
    }
    // Two days' lunches at one price: each has its own
    assert.deepEqual(said([photo('a'), photo('b', { read: { date: '2026-11-20' } })], [debit('l1', 44), debit('l2', 44, { stamp: '20.11. 13:05' })]), ['a→l1 card', 'b→l2 card'])
    // With a tip likewise
    const bill = { read: { amount: 40 }, photo: { tip: null, paid_total: null } }
    assert.deepEqual(['20.11. 00:20', '20.11. 13:05'].map(stamp => said([photo('a', bill)], [debit('l1', 44, { stamp })])[0]), ['a→l1 tip', 'a none: l1'])
  })

  test('the bill alone is another shop\'s debit, while the restaurant\'s own holds a tip: both offered', () => {
    const bill = { read: { amount: 40 }, photo: { tip: null, paid_total: null } }
    const fuel = (o: Parameters<typeof debit>[2] = {}) => debit('l1', 40, { stamp: '19.11. 17:40', payee: 'MUSTER TANKSTELLE\\\\WIEN\\1110', ...o })
    assert.deepEqual(said([photo('a', bill)], [fuel(), debit('l2', 44)]), ['a several: l1,l2'])
    // Its own debit is booked, or has its Beleg: still not the other's
    assert.deepEqual(said([photo('a', bill)], [fuel(), debit('l2', 44, { state: 'booked' })]), ['a several: l1'])
    assert.deepEqual(said([photo('a', bill)], [fuel(), debit('l2', 44, { state: 'has_receipt', beleg: true })]), ['a several: l1'])
    assert.deepEqual(said([photo('a', bill)], [fuel({ state: 'booked' }), debit('l2', 44)]), ['a several: l2'])
    // Both booked: its own is named too, never only the other shop's; a skipped one is not booked
    for (const state of ['booked', 'pending'] as const) assert.deepEqual(said([photo('a', bill)], [fuel({ state: 'booked' }), debit('l2', 44, { state })]), ['a booked: l1,l2'], state)
    assert.deepEqual(said([photo('a', bill)], [fuel({ state: 'booked' }), debit('l2', 44, { state: 'skipped' })]), ['a booked: l1'])
    // Alone, or with the restaurant's of another day, it is attached: many merchants have another name at the bank
    assert.deepEqual(said([photo('a', bill)], [fuel()]), ['a→l1 card'])
    assert.deepEqual(said([photo('a', bill)], [fuel(), debit('l2', 44, { stamp: '20.11. 13:05' })]), ['a→l1 card'])
    assert.deepEqual(said([photo('a', { ...bill, not_lines: ['l2'] })], [fuel(), debit('l2', 44)]), ['a→l1 card'])
    // The bank names the restaurant at the exact one too: that one
    assert.deepEqual(said([photo('a', bill)], [debit('l1', 40), debit('l2', 44)]), ['a→l1 card'])
    // Exactly another photo's: that one gets it, and it is offered to nobody else; a third doesn't take it with a tip
    assert.deepEqual(said([photo('a', bill), photo('b')], [fuel(), debit('l2', 44)]), ['b→l2 card', 'a several: l1'])
    assert.deepEqual(said([photo('a', bill), photo('c', { read: { amount: 36 }, photo: { bill: 36, tip: null, paid_total: null } })], [fuel(), debit('l2', 44)]), ['a several: l1,l2', 'c several: l2'])
  })

  test('an Austrian bill and another merchant\'s debit abroad: offered, never attached', () => {
    const abroad = (o: Parameters<typeof debit>[2] = {}) => debit('l1', 44, { at: 'E-COMM 44,00 372 D002', stamp: '19.11. 03:12', payee: 'MUSTER STREAM\\\\DUBLIN|SPESEN: 0,00', ...o })
    assert.deepEqual(said([photo('a')], [abroad()]), ['a several: l1'])
    assert.deepEqual(said([photo('a', { read: { vatin: 'ATU87654321' }, photo: { country: null } })], [abroad()]), ['a several: l1'])
    // … nor another photo in its place
    assert.deepEqual(said([photo('a'), photo('b')], [abroad()]), ['a several: l1', 'b several: l1'])
    // The merchant itself, settled abroad; a bill from abroad; a stamp that names Austria
    assert.deepEqual(said([photo('a')], [abroad({ payee: 'MUSTERWIRT ONLINE\\\\DUBLIN' })]), ['a→l1 card'])
    assert.deepEqual(said([photo('a', { photo: { country: 'IE' } })], [abroad()]), ['a→l1 card'])
    assert.deepEqual(said([photo('a')], [abroad({ at: 'E-COMM 44,00 040 D002' })]), ['a→l1 card'])
  })

  test('the owner\'s figures before the reading: the one charged, tip and all', () => {
    const typed = { entry: { bill: 40, tip: 4, paid: 44 }, read: { amount: 40 }, photo: { bill: 40, tip: null, paid_total: null } }
    assert.deepEqual(said([photo('a', typed)], [debit('l1', 40), debit('l2', 44)]), ['a→l2 card'])
    // The tip alone, before the reading was there
    const tip = { entry: { amounts_seen: false, bill: null, tip: 5, paid: null } }
    assert.deepEqual(said([photo('a', tip)], [debit('l1', 45), debit('l2', 44)]), ['a→l1 card'])
    assert.deepEqual(said([photo('a', { entry: { date: '2026-11-17' } })], [debit('l1', 44)]), ['a none: '])
    // An entry of another file is none of this photo's
    const other = photo('a', { entry: { bill: 12, tip: null, paid: null } })
    assert.deepEqual(said([{ ...other, data: { ...other.data!, sha256: 'b'.repeat(64) } }], [debit('l1', 44)]), ['a→l1 card'])
  })

  test('a restaurant with a tip only the bank knows: up to 25 % more, and the bank names the same merchant', () => {
    const bill = { read: { amount: 40 }, photo: { tip: null, paid_total: null } }
    assert.deepEqual(said([photo('a', bill)], [debit('l1', 50)]), ['a→l1 tip'])
    assert.deepEqual(said([photo('a', bill)], [debit('l1', 50.01)]), ['a none: '])
    // 2 cents more are no tip: offered
    assert.deepEqual(said([photo('a', bill)], [debit('l1', 40.02)]), ['a none: l1'])
    assert.deepEqual(said([photo('a', bill)], [debit('l1', 44, { payee: 'BEISPIELBAR\\\\WIEN\\1020' })]), ['a none: '])
    assert.deepEqual(said([photo('a', { ...bill, photo: { ...bill.photo, is_restaurant: false } })], [debit('l1', 44)]), ['a none: '])
    // A town or „Restaurant“ in both names is no same merchant
    const general = photo('a', { ...bill, photo: { ...bill.photo, merchant: 'Restaurant Beispiel Wien' } })
    assert.deepEqual(said([general], [debit('l1', 44, { payee: 'RESTAURANT MUSTER\\\\WIEN\\1020' })]), ['a none: '])
    // Nor one the bank names only as the place
    const village = photo('a', { ...bill, photo: { ...bill.photo, merchant: 'Gasthaus Musterdorf' } })
    assert.deepEqual(said([village], [debit('l1', 44, { payee: 'BEISPIEL\\\\MUSTERDORF\\1020' })]), ['a none: '])
    // The owner chose „Besprechungskosten“ for it: a restaurant
    const chosen = { ...bill, photo: { ...bill.photo, is_restaurant: false }, entry: { tip: null, paid: null } }
    assert.deepEqual(said([photo('a', chosen)], [debit('l1', 44)]), ['a→l1 tip'])
  })

  test('two debits or two photos that fit: offered, never guessed', () => {
    assert.deepEqual(said([photo('a')], [debit('l2', 44), debit('l1', 44)]), ['a several: l1,l2'])
    // Two equal lunches, each photographed: which is whose isn't known
    assert.deepEqual(said([photo('a'), photo('b')], [debit('l1', 44), debit('l2', 44)]), ['a several: l1,l2', 'b several: l1,l2'])
    assert.deepEqual(said([photo('a'), photo('b')], [debit('l1', 44)]), ['a several: l1', 'b several: l1'])
    const bill = { read: { amount: 40 }, photo: { tip: null, paid_total: null } }
    assert.deepEqual(said([photo('a', bill)], [debit('l1', 44), debit('l2', 45)]), ['a several: l1,l2'])
    // Not of the same day: each its own
    assert.deepEqual(said([photo('a'), photo('b', { read: { date: '2026-11-25' } })], [debit('l1', 44), debit('l2', 44, { stamp: '25.11. 13:00', posted: '26.11.2026' })]), ['a→l1 card', 'b→l2 card'])
  })

  test('a debit that is exactly another photo\'s is no tip', () => {
    const bill = { read: { amount: 40 }, photo: { tip: null, paid_total: null } }
    assert.deepEqual(said([photo('a', bill), photo('b')], [debit('l1', 44)]), ['b→l1 card', 'a none: '])
    // Exactly two photos', so neither got it: the third doesn't take it with a tip
    assert.deepEqual(said([photo('a', bill), photo('b'), photo('c')], [debit('l1', 44)]), ['a several: l1', 'b several: l1', 'c several: l1'])
  })
})

describe('a photo nobody read', () => {
  test('is never attached, but blocks the debit it may belong to', () => {
    assert.deepEqual(said([blank('u')], [debit('l1', 44)]), ['u none: '])
    // Photographed the same day: the debit may be its
    assert.deepEqual(said([photo('a'), blank('u')], [debit('l1', 44)]), ['a several: l1', 'u none: '])
    // From the day before the payment to three days after it
    const on = (added: string | null) => said([photo('a'), blank('u', { added })], [debit('l1', 44)])[0]
    assert.deepEqual(['2026-11-18T10:00:00Z', '2026-11-22T10:00:00Z', null].map(on), Array(3).fill('a several: l1'))
    assert.deepEqual(['2026-11-17T10:00:00Z', '2026-11-23T10:00:00Z'].map(on), Array(2).fill('a→l1 card'))
    // Uploaded after midnight in Vienna: that day
    assert.equal(on('2026-11-22T23:30:00Z'), 'a→l1 card')
  })
  test('with its date and amount typed it is only that debit\'s rival, and offered it', () => {
    const typed = (o: Partial<ReceiptEntry>) => blank('u', { data: { v: 1, sha256: SHA, not_lines: [], entry: { ...ENTRY, ...o } } })
    assert.deepEqual(said([photo('a'), typed({})], [debit('l1', 44)]), ['a several: l1', 'u none: l1'])
    assert.deepEqual(said([photo('a'), typed({ bill: 12, tip: null, paid: null })], [debit('l1', 44), debit('l2', 12)]), ['a→l1 card', 'u none: l2'])
  })
  test('a read one without date or amount blocks too; a slip or a cash bill does not', () => {
    const rival = (o: Parameters<typeof photo>[1]) => said([photo('a'), photo('r', o)], [debit('l1', 44)])[0]
    const none = { bill: null, tip: null, paid_total: null }
    assert.equal(rival({ read: { date: null } }), 'a several: l1')
    assert.equal(rival({ read: { amount: null }, photo: none }), 'a several: l1')
    assert.equal(rival({ read: { date: null, amount: 12 }, photo: { ...none, bill: 12 } }), 'a→l1 card')
    assert.equal(rival({ read: { date: '2026-11-10', amount: null }, photo: none }), 'a→l1 card')
    assert.equal(rival({ read: { amount: null }, photo: { ...none, card_slip_only: true } }), 'a→l1 card')
    assert.equal(rival({ read: { amount: null }, photo: { ...none, payment_words: 'Bar' } }), 'a→l1 card')
  })
  test('its entry can\'t be loaded: not attached', () => {
    assert.deepEqual(said([photo('a', {}, { load_failed: true })], [debit('l1', 44)]), ['a none: l1'])
  })
})

describe('what is never attached, and why', () => {
  test('a debit that has a Beleg, is skipped or booked, and which; a booked twin leaves the photo open', () => {
    const has = debit('l1', 44, { state: 'has_receipt', beleg: true })
    const skipped = debit('l1', 44, { state: 'skipped' })
    assert.deepEqual(said([photo('a')], [has]), ['a has_beleg: l1'])
    assert.deepEqual(said([photo('a')], [skipped]), ['a skipped: l1'])
    const bill = { read: { amount: 40 }, photo: { tip: null, paid_total: null } }
    assert.deepEqual([has, skipped].map(d => said([photo('a', bill)], [d])[0]), ['a has_beleg: l1', 'a skipped: l1'])
    // Another day's, one without a card stamp, or a free one that may be it: not said
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { state: 'has_receipt', beleg: true, stamp: '20.11. 13:05' })]), ['a none: '])
    assert.deepEqual(said([photo('a')], [{ ...plain('l1', 44, '20.11.2026'), state: 'has_receipt', beleg: true }]), ['a none: '])
    assert.deepEqual(said([photo('a')], [has, plain('l2', 44, '20.11.2026')]), ['a no_stamp: l2'])
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { state: 'booked' })]), ['a booked: l1'])
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { state: 'pending' })]), ['a booked: l1'])
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { state: 'booked' }), debit('l2', 44)]), ['a several: l2'])
    // Taken off it before: that debit is not its own, whatever became of it
    for (const state of ['has_receipt', 'skipped', 'booked'] as const) assert.deepEqual(said([photo('a', { not_lines: ['l1'] })], [debit('l1', 44, { state })]), ['a none: '], state)
    // A booked one with its Beleg is no rival
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { state: 'booked', beleg: true }), debit('l2', 44)]), ['a→l2 card'])
  })
  test('photographed twice, and another shop\'s debit is the same that day: the second photo is offered it, not attached', () => {
    const other = debit('l2', 44, { stamp: '19.11. 17:40', payee: 'BEISPIELSHOP\\\\WIEN\\1110' })
    // No tip on the bill, as in a shop
    const plainBill = { is_restaurant: false, bill: 44, tip: null, paid_total: null }
    for (const p of [plainBill, { ...plainBill, is_restaurant: true }, {}]) {
      const second = photo('b', { photo: p })
      const its = (o: Partial<DropCandidate>) => said([second], [debit('l1', 44, o), other])
      for (const o of [{ state: 'has_receipt', beleg: true }, { state: 'booked', beleg: true }, { state: 'skipped' }] as const) assert.deepEqual(its(o), ['b several: l2'], JSON.stringify([p, o]))
      // Another amount or day of its merchant is no other one: attached under the operator's name as before
      assert.deepEqual(said([second], [debit('l1', 12, { state: 'has_receipt', beleg: true }), other]), ['b→l2 card'])
      assert.deepEqual(said([second], [debit('l1', 44, { stamp: '18.11. 20:15', state: 'has_receipt', beleg: true }), other]), ['b→l2 card'])
      // Neither is a third shop's, nor the one the owner took the photo off
      assert.deepEqual(said([second], [debit('l1', 44, { payee: 'MUSTERTAXI\\\\WIEN\\1020', state: 'has_receipt', beleg: true }), other]), ['b→l2 card'])
      assert.deepEqual(said([photo('b', { photo: p, not_lines: ['l1'] })], [debit('l1', 44, { state: 'has_receipt', beleg: true }), other]), ['b→l2 card'])
    }
  })
  test('a photo a line has already takes no part', () => {
    assert.deepEqual(said([photo('a'), photo('b', {}, { line: { id: 'l9', label: 'Musterwirt' } })], [debit('l1', 44)]), ['a→l1 card'])
  })
  test('paid in cash, by what the bill says of the payment', () => {
    for (const o of [{ cash_given: 50 }, { change: 6 }, { payment_words: 'BAR' }, { payment_words: 'Barzahlung EUR' }]) {
      assert.deepEqual(said([photo('a', { photo: o })], [debit('l1', 44)]), ['a cash: l1'], JSON.stringify(o))
    }
    for (const payment_words of ['bargeldlos', 'Barista Karte', null]) assert.deepEqual(said([photo('a', { photo: { payment_words } })], [debit('l1', 44)]), ['a→l1 card'])
  })
  test('removed from the line before: offered, never put back', () => {
    assert.deepEqual(said([photo('a', { not_lines: ['l1'] })], [debit('l1', 44)]), ['a removed: l1'])
    assert.deepEqual(said([photo('a', { not_lines: ['l1'] })], [debit('l1', 44), debit('l2', 44)]), ['a→l2 card'])
  })
  test('no card stamp: offered within 7 days of the bank\'s date', () => {
    assert.deepEqual(said([photo('a')], [plain('l1', 44, '26.11.2026')]), ['a no_stamp: l1'])
    assert.deepEqual(said([photo('a')], [plain('l1', 44, '27.11.2026')]), ['a none: '])
  })
  test('a card slip, a credit note, an order: offered at most', () => {
    assert.deepEqual(said([photo('a', { photo: { card_slip_only: true } })], [debit('l1', 44)]), ['a none: l1'])
    for (const document_type of ['credit_note', 'order_confirmation', 'reminder', 'delivery_note', 'quote'] as const) {
      assert.deepEqual(said([photo('a', { read: { document_type } })], [debit('l1', 44)]), ['a none: l1'], document_type)
    }
  })
  test('another currency only against the card stamp\'s amount, never the euros', () => {
    const pounds = { read: { currency: 'GBP', foreign_total: 44, amount: null }, photo: { bill: null, tip: null, paid_total: null } }
    const typed = { ...pounds, entry: { currency: 'GBP', bill: 44, tip: null, paid: null } }
    const seen = { ...pounds, entry: { currency: 'GBP', bill: null, tip: null, paid: null } }
    for (const o of [pounds, typed, seen]) {
      assert.deepEqual(said([photo('a', o)], [debit('l1', 44)]), ['a none: '])
      assert.deepEqual(said([photo('a', o)], [debit('l1', 51.3, { at: 'POS 44,00 GBP K002' })]), ['a→l1 card'])
      assert.deepEqual(said([photo('a', o)], [debit('l1', 51.3, { at: 'POS 44,00 USD K002' })]), ['a none: '])
    }
    // Nor a euro bill against a debit made in another currency: offered at most
    assert.deepEqual(said([photo('a')], [debit('l1', 44, { at: 'POS 38,00 GBP K002' })]), ['a none: l1'])
  })
})

test('at most five lines are offered, the nearest day first; the same whatever the order', () => {
  const near = ['20.11.2026', '19.11.2026', '22.11.2026', '21.11.2026', '24.11.2026', '23.11.2026'].map((d, i) => plain(`l${i}`, 44, d))
  assert.deepEqual(said([photo('a')], near), ['a no_stamp: l1,l0,l3,l2,l5'])
  assert.deepEqual(said([photo('a')], [...near].reverse()), said([photo('a')], near))
  assert.deepEqual(matchPhotos([], near), { pairs: [], open: [] })
})
