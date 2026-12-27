import './owner'
// Job 2: the form for a card receipt photographed on the phone (lib/expenses/receipt-form.ts): what the
// owner entered stays, what they did not see is not confirmed as seen, and „Passt“ is grey while
// something is missing. Every entry it makes is one the server takes. Made-up receipts and names only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  accountChoices, edit, formView, offeredChips, pickRate, putAway, sameEntry, startForm, takeChip, toEntry, withReading, SETTLE_MS, type EntryBody, type FormState,
} from '../receipt-form'
import { parseReceiptEntry, type AccountChip, type InboxPhoto } from '../receipt-data'
import type { PhotoRead, ReceiptEntry } from '@/types'

const SHA = 'a'.repeat(64)
const T = 1_800_000_000_000
const LATER = T + 1500
const line = (vat_percent: number, amount_gross: number, label = '') => ({ label, vat_percent, amount_gross })
const photo = (o: Partial<PhotoRead> = {}): PhotoRead => ({
  merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: 4, paid_total: 44, cash_given: null, change: null, payment_words: 'Visa',
  card_slip_only: false, vat_lines: [line(10, 27.5, 'Speisen'), line(20, 12.5, 'Getränke')], vat_unread: false, ...o,
})
const item = (o: Partial<PhotoRead> = {}, more: Partial<InboxPhoto> = {}): InboxPhoto => ({
  path: 'inbox/0000aaaa0000aaaa-foto-karte.jpg', name: 'foto-karte.jpg', added: '2026-12-03T21:00:00Z', sha256: SHA, unread: null, data: null, chips: [],
  read: { amount: 44, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-03', vatin: null, document_type: 'receipt' },
  photo: photo(o), ...more,
})
const SHOP: Partial<PhotoRead> = { merchant: 'Musterpapier', is_restaurant: false, bill: 18.9, tip: null, paid_total: null, vat_lines: [line(20, 18.9)] }
const unread = (more: Partial<InboxPhoto> = {}) => item({}, { read: null, photo: null, unread: 'failed', ...more })
const stored = (e: EntryBody): Partial<InboxPhoto> => ({ data: { v: 1, sha256: SHA, not_lines: [], entry: { ...e, at: '2026-12-03T21:05:00Z' } } })
const rule = (o: Partial<AccountChip> = {}): AccountChip => ({ account: 'Büromaterial', ba_amount: 60, ba_tax: 100, from: 'rule', title: 'Papier 12/2026', ...o })
const view = (s: FormState, i: InboxPhoto | null, now = LATER, reading = false) => formView(s, i, reading, now)
// What is sent, and that the server takes it as it is
const sent = (s: FormState, confirmed = true): EntryBody => {
  const e = toEntry(s, confirmed)
  assert.deepEqual(parseReceiptEntry(e), e)
  return e
}

describe('the reading and what the owner entered', () => {
  test('a restaurant as read: rates, tip and total filled in, Besprechungskosten at 50 %; „Passt“ takes it as shown', () => {
    const s = startForm(item(), T)
    assert.deepEqual(sent(s), {
      confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-12-03', currency: 'EUR', bill: 40, tip: 4, paid: 44,
      rates: [{ percent: 10, gross: 27.5, label: 'Speisen' }, { percent: 20, gross: 12.5, label: 'Getränke' }],
      with: '', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false,
    })
    const v = view(edit(s, 'with', 'Anna Muster'), item())
    assert.deepEqual([v.mode, v.canConfirm, v.who, v.tips, v.what, v.title?.title], ['meal', true, true, true, false, 'Besprechungskosten - Anna Muster – Dezember 2026'])
  })
  test('name and tip typed first survive the reading, and the total follows the tip', () => {
    const s = withReading(edit(edit(startForm(null, T), 'with', 'Anna Muster'), 'tip', 5), item(), T)
    assert.deepEqual([s.values.with, s.values.tip, s.values.paid, s.values.merchant], ['Anna Muster', 5, 45, 'Musterwirt'])
    const paid = withReading(edit(startForm(null, T), 'paid', 46), item(), T)
    assert.deepEqual([paid.values.tip, paid.values.paid], [6, 46])
    const other = withReading(edit(edit(startForm(null, T), 'merchant', 'Wirt am Eck'), 'date', '2026-12-02'), item(), T)
    assert.deepEqual([other.values.merchant, other.values.date], ['Wirt am Eck', '2026-12-02'])
    const bill = withReading(edit(startForm(null, T), 'bill', 18.5), item({ ...SHOP, paid_total: 18.9 }), T)
    assert.deepEqual([bill.values.bill, bill.values.rates, bill.values.paid], [18.5, [{ percent: 20, gross: 18.5, label: '' }], null])
  })
  test('a second answer of the same photo changes nothing, not even when it was seen', () => {
    const s = startForm(item(), T)
    assert.equal(withReading(s, item({ bill: 41 }), LATER), s)
  })
  test('early „Passt“: amounts not seen, what was not entered left to the reading; a name makes it a meal', () => {
    const s = edit(startForm(null, T), 'with', 'Anna Muster')
    assert.equal(formView(s, null, true, T).canConfirm, true)
    assert.deepEqual(sent(s), {
      confirmed: true, amounts_seen: false, merchant: null, date: null, currency: null, bill: null, tip: null, paid: null, rates: null,
      with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false,
    })
    assert.equal(sent(edit(s, 'with', '')).account, '')
    // Then opened with the reading: filled in, to be confirmed again
    const again = startForm(item({}, stored(sent(s))), T)
    assert.deepEqual([again.values.with, again.values.bill, sent(again).amounts_seen, again.baseAt], ['Anna Muster', 40, true, '2026-12-03T21:05:00Z'])
  })
  test('all of it typed without a reading counts as seen; part of it does not', () => {
    let s = pickRate(edit(edit(startForm(null, T), 'date', '2026-12-04'), 'bill', 18.9), 20)
    assert.deepEqual([sent(s).amounts_seen, sent(s).rates], [true, [{ percent: 20, gross: 18.9, label: '' }]])
    s = edit(s, 'date', null)
    assert.deepEqual([sent(s).amounts_seen, sent(s).bill], [false, 18.9])
  })
  test('figures the server refuses are cut, merged or left out', () => {
    const s = startForm(item({ merchant: 'M'.repeat(300), bill: 45, tip: null, paid_total: null, vat_lines: [line(20, 50.004, 'x'.repeat(150)), line(20, -5, 'Rabatt')] }), T)
    const e = sent(s)
    assert.deepEqual([e.merchant?.length, e.rates?.[0].gross, e.rates?.[0].label.length, view(s, item()).canConfirm], [120, 45, 100, true])
    for (const bad of [-5, 2_000_000]) assert.equal(sent(edit(s, 'bill', bad)).bill, null)
    assert.equal(sent(edit(s, 'tip', -1)).tip, null)
    assert.equal(sent(startForm(item({ bill: -20, tip: null, paid_total: null, vat_lines: [line(20, -20)] }), T)).bill, null)
  })
})

describe('„Passt“', () => {
  test('grey for the first second the amounts are there: a tap on its way was not for them', () => {
    const s = withReading(edit(startForm(null, T), 'with', 'Anna Muster'), item(), T)
    const at = (now: number) => { const v = view(s, item(), now); return [v.settled, v.canConfirm] }
    assert.deepEqual([at(T + 300), at(T + SETTLE_MS - 1), at(T + SETTLE_MS), at(LATER)], [[false, false], [false, false], [true, true], [true, true]])
  })
  test('not readable: grey until date, total and rate are typed; only while it is being read the rest may be missing', () => {
    let s = edit(startForm(unread(), T), 'merchant', 'Musterpapier')
    assert.deepEqual([view(s, unread()).mode, view(s, unread()).canConfirm, view(s, unread()).problems, view(s, unread()).rate], ['unread', false, ['date', 'total', 'rate'], 'ask'])
    assert.deepEqual([view(s, null, LATER, true).mode, view(s, null, LATER, true).canConfirm], ['reading', true])
    s = pickRate(edit(s, 'date', '2026-12-04'), 20)
    assert.deepEqual(view(s, unread()).problems, ['total', 'rate'])
    s = edit(edit(s, 'bill', 1), 'bill', 18.9)
    assert.deepEqual([view(s, unread()).canConfirm, sent(s).rates, sent(s).amounts_seen], [true, [{ percent: 20, gross: 18.9, label: '' }], true])
  })
  test('a day to come: said, as it would wait for that day’s statement; tomorrow may be today where the phone is', () => {
    // T is 15 January 2027, 08:00 UTC
    const at = (date: string) => { const s = edit(startForm(item(), T), 'date', date); return [view(s, item()).problems, view(s, item()).canConfirm] }
    assert.deepEqual([at('2027-11-19'), at('2027-01-17'), at('2027-01-16'), at('2027-01-15')], [[['future'], false], [['future'], false], [[], true], [[], true]])
    const early = edit(startForm(null, T), 'date', '2027-11-19')
    assert.equal(view(early, null, LATER, true).canConfirm, false)
  })
  test('what was typed before the reading and does not add up holds it at once', () => {
    const s = edit(pickRate(edit(startForm(null, T), 'bill', 40), 20), 'rates', [{ percent: 20, gross: 30, label: '' }])
    assert.equal(view(s, null, LATER, true).canConfirm, false)
  })
  test('fuel, parking, toll: grey until it was a rental car, then one line without a rate', () => {
    const fuel = item({ ...SHOP, car_cost: 'running' })
    const s = startForm(fuel, T)
    assert.deepEqual([view(s, fuel).mode, view(s, fuel).canConfirm, view(s, fuel).what], ['car', false, false])
    const rental = edit(s, 'rental', true)
    assert.deepEqual([view(rental, fuel).canConfirm, sent(rental).rental, sent(rental).rates, sent(edit(rental, 'rental', false)).rates?.length], [true, true, null, 1])
    assert.equal(startForm(item({ ...SHOP, car_cost: 'rental' }), T).values.rental, true)
  })
  test('only a card slip: 0 %, no rate to choose', () => {
    const slip = item({ card_slip_only: true, vat_lines: [], tip: null, paid_total: null, bill: 44 })
    const s = startForm(slip, T)
    assert.deepEqual([view(s, slip).mode, view(s, slip).rate, sent(s).rates], ['slip', null, [{ percent: 0, gross: 44, label: '' }]])
  })
})

describe('tip and total', () => {
  const start = (o: Partial<PhotoRead>) => { const s = startForm(item(o), T); return [s.values.tip, s.values.paid, s.tipOffer] }
  test('a tip of 4 on 40 is filled in, one of 12 or without a bill only offered', () => {
    assert.deepEqual(start({ paid_total: null }), [4, 44, null])
    assert.deepEqual(start({ tip: 12, paid_total: null }), [null, null, 12])
    assert.deepEqual(start({ bill: null, paid_total: null }), [null, null, 4])
    const taken = edit(startForm(item({ tip: 12, paid_total: null }), T), 'tip', 12)
    assert.deepEqual([taken.values.paid, taken.tipOffer], [52, null])
  })
  test('only the paid total is printed: a restaurant’s tip is worked out, a shop’s only offered; the bill again says nothing', () => {
    assert.deepEqual(start({ tip: null }), [4, 44, null])
    assert.deepEqual(start({ tip: null, paid_total: 60 }), [null, null, 20])
    assert.deepEqual(start({ tip: null, is_restaurant: false }), [null, null, 4])
    assert.deepEqual(start({ tip: null, paid_total: 40 }), [null, null, null])
    assert.deepEqual(start({ tip: null, paid_total: 40.01 }), [null, 40.01, null])
  })
  test('each follows the other, and the one entered stays when the bill is typed digit by digit', () => {
    const s = edit(startForm(item({ tip: null, paid_total: null }), T), 'paid', 44)
    assert.deepEqual([s.values.tip, s.values.paid], [4, 44])
    const b = edit(edit(s, 'bill', 4), 'bill', 42)
    assert.deepEqual([b.values.tip, b.values.paid], [2, 44])
    const t = edit(edit(edit(s, 'tip', 3), 'bill', 5), 'bill', 50)
    assert.deepEqual([t.values.tip, t.values.paid], [3, 53])
  })
  test('a tip read and taken out by the owner does not come back with the draft', () => {
    const s = edit(startForm(item(), T), 'tip', null)
    const draft = sent(s, false)
    assert.deepEqual([draft.tip, draft.bill], [0, null])
    const again = startForm(item({}, stored(draft)), T)
    assert.deepEqual([again.values.tip, again.values.paid, sent(again).tip], [null, null, null])
  })
  test('what was confirmed to the cent opens as it was', () => {
    const e = { ...sent(startForm(item(), T)), paid: 44.01 }
    assert.ok(sameEntry(sent(startForm(item({}, stored(e)), T)), e))
  })
})

describe('rates', () => {
  const partial = item({ vat_lines: [line(10, 27.5, 'Speisen')], vat_unread: true, tip: null, paid_total: null })
  test('27,50 of 40,00 read at 10 %: 20 % is for the 12,50 left; another tap is for the same rest', () => {
    const s = startForm(partial, T)
    assert.deepEqual([view(s, partial).problems, view(s, partial).rate], [['sum'], 'ask'])
    const rates = (x: FormState) => x.values.rates?.map(r => `${r.gross} ${r.percent}%`)
    const p = pickRate(s, 20)
    assert.deepEqual([rates(p), view(p, partial).canConfirm], [['27.5 10%', '12.5 20%'], true])
    assert.deepEqual([rates(pickRate(p, 13)), rates(edit(p, 'bill', 50))], [['27.5 10%', '12.5 13%'], ['27.5 10%', '22.5 20%']])
    assert.deepEqual(rates(edit(p, 'rates', [{ percent: 10, gross: 30, label: '' }])), ['30 10%'])
  })
  test('the bill was misread, not its rates: corrected, they are back as read and none is asked for', () => {
    const misread = item({ bill: 44, tip: null, paid_total: null })
    const s = startForm(misread, T)
    assert.equal(view(s, misread).rate, 'ask')
    const both = [{ percent: 10, gross: 27.5, label: 'Speisen' }, { percent: 20, gross: 12.5, label: 'Getränke' }]
    // Right away, or once the 4,00 too much had been given a rate; typed digit by digit
    for (const from of [s, pickRate(s, 0), pickRate(s, 20)]) {
      const e = edit(edit(from, 'bill', 4), 'bill', 40)
      assert.deepEqual([view(e, misread).rate, e.pick, sent(e).rates, view(e, misread).canConfirm], ['change', null, both, true])
    }
    // Another bill is asked for again, and one rate read stays the answer for the rest of it
    assert.deepEqual(edit(pickRate(s, 20), 'bill', 45).values.rates?.map(r => r.gross), [27.5, 17.5])
    assert.notEqual(edit(pickRate(startForm(partial, T), 20), 'bill', 27.5).pick, null)
  })
  test('a line read too much is emptied: the others make up the bill as they are; one below zero is still a mistake', () => {
    const deposit = item({ vat_lines: [line(10, 27.5, 'Speisen'), line(20, 12.5, 'Getränke'), line(0, 4, 'Pfand')], tip: null, paid_total: null })
    const s = startForm(deposit, T)
    assert.deepEqual(view(s, deposit).problems, ['sum'])
    const at = (gross: number) => edit(s, 'rates', s.values.rates!.map((r, i) => (i === 2 ? { ...r, gross } : r)))
    const e = at(0)
    assert.deepEqual([view(e, deposit).problems, view(e, deposit).canConfirm, view(e, deposit).rate], [[], true, 'change'])
    assert.deepEqual(sent(e).rates?.map(r => [r.percent, r.gross]), [[10, 27.5], [20, 12.5]])
    // Its field stays: it may be filled in again
    assert.equal(e.values.rates?.length, 3)
    assert.deepEqual([view(at(-4), deposit).canConfirm, view(at(3), deposit).problems], [false, ['sum']])
    assert.deepEqual(view(edit(s, 'rates', [{ percent: 20, gross: 0, label: '' }]), deposit).problems, ['rate', 'sum'])
  })
  test('bottles given back at 0 %: off the highest rate that holds them, and no rate is asked for', () => {
    const at = (...vat_lines: ReturnType<typeof line>[]) => {
      const i = item({ ...SHOP, bill: vat_lines.reduce((sum, l) => sum + Math.round(l.amount_gross * 100), 0) / 100, vat_lines })
      const s = startForm(i, T)
      return [view(s, i).problems, sent(s).rates?.map(r => [r.percent, r.gross, r.label])]
    }
    assert.deepEqual(at(line(10, 14.2, 'Getränke'), line(20, 7.8, 'Reinigung'), line(0, -0.5, 'Pfand retour')), [[], [[10, 14.2, 'Getränke'], [20, 7.3, 'Reinigung, Pfand retour']]])
    assert.deepEqual(at(line(10, 14.2), line(20, 0.4), line(0, -0.5)), [[], [[10, 13.7, ''], [20, 0.4, '']]])
    assert.deepEqual(at(line(20, 30), line(0, -10, 'Gutschein')), [[], [[20, 20, 'Gutschein']]])
    // Below zero at another rate, or more given back than bought: still the owner's to look at
    assert.deepEqual(at(line(10, 14.2), line(20, -2))[0], ['rate'])
    assert.deepEqual(at(line(20, 1), line(0, -3)).at(0), ['total', 'rate'])
  })
  test('no rate read: grey, then all of the bill; the one rate follows the bill', () => {
    const none = item({ ...SHOP, vat_lines: [] })
    const s = startForm(none, T)
    assert.deepEqual([view(s, none).problems, view(pickRate(s, 20), none).canConfirm], [['rate'], true])
    assert.deepEqual(edit(startForm(item(SHOP), T), 'bill', 19.8).values.rates, [{ percent: 20, gross: 19.8, label: '' }])
  })
  test('a foreign bill in euros: 0 % over all of it; at a rate misread the owner can name an Austrian one', () => {
    for (const o of [{ country: 'DE' }, { country: null, vat_lines: [line(19, 40)] }]) {
      const i = item({ ...o, tip: null, paid_total: null })
      const s = startForm(i, T)
      assert.deepEqual([view(s, i).mode, view(s, i).canConfirm, sent(s).rates, sent(s).bill], ['foreign', true, [{ percent: 0, gross: 40, label: '' }], 40])
    }
    const uid = item({ tip: null, paid_total: null, country: null }, { read: { ...item().read!, vatin: 'DE123456789' } })
    assert.deepEqual([view(startForm(uid, T), uid).mode, view(startForm(uid, T), uid).rate], ['foreign', null])
    const misread = item({ tip: null, paid_total: null, vat_lines: [line(19, 40)] })
    const s = pickRate(startForm(misread, T), 20)
    assert.deepEqual([view(s, misread).mode, view(s, misread).canConfirm, sent(s).rates], ['meal', true, [{ percent: 20, gross: 40, label: '' }]])
  })
  test('another currency: no amounts, only the date is needed', () => {
    const usd = (date: string | null) => item(
      { bill: null, tip: null, paid_total: null, country: 'US', vat_lines: [line(8, 0)] },
      { read: { ...item().read!, amount: null, currency: 'USD', foreign_total: 25, date } })
    const s = startForm(usd('2026-12-03'), T)
    const e = sent(s)
    assert.deepEqual([view(s, usd('2026-12-03')).mode, view(s, usd('2026-12-03')).canConfirm, e.currency, e.bill, e.rates], ['foreign', true, 'USD', null, null])
    assert.deepEqual(view(startForm(usd(null), T), usd(null)).problems, ['date'])
  })
})

describe('the Steuerkonto and the title', () => {
  test('exactly one rule is taken, also for a restaurant; of two none', () => {
    const one = startForm(item({}, { chips: [rule(), rule({ from: 'earlier', account: 'Fachliteratur', title: undefined })] }), T)
    assert.deepEqual([one.values.account, one.values.ba_amount], ['Büromaterial', 60])
    const two = { chips: [rule(), rule({ account: 'Fachliteratur' })] }
    assert.equal(startForm(item({}, two), T).values.account, 'Besprechungskosten')
    assert.equal(view(startForm(item({}, two), T), item({}, two)).what, true)
    assert.equal(startForm(item(SHOP, two), T).values.account, '')
    const chosen = takeChip(startForm(null, T), rule({ account: 'Fachliteratur' }))
    assert.equal(withReading(chosen, item(), T).values.account, 'Fachliteratur')
  })
  test('a rule’s title is sent, in the receipt’s month and cut to 50; a typed one wins; else none is sent', () => {
    const withRule = item(SHOP, { chips: [rule()] })
    const s = startForm(withRule, T)
    assert.deepEqual([sent(s).title, view(s, withRule).title?.title], ['Papier 12/2026', 'Papier 12/2026'])
    assert.equal(sent(edit(edit(s, 'date', null), 'date', '2026-11-30')).title, 'Papier 11/2026')
    assert.equal(sent(startForm(item(SHOP, { chips: [rule({ title: 'x'.repeat(60) })] }), T)).title.length, 50)
    assert.equal(sent(edit(s, 'title', 'Druckerpapier')).title, 'Druckerpapier')
    const shop = startForm(item(SHOP), T)
    assert.deepEqual([sent(shop).title, view(shop, item(SHOP)).title?.title], ['', 'Musterpapier – Dezember 2026'])
    assert.equal(sent(startForm(item({}, { chips: [rule({ account: 'Besprechungskosten' })] }), T)).title, '')
  })
  test('the rule’s title it was saved with goes when another account is chosen', () => {
    const chips = [rule()]
    const again = startForm(item(SHOP, { chips, ...stored(sent(startForm(item(SHOP, { chips }), T))) }), T)
    assert.deepEqual([sent(again).title, sent(takeChip(again, rule({ from: 'earlier', account: 'Telefon', title: undefined }))).title], ['Papier 12/2026', ''])
  })
  test('the chips offered: the photo’s, Besprechungskosten where it can be a meal, the one found under „Anderes …“', () => {
    const names = (s: FormState, i: InboxPhoto | null) => offeredChips(s, i).map(c => `${c.chosen ? '✓' : ''}${c.chip.account}`)
    const chips = [rule(), rule({ account: 'Fachliteratur', from: 'earlier', title: undefined })]
    assert.deepEqual(names(startForm(item(SHOP, { chips }), T), item(SHOP, { chips })), ['✓Büromaterial', 'Fachliteratur'])
    assert.deepEqual(names(startForm(null, T), null), [])
    assert.deepEqual(names(edit(startForm(null, T), 'with', 'Anna'), null), ['✓Besprechungskosten'])
    assert.deepEqual(names(startForm(unread(), T), unread()), ['Besprechungskosten'])
    const other = takeChip(startForm(item(SHOP, { chips }), T), { account: 'Telefon', ba_amount: 60, ba_tax: 60, from: 'earlier' })
    assert.deepEqual(names(other, item(SHOP, { chips })), ['Büromaterial', 'Fachliteratur', '✓Telefon'])
  })
  test('a private share: BA USt goes with BA Betrag while it is typed, unless it was set apart; a meal keeps its 100', () => {
    const typed = (s: FormState, ...shares: number[]) => { const v = sent(shares.reduce((x, n) => edit(x, 'ba_amount', n), s)); return [v.ba_amount, v.ba_tax] }
    const shop = startForm(item(SHOP), T)
    assert.deepEqual([typed(shop, 6, 60), typed(takeChip(shop, { account: 'Telefon', ba_amount: 100, ba_tax: 100, from: 'earlier' }), 6, 60)], [[60, 60], [60, 60]])
    assert.deepEqual(typed(edit(edit(shop, 'ba_amount', 60), 'ba_tax', 100), 7, 70), [70, 100])
    assert.deepEqual([typed(startForm(item(), T), 3, 30), typed(startForm(item(), T), 0), typed(startForm(item(), T), 0, 5, 50)], [[30, 100], [0, 0], [50, 100]])
    // Typed before the reading, it stays
    assert.deepEqual(typed(withReading(edit(startForm(null, T), 'ba_amount', 60), item(SHOP), T)), [60, 60])
  })
  test('„Anderes …“: no Privatentnahmen, Bookamat’s fixed values, a meal at 50 %', () => {
    const taxes = undefined
    assert.deepEqual(accountChoices({ cost_accounts: [
      { id: 1, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: taxes, deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
      { id: 2, name: 'Telefon', purchasetaxaccounts: taxes, deductibility_tax_percent: null, deductibility_amount_percent: '50.00' },
      { id: 3, name: 'Büromaterial', purchasetaxaccounts: taxes }, { id: 4, name: 'Besprechungskosten', purchasetaxaccounts: taxes },
    ] }), [
      { account: 'Telefon', ba_amount: 50, ba_tax: 100 }, { account: 'Büromaterial', ba_amount: 100, ba_tax: 100 }, { account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100 },
    ])
  })
})

describe('put away without „Passt“', () => {
  test('nothing changed: nothing sent; changed: a draft of what the owner entered, once', () => {
    const s = startForm(item(), T)
    assert.deepEqual(putAway(s, null), {})
    const changed = edit(s, 'with', 'Anna Muster')
    const { send, keep } = putAway(changed, null)
    assert.deepEqual([send?.confirmed, send?.amounts_seen, send?.with, send?.bill, send?.account, keep], [false, false, 'Anna Muster', null, '', undefined])
    assert.deepEqual(putAway(changed, send!), {})
    // Typed and deleted again: nothing, but the draft it was in must go
    const deleted = edit(edit(s, 'with', 'Anna'), 'with', '')
    assert.deepEqual([putAway(deleted, null), putAway(deleted, send!).send?.with], [{}, ''])
  })
  test('an entry the owner confirmed is never replaced: the change stays on the device and opens again', () => {
    const e: ReceiptEntry = { ...sent(startForm(item(), T)), at: '2026-12-03T21:05:00Z' }
    const here = item({}, stored(e))
    const out = putAway(edit(startForm(here, T), 'tip', null), e)
    assert.deepEqual(Object.keys(out), ['keep'])
    const again = startForm(here, T, out.keep)
    assert.deepEqual([again.values.tip, again.values.paid, again.values.bill, again.dirty, again.baseAt], [null, null, 40, true, e.at])
    assert.deepEqual(putAway(again, e), out)
    // Changed and changed back is no change, also where the amounts were not seen
    assert.deepEqual(putAway(edit(edit(startForm(here, T), 'tip', 5), 'tip', 4), e), {})
    const early = sent(edit(startForm(null, T), 'with', 'Anna'))
    const open = startForm(item({}, stored(early)), T)
    assert.deepEqual([putAway(edit(edit(open, 'with', 'Ben'), 'with', 'Anna'), early), putAway(edit(open, 'with', 'Ben'), early).keep?.with], [{}, 'Ben'])
    // „Zurücksetzen“
    assert.deepEqual([startForm(here, T).values.tip, startForm(here, T).dirty], [4, false])
  })
  test('„Passt“ before the reading and closed: nothing changed, also once the reading is there; another account did', () => {
    const typed = edit(startForm(null, T), 'with', 'Anna Muster')
    const early = toEntry(typed, true)
    assert.deepEqual([early.account, early.amounts_seen], ['Besprechungskosten', false])
    assert.deepEqual([putAway(typed, early), putAway(withReading(typed, item(), LATER), early)], [{}, {}])
    assert.equal(putAway(edit(typed, 'account', 'Büromaterial'), early).keep?.account, 'Büromaterial')
  })
  test('the same entry, whenever it was saved; any field that differs is another', () => {
    const e = sent(startForm(item(), T))
    assert.equal(sameEntry({ ...e, at: 'x' } as EntryBody, e), true)
    for (const o of [{ tip: 5 }, { with: 'Ben' }, { confirmed: false }, { rates: null }, { rates: [{ percent: 10, gross: 1, label: '' }] }]) assert.equal(sameEntry({ ...e, ...o }, e), false)
  })
})
