// An open editor and the document in the database: that one may have been changed on another device
// or by Claude, or here before the browser kept the page for Back. What a save writes then, and what
// the form takes over. Pure functions only, as in model.ts.
import type { Client, Document, DocumentItem, DocumentType } from '@/types'
import type { PublicSettings } from '@/lib/public-settings'
import { docFields, initialForm, lineValues, type EditorDocument, type FormState, type LineItem } from './model'

// The document as its page loads it.
export const STORED_COLUMNS = '*, document_items(*), payments(*)'
export type StoredDocument = EditorDocument & { document_items: DocumentItem[] }

type DocFields = ReturnType<typeof docFields>

// Columns that mean something only together; a client brings its tax treatment and language along.
const TOGETHER: { [K in keyof DocFields]?: (keyof DocFields)[] } = {
  client_id: ['tax_treatment', 'language'],
  service_date: ['service_date_end'], service_date_end: ['service_date'],
  discount_type: ['discount_value'], discount_value: ['discount_type'],
  skonto_percent: ['skonto_days'], skonto_days: ['skonto_percent'],
}

// The columns that differ from the document as the page last knew it. A save writes no others: what
// is in them may have been changed elsewhere since.
export function changedColumns(fields: Partial<DocFields>, known: Partial<Document>): Partial<DocFields> {
  const columns = Object.keys(fields) as (keyof DocFields)[]
  const changed = columns.filter(c => (fields[c] ?? null) !== (known[c] ?? null))
  const written = new Set(changed.flatMap(c => [c, ...(TOGETHER[c] ?? [])]))
  return Object.fromEntries(columns.filter(c => written.has(c)).map(c => [c, fields[c]]))
}

const FORM_PARTS: (keyof FormState)[][] = [
  ['clientId'], ['taxTreatment'], ['language'], ['date'], ['serviceDate', 'serviceDateEnd'], ['dueDate'], ['currency'], ['notes'], ['notesInternal'],
  ['discountType', 'discountValue'], ['skontoPercent', 'skontoDays'], ['invoiceKind'], ['buyerReference'],
]
const LINE_PARTS: (keyof LineItem)[][] = [
  ['description'], ['service_date', 'service_date_end'], ['quantity'], ['unit'], ['unit_price'], ['vat_rate'], ['catalogue_item_id'], ['discount_type', 'discount_value'],
]

// `mine` with every part that only `theirs` changed since `base`; `mine` itself when there is none.
// Parts are compared by what a save stores of them, so an empty text equals none and spaces typed
// around a reference are no change.
function mergeParts<T extends object>(parts: (keyof T)[][], storedAs: (v: T) => string, base: T, mine: T, theirs: T): T {
  const before = storedAs(base)
  if (storedAs(theirs) === before) return mine
  const of = (v: T, part: (keyof T)[]) => Object.fromEntries(part.map(k => [k, v[k]])) as Partial<T>
  const changed = (v: T, part: (keyof T)[]) => storedAs({ ...base, ...of(v, part) }) !== before
  const taken = parts.filter(part => changed(theirs, part) && !changed(mine, part))
  return taken.length ? Object.assign({ ...mine }, ...taken.map(part => of(theirs, part))) : mine
}

const linesAs = (lines: LineItem[]) => JSON.stringify(lineValues(lines))
const isDeduction = (l: LineItem) => l.line_type === 'deduction'

