// What this device still has to bring to Mado for the card receipts under „Belege“ (Job 2): a photo on
// its way up, what the owner entered for one, and „Verwerfen“. A photo or an entry stays here until the
// server has it, and says how its last try ended; nothing of the owner's is let go unsaid.
//
//  - A photo has one path for good, also when it is sent again: one already there is this very photo.
//  - An entry waits for the upload, and for the entry of the same photo sent before it: the next one is
//    based on the `at` just returned, so a device never finds its own entry „changed“. Only another
//    device's is a conflict, and the owner decides.
//  - „Verwerfen“ waits for what is under way: before the photo is there it would delete nothing.
//
// Pure: the page passes the requests (requests.ts), the tests stand-ins. It is kept for as long as the
// tab is open, not only the page, so leaving „Belege“ loses nothing.
import type { ReceiptEntry } from '@/types'
import { sameEntry, type EntryBody } from '@/lib/expenses/receipt-form'
import type { Failed } from '@/lib/expenses/receipt-queue'
import type { Sent } from '@/lib/expenses/receipt-upload'

export interface SaveRequest { path: string; sha256: string | null; base_at: string | null; entry: EntryBody }
// `path`: the photo has another name by now; `lineId`: the statement line that has it
type Done = { at: string; path?: string; lineId?: string }
// Why it is not saved: the entry another device saved meanwhile (null: there is none any more), the
// photo is nowhere, its line is booked, being booked or skipped, or the request failed
export type NotSaved = { current: ReceiptEntry | null } | 'gone' | 'booked' | 'busy' | 'skipped' | Failed
export type Saved = Done | NotSaved
export const isDone = (s: Saved): s is Done => typeof s === 'object' && 'at' in s
const isConflict = (s: Saved): s is { current: ReceiptEntry | null } => typeof s === 'object' && 'current' in s

export interface LocalPhoto {
  path: string
  takenAt: string | null          // null: not taken on this device
  blob: Blob | null               // as it was uploaded, to look at
  upload: 'running' | Sent
  sha256: string | null
  saved: ReceiptEntry | null      // the last entry saved from here
  // An entry only this device has, and the one it was based on: on its way (`saving`), not saved
  // (`failed`), or a change to a confirmed one that only „Passt“ sends
  unsent: { entry: EntryBody; base: string | null } | null
  saving: boolean
  failed: NotSaved | null
  gone: boolean                   // no longer in the inbox
}

export interface SavesDeps {
  prepare(file: File): Promise<Blob>
  hash(bytes: ArrayBuffer): Promise<string>
  upload(path: string, blob: Blob): Promise<Sent>
  send(req: SaveRequest, keepalive: boolean): Promise<Saved>
  discard(path: string): Promise<Sent>
  uploaded(path: string): void
  changed(): void
}

export interface Saves {
  /** A photo just taken: made ready and uploaded. */
  add(path: string, file: File, takenAt: string): void
  /** The upload again, to the same path. */
  retry(path: string): void
  /** `keepalive`: the page may be closing. An upload that failed is tried again first. */
  save(path: string, entry: EntryBody, o: { base: string | null; sha256?: string | null; keepalive?: boolean }): Promise<Saved>
  /** Kept on this device and not sent; null: no longer. */
  keep(path: string, entry: EntryBody | null, base?: string | null): void
  /** „Verwerfen“, confirmed. Not 'ok': the photo is still there, with all that was entered. */
  drop(path: string): Promise<Sent>
  /** Signed in or online again: what failed for that. */
  wake(): void
  /** The photos the server must list when asked now … */
  expected(): ReadonlySet<string>
  /** … and those it listed: one of the first missing is gone. */
  listed(expected: ReadonlySet<string>, paths: Iterable<string>): void
  /** By the path it has or had. */
  find(path: string): LocalPhoto | null
  dropped(path: string): boolean
  /** The same array until something changes. */
  view(): readonly LocalPhoto[]
}

interface Photo extends Omit<LocalPhoto, 'saving'> {
  file: File | null
  uploading: Promise<void>
  running: number                 // saves waiting or on their way
  turn: Promise<unknown>          // the last of them
  next: Map<string | null, string> // an entry of this device's by the `at` it was based on
  asked: EntryBody[]              // sent without an answer: they may be saved
  dropped: boolean
}

/** Signed out, no network, or why: the request brought nothing. */
export const isFailed = (s: unknown): s is Failed => s === 'auth' || s === 'offline' || (typeof s === 'object' && !!s && 'error' in s)
const comesBack = (s: LocalPhoto['upload'] | NotSaved | null) => s === 'auth' || s === 'offline'
const said = (e: unknown): Failed => ({ error: e instanceof Error ? e.message : String(e) })

