// What this device keeps of a card receipt (components/receipts/saves.ts), with a stand-in for its
// store: one scene each. That nothing is lost in any other order is receipt-photo-orders.test.ts.
// Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createSaves, isLost, type Saved, type SaveRequest, type SavesDeps } from '@/components/receipts/saves'
import type { ReceiptEntry } from '@/types'
import type { EntryBody } from '../receipt-form'
import type { Change, Jot, Note, PhotoRecord, PhotoStore, Stored } from '../photo-record'

const tick = () => new Promise(r => setTimeout(r, 1))
const some = async () => { for (let i = 0; i < 5; i++) await tick() }
const T = (day: number) => `2026-12-2${day}T08:00:00.000Z`

const BLANK: EntryBody = {
  confirmed: false, amounts_seen: false, merchant: null, date: null, currency: null, bill: null, tip: null, paid: null, rates: null,
  with: '', title: '', account: '', ba_amount: 100, ba_tax: 100, rental: false,
}
// A „Passt“, or a draft
const NOTE = (id: string, guest: string, confirmed: boolean): Note => ({ id, base: null, at: T(1), entry: { ...BLANK, with: guest, confirmed, amounts_seen: confirmed } })
const rec = (o: Partial<PhotoRecord>): PhotoRecord => ({
  v: 1, key: 'P', path: 'P', user: 'a', taken_at: T(1), photo: 'made', type: 'image/jpeg', sha256: 's', tries: 1, send: null, kept: null, asked: [], saved: null, past: [], discarded: false, done: null, ...o,
})
// What an open form of an earlier page left
const JOT = (id: string, guest: string, way: Jot['way'], o: Partial<Jot> = {}): Jot => ({ key: 'P old', photo: 'P', path: 'P', user: 'a', note: NOTE(id, guest, false), way, taken_at: T(1), up: true, ...o })
const bytes = (n: number) => new Uint8Array([n, 1]).buffer
const file = (n: number) => new File([bytes(n)], 'IMG.jpg', { type: 'image/jpeg' })

type Disk = Map<string, Stored>
interface Phone extends Partial<SavesDeps> {
  jots?: Map<string, Jot>
  full?: () => boolean          // no room for a photo
  failAll?: () => boolean       // it can't be read
  failWrite?: () => boolean     // nor written, except an open form's words
  gone?: boolean                // a write is never answered
  during?: () => void           // what happens in another tab while one is written
}
// One page of Mado on a phone whose store holds `disk`
function phone(disk: Disk = new Map(), o: Phone = {}) {
  const log: string[] = []
  const jots = o.jots ?? new Map<string, Jot>()
  const store: PhotoStore = {
    all: async () => {
      if (o.failAll?.()) throw new Error('disk')
      return { records: [...disk.values()].map(s => structuredClone(s.record)), jots: [...jots.values()] }
    },
    jot: async j => { jots.set(j.key, structuredClone(j)) },
    unjot: async (k, id) => { if (!id || jots.get(k)?.note.id === id) jots.delete(k) },
    get: async k => disk.get(k) ?? null,
    update: async (k, change: Change) => {
      if (o.gone) return new Promise(() => {})
      if (o.failWrite?.()) throw new Error('disk')
      o.during?.()
      const was = disk.get(k) ?? null
      const { record, bytes: b } = change(was && structuredClone(was.record))
      if (b && o.full?.()) throw new Error('QuotaExceededError')
      if (record) disk.set(k, { record: structuredClone(record), bytes: b === undefined ? was?.bytes ?? null : b })
      else disk.delete(k)
      return record
    },
  }
  const saves = createSaves({
    prepare: async f => { log.push('prepare'); return new Blob([new Uint8Array([new Uint8Array(await f.arrayBuffer())[0], 2])], { type: 'image/jpeg' }) },
    hash: async b => `h${new Uint8Array(b)[0]}`,
    upload: async p => { log.push(`upload ${p}`); return 'ok' },
    send: async r => { log.push(`send ${r.entry.with}`); return { at: T(5) } },
    discard: async p => { log.push(`discard ${p}`); return 'ok' },
    uploaded: () => {}, changed: () => {}, open: async () => store, now: () => Date.parse(T(5)), ...o,
  })
  return { saves, log, disk, jots, store }
}

