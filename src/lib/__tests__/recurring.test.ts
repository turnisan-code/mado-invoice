// Recurring invoices bill whole periods up to their end date. In arrears an invoice is dated the day after its
// period, so the last one may be dated the day after the end date. The generator runs day by day on tables in memory;
// the editor's preview, the list, the bulk issue and Claude's connector go by the same rule. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { RecurringSchedule } from '@/types'
import { buildEInvoice } from '@/lib/einvoice/common'
import { toEbInterface } from '@/lib/einvoice/ebinterface'
import { toUbl } from '@/lib/einvoice/ubl'
import { makeT } from '@/lib/i18n'
import { scheduleStopped } from '@/lib/mcp/recurring'
import { DRAFT_TOOLS } from '@/lib/mcp/tools/drafts'
import { READ_TOOLS } from '@/lib/mcp/tools/read'
import type { ToolContext } from '@/lib/mcp/types'
import { buildInvoiceLines } from '@/lib/projects'
import { draftPayload, duplicateDocument, saveDraft } from '@/lib/services/drafts'
import { listRecurringSchedules } from '@/lib/services/queries'
import { today } from '@/lib/utils/document'
import { issueProblems } from '@/lib/utils/issue-checks'
import {
  defaultNextDate, definitionStartingOn, dismissUnbilled, generateDueSchedules, isUpcomingPeriodDate, notBilled, ownPeriod, pastEnd, planNextPeriod, planOf, rangeText, saveScheduleEdit, scheduleState, shiftDays, todayIsPeriodDate,
  type CoveredPeriod, type GenerateResult, type ScheduleState,
} from '@/lib/utils/recurring'
import { besideOthers, billedTwice, billedUpTo, formDefinition, gapToSay, newSchedule, readTemplate, sameName, startingOn, twiceText, validateSchedule, type OtherSchedule, type ScheduleFormValues } from '@/components/recurring/schedule-form'
import { initialForm, type FormState } from '@/components/forms/builder/model'
import { fakeSupabase, selected, type Answer, type Op } from './fake-supabase'

type Row = Record<string, unknown>

const schedule = (over: Partial<RecurringSchedule>): RecurringSchedule => ({
  id: 's1', created_at: '2026-09-01T08:00:00Z', source_document_id: 'template', name: 'Betreuung', interval: 'monthly', anchor_day: 1,
  next_date: '2026-10-01', end_date: null, active: true, in_advance: false, mode: 'draft', last_generated_at: null, last_document_id: null, unbilled: [], ...over,
})

// The template of a schedule, unless it is cancelled
const uncancelled = { status: 'sent' }

// As the list, the invoice page and Claude name it
const stateOf = (s: RecurringSchedule, covered: readonly CoveredPeriod[] = [], source = uncancelled) => scheduleState(s, planOf(s, covered, source))

// What becomes of a run's request number `n`: `land` carries it out and gives its answer
type Hook = (n: number, land: () => Answer) => Answer | Promise<Answer>
const down: Answer = { error: { message: 'down' } }

// The tables a run reads and writes: filters, the columns a select names, one invoice per schedule and date
// (documents_recurring_period_key), an invoice's lines gone with it. `lines`: the template's
function world(s: Partial<RecurringSchedule>, invoices: Row[] = [], lines: Row[] = []) {
  const tables: Record<string, Row[]> = {
    settings: [{ default_payment_days: 14 }],
    recurring_schedules: [{ ...schedule(s) }],
    documents: [{ id: 'template', status: 'sent', client_id: 'k1', clients: { payment_days: null } }, ...invoices],
    document_items: lines.map((l, i) => ({ id: `l${i}`, document_id: 'template', sort_order: i, ...l })),
    clients: [{ id: 'k1' }],
  }
  const linesOf = (id: unknown) => tables.document_items.filter(l => l.document_id === id)
  const fits = (row: Row, [name, column, value, other]: Op['filters'][number]) => {
    const cell = row[column as string] ?? null
    switch (name) {
      // An empty cell equals nothing: it is found with is(null)
      case 'eq': return cell !== null && cell === value
      case 'is': return cell === value
      case 'in': return (value as unknown[]).includes(cell)
      case 'not': return value === 'is' ? cell !== other : assert.fail(`not ${value}`)
      case 'lte': return cell !== null && String(cell) <= String(value)
      case 'gte': return cell !== null && String(cell) >= String(value)
      case 'order': case 'limit': case 'range': return true
      default: return assert.fail(name)
    }
  }
  // The schedules' own invoices in a select, in the order and number asked for (listRecurringSchedules)
  const withInvoices = (op: Op) => (row: Row) => {
    const asked = (name: string) => op.filters.find(f => f[0] === name && (f[2] as Row | undefined)?.referencedTable === 'documents') ?? assert.fail(name)
    const [, column, { ascending }] = asked('order') as [string, string, { ascending: boolean }]
    const list = tables.documents.filter(d => d.recurring_schedule_id === row.id).sort((a, b) => String(a[column]).localeCompare(String(b[column])))
    return { ...row, documents: (ascending ? list : list.reverse()).slice(0, asked('limit')[1] as number) }
  }
  let meanwhile = () => {}
  let failing: ((op: Op) => boolean) | null = null
  // Runs start at 6:00, their invoices are made then
  let clock = Date.UTC(2026, 9, 1, 6)
  const answer = (op: Op): Answer => {
    if (failing?.(op)) { failing = null; return down }
    const rows = tables[op.table] ?? assert.fail(op.table)
    // A run reads its schedule first, then the template
    if (op.columns?.includes('clients(')) meanwhile()
    const values = op.values as Row
    const taken = (id: unknown, row?: Row) => rows.some(r => r !== row && r.recurring_schedule_id === id && r.date === values.date)
    const double = { error: { code: '23505', message: 'documents_recurring_period_key' } }
    if (op.table === 'document_items') {
      assert.equal(op.action, 'insert')
      const list = op.values as Row[]
      if (!list.every(l => tables.documents.some(d => d.id === l.document_id))) return { error: { code: '23503', message: 'document_items_document_id_fkey' } }
      rows.push(...list)
      return {}
    }
    if (op.action === 'insert') {
      if (taken(values.recurring_schedule_id)) return double
      const row: Row = { id: `d${rows.length}`, created_at: new Date(clock + rows.length).toISOString(), ...values }
      rows.push(row)
      return { data: { id: row.id } }
    }
    const found = rows.filter(row => op.filters.every(f => fits(row, f)))
    if (op.action === 'delete') {
      assert.ok(op.filters.some(([name, column]) => name === 'eq' && column === 'id'), 'a deletion of every row')
      assert.ok(found.every(d => !d.number), 'an issued invoice is deleted')
      for (const d of found) tables.document_items = tables.document_items.filter(l => l.document_id !== d.id)
      tables[op.table] = rows.filter(row => !found.includes(row))
      return { data: op.returning ? selected({ ...op, columns: op.returning }, found) : null }
    }
    if (op.action === 'update') {
      assert.ok(op.filters.some(([name, column]) => name === 'eq' && column === 'id'), 'an update of every row')
      if (values.date && found.some(row => taken(row.recurring_schedule_id, row))) return double
      for (const row of found) Object.assign(row, values)
    }
    // Copies: a run doesn't see what changes after it read a row
    const out = selected(op, found).map(op.columns?.includes('documents!documents_recurring_schedule_id_fkey(') ? withInvoices(op) : row => ({ ...row }))
    if (op.columns?.includes('document_items(')) out.forEach((row, i) => { row.document_items = linesOf(found[i].id).map(l => ({ ...l })) })
    return { data: op.single ? out[0] ?? null : out }
  }
  const { client } = fakeSupabase(answer)
  // What a save of the editor or of Claude writes the lines with
  Object.assign(client, { rpc: async (_: string, { p_document_id, p_items }: { p_document_id: string; p_items: Row[] }) => {
    tables.document_items = [...tables.document_items.filter(l => l.document_id !== p_document_id), ...p_items.map(l => ({ ...l, document_id: p_document_id }))]
    return { error: null }
  } })
  const issued: string[] = []
  // As issueDocument does it: the number is taken once, a second try finds it
  let refused = false
  const issue = async (db: SupabaseClient, id: string) => {
    const { data: doc, error } = await db.from('documents').select('number').eq('id', id).maybeSingle()
    if (error) throw new Error(error.message)
    if (refused) throw new Error('no items')
    if (!doc!.number) {
      const { error } = await db.from('documents').update({ number: `R-${id}`, status: 'sent' }).eq('id', id)
      if (error) throw new Error(error.message)
    }
    if (!issued.includes(id)) issued.push(id)
    return { snapshotError: null, driveError: null }
  }
  const run = async (day: string, force = false, hook?: Hook, minutes = 0): Promise<GenerateResult> => {
    let n = 0
    const { now } = Date
    clock = Date.parse(`${day}T06:00:00Z`) + minutes * 60_000
    Date.now = () => clock
    try {
      return await generateDueSchedules(hook ? fakeSupabase(op => hook(n++, () => answer(op))).client : client, day, {
        scheduleId: force ? 's1' : undefined, force, t: makeT('de'), issue,
      })
    } finally { Date.now = now }
  }
  // As the cron does
  const daily = async (from: string, to: string) => { for (let day = from; day <= to; day = shiftDays(day, 1)) await run(day) }
  const row = () => tables.recurring_schedules[0] as unknown as RecurringSchedule
  const own = () => tables.documents.filter(d => d.recurring_schedule_id === 's1')
  const covered = () => own().map(d => ({ start: d.service_date, end: d.service_date_end }) as CoveredPeriod)
  return {
    client, run, daily, issued, row, covered,
    state: () => stateOf(row(), covered(), tables.documents[0] as { status: string }),
    set: (over: Partial<RecurringSchedule>) => { Object.assign(tables.recurring_schedules[0], over) },
    setTemplate: (over: Row) => { Object.assign(tables.documents[0], over) },
    // In the editor, once a run has read the schedule
    editDuringRuns: (over: Partial<RecurringSchedule>) => { meanwhile = () => { Object.assign(tables.recurring_schedules[0], over) } },
    billed: () => own().map(d => `${d.date}: ${d.service_date} – ${d.service_date_end}`),
    invoices: own,
    linesOf,
    lines: () => own().map(d => linesOf(d.id).map(l => l.description).join(', ')),
    failOnce: (at: (op: Op) => boolean) => { failing = at },
    refuseIssuing: () => { refused = true },
    clientFromClaude: () => { tables.clients[0].mcp_written_at = '2026-09-20T08:00:00Z' },
    // The invoice the list names as the last one, by its service period
    last: async () => {
      const [listed] = await listRecurringSchedules(client)
      const last = tables.documents.find(d => d.id === listed.last?.id)
      assert.equal(listed.last_generated_at, last?.created_at ?? null)
      return last?.service_date_end ?? null
    },
    deleteNewest: () => { tables.documents.splice(tables.documents.indexOf(own().at(-1)!), 1) },
  }
}

const firsts = ['2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01']
const [sep, oct, nov, dec] = ['2026-10-01: 2026-09-01 – 2026-09-30', '2026-11-01: 2026-10-01 – 2026-10-31', '2026-12-01: 2026-11-01 – 2026-11-30', '2027-01-01: 2026-12-01 – 2026-12-31']
const jan = '2027-02-01: 2027-01-01 – 2027-01-31'
const ahead = ['2026-10-01: 2026-10-01 – 2026-10-31', '2026-11-01: 2026-11-01 – 2026-11-30', '2026-12-01: 2026-12-01 – 2026-12-31']

