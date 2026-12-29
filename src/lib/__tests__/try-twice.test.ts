// Money, hours, a client or a project whose answer got lost on the way back: the row is stored, the page reads „Load
// failed“, and the owner presses the button again. Nothing may be stored twice (lib/utils/try-ids.ts, lib/services).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase, type Op } from '@/lib/__tests__/fake-supabase'
import { isUuid } from '@/lib/auth'
import { makeT } from '@/lib/i18n'
import { timerEntryId } from '@/lib/projects'
import { quickClientPayload, saveClient } from '@/lib/services/clients'
import { insertPayments, recordInvoicePayments, recordRefund, type NewPayment } from '@/lib/services/payments'
import { projectRow, saveExpense, saveProject, saveTimeEntry } from '@/lib/services/projects'
import { tryIds } from '@/lib/utils/try-ids'

type Row = Record<string, unknown>
const LOST = { code: '', message: 'TypeError: Load failed' }

// Tables with a primary key; `lose` answers of an insert get lost after the row was stored
function database(lose = 1) {
  const tables: Record<string, Row[]> = {}
  let made = 0
  const meets = (row: Row, op: Op) => op.filters.every(([name, column, value]) =>
    name === 'eq' ? row[column as string] === value : name === 'is' ? (row[column as string] ?? null) === value : name === 'in' ? (value as unknown[]).includes(row[column as string]) : true)
  const { client, ops } = fakeSupabase(op => {
    const table = (tables[op.table] ??= [])
    if (op.action === 'insert') {
      const rows = [op.values].flat().map(v => ({ id: `made-${++made}`, ...(v as Row) }))
      if (rows.some(r => table.some(t => t.id === r.id || (t.import_ref && t.import_ref === (r as Row).import_ref)))) return { error: { code: '23505', message: 'duplicate key' } }
      table.push(...rows)
      return op.table !== 'document_events' && lose-- > 0 ? { error: LOST } : { data: rows }
    }
    const rows = table.filter(row => meets(row, op))
    if (op.action === 'update') rows.forEach(row => Object.assign(row, op.values))
    return { data: op.table === 'documents' ? [{ id: 'd1' }] : rows }
  })
  return { client, ops, stored: (table: string) => tables[table] ?? [] }
}

const typed = (amount: number, kind: NewPayment['kind'] = 'payment'): NewPayment => ({ date: '2026-12-28', amount, note: null, kind, method: 'bank', reference: null })
const invoice = { id: 'd1', status: 'sent', total: 1200, payments: [] }

test('„Erfassen“ pressed again after a lost answer finds the payment and records no second one', async () => {
  for (const rows of [[typed(1200)], [typed(1200), typed(40, 'fee')]]) {
    const db = database(), tries = tryIds()
    const first = await recordInvoicePayments(db.client, invoice, tries.give(rows, []))
    assert.deepEqual([first.error, first.added, db.stored('payments').length], [LOST, [], rows.length])
    const again = await recordInvoicePayments(db.client, invoice, tries.give(rows, []))
    // As if the first answer had come: recorded, in the history once, the invoice paid
    assert.deepEqual([again.error, again.added, again.settled], [null, db.stored('payments'), true])
    assert.equal(db.stored('payments').length, rows.length)
    assert.deepEqual(db.stored('document_events').map(e => e.type), [...rows.map(() => 'payment_added'), 'status_changed'])
  }
})

test('the same amount on the same day a second time is another payment once the first is known to be stored', async () => {
  const db = database(0), tries = tryIds()
  await insertPayments(db.client, tries.give([typed(500)], []).map(row => ({ document_id: 'd1', ...row })))
  tries.stored()
  await insertPayments(db.client, tries.give([typed(500)], []).map(row => ({ document_id: 'd1', ...row })))
  assert.equal(db.stored('payments').length, 2)
  // Its answer got lost, but the page was loaded anew and lists it by now
  const lost = tries.give([typed(700)], [])
  assert.deepEqual(tries.give([typed(700)], [{ id: 'other' }]), lost)
  assert.notDeepEqual(tries.give([typed(700)], lost), lost)
  // Something else typed is something else
  assert.notEqual(tries.give([typed(701)], [])[0].id, tries.give([typed(700)], [])[0].id)
})

