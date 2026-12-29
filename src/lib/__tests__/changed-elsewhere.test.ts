// A document open in the editor and changed meanwhile: on another device, by Claude, or here before
// the browser kept the page for Back. What the page did not change is never written over, the form
// takes over what is stored, and nothing typed is lost (forms/builder/stored.ts, saveDraft).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { initialForm, itemsPayload, savedKeyOf, type FormState, type LineItem } from '@/components/forms/builder/model'
import { changedColumns, goesOnFrom, mergeForms, shownAsStored, storedForm, type StoredDocument } from '@/components/forms/builder/stored'
import { draftPayload, saveDraft } from '@/lib/services/drafts'
import type { PublicSettings } from '@/lib/public-settings'
import { today } from '@/lib/utils/document'
import type { Client, DocumentItem, DocumentType, Payment } from '@/types'
import { fakeSupabase, type Op } from './fake-supabase'

const settings = { default_payment_days: 14, default_quote_validity_days: 30, default_skonto_percent: null, default_skonto_days: null, default_vat_rate: 20, default_language: 'de' } as unknown as PublicSettings
const clients = [{ id: 'a', payment_days: 14, tax_treatment: 'at_vat', language: 'de' }, { id: 'b', payment_days: 7, tax_treatment: 'eu_reverse_charge', language: 'en' }] as unknown as Client[]
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const item = (n: number, description: string, unit_price: number, over: Partial<DocumentItem> = {}) => ({
  id: uuid(n), document_id: uuid(1), sort_order: n, line_type: 'item', description, service_date: null, service_date_end: null, quantity: 1, unit: 'flat',
  unit_price, vat_rate: 20, catalogue_item_id: null, discount_type: null, discount_value: null, ...over,
}) as DocumentItem
const draft = (over: Partial<StoredDocument> = {}) => ({
  id: uuid(1), type: 'invoice', number: null, status: 'draft', client_id: 'a', date: '2026-12-10', service_date: null, service_date_end: null, due_date: '2026-12-24',
  language: 'de', currency: 'EUR', exchange_rate: 1, tax_treatment: 'at_vat', notes: null, notes_internal: null, discount_type: null, discount_value: null,
  skonto_percent: null, skonto_days: null, invoice_kind: 'standard', buyer_reference: null, reminder_level: 0, issued_at: null,
  document_items: [item(10, 'Aufnahme', 450), item(11, 'Mischung', 800)], payments: [], ...over,
}) as unknown as StoredDocument

const formOf = (doc: StoredDocument) => initialForm(doc.type, settings, clients, { ...doc, items: doc.document_items })
const shown = (f: FormState) => f.lines.map(l => `${l.description} ${l.unit_price}`)
const line = (f: FormState, i: number, p: Partial<LineItem>): FormState => ({ ...f, lines: f.lines.map((l, k) => (k === i ? { ...l, ...p } : l)) })

// The database with one document, and pages that load it and save as the editor does (persist)
function world(over: Partial<StoredDocument> = {}) {
  let doc: StoredDocument | null = draft(over)
  const wrote: string[] = []
  const { client, ops } = fakeSupabase((op: Op) => {
    const hit = doc && op.filters.every(([name, column, value]) => (doc as unknown as Record<string, unknown>)[column as string] === value || name === 'or' || name === 'in')
    if (op.action === 'update') {
      wrote.push(Object.keys(op.values as object).sort().join())
      if (hit) doc = { ...doc!, ...op.values as object }
    }
    return { data: hit ? [structuredClone(doc)] : [] }
  })
  const rpc = async (_: string, { p_items }: { p_items: ReturnType<typeof itemsPayload> }) => {
    wrote.push('lines')
    doc = { ...doc!, document_items: p_items.map(i => ({ ...i, document_id: uuid(1) })) as DocumentItem[] }
    return { data: null, error: null }
  }
  const supabase = Object.assign(client, { rpc })
  const page = (type: DocumentType = doc!.type) => {
    let known = structuredClone(doc!), knownForm = formOf(known)
    return {
      form: knownForm,
      async save(mode: 'auto' | 'issue' = 'auto') {
        const { effective, fields, items, keepStoredDate } = draftPayload(type, this.form, { mode, settings, client: clients[0] })
        let now = effective
        const saved = await saveDraft(supabase, { id: known.id, type, fields, items, keepStoredDate }, { page: { known, lines: stored => {
          now = mergeForms(type, knownForm, effective, storedForm(type, settings, clients, stored, knownForm.lines))
          return itemsPayload(now.lines)
        } } })
        if (saved.error) return saved.error.kind
        this.form = mergeForms(type, effective, this.form, now)
        ;[known, knownForm] = [saved.stored!, now]
        return null
      },
    }
  }
  return { page, wrote, ops, stored: () => doc!, set: (d: Partial<StoredDocument> | null) => { doc = d && { ...doc!, ...d } } }
}

