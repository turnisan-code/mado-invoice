// „Senden“ tapped again because the answer to the first tap got lost on the way: the client got a reminder and then the
// next one, with its fee, under the first one's text, or the same invoice twice. The real routes, with stand-ins for the
// database, Gmail and the PDFs; made-up data only.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { forgetSendIds, sendIdOf } from '@/components/forms/builder/send-id'
import { fakeSupabase, type Op } from './fake-supabase'

const ID = '00000000-0000-4000-8000-000000000001'
const settings = {
  id: 's1', reminder_max_level: 3, reminder_grace_days: 7, reminder_fee: 10, reminder_interest_rate: 4, gmail_email: 'owner@example.com', gmail_refresh_token: 'x',
  company_name: 'Muster', iban: 'AT000000000000000001',
}
const invoice = () => ({
  id: ID, type: 'invoice', status: 'overdue', number: 'R-7', date: '2026-10-01', due_date: '2026-10-15', language: 'de', currency: 'EUR', reminder_level: 0,
  reminder_sent_at: null as string | null, document_items: [], payments: [], clients: { id: 'k1', name: 'Kundin', company: null, email: 'kundin@example.com', cc_emails: [] },
})
type Event = { type: string; detail: Record<string, unknown>; created_at: string }
const world = {
  row: invoice(), events: [] as Event[], mails: [] as string[][], historyDown: false, gmailDown: false,
  client() {
    const fake = fakeSupabase((op: Op) => {
      const sendId = op.filters.find(f => f[1] === 'detail->>send_id')?.[2]
      if (op.table === 'documents' && op.action === 'update') Object.assign(this.row, op.values)
      if (op.table === 'document_events' && op.action === 'insert') this.events.push({ ...op.values as Event, created_at: new Date().toISOString() })
      if (op.action !== 'select') return { data: null }
      if (op.table === 'document_events') return this.historyDown ? { error: { message: 'down' } } : { data: this.events.filter(e => e.type === 'emailed' && e.detail.send_id === sendId) }
      return { data: op.table === 'settings' ? settings : { ...this.row } }
    })
    const auth = { getUser: async () => ({ data: { user: { id: 'u1', factors: [] } }, error: null }), mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: 'aal1', nextLevel: 'aal1' } }) } }
    return Object.assign(fake.client, { auth })
  },
  async send(raw: string) {
    if (this.gmailDown) throw new Error('Gmail is down')
    this.mails.push([...Buffer.from(raw, 'base64url').toString().matchAll(/filename="([^"]+)"/g)].map(m => m[1]))
  },
}
Object.assign(globalThis, { sendWorld: world })
const STAND_INS: Record<string, string> = {
  '@/lib/supabase/server': 'export const createClient = async () => sendWorld.client()',
  '@/lib/pdf/reminder': `const name = level => ['', 'Zahlungserinnerung', '1. Mahnung', '2. Mahnung'][level]
    export const invoiceTotals = () => ({ total: 120, total_paid: 0, balance_due: 120 })
    export const reminderFilename = (title, number) => title + ' ' + number + '.pdf'
    export const renderReminderPdf = async (doc, s, level) => ({ buffer: Buffer.from('%PDF'), filename: name(level) + ' ' + doc.number + '.pdf' })`,
  '@/lib/pdf/snapshot': `export class ArchiveError extends Error {}
    export const getIssuedPdf = async () => ({ buffer: Buffer.from('%PDF'), filename: 'R-7.pdf', doc: sendWorld.row, settings: {} })`,
  '@/lib/pdf/render': "export class DocumentNotFoundError extends Error {}; export const pdfFilename = number => number + '.pdf'",
  '@/lib/pdf/stamp': 'export const withCancelStamp = async (_, doc, buffer) => buffer',
  '@/lib/pdf/drive': 'export const archiveToDrive = async () => null',
  '@/lib/einvoice/export': 'export const exportEInvoice = async () => null',
  googleapis: `export const google = { auth: { OAuth2: class { setCredentials() {} on() {} } }, gmail: () => ({ users: { messages: { send: async m => {
    await sendWorld.send(m.requestBody.raw) } } } }) }`,
}
type Next = (specifier: string, context: unknown) => unknown
const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: { resolve(specifier: string, context: unknown, next: Next): unknown }): void }
registerHooks({
  resolve: (specifier, context, next) => specifier in STAND_INS
    ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[specifier])}`, shortCircuit: true } : next(specifier, context),
})
const fresh = (t: TestContext) => {
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, () => {})
  // Each reminder a second after the one before
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T10:00:00Z') })
  Object.assign(world, { row: invoice(), events: [], mails: [], historyDown: false, gmailDown: false })
}

async function reminder(t: TestContext) {
  const [{ GET, POST }, { NextRequest }] = await Promise.all([import('@/app/api/invoices/[id]/reminder/route'), import('next/server')])
  const url = `https://mado.example/api/invoices/${ID}/reminder`, params = Promise.resolve({ id: ID })
  const draft = await (await GET(new NextRequest(url), { params })).json() as { title: string; subject: string; body: string; lastSentAt?: string | null }
  const send = async (mode: 'gmail' | 'manual' = 'gmail', lastSentAt = draft.lastSentAt) => {
    t.mock.timers.tick(1000)
    const { subject, body } = draft
    return await (await POST(new NextRequest(url, { method: 'POST', body: JSON.stringify({ mode, to: 'kundin@example.com', cc: '', bcc: '', subject, body, lastSentAt }) }), { params })).json() as Record<string, unknown>
  }
  return { draft, send }
}