describe('a photo on the phone', () => {
  test('one whose making upright ends the page is sent as it is at the third start', async () => {
    const disk: Disk = new Map()
    let left = 0
    for (; left < 6; left++) {
      // The page ends the moment the photo is drawn: nothing after that happens
      const d = phone(disk, { prepare: () => { d.log.push('prepare'); return new Promise<Blob>(() => {}) } })
      await d.saves.start('a')
      if (!left) d.saves.add('P', file(1), T(1))
      await some()
      if (d.log.includes('upload P')) break
    }
    assert.equal(left, 2)
    assert.equal(disk.get('P')!.record.photo, 'sent')
  })
  test('ten waiting and no network: one request each time Mado wakes, the newest photo’s; none is lost', async () => {
    const disk: Disk = new Map(Array.from({ length: 10 }, (_, i) => [`P${i}`, { record: rec({ key: `P${i}`, path: `P${i}`, taken_at: `2026-12-2${i}T08:00:00.000Z`, sha256: `s${i}` }), bytes: bytes(i) }]))
    const d = phone(disk, { upload: async p => { d.log.push(`upload ${p}`); return 'offline' } })
    await d.saves.start('a')
    await tick()
    assert.deepEqual(d.log, ['upload P9'])
    assert.deepEqual(d.saves.view().map(l => [l.upload, l.safe]), Array(10).fill(['offline', true]))
    d.saves.wake(); d.saves.wake()
    await tick()
    assert.equal(d.log.length, 2)
    assert.equal(disk.size, 10)
  })
  test('another account’s is neither shown nor sent, nor touched; nor one of a later Mado', async () => {
    const disk: Disk = new Map([['A', { record: rec({ key: 'A', path: 'A', user: 'b', send: NOTE('n', 'fremd', true) }), bytes: bytes(1) }], ['B', { record: { ...rec({ key: 'B', path: 'B' }), v: 2 } as unknown as PhotoRecord, bytes: bytes(1) }]])
    const before = structuredClone([...disk])
    const d = phone(disk)
    await d.saves.start('a')
    d.saves.wake()
    await tick()
    assert.deepEqual([d.log, d.saves.view(), [...disk]], [[], [], before])
  })
  test('a tab that is behind sends no photo another one brought up: it may be on its line by now', async () => {
    const disk: Disk = new Map([['P', { record: rec({}), bytes: bytes(1) }]])
    let net: 'ok' | 'offline' = 'offline'
    const one = phone(disk, { upload: async p => { one.log.push(`upload ${p}`); return net } })
    await one.saves.start('a'); await tick()
    // It is made to try again without a look at the store first: „Erneut versuchen“
    const two = phone(disk)
    await two.saves.start('a'); await tick()
    net = 'ok'
    one.log.length = 0
    await one.saves.retry('P'); await tick()
    assert.deepEqual([two.log, one.log, one.saves.find('P')?.upload], [['upload P'], [], 'ok'])
  })
  test('the same photo again: one upload, and its form is the first one’s; not where something is being typed', async () => {
    for (const typing of [false, true]) {
      const twins: string[][] = []
      const d = phone(new Map(), { twin: (a, b) => { twins.push([a, b]); return !typing } })
      await d.saves.start('a')
      d.saves.add('P', file(1), T(1)); await some()
      d.saves.add('Q', file(1), T(2)); await some()
      assert.deepEqual(twins, [['Q', 'P']])
      assert.deepEqual(d.log.filter(l => l.startsWith('upload')), typing ? ['upload P', 'upload Q'] : ['upload P'])
      assert.equal(d.saves.find('Q')?.path, typing ? 'Q' : 'P')
      assert.equal([...d.disk.values()].filter(s => !s.record.done).length, 0)
    }
  })
  test('… but the server is asked again first: one another device discarded meanwhile goes up anew, taken here before or only listed', async () => {
    for (const here of [true, false]) for (const there of [true, false]) {
      let list = ['P']
      const twins: string[][] = []
      const d: ReturnType<typeof phone> = phone(new Map(), {
        listedAs: () => (list.includes('P') ? 'P' : null), twin: (a, b) => { twins.push([a, b]); return true },
        list: async () => { d.log.push('list'); if (!there) list = []; d.saves.listed(d.saves.expected(), list) },
      })
      await d.saves.start('a')
      if (here) { list = []; d.saves.add('P', file(1), T(1)); await some(); list = ['P'] }
      d.log.length = 0
      d.saves.add('Q', file(1), T(2)); await some()
      assert.deepEqual([d.log, twins], there ? [['prepare', 'list'], [['Q', 'P']]] : [['prepare', 'list', 'upload Q'], []], `${here} ${there}`)
    }
  })
  test('… once for all that are added together, also when no answer comes: the new photo among them waits for one answer, not for each', async () => {
    for (const answers of [true, false]) {
      let now = 0
      const known = ['h1', 'h2', 'h3']
      const d: ReturnType<typeof phone> = phone(new Map(), {
        listedAs: sha => (known.includes(sha) ? `there-${sha}` : null), now: () => Date.parse(T(5)) + now,
        list: async () => { d.log.push('list'); now += 2_000; if (answers) d.saves.listed(d.saves.expected(), known.map(k => `there-${k}`)) },
      })
      await d.saves.start('a')
      for (const n of [1, 2, 3, 4]) d.saves.add(`P${n}`, file(n), T(n))
      await some(); await some()
      assert.deepEqual(d.log, ['prepare', 'list', 'prepare', 'prepare', 'prepare', 'upload P4'], `${answers}`)
      // Another time: by then it can have been discarded elsewhere
      now += 60_000
      d.log.length = 0
      d.saves.add('Q', file(1), T(5)); await some()
      assert.deepEqual(d.log, ['prepare', 'list'], `${answers}`)
    }
  })
  test('left by a page that ended before it was drawn: the list is asked for first, as this page may have none yet; it does not go up a second time', async () => {
    const disk: Disk = new Map([1, 2].map(n => [`P${n}`, { record: rec({ key: `P${n}`, path: `P${n}`, photo: 'raw', sha256: null, tries: 0 }), bytes: bytes(n) }]))
    let list: string[] = []
    const d: ReturnType<typeof phone> = phone(disk, { listedAs: sha => list.find(l => l === `there-${sha}`) ?? null, list: async () => { d.log.push('list'); list = ['there-h1'] } })
    await d.saves.start('a'); await some(); await some()
    assert.deepEqual(d.log, ['prepare', 'list', 'upload P2', 'prepare'])
  })
  test('no room for it: not said to be safe, what was typed is; stored once there is room', async () => {
    let full = true
    const d = phone(new Map(), { full: () => full, upload: async () => 'offline' })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1))
    await some()
    void d.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null })
    await some()
    assert.deepEqual([d.saves.storage(), d.saves.find('P')?.safe, d.disk.get('P')?.record.photo, d.disk.get('P')?.record.send?.entry.with], ['none', false, 'lost', 'Anna Muster'])
    full = false
    d.saves.wake()
    await some()
    assert.deepEqual([d.saves.storage(), d.saves.find('P')?.safe, d.disk.get('P')?.record.photo], ['ok', true, 'made'])
  })
  test('two at once: the second is stored while the first is still being drawn', async () => {
    const d = phone(new Map(), { prepare: () => new Promise<Blob>(() => {}) })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); d.saves.add('Q', file(2), T(2)); await some()
    assert.deepEqual(['P', 'Q'].map(k => [d.disk.get(k)?.record.photo, !!d.disk.get(k)?.bytes, d.saves.find(k)?.safe]), [['raw', true, true], ['raw', true, true]])
  })
  test('the newest goes up first, once the one on its way is there', async () => {
    const ends: (() => void)[] = []
    const d = phone(new Map(), { upload: p => { d.log.push(p); return new Promise(done => ends.push(() => done('ok'))) } })
    await d.saves.start('a')
    for (const n of [1, 2, 3]) d.saves.add(`P${n}`, file(n), T(n))
    await some()
    for (let i = 0; i < 3; i++) { ends[i](); await some() }
    assert.deepEqual(d.log.filter(l => l !== 'prepare'), ['P1', 'P3', 'P2'])
  })
  test('„Erneut versuchen“ of one another tab discarded meanwhile sends nothing', async () => {
    let up: 'offline' | 'ok' = 'offline'
    const d = phone(new Map(), { upload: async p => { d.log.push(`upload ${p}`); return up } })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await some()
    d.disk.set('P', { ...d.disk.get('P')!, record: { ...d.disk.get('P')!.record, discarded: true } })
    up = 'ok'
    void d.saves.retry('P'); await some()
    assert.deepEqual([d.log, d.saves.view()], [['prepare', 'upload P'], []])
  })
  test('„Verwerfen“ is asked for only once this phone remembers it: else the photo could come back', async () => {
    const disk: Disk = new Map([['P', { record: rec({ photo: 'sent', send: NOTE('n', 'x', false) }), bytes: null }]])
    let gone = false
    const d = phone(disk, { send: async () => 'auth', get gone() { return gone } } as never)
    await d.saves.start('a'); await tick()
    gone = true
    void d.saves.drop('P'); await tick(); await tick()
    assert.deepEqual(d.log, [])
  })
  test('said to be lost here, and another tab stored it after all: it goes up', async () => {
    const disk: Disk = new Map([['P', { record: rec({ photo: 'lost', send: NOTE('n', 'x', true) }), bytes: null }]])
    const d = phone(disk, { send: async r => { d.log.push(`send ${r.entry.with}`); return d.log.includes('upload P') ? { at: T(5) } : 'gone' } })
    await d.saves.start('a'); await tick()
    assert.deepEqual([d.log, d.saves.find('P')?.gone], [['send x'], true])
    disk.set('P', { record: { ...disk.get('P')!.record, photo: 'made' }, bytes: bytes(1) })
    d.saves.wake(); await some()
    assert.ok(d.log.includes('upload P'))
  })
  test('no store: as before, and never said to be safe', async () => {
    const d = phone(new Map(), { open: async () => null, upload: async () => 'offline' })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await tick(); await tick()
    assert.deepEqual([d.saves.find('P')?.safe, d.saves.storage()], [false, 'none'])
  })
  test('the store did not open at first: asked for again when Mado wakes, and the photo is stored then', async () => {
    let n = 0
    const real = phone()
    const d = phone(new Map(), { upload: async () => 'offline', open: async () => (n++ ? { all: async () => ({ records: [], jots: [] }), get: async () => null, unjot: async () => {}, jot: async () => {}, update: async (k, c) => { const x = c(null); real.disk.set(k, { record: x.record!, bytes: x.bytes ?? null }); return x.record } } : null) })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await some()
    assert.deepEqual([d.saves.find('P')?.safe, d.saves.storage()], [false, 'none'])
    d.saves.wake(); await some()
    assert.deepEqual([d.saves.find('P')?.safe, d.saves.storage(), !!real.disk.get('P')?.bytes], [true, 'ok', true])
  })
  test('what goes up is made of bytes, also a photo sent as it is: never the camera’s file', async () => {
    const sent: Blob[] = []
    const d = phone(new Map(), { prepare: async f => f, upload: async (_, b) => { sent.push(b); return 'ok' } })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await some()
    assert.deepEqual([sent[0] instanceof File, (await sent[0].arrayBuffer()).byteLength, sent[0].type], [false, 2, 'image/jpeg'])
  })
  test('a file with nothing in it is no photo: not sent, not said to be safe, and the next is not the same one', async () => {
    const d = phone()
    await d.saves.start('a')
    for (const p of ['P', 'Q']) { d.saves.add(p, new File([], 'IMG.jpg', { type: 'image/jpeg' }), T(1)); await some() }
    assert.deepEqual([d.log, d.saves.view().map(l => [l.path, l.upload, l.safe])], [[], [['P', { error: 'lost' }, false], ['Q', { error: 'lost' }, false]]])
  })
  test('… nor on a further try, with an entry stored for it: „Passt“ twice, „Später“ and „Passt“, „Erneut versuchen“', async () => {
    const say = (guest: string, confirmed: boolean) => (d: ReturnType<typeof phone>) => void d.saves.save('P', NOTE('', guest, confirmed).entry, { base: null })
    const again = (d: ReturnType<typeof phone>) => void d.saves.retry('P')
    const ways = [[say('Anna Muster', true), say('Anna Muster', true)], [say('Anna', false), say('Anna Muster', true)], [say('Anna Muster', true), again, again]]
    for (const [i, way] of ways.entries()) {
      const d = phone()
      await d.saves.start('a')
      d.saves.add('P', new File([], 'IMG.jpg', { type: 'image/jpeg' }), T(1)); await some()
      for (const step of way) { step(d); await some() }
      assert.deepEqual([d.log, isLost(d.saves.find('P')), d.saves.find('P')?.unsent?.entry.with], [[], true, 'Anna Muster'], `${i}`)
    }
  })
  test('one that can’t be read is as good as empty: no browser’s words for it', async () => {
    const d = phone()
    await d.saves.start('a')
    d.saves.add('P', Object.assign(file(1), { arrayBuffer: async () => { throw new DOMException('could not be read', 'NotReadableError') } }), T(1)); await some()
    assert.deepEqual([d.log, isLost(d.saves.find('P'))], [[], true])
  })
  test('two at once: one is drawn after the other, as a phone has room for one', async () => {
    const ends: (() => void)[] = []
    const d = phone(new Map(), { prepare: f => new Promise(done => ends.push(() => done(f))) })
    await d.saves.start('a')
    for (const n of [1, 2]) d.saves.add(`P${n}`, file(n), T(n))
    await some()
    assert.equal(ends.length, 1)
    ends[0](); await some()
    assert.equal(ends.length, 2)
  })
  test('one the server lists is not gone; one missing is, until it is listed again', async () => {
    const d = phone()
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await some()
    const gone = (paths: string[]) => { d.saves.listed(d.saves.expected(), paths); return d.saves.find('P')!.gone }
    assert.deepEqual([gone(['P']), gone([]), gone(['P'])], [false, true, false])
  })
  test('storage that gives no answer: asked once, not at each step; again when Mado wakes', async () => {
    let asked = 0
    const never = async () => { asked++; throw new Error('timeout') }
    let opened = 0
    const d = phone(new Map(), { open: async () => { opened++; return { all: async () => ({ records: [], jots: [] }), jot: never, unjot: never, get: never, update: never } } })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await some(); await some()
    assert.deepEqual([asked, d.log, d.saves.storage(), opened], [1, ['prepare', 'upload P'], 'none', 1])
    d.saves.wake(); await some()
    assert.equal(opened, 2)
  })
  test('its bytes can’t be read just now: said as that, and tried again on waking', async () => {
    let read = false
    const disk: Disk = new Map([['P', { record: rec({}), bytes: bytes(1) }]])
    const store: PhotoStore = {
      all: async () => ({ records: [rec({})], jots: [] }), jot: async () => {}, unjot: async () => {}, update: async (_, change) => change(rec({})).record,
      get: async k => { if (!read) throw new Error('timeout'); return disk.get(k)! },
    }
    const d = phone(disk, { open: async () => store })
    await d.saves.start('a'); await some()
    assert.deepEqual([d.log, d.saves.find('P')?.upload, d.saves.find('P')?.safe], [[], { error: 'unread' }, true])
    read = true
    d.saves.wake(); await some()
    assert.deepEqual([d.log, d.saves.find('P')?.upload], [['upload P'], 'ok'])
  })
  test('a mark of one that is done goes after a day, a photo never', async () => {
    const disk: Disk = new Map([['P', { record: rec({ photo: 'sent', done: T(1) }), bytes: null }], ['Q', { record: rec({ key: 'Q', path: 'Q', photo: 'sent', done: '2026-12-25T07:00:00.000Z' }), bytes: null }], ['R', { record: rec({ key: 'R', path: 'R', taken_at: '2026-01-01T08:00:00.000Z' }), bytes: bytes(1) }]])
    const d = phone(disk, { upload: async () => 'auth' })
    await d.saves.start('a'); await tick()
    assert.deepEqual([...disk.keys()], ['Q', 'R'])
  })
})

