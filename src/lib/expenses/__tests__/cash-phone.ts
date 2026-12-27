// Both halves together: the phone's real form, outbox, tap and list against the server's real routes, with the
// tables (cash-db.ts) and the bucket in memory and a made-up Bookamat. Only a day other than today goes past
// the routes, which have no other clock.
import assert from 'node:assert/strict'
import { cashView, createCash, isAnswer, type CashEnd } from '@/components/receipts/cash'
import { pageItems } from '@/components/receipts/page-items'
import { createSaves, type Saved, type SaveRequest } from '@/components/receipts/saves'
import { bookamatErrorMessage } from '@/lib/bookamat-client'
import { makeT } from '@/lib/i18n'
import { NextRequest } from 'next/server'
import { POST as cashRoute } from '@/app/api/receipts/cash/route'
import { POST as dataRoute } from '@/app/api/receipts/data/route'
import { POST as dropRoute } from '@/app/api/bank-lines/drop/route'
import { GET as listRoute } from '@/app/api/receipts/route'
import { GET as photoRoute } from '@/app/api/receipts/photo/route'
import { expenseError } from '../api'
import { bookCash } from '../cash-book'
import type { CashAnswer, CashRequest } from '../cash-receipt'
import type { InboxPhoto } from '../receipt-data'
import { edit, formView, payBy, startForm, toEntry, type FormState } from '../receipt-form'
import { itemForPage } from '../receipt-inbox'
import { groupReceipts } from '../receipt-list'
import type { Failed } from '../receipt-queue'
import { TODAY, who, world as emptyWorld } from './cash-world'
import { seat } from './cash-client'

