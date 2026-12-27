// D23: PDFs dropped on „Kontoauszug“ („Belege ablegen“), one per request; Job 2: photos (JPEG, PNG)
// too. The page uploads each into the private bucket's inbox (`inbox/<16 hex>-<name>`,
// lib/expenses/drop-match.ts inboxPath), then asks here: the file is read as a Beleg by hand is
// (lib/expenses/receipts.ts readHandFile; the read kept beside it as `<path>.read.json`, so „Zu …“
// and a retry read nothing again) and matched against every debit from the switch-over date on
// (lib/expenses/drop-match.ts matchDrop). One it belongs to gets a copy as its Beleg by hand
// (`via: 'drop'`), claimed by its bytes in the one step (set_line_receipt), and the inbox file goes;
// any other stays in the inbox, listed on the page until the owner assigns („Zu …“) or discards it.
// One file never goes to two lines.
//
// Job 2: a Beleg removed from a line lies here again (lib/expenses/receipt-back.ts), with the lines
// it was removed from beside it (`<path>.data.json`). It never goes back to one by itself, but each
// that is free is offered first, whatever the file is and whatever line it was: a file Mado cannot
// read, a credit, a debit before the switch-over date.
//
// A card receipt photographed on the phone („Belege“, isCardPhoto) is attached by the page itself once
// its debit is on the statement (`card`, with the line /api/receipts/match named): only while it is
// still the one debit it can belong to (photo-match.ts). What the owner enters for it meanwhile goes
// with it (receipt-entry.ts leaveInbox).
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
import { contentTypeOf, sniffAttachmentType } from './attachment'
import { PDF_MAX_BYTES, PHOTO_MAX_BYTES } from './limits'
import { handReadOf } from './receipt-state'
import { keptData, keptRead, sidecarOf, sixAtATime, type InboxStorage, type Sidecar } from './inbox-files'
import { leaveInbox } from './receipt-entry'
import { matchPhotos } from './photo-match'
import { isNonBookable } from './classifier'
import type { InboxPhoto } from './receipt-data'
import {
  claimHolder, loadLine, photoTypeOf, readHandFile, receiptRefusal, searchWithHand, setLineReceipt, thrownStep, HAND_TEXT, ReceiptError, READ_TEXT,
  type AccountGate, type HandReadDeps, type ReceiptStorage,
} from './receipts'
import {
  inboxName, isCardPhoto, matchDrop, storedName, withSidecars, DATA_SIDECAR, DROP_SUGGESTIONS, SIDECAR,
  type DropCandidate, type DropDecision, type DropLineState, type DropOpen, type DropResponse, type DropSuggestion,
} from './drop-match'

// The debits a PDF is matched against at most (newest first)
export const DROP_CANDIDATES = 1000

export const DROP_TEXT = {
  noSwitch: 'Erst das Umstellungsdatum unter Buchungsregeln setzen',
  gone: 'Die abgelegte Datei ist nicht mehr da — Seite neu laden',
  notCandidate: 'Diese Zeile nimmt keinen abgelegten Beleg (gebucht, übersprungen, ein Buchungsversuch läuft, oder vor dem Umstellungsdatum) — Seite neu laden',
  hasReceipt: (label: string) => `${label} hat schon einen Beleg — dort entfernen, dann „Zu …“`,
} as const

export { bucketInbox, type InboxStorage, type Sidecar } from './inbox-files'
export type DropDeps = HandReadDeps & { inbox: InboxStorage; storage: ReceiptStorage }
// `lineId`: the owner's „Zu …“; `card`: not the owner's but the page's, for a card photo by itself;
// `discard`: „Verwerfen“
export type DropRequest = { path: string; name?: string | null; lineId?: string | null; card?: boolean; discard?: boolean }

// What a debit has: a booking, a skip, a booking running (its claim younger than 3 minutes, as
// set_line_receipt checks it), a Beleg — or nothing yet
function stateOf(line: Pick<StoredLine, 'status' | 'bookamat_pending' | 'bookamat_claim' | 'receipt_path'>, now: number): DropLineState {
  if (line.status === 'booked') return 'booked'
  if (line.status === 'skipped') return 'skipped'
  if (line.bookamat_pending || (line.bookamat_claim && Date.parse(line.bookamat_claim) > now - CLAIM_TTL_MS)) return 'pending'
  return line.receipt_path ? 'has_receipt' : 'free'
}

type DropRow = { line: StoredLine; c: DropCandidate }
function rowOf(line: StoredLine, now: number): DropRow | null {
  try {
    const tx = lineTransaction(line)
    return { line, c: { id: line.id, tx, label: rowLabel(tx), state: stateOf(line, now), ...(line.receipt_path ? { beleg: true as const } : {}) } }
  } catch { return null }
}

