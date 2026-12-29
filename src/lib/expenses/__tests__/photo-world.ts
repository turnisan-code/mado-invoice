// For receipt-photo-orders.test.ts: a server, a phone's store and up to two tabs of Mado (saves.ts), each
// step of which happens only when it is chosen. So a run can end the page, lose an answer or let the store
// fail at any point. What must hold is checked each time something changes (`look`) and once all works
// again (`end`); `bad` says what did not. Made-up receipts.
import { createSaves, type Saved, type SaveRequest, type Saves } from '@/components/receipts/saves'
import type { ReceiptEntry } from '@/types'
import type { Change, Jot, PhotoStore, Stored } from '../photo-record'
import { sameEntry, type EntryBody } from '../receipt-form'
import type { Sent } from '../receipt-upload'

// Bytes without real I/O, so that a run can be repeated
class FakeBlob {
  data: Uint8Array; type: string
  constructor(parts: unknown[], o: { type?: string } = {}) { const p = parts[0]; this.data = p instanceof FakeBlob ? p.data : new Uint8Array(p as ArrayBuffer); this.type = o.type ?? '' }
  async arrayBuffer() { return this.data.slice().buffer }
}
class FakeFile extends FakeBlob { name: string; constructor(parts: unknown[], name: string, o?: { type?: string }) { super(parts, o); this.name = name } }
Object.assign(globalThis, { Blob: FakeBlob, File: FakeFile })
// All that follows from a step has happened
const settle = () => new Promise<void>(done => { setImmediate(done) })

const BODY: EntryBody = {
  confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-11-19', currency: 'EUR', bill: 40, tip: 4, paid: 44, rates: null,
  with: '', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false,
}
// What the owner entered. `secured`: they were told that it is safe; `withdrawn`: taken back or replaced
export interface Word { n: number; path: string; kind: 'passt' | 'draft'; entry: EntryBody; secured: boolean; withdrawn: boolean }
type Step = { tab: number; label: string; kind: 'net' | 'disk' | 'work'; variants: string[]; run(v: string): void; effect?(): void }
type Form = { path: string; base: string | null; stored: ReceiptEntry | null; typed: boolean }
interface Tab { id: number; saves: Saves; list: Map<string, ReceiptEntry | null> | null; form: Form | null; alive: boolean }

const SHA = (d: Uint8Array) => `sha-${d[0]}-${d[1] === 2 ? 'made' : 'raw'}`
const USER = 'user-a'

export class World {
  clock = Date.parse('2026-12-23T08:00:00Z')
  ids = 0
  steps: Step[] = []              // what is under way and may happen next
  tabs: Tab[] = []
  log: string[] = []
  bad: string[] = []
  // The phone's store
  disk = new Map<string, Stored>()
  jots = new Map<string, Jot>()
  noDisk = false; full = false
  // Its pages have the server's list before they know whose photos the phone has, and read them
  slow = false
  // The server: the inbox by path, its entries, the statement lines by the photo's hash
  files = new Map<string, string>()
  entries = new Map<string, ReceiptEntry>()
  lines = new Map<string, { entry: ReceiptEntry | null; booked: boolean }>()
  reached = new Map<string, EntryBody[]>() // every entry it ever took
  uploads = new Map<string, number>()
  removed = new Set<string>()
  // The owner: the photos taken (`n`: which picture), what they entered, discarded, or added twice
  photos = new Map<string, { secured: boolean; n: number }>()
  words: Word[] = []
  // sure: the phone remembers it; told: only the page that said so does yet
  discardedAt = new Map<string, 'asked' | 'told' | 'sure'>()
  alias = new Map<string, string>()
  // Not every check holds with two tabs, a store that failed or another device's entry
  multi = false; faulty = false; others = false

  time() { this.clock += 1000; return this.clock }
  iso() { return new Date(this.time()).toISOString() }
  say(s: string) { this.log.push(s) }

