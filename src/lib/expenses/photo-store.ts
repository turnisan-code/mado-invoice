// The phone's store for photo-record.ts, in IndexedDB. The bytes lie beside the record, not in it: a list
// of what waits must not load every photo. As an ArrayBuffer, not a Blob: WebKit has lost Blobs it stored.
import { WAITS, type Change, type Jot, type PhotoRecord, type PhotoStore, type Stored } from './photo-record'

const NAME = 'mado-receipts', RECORDS = 'records', BYTES = 'bytes', JOTS = 'jots'
// IndexedDB can stay silent for good (WebKit): then this device counts as one without a store
const OPEN_MS = 4_000, STEP_MS = 5_000

const mark = (on: boolean) => { try { if (on) localStorage.setItem(WAITS, '1'); else localStorage.removeItem(WAITS) } catch { /* blocked */ } }

const limit = <T>(work: Promise<T>, ms: number): Promise<T> => new Promise((ok, no) => {
  const timer = setTimeout(() => no(new Error('timeout')), ms)
  work.then(v => { clearTimeout(timer); ok(v) }, e => { clearTimeout(timer); no(e) })
})

/** null: this browser has none, or gives no answer. */
export async function openPhotoStore(): Promise<PhotoStore | null> {
  let db: Promise<IDBDatabase> | null = null
  const open = () => (db ??= new Promise<IDBDatabase>((ok, no) => {
    const req = indexedDB.open(NAME, 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore(RECORDS, { keyPath: 'key' })
      req.result.createObjectStore(BYTES)
      req.result.createObjectStore(JOTS, { keyPath: 'key' })
    }
    req.onsuccess = () => {
      const d = req.result
      // iOS ends the connection in the background; a newer Mado in another tab wants to change the store
      d.onclose = () => { db = null }
      d.onversionchange = () => { d.close(); db = null }
      ok(d)
    }
    req.onerror = () => no(req.error)
    req.onblocked = () => no(new Error('blocked'))
  }).catch(e => { db = null; throw e }))

  // One transaction, done once it is on the disk; `end` says what it brought. Once more on a new
  // connection when the old one was gone, which nothing tells beforehand
  async function step<T>(mode: IDBTransactionMode, work: (records: IDBObjectStore, bytes: IDBObjectStore, jots: IDBObjectStore, end: (v: T) => void, fail: (e: unknown) => void) => void): Promise<T> {
    const once = async () => {
      const d = await open()
      return new Promise<T>((ok, no) => {
        const tx = d.transaction([RECORDS, BYTES, JOTS], mode, { durability: 'strict' })
        let out: T
        let threw: unknown = null
        tx.oncomplete = () => ok(out)
        // Not `onerror`: it comes first, and the transaction does not say why yet
        tx.onabort = () => no(threw ?? tx.error ?? new Error('aborted'))
        const fail = (e: unknown) => { threw = e; tx.abort() }
        try { work(tx.objectStore(RECORDS), tx.objectStore(BYTES), tx.objectStore(JOTS), v => { out = v }, fail) } catch (e) { fail(e) }
      })
    }
    return limit(once().catch(e => {
      if (!(e instanceof DOMException) || e.name === 'QuotaExceededError') throw e
      db = null
      return once()
    }), STEP_MS)
  }

  const store: PhotoStore = {
    all: () => step<{ records: PhotoRecord[]; jots: Jot[] }>('readonly', (records, _, jots, end) => {
      const a = records.getAll(), b = jots.getAll()
      b.onsuccess = () => end({ records: a.result as PhotoRecord[], jots: b.result as Jot[] })
    }).then(all => { if (!all.jots.length && all.records.every(r => r.done)) mark(false); return all }),
    get: key => step<Stored | null>('readonly', (records, bytes, _, end) => {
      const record = records.get(key), data = bytes.get(key)
      data.onsuccess = () => end(record.result ? { record: record.result as PhotoRecord, bytes: (data.result as ArrayBuffer | undefined) ?? null } : null)
    }),
    update: (key, change: Change) => {
      mark(true)
      return step<PhotoRecord | null>('readwrite', (records, bytes, _, end, fail) => {
        const req = records.get(key)
        req.onsuccess = () => {
          // Thrown in here it would only end up in the console
          try {
            const next = change((req.result as PhotoRecord | undefined) ?? null)
            if (next.record) records.put(next.record)
            else records.delete(key)
            if (next.bytes) bytes.put(next.bytes, key)
            else if (next.bytes === null || !next.record) bytes.delete(key)
            end(next.record)
          } catch (e) {
            fail(e)
          }
        }
      })
    },
    // Closed here and now: a page that goes would not live to see the write answered, and without that the
    // browser takes the transaction back. Safari does so even then for a write begun in `pagehide`: there
    // the one before it counts, when Mado is put away, at a tap that leads away, or a moment after typing
    jot: jot => {
      mark(true)
      return step<void>('readwrite', (_, __, jots) => { jots.put(jot); jots.transaction.commit?.() })
    },
    unjot: (key, id) => step<void>('readwrite', (_, __, jots) => {
      if (!id) { jots.delete(key); return }
      const req = jots.get(key)
      req.onsuccess = () => { if ((req.result as Jot | undefined)?.note.id === id) jots.delete(key) }
    }),
  }
  try {
    if (typeof indexedDB === 'undefined') return null
    await limit(open(), OPEN_MS)
    return store
  } catch {
    return null
  }
}