test('one letter on a page that shows the old price leaves the new one alone, and the form takes it over', async () => {
  const w = world()
  const [old, other] = [w.page(), w.page()]
  other.form = line(other.form, 0, { unit_price: 107 })
  assert.equal(await other.save(), null)
  old.form = { ...old.form, notesInternal: 'x' }
  assert.equal(await old.save(), null)
  assert.deepEqual(w.stored().document_items.map(i => i.unit_price), [107, 800])
  assert.equal(w.stored().notes_internal, 'x')
  assert.deepEqual(shown(old.form), ['Aufnahme 107', 'Mischung 800'])
  // The header is written without what was not changed here, and lines nobody changed are not written at all
  assert.deepEqual(w.wrote, ['lines', 'notes_internal'])
})

test('changes to different fields and lines on two devices all stay; the same field keeps the later one', async () => {
  const w = world()
  const [mac, phone] = [w.page(), w.page()]
  phone.form = { ...line(phone.form, 0, { unit_price: 107 }), notes: 'vom Telefon', dueDate: '2027-01-15' }
  assert.equal(await phone.save(), null)
  mac.form = { ...line(line(mac.form, 0, { description: 'Aufnahme Chor' }), 1, { quantity: 2 }), notes: 'vom Mac' }
  assert.equal(await mac.save(), null)
  const { notes, due_date, document_items: [a, b] } = w.stored()
  assert.deepEqual([notes, due_date, a.description, a.unit_price, b.quantity], ['vom Mac', '2027-01-15', 'Aufnahme Chor', 107, 2])
  assert.equal(mac.form.dueDate, '2027-01-15')
  // Both see the same again: the next save of either changes nothing
  phone.form = { ...phone.form, notesInternal: 'y' }
  assert.equal(await phone.save(), null)
  assert.equal(phone.form.notes, 'vom Mac')
  assert.deepEqual(shown(phone.form), ['Aufnahme Chor 107', 'Mischung 800'])
})

test('a draft issued elsewhere takes nothing more from a page that still shows the draft; nor does one that is gone', async () => {
  const w = world()
  const page = w.page(), opened = page.form
  w.set({ number: 'RE-2026-900', status: 'sent' })
  const issued = structuredClone(w.stored())
  for (const typed of [{ notes: 'zu spät' }, line(opened, 0, { unit_price: 1 })]) {
    page.form = { ...opened, ...typed }
    assert.equal(await page.save(), 'draft_only')
    assert.deepEqual(w.stored(), issued)
  }
  // Its own page, which knows the number, goes on writing as before
  const own = w.page()
  own.form = { ...own.form, notesInternal: 'bezahlt in bar' }
  assert.equal(await own.save(), null)
  assert.equal(w.stored().notes_internal, 'bezahlt in bar')
  w.set(null)
  assert.equal(await own.save(), 'draft_only')
})

test('Claude\'s tools and a new draft write everything, as before', async () => {
  const w = world()
  const { fields, items } = draftPayload('invoice', formOf(w.stored()), { mode: 'save', settings, client: clients[0] })
  await saveDraft(Object.assign(fakeSupabase(op => { w.ops.push(op); return { data: [{ id: uuid(1) }] } }).client, { rpc: async () => ({ error: null }) }), { id: uuid(1), type: 'invoice', fields, items }, { draftOnly: true })
  const [op] = w.ops
  assert.deepEqual([op.values, op.returning, op.filters], [fields, 'id', [['eq', 'id', uuid(1)], ['is', 'number', null], ['eq', 'status', 'draft']]])
})

test('a save writes the columns that differ, and with them what belongs together', () => {
  const known = draft({ discount_type: 'percent', discount_value: 10, service_date: '2026-11-01', service_date_end: '2026-11-30' })
  const written = (p: Partial<FormState>) => changedColumns(draftPayload('invoice', { ...formOf(known), ...p }, { mode: 'auto', settings }).fields, known)
  assert.deepEqual(written({}), {})
  assert.deepEqual(written({ notes: '', buyerReference: null }), {})
  assert.deepEqual(written({ discountValue: 15 }), { discount_type: 'percent', discount_value: 15 })
  assert.deepEqual(written({ serviceDateEnd: '2026-12-31' }), { service_date: '2026-11-01', service_date_end: '2026-12-31' })
  assert.deepEqual(written({ skontoPercent: 2, skontoDays: 8 }), { skonto_percent: 2, skonto_days: 8 })
  assert.deepEqual(written({ clientId: 'b' }), { client_id: 'b', language: 'de', tax_treatment: 'at_vat' })
  // A draft stored without a due date gets the one its editor shows with the first save
  const { fields } = draftPayload('invoice', { ...formOf(draft({ due_date: null })), notes: 'x' }, { mode: 'auto', settings })
  assert.deepEqual(changedColumns(fields, draft({ due_date: null })), { due_date: '2026-12-24', notes: 'x' })
})

