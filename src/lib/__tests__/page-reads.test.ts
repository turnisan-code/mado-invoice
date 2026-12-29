// A read that fails is told as such. Taken as "no rows" it said „Nicht gefunden“ for an invoice that is there, showed
// an empty list or too little VAT, and would have printed a Storno as a plain credit note. So the loaders behind the
// pages reject whichever of their reads fails, and a page's own reads throw: the owner and the client then see the
// error page with „Erneut versuchen“. Only a row that is really missing is "not found". Made-up data only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { makePeriod } from '@/app/(app)/reports/period'
import { BookamatError } from '@/lib/bookamat'
import { loadCreditNoteSettlement } from '@/lib/credits'
import { loadQuoteDeposits } from '@/lib/deposits'
import { makeT } from '@/lib/i18n'
import { McpToolError, readFailed } from '@/lib/mcp/errors'
import { DRAFT_TOOLS } from '@/lib/mcp/tools/drafts'
import { READ_TOOLS } from '@/lib/mcp/tools/read'
import type { ToolContext } from '@/lib/mcp/types'
import { getClientDetail, getProjectDetail, listClients, listDocuments, listProjectRows, listRecurringSchedules } from '@/lib/services/queries'
import { loadClientStatement, loadDashboardFigures, loadIstReport } from '@/lib/services/reports'
import { findDuplicateClients } from '@/lib/utils/clients'
import { fetchBuyerReference, fetchCreditReference, fetchReference, fetchStorno } from '@/lib/utils/document-reference'
import { fakeSupabase, hasFilter, type Answer, type Op } from './fake-supabase'

const line = { line_type: 'item', sort_order: 0, quantity: 1, unit_price: 100, vat_rate: 20, discount_type: null, discount_value: null }
const kundin = { id: 'k1', name: 'Kundin', company: null }
const invoice = {
  id: 'i1', type: 'invoice', number: 'R-1', status: 'sent', date: '2026-12-01', due_date: '2026-12-15', client_id: 'k1', clients: kundin, converted_from_id: null,
  cancels_document_id: null, tax_treatment: null, discount_type: null, discount_value: null, document_items: [line], payments: [],
}
// A credit note whose cancelled invoice, and a cancelled invoice whose Storno, is not among the client's documents
const creditNote = { ...invoice, id: 'g1', type: 'credit_note', number: 'G-1', converted_from_id: 'i1', cancels_document_id: 'i0' }
const documents = [invoice, { ...invoice, id: 'i2', number: 'R-2', status: 'cancelled' }, creditNote]

// Rows enough that every loader comes to each of its reads
function books(op: Op) {
  const rows = (): object[] => {
    const kind = op.filters.find(f => f[0] === 'eq' && f[1] === 'kind')?.[2]
    switch (op.table) {
      case 'documents': return hasFilter(op, 'eq', 'type', 'credit_note') ? [creditNote] : hasFilter(op, 'eq', 'converted_from_id', 'q1') ? [{ ...invoice, final_invoice_id: 'i9' }] : documents
      case 'payments': return [{ id: 'z1', kind, amount: 10, date: '2026-12-05', method: 'bank', document_id: 'i1', credit_note_id: 'g1', documents: kind === 'refund' ? creditNote : invoice }]
      case 'clients': return [kundin]
      case 'projects': return [{ id: 'p1', client_id: 'k1', name: 'Projekt', clients: kundin, time_entries: [], project_expenses: [] }]
      case 'time_entries': return [{ id: 't1', project_id: 'p1', date: '2026-12-01', minutes: 60, invoiced_document_id: 'i1' }]
      case 'recurring_schedules': return [{ id: 's1', source_document_id: 'i1', next_date: '2027-01-01', interval: 'monthly', anchor_day: 1, documents: [] }]
      case 'settings': return [{ default_vat_rate: 20 }]
      default: return []
    }
  }
  return { data: op.single ? rows()[0] ?? null : rows() }
}

const day = '2026-12-28'
const LOADERS: [string, number, (s: SupabaseClient) => Promise<unknown>][] = [
  ['the invoices', 1, s => listDocuments(s, 'invoice')],
  ['the quotes', 1, s => listDocuments(s, 'quote')],
  ['the credit notes', 2, s => listDocuments(s, 'credit_note')],
  ['the clients', 2, listClients],
  ['a client', 8, s => getClientDetail(s, 'k1', day, '*')],
  ['a client, documents by the page', 8, s => getClientDetail(s, 'k1', day, '*', { offset: 0, limit: 20 })],
  ['the projects', 1, listProjectRows],
  ['a project', 6, s => getProjectDetail(s, 'p1')],
  ['the recurring invoices', 3, listRecurringSchedules],
  ['the dashboard', 9, s => loadDashboardFigures(s, day)],
  ['the VAT report', 11, s => loadIstReport(s, makePeriod('quarter', 2026, 4))],
  ['a client’s statement', 5, s => loadClientStatement(s, 'k1', { from: '2026-01-01', to: day, openOnly: false })],
  ['what of a credit note is settled', 2, s => loadCreditNoteSettlement(s, { ...creditNote, payments: [] })],
  ['the invoice a Storno cancels', 1, s => fetchReference(s, creditNote)],
  ['the invoice a credit note corrects', 1, s => fetchCreditReference(s, { ...creditNote, cancels_document_id: null })],
  ['the buyer reference of that invoice', 1, s => fetchBuyerReference(s, creditNote, null)],
  ['the Storno of an invoice', 1, s => fetchStorno(s, 'i2')],
  ['the advance invoices of a quote', 3, s => loadQuoteDeposits(s, 'q1')],
]
// Only these may fail without a word on the page: the hint that a credit note could still be applied. The ZM comes back
// with its error, and the report says so in its place.
const told = (op: Op) => hasFilter(op, 'not', 'converted_from_id') || op.columns === 'credit_note_id' || hasFilter(op, 'eq', 'tax_treatment')

