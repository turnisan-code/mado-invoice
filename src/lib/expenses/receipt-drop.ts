// D23: PDFs dropped on „Kontoauszug“ („Belege ablegen“), one per request. The page uploads each
// into the private bucket's inbox (`inbox/<16 hex>-<name>`, lib/expenses/drop-match.ts inboxPath),
// then asks here: the PDF is read as a Beleg by hand is (lib/expenses/receipts.ts readHandPdf; the
// read kept beside it as `<path>.read.json`, so „Zu …“ and a retry read nothing again) and matched
// against every debit from the switch-over date on (lib/expenses/drop-match.ts matchDrop). One it
// belongs to gets a copy as its Beleg by hand (`via: 'drop'`), claimed by its bytes in the one step
// (set_line_receipt), and the inbox file goes; any other stays in the inbox, listed on the page
// until the owner assigns („Zu …“) or discards it. One PDF never goes to two lines.
//
// Server only: the route passes the bucket and the reader (deps); tests pass stand-ins.
import { createHash, randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankLineHandRead } from '@/types'
import { BookamatError } from '@/lib/bookamat'
import { CLAIM_TTL_MS } from './book'
import { lineTransaction, LINE_COLUMNS, type StoredLine } from './lines'
import { ownTransfer } from './own-transfer'
import { cardSettlement } from './card-settlement'
import { rowLabel, shaKey, type ReceiptRead } from './receipt-match'
import { sniffAttachmentType } from './attachment'
import { downloadReceipt } from './receipt-load'
import { PDF_MAX_BYTES } from './limits'
import {
  claimHolder, readHandPdf, receiptRefusal, searchWithHand, setLineReceipt, thrownStep, ReceiptError, READ_TEXT,
  type AccountGate, type HandPdf, type HandReadDeps, type ReceiptStorage,
} from './receipts'
import {
  inboxName, matchDrop, storedName, SIDECAR,
  type DropCandidate, type DropDecision, type DropLineState, type DropOpen, type DropResponse,
} from './drop-match'

const BUCKET = 'receipts'
// The debits a PDF is matched against at most (newest first)
export const DROP_CANDIDATES = 1000

export const DROP_TEXT = {
  noSwitch: 'Erst das Umstellungsdatum unter Buchungsregeln setzen',
  gone: 'Die abgelegte Datei ist nicht mehr da — Seite neu laden',
  notCandidate: 'Diese Zeile nimmt keinen abgelegten Beleg (gebucht, übersprungen, ein Buchungsversuch läuft, oder vor dem Umstellungsdatum) — Seite neu laden',
  hasReceipt: (label: string) => `${label} hat schon einen Beleg — dort entfernen, dann „Zu …“`,
} as const

// The inbox in the private bucket (tests pass a stand-in): a read kept as JSON beside its PDF.
// `loadText`: null for none kept yet — D24: or the storage failed it twice (logged; read again)
export type InboxStorage = {
  loadText: (path: string) => Promise<string | null>
  saveJson: (path: string, value: unknown) => Promise<void>
  remove: (paths: string[]) => Promise<void>
}
export const bucketInbox = (supabase: SupabaseClient): InboxStorage => ({
  loadText: async path => {
    const got = await downloadReceipt(supabase, path, { missingOk: true })
    return got.ok ? new TextDecoder().decode(got.bytes) : null
  },
  saveJson: async (path, value) => {
    const { error } = await supabase.storage.from(BUCKET).upload(path, Buffer.from(JSON.stringify(value)), { upsert: true, contentType: 'application/json' })
    if (error) throw new Error(error.message)
  },
  remove: async paths => {
    const { error } = await supabase.storage.from(BUCKET).remove(paths)
    if (error) console.error('[drop] inbox file not removed:', error.message)
  },
})

export type DropDeps = HandReadDeps & { inbox: InboxStorage; storage: ReceiptStorage }
// `lineId`: the owner's „Zu …“; `discard`: „Verwerfen“
export type DropRequest = { path: string; name?: string | null; lineId?: string | null; discard?: boolean }

