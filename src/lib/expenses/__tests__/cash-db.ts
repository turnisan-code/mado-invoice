// The tables a booking touches, in memory, behind the query builder's stand-in (lib/__tests__/fake-supabase.ts):
// each statement is one step, and the rules of the SQL file that decide something here are kept: unique keys,
// the photo's claim, the guards of a line and of a cash receipt. Checked against the real Postgres by running
// the same cases on both.
import { randomUUID } from 'node:crypto'
import { fakeSupabase, type Answer, type Op } from '@/lib/__tests__/fake-supabase'

type Row = Record<string, unknown>
class Refused extends Error { constructor(readonly code: string, message: string) { super(message) } }
const CLAIM_MS = 3 * 60_000
const copy = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)) as T)
const isTime = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)
const cmp = (a: unknown, b: unknown): number => {
  if (isTime(a) && isTime(b)) return Date.parse(a) - Date.parse(b)
  if (typeof a === 'number' || typeof b === 'number') return Number(a) - Number(b)
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}
const same = (a: unknown, b: unknown) => a != null && b != null && cmp(a, b) === 0
// „data->entry->>at“
const at = (row: Row, path: string): unknown => path.split(/->>?/).reduce<unknown>((v, k) => (v == null ? null : (v as Row)[k]), row) ?? null

