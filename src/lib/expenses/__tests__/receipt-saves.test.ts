// Job 2: what this device still has to bring to Mado for a card receipt (components/receipts/saves.ts),
// and the list the page makes of it (page-items.ts), with stand-ins for the requests: photos and entries
// are kept until they are there, sent in order, and „Verwerfen“ waits. Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createSaves, type Saved, type SaveRequest } from '@/components/receipts/saves'
import { pageItems, type Reading } from '@/components/receipts/page-items'
import { differing, receiptLine } from '@/components/receipts/words'
import type { InboxPhoto } from '../receipt-data'
import type { Sent } from '../receipt-upload'
import { groupReceipts } from '../receipt-list'
import { BODY, entry, PHOTO, READ, SHA } from './card-inbox'

const P = 'inbox/00000000000000aa-foto-karte.jpg'
const FILE = new File([new Uint8Array(8)], 'IMG_1.jpg', { type: 'image/jpeg' })
const T = '2026-11-19T13:30:00.000Z'
const A1 = '2026-11-19T14:00:01.000Z', A2 = '2026-11-19T14:00:02.000Z', A3 = '2026-11-19T14:00:03.000Z'
const mine = (o: Partial<typeof BODY> = {}) => ({ ...BODY, ...o })
const tick = () => new Promise(r => setTimeout(r, 0))

// Each request answered from its queue, or held until `go`
function device(o: { upload?: (Sent | Promise<Sent>)[]; send?: (Saved | Promise<Saved>)[]; discard?: Sent[] } = {}) {
  const log: string[] = []
  const sent: (SaveRequest & { keepalive: boolean })[] = []
  let changes = 0
  const saves = createSaves({
    prepare: async file => { log.push(`prepare ${file.name}`); return new Blob([new Uint8Array(4)]) },
    hash: async () => SHA,
    upload: async path => { log.push(`upload ${path}`); return await (o.upload?.shift() ?? 'ok') },
    send: async (req, keepalive) => { log.push('send'); sent.push({ ...req, keepalive }); return await (o.send?.shift() ?? { at: A1 }) },
    discard: async path => { log.push(`discard ${path}`); return o.discard?.shift() ?? 'ok' },
    uploaded: path => { log.push(`uploaded ${path}`) },
    changed: () => { changes++ },
  })
  return { saves, log, sent, changes: () => changes }
}
const later = <T>() => { let go!: (v: T) => void; const p = new Promise<T>(r => { go = r }); return { p, go } }

describe('a photo on its way up', () => {
  test('made ready once, and sent again to the same path with the same bytes; then its entry goes, with its hash', async () => {
    const d = device({ upload: ['offline', 'offline'] })
    d.saves.add(P, FILE, T)
    await tick()
    assert.equal(d.saves.find(P)?.upload, 'offline')
    const out = await d.saves.save(P, mine(), { base: null })
    assert.equal(out, 'offline')
    assert.deepEqual(d.saves.find(P)?.unsent, { entry: mine(), base: null })
    d.saves.retry(P)
    await tick(); await tick()
    assert.deepEqual(d.log, ['prepare IMG_1.jpg', `upload ${P}`, `upload ${P}`, `upload ${P}`, `uploaded ${P}`, 'send'])
    assert.deepEqual(d.sent, [{ path: P, sha256: SHA, base_at: null, entry: mine(), keepalive: false }])
    assert.deepEqual([d.saves.find(P)?.unsent, d.saves.find(P)?.saved?.at], [null, A1])
  })
  test('an entry saved while it is on its way waits for it', async () => {
    const up = later<Sent>()
    const d = device({ upload: [up.p] })
    d.saves.add(P, FILE, T)
    const save = d.saves.save(P, mine(), { base: null })
    await tick()
    assert.deepEqual([d.sent.length, d.saves.find(P)?.saving], [0, true])
    up.go('ok')
    assert.deepEqual(await save, { at: A1 })
  })
  test('signed in or online again: what failed for that is sent, never what is only kept here or was refused', async () => {
    const d = device({ send: ['auth', 'busy'] })
    await d.saves.save(P, mine(), { base: null, sha256: SHA })
    d.saves.wake()
    await tick()
    assert.equal(d.sent.length, 2)
    assert.equal(d.saves.find(P)?.failed, 'busy')
    d.saves.keep(P, mine({ with: 'Ben Muster' }), A1)
    d.saves.wake()
    await tick()
    assert.equal(d.sent.length, 2)
    assert.equal(d.saves.find(P)?.unsent?.entry.with, 'Ben Muster')
  })
})

