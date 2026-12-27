import './owner'
// Single cases that could harm: the turn of the year, the same purchase in another shape, what Bookamat refuses,
// what is left over, and pages from before.
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { isAnswer } from '@/components/receipts/cash'
import { POST as dataRoute } from '@/app/api/receipts/data/route'
import { bookLines } from '../book'
import { edit, formView, payBy, startForm, toEntry, type FormState } from '../receipt-form'
import { TODAY } from './cash-world'
import { seat } from './cash-client'
import { anna, DEBIT, entryOf, fresh, inShop, office, phone, production, reads, SHOP, sums, world, type World } from './cash-phone'

before(production)
const all = async (d: ReturnType<typeof phone>, path: string, s: FormState, no: (kind: string) => boolean = () => false) => {
  const asked: string[] = []
  let end = await d.tap(path, s)
  for (let i = 0; end.status === 'ask' && i < 8 && !no(end.ask.kind); i++) { asked.push(end.ask.kind); d.till.agree(path); end = await d.tap(path, d.form(path)) }
  return { end, asked, kind: end.status === 'ask' ? end.ask.kind : end.status }
}

describe('the turn of the year', () => {
  test('30 December, next year not yet in Bookamat', async () => {
    const now = Date.parse('2026-12-30T12:00:00Z')
    const w = world({ years: [2025, 2026] }), d = phone(w, { now }), { path } = fresh(w, { date: '2026-12-29' })
    await d.list()
    const out = await all(d, path, d.form(path, anna))
    console.log('   ', out.kind, out.asked, out.end.status === 'not' ? reads(out.end) : '')
    assert.equal(out.kind, 'booked')
  })
  test('cash on 31.12., its debit stamped 01.01.: asked, both ways', async () => {
    const now = Date.parse('2027-01-05T12:00:00Z')
    const w = world(), d = phone(w, { now }), { path } = fresh(w, { date: '2026-12-31' }, { payment_words: null })
    w.debit(1, -40, '2027-01-04', DEBIT.replace('20.12. 12:58', '01.01. 00:12'))
    await d.list()
    const out = await all(d, path, d.form(path, anna), k => k === 'card_debit')
    assert.equal(out.kind, 'card_debit')
    d.till.agree(path)
    assert.equal((await d.tap(path, d.form(path))).status, 'booked')
    const [seen] = await bookLines(w.db.client, w.settings, [{ id: String(w.mem.t.bank_lines[0].id) }], { dryRun: true })
    console.log('    its line:', JSON.stringify((seen as { wouldDuplicate?: unknown }).wouldDuplicate))
    assert.ok((seen as { wouldDuplicate?: { cash?: boolean } }).wouldDuplicate?.cash)
  })
  test('on 1 January, a bill of yesterday, late in the evening', async () => {
    const now = Date.parse('2026-12-31T23:30:00Z') // 00:30 in Vienna
    const w = world(), d = phone(w, { now }), { path } = fresh(w, { date: '2026-12-31' })
    await d.list()
    const out = await all(d, path, d.form(path, anna))
    console.log('   ', out.kind, out.asked)
    assert.equal(out.kind, 'booked')
    assert.equal(w.bookings[0].date, '2026-12-31')
  })
})

describe('the same purchase in another shape', () => {
  test('one bill, first without its tip, then with it, from two photos', async () => {
    const w = world(), d = phone(w), a = fresh(w, {}, {}, 'one'), b = fresh(w, {}, {}, 'two')
    await d.list()
    assert.equal((await all(d, a.path, d.form(a.path, anna))).kind, 'booked')
    const out = await all(d, b.path, d.form(b.path, s => edit(anna(s), 'paid', 44)), () => true)
    assert.equal(out.kind, 'same_receipt')
  })
  test('a tip typed 1 € too high, its debit there', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, {}, { payment_words: null })
    w.debit(1, -44, '2026-12-22', DEBIT)
    await d.list()
    assert.equal((await all(d, path, d.form(path, s => edit(anna(s), 'paid', 45)), () => true)).kind, 'card_debit')
  })
  test('a debit a week later without the card day', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, { date: '2026-12-18' }, { payment_words: null })
    w.debit(1, -40, '2026-12-25', 'Bezahlung Karte                              MC/000004500|MUSTERWIRT\\\\WIEN\\1010')
    await d.list()
    assert.equal((await all(d, path, d.form(path, anna), () => true)).kind, 'card_debit')
  })
  test('the day read wrong by one: the 21st for the 20th', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, { date: '2026-12-21' }, { payment_words: null })
    w.debit(1, -40, '2026-12-22', DEBIT)
    await d.list()
    console.log('    asked:', (await all(d, path, d.form(path, anna), () => true)).kind)
  })
  test('a shop, by card, its tip typed: 20 for 18,90', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, inShop, SHOP)
    w.debit(1, -18.9, '2026-12-22', DEBIT.replace('MUSTERWIRT', 'MUSTERPAPIER'))
    await d.list()
    console.log('    asked:', (await all(d, path, d.form(path, s => edit(office(s), 'paid', 20)), () => true)).kind)
  })
})