test('a reminder tried again goes out once and moves up one level; the answer names the one that is out', async t => {
  const first = ['Zahlungserinnerung R-7.pdf', 'R-7.pdf'], second = ['1. Mahnung R-7.pdf', 'R-7.pdf']
  for (const mode of ['gmail', 'manual'] as const) {
    fresh(t)
    const { send } = await reminder(t)
    const done = await send(mode)
    assert.deepEqual([done.ok, done.already, done.level], [true, undefined, 1])
    assert.deepEqual(await send(mode), { ...done, already: true }, mode)
    assert.deepEqual([world.mails, world.row.reminder_level, world.events.length], [mode === 'gmail' ? [first] : [], 1, 1])
    // The dialog opened anew is about the next one
    const next = await reminder(t)
    assert.deepEqual([next.draft.title, next.draft.lastSentAt], ['1. Mahnung', done.sentAt])
    assert.equal((await next.send()).level, 2)
    assert.deepEqual(world.mails.at(-1), second)
    t.mock.timers.reset()
  }
  // At the last level the next one has the same level again: only the time tells them apart
  fresh(t)
  Object.assign(world.row, { reminder_level: 3, reminder_sent_at: '2026-12-01T08:00:00+00:00' })
  const last = await reminder(t)
  assert.deepEqual([(await last.send()).already, (await last.send()).already, world.mails.length], [undefined, true, 1])
})

test('a reminder that did not go out is sent by the next tap', async t => {
  fresh(t)
  const { send } = await reminder(t)
  world.gmailDown = true
  assert.equal((await send()).ok, undefined)
  world.gmailDown = false
  assert.deepEqual([(await send()).already, world.mails.length, world.row.reminder_level], [undefined, 1, 1])
})

test('a dialog loaded before this says nothing of the last reminder: it sends as ever', async t => {
  fresh(t)
  Object.assign(world.row, { reminder_level: 1, reminder_sent_at: '2026-12-01T08:00:00+00:00' })
  const { draft, send } = await reminder(t)
  delete draft.lastSentAt
  assert.deepEqual([(await send()).already, world.mails.length, world.row.reminder_level], [undefined, 1, 2])
})

test('the same email tried again goes out once; a changed one, one of a new dialog and one Gmail refused go out', async t => {
  fresh(t)
  const [{ POST }, { NextRequest }] = await Promise.all([import('@/app/api/gmail/send/route'), import('next/server')])
  const answer = (sendId?: string) => POST(new NextRequest('https://mado.example/api/gmail/send', {
    method: 'POST', body: JSON.stringify({ to: 'kundin@example.com', cc: '', bcc: '', subject: 'Rechnung R-7', body: 'Anbei.', documentId: ID, einvoice: null, sendId }),
  }))
  const send = async (sendId?: string) => (await answer(sendId)).status
  const [a, b] = ['a', 'b'].map(c => ID.replace(/^0{8}/, c.repeat(8)))
  world.gmailDown = true
  assert.deepEqual([await send(a), world.mails.length], [502, 0])
  world.gmailDown = false
  assert.deepEqual(await (await answer(a)).json(), { ok: true })
  t.mock.timers.tick(3_600_000)
  assert.deepEqual(await (await answer(a)).json(), { ok: true, already: true, sentAt: '2026-12-28T10:00:00.000Z' }, 'it says that nothing went out now')
  assert.equal(world.mails.length, 1)
  assert.deepEqual([await send(b), world.mails.length], [200, 2])
  assert.deepEqual(world.events.map(e => e.detail.send_id), [a, b], 'one line each in the history')
  // A page from before this, and a history that cannot be read: sent as ever
  assert.deepEqual([await send(), await send(), world.mails.length], [200, 200, 4])
  world.historyDown = true
  assert.deepEqual([await send(b), world.mails.length], [200, 5])
})

