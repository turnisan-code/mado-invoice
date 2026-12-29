// The due date follows the document's date and its client only while nobody set it by hand; a credit note
// has none. The editor and Claude's draft tools share these rules (forms/builder/model.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clientChangeTerms, dateChangeTerms, initialForm, settleDue } from '@/components/forms/builder/model'
import { makeT } from '@/lib/i18n'
import { applyClientChange, applyHeader } from '@/lib/mcp/draft-form'
import { DRAFT_TOOLS } from '@/lib/mcp/tools/drafts'
import type { ToolContext } from '@/lib/mcp/types'
import { draftPayload } from '@/lib/services/drafts'
import { addDays, today } from '@/lib/utils/document'
import type { PublicSettings } from '@/lib/public-settings'
import type { Client } from '@/types'
import { fakeSupabase } from './fake-supabase'

const settings = { default_payment_days: 14, default_quote_validity_days: 30, default_skonto_percent: null, default_skonto_days: null, default_vat_rate: 20, default_language: 'de' } as unknown as PublicSettings
const client = (id: string, payment_days: number | null, over: Partial<Client> = {}) => ({ id, payment_days, skonto_percent: null, skonto_days: null, tax_treatment: 'at_vat', language: 'de', ...over }) as Client
const a = client('a', 30), b = client('b', 7), none = client('c', null)
const form = (date: string, dueDate: string) => ({ ...initialForm('invoice', settings, [a, b, none], undefined, 'a'), date, dueDate })

test('a new date takes the due date along, by the client\'s days or else those of the settings', () => {
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', '2027-01-27'), a, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-02-03' })
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', '2027-01-11'), none, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-01-18' })
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', '2027-01-11'), null, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-01-18' })
  // A quote's validity, whatever the client's days
  assert.deepEqual(dateChangeTerms('quote', settings, form('2026-12-28', '2027-01-27'), b, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-02-03' })
  // Every step of a date typed digit by digit
  let f = form('2026-12-28', '2027-01-27')
  for (const date of ['2026-12-01', '2026-12-15', '2026-01-15', '2027-01-15']) f = { ...f, ...dateChangeTerms('invoice', settings, f, a, date) }
  assert.equal(f.dueDate, '2027-02-14')
})

test('a due date set by hand stays with a new date and with another client', () => {
  const byHand = form('2026-12-28', '2027-01-31')
  assert.deepEqual(dateChangeTerms('invoice', settings, byHand, a, '2027-01-04'), { date: '2027-01-04' })
  assert.deepEqual(clientChangeTerms('invoice', settings, byHand, a, b), { skontoPercent: '', skontoDays: '' })
  // One left empty stays so with a new date; another client fills it in, as issuing would
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', ''), a, '2027-01-04'), { date: '2027-01-04' })
  assert.equal(clientChangeTerms('invoice', settings, form('2026-12-28', ''), a, b).dueDate, '2027-01-04')
})

// The open editor (useDocumentForm.ts): each date typed or picked, and what both fields then show
function editor(date: string, dueDate: string) {
  let f = form(date, dueDate), due = settleDue('invoice', settings, f, a)
  const shown = () => { due = settleDue('invoice', settings, f, a, due); return [f.date, f.dueDate] }
  return {
    date: (v: string) => { f = { ...f, ...dateChangeTerms('invoice', settings, f, a, v, due.follows) }; return shown() },
    due: (v: string) => { f = { ...f, dueDate: v }; return shown() },
    client: (c: Client) => clientChangeTerms('invoice', settings, f, a, c, due.follows).dueDate,
  }
}

test('a due date set by hand stays when the date passes the day whose terms give that very one', () => {
  const e = editor('2026-12-28', '2027-01-31')
  assert.deepEqual(e.date('2027-01-01'), ['2027-01-01', '2027-01-31'])
  assert.equal(e.client(b), undefined)
  assert.deepEqual(e.date('2027-01-04'), ['2027-01-04', '2027-01-31'])
  assert.deepEqual(e.date('2026-12-28'), ['2026-12-28', '2027-01-31'])
  // Set back to the day the terms give, it follows again
  assert.deepEqual(e.due('2027-01-27'), ['2026-12-28', '2027-01-27'])
  assert.deepEqual(e.date('2027-01-04'), ['2027-01-04', '2027-02-03'])
})