const base = formOf(draft({ document_items: [item(10, 'A', 1), item(11, 'B', 2), item(12, 'C', 3)] }))
const without = (f: FormState, i: number) => ({ ...f, lines: f.lines.filter((_, k) => k !== i) })
const added = (f: FormState, at: number, n: number, description: string) => {
  const lines = [...f.lines]
  lines.splice(at, 0, { ...f.lines[0], id: uuid(n), description })
  return { ...f, lines }
}
const names = (f: FormState) => f.lines.map(l => l.description).join('')

test('lines removed or added on either side, and the order they are in', () => {
  const merged = (mine: FormState, theirs: FormState) => names(mergeForms('invoice', base, mine, theirs))
  assert.equal(merged(base, without(base, 1)), 'AC')
  assert.equal(merged(line(base, 1, { unit_price: 9 }), without(base, 1)), 'ABC', 'changed here: it stays')
  assert.equal(merged(without(base, 1), line(base, 1, { unit_price: 9 })), 'AC', 'removed here')
  assert.equal(merged(added(base, 3, 20, 'M'), added(base, 1, 21, 'T')), 'ATBCM')
  assert.equal(merged(added(base, 0, 20, 'M'), base), 'MABC')
  const turned = { ...base, lines: [base.lines[2], base.lines[0], base.lines[1]] }
  assert.equal(merged(base, turned), 'CAB', 'their order')
  assert.equal(merged(turned, added(base, 2, 21, 'T')), 'CABT', 'moved here: my order, theirs comes in after its neighbour')
  assert.equal(merged(turned, without(base, 0)), 'CB')
})

test('nothing typed jumps: a date being typed, spaces around a reference, the client just chosen', () => {
  const merged = (mine: Partial<FormState>, theirs: Partial<FormState>) => mergeForms('invoice', base, { ...base, ...mine }, { ...base, ...theirs })
  // Also on a document of today, which an empty date is saved as
  for (const date of [base.date, today()]) assert.equal(mergeForms('invoice', { ...base, date }, { ...base, date: '' }, { ...base, date: '2026-12-12' }).date, '')
  assert.equal(merged({ buyerReference: 'PO 7 ' }, { buyerReference: 'PO 7', notes: 'neu' }).buyerReference, 'PO 7 ')
  const other = merged({ clientId: 'b', taxTreatment: base.taxTreatment, language: 'en' }, { taxTreatment: 'non_eu', language: 'en' })
  assert.deepEqual([other.clientId, other.taxTreatment, other.language], ['b', 'at_vat', 'en'])
  // A discount's kind and value come together, never one of each
  const discount = merged({ discountType: 'percent', discountValue: 5 }, { discountType: 'fixed', discountValue: 90 })
  assert.deepEqual([discount.discountType, discount.discountValue], ['percent', 5])
})

test('a final invoice\'s deduction lines are taken over as a whole, whatever ids they were made with', () => {
  const deductions = (f: FormState, n: number, unit_price: number) => ({ ...f, lines: [...f.lines, { ...f.lines[0], id: uuid(n), line_type: 'deduction' as const, description: 'Abzug', unit_price }] })
  const had = deductions(base, 30, -100)
  assert.equal(mergeForms('invoice', had, had, deductions(base, 31, -100)), had, 'made anew with the same amount')
  assert.deepEqual(mergeForms('invoice', had, had, deductions(base, 31, -250)).lines.map(l => [l.id, l.unit_price]).at(-1), [uuid(31), -250])
  assert.equal(names(mergeForms('invoice', had, had, base)), 'ABC')
  assert.equal(mergeForms('invoice', had, deductions(base, 32, -300), deductions(base, 31, -250)).lines.at(-1)!.unit_price, -300)
})

test('what the database gives back is no change, though it is not what was typed: the form stays the very same', () => {
  const typed: FormState = {
    ...base, notes: '', notesInternal: '', buyerReference: ' PO 7 ', discountType: 'percent', discountValue: 0, skontoPercent: '', skontoDays: 8,
    lines: [...base.lines, { ...base.lines[0], id: uuid(40), line_type: 'text', description: 'Danke', quantity: 0, unit_price: 0, vat_rate: 0 }],
  }
  const { fields, items } = draftPayload('invoice', typed, { mode: 'auto', settings })
  const stored = { ...draft(), ...fields, document_items: items.map(i => ({ ...i, document_id: uuid(1) })) } as StoredDocument
  const now = storedForm('invoice', settings, clients, stored, typed.lines)
  assert.notDeepEqual(now, typed)
  assert.equal(mergeForms('invoice', typed, typed, now), typed)
  assert.equal(savedKeyOf('invoice', now), savedKeyOf('invoice', typed))
  // Nor is the empty line a document without lines opens with, under a new id each time
  const empty = draft({ document_items: [] }), open = formOf(empty)
  assert.equal(mergeForms('invoice', open, open, storedForm('invoice', settings, clients, empty, open.lines)), open)
  assert.deepEqual(shown(storedForm('invoice', settings, clients, empty, base.lines)), [' 0'], 'but lines removed elsewhere go')
})

