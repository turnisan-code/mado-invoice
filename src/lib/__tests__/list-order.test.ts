// Rows that tie in the order asked for come back from the database in any order: invoices of one date swapped places
// from one load to the next, and one could be on two pages or on none. So every sorted read ends in a column that never
// ties, and of one day the drafts come first, then the highest number. Made-up data only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { makePeriod } from '@/app/(app)/reports/period'
import { getClientDetail, getProjectDetail, listDocuments } from '@/lib/services/queries'
import { loadIstReport } from '@/lib/services/reports'
import { nextSortOrder } from '@/lib/utils/catalogue'
import { fakeSupabase, hasFilter, type Op } from './fake-supabase'

type Row = Record<string, unknown> & { id: string }

// The rows as Postgres sorts them: an empty value counts as the largest, and what ties stays as it lay in the table
function sorted(op: Op, rows: readonly Row[]): Row[] {
  const by = op.filters.filter(f => f[0] === 'order').map(([, column, options]) => ({ column: String(column), down: (options as { ascending?: boolean } | undefined)?.ascending === false }))
  return [...rows].sort((a, b) => {
    for (const { column, down } of by) {
      const [x, y] = [a[column] ?? '\uffff', b[column] ?? '\uffff'] as string[]
      if (x !== y) return (x < y ? -1 : 1) * (down ? -1 : 1)
    }
    return 0
  })
}

const doc = (id: string, date: string, number: string | null, created: string): Row => ({ id, date, number, created_at: created, status: number ? 'sent' : 'draft', type: 'invoice', document_items: [], payments: [] })
const expected = [
  doc('n1', '2026-12-28', 'R-0009', '2026-12-28T08:00'),
  doc('d2', '2026-12-10', null, '2026-12-10T12:00'),
  doc('d1', '2026-12-10', null, '2026-12-10T09:00'),
  doc('a3', '2026-12-10', 'R-0008', '2026-12-10T07:00'),
  doc('c3', '2026-12-10', 'R-0007', '2026-12-10T11:00'),
  doc('b3', '2026-12-10', 'R-0006', '2026-12-10T10:00'),
  doc('o1', '2026-11-30', 'R-0005', '2026-12-01T08:00'),
]
// The same rows as they can lie in the table after some of them were changed
const tables = [[0, 1, 2, 3, 4, 5, 6], [6, 5, 4, 3, 2, 1, 0], [3, 6, 1, 4, 0, 5, 2], [5, 2, 4, 1, 6, 3, 0]].map(order => order.map(i => expected[i]))

// Without leading zeros the database, which compares text, puts 9 above 11
const unpadded = [11, 10, 9, 8].map(n => doc(`u${n}`, '2026-12-10', `R-2026-${n}`, '2026-12-10T08:00'))

const LISTS: [string, (s: SupabaseClient) => Promise<{ id: string }[]>][] = [
  ['the invoices', s => listDocuments(s, 'invoice')],
  ['a client’s documents', async s => (await getClientDetail(s, 'k1', '2026-12-28', '*'))!.documents.map(d => d.doc)],
  ['a client’s documents, by the page', async s => (await getClientDetail(s, 'k1', '2026-12-28', '*', { offset: 0, limit: 20 }))!.documents.map(d => d.doc)],
  ['a project’s invoices', async s => (await getProjectDetail(s, 'p1'))!.invoices],
]

describe('documents of one date keep their order, however they lie in the table', () => {
  for (const [name, load] of LISTS) {
    test(name, async () => {
      for (const [table, expects] of [...tables.map(t => [t, expected] as const), [unpadded, unpadded] as const]) {
        const { client } = fakeSupabase(op => {
          if (op.table === 'documents') return { data: sorted(op, table) }
          if (op.table === 'time_entries') return { data: hasFilter(op, 'eq', 'project_id', 'p1') ? table.map(d => ({ id: `t-${d.id}`, date: d.date, minutes: 60, invoiced_document_id: d.id })) : [] }
          return { data: op.single ? { id: 'k1', name: 'Kundin' } : [] }
        })
        assert.deepEqual((await load(client)).map(d => d.id), expects.map(d => d.id))
      }
    })
  }
})