describe('„Verwerfen“', () => {
  test('refused by the server: said, the photo is back, and what was typed is put away as it would have been', async () => {
    const d = phone(new Map(), { discard: async () => ({ error: 'x' }) })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1)); await some()
    d.saves.jot('P', { send: NOTE('', 'Anna', false).entry }, null); await some()
    assert.deepEqual(await d.saves.drop('P'), { error: 'x' }); await some()
    assert.deepEqual([!!d.saves.find('P'), d.disk.get('P')?.record.discarded], [true, false])
    assert.deepEqual([d.log.at(-1), d.jots.size], ['send Anna', 0])
  })
  test('… and a change typed over a „Passt“ this visit did not save stays one: never sent as a draft over it', async () => {
    const d = phone(new Map(), { discard: async () => ({ error: 'x' }) })
    await d.saves.start('a')
    d.saves.jot('P', { keep: NOTE('', 'Berta', false).entry }, T(2)); await some()
    assert.deepEqual(await d.saves.drop('P'), { error: 'x' }); await some()
    assert.deepEqual([d.log, d.saves.find('P')?.sending, d.saves.find('P')?.unsent], [[], null, { entry: NOTE('', 'Berta', false).entry, base: T(2) }])
    assert.deepEqual([d.disk.get('P')?.record.kept?.entry.with, d.jots.size], ['Berta', 0])
  })
  test('… and what stepped aside for it goes on by itself: a „Passt“ that waited for the upload, a photo that waited for its turn', async () => {
    for (const waits of ['the entry', 'the photo']) {
      const ends: (() => void)[] = []
      const d = phone(new Map(), { discard: async () => ({ error: 'x' }), upload: p => { d.log.push(`upload ${p}`); return new Promise(done => ends.push(() => done('ok'))) } })
      await d.saves.start('a')
      if (waits === 'the photo') { d.saves.add('Q', file(2), T(2)); await some() }
      d.saves.add('P', file(1), T(1)); await some()
      if (waits === 'the entry') void d.saves.save('P', NOTE('', 'Anna', true).entry, { base: null })
      const out = d.saves.drop('P'); await some()
      if (waits === 'the entry') ends.shift()!()
      assert.deepEqual(await out, { error: 'x' })
      ends.shift()?.(); await some()
      assert.deepEqual(d.log, waits === 'the entry' ? ['prepare', 'upload P', 'send Anna'] : ['prepare', 'upload Q', 'prepare', 'upload P'])
    }
  })
  test('… and one that arrived meanwhile is read, as any other; not one that was there before, nor one that did not arrive', async () => {
    for (const [when, how, reads] of [['meanwhile', 'ok', ['P']], ['before', 'ok', []], ['meanwhile', { error: 'y' }, []]] as const) {
      const read: string[] = []
      let end = () => {}
      const d = phone(new Map(), { discard: async () => ({ error: 'x' }), upload: () => new Promise(done => { end = () => done(how) }), uploaded: p => { read.push(p) } })
      await d.saves.start('a')
      d.saves.add('P', file(1), T(1)); await some()
      if (when === 'before') { end(); await some(); read.length = 0 }
      const out = d.saves.drop('P'); await some()
      end()
      assert.deepEqual(await out, { error: 'x' }); await some()
      assert.deepEqual(read, reads)
    }
  })
  test('… and another tab that was at it too leaves the photo alone from then on: else it would go with the „Passt“ given since', async () => {
    // A „Passt“ waits: of a record that is done, a tab opened later takes up nothing
    const disk: Disk = new Map([['P', { record: rec({ photo: 'sent', send: NOTE('n', 'Anna', true) }), bytes: null }]])
    const there = new Map<string, string | null>([['P', null]])
    let refused = false
    const ends: (() => void)[] = []
    const tab = () => phone(disk, {
      send: async r => { there.set(r.path, r.entry.with); return { at: T(5) } },
      discard: async p => { if (refused) await new Promise<void>(done => ends.push(done)); if (refused) return { error: 'x' }; there.delete(p); return 'ok' },
    })
    const [one, two] = [tab(), tab()]
    void one.saves.start('a'); void two.saves.start('a'); await some()
    refused = true
    const out = one.saves.drop('P'); await some()
    two.saves.wake(); await some()
    assert.equal(ends.length, 2)
    for (const end of ends) end()
    assert.deepEqual(await out, { error: 'x' }); await some()
    refused = false
    await one.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: T(5) }); await some()
    two.saves.wake(); await some()
    assert.deepEqual([[...there], two.saves.view().map(l => l.path)], [[['P', 'Anna Muster']], ['P']])
  })
  test('… but one that is gone stays so: discarded by another tab it is not asked for again, and what a tab still holds of it is left to that one', async () => {
    const d = phone(new Map(), { upload: async () => 'offline' })
    await d.saves.start('a')
    for (const n of [1, 2]) { d.saves.add(`P${n}`, file(n), T(n)); await some() }
    const done = rec({ key: 'P1', path: 'P1', photo: 'sent', discarded: true, done: T(5) })
    d.disk.set('P1', { record: done, bytes: null })
    assert.equal(await d.saves.drop('P2'), 'ok'); await some()
    const theirs = rec({ key: 'P2', path: 'P2', photo: 'sent', send: NOTE('n', 'Anna', true) })
    d.disk.set('P2', { record: theirs, bytes: null })
    d.saves.wake(); await some()
    assert.deepEqual([d.log.filter(l => l.startsWith('discard')), d.saves.view(), [...d.disk.values()].map(s => s.record)], [['discard P2'], [], [done, theirs]])
  })
  test('the store gave no answer to its mark: the photo does not come back, neither closed at once nor after a return', async () => {
    for (const silent of [1, 2]) {
      const disk: Disk = new Map()
      let left = 0
      const d = phone(disk, { upload: async () => 'offline', failWrite: () => { if (left-- > 0) throw new Error('timeout'); return false } })
      await d.saves.start('a')
      d.saves.add('P', file(1), T(1))
      void d.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null }); await some()
      // For 2 nor to what is written once the server has deleted it
      left = silent
      assert.equal(await d.saves.drop('P'), 'ok'); await some()
      if (silent === 2) { d.saves.wake(); await some() }
      const next = phone(disk)
      await next.saves.start('a'); await some()
      assert.deepEqual([next.log, next.saves.view(), disk.get('P')?.bytes ?? null], [[], [], null], `${silent}`)
    }
  })
})

