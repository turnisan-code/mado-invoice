// „Bezahlt“ twice at nearly the same moment: the connection broke and the owner tapped again while the server was still at
// it, or the list and the invoice's page did it together. Both requests counted the same open balance and each recorded it:
// 1200 became 2400. The real route on a stand-in database; made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { closingPaymentId } from '@/lib/services/closing-payment'
import { fakeSupabase, hasFilter, type Op } from './fake-supabase'

type Pay = { id: string; document_id: string; amount: number; kind: string; date: string; method: string }
// As alike as two ids can be: a payment that got the id of another invoice's would be left out without a word
const [A, B] = ['1', '2'].map(n => `00000000-0000-4000-8000-00000000000${n}`)
const world = {
  status: {} as Record<string, string>, price: {} as Record<string, number>, payments: [] as Pay[], events: [] as string[],
  // How many requests read the invoices before the first of them gets its answer
  together: 1, waiting: [] as (() => void)[],
  reset(together: number) {
    Object.assign(this, { status: { [A]: 'sent', [B]: 'overdue' }, price: { [A]: 1000, [B]: 500 }, payments: [], events: [], together, waiting: [] })
  },
  async read(ids: string[]) {
    const rows = ids.filter(id => ['draft', 'sent', 'overdue'].includes(this.status[id])).map(id => ({
      id, number: `R-${id.at(-1)}`, status: this.status[id], date: '2026-12-01', tax_treatment: 'at_vat', discount_type: null, discount_value: null, clients: null,
      document_items: [{ line_type: 'item', sort_order: 0, quantity: 1, unit_price: this.price[id], vat_rate: 20, discount_type: null, discount_value: null }],
      payments: this.payments.filter(p => p.document_id === id).map(({ id: key, amount, kind }) => ({ id: key, amount, kind })),
    }))
    if (this.waiting.length + 1 < this.together) await new Promise<void>(go => { this.waiting.push(go) })
    else { this.together = 1; this.waiting.splice(0).forEach(go => go()) }
    return rows
  },
  client() {
    const fake = fakeSupabase((op: Op) => {
      const ids = op.filters.find(f => f[0] === 'in' && f[1] === 'id')?.[2] as string[] | undefined
      if (op.table === 'documents' && op.action === 'select') return this.read(ids!).then(data => ({ data }))
      if (op.table === 'documents' && op.action === 'update') {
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

async function paid(ids: string[]) {
  const { PATCH } = await import('@/app/api/invoices/bulk/route')
  const res = await PATCH(new Request('https://mado.example/api/invoices/bulk', { method: 'PATCH', body: JSON.stringify({ ids, status: 'paid', paidDate: '2026-12-10', method: 'bank' }) }))
  return [res.status, (await res.json()).updated]
}
const money = () => world.payments.map(p => `${p.document_id.at(-1)} ${p.amount}`).sort()

test('„Bezahlt“ twice at the same moment records the money once, and its history says so once', async () => {
  world.reset(2)
  assert.deepEqual(await Promise.all([paid([A]), paid([A])]), [[200, 1], [200, 1]])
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
  world.payments.shift()
  world.status[A] = 'sent'
  await paid([A])
  assert.deepEqual([money(), new Set(world.payments.map(p => p.id)).size], [['1 1200', '1 600'], 2])
})

test('the id of the closing payment is a free one, the same for the same payments and another for every invoice', () => {
  const first = closingPaymentId(A, []), other = { id: '9a9a9a9a-1111-4111-8111-9a9a9a9a9a9a' }
  assert.match(first, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  assert.deepEqual([closingPaymentId(A, []), closingPaymentId(A, [other])], [first, first])
  const second = closingPaymentId(A, [other, { id: first }])
  assert.equal(new Set([first, second, closingPaymentId(A, [{ id: second }, { id: first }]), closingPaymentId(B, [])]).size, 4)
  assert.equal(closingPaymentId(A, [{ id: second }]), first, 'free again once removed')
})

// After a lost answer the second try found nothing left to do and said that the invoice „kann im aktuellen Status nicht als
// bezahlt markiert werden“, while it was paid and the page still showed it open
test('nothing left to do because the invoice is paid already is no refusal', () => {
  const menu = readFileSync(join(import.meta.dirname, '../../components/layout/DocumentStatusBar.tsx'), 'utf8')
  assert.equal(menu.match(/if \(!data\.updated && !\(await alreadyPaid\(\)\)\) \{ toast\.error\(t\('statusBar\.cannotMarkPaid'\)\); return \}/g)?.length, 2)
  assert.match(menu, /const alreadyPaid = async \(\) => \(await supabase\.from\('documents'\)\.select\('status'\)\.eq\('id', doc\.id\)\.maybeSingle\(\)\)\.data\?\.status === 'paid'/)
})