test('every period up to the end date is billed, and none after it', async () => {
  for (const [name, over, billed] of [
    ['in arrears, to the last day of December', { end_date: '2026-12-31' }, [sep, oct, nov, dec]],
    ['in arrears, a day later', { end_date: '2027-01-01' }, [sep, oct, nov, dec]],
    ['in arrears, a day before December is over', { end_date: '2026-12-30' }, [sep, oct, nov]],
    ['in arrears, in the middle of December', { end_date: '2026-12-15' }, [sep, oct, nov]],
    ['in arrears, to the last day of its first period', { end_date: '2026-09-30' }, [sep]],
    ['in advance, to the last day of December', { end_date: '2026-12-31', in_advance: true }, ahead],
    ['in advance, in the middle of December: it is billed on its first day', { end_date: '2026-12-15', in_advance: true }, ahead],
    ['in advance, to the first day of December', { end_date: '2026-12-01', in_advance: true }, ahead],
    ['in advance, to the last day of November', { end_date: '2026-11-30', in_advance: true }, ahead.slice(0, 2)],
    ['every quarter, in arrears', { interval: 'quarterly', end_date: '2026-12-31' }, ['2026-10-01: 2026-07-01 – 2026-09-30', '2027-01-01: 2026-10-01 – 2026-12-31']],
    ['every half-year, in arrears', { interval: 'half_yearly', next_date: '2027-01-01', end_date: '2026-12-31' }, ['2027-01-01: 2026-07-01 – 2026-12-31']],
    ['every year, in arrears', { interval: 'yearly', next_date: '2027-01-01', end_date: '2026-12-31' }, ['2027-01-01: 2026-01-01 – 2026-12-31']],
    ['every week, in arrears', { interval: 'weekly', next_date: '2026-12-07', anchor_day: 7, end_date: '2026-12-20' },
      ['2026-12-07: 2026-11-30 – 2026-12-06', '2026-12-14: 2026-12-07 – 2026-12-13', '2026-12-21: 2026-12-14 – 2026-12-20']],
    ['from the 31st, in arrears', { next_date: '2026-10-31', anchor_day: 31, end_date: '2026-12-30' },
      ['2026-10-31: 2026-09-30 – 2026-10-30', '2026-11-30: 2026-10-31 – 2026-11-29', '2026-12-31: 2026-11-30 – 2026-12-30']],
  ] as [string, Partial<RecurringSchedule>, string[]][]) {
    // Run every day
    const daily = world(over)
    await daily.daily('2026-10-01', '2027-04-01')
    assert.deepEqual(daily.billed(), billed, name)
    assert.equal(daily.state(), 'ended', name)
    // and once, after months without a run
    const late = world(over)
    await late.run('2027-04-01')
    assert.deepEqual(late.billed(), billed, `${name}, run late`)
    assert.equal(late.state(), 'ended', `${name}, run late`)
    // As the editor said before
    const plan = planNextPeriod(schedule(over), [], '2027-04-01')
    assert.deepEqual([plan.ended, plan.due], [false, billed.length], name)
  }
})

test('without an end date it goes on', async () => {
  const w = world({})
  for (const day of firsts) await w.run(day)
  assert.deepEqual(w.billed().slice(0, 5), [sep, oct, nov, dec, jan])
  assert.equal(w.state(), 'active')
})

test('it is active until its last invoice is there, and ended from then on', async () => {
  const w = world({ end_date: '2026-12-31' })
  const states: string[] = []
  for (const day of firsts.slice(0, 5)) { await w.run(day); states.push(`${w.state()}, next ${w.row().next_date}`) }
  assert.deepEqual(states, ['active, next 2026-11-01', 'active, next 2026-12-01', 'active, next 2027-01-01', 'ended, next 2027-02-01', 'ended, next 2027-02-01'])
  assert.equal(planNextPeriod(w.row(), w.covered()).ended, true)
})

test('the list names the newest invoice, also of a run that stopped right after it, and after one is deleted', async () => {
  for (const [name, at] of [
    ['its days not read', op => !!op.columns?.startsWith('recurring_schedule_id')],
    ['the schedule not moved on', op => op.table === 'recurring_schedules' && op.action === 'update'],
  ] as [string, (op: Op) => boolean][]) {
    const w = world({ next_date: '2026-12-01', end_date: '2026-12-31' })
    assert.equal(await w.last(), null, name)
    await w.run('2026-12-01')
    assert.equal(await w.last(), '2026-11-30', name)
    w.failOnce(at)
    await w.daily('2027-01-01', '2027-01-03')
    assert.deepEqual([w.billed(), w.state(), await w.last()], [[nov, dec], 'ended', '2026-12-31'], name)
    w.deleteNewest()
    assert.equal(await w.last(), '2026-11-30', name)
  }
  // The end date moved while its last invoice is made
  const w = world({ next_date: '2026-12-01', end_date: '2026-12-31' })
  await w.run('2026-12-01')
  w.editDuringRuns({ end_date: '2026-11-30' })
  await w.run('2027-01-01')
  assert.deepEqual([w.billed(), w.state(), await w.last()], [[nov, dec], 'ended', '2026-12-31'])
  // The one made last, whatever its date
  const back = world({ next_date: '2026-12-01' }, [{ id: 'x', recurring_schedule_id: 's1', created_at: '2026-09-15T08:00:00Z', date: '2027-06-01', service_date: '2027-05-01', service_date_end: '2027-05-31' }])
  await back.run('2026-12-01')
  assert.equal(await back.last(), '2026-11-30')
})

test('„Jetzt erstellen“ makes the last invoice ahead of its day, and none after it', async () => {
  const w = world({ end_date: '2026-12-31', next_date: '2027-01-01' })
  await w.run('2026-12-20', true)
  assert.deepEqual(w.billed(), [dec])
  assert.equal(w.row().active, false)
  w.set({ active: true })
  await w.run('2026-12-20', true)
  assert.deepEqual(w.billed(), [dec])
  assert.equal(w.state(), 'ended')
})

test('the end date moved while a run is at its last invoice, or past it: the schedule goes on', async () => {
  for (const [name, over, billed] of [
    ['its last invoice', { end_date: '2026-11-30' }, [nov, dec]],
    ['the same in advance', { end_date: '2026-12-31', in_advance: true }, [ahead[2], '2027-01-01: 2027-01-01 – 2027-01-31']],
    ['no invoice left', { end_date: '2026-10-31' }, [nov, dec]],
  ] as [string, Partial<RecurringSchedule>, string[]][]) {
    const w = world({ next_date: '2026-12-01', ...over })
    w.editDuringRuns({ end_date: '2027-06-30' })
    await w.run('2026-12-01')
    assert.equal(w.state(), 'active', name)
    await w.daily('2026-12-02', '2027-01-01')
    assert.deepEqual(w.billed(), billed, name)
  }
  // Or its next date, or billing in advance, while a run finds no invoice left
  for (const over of [{ next_date: '2026-11-01' }, { in_advance: false }]) {
    const w = world({ next_date: '2026-12-01', end_date: '2026-11-30', in_advance: true })
    w.editDuringRuns(over)
    await w.run('2026-12-01')
    assert.equal(w.state(), 'active', JSON.stringify(over))
  }
  // Moved forward while a run catches up: it stops there
  const w = world({ interval: 'weekly', next_date: '2026-12-07', anchor_day: 7 })
  w.editDuringRuns({ end_date: '2026-12-06' })
  await w.run('2027-01-20')
  await w.run('2027-01-21')
  assert.deepEqual([w.billed(), w.state()], [['2026-12-07: 2026-11-30 – 2026-12-06'], 'ended'])
})

// Claude's tools, with one schedule, its template and the periods its invoices cover
const template = '00000000-0000-4000-8000-000000000001'
function claude(over: Partial<RecurringSchedule>, covered: CoveredPeriod[] = [], number: string | null = 'R-1', status = number ? 'sent' : 'draft') {
  const row = schedule({ source_document_id: template, ...over })
  const doc = { id: template, type: 'invoice', number, status, date: '2026-09-15', client_id: 'k1', currency: 'EUR', tax_treatment: 'at_vat', document_items: [], payments: [], clients: { id: 'k1', name: 'Anna Beispiel', company: null } }
  const invoices = covered.map((c, i) => ({ id: `d${i}`, recurring_schedule_id: 's1', service_date: c.start, service_date_end: c.end }))
  const { client } = fakeSupabase(op => {
    if (op.table === 'recurring_schedules') return { data: op.single ? selected(op, [row])[0] : [{ ...row, documents: [] }] }
    if (op.table === 'documents') return { data: op.single ? doc : op.columns?.startsWith('recurring_schedule_id') ? invoices : selected(op, [doc]) }
    return { data: op.single ? null : [] }
  })
  return toolsOn(client)
}

function toolsOn(client: SupabaseClient) {
  const ctx = { supabase: client, settings: async () => ({}), t: makeT('en'), deadline: Date.now() + 60_000, grant: { scopes: ['mado:read'] } } as unknown as ToolContext
  return async <T>(tool: string, args: object = {}): Promise<T> => (await [...READ_TOOLS, ...DRAFT_TOOLS].find(t => t.name === tool)!.run(args as never, ctx)).data as T
}

test('active, paused or ended: the same in the schedule list, on the invoice page and for Claude', async () => {
  const [o, n, d] = [{ start: '2026-10-01', end: '2026-10-31' }, { start: '2026-11-01', end: '2026-11-30' }, { start: '2026-12-01', end: '2026-12-31' }]
  for (const [name, over, covered, expected] of [
    ['going on', {}, [o, n], 'active'],
    ['December still to bill', { end_date: '2026-12-31' }, [o, n], 'active'],
    ['December billed already', {}, [o, n, d], 'active'],
    ['paused', { active: false }, [o, n], 'paused'],
    ['paused, December still to bill', { active: false, end_date: '2026-12-31' }, [o, n], 'paused'],
    ['its last invoice is there', { active: false, next_date: '2027-02-01', end_date: '2026-12-31' }, [o, n, d], 'ended'],
    ['the same in advance', { active: false, end_date: '2026-12-31', in_advance: true }, [n, d], 'ended'],
    ['the same, December deleted since', { active: false, end_date: '2026-12-31', in_advance: true }, [n], 'ended'],
    ['no run has switched it off yet', { end_date: '2026-11-30' }, [o, n], 'ended'],
    ['December is in a longer invoice', { end_date: '2026-12-31' }, [o, { start: '2026-11-01', end: '2026-12-31' }], 'ended'],
    ['the same, paused', { active: false, end_date: '2026-12-31' }, [o, { start: '2026-11-01', end: '2026-12-31' }], 'ended'],
  ] as [string, Partial<RecurringSchedule>, CoveredPeriod[], string][]) {
    const s = schedule({ next_date: '2027-01-01', ...over })
    assert.equal(stateOf(s, covered), expected, name)
    const { date, period } = planNextPeriod(s, covered)
    const run = claude(s, covered)
    const { schedules: [listed] } = await run<{ schedules: { state: string; next_invoice: unknown }[] }>('list_recurring')
    assert.deepEqual([listed.state, listed.next_invoice], [expected, expected === 'ended' ? null : { date, service_period: period }], `${name}, list_recurring`)
    const { recurring_template } = await run<{ recurring_template: { state: string; next_invoice: unknown } }>('get_document', { id: template })
    assert.deepEqual([recurring_template.state, recurring_template.next_invoice], [expected, listed.next_invoice], `${name}, get_document`)
  }
})

