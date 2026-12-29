// What this device still has to bring to Mado for the receipts under „Belege“ (Job 2): a photo on
// its way up, what the owner entered for one, and „Verwerfen“. A photo or an entry stays here until the
// server has it, and says how its last try ended; nothing of the owner's is let go unsaid.
//
//  - A photo has one path for good, also when it is sent again: one already there is this very photo.
//    One is made upright and one goes up at a time, the newest first.
//  - An entry waits for the upload, and for the entry of the same photo sent before it: the next one is
//    based on the `at` just returned, so a device never finds its own entry „changed“. Only another
//    device's is a conflict, and the owner decides.
//  - A „Passt“ not sent yet (`send`) is never replaced by what is changed after it: that waits beside it
//    (`kept`) for the next „Passt“.
//  - „Verwerfen“ waits for what is under way: before the photo is there it would delete nothing.
//  - With a store (photo-record.ts) each step is stored before the next one, and nothing is deleted there
//    before the server has it. Other tabs use the same store: every write takes in what it finds.
//
// Pure: the page passes the requests (requests.ts), the tests stand-ins. Without a store it is kept for
// as long as the tab is open, not only the page, so leaving „Belege“ loses nothing.
import type { ReceiptEntry } from '@/types'
import { DONE_MS, isDue, joined, type Change, type Jot, type Note, type PhotoRecord, type PhotoStore, type Stored } from '@/lib/expenses/photo-record'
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

type Draft = { entry: EntryBody; base: string | null }
export interface LocalPhoto {
  path: string
  takenAt: string | null          // null: not taken on this device
  blob: Blob | null               // as it was uploaded, to look at
  upload: 'running' | Sent
  sha256: string | null
  saved: ReceiptEntry | null      // the last entry saved from here
  unsent: Draft | null            // the newest only this device has: what its form opens with
  sending: Draft | null           // of it, what goes by itself: on its way, or once there is network or a session
  saving: boolean
  failed: NotSaved | null         // how sending it ended last
  gone: boolean                   // no longer in the inbox
  safe: boolean                   // the server has all of it, or this device has stored the rest
}

export interface SavesDeps {
  prepare(file: File): Promise<Blob>
  hash(bytes: ArrayBuffer): Promise<string>
  upload(path: string, blob: Blob): Promise<Sent>
  send(req: SaveRequest, keepalive: boolean): Promise<Saved>
  discard(path: string): Promise<Sent>
  uploaded(path: string): void
  changed(): void
  /** The store on this device; null: none, or none right now (asked again by `wake`). */
  open?(): Promise<PhotoStore | null>
  /** The path of a photo the server listed with these bytes. */
  listedAs?(sha256: string): string | null
  /** Asks the server for its list again; without an answer all stays as it was. */
  list?(): Promise<unknown>
  /** The same photo again: `path` is the one under `as`, and goes on as that. false: both stay. */
  twin?(path: string, as: string): boolean
  /** Resolves after so long: what failed for lack of network is tried again then. */
  wait?(ms: number): Promise<void>
  now?(): number
  id?(): string
}

export interface Saves {
  /** Takes up what the store has of this account. Until then nothing is stored: nobody knows whose it is. */
  start(user: string): Promise<void>
  /** A photo just taken: made ready and uploaded. */
  add(path: string, file: File, takenAt: string): void
  /** „Erneut versuchen“: the upload, to the same path, or else the entry that was not saved. */
  retry(path: string): Promise<Saved | null>
  /** `keepalive`: the page may be closing. An upload that failed is tried again first. */
  save(path: string, entry: EntryBody, o: { base: string | null; sha256?: string | null; keepalive?: boolean }): Promise<Saved>
  /** Kept on this device and not sent; null: no longer, and what still was to be sent isn't either. */
  keep(path: string, entry: EntryBody | null, base?: string | null): void
  /** What stands in its open form (putAway's answer): stored, not sent. {}: nothing of the owner's. */
  jot(path: string, form: { send?: EntryBody; keep?: EntryBody }, base: string | null): void
  /** „Zurücksetzen“: takes back a change only kept or typed here. An entry still to be sent stays. */
  undo(path: string): void
  /** `safe`, once what is being written is. */
  stored(path: string): Promise<boolean>
  /** „Verwerfen“, confirmed. Not 'ok': the photo is still there, with all that was entered. */
  drop(path: string): Promise<Sent>
  /** Signed in, online or back on the page: what failed for that, and what is not stored yet. */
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
  /** 'none': this device can't store, or no more: the paper is to be kept. */
  storage(): 'ok' | 'none'
}