describe('a loader fails with any one of its reads', () => {
  for (const [name, reads, load] of LOADERS) {
    test(name, async t => {
      t.mock.method(console, 'error', () => {})
      const whole = fakeSupabase(books)
      await load(whole.client)
      assert.equal(whole.ops.length, reads, whole.ops.map(op => `${op.table}: ${op.columns}`).join('\n'))
      for (const [n, op] of whole.ops.entries()) {
        let read = 0
        const { client } = fakeSupabase(o => read++ === n ? { error: { code: '57014', message: 'down' } } : books(o))
        const outcome = await load(client).then(() => 'loaded', (err: Error) => err.message)
        assert.equal(outcome, told(op) ? 'loaded' : 'down', `${op.table}: ${op.columns}`)
      }
    })
  }
})

test('a row that is not there is not found, without an error', async () => {
  const { client } = fakeSupabase(op => ({ data: op.single ? null : [] }))
  assert.equal(await getClientDetail(client, 'k1', day, '*'), null)
  assert.equal(await getProjectDetail(client, 'p1'), null)
  assert.equal(await loadClientStatement(client, 'k1', { from: day, to: day, openOnly: true }), null)
  assert.equal(await fetchCreditReference(client, creditNote), null)
  assert.equal(await fetchStorno(client, 'i1'), null)
})

