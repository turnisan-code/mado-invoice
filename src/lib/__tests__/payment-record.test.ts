// Recording a payment on the invoice page: what is stored, and what the owner reads when the step to "paid"
// that follows it works, fails or is not due (lib/services/payments.ts, components/layout/PaymentPanel.tsx).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase } from '@/lib/__tests__/fake-supabase'
import { makeT } from '@/lib/i18n'
import { recordInvoicePayments } from '@/lib/services/payments'

const panel = readFileSync(join(import.meta.dirname, '..', '..', 'components/layout/PaymentPanel.tsx'), 'utf8')
const DOWN = { code: '', message: 'TypeError: Load failed' }

async function record(amount: number, fails: 'nothing' | 'the payment' | 'the step to paid') {
  const db = fakeSupabase(op => {
    if (op.table === 'payments') return fails === 'the payment' ? { error: DOWN } : { data: (op.values as object[]).map((row, i) => ({ id: `p${i}`, ...row })) }
    if (op.table === 'documents') return fails === 'the step to paid' ? { error: DOWN } : { data: [{ id: 'd1' }] }
    return { data: null }
  })
  const r = await recordInvoicePayments(db.client, { id: 'd1', status: 'sent', total: 1200, payments: [] },
    [{ date: '2026-12-28', amount, note: null, kind: 'payment', method: 'bank', reference: null }])
  return [r.added.length, r.error?.message, r.settled, r.statusError?.message, db.ops.some(op => op.table === 'documents' && op.action === 'update')]
}

test('"marked as paid" is said only when that step worked; the payment stays recorded either way', async () => {
  assert.deepEqual(await record(1200, 'nothing'), [1, undefined, true, undefined, true])
  assert.deepEqual(await record(1200, 'the step to paid'), [1, undefined, true, DOWN.message, true])
  assert.deepEqual(await record(500, 'nothing'), [1, undefined, false, undefined, false])
  assert.deepEqual(await record(1200, 'the payment'), [0, DOWN.message, false, undefined, false])

  // One message for the failed step: of two, the later one covers the other. Two sentences take longer to read
  assert.match(panel, /if \(statusError\) toast\.error\(t\('payments\.recordedNotPaid', \{ label, error: dbErrorMessage\(t, statusError\) \}\), \{ duration: 8000 \}\)\n\s*else toast\.success\(t\(settled \? 'payments\.recordedAndPaid' : 'payments\.recorded', \{ label \}\)\)/)
  assert.equal(panel.match(/'payments\.recordedAndPaid'/g)?.length, 1)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('payments.recordedNotPaid', { label: makeT(lang)('payments.paymentRecorded'), error: '…' })), [
    'Zahlung erfasst, aber die Rechnung ist nicht als bezahlt markiert. …', 'Payment recorded, but the invoice is not marked as paid. …',
  ])
})

test('every red on the payment card has its lighter one for dark mode', () => {
  const reds = panel.match(/['"`][^'"`]*\btext-red-\d+[^'"`]*['"`]/g) ?? []
  assert.ok(reds.length >= 3)
  for (const classes of reds) assert.match(classes, /dark:(hover:)?text-red-/, classes)
})
