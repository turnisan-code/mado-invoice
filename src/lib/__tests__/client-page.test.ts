// The client page lists the 50 newest documents: it says so when there are more, and its tile „Rechnungen“ counts what
// was billed, not drafts and cancelled invoices. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getClientDetail } from '@/lib/services/queries'
import { fakeSupabase, hasFilter } from './fake-supabase'

const doc = (n: number, status: string) => ({ id: `i${n}`, type: 'invoice', number: status === 'draft' ? null : `R-${n}`, status, date: '2026-12-01', due_date: null, client_id: 'k1', tax_treatment: null, discount_type: null, discount_value: null, document_items: [], payments: [] })
const STATUSES = ['draft', 'sent', 'paid', 'overdue', 'cancelled', 'draft']

const detail = (page?: { offset: number; limit: number }, count: number | null = 61) => {
  const fake = fakeSupabase(op => {
    if (op.table === 'clients') return { data: { id: 'k1' } }
    if (op.table !== 'documents') return { data: [] }
    return hasFilter(op, 'eq', 'type', 'invoice') ? { data: STATUSES.map((s, i) => doc(i, s)) } : { data: [doc(1, 'sent'), doc(2, 'paid')], count } as { data: unknown }
  })
  return getClientDetail(fake.client, 'k1', '2026-12-28', '*', page).then(d => ({ d: d!, ops: fake.ops }))
}

test('the tile counts invoices that were issued and not cancelled', async () => {
  assert.equal((await detail()).d.invoiceCount, 3)
})

test('the client has more documents than the page lists: how many is known, by the page too', async () => {
  const { d, ops } = await detail()
  assert.deepEqual([d.documents.length, d.documentCount], [2, 61])
  assert.ok(ops.some(op => op.filters.some(f => f[0] === 'range' && f[1] === 0 && f[2] === 49)))
  assert.equal((await detail({ offset: 20, limit: 20 })).d.documentCount, 61)
  // Without a count from the database: at least those read
  assert.equal((await detail({ offset: 20, limit: 20 }, null)).d.documentCount, 22)
  assert.match(readFileSync(join(import.meta.dirname, '../../app/(app)/clients/[id]/page.tsx'), 'utf8'), /documentCount > allDocs\.length && \([\s\S]{0,120}t\('clients\.documentsLatest'/)
})