test('a payment is not taken for stored when it is not', async () => {
  const [row] = tryIds().give([typed(500)], [])
  // Refused for another reason, or a bank transaction imported before: the error is said as it was
  const refused = fakeSupabase(op => (op.action === 'insert' ? { error: { code: '42501', message: 'row-level security' } } : { data: [row] }))
  assert.equal((await insertPayments(refused.client, [{ document_id: 'd1', ...row }])).error?.code, '42501')
  const db = database(0), bank = { document_id: 'd1', ...typed(500), import_ref: 'line-1' }
  assert.equal((await insertPayments(db.client, [bank], { imported: true })).error, null)
  assert.equal((await insertPayments(db.client, [bank], { imported: true })).error?.code, '23505')
  assert.equal(db.stored('payments').length, 1)
})

test('a refund whose answer got lost is recorded once', async () => {
  const db = database(), tries = tryIds(), refund = { date: '2026-12-28', amount: 90, method: 'bank' as const, reference: null, note: null }
  assert.equal((await recordRefund(db.client, 'c1', tries.give([refund], [])[0])).error, LOST)
  const { refund: row, error } = await recordRefund(db.client, 'c1', tries.give([refund], [])[0])
  assert.deepEqual([error, [row]], [null, db.stored('payments')])
  assert.deepEqual(db.stored('document_events').map(e => [e.type, (e.detail as Row).kind, 'id' in (e.detail as Row)]), [['payment_added', 'refund', false]])
})

test('a refund stored before the final invoice was issued counts as recorded, any other is refused from then on', async () => {
  const db = database(), refund = { date: '2026-12-28', amount: 90, method: 'bank' as const, reference: null, note: null }
  const [typedOnce] = tryIds().give([refund], [])
  assert.equal((await recordRefund(db.client, 'c1', typedOnce)).error, LOST)
  const LOCKED = { code: 'MI022', message: 'deducted on final invoice RE-2026-0043' }
  const later = fakeSupabase(op => (op.table !== 'payments' ? { data: [] } : op.action === 'insert' ? { error: LOCKED }
    : { data: db.stored('payments').filter(p => op.filters.some(([, , ids]) => (ids as unknown[]).includes(p.id))) }))
  assert.deepEqual(await recordRefund(later.client, 'c1', typedOnce), { refund: db.stored('payments')[0], error: null })
  assert.deepEqual(later.ops.filter(op => op.table === 'document_events').map(op => (op.values as Row).type), ['payment_added'])
  // Another refund, and one without an id (Claude's)
  for (const other of [tryIds().give([refund], [])[0], refund]) assert.deepEqual(await recordRefund(later.client, 'c1', other), { refund: null, error: LOCKED })
})

test('hours and a project expense saved again after a lost answer are one entry, as typed last', async () => {
  for (const [table, save, first, last] of [
    ['time_entries', saveTimeEntry, { project_id: 'p1', date: '2026-12-28', minutes: 60, description: '', billable: true }, { minutes: 90, description: 'Startseite' }],
    ['project_expenses', saveExpense, { project_id: 'p1', date: '2026-12-28', description: 'Zug', net_amount: 40, vat_rate: 10 as const, billable: true, markup_percent: null }, { description: 'Zug nach Graz' }],
  ] as const) {
    const db = database(), newId = crypto.randomUUID()
    const write = (row: object) => (save as (...args: unknown[]) => Promise<Record<string, unknown>>)(db.client, row, undefined, newId)
    assert.equal((await write(first)).error, LOST)
    const again = await write({ ...first, ...last })
    assert.equal(again.error, null)
    assert.deepEqual(db.stored(table), [{ id: newId, ...first, ...last }])
    assert.deepEqual(again.entry ?? again.expense, db.stored(table)[0])
    // Billed meanwhile: it stays as it was billed
    db.stored(table)[0].invoiced_document_id = 'd9'
    const billed = await write({ ...first, description: 'later' })
    assert.deepEqual([billed.error, billed.entry ?? billed.expense ?? null, db.stored(table).length], [null, null, 1])
    assert.equal(db.stored(table)[0].description, last.description)
  }
})