describe('a lost answer beside another booking', () => {
  const hand = (w: World, o: { title?: string; amount?: string } = {}) => w.bookings.push({ id: 7001, title: o.title ?? 'Besprechungskosten - Anna Muster – Dezember 2026', date: '2026-12-20', files: 0, amounts: [{ group: '2', amount: o.amount ?? '40.00', tax_percent: '10.00', bankaccount: { id: 44, name: 'Barzahlung' } }] })
  for (const how of ['lost', 'never'] as const) test(`„Keine davon“, then the answer is ${how}: only the new one counts`, async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    hand(w)
    await d.list()
    w.posts.push(how)
    const out = await all(d, path, d.form(path, anna))
    assert.deepEqual([out.kind, out.asked], ['unclear', ['in_bookamat']])
    w.age()
    const seen = await d.settle('look', path)
    assert.ok(isAnswer(seen))
    assert.equal(seen.status, how === 'lost' ? 'booked' : 'free', JSON.stringify(seen))
    if (how === 'lost') assert.notEqual(seen.item?.cash?.booking?.id, '7001')
  })
})

const dry = async (w: World) => (await bookLines(w.db.client, w.settings, [{ id: String(w.mem.t.bank_lines[0].id) }], { dryRun: true }))[0] as { status: string; code?: string; error?: string; wouldDuplicate?: { id: number; cash?: boolean; certain?: boolean }; existing?: { id: number; cash?: boolean } }
const send = async (body: object) => { const r = await dataRoute(new NextRequest('http://mado.test/api', { method: 'POST', body: JSON.stringify(body) })); return { status: r.status, body: await r.json() as { code?: string; at?: string; current?: { cash?: boolean } | null } } }

describe('what the phone does not ask about', () => {
  for (const [what, day, stamp] of [['the day read one too late', '2026-12-21', '20.12. 12:58'], ['a bill printed after midnight', '2026-12-21', '20.12. 23:58']] as const) test(`${what}: the debit's line asks`, async () => {
    const w = world(), d = phone(w), { path } = fresh(w, { date: day }, { payment_words: null })
    w.debit(1, -40, '2026-12-22', DEBIT.replace('20.12. 12:58', stamp))
    await d.list()
    assert.equal((await all(d, path, d.form(path, anna))).kind, 'booked')
    const seen = await dry(w)
    assert.deepEqual([seen.wouldDuplicate?.cash, seen.wouldDuplicate?.certain], [true, false], JSON.stringify(seen))
  })
})

describe('refused by Bookamat', () => {
  const blocked = { status: 400, body: { amounts: { 2: { non_field_errors: ['Deductibility tax percent is blocked for this account'] } } } }
  test('for a value it blocks: how Bookamat takes it is asked first, and booked so on „Trotzdem“', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    w.posts.push(blocked, blocked)
    const q = await d.tap(path, d.form(path, s => edit(anna(s), 'paid', 44)))
    assert.ok(q.status === 'ask' && q.ask.kind === 'notes', JSON.stringify(q))
    console.log('    asked:', q.ask.texts)
    assert.deepEqual([w.bookings.length, w.rows().length, [...w.files.keys()].filter(f => f.startsWith('cash/')).length], [0, 0, 0])
    d.till.agree(path)
    const end = await d.tap(path, d.form(path))
    assert.deepEqual([end.status, sums(w), end.status === 'booked' && end.notes], ['booked', [44], q.ask.texts])
  })
  test('for the country: booked by hand there, then „this one“ records it, with the photo', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, { rates: [{ percent: 0, gross: 40, label: '' }] }, { country: 'DE', payment_words: null, vat_lines: [{ label: '', vat_percent: 19, amount_gross: 40 }] })
    await d.list()
    w.posts.push({ status: 400, body: { country: ['Das Land passt nicht zum Steuerkonto.'] } })
    const end = await d.tap(path, d.form(path, anna))
    console.log('    said:', reads(end))
    assert.deepEqual([end.status, w.rows()], ['not', []])
    w.bookings.push({ id: 7001, title: 'Von Hand', date: '2026-12-20', files: 0, amounts: [{ group: '2', amount: '40.00', tax_percent: '0.00', bankaccount: { id: 44, name: 'Barzahlung' } }] })
    const q = await d.tap(path, d.form(path))
    assert.ok(q.status === 'ask' && q.ask.kind === 'in_bookamat')
    const done = await d.tap(path, d.form(path), { is: '7001' })
    assert.deepEqual([done.status, w.bookings.map(b => b.files), d.row(path)], ['booked', [1], 'booked booked'])
  })
  test('the photo, for good: the booking stands, and is named as without it', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    w.posts.push('no_file')
    const end = await all(d, path, d.form(path, anna))
    await d.list()
    console.log('   ', end.end.status === 'booked' && end.end.notes, d.row(path))
    assert.deepEqual([end.kind, d.row(path)], ['booked', 'check no_photo'])
  })
})