  // ─── The server ───
  put(path: string, entry: EntryBody, by: string) {
    const was = this.entries.get(path)
    if (was?.confirmed && !entry.confirmed) this.bad.push(`a draft (${entry.with}) replaced „Passt“ (${was.with}) on the server, by ${by}`)
    const e = { ...entry, at: this.iso() }
    this.entries.set(path, e)
    this.reached.set(path, [...(this.reached.get(path) ?? []), entry])
    return e
  }
  upload(path: string, sha: string): Sent {
    if (!this.files.has(path)) {
      this.files.set(path, sha)
      this.uploads.set(path, (this.uploads.get(path) ?? 0) + 1)
      if (this.discardedAt.get(path) === 'sure' && !this.multi) this.bad.push(`${path} uploaded after „Verwerfen“ was confirmed`)
    }
    return 'ok'
  }
  save(req: SaveRequest): Saved {
    if (this.files.has(req.path)) {
      const kept = this.entries.get(req.path) ?? null
      if (kept && sameEntry(kept, req.entry)) return { at: kept.at }
      if ((kept?.at ?? null) !== req.base_at) return { current: kept }
      return { at: this.put(req.path, req.entry, 'the phone').at }
    }
    const line = req.sha256 ? this.lines.get(req.sha256) : undefined
    if (!line) return 'gone'
    if (line.entry && sameEntry(line.entry, req.entry)) return { at: line.entry.at, lineId: 'l' }
    if (line.booked) return 'booked'
    if ((line.entry?.at ?? null) !== req.base_at) return { current: line.entry }
    if (line.entry?.confirmed && !req.entry.confirmed) this.bad.push('a draft replaced „Passt“ on the line')
    line.entry = { ...req.entry, at: this.iso() }
    this.reached.set(req.path, [...(this.reached.get(req.path) ?? []), req.entry])
    return { at: line.entry.at, lineId: 'l' }
  }
  remove(path: string): Sent { this.removed.add(path); this.files.delete(path); this.entries.delete(path); return 'ok' }
  // Another device attaches the photo to its line (and may book it), or changes the entry it sees
  attach(book: boolean) {
    for (const [path, sha] of this.files) {
      if (this.lines.has(sha)) continue
      this.lines.set(sha, { entry: this.entries.get(path) ?? null, booked: book })
      this.files.delete(path); this.entries.delete(path)
      this.say(`other device: ${path} attached${book ? ' and booked' : ''}`)
      return true
    }
    return false
  }
  other() {
    this.others = true
    for (const path of this.files.keys()) {
      const was = this.entries.get(path)
      this.put(path, { ...BODY, with: `other-${++this.ids}`, confirmed: true }, 'the other device')
      this.say(`other device: entry for ${path} over ${was?.with ?? 'none'}`)
      return true
    }
    return false
  }

