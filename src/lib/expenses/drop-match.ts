// D23: PDFs dropped on „Kontoauszug“ („Belege ablegen“, lib/expenses/receipt-drop.ts): which debit
// a dropped PDF belongs to; Job 2: a photo (JPEG, PNG) by the same rule. Attached by itself only
// when it shows the debit's Amazon order number or its bank text's invoice number AND its total is
// the debit's; the amount alone, or a number another debit with that amount shares, is offered to
// the owner („Zu …“), never attached (owner decision 2). Also the files the page takes, and the
// inbox's paths.
//
// Pure and client-safe: imports only ./amazon-ref, ./receipt-match, ./booking-dates, ./money,
// ./limits and types.
import type { EasybankTransaction } from './types'
import { amazonRefOf } from './amazon-ref'
import { amountEvidence, bankInvoice, isNegative, numberOnDocument, sameInvoiceNumber, NOT_INVOICE, type ReceiptRead } from './receipt-match'
import { payDay } from './booking-dates'
import { cents } from './money'
import { DROP_MAX_FILES, PDF_MAX_BYTES } from './limits'

// A debit the drop matches (every one from the switch-over date on, booked ones too): what it has
export type DropLineState = 'free' | 'has_receipt' | 'booked' | 'skipped' | 'pending'
// (`beleg`: a booked or skipped one too: its state doesn't say it)
export type DropCandidate = { id: string; tx: EasybankTransaction; label: string; state: DropLineState; beleg?: true }
// What was read of a dropped PDF; `notLines`: the lines it was removed from
export type DropDoc = { fileName: string; text: string | null; read: ReceiptRead | null; notLines?: readonly string[] }
export type DropSuggestion = { lineId: string; label: string; why: 'order' | 'invoice' | 'amount' | 'removed'; amount: number }
export type DropTaken = { label: string; state: Exclude<DropLineState, 'free'> }
export type DropReason = 'unreadable' | 'credit_note' | 'not_invoice' | 'taken' | 'ambiguous' | 'amount' | 'only_amount' | 'no_match' | 'removed'
export type DropDecision =
  | { kind: 'attach'; lineId: string; on: 'order' | 'invoice' }
  | { kind: 'open'; reason: DropReason; taken?: DropTaken; suggestions: DropSuggestion[] }

// What the drop route answers for one PDF: attached, left in the inbox (why, the line that has it,
// what was read, the lines it may belong to), or discarded
export type DropReadSummary = Pick<ReceiptRead, 'date' | 'amount' | 'currency' | 'invoice_number'>
export type DropOpenReason = DropReason | 'not_pdf' | 'too_large' | 'image_too_large' | 'pages' | 'duplicate' | 'not_bookable' | 'booking' | 'changed'
export type DropOpen = {
  status: 'open'; reason: DropOpenReason; taken?: DropTaken
  line?: string                       // 'duplicate', 'booking': the line's label
  text?: string                       // 'not_bookable': why Mado does not book the line
  read: DropReadSummary | null; suggestions: DropSuggestion[]
}
export type DropResponse =
  | { status: 'attached'; line_id: string; label: string; on: 'order' | 'invoice' | 'owner' | 'card' }
  | DropOpen
  | { status: 'discarded' }

// Suggestions shown at most
export const DROP_SUGGESTIONS = 5

