// Recording a payment on the invoice page: what is stored, and what the owner reads when the step to "paid"
// that follows it works, fails or is not due (lib/services/payments.ts, components/layout/PaymentPanel.tsx).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase } from '@/lib/__tests__/fake-supabase'
import { makeT } from '@/lib/i18n'
import { recordInvoicePayments } from '@/lib/services/payments'
import { nothingOpen } from '@/lib/status'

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

  // One message for the failed step: of two, the later one covers the other. Two sentences take longer to read. Refused,
  // the invoice is not paid; when only the answer got lost (an error without a code, as DOWN) it may well be
  assert.match(panel, /if \(statusError\) toast\.error\(statusError\.code \? t\('payments\.recordedNotPaid', \{ label, error: dbErrorMessage\(t, statusError\) \}\) : t\('payments\.recordedPaidUnknown', \{ label \}\), \{ duration: 8000 \}\)\n\s*else toast\.success\(t\(settled \? 'payments\.recordedAndPaid' : 'payments\.recorded', \{ label \}\)\)/)
  assert.equal(panel.match(/'payments\.recordedAndPaid'/g)?.length, 1)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('payments.recordedNotPaid', { label: makeT(lang)('payments.paymentRecorded'), error: '…' })), [
    'Zahlung erfasst, aber die Rechnung ist nicht als bezahlt markiert. …', 'Payment recorded, but the invoice is not marked as paid. …',
  ])
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('payments.recordedPaidUnknown', { label: makeT(lang)('payments.paymentRecorded') })), [
    'Zahlung erfasst. Ob die Rechnung auch als bezahlt markiert ist, zeigt die Seite nach dem Neuladen.', 'Payment recorded. Reload the page to see whether the invoice is marked as paid too.',
  ])
})

test('„Bezahlt“ in the status menu, after that step failed, promises no second payment', () => {
  const paid = (amount: number, kind = 'payment') => ({ amount, kind })
  for (const [name, total, payments, nothing] of [
    ['nothing paid', 1200, [], false], ['part of it', 1200, [paid(500)], false], ['a cent short', 1200, [paid(1199.99)], false],
    ['all of it', 1200, [paid(500), paid(700)], true], ['more than that', 1200, [paid(1250)], true],
    ['the rest written off', 1200, [paid(900), paid(300, 'writeoff')], true], ['a fee is no payment', 1200, [paid(1200, 'fee')], false],
    ['an invoice of zero', 0, [], true],
  ] as const) assert.equal(nothingOpen(total, [...payments]), nothing, name)

  const menu = readFileSync(join(import.meta.dirname, '..', '..', 'components/layout/DocumentStatusBar.tsx'), 'utf8')
  // A draft's lines may have edits that aren't stored yet: it is asked for its payment as before
  assert.match(menu, /const onlyMarked = !!doc\.number && total !== undefined && !!doc\.payments && nothingOpen\(total, doc\.payments\)/)
  assert.match(menu, /if \(recordsPayment\(s\)\) parts\.push\(t\(onlyMarked \? 'statusBar\.confirmPaidOnly' : 'statusBar\.confirmPayment'\)\)/)
  assert.match(menu, /\{confirm && recordsPayment\(confirm\) && !onlyMarked && paymentFields\(doc\.date\)\}/)
  // Nor does the message after it say that one was recorded; a draft gets its payment together with its number
  assert.match(menu, /toast\.success\(recordsPayment\(newStatus\) && !onlyMarked \? t\('statusBar\.markedPaid'\) : t\('statusBar\.statusUpdated'/)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('statusBar.confirmPaidOnly')), [
    'Es ist nichts mehr offen: Die Rechnung wird nur als bezahlt markiert, ohne weitere Zahlung.', 'Nothing is left to pay: the invoice is only marked as paid, no payment is added.',
  ])
})

// Only a new due date brought the page up to date. With the amount raised in the editor, „Bezahlt“ promised no payment and
// recorded one, and the old amount entered on the payment card made the invoice paid, with the rest still open
test('what is changed on an issued invoice reaches the payment card and „Bezahlt“ with that save', () => {
  const hook = readFileSync(join(import.meta.dirname, '..', '..', 'components/forms/builder/useDocumentForm.ts'), 'utf8')
  assert.match(hook, /if \(mountedRef\.current && \(saved\.statusChanged \|\| \(type === 'invoice' && !!doc\?\.number\)\)\) router\.refresh\(\)\n[\s\S]+?\n {6}return id\n/)
})

test('every red on the payment card has its lighter one for dark mode', () => {
  const reds = panel.match(/['"`][^'"`]*\btext-red-\d+[^'"`]*['"`]/g) ?? []
  assert.ok(reds.length >= 3)
  for (const classes of reds) assert.match(classes, /dark:(hover:)?text-red-/, classes)
})
