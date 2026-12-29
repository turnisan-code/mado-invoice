// What the owner reads before approving that Claude issues drafts: the preparation run on made-up drafts
// (lib/services/issue.ts issuePreview, lib/mcp/actions/issue.ts issueNotices). Only printing and Drive are stood in for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import { fakeSupabase, hasFilter } from '@/lib/__tests__/fake-supabase'
import { makeT } from '@/lib/i18n'
import type { IssueDraftRow } from '@/lib/services/issue'
import type { Settings } from '@/types'

const STAND_INS: Record<string, string> = {
  './snapshot': 'export class ArchiveError extends Error {}; export const getIssuedPdf = async () => { throw new Error("prints nothing") }',
  './drive': 'export const archiveToDrive = async () => { throw new Error("stores nothing") }',
}
type Context = { parentURL?: string }
type Next = (specifier: string, context: Context) => unknown
const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: { resolve(specifier: string, context: Context, next: Next): unknown }): void }
registerHooks({
  resolve: (specifier, context, next) => specifier in STAND_INS && context.parentURL?.endsWith('/lib/pdf/issue.ts')
    ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[specifier])}`, shortCircuit: true } : next(specifier, context),
})

const TODAY = '2026-12-28'
const settings = {
  company_name: 'Studio Beispiel', address_line1: 'Teststraße 1', zip: '1010', city: 'Wien', uid_number: 'ATU00000000', iban: 'AT000000000000000001',
  invoice_number_format: 'RE-{YYYY}-{NNN}', invoice_prefix: null, next_invoice_number: 7,
  quote_number_format: 'AN-{YYYY}-{NNN}', quote_prefix: null, next_quote_number: 3,
  default_payment_days: 14, default_quote_validity_days: 30,
} as unknown as Settings
const client = { id: 'k1', name: 'Anna Beispiel', company: 'Beispiel GmbH', uid_number: 'ATU00000001', country: 'AT', payment_days: null, buyer_reference: null }
const line = { id: 'l1', sort_order: 0, line_type: 'item', description: 'Schnitt', quantity: 1, unit_price: 100, vat_rate: 20, discount_type: null, discount_value: null, service_date: null, service_date_end: null }

// The hints in German, as the approval page words them
async function hints(over: object = {}, itemOver: object = {}, redate = false): Promise<string[]> {
  const [{ issuePreview }, { issueNotices }, { word }] = await Promise.all([import('@/lib/services/issue'), import('@/lib/mcp/actions/issue'), import('@/lib/mcp/actions/words')])
  const draft = {
    id: 'd1', type: 'invoice', number: null, status: 'draft', date: TODAY, due_date: null, client_id: 'k1', language: 'de', currency: 'EUR', tax_treatment: 'at_vat',
    service_date: TODAY, service_date_end: null, notes: null, buyer_reference: null, clients: client, payments: [], document_items: [{ ...line, ...itemOver }], ...over,
  } as unknown as IssueDraftRow
  const db = fakeSupabase(op => {
    if (op.table === 'settings') return { data: settings }
    if (op.table === 'documents' && hasFilter(op, 'eq', 'id')) return { data: draft }
    return { data: op.single ? null : [] }
  })
  const preview = await issuePreview(db.client, settings, [draft], { redate, today: TODAY })
  assert.ok(db.ops.every(op => op.action === 'select'), 'the preparation changes nothing')
  return issueNotices(preview).map(w => word(makeT('de'), 'de', w))
}

test('an ordinary draft needs no word before it is approved', async () => {
  assert.deepEqual(await hints(), [])
  assert.deepEqual(await hints({ due_date: '2027-01-11' }), [])
  assert.deepEqual(await hints({ type: 'quote', due_date: '2027-01-27' }), [])
})

test('a due date before the document or over by now is said, once, and not when the draft moves to today', async () => {
  assert.deepEqual(await hints({ due_date: '2026-01-11' }), ['RE-2026-007: Das Fälligkeitsdatum 11.01.2026 liegt vor dem Rechnungsdatum 28.12.2026.'])
  assert.deepEqual(await hints({ date: '2026-12-01', due_date: '2026-12-15' }), ['RE-2026-007: Das Fälligkeitsdatum 15.12.2026 ist schon vorbei, die Rechnung ist sofort überfällig.'])
  assert.deepEqual(await hints({ date: '2026-12-01' }), ['RE-2026-007: Das Fälligkeitsdatum 15.12.2026 ist schon vorbei, die Rechnung ist sofort überfällig.'], 'counted from the terms')
  assert.deepEqual(await hints({ type: 'quote', date: '2026-11-20', due_date: '2026-12-20' }), ['AN-2026-003: „Gültig bis 20.12.2026“ ist schon vorbei, das Angebot ist sofort abgelaufen.'])
  assert.deepEqual(await hints({ date: '2026-12-01', due_date: '2026-12-15' }, {}, true), ['RE-2026-007 wird statt mit 01.12.2026 mit dem heutigen Datum ausgestellt, das Fälligkeitsdatum folgt den Konditionen des Kunden.'])
})

test('signs the PDF cannot print are named, in the line, the client and the reference it takes from the client', async () => {
  assert.deepEqual(await hints({}, { description: 'Schnitt → Mix ✓' }), [], 'spelled is printed')
  assert.deepEqual(await hints({ notes: 'Danke 🙏' }, { description: 'Titel 東京' }), ['RE-2026-007: Im PDF fehlen diese Zeichen: 東京 🙏'])
  assert.deepEqual(await hints({ clients: { ...client, company: 'דנה', buyer_reference: 'PO ∞' } }), ['RE-2026-007: Im PDF fehlen diese Zeichen: ∞ דנה'])
  // Not a whole page of them
  const many = await hints({}, { description: Array.from({ length: 200 }, (_, i) => String.fromCharCode(0x4e00 + i)).join(' ') })
  assert.ok(many[0].length < 120 && many[0].endsWith('…'), many[0])
})

test('the UID a business lacks above 10,000 € and a total of zero are said as well', async () => {
  assert.deepEqual(await hints({ clients: { ...client, uid_number: null } }, { unit_price: 9000 }), [
    'RE-2026-007: Über 10.000 € Gesamtbetrag gehört die UID-Nr. des Kunden auf die Rechnung, falls er eine hat (§ 11 UStG). Zuerst beim Kunden ergänzen: Beispiel GmbH',
  ])
  assert.deepEqual(await hints({}, { unit_price: 0 }), ['RE-2026-007 hat eine Summe von null.'])
})
