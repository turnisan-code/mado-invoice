import './owner'
// Job 2: „Belege“, the card receipts from the phone that wait for their debit (lib/expenses/
// receipt-inbox.ts): listed with what was read and entered, read once, matched against the statement
// without a write — and attached by the page itself („card“, receipt-drop.ts) only while nothing else
// can be meant. Then the routes, by their source. Made-up receipts, merchants and rules.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BookingRule } from '@/types'
import { inboxForPage, listInboxPhotos, matchInbox, readInboxPhoto } from '../receipt-inbox'
import { inboxPhotoView } from '../receipt-view'
import { readCostAccounts } from '../accounts'
import { saveReceiptEntry } from '../receipt-entry'
import { ReceiptError } from '../receipts'
import { photoFields } from '../photo-reader'
import { AT, BODY, dataOf, debit, entry, FROM, JPEG, L1, L2, P, pathOf, PHOTO, READ, SHA, shaOf, sidecar, world } from './card-inbox'

type World = ReturnType<typeof world>
const refusal = (code: string, status: number) => (err: unknown) => err instanceof ReceiptError && err.code === code && err.status === status
const page = (s: World) => inboxForPage(s.db, s.deps, { switchFrom: FROM, reader: true })
const match = (s: World) => matchInbox(s.db, s.deps, FROM, { now: s.now })
const quiet = async (fn: () => Promise<void>) => {
  const log = console.error
  console.error = () => {}
  try { await fn() } finally { console.error = log }
}
const JPEG_B = new Uint8Array([...JPEG, 0x01])
const SHA_B = shaOf(JPEG_B)
const rule = (o: Partial<BookingRule>): BookingRule => ({
  id: 'r1', name: 'Musterwirt', active: true, category: '', match_strings: ['musterwirt'], email_sender: '', email_body_keywords: [], cost_account: 'Besprechungskosten', tax_account: '',
  bank_account: '', tax_percent: 10, ba_amount: 50, ba_tax: 100, country: 'AT', vatin: '', title_template: '{vendor} – {month}', notes_template: '', amount_min: null, amount_max: null,
  invoice_address_match: '', skip_receipt: false, created_at: '', updated_at: '', ...o,
})

