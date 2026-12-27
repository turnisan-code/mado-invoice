import './owner'
// Both halves together, in memory (cash-db.ts): the phone's real form, outbox, tap and list against the
// server's real routes.
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { isAnswer } from '@/components/receipts/cash'
import { isDone } from '@/components/receipts/saves'
import { POST as cashRoute } from '@/app/api/receipts/cash/route'
import { POST as dropRoute } from '@/app/api/bank-lines/drop/route'
import { bookLines } from '../book'
import { chargedIn, edit, formView, payBy, pickRate, startForm, toEntry, type FormState } from '../receipt-form'
import { TODAY } from './cash-world'
import { anna, DEBIT, entryOf, fresh, inShop, office, phone, production, reads, SHOP, sums, tick, world, type World } from './cash-phone'
import { seat } from './cash-client'

before(production)

describe('the days, both halves together', () => {
  test('lunch, 40 € on the bill, 44 € paid in cash', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    const s = d.form(path, x => edit(anna(x), 'paid', 44))
    assert.equal(chargedIn(s), 44)
    const end = await d.tap(path, s)
    assert.deepEqual([end.status, sums(w), w.bookings[0].files, d.row(path), d.view(path, end)], ['booked', [44], 1, 'booked booked', 'booked'])
    assert.ok(w.bookings[0].amounts.every(a => a.bankaccount.name === 'Barzahlung'), 'from the Kassa')
    assert.ok(w.bookings[0].amounts.some(a => Number(a.tax_percent) === 0 && Number(a.amount) === 4), 'the tip at 0 %')
    await d.list()
    assert.deepEqual([d.row(path), d.asked.filter(x => x === 'book').length], ['booked booked', 1])
  })
  test('coffee, 3,20 € in cash, twice on one day', async () => {
    const w = world(), d = phone(w)
    const cup = { bill: 3.2, tip: null, paid: null, rates: [{ percent: 20, gross: 3.2, label: '' }] }, read = { bill: 3.2, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 3.2 }] }
    const a = fresh(w, cup, read, 'cup one'), b = fresh(w, cup, read, 'cup two')
    for (const f of [a, b]) { const r = JSON.parse(new TextDecoder().decode(w.files.get(`${f.path}.read.json`)!.bytes)); r.read.amount = 3.2; w.files.get(`${f.path}.read.json`)!.bytes = Buffer.from(JSON.stringify(r)) }
    await d.list()
    assert.equal((await d.tap(a.path, d.form(a.path, anna))).status, 'booked')
    const s = d.form(b.path, anna)
    const q = await d.tap(b.path, s)
    assert.ok(q.status === 'ask' && q.ask.kind === 'same_receipt')
    assert.equal(q.ask.path, a.path)
    assert.match(String(await d.photo(q.ask.path)), /^https:\/\/bucket\.test\/cash\//, 'the first photo is shown, though booked')
    assert.deepEqual([d.view(b.path, q), d.row(b.path), sums(w)], ['ask', 'check open', [3.2]])
    d.till.agree(b.path)
    assert.equal((await d.tap(b.path, d.form(b.path, x => x))).status, 'booked')
    assert.deepEqual(sums(w), [3.2, 3.2])
  })
  test('the drugstore by card, tapped „Bar“: the bill says so', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, inShop, { ...SHOP, payment_words: 'Bankomat' })
    await d.list()
    const s = d.form(path, office)
    const q = await d.tap(path, s)
    assert.ok(q.status === 'ask' && q.ask.kind === 'card_words')
    // „Ja, mit Karte“
    const card = payBy(d.form(path), false)
    const done = await d.saves.save(path, toEntry(card, true), { base: card.baseAt })
    await d.list()
    assert.deepEqual([isDone(done), w.bookings.length, 'cash' in entryOf(w, path), d.row(path), w.rows()], [true, 0, false, 'waiting null', []])
  })
  test('a restaurant by card, tapped „Bar“, its debit already there', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, {}, { payment_words: null })
    w.debit(1, -44, '2026-12-22', DEBIT)
    await d.list()
    const q = await d.tap(path, d.form(path, x => edit(anna(x), 'paid', 44)))
    assert.ok(q.status === 'ask' && q.ask.kind === 'card_debit' && q.ask.lines.length === 1)
    assert.deepEqual([w.bookings.length, d.view(path, q)], [0, 'ask'])
    // „Nein, bar buchen“ counts for this entry only
    d.till.agree(path)
    const other = await d.tap(path, d.form(path, x => edit(x, 'with', 'Ben Muster')))
    assert.ok(other.status === 'ask' && other.ask.kind === 'card_debit', 'another entry is asked about anew')
    d.till.agree(path)
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
  })
  test('a cash bill left as card, found a week later', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    const card = anna(startForm(d.item(path), TODAY))
    await d.saves.save(path, toEntry(card, true), { base: null })
    await d.list()
    assert.equal(d.row(path), 'waiting null')
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
    assert.deepEqual([sums(w), entryOf(w, path)?.cash ?? 'gone with its photo'], [[40], 'gone with its photo'])
  })
  test('2 January, a bill of 30 December', async () => {
    const now = Date.parse('2027-01-02T12:00:00Z')
    const w = world(), d = phone(w, { now }), { path } = fresh(w, { date: '2026-12-30' })
    await d.list()
    const q = await d.tap(path, d.form(path, anna))
    assert.ok(q.status === 'ask' && q.ask.kind === 'year' && q.ask.year === 2026)
    d.till.agree(path)
    const end = await d.tap(path, d.form(path))
    assert.deepEqual([end.status, w.bookings.map(b => b.date)], ['booked', ['2026-12-30']])
  })
  test('no network in the shop: the tap books nothing, later the entry goes alone, and only a tap books', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    d.net.all = 'down'
    const s = d.form(path, anna)
    assert.deepEqual(await d.tap(path, s), { status: 'unsaved', saved: 'offline' })
    assert.deepEqual([w.bookings.length, entryOf(w, path), d.row(path)], [0, null, 'check open'])
    d.net.all = 'ok'
    d.saves.wake()
    for (let i = 0; i < 40 && !entryOf(w, path); i++) await tick()
    await d.list()
    assert.deepEqual([entryOf(w, path).cash, w.bookings.length, d.asked.includes('book'), d.row(path)], [true, 0, false, 'check open'])
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
  })
  test('the phone dies while booking; Bookamat has it and never answered', async () => {
    const w = world(), { path } = fresh(w)
    const d = phone(w)
    await d.list()
    w.posts.push('lost'); d.net.book = 'no_answer'
    assert.equal((await d.tap(path, d.form(path, anna))).status, 'lost')
    // Another page load: nothing in memory
    const e = phone(w)
    await e.list()
    assert.deepEqual([e.row(path), e.view(path), sums(w)], ['check unclear', 'unclear', [40]])
    // A second tap can't book: there is no form. Even so:
    const again = await e.till.book(path, { entry: toEntry(d.form(path, anna), true), base: null })
    assert.ok(again.status === 'unclear' || again.status === 'unsaved', again.status)
    const found = await e.settle('look', path)
    assert.ok(isAnswer(found) && found.status === 'booked')
    assert.deepEqual([e.row(path), sums(w)], ['check no_photo', [40]])
    const done = await e.settle('photo', path)
    assert.ok(isAnswer(done) && done.status === 'booked')
    assert.deepEqual([e.row(path), w.bookings[0].files], ['booked booked', 1])
  })
  test('booked, only the answer got lost: the list tells', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    d.net.book = 'no_answer'
    const end = await d.tap(path, d.form(path, anna))
    assert.deepEqual([end.status, d.view(path, end)], ['lost', 'no_answer'])
    await d.list()
    assert.deepEqual([d.view(path, end), d.row(path), sums(w)], ['booked', 'booked booked', [40]])
  })
  test('it never arrived: nobody can tell at once, later it is free, and then booked once', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    w.posts.push('never')
    const end = await d.tap(path, d.form(path, anna))
    assert.deepEqual([end.status, d.row(path), d.view(path, end)], ['unclear', 'check unclear', 'unclear'])
    const early = await d.settle('look', path)
    assert.ok(isAnswer(early) && early.status === 'unclear' && early.item!.cash!.look_in! > 0)
    w.age()
    const free = await d.settle('look', path)
    assert.ok(isAnswer(free) && free.status === 'free')
    assert.deepEqual([d.row(path), d.view(path)], ['check open', 'form'])
    assert.equal(d.item(path)!.data!.entry!.with, 'Anna Muster', 'with every value')
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
    assert.deepEqual(sums(w), [40])
  })
  test('forints, paid in cash', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, {}, { country: 'HU', merchant: 'Minta Vendéglő', bill: null, vat_lines: [], payment_words: null })
    const f = w.files.get(`${path}.read.json`)!, r = JSON.parse(new TextDecoder().decode(f.bytes))
    Object.assign(r.read, { amount: null, currency: 'HUF', foreign_total: 15800 }); f.bytes = Buffer.from(JSON.stringify(r))
    await d.list()
    const bare = d.form(path, anna)
    assert.deepEqual([chargedIn(bare), formView(bare, d.item(path), false, TODAY + 5000).canConfirm], [null, false])
    let end = await d.tap(path, edit(bare, 'paid', 41.2))
    const kinds: string[] = []
    for (let i = 0; end.status === 'ask' && i < 4; i++) { kinds.push(end.ask.kind); d.till.agree(path); end = await d.tap(path, d.form(path)) }
    assert.deepEqual([end.status, end.status === 'not' ? end.error : '', sums(w)], ['booked', '', [41.2]])
    assert.ok(w.bookings[0].amounts.every(a => Number(a.tax_percent) === 0))
    console.log('    asked before the forints were booked:', kinds.join(', ') || 'nothing')
  })
})