describe('an entry', () => {
  test('two quick ones: one after the other, the second based on the first', async () => {
    const first = later<Saved>()
    const d = device({ send: [first.p, { at: A2 }] })
    const a = d.saves.save(P, mine({ confirmed: false }), { base: null, sha256: SHA, keepalive: true })
    const b = d.saves.save(P, mine(), { base: null, sha256: SHA })
    await tick()
    assert.equal(d.sent.length, 1)
    first.go({ at: A1 })
    await Promise.all([a, b])
    assert.deepEqual(d.sent.map(s => [s.base_at, s.entry.confirmed, s.keepalive]), [[null, false, true], [A1, true, false]])
    assert.deepEqual([d.saves.find(P)?.saved?.at, d.saves.find(P)?.unsent], [A2, null])
  })
  test('the draft whose answer was lost is this device’s own: no conflict; another device’s is one, and nothing of either goes', async () => {
    const draft = mine({ confirmed: false, amounts_seen: false })
    const d = device({ send: ['offline', { current: { ...draft, at: A1 } }, { at: A2 }] })
    await d.saves.save(P, draft, { base: null, sha256: SHA })
    assert.deepEqual(await d.saves.save(P, mine(), { base: null, sha256: SHA }), { at: A2 })
    assert.deepEqual(d.sent.map(s => s.base_at), [null, null, A1])

    const theirs = entry({ with: 'Ben Muster', at: A3 })
    const e = device({ send: [{ current: theirs }] })
    assert.deepEqual(await e.saves.save(P, mine(), { base: A1, sha256: SHA }), { current: theirs })
    assert.equal(e.sent.length, 1)
    assert.deepEqual(e.saves.find(P)?.unsent, { entry: mine(), base: A1 })
  })
  test('the entry it was based on is no more: sent once more as the first', async () => {
    const d = device({ send: [{ current: null }, { at: A2 }] })
    assert.deepEqual(await d.saves.save(P, mine(), { base: A1, sha256: SHA }), { at: A2 })
    assert.deepEqual(d.sent.map(s => s.base_at), [A1, null])
  })
  test('the photo has another name by now: used from then on, also for „Verwerfen“', async () => {
    const Q = 'inbox/00000000000000bb-foto-karte.jpg'
    const d = device({ send: [{ at: A1, path: Q }] })
    await d.saves.save(P, mine(), { base: null, sha256: SHA })
    await d.saves.save(P, mine({ tip: null }), { base: null, sha256: SHA })
    // Always with the photo's hash: attached elsewhere meanwhile, the server finds its line by it
    assert.deepEqual(d.sent.map(s => [s.path, s.sha256]), [[P, SHA], [Q, SHA]])
    assert.equal(d.saves.find(P)?.path, Q)
    await d.saves.drop(P)
    assert.equal(d.log.at(-1), `discard ${Q}`)
  })
  test('booked meanwhile: nothing is left to send; gone: it stays to be said', async () => {
    const d = device({ send: ['booked'] })
    await d.saves.save(P, mine(), { base: null, sha256: SHA })
    assert.equal(d.saves.find(P)?.unsent, null)
    const e = device({ send: ['gone'] })
    await e.saves.save(P, mine(), { base: null, sha256: SHA })
    assert.deepEqual(e.saves.find(P)?.unsent?.entry, mine())
  })
})