describe('the list', () => {
  test('only the phone’s photos, the oldest first, with what lies beside them; of how it was paid only „card“ or „cash“, the words stay on the server', async () => {
    const s = world()
    s.w.files.set('inbox/0123456789abcdef-Rechnung.pdf', new Uint8Array([1]))
    s.w.files.set('inbox/0123456789abcdef-IMG_1.jpg', JPEG)
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.photo(pathOf('b'), { read: null, bytes: JPEG_B })
    s.w.added.set(P, '2026-11-19T13:30:00Z')
    const r = await page(s)
    assert.deepEqual([r.newest_booked_on, r.switch_from, r.reader], ['2026-11-21', FROM, true])
    assert.deepEqual(r.items, [
      { path: P, name: 'foto-karte.jpg', added: '2026-11-19T13:30:00Z', sha256: SHA, read: READ, photo: { ...PHOTO, payment_words: null }, unread: null, data: dataOf({ entry: entry() }), chips: [], paid: 'card' },
      { path: pathOf('b'), name: 'foto-karte.jpg', added: null, sha256: null, read: null, photo: null, unread: null, data: null, chips: [] },
    ])
    // … and the match, on the server, still knows it
    assert.equal((await listInboxPhotos(s.db, s.deps))[0].photo?.payment_words, 'Visa')
    assert.deepEqual([s.writes, s.steps.includes('claude')], [[], false])
  })
  test('a file beside a photo can’t be loaded or read: said, never as if nothing was entered', () => quiet(async () => {
    for (const side of ['read', 'data']) {
      const s = world()
      s.photo(P, { data: dataOf({ entry: entry() }) })
      s.w.before = name => { if (name === `load ${P}.${side}.json`) throw new Error('down') }
      const [item] = (await page(s)).items
      assert.deepEqual([item.load_failed, item.data, item.read], [true, null, null], side)
    }
    const s = world()
    s.photo()
    s.w.files.set(`${P}.data.json`, new Uint8Array(Buffer.from('{"v":2}')))
    assert.equal((await page(s)).items[0].load_failed, true)
  }))
  test('a line has it already: which', async () => {
    const s = world()
    s.photo()
    s.w.claims.push({ key: `sha:${SHA}`, bank_line_id: L1, label: '' })
    assert.deepEqual((await page(s)).items[0].line, { id: L1, label: 'einer anderen Zeile' })
  })
  test('accounts for one tap: the rule’s for the merchant with its title, then those chosen last, four at most, each once', async () => {
    const s = world()
    s.photo()
    s.w.rules = [rule({}), rule({ id: 'r2', name: 'Anderes', match_strings: ['anderes'], cost_account: 'Porto' })]
    s.w.earlier = [
      entry({ account: 'besprechungskosten' }), entry({ account: 'Fahrtkosten', ba_amount: 100 }), entry({ account: 'Fahrtkosten' }), entry({ account: 'Verworfen', confirmed: false }), null,
      entry({ account: 'Büromaterial' }), entry({ account: 'Internet' }), entry({ account: 'Porto' }),
    ]
    assert.deepEqual((await page(s)).items[0].chips.map(c => [c.account, c.ba_amount, c.from, c.title]), [
      ['Besprechungskosten', 50, 'rule', 'Musterwirt – November 2026'], ['Fahrtkosten', 100, 'earlier', undefined], ['Büromaterial', 50, 'earlier', undefined], ['Internet', 50, 'earlier', undefined],
    ])
    // Two rules fit as well: both are offered. No date: no title, as it names the month
    s.w.rules = [rule({}), rule({ id: 'r2', name: 'Musterwirt Porto', cost_account: 'Porto' }), rule({ id: 'r3', active: false, cost_account: 'Alt' })]
    s.w.earlier = []
    s.photo(P, { read: sidecar({ read: { ...READ, date: null } }) })
    assert.deepEqual((await page(s)).items[0].chips.map(c => [c.account, c.from, c.title]), [['Besprechungskosten', 'rule', undefined], ['Porto', 'rule', undefined]])
  })
})

describe('one photo read', () => {
  const READING = photoFields({
    merchant: 'Musterwirt', date: '2026-11-19', invoice_number: '', amount: 44, currency: 'EUR', payment_words: 'Visa', country: 'AT', is_restaurant: true, car_cost: 'none',
    card_slip_only: false, document_type: 'receipt', vat_lines: [],
  })
  test('once: kept beside it under its own name; asked again, it is not read again', async () => {
    const s = world()
    s.photo(P, { read: null })
    s.reads(async () => READING)
    const item = await readInboxPhoto(s.db, P, s.deps, { now: s.now })
    assert.deepEqual([item.sha256, item.read?.amount, item.photo?.merchant, item.photo?.payment_words], [SHA, 44, 'Musterwirt', null])
    const kept = s.json<Record<string, unknown>>(`${P}.read.json`)!
    assert.deepEqual([kept.sha256, kept.name, (kept.photo as { payment_words: string }).payment_words], [SHA, 'foto-karte.jpg', 'Visa'])
    assert.equal((await readInboxPhoto(s.db, P, s.deps)).read?.amount, 44)
    assert.equal(s.steps.filter(x => x === 'claude').length, 1)
  })
  test('a read that failed is tried again; one a line has is not read', async () => {
    const s = world()
    s.photo(P, { read: sidecar({ read: null, photo: null, unread: 'failed' }) })
    s.reads(async () => READING)
    assert.equal((await readInboxPhoto(s.db, P, s.deps)).unread, null)
    const held = world()
    held.photo(P, { read: null })
    held.w.claims.push({ key: `sha:${SHA}`, bank_line_id: L1, label: 'Musterwirt' })
    assert.deepEqual((await readInboxPhoto(held.db, P, held.deps)).line, { id: L1, label: 'Musterwirt' })
    assert.ok(!held.steps.includes('claude'))
  })
  test('no longer there: 404, also when it left while it was read — then nothing is left beside it', async () => {
    const s = world()
    await assert.rejects(readInboxPhoto(s.db, P, s.deps), refusal('receipt_gone', 404))
    s.photo(P, { read: null })
    s.reads(async () => { s.w.files.delete(P); return READING })
    await assert.rejects(readInboxPhoto(s.db, P, s.deps), refusal('receipt_gone', 404))
    assert.deepEqual(s.inbox(), [])
  })
  test('read but not kept: said all the same', () => quiet(async () => {
    const s = world()
    s.photo(P, { read: null })
    s.reads(async () => READING)
    s.w.before = name => { if (name === `save ${P}.read.json`) throw new Error('down') }
    assert.equal((await readInboxPhoto(s.db, P, s.deps)).read?.amount, 44)
  }))
})