test('what another device has changed in the row a lost try stored stays, except where something else is typed now', async () => {
  for (const [table, save, first, elsewhere, corrected] of [
    ['clients', saveClient, { company: 'Gamma', email: '', payment_days: null }, { email: 'office@gamma.example', payment_days: 30 }, { company: 'Gamma GmbH' }],
    ['projects', saveProject, { name: 'Podcast', hourly_rate: 90, notes: null }, { hourly_rate: 120, notes: 'Vertrag' }, { name: 'Podcast 2027' }],
    ['time_entries', saveTimeEntry, { minutes: 90, description: 'Schnitt', billable: true }, { minutes: 150, billable: false }, { description: 'Schnitt und Ton' }],
    ['project_expenses', saveExpense, { net_amount: 80, description: 'Zug', billable: true }, { net_amount: 88 }, { description: 'Zug nach Graz' }],
  ] as [string, unknown, Row, Row, Row][]) {
    const db = database(), offline = fakeSupabase(() => ({ error: LOST })).client, newId = crypto.randomUUID()
    const write = async (row: Row, to: unknown = db.client) => {
      const { error, id, client, entry, expense } = await (save as (...args: unknown[]) => Promise<Row>)(to, row, undefined, newId)
      return error ?? id ?? ((client ?? entry ?? expense) as Row).id
    }
    assert.equal(await write(first), LOST)
    Object.assign(db.stored(table)[0], elsewhere)
    assert.equal(await write(first), newId, table)
    assert.deepEqual(db.stored(table), [{ id: newId, ...first, ...elsewhere }])
    // A correction whose first try never arrived is still to be written, and so is what was typed at first after it
    assert.equal(await write({ ...first, ...corrected }, offline), LOST)
    for (const [typed, now] of [[{ ...first, ...corrected }, corrected], [first, {}]]) {
      assert.equal(await write(typed), newId, table)
      assert.deepEqual(db.stored(table), [{ id: newId, ...first, ...elsewhere, ...now }])
    }
  }
})

test('hours and a project expense billed after a lost answer count as saved when the same is saved again', async () => {
  for (const [table, save, row] of [
    ['time_entries', saveTimeEntry, { project_id: 'p1', date: '2026-12-28', minutes: 60, description: '', billable: true }],
    ['project_expenses', saveExpense, { project_id: 'p1', date: '2026-12-28', description: 'Zug', net_amount: 40, vat_rate: 10, billable: true, markup_percent: null }],
  ] as [string, unknown, Row][]) {
    const db = database(), newId = crypto.randomUUID()
    const write = () => (save as (...args: unknown[]) => Promise<Row>)(db.client, row, undefined, newId)
    assert.equal((await write()).error, LOST)
    db.stored(table)[0].invoiced_document_id = 'd9'
    const { error, entry, expense } = await write()
    assert.deepEqual([error, entry ?? expense], [null, { id: newId, ...row, invoiced_document_id: 'd9' }])
    assert.equal(db.stored(table).length, 1)
  }
})

test('a timer stopped again after a lost answer makes its one entry longer and leaves its text', async () => {
  const project = '7f4a1c2e-90ab-4cde-8f01-23456789abcd', startedAt = Date.parse('2026-12-28T09:00:00Z')
  const id = timerEntryId(project, startedAt)
  assert.ok(isUuid(id), id)
  assert.equal(new Set([id, timerEntryId(project, startedAt), timerEntryId(project, startedAt + 1), timerEntryId(project.replace('7', '8'), startedAt)]).size, 3)
  const db = database()
  await saveTimeEntry(db.client, { project_id: project, date: '2026-12-28', minutes: 60 }, undefined, id)
  db.stored('time_entries')[0].description = 'typed on the project page'
  await saveTimeEntry(db.client, { project_id: project, date: '2026-12-28', minutes: 65 }, undefined, id)
  assert.deepEqual(db.stored('time_entries').map(e => [e.minutes, e.description]), [[65, 'typed on the project page']])
  // Unticked meanwhile, it stays unbillable even when the page was loaded anew, which knows of no earlier stop: the timer
  // leaves that column to the database
  assert.match(readFileSync(join(import.meta.dirname, '../../../supabase/schema.sql'), 'utf8'), /create table time_entries \([^;]*?\n\s*billable\s+boolean not null default true,/)
})

test('a timer stopped again when its entry is billed by now says which time is not logged', async () => {
  const db = database(), id = timerEntryId('7f4a1c2e-90ab-4cde-8f01-23456789abcd', Date.parse('2026-12-28T10:00:00Z'))
  const stop = (minutes: number) => saveTimeEntry(db.client, { project_id: 'p1', date: '2026-12-28', minutes }, undefined, id)
  await stop(60)
  db.stored('time_entries')[0].invoiced_document_id = 'd9'
  assert.deepEqual([await stop(120), db.stored('time_entries').map(e => e.minutes)], [{ entry: null, error: null }, [60]])
  // The timer is gone by then, so the owner reads the time it had
  assert.match(readFileSync(join(import.meta.dirname, '../../components/projects/ProjectTimer.tsx'), 'utf8'),
    /if \(!data\) \{ toast\.warning\(t\('projects\.timer\.billed', \{ duration: formatDuration\(minutes\) \}\), \{ duration: 8000 \}\); return \}/)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('projects.timer.billed', { duration: '2:00' })), [
    '2:00 h nicht erfasst: Ein Teil davon ist schon verrechnet. Den Rest mit „Zeit erfassen“ nachtragen.', '2:00 h not logged: part of it is billed already. Add the rest with “Log time”.',
  ])
  // The button the sentence names
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('projects.logTime')), ['Zeit erfassen', 'Log time'])
})

