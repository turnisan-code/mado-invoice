// The requests of the page „Belege“ (Job 2) and what this tab holds of its photos (saves.ts, the reading
// queue): one of each for as long as the tab is open, so another page of Mado in between loses nothing
// and reads nothing twice. What waits is also stored on the device (photo-store.ts), until it is sent.
import type { BookamatAccounts } from '@/lib/expenses/types'
import type { ReceiptEntry } from '@/types'
import type { TFn } from '@/lib/i18n'
import { failText } from '@/components/bank/drop-text'
import type { DropResponse } from '@/lib/expenses/drop-match'
import type { MatchAnswer } from '@/lib/expenses/photo-match'
import type { CashAnswer, CashRequest } from '@/lib/expenses/cash-receipt'
import { openPhotoStore } from '@/lib/expenses/photo-store'
import type { InboxPhoto } from '@/lib/expenses/receipt-data'
import { accountChoices, type AccountChoice, type AccountsRead } from '@/lib/expenses/receipt-form'
import { prepareReceiptFile, uprightPhoto } from '@/lib/expenses/receipt-image'
import { createReadQueue, type Failed, type ReadAnswer } from '@/lib/expenses/receipt-queue'
import { asUser, sessionUser, sha256Hex, uploadPhoto, type Sent } from '@/lib/expenses/receipt-upload'
import { createClient } from '@/lib/supabase/client'
import { createCash, watchToasts } from './cash'
import type { Reading } from './page-items'
import { createSaves, type LocalPhoto, type Saved, type SaveRequest } from './saves'

export type Inbox = { items: InboxPhoto[]; newest_booked_on: string | null; switch_from: string | null; reader: boolean }

// How long a request may take: the routes end within a minute
const REQUEST_MS = 70_000
// A reading whose answer never came may still be running that long, and each costs money
const READ_MS = 60_000
// Neither ends by itself when iOS put the page to sleep in between, and the next photo waits for it
const DRAW_MS = 30_000, UPLOAD_MS = 180_000

const pause = (ms: number) => new Promise<void>(done => { setTimeout(done, ms) })
const within = <T, L>(work: Promise<T>, ms: number, late: L): Promise<T | L> => Promise.race([work, pause(ms).then(() => late)])

let t: TFn
/** The language failures are said in. */
export const speak = (words: TFn) => { t = words }

type Answer<T> = { ok: true; body: T } | { ok: false; code: string; current: unknown; failed: Failed }

async function call<T>(path: string, body?: unknown, keepalive = false): Promise<Answer<T>> {
  const res = await fetch(path, {
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    keepalive, signal: AbortSignal.timeout(REQUEST_MS),
  }).catch(() => null)
  const said = res?.ok ? null : await res?.clone().json().catch(() => null) as { code?: unknown; current?: unknown } | null | undefined
  const got = res?.ok ? await res.json().catch(() => null) as T | null : null
  if (got) return { ok: true, body: got }
  const code = typeof said?.code === 'string' ? said.code : ''
  // An answer cut off is none, nor is one from a server that could not ask who is signed in
  const failed: Failed = !res || res.ok || code === 'sign_in_unchecked' ? 'offline' : res.status === 401 || code === 'mfa_required' ? 'auth' : { error: await failText(t, res) }
  return { ok: false, code, current: said?.current, failed }
}

const LOST = { receipt_gone: 'gone', line_booked: 'booked', line_busy: 'busy', line_skipped: 'skipped' } as const

// Whose photos these are: the first session of this page load, as signing in or out loads it anew
let owner: string | null = null
// Not known at the start for lack of network: nothing was stored so far, and from now on it is
const asOwner = <T>(go: () => Promise<T>) => asUser(createClient(), owner, () => { if (!owner) void wakePhotos(); return go() })

// A page that is closing has no time to ask whose session it is: the server refuses another one's photo
const send = (req: SaveRequest, keepalive: boolean): Promise<Saved> => (keepalive ? put(req, true) : asOwner(() => put(req, false)))
async function put(req: SaveRequest, keepalive: boolean): Promise<Saved> {
  const out = await call<{ at: string; line_id?: string; path?: string }>('/api/receipts/data', req, keepalive)
  if (out.ok) return { at: out.body.at, ...(out.body.path ? { path: out.body.path } : {}), ...(out.body.line_id ? { lineId: out.body.line_id } : {}) }
  if (out.code === 'entry_changed') return { current: (out.current ?? null) as ReceiptEntry | null }
  return Object.hasOwn(LOST, out.code) ? LOST[out.code as keyof typeof LOST] : out.failed
}

const begun = new Map<string, number>()
async function read(path: string): Promise<ReadAnswer> {
  if (photos.dropped(path)) return { error: '' }
  if (navigator.onLine === false) return 'offline'
  begun.set(path, Date.now())
  const out = await call<{ item: InboxPhoto }>('/api/receipts/read', { path })
  return out.ok ? out.body : out.failed
}

// ─── What this tab holds ────────────────────────────────────────────────────────

const listeners = new Set<() => void>()
const EMPTY: { local: readonly LocalPhoto[] } = { local: [] }
let snapshot = EMPTY
const changed = () => {
  snapshot = { local: photos.view() }
  for (const l of listeners) l()
}
export const device = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  now: () => snapshot,
  onServer: () => EMPTY,
}