// Line by line: one removed there goes unless it was changed here, one added there comes in where it
// stands there. The order is theirs unless the lines were moved here.
function mergeLines(base: LineItem[], mine: LineItem[], theirs: LineItem[]): LineItem[] {
  const [was, here, there] = [base, mine, theirs].map(lines => new Map(lines.map(l => [l.id, l])))
  const kept = new Map<string, LineItem>()
  for (const l of mine) {
    const before = was.get(l.id), now = there.get(l.id)
    if (before && now) kept.set(l.id, mergeParts(LINE_PARTS, v => linesAs([v]), before, l, now))
    else if (!before || linesAs([before]) !== linesAs([l])) kept.set(l.id, l)
  }
  for (const l of theirs) if (!was.has(l.id) && !here.has(l.id)) kept.set(l.id, l)

  const ids = (lines: LineItem[]) => lines.map(l => l.id).filter(id => kept.has(id))
  const common = (lines: LineItem[]) => ids(lines).filter(id => was.has(id) && here.has(id)).join()
  const [order, others] = common(base) === common(mine) ? [ids(theirs), ids(mine)] : [ids(mine), ids(theirs)]
  others.forEach((id, i) => { if (!order.includes(id)) order.splice(i ? order.indexOf(others[i - 1]) + 1 : 0, 0, id) })
  const merged = order.map(id => kept.get(id)!)
  return merged.length === mine.length && merged.every((l, i) => l === mine[i]) ? mine : merged
}

// The form `mine` that started from `base`, with what was changed elsewhere since (`theirs`): what was
// changed here stays as typed. `mine` itself when nothing else was changed.
export function mergeForms(type: DocumentType, base: FormState, mine: FormState, theirs: FormState): FormState {
  const parts = FORM_PARTS.filter(([field]) =>
    // A date field is empty while it is being typed in, and a client chosen here brought these along
    !(field === 'date' && !mine.date) && !((field === 'taxTreatment' || field === 'language') && mine.clientId !== base.clientId))
  const header = mergeParts(parts, f => JSON.stringify(docFields(type, f)), base, mine, theirs)

  // A final invoice's deduction lines are made anew as a whole, with new ids (useDeposits)
  const [ofBase, ofMine, ofTheirs] = [base, mine, theirs].map(f => ({ items: f.lines.filter(l => !isDeduction(l)), deductions: f.lines.filter(isDeduction) }))
  const items = mergeLines(ofBase.items, ofMine.items, ofTheirs.items)
  const taken = linesAs(ofTheirs.deductions) !== linesAs(ofBase.deductions) && linesAs(ofMine.deductions) === linesAs(ofBase.deductions)
  return items === ofMine.items && !taken ? header : { ...header, lines: [...items, ...(taken ? ofTheirs : ofMine).deductions] }
}

// What the editor would open with now. A document without lines opens with an empty one under an id
// made up on the spot: the one that is `shown` stays.
export function storedForm(type: DocumentType, settings: PublicSettings, clients: Client[], stored: StoredDocument, shown: LineItem[]): FormState {
  const form = initialForm(type, settings, clients, { ...stored, items: stored.document_items })
  return !stored.document_items.length && linesAs(shown) === linesAs(form.lines) ? { ...form, lines: shown } : form
}

// What is stored, as an editor last loaded or saved it.
export interface Known { doc: Partial<StoredDocument>; form: FormState }

// An editor whose page was left: what it was opened with, what it held, and whether it still writes that.
export interface LeftEditor { page?: EditorDocument; form: FormState; known: { readonly current: Known | null }; writing: boolean }

// The form an editor goes on from when its document was open before in this tab. Back shows a page as it
// was loaded, with the very same `page`: what the editor before knew is newer. One still writing is newer
// than a page loaded anew as well.
export function goesOnFrom(left: LeftEditor | undefined, page?: EditorDocument): FormState | null {
  if (left?.writing) return left.form
  return left && left.page === page ? left.known.current?.form ?? null : null
}

// Whether what the page shows beside the form (status, number, payments and so on) is still so.
export function shownAsStored(type: DocumentType, form: FormState, stored: StoredDocument, loaded: EditorDocument): boolean {
  const inForm = new Set(['document_items', 'payments', ...Object.keys(docFields(type, form))])
  const text = (v: unknown) => JSON.stringify(v ?? null)
  const payments = (d: EditorDocument) => text([...(d.payments ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1)))
  return payments(stored) === payments(loaded)
    && (Object.keys(stored) as (keyof EditorDocument)[]).every(c => inForm.has(c) || text(stored[c]) === text(loaded[c]))
}