  // ─── A tab ───
  // `lost`: it happened, and the answer never came; `cut`: it never got there
  private request<T>(tab: number, label: string, effect: () => T, kinds: string[]): Promise<T | 'offline' | 'auth'> {
    return new Promise(done => {
      this.steps.push({
        tab, label, kind: 'net', variants: kinds,
        effect: () => { effect() },
        run: v => done(v === 'ok' ? effect() : v === 'lost' ? (effect(), 'offline') : v === 'auth' ? 'auth' : 'offline'),
      })
    })
  }
  private work<T>(tab: number, label: string, f: () => T): Promise<T> {
    return new Promise(done => { this.steps.push({ tab, label, kind: 'work', variants: ['ok'], run: () => done(f()) }) })
  }
  // `silent`: no answer in time (photo-store.ts), and nothing written; `late`: no answer, and written
  private onDisk<T>(tab: number, label: string, f: () => T): Promise<T> {
    return new Promise((done, no) => {
      const run = (v: string) => {
        if (v !== 'ok') this.faulty = true
        try {
          const out = v === 'ok' || v === 'late' ? f() : null
          if (v === 'ok') return done(out as T)
        } catch (e) {
          if (v === 'ok') return no(e)
        }
        no(new Error(v === 'fail' ? 'disk' : 'timeout'))
      }
      this.steps.push({ tab, label, kind: 'disk', variants: ['ok', 'fail', 'silent', 'late'], effect: () => { f() }, run })
    })
  }
  store(tab: number): PhotoStore {
    const copy = <X>(x: X): X => structuredClone(x)
    return {
      all: () => this.onDisk(tab, 'disk: all', () => ({ records: [...this.disk.values()].map(s => copy(s.record)), jots: [...this.jots.values()].map(copy) })),
      unjot: (key, id) => this.onDisk(tab, 'disk: jot gone', () => { if (!id || this.jots.get(key)?.note.id === id) this.jots.delete(key) }),
      jot: jot => this.onDisk(tab, `disk: jot ${jot.note.entry.with}`, () => {
        this.jots.set(jot.key, copy(jot))
        for (const w of this.words) if (sameEntry(w.entry, jot.note.entry)) w.secured = true
      }),
      get: key => this.onDisk(tab, 'disk: get', () => { const s = this.disk.get(key); return s ? { record: copy(s.record), bytes: s.bytes } : null }),
      update: (key, change: Change) => this.onDisk(tab, 'disk: write', () => {
        const was = this.disk.get(key) ?? null
        const { record, bytes } = change(was && copy(was.record))
        if (this.full && bytes) throw new Error('QuotaExceededError')
        if (!record) this.disk.delete(key)
        else this.disk.set(key, { record: copy(record), bytes: bytes === undefined ? was?.bytes ?? null : bytes })
        const s = this.disk.get(key)
        if (s && (s.record.photo === 'raw' || s.record.photo === 'made') && !s.bytes) this.bad.push(`the record of ${key} says ${s.record.photo}, and there are no bytes`)
        return record
      }),
    }
  }
  async open(first: boolean): Promise<Tab> {
    const id = this.tabs.length
    const tab = { id, list: null, form: null, alive: true } as unknown as Tab
    const net = ['ok', 'lost', 'cut', 'auth']
    tab.saves = createSaves({
      prepare: file => {
        const n = (file as unknown as FakeFile).data[0]
        if (!this.noDisk && !this.faulty && !this.multi && !this.slow && ![...this.disk.values()].some(s => s.bytes && new Uint8Array(s.bytes)[0] === n && s.record.tries > 0)) this.bad.push(`photo ${n} is made upright before the phone has it, or uncounted`)
        return this.work(id, 'made upright', () => new FakeBlob([new Uint8Array([(file as unknown as FakeFile).data[0], 2]).buffer], { type: 'image/jpeg' }) as unknown as Blob)
      },
      hash: async b => SHA(new Uint8Array(b)),
      upload: (path, blob) => this.request(id, `upload ${path}`, () => this.upload(path, SHA((blob as unknown as FakeBlob).data)), net),
      send: (req) => this.request(id, `send ${req.entry.with} over ${req.base_at?.slice(11, 19) ?? 'none'}`, () => this.save(req), net),
      discard: path => this.request(id, `discard ${path}`, () => this.remove(path), net),
      uploaded: () => {},
      changed: () => { if (tab.alive && tab.saves) this.look(tab) },
      open: async () => (this.noDisk ? null : this.store(id)),
      now: () => this.time(),
      id: () => `n${++this.ids}`,
      twin: (path, as) => {
        if (tab.form?.path === path) { if (tab.form.typed) return false; this.openForm(tab, as) }
        this.alias.set(path, as)
        this.say(`${path} is ${as} added twice`)
        return true
      },
    })
    this.tabs.push(tab)
    if (this.tabs.filter(t => t.alive).length > 1) this.multi = true
    this.say(`tab ${id} opened`)
    if (this.slow) {
      this.steps.push({ tab: id, label: 'the session is known', kind: 'work', variants: ['ok'], run: () => { void tab.saves.start(USER) } })
      await this.list(tab)
    } else if (first) void tab.saves.start(USER)
    await settle()
    return tab
  }

