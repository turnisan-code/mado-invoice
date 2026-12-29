// What the browser calls each page in its tabs and its history: a page by its heading, a document by its number, a
// draft by its client. A title that cannot be read is left out and breaks nothing. Made-up data only.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { seat } from '@/lib/expenses/__tests__/cash-client'
import { clientTitle, documentTitle, pageTitle, projectTitle } from '@/lib/page-title'
import { fakeSupabase, type Answer, type Op } from './fake-supabase'

const APP = path.resolve(fileURLToPath(new URL('../../app', import.meta.url)))
const ID = '00000000-0000-4000-8000-000000000001'

// The signed-in owner's database: the language and the rows it holds
function database(rows: Record<string, unknown>, { lang = 'de', down = false } = {}) {
  const answer = (op: Op): Answer => op.table === 'settings' ? { data: { ui_language: lang } }
    : down ? { error: { message: 'fetch failed' } } : { data: rows[op.table] ?? null }
  const { client, ops } = fakeSupabase(answer)
  seat.w = { db: { client } } as unknown as typeof seat.w
  return ops
}
const at = (id: string) => ({ params: Promise.resolve({ id }) })

test('A document is called by its number, a draft by its client, a client and a project by their name', async () => {
  const ops = database({ documents: { number: 'R-2026-0042', clients: { name: 'Berta Muster', company: 'Beispiel GmbH' } }, clients: { name: 'Berta Muster', company: 'Beispiel GmbH' }, projects: { name: 'Album Winter' } })
  assert.deepEqual(await documentTitle('invoice')(at(ID)), { title: 'R-2026-0042' })
  assert.deepEqual(ops.map(o => [o.table, o.filters]), [['documents', [['eq', 'id', ID], ['eq', 'type', 'invoice']]]], 'one small read, and only an invoice')
  assert.deepEqual(await clientTitle(at(ID)), { title: 'Beispiel GmbH' })
  assert.deepEqual(await projectTitle(at(ID)), { title: 'Album Winter' })

  database({ documents: { number: null, clients: { name: 'Berta Muster', company: null } } })
  assert.deepEqual(await documentTitle('quote')(at(ID)), { title: 'Entwurf · Berta Muster' })
  database({ documents: { number: null, clients: null } }, { lang: 'en' })
  assert.deepEqual(await documentTitle('credit_note')(at(ID)), { title: 'Draft' })
})

test('Without a row, without an answer and without an id there is no title of its own, and nothing is thrown', async () => {
  for (const title of [documentTitle('invoice'), clientTitle, projectTitle]) {
    database({}); assert.deepEqual(await title(at(ID)), {})
    database({}, { down: true }); assert.deepEqual(await title(at(ID)), {})
    const ops = database({}); assert.deepEqual(await title(at('settings')), {}); assert.equal(ops.length, 0)
  }
})

test('A fixed page is called by its heading, in the owner’s language', async () => {
  database({}); assert.deepEqual(await pageTitle('documents.newInvoice')(), { title: 'Neue Rechnung' })
  database({}, { lang: 'en' }); assert.deepEqual(await pageTitle('documents.newInvoice')(), { title: 'New Invoice' })
})

const files = readdirSync(APP, { recursive: true }).map(String)
const read = (file: string) => readFileSync(path.join(APP, file), 'utf8')

test('A page is called by the heading it shows, a document by the number of its own kind', () => {
  const called = { page: 0, document: 0 }
  for (const file of files.filter(f => f.startsWith('(app)') && f.endsWith('page.tsx'))) {
    const code = read(file), [, how, what] = /^export const generateMetadata = (pageTitle|documentTitle)\('([\w.]+)'\)/m.exec(code) ?? []
    // The heading stands in the page or in a component the page shows
    const shown = () => [code, ...Array.from(code.matchAll(/ from '@\/(components\/[\w/-]+)'/g), m => path.join('..', `${m[1]}.tsx`)).filter(f => existsSync(path.join(APP, f))).map(read)].join('\n')
    if (how === 'pageTitle') { called.page++; assert.match(shown(), new RegExp(`(<h1[^>]*>|title=)\\{t\\('${what}'\\)\\}`), `${file}: ${what}`) }
    if (how === 'documentTitle') { called.document++; assert.ok(code.includes(`.eq('type', '${what}')`), `${file}: ${what}`) }
  }
  assert.ok(called.page > 15 && called.document === 3, JSON.stringify(called))
})

test('Every page of the app has a title; the client’s page and the approval keep their own', () => {
  const pages = files.filter(f => f.startsWith('(app)') && f.endsWith('page.tsx'))
  assert.ok(pages.length > 20)
  // A page that only sends the owner on returns nothing to look at
  const without = pages.filter(f => /\breturn\b/.test(read(f)) && !/^export const generateMetadata = /m.test(read(f)))
  assert.deepEqual(without, [])
  assert.deepEqual(files.filter(f => f.endsWith('.tsx') && /template: '%s/.test(read(f))), [path.join('(app)', 'layout.tsx')])
  assert.match(read('layout.tsx'), /title: "Mado Invoice"/)
})