describe('two devices, and afterwards', () => {
  test('both tap at once: one booking', async () => {
    const w = world(), a = phone(w), b = phone(w), { path } = fresh(w)
    await a.list(); await b.list()
    await a.saves.save(path, toEntry(a.form(path, anna), true), { base: null })
    await a.list(); await b.list()
    const ends = await Promise.all([a.tap(path, a.form(path)), b.tap(path, b.form(path))])
    assert.equal(sums(w).length, 1, JSON.stringify(ends.map(e => e.status)))
    assert.ok(ends.some(e => e.status === 'booked'))
    await a.list(); await b.list()
    assert.deepEqual([a.row(path), b.row(path)], ['booked booked', 'booked booked'])
    console.log('    ends:', ends.map(e => (e.status === 'unsaved' ? `unsaved ${JSON.stringify(e.saved)}` : e.status)).join(', '))
  })
  test('changed on the other device: nothing is booked, and theirs comes', async () => {
    const w = world(), a = phone(w), b = phone(w), { path } = fresh(w)
    await a.list(); await b.list()
    await b.saves.save(path, toEntry(b.form(path, x => edit(x, 'with', 'Ben Muster')), true), { base: null })
    const end = await a.tap(path, a.form(path, anna))
    assert.ok(end.status === 'unsaved' && typeof end.saved === 'object' && 'current' in end.saved && end.saved.current?.with === 'Ben Muster')
    assert.equal(w.bookings.length, 0)
  })
  // The page sends the photo's hash with every entry once it knows it; without it the server can't tell whose it was
  for (const [known, failed] of [[true, 'booked'], [false, 'gone']] as const) test(`booked there, a change made here waits, its hash ${known ? 'known' : 'not known'} here: the booked one stays booked`, async () => {
    const w = world(), a = phone(w), b = phone(w), { path } = fresh(w)
    await a.list()
    await a.saves.save(path, toEntry(a.form(path, anna), true), { base: null })
    await a.list(); await b.list()
    b.net.all = 'down'
    await b.saves.save(path, toEntry(b.form(path, x => edit(x, 'with', 'Ben Muster')), true), { base: b.item(path)!.data!.entry!.at, sha256: known ? b.item(path)!.sha256 : null })
    assert.equal((await a.tap(path, a.form(path))).status, 'booked')
    b.net.all = 'ok'; b.saves.wake()
    for (let i = 0; i < 400 && (b.saves.find(path)?.saving || [null, 'offline'].includes(b.saves.find(path)?.failed as never)); i++) await tick()
    await b.list()
    assert.deepEqual([b.saves.find(path)?.failed, b.row(path), w.bookings.length], [failed, 'booked booked', 1])
  })
  test('discarded here while booked there: still listed as booked, with its photo', async () => {
    const w = world(), a = phone(w), b = phone(w), { path } = fresh(w)
    await a.list(); await b.list()
    assert.equal((await a.tap(path, a.form(path, anna))).status, 'booked')
    await b.saves.drop(path)
    await b.list()
    assert.deepEqual([b.row(path), w.bookings[0].files], ['booked booked', 1])
  })
  test('„Buchung vergessen“: not while Bookamat has it; then the form is back, and by card it waits', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    await d.tap(path, d.form(path, anna))
    const still = await d.settle('forget', path)
    assert.ok(isAnswer(still) && still.status === 'booked')
    w.bookings[0].status = '3'
    const free = await d.settle('forget', path)
    assert.ok(isAnswer(free) && free.status === 'free')
    await d.list()
    assert.deepEqual([d.row(path), d.view(path), d.item(path)!.data!.entry!.with], ['check open', 'form', 'Anna Muster'])
    const card = payBy(d.form(path), false)
    const saved = await d.saves.save(path, toEntry(card, true), { base: card.baseAt })
    await d.list()
    assert.deepEqual([isDone(saved), d.row(path), sums(w)], [true, 'waiting null', []])
  })
  test('… and tapped again, it is asked anew: what was answered before the booking counts no more', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    w.bookings.push({ id: 7001, title: 'Musterwirt', date: '2026-12-20', files: 0, amounts: [{ group: '2', amount: '40.00', tax_percent: '10.00', bankaccount: { id: 44, name: 'Barzahlung' } }] })
    await d.list()
    assert.equal((await d.tap(path, d.form(path, anna))).status, 'ask')
    // „Keine davon“, by mistake
    d.till.agree(path)
    assert.deepEqual([(await d.tap(path, d.form(path))).status, sums(w)], ['booked', [40, 40]])
    w.bookings[1].status = '3'
    await d.settle('forget', path)
    await d.list()
    assert.deepEqual([(await d.tap(path, d.form(path))).status, sums(w)], ['ask', [40]])
  })
  test('refused by Bookamat: said why, still there with every value, and the next tap books', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    w.posts.push({ status: 400, body: { title: ['Zu lang'] } })
    const end = await d.tap(path, d.form(path, anna))
    assert.ok(end.status === 'not' && end.error.length > 5, JSON.stringify(end))
    assert.deepEqual([d.view(path, end), d.row(path), w.bookings.length, d.item(path)!.data!.entry!.with], ['form', 'check open', 0, 'Anna Muster'])
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
    console.log('    said:', reads(end))
  })
})

