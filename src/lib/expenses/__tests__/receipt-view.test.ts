// „Ansehen“ on a statement line's Beleg (lib/expenses/receipt-view.ts) against a stand-in Supabase
// and bucket: the line's own copy is signed for ten minutes and opens in the browser (no download
// name); a line that is not there, has no Beleg, or keeps one outside its folder gets nothing
// signed; a failed read or signing says so.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fakeSupabase, hasFilter, type Answer } from '@/lib/__tests__/fake-supabase'
import { receiptView, RECEIPT_VIEW_SECONDS } from '../receipt-view'

const LINE_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'
const PATH = `${LINE_ID}/gmail-0a1b2c3d-4e5f6a7b-Rechnung_910000000123.pdf`
const SIGNED = 'https://project.supabase.example/storage/v1/object/sign/receipts/x?token=t'

type Sign = { bucket: string; path: string; seconds: number; options?: unknown }

function client(line: Answer, sign: { data?: { signedUrl: string } | null; error?: { message: string; statusCode?: string } | null } = { data: { signedUrl: SIGNED } }) {
  const fake = fakeSupabase(() => line)
  const signs: Sign[] = []
  const storage = {
    from: (bucket: string) => ({
      createSignedUrl: async (path: string, seconds: number, options?: unknown) => {
        signs.push({ bucket, path, seconds, ...(options === undefined ? {} : { options }) })
        return { data: sign.data ?? null, error: sign.error ?? null }
      },
    }),
  }
  return { supabase: { ...fake.client, storage } as unknown as SupabaseClient, ops: fake.ops, signs }
}

describe('receiptView', () => {
  test('the line’s own copy: signed for ten minutes, to open in the browser', async () => {
    const c = client({ data: { receipt_path: PATH } })
    assert.deepEqual(await receiptView(c.supabase, LINE_ID), { ok: true, url: SIGNED })
    assert.equal(RECEIPT_VIEW_SECONDS, 600)
    assert.deepEqual(c.signs, [{ bucket: 'receipts', path: PATH, seconds: 600 }])
    assert.equal(c.ops.length, 1)
    const [op] = c.ops
    assert.equal(op.table, 'bank_lines')
    assert.equal(op.action, 'select')
    assert.equal(op.columns, 'receipt_path')
    assert.equal(op.single, 'maybe')
    assert.ok(hasFilter(op, 'eq', 'id', LINE_ID))
  })

  test('a Beleg uploaded by hand is signed the same way', async () => {
    const path = `${LINE_ID}/Quittung_Taxi.jpg`
    const c = client({ data: { receipt_path: path } })
    assert.deepEqual(await receiptView(c.supabase, LINE_ID), { ok: true, url: SIGNED })
    assert.deepEqual(c.signs, [{ bucket: 'receipts', path, seconds: 600 }])
  })

  test('no line (none, or not the owner’s): not found, nothing signed', async () => {
    const c = client({ data: null })
    const r = await receiptView(c.supabase, LINE_ID)
    assert.equal(r.ok, false)
    assert.deepEqual(r.ok ? null : [r.status, r.code], [404, 'not_found'])
    assert.equal(c.signs.length, 0)
  })

  test('a line without a Beleg: not found, nothing signed', async () => {
    const c = client({ data: { receipt_path: null } })
    const r = await receiptView(c.supabase, LINE_ID)
    assert.deepEqual(r.ok ? null : [r.status, r.code, r.error], [404, 'not_found', 'The line has no Beleg'])
    assert.equal(c.signs.length, 0)
  })

  test('a path outside the line’s folder is never signed', async () => {
    for (const path of [`${OTHER_ID}/rechnung.pdf`, `${LINE_ID}/../${OTHER_ID}/rechnung.pdf`, `${LINE_ID}/sub/rechnung.pdf`, 'rechnung.pdf']) {
      const c = client({ data: { receipt_path: path } })
      const r = await receiptView(c.supabase, LINE_ID)
      assert.deepEqual(r.ok ? null : [r.status, r.code], [404, 'not_found'], path)
      assert.equal(c.signs.length, 0, path)
    }
  })

  test('the line cannot be read: a database error, nothing signed', async () => {
    const c = client({ error: { message: 'permission denied for table bank_lines' } })
    const r = await receiptView(c.supabase, LINE_ID)
    assert.deepEqual(r.ok ? null : [r.status, r.code, r.error], [500, 'database', 'permission denied for table bank_lines'])
    assert.equal(c.signs.length, 0)
  })

  test('the bucket does not sign it: says why', async () => {
    const c = client({ data: { receipt_path: PATH } }, { error: { message: 'Object not found' } })
    const r = await receiptView(c.supabase, LINE_ID)
    assert.deepEqual(r.ok ? null : [r.status, r.code, r.error], [502, 'server_error', 'Object not found'])
  })

  test('a copy gone from the bucket: not found, not a server error', async () => {
    const c = client({ data: { receipt_path: PATH } }, { error: { message: 'Object not found', statusCode: '404' } })
    const r = await receiptView(c.supabase, LINE_ID)
    assert.deepEqual(r.ok ? null : [r.status, r.code], [404, 'not_found'])
  })

  test('a signing without a link is no link', async () => {
    const c = client({ data: { receipt_path: PATH } }, { data: null })
    const r = await receiptView(c.supabase, LINE_ID)
    assert.deepEqual(r.ok ? null : [r.status, r.code], [502, 'server_error'])
  })
})