test('the rest of the page is loaded anew only when it shows something else than is stored', () => {
  const pay = (n: number, amount: number): Payment => ({ id: uuid(n), document_id: uuid(1), date: '2026-12-20', amount, note: null, kind: 'payment', method: 'bank', import_ref: null, reference: null, credit_note_id: null })
  const doc = draft({ number: 'RE-1', status: 'sent', payments: [pay(50, 10), pay(51, 20)] })
  const loaded = { ...structuredClone(doc), items: doc.document_items }
  const same = (over: Partial<StoredDocument>) => shownAsStored('invoice', formOf(doc), { ...doc, ...over } as StoredDocument, loaded)
  assert.ok(same({}))
  assert.ok(same({ payments: [pay(51, 20), pay(50, 10)] }), 'their order is by chance')
  assert.ok(same({ notes: 'in the form', document_items: [] }), 'what the form holds is its own matter')
  assert.ok(!same({ status: 'paid' }))
  assert.ok(!same({ payments: [pay(50, 10)] }))
  assert.ok(!same({ reminder_level: 1 }))
})

test('Back goes on from what the editor before knew; a page loaded anew does not, unless that one is still writing', () => {
  const page = { ...draft(), items: draft().document_items }, saved = line(formOf(draft()), 0, { unit_price: 107 })
  const left = { page, form: { ...saved, notes: 'eben' }, known: { current: { doc: draft(), form: saved } }, writing: false }
  assert.equal(goesOnFrom(left, page), saved)
  assert.equal(goesOnFrom(left, structuredClone(page)), null, 'the server knows better')
  assert.equal(goesOnFrom(undefined, page), null)
  // What could not be saved is kept on the device and offered, as ever
  for (const at of [page, structuredClone(page)]) assert.equal(goesOnFrom({ ...left, writing: true }, at), left.form)
  assert.equal(goesOnFrom({ ...left, known: { current: null } }, page), null)
})

test('the editor looks on opening, on Back and on return, and saves by what it knows', () => {
  const read = (f: string) => readFileSync(join(import.meta.dirname, '../../components/forms', f), 'utf8')
  const hook = read('builder/useDocumentForm.ts'), builder = read('DocumentBuilder.tsx')
  assert.match(hook, /visibilityState === 'hidden'\) flushNow\(\); else lookNow\(\)/)
  for (const event of ['pageshow', 'focus']) assert.match(hook, new RegExp(`window\\.addEventListener\\('${event}', lookNow\\)`))
  assert.match(hook, /page: known \? \{\n +known: known\.doc,/)
  // Going on comes before the first look; and leaving notes what is unsaved before it is written
  assert.match(hook, /latest\.current\.goOn\(\)\n +lookNow\(\)\n +return \(\) => \{[\s\S]+?latest\.current\.leave\(\)\n +\}/)
  assert.match(hook, /const writing = pendingWritesRef\.current > 0 \|\| isDirty\(formRef\.current\)\n +const written = flush\(\)/)
  // Issued on this page is not elsewhere; and what the status menu acts on is on the screen
  assert.match(hook, /if \(doc\?\.number && knownRef\.current\) knownRef\.current = \{ \.\.\.knownRef\.current, doc: \{ \.\.\.knownRef\.current\.doc, number: doc\.number \} \}/)
  assert.match(hook, /function onFlush[\s\S]+?void latest\.current\.look\(\)\n +\}/)
  // What an answer finds is out of date once a save has begun
  assert.match(hook, /if \(turn !== turnRef\.current \|\| !mountedRef\.current\) return\n/)
  // Found stored after all, it is not called unsaved any more: the answer of that save got lost
  assert.match(hook, /function looked\([\s\S]+?setSaveError\(null\)/)
  // Nothing is issued that came from elsewhere at that very moment, or under the open question
  assert.match(hook, /if \(changed && mode === 'issue'\) throw new SaveError\(t\('builder\.changedCheck'\)\)/)
  assert.match(builder, /if \(pendingIssue && pendingIssue\.taken !== editor\.taken\) setPendingIssue\(null\)/)
})