describe('an entry on the phone', () => {
  // A server that has one entry, and takes another only over that one
  const server = () => {
    const s = {
      there: null as ReceiptEntry | null, net: true, log: [] as string[],
      async send(r: SaveRequest): Promise<Saved> {
        if (!s.net) return 'offline'
        s.log.push(r.entry.with)
        if ((s.there?.at ?? null) !== r.base_at) return { current: s.there }
        s.there = { ...r.entry, at: T(s.log.length) }
        return { at: s.there.at }
      },
    }
    return s
  }
  test('a „Passt“ of the last visit, found only after a newer one was saved here: it goes over nothing, and is shown as a change', async () => {
    for (const late of ['the store', 'the session']) {
      const s = server(), disk: Disk = new Map()
      let now = Date.parse(T(1))
      const o = { send: s.send, now: () => (now += 1000) }
      const one = phone(disk, o)
      await one.saves.start('a')
      one.saves.add('P', file(1), T(1)); await some()
      await one.saves.save('P', NOTE('', 'Anna', true).entry, { base: null })
      s.net = false
      await one.saves.save('P', NOTE('', 'Berta', true).entry, { base: s.there!.at }); await some()
      s.net = true
      let opens = 0
      const real = phone(disk).store
      const two = phone(disk, { ...o, open: async () => (late === 'the store' && !opens++ ? null : real) })
      if (late === 'the store') await two.saves.start('a')
      await two.saves.save('P', NOTE('', 'Clara', true).entry, { base: s.there!.at })
      if (late === 'the store') two.saves.wake(); else await two.saves.start('a')
      await some(); two.saves.wake(); await some()
      assert.deepEqual([s.there?.with, two.saves.find('P')?.sending, two.saves.find('P')?.unsent?.entry.with], ['Clara', null, 'Berta'], late)
    }
  })
  test('… over a draft saved here since it does go, and that stays as a change to it: „Passt“ on that is no conflict', async () => {
    for (const late of ['the store', 'the session']) {
      const s = server(), disk: Disk = new Map()
      let now = Date.parse(T(1))
      const o = { send: s.send, now: () => (now += 1000) }
      const one = phone(disk, o)
      await one.saves.start('a')
      one.saves.add('P', file(1), T(1)); await some()
      s.net = false
      await one.saves.save('P', NOTE('', 'Anna', true).entry, { base: null }); await some()
      s.net = true
      let opens = 0
      const real = phone(disk).store
      const two = phone(disk, { ...o, open: async () => (late === 'the store' && !opens++ ? null : real) })
      if (late === 'the store') await two.saves.start('a')
      await two.saves.save('P', NOTE('', 'Berta', false).entry, { base: null })
      if (late === 'the store') two.saves.wake(); else await two.saves.start('a')
      await some(); two.saves.wake(); await some()
      const p = two.saves.find('P')
      assert.deepEqual([s.log, s.there?.with, p?.sending, p?.unsent?.entry.with], [['Berta', 'Anna', 'Anna'], 'Anna', null, 'Berta'], late)
      // Still there the next time, and taken over as any change
      const three = phone(disk, o)
      await three.saves.start('a'); await some()
      const kept = three.saves.find('P')?.unsent
      assert.equal(kept?.entry.with, 'Berta', late)
      await three.saves.save('P', NOTE('', 'Berta', true).entry, { base: kept!.base })
      assert.deepEqual([s.there?.with, s.there?.confirmed, three.saves.find('P')?.failed, three.saves.find('P')?.unsent], ['Berta', true, null, null], late)
    }
  })
  test('… nor do words an open form of the last visit left: they are a change too', async () => {
    const s = server()
    const d = phone(new Map(), { send: s.send, jots: new Map([['P old', JOT('n1', 'Ann', 'send')]]) })
    await d.saves.save('P', NOTE('', 'Clara', false).entry, { base: null })
    await d.saves.start('a'); await some()
    assert.deepEqual([s.log, d.saves.find('P')?.sending, d.saves.find('P')?.unsent?.entry.with], [['Clara'], null, 'Ann'])
  })
  test('… but one put away before another tab’s „Passt“ is no change to it', async () => {
    const s = server(), disk: Disk = new Map()
    let now = Date.parse(T(1)), go = () => {}
    const o = { send: s.send, now: () => (now += 1000) }
    const answered = new Promise<void>(r => { go = r })
    const one = phone(disk, { ...o, send: async r => { const saved = await s.send(r); await answered; return saved } })
    await one.saves.start('a')
    one.saves.add('P', file(1), T(1)); await some()
    const draft = one.saves.save('P', NOTE('', 'Berta', false).entry, { base: null }); await some()
    const two = phone(disk, o)
    await two.saves.start('a'); await some()
    s.net = false
    await two.saves.save('P', NOTE('', 'Anna', true).entry, { base: s.there!.at }); await some()
    go(); await draft; await some()
    const { send, kept } = disk.get('P')!.record
    assert.deepEqual([send?.entry.with, kept, one.saves.find('P')?.unsent?.entry.with], ['Anna', null, 'Anna'])
  })
  test('three in a row on a slow network, and Mado ended when the second had just arrived: no conflict with oneself', async () => {
    // Also where the first was sent twice: the answer to one before it was lost
    for (const lost of [false, true]) {
      const s = server(), disk: Disk = new Map()
      let first = () => {}, waited = 0, ended = false
      const never = new Promise<never>(() => {})
      const d = phone(disk, {
        failWrite: () => ended,
        send: async r => {
          if (r.entry.with === 'A' && !waited++) await new Promise<void>(done => { first = done })
          if (ended) return never
          const out = await s.send(r)
          if (r.entry.with === 'AB') { ended = true; return never }
          return r.entry.with === '' ? 'offline' : out
        },
      })
      await d.saves.start('a')
      for (const [guest, confirmed] of [...(lost ? [['', false]] as const : []), ['A', false], ['AB', false], ['ABC', true]] as const) { void d.saves.save('P', NOTE('', guest, confirmed).entry, { base: null }); await some() }
      first(); await some()
      assert.equal(s.there?.with, 'AB')
      const next = phone(disk, { send: s.send })
      await next.saves.start('a'); await some()
      assert.deepEqual([s.there?.with, next.saves.find('P')?.failed], ['ABC', null], `${lost}`)
    }
  })
  test('one whose answer was lost is forgotten once a later one is saved: the same from another device is that one’s', async () => {
    const s = server()
    let lost = true
    const d = phone(new Map(), { send: async r => { const out = await s.send(r); return lost ? 'offline' : out } })
    await d.saves.start('a')
    await d.saves.save('P', NOTE('', 'Anna', true).entry, { base: null })
    lost = false
    const out = await d.saves.save('P', NOTE('', 'Berta', true).entry, { base: null })
    const theirs = s.there = { ...NOTE('', 'Anna', true).entry, at: T(9) }
    assert.deepEqual(await d.saves.save('P', NOTE('', 'Clara', true).entry, { base: (out as { at: string }).at }), { current: theirs })
  })
  test('one answered, and one refused, are not taken for this phone’s when another device writes the same', async () => {
    const s = server()
    let first = () => {}
    const d = phone(new Map(), { send: async r => { if (r.entry.with === 'Anna') await new Promise<void>(done => { first = done }); return s.send(r) } })
    await d.saves.start('a')
    const put = (guest: string, n: number) => (s.there = { ...NOTE('', guest, true).entry, at: T(n) })
    const save = (guest: string, base: string | null) => d.saves.save('P', NOTE('', guest, true).entry, { base })
    void save('Anna', null); await some()
    const second = save('Berta', null)
    const send = s.send
    // Over „Anna“ another device writes, before „Berta“ gets there
    s.send = async r => { const out = await send(r); if (r.entry.with === 'Anna') put('Dora', 20); return out }
    first()
    assert.deepEqual(await second, { current: s.there })
    for (const [guest, n] of [['Anna', 21], ['Berta', 22]] as const) {
      const base = s.there!.at
      const theirs = put(guest, n)
      assert.deepEqual(await save('Clara', base), { current: theirs }, guest)
    }
  })
  test('one that waits, and „Verwerfen“, without network: tried again by themselves, as a photo is', async () => {
    for (const what of ['entry', 'discard']) {
      const go: (() => void)[] = []
      let net = false, asked = 0
      const answer = <A>(ok: A) => async () => { asked++; return net ? ok : 'offline' as const }
      const d = phone(new Map(), { wait: () => new Promise(r => { go.push(r) }), send: answer({ at: T(5) }), discard: answer('ok' as const) })
      await d.saves.start('a')
      d.saves.add('P', file(1), T(1)); await some()
      void (what === 'entry' ? d.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null }) : d.saves.drop('P')); await some()
      assert.deepEqual([asked, go.length], [1, 1], what)
      net = true; go[0](); await some()
      assert.deepEqual([asked, d.disk.get('P')?.record.done != null], [2, true], what)
    }
  })
  test('after a restart „Verwerfen“ goes on: one request, nothing uploaded, nothing shown', async () => {
    const d = phone(new Map([['P', { record: rec({ discarded: true, send: NOTE('n', 'x', true) }), bytes: bytes(1) }]]))
    await d.saves.start('a'); await tick(); await tick()
    assert.deepEqual([d.log, d.saves.view()], [['discard P'], []])
  })
  test('typed on top of one whose answer was lost, and Mado closed: no conflict with oneself', async () => {
    const [first, second] = [NOTE('n1', 'Anna', false), NOTE('n2', 'Anna Muster', true)]
    const disk: Disk = new Map([['P', { record: rec({ photo: 'sent', send: second, asked: [first.entry] }), bytes: null }]])
    const bases: (string | null)[] = []
    const d = phone(disk, { send: async r => { bases.push(r.base_at); return r.base_at === T(2) ? { at: T(5) } : { current: { ...first.entry, at: T(2) } } } })
    await d.saves.start('a'); await tick()
    assert.deepEqual([bases, d.saves.view().map(l => [l.unsent, l.failed]), disk.get('P')!.record.done != null], [[null, T(2)], [[null, null]], true])
  })
  test('„Zurücksetzen“ of a „Passt“ whose answer was lost, then a draft: that stays a change to what the server has', async () => {
    let there: EntryBody | null = null
    const d = phone(new Map(), { send: async r => { if (there) return { current: { ...there, at: T(2) } }; there = r.entry; return 'offline' } })
    await d.saves.start('a')
    await d.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null })
    d.saves.keep('P', null)
    await d.saves.save('P', NOTE('', 'Anna', false).entry, { base: null }); await some()
    const l = d.saves.find('P')!
    assert.deepEqual([l.failed, l.sending, l.unsent?.entry.with, l.unsent?.base, l.saved?.with], [null, null, 'Anna', T(2), 'Anna Muster'])
  })
  test('replaced and sent by another tab: the one still behind does not bring it back', async () => {
    const d = phone(new Map(), { send: async () => 'offline' })
    await d.saves.start('a')
    await d.saves.save('P', NOTE('', 'Anna', false).entry, { base: null }); await some()
    const { record } = d.disk.get('P')!
    d.disk.set('P', { record: { ...record, send: null, past: [record.send!.id], saved: { ...NOTE('', 'Anna Muster', true).entry, at: T(2) } }, bytes: null })
    d.saves.keep('P', NOTE('', 'Anna, Max', false).entry, T(2)); await some()
    assert.deepEqual([d.disk.get('P')!.record.send, d.disk.get('P')!.record.kept?.entry.with, d.saves.find('P')!.sending], [null, 'Anna, Max', null])
  })
  test('signed out: of three entries that wait one is asked for, and all three stay', async () => {
    const disk: Disk = new Map(['P', 'Q', 'R'].map(k => [k, { record: rec({ key: k, path: k, photo: 'sent', send: NOTE(`n${k}`, k, true) }), bytes: null }]))
    let asked = 0
    const d = phone(disk, { send: async () => { asked++; return 'auth' } })
    await d.saves.start('a'); await some()
    assert.deepEqual([asked, d.saves.view().map(l => [l.sending != null, l.failed])], [1, Array(3).fill([true, 'auth'])])
  })
  test('sent only once this phone has it; not waited for by a page that ends', async () => {
    for (const keepalive of [false, true]) {
      const d = phone(new Map(), { gone: true })
      await d.saves.start('a')
      void d.saves.save('P', NOTE('', 'x', true).entry, { base: null, keepalive }); await tick(); await tick()
      assert.deepEqual(d.log, keepalive ? ['send x'] : [])
    }
  })
  test('booked meanwhile, found out by itself: it stays to be said', async () => {
    const d = phone(new Map([['P', { record: rec({ photo: 'sent', send: NOTE('n', 'Anna Muster', true) }), bytes: null }]]), { send: async () => 'booked' })
    await d.saves.start('a'); await tick()
    assert.deepEqual(d.saves.view().map(l => [l.unsent?.entry.with, l.failed]), [['Anna Muster', 'booked']])
    d.saves.keep('P', null); await tick()
    assert.ok(d.disk.get('P')!.record.done)
  })
  test('put away as a draft while „Passt“ waits for network: „Passt“ goes, the draft stays a change; „Zurücksetzen“ takes back the draft only', async () => {
    let net: 'offline' | null = 'offline'
    const sent: string[] = []
    const d = phone(new Map(), { send: async r => { if (net) return net; sent.push(r.entry.with); return { at: T(5) } } })
    await d.saves.start('a')
    await d.saves.save('P', NOTE('', 'Passt', true).entry, { base: null })
    await d.saves.save('P', NOTE('', 'Entwurf', false).entry, { base: null })
    assert.deepEqual([d.saves.find('P')?.unsent?.entry.with, d.saves.find('P')?.sending?.entry.with], ['Entwurf', 'Passt'])
    d.saves.undo('P')
    assert.equal(d.saves.find('P')?.unsent?.entry.with, 'Passt')
    net = null
    d.saves.wake(); await tick()
    assert.deepEqual(sent, ['Passt'])
  })
  test('no network the browser did not notice: tried again after 15 s, then ever later, not at once', async () => {
    const waits: number[] = [], go: (() => void)[] = []
    let net: 'offline' | 'ok' = 'offline'
    const d = phone(new Map([['P', { record: rec({}), bytes: bytes(1) }]]), { wait: ms => { waits.push(ms); return new Promise(r => { go.push(r) }) }, upload: async p => { d.log.push(p); return net } })
    await d.saves.start('a'); await tick()
    for (let i = 0; i < 6; i++) { go.shift()!(); await tick() }
    assert.deepEqual(waits, [15e3, 30e3, 60e3, 120e3, 240e3, 300e3, 300e3])
    net = 'ok'; go.shift()!(); await tick()
    assert.deepEqual([d.saves.find('P')?.upload, waits.length], ['ok', 7])
  })
})