// Each query in a source file, from supabase.from( to the end of its chain
function queries(source: string): string[] {
  const code = source.replace(/^\s*\/\/.*$/gm, '')
  const close = (open: number): number => {
    for (let i = open, depth = 0, quote = ''; i < code.length; i++) {
      const c = code[i]
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = '' }
      else if (/['"`]/.test(c)) quote = c
      else if (c === '(') depth++
      else if (c === ')' && --depth === 0) return i + 1
    }
    return assert.fail('a query without an end')
  }
  return [...code.matchAll(/\bsupabase\s*\.(?:from|rpc)\(/g)].map(m => {
    let end = close(m.index + m[0].length - 1)
    for (let next; (next = /^\s*\.\w+\(/.exec(code.slice(end)));) end = close(end + next[0].length - 1)
    return code.slice(m.index, end)
  })
}

// These do without what they read: „Konto“ from before the connector's tables were there, the consent page for what it
// preselects, the frame of every page for its Google banner, and „Belege“ for the photo taken at the till
const OPTIONAL = ['app/(app)/account/page.tsx', 'app/oauth/consent/page.tsx', 'app/(app)/layout.tsx', 'app/(app)/receipts/page.tsx']

test('what a page reads for itself throws too, and an address without an id is not looked up', () => {
  const root = join(import.meta.dirname, '..', '..')
  let seen = 0
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx') && !OPTIONAL.includes(f))) {
    const source = readFileSync(join(root, file), 'utf8')
    if (source.startsWith("'use client'")) continue
    for (const query of queries(source)) {
      seen++
      assert.match(query, /\.throwOnError\(\)$/, `${file}: ${query}`)
    }
    if (/\]\/page\.tsx$/.test(file)) assert.match(source, /if \(!isUuid\((?:id|token)\)\)/, file)
  }
  assert.ok(seen > 40, `${seen} queries found`)
  // The client's PDF link answers in words, for a link that is wrong and for one that nobody could look up
  const pdf = readFileSync(join(root, 'app/portal/[token]/pdf/route.ts'), 'utf8')
  assert.match(pdf, /if \(!isUuid\(token\)\) return notFound\(\)[\s\S]*if \(error\) \{[^}]*notice\(503[\s\S]*if \(!doc\?\.number\) return notFound\(\)/)
})

// The page loads anew right after it told the result; the error page of a failed load takes the component away
test('a result told only once (an import, notes on issuing) comes back with „Erneut versuchen“', () => {
  const source = (file: string) => readFileSync(join(import.meta.dirname, '../../components', file), 'utf8')
  assert.match(source('bank/BankImport.tsx'), /const \[result, setResult\] = useShownOnce<ImportResult>\('import', invoices, !!statement\)/)
  assert.match(source('lists/InvoiceList.tsx'), /const \[issueNotes, setIssueNotes\] = useShownOnce<IssuedNote\[\]>\('invoices', invoices\)/)
  assert.match(source('lists/QuoteList.tsx'), /const \[issueNotes, setIssueNotes\] = useShownOnce<IssuedNote\[\]>\('quotes', quotes\)/)
})

// Its entry is saved by then: a load that failed while the owner types took the window away with the description. Gone
// back with the window open, or on before the answer, the list and the project kept the hours without that time
test('a stopped timer asks for its description first, and the page loads anew once that window is closed or the page left', () => {
  const source = (file: string) => readFileSync(join(import.meta.dirname, '../../components/projects', file), 'utf8')
  assert.doesNotMatch(source('ProjectTimer.tsx'), /refresh/)
  const page = source('ProjectDetail.tsx')
  assert.match(page, /const stopped = !!timeDialog\?\.stopped\n  useEffect\(\(\) => \(stopped \? \(\) => router\.refresh\(\) : undefined\), \[stopped, router\]\)/)
  assert.match(page, /return \(\) => \{ gone\.current = true \}/)
  // A time being typed when a slow stop answers stays a new one, and the timer's hours stay the timer's
  assert.match(page, /onStopped=\{entry => \{ if \(gone\.current\) router\.refresh\(\); else setTimeDialog\(open => \(\{ \.\.\.\(open \?\? \{ entry \}\), stopped: true \}\)\) \}\}/)
})

test('what Claude prepared counts as changed only when the books say so, not when they could not be read', () => {
  const t = makeT('de')
  // The last one is how the two kinds that book in Bookamat say it
  const failed = [{ code: '57014', message: 'canceling statement' }, { code: '', message: 'fetch failed' }, new Error('Settings not found'), new BookamatError('database', 'down')]
  for (const err of failed) assert.equal(readFailed(err, t), true)
  for (const err of [new McpToolError('not_found'), new McpToolError('state_changed'), { code: 'MI031', message: 'nothing' }, new BookamatError('not_issued', '')]) assert.equal(readFailed(err, t), false)
  // Both places that would say „geändert“ ask it first
  for (const file of ['lib/mcp/confirm.ts', 'app/mcp/approve/[id]/page.tsx']) {
    assert.match(readFileSync(join(import.meta.dirname, '../..', file), 'utf8'), /catch \(err\) \{\s*if \(readFailed\(err, ctx\.t\)\) throw err\n/, file)
  }
})

test('an error of the database is worded for a list that could not be read as well as for a change that could not be saved', () => {
  assert.equal(makeT('de')('messages.api.database'), 'Die Datenbank hat nicht wie erwartet geantwortet. Gleich noch einmal versuchen.')
  assert.equal(makeT('en')('messages.api.database'), 'The database did not answer as expected. Try again in a moment.')
})

test('the catalogue for Claude: whichever of its three reads fails, the answer says so and nothing is left over', async t => {
  t.mock.method(console, 'error', () => {})
  const tool = READ_TOOLS.find(r => r.name === 'list_catalogue') ?? assert.fail('the tool is gone')
  for (let n = 0; n < 3; n++) {
    let read = 0
    // Each answer takes its time: a rejection nobody waits for yet would end the process, and this test
    const { client, ops } = fakeSupabase(() => {
      const answer: Answer = read++ === n ? { error: { code: '57014', message: 'down' } } : { data: [] }
      return new Promise(done => setImmediate(done, answer)) as Answer
    })
    const supabase = Object.assign(client, { rpc: (name: string) => client.from(name) })
    const args = tool.inputSchema.parse({ client_id: '5a1f0f6e-0000-4000-8000-000000000001' })
    await assert.rejects(tool.run(args, { supabase } as unknown as ToolContext), { message: 'down' })
    assert.deepEqual(ops.map(op => op.table), ['catalogue_items', 'catalogue_usage', 'client_rates'])
  }
})

test('Claude creates no client while nobody can tell whether there is one already; in the forms it stays a warning', async t => {
  t.mock.method(console, 'error', () => {})
  const { client, ops } = fakeSupabase(op => op.action === 'select' ? { error: { code: '57014', message: 'down' } } : { data: kundin })
  const tool = DRAFT_TOOLS.find(r => r.name === 'create_client') ?? assert.fail('the tool is gone')
  const ctx = { supabase: client, t: makeT('en'), settings: async () => ({ country: 'AT', default_tax_treatment: 'at_vat', default_language: 'de', default_payment_days: 14 }) } as unknown as ToolContext
  await assert.rejects(tool.run(tool.inputSchema.parse({ company: 'Kundin GmbH', email: 'kundin@example.com', country: 'AT' }), ctx), { message: 'down' })
  assert.deepEqual(ops.map(op => op.action), ['select'])
  assert.deepEqual(await findDuplicateClients(client, { email: 'kundin@example.com' }), [])
})