test('the VAT report names the payments and credit notes of one day by their numbers', async () => {
  const items = [{ line_type: 'item', quantity: 1, unit_price: 100, vat_rate: 20 }]
  const paid = (id: string, date: string, n: number, type = 'invoice') =>
    ({ id, date, amount: 120, method: 'bank', documents: { id: `d-${id}`, number: `${type === 'invoice' ? 'R' : 'G'}-2026-${n}`, type, tax_treatment: 'standard', document_items: items } })
  const { client } = fakeSupabase(op => {
    if (op.table !== 'payments') return { data: [], count: 0 }
    if (hasFilter(op, 'eq', 'kind', 'payment') && hasFilter(op, 'eq', 'documents.type', 'invoice')) return { data: [paid('p1', '2026-11-03', 11), paid('p2', '2026-11-03', 9), paid('p3', '2026-11-03', 10), paid('p4', '2026-11-04', 2)] }
    if (hasFilter(op, 'eq', 'kind', 'refund')) return { data: [paid('r1', '2026-11-05', 4, 'credit_note'), paid('r2', '2026-11-05', 3, 'credit_note')] }
    return { data: [] }
  })
  const report = await loadIstReport(client, makePeriod('quarter', 2026, 4))
  assert.deepEqual(report.countedPayments.map(p => p.doc.number), ['R-2026-9', 'R-2026-10', 'R-2026-11', 'R-2026-2'])
  assert.deepEqual(report.countedCredits.map(c => c.doc.number), ['G-2026-3', 'G-2026-4'])
})

test('a new catalogue item goes after every other one, also when some were deleted', () => {
  assert.equal(nextSortOrder([{ sort_order: 10 }, { sort_order: 80 }, { sort_order: 30 }]), 90)
  assert.equal(nextSortOrder([]), 0)
  for (const [file, times] of [['CatalogueManager.tsx', 2], ['builder/CatalogueField.tsx', 1]] as const) {
    const code = readFileSync(join(import.meta.dirname, '../../components/forms', file), 'utf8')
    assert.deepEqual(code.match(/sort_order: (?!idx \* 10)[^,}]+/g), Array(times).fill('sort_order: nextSortOrder(items)'), file)
  }
})

// These read the newest row for the one column they sort by
const ONE_VALUE = ['app/api/portal/[token]/viewed/route.ts: created_at', 'lib/expenses/receipt-inbox.ts: booked_on']

test('every sorted read ends in a column that never ties', () => {
  const root = join(import.meta.dirname, '..', '..')
  let seen = 0
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f) && !f.includes('__tests__'))) {
    const code = readFileSync(join(root, file), 'utf8').replace(/^\s*\/\/.*$/gm, '')
    // One chain of .order(…) calls; what sorts the rows of an embedded table stands in between and is no part of it
    for (const chain of code.matchAll(/(?:\s*\.(?:order|limit)\((?:[^()]|\([^()]*\))*\))+/g)) {
      const columns = [...chain[0].matchAll(/\.order\(((?:[^()]|\([^()]*\))*)\)/g)].filter(m => !/referencedTable|foreignTable/.test(m[1])).map(m => /^'(\w+)'/.exec(m[1])?.[1] ?? m[1])
      if (!columns.length) continue
      seen++
      const last = columns.at(-1)!
      if (ONE_VALUE.includes(`${file}: ${last}`)) continue
      // An issued document's number is its own; of drafts, which have none, the id is
      const query = code.slice(code.lastIndexOf('.from(', chain.index), chain.index)
      const own = last === 'id' || (last === 'number' && query.includes(".not('number', 'is', null)")) || (last === 'key' && query.includes("'receipt_claims'"))
      assert.ok(own, `${file}: ${query}${chain[0]}`)
    }
  }
  assert.ok(seen > 60, `${seen} sorted reads found`)
})