export type World = ReturnType<typeof emptyWorld>
/** … with its settings where the routes read them. */
export function world(o: Parameters<typeof emptyWorld>[0] = {}): World {
  const w = emptyWorld(o)
  seat.w = w as never; seat.signedIn = true
  return w
}
/** The reader is there and never asked: every photo here has been read, and the world lets no request out. */
export function production() {
  Object.assign(process.env, { VERCEL_ENV: 'production', ANTHROPIC_API_KEY: 'not-a-key' })
  console.error = () => {}
}
// What the owner reads after „Nicht gebucht: “, as useReceipts.tsx words it
export const reads = (end: CashEnd) => (end.status === 'not' ? bookamatErrorMessage(makeT('de'), end, end.error) : `(${end.status})`)
export const tick = () => new Promise(r => setTimeout(r, 5))
export const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export type Net = 'ok' | 'down' | 'no_answer'
let calls = 0
/** The requests Mado ended in (the walk's): the phone hears nothing of them. */
export const ended = new Set<string>()
export function phone(w: World, o: { now?: number; name?: string; about?: () => string } = {}) {
  const now = () => o.now ?? TODAY
  const net: { all: Net; book: Net } = { all: 'ok', book: 'ok' }
  const asked: string[] = []
  const post = (route: (req: NextRequest) => Promise<Response>) => (body: unknown) => () => route(new NextRequest('http://mado.test/api', { method: 'POST', body: JSON.stringify(body) }))
  // requests.ts call()
  async function call<T>(what: string, how: Net, go: () => Promise<Response>): Promise<{ ok: true; body: T } | { ok: false; code: string; current: unknown; failed: Failed }> {
    const offline = { ok: false, code: '', current: undefined, failed: 'offline' } as const
    if (how === 'down') return offline
    asked.push(what)
    const id = `${o.name ?? 'phone'}:${what}:${++calls}${o.about ? `|${o.about()}` : ''}`
    const res = await who.run(id, go).catch(err => { if (ended.has(id)) return null; throw err })
    if (!res || how === 'no_answer' || ended.has(id)) return offline
    const said = await res.json() as T & { code?: string; current?: unknown; error?: string }
    return res.ok ? { ok: true, body: said } : { ok: false, code: said.code ?? '', current: said.current, failed: res.status === 401 ? 'auth' : { error: said.error ?? '' } }
  }
  const LOST = { receipt_gone: 'gone', line_booked: 'booked', line_busy: 'busy', line_skipped: 'skipped' } as const
  const saves = createSaves({
    prepare: async () => new Blob([]), hash: async () => '', upload: async () => 'ok', uploaded: () => {}, changed: () => {},
    discard: async path => { const out = await call('discard', net.all, post(dropRoute)({ path, discard: true })); return out.ok ? 'ok' : out.failed },
    send: async (req: SaveRequest): Promise<Saved> => {
      const out = await call<{ at: string; path?: string; line_id?: string }>('data', net.all, post(dataRoute)(req))
      if (out.ok) return { at: out.body.at, ...(out.body.path ? { path: out.body.path } : {}), ...(out.body.line_id ? { lineId: out.body.line_id } : {}) }
      if (out.code === 'entry_changed') return { current: (out.current ?? null) as never }
      return Object.hasOwn(LOST, out.code) ? LOST[out.code as keyof typeof LOST] : out.failed
    },
  })
  // Another day than today: past the route
  const onThatDay = (r: CashRequest) => () => bookCash(w.db.client, w.settings, wire(r), w.deps, { now }).then(async end => Response.json({ ...end, item: await itemForPage(w.db.client, r.path, w.deps as never, Date.now()) }), err => expenseError(err) as Response)
  const till = createCash({
    save: (path, tap) => saves.save(path, tap.entry, { base: tap.base, sha256: tap.sha256 }), changed: () => {},
    ask: async (req: CashRequest) => {
      const out = await call<CashAnswer>('book', net.book === 'ok' ? net.all : net.book, o.now ? onThatDay(req) : post(cashRoute)({ do: 'book', ...req }))
      return out.ok ? out.body : out.failed
    },
    wait: () => new Promise(() => {}), now: Date.now,
  })
  let server: InboxPhoto[] = []
  return {
    saves, till, net, asked,
    async list() {
      const expected = saves.expected()
      const out = await call<{ items: InboxPhoto[] }>('list', net.all, listRoute)
      if (out.ok) { server = out.body.items; saves.listed(expected, server.map(i => i.path)) }
      return server
    },
    item: (path: string) => pageItems(server, saves.view(), () => null, saves.dropped).list.find(i => i.path === path)?.item ?? null,
    /** Where /api/receipts/photo sends the picture's request. */
    photo: async (path: string) => { const res = await photoRoute(new NextRequest(`http://mado.test/api/receipts/photo?path=${encodeURIComponent(path)}`)); return res.status === 303 ? res.headers.get('location') : res.status },
    /** The page's sections: which this receipt is in, and what its row says. */
    row(path: string) {
      const g = groupReceipts(pageItems(server, saves.view(), () => null, saves.dropped).list, null, null, true)
      for (const s of ['check', 'waiting', 'booked'] as const) { const r = g[s].find(x => x.path === path); if (r) return `${s} ${r.cash}` }
      return 'not listed'
    },
    /** What stands in the form's place. */
    view(path: string, end?: CashEnd) { return cashView(till.running(path), this.item(path), end?.status === 'ask' ? { ask: end.ask } : end?.status === 'lost' ? { lost: true } : null, null)?.is ?? 'form' },
    form(path: string, fill: (s: FormState) => FormState = s => s) { const s = fill(payBy(startForm(this.item(path), now()), true)); return s },
    // Grey while it may not book: so no tap either
    async tap(path: string, s: FormState, more: { is?: string } = {}) {
      const v = formView(s, this.item(path), false, now() + 5000)
      assert.deepEqual([v.canConfirm, v.problems], [true, []])
      const end = await till.book(path, { entry: toEntry(s, true), base: s.baseAt, sha256: this.item(path)?.sha256, ...more })
      if (end.status !== 'unsaved' && end.status !== 'lost' && end.item) server = [end.item, ...server.filter(i => i.path !== end.item!.path)]
      return end
    },
    settle: async (what: 'look' | 'photo' | 'forget', path: string) => {
      const out = await call<CashAnswer>(what, net.all, post(cashRoute)({ do: what, path }))
      const end = out.ok ? out.body : out.failed
      if (isAnswer(end) && end.item) server = [end.item, ...server.filter(i => i.path !== end.item!.path)]
      return end
    },
  }
}
// A photo Mado has read and the owner has entered nothing for
export function fresh(w: World, e: Parameters<World['photo']>[0] = {}, p: Parameters<World['photo']>[1] = {}, bytes?: string) {
  const { path, sha256 } = w.photo(e, p, bytes)
  w.files.delete(`${path}.data.json`)
  return { path, sha256 }
}
export const anna = (s: FormState) => edit(s, 'with', 'Anna Muster')
export const DEBIT = 'Bezahlung Karte                              MC/000004500|POS 1234 K002 20.12. 12:58|MUSTERWIRT\\\\WIEN\\1010'
export const SHOP = { is_restaurant: false, merchant: 'Musterpapier', payment_words: null, bill: 18.9, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 18.9 }] }
export const inShop = { merchant: 'Musterpapier', bill: 18.9, rates: [{ percent: 20, gross: 18.9, label: '' }] }
export const office = (s: FormState) => edit(s, 'account', 'Büromaterial')
export const entryOf = (w: World, path: string) => { const f = w.files.get(`${path}.data.json`); return f ? JSON.parse(new TextDecoder().decode(f.bytes)).entry : null }
export const sums = (w: World) => w.bookings.filter(b => b.status !== '3').map(b => Math.round(b.amounts.reduce((s, a) => s + Number(a.amount), 0) * 100) / 100)