test('a cancelled template stops its schedule: said at once, still after the run that switches it off, and never „Pausiert“', async () => {
  const cancelled = { status: 'cancelled' }
  const [o, n] = [{ start: '2026-10-01', end: '2026-10-31' }, { start: '2026-11-01', end: '2026-11-30' }]
  // The list as it reads its rows, with the word it shows
  const listed = async (w: ReturnType<typeof world>) => {
    const [s] = await listRecurringSchedules(w.client)
    const plan = planOf(s, s.covered, s.source, '2027-03-05')
    assert.ok(!plan.ended || !plan.last)
    return [makeT('de')(`recurring.statuses.${scheduleState(s, plan)}`), plan.ended ? null : plan.date, plan.due]
  }
  const w = world({ next_date: '2026-12-01' })
  await w.run('2026-12-01')
  assert.deepEqual(await listed(w), ['Aktiv', '2027-01-01', 3])
  w.setTemplate(cancelled)
  assert.deepEqual(await listed(w), ['Gestoppt', null, 0])
  const { errors } = await w.run('2027-01-01')
  assert.deepEqual([errors.map(e => e.code), w.row().active, w.billed()], [['template_cancelled'], false, [nov]])
  assert.deepEqual(await listed(w), ['Gestoppt', null, 0])
  // Neither resuming nor an end date brings another invoice
  for (const over of [{ active: true }, { end_date: '2027-12-31' }, { active: false }]) {
    w.set(over)
    assert.deepEqual(await listed(w), ['Gestoppt', null, 0], JSON.stringify(over))
  }
  // One that had billed all up to its end was not stopped by it
  w.set({ end_date: '2026-11-30' })
  assert.deepEqual(await listed(w), ['Beendet', null, 0])
  for (const lang of ['de', 'en'] as const) for (const state of ['active', 'paused', 'ended', 'template_cancelled'] as ScheduleState[]) {
    assert.notEqual(makeT(lang)(`recurring.statuses.${state}`), `recurring.statuses.${state}`)
  }
  // Claude is told the same, and what can be done
  const stopped = ['template_cancelled', /is cancelled.*cannot be resumed.*duplicate_document it/] as const
  for (const [number, over, [state, note]] of [
    ['R-1', {}, stopped], ['R-1', { active: false }, stopped], [null, {}, stopped],
    ['R-1', { end_date: '2026-11-30' }, ['ended', /has ended.*duplicate_document its template/]],
  ] as [string | null, Partial<RecurringSchedule>, readonly [string, RegExp]][]) {
    const run = claude({ next_date: '2027-01-01', ...over }, [o, n], number, 'cancelled')
    const { schedules: [told] } = await run<{ schedules: { state: string; next_invoice: unknown; template: { status: string } }[] }>('list_recurring')
    assert.deepEqual([told.state, told.next_invoice, told.template.status], [state, null, 'cancelled'])
    const { recurring_template } = await run<{ recurring_template: { state: string; next_invoice: unknown; note: string } }>('get_document', { id: template })
    assert.deepEqual([recurring_template.state, recurring_template.next_invoice], [state, null])
    assert.match(recurring_template.note, note)
  }
})

test('before an invoice is cancelled, the schedule that copies it is named as stopping, a paused one too, unless it has ended', async () => {
  const stops = async (over: Partial<RecurringSchedule>, doc = { id: 'template', status: 'sent' }) => (await scheduleStopped(world({ next_date: '2027-01-01', ...over }).client, doc))?.name ?? null
  assert.equal(await stops({}), 'Betreuung')
  assert.equal(await stops({ end_date: '2026-12-31' }), 'Betreuung')
  assert.equal(await stops({}, { id: 'template', status: 'draft' }), 'Betreuung')
  // It couldn't be resumed any more
  assert.equal(await stops({ active: false }), 'Betreuung')
  assert.equal(await stops({ end_date: '2026-11-30' }), null)
  assert.equal(await stops({}, { id: 'another', status: 'sent' }), null)
  await assert.rejects(scheduleStopped(fakeSupabase(() => ({ error: { message: 'down' } })).client, { id: 'template', status: 'sent' }), { message: 'down' })
})

test('a schedule whose template is cancelled bills nothing more a new one of the copy would bill twice', async () => {
  const w = world({ next_date: '2026-12-01' })
  // R-1 bills December itself; the schedule bills up to November
  w.setTemplate({ number: 'R-1', service_date: '2026-12-01', service_date_end: '2026-12-31' })
  await w.run('2026-12-01')
  const said = async (values: Partial<ScheduleFormValues> = {}) =>
    besideOthers(formDefinition(form(values), null), [], await listRecurringSchedules(w.client)).map(o => [o.until, o.short, o.paused])
  assert.deepEqual(await said(), [[null, false, false]])
  w.setTemplate({ status: 'cancelled' })
  assert.deepEqual(await said(), [])
  // A month later the days since its last invoice are open
  assert.deepEqual(await said({ next_date: '2027-02-01' }), [['2026-11-30', true, false]])
  await w.run('2027-01-01')
  assert.deepEqual(await said({ next_date: '2027-02-01' }), [['2026-11-30', true, false]])
  // What it has billed stays billed
  assert.deepEqual(await said({ next_date: '2026-12-01' }), [['2026-11-30', false, false]])
})

test('Claude is told where a new price goes: into a template that is a draft, never into an issued one', async () => {
  for (const [number, says] of [[null, /the owner changes it in this draft.*applies from next_invoice on/], ['R-1', /never in this issued invoice.*with the same interval/]] as const) {
    const run = claude({ next_date: '2027-01-01' }, [], number)
    const { recurring_template } = await run<{ recurring_template: { note: string; next_invoice: unknown } }>('get_document', { id: template })
    assert.match(recurring_template.note, says)
    assert.deepEqual(recurring_template.next_invoice, { date: '2027-01-01', service_period: { start: '2026-12-01', end: '2026-12-31' } })
    // The refusal leads to that note, not to a credit note
    await assert.rejects(run('update_document', { id: template }), { code: 'MI045' })
    // Ended, neither the template nor an end date brings another invoice
    const ended = claude({ next_date: '2027-01-01', end_date: '2026-11-30' }, [], number)
    assert.match((await ended<{ recurring_template: { note: string } }>('get_document', { id: template })).recurring_template.note, /has ended.*duplicate_document its template(?!.*end date)/)
  }
})

test('today’s date is kept free for the last invoice too', async () => {
  const last = { next_date: '2026-12-01', end_date: '2026-12-31' }
  assert.equal(isUpcomingPeriodDate(schedule(last), '2027-01-01'), true)
  assert.equal(isUpcomingPeriodDate(schedule({ ...last, in_advance: true }), '2027-01-01'), false)
  assert.equal(isUpcomingPeriodDate(schedule(last), '2027-02-01'), false)
  // In bulk the schedule is read by the columns named there: without `in_advance` it would count as in arrears
  for (const in_advance of [false, true]) assert.equal(await todayIsPeriodDate(world({ ...last, in_advance }).client, 's1', '2027-01-01'), !in_advance)
  // Deleted it keeps no date free; one that can't be read keeps today's
  const log = console.error
  console.error = () => {}
  try {
    assert.equal(await todayIsPeriodDate(fakeSupabase(() => ({ data: null })).client, 's1', '2027-01-01'), false)
    assert.equal(await todayIsPeriodDate(fakeSupabase(() => ({ error: { message: 'down' } })).client, 's1', '2027-01-01'), true)
  } finally { console.error = log }
  // A missed period issued on 1 January keeps its own date: that day's is December's
  const w = world({ ...last, mode: 'issue' })
  await w.run('2027-01-01')
  assert.deepEqual(w.billed(), [nov, dec])
  assert.equal(w.issued.length, 1)
  // On 1 February none is due any more: the first one missed is issued that day
  const late = world({ ...last, mode: 'issue' })
  await late.run('2027-02-01')
  assert.deepEqual(late.billed(), [nov.replace('2026-12-01', '2027-02-01'), dec])
  assert.equal(late.issued.length, 1)
})

// A template made from a project: every line has its days, an advance invoice is deducted. Its copies have the first three
const project: Row[] = [
  { line_type: 'heading', description: 'Website', service_date: null, service_date_end: null },
  { line_type: 'item', description: 'Betreuung', service_date: '2026-08-03', service_date_end: '2026-08-20' },
  { line_type: 'item', description: 'Hosting', service_date: '2026-08-31', service_date_end: null },
  { line_type: 'deduction', description: 'Anzahlung', service_date: null, service_date_end: null },
]
const copied = 'Website, Betreuung, Hosting'
const [september, october] = [{ start: '2026-09-01', end: '2026-09-30' }, { start: '2026-10-01', end: '2026-10-31' }]

// What can go wrong at request `k` of a run
const mishaps: [string, (k: number) => Hook][] = [
  ['fails', k => (n, land) => (n === k ? down : land())],
  ['is carried out and its answer lost', k => (n, land) => (n === k ? (land(), down) : land())],
  // The run is cut off there: nothing after it gets through
  ['is the last one', k => (n, land) => (n > k ? down : n === k ? (land(), down) : land())],
]

// `check` for each request of a run, as long as it gets that far
async function eachRequest(check: (k: number, on: (hook: Hook) => Hook) => Promise<void>) {
  const log = console.error
  console.error = () => {}
  try {
    for (let k = 0, reached = true; reached; k++) {
      reached = false
      await check(k, hook => (n, land) => { reached ||= n === k; return hook(n, land) })
    }
  } finally { console.error = log }
}

// What the run of 1 October leaves that is cut off as soon as its invoice has the lines `lines`
async function cutOff(over: Partial<RecurringSchedule>, lines: string) {
  let left: ReturnType<typeof world> | undefined
  await eachRequest(async (k, on) => {
    const w = world(over, [], project)
    await w.run('2026-10-01', false, on(mishaps[2][1](k)))
    if (w.lines()[0] === lines) left ??= w
  })
  assert.deepEqual([left!.billed(), left!.row().next_date, left!.issued], [[sep], '2026-10-01', []])
  return left!
}

test('whatever goes wrong in a run, each period is billed once and with its lines', async () => {
  for (const [name, mishap] of mishaps) {
    await eachRequest(async (k, on) => {
      const w = world({}, [], project)
      await w.run('2026-10-01', false, on(mishap(k)))
      // A run that isn't cut off leaves no unfinished invoice: the list names the period as the next one
      if (mishap !== mishaps[2][1]) assert.ok(w.lines().every(l => l === copied), `request ${k} ${name}`)
      await w.daily('2026-10-02', '2026-11-01')
      assert.deepEqual([w.billed(), w.lines()], [[sep, oct], [copied, copied]], `request ${k} ${name}`)
    })
  }
})

test('a run that cannot read the owner’s payment terms creates nothing, and says so', async () => {
  const w = world({})
  w.failOnce(op => op.table === 'settings')
  const { errors } = await w.run('2026-10-01')
  assert.deepEqual([errors.map(e => e.message), w.row().next_date, w.billed()], [[makeT('de')('messages.api.generate_failed')], '2026-10-01', []])
  await w.run('2026-10-02')
  assert.deepEqual(w.billed(), [sep])
})

test('two runs at once, the daily one and „Jetzt erstellen“: each period is billed once, also when the first one fails', async () => {
  for (const [mode, day] of [['draft', '2026-10-01'], ['draft', '2026-10-05'], ['issue', '2026-10-01'], ['issue', '2026-10-05']] as const) {
    for (const [name, goesOn] of [['goes on', () => true], ['fails once', m => m !== 0], ['fails at its next request', m => m !== 1], ['is cut off', () => false]] as [string, (m: number) => boolean][]) {
      await eachRequest(async (k, on) => {
        const w = world({ mode }, [], project)
        await w.run(day, false, on(async (n, land) => {
          if (n === k) await w.run(day, true)
          return n < k || goesOn(n - k) ? land() : down
        }))
        await w.daily(shiftDays(day, 1), '2026-11-01')
        assert.deepEqual([w.covered(), w.lines()], [[september, october], [copied, copied]], `${mode} on ${day}, the other one before request ${k}, then it ${name}`)
      })
    }
  }
})

test('two runs at once that date the invoice differently: each period is billed once all the same', async () => {
  for (const [name, day, other, change] of [
    ['midnight between them', '2026-10-05', '2026-10-06', () => {}],
    ['midnight between them, the first one on the period’s own day', '2026-10-01', '2026-10-02', () => {}],
    ['Claude changes the client in between', '2026-10-05', '2026-10-05', w => w.clientFromClaude()],
    ['issuing refused, the date given back', '2026-10-05', '2026-10-05', w => w.refuseIssuing()],
  ] as [string, string, string, (w: ReturnType<typeof world>) => void][]) {
    await eachRequest(async (k, on) => {
      const w = world({ mode: 'issue' }, [], project)
      await w.run(day, false, on(async (n, land) => {
        if (n === k) { change(w); await w.run(other, true) }
        return land()
      }))
      await w.daily(shiftDays(other, 1), '2026-11-01')
      assert.deepEqual([w.covered(), w.lines()], [[september, october], [copied, copied]], `${name}, the other one before request ${k}`)
    })
  }
})