describe('the match', () => {
  test('a pair, its line named; nothing is written and Claude is not asked', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    const m = await match(s)
    assert.deepEqual(m.pairs, [{ path: P, lineId: L1, on: 'card' }])
    assert.deepEqual([Object.keys(m.lines), m.lines[L1].amount, m.lines[L1].booked_on, m.near], [[L1], 44, '2026-11-21', {}])
    assert.deepEqual([s.writes, s.steps.includes('claude')], [[], false])
  })
  test('two photos for one debit, one of them unread: neither is attached', async () => {
    const s = world([debit(L1, 44, '19.11. 20:15')])
    s.photo()
    s.photo(pathOf('b'), { read: null, bytes: JPEG_B })
    s.w.added.set(pathOf('b'), '2026-11-19T19:30:00Z')
    assert.deepEqual((await match(s)).pairs, [])
  })
  test('a debit with a Beleg is no second choice for another, booked or not', async () => {
    const s = world([debit(L1, 44, '19.11. 20:15', { status: 'booked', receipt_path: `${L1}/x.jpg` }), debit(L2, 44, '20.11. 00:40')])
    s.photo()
    assert.deepEqual((await match(s)).pairs.map(p => p.lineId), [L2])
  })
  test('its debit has a Beleg already: that line is named, and no other debit offered in its place', async () => {
    const s = world([debit(L1, 44, '19.11. 20:15', { receipt_path: `${L1}/x.jpg` }), { ...debit(L2, 12, '19.11. 09:10'), booked_on: '2026-12-20' }])
    s.photo()
    const m = await match(s)
    assert.deepEqual([m.pairs, m.open, m.near, Object.keys(m.lines)], [[], [{ path: P, why: 'has_beleg', lineIds: [L1] }], {}, [L1]])
  })
  test('… but where the bank names another merchant there, it may be another shop’s: the free ones to choose too', async () => {
    // A meal of 40 whose tip was not entered; 40 at another shop that day; its own debit under the operator's name
    const bill = { read: sidecar({ read: { ...READ, amount: 40 }, photo: { ...PHOTO, tip: null, paid_total: null } }), data: dataOf({ entry: entry({ tip: null, paid: null }) }) }
    const own = debit(L2, 44, '19.11. 20:15', {}, 'HUBER GASTRO GMBH\\\\WIEN\\1020')
    for (const [why, o] of [['has_beleg', { receipt_path: `${L1}/x.pdf` }], ['skipped', { status: 'skipped' }], ['booked', { status: 'booked' }]] as const) {
      const s = world([debit(L1, 40, '19.11. 17:40', o, 'MUSTER TANKSTELLE\\\\WIEN\\1100'), own])
      s.photo(P, bill)
      const m = await match(s)
      assert.deepEqual([m.pairs, m.open, m.near, Object.keys(m.lines).sort()], [[], [{ path: P, why, lineIds: [L1] }], { [P]: [L2] }, [L1, L2]], why)
      const named = world([debit(L1, 40, '19.11. 17:40', o), own])
      named.photo(P, bill)
      assert.deepEqual((await match(named)).near, {}, why)
    }
  })
  test('… two taxis share the trade, not the name', async () => {
    const near = async (payee: string) => {
      const s = world([debit(L1, 44, '19.11. 08:10', { receipt_path: `${L1}/x.pdf` }, payee), debit(L2, 48, '19.11. 20:15', {}, 'TAXI HUBER\\\\WIEN')])
      s.photo(P, { read: sidecar({ photo: { ...PHOTO, merchant: 'Taxi Huber', is_restaurant: false, bill: 44, tip: null, paid_total: null } }) })
      return (await match(s)).near
    }
    assert.deepEqual([await near('TAXI MUSTER\\\\WIEN'), await near('TAXI HUBER\\\\WIEN')], [{ [P]: [L2] }, {}])
    // None free: still said that it may be another's (receipt-list.ts `maybe_booked`)
    const only = world([debit(L1, 44, '19.11. 17:40', { status: 'booked' }, 'BEISPIELSHOP\\\\WIEN\\1110')])
    only.photo()
    assert.deepEqual((await match(only)).near, { [P]: [] })
  })
  test('two debits of one payee and amount are told apart by the card’s day and time', async () => {
    const s = world([debit(L1, 44, '19.11. 13:10'), debit(L2, 44, '20.11. 00:40')])
    s.photo()
    assert.deepEqual(Object.values((await match(s)).lines).map(l => l.label), ['21.11.2026 MUSTERWIRT 44,00 € · Karte 19.11. 13:10', '21.11.2026 MUSTERWIRT 44,00 € · Karte 20.11. 00:40'])
  })
  test('taken off a line: not that line’s by itself, whichever copy of the photo says so', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry(), not_lines: [L1] }) })
    assert.deepEqual((await match(s)).pairs, [])
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.photo(pathOf('b'), { data: dataOf({ entry: entry(), not_lines: [L1] }) })
    assert.deepEqual((await match(s)).pairs, [])
  })
  test('no debit and there should be one by now: the five free ones nearest its day; too early to say, or not loaded: none', () => quiet(async () => {
    const days = ['16', '17', '18', '19', '20', '21', '21'].map((d, i) => debit(`${i}aaaaaaa-1111-4111-8111-111111111111`, 10 + i, `${d}.11. 12:00`))
    const far = { data: dataOf({ entry: entry({ bill: 70, tip: null, paid: null }) }) }
    const s = world([...days, debit(L2, 99, '19.11. 12:00', { status: 'booked' })])
    s.w.lines.push({ ...debit(L1, 5, '01.12. 12:00', { status: 'skipped' }), booked_on: '2026-12-02' })
    s.photo(P, far)
    const m = await match(s)
    assert.deepEqual(m.near[P].map(id => id[0]), ['3', '2', '4', '1', '5'])
    assert.deepEqual(Object.keys(m.lines).sort(), [...m.near[P]].sort())
    // The statement ends the day after the receipt: its debit is still to come
    const early = world([{ ...debit(L2, 12, '19.11. 09:10'), booked_on: '2026-11-20' }])
    early.photo(P, far)
    assert.deepEqual((await match(early)).near, {})
    // Not readable: by the day it was photographed
    const blind = world([{ ...debit(L2, 12, '19.11. 09:10'), booked_on: '2026-11-20' }])
    blind.photo(P, { read: sidecar({ read: null, photo: null, unread: 'failed' }) })
    blind.w.added.set(P, '2026-11-25T10:00:00Z')
    assert.deepEqual((await match(blind)).near, { [P]: [L2] })
    // The bill says „Bar“, as some print it whatever was used: the same lines
    const cash = world([{ ...debit(L2, 12, '19.11. 09:10'), booked_on: '2026-11-28' }])
    cash.photo(P, { read: sidecar({ photo: { ...PHOTO, payment_words: 'Bar' } }) })
    const c = await match(cash)
    assert.deepEqual([c.pairs, c.open.map(o => o.why), c.near], [[], ['cash'], { [P]: [L2] }])
    const failed = world([{ ...debit(L2, 12, '19.11. 09:10'), booked_on: '2026-12-20' }])
    failed.photo(P, far)
    failed.w.added.set(P, '2026-11-19T13:30:00Z')
    failed.w.before = name => { if (name === `load ${P}.data.json`) throw new Error('down') }
    assert.deepEqual((await match(failed)).near, {})
  }))
})