test('emptying the date field leaves the due date alone, and the next date takes it along', () => {
  const e = editor('2026-12-15', '2027-01-14')
  assert.deepEqual(e.date(''), ['', '2027-01-14'])
  assert.deepEqual(e.date('2027-01-04'), ['2027-01-04', '2027-02-03'])
  const typed = editor('2026-12-15', '2027-01-31')
  typed.date('')
  assert.deepEqual(typed.date('2027-01-04'), ['2027-01-04', '2027-01-31'])
})

test('the editor goes by what was settled, also for restored edits, and fills an emptied date in before it saves or issues', () => {
  const [hook, builder] = ['builder/useDocumentForm.ts', 'DocumentBuilder.tsx'].map(f => readFileSync(join(import.meta.dirname, '../../components/forms', f), 'utf8'))
  assert.match(hook, /const due = settleDue\(type, settings, form, client, lastDue\)\n {2}if \(due !== lastDue\) setLastDue\(due\)/)
  assert.match(hook, /if \(!formRef\.current\.date\) applyOverrides\(dateChangeTerms\(type, settings, formRef\.current, client, today\(\), due\.follows\)\)/)
  assert.match(hook, /setForm\(\{ \.\.\.f, lines: [^\n]+\n +setLastDue\(settleDue\(type, settings, f, clients\.find\(c => c\.id === f\.clientId\), restoreOffer\.due\)\)/)
  assert.match(hook, /fillEmptiedDate\(\)\n[^}]*persist\(formRef\.current, 'save'\)/)
  assert.match(builder, /clientChangeTerms\(type, settings, form, client, c, editor\.dueFollows\)/)
  assert.match(builder, /dateChangeTerms\(type, settings, form, client, v, editor\.dueFollows\)/)
  assert.match(builder, /editor\.fillEmptiedDate\(\)\n +void p\.run\(/)
})

test('an autosave counts the due date from the day it writes for an emptied date, not from one typed and taken out again', () => {
  const hook = readFileSync(join(import.meta.dirname, '../../components/forms/builder/useDocumentForm.ts'), 'utf8')
  // The day stored before stays, and a new draft gets today's
  assert.equal(draftPayload('invoice', form('', '2027-02-03'), { mode: 'auto', settings, client: a }).keepStoredDate, true)
  assert.match(hook, /function flush\(\): Promise<void> \{\n +cancelAutoSave\(\)\n +dueForEmptiedDate\(\)\n +if \(issuingRef\.current/)
  // Neither an issued invoice's nor one set by hand; and the next date typed takes it along again
  assert.match(hook, /function dueForEmptiedDate\(\) \{\n +if \(formRef\.current\.date \|\| doc\?\.number \|\| !due\.follows\) return\n +const dueDate = addDays\(storedDateRef\.current \?\? today\(\), termDays\(type, settings, client\)\)\n +applyOverrides\(\{ dueDate \}\)\n +setLastDue\(\{ dueDate, follows: true \}\)\n/)
  // Nor when the page was gone before it wrote, and the edits come back from this device
  assert.equal(settleDue('invoice', settings, form('', '2027-02-03'), a, { dueDate: '2027-02-03', follows: true }).follows, true)
  assert.match(hook, /writeBackup\([^\n]+ form: f, due \}\)/)
  assert.match(hook, /return \{ savedAt: b\.savedAt, [^\n]+ form: b\.form, due: b\.due \}/)
})

test('another client brings its days while the due date is still the last one\'s; an emptied date counts as today', () => {
  assert.equal(clientChangeTerms('invoice', settings, form('2026-12-28', '2027-01-27'), a, b).dueDate, '2027-01-04')
  assert.equal(clientChangeTerms('invoice', settings, form('2026-12-28', '2027-01-11'), null, b).dueDate, '2027-01-04')
  const now = today(), emptied = { ...form(now, addDays(now, 30)), ...dateChangeTerms('invoice', settings, form(now, addDays(now, 30)), a, '') }
  assert.deepEqual([emptied.date, emptied.dueDate], ['', addDays(now, 30)])
  assert.deepEqual(dateChangeTerms('invoice', settings, emptied, a, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-02-03' })
})

test('Claude\'s tools move it by the same rule, and a due date given wins', () => {
  const f = form('2026-12-28', '2027-01-27')
  const at = (g: typeof f) => [g.date, g.dueDate]
  assert.deepEqual(at(applyHeader('invoice', f, { date: '2027-01-04' }, { settings, client: a })), ['2027-01-04', '2027-02-03'])
  assert.deepEqual(at(applyHeader('invoice', f, { date: '2027-01-04', due_date: '2027-01-20' }, { settings, client: a })), ['2027-01-04', '2027-01-20'])
  assert.deepEqual(at(applyHeader('invoice', form('2026-12-28', '2027-01-31'), { date: '2027-01-04' }, { settings, client: a })), ['2027-01-04', '2027-01-31'])
  // A new date and a new client in one call: the new client's days from the new date
  const h = { date: '2027-01-04', client_id: 'b' }
  assert.deepEqual(at(applyClientChange('invoice', applyHeader('invoice', f, h, { settings, client: a }), h, settings, a, b)), ['2027-01-04', '2027-01-11'])
})

test('Claude\'s tool measures a stored due date by the client the draft had', async () => {
  const tool = DRAFT_TOOLS.find(r => r.name === 'update_document') ?? assert.fail('the tool is gone')
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
  const [had, next] = [{ ...a, id: uuid(2) }, { ...b, id: uuid(3) }]
  const saved = async (dueDate: string, header: object) => {
    const draft = { ...form('2026-12-28', dueDate), id: uuid(1), type: 'invoice', number: null, status: 'draft', date: '2026-12-28', due_date: dueDate, client_id: had.id, document_items: [] }
    const { client, ops } = fakeSupabase(op => ({ data: op.table === 'documents' ? (op.single ? draft : [{ id: draft.id }]) : op.table === 'clients' ? [had, next] : op.single ? null : [] }))
    const ctx = { supabase: Object.assign(client, { rpc: async () => ({ data: null, error: { message: 'far enough' } }) }), t: makeT('en'), settings: async () => settings } as unknown as ToolContext
    await assert.rejects(tool.run(tool.inputSchema.parse({ id: draft.id, header }), ctx))
    const { date, due_date } = ops.find(op => op.action === 'update')!.values as { date: string; due_date: string }
    return [date, due_date]
  }
  assert.deepEqual(await saved('2027-01-27', { date: '2027-01-04' }), ['2027-01-04', '2027-02-03'])
  assert.deepEqual(await saved('2027-01-31', { date: '2027-01-04' }), ['2027-01-04', '2027-01-31'])
  assert.deepEqual(await saved('2027-01-27', { date: '2027-01-04', client_id: next.id }), ['2027-01-04', '2027-01-11'])
})

test('a credit note gets no due date: not when it is opened, not from its client, not when it is issued', () => {
  const credit = initialForm('credit_note', settings, [a, b], undefined, 'a')
  assert.equal(credit.dueDate, '')
  assert.equal(dateChangeTerms('credit_note', settings, credit, a, '2027-01-04').dueDate, undefined)
  assert.equal(clientChangeTerms('credit_note', settings, credit, a, b).dueDate, undefined)
  assert.equal(draftPayload('credit_note', credit, { mode: 'issue', settings, client: a }).fields.due_date, null)
  // … and the form shows no field for one
  assert.match(readFileSync(join(import.meta.dirname, '../../components/forms/DocumentBuilder.tsx'), 'utf8'), /\{hasDueDate\(type\) && \(\s*<div[^>]*>\s*<Label htmlFor=\{`\$\{uid\}-due`\}>/)
  // An invoice still gets one
  assert.equal(draftPayload('invoice', form('2026-12-28', ''), { mode: 'issue', settings, client: a }).fields.due_date, '2027-01-27')
})