test('a draft someone saves or cancels while a run is at it is never removed, and stays the only one of its period', async () => {
  for (const [touched, touch] of [
    // As the editor and Claude save it: the header first, then the lines
    ['saved', d => { d.notes_internal = null }],
    ['cancelled', d => { d.status = 'cancelled' }],
  ] as [string, (d: Row) => void][]) {
    for (const [name, mishap] of mishaps) {
      await eachRequest(async (k, on) => {
        const w = world({}, [], project)
        let kept: Row[] = []
        const hook = mishap(k)
        await w.run('2026-10-01', false, on((n, land) => { if (n === k) (kept = [...w.invoices()]).forEach(touch); return hook(n, land) }))
        await w.daily('2026-10-02', '2026-11-01')
        assert.deepEqual(w.billed(), [sep, oct], `${touched} before request ${k}, which ${name}`)
        assert.ok(kept.every(d => w.invoices().includes(d)), `${touched} before request ${k}, which ${name}`)
      })
    }
    // One left without its lines, just as the next run looks at it, a day late; also when that run fails after it
    for (const fails of [0, 1, 2, 3]) {
      await eachRequest(async (k, on) => {
        const w = await cutOff({ mode: 'issue' }, '')
        const [left] = w.invoices()
        let kept = false
        await w.run('2026-10-02', false, on((n, land) => {
          if (n === k && w.invoices().includes(left)) { touch(left); kept = true }
          return fails && n === k + fails ? down : land()
        }))
        await w.daily('2026-10-03', '2026-11-01')
        assert.deepEqual([w.covered(), w.invoices().includes(left)], [[september, october], kept], `${touched} before request ${k}, ${fails} later one fails`)
      })
    }
  }
  // Nor is one that has a number, which the database would refuse
  const numbered = await cutOff({}, '')
  numbered.invoices()[0].number = 'R-9'
  const { errors } = await numbered.run('2026-10-02')
  assert.deepEqual([numbered.invoices().map(d => d.number), errors], [['R-9'], []])
})

test('an invoice left without its lines is made anew, unless its run is still at it or someone wanted it so', async () => {
  // „Jetzt erstellen“ two minutes later leaves it to that run and the schedule where it is, ten minutes later it doesn't
  const w = await cutOff({}, '')
  const { generated, skipped, errors } = await w.run('2026-10-01', true, undefined, 2)
  assert.deepEqual([generated, skipped.map(s => s.skipped), errors, w.lines(), w.row().next_date], [[], ['already_generated'], [], [''], '2026-10-01'])
  await w.run('2026-10-01', true, undefined, 10)
  assert.deepEqual([w.billed(), w.lines(), w.row().next_date], [[sep], [copied], '2026-11-01'])
  // The interval changed since: it holds none of the days
  const edited = await cutOff({}, '')
  edited.set({ interval: 'quarterly' })
  await edited.run('2026-10-02')
  assert.deepEqual([edited.billed(), edited.lines()], [['2026-10-01: 2026-07-01 – 2026-09-30'], [copied]])
  // Cancelled it counts as billed, as any cancelled invoice does
  const cancelled = await cutOff({}, '')
  cancelled.invoices()[0].status = 'cancelled'
  await cancelled.daily('2026-10-02', '2026-11-01')
  assert.deepEqual([cancelled.billed(), cancelled.lines()], [[sep, oct], ['', copied]])
  // So does one whose lines were removed in the editor (or by Claude, who saves the same way), before the run after one
  // that stopped at its last step
  const emptied = world({}, [], project)
  emptied.failOnce(op => op.table === 'recurring_schedules' && op.action === 'update')
  await emptied.run('2026-10-01')
  const [doc] = emptied.invoices()
  const settings = { default_payment_days: 14, default_quote_validity_days: 30 }
  const form: FormState = { ...initialForm('invoice', settings as never, [], { ...doc, items: [] } as never), lines: [] }
  const { fields, items } = draftPayload('invoice', form, { mode: 'save', settings })
  assert.equal((await saveDraft(emptied.client, { id: doc.id as string, type: 'invoice', fields, items })).error, null)
  await emptied.daily('2026-10-02', '2026-11-01')
  assert.deepEqual([emptied.billed(), emptied.lines()], [[sep, oct], ['', copied]])
  // A template without lines, or with an advance to deduct only: nothing is missing, also when the run stopped there
  for (const lines of [[], project.slice(3)]) {
    const none = world({}, [], lines)
    none.failOnce(op => op.table === 'recurring_schedules' && op.action === 'update')
    await none.run('2026-10-01')
    const [first] = none.invoices()
    await none.daily('2026-10-02', '2026-11-01')
    assert.deepEqual([none.billed(), none.lines(), none.invoices()[0].id], [[sep, oct], ['', ''], first.id])
  }
  // A complete one of other days is no run at work: the schedule edited right after it, the button names the overlap
  const other = world({}, [], project)
  await other.run('2026-10-01')
  other.set({ next_date: '2026-10-15', anchor_day: 15 })
  assert.deepEqual((await other.run('2026-10-01', true, undefined, 2)).skipped.map(s => s.skipped), ['overlaps'])
})

test('an invoice left without its lines: the list, the editor and Claude still name its period as the next one', async () => {
  const w = await cutOff({}, '')
  const [listed] = await listRecurringSchedules(w.client)
  const { schedules: [told] } = await toolsOn(w.client)<{ schedules: { next_invoice: { date: string } }[] }>('list_recurring')
  assert.deepEqual([listed.covered, planNextPeriod(listed, listed.covered).date, told.next_invoice.date], [[], '2026-10-01', '2026-10-01'])
  // Renamed in the editor before the next run: the period isn't passed over
  const saved = await saveScheduleEdit(w.client, listed, { ...listed, name: 'Wartung' }, listed.covered)
  assert.equal(saved.ok, true)
  await w.daily('2026-10-02', '2026-11-01')
  assert.deepEqual([w.billed(), w.lines(), w.row().name], [[sep, oct], [copied, copied], 'Wartung'])
  // Nor by a run that skips what is billed: October left without its lines, the next date set back to September's
  let back: ReturnType<typeof world> | undefined
  await eachRequest(async (k, on) => {
    const w = world({}, [], project)
    await w.run('2026-10-01')
    await w.run('2026-11-01', false, on(mishaps[2][1](k)))
    if (w.lines()[1] === '') back ??= w
  })
  back!.set({ next_date: '2026-10-01' })
  await back!.run('2026-11-02')
  assert.deepEqual([back!.billed(), back!.lines()], [[sep, oct], [copied, copied]])
  // Saved or cancelled since, it counts
  for (const over of [{ notes_internal: null }, { status: 'cancelled' }]) {
    const own = await cutOff({}, '')
    Object.assign(own.invoices()[0], over)
    assert.deepEqual((await listRecurringSchedules(own.client))[0].covered, [september])
  }
})

test('in „Ausstellen“, whatever goes wrong: each period is billed once, and issued, or the run says that it stayed a draft', async () => {
  const twice: typeof mishaps = [['fails twice in a row', k => (n, land) => (n === k || n === k + 1 ? down : land())]]
  // On its day, or caught up later: then it is issued with that day's date
  for (const day of ['2026-10-01', '2026-10-05']) {
    for (const [name, mishap] of [...mishaps, ...twice]) {
      await eachRequest(async (k, on) => {
        const at = `${day}, request ${k} ${name}`
        const w = world({ mode: 'issue' }, [], project)
        const runs = [await w.run(day, false, on(mishap(k))), await w.run(shiftDays(day, 1))]
        await w.run('2026-11-01')
        assert.deepEqual([w.covered(), w.lines()], [[september, october], [copied, copied]], at)
        const [first, second] = w.invoices()
        assert.ok(second.number, at)
        if (first.number) return
        // One failed request alone leaves no draft
        assert.ok([mishaps[2][0], twice[0][0]].includes(name), at)
        const said = runs.flatMap(r => [...r.errors, ...r.skipped]).map(m => m.message ?? '')
        assert.ok(said.some(m => /^2026-10-01: .*Entwurf/.test(m)), `${at}: ${said}`)
        if (name === twice[0][0]) assert.deepEqual([first.date, first.due_date], ['2026-10-01', '2026-10-15'], at)
      })
    }
  }
})

test('an invoice left a draft in „Ausstellen“ is not issued by a later run: it says so, the list and Claude show the draft', async () => {
  const shown = async (w: ReturnType<typeof world>) => {
    const [listed] = await listRecurringSchedules(w.client)
    const { schedules: [told] } = await toolsOn(w.client)<{ schedules: { mode: string; next_invoice: { date: string }; last_document: { id: string; number: string | null } | null }[] }>('list_recurring')
    assert.deepEqual([told.last_document && { id: told.last_document.id, number: told.last_document.number }, told.mode], [listed.last, 'issue'])
    assert.equal(planNextPeriod(listed, listed.covered).date, told.next_invoice.date)
    return [listed.last && listed.last.number, told.next_invoice.date]
  }
  const stillDraft = '2026-10-01: Die Rechnung für diesen Zeitraum ist noch ein Entwurf und wurde nicht ausgestellt. Bitte prüfen und auf der Rechnungsseite ausstellen.'
  // By the daily run, and by „Jetzt erstellen“
  for (const force of [false, true]) {
    const w = await cutOff({ mode: 'issue' }, copied)
    assert.deepEqual(await w.run('2026-10-02', force), { generated: [], skipped: [{ scheduleId: 's1', date: '2026-10-01', skipped: 'already_generated', message: stillDraft }], errors: [] })
    assert.deepEqual([w.billed(), w.issued, await shown(w)], [[sep], [], [null, '2026-11-01']])
    await w.run('2026-11-01')
    const [first, second] = w.invoices()
    assert.deepEqual([w.billed(), first.number, w.issued, await shown(w)], [[sep, oct], null, [second.id], [second.number, '2026-12-01']])
  }
  // Nothing to say while its run may still be issuing it, for a draft that is meant to be one, and once it is issued
  const silent = [{ scheduleId: 's1', date: '2026-10-01', skipped: 'already_generated' }]
  assert.deepEqual((await (await cutOff({ mode: 'issue' }, copied)).run('2026-10-01', true, undefined, 2)).skipped, silent)
  assert.deepEqual((await (await cutOff({}, copied)).run('2026-10-02')).skipped, silent)
  const issued = world({ mode: 'issue' }, [], project)
  issued.failOnce(op => op.table === 'recurring_schedules' && op.action === 'update')
  await issued.run('2026-10-01')
  assert.deepEqual([(await issued.run('2026-10-02')).skipped, issued.issued.length], [silent, 1])
  // The client can't be read: there is no draft at all, the period stays the next one and is billed the day after
  const w = world({ mode: 'issue' }, [], project)
  w.failOnce(op => op.table === 'clients')
  assert.deepEqual((await w.run('2026-10-01')).errors.map(e => e.message), [makeT('de')('messages.recurringStopped')])
  assert.deepEqual([w.billed(), await shown(w)], [[], [null, '2026-10-01']])
  await w.run('2026-10-02')
  assert.deepEqual([w.billed(), w.issued.length], [[sep.replace('2026-10-01', '2026-10-02')], 1])
  // Issuing is refused: a draft with its period's date, or the nearest one before it that is free
  const issueFailed = makeT('de')('lifecycle.recurring.issueFailed', { date: '2026-10-01', error: 'no items' })
  for (const [others, date] of [[[], '2026-10-01'], [[{ id: 'x', recurring_schedule_id: 's1', number: 'R-9', date: '2026-10-01', service_date: '2026-05-01', service_date_end: '2026-05-31' }], '2026-09-30']] as [Row[], string][]) {
    const incomplete = world({ mode: 'issue' }, others, project)
    incomplete.refuseIssuing()
    const { errors } = await incomplete.run('2026-10-05')
    const made = incomplete.invoices().at(-1)!
    assert.deepEqual([errors.map(e => e.message), made.number, made.date, made.due_date], [[issueFailed], null, date, shiftDays(date, 14)])
  }
  // One Claude changed: a draft with its period's date, on its day and later
  for (const day of ['2026-10-01', '2026-10-05']) {
    const held = world({ mode: 'issue' }, [], project)
    held.clientFromClaude()
    const { errors } = await held.run(day)
    assert.deepEqual([held.billed(), held.issued, errors.map(e => e.message)], [[sep], [], [makeT('de')('views.recurring.clientChanged', { date: '2026-10-01' })]])
  }
})