// Every debit from the switch-over date on, booked ones too (one the file names that has its Beleg or
// booking is said, never passed over for another); no own transfer, no card issuer's settlement
export async function dropCandidates(supabase: SupabaseClient, expensesFrom: string, now: number, until?: string): Promise<DropRow[]> {
  const from = supabase.from('bank_lines').select(LINE_COLUMNS).lt('amount', 0).gte('booked_on', expensesFrom)
  const { data: debits, error } = await (until ? from.lte('booked_on', until) : from)
    .order('booked_on', { ascending: false }).order('id').limit(DROP_CANDIDATES)
  if (error) throw new BookamatError('database', error.message)
  return ((debits ?? []) as StoredLine[]).flatMap(line => rowOf(line, now) ?? []).filter(r => !ownTransfer(r.c.tx) && !cardSettlement(r.c.tx))
}
// Those a card receipt can be of: not a card row that names no merchant (cash from a machine)
export const cardDebits = (rows: readonly DropRow[]): DropCandidate[] => rows.map(r => r.c).filter(c => !isNonBookable(c.tx))

// A photo already on its line whose files are still in the inbox: they go only after so long. „Beleg
// entfernen“ puts the photo there while the line still has it (receipt-back.ts): cleared away then, it
// would be lost once the line lets go
const LEFT_BEHIND_MS = 2 * 60_000

const summary = (r: ReceiptRead | null): DropOpen['read'] =>
  r ? { date: r.date, amount: r.amount, currency: r.currency, invoice_number: r.invoice_number } : null

/**
 * One dropped PDF or photo: discarded, or read and attached to the debit it belongs to (the owner's
 * `lineId`: whatever was read), else left in the inbox with why and the debits it may belong to.
 * Without a switch-over date, nothing is matched (409 'no_switch'). A PDF another line holds is
 * never read; one that is neither PDF nor JPEG/PNG, a PDF over 10 MB or a photo too large for the
 * reader is not read either — on the owner's `lineId` it is attached unread. A line it was removed
 * from takes it back only on the owner's `lineId`. `card` (with `lineId`): attached only if it can
 * be no other debit's, else 'open' and nothing is written; asked of the line that has the photo
 * already, what is left of it in the inbox is cleared away.
 */
