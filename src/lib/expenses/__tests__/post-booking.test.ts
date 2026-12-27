// What the posting core refuses by itself (lib/expenses/post-booking.ts), whatever its caller forgot:
// anything outside production, a booking over an attempt that was not looked up, a second booking
// under one claim. What a line's booking does with it is book.test.ts's.
// Made-up ids, titles, amounts and credentials only.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import type { BankLinePending } from '@/types'
import { adoptBooking, attachLater, discardAttempt, forgetBooking, postBooking, settleAttempt, underClaim, type BookableRow, type LoadReceipt, type PreparedBooking, type RowText } from '../post-booking'

const CREDS = { username: 'synthetic', apiKey: 'not-a-key', country: 'at' }
// Each text says which it is
const text = new Proxy({}, { get: (_, key) => (['inProgress', 'receiptNotAttached', 'receiptAttachNoTime', 'nothingToAttach', 'nothingToForget'].includes(String(key)) ? String(key) : () => String(key)) }) as RowText
const ROW: BookableRow = { table: 'bank_lines', column: 'bank_line_id', id: 'row-1', text, receipt: { id: 'row-1', receipt_path: null, receipt_name: null } }
const PREP: PreparedBooking = {
  year: 2026, kind: 'expense', receipt: false, beleg: false,
  payload: { title: 'Testmiete', date: '2026-06-15', date_invoice: null, amounts: [{ bankaccount: 1, costaccount: 2, purchasetaxaccount: 3, amount: '12.00', tax_percent: '20.00' }], vatin: '', country: 'AT', description: '' } as unknown as PreparedBooking['payload'],
}
const HOW = { aside: [], seen: [], heal: true }
const PENDING: BankLinePending = { year: 2026, kind: 'expense', booking_id: null, amount: -12, date: '2026-06-15', title: 'Testmiete', at: '2026-06-20T10:00:00Z' }
const loadReceipt: LoadReceipt = async () => ({ ok: true, bytes: new TextEncoder().encode('%PDF-1.7 made up'), name: 'beleg.pdf' })

const savedEnv = process.env.VERCEL_ENV
const realFetch = globalThis.fetch
let sent: string[] = []
beforeEach(() => {
  process.env.VERCEL_ENV = 'production'
  sent = []
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    sent.push(init?.method ?? 'GET')
    return new Response(JSON.stringify(init?.method === 'POST' ? { id: 9001 } : { results: [], next: null }), { status: 200 })
  }) as typeof fetch
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
  globalThis.fetch = realFetch
})
const rows = (pending: BankLinePending | null = null) => fakeSupabase(op =>
  (op.table === 'bank_lines' && op.returning ? { data: [{ id: 'row-1', bookamat_pending: pending }] } : { data: [] }))
const released = (op: Op | undefined) => !!op && op.table === 'bank_lines' && (op.values as { bookamat_claim?: unknown }).bookamat_claim === null && hasFilter(op, 'eq', 'bookamat_claim')

test('outside production nothing is claimed, asked or sent, whatever the caller checked', async () => {
  process.env.VERCEL_ENV = 'preview'
  const { client, ops } = rows(PENDING)
  let ran = false
  const calls: Record<string, () => Promise<unknown>> = {
    book: () => underClaim(client, CREDS, ROW, {}, async () => { ran = true }),
    attach: () => attachLater(client, CREDS, ROW, loadReceipt),
    forget: () => forgetBooking(client, CREDS, ROW),
    discard: () => discardAttempt(client, CREDS, ROW, { force: true }),
  }
  for (const [name, call] of Object.entries(calls)) await assert.rejects(call(), { code: 'preview' }, name)
  assert.deepEqual([ran, ops.length, sent.length], [false, 0, 0])
})

test('posted only once an earlier attempt is settled, and one booking per claim', async () => {
  const { client, ops } = rows()
  const result = await underClaim(client, CREDS, ROW, {}, async claim => {
    await assert.rejects(postBooking(claim, PREP, HOW), /settleAttempt/)
    assert.equal(sent.length, 0)
    assert.equal(await settleAttempt(claim), null)
    const posted = await postBooking(claim, PREP, HOW)
    await assert.rejects(postBooking(claim, PREP, HOW), /settleAttempt/)
    return posted
  })
  assert.ok(result !== 'busy' && result !== 'no_time' && result.status === 'booked')
  assert.deepEqual(sent, ['POST'])
  assert.ok(released(ops.at(-1)))
})

test('not posted over an attempt still open, nor again under the claim of a post whose answer was lost', async () => {
  const { client } = rows({ ...PENDING, at: new Date().toISOString() })
  await underClaim(client, CREDS, ROW, {}, async claim => {
    const settled = await settleAttempt(claim)
    assert.ok(settled?.status === 'error' && settled.code === 'unconfirmed')
    await assert.rejects(postBooking(claim, PREP, HOW), /settleAttempt/)
  })
  assert.deepEqual(sent, ['GET'])

  sent = []
  globalThis.fetch = (async () => { sent.push('POST'); throw new TypeError('fetch failed') }) as typeof fetch
  await underClaim(rows().client, CREDS, ROW, {}, async claim => {
    assert.equal(await settleAttempt(claim), null)
    await assert.rejects(postBooking(claim, PREP, HOW), { code: 'unconfirmed' })
    await assert.rejects(postBooking(claim, PREP, HOW), /settleAttempt/)
  })
  assert.deepEqual(sent, ['POST'])
})

test('one made by hand is recorded once an earlier attempt is settled: its number journaled first, nothing posted', async () => {
  const { client, ops } = rows()
  const made = { year: 2026, kind: 'expense' as const, booking_id: '7001', amount: -12, date: '2026-06-15', title: 'Testmiete' }
  await underClaim(client, CREDS, ROW, {}, async claim => {
    await assert.rejects(adoptBooking(claim, made), /settleAttempt/)
    assert.equal(await settleAttempt(claim), null)
    await adoptBooking(claim, made)
    await assert.rejects(postBooking(claim, PREP, HOW), /settleAttempt/)
  })
  assert.deepEqual(sent, [])
  const written = ops.filter(op => op.action !== 'select').map(op => (op.action === 'insert' ? 'recorded' : Object.entries(op.values as object).map(([k, v]) => `${k}: ${k === 'bookamat_pending' ? v?.booking_id ?? null : k === 'bookamat_claim' ? v && 'taken' : v}`).join(', ')))
  assert.deepEqual(written, ['bookamat_claim: taken', 'bookamat_pending: 7001', 'recorded', 'status: booked, bookamat_pending: null, bookamat_claim: null', 'bookamat_claim: null'])
})

test('settling alone posts nothing: an attempt Bookamat never got is cleared, the claim released', async () => {
  const { client, ops } = rows(PENDING)
  assert.equal(await underClaim(client, CREDS, ROW, {}, settleAttempt), null)
  assert.deepEqual(sent, ['GET'])
  assert.ok(ops.some(op => op.action === 'update' && (op.values as { bookamat_pending?: unknown }).bookamat_pending === null))
  assert.ok(released(ops.at(-1)))
})

test('the claim is released when the caller\'s own checks throw', async () => {
  const { client, ops } = rows()
  await assert.rejects(underClaim(client, CREDS, ROW, {}, async () => { throw new Error('not readable') }), /not readable/)
  assert.equal(ops.length, 2)
  assert.ok(released(ops.at(-1)))
})