describe('left over', () => {
  test('the photo could not be cleared out of the inbox: booked, also once such bookings are no longer listed', async () => {
    const w = world(), d = phone(w), { path, sha256 } = fresh(w)
    await d.list()
    seat.keeps = true
    assert.equal((await all(d, path, d.form(path, anna))).kind, 'booked')
    seat.keeps = false
    assert.deepEqual(w.where(sha256).sort(), ['cash/', 'inbox'])
    await d.list()
    assert.equal(d.row(path), 'booked booked')
    w.age(61 * 86_400_000)
    await d.list()
    assert.equal(d.row(path), 'booked booked')
  })
  test('the same file added again later: the list shows one, booked', async () => {
    const w = world(), d = phone(w), a = fresh(w, {}, {}, 'same')
    await d.list()
    assert.equal((await all(d, a.path, d.form(a.path, anna))).kind, 'booked')
    const b = fresh(w, {}, {}, 'same')
    assert.equal(a.sha256, b.sha256)
    const list = await d.list()
    console.log('    listed:', list.map(i => `${i.path === a.path ? 'first' : 'second'} ${i.cash?.state}`), w.where(a.sha256))
    assert.deepEqual([list.map(i => i.cash?.state), w.bookings.length], [['booked'], 1])
  })
})

describe('an old page of the phone, from before the deploy', () => {
  test('„Passt“ over an entry with „Bar“: a card receipt that waits, in sight', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    const mine = toEntry(d.form(path, anna), true)
    const first = await send({ path, entry: mine, base_at: null })
    const old = { ...mine, cash: undefined }
    const out = await send({ path, entry: { ...old, with: 'Ben Muster' }, base_at: first.body.at })
    await d.list()
    assert.deepEqual([out.status, 'cash' in entryOf(w, path), d.row(path), w.bookings.length], [200, false, 'waiting null', 0])
  })
  test('… over one that is booked: refused, and still booked', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    assert.equal((await all(d, path, d.form(path, anna))).kind, 'booked')
    const old = { ...toEntry(d.form(path, anna), true), cash: undefined }
    const out = await send({ path, entry: old, base_at: entryOf(w, path)?.at ?? null })
    await d.list()
    console.log('    it hears:', out.status, out.body.code)
    assert.deepEqual([out.status >= 400, d.row(path), w.bookings.length], [true, 'booked booked', 1])
  })
})

describe('the first card receipts that wait already', () => {
  test('nothing about them changes; „Bar“ in one of them books it, once', async () => {
    const w = world(), d = phone(w)
    const { path } = w.photo({ cash: undefined as never })
    const data = JSON.parse(new TextDecoder().decode(w.files.get(`${path}.data.json`)!.bytes)); delete data.entry.cash
    w.files.get(`${path}.data.json`)!.bytes = Buffer.from(JSON.stringify(data))
    await d.list()
    assert.deepEqual([d.row(path), 'cash' in entryOf(w, path)], ['waiting null', false])
    const s = startForm(d.item(path), TODAY)
    assert.equal(toEntry(s, true).cash, undefined, 'nothing says „Bar“ by itself')
    const end = await all(d, path, payBy(s, true))
    assert.deepEqual([end.kind, sums(w), w.bookings[0].files], ['booked', [44], 1])
  })
})

describe('the figures', () => {
  test('no rate on the bill: the button stays grey, and the server does not book it either', async () => {
    const w = world(), d = phone(w), { path } = fresh(w, { rates: null }, { vat_lines: [], vat_unread: true })
    await d.list()
    const s = d.form(path, anna)
    assert.deepEqual([formView(s, d.item(path), false, TODAY + 5000).canConfirm, formView(s, d.item(path), false, TODAY + 5000).problems], [false, ['rate']])
    const saved = await send({ path, entry: { ...toEntry(s, true), confirmed: false }, base_at: null })
    const end = await w.book({ path, at: saved.body.at! })
    assert.deepEqual([end.status === 'not' && end.code, w.bookings.length], ['cash_incomplete', 0])
  })
  test('a meal with a title of its own and no guest: booked under that title', async () => {
    const w = world(), d = phone(w), { path } = fresh(w)
    await d.list()
    assert.equal((await all(d, path, d.form(path, s => edit(s, 'title', 'Arbeitsessen Team – Dezember 2026')))).kind, 'booked')
    assert.equal(w.bookings[0].title, 'Arbeitsessen Team – Dezember 2026')
  })
})
