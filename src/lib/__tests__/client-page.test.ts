// The client page lists the 50 newest documents: it says so when there are more, and its tile „Rechnungen“ counts what
// was billed, not drafts and cancelled invoices. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { READ_TOOLS } from '@/lib/mcp/tools/read'
import type { ToolContext } from '@/lib/mcp/types'
import { getClientDetail } from '@/lib/services/queries'
import { fakeSupabase, hasFilter, type Answer } from './fake-supabase'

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

// The database refuses an offset past the end when it is asked for the count too
test('Claude asks for a page past the end: it is empty and still says how many there are, while a failed read is told', async () => {
  const id = '5a1f0f6e-0000-4000-8000-000000000001'
  const tool = READ_TOOLS.find(r => r.name === 'get_client') ?? assert.fail('the tool is gone')
  const run = (code: string, table?: string) => {
    const { client } = fakeSupabase(op => {
      if (op.table === 'clients') return { data: { id, name: 'Kundin' } }
      if (op.filters.some(f => f[0] === 'range') && (!table || op.table === table)) return { error: { code, message: `${op.table} refused` } }
      return { data: [], count: op.table === 'documents' ? 7 : 3 } as Answer
    })
    return tool.run(tool.inputSchema.parse({ id, documents_offset: 60, projects_offset: 60 }), { supabase: client } as unknown as ToolContext)
  }
  const { data } = await run('PGRST103')
  const { documents, documents_total, documents_next_offset, projects, projects_total, projects_next_offset } = data as Record<string, unknown>
  assert.deepEqual([documents, documents_total, documents_next_offset], [[], 7, null])
  assert.deepEqual([projects, projects_total, projects_next_offset], [[], 3, null])
  for (const table of ['documents', 'projects']) await assert.rejects(run('57014', table), { message: `${table} refused` })
})