export async function dropReceipt(
  supabase: SupabaseClient, req: DropRequest, deps: DropDeps,
  opts: { expensesFrom: string | null; accountGate?: AccountGate; now?: () => number },
): Promise<DropResponse> {
  const sidecar = `${req.path}${SIDECAR}`
  if (req.discard) {
    // The owner is told that it is gone, and their phone forgets it for good
    await deps.inbox.remove(withSidecars(req.path), { strict: true })
    return { status: 'discarded' }
  }
  if (!opts.expensesFrom) throw new ReceiptError('no_switch', DROP_TEXT.noSwitch, 409)
  const now = opts.now ?? Date.now
  const bytes = await deps.load(req.path)
  if (!bytes) throw new ReceiptError('receipt_gone', DROP_TEXT.gone, 404)
  const buf = Buffer.from(bytes)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const isPdf = sniffAttachmentType(buf) === 'pdf'
  const isPhoto = photoTypeOf(buf) != null
  const dataOf = async () => {
    const json = await deps.inbox.loadText(`${req.path}${DATA_SIDECAR}`, { strict: true })
    const kept = keptData(json, sha256)
    // An attach deletes the file: what the owner entered must not go with it unread
    if (json && !kept && isCardPhoto(req.path)) throw new ReceiptError('receipt_load_failed', HAND_TEXT.loadFailed('Angaben zum Foto'), 503)
    return kept
  }
  let data = await dataOf()

  const key = shaKey(sha256)
  const holder = await claimHolder(supabase, key)
  if (req.card && holder?.bank_line_id && holder.bank_line_id === req.lineId) {
    const label = holder.label || 'einer anderen Zeile'
    return await finished() ? { status: 'attached', line_id: holder.bank_line_id, label, on: 'card' } : { status: 'open', reason: 'duplicate', line: label, read: null, suggestions: [] }
  }

  const rows = await dropCandidates(supabase, opts.expensesFrom, now())
  // The lines it was removed from, the last one first: also those that are no candidate
  const notLines = [...(data?.not_lines ?? [])].reverse()
  const others = notLines.filter(id => !rows.some(r => r.c.id === id))
  const { data: more, error: moreErr } = others.length ? await supabase.from('bank_lines').select(LINE_COLUMNS).in('id', others) : { data: [], error: null }
  if (moreErr) throw new BookamatError('database', moreErr.message)
  const known = [...rows, ...((more ?? []) as StoredLine[]).flatMap(line => rowOf(line, now()) ?? [])]
  const removedFrom = notLines.flatMap(id => known.find(r => r.c.id === id) ?? [])

  // Each of them that is free is offered first, whatever else is said — one the match suggests too
  // keeps its reason (partsOf counts it)
  let read: ReceiptRead | null = null
  const open = (reason: DropOpen['reason'], { suggestions = [], ...rest }: Partial<DropOpen> = {}): DropOpen => {
    const back = removedFrom.filter(r => r.c.state === 'free').map(({ c }): DropSuggestion =>
      suggestions.find(s => s.lineId === c.id) ?? { lineId: c.id, label: c.label, why: 'removed', amount: c.tx.amount })
    return {
      status: 'open', reason, read: summary(read), ...rest,
      suggestions: [...back, ...suggestions.filter(s => !back.some(b => b.lineId === s.lineId))].slice(0, DROP_SUGGESTIONS),
    }
  }

  // The owner's „Zu …“: a debit without a Beleg, open, no booking running — or a line it was on
  const before = req.lineId && !req.card ? removedFrom.find(r => r.c.id === req.lineId) : undefined
  const chosen = req.lineId && !req.card ? before ?? rows.find(r => r.c.id === req.lineId) : null
  if (req.lineId && !req.card) {
    if (!chosen) throw new ReceiptError('not_candidate', DROP_TEXT.notCandidate, 409)
    if (chosen.c.state === 'has_receipt') throw new ReceiptError('has_receipt', DROP_TEXT.hasReceipt(chosen.c.label), 409)
    if (chosen.c.state !== 'free') throw new ReceiptError('not_candidate', DROP_TEXT.notCandidate, 409)
  }
  // On a line already: never read again. A PDF goes back beside it to a line it was on, unclaimed as
  // it was there (one invoice, two debits: receipts.ts claimHandReceipt); any other file goes to one
  // line only, so none is offered for it
  const duplicate = (label: string): DropOpen => {
    const out = open('duplicate', { line: label || 'einer anderen Zeile' })
    return isPdf ? out : { ...out, suggestions: [] }
  }
  if (holder && !(before && isPdf)) return duplicate(holder.label)
  if (!chosen && !isPdf && !isPhoto) return open('not_pdf')
  if (!chosen && isPdf && buf.length > PDF_MAX_BYTES) return open('too_large')
  if (!chosen && isPhoto && buf.length > PHOTO_MAX_BYTES) return open('image_too_large')

  // Read once: the read kept beside it, else the reader (a failed read is read again); its name as
  // the page dropped it (an inbox file sent again comes without)
  const kept = keptRead(await deps.inbox.loadText(sidecar).catch(() => null), sha256)
  // A card photo's stays the one it is known by, on the line and back from it (isCardPhoto)
  const name = (isCardPhoto(req.path) ? null : req.name?.trim() || kept.name) || inboxName(req.path)
  let hand = kept.hand
  // Not read yet, or in vain: only offered, and „Belege“ reads it
  if (!hand && req.card) return open('changed')
  if (!hand) {
    hand = await readHandFile(buf, deps)
    const json: Sidecar = { v: 1, ...hand, name, at: new Date(now()).toISOString() }
    await deps.inbox.saveJson(sidecar, json).catch((err: unknown) => console.error('[drop] read not kept:', err instanceof Error ? err.message : String(err)))
  }
  read = hand.read

  // Matched again: the line, the entry or the photo's fellow lines can have changed since the page asked
  const fits = (d: typeof data): boolean => {
    const photo: InboxPhoto = { path: req.path, name, added: null, sha256, read, photo: hand.photo ?? null, unread: hand.unread, data: d, chips: [] }
    return matchPhotos([photo], cardDebits(rows)).pairs.some(p => p.lineId === req.lineId)
  }
  if (req.card && !fits(data)) return open('changed')
  const decision: DropDecision | { kind: 'attach'; lineId: string; on: 'owner' | 'card' } = chosen || req.card
    ? { kind: 'attach', lineId: req.lineId!, on: req.card ? 'card' : 'owner' }
    : matchDrop({ fileName: name, text: hand.text, read, notLines }, rows.map(r => r.c))
  if (decision.kind === 'open') {
    const reason = decision.reason === 'unreadable' && hand.unread === 'pages' ? 'pages' : decision.reason
    return open(reason, { suggestions: decision.suggestions, ...(decision.taken ? { taken: decision.taken } : {}) })
  }

  const target = chosen ?? rows.find(r => r.c.id === decision.lineId)!
  // A line it was on had it whatever Mado books there: back without asking
  const refused = before ? null : await receiptRefusal(supabase, target.line, target.c.tx, opts.accountGate, READ_TEXT)
  if (refused) {
    if (chosen) throw new ReceiptError('not_attachable', refused, 409)
    return open('not_bookable', { text: refused })
  }
  // A copy of its own on the line (lib/expenses/input.ts receiptPathOk: 143 characters at most),
  // then the one step; refused, the copy goes and the PDF stays in the inbox
  const at = new Date(now()).toISOString()
  const copy = `${target.line.id}/drop-${randomUUID().slice(0, 8)}-${sha256.slice(0, 8)}-${storedName(name)}`
  await deps.storage.upload(copy, buf, contentTypeOf(buf))
  // What the owner entered while it was uploaded goes with it. And the line looks free again once
  // another device attached the photo and it was taken off: then the photo is not here any more, or
  // here under another name with that line beside it
  if (isCardPhoto(req.path)) {
    let still = false
    try {
      data = await dataOf()
      if (req.card && (!fits(data) || await removedElsewhere())) return open('changed')
      still = !!await deps.inbox.stat(req.path)
      if (!still) throw new ReceiptError('receipt_gone', DROP_TEXT.gone, 404)
    } finally {
      if (!still) await deps.storage.remove([copy])
    }
  }
  const handRead: BankLineHandRead = {
    path: copy, via: 'drop', at, sha256, pages: hand.pages, text: hand.text, read: hand.read, unread: hand.unread,
    ...(hand.photo !== undefined ? { photo: hand.photo } : {}),
    ...(data ? { data: { ...data, not_lines: data.not_lines.filter(id => id !== target.line.id) } } : {}),
  }
  const step = await setLineReceipt(supabase, target.line, {
    keys: holder ? [] : [key], label: target.c.label, path: copy, name, search: searchWithHand(target.line.receipt_search, handRead), gmail: null,
  }).catch(thrownStep(supabase, deps.storage, target.line.id, copy))
  if (step.status === 'ok') {
    if (!isCardPhoto(req.path)) await deps.inbox.remove(withSidecars(req.path))
    // Its files stay when an entry saved meanwhile can't go to the line: the next visit tries again
    else await leaveInbox(supabase, req.path, { lineId: target.line.id, sha256, attachedAt: data?.entry?.at ?? null }, deps, now).catch(leftBehind)
    return { status: 'attached', line_id: target.line.id, label: target.c.label, on: decision.on }
  }
  await deps.storage.remove([copy])
  if (step.status === 'held') return duplicate(step.label)
  // Changed meanwhile: booked, a booking running (critic 9: „wird gerade gebucht“), a Beleg now, or else
  const { data: again } = await supabase.from('bank_lines').select(LINE_COLUMNS).eq('id', target.line.id).maybeSingle()
  const state = again ? stateOf(again as StoredLine, now()) : 'free'
  target.c.state = state
  if (state === 'pending') return open('booking', { line: target.c.label })
  if (state !== 'free') return open('taken', { taken: { label: target.c.label, state } })
  return open('changed')

  // Whether the same photo lies here a second time, taken off this line by the owner
  async function removedElsewhere(): Promise<boolean> {
    const others = (await deps.inbox.list()).filter(f => isCardPhoto(f.path) && f.path !== req.path)
    const found = await sixAtATime(others, async f => {
      const [, readPath, dataPath] = withSidecars(f.path)
      if (sidecarOf(await deps.inbox.loadText(readPath, { strict: true }))?.sha256 !== sha256) return false
      return !!keptData(await deps.inbox.loadText(dataPath, { strict: true }), sha256)?.not_lines.includes(req.lineId!)
    })
    return found.includes(true)
  }

  // The photo's own line, asked again: an attach or „Beleg entfernen“ that ended early left the files, or
  // the owner added the photo once more (never read then: its own time counts). Not while either may
  // still be running, and only when the line's copy is there with these bytes
  async function finished(): Promise<boolean> {
    const line = await loadLine(supabase, req.lineId!)
    const hand = handReadOf(line)
    const at = sidecarOf(await deps.inbox.loadText(sidecar, { strict: true }))?.at ?? (await deps.inbox.stat(req.path))?.added
    if (hand?.sha256 !== sha256 || !(now() - Date.parse(at ?? '') > LEFT_BEHIND_MS)) return false
    const copy = await deps.load(hand.path)
    if (!copy || createHash('sha256').update(copy).digest('hex') !== sha256) return false
    await leaveInbox(supabase, req.path, { lineId: line.id, sha256, attachedAt: hand.data?.entry?.at ?? null }, deps, now)
    return true
  }
}

const leftBehind = (err: unknown) => console.error('[drop] left in the inbox:', err instanceof Error ? err.message : String(err))