export const photos = createSaves({
  // One the browser can't show goes up as it is: it is entered by hand then
  prepare: file => within(uprightPhoto(file).then(async blob => blob ?? (await prepareReceiptFile(file)).file), DRAW_MS, file),
  hash: sha256Hex,
  upload: (path, blob) => asOwner(() => within(uploadPhoto(createClient(), path, blob), UPLOAD_MS, 'offline' as const)),
  send,
  discard: path => asOwner(async (): Promise<Sent> => {
    const out = await call('/api/bank-lines/drop', { path, discard: true })
    return out.ok ? 'ok' : out.failed
  }),
  open: openPhotoStore,
  listedAs: sha256 => listed.get(sha256) ?? null,
  list: () => within((relist.current ?? listInbox)(), DRAW_MS, null),
  twin: (path, as) => twin.current?.(path, as) ?? true,
  wait: pause,
  uploaded: path => { if (hasReader) queue.ask(path) },
  changed,
})

// The server's photos by their bytes, as last listed
let listed = new Map<string, string>()
/** Said by the page whose form may be open: whether the photo just added may go on as `as`, the same one. */
export const twin: { current: ((path: string, as: string) => boolean) | null } = { current: null }
/** … and by the page that shows the list: asks for it, so that what comes is shown too. */
export const relist: { current: (() => Promise<unknown>) | null } = { current: null }

// Without a reader nothing is asked; until the list came, it is taken to be there
let hasReader = true
const queue = createReadQueue({ read, changed })
// Asked again once their time is over
const soon = new Set<string>()

export const reads = {
  state: (path: string): Reading => (soon.has(path) ? 'waiting' : queue.state(path)),
  ask: (path: string, again?: boolean) => queue.ask(path, again),
  /** Online, signed in or back on the page: a photo whose reading brought no answer is asked for again. */
  wake(path: string) {
    const state = queue.state(path)
    if ((state !== 'offline' && state !== 'auth') || soon.has(path)) return
    const wait = (begun.get(path) ?? 0) + READ_MS - Date.now()
    if (state === 'auth' || wait <= 0) return queue.ask(path, true)
    soon.add(path)
    setTimeout(() => { soon.delete(path); queue.ask(path, true) }, wait)
    changed()
  },
}

// ─── The page's other requests ──────────────────────────────────────────────────

let waking: Promise<'ok' | 'auth' | 'offline'> | null = null
/** What this phone still has goes up: as a page of Mado opens, and back on it (on-return.ts), online or signed in. */
export function wakePhotos(): Promise<'ok' | 'auth' | 'offline'> {
  return waking ??= (async () => {
    const s = await sessionUser(createClient()).catch(() => 'offline' as const)
    if (typeof s !== 'object') return s
    if (owner && owner !== s.user) return 'auth'
    if (owner) photos.wake()
    else await photos.start(owner = s.user)
    for (const l of photos.view()) reads.wake(l.path)
    return 'ok' as const
  })().finally(() => { waking = null })
}

export async function listInbox(): Promise<Inbox | Failed> {
  const expected = photos.expected()
  const out = await call<Inbox>('/api/receipts')
  if (!out.ok) return out.failed
  hasReader = out.body.reader
  listed = new Map(out.body.items.flatMap(i => (i.sha256 ? [[i.sha256, i.path] as const] : [])))
  photos.listed(expected, out.body.items.map(i => i.path))
  return out.body
}

export async function matchReceipts(): Promise<MatchAnswer | null> {
  const out = await call<MatchAnswer>('/api/receipts/match', {})
  return out.ok ? out.body : null
}

/** `card`: by the page itself; else the owner's „Zeile wählen“. */
export async function attach(path: string, lineId: string, card: boolean): Promise<DropResponse | Failed> {
  const out = await call<DropResponse>('/api/bank-lines/drop', { path, line_id: lineId, ...(card ? { card } : {}) })
  return out.ok ? out.body : out.failed
}

// ─── Paid in cash ───────────────────────────────────────────────────────────────

/** `look`: whether Bookamat has it; `photo`: into the booking; `forget`: once it is deleted in Bookamat. */
export async function cashRequest(body: { do: 'look' | 'photo' | 'forget'; path: string } | ({ do: 'book' } & CashRequest)): Promise<CashAnswer | Failed> {
  const out = await call<CashAnswer>('/api/receipts/cash', body)
  return out.ok ? out.body : out.failed
}
/** „bar buchen“ (cash.ts): goes on while another page of Mado is shown. */
export const till = createCash({
  save: (path, tap) => photos.save(path, tap.entry, { base: tap.base, sha256: tap.sha256 }),
  ask: req => cashRequest({ do: 'book', ...req }), changed, wait: pause, now: Date.now,
})
export const stillUp = watchToasts(Date.now)

const accounts = new Map<number, AccountChoice[]>()
export async function loadAccounts(year: number): Promise<AccountsRead> {
  const kept = accounts.get(year)
  if (kept) return kept
  const out = await call<BookamatAccounts>(`/api/expenses/accounts?year=${year}&list=cost`)
  if (!out.ok) return out.code === 'year_missing' ? out.code : null
  const list = accountChoices(out.body)
  accounts.set(year, list)
  return list
}