export function createSaves(d: SavesDeps): Saves {
  // Under every path a photo had
  const photos = new Map<string, Photo>()
  let shown: readonly LocalPhoto[] = []

  const viewOf = (p: Photo): LocalPhoto => ({
    path: p.path, takenAt: p.takenAt, blob: p.blob, upload: p.upload, sha256: p.sha256, saved: p.saved, unsent: p.unsent,
    saving: p.running > 0, failed: p.failed, gone: p.gone,
  })
  const emit = () => {
    shown = [...new Set(photos.values())].filter(p => !p.dropped).map(viewOf)
    d.changed()
  }
  const at = (path: string): Photo => {
    let p = photos.get(path)
    if (!p) {
      p = {
        path, takenAt: null, blob: null, upload: 'ok', sha256: null, saved: null, unsent: null, failed: null, gone: false, file: null,
        uploading: Promise.resolve(), running: 0, turn: Promise.resolve(), next: new Map(), asked: [], dropped: false,
      }
      photos.set(path, p)
    }
    return p
  }

  function upload(p: Photo) {
    p.upload = 'running'
    p.uploading = (async () => {
      try {
        if (!p.blob) {
          const blob = await d.prepare(p.file!)
          p.sha256 = await d.hash(await blob.arrayBuffer())
          p.blob = blob
          p.file = null
        }
        // Discarded while it was made ready: never sent
        p.upload = p.dropped ? 'offline' : await d.upload(p.path, p.blob)
      } catch (e) {
        p.upload = said(e)
      }
      emit()
      if (p.upload !== 'ok' || p.dropped) return
      d.uploaded(p.path)
      // Its entry was sent in vain while it was not there
      if (p.unsent && !p.running && isFailed(p.failed)) void saves.save(p.path, p.unsent.entry, { base: p.unsent.base })
    })()
    emit()
  }

  // What this device saved since on top of that entry: the next one is based on it
  const latest = (p: Photo, base: string | null): string | null => {
    let now = base
    for (let next = p.next.get(now); next !== undefined && next !== now; next = p.next.get(now)) now = next
    return now
  }

  async function send(p: Photo, entry: EntryBody, base: string | null, keepalive: boolean): Promise<Saved> {
    if (isFailed(p.upload)) upload(p)
    await p.uploading
    if (p.dropped) return 'gone'
    if (p.upload !== 'ok') return p.upload as Failed
    let from = latest(p, base)
    for (let n = 0; ; n++) {
      p.asked.push(entry)
      const out = await d.send({ path: p.path, sha256: p.sha256, base_at: from, entry }, keepalive).catch(said)
      if (!isFailed(out)) p.asked = p.asked.filter(e => e !== entry)
      if (isDone(out)) {
        p.asked = []
        for (const b of new Set([base, from])) if (b !== out.at) p.next.set(b, out.at)
        return out
      }
      if (n >= 2 || !isConflict(out) || p.dropped) return out
      const { current } = out
      // The entry it was based on is no more: nothing to overwrite. Or it is one of this device's own
      // whose answer was lost
      if (!current && from !== null) from = null
      else if (current && p.asked.some(e => sameEntry(e, current))) from = current.at
      else return out
    }
  }

  const saves: Saves = {
    add(path, file, takenAt) {
      const p = at(path)
      p.file = file
      p.takenAt = takenAt
      upload(p)
    },
    retry(path) {
      const p = photos.get(path)
      if (p && !p.dropped && isFailed(p.upload)) upload(p)
    },
    async save(path, entry, { base, sha256, keepalive = false }) {
      const p = at(path)
      p.sha256 ??= sha256 ?? null
      p.unsent = { entry, base }
      p.failed = null
      p.running++
      emit()
      const mine = p.turn.then(() => send(p, entry, base, keepalive)).catch(said)
      p.turn = mine
      const out = await mine
      p.running--
      if (p.dropped) return out
      const last = p.unsent?.entry === entry
      if (isDone(out)) {
        if (last) p.unsent = null
        p.saved = { ...entry, at: out.at }
        if (out.path && out.path !== p.path) {
          p.path = out.path
          photos.set(out.path, p)
        }
      } else if (last) p.failed = out
      // Booked: nothing here can change it any more, and the page says so
      if (out === 'booked' && last) p.unsent = null
      emit()
      return out
    },
    keep(path, entry, base = null) {
      if (!entry && !photos.get(path)?.unsent) return
      const p = at(path)
      p.unsent = entry && { entry, base }
      p.failed = null
      emit()
    },
    async drop(path) {
      const p = at(path)
      p.dropped = true
      emit()
      await p.uploading
      await p.turn
      const out = await d.discard(p.path).catch(said)
      if (out === 'ok') {
        p.blob = null
        p.unsent = null
      } else {
        p.dropped = false
        emit()
      }
      return out
    },
    wake() {
      for (const p of new Set(photos.values())) {
        if (p.dropped) continue
        if (comesBack(p.upload)) upload(p)
        if (p.unsent && !p.running && comesBack(p.failed)) void saves.save(p.path, p.unsent.entry, { base: p.unsent.base })
      }
    },
    expected: () => new Set([...new Set(photos.values())].filter(p => !p.dropped && p.upload === 'ok').map(p => p.path)),
    listed(expected, paths) {
      const there = new Set(paths)
      let changed = false
      for (const p of new Set(photos.values())) {
        const gone = there.has(p.path) ? false : expected.has(p.path) ? true : p.gone
        if (gone === p.gone) continue
        p.gone = gone
        if (gone && !p.unsent) p.blob = null
        changed = true
      }
      if (changed) emit()
    },
    find(path) {
      const p = photos.get(path)
      return p && !p.dropped ? viewOf(p) : null
    },
    dropped: path => !!photos.get(path)?.dropped,
    view: () => shown,
  }
  return saves
}
