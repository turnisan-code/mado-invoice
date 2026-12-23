// One bucket and one database for „Belege“ (receipt-entry.test.ts, receipt-inbox.test.ts): the
// inbox with a card receipt from the phone and what lies beside it, two card debits, and
// set_line_receipt as its SQL says. `before(step)` runs ahead of every storage or database step, so
// a test can let another device come in between. Made-up receipts and IBANs.
import { createHash } from 'node:crypto'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import type { BankLineHandRead, BankLineReceiptSearch, PhotoRead, ReceiptData, ReceiptEntry } from '@/types'
import { inboxPath, type DropResponse } from '../drop-match'
import type { StoredLine } from '../lines'
import { dropReceipt, type DropDeps, type DropRequest } from '../receipt-drop'
import type { ReceiptRead } from '../receipt-match'
import { ReceiptError } from '../receipts'
import { removeLineReceipt } from '../receipt-back'
import { dropPathOk } from '../drop-match'

export const L1 = '11111111-1111-4111-8111-111111111111'
export const L2 = '22222222-2222-4222-8222-222222222222'
export const NOW = Date.parse('2026-11-23T08:00:00Z')
export const FROM = '2026-06-01'
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
export const shaOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
export const SHA = shaOf(JPEG)
export const pathOf = (n: string) => inboxPath('foto-karte.jpg', n.padEnd(16, '0'))
export const P = pathOf('a')

const IBAN = 'AT611904300234573201'
export const debit = (id: string, amount: number, stamp: string, o: Partial<StoredLine> = {}, payee = 'MUSTERWIRT\\\\WIEN\\1020'): StoredLine => ({
  id, line_key: `key-${id.slice(0, 4)}`, cells: [IBAN, `Bezahlung Karte MC/000000700|POS 2900 D002 ${stamp}|${payee}`, '21.11.2026', '21.11.2026', `-${amount.toFixed(2).replace('.', ',')}`, 'EUR'],
  booked_on: '2026-11-21', amount: -amount, currency: 'EUR', statement_iban: IBAN, status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null,
  receipt_gmail: null, ai_answer: null, ai_claim: null, bookamat_claim: null, bookamat_pending: null, ...o,
})
export const READ = {
  amount: 44, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-11-19', vatin: null, document_type: 'receipt',
} as ReceiptRead
export const PHOTO: PhotoRead = {
  merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: 4, paid_total: 44, cash_given: null, change: null, payment_words: 'Visa',
  card_slip_only: false, vat_lines: [], vat_unread: false,
}
export const BODY: Omit<ReceiptEntry, 'at'> = {
  confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-11-19', currency: 'EUR', bill: 40, tip: 4, paid: 44, rates: null,
  with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false,
}
export const AT = '2026-11-19T14:00:00.000Z'
export const entry = (o: Partial<ReceiptEntry> = {}): ReceiptEntry => ({ ...BODY, at: AT, ...o })
export const dataOf = (o: Partial<ReceiptData> = {}): ReceiptData => ({ v: 1, sha256: SHA, not_lines: [], ...o })
const READ_AT = '2026-11-19T13:31:00.000Z'
export const sidecar = (o: Record<string, unknown> = {}) => ({ v: 1, sha256: SHA, name: 'foto-karte.jpg', at: READ_AT, pages: null, text: 'Musterwirt', read: READ, unread: null, photo: PHOTO, ...o })

type StepArgs = {
  p_line: string; p_expected_path: string | null; p_expected_search_at: string | null; p_expected_gmail: boolean
  p_keys: string[] | null; p_label: string; p_path: string | null; p_name: string | null; p_search: BankLineReceiptSearch | null; p_gmail: unknown
}
const value = (op: Op, name: string, column: string) => op.filters.find(f => f[0] === name && f[1] === column)?.[2]
const bytes = (v: unknown) => new Uint8Array(Buffer.from(JSON.stringify(v)))

