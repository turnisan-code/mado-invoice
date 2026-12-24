// The phone's store (photo-store.ts) on a stand-in for IndexedDB: what is stored, what a failed write
// leaves, and the mark by which any page of Mado knows that something waits. Made-up receipts.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { WAITS, type Jot, type PhotoRecord } from '../photo-record'
import { openPhotoStore } from '../photo-store'

type Rows = Map<string, unknown>
type Req = { result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void }
let data: Record<string, Rows>, marks: Map<string, string>, opened: number, gone: number
let db: { onclose?: () => void }
const later = (f: () => void) => { setImmediate(f) }
function transaction() {
  if (gone > 0) { gone--; throw new DOMException('closing', 'InvalidStateError') }
  const was = structuredClone(data)
  let open = 0, ended = false
  const tx = {
    error: null, oncomplete: () => {}, onabort: () => {},
    abort() { ended = true; data = was; later(() => tx.onabort()) },
    commit() {},
    objectStore(name: string) {
      const ask = (f: () => unknown): Req => {
        const req: Req = {}
        open++
        later(() => { if (ended) return; req.result = f(); req.onsuccess?.(); open--; later(end) })
        return req
      }
      return {
        transaction: tx, get: (k: string) => ask(() => structuredClone(data[name].get(k))), getAll: () => ask(() => [...data[name].values()]),
        put: (v: { key: string }, k?: string) => ask(() => data[name].set(k ?? v.key, structuredClone(v))), delete: (k: string) => ask(() => data[name].delete(k)),
      }
    },
  }
  const end = () => { if (!open && !ended) { ended = true; tx.oncomplete() } }
  later(() => later(end))
  return tx
}
beforeEach(() => {
  data = {}; marks = new Map(); opened = gone = 0
  Object.assign(globalThis, {
    localStorage: { setItem: (k: string, v: string) => marks.set(k, v), removeItem: (k: string) => marks.delete(k) },
    indexedDB: { open: () => {
      const req: Req = {}
      opened++
      db = { transaction, createObjectStore: (n: string) => { data[n] ??= new Map() } } as typeof db
      later(() => { req.result = db; if (!data.records) req.onupgradeneeded?.(); req.onsuccess?.() })
      return req
    } },
  })
})
const record = (o: Partial<PhotoRecord> = {}) => ({ v: 1, key: 'P', path: 'P', user: 'a', photo: 'made', done: null, ...o }) as PhotoRecord
const bytes = new Uint8Array([1, 2]).buffer
const waits = () => marks.has(WAITS)

test('stored, read back, and deleted with its record', async () => {
  const s = (await openPhotoStore())!
  await s.update('P', () => ({ record: record(), bytes }))
  assert.equal((await s.get('P'))!.bytes!.byteLength, 2)
  await s.update('P', now => ({ record: { ...now!, path: 'Q' } }))
  assert.deepEqual([(await s.get('P'))!.record.path, (await s.get('P'))!.bytes!.byteLength], ['Q', 2])
  await s.update('P', () => ({ record: null }))
  assert.deepEqual([await s.get('P'), data.bytes.size], [null, 0])
})
test('the mark for the other pages: there from the first write, until nothing waits', async () => {
  const s = (await openPhotoStore())!
  await s.update('P', () => ({ record: record(), bytes }))
  assert.ok(waits())
  await s.all()
  assert.ok(waits(), 'the photo still waits')
  await s.update('P', () => ({ record: record({ photo: 'sent', done: '2026-12-23T08:00:00.000Z' }), bytes: null }))
  await s.jot({ key: 'P t', note: { id: 'n' } } as Jot)
  await s.all()
  assert.ok(waits(), 'an open form’s words wait')
  await s.unjot('P t', 'another'); await s.all()
  assert.ok(waits(), 'its tab has gone on')
  await s.unjot('P t', 'n'); await s.all()
  assert.ok(!waits())
})
test('a change that throws writes nothing, and says so', async () => {
  const s = (await openPhotoStore())!
  await s.update('P', () => ({ record: record(), bytes }))
  await assert.rejects(s.update('P', () => { throw new Error('no') }), /no/)
  assert.equal((await s.get('P'))!.record.path, 'P')
})
test('the connection iOS ended: opened anew, also where nothing told of it', async () => {
  const s = (await openPhotoStore())!
  gone = 1
  await s.update('P', () => ({ record: record(), bytes }))
  assert.deepEqual([opened, !!(await s.get('P'))], [2, true])
  db.onclose!()
  await s.get('P')
  assert.equal(opened, 3)
})
