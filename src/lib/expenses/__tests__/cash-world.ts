// A made-up world for booking a cash receipt: its tables (cash-db.ts), a bucket in memory, and a Bookamat
// that keeps what is posted. `die(n)`: the n-th step from now on, and everything after it, fails without
// anything written — Mado ending in between; the steps are the database's, the bucket's and Bookamat's.
import { createHash } from 'node:crypto'
import type { ReceiptEntry, PhotoRead } from '@/types'
import type { LineSettings } from '../book'
import type { InboxStorage } from '../inbox-files'
import type { LoadReceipt } from '../post-booking'
import { bookCash, actOnCash, type CashDeps } from '../cash-book'
import { inboxForPage } from '../receipt-inbox'
import type { CashRequest } from '../cash-receipt'
import type { InboxPhoto } from '../receipt-data'
import { AsyncLocalStorage } from 'node:async_hooks'
import { memory } from './cash-db'

export const OWN = 'AT611904300234573201'
// The tests' day. The routes read the clock themselves (a receipt of last year is asked about): it starts
// here in every test that uses this world, and runs on
export const TODAY = Date.parse('2026-12-26T12:00:00Z')
const Clock = Date, ahead = TODAY - Date.now()
globalThis.Date = class extends Clock {
  constructor(...at: unknown[]) { super(...((at.length ? at : [Clock.now() + ahead]) as [number])) }
  static now() { return Clock.now() + ahead }
} as DateConstructor
export const SETTINGS = {
  id: '00000000-0000-4000-8000-000000000001', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at',
  bookamat_bank_account_id: 41, bookamat_cash_account_id: 44, bookamat_accounts_year: 2026, bookamat_auto_sync: false,
  owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: [], expenses_from: '2025-01-01', vendor_hints: [],
} as unknown as LineSettings
const VST = { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '13.00', '10.00'] }, KEINE = { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] }
const cost = (id: number, name: string) => ({ id, name, group: '2', purchasetaxaccounts: [VST, KEINE] })
const lists = (y: number): Record<string, unknown[]> => {
  const n = (y - 2026) * 100
  const up = (a: { id: number }) => ({ ...a, id: a.id + n })
  const v = up(VST), k = up(KEINE)
  return {
    'preferences/costaccounts/?group=2': [cost(11, 'Besprechungskosten'), cost(14, 'Büromaterial'), cost(15, 'Geringwertige WG (Betriebsausgabe)')].map(c => ({ ...up(c), purchasetaxaccounts: [v, k] })),
    'preferences/costaccounts/?group=1': [], 'preferences/purchasetaxaccounts/': [v, k],
    'preferences/bankaccounts/': [{ id: 41 + n, name: 'Geschäftskonto - Easybank', iban: OWN }, { id: 44 + n, name: 'Barzahlung' }],
  }
}
type Booking = { id: number; title: string; date: string; amounts: { group: string; amount: string; tax_percent: string; bankaccount: { id: number; name: string } }[]; files: number; status?: string }

/** The request a step belongs to. */
export const who = new AsyncLocalStorage<string>()