describe('the other questions and ends', () => {
  test('no Kassa chosen: „Barzahlung“, nothing asked and nothing saved', async () => {
    const w = world({ settings: { bookamat_cash_account_id: null } }), d = phone(w), { path } = fresh(w)
    await d.list()
    const end = await d.tap(path, d.form(path, anna))
    assert.deepEqual([end.status, w.bookings[0]?.amounts[0].bankaccount.name, w.mem.t.settings[0].bookamat_cash_account_id], ['booked', 'Barzahlung', null])
  })
  test('… or one Bookamat doesn’t have: said without the name of another, and nothing booked', async () => {
    const w = world({ settings: { bookamat_cash_account_id: 99 } }), d = phone(w), { path } = fresh(w)
    await d.list()
    const end = await d.tap(path, d.form(path, anna))
    assert.deepEqual([reads(end), w.bookings.length], ['Die gewählte Kassa fehlt in Bookamat 2026 — in den Einstellungen neu wählen', 0])
  })
  const byHand = (w: World, id: number, amount: string) => w.bookings.push({ id, title: 'Musterwirt', date: '2026-12-20', files: 0, amounts: [{ group: '2', amount, tax_percent: '10.00', bankaccount: { id: 44, name: 'Barzahlung' } }] })
  test('booked by hand before: „this one“ records it and books nothing', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    byHand(w, 7001, '40.00')
    await d.list()
    const q = await d.tap(path, d.form(path, anna))
    assert.ok(q.status === 'ask' && q.ask.kind === 'in_bookamat' && q.ask.bookings.some(b => b.id === '7001'), JSON.stringify(q))
    const end = await d.tap(path, d.form(path), { is: '7001' })
    await d.list()
    assert.deepEqual([end.status, w.bookings.length, d.item(path)?.cash?.booking?.id], ['booked', 1, '7001'])
    console.log('    its photo:', w.bookings[0].files, d.row(path), end.status === 'booked' && end.notes.join(' '))
  })
  test('… but edited there meanwhile: not booked a second time', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    byHand(w, 7001, '40.00')
    await d.list()
    const q = await d.tap(path, d.form(path, anna))
    assert.ok(q.status === 'ask' && q.ask.kind === 'in_bookamat')
    w.bookings[0].amounts[0].amount = '4.00'
    const end = await d.tap(path, d.form(path), { is: '7001' })
    assert.deepEqual([end.status === 'booked', w.bookings.length], [false, 1], JSON.stringify(end))
    // The booking is still there, and Mado doesn't ask about 4 € again: the next tap would book beside it
    assert.equal(reads(end), 'Diese Buchung steht so nicht mehr in Bookamat — dort nachsehen, dann nochmals tippen')
  })
  test('… or „Keine davon“: booked', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    byHand(w, 7001, '40.00')
    await d.list()
    await d.tap(path, d.form(path, anna))
    d.till.agree(path)
    assert.deepEqual([(await d.tap(path, d.form(path))).status, w.bookings.length], ['booked', 2])
  })
  test('Bookamat refuses the photo: booked, said, and attached by a tap', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    w.posts.push('no_file')
    const end = await d.tap(path, d.form(path, anna))
    assert.deepEqual([end.status, d.row(path), d.view(path, end), d.item(path)!.cash!.photo], ['booked', 'check no_photo', 'booked', false])
    await d.settle('photo', path)
    assert.deepEqual([d.row(path), w.bookings[0].files, w.bookings.length], ['booked booked', 1, 1])
    console.log('    said:', end.status === 'booked' && end.notes.join(' '))
  })
  test('from abroad, in euros: booked as the form shows it, one amount at 0 %, and nothing asked', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, { merchant: 'Trattoria Esempio' }, { country: 'IT', merchant: 'Trattoria Esempio', payment_words: null })
    await d.list()
    const s = d.form(path, anna)
    assert.deepEqual(s.values.rates?.map(r => [r.percent, r.gross]), [[0, 40]])
    const end = await d.tap(path, s)
    assert.deepEqual([end.status, sums(w), w.bookings[0]?.amounts.map(x => Number(x.tax_percent))], ['booked', [40], [0]])
  })
  test('something for the Anlagenverzeichnis: a question first, once', async () => {
    const dear = { is_restaurant: false, merchant: 'Musterpapier', payment_words: null, bill: 1500, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 1500 }] }
    const w = world(), d = phone(w), { path } = fresh(w, { merchant: 'Musterpapier', bill: 1500, rates: [{ percent: 20, gross: 1500, label: '' }] }, dear)
    const f = w.files.get(`${path}.read.json`)!, r = JSON.parse(new TextDecoder().decode(f.bytes)); r.read.amount = 1500; f.bytes = Buffer.from(JSON.stringify(r))
    await d.list()
    const q = await d.tap(path, d.form(path, x => edit(x, 'account', 'Geringwertige WG (Betriebsausgabe)')))
    assert.ok(q.status === 'ask' && q.ask.kind === 'notes' && q.ask.texts.length > 0, JSON.stringify(q).slice(0, 300))
    assert.equal(w.bookings.length, 0)
    console.log('    asked:', q.ask.texts.join(' | '))
    d.till.agree(path)
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
  })
  test('a photo Mado could not read, typed by hand: asked once more, then booked', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    const f = w.files.get(`${path}.read.json`)!, r = JSON.parse(new TextDecoder().decode(f.bytes)); f.bytes = Buffer.from(JSON.stringify({ ...r, read: null, photo: null, unread: 'schema' }))
    await d.list()
    const typed = (x: FormState) => pickRate(edit(edit(edit(anna(x), 'date', '2026-12-20'), 'account', 'Besprechungskosten'), 'bill', 40), 10)
    const s = d.form(path, typed)
    const q = await d.tap(path, s)
    assert.ok(q.status === 'ask' && q.ask.kind === 'notes', JSON.stringify(q).slice(0, 300))
    console.log('    asked:', q.ask.texts.join(' | '))
    d.till.agree(path)
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
    assert.deepEqual(sums(w), [40])
  })
  test('dated before the switch-over: said why, nothing booked', async () => {
    const w = world({ settings: { expenses_from: '2026-12-22' } }), d = phone(w), { path } = fresh(w)
    await d.list()
    const end = await d.tap(path, d.form(path, anna))
    assert.deepEqual([end.status, d.view(path, end), w.bookings.length], ['not', 'form', 0])
    console.log('    said:', reads(end))
  })
  test('a year Bookamat does not have: said why, nothing booked, the form stays', async () => {
    const w = world({ years: [2026, 2027] }), d = phone(w), { path } = fresh(w, { date: '2025-12-30' })
    await d.list()
    let end = await d.tap(path, d.form(path, anna))
    if (end.status === 'ask') { d.till.agree(path); end = await d.tap(path, d.form(path)) }
    assert.deepEqual([end.status, d.view(path, end), d.row(path), w.bookings.length], ['not', 'form', 'check open', 0])
    assert.match(reads(end), /Wirtschaftsjahr 2025/)
    console.log('    said:', reads(end))
  })
  test('before the owner has run the SQL: said, nothing booked, the list as before', async () => {
    const w = world({ noTable: 'PGRST205' }), d = phone(w), { path } = fresh(w)
    await d.list()
    const end = await d.tap(path, d.form(path, anna))
    await d.list()
    assert.deepEqual([end.status, w.bookings.length, d.row(path)], ['not', 0, 'check open'])
    console.log('    said:', reads(end))
  })
  // Bookamat's own ends, as the owner reads them; nothing is booked and the next tap may
  for (const [how, answer, code] of [
    ['busy', { status: 423, body: { detail: 'Ein anderer Vorgang läuft.' } }, null], ['its limit reached', { status: 429, body: { detail: 'Limit erreicht.' } }, null],
    ['signed out of Bookamat', { status: 401, body: { detail: 'Ungültig.' } }, 'auth'], ['a year closed there', { status: 400, body: { date: ['Das Jahr ist abgeschlossen.'] } }, null],
  ] as const) test(`Bookamat: ${how}`, async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    w.posts.push({ status: answer.status, body: answer.body })
    const end = await d.tap(path, d.form(path, anna))
    console.log(`    said: ${how}:`, end.status === 'not' ? end.code : '', '·', reads(end), '·', d.row(path))
    assert.equal(w.bookings.length, 0)
    if (code) assert.equal(end.status === 'not' && end.code, code)
    // Never a dead end: the form with every value, or „In Bookamat nachsehen“
    assert.ok(['form', 'unclear'].includes(d.view(path, end)))
  })
})