describe('an open form', () => {
  test('put away while the page ends: there the next time, though the record was never written', async () => {
    const jots = new Map<string, Jot>()
    const one = phone(new Map(), { jots, gone: true })
    await one.saves.start('a')
    void one.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null, keepalive: true })
    await some()
    const two = phone(new Map(), { jots })
    await two.saves.start('a'); await some()
    assert.deepEqual([two.log, jots.size], [['send Anna Muster'], 0])
  })
  test('typed over an entry this phone saved, and Mado closed: a change, and „Passt“ on it no conflict with oneself', async () => {
    const mine = { ...NOTE('', 'Anna', true).entry, at: T(2) }
    const bases: (string | null)[] = []
    const d = phone(new Map([['P', { record: rec({ photo: 'sent', saved: mine, done: T(5) }), bytes: null }]]), {
      jots: new Map([['P old', JOT('n2', 'Anna M', 'kept')]]),
      send: async r => { bases.push(r.base_at); return r.base_at === T(2) ? { at: T(5) } : { current: mine } },
    })
    await d.saves.start('a'); await some()
    assert.deepEqual([bases, d.saves.find('P')?.unsent?.entry.with, d.saves.find('P')?.sending], [[], 'Anna M', null])
    await d.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null })
    assert.deepEqual([bases, d.saves.find('P')?.failed], [[null, T(2)], null])
  })
  test('the store failed at the start: this page’s own open form is not taken for a left one', async () => {
    let first = true
    const d = phone(new Map(), { failAll: () => { const f = first; first = false; return f } })
    await d.saves.start('a')
    d.saves.jot('P', { send: NOTE('', 'halb', false).entry }, null); await some()
    d.saves.wake(); await some()
    assert.deepEqual([d.log, d.jots.size], [[], 1])
  })
  test('taken up by another tab while its own goes on: the later words stay', async () => {
    const jots = new Map([['P old', JOT('n1', 'An', 'send')]])
    let went = false
    const d = phone(new Map(), { jots, during: () => { if (!went) jots.set('P old', JOT('n2', 'Anna', 'send')); went = true } })
    await d.saves.start('a'); await some()
    assert.equal(jots.get('P old')?.note.entry.with, 'Anna')
  })
  test('left behind by a tab that knew of no „Passt“: it stays a change, and „Passt“ goes', async () => {
    const d = phone(new Map([['P', { record: rec({ photo: 'sent', send: NOTE('n1', 'Passt', true) }), bytes: null }]]), { jots: new Map([['P old', JOT('n2', 'halb', 'send', { note: { ...NOTE('n2', 'halb', false), at: T(3) } })]]) })
    await d.saves.start('a'); await some()
    assert.deepEqual([d.log, d.saves.find('P')?.unsent?.entry.with, d.saves.find('P')?.sending], [['send Passt'], 'halb', null])
  })
  test('nothing of the owner’s left in it: nothing stored; put away: sent, and nothing stored', async () => {
    const d = phone()
    await d.saves.start('a')
    d.saves.jot('P', { send: NOTE('', 'x', false).entry }, null); await some()
    assert.equal(d.jots.size, 1)
    d.saves.jot('P', {}, null); await some()
    assert.deepEqual([d.jots.size, d.log], [0, []])
    d.saves.jot('P', { send: NOTE('', 'y', false).entry }, null); await some()
    await d.saves.save('P', NOTE('', 'y', false).entry, { base: null }); await some()
    assert.deepEqual([d.jots.size, d.log], [0, ['send y']])
  })
  test('typed over a „Passt“ that waits for network, then „Zurücksetzen“: only what was typed goes', async () => {
    const d = phone(new Map(), { upload: async () => 'offline' })
    await d.saves.start('a')
    d.saves.add('P', file(1), T(1))
    void d.saves.save('P', NOTE('', 'Passt', true).entry, { base: null }); await some()
    d.saves.jot('P', { keep: NOTE('', 'halb', false).entry }, null); await some()
    d.saves.undo('P'); await some()
    assert.deepEqual([d.saves.find('P')?.sending?.entry.with, d.disk.get('P')!.record.send?.entry.with, d.jots.size], ['Passt', 'Passt', 0])
  })
  test('another account’s is not taken up, and stays', async () => {
    const d = phone(new Map(), { jots: new Map([['P old', JOT('n1', 'Anna', 'send', { user: 'b' })]]) })
    await d.saves.start('a'); await some()
    assert.deepEqual([d.log, d.saves.view(), d.jots.size], [[], [], 1])
  })
  test('taken up once, as Mado opens: later ones are of tabs still open', async () => {
    const d = phone()
    await d.saves.start('a'); await some()
    d.jots.set('P other', JOT('n1', 'Ann', 'send'))
    d.saves.wake(); await some()
    assert.deepEqual([d.log, d.jots.size], [[], 1])
  })
  test('older than what was entered after it: let go', async () => {
    const later = { ...NOTE('n2', 'Anna Muster', false), at: T(3) }
    const d = phone(new Map([['P', { record: rec({ photo: 'sent', send: later }), bytes: null }]]), { jots: new Map([['P old', JOT('n1', 'Ann', 'send')]]) })
    await d.saves.start('a'); await some()
    assert.deepEqual([d.log, d.saves.find('P')?.unsent, d.jots.size], [['send Anna Muster'], null, 0])
  })
  test('its photo was never stored here nor uploaded: said to be gone, with what was typed', async () => {
    const d = phone(new Map(), { jots: new Map([['P old', JOT('n1', 'Anna', 'send', { up: false })]]), send: async () => 'gone' })
    await d.saves.start('a'); await some()
    const l = d.saves.find('P')!
    assert.deepEqual([l.gone, l.unsent?.entry.with], [true, 'Anna'])
  })
  test('another tab took it for a closed page’s and sent it: no conflict with oneself', async () => {
    const early = NOTE('', 'Ann', false).entry
    const d = phone(new Map(), { send: async r => { d.log.push(`send ${r.entry.with} over ${r.base_at}`); return r.base_at === T(2) ? { at: T(5) } : { current: { ...early, at: T(2) } } } })
    await d.saves.start('a')
    d.saves.jot('P', { send: early }, null)
    d.saves.jot('P', { send: NOTE('', 'Anna', false).entry }, null)
    const out = await d.saves.save('P', NOTE('', 'Anna Muster', true).entry, { base: null })
    assert.deepEqual([out, d.log], [{ at: T(5) }, ['send Anna Muster over null', `send Anna Muster over ${T(2)}`]])
  })
  test('put away, or taken up, and the record can’t be written: the words stay where they are', async () => {
    const d = phone(new Map(), { failWrite: () => true, send: async () => 'offline' })
    await d.saves.start('a')
    d.saves.jot('P', { send: NOTE('', 'Anna', false).entry }, null)
    void d.saves.save('P', NOTE('', 'Anna', false).entry, { base: null }); await some()
    assert.equal(d.jots.size, 1)
    const next = phone(new Map(), { jots: d.jots, failWrite: () => true, send: async () => 'offline' })
    await next.saves.start('a'); await some()
    assert.deepEqual([next.jots.size, next.saves.find('P')?.unsent?.entry.with], [1, 'Anna'])
  })
})