export function world(o: { years?: number[]; settings?: Partial<LineSettings>; noTable?: string } = {}) {
  const mem = memory({ noCash: o.noTable })
  mem.t.settings.push({ ...SETTINGS, ...o.settings } as never)
  const files = new Map<string, { bytes: Uint8Array; added: string }>()
  const bookings: Booking[] = []
  const log: string[] = []
  const settings = { ...SETTINGS, ...o.settings } as LineSettings
  let left = Infinity, steps = 0
  // A schedule: each step of each request waits to be let through, and a request can end at any of them
  const gate: { turn: ((what: string, who: string) => Promise<void>) | null } = { turn: null }
  const dead = () => left <= 0
  // `after`: what a step does is done, and then Mado ends
  const step = async (what: string) => {
    if (gate.turn) await gate.turn(what, who.getStore() ?? '')
    steps++; log.push(what)
    if (--left < 0) throw new Error('Mado ended')
  }
  const db = mem.client(op => step(`db ${op.table} ${op.action}${op.action === 'update' ? ` ${Object.keys(op.values as object)}` : ''}`))
  const inbox: InboxStorage = {
    loadText: async path => { await step(`load ${path.slice(-9)}`); const f = files.get(path); return f ? new TextDecoder().decode(f.bytes) : null },
    saveJson: async (path, v) => { await step(`save ${path.slice(-9)}`); files.set(path, { bytes: Buffer.from(JSON.stringify(v)), added: new Date().toISOString() }) },
    saveFile: async (path, bytes) => { await step(`save ${path.slice(0, 5)}`); files.set(path, { bytes, added: new Date().toISOString() }) },
    remove: async (paths, { strict } = {}) => { try { await step(`remove ${paths.map(p => p.slice(0, 5))}`); for (const p of paths) files.delete(p) } catch (e) { if (strict) throw e } },
    stat: async path => { await step('stat'); return files.has(path) ? { added: files.get(path)!.added } : null },
    list: async () => { await step('list'); return [...files].filter(([p]) => p.startsWith('inbox/') && !p.endsWith('.json')).map(([path, f]) => ({ path, added: f.added })) },
  }
  const deps = { inbox, load: async (path: string) => { await step(`load ${path.slice(0, 5)}`); return files.get(path)?.bytes ?? null } } as CashDeps
  const loadReceipt: LoadReceipt = async line => { await step('load Beleg'); const f = files.get(line.receipt_path!); return f ? { ok: true, bytes: f.bytes, name: null } : { ok: false, reason: 'missing', detail: '' } }
  // How the next posts end: 'ok', 'lost' (booked, no answer), 'never' (not booked, no answer), 'no_file' (the attachment refused)
  const posts: ('ok' | 'lost' | 'never' | 'no_file' | { status: number; body: object })[] = []
  let noFile = false
  let next = 9000
  const bankName = (y: number, id: number) => (lists(y)['preferences/bankaccounts/'] as { id: number; name: string }[]).find(b => b.id === id)!
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET'
    const m = /\/api\/v1\/at\/(\d{4})\/(.*)$/.exec(url)!
    const year = Number(m[1]), path = m[2]
    await step(`http ${method} ${year} ${path.split('?')[0]}`)
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
    if (!(o.years ?? [2025, 2026, 2027]).includes(year)) return json({ detail: 'Nicht gefunden.' }, 404)
    for (const [p, list] of Object.entries(lists(year))) if (path.startsWith(p)) return json({ results: list, next: null })
    const q = new URL(url).searchParams
    const live = bookings.filter(b => Number(b.date.slice(0, 4)) === year && b.status !== '3')
    if (method === 'GET' && path.startsWith('bookings/?date_from=')) return json({ results: live.filter(b => b.date >= q.get('date_from')! && b.date <= q.get('date_until')!), next: null })
    if (method === 'GET' && path.startsWith('bookings/?title=')) return json({ results: live.filter(b => b.title === q.get('title') && b.date === q.get('date')), next: null })
    const one = /^bookings\/(\d+)\//.exec(path)
    if (method === 'GET' && one) { const b = live.find(x => x.id === Number(one[1])); return b ? json(b) : json({ detail: 'Nicht gefunden.' }, 404) }
    const body = JSON.parse(String(init?.body))
    if (path === 'bookings/attachments/') { if (noFile) { noFile = false; return json({ detail: 'Datei abgelehnt' }, 400) } bookings.find(b => b.id === body.booking)!.files++; return json({ id: 1 }, 201) }
    const how = posts.shift() ?? 'ok'
    if (how === 'never') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    if (typeof how === 'object') return json(how.body, how.status)
    const b: Booking = { id: ++next, title: body.title, date: body.date, files: 0, amounts: body.amounts.map((a: { bankaccount: number; amount: string; tax_percent: string }) => ({ group: '2', amount: a.amount, tax_percent: a.tax_percent, bankaccount: bankName(year, a.bankaccount) })) }
    bookings.push(b)
    if (how === 'lost') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    noFile = how === 'no_file'
    return json({ id: b.id }, 201)
  }) as typeof fetch

  let n = 0
  const w = {
    db, mem, gate, files, bookings, log, posts, deps, settings, loadReceipt, step,
    rpc: async (name: string, args: Record<string, unknown>) => { await step(`rpc ${name}`); return { data: mem.setLineReceipt(args), error: null } },
    steps: () => steps,
    die: (after: number) => { left = after }, live: () => { left = Infinity }, dead,
    photo(e: Partial<ReceiptEntry> = {}, p: Partial<PhotoRead> = {}, bytes?: string) {
      const file = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(bytes ?? `made-up photo ${++n}`)])
      const sha256 = createHash('sha256').update(file).digest('hex')
      const path = `inbox/${String(++n).padStart(16, '0')}-foto-karte.jpg`
      const entry: ReceiptEntry = {
        at: '2026-12-26T10:00:00.000Z', confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-12-20', currency: 'EUR', bill: 40, tip: 4, paid: 44,
        rates: [{ percent: 10, gross: 27.5, label: 'Speisen' }, { percent: 20, gross: 12.5, label: 'Getränke' }], with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false, cash: true, ...e,
      }
      const photo: PhotoRead = { merchant: entry.merchant, country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: null, paid_total: null, cash_given: null, change: null, payment_words: 'Bar', card_slip_only: false,
        vat_lines: [{ label: 'Speisen', vat_percent: 10, amount_gross: 27.5 }, { label: 'Getränke', vat_percent: 20, amount_gross: 12.5 }], vat_unread: false, ...p } as PhotoRead
      const added = '2026-12-26T10:00:00Z'
      files.set(path, { bytes: file, added })
      files.set(`${path}.read.json`, { bytes: Buffer.from(JSON.stringify({ v: 1, sha256, name: 'Foto', at: added, pages: null, text: null, read: { amount: 40, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: entry.date, vatin: null, document_type: 'receipt' }, unread: null, photo })), added })
      files.set(`${path}.data.json`, { bytes: Buffer.from(JSON.stringify({ v: 1, sha256, not_lines: [], entry })), added })
      return { path, sha256, at: entry.at }
    },
    debit(id: number, amount: number, day: string, text: string, o2: { status?: string } = {}) {
      const uuid = `00000000-0000-4000-9000-${String(id).padStart(12, '0')}`
      const de = `${day.slice(8)}.${day.slice(5, 7)}.${day.slice(0, 4)}`
      mem.t.bank_lines.push({ id: uuid, line_key: `k${id}`, cells: [OWN, text, de, de, amount.toFixed(2).replace('.', ','), 'EUR'], statement_iban: OWN, booked_on: day, value_on: day, amount, currency: 'EUR', counterparty: '', bank_text: text, status: o2.status ?? 'open', review: null, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null, ai_answer: null, ai_claim: null, bookamat_claim: null, bookamat_pending: null, updated_at: new Date().toISOString() })
      return uuid
    },
    // As the phone: the questions answered yes one after the other
    book: (p: { path: string; at: string }, req: Partial<CashRequest> = {}, now = TODAY) => bookCash(db.client, settings, { path: p.path, at: p.at, anyway: [], ...req }, deps, { now: () => now }),
    act: (what: 'look' | 'photo' | 'forget', path: string) => actOnCash(db.client, settings, what, path, deps, loadReceipt),
    list: async (now = Date.now()): Promise<InboxPhoto[]> => (await inboxForPage(db.client, deps as never, { switchFrom: '2025-01-01', reader: true, creds: { username: 'x', apiKey: 'y', country: 'at' }, now: () => now })).items,
    // Ten minutes later: claims, the journal's two minutes and the row's three are over
    age: (ms = 600_000) => mem.age(ms),
    rows: () => mem.t.cash_receipts.map(c => ({ id: String(c.id), status: String(c.status), pending: !!c.bookamat_pending, booking: (mem.t.bookamat_bookings.find(x => x.cash_receipt_id === c.id)?.booking_id ?? null) as string | null })),
    where: (sha256: string) => [...files].filter(([p, f]) => !p.endsWith('.json') && createHash('sha256').update(f.bytes).digest('hex') === sha256).map(([p]) => p.slice(0, 5)),
  }
  return w
}