  // What the page shows, checked each time it changes
  look(tab: Tab) {
    const alone = this.tabs.filter(t => t.alive).length === 1
    for (const l of tab.saves.view()) {
      const photo = this.photos.get(l.path)
      if (photo && l.upload === 'ok' && !l.gone && !this.uploads.has(l.path) && this.disk.get(l.path)?.record.photo !== 'lost') this.bad.push(`„Gespeichert ✓“ for ${l.path}, which the server never had`)
      if (l.upload === 'ok' && photo && this.uploads.has(l.path)) photo.secured = true
      // One that ended before it knew the phone's store left nothing there of what it sent
      if (!this.others && !this.multi && !this.faulty && !this.slow && typeof l.failed === 'object' && l.failed && 'current' in l.failed && this.words.some(x => x.secured && sameEntry(x.entry, (l.failed as { current: EntryBody }).current))) this.bad.push(`${l.sending?.entry.with} is said to be changed on another device, by none`)
      if (!l.safe) continue
      if (photo && !l.gone) photo.secured = true
      for (const w of this.words) if (w.path === l.path && [l.unsent, l.sending].some(d => d && sameEntry(d.entry, w.entry))) w.secured = true
      const s = this.disk.get(l.path)
      if (!alone || this.multi) continue
      if (l.upload !== 'ok' && !(s && s.bytes && (s.record.photo === 'raw' || s.record.photo === 'made'))) this.bad.push(`${l.path} is said to be safe, and its bytes are not on the phone`)
      for (const d of [l.unsent, l.sending]) if (d && ![s?.record.send, s?.record.kept].some(n => n && sameEntry(n.entry, d.entry))) this.bad.push(`${d.entry.with} is said to be safe, and is not on the phone`)
    }
  }