test('an invoice of a schedule names its own period only, not the days of its template’s lines; a duplicate names none', async () => {
  const client = { name: 'Anna Beispiel', company: null, address_line1: 'Musterweg 1', zip: '1010', city: 'Wien', country: 'AT', uid_number: null, peppol_scheme: '0088', peppol_id: '0000000000000' }
  const settings = { company_name: 'Muster e.U.', owner_name: 'Max Muster', address_line1: 'Testgasse 2', zip: '1020', city: 'Wien', country: 'AT', uid_number: 'ATU00000000', iban: 'x' }
  const entries = [['t1', '2026-08-03', 'Betreuung'], ['t2', '2026-08-20', 'Betreuung'], ['t3', '2026-08-21', 'Hosting']].map(([id, date, description]) => ({ id, date, description, minutes: 60, rate: 100 }))
  const expense = { id: 'x1', date: '2026-08-31', description: 'Domain', net_amount: 20, vat_rate: 20, markup_percent: 0 } as const
  // Each line of a template made from a project has its days, however its hours are put together
  for (const grouping of ['entry', 'description', 'day'] as const) {
    const lines = buildInvoiceLines({ name: 'Website', hourly_rate: 100 }, entries, [expense], grouping, 20)
    const days = lines.map(l => [l.service_date, l.service_date_end])
    assert.ok(lines.every(l => l.line_type === 'heading' || l.service_date))
    const w = world({}, [], lines.map(({ line_type, description, quantity, unit, unit_price, vat_rate, service_date, service_date_end }) => ({ line_type, description, quantity, unit, unit_price, vat_rate, service_date, service_date_end })))
    await w.daily('2026-10-01', '2026-11-01')
    const datesOf = (id: unknown) => w.linesOf(id).map(l => [l.service_date, l.service_date_end])
    const none = days.map(() => [null, null])
    assert.deepEqual([w.billed(), w.invoices().map(d => datesOf(d.id))], [[sep, oct], [none, none]])
    // What the PDF prints below the lines, the e-invoice carries on them, and widens its period by
    const doc = w.invoices()[1]
    const invoice = buildEInvoice({ doc: { ...doc, number: 'R-2' }, items: w.linesOf(doc.id), payments: [], client, settings, reference: null, buyerReference: 'X-1', t: makeT('de') } as never)
    for (const xml of [toUbl(invoice), toEbInterface(invoice)]) {
      assert.deepEqual([...xml.matchAll(/<(?:cbc:)?(?:Start|End|From|To)?Date>(\d{4}-\d\d-\d\d)</g)].map(m => m[1]), ['2026-10-01', '2026-10-31'])
    }
    // „Als Entwurf duplizieren“, Claude's duplicate_document too: the service is still to be dated, and issuing asks for it
    const copy = await duplicateDocument(w.client, 'template')
    const made = (await w.client.from('documents').select('service_date, service_date_end, tax_treatment').eq('id', copy.id!).single()).data!
    assert.deepEqual([made.service_date ?? null, made.service_date_end ?? null, datesOf(copy.id)], [null, null, none])
    const problems = issueProblems({ type: 'invoice', currency: 'EUR', taxTreatment: 'at_vat', serviceDate: null, serviceDateEnd: null, isStorno: false, client, items: w.linesOf(copy.id), settings, deposit: null } as never)
    assert.deepEqual(problems.map(p => p.code), ['noServiceDate'])
    assert.deepEqual(datesOf('template'), days)
  }
})

test('days of an unfinished period up to the end date stay on the list, until they are dismissed', async () => {
  const days = [{ start: '2026-12-01', end: '2026-12-15' }]
  const w = world({ end_date: '2026-12-15' })
  await w.daily('2026-10-01', '2026-11-30')
  assert.deepEqual(w.row().unbilled, [])
  await w.run('2026-12-01')
  assert.deepEqual([w.state(), w.row().unbilled], ['ended', days])
  // The end date moved since: the list and Claude go by the new one
  const listed = async (row: RecurringSchedule, covered: CoveredPeriod[], end_date: string) => {
    const s = { ...row, end_date }
    const { schedules: [told] } = await claude(s, covered)<{ schedules: { not_covered?: CoveredPeriod[] }[] }>('list_recurring')
    const { ranges, dismissable } = notBilled(s.unbilled, covered, s, planNextPeriod(s, covered))
    assert.deepEqual([told.not_covered ?? [], dismissable], [ranges, ranges.length > 0])
    return ranges.map(r => rangeText(r, d => d))
  }
  for (const [end_date, says] of [
    ['2026-12-15', ['2026-12-01 – 2026-12-15']], ['2026-12-10', ['2026-12-01 – 2026-12-10']], ['2026-12-20', ['2026-12-01 – 2026-12-20']],
    ['2026-11-30', []], ['2026-12-31', []],
  ] as [string, string[]][]) assert.deepEqual(await listed(w.row(), w.covered(), end_date), says, end_date)
  assert.deepEqual(await dismissUnbilled(w.client, w.row()), { ok: true })
  assert.deepEqual(await listed(w.row(), w.covered(), '2026-12-20'), [])
  await w.daily('2026-12-02', '2027-01-02')
  assert.deepEqual(w.row().unbilled, [])
  // An invoice covers 20 November to 5 December: November is skipped, and with it the December begun
  const over = world({ next_date: '2026-12-01', end_date: '2026-12-15' }, [{ id: 'x', recurring_schedule_id: 's1', date: '2026-11-20', service_date: '2026-11-20', service_date_end: '2026-12-05' }])
  await over.run('2026-12-01')
  assert.deepEqual([over.state(), over.row().unbilled], ['ended', [{ start: '2026-11-01', end: '2026-11-19' }, { start: '2026-12-06', end: '2026-12-15' }]])
  assert.deepEqual(await listed(over.row(), over.covered(), '2026-12-10'), ['2026-11-01 – 2026-11-19', '2026-12-06 – 2026-12-10'])
  assert.deepEqual([{ start: 'a', end: 'b' }, { start: 'a', end: 'a' }].map(r => rangeText(r, d => d)), ['a – b', 'a'])
  // Days recorded before stay, except those billed since
  const recorded = world({ next_date: '2026-12-01', end_date: '2026-12-15', unbilled: [{ start: '2026-08-10', end: '2026-08-20' }, { start: '2026-11-05', end: '2026-11-09' }] })
  await recorded.run('2026-12-01')
  assert.deepEqual(recorded.row().unbilled, [{ start: '2026-08-10', end: '2026-08-20' }, ...days])
  // In advance the last period is billed in full; an end date that fits leaves nothing
  for (const over of [{ end_date: '2026-12-15', in_advance: true }, { end_date: '2026-12-31' }]) {
    const none = world(over)
    await none.daily('2026-10-01', '2027-01-02')
    assert.deepEqual([none.state(), none.row().unbilled], ['ended', []])
  }
})

test('skipped periods: none counts that starts or ends after the end date', async () => {
  // November was extended to 10 December: December is skipped whole, 11 to 31 December stay unbilled, and are said
  const long = { id: 'x', recurring_schedule_id: 's1', date: '2026-12-01', service_date: '2026-11-01', service_date_end: '2026-12-10' }
  const w = world({ next_date: '2027-01-01', end_date: '2026-12-31' }, [long])
  const { skipped } = await w.run('2027-01-01')
  assert.match(skipped[0].message ?? '', /Nicht von diesem Zeitplan verrechnet: 2026-12-11 – 2026-12-31\.$/)
  assert.deepEqual(w.billed().slice(1), [])
  assert.deepEqual(w.row().unbilled, [{ start: '2026-12-11', end: '2026-12-31' }])
  assert.equal(w.state(), 'ended')
  // October's reaches into December: with November, December is skipped too. A schedule without an end goes on
  for (const [end_date, state, says] of [['2026-12-31', 'ended', /2026-12-31\.$/], [null, 'active', /2026-12-31\. Der Zeitplan macht mit der nächsten Periode weiter\.$/]] as const) {
    const two = world({ next_date: '2026-12-01', end_date }, [{ ...long, date: '2026-11-01', service_date: '2026-10-01', service_date_end: '2026-12-05' }])
    const { skipped } = await two.run('2026-12-01')
    assert.match(skipped[0].message ?? '', says)
    assert.deepEqual([two.state(), two.row().unbilled], [state, [{ start: '2026-12-06', end: '2026-12-31' }]])
  }
  // Its last invoice still to come bills recorded days: they aren't shown as not billed
  const def = schedule({ next_date: '2027-01-01', end_date: '2026-12-31' })
  const days = [{ start: '2026-12-11', end: '2026-12-31' }]
  assert.deepEqual(notBilled(days, [], def, planNextPeriod(def, [])).ranges, [])
  // Older ones are; so are the days just before the next invoice, which can be billed but not dismissed
  const open = (recorded: CoveredPeriod[], covered: CoveredPeriod[], next_date = '2027-01-01') => {
    const s = schedule({ next_date })
    return notBilled(recorded, covered, s, planNextPeriod(s, covered))
  }
  const august = { start: '2026-08-10', end: '2026-08-20' }
  assert.deepEqual(open([august, ...days], []), { ranges: [august], dismissable: true })
  assert.deepEqual(open([], [{ start: '2026-10-01', end: '2026-10-31' }]), { ranges: [{ start: '2026-11-01', end: '2026-11-30' }], dismissable: false })
  // December is billed in part already, so the invoice after the next one skips it: its other days stay
  const part = { start: '2026-12-01', end: '2026-12-19' }
  assert.deepEqual(open([part], [{ start: '2026-12-20', end: '2027-01-05' }], '2026-12-01').ranges, [part])
  // Later periods an invoice covers in part: only up to the end date
  const plan = planNextPeriod(schedule({ end_date: '2026-12-31' }), [{ start: '2026-12-20', end: '2027-01-05' }])
  assert.deepEqual(plan.later, { start: '2026-12-01', end: '2026-12-31', uncovered: [{ start: '2026-12-01', end: '2026-12-19' }] })
})

test('the editor: an end date ends the schedule, resumes it, or leaves it as it is', async () => {
  const save = async (stored: Partial<RecurringSchedule>, end_date: string | null, invoices: Row[] = []) => {
    const w = world(stored, invoices)
    const s = { ...w.row() }
    const result = await saveScheduleEdit(w.client, s, { ...s, end_date }, w.covered())
    assert.ok(result.ok)
    // The list says so after the save
    assert.equal(scheduleState(result, result.plan), w.state())
    assert.equal(w.row().active, w.state() === 'active')
    return `${w.state()}, next ${w.row().next_date}`
  }
  const next = { next_date: '2027-01-01' }
  assert.equal(await save(next, '2026-12-31'), 'active, next 2027-01-01')
  assert.equal(await save(next, '2026-12-30'), 'ended, next 2027-01-01')
  assert.equal(await save({ ...next, in_advance: true }, '2026-12-31'), 'ended, next 2027-01-01')
  // Paused stays paused, also with its last period still to bill; ended goes on once the end moves out
  assert.equal(await save({ ...next, active: false, end_date: '2026-12-31' }, '2027-06-30'), 'paused, next 2027-01-01')
  assert.equal(await save({ ...next, active: false, end_date: '2026-11-30' }, '2026-12-31'), 'active, next 2027-01-01')
  assert.equal(await save({ ...next, active: false, end_date: '2026-11-30' }, null), 'active, next 2027-01-01')
  // Everything in the form is saved
  const w = world(next)
  const edit: RecurringSchedule = { ...w.row(), name: 'Neu', mode: 'issue', interval: 'quarterly', in_advance: true, next_date: '2027-01-15', anchor_day: 15, end_date: '2027-12-31' }
  assert.ok((await saveScheduleEdit(w.client, { ...w.row() }, edit, [])).ok)
  assert.deepEqual(w.row(), edit)
  // December is billed: what counts is the date after it
  const billed = [{ id: 'x', recurring_schedule_id: 's1', date: '2026-12-31', service_date: '2026-12-01', service_date_end: '2026-12-31' }]
  assert.equal(await save(next, '2026-12-31', billed), 'ended, next 2027-02-01')
  assert.equal(await save(next, '2027-06-30', billed), 'active, next 2027-02-01')
})

