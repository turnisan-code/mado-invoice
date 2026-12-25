import './owner'
// Job 2: the lists of the page „Belege“ (lib/expenses/receipt-list.ts) and the queue its photos are
// read in (lib/expenses/receipt-queue.ts). Made-up receipts only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { groupReceipts, type ListItem } from '../receipt-list'
import { createReadQueue, type ReadAnswer } from '../receipt-queue'
import type { MatchAnswer } from '../photo-match'
import type { InboxPhoto } from '../receipt-data'
import type { PhotoRead, ReceiptEntry } from '@/types'

const SHA = 'a'.repeat(64)
const PHOTO: PhotoRead = {
  merchant: 'Musterpapier', country: 'AT', is_restaurant: false, car_cost: null, bill: 18.9, tip: null, paid_total: null, cash_given: null, change: null, payment_words: null,
  card_slip_only: false, vat_lines: [], vat_unread: false,
}
const READ = { amount: 18.9, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-04', vatin: null, document_type: 'receipt' } as const
const ENTRY: ReceiptEntry = {
  at: '2026-12-04T10:00:00Z', confirmed: true, amounts_seen: true, merchant: 'Musterpapier', date: '2026-12-04', currency: 'EUR', bill: 18.9, tip: null, paid: null,
  rates: [{ percent: 20, gross: 18.9, label: '' }], with: '', title: '', account: 'Büromaterial', ba_amount: 100, ba_tax: 100, rental: false,
}
const never = (path: string, o: Partial<InboxPhoto> = {}): InboxPhoto => ({ path, name: 'foto-karte.jpg', added: null, sha256: SHA, read: null, photo: null, unread: null, data: null, chips: [], ...o })
const read = (path: string, o: Partial<InboxPhoto> = {}) => never(path, { read: READ, photo: PHOTO, ...o })
const entered = (e: Partial<ReceiptEntry> = {}) => ({ data: { v: 1 as const, sha256: SHA, not_lines: [], entry: { ...ENTRY, ...e } } })
const li = (item: InboxPhoto, o: Partial<ListItem> = {}): ListItem => ({ path: item.path, item, takenAt: null, local: null, changed: false, ...o })
const answer = (open: MatchAnswer['open'], o: Partial<MatchAnswer> = {}): MatchAnswer => ({ pairs: [], open, lines: {}, near: {}, ...o })
const group = (list: ListItem[], match: MatchAnswer | null = answer([]), newest: string | null = '2026-12-05', reader = true) => {
  const g = groupReceipts(list, match, newest, reader)
  const say = (rs: typeof g.check) => rs.map(r => `${r.path} ${r.state}${r.hint ? ` ${r.hint}` : ''}${r.lineIds.length ? ` [${r.lineIds}]` : ''}`)
  return { check: say(g.check), waiting: say(g.waiting) }
}

describe('groupReceipts — „Zu prüfen“ or „Warten auf den Kontoauszug“', () => {
  test('photos never read are waiting to be read, one at a time; without a reader, or once it failed, they are not readable', () => {
    assert.deepEqual(group([li(never('a'), { local: 'reading' }), li(never('b'))]), { check: [], waiting: ['a reading', 'b reading'] })
    assert.deepEqual(group([li(never('a'))], undefined, undefined, false).check, ['a unread'])
    assert.deepEqual(group([li(never('a'), { local: 'failed' }), li(never('b', { unread: 'failed' }))]).check, ['a unread', 'b unread'])
  })
  test('details missing, a draft, prepared, attached, on its way up: all wait', () => {
    assert.deepEqual(group([
      li(read('a')), li(read('b', entered({ confirmed: false, amounts_seen: false }))), li(read('c', entered())), li(read('d', { line: { id: 'l1', label: 'Musterpapier' } })),
      { path: 'e', item: null, takenAt: null, local: 'uploading', changed: false },
    ]), { check: [], waiting: ['a missing', 'b missing', 'c ready', 'd attached', 'e uploading'] })
  })
  test('a photo stored on the phone goes up by itself: it waits', () => {
    assert.deepEqual(group([{ path: 'e', item: null, takenAt: null, local: 'stored', changed: false }]), { check: [], waiting: ['e uploading'] })
  })
  test('an upload that failed needs a tap', () => {
    assert.deepEqual(group([{ path: 'e', item: null, takenAt: null, local: 'failed', changed: false }]).check, ['e uploading'])
  })
  test('what the match leaves to the owner is to check; no line at all is not, before eight days', () => {
    const one = (o: MatchAnswer['open'][number], newest = '2026-12-05', near = {}) => group([li(read('a', entered()))], answer([o], { near }), newest)
    for (const why of ['cash', 'removed', 'booked', 'has_beleg', 'skipped', 'no_stamp'] as const) assert.deepEqual(one({ path: 'a', why, lineIds: ['l1'] }).check, [`a ready ${why} [l1]`])
    assert.deepEqual(one({ path: 'a', why: 'none', lineIds: ['l1', 'l2'] }).check, ['a ready no_stamp [l1,l2]'])
    // The line named may be another shop's: those to choose stand apart from it
    const beside = groupReceipts([li(read('a', entered()))], answer([{ path: 'a', why: 'has_beleg', lineIds: ['l1'] }], { near: { a: ['l3'] } }), '2026-12-05', true).check[0]
    assert.deepEqual([beside.hint, beside.lineIds, beside.near], ['has_beleg', ['l1'], ['l3']])
    // … and „Schon gebucht“ is asked then, not said, also with none to choose: its own debit may still come
    const booked = (near: Record<string, string[]>) => groupReceipts([li(read('a', entered()))], answer([{ path: 'a', why: 'booked', lineIds: ['l1'] }], { near }), '2026-12-05', true).check.map(r => [r.hint, r.lineIds, r.near])
    assert.deepEqual([booked({}), booked({ a: [] }), booked({ a: ['l3'] })], [[['booked', ['l1'], []]], [['maybe_booked', ['l1'], []]], [['maybe_booked', ['l1'], ['l3']]]])
    // A change not sent yet hides why: the line that can't take it is not offered then
    for (const [near, offered] of [[{ a: ['l3'] }, ['l3']], [{}, []]] as const) {
      const unsent = groupReceipts([li(read('a', entered()), { changed: true })], answer([{ path: 'a', why: 'has_beleg', lineIds: ['l1'] }], { near: near as Record<string, string[]> }), '2026-12-05', true).check[0]
      assert.deepEqual([unsent.hint, unsent.lineIds, unsent.near], ['changed', offered, []])
    }
    // „Bar“ on the bill, and no debit like it: those near its day all the same
    assert.deepEqual(one({ path: 'a', why: 'cash', lineIds: [] }, '2026-12-12', { a: ['l3'] }).check, ['a ready cash [l3]'])
    assert.deepEqual(one({ path: 'a', why: 'none', lineIds: [] }), { check: [], waiting: ['a ready'] })
    assert.deepEqual(one({ path: 'a', why: 'none', lineIds: [] }, '2026-12-12', { a: ['l3', 'l4'] }).check, ['a ready no_debit [l3,l4]'])
    assert.deepEqual(group([li(read('a'))], null, '2026-12-31').waiting, ['a missing'])
  })
  test('a photo nobody could read says that, and offers the lines near its day', () => {
    const typed = never('a', { unread: 'failed', ...entered({ confirmed: false, amounts_seen: false }) })
    assert.deepEqual(group([li(typed)], answer([{ path: 'a', why: 'none', lineIds: [] }], { near: { a: ['l3'] } }), '2026-12-31').check, ['a unread [l3]'])
  })
  test('two photos for one and the same debit: a duplicate?; one photo: this debit?; two for two debits: several', () => {
    const list = [li(read('a')), li(read('b'))]
    const several = (path: string, ...lineIds: string[]) => ({ path, why: 'several' as const, lineIds })
    assert.deepEqual(group(list, answer([several('a', 'l1'), several('b', 'l1')])).check, ['a missing double [l1]', 'b missing double [l1]'])
    assert.deepEqual(group(list, answer([several('a', 'l1')])).check, ['a missing no_stamp [l1]'])
    assert.deepEqual(group(list, answer([several('a', 'l1', 'l2'), several('b', 'l1', 'l2')])).check, ['a missing several [l1,l2]', 'b missing several [l1,l2]'])
  })
  test('a change that is only here, and what can’t be loaded, come first', () => {
    assert.deepEqual(group([li(read('a', entered()), { changed: true }), li(never('b', { load_failed: true }))], answer([{ path: 'a', why: 'cash', lineIds: [] }])).check, ['a ready changed', 'b unread load_failed'])
  })
})

describe('createReadQueue', () => {
  const setup = () => {
    const asked: string[] = []
    const waits: ((a: ReadAnswer | Error) => void)[] = []
    let changes = 0
    const q = createReadQueue({
      read: path => { asked.push(path); return new Promise((ok, no) => { waits.push(a => (a instanceof Error ? no(a) : ok(a))) }) },
      changed: () => { changes++ },
    })
    const end = async (a: ReadAnswer | Error) => { waits.shift()!(a); await new Promise(r => setImmediate(r)) }
    return { q, asked, end, changes: () => changes }
  }
  test('one at a time, in order; asked twice, read once', async () => {
    const { q, asked, end } = setup()
    for (const p of ['a', 'b', 'a', 'b']) q.ask(p)
    assert.deepEqual([asked, q.state('a'), q.state('b'), q.state('c')], [['a'], 'reading', 'waiting', null])
    await end({ item: read('a') })
    assert.deepEqual([asked, q.state('b')], [['a', 'b'], 'reading'])
    await end({ item: read('b') })
    q.ask('a')
    assert.deepEqual(asked, ['a', 'b'])
  })
  test('a failed one is not repeated by itself, only when asked again; the others go on', async () => {
    const { q, asked, end, changes } = setup()
    q.ask('a'); q.ask('b')
    await end(new Error('kaputt'))
    assert.deepEqual([q.state('a'), asked], [{ error: 'kaputt' }, ['a', 'b']])
    q.ask('a')
    await end('offline')
    assert.deepEqual([asked, q.state('b')], [['a', 'b'], 'offline'])
    const before = changes()
    q.ask('a', true); q.ask('a', true)
    assert.deepEqual([asked, changes() - before], [['a', 'b', 'a'], 2])
    await end({ item: read('a') })
    assert.deepEqual(q.state('a'), { item: read('a') })
  })
})
