// A new document gets its own address with its first save, two seconds after the first letters and while it is still
// being typed in. When the page was keyed by its address, that threw the form away: what was typed next was gone, the
// question „Diese Rechnung ausstellen?“ closed, and an invoice sent by Gmail at once was issued without its mail window.
import { before, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { createElement, startTransition, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { EditorDocument } from '@/components/forms/builder/model'
import type { PublicSettings } from '@/lib/public-settings'
import type { Client } from '@/types'

const src = join(import.meta.dirname, '../..')
const code = (file: string) => readFileSync(join(src, file), 'utf8').replace(/^\s*\/\/.*$/gm, '')

test('the page is keyed by the page that is shown, not by its address', () => {
  // The case it is about: the first save changes the address and nothing else
  assert.match(code('components/forms/builder/useDocumentForm.ts'), /window\.history\.replaceState\(null, '', `\/\$\{PATHS\[type\]\}\/\$\{id\}`\)/)
  assert.match(code('components/layout/PageTransition.tsx'), /const page = useSelectedLayoutSegments\(\)\.join\('\/'\)\n[\s\S]*<div key=\{page\} /)
})

test('nothing else is keyed by the address', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx'))
  assert.ok(files.includes('components/layout/PageTransition.tsx') && files.length > 100)
  for (const file of files) {
    const text = code(file)
    for (const [, name] of text.matchAll(/const (\w+) = usePathname\(\)/g)) assert.doesNotMatch(text, new RegExp(`key=\\{[^}]*\\b${name}\\b`), file)
    assert.doesNotMatch(text, /key=\{[^}]*(usePathname\(\)|location\.pathname)/, file)
  }
})

// The editor's own form, run by React, on a page that is no more than its address, its storage and its database
const listens = { addEventListener() {}, removeEventListener() {} }
const document = { ...listens, nodeType: 9, activeElement: null }
const place = () => ({ ...listens, nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', textContent: '', ownerDocument: document }) as unknown as Element
const address = { pathname: '/invoices/new', search: '' }
const onDevice = new Map<string, string>()
const rows: Record<string, { id: string; document_items: { description: string }[] }> = {}
const stored = () => Object.values(rows).map(row => `${row.id}: ${row.document_items.map(item => item.description)}`)
const loaded: string[] = []
let shown = () => {}
const goes = (to: string) => { address.pathname = to; startTransition(shown) }
const page = {
  location: address,
  router: { replace: (to: string) => { loaded.push(to) }, refresh() {} },
  database: {
    from: () => {
      let id = '', one = false, written: object = {}
      const query: object = new Proxy({}, { get: (_, step) => (what: never, value: string) => {
        if (step === 'then') (what as (answer: object) => void)({ data: one ? Object.assign(rows[id], written) : [Object.assign(rows[id], written)], error: null })
        if (step === 'insert') rows[id = `draft-${Object.keys(rows).length + 1}`] = { id, document_items: [] }
        if (step === 'insert' || step === 'update') written = what
        if (step === 'eq' && what === 'id') id = value
        if (step === 'single' || step === 'maybeSingle') one = true
        return query
      } })
      return query
    },
    rpc: async (_: string, to: { p_document_id: string; p_items: { description: string }[] }) => {
      rows[to.p_document_id].document_items = to.p_items
      return { data: null, error: null }
    },
  },
}
const window = {
  ...listens, location: address, HTMLIFrameElement: class {},
  history: { replaceState: (_: unknown, __: string, to: string) => goes(to) },
  localStorage: { getItem: (k: string) => onDevice.get(k) ?? null, setItem: (k: string, v: string) => { onDevice.set(k, v) }, removeItem: (k: string) => { onDevice.delete(k) } },
}
const STAND_INS: Record<string, string> = {
  'next/navigation': 'export const useRouter = () => page.router, usePathname = () => page.location.pathname',
  '@/lib/i18n/client': 'export const useT = () => ({ t: key => key })',
  '@/lib/supabase/client': 'export const createClient = () => page.database',
  sonner: 'export const toast = { success() {}, error() {} }',
}
let useDocumentForm: typeof import('@/components/forms/builder/useDocumentForm').useDocumentForm
before(async () => {
  Object.assign(globalThis, { window, document, page })
  const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: object): void }
  registerHooks({ resolve: (specifier: string, context: unknown, next: (s: string, c: unknown) => unknown) => specifier in STAND_INS
    ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[specifier])}`, shortCircuit: true } : next(specifier, context) })
  ;({ useDocumentForm } = await import('@/components/forms/builder/useDocumentForm'))
  mock.timers.enable({ apis: ['setTimeout'] })
})

const settings = { default_payment_days: 14, default_vat_rate: 20, default_unit: 'flat', default_language: 'de' } as unknown as PublicSettings
const clients = [{ id: 'a', payment_days: 14 }] as unknown as Client[]
const settled = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }

function opens(doc?: EditorDocument) {
  let editor!: ReturnType<typeof useDocumentForm>
  // For every time the form was shown: whether it was kept back
  const kept: boolean[] = []
  const Editor = ({ beginAnew }: { beginAnew: () => void }) => {
    editor = useDocumentForm({ type: 'invoice', settings, clients, doc, defaultClientId: 'a', beginAnew })
    kept.push(editor.misplaced)
    return null
  }
  // As DocumentBuilder puts a new form in place of one whose address changed
  const Page = () => {
    const [forms, setForms] = useState(1)
    return createElement(Editor, { key: forms, beginAnew: () => setForms(n => n + 1) })
  }
  const root = createRoot(place())
  shown = () => root.render(createElement(Page))
  flushSync(shown)
  return {
    kept,
    says: () => editor.form.lines[0].description,
    types: (description: string) => flushSync(() => editor.updateLine(editor.form.lines[0].id, { description })),
    leaves: () => flushSync(() => root.unmount()),
  }
}

test('the page „new“ at the address of another document keeps its form back, and that document is loaded', async () => {
  // Back to a draft that was created here: Next has the page it was begun in
  address.pathname = '/invoices/draft-7'
  const back = opens()
  assert.deepEqual([back.kept, loaded.splice(0)], [[true], ['/invoices/draft-7']])
  back.leaves()
  // The first save changes the address too, but to its own
  address.pathname = '/invoices/new'
  const begun = opens()
  begun.types('Aufnahme')
  mock.timers.tick(2000)
  await settled()
  assert.deepEqual([address.pathname, stored(), loaded], ['/invoices/draft-1', ['draft-1: Aufnahme'], []])
  assert.ok(begun.kept.length > 2 && !begun.kept.includes(true))
  // From there over the list to another draft created here: Next keeps this form, and what is open in it is saved
  begun.types('Aufnahme und Schnitt')
  goes('/invoices/draft-7')
  await settled()
  assert.deepEqual([begun.kept.at(-1), loaded, stored()], [true, ['/invoices/draft-7'], ['draft-1: Aufnahme und Schnitt']])
  // … and on to the next before that one has come: it is loaded in its turn
  goes('/invoices/draft-8')
  await settled()
  assert.deepEqual([begun.kept.at(-1), loaded.splice(0)], [true, ['/invoices/draft-7', '/invoices/draft-8']])
  // … or to „new“, where an invoice can be written as ever
  goes('/invoices/new')
  await settled()
  begun.types('Mischung')
  mock.timers.tick(2000)
  await settled()
  assert.deepEqual([begun.kept.at(-1), address.pathname, stored()], [false, '/invoices/draft-2', ['draft-1: Aufnahme und Schnitt', 'draft-2: Mischung']])
  // From a draft that saved itself to a „new“ left empty before: an empty form, and what is typed there is another invoice
  begun.types('Mischung und Ton')
  goes('/invoices/new')
  await settled()
  assert.equal(begun.says(), '')
  begun.types('Miete')
  mock.timers.tick(2000)
  await settled()
  assert.deepEqual([stored().slice(1), loaded], [['draft-2: Mischung und Ton', 'draft-3: Miete'], []])
  begun.leaves()
  assert.match(code('components/forms/DocumentBuilder.tsx'), /return <Builder key=\{forms\} \{\.\.\.props\} beginAnew=\{\(\) => setForms\(n => n \+ 1\)\} \/>/)
  assert.match(code('components/forms/DocumentBuilder.tsx'), /\n {2}if \(editor\.misplaced\) return \(\n +<div className="[^"]*animate-pulse">/)
})
