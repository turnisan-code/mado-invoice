import './owner'
// A receipt paid in cash on the phone: the same form as a card receipt's with „Bar“ chosen, what it needs
// before it can be booked, and that no statement line ever takes it. Made-up receipts and names only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { chargedIn, edit, formView, payBy, pickRate, putAway, sameEntry, startForm, takeChip, toEntry, withReading, type EntryBody, type FormState } from '../receipt-form'
import { parseReceiptEntry, type InboxPhoto } from '../receipt-data'
import { groupReceipts, type ListItem } from '../receipt-list'
import { matchPhotos, paidBy, type MatchAnswer } from '../photo-match'
import { transactionOfCells } from '../csv-parser'
import type { DropCandidate } from '../drop-match'
import { counts } from '@/components/receipts/dashboard-line'
import { pageItems } from '@/components/receipts/page-items'
import type { LocalPhoto } from '@/components/receipts/saves'
import type { PhotoRead, ReceiptEntry } from '@/types'

const SHA = 'a'.repeat(64)
const T = 1_800_000_000_000
const LATER = T + 1500
const line = (vat_percent: number, amount_gross: number, label = '') => ({ label, vat_percent, amount_gross })
const photo = (o: Partial<PhotoRead> = {}): PhotoRead => ({
  merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: null, paid_total: null, cash_given: null, change: null, payment_words: null,
  card_slip_only: false, vat_lines: [line(10, 27.5, 'Speisen'), line(20, 12.5, 'Getränke')], vat_unread: false, ...o,
})
const item = (o: Partial<PhotoRead> = {}, more: Partial<InboxPhoto> = {}): InboxPhoto => ({
  path: 'inbox/0000aaaa0000aaaa-foto-karte.jpg', name: 'foto-karte.jpg', added: '2026-12-03T13:00:00Z', sha256: SHA, unread: null, data: null, chips: [],
  read: { amount: 40, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-03', vatin: null, document_type: 'receipt' },
  photo: photo(o), ...more,
})
const SHOP: Partial<PhotoRead> = { merchant: 'Musterpapier', is_restaurant: false, bill: 18.9, vat_lines: [line(20, 18.9)] }
const FORINT = (o: Partial<PhotoRead> = {}) => item({ bill: null, vat_lines: [], country: 'HU', merchant: 'Minta Vendéglő', ...o }, {
  read: { amount: null, amount_due: null, currency: 'HUF', foreign_total: 12500, invoice_number: null, date: '2026-12-03', vatin: null, document_type: 'receipt' } as InboxPhoto['read'],
})
const stored = (e: EntryBody): Partial<InboxPhoto> => ({ data: { v: 1, sha256: SHA, not_lines: [], entry: { ...e, at: '2026-12-03T13:05:00Z' } } })
const view = (s: FormState, i: InboxPhoto | null, now = LATER, reading = false) => formView(s, i, reading, now)
const sent = (s: FormState, confirmed = true): EntryBody => {
  const e = toEntry(s, confirmed)
  assert.deepEqual(parseReceiptEntry(e), e)
  return e
}
const bar = (i: InboxPhoto | null) => payBy(startForm(i, T), true)
const anna = (s: FormState) => edit(s, 'with', 'Anna Muster')

describe('„Karte“ or „Bar“', () => {
  test('a card receipt’s entry is what it was: „Bar“ leaves nothing behind once taken back', () => {
    const s = anna(startForm(item(), T))
    assert.deepEqual(sent(payBy(payBy(s, true), false)), sent(s))
    assert.ok(!('cash' in sent(s)))
    assert.equal(sent(payBy(s, true)).cash, true)
  })
  test('the server takes „Bar“ or nothing, no other word', () => {
    const e = sent(anna(bar(item())))
    for (const cash of [false, 'bar', 1, null]) assert.equal(parseReceiptEntry({ ...e, cash }), null)
    assert.equal(parseReceiptEntry({ ...e, paid_by: 'bar' }), null)
  })
  test('chosen before anything else is known it is kept: put away, opened again, over the reading', () => {
    const s = bar(null)
    const { send } = putAway(s, null)
    assert.equal(send?.cash, true)
    assert.equal(send?.confirmed, false)
    // Its form opened again and only looked at says nothing new
    const again = startForm(item({}, stored(send!)), T)
    assert.equal(again.values.cash, true)
    assert.deepEqual(putAway(again, { ...send!, at: '' } as ReceiptEntry), {})
    assert.deepEqual(putAway(startForm(null, T, send), send!), {})
    assert.equal(withReading(s, item(), T).values.cash, true)
    // … and taken back it goes too
    assert.equal(putAway(payBy(again, false), send!).send?.cash, undefined)
  })
  test('over a „Passt“ it is a change: kept, until it is booked', () => {
    const e = sent(anna(startForm(item(), T)))
    assert.equal(putAway(payBy(startForm(item({}, stored(e)), T), true), e).keep?.cash, true)
    assert.equal(sameEntry(e, { ...e, cash: true }), false)
  })
  test('„Karte“ tapped where it is chosen, or „Bar“ and back, is no change to a „Passt“', () => {
    // No tip, said with a 0
    const e = sent(anna(edit(startForm(item(), T), 'tip', 0)))
    const again = startForm(item({}, stored(e)), T)
    assert.deepEqual(putAway(payBy(again, false), e), {})
    assert.deepEqual(putAway(payBy(payBy(again, true), false), e), {})
    // A rule made since then has a title for the Steuerkonto
    const shop = sent(takeChip(startForm(item(SHOP), T), { account: 'Büromaterial', ba_amount: 100, ba_tax: 100, from: 'earlier' }))
    const rule = { account: 'Büromaterial', ba_amount: 100, ba_tax: 100, from: 'rule' as const, title: 'Papier Dezember 2026' }
    assert.deepEqual(putAway(payBy(startForm(item(SHOP, { ...stored(shop), chips: [rule] }), T), false), shop), {})
  })
})

describe('„44,00 € bar buchen“', () => {
  test('grey until Mado read the photo: it books what is shown', () => {
    const early = anna(bar(null))
    assert.equal(view(early, null, LATER, true).canConfirm, false)
    assert.equal(view(anna(startForm(null, T)), null, LATER, true).canConfirm, true)
    const s = withReading(early, item(), T)
    assert.deepEqual([view(s, item(), T + 300).canConfirm, view(s, item()).canConfirm], [false, true])
  })
  test('a tip not on the bill: one field gives the other, and the button names what was paid', () => {
    const s = anna(bar(item()))
    assert.equal(chargedIn(s), 40)
    assert.deepEqual([chargedIn(edit(s, 'tip', 4)), chargedIn(edit(s, 'paid', 44)), sent(edit(s, 'paid', 44)).tip], [44, 44, 4])
  })
  test('a taxi’s tip misread and emptied: its field stays, also after „Später“', () => {
    const taxi = (more: Partial<InboxPhoto> = {}) => item({ merchant: 'Taxi Muster', is_restaurant: false, bill: 18.4, tip: 1.6, vat_lines: [line(10, 18.4)] }, more)
    const s = edit(bar(taxi()), 'tip', null)
    const again = startForm(taxi(stored(putAway(s, null).send!)), T)
    for (const at of [s, again]) assert.deepEqual([view(at, taxi()).tips, chargedIn(at), chargedIn(edit(at, 'tip', 2))], [true, 18.4, 20.4])
  })
  test('… and one over a quarter, which is only offered, shows where to take it', () => {
    const taxi = item({ merchant: 'Taxi Muster', is_restaurant: false, bill: 18.4, tip: 6, vat_lines: [line(10, 18.4)] })
    assert.deepEqual([bar(taxi).tipOffer, view(bar(taxi), taxi).tips], [6, true])
  })
  test('nobody asks later: a guest or a title of its own, a Steuerkonto, a merchant', () => {
    assert.deepEqual(view(bar(item()), item()).problems, ['with'])
    assert.equal(view(edit(bar(item()), 'title', 'Arbeitsessen Projekt Muster'), item()).canConfirm, true)
    const shop = item(SHOP)
    assert.deepEqual(view(bar(shop), shop).problems, ['account'])
    const office = takeChip(bar(shop), { account: 'Büromaterial', ba_amount: 100, ba_tax: 100, from: 'earlier' })
    assert.equal(view(office, shop).canConfirm, true)
    assert.deepEqual(view(edit(office, 'merchant', null), shop).problems, ['merchant'])
    // None of it keeps „Passt“ grey
    assert.equal(view(payBy(edit(office, 'merchant', null), false), shop).canConfirm, true)
    assert.equal(view(startForm(shop, T), shop).canConfirm, true)
  })
  test('another currency: the euros it cost are typed and kept, for „Bar“ only', () => {
    const huf = FORINT()
    const s = anna(bar(huf))
    assert.deepEqual([view(s, huf).problems, chargedIn(s)], [['euros'], null])
    const typed = edit(s, 'paid', 31.9)
    assert.deepEqual([view(typed, huf).canConfirm, chargedIn(typed), sent(typed).paid, sent(typed).rates], [true, 31.9, 31.9, null])
    assert.equal(sent(payBy(typed, false)).paid, null)
    assert.equal(startForm({ ...huf, ...stored(sent(typed)) }, T).values.paid, 31.9)
  })
  test('not readable: typed by hand, then it can be booked', () => {
    const blank = item({}, { read: null, photo: null, unread: 'failed' })
    let s = edit(edit(edit(bar(blank), 'merchant', 'Musterpapier'), 'date', '2026-12-03'), 'bill', 18.9)
    assert.deepEqual(view(s, blank).problems, ['rate', 'account'])
    s = takeChip(pickRate(s, 20), { account: 'Büromaterial', ba_amount: 100, ba_tax: 100, from: 'earlier' })
    assert.deepEqual([view(s, blank).canConfirm, sent(s).amounts_seen, chargedIn(s)], [true, true, 18.9])
  })
  test('fuel stays grey for „Bar“ too, a rental car does not', () => {
    const fuel = item({ ...SHOP, car_cost: 'running' })
    const s = takeChip(bar(fuel), { account: 'Reisekosten', ba_amount: 100, ba_tax: 100, from: 'earlier' })
    assert.equal(view(s, fuel).canConfirm, false)
    assert.equal(view(edit(s, 'rental', true), fuel).canConfirm, true)
  })
})

describe('no statement line takes it', () => {
  const debit = (id: string, amount: number, state: DropCandidate['state'] = 'free'): DropCandidate => ({
    id, state, label: id, tx: transactionOfCells(['AT611904300234573201', 'Bezahlung Karte MC/000000700|POS 2900 D002 03.12. 13:09|MUSTERWIRT\\\\WIEN\\1020', '04.12.2026', '04.12.2026', `-${amount.toFixed(2).replace('.', ',')}`, 'EUR'])!,
  })
  const card = item({ tip: 4, paid_total: 44 }), paid = sent(anna(edit(bar(item()), 'tip', 4)))
  const at = (p: InboxPhoto, path: string) => ({ ...p, path })
  test('an equal debit is left alone, and to the card receipt beside it', () => {
    assert.equal(matchPhotos([card], [debit('l1', 44)]).pairs.length, 1)
    assert.deepEqual(matchPhotos([{ ...card, ...stored(paid) }], [debit('l1', 44)]), { pairs: [], open: [] })
    // As a card receipt it would be the second photo for one debit
    assert.deepEqual(matchPhotos([at(card, 'b'), { ...at(card, 'a'), ...stored(paid) }], [debit('l1', 44)]).pairs.map(p => p.path), ['b'])
    // … and one without amounts yet holds up nobody
    assert.deepEqual(matchPhotos([at(card, 'b'), { ...at(card, 'a'), read: null, photo: null, ...stored(toEntry(bar(null), false)) }], [debit('l1', 44)]).pairs.map(p => p.path), ['b'])
  })
})

describe('what the bill says of it', () => {
  test('a hint only: the change proves cash, card words or a slip a card; tills print both; other cards are none', () => {
    const of = (payment_words: string | null, o: Partial<PhotoRead> = {}) => paidBy(photo({ payment_words, ...o }))
    for (const w of ['Bar', 'Barzahlung', 'BAR EUR 50,00']) assert.equal(of(w), 'cash', w)
    for (const w of ['Bankomat', 'Bankomatkarte', 'Visa', 'Debit Mastercard', 'Kartenzahlung', 'Kreditkarte / Bar', 'Apple Pay', 'kontaktlos']) assert.equal(of(w), 'card', w)
    for (const w of [null, '', 'Barumsatz', 'Speisekarte', 'Kundenkarte', 'Bonuskarte', 'bargeldlos', 'Gutschein']) assert.equal(of(w), null, String(w))
    assert.deepEqual([of('Kreditkarte / Bar', { change: 10 }), of(null, { cash_given: 50 }), of(null, { card_slip_only: true }), paidBy(null)], ['cash', 'cash', 'card', null])
  })
})

describe('where it stands', () => {
  const li = (path: string, o: Partial<ListItem> = {}, i: Partial<InboxPhoto> = {}): ListItem => ({ path, item: { ...item(), path, ...i }, takenAt: null, local: null, changed: false, ...o })
  const match: MatchAnswer = { pairs: [], open: [{ path: 'a', why: 'cash', lineIds: ['l1'] }, { path: 'b', why: 'none', lineIds: [] }], lines: {}, near: { a: ['l2'] } }
  const group = (list: ListItem[], m: MatchAnswer | null = match) => groupReceipts(list, m, '2026-12-23', true)
  const say = (rs: ReturnType<typeof groupReceipts>['check']) => rs.map(r => `${r.path} ${r.cash}${r.hint ? ` ${r.hint}` : ''}${r.lineIds.length ? ' lines' : ''}`)
  const BOOKED = { state: 'booked' as const, booking: { id: '1001', date: '2026-12-03', amount: 44, title: 'Besprechungskosten - Anna Muster – Dezember 2026' } }
  test('not booked, running, unclear, or without its photo: the owner’s; booked: a list of its own; never „Warten auf den Kontoauszug“', () => {
    const g = group([
      li('a', { cash: true }), li('b', { cash: true }), li('c', { cash: true, local: 'reading' }), { path: 'd', item: null, takenAt: null, local: 'stored', changed: false, cash: true },
      li('e', {}, { cash: { state: 'running' } }), li('f', {}, { cash: { state: 'unclear', look_in: 120 } }), li('g', {}, { cash: { ...BOOKED, photo: false } }), li('h', {}, { cash: { ...BOOKED, photo: true } }),
    ])
    // What the match said of it as a card receipt is gone with the switch
    assert.deepEqual(say(g.check), ['a open', 'b open', 'c open', 'd open', 'e running', 'f unclear', 'g no_photo'])
    assert.deepEqual([say(g.waiting), say(g.booked)], [[], ['h booked']])
  })
  test('the dashboard’s line has a number without the match, as none is asked for only for these', () => {
    const data = { items: [], switch_from: '2026-11-17', newest_booked_on: null, reader: true }
    const g = group([li('a', { cash: true }), li('h', {}, { cash: { ...BOOKED, photo: true } })], null)
    assert.deepEqual(counts(data, false, null, g, []), { check: 1, waiting: 0 })
    assert.equal(counts(data, false, null, group([li('a', { cash: true }), li('z')], null), []), null)
  })
  test('the list knows „Bar“ before the server does: a photo without network, an entry just saved or still to go', () => {
    const local = (o: Partial<LocalPhoto>): LocalPhoto => ({ path: 'p', takenAt: '2026-12-03T13:00:00Z', blob: null, upload: 'ok', sha256: SHA, saved: null, unsent: null, sending: null, saving: false, failed: null, gone: false, safe: true, ...o })
    const draft = { entry: toEntry(bar(null), false), base: null }
    const items = (l: LocalPhoto, server: InboxPhoto[] = []) => pageItems(server, [l], () => null, () => false).list.map(i => i.cash)
    assert.deepEqual(items(local({ upload: 'offline', unsent: draft, sending: draft })), [true])
    assert.deepEqual(items(local({ unsent: draft, sending: draft }), [{ ...item(), path: 'p' }]), [true])
    assert.deepEqual(items(local({ saved: { ...draft.entry, at: '2026-12-03T13:06:00Z' } }), [{ ...item(), path: 'p' }]), [true])
    assert.deepEqual(items(local({}), [{ ...item(), path: 'p' }]), [undefined])
  })
})