// What was read of a dropped PDF, beside it in the inbox: its name as dropped too
type Sidecar = HandPdf & { v: 1; name: string; at: string }
function keptRead(json: string | null, sha256: string): { hand: HandPdf | null; name: string | null } {
  let s: Partial<Sidecar> | null = null
  try { s = json ? JSON.parse(json) as Partial<Sidecar> : null } catch { s = null }
  if (!s || s.v !== 1 || s.sha256 !== sha256) return { hand: null, name: null }
  const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : null
  // Read again only when it failed (as „Beleg lesen“ does)
  if (s.unread === 'failed') return { hand: null, name }
  return { hand: { sha256, pages: s.pages ?? null, text: s.text ?? null, read: s.read ?? null, unread: s.unread ?? null }, name }
}

// What a debit has: a booking, a skip, a booking running (its claim younger than 3 minutes, as
// set_line_receipt checks it), a Beleg — or nothing yet
function stateOf(line: Pick<StoredLine, 'status' | 'bookamat_pending' | 'bookamat_claim' | 'receipt_path'>, now: number): DropLineState {
  if (line.status === 'booked') return 'booked'
  if (line.status === 'skipped') return 'skipped'
  if (line.bookamat_pending || (line.bookamat_claim && Date.parse(line.bookamat_claim) > now - CLAIM_TTL_MS)) return 'pending'
  return line.receipt_path ? 'has_receipt' : 'free'
}

const summary = (r: ReceiptRead | null): DropOpen['read'] =>
  r ? { date: r.date, amount: r.amount, currency: r.currency, invoice_number: r.invoice_number } : null

/**
 * One dropped PDF: discarded, or read and attached to the debit it belongs to (the owner's
 * `lineId`: whatever was read), else left in the inbox with why and the debits it may belong to.
 * Without a switch-over date, nothing is matched (409 'no_switch'). A PDF another line holds is
 * never read; one that is no PDF or over 10 MB is not read either.
 */