describe('attached by the page itself („card“)', () => {
  const card = (s: World, lineId = L1) => s.drop({ lineId, card: true })
  const why = (r: Awaited<ReturnType<typeof card>>) => (r.status === 'open' ? r.reason : r.status)
  test('its debit: on the line with the entry, the inbox empty', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry(), not_lines: [L2] }) })
    const r = await card(s)
    assert.deepEqual([r.status, r.status === 'attached' && r.on, r.status === 'attached' && r.line_id], ['attached', 'card', L1])
    assert.deepEqual([s.entryOn(L1), s.line(L1).receipt_name, s.inbox()], [entry(), 'foto-karte.jpg', []])
  })
  test('no longer the one it can belong to: left where it is, nothing written', async () => {
    const cases: [string, (s: World) => void][] = [
      ['removed from this line', s => s.photo(P, { data: dataOf({ entry: entry(), not_lines: [L1] }) })],
      ['another amount', s => s.photo(P, { data: dataOf({ entry: entry({ bill: 50, paid: 54 }) }) })],
      ['two debits fit', s => { s.w.lines[1] = debit(L2, 44, '19.11. 21:00'); s.photo() }],
      ['not read', s => s.photo(P, { read: null, data: dataOf({ entry: entry() }) })],
      ['skipped', s => { s.w.lines[0] = { ...s.w.lines[0], status: 'skipped' }; s.photo() }],
      ['not there', s => { s.w.lines = s.w.lines.slice(1); s.photo() }],
    ]
    for (const [what, set] of cases) {
      const s = world()
      set(s)
      assert.equal(why(await card(s)), 'changed', what)
      assert.deepEqual([s.writes, s.steps.includes('claude')], [[], false], what)
    }
  })
  test('the entry changed while the copy was uploaded and it fits no more: the copy goes, the photo stays', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.w.before = name => {
      if (!name.startsWith(`save ${L1}/`)) return
      s.w.before = null
      s.photo(P, { data: dataOf({ entry: entry({ at: '2026-11-22T08:00:00.000Z', bill: 50, paid: 54 }) }) })
    }
    assert.equal(why(await card(s)), 'changed')
    assert.deepEqual([[...s.w.files.keys()].filter(p => p.startsWith(L1)), s.line(L1).receipt_path, s.inbox().length], [[], null, 3])
  })
  test('what was entered can’t be loaded or read: 503, never attached without it', async () => {
    const s = world()
    s.photo()
    s.w.files.set(`${P}.data.json`, new Uint8Array(Buffer.from('{"v":2}')))
    await assert.rejects(card(s), refusal('receipt_load_failed', 503))
    await assert.rejects(s.drop({ lineId: L1 }), refusal('receipt_load_failed', 503))
    // … also when only the look after the upload fails: the copy goes
    s.photo(P, { data: dataOf({ entry: entry() }) })
    let looks = 0
    s.w.before = name => { if (name === `load ${P}.data.json` && ++looks === 2) throw new Error('down') }
    await assert.rejects(card(s), refusal('receipt_load_failed', 503))
    assert.deepEqual([[...s.w.files.keys()].filter(p => p.startsWith(L1)), s.inbox().length], [[], 3])
  })
  test('another device attached it and it was taken off the line meanwhile: not put back', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.w.before = async name => {
      if (!name.startsWith(`save ${L1}/`)) return
      s.w.before = null
      assert.equal(why(await card(s)), 'attached')
      await s.back(L1)
    }
    assert.equal(why(await card(s)), 'changed')
    assert.equal(s.line(L1).receipt_path, null)
    assert.equal(s.inbox().length, 3)
    // … or discarded
    const gone = world()
    gone.photo()
    gone.w.before = name => { if (name.startsWith(`save ${L1}/`)) gone.w.files.clear() }
    await assert.rejects(card(gone), refusal('receipt_gone', 404))
    assert.deepEqual([gone.line(L1).receipt_path, gone.w.files.size], [null, 0])
  })
  test('an entry newer than the line’s that can’t go there: its files stay, and the photo says which line', () => quiet(async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.onLine(L1, dataOf({ entry: entry({ at: '2026-11-19T13:00:00.000Z', with: '' }) }), { status: 'booked' })
    await assert.rejects(card(s), refusal('line_booked', 409))
    assert.deepEqual([s.inbox().length, s.entryOn(L1)?.with], [3, ''])
    assert.equal((await page(s)).items[0].line?.id, L1)
  }))
  test('its own line, files left behind: cleared away, a newer entry first put on the line', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.onLine(L1, dataOf({ entry: entry({ at: '2026-11-19T13:00:00.000Z', with: '' }) }))
    assert.equal(why(await card(s)), 'attached')
    assert.deepEqual([s.inbox(), s.entryOn(L1)], [[], entry()])
  })
  const left = (o: Parameters<World['photo']>[1] = {}) => { const s = world(); s.onLine(L1, dataOf({ entry: entry() })); s.photo(P, { data: dataOf({ entry: entry() }), ...o }); return s }
  test('… but not while „Beleg entfernen“ may be running, nor without the line’s own copy', async () => {
    // Put there a minute ago, to be taken off the line
    const fresh = left({ read: sidecar({ at: '2026-11-23T07:59:00.000Z' }), data: dataOf({ entry: entry(), not_lines: [L1] }) })
    const lost = left()
    lost.w.files.delete(lost.line(L1).receipt_path!)
    for (const s of [fresh, lost]) {
      assert.equal(why(await card(s)), 'duplicate')
      assert.deepEqual([s.inbox().length, s.writes], [3, []])
    }
  })
  test('„Beleg entfernen“ broke off, the photo is on its line still: cleared away once that is long enough ago', async () => {
    const s = left({ data: dataOf({ entry: entry(), not_lines: [L1] }) })
    assert.equal(why(await card(s)), 'attached')
    assert.deepEqual([s.inbox(), s.entryOn(L1), s.line(L1).receipt_path !== null], [[], entry(), true])
  })
  test('added again though its line has it: read by nobody, it goes two minutes after it was put there', async () => {
    for (const status of ['open', 'booked'] as const) {
      const s = world()
      s.onLine(L1, dataOf({ entry: entry() }), { status })
      s.photo(P, { read: null })
      const at = async (added: string | null) => { if (added) s.w.added.set(P, added); return [why(await card(s)), s.inbox().length] }
      assert.deepEqual([await at(null), await at('2026-11-23T08:00:00.000Z'), await at('2026-11-23T07:59:00.000Z')], [['duplicate', 1], ['duplicate', 1], ['duplicate', 1]], status)
      assert.deepEqual([await at('2026-11-23T07:57:00.000Z'), s.entryOn(L1), s.line(L1).status], [['attached', 0], entry(), status])
    }
  })
  test('„Beleg entfernen“ in every moment of clearing away: the photo and its newest entry are somewhere', async () => {
    const newest = entry({ at: '2026-11-20T10:00:00.000Z', with: 'Berta Muster' })
    const start = () => { const s = world(); s.photo(P, { data: dataOf({ entry: newest }) }); s.onLine(L1, dataOf({ entry: entry() })); return s }
    const count = start()
    await card(count)
    for (let k = 0; k < count.steps.length; k++) {
      const s = start()
      let n = 0
      s.w.before = async () => {
        if (n++ !== k) return
        s.w.before = null
        await s.back(L1)
      }
      await card(s).catch(() => {})
      const photos = s.inbox().filter(p => p.endsWith('.jpg'))
      assert.ok(photos.some(p => s.json(`${p}.data.json`)?.entry?.at === newest.at), `step ${k}: ${count.steps[k]}`)
    }
  })
  test('taken off and entered anew right before the photo leaves the inbox: the entry goes after it, also when a step fails once', async () => {
    for (const fails of [null, `stat ${P}`, `load ${P}.data.json`, 'list']) {
      const s = world()
      s.photo(P, { data: dataOf({ entry: entry() }) })
      s.onLine(L1, dataOf({ entry: entry() }))
      let back = ''
      s.w.before = async name => {
        if (!name.startsWith(`remove ${P} `)) return
        s.w.before = null
        back = (await s.back(L1)).back!
        await saveReceiptEntry(s.db, { path: P, sha256: SHA, base_at: AT, entry: { ...BODY, with: 'Berta Muster' } }, s.deps, { now: s.now })
        s.w.before = later => { if (later === fails) { s.w.before = null; throw new Error('down') } }
      }
      await card(s)
      assert.equal(s.json(`${back}.data.json`)?.entry?.with, 'Berta Muster', String(fails))
      assert.deepEqual(s.inbox(), [back, `${back}.data.json`, `${back}.read.json`], String(fails))
    }
  })
  test('a draft on its way then never replaces what was confirmed and went back with the photo', async () => {
    const s = left()
    let back = ''
    s.w.before = async name => {
      if (!name.startsWith(`remove ${P} `)) return
      s.w.before = null
      back = (await s.back(L1)).back!
      await saveReceiptEntry(s.db, { path: P, sha256: SHA, base_at: AT, entry: { ...BODY, with: '', confirmed: false } }, s.deps, { now: s.now })
    }
    await card(s)
    assert.deepEqual([s.json(`${back}.data.json`)?.entry, s.inbox().filter(p => p.startsWith(P))], [entry(), []])
  })
  test('not removed from the bucket: its entry stays beside it', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    const remove = s.deps.inbox.remove
    s.deps.inbox.remove = async paths => { if (!paths.includes(P)) await remove(paths) }
    assert.equal(why(await card(s)), 'attached')
    assert.equal(s.json(`${P}.data.json`)?.entry?.at, AT)
  })
  test('taken off again: its entry with it, under a name „Belege“ knows, and not matched to that line', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    // The owner's „Zu …“ keeps the name too, whatever the page calls it
    assert.equal(why(await s.drop({ lineId: L1, name: 'Mittagessen.jpg' })), 'attached')
    const { back } = await s.back(L1)
    const [item] = await listInboxPhotos(s.db, s.deps)
    assert.deepEqual([item.path, item.data], [back, { v: 1, sha256: SHA, not_lines: [L1], entry: entry() }])
    assert.deepEqual((await match(s)).pairs, [])
  })
  test('another photo of the same meal is none of the line’s', async () => {
    const s = world()
    s.photo(P, { bytes: JPEG_B, read: sidecar({ sha256: SHA_B }) })
    s.onLine(L1, null)
    assert.equal(why(await card(s)), 'changed')
  })
})