const DAY = 86_400_000
const daysApart = (a: string | null | undefined, b: string): number =>
  a && /^\d{4}-\d{2}-\d{2}/.test(a) ? Math.abs(Date.parse(`${a.slice(0, 10)}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY : Infinity

/**
 * The debit a dropped PDF belongs to, or why it is left for the owner. A debit is named by the
 * PDF (its file name, text or the invoice number read) when its Amazon order number or its bank
 * text's invoice number is on it. Of the debits it names, one whose amount is its total and that
 * has no Beleg yet gets it; one that has (a Beleg, a booking, a skip, a booking running) is said
 * ('taken'), and another that names it with that amount and has a Beleg already blocks it
 * ('ambiguous'). A PDF that names no debit is only offered: by its amount ('only_amount',
 * 'ambiguous'), else 'no_match'. Unread, a credit note, no invoice: never attached. Nor to a debit
 * the owner removed it from ('removed'): only they put it back.
 */
export function matchDrop(doc: DropDoc, lines: readonly DropCandidate[]): DropDecision {
  const read = doc.read
  const docs = [doc.fileName, doc.text, read?.invoice_number]
  const facts = lines.map(l => {
    const amazon = amazonRefOf(l.tx)
    const bank = bankInvoice(l.tx)
    const onOrder = !!amazon && amazon.keys.some(k => docs.some(d => numberOnDocument(k, d)))
    const onInvoice = !!bank && (docs.some(d => numberOnDocument(bank.key, d)) || sameInvoiceNumber(bank.key, read?.invoice_number))
    return { l, onOrder, onInvoice, amount: !!amountEvidence(read, l.tx) }
  })
  type Fact = (typeof facts)[number]
  const free = (f: Fact) => f.l.state === 'free'
  // The lines nearest the date read first (the bank's order, newest first, else), at most 5
  const suggest = (fs: readonly Fact[]): DropSuggestion[] => fs
    .map((f, k) => ({ f, k, d: daysApart(read?.date, payDay(f.l.tx).payDate ?? f.l.tx.date) }))
    .sort((a, b) => a.d - b.d || a.k - b.k)
    .slice(0, DROP_SUGGESTIONS)
    .map(({ f }) => ({ lineId: f.l.id, label: f.l.label, why: f.onOrder ? 'order' : f.onInvoice ? 'invoice' : 'amount', amount: f.l.tx.amount }))
  const open = (reason: DropReason, suggestions: DropSuggestion[] = [], taken?: Fact): DropDecision =>
    ({ kind: 'open', reason, suggestions, ...(taken ? { taken: { label: taken.l.label, state: taken.l.state as DropTaken['state'] } } : {}) })

  const ided = facts.filter(f => f.onOrder || f.onInvoice)
  const freeIded = ided.filter(free)
  if (!read) return open('unreadable', suggest(freeIded))
  if (read.document_type === 'credit_note' || isNegative(read)) return open('credit_note')
  if (read.document_type && NOT_INVOICE.includes(read.document_type)) return open('not_invoice', suggest(freeIded))
  if (ided.length) {
    const hits = ided.filter(f => f.amount)
    // Its one debit: attached when it has nothing yet; any other with its number and amount that has
    // a Beleg already makes it 'ambiguous' (a split shipment's sibling may be the one it belongs to)
    if (hits.length === 1 && free(hits[0]) && doc.notLines?.includes(hits[0].l.id)) return open('removed', suggest(freeIded))
    if (hits.length === 1) return free(hits[0]) ? { kind: 'attach', lineId: hits[0].l.id, on: hits[0].onOrder ? 'order' : 'invoice' } : open('taken', suggest(freeIded), hits[0])
    if (hits.length > 1) return open('ambiguous', suggest(hits.filter(free)))
    return freeIded.length ? open('amount', suggest(freeIded)) : open('taken', [], ided[0])
  }
  // Named by none: the amount alone is never proof
  const byAmount = facts.filter(f => free(f) && f.amount)
  if (byAmount.length === 1) return open('only_amount', suggest(byAmount))
  if (byAmount.length > 1) return open('ambiguous', suggest(byAmount))
  return open('no_match')
}

/**
 * Several invoices for one debit (an Amazon order billed by several sellers): PDFs left as
 * 'amount' that name one debit by its order and whose euro totals add up to its amount (within
 * 2 cents) — each said as a part of it, to be merged into one PDF first (owner decision 11).
 * By the results' index: the debit's label and how many parts.
 */
export function partsOf(results: readonly (DropResponse | null | undefined)[]): Map<number, { label: string; count: number }> {
  const groups = new Map<string, { label: string; amount: number; at: number[]; sum: number; euro: boolean }>()
  results.forEach((r, i) => {
    if (r?.status !== 'open' || r.reason !== 'amount') return
    const orders = r.suggestions.filter(s => s.why === 'order')
    if (orders.length !== 1) return
    const g = groups.get(orders[0].lineId) ?? { label: orders[0].label, amount: orders[0].amount, at: [], sum: 0, euro: true }
    const amount = r.read?.amount
    const currency = (r.read?.currency ?? 'EUR').trim().toUpperCase() || 'EUR'
    if (amount == null || amount <= 0 || currency !== 'EUR') g.euro = false
    else g.sum += cents(amount)
    g.at.push(i)
    groups.set(orders[0].lineId, g)
  })
  const parts = new Map<number, { label: string; count: number }>()
  for (const g of groups.values()) {
    if (g.at.length < 2 || !g.euro || Math.abs(g.sum - cents(g.amount)) > 2) continue
    for (const i of g.at) parts.set(i, { label: g.label, count: g.at.length })
  }
  return parts
}

// The files the page takes: PDFs up to 10 MB and photos (JPEG, PNG), by type or name, at most
// DROP_MAX_FILES at once (more: none taken, the owner chooses fewer). A photo too large for the
// reader is taken too: the server says so, and it can still be assigned
export type DropFile = { name: string; type: string; size: number }
export const isPdfFile = (f: Pick<DropFile, 'name' | 'type'>): boolean => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)
export const isPhotoFile = (f: Pick<DropFile, 'name' | 'type'>): boolean => /^image\/(?:jpeg|png)$/.test(f.type) || /\.(?:jpe?g|png)$/i.test(f.name)
export function dropFiles<F extends DropFile>(files: readonly F[]): { take: F[]; refused: { name: string; reason: 'not_pdf' | 'too_large' }[]; tooMany: boolean } {
  const take: F[] = []
  const refused: { name: string; reason: 'not_pdf' | 'too_large' }[] = []
  for (const f of files) {
    if (!isPdfFile(f) && !isPhotoFile(f)) refused.push({ name: f.name, reason: 'not_pdf' })
    else if (isPdfFile(f) && f.size > PDF_MAX_BYTES) refused.push({ name: f.name, reason: 'too_large' })
    else take.push(f)
  }
  return take.length > DROP_MAX_FILES ? { take: [], refused, tooMany: true } : { take, refused, tooMany: false }
}

// The name a receipt is stored under: its file name, safe for a storage path, as the page names an
// upload (lib/expenses/input.ts receiptPathOk)
export const storedName = (name: string) => name.replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_').slice(-120) || 'beleg.pdf'
// What was read of a dropped PDF, kept beside it in the inbox (lib/expenses/receipt-drop.ts); what
// travels with it besides (Job 2, ReceiptData), in a file of its own, so no read ever overwrites it
export const SIDECAR = '.read.json'
export const DATA_SIDECAR = '.data.json'
const isSidecar = (name: string) => [SIDECAR, DATA_SIDECAR].some(end => name.toLowerCase().endsWith(end))
// A file of the inbox with both: it never stays or goes without them
export const withSidecars = (path: string): string[] => [path, `${path}${SIDECAR}`, `${path}${DATA_SIDECAR}`]
// The random half of such a name
export const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('')
// A dropped PDF's place in the inbox (dropPathOk, below): a random name of its own,
// then its name — never one of dots only, nor a sidecar's
export function inboxPath(name: string, hex16: string): string {
  const stored = storedName(name)
  return `inbox/${hex16}-${/^\.+$/.test(stored) || isSidecar(stored) ? 'beleg.pdf' : stored}`
}
// A dropped PDF's path as the drop route takes it: the inbox, one file under a random name of its
// own — no name of dots only, never a sidecar, never a line's folder
export const dropPathOk = (p: unknown): p is string =>
  typeof p === 'string' && /^inbox\/[0-9a-f]{16}-(?!\.+$)(?!.*\.(?:read|data)\.json$)[^/\\]{1,140}$/i.test(p)
// Its name as the page shows it
export const inboxName = (path: string): string => path.replace(/^inbox\/[0-9a-f]{16}-/i, '')

// Job 2: a card receipt photographed under „Belege“, by the name it is uploaded under
export const CARD_PHOTO_NAME = 'foto-karte.jpg'
export const isCardPhoto = (path: string): boolean => /-foto-karte\.jpg$/i.test(path)

// D23 review: the inbox's PDFs, oldest first, read page by page — the sidecars take a place each,
// so one page of 100 shows only about 50 PDFs, or fewer; at most `pages` pages. null: a page
// could not be read
export const INBOX_PAGE = 100
export async function inboxPdfs(page: (offset: number) => Promise<readonly { name: string }[] | null>, pages = 20): Promise<string[] | null> {
  const paths: string[] = []
  for (let k = 0; k < pages; k++) {
    const files = await page(k * INBOX_PAGE)
    if (!files) return null
    paths.push(...files.map(f => `inbox/${f.name}`).filter(dropPathOk))
    if (files.length < INBOX_PAGE) break
  }
  return paths
}