// `noCash`: the table is not there; what PostgREST answers then
export function memory(o: { noCash?: string; clock?: () => number } = {}) {
  const now = o.clock ?? Date.now
  const t: Record<string, Row[]> = { cash_receipts: [], bookamat_bookings: [], receipt_claims: [], bank_lines: [], settings: [], payments: [], booking_rules: [], documents: [] }
  const booking = (col: string, id: unknown) => t.bookamat_bookings.find(b => b[col] === id)

  function matches(row: Row, op: Op): boolean {
    return op.filters.every(([f, c, v, w]) => {
      const x = typeof c === 'string' ? at(row, c) : null
      switch (f) {
        case 'eq': return same(x, v)
        case 'neq': return x != null && !same(x, v)
        case 'is': return v === null ? x == null : x === v
        case 'not': return w === null ? x != null : x !== w
        case 'in': return (v as unknown[]).some(y => same(x, y))
        case 'gte': return x != null && cmp(x, v) >= 0
        case 'lte': return x != null && cmp(x, v) <= 0
        case 'gt': return x != null && cmp(x, v) > 0
        case 'lt': return x != null && cmp(x, v) < 0
        case 'or': return String(c).split(',').some(part => {
          const m = /^(\w+)\.(is|lt|gt|eq)\."?([^"]*)"?$/.exec(part)
          if (!m) throw new Error(`or: ${part}`)
          const y = row[m[1]]
          return m[2] === 'is' ? y == null : y != null && (m[2] === 'eq' ? same(y, m[3]) : m[2] === 'lt' ? cmp(y, m[3]) < 0 : cmp(y, m[3]) > 0)
        })
        case 'order': case 'limit': case 'range': return true
        default: throw new Error(`filter ${f}`)
      }
    })
  }
  function project(row: Row, list: string | undefined): Row {
    if (!list || list === '*') return copy(row)
    return Object.fromEntries((list.match(/(?:[^,(]|\([^)]*\))+/g) ?? []).map(c => c.trim()).filter(Boolean).map(c => {
      const embed = /^(\w+)\(([^)]*)\)$/.exec(c)
      if (embed) return [embed[1], t[embed[1]].filter(b => b.cash_receipt_id === row.id).map(b => project(b, embed[2]))]
      const as = /^(\w+):(.+)$/.exec(c)
      if (as) return [as[1], copy(at(row, as[2]))]
      // Its many columns are not all set here
      if (!(c in row) && !('ui_language' in row)) throw new Refused('42703', `column ${c} does not exist`)
      return [c, copy(row[c]) ?? null]
    }))
  }

  // ─── The rules ───
  function unique(table: string, row: Row, keys: string[][]) {
    for (const k of keys) if (k.every(c => row[c] != null) && t[table].some(r => r !== row && k.every(c => same(r[c], row[c])))) throw new Refused('23505', `duplicate key (${k})`)
  }
  function insert(table: string, v: Row): Row {
    if (table === 'cash_receipts') {
      const row: Row = { id: randomUUID(), read: null, status: 'open', bookamat_claim: null, bookamat_pending: null, created_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString(), ...copy(v) }
      if (!/^[0-9a-f]{64}$/.test(String(row.sha256)) || !(Number(row.total) > 0) || !row.path || !row.paid_on || !row.data) throw new Refused('23514', 'cash_receipts check')
      unique(table, row, [['sha256'], ['id']])
      if (t.receipt_claims.some(c => c.key === `sha:${row.sha256}`)) throw new Refused('23505', 'receipt_claims_pkey')
      t.cash_receipts.push(row)
      t.receipt_claims.push({ key: `sha:${row.sha256}`, bank_line_id: null, cash_receipt_id: row.id, label: 'einem Barbeleg' })
      return row
    }
    if (table === 'bookamat_bookings') {
      const row: Row = { id: randomUUID(), document_id: null, payment_id: null, bank_line_id: null, cash_receipt_id: null, booked_on: null, pdf_attached_at: null, created_at: new Date(now()).toISOString(), ...copy(v) }
      if ([row.document_id, row.bank_line_id, row.cash_receipt_id].filter(x => x != null).length !== 1) throw new Refused('23514', 'bookamat_bookings_source_check')
      if (row.cash_receipt_id && !t.cash_receipts.some(c => c.id === row.cash_receipt_id)) throw new Refused('23503', 'bookamat_bookings_cash_receipt_id_fkey')
      unique(table, row, [['year', 'booking_id'], ['bank_line_id'], ['cash_receipt_id']])
      t.bookamat_bookings.push(row)
      return row
    }
    const row = copy(v)
    t[table].push(row)
    return row
  }
  function guard(table: string, was: Row, will: Row | null) {
    if (table === 'bank_lines') {
      let reshaped = false
      if (will) {
        reshaped = ['cells', 'amount', 'booked_on'].some(k => JSON.stringify(was[k]) !== JSON.stringify(will[k]))
        if (was.bookamat_pending && will.bookamat_pending && (reshaped || will.status !== was.status)) throw new Refused('MI051', 'not settled yet')
        if (!reshaped && !(was.status === 'booked' && will.status !== was.status)) return
      } else if (was.bookamat_pending) throw new Refused('MI051', 'not settled yet')
      if (booking('bank_line_id', was.id)) throw new Refused('MI050', 'is booked')
    }
    if (table === 'cash_receipts') {
      const booked = !!booking('cash_receipt_id', was.id)
      if (will) {
        if (['sha256', 'path', 'paid_on', 'total', 'read', 'data'].some(k => JSON.stringify(was[k]) !== JSON.stringify(will[k]))) throw new Refused('P0001', 'A cash receipt stays as it was confirmed.')
        if (will.status === was.status) return
        if (will.status === 'booked') {
          if (!booked) throw new Refused('P0001', 'marked booked only once its booking is recorded')
          if (!will.bookamat_pending) return
        }
      }
      if (was.bookamat_pending || (was.bookamat_claim && Date.parse(String(was.bookamat_claim)) > now() - CLAIM_MS)) throw new Refused('MI053', 'not settled yet')
      if (booked) throw new Refused('MI052', 'is booked')
    }
  }
  function run(op: Op): Row[] {
    if (o.noCash && op.table === 'cash_receipts') throw new Refused(o.noCash, "Could not find 'cash_receipts' in the schema cache")
    const rows = t[op.table]
    if (!rows) throw new Error(`no table ${op.table}`)
    if (op.action === 'insert') return (Array.isArray(op.values) ? op.values : [op.values]).map(v => project(insert(op.table, v as Row), op.returning))
    const hit = rows.filter(r => matches(r, op))
    if (op.action === 'select') {
      for (const [, by, how] of op.filters.filter(f => f[0] === 'order').reverse() as [string, string, { ascending?: boolean } | undefined][]) hit.sort((a, b) => cmp(a[by], b[by]) * (how?.ascending === false ? -1 : 1))
      const range = op.filters.find(f => f[0] === 'range'), limit = op.filters.find(f => f[0] === 'limit')
      return (range ? hit.slice(Number(range[1]), Number(range[2]) + 1) : limit ? hit.slice(0, Number(limit[1])) : hit).map(r => project(r, op.columns))
    }
    if (op.action === 'update') {
      const next = hit.map(r => ({ ...r, ...copy(op.values as Row) }))
      hit.forEach((r, i) => guard(op.table, r, next[i]))
      hit.forEach((r, i) => Object.assign(r, next[i], 'updated_at' in r ? { updated_at: new Date(now()).toISOString() } : {}))
      return hit.map(r => project(r, op.returning))
    }
    for (const r of hit) {
      guard(op.table, r, null)
      if (op.table === 'cash_receipts' && booking('cash_receipt_id', r.id)) throw new Refused('23503', 'still referenced')
    }
    const out = hit.map(r => project(r, op.returning))
    for (const r of hit) {
      rows.splice(rows.indexOf(r), 1)
      if (op.table === 'cash_receipts') t.receipt_claims = t.receipt_claims.filter(c => c.cash_receipt_id !== r.id)
    }
    return out
  }
  const said = (err: unknown): Answer => {
    if (err instanceof Refused) return { data: null, error: { code: err.code, message: err.message } }
    throw err
  }
  const answer = (op: Op): Answer => {
    try {
      const rows = run(op)
      return { data: op.single ? rows[0] ?? null : op.action === 'select' || op.returning ? rows : null, error: null }
    } catch (err) { return said(err) }
  }
  // set_line_receipt, as in schema.sql
  function setLineReceipt(a: Record<string, unknown>): Row {
    const l = t.bank_lines.find(x => x.id === a.p_line)
    if (!l) return { status: 'not_found' }
    if (l.status !== 'open' || l.bookamat_pending || (l.bookamat_claim && Date.parse(String(l.bookamat_claim)) > now() - CLAIM_MS)
      || (l.receipt_path ?? null) !== (a.p_expected_path ?? null) || (at(l, 'receipt_search->at') ?? null) !== (a.p_expected_search_at ?? null) || (l.receipt_gmail != null) !== a.p_expected_gmail) return { status: 'changed' }
    const keys = a.p_keys as string[] | null
    if (keys) {
      const other = t.receipt_claims.find(c => keys.includes(String(c.key)) && c.bank_line_id != null && c.bank_line_id !== a.p_line)
      if (other) return { status: 'held', label: other.label }
      const rest = t.receipt_claims.filter(c => c.bank_line_id !== a.p_line)
      if (rest.some(c => keys.includes(String(c.key)))) return { status: 'held', label: '' }
      t.receipt_claims = [...rest, ...new Set(keys)].map(k => (typeof k === 'string' ? { key: k, bank_line_id: a.p_line, cash_receipt_id: null, label: a.p_label ?? '' } : k))
    }
    Object.assign(l, { receipt_path: a.p_path ?? null, receipt_name: a.p_name ?? null, receipt_search: copy(a.p_search) ?? null, receipt_gmail: copy(a.p_gmail) ?? null })
    return { status: 'ok' }
  }
  // Time passes for what is stored: claims, the journal's two minutes, a row's three
  const back = (v: unknown, ms: number) => (isTime(v) ? new Date(Date.parse(v) - ms).toISOString() : v)
  function age(ms: number) {
    for (const r of [...t.cash_receipts, ...t.bank_lines]) {
      for (const k of ['created_at', 'bookamat_claim']) if (r[k]) r[k] = back(r[k], ms)
      const p = r.bookamat_pending as Row | null
      if (p) r.bookamat_pending = { ...p, at: back(p.at, ms) }
    }
  }
  return { t, answer, setLineReceipt, age, client: (before: (op: Op) => void | Promise<void>) => fakeSupabase(((op: Op) => { const w = before(op); return w instanceof Promise ? w.then(() => answer(op)) : answer(op) }) as (op: Op) => Answer) }
}
export type Memory = ReturnType<typeof memory>