describe('„Verwerfen“', () => {
  test('during the upload: the photo leaves the list at once, one request after it, no entry and no reading', async () => {
    const up = later<Sent>()
    const d = device({ upload: [up.p] })
    d.saves.add(P, FILE, T)
    await tick()
    const save = d.saves.save(P, mine(), { base: null })
    const drop = d.saves.drop(P)
    assert.deepEqual([d.saves.view(), d.saves.dropped(P)], [[], true])
    await tick()
    assert.equal(d.log.filter(l => l.startsWith('discard')).length, 0)
    up.go({ error: 'abgebrochen' })
    assert.deepEqual([await drop, await save], ['ok', 'gone'])
    assert.deepEqual(d.log, ['prepare IMG_1.jpg', `upload ${P}`, `discard ${P}`])
    // Uploaded after all: not read either
    const there = later<Sent>()
    const e = device({ upload: [there.p] })
    e.saves.add(P, FILE, T)
    await tick()
    const out = e.saves.drop(P)
    there.go('ok')
    assert.equal(await out, 'ok')
    assert.deepEqual(e.log, ['prepare IMG_1.jpg', `upload ${P}`, `discard ${P}`])
  })
  test('not possible right now: the photo is back, with what was entered', async () => {
    const d = device({ discard: ['offline'] })
    d.saves.keep(P, mine(), A1)
    assert.equal(await d.saves.drop(P), 'offline')
    assert.deepEqual(d.saves.view().map(l => l.unsent?.entry), [mine()])
  })
})