// An invoice made and emailed under „Neue Rechnung“ moves to its own page once the dialog is closed, with an editor of its
// own: the same email went out from there as a new one
test('an email keeps its id in every editor, until one of its document is known to be out', () => {
  const mail = { to: 'kundin@example.com', cc: '', bcc: '', subject: 'Rechnung R-7', body: 'Anbei.', documentId: ID, einvoice: null }
  const changed = { ...mail, body: 'Anbei!' }, other = { ...mail, documentId: ID.replace(/1$/, '2') }, id = sendIdOf(mail)
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.deepEqual([sendIdOf({ ...mail }) === id, sendIdOf(changed) === id, sendIdOf(other) === id], [true, false, false])
  forgetSendIds(other.documentId)
  assert.equal(sendIdOf(mail), id, 'another document\'s email says nothing about this one')
  forgetSendIds(ID)
  assert.notEqual(sendIdOf(mail), id)
})

const code = (f: string) => readFileSync(join(import.meta.dirname, '../../components', f), 'utf8')

test('both dialogs send what makes a second try known, end each request, and do not say that nothing was sent', () => {
  const editor = code('forms/DocumentBuilder.tsx'), dunning = code('layout/ReminderButton.tsx')
  assert.match(editor, /const sendId = sendIdOf\(mail\)[^]{0,250}signal: AbortSignal\.timeout\(ANSWER_MS\)[^]{0,150}JSON\.stringify\(\{ \.\.\.mail, sendId \}\)/)
  // Only an email known to be out starts anew: not a dialog closed after a lost answer and opened again
  assert.equal((editor.match(/forgetSendIds\(/g) ?? []).length, 1)
  assert.match(editor, /const \{ already, sentAt \} = await res\.json\(\)[^\n]*\s+forgetSendIds\(mail\.documentId\)\s+if \(already\) toast\.info\(t\('dunning\.already', \{ title: mail\.subject,[^\n]*\s+else toast\.success\(t\('builder\.emailSent'\)\)/)
  assert.match(editor, /if \(online\) toast\.error\(t\('messages\.sendUnanswered'\)[^\n]*\n\s+else toast\.error\(t\('builder\.emailFailed'\), \{ description: t\('messages\.network'\) \}\)/)
  assert.match(dunning, /lastSentAt: draft\.lastSentAt/)
  assert.match(dunning, /if \(mode === 'gmail' && online\) toast\.error\(t\('messages\.sendUnanswered'\)/)
  assert.match(dunning, /if \(data\.already\) toast\.info\(t\('dunning\.already'/)
  // Left after a lost answer and opened again: the next level was in it, under the button that named the one just sent
  assert.match(dunning, /const next = data as ReminderDraft\s+(?:\/\/[^\n]*\s+)?if \(next\.lastSentAt && Date\.parse\(next\.lastSentAt\) !== Date\.parse\(sentAt \?\? ''\)\) \{\s+toast\.info\(t\('dunning\.already', \{ title: nextTitle, [^\n]*\s+setOpen\(false\)\s+router\.refresh\(\)\s+return\s+\}\s+setDraft\(next\)/)
  assert.match(code('layout/InvoicePageClient.tsx'), /<ReminderButton\s+key=\{`\$\{reminderLevel\}:\$\{reminderSentAt \?\? ''\}`\}/, 'the refreshed page brings the button its next level')
  // Everything the dialog waits for with its buttons locked
  assert.equal((dunning.match(/\bfetch\(/g) ?? []).length, 4)
  assert.equal((dunning.match(/signal: AbortSignal\.timeout\(ANSWER_MS\)/g) ?? []).length + (dunning.match(/\{ signal \}/g) ?? []).length, 4)
  assert.doesNotMatch(dunning, /await logEvent/)
})
