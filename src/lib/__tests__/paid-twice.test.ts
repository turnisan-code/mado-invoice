// „Bezahlt“ twice at nearly the same moment: the connection broke and the owner tapped again while the server was still at
// it, or the list and the invoice's page did it together. Both requests counted the same open balance and each recorded it:
// 1200 became 2400. The real route on a stand-in database; made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { closingPaymentId } from '@/lib/services/closing-payment'
import { paidBefore, removedBefore } from '@/lib/services/payments'
import { fakeSupabase, hasFilter, type Op } from './fake-supabase'

type Pay = { id: string; document_id: string; amount: number; kind: string; date: string; method: string }
// As alike as two ids can be: a payment that got the id of another invoice's would be left out without a word
const [A, B] = ['1', '2'].map(n => `00000000-0000-4000-8000-00000000000${n}`)
const world = {
  status: {} as Record<string, string>, price: {} as Record<string, number>, payments: [] as Pay[], events: [] as string[],
  // How many requests read the invoices before the first of them gets its answer
  together: 1, waiting: [] as (() => void)[],
  // The next step to „Bezahlt“ fails, after the payment was stored
  stuck: false,
  reset(together: number) {
    Object.assign(this, { status: { [A]: 'sent', [B]: 'overdue' }, price: { [A]: 1000, [B]: 500 }, payments: [], events: [], together, waiting: [], stuck: false })
  },
  // As „Entfernen“ on the invoice's page does it, with its line in the history unless its answer got lost
  remove(id: string, lost = false) {
    this.payments = this.payments.filter(p => p.id !== id)
    if (!lost) this.events.push('1 payment_removed')
    this.status[A] = 'overdue'
  },
  async read(ids: string[], types: string[]) {
    const rows = ids.filter(id => ['draft', 'sent', 'overdue'].includes(this.status[id])).map(id => ({
      id, number: `R-${id.at(-1)}`, status: this.status[id], date: '2026-12-01', tax_treatment: 'at_vat', discount_type: null, discount_value: null, clients: null,
      document_items: [{ line_type: 'item', sort_order: 0, quantity: 1, unit_price: this.price[id], vat_rate: 20, discount_type: null, discount_value: null }],
      payments: this.payments.filter(p => p.document_id === id).map(({ id: key, amount, kind }) => ({ id: key, amount, kind })),
      document_events: this.events.filter(e => types.some(type => e === `${id.at(-1)} ${type}`)).map((_, i) => ({ id: `e${i}` })),
    }))
    if (this.waiting.length + 1 < this.together) await new Promise<void>(go => { this.waiting.push(go) })
    else { this.together = 1; this.waiting.splice(0).forEach(go => go()) }
    return rows
  },
  client() {
    const fake = fakeSupabase((op: Op) => {
      const ids = op.filters.find(f => f[0] === 'in' && f[1] === 'id')?.[2] as string[] | undefined
      if (op.single) {
        const id = op.filters[0][2] as string
        return { data: { status: this.status[id], payments: this.payments.filter(p => p.document_id === id) } }
      }
      if (op.table === 'documents' && op.action === 'select') {
        return this.read(ids!, op.filters.find(f => f[1] === 'document_events.type')?.slice(2).flat() as string[]).then(data => ({ data }))
      }
      if (op.table === 'documents' && op.action === 'update') {
        if (this.stuck) { this.stuck = false; return { error: { code: '57014', message: 'canceling statement due to statement timeout' } } }
        const moved = ids!.filter(id => hasFilter(op, 'in', 'status') && ['sent', 'overdue'].includes(this.status[id]))
        for (const id of moved) this.status[id] = 'paid'
        return { data: moved.map(id => ({ id })) }
      }
      if (op.table === 'document_events') { const e = op.values as { document_id: string; type: string }; this.events.push(`${e.document_id.at(-1)} ${e.type}`); return { data: null } }
      const added: Pay[] = []
      for (const r of [op.values].flat() as Pay[]) {
        if (!r.id || ![...this.payments, ...added].some(p => p.id === r.id)) added.push({ ...r, id: r.id ?? `made-${this.payments.length + added.length}` })
        else if (!op.ignoreDuplicates) return { error: { code: '23505', message: 'duplicate key' } }
      }
      this.payments.push(...added)
      return { data: added }
    })
    const auth = { getUser: async () => ({ data: { user: { id: 'u1', factors: [] } }, error: null }), mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: 'aal1', nextLevel: 'aal1' } }) } }
    return Object.assign(fake.client, { auth })
  },
}
Object.assign(globalThis, { paidWorld: world })
const STAND_INS: Record<string, string> = {
  '@/lib/supabase/server': 'export const createClient = async () => paidWorld.client()',
  '@/lib/services/issue': 'export const startIssueBatches = async () => ({ batches: [] }), issueMany = async () => ({ notes: [], failed: null })',
  '@/lib/i18n/server': "export const getT = async () => ({ t: k => k, lang: 'de' })",
}
type Next = (specifier: string, context: unknown) => unknown
const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: { resolve(specifier: string, context: unknown, next: Next): unknown }): void }
registerHooks({
  resolve: (specifier, context, next) => specifier in STAND_INS
    ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[specifier])}`, shortCircuit: true } : next(specifier, context),
})

async function paid(ids: string[], paidDate = '2026-12-10', method = 'bank') {
  const { PATCH } = await import('@/app/api/invoices/bulk/route')
  const res = await PATCH(new Request('https://mado.example/api/invoices/bulk', { method: 'PATCH', body: JSON.stringify({ ids, status: 'paid', paidDate, method }) }))
  const { updated, recorded } = await res.json()
  return [res.status, updated, recorded]
}
const money = () => world.payments.map(p => `${p.document_id.at(-1)} ${p.amount}`).sort()

test('„Bezahlt“ twice at the same moment records the money once, and its history says so once', async () => {
  world.reset(2)
  // The one whose payment was left alone doesn't count it as its own
  assert.deepEqual((await Promise.all([paid([A]), paid([A])])).map(r => r.join()).sort(), ['200,0,0', '200,1,1'])
  assert.deepEqual([money(), world.status[A]], [['1 1200'], 'paid'])
  assert.deepEqual(world.events.sort(), ['1 payment_added', '1 status_changed'])
})

test('from the page and from the list together: the other invoices of the list get theirs all the same', async () => {
  world.reset(2)
  assert.deepEqual((await Promise.all([paid([A]), paid([B, A])])).map(r => r[0]), [200, 200])
  assert.deepEqual([money(), world.status], [['1 1200', '2 600'], { [A]: 'paid', [B]: 'paid' }])
  assert.deepEqual(world.events.filter(e => e.endsWith('payment_added')).sort(), ['1 payment_added', '2 payment_added'])
})

test('one after the other: what a raised price leaves open is another payment, also after one was removed', async () => {
  world.reset(1)
  await paid([A])
  world.price[A] = 1500
  world.status[A] = 'sent'
  await paid([A])
  assert.deepEqual(money(), ['1 1200', '1 600'])
  world.remove(world.payments[0].id)
  await paid([A])
  assert.deepEqual([money(), new Set(world.payments.map(p => p.id)).size], [['1 1200', '1 600'], 2])
})

// Removed on the phone and recorded with the right date, the payment had the id of the removed one: the desktop, which still
// showed that one, removed the new one, and the paid invoice was overdue again
test('a payment recorded anew after one was removed is another one for a page that still shows the removed one', async () => {
  world.reset(1)
  await paid([A], '2026-12-28')
  const [shown] = world.payments
  world.remove(shown.id)
  world.together = 2
  await Promise.all([paid([A]), paid([A])])
  assert.deepEqual(world.payments.map(p => p.date), ['2026-12-10'], 'twice at the same moment is once, then too')
  world.remove(shown.id)
  assert.deepEqual(world.payments.map(p => p.date), ['2026-12-10'])
})

// „Entfernen“ whose answer got lost leaves no line in the history. Pressed once more on that page, it removed the payment
// recorded on the other device in between
test('nor when the removal left no line in the history, as its answer got lost', async () => {
  world.reset(1)
  await paid([A], '2026-12-28')
  const [shown] = world.payments
  world.remove(shown.id, true)
  world.together = 2
  assert.deepEqual((await Promise.all([paid([A]), paid([A])])).map(r => r[1]).sort(), [0, 1], 'twice at the same moment is once, then too')
  world.remove(shown.id)
  assert.deepEqual(world.payments.map(p => p.date), ['2026-12-10'])
})

test('the id of the closing payment is a free one, the same for the same payments and another for every invoice', () => {
  const first = closingPaymentId(A, [], 0), other = { id: '9a9a9a9a-1111-4111-8111-9a9a9a9a9a9a' }
  assert.match(first, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  assert.deepEqual([closingPaymentId(A, [], 0), closingPaymentId(A, [other], 0)], [first, first])
  const second = closingPaymentId(A, [other, { id: first }], 0), third = closingPaymentId(A, [{ id: second }, { id: first }], 0)
  assert.equal(new Set([first, second, third, closingPaymentId(B, [], 0), closingPaymentId(A, [{ id: second }], 1), closingPaymentId(A, [], 2)]).size, 6)
})

// After a lost answer the second try finds nothing left to do. That is no refusal: the invoice is paid. With the date or the
// method corrected in between it is not what the owner confirmed, though: said as done, the money stood in the wrong UVA month
test('nothing left to do: done when the payment is stored as confirmed, otherwise the owner is told to look at it', async () => {
  const before = async (date: string, method: 'bank' | 'cash', id = A) => (await paidBefore(world.client(), id, { date, method })).before
  for (const together of [1, 2]) {
    world.reset(together)
    const tries = [() => paid([A], '2026-11-28'), () => paid([A], '2026-12-02', 'cash')]
    const told = together === 2 ? await Promise.all(tries.map(t => t())) : [await tries[0](), await tries[1]()]
    const [stored] = world.payments
    assert.deepEqual([world.payments.length, told.map(r => r[1]).sort()], [1, [0, 1]])
    assert.deepEqual(await Promise.all([before('2026-11-28', 'bank'), before('2026-12-02', 'cash')]), stored.method === 'bank' ? ['done', 'otherwise'] : ['otherwise', 'done'])
    assert.deepEqual(await Promise.all([before(stored.date, stored.method === 'bank' ? 'cash' : 'bank'), before('2026-12-10', 'bank', B)]), ['otherwise', null])
    // Nothing was open, so nothing was asked
    assert.equal((await paidBefore(world.client(), A, null)).before, 'done')
  }
  const kinds = async (...payments: object[]) => (await paidBefore(fakeSupabase(() => ({ data: { status: 'paid', payments } })).client, A, { date: '2026-12-10', method: 'bank' })).before
  assert.deepEqual([await kinds(), await kinds({ kind: 'skonto', date: '2026-12-10', method: 'bank' })], ['done', 'otherwise'], 'an invoice of zero has no payment, a Skonto is none')
  // No answer to that question either: the menu said the invoice couldn't be marked as paid, and it was paid
  const lost = { code: '', message: 'TypeError: Failed to fetch' }
  assert.deepEqual(await paidBefore(fakeSupabase(() => ({ error: lost })).client, A, null), { before: null, error: lost })

  const menu = readFileSync(join(import.meta.dirname, '../../components/layout/DocumentStatusBar.tsx'), 'utf8')
  assert.equal(menu.match(/if \(!\(onlyMarked \? data\.updated : data\.recorded\) && await refused\(\)\) return/g)?.length, 2)
  assert.match(menu, /const \{ before, error \} = await paidBefore\(supabase, doc\.id, onlyMarked \? null : \{ date: paidDate, method: paidMethod \}, doc\.payments \?\? \[\]\)\s+if \(before === 'done'\) return false\s+if \(before\) \{ setConfirm\(null\); setIssue\(null\); router\.refresh\(\) \}\s+toast\.error\(error \? dbErrorMessage\(t, error\) : t\(before \? 'statusBar\.paidOtherwise' : 'statusBar\.cannotMarkPaid'\)/)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('statusBar.paidOtherwise')), [
    'Schon als bezahlt erfasst, aber mit anderem Datum oder anderer Zahlungsart. Bitte unter „Zahlungen“ prüfen.', 'Already recorded as paid, but with another date or method. Check it under “Payments”.',
  ])
})

// 200 came on the day the owner corrects the date to: that part payment was taken for the money of „Bezahlt“, which is stored
// under the first date
test('a part payment the page showed already is not the money „Bezahlt“ was pressed for', async () => {
  world.reset(1)
  world.payments.push({ id: 'part', document_id: A, amount: 200, kind: 'payment', date: '2026-12-10', method: 'bank' })
  const shown = [...world.payments]
  await paid([A], '2026-11-28')
  assert.deepEqual([money(), await paid([A], '2026-12-10')], [['1 1000', '1 200'], [200, 0, 0]])
  const before = async (date: string) => (await paidBefore(world.client(), A, { date, method: 'bank' }, shown)).before
  assert.deepEqual([await before('2026-12-10'), await before('2026-11-28')], ['otherwise', 'done'])
})

// The first try stored the payment and then failed at the step to „Bezahlt“, or a payment typed by hand did. Pressed (again) with
// another date, „Bezahlt“ only marked the invoice, and the menu said „offener Betrag als Zahlung erfasst“ of the wrong month
test('marked without a payment of its own is not told as recorded: the menu looks at what is stored', async () => {
  world.reset(1)
  world.stuck = true
  assert.equal((await paid([A], '2026-11-28'))[0], 500)
  assert.deepEqual([money(), world.status[A]], [['1 1200'], 'sent'])
  assert.deepEqual(await paid([A], '2026-12-02'), [200, 1, 0], 'marked, nothing recorded')
  assert.deepEqual([money(), world.status[A], world.payments[0].date], [['1 1200'], 'paid', '2026-11-28'])
  assert.equal((await paidBefore(world.client(), A, { date: '2026-12-02', method: 'bank' })).before, 'otherwise')
})

// Removed by a try whose answer got lost, or on another device: „Das hat nicht geklappt. Bitte noch einmal versuchen.“ was
// said then, on every further try too
test('a payment that is gone already is said to be, and the page shows what is stored', async () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, '../../..', path), 'utf8')
  assert.match(read('supabase/schema.sql'), /raise exception 'payment % not found', p_payment_id;/)
  const gone = { code: 'P0001', message: `payment ${A} not found` }
  const said = (error: { code: string; message: string }, row: object | null = { id: A }) => removedBefore(fakeSupabase(() => ({ data: row })).client, A, error)
  assert.deepEqual(await Promise.all([gone, { ...gone, message: `payment ${A} is booked` }, { code: '', message: 'TypeError: Failed to fetch' }].map(error => said(error))), [true, false, false])
  // Signed in without the code from the authenticator app, one sees neither the payment nor its invoice: it is still there
  assert.equal(await said(gone, null), false)
  for (const [card, id, closes] of [['PaymentPanel', 'documentId', 'setRemoving(false); return }'], ['CreditNoteSettlement', 'creditNoteId', 'return }']]) {
    const code = read(`src/components/layout/${card}.tsx`)
    const after = code.split(`if (error && !(await removedBefore(supabase, ${id}, error))) { toast.error(dbErrorMessage(t, error)); ${closes}\n`)[1] ?? ''
    assert.match(after, /^\s+if \(error\) toast\.info\(t\('payments\.removedBefore'\)\)\n[^}]*?setPendingRemove\(null\)\s+router\.refresh\(\)/, card)
  }
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('payments.removedBefore')), ['Die Zahlung war schon entfernt.', 'The payment was already removed.'])
})