export async function dropReceipt(
  supabase: SupabaseClient, req: DropRequest, deps: DropDeps,
  opts: { expensesFrom: string | null; accountGate?: AccountGate; now?: () => number },
): Promise<DropResponse> {
  const sidecar = `${req.path}${SIDECAR}`
  if (req.discard) {
    await deps.inbox.remove([req.path, sidecar])
    return { status: 'discarded' }
  }
  if (!opts.expensesFrom) throw new ReceiptError('no_switch', DROP_TEXT.noSwitch, 409)
  const now = opts.now ?? Date.now
  const bytes = await deps.load(req.path)
  if (!bytes) throw new ReceiptError('receipt_gone', DROP_TEXT.gone, 404)
  const buf = Buffer.from(bytes)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  let read: ReceiptRead | null = null
  const open = (reason: DropOpen['reason'], more: Partial<DropOpen> = {}): DropOpen => ({ status: 'open', reason, read: summary(read), suggestions: [], ...more })
  if (sniffAttachmentType(buf) !== 'pdf') return open('not_pdf')
  if (buf.length > PDF_MAX_BYTES) return open('too_large')
  // On a line already: never read again
  const key = shaKey(sha256)
  const holder = await claimHolder(supabase, key)
  if (holder) return open('duplicate', { line: holder.label || 'einer anderen Zeile' })

  // Every debit from the switch-over date on, booked ones too (one the PDF names that has its Beleg
  // or booking is said, never passed over for another)
  const { data, error } = await supabase.from('bank_lines').select(LINE_COLUMNS)
    .lt('amount', 0).gte('booked_on', opts.expensesFrom).order('booked_on', { ascending: false }).order('id').limit(DROP_CANDIDATES)
  if (error) throw new BookamatError('database', error.message)
  const rows: { line: StoredLine; c: DropCandidate }[] = []
  for (const line of (data ?? []) as StoredLine[]) {
    let tx
    try { tx = lineTransaction(line) } catch { continue }
    if (ownTransfer(tx) || cardSettlement(tx)) continue
    rows.push({ line, c: { id: line.id, tx, label: rowLabel(tx), state: stateOf(line, now()) } })
  }
  // The owner's „Zu …“: a debit without a Beleg, open, no booking running
  const chosen = req.lineId ? rows.find(r => r.c.id === req.lineId) : null
  if (req.lineId) {
    if (!chosen) throw new ReceiptError('not_candidate', DROP_TEXT.notCandidate, 409)
    if (chosen.c.state === 'has_receipt') throw new ReceiptError('has_receipt', DROP_TEXT.hasReceipt(chosen.c.label), 409)
    if (chosen.c.state !== 'free') throw new ReceiptError('not_candidate', DROP_TEXT.notCandidate, 409)
  }

  // Read once: the read kept beside it, else the reader (a failed read is read again); its name as
  // the page dropped it (an inbox file sent again comes without)
  const kept = keptRead(await deps.inbox.loadText(sidecar).catch(() => null), sha256)
  const name = req.name?.trim() || kept.name || inboxName(req.path)
  let hand = kept.hand
  if (!hand) {
    hand = await readHandPdf(buf, deps)
    const json: Sidecar = { v: 1, ...hand, name, at: new Date(now()).toISOString() }
    await deps.inbox.saveJson(sidecar, json).catch((err: unknown) => console.error('[drop] read not kept:', err instanceof Error ? err.message : String(err)))
  }
  read = hand.read

  const decision: DropDecision | { kind: 'attach'; lineId: string; on: 'owner' } = chosen
    ? { kind: 'attach', lineId: chosen.c.id, on: 'owner' }
    : matchDrop({ fileName: name, text: hand.text, read }, rows.map(r => r.c))
  if (decision.kind === 'open') {
    const reason = decision.reason === 'unreadable' && hand.unread === 'pages' ? 'pages' : decision.reason
    return open(reason, { suggestions: decision.suggestions, ...(decision.taken ? { taken: decision.taken } : {}) })
  }

  const target = rows.find(r => r.c.id === decision.lineId)!
  const refused = await receiptRefusal(supabase, target.line, target.c.tx, opts.accountGate, READ_TEXT)
  if (refused) {
    if (chosen) throw new ReceiptError('not_attachable', refused, 409)
    return open('not_bookable', { text: refused })
  }
  // A copy of its own on the line (lib/expenses/input.ts receiptPathOk: 143 characters at most),
  // then the one step; refused, the copy goes and the PDF stays in the inbox
  const at = new Date(now()).toISOString()
  const copy = `${target.line.id}/drop-${randomUUID().slice(0, 8)}-${sha256.slice(0, 8)}-${storedName(name)}`
  await deps.storage.upload(copy, buf)
  const handRead: BankLineHandRead = { path: copy, via: 'drop', at, sha256, pages: hand.pages, text: hand.text, read: hand.read, unread: hand.unread }
  const step = await setLineReceipt(supabase, target.line, {
    keys: [key], label: target.c.label, path: copy, name, search: searchWithHand(target.line.receipt_search, handRead), gmail: null,
  }).catch(thrownStep(supabase, deps.storage, target.line.id, copy))
  if (step.status === 'ok') {
    await deps.inbox.remove([req.path, sidecar])
    return { status: 'attached', line_id: target.line.id, label: target.c.label, on: decision.on }
  }
  await deps.storage.remove([copy])
  if (step.status === 'held') return open('duplicate', { line: step.label || 'einer anderen Zeile' })
  // Changed meanwhile: booked, a booking running (critic 9: „wird gerade gebucht“), a Beleg now, or else
  const { data: again } = await supabase.from('bank_lines').select(LINE_COLUMNS).eq('id', target.line.id).maybeSingle()
  const state = again ? stateOf(again as StoredLine, now()) : 'free'
  if (state === 'pending') return open('booking', { line: target.c.label })
  if (state !== 'free') return open('taken', { taken: { label: target.c.label, state } })
  return open('changed')
}
