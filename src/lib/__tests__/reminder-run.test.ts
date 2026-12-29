// The daily run sends a reminder with the Mahnung and the invoice its text says are attached, or not at all: a client
// would look for what is not there, and the level would be used up. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import { fakeSupabase, hasFilter, type Op } from './fake-supabase'

const settings = {
  id: 's1', reminders_enabled: true, reminder_max_level: 3, reminder_grace_days: 7, reminder_interval_days: 14, reminder_fee: 10, reminder_interest_rate: 4,
  gmail_email: 'owner@example.com', gmail_refresh_token: 'x', company_name: 'Muster', iban: 'AT000000000000000001', bookamat_auto_sync: false,
}
const invoice = (n: number) => ({
  id: `i${n}`, type: 'invoice', status: 'overdue', number: `R-${n}`, date: '2026-10-01', due_date: '2026-10-15', language: 'de', currency: 'EUR', reminder_level: 0,
  reminder_sent_at: null, document_items: [], payments: [], clients: { id: 'k1', name: 'Kundin', company: null, email: 'kundin@example.com', cc_emails: [] },
})

// What the stand-ins below give the run, and what it did
const run = {
  broken: '', mails: [] as string[], ops: [] as Op[],
  // How many times recording a sent reminder fails, how long one takes, and the time that has passed
  unrecorded: 0, seconds: 0, passed: 0,
  client() {
    const fake = fakeSupabase(op => {
      if (op.action === 'update' && 'reminder_level' in (op.values as object) && this.unrecorded-- > 0) return { error: { message: 'down' } }
      if (op.action !== 'select') return { data: null }
      if (op.table === 'settings') return { data: settings }
      return { data: op.table === 'documents' && hasFilter(op, 'lt', 'reminder_level') ? [invoice(1), invoice(2)] : [] }
    })
    this.ops = fake.ops
    return fake.client
  },
  async pdf(name: string) {
    if (name === this.broken) throw new Error('storage down')
    if (name.startsWith('Mahnung')) this.passed += this.seconds * 1000
    return { buffer: Buffer.from('%PDF'), filename: `${name}.pdf` }
  },
}
Object.assign(globalThis, { reminderRun: run })
const STAND_INS: Record<string, string> = {
  '@/lib/supabase/service': 'export const createServiceClient = () => reminderRun.client()',
  '@/lib/pdf/reminder': `export const invoiceTotals = () => ({ total: 120, total_paid: 0, balance_due: 120 })
    export const renderReminderPdf = doc => reminderRun.pdf('Mahnung ' + doc.number)`,
  '@/lib/pdf/snapshot': "export const getIssuedPdf = (_, id) => reminderRun.pdf('Rechnung ' + id)",
  googleapis: `export const google = { auth: { OAuth2: class { setCredentials() {} on() {} } }, gmail: () => ({ users: { messages: { send: async m => {
    reminderRun.mails.push(Buffer.from(m.requestBody.raw, 'base64url').toString()) } } } }) }`,
}
type Next = (specifier: string, context: unknown) => unknown
const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: { resolve(specifier: string, context: unknown, next: Next): unknown }): void }
registerHooks({
  resolve: (specifier, context, next) => specifier in STAND_INS
    ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[specifier])}`, shortCircuit: true } : next(specifier, context),
})

async function daily(broken = '', over: Partial<typeof run> = {}) {
  Object.assign(run, { broken, mails: [], unrecorded: 0, seconds: 0, passed: 0, ...over })
  process.env.CRON_SECRET = 'made-up'
  const [{ GET }, { NextRequest }] = await Promise.all([import('@/app/api/cron/reminders/route'), import('next/server')])
  const res = await GET(new NextRequest('https://mado.example/api/cron/reminders', { headers: { authorization: 'Bearer made-up' } }))
  const { sent, errors } = await res.json() as { sent: number; errors: string[] }
  const levels = run.ops.filter(op => op.table === 'documents' && op.action === 'update' && 'reminder_level' in (op.values as object)).map(op => op.filters[0][2])
  return { sent, errors, levels, files: run.mails.map(mail => [...mail.matchAll(/filename="([^"]+)"/g)].map(m => m[1])) }
}

test('a reminder goes out with both PDFs; without one of them that invoice waits for the next run, and only that one', async t => {
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, () => {})
  const second = ['Mahnung R-2.pdf', 'Rechnung i2.pdf']
  assert.deepEqual(await daily(), { sent: 2, errors: [], levels: ['i1', 'i2'], files: [['Mahnung R-1.pdf', 'Rechnung i1.pdf'], second] })
  for (const broken of ['Mahnung R-1', 'Rechnung i1']) {
    assert.deepEqual(await daily(broken), { sent: 1, errors: ['R-1: not sent, a PDF could not be made (storage down)'], levels: ['i2'], files: [second] })
  }
})

test('no client gets the same reminder twice: it is recorded at the second try, and none starts shortly before the run is cut off', async t => {
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, () => {})
  const { now } = Date
  t.mock.method(Date, 'now', () => now() + run.passed)
  const { files: both } = await daily()
  assert.deepEqual(await daily('', { unrecorded: 1 }), { sent: 2, errors: [], levels: ['i1', 'i1', 'i2'], files: both })
  assert.deepEqual((await daily('', { unrecorded: 2 })).errors, ['R-1: sent but reminder level not recorded (down)'])
  assert.deepEqual(await daily('', { seconds: 30 }), { sent: 2, errors: [], levels: ['i1', 'i2'], files: both })
  assert.deepEqual(await daily('', { seconds: 46 }), { sent: 1, errors: ['left for the next run, the time was up: R-2'], levels: ['i1'], files: [both[0]] })
})