export function world(lines: StoredLine[] = [debit(L1, 44, '19.11. 20:15'), debit(L2, 12, '19.11. 09:10')]) {
  const w = {
    lines, files: new Map<string, Uint8Array>(), claims: [] as { key: string; bank_line_id: string; label: string }[],
    rules: [] as unknown[], earlier: [] as (ReceiptEntry | null)[], added: new Map<string, string>(), clock: NOW,
    before: null as null | ((step: string) => void | Promise<void>),
  }
  // Every step by name, and what was written
  const steps: string[] = []
  const writes: string[] = []
  const step = async (name: string) => {
    steps.push(name)
    await w.before?.(name)
  }
  // The stand-in waits for an answer's promise as it would for the answer
  const db = fakeSupabase((async (op: Op) => {
    await step(`${op.table} ${op.action}`)
    if (op.action !== 'select') { writes.push(`${op.table} ${op.action}`); return { data: null } }
    if (op.table === 'bank_lines') {
      if (hasFilter(op, 'in', 'id')) return { data: w.lines.filter(l => (value(op, 'in', 'id') as string[]).includes(l.id)) }
      if (hasFilter(op, 'eq', 'id')) return { data: structuredClone(w.lines.find(l => l.id === value(op, 'eq', 'id')) ?? null) }
      if (op.columns?.startsWith('entry:')) return { data: w.earlier.map(e => ({ entry: e })) }
      if (op.columns === 'booked_on') return { data: w.lines.map(l => ({ booked_on: l.booked_on })).sort((a, b) => (a.booked_on < b.booked_on ? 1 : -1)).slice(0, 1) }
      const from = value(op, 'gte', 'booked_on') as string | undefined
      return { data: structuredClone(w.lines.filter(l => l.amount < 0 && (!from || l.booked_on >= from))) }
    }
    if (op.table === 'receipt_claims') return { data: w.claims.filter(c => (value(op, 'in', 'key') as string[]).includes(c.key)) }
    if (op.table === 'booking_rules') return { data: w.rules }
    return { data: [] }
  }) as unknown as Parameters<typeof fakeSupabase>[0])
  ;(db.client as unknown as { rpc: (name: string, args: StepArgs) => Promise<unknown> }).rpc = async (_name, a) => {
    await step('set_line_receipt')
    const i = w.lines.findIndex(l => l.id === a.p_line)
    const l = w.lines[i]
    const fresh = !!l.bookamat_claim && Date.parse(l.bookamat_claim) > w.clock - 3 * 60_000
    const same = l.receipt_path === a.p_expected_path && (l.receipt_search?.at ?? null) === a.p_expected_search_at && !!l.receipt_gmail === a.p_expected_gmail
    if (l.status !== 'open' || l.bookamat_pending || fresh || !same) return { data: { status: 'changed' }, error: null }
    if (a.p_keys) {
      const other = w.claims.find(c => a.p_keys!.includes(c.key) && c.bank_line_id !== l.id)
      if (other) return { data: { status: 'held', label: other.label }, error: null }
      w.claims = [...w.claims.filter(c => c.bank_line_id !== l.id), ...a.p_keys.map(key => ({ key, bank_line_id: l.id, label: a.p_label }))]
    }
    writes.push('set_line_receipt')
    w.lines[i] = { ...l, receipt_path: a.p_path, receipt_name: a.p_name, receipt_search: structuredClone(a.p_search), receipt_gmail: null }
    return { data: { status: 'ok' }, error: null }
  }
  const put = async (path: string, b: Uint8Array) => { await step(`save ${path}`); writes.push(path); w.files.set(path, new Uint8Array(b)) }
  const remove = async (paths: string[]) => { await step(`remove ${paths.join(' ')}`); for (const p of paths) if (w.files.delete(p)) writes.push(`-${p}`) }
  let read = async (): Promise<unknown> => { throw new Error('no photo is read here') }
  const deps: DropDeps = {
    load: async path => { await step(`load ${path}`); return w.files.get(path) ?? null },
    pdfText: async () => ({ text: '', pages: 1 }),
    readPdf: async () => { throw new Error('no PDF is read here') },
    readPhoto: (async () => { steps.push('claude'); return read() }) as DropDeps['readPhoto'],
    inbox: {
      loadText: async (path, opts) => {
        try {
          await step(`load ${path}`)
        } catch (err) {
          if (opts?.strict) throw new ReceiptError('receipt_load_failed', String(err), 503)
          return null
        }
        const b = w.files.get(path)
        return b ? Buffer.from(b).toString() : null
      },
      saveJson: async (path, v) => put(path, bytes(v)),
      saveFile: put,
      remove,
      stat: async path => { await step(`stat ${path}`); return w.files.has(path) ? { added: w.added.get(path) ?? null } : null },
      list: async () => { await step('list'); return [...w.files.keys()].filter(dropPathOk).map(path => ({ path, added: w.added.get(path) ?? null })) },
    },
    storage: { upload: put, remove },
  }
  const now = () => w.clock
  const json = <T = ReceiptData>(path: string): T | null => (w.files.has(path) ? JSON.parse(Buffer.from(w.files.get(path)!).toString()) as T : null)
  const line = (id: string) => w.lines.find(l => l.id === id)!
  return {
    w, db: db.client, deps, steps, writes, now, json, line,
    reads: (fn: () => Promise<unknown>) => { read = fn },
    // A photo in the inbox: read, and with an entry
    photo: (path = P, o: { data?: ReceiptData | null; read?: Record<string, unknown> | null; bytes?: Uint8Array } = {}) => {
      w.files.set(path, o.bytes ?? JPEG)
      if (o.read !== null) w.files.set(`${path}.read.json`, bytes(o.read ?? sidecar()))
      if (o.data) w.files.set(`${path}.data.json`, bytes(o.data))
    },
    // … or on a line already
    onLine: (id: string, data: ReceiptData | null, o: Partial<StoredLine> = {}) => {
      const path = `${id}/drop-aaaa1111-foto-karte.jpg`
      const hand: BankLineHandRead = { path, via: 'drop', at: '2026-11-22T08:00:00.000Z', sha256: SHA, pages: null, text: 'Musterwirt', read: READ, unread: null, photo: PHOTO, ...(data ? { data } : {}) }
      w.files.set(path, JPEG)
      w.lines = w.lines.map(l => (l.id === id ? {
        ...l, receipt_path: path, receipt_name: 'foto-karte.jpg', ...o,
        receipt_search: { at: hand.at, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand } as unknown as BankLineReceiptSearch,
      } : l))
      w.claims.push({ key: `sha:${SHA}`, bank_line_id: id, label: `Zeile ${id.slice(0, 4)}` })
      return path
    },
    entryOn: (id: string) => line(id).receipt_search?.hand?.data?.entry ?? null,
    inbox: () => [...w.files.keys()].filter(p => p.startsWith('inbox/')).sort(),
    drop: (req: Partial<DropRequest> = {}): Promise<DropResponse> => dropReceipt(db.client, { path: P, ...req }, deps, { expensesFrom: FROM, now }),
    back: (id: string) => removeLineReceipt(db.client, id, line(id).receipt_path!, deps, { now }),
  }
}