describe('around it', () => {
  test('signed out: nothing booked, and it says so', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    seat.signedIn = false
    assert.deepEqual(await d.tap(path, d.form(path, anna)), { status: 'unsaved', saved: 'auth' })
    seat.signedIn = true
    assert.deepEqual([w.bookings.length, d.asked.includes('book')], [0, false])
  })
  test('asked for something else than a photo from the phone, or without the entry it shows: refused, nothing touched', async () => {
    const w = world(), { path } = fresh(w), at = '2026-12-26T10:00:00.000Z', book = { do: 'book', path, at, anyway: [] }
    const steps = w.log.length
    for (const body of [
      {}, { do: 'book', path }, { ...book, at: '' }, { ...book, anyway: 'year:2026' }, { ...book, anyway: [7] }, { ...book, anyway: Array(51).fill('x') }, { ...book, is: 'x' }, { ...book, is: 7001 },
      { ...book, do: 'post' }, { do: 'look' }, { do: 'forget', path: 'inbox/0123456789abcdef-Rechnung.pdf' }, { do: 'photo', path: 'cash/1.jpg' }, { do: 'look', path: `../${path}` }, { do: 'look', path: `${path}.data.json` },
    ]) {
      const res = await cashRoute(new NextRequest('http://test/api/receipts/cash', { method: 'POST', body: JSON.stringify(body) }))
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80))
    }
    assert.deepEqual([w.bookings.length, w.rows(), w.log.slice(steps).filter(x => /^(http|save|remove|db cash)/.test(x))], [0, [], []])
  })
  test('„Verwerfen“ through the route: not while it is booked, or may be', async () => {
    const w = world(), a = phone(w), b = phone(w), { path } = fresh(w)
    await a.list(); await b.list()
    w.posts.push('lost')
    assert.equal((await a.tap(path, a.form(path, anna))).status, 'unclear')
    await b.saves.drop(path)
    await a.list(); await b.list()
    assert.deepEqual([a.row(path), b.row(path)], ['check unclear', 'check unclear'])
    const found = await b.settle('look', path)
    assert.ok(isAnswer(found) && found.status === 'booked')
    await b.settle('photo', path)
    assert.deepEqual([b.row(path), w.bookings[0].files], ['booked booked', 1])
  })
  test('a card receipt is what it was: saved, waiting, discarded', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    const s = anna(startForm(d.item(path), TODAY))
    assert.ok(isDone(await d.saves.save(path, toEntry(s, true), { base: null, sha256: d.item(path)!.sha256 })))
    await d.list()
    assert.deepEqual([d.row(path), 'cash' in entryOf(w, path), d.item(path)!.paid], ['waiting null', false, 'cash'])
    assert.equal(await d.saves.drop(path), 'ok')
    await d.list()
    assert.deepEqual([d.row(path), w.files.size, w.rows()], ['not listed', 0, []])
  })
  test('the photo is on a debit by the time of the tap: nothing is booked, and the line has „Bar“', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, {}, { payment_words: null })
    await d.list()
    const s = d.form(path, anna)
    const id = w.debit(1, -40, '2026-12-22', DEBIT)
    const out = await dropRoute(new NextRequest('http://mado.test/api', { method: 'POST', body: JSON.stringify({ path, line_id: id, card: true }) }))
    assert.equal((await out.json()).status, 'attached')
    const end = await d.tap(path, s)
    assert.ok(end.status === 'unsaved' && typeof end.saved === 'object' && 'lineId' in end.saved && end.saved.lineId === id, JSON.stringify(end))
    assert.deepEqual([w.bookings.length, d.asked.includes('book')], [0, false])
    assert.equal(String((w.mem.t.bank_lines.find(l => l.id === id) as { receipt_search: { hand: { data: { entry: { cash?: unknown } } } } }).receipt_search.hand.data.entry.cash), 'true')
  })
  test('booked as cash, the debit comes five days later: its line asks, and nothing is booked twice', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, {}, { payment_words: null })
    await d.list()
    assert.equal((await d.tap(path, d.form(path, anna))).status, 'booked')
    const id = w.debit(1, -40, '2026-12-25', DEBIT)
    const [seen] = await bookLines(w.db.client, w.settings, [{ id }], { dryRun: true })
    assert.deepEqual(seen.status === 'dry_run' && (({ id, cash }) => [id, cash])(seen.wouldDuplicate as unknown as { id: number; cash?: true }), [w.bookings[0].id, true])
    // … and booked in earnest, with what a cost of this kind needs
    const [r] = await bookLines(w.db.client, w.settings, [{ id, title: 'Besprechungskosten - Anna Muster – Dezember 2026', costaccount: 'Besprechungskosten' } as never], { loadReceipt: w.loadReceipt })
    console.log('    its line:', r.status, 'error' in r ? `${(r as { code?: string }).code}: ${r.error}` : JSON.stringify(r).slice(0, 200))
    assert.notEqual(r.status, 'booked')
    assert.deepEqual(sums(w), [40])
  })
})