test('a save, a dismissal or a run’s last step never lands on a schedule changed meanwhile', async () => {
  for (const over of [{ next_date: '2027-02-01' }, { end_date: '2026-12-31' }, { interval: 'quarterly' }, { anchor_day: 31 }, { in_advance: true }, { active: false }] as Partial<RecurringSchedule>[]) {
    const name = JSON.stringify(over)
    const w = world({ next_date: '2027-01-01' })
    const seen = { ...w.row() }
    w.set(over)
    assert.deepEqual(await saveScheduleEdit(w.client, seen, { ...seen, name: 'Neu' }, []), { ok: false, changed: true }, name)
    const run = world({ next_date: '2027-01-01' })
    run.editDuringRuns(over)
    await run.run('2027-01-01')
    // Paused, it still moves on past the invoice made, and stays paused
    assert.equal(run.row().next_date, over.active === false ? '2027-02-01' : over.next_date ?? '2027-01-01', name)
    assert.equal(run.row().active, over.active ?? true, name)
  }
  const w = world({ next_date: '2027-01-01', unbilled: [{ start: '2026-10-01', end: '2026-10-31' }] })
  const seen = { ...w.row() }
  w.set({ next_date: '2027-02-01' })
  assert.deepEqual(await dismissUnbilled(w.client, seen), { ok: false, changed: true })
})

// The create dialog as it opens on 27 December
const form = (over: Partial<ScheduleFormValues>): ScheduleFormValues =>
  ({ name: 'Betreuung', interval: 'monthly', next_date: '2027-01-01', anchor_day: null, end_date: '', in_advance: false, mode: 'draft', ...over })

test('the dialog: a new schedule needs one invoice, an existing one may end with what it has billed', () => {
  for (const [name, over, refused] of [
    ['no end date', {}, null],
    ['in arrears, the last day of its only period', { end_date: '2026-12-31' }, null],
    ['in arrears, a day before', { end_date: '2026-12-30' }, { field: 'end_date', why: 'recurring.endBeforeNext' }],
    ['in advance, the first day of its only period', { end_date: '2027-01-01', in_advance: true }, null],
    ['in advance, a day before', { end_date: '2026-12-31', in_advance: true }, { field: 'end_date', why: 'recurring.endBeforeNext' }],
    ['no date', { next_date: '', end_date: '2026-12-31' }, { field: 'next_date', why: 'recurring.nextDateRequired' }],
    ['no name', { name: ' ' }, { field: 'name', why: 'recurring.nameRequired' }],
  ] as const) assert.deepEqual(validateSchedule(form(over), null), refused, name)
  const stored = { next_date: '2027-01-01', anchor_day: 1 }
  for (const end_date of ['2026-12-31', '2026-12-30', '2026-01-01']) assert.equal(validateSchedule(form({ end_date }), stored), null, end_date)
  assert.equal(validateSchedule(form({ name: '' }), stored)?.why, 'recurring.nameRequired')
})

test('the form keeps the day of the month: the schedule’s own while its date stays, or the one „Ab … verrechnen“ set', () => {
  const stored = { next_date: '2027-02-28', anchor_day: 31 }
  assert.equal(formDefinition(form({ next_date: '2027-02-28' }), stored).anchor_day, 31)
  assert.equal(formDefinition(form({ next_date: '2027-03-15' }), stored).anchor_day, 15)
  assert.equal(formDefinition(form(definitionStartingOn({ interval: 'monthly', in_advance: false }, '2027-01-31')), null).anchor_day, 31)
})

test('a weekly schedule changed to months bills whole periods', async () => {
  // Weekly since 28 December, its next invoice is dated 1 February
  const stored = { next_date: '2027-02-01', anchor_day: 28 }
  const from = definitionStartingOn({ interval: 'weekly', in_advance: false }, '2027-01-25')
  assert.equal(from.next_date, stored.next_date)
  for (const [interval, start, end] of [['monthly', '2027-01-01', '2027-02-28'], ['quarterly', '2026-11-01', '2027-04-30'], ['half_yearly', '2026-08-01', '2027-07-31'], ['yearly', '2026-02-01', '2028-01-31']] as const) {
    // Its date left alone, or set by „Ab 25. Jänner verrechnen“ while it was still weekly
    for (const [values, of] of [[{ next_date: stored.next_date }, stored], [from, null], [from, stored]] as const) {
      const period = (in_advance: boolean) => planNextPeriod(formDefinition(form({ ...values, interval, in_advance }), of), []).period
      assert.deepEqual([period(false), period(true)], [{ start, end: '2027-01-31' }, { start: '2027-02-01', end }], interval)
    }
  }
  // Saved in the editor after four weeks: January is billed up to the 24th, so the first whole month is February
  const w = world({ interval: 'weekly', next_date: '2027-01-04', anchor_day: 28 })
  await w.daily('2027-01-04', '2027-01-31')
  assert.equal(w.row().next_date, stored.next_date)
  const seen = { ...w.row() }
  const saved = await saveScheduleEdit(w.client, seen, { ...seen, ...formDefinition(form({ interval: 'monthly', next_date: seen.next_date }), seen) }, w.covered())
  assert.deepEqual(saved.ok && saved.plan.gap, { start: '2027-01-25', end: '2027-01-31' })
  await w.daily('2027-02-01', '2027-04-01')
  assert.deepEqual(w.billed().slice(3), ['2027-01-25: 2027-01-18 – 2027-01-24', '2027-03-01: 2027-02-01 – 2027-02-28', '2027-04-01: 2027-03-01 – 2027-03-31'])
})

test('a new schedule starts after the period its issued template bills itself, wherever that lies', async () => {
  const own = (service_date: string | null, service_date_end: string | null, number: string | null = 'R-9') => ownPeriod({ number, service_date, service_date_end })
  const december = own('2026-12-01', '2026-12-31')
  for (const [name, values, period, first] of [
    ['the month just over', {}, december, jan],
    ['in advance', { in_advance: true }, december, '2027-01-01: 2027-01-01 – 2027-01-31'],
    ['a next date before it', { next_date: '2026-12-01' }, december, jan],
    ['the month to come, billed ahead', {}, own('2027-01-01', '2027-01-31'), '2027-03-01: 2027-02-01 – 2027-02-28'],
    ['parts of two months', {}, own('2027-01-15', '2027-02-14'), '2027-04-01: 2027-03-01 – 2027-03-31'],
    ['the year to come', {}, own('2027-01-01', '2027-12-31'), '2028-02-01: 2028-01-01 – 2028-01-31'],
    ['long over', {}, own('2026-03-01', '2026-03-31'), dec],
    // A draft bills nothing, and a single day says nothing about its month
    ['a draft', {}, own('2026-12-01', '2026-12-31', null), dec],
    ['one day', {}, own('2026-12-10', null), dec],
    ['one day, given twice', {}, own('2026-12-31', '2026-12-31'), dec],
    ['none', {}, own(null, null), dec],
  ] as [string, Partial<ScheduleFormValues>, CoveredPeriod[], string][]) {
    const w = world(newSchedule(form(values), period))
    await w.daily('2026-12-27', '2028-02-01')
    assert.equal(w.billed()[0], first, name)
    assert.deepEqual(w.covered().filter(c => period.some(p => c.start <= p.end && c.end >= p.start)), [], name)
  }
  // From the 31st: February's is on its last day, March's on the 31st again
  const { next_date, anchor_day } = newSchedule(form({ next_date: '2027-01-31' }), own('2026-12-31', '2027-01-30'))
  assert.deepEqual([next_date, anchor_day], ['2027-02-28', 31])
  // It ends inside a month: „Ab … verrechnen“ goes on from the day after it
  const middle = own('2026-12-15', '2027-01-14')
  const def = formDefinition(form({}), null)
  const { gap } = planNextPeriod(def, billedUpTo(middle, def))
  assert.deepEqual(gap, { start: '2027-01-15', end: '2027-01-31' })
  const from = startingOn(def, gap.start, d => billedUpTo(middle, d)) ?? assert.fail()
  assert.deepEqual(newSchedule(form({ ...from, name: ' Betreuung ' }), middle), { ...def, ...from, name: 'Betreuung', mode: 'draft' })
  assert.deepEqual(from, { next_date: '2027-02-15', anchor_day: 15 })
  // Not offered from a day before it, into it, or past the end date
  for (const start of ['2026-10-13', '2026-12-01', '2027-01-14']) assert.equal(startingOn(def, start, d => billedUpTo(middle, d)), null, start)
  assert.equal(startingOn({ ...def, end_date: '2027-02-13' }, gap.start, d => billedUpTo(middle, d)), null)
  // The days since the template's own period are named, unless it is an older invoice and none was skipped
  const said = (period: CoveredPeriod[], values: Partial<ScheduleFormValues>, stored = false) => {
    const d = formDefinition(form(values), null)
    const { ranges, from } = gapToSay(planNextPeriod(d, stored ? period : billedUpTo(period, d)), stored)
    assert.equal(from, ranges[0]?.start ?? null)
    return ranges
  }
  const november = own('2026-11-01', '2026-11-30')
  assert.deepEqual(said(november, {}), [])
  assert.deepEqual(said(november, { next_date: '2027-02-01' }), [{ start: '2026-12-01', end: '2026-12-31' }])
  assert.deepEqual(said(november, { next_date: '2027-04-01' }), [{ start: '2026-12-01', end: '2027-02-28' }])
  assert.deepEqual(said(november, { next_date: '2027-05-01' }), [])
  assert.deepEqual(said(november, { next_date: '2027-05-01' }, true), [{ start: '2026-12-01', end: '2027-03-31' }])
  assert.deepEqual(said(middle, { interval: 'yearly', in_advance: true }), [{ start: '2027-01-15', end: '2027-12-31' }])
  assert.deepEqual(said([], { next_date: '2027-02-01' }), [])
  // With December billed, an end date of 31 December leaves nothing to create
  assert.equal(validateSchedule(form({ end_date: '2026-12-31' }), null, december)?.why, 'recurring.endBeforeNext')
  assert.equal(validateSchedule(form({ end_date: '2027-01-31' }), null, december), null)
})