describe('what the page lists', () => {
  const photo = (o: Partial<InboxPhoto> = {}): InboxPhoto => ({ path: P, name: 'foto-karte.jpg', added: T, sha256: SHA, read: null, photo: null, unread: null, data: null, chips: [], ...o })
  const none = (): Reading => null
  const no = () => false
  test('a photo is there from the moment it is taken, with what is happening to it', async () => {
    const up = later<Sent>()
    const d = device({ upload: [up.p, 'ok'] })
    d.saves.add(P, FILE, T)
    const list = (r: Reading = null) => pageItems([], d.saves.view(), () => r, no).list
    assert.deepEqual(list().map(l => [l.path, l.item, l.local]), [[P, null, 'uploading']])
    up.go('offline')
    await tick(); await tick()
    assert.deepEqual(list().map(l => [l.item, l.local]), [[null, 'failed']])
    d.saves.retry(P)
    await tick(); await tick()
    assert.deepEqual(list('reading').map(l => [l.item?.sha256, l.local]), [[SHA, 'reading']])
    assert.equal(list({ item: photo({ read: READ, photo: PHOTO }) })[0].item?.photo?.merchant, 'Musterwirt')
  })
  test('„Nochmals lesen“ of a photo the list has as not readable: being read, then as it was read', () => {
    const draft = { v: 1 as const, sha256: SHA, not_lines: [], entry: entry({ at: A2, confirmed: false }) }
    const failed = photo({ unread: 'failed', data: draft })
    const of = (r: Reading, p = failed) => {
      const { list } = pageItems([p], [], () => r, no)
      const [row] = Object.values(groupReceipts(list, null, null, true)).flat()
      return [row.local, row.state, row.item?.photo?.merchant ?? null, row.item?.data?.entry?.at ?? null]
    }
    assert.deepEqual([of(null), of('waiting'), of('reading')], [[null, 'unread', null, A2], ['reading', 'reading', null, A2], ['reading', 'reading', null, A2]])
    // With what was entered since, where the answer has none
    const answer: Reading = { item: photo({ read: READ, photo: PHOTO }) }
    assert.deepEqual(of(answer), [null, 'missing', 'Musterwirt', A2])
    // It failed again, or never came: as before. One read, or on its line, needs none
    assert.deepEqual([of({ item: photo({ unread: 'failed' }) }), of('offline')], [[null, 'unread', null, A2], [null, 'unread', null, A2]])
    assert.deepEqual(of('offline', photo({ read: READ, photo: PHOTO })), [null, 'missing', 'Musterwirt', null])
    assert.deepEqual(of(answer, photo({ line: { id: 'l-1', label: 'Zeile' } })), [null, 'attached', null, null])
  })
  test('the entry just saved counts before a list asked for earlier, never before a newer one', async () => {
    const d = device({ send: [{ at: A2 }] })
    await d.saves.save(P, mine(), { base: null, sha256: SHA })
    const of = (p: InboxPhoto) => pageItems([p], d.saves.view(), none, no).list[0].item?.data?.entry
    assert.deepEqual([of(photo())?.at, of(photo({ data: { v: 1, sha256: SHA, not_lines: [], entry: entry({ at: A1 }) } }))?.at], [A2, A2])
    assert.equal(of(photo({ data: { v: 1, sha256: SHA, not_lines: [], entry: entry({ at: A3 }) } }))?.at, A3)
  })
  test('a change only this device has is „Zu prüfen“; a discarded photo is not listed', () => {
    const d = device()
    d.saves.keep(P, mine(), A1)
    const { list } = pageItems([photo({ read: READ, photo: PHOTO })], d.saves.view(), none, no)
    assert.deepEqual(groupReceipts(list, null, null, true).check.map(r => r.hint), ['changed'])
    assert.deepEqual(pageItems([photo()], [], none, () => true).list, [])
  })
  test('no longer in the inbox: gone, and said only while an entry was not saved; one uploaded after the list was asked for is not', async () => {
    const d = device({ send: ['gone'] })
    await d.saves.save(P, mine(), { base: null, sha256: SHA })
    const asked = d.saves.expected()
    const Q = 'inbox/00000000000000cc-foto-karte.jpg'
    d.saves.add(Q, FILE, T)
    await tick(); await tick()
    d.saves.listed(asked, [])
    const { list, gone } = pageItems([], d.saves.view(), none, no)
    assert.deepEqual([list.map(l => l.path), gone.map(l => l.path)], [[Q], [P]])
    d.saves.keep(P, null)
    assert.deepEqual(pageItems([], d.saves.view(), none, no).gone, [])
  })
  test('one line per receipt: the owner’s words before the reading’s; two entries by what differs', () => {
    const p = photo({ read: READ, photo: PHOTO })
    const now = Date.parse('2026-11-23T08:00:00Z')
    assert.equal(receiptLine(p, null, 'de', now).replace(/\s/g, ' '), 'Musterwirt · 19.11. · € 44,00')
    // Another year is shown: it may be misread
    const later = mine({ date: '2027-11-19' })
    assert.deepEqual([receiptLine(p, later, 'de', now), receiptLine(p, later, 'en', now)].map(x => x.split(' · ')[1]), ['19.11.2027', '19 Nov 2027'])
    assert.match(differing(mine(), later, p, 'de', 'Trinkgeld', now)[1], /19\.11\.2027/)
    assert.equal(receiptLine(p, { ...mine(), merchant: 'Gasthaus Beispiel', paid: 45 }, 'en', now).replace(/\s/g, ' '), 'Gasthaus Beispiel · 19 Nov · € 45,00')
    assert.equal(receiptLine(photo(), null, 'de'), '')
    const usd = photo({ read: { ...READ, currency: 'USD', foreign_total: 12 } as typeof READ, photo: { ...PHOTO, bill: null, tip: null, paid_total: null } })
    assert.match(receiptLine(usd, null, 'de'), /12,00 USD$/)
    const [a, b] = differing(mine(), mine({ account: 'Büromaterial' }), p, 'de', 'Trinkgeld').map(x => x.replace(/\s/g, ' '))
    assert.deepEqual([a, b], ['Anna Muster · € 44,00 · Besprechungskosten', 'Anna Muster · € 44,00 · Büromaterial'])
  })
})