interface Photo {
  key: string                     // its record's in the store: the first path
  path: string; takenAt: string | null
  file: File | null               // as the camera gave it, until it is upright
  blob: Blob | null; made: boolean // made: upright, or as good as it gets
  bytes: { data: ArrayBuffer; type: string; form: 'raw' | 'made' } | null // not stored yet
  sha256: string | null; tries: number
  upload: 'running' | Sent; uploading: Promise<void>
  saved: ReceiptEntry | null; failed: NotSaved | null; gone: boolean
  send: Note | null; kept: Note | null
  asked: EntryBody[]              // sent without an answer: they may be saved
  jot: Note | null                // what stands in its open form
  way: Jot['way']                 // … and what it is once put away
  typed: EntryBody[]              // … and stood there before: another tab may have taken one for a closed page's, and sent it
  jotted: string[]                // the ids of all that stood there: the store may still have an earlier one
  last: Note | null               // the newest saved from this tab, sent or not
  running: number                 // saves waiting or on their way
  turn: Promise<unknown>          // the last of them
  next: Map<string | null, string> // an entry of this device's by the `at` it was based on
  dropped: boolean                // „Verwerfen“: not shown any more
  dropping: boolean               // … its request is on its way
  finished: boolean               // nothing is left to bring
  // Its record, as far as this tab knows it
  disk: 'none' | PhotoRecord['photo']
  known: Set<string>              // the notes this tab has seen: any other one in the record is another tab's
  marked: boolean                 // the record says „Verwerfen“, or that nothing is left
  now: number; written: number    // changes since the start, and up to which of them the record has all
  writing: Promise<unknown>
}

/** Signed out, no network, or why: the request brought nothing. */
export const isFailed = (s: unknown): s is Failed => s === 'auth' || s === 'offline' || (typeof s === 'object' && !!s && 'error' in s)
const comesBack = (s: LocalPhoto['upload'] | NotSaved | null) => s === 'auth' || s === 'offline'
const said = (e: unknown): Failed => ({ error: e instanceof Error ? e.message : String(e) })
/**
 * An upload with nothing to send: the camera's file was empty or can't be read, or this device no longer
 * has the bytes. „Erneut versuchen“ can't help.
 */
export const LOST = { error: 'lost' }
export const isLost = (l: LocalPhoto | null): boolean => typeof l?.upload === 'object' && l.upload.error === LOST.error
/** … or can't read them just now: tried again on waking. */
export const UNREAD = { error: 'unread' }
// Making a photo upright was begun so often and never ended, as when it is too large for the page: it
// goes as it is
const TRIES = 2
const PAUSE_MS = 15_000, PAUSE_MAX_MS = 300_000
// How many sent entries and settled notes a record remembers
const ASKED = 4, PAST = 20