describe('the routes', () => {
  const src = (...path: string[]) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', ...path, 'route.ts'), 'utf8')
  const before = (s: string, a: RegExp, b: RegExp) => { assert.match(s, a); assert.match(s, b); assert.ok(s.search(a) < s.search(b), `${a} before ${b}`) }
  test('each asks for the signed-in user first, and a path only as a phone’s photo in the inbox', () => {
    for (const [route, work] of [['', /inboxForPage\(/], ['read', /readInboxPhoto\(s/], ['data', /saveReceiptEntry\(s/], ['match', /matchInbox\(s/], ['photo', /inboxPhotoView\(a/]] as const) {
      const s = src('receipts', route)
      before(s, /const auth = await requireUser\(\)\n\s+if \(!auth\.ok\) return auth\.response\n/, work)
      assert.match(s, new RegExp(`export const maxDuration = ${route === 'photo' ? 30 : 60}\\n`))
    }
    for (const route of ['read', 'data', 'photo']) assert.match(src('receipts', route), /if \(!dropPathOk\((?:body\.)?path\) \|\| !isCardPhoto\((?:body\.)?path\)\) return apiError\(400/)
  })
  test('an entry is checked before it is saved; „Passt“ needs amounts that add up, once they were on screen', () => {
    const s = src('receipts', 'data')
    before(s, /if \(!entry\) return apiError\(400, 'invalid_request', ENTRY_TEXT\.incomplete\)/, /saveReceiptEntry\(s/)
    assert.match(s, /const problems = entry\.confirmed && entry\.amounts_seen \? entryProblems\(entry\) : \[\]\n\s+if \(problems\.length\) return apiError\(400/)
    assert.match(s, /if \(!timeOrNull\(body\.base_at\)\) return apiError\(400/)
    assert.match(s, /SHA256\.test\(body\.sha256\)\)\) return apiError\(400/)
  })
  test('the match: whose accounts are the owner’s is set first, and it needs the switch-over date', () => {
    const s = src('receipts', 'match')
    before(s, /setExpenseOwner\(expenseOwnerOf\(s\)\)/, /matchInbox\(s/)
    before(s, /if \(!s\.expenses_from\) throw new ReceiptError\('no_switch', DROP_TEXT\.noSwitch, 409\)/, /matchInbox\(s/)
    assert.ok(!/bookamat/i.test(s.replace(/\/\/.*/g, '')))
    before(src('bank-lines', 'drop'), /setExpenseOwner\(expenseOwnerOf\(s\)\)/, /await dropReceipt\(/)
  })
  test('„card“ on the drop route: with its line, never with „Verwerfen“, only a phone’s photo', () => {
    assert.match(src('bank-lines', 'drop'), /if \(body\.card !== undefined && \(body\.card !== true \|\| body\.line_id === undefined \|\| body\.discard !== undefined \|\| !isCardPhoto\(body\.path\)\)\) return apiError\(400/)
  })
  test('the photo: a link signed for ten minutes that no cache keeps', async () => {
    const signs: unknown[] = []
    const storage = (r: unknown) => ({ storage: { from: (bucket: string) => ({ createSignedUrl: async (path: string, seconds: number) => { signs.push([bucket, path, seconds]); return r } }) } }) as unknown as SupabaseClient
    assert.deepEqual(await inboxPhotoView(storage({ data: { signedUrl: 'https://x.example/a' }, error: null }), P), { ok: true, url: 'https://x.example/a' })
    assert.deepEqual(signs, [['receipts', P, 600]])
    const r = await inboxPhotoView(storage({ data: null, error: { message: 'Object not found' } }), P)
    assert.equal(r.ok ? 200 : r.status, 502)
    assert.match(src('receipts', 'photo'), /status: 303, headers: \{ 'Cache-Control': 'private, no-store' \}/)
  })
  test('another device’s entry goes with the 409', () => {
    const s = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8')
    before(s, /if \(err instanceof EntryChanged\) return NextResponse\.json\(\{ error: err\.message, code: err\.code, current: err\.current \}, \{ status: err\.status \}\)/, /if \(err instanceof ReceiptError\)/)
  })
  test('the Steuerkonten alone: one request, the other lists empty', async () => {
    const real = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (u: string | URL | Request) => {
      urls.push(String(u instanceof Request ? u.url : u))
      return new Response(JSON.stringify({ count: 1, next: null, previous: null, results: [{ id: 14, name: 'Porto', group: '2', section: 'Aufwand' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    try {
      const lists = await readCostAccounts({ username: 'muster', apiKey: 'x', country: 'at', year: 2026 } as unknown as Parameters<typeof readCostAccounts>[0], 2026)
      assert.deepEqual([urls.length, lists.year, lists.revenue_accounts, lists.purchasetax_accounts, lists.bank_accounts], [1, 2026, [], [], []])
      assert.match(urls[0], /preferences\/costaccounts\/\?group=2/)
      assert.ok(lists.cost_accounts.length === 1)
    } finally {
      globalThis.fetch = real
    }
    assert.match(src('expenses', 'accounts'), /if \(list !== null && list !== 'cost'\) return apiError\(400/)
    assert.match(src('expenses', 'accounts'), /await \(list \? readCostAccounts : readExpenseAccounts\)\(/)
  })
})