  // ─── What the owner does ───
  async add(tab: Tab, n: number) {
    const path = `P${n}-${this.photos.size}`
    this.photos.set(path, { secured: false, n })
    this.say(`owner: photo ${path}`)
    tab.saves.add(path, new FakeFile([new Uint8Array([n, 1]).buffer], 'IMG.jpg', { type: 'image/jpeg' }) as unknown as File, this.iso())
    tab.form = { path, base: null, stored: null, typed: false }
    await settle()
  }
  openForm(tab: Tab, path: string) {
    path = tab.saves.find(path)?.path ?? path
    const l = tab.saves.find(path)
    const stored = tab.list?.get(path) ?? l?.saved ?? null
    tab.form = { path, base: l?.unsent ? l.unsent.base : stored?.at ?? null, stored, typed: false }
    this.say(`owner: opens ${path} (base ${tab.form.base?.slice(11, 19) ?? 'none'})`)
  }
  word(tab: Tab, kind: Word['kind']): Word {
    const w: Word = { n: this.words.length, path: this.alias.get(tab.form!.path) ?? tab.form!.path, kind, secured: false, withdrawn: false, entry: { ...BODY, with: `${kind}-${this.words.length}`, confirmed: kind === 'passt', amounts_seen: kind === 'passt' } }
    this.words.push(w)
    return w
  }
  async passt(tab: Tab) {
    const f = tab.form!
    const w = this.word(tab, 'passt')
    this.say(`owner: ${w.entry.with} for ${f.path}`)
    void tab.saves.save(f.path, w.entry, { base: f.base }).then(out => { if (typeof out === 'object' && 'at' in out) w.secured = true; this.told(w, out) })
    tab.form = null
    await settle()
  }
  // Booked: the page says so, and nothing is left to send
  told(w: Word, out: Saved) { if (out === 'booked') for (const x of this.words) if (x.path === w.path && x.n <= w.n) x.withdrawn = true }
  // Closed without „Passt“, as useReceipts.tsx does it: over a „Passt“ a change is only kept
  async away(tab: Tab) {
    const f = tab.form!
    const l = tab.saves.find(f.path)
    const w = this.word(tab, 'draft')
    const there = l?.sending?.entry ?? f.stored
    this.say(`owner: ${w.entry.with} for ${f.path}, ${there?.confirmed ? 'kept' : 'sent'}`)
    if (there?.confirmed) tab.saves.keep(f.path, w.entry, f.base)
    else void tab.saves.save(f.path, w.entry, { base: f.base }).then(out => this.told(w, out))
    tab.form = null
    await settle()
  }
  // Typed, and the form still open: stored as it would be put away
  async types(tab: Tab) {
    const f = tab.form!
    const there = tab.saves.find(f.path)?.sending?.entry ?? f.stored
    f.typed = true
    const w = this.word(tab, 'draft')
    this.say(`owner: types ${w.entry.with} for ${f.path}`)
    tab.saves.jot(f.path, there?.confirmed ? { keep: w.entry } : { send: w.entry }, f.base)
    await settle()
  }
  async undo(tab: Tab) {
    const f = tab.form!
    const l = tab.saves.find(f.path)
    // As the page offers it: over a change kept here, or only typed over what is confirmed
    const kept = !!l?.unsent && l.unsent.entry !== l.sending?.entry
    if (!kept && !(f.typed && (l?.sending?.entry ?? f.stored)?.confirmed)) return
    for (const w of this.words) if (w.path === f.path && w.kind === 'draft') w.withdrawn = true
    this.say(`owner: undo for ${f.path}`)
    tab.saves.undo(f.path)
    tab.form = null
    await settle()
  }
  async discard(tab: Tab, path: string) {
    this.say(`owner: discards ${path}`)
    this.discardedAt.set(path, 'asked')
    void tab.saves.drop(path).then(out => { if (out !== 'ok') this.discardedAt.delete(path); else this.discardedAt.set(path, this.remembered(path) ? 'sure' : 'told') })
    tab.form = null
    await settle()
  }
  remembered(path: string) { const r = this.disk.get(path)?.record; return !r || r.discarded }
  async wake(tab: Tab) { this.say(`tab ${tab.id} wakes`); tab.saves.wake(); await settle() }
  async list(tab: Tab) {
    const asked = tab.saves.expected()
    const there = new Map([...this.files.keys()].map(p => [p, this.entries.get(p) ?? null]))
    this.say(`tab ${tab.id} lists`)
    tab.list = there
    tab.saves.listed(asked, there.keys())
    await settle()
  }

  // ─── Steps ───
  ready(): { step: Step; variants: string[] }[] {
    const firstDisk = this.steps.find(s => s.kind === 'disk')
    return this.steps.filter(s => s.kind !== 'disk' || s === firstDisk).map(step => ({ step, variants: step.variants }))
  }
  async go(step: Step, v: string) {
    this.steps.splice(this.steps.indexOf(step), 1)
    this.say(`  ${step.tab}: ${step.label} → ${v}`)
    step.run(v)
    await settle()
    for (const t of this.tabs) if (t.alive) this.look(t)
  }
  // iOS ends the page: what it had asked for may still have happened, writes in their order
  kill(tab: Tab, happens: (label: string) => boolean) {
    this.say(`tab ${tab.id} killed`)
    tab.alive = false
    let disk = true
    for (const s of this.steps.filter(s => s.tab === tab.id)) {
      if (s.kind === 'disk') { disk = disk && happens(s.label); if (disk && /^disk: (write|jot)/.test(s.label)) { try { s.effect!() } catch { /* full */ } this.say(`  … ${s.label} still happened`) } }
      else if (s.kind === 'net' && happens(s.label)) { s.effect!(); this.say(`  … ${s.label} still happened`) }
    }
    this.steps = this.steps.filter(s => s.tab !== tab.id)
    for (const [path, how] of this.discardedAt) if (how === 'told') this.discardedAt.set(path, this.remembered(path) ? 'sure' : 'asked')
  }
  async drain(max = 400) {
    for (let i = 0; this.steps.length; i++) {
      if (i > max) { this.bad.push('never comes to rest'); return }
      await this.go(this.ready()[0].step, 'ok')
    }
  }