export function createSaves(d: SavesDeps): Saves {
  // Under every path a photo had
  const photos = new Map<string, Photo>()
  let shown: readonly LocalPhoto[] = []
  let user: string | null = null
  let opened: Promise<PhotoStore | null> | null = null
  let broken = false             // the last write or read failed
  let none = false               // there is no store, or it gives no answer: opened anew by `wake`
  const clock = d.now ?? Date.now
  const newId = d.id ?? (() => crypto.randomUUID())
  const tab = newId()
  const all = () => [...new Set(photos.values())]

  const draft = (n: Note | null): Draft | null => n && { entry: n.entry, base: n.base }
  const isSafe = (p: Photo) => {
    const photo = p.disk === 'raw' || p.disk === 'made' || (p.upload === 'ok' && !(p.gone && p.disk === 'lost'))
    const nothing = p.upload === 'ok' && !p.send && !p.kept
    return nothing || (photo && p.written === p.now)
  }
  const viewOf = (p: Photo): LocalPhoto => ({
    path: p.path, takenAt: p.takenAt, blob: p.blob, upload: p.upload, sha256: p.sha256, saved: p.saved, unsent: draft(p.kept ?? p.send), sending: draft(p.send),
    saving: p.running > 0, failed: p.failed, gone: p.gone, safe: isSafe(p),
  })
  const emit = () => {
    shown = all().filter(p => !p.dropped).map(viewOf)
    d.changed()
  }
  const at = (path: string): Photo => {
    let p = photos.get(path)
    if (!p) {
      p = {
        key: path, path, takenAt: null, file: null, blob: null, made: false, bytes: null, sha256: null, tries: 0, upload: 'ok', uploading: Promise.resolve(),
        saved: null, failed: null, gone: false, send: null, kept: null, asked: [], jot: null, way: 'send', typed: [], jotted: [], last: null, running: 0, turn: Promise.resolve(), next: new Map(),
        dropped: false, dropping: false, finished: false, disk: 'none', known: new Set(), marked: false, now: 0, written: 0, writing: Promise.resolve(),
      }
      photos.set(path, p)
    }
    return p
  }

  // ─── The store ───

  const store = () => (opened ??= (d.open ? d.open().catch(() => null) : Promise.resolve(null)).then(s => {
    if (!s) { broken = true; none = true }
    return s
  }))

  // What this device saved since on top of that entry: the next one is based on it
  const latest = (p: Photo, base: string | null): string | null => {
    let now = base
    for (let next = p.next.get(now); next !== undefined && next !== now; next = p.next.get(now)) now = next
    return now
  }

  // Left in the store by an earlier visit or another tab, and older than what was saved here before the
  // store was read: the server may have that one by now. It does not go over it by itself, only as a change
  const behind = (p: Photo, n: Note) => !!p.last && n.at < p.last.at && (p.last.entry.confirmed || !n.entry.confirmed)

  // The record as this tab has the photo by now, on top of what is there: another tab's notes stay
  const over = (p: Photo, who: string, withBytes: boolean, wrote: (form: Photo['disk']) => void): Change => r => {
    const based = (n: Note | null) => n && { ...n, base: latest(p, n.base) }
    const foreign = (n: Note | null | undefined) => (n && !p.known.has(n.id) ? n : null)
    // Replaced, sent or taken back, by this tab or another: a tab that still has one is behind
    const gone = [...new Set([...r?.past ?? [], ...[...p.known].filter(id => id !== p.send?.id && id !== p.kept?.id)])].slice(-PAST)
    const own = (n: Note | null) => (n && r?.past.includes(n.id) ? null : based(n))
    const mine = { send: own(p.send), kept: own(p.kept) }
    const theirs = { send: foreign(r?.send), kept: foreign(r?.kept) }
    if (theirs.send && behind(p, theirs.send)) {
      theirs.kept ??= theirs.send
      theirs.send = null
    }
    // … nor does a „Passt“ from then, which does, take a draft saved since with it: that stays as a change
    else if (theirs.send && p.last && theirs.send.at < p.last.at && !mine.send && !mine.kept) mine.kept = { ...p.last, id: newId() }
    const notes = p.finished ? { send: null, kept: null } : joined(mine, theirs)
    let photo: PhotoRecord['photo'], bytes: ArrayBuffer | null | undefined, type = r?.type ?? ''
    if ((p.upload === 'ok' && !(p.gone && p.disk === 'lost')) || p.finished) [photo, bytes] = ['sent', null]
    // Another tab uploaded it
    else if (r?.photo === 'sent' && p.disk !== 'none') [photo, bytes] = ['sent', null]
    else if (p.bytes && withBytes) { photo = p.bytes.form; bytes = p.bytes.data; type = p.bytes.type }
    else photo = r?.photo ?? 'lost'
    const saved = r?.saved && (!p.saved || r.saved.at > p.saved.at) ? r.saved : p.saved
    const discarded = p.dropped || (!!r?.discarded && !p.marked)
    const at = new Date(clock()).toISOString()
    wrote(photo)
    if ((photo === 'sent' || photo === 'lost') && !notes.send && !notes.kept && (!discarded || p.finished)) {
      if (!r) return { record: null, bytes: null }
      return { record: { ...r, path: p.path, photo, type: '', send: null, kept: null, asked: [], saved, past: gone, discarded, done: r.done ?? at }, bytes: null }
    }
    return {
      record: {
        ...r, v: 1, key: p.key, path: p.path, user: who, taken_at: p.takenAt ?? r?.taken_at ?? null, photo, type, sha256: p.sha256 ?? r?.sha256 ?? null, tries: Math.max(p.tries, r?.tries ?? 0),
        ...notes, asked: p.asked.filter(e => e !== p.send?.entry).slice(-ASKED), saved, past: gone, discarded, done: null,
      },
      bytes,
    }
  }

  // Stores the photo as it is by now; false: not all of it is. Two at once are safe: the store does them
  // in order, and each writes all there is
  function put(p: Photo): Promise<boolean> {
    const n = ++p.now
    const mine = (async () => {
      const s = await store()
      if (!s || !user) return false
      const who = user
      let form: Photo['disk'] = 'none'
      const took = p.bytes
      const write = (withBytes: boolean) => s.update(p.key, over(p, who, withBytes, f => { form = f }))
      let r: PhotoRecord | null
      try {
        r = await write(true)
      } catch (e) {
        // It gives no answer: none here until Mado wakes, or each further step would wait as long, and the
        // upload with it
        if (e instanceof Error && e.message === 'timeout') {
          opened = Promise.resolve(null)
          broken = none = true
          emit()
          return false
        }
        // Perhaps too large for what is free: what was typed is small
        const small = !!took && (!!p.send || !!p.kept) && await write(false).then(() => true, () => false)
        broken = true
        if (small) { turnedUp(p, form); p.disk = form; p.written = Math.max(p.written, n) }
        emit()
        return false
      }
      broken = false
      turnedUp(p, form)
      p.disk = form
      if (r?.discarded && !p.dropped) {
        // Discarded in another tab, while this one was at work on it
        p.dropped = p.marked = true
        void discard(p, false)
      }
      p.marked = !!r?.discarded || p.finished
      if (p.bytes === took) p.bytes = null
      p.written = Math.max(p.written, n)
      // What another tab wrote counts here too
      if (r && p.now === n && !p.running && !p.dropped && !p.finished) notes(p, r)
      emit()
      return isSafe(p)
    })()
    p.writing = mine
    return mine
  }

  // An open form's words, or null once they are settled. One write that reads nothing first: the page may
  // be closing
  async function write(p: Photo, jot: { note: Note; way: Jot['way'] } | null) {
    const key = `${p.key} ${tab}`
    const s = await store()
    if (s && user) await (!jot ? s.unjot(key, null) : s.jot({ key, photo: p.key, path: p.path, user, ...jot, taken_at: p.takenAt, up: p.upload === 'ok' && !p.gone })).catch(() => { broken = true })
  }
  // The form was put away, sent or taken back: what was stored of it goes once the record says so
  function settled(p: Photo, stored: Promise<boolean>) {
    if (!p.jot) return
    p.jot = null
    // Not known before: until the record is written, the version in the store is the last there is
    for (const id of p.jotted.splice(0)) p.known.add(id)
    const n = p.now
    void stored.then(() => { if (!p.jot && p.written >= n) void write(p, null) })
  }

  // This tab took it for lost, as its record had no bytes; the tab that took the photo has stored them since
  function turnedUp(p: Photo, photo: Photo['disk']) {
    if (p.disk !== 'lost' || !p.gone || p.upload !== 'ok' || (photo !== 'raw' && photo !== 'made')) return
    p.gone = false
    p.made = photo === 'made'
    p.upload = 'offline'
    soon()
  }

  const busy = (p: Photo) => p.running > 0 || p.upload === 'running' || p.dropping || p.now !== p.written

  // The record's notes are this tab's from now on
  function notes(p: Photo, r: PhotoRecord) {
    // Another tab's entry was not typed over what this one saved: it keeps its own base
    if ([r.send, r.kept].some(n => n && !p.known.has(n.id))) p.next.clear()
    for (const n of [r.send, r.kept]) if (n) p.known.add(n.id)
    if (p.send?.id !== r.send?.id) p.failed = null
    // The same note: its base is the record's by now, its entry stays the same object, which `asked` goes by
    const now = (mine: Note | null, there: Note | null) => (mine && mine.id === there?.id ? { ...mine, base: there.base } : there)
    p.send = now(p.send, r.send)
    p.kept = now(p.kept, r.kept)
  }

  // Takes a photo as the store has it, unless this tab is at work on it: then its own state is the later one
  function take(r: PhotoRecord) {
    let had = photos.get(r.key)
    if (had && had.key !== r.key) {
      // It is another one's twin here and goes on as that: its record is done, unless it has an entry
      if (!r.send && !r.kept) { if (!r.done) void store().then(s => s?.update(r.key, x => ({ record: x && { ...x, photo: 'sent', type: '', done: new Date(clock()).toISOString() }, bytes: null }))).catch(() => {}); return }
      photos.delete(r.key)
      had = undefined
    }
    if (had && busy(had)) return
    if (!had && r.done) return
    const p = had ?? at(r.key)
    p.path = r.path
    photos.set(r.path, p)
    p.takenAt = r.taken_at
    p.sha256 = r.sha256
    p.tries = r.tries
    notes(p, r)
    p.asked = [...r.asked, ...(r.send ? [r.send.entry] : [])]
    turnedUp(p, r.photo)
    if (r.saved && (!p.saved || r.saved.at > p.saved.at)) p.saved = r.saved
    p.disk = r.photo
    // Also when it no longer says so: refused, the tab it was asked in took it back. Sent from here all the
    // same, the photo would go with the „Passt“ given since
    p.dropped = p.marked = r.discarded || p.finished
    if (r.discarded && r.done) p.finished = true
    if (r.photo === 'sent') p.upload = 'ok'
    else if (r.photo === 'lost') { if (!had) { p.upload = 'ok'; p.gone = true } }
    else if (!had) { p.made = r.photo === 'made'; p.upload = 'offline' }
  }

  // ─── The photo ───

  // One after another: phones have room for one such canvas
  let line: Promise<unknown> = Promise.resolve()
  let told = 0                   // when the server was last asked for its list here
  async function ready(p: Photo) {
    const since = clock()
    // „lost“: an entry was stored for it, and still no bytes
    if (p.file && !p.bytes && (p.disk === 'none' || p.disk === 'lost')) {
      const data = await p.file.arrayBuffer().catch(() => null)
      // Not to be read, or empty (iOS 26.5 can do that): uploaded it would count as saved, and the next
      // empty one as the same photo
      if (!data?.byteLength) throw new Error(LOST.error)
      p.bytes = { data, type: p.file.type, form: 'raw' }
      // Stored at once, as the camera gave it: the next steps wait for the photos before it
      await put(p)
    }
    const mine = line.then(async () => {
      if (p.dropped || p.made) return
      let file = p.file
      if (!file) {
        const here = await read(p)
        if (here && here.record.photo !== 'raw') { p.made = here.record.photo === 'made'; p.sha256 = here.record.sha256; return }
        if (!here?.bytes) throw new Error(LOST.error)
        file = new File([here.bytes], 'foto.jpg', { type: here.record.type })
      }
      p.tries++
      await put(p)
      const blob = p.tries > TRIES ? file : await d.prepare(file)
      const data = await blob.arrayBuffer()
      const sha256 = await d.hash(data)
      p.sha256 = sha256
      // Of its bytes, never the camera's file itself: that one can go up empty (iOS 26.5)
      p.blob = new Blob([data], { type: blob.type })
      p.made = true
      p.bytes = { data, type: blob.type, form: 'made' }
      const twin = same(p)
      // There when it was last listed: another device may have discarded it since. And for a photo of an
      // earlier visit there may be no list yet. Asked once for all that were added together, answered or
      // not: the next photos wait behind it
      if (told < since && (!p.file || typeof twin === 'string' || twin?.upload === 'ok')) {
        told = clock()
        await d.list?.()
      }
      p.file = null
      if (alias(p)) return
      await put(p)
    })
    line = mine.catch(() => {})
    await mine
  }

  async function read(p: Photo): Promise<Stored | null> {
    const s = await store()
    try { return await s!.get(p.key) } catch { throw new Error(UNREAD.error) }
  }

  // The same photo, added on this device or listed by the server
  function same(p: Photo): Photo | string | null {
    const path = d.listedAs?.(p.sha256!)
    return all().find(q => q !== p && !q.dropped && !q.gone && q.takenAt && q.sha256 === p.sha256) ?? (path && path !== p.path ? path : null)
  }

  // Added twice it goes up once, unless something was entered for the second
  function alias(p: Photo): boolean {
    if (p.send || p.kept || p.jot || p.dropped) return false
    const twin = same(p), q = typeof twin === 'string' ? at(twin) : twin
    if (!q || q === p || q.dropped || !(d.twin?.(p.path, q.path) ?? true)) return false
    p.finished = true
    void put(p)
    photos.set(p.key, q)
    if (isFailed(q.upload)) up(q)
    return true
  }

  // The newest first: its form is open and waits for the reading
  const waiting: { p: Photo; end(out: Sent): void }[] = []
  let going = false
  async function next() {
    if (going) return
    going = true
    while (waiting.length) {
      const i = waiting.reduce((a, w, k) => ((w.p.takenAt ?? '') > (waiting[a].p.takenAt ?? '') ? k : a), 0)
      const [w] = waiting.splice(i, 1)
      const out = await bring(w.p).catch(said)
      w.end(out)
      // No network, or signed out: the others need not try
      if (comesBack(out) && !w.p.dropped) for (const r of waiting.splice(0)) r.end(out)
    }
    going = false
  }
  async function bring(p: Photo): Promise<Sent> {
    if (p.dropped) return 'offline'
    if (p.disk === 'raw' || p.disk === 'made') {
      let here: Stored | null | undefined
      try { here = await read(p) } catch { if (!p.blob) return UNREAD }
      if (here) {
        // Another tab was quicker: sent again, one that is on its statement line by now would be back in the inbox
        if (here.record.discarded && !p.marked) { p.dropped = p.marked = true; if (here.record.done) p.finished = true; return 'offline' }
        if (here.record.photo === 'sent') return 'ok'
      }
      if (!p.blob && here?.bytes) p.blob = new Blob([here.bytes], { type: here.record.type })
    }
    if (p.dropped) return 'offline'
    return p.blob ? d.upload(p.path, p.blob) : LOST
  }

  function up(p: Photo) {
    p.upload = 'running'
    p.uploading = (async () => {
      let out: Sent
      try {
        if (!p.made) await ready(p)
        if (p.finished) out = 'ok'
        else if (p.dropped) out = 'offline'
        else out = await new Promise<Sent>(end => { waiting.push({ p, end }); void next() })
      } catch (e) {
        out = said(e)
      }
      p.upload = out
      // The server has it: without a store its bytes would stay in memory for as long as the tab is open
      if (out === 'ok') { pause = 0; p.bytes = null }
      if (out === 'ok' && !p.dropped && !p.finished) void put(p)
      emit()
      if (p.dropped || p.finished) return
      if (out === 'offline') soon()
      if (out !== 'ok') return
      d.uploaded(p.path)
      // Its entry was sent in vain while it was not there, or comes from an earlier visit
      if (p.send && !p.running && (!p.failed || isFailed(p.failed))) void go(p, p.send, false)
    })()
    emit()
  }

  // ─── The entry ───

  const isOurs = (p: Photo, there: ReceiptEntry) => p.saved?.at === there.at || [...p.asked, ...p.typed].some(e => sameEntry(e, there))
  async function send(p: Photo, note: Note, keepalive: boolean): Promise<Saved> {
    const { entry, base } = note
    if (isFailed(p.upload)) up(p)
    await p.uploading
    // Stored first: a page that ends in between would not know what the server has. One that is closing
    // can't wait
    if (!keepalive) await p.writing
    if (p.dropped) return 'gone'
    if (p.upload !== 'ok') return p.upload as Failed
    let from = latest(p, base)
    for (let n = 0; ; n++) {
      p.asked.push(entry)
      const out = await d.send({ path: p.path, sha256: p.sha256, base_at: from, entry }, keepalive).catch(said)
      if (isDone(out)) {
        // What was queued behind it meanwhile stays: its answer can be lost too
        p.asked = p.asked.slice(p.asked.indexOf(entry) + 1).filter(e => e !== entry)
        p.typed = []
        for (const b of new Set([base, from])) if (b !== out.at) p.next.set(b, out.at)
        return out
      }
      if (n < 2 && isConflict(out) && !p.dropped) {
        const { current } = out
        // The entry it was based on is no more: nothing to overwrite. Or it is one of this device's own
        // whose answer was lost: but no draft goes over a „Passt“, not even this device's
        if (!current && from !== null) { from = null; continue }
        if (current && !(current.confirmed && !entry.confirmed) && isOurs(p, current)) { from = current.at; continue }
      }
      if (!isFailed(out)) p.asked = p.asked.filter(e => e !== entry)
      return out
    }
  }

  // `note` is what `p.send` was when this began: a later one is not touched by how it ended
  async function go(p: Photo, note: Note, keepalive: boolean): Promise<Saved> {
    p.failed = null
    p.running++
    emit()
    const mine = p.turn.then(() => send(p, note, keepalive)).catch(said)
    p.turn = mine
    const out = await mine
    p.running--
    if (p.dropped) return out
    const last = p.send === note
    if (isDone(out)) {
      pause = 0
      if (last) p.send = null
      p.saved = { ...note.entry, at: out.at }
      if (out.path && out.path !== p.path) {
        p.path = out.path
        photos.set(out.path, p)
      }
      void put(p)
    } else if (last && isConflict(out) && out.current && !note.entry.confirmed && out.current.confirmed && isOurs(p, out.current)) {
      // Confirmed from here meanwhile: the draft is a change to that
      p.saved = out.current
      p.kept ??= { ...note, base: out.current.at }
      p.send = null
      void put(p)
    } else if (last) {
      p.failed = out
      // Perhaps another tab of this device saved a later one: the record tells, and then it is no conflict
      if (isConflict(out)) void put(p)
    }
    if (out === 'offline') soon()
    emit()
    return out
  }

  // ─── „Verwerfen“ ───

  async function discard(p: Photo, asked: boolean): Promise<Sent> {
    p.dropping = true
    // Still waiting for its turn to go up: it needs none
    const i = waiting.findIndex(w => w.p === p)
    if (i >= 0) waiting.splice(i, 1)[0].end('offline')
    const was = p.upload
    await p.uploading
    await p.turn
    const out = await d.discard(p.path).catch(said)
    p.dropping = false
    if (out === 'ok') {
      p.finished = true
      p.blob = p.file = p.bytes = p.send = p.kept = null
      // The store had given no answer: asked once more, or the record there would bring the photo back
      if (none) { none = false; opened = null }
      settled(p, put(p))
      return out
    }
    // Stored as discarded: it stays so, and the request is repeated
    if (out === 'offline') soon()
    if (p.marked && (comesBack(out) || !asked)) return 'ok'
    p.dropped = false
    void put(p)
    // Typed and not put away: its form was closed, so as if it had been. Over a „Passt“ it stays a change
    if (p.jot && p.way === 'send') void saves.save(p.path, p.jot.entry, { base: p.jot.base })
    else if (p.jot) saves.keep(p.path, p.jot.entry, p.jot.base)
    // The photo or the entry that stepped aside for this goes on; one that arrived meanwhile is to be read
    if (was !== 'ok' && p.upload === 'ok') d.uploaded(p.path)
    saves.wake()
    emit()
    return out
  }

  // ─── Again ───

  // Refused by the server, only the owner sends it again
  const due = (p: Photo) => !!p.send && !p.running && (!p.failed || comesBack(p.failed))
  let sending = false
  // One after another; without network or a session the others need not try
  async function sendAll() {
    if (sending) return
    sending = true
    let out: Saved | null = null
    for (const p of all()) {
      if (p.dropped || p.upload !== 'ok' || !due(p)) continue
      if (comesBack(out as NotSaved | null)) p.failed = out as NotSaved
      else out = await go(p, p.send!, false)
    }
    sending = false
    emit()
  }

  // What a page that ended had in an open form: put away now as it would have been then
  function takeJot(s: PhotoStore, j: Jot, r: PhotoRecord | undefined) {
    const { note } = j
    const had = photos.get(j.photo) ?? photos.get(j.path)
    const p = had ?? at(j.path)
    if (!had && !r) {
      p.takenAt = j.taken_at
      // A photo taken here and not uploaded, without a record: this device could not store it
      if (!j.up) { p.gone = true; p.disk = 'lost' }
    }
    const newer = (n: Note | null) => !n || n.at < note.at
    const gone = () => void s.unjot(j.key, note.id).catch(() => {})
    if (p.dropped || p.known.has(note.id) || r?.past.includes(note.id) || !newer(p.send) || !newer(p.kept)) return gone()
    p.known.add(note.id)
    // It was not typed over what this tab saved since
    p.next.clear()
    if (!had && r) { p.asked = [...r.asked]; p.saved = r.saved }
    // Over a „Passt“ from here it is a change, as when a form is put away
    const over = p.send?.entry.confirmed || p.saved?.confirmed
    if (j.way === 'send' && !p.kept && !over && !behind(p, note)) {
      if (p.send) p.asked.push(p.send.entry)
      p.send = note
      p.failed = null
    } else p.kept = note
    const n = p.now + 1
    void put(p).then(() => { if (p.written >= n) gone() })
  }

  let jots = true                // those of ended pages are still to be taken up
  async function again() {
    if (none) { none = false; opened = null }
    const s = user && await store()
    if (s && user) {
      const who = user
      const here = await s.all().catch(() => null)
      if (!here) { broken = true; soon() }
      for (const r of (here?.records ?? []).filter(r => isDue(r, who)).sort((a, b) => ((a.taken_at ?? '') < (b.taken_at ?? '') ? 1 : -1))) {
        take(r)
        if (r.done && clock() - Date.parse(r.done) > DONE_MS) void s.update(r.key, x => (x?.done ? { record: null, bytes: null } : { record: x })).catch(() => {})
      }
      // Once, as this page begins: later ones are of tabs that are open
      if (here && jots) {
        jots = false
        for (const j of here.jots) if (j.user === who && !j.key.endsWith(` ${tab}`)) takeJot(s, j, here.records.find(r => r.key === j.photo))
      }
    }
    for (const p of all()) {
      if (s && (p.now !== p.written || p.bytes)) void put(p)
      if (p.finished) continue
      if (p.dropped) { if (!p.dropping && p.marked) void discard(p, false) }
      else if (comesBack(p.upload) || (typeof p.upload === 'object' && p.upload.error === UNREAD.error)) up(p)
    }
    emit()
    void sendAll()
  }

  // The browser does not always notice that there was no network, nor that it is back: tried again after a
  // while, ever longer
  let pause = 0
  let timed = false
  function soon() {
    if (!d.wait || timed) return
    timed = true
    pause = Math.min(pause ? pause * 2 : PAUSE_MS, PAUSE_MAX_MS)
    void d.wait(pause).then(() => { timed = false; saves.wake() })
  }

  // `open`: it still stands in the form
  const note = (p: Photo, entry: EntryBody, base: string | null, open = false): Note => {
    if (p.jot) {
      // As it was stored while typed: the same note, so that it can't come back as another one
      if (p.jot.base === base && sameEntry(p.jot.entry, entry)) { if (!open) p.known.add(p.jot.id); return p.jot }
      p.typed = [...p.typed, p.jot.entry].slice(-PAST)
    }
    const n = { id: newId(), entry, base, at: new Date(clock()).toISOString() }
    if (open) p.jotted.push(n.id)
    else p.known.add(n.id)
    return n
  }

  const saves: Saves = {
    async start(who) {
      if (user === who) return
      user = who
      await again()
    },
    add(path, file, takenAt) {
      const p = at(path)
      p.file = file
      p.takenAt = takenAt
      up(p)
    },
    async retry(path) {
      const p = photos.get(path)
      if (!p || p.dropped) return null
      if (isFailed(p.upload)) up(p)
      else if (p.send && !p.running) return go(p, p.send, false)
      return null
    },
    async save(path, entry, { base, sha256, keepalive = false }) {
      const p = at(path)
      p.sha256 ??= sha256 ?? null
      // A draft never goes in place of what was confirmed: it stays a change
      if (!entry.confirmed && (p.kept || p.send?.entry.confirmed || p.saved?.confirmed)) {
        p.kept = note(p, entry, base)
        if (keepalive) void write(p, { note: p.jot = p.kept, way: 'kept' })
        settled(p, put(p))
        emit()
        if (!p.send) return { at: p.saved?.at ?? base ?? '' }
        return p.running ? await p.turn as Saved : p.failed ?? 'offline'
      }
      if (p.send && p.running) p.asked.push(p.send.entry)
      const n = p.send = p.last = note(p, entry, base)
      p.kept = null
      if (keepalive) void write(p, { note: p.jot = n, way: 'send' })
      settled(p, put(p))
      return go(p, n, keepalive).then(out => {
        // Booked: nothing here can change it any more, and the page says so
        if (out === 'booked' && p.send === n) { p.send = null; void put(p); emit() }
        return out
      })
    },
    keep(path, entry, base = null) {
      const had = photos.get(path)
      if (!entry && had?.jot) saves.jot(path, {}, null)
      if (!entry && !had?.kept && !(had?.send && !had.running)) return
      const p = at(path)
      if (entry) p.kept = note(p, entry, base)
      else {
        p.kept = null
        if (!p.running) p.send = p.failed = null
      }
      settled(p, put(p))
      emit()
    },
    undo(path) {
      const p = photos.get(path)
      // Only typed so far
      if (!p?.kept) { if (p?.jot) saves.jot(path, {}, null); return }
      p.kept = null
      settled(p, put(p))
      emit()
    },
    jot(path, { send, keep }, base) {
      const p = at(path)
      const entry = send ?? keep
      if (entry) {
        p.jot = note(p, entry, base, true)
        p.way = send && !p.send?.entry.confirmed && !p.saved?.confirmed ? 'send' : 'kept'
        void write(p, { note: p.jot, way: p.way })
      } else if (p.jot) {
        p.jot = null
        void write(p, null)
      }
    },
    async stored(path) {
      const p = photos.get(path)
      if (!p) return false
      for (let w; w !== p.writing;) { w = p.writing; await w }
      return isSafe(p)
    },
    async drop(path) {
      const p = at(path)
      p.dropped = p.dropping = true
      const marked = put(p)
      emit()
      await marked
      return discard(p, true)
    },
    wake() { void again() },
    expected: () => new Set(all().filter(p => !p.dropped && p.upload === 'ok').map(p => p.path)),
    listed(expected, paths) {
      const there = new Set(paths)
      let changed = false
      for (const p of all()) {
        const gone = there.has(p.path) ? false : expected.has(p.path) ? true : p.gone
        if (gone === p.gone) continue
        p.gone = gone
        if (gone && !p.send && !p.kept) p.blob = null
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
    storage: () => (broken ? 'none' : 'ok'),
  }
  return saves
}