test('the dialog goes by the invoice as it is when it opens, and doesn’t open when that can’t be read', async () => {
  const doc = {
    number: 'R-9', client_id: 'k1', service_date: '2026-12-01', service_date_end: '2026-12-31', clients: { name: 'Anna Beispiel', company: 'Beispiel KG' },
    document_items: [{ line_type: 'item', description: 'Zweite Zeile', sort_order: 2 }, { line_type: 'section', description: 'Leistungen', sort_order: 0 }, { line_type: 'item', description: 'Betreuung\nWebsite und Newsletter', sort_order: 1 }],
  }
  const schedules = [schedule({ id: 'a', name: 'Alt', source_document_id: 'd1', interval: 'yearly', mode: 'issue' }), schedule({ id: 'b', name: 'Fremd', source_document_id: 'd2' })]
  const read = (down?: (op: Op) => boolean) => readTemplate(fakeSupabase(op => {
    if (down?.(op)) return { error: { message: 'down' } }
    if (op.table === 'recurring_schedules') return { data: [...schedules].sort((a, b) => a.next_date.localeCompare(b.next_date)).map(s => ({ ...s, documents: [] })) }
    if (op.single) return { data: doc }
    if (op.columns?.startsWith('recurring_schedule_id')) return { data: [{ recurring_schedule_id: 'a', service_date: '2026-11-01', service_date_end: '2026-11-30' }] }
    const template = { service_date: '2026-10-01', service_date_end: '2026-10-31', clients: null }
    return { data: selected(op, [{ ...template, id: 'd1', number: 'R-1', client_id: 'k1' }, { ...template, id: 'd2', number: null, client_id: 'k2' }]) }
  }).client, 'd9')
  const { values, own, others } = await read()
  const first = { name: 'Beispiel KG – Betreuung', interval: 'monthly', next_date: defaultNextDate(today()), anchor_day: null, end_date: '', in_advance: false, mode: 'draft' }
  assert.deepEqual([values, own], [first, [{ start: '2026-12-01', end: '2026-12-31' }]])
  assert.deepEqual(others.map(o => [o.name, o.own, o.covered]), [['Alt', [{ start: '2026-10-01', end: '2026-10-31' }], [{ start: '2026-11-01', end: '2026-11-30' }]]])
  // A copy with a new price is billed as often as the schedule of that line so far, the newest one; it
  // makes drafts until issuing is chosen for it
  schedules.push(
    schedule({ id: 'c', name: first.name, source_document_id: 'd1', interval: 'yearly', next_date: '2028-01-01' }),
    schedule({ id: 'e', name: first.name, source_document_id: 'd1', created_at: '2026-11-05T08:00:00Z', interval: 'quarterly', in_advance: true, mode: 'issue' }),
  )
  assert.deepEqual((await read()).values, { ...first, interval: 'quarterly', in_advance: true })
  // Also when the name is cut right after a word
  const line = doc.document_items[2]
  line.description = 'Laufende Betreuung Website und Newsletter mit Auswertung'
  const cut = (await read()).values.name
  assert.equal(cut, 'Beispiel KG – Laufende Betreuung Website und Newsletter mit')
  schedules.push(schedule({ id: 'f', name: newSchedule({ ...first, name: cut, mode: 'draft', interval: 'weekly' }, []).name, source_document_id: 'd1', interval: 'weekly' }))
  assert.equal((await read()).values.interval, 'weekly')
  // The client changed in the editor
  doc.client_id = 'k2'
  assert.deepEqual((await read()).others.map(o => [o.name, o.own]), [['Fremd', []]])
  for (const down of [(op: Op) => !!op.single, (op: Op) => op.table === 'recurring_schedules', (op: Op) => !!op.columns?.startsWith('id, number'), (op: Op) => !!op.columns?.startsWith('recurring_schedule_id')]) {
    await assert.rejects(read(down), { message: 'down' })
  }
})

test('a new price: the old schedule ends, a copy goes on, and every day is billed once', async () => {
  const weekly = { interval: 'weekly', next_date: '2026-10-05', anchor_day: 5, end_date: '2026-12-27' }
  for (const [name, day, over, values, says, billedByTemplate] of [
    ['every month', '2026-12-27', {}, {}, 'both'],
    ['every month, in advance', '2026-12-27', { in_advance: true }, { in_advance: true }, null],
    ['in advance, forgotten to tick again', '2026-12-27', { in_advance: true }, {}, 'both'],
    ['every quarter', '2026-12-27', { interval: 'quarterly' }, { interval: 'quarterly' }, 'both'],
    ['from the 15th', '2026-12-27', { next_date: '2026-10-15', anchor_day: 15, end_date: '2026-12-14' }, {}, 'both'],
    ['every week', '2026-12-27', weekly, { interval: 'weekly' }, 'both'],
    ['the last month is billed already', '2026-12-27', { end_date: '2026-11-30' }, { next_date: '2026-12-01' }, 'both'],
    // Later: the first day of next month leaves days between
    ['on 1 January, in advance', '2027-01-01', { in_advance: true }, { in_advance: true }, 'short'],
    ['on 5 January, every quarter in advance', '2027-01-05', { interval: 'quarterly', in_advance: true }, { interval: 'quarterly', in_advance: true }, 'short'],
    ['on 5 January, every week', '2027-01-05', weekly, { interval: 'weekly' }, 'short'],
    ['on 10 February', '2027-02-10', {}, {}, 'short'],
    // The old one has billed nothing yet: its template bills the first period
    ['in the first quarter, in advance', '2026-12-27', { interval: 'quarterly', in_advance: true, next_date: '2027-01-01' }, { interval: 'quarterly', in_advance: true, next_date: '2026-12-01' }, 'both', '2026-10-01'],
    ['after the first month', '2027-01-05', { next_date: '2027-02-01' }, {}, null, '2026-12-01'],
    ['a month later', '2027-02-05', { next_date: '2027-02-01' }, {}, 'short', '2026-12-01'],
  ] as [string, string, Partial<RecurringSchedule>, Partial<ScheduleFormValues>, 'both' | 'short' | null, string?][]) {
    const old = world({ end_date: '2026-12-31', ...over })
    await old.daily('2026-10-01', day)
    const own = billedByTemplate ? [{ start: billedByTemplate, end: '2026-12-31' }] : []
    const others: OtherSchedule[] = [{ ...old.row(), source: uncancelled, own, covered: old.covered() }]
    const def = formDefinition(form({ next_date: defaultNextDate(day), ...values }), null)
    const [note] = besideOthers(def, [], others)
    assert.equal(note ? (note.short ? 'short' : 'both') : null, says, name)
    // „Ab … verrechnen“
    const next = note ? { ...def, ...(startingOn(def, shiftDays(note.until ?? assert.fail(name), 1), d => billedUpTo([], d)) ?? assert.fail(name)) } : def
    assert.deepEqual(besideOthers(next, [], others), [], name)
    const copy = world(next)
    await old.daily(shiftDays(day, 1), '2027-07-01')
    await copy.daily(day, '2027-07-01')
    const days = [...own, ...old.covered(), ...copy.covered()]
    assert.ok(copy.covered().length > 1 && old.state() === 'ended', name)
    days.forEach((p, i) => { if (i) assert.equal(p.start, shiftDays(days[i - 1].end, 1), `${name}: ${JSON.stringify(days)}`) })
  }
})

test('the client’s other schedules are named when they bill days of the first period too, or stop shortly before it', () => {
  const december = formDefinition(form({}), null)
  const other = (over: Partial<RecurringSchedule>, covered: CoveredPeriod[] = [], own: CoveredPeriod[] = []): OtherSchedule => ({ ...schedule({ id: over.name ?? 's1', next_date: '2027-01-01', ...over }), source: uncancelled, own, covered })
  const said = (others: OtherSchedule[], own: CoveredPeriod[] = [], def = december) =>
    besideOthers(def, own, others).map(o => `${o.name}${o.paused ? ' (paused)' : ''} ${o.short ? 'only up to' : 'too, until'} ${o.until}`)
  const month = (m: string, last: number): CoveredPeriod => ({ start: `${m}-01`, end: `${m}-${last}` })
  assert.deepEqual(said([]), [])
  assert.deepEqual(said([other({})]), ['Betreuung too, until null'])
  assert.deepEqual(said([other({ end_date: '2027-06-30' })]), ['Betreuung too, until 2027-06-30'])
  assert.deepEqual(said([other({ next_date: '2027-02-01' })]), [])
  assert.deepEqual(said([other({ next_date: '2027-02-01', end_date: '2027-06-30' })]), [])
  // From the 15th of it
  assert.deepEqual(said([other({ next_date: '2027-01-15', anchor_day: 15 })]), ['Betreuung too, until null'])
  // December billed already; paused it bills nothing more, and what it has billed stays billed
  assert.deepEqual(said([other({ next_date: '2027-02-01', end_date: '2027-06-30' }, [month('2026-12', 31)])]), ['Betreuung too, until 2027-06-30'])
  assert.deepEqual(said([other({ active: false })]), [])
  assert.deepEqual(said([other({ active: false, next_date: '2027-02-01' }, [month('2026-12', 31)])]), ['Betreuung (paused) too, until 2026-12-31'])
  // The first period is the one after its template's own
  assert.deepEqual(said([other({ end_date: '2026-12-31' })], [month('2026-12', 31)]), [])
  assert.deepEqual(said([other({ end_date: '2027-06-30' })], [month('2026-12', 31)]), ['Betreuung too, until 2027-06-30'])
  // Each for itself, the earliest end first
  assert.deepEqual(said([other({ name: 'Ohne Ende' }), other({ name: 'Hosting', end_date: '2027-06-30' }), other({ name: 'Alt', end_date: '2026-12-31' }), other({ name: 'Später', next_date: '2027-08-01', end_date: '2027-12-31' })]),
    ['Alt too, until 2026-12-31', 'Hosting too, until 2027-06-30', 'Ohne Ende too, until null'])
  // One that stops before: up to a quarter
  const old = (m: string, last: number) => other({ name: 'Alt', active: false, end_date: `${m}-${last}` }, [month(m, last)])
  const october = old('2026-10', 31)
  assert.deepEqual(said([october]), ['Alt only up to 2026-10-31'])
  assert.deepEqual(said([other({ name: 'Alt', active: false }, [month('2026-10', 31)])]), ['Alt (paused) only up to 2026-10-31'])
  assert.deepEqual(said([old('2026-11', 30)]), [])
  assert.deepEqual(said([old('2026-08', 30)]), ['Alt only up to 2026-08-30'])
  assert.deepEqual(said([old('2026-08', 29)]), [])
  // Not once something follows on it: the template, one of the same name or one that starts right then
  assert.deepEqual(said([october], [month('2026-11', 30)]), [])
  assert.deepEqual(said([october], [{ start: '2026-11-10', end: '2026-11-30' }]), ['Alt only up to 2026-10-31'])
  // The template is its last invoice: the days after that one are said once, those of another day too
  const own = [month('2026-10', 31)]
  for (const [stopped, gap] of [
    [october, []],
    [other({ name: 'Alt', active: false }, own), []],
    [other({ name: 'Alt', active: false, end_date: '2026-11-15' }, [{ start: '2026-10-16', end: '2026-11-15' }]), [month('2026-11', 30)]],
  ] as const) {
    const plan = planNextPeriod(december, billedUpTo(own, december))
    assert.deepEqual(gapToSay(plan, false).ranges, [month('2026-11', 30)])
    assert.equal(said([stopped], own).length, 1)
    assert.deepEqual(gapToSay(plan, false, 'Betreuung', [stopped], besideOthers(december, own, [stopped])).ranges, gap)
  }
  const on = (name: string, over: Partial<RecurringSchedule> = {}, covered: CoveredPeriod[] = []) => ({ ...other({ next_date: '2026-12-01', ...over }, covered), id: 'neu', name })
  assert.deepEqual(said([october, on('Alt')]), ['Alt too, until null'])
  assert.deepEqual(said([october, on('Alt', {}, [month('2026-10', 31)])]), ['Alt too, until null'])
  assert.deepEqual(said([october, on('Neu')]), ['Neu too, until null'])
  assert.deepEqual(said([october, on('Hosting', {}, [month('2026-10', 31)])]), ['Alt only up to 2026-10-31', 'Hosting too, until null'])
  // The period its issued template bills itself counts for each of them
  assert.deepEqual(said([other({ next_date: '2027-02-01' }, [], [month('2026-12', 31)])]), ['Betreuung too, until null'])
  assert.deepEqual(said([other({ name: 'Alt', next_date: '2026-12-01', end_date: '2026-10-31' }, [], [month('2026-10', 31)])]), ['Alt only up to 2026-10-31'])
  assert.deepEqual(said([october, other({ name: 'Neu', next_date: '2027-02-01' }, [], [month('2026-11', 30)])]), [])
  // What followed speaks for itself
  const ended = on('Neu', { active: false, end_date: '2026-11-30' }, [month('2026-11', 30)])
  assert.deepEqual(said([october, ended], [], formDefinition(form({ next_date: '2027-02-01' }), null)), ['Neu only up to 2026-11-30'])
})