test('a client and a project saved again after a lost answer are one, as typed last', async () => {
  const who = (name: string) => quickClientPayload({ name, company: '', email: '', country: 'AT', vatId: '', tax: 'at_vat', language: 'de' })
  const what = (name: string) => projectRow({ client_id: 'c1', name, status: 'active', hourly_rate: null, budget_hours: null, budget_amount: null, notes: '' })
  const newId = crypto.randomUUID()
  const clients = database()
  assert.equal((await saveClient(clients.client, who('Berta'), undefined, newId)).error, LOST)
  const client = await saveClient(clients.client, who('Berta Beispiel'), undefined, newId)
  assert.deepEqual([client.error, [client.client]], [null, clients.stored('clients')])
  assert.deepEqual(clients.stored('clients').map(c => [c.id, c.name]), [[newId, 'Berta Beispiel']])
  const projects = database()
  assert.equal((await saveProject(projects.client, what('Podcast'), undefined, newId)).error, LOST)
  assert.deepEqual(await saveProject(projects.client, what('Podcast 2027'), undefined, newId), { id: newId, error: null })
  assert.deepEqual(projects.stored('projects').map(p => [p.id, p.name]), [[newId, 'Podcast 2027']])
  // Refused by another unique column: said as it was, nothing is taken for stored
  const taken = fakeSupabase(op => (op.action === 'insert' ? { error: { code: '23505', message: 'clients_client_number_key' } } : { data: [] }))
  const refused = await saveClient(taken.client, who('Clara'), undefined, newId)
  assert.deepEqual([refused.client, refused.error?.code], [null, '23505'])
})

test('the pages give what is typed its id, and forget it once it is stored', () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, '../../components', path), 'utf8')
  const panel = read('layout/PaymentPanel.tsx'), refunds = read('layout/CreditNoteSettlement.tsx')
  assert.match(panel, /recordInvoicePayments\(supabase, \{[^}]*\}, tries\.give\(rows, payments\), /)
  assert.match(panel, /if \(error\) \{ toast\.error\(dbErrorMessage\(t, error\)\); return false \}\n\s*tries\.stored\(\)/)
  assert.match(refunds, /const \[row\] = tries\.give\(\[\{ date, amount: amt, .*\}\], refunds\)/)
  assert.match(refunds, /if \(error\) \{ toast\.error\(dbErrorMessage\(t, error\)\); return \}\n\s*tries\.stored\(\)/)
  for (const [path, call] of [['TimeEntryDialog', 'saveTimeEntry(supabase, row, entry?.id, newId)'], ['ExpenseDialog', 'saveExpense(supabase, expenseRow(projectId, values), expense?.id, newId)']]) {
    const dialog = read(`projects/${path}.tsx`)
    assert.ok(dialog.includes(call) && dialog.includes('const [newId] = useState(() => crypto.randomUUID())'), path)
  }
  // The question about a client with the same address does not mean the one a lost try stored
  const form = read('forms/ClientForm.tsx'), quick = read('forms/builder/QuickAddClient.tsx'), project = read('projects/ProjectDialog.tsx')
  assert.ok(form.includes('}, client?.id ?? newId)') && form.includes('saveClient(supabase, payload, undefined, newId)'))
  assert.match(quick, /findDuplicateClients\(supabase, \{.*\}, newId\)[^]*saveClient\(supabase, quickClientPayload\(\{.*\}\), undefined, newId\)/)
  assert.match(quick, /setDuplicates\(null\)\n\s*setNewId\(crypto\.randomUUID\(\)\)/)
  assert.ok(project.includes('saveProject(supabase, row, undefined, newId)'))
  assert.match(read('projects/ProjectTimer.tsx'), /saveTimeEntry\(supabase, \{ project_id: projectId, date, minutes \}, undefined, timerEntryId\(projectId, startedAt\)\)/)
})