  // Everything works again: what must be there now
  async end(fresh: boolean) {
    this.say(fresh ? '— all works again, Mado opened anew' : '— all works again')
    this.full = false
    if (fresh) for (const t of this.tabs) if (t.alive) this.kill(t, () => false)
    if (!this.tabs.some(t => t.alive)) await this.open(true)
    for (let i = 0; i < 3; i++) {
      for (const t of this.tabs.filter(t => t.alive)) { await this.wake(t); await this.drain(); await this.list(t) }
      this.time()
    }
    const live = this.tabs.filter(t => t.alive)
    const find = (path: string) => live.map(t => t.saves.find(path)).filter(l => l != null)
    for (const [path, photo] of this.photos) {
      const gone = this.discardedAt.get(path)
      const sha = `sha-${photo.n}-made`, raw = `sha-${photo.n}-raw`
      const there = this.files.has(path) || this.lines.has(sha) || this.lines.has(raw) || [...this.files.values()].some(s => s === sha || s === raw)
      if (gone === 'sure' || (gone === 'told' && !this.multi)) {
        if (this.files.has(path)) this.bad.push(`${path} was discarded, and is still there`)
        if (find(path).length) this.bad.push(`${path} was discarded, and is still shown`)
        continue
      }
      if (gone || this.removed.has(path)) continue
      if (photo.secured && !there) this.bad.push(`PHOTO LOST: ${path}`)
      if ((this.uploads.get(path) ?? 0) > 1 && !this.lines.size) this.bad.push(`${path} uploaded twice`)
      const words = this.words.filter(w => w.path === path && !w.withdrawn)
      const same = [...this.photos].filter(([, p]) => p.n === photo.n).map(([p]) => p)
      const seen = (w: Word) => same.flatMap(p => this.reached.get(p) ?? []).some(e => sameEntry(e, w.entry))
      const has = (w: Word, sendingOnly: boolean) => find(path).some(l => (sendingOnly ? [l.sending] : [l.unsent, l.sending]).some(d => d && sameEntry(d.entry, w.entry)))
      // Still in an open form, and stored: taken up when that page has ended
      const open = (w: Word) => (this.multi || live.some(t => t.form?.typed && t.form.path === path)) && [...this.jots.values()].some(j => sameEntry(j.note.entry, w.entry))
      const last = words.findLast(w => w.secured)
      if (last && !words.some(w => w.n >= last.n && (seen(w) || has(w, false) || open(w)))) this.bad.push(`ENTRY LOST: ${last.entry.with} for ${path}`)
      const yes = words.findLast(w => w.secured && w.kind === 'passt')
      if (yes && !words.some(w => w.kind === 'passt' && w.n >= yes.n && (seen(w) || has(w, live.length === 1)))) this.bad.push(`„PASST“ LOST: ${yes.entry.with} for ${path}`)
      // What will be booked is the last one that got there
      const newest = words.findLast(w => w.kind === 'passt' && seen(w))
      const counts = [this.entries.get(path), this.lines.get(sha)?.entry, this.lines.get(raw)?.entry].flatMap(e => (e ? [e.with] : []))
      if (newest && counts.length && !this.multi && !this.others && same.length === 1 && !counts.includes(newest.entry.with) && !has(newest, true)) this.bad.push(`the server has ${counts} for ${path}, though ${newest.entry.with} came later`)
      // … and a change put away after it is there as well, or still here to be said
      if (last?.kind === 'draft' && counts.length && !this.multi && !this.others && same.length === 1 && !words.some(w => w.n >= last.n && (counts.includes(w.entry.with) || has(w, false) || open(w)))) this.bad.push(`CHANGE GONE UNSAID: ${last.entry.with} for ${path}, the server has ${counts}`)
    }
  }
}