test('a new schedule doesn’t name days since its template that another one of the same name bills', () => {
  // On 5 January: the template bills October itself, the first period is January
  const [own, def] = [[{ start: '2026-10-01', end: '2026-10-31' }], formDefinition(form({ next_date: '2027-02-01' }), null)]
  const old = (over: Partial<RecurringSchedule>, covered: CoveredPeriod[] = [], bills: CoveredPeriod[] = []): OtherSchedule =>
    ({ ...schedule({ id: 'alt', next_date: '2027-01-01', end_date: '2026-12-31', ...over }), source: uncancelled, own: bills, covered })
  const said = (others: OtherSchedule[], name = ' Betreuung ') => {
    const { ranges, from } = gapToSay(planNextPeriod(def, billedUpTo(own, def)), false, name, others, besideOthers(def, own, others))
    return [ranges.map(r => rangeText(r, d => d)).join(', '), from]
  }
  const [n, d] = [{ start: '2026-11-01', end: '2026-11-30' }, { start: '2026-12-01', end: '2026-12-31' }]
  const all = ['2026-11-01 – 2026-12-31', '2026-11-01']
  for (const [name, others, says] of [
    ['none', [], all],
    ['both months billed', [old({ active: false }, [n, d])], ['', null]],
    ['December still to come', [old({}, [n])], ['', null]],
    ['November by its template', [old({}, [], [n])], ['', null]],
    ['November billed, then its template cancelled: „nur bis …“ says it', [{ ...old({}, [n]), source: { status: 'cancelled' } }], ['', null]],
    // „Ab … verrechnen“ would bill again what the old one has billed in between
    ['only December billed', [old({ active: false }, [d])], ['2026-11-01 – 2026-11-30', null]],
    ['days before and after', [old({ active: false }, [{ start: '2026-11-10', end: '2026-11-20' }, d])], ['2026-11-01 – 2026-11-09, 2026-11-21 – 2026-11-30', null]],
    ['the days after it are offered by „nur bis …“', [old({ active: false }, [{ start: '2026-11-10', end: '2026-11-20' }])], ['2026-11-01 – 2026-11-09', null]],
    // Another service maybe
    ['another name', [old({ active: false, name: 'Hosting' }, [n, d])], all],
  ] as [string, OtherSchedule[], [string, string | null]][]) assert.deepEqual(said(others), says, name)
  assert.deepEqual(said([old({ active: false }, [n, d])], 'Hosting'), all)
})

test('an existing schedule: which days another one of the same name bills too, as far as both go', () => {
  const month = (m: string, last: number): CoveredPeriod => ({ start: `${m}-01`, end: `${m}-${last}` })
  const [january, february, march] = [month('2027-01', 31), month('2027-02', 28), month('2027-03', 31)]
  const other = (over: Partial<RecurringSchedule>, covered: CoveredPeriod[] = [], own: CoveredPeriod[] = []): OtherSchedule =>
    ({ ...schedule({ id: 'neu', next_date: '2027-05-01', ...over }), source: uncancelled, own, covered })
  // As its form has it, or the list when it is resumed
  const said = (over: Partial<RecurringSchedule>, covered: CoveredPeriod[], others: OtherSchedule[]) =>
    billedTwice(planNextPeriod(schedule({ id: 'alt', ...over }), covered), covered, others).map(o => twiceText(makeT('de'), o, d => d))
  const too = (ranges: string, name = 'Betreuung') => [`Ein anderer Zeitplan, ${name}, verrechnet auch ${ranges}.`]

  // A new price from 1 April. Handed over cleanly neither says anything
  const [old, next] = [{ next_date: '2027-04-01', end_date: '2027-03-31' }, other({})]
  assert.deepEqual(said(old, [january, february], [next]), [])
  assert.deepEqual(said({ ...next, id: 'neu' }, [], [other({ id: 'alt', ...old }, [january, february])]), [])
  assert.deepEqual(said(old, [january, february, march], [next]), [])
  assert.deepEqual(said({ ...old, active: false }, [january, february, march], [next]), [])
  // The old one's end date moves out, or goes: all the days both bill, though its next invoice is March's
  for (const [end_date, says] of [
    ['2027-04-29', []], ['2027-04-30', too('2027-04-01 – 2027-04-30')], ['2027-06-30', too('2027-04-01 – 2027-06-30')], [null, too('ab 2027-04-01')],
  ] as [string | null, string[]][]) {
    assert.deepEqual(said({ ...old, end_date }, [january, february], [next]), says, `${end_date}`)
    // The new one says the same
    assert.deepEqual(said({ ...next, id: 'neu' }, [], [other({ id: 'alt', ...old, end_date }, [january, february])]), says, `${end_date}, in the new one`)
  }
  // Up to the last period of either, billed in full in advance
  assert.deepEqual(said({ ...old, end_date: null }, [january], [other({ end_date: '2027-06-30' })]), too('2027-04-01 – 2027-06-30'))
  assert.deepEqual(said({ next_date: '2027-03-01', in_advance: true, end_date: '2027-03-15' }, [february], [other({ next_date: '2027-04-16', anchor_day: 16 })]), too('2027-03-16 – 2027-03-31'))
  assert.deepEqual(said({ interval: 'weekly', next_date: '2027-04-05', anchor_day: 5, end_date: '2027-04-11' }, [], [next]), too('2027-04-01 – 2027-04-11'))
  // The new one's next date moves back
  assert.deepEqual(said({ next_date: '2027-04-01' }, [], [other({ id: 'alt', ...old }, [january, february])]), too('2027-03-01 – 2027-03-31'))

  // Paused since January and resumed in April, it catches up on all three months
  const paused = { active: false, next_date: '2027-02-01' }
  assert.deepEqual(said(paused, [], [other({ active: false, end_date: '2027-03-31' }, [january, february, march])]), too('2027-01-01 – 2027-03-31'))
  assert.deepEqual(said(paused, [], [other({ next_date: '2027-03-01' }, [january])]), too('ab 2027-01-01'))
  assert.deepEqual(said(paused, [], [other({ active: false }, [february])]), too('2027-02-01 – 2027-02-28'))
  assert.deepEqual(said({ ...paused, end_date: '2027-02-28' }, [], [other({ next_date: '2027-03-01' }, [january])]), too('2027-01-01 – 2027-02-28'))
  assert.deepEqual(said(paused, [], []), [])
  // The other one is paused too, ended or without its template: only what it has billed counts, its template's own period too
  for (const over of [{ active: false }, { end_date: '2026-12-31' }]) assert.deepEqual(said(paused, [], [other({ next_date: '2027-02-01', ...over })]), [], JSON.stringify(over))
  assert.deepEqual(said(paused, [], [{ ...other({ next_date: '2027-03-01' }, [january]), source: { status: 'cancelled' } }]), too('2027-01-01 – 2027-01-31'))
  assert.deepEqual(said({ ...paused, end_date: '2027-01-31' }, [], [other({}, [], [january])]), too('2027-01-01 – 2027-01-31'))

  // Only days it still bills itself: not those billed already, nor the rest of a later period it skips for them
  assert.deepEqual(said({ next_date: '2027-05-01' }, [march], [other({ active: false }, [february, march])]), [])
  assert.deepEqual(said({ next_date: '2027-03-01', end_date: '2027-07-31' }, [january, { start: '2027-04-10', end: '2027-05-09' }], [other({})]), too('2027-06-01 – 2027-07-31'))
  assert.deepEqual(said({ next_date: '2027-03-01' }, [{ start: '2027-04-01', end: '2027-04-30' }], [other({ next_date: '2027-03-01' })]), too('2027-02-01 – 2027-03-31, ab 2027-05-01'))
  assert.deepEqual(said({ ...old, end_date: '2027-01-31' }, [january], [other({ next_date: '2027-02-01' })]), [])

  // Each by itself
  assert.deepEqual(said({ next_date: '2027-04-01' }, [], [other({}), other({ id: 'x', active: false }, [february]), other({ id: 'y', end_date: '2027-05-31' })]),
    [...too('ab 2027-04-01'), ...too('2027-04-01 – 2027-05-31')])
  // Asked only of the client's others of the same name: Hosting beside Betreuung is another service, billed beside it for good
  const [mine, copy, ...rest] = [
    { id: 'alt' }, { id: 'neu' }, { id: 'x', name: 'Hosting' }, { id: 'y', client_id: 'k2' }, { id: 'z', client_id: null },
  ].map(o => ({ name: 'Betreuung', client_id: 'k1' as string | null, ...o }))
  assert.deepEqual(sameName(mine, [mine, copy, ...rest]), [copy])
  assert.deepEqual(sameName(rest[2], [mine, copy, ...rest, { ...rest[2], id: 'w' }]), [])
  assert.equal(twiceText(makeT('en'), { id: 'x', name: 'Hosting', ranges: [march, { start: '2027-05-01', end: null }] }, d => d), 'Another schedule, Hosting, also bills 2027-03-01 – 2027-03-31, from 2027-05-01.')
})

test('the plan names the last invoice, the days up to the end date that none bills, and those billed after it', () => {
  const plan = (over: Partial<RecurringSchedule>, covered: CoveredPeriod[] = []) => {
    const { ended, last, rest, beyond } = planNextPeriod(schedule(over), covered)
    const days = (ranges: CoveredPeriod[]) => ranges.map(r => `${r.start} – ${r.end}`)
    return { ended, last: last && `${last.date}: ${last.period.start} – ${last.period.end}`, rest: days(rest), beyond: days(beyond) }
  }
  const billed = [{ start: '2026-12-01', end: '2026-12-31' }]
  for (const [name, over, covered, expected] of [
    ['no end date', {}, [], { ended: false, last: null, rest: [], beyond: [] }],
    ['in arrears, to the last day of December', { end_date: '2026-12-31' }, [], { ended: false, last: dec, rest: [], beyond: [] }],
    ['in arrears, in the middle of December', { end_date: '2026-12-15' }, [], { ended: false, last: nov, rest: ['2026-12-01 – 2026-12-15'], beyond: [] }],
    ['in arrears, a day too long', { end_date: '2027-01-01' }, [], { ended: false, last: dec, rest: ['2027-01-01 – 2027-01-01'], beyond: [] }],
    ['in advance, to the last day of December', { end_date: '2026-12-31', in_advance: true }, [], { ended: false, last: ahead[2], rest: [], beyond: [] }],
    ['in advance, in the middle of December', { end_date: '2026-12-15', in_advance: true }, [], { ended: false, last: ahead[2], rest: [], beyond: ['2026-12-16 – 2026-12-31'] }],
    ['ended with what is billed', { next_date: '2027-02-01', end_date: '2026-12-31' }, billed, { ended: true, last: null, rest: [], beyond: [] }],
    ['ended in the middle of the next period', { next_date: '2027-02-01', end_date: '2027-01-15' }, billed, { ended: true, last: null, rest: ['2027-01-01 – 2027-01-15'], beyond: [] }],
    ['ended in the middle of a period that is billed', { next_date: '2027-01-01', end_date: '2026-12-15', in_advance: true }, billed, { ended: true, last: null, rest: [], beyond: ['2026-12-16 – 2026-12-31'] }],
    ['ended before days that are billed', { next_date: '2027-02-01', end_date: '2026-10-31' }, [{ start: '2026-11-01', end: '2026-11-30' }, ...billed], { ended: true, last: null, rest: [], beyond: ['2026-11-01 – 2026-12-31'] }],
    ['the last period is billed in part already: it is skipped', { end_date: '2026-12-31' }, [{ start: '2026-12-20', end: '2027-01-05' }], { ended: false, last: nov, rest: [], beyond: ['2027-01-01 – 2027-01-05'] }],
    ['the unfinished period is billed in part already', { next_date: '2027-01-01', end_date: '2026-12-15' }, [{ start: '2026-12-10', end: '2027-01-10' }], { ended: true, last: null, rest: ['2026-12-01 – 2026-12-09'], beyond: ['2026-12-16 – 2027-01-10'] }],
    ['an end date too far off to walk to', { interval: 'weekly', end_date: '2099-12-31' }, [], { ended: false, last: null, rest: [], beyond: [] }],
  ] as [string, Partial<RecurringSchedule>, CoveredPeriod[], ReturnType<typeof plan>][]) assert.deepEqual(plan(over, covered), expected, name)
})

test('nothing else compares an end date', () => {
  assert.equal(pastEnd(schedule({ end_date: null }), '2099-01-01'), false)
  const root = join(import.meta.dirname, '..', '..')
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f) && !f.includes('__tests__'))
  const compared = files.flatMap(f => readFileSync(join(root, f), 'utf8').split('\n').flatMap(l => (/\bend_date!?\)?\s*[<>]=?\s|\s[<>]=?\s+[\w.!?]*\bend_date\b/.test(l) ? [`${f}: ${l.trim()}`] : [])))
  assert.deepEqual(compared.map(c => c.split(':')[0]), [join('lib', 'utils', 'recurring.ts')], compared.join('\n'))
})
