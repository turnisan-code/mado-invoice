// What the owner enters for a card receipt on the phone (Job 2, „Belege“), saved with its photo: beside
// it in the inbox (`<path>.data.json`), and on the statement line once one has the photo
// (receipt_search.hand.data). The photo can move while the entry is on its way — attached to its
// line, taken off it again, also from another device —, and the storage has no lock. So nothing is
// taken on trust:
//  - a save writes beside the photo first and only then asks whether a line has it: if one does, the
//    entry goes there too; if the photo left meanwhile, the save goes after it;
//  - an attach looks again for an entry before and after the line has the photo, and once more after
//    the photo left the inbox (leaveInbox): one of the two always sees the other.
// An entry is only replaced by one based on it (`base_at`), so a second device never overwrites the
// first unseen; the same entry sent again (the answer lost on the way) is saved already. On a line it
// is written in the one step a booking claims against (set_line_receipt with a new `at`): a booking
// that runs is never changed under its feet, and one prepared before books nothing.
//
// Server only: the routes pass the bucket (deps); tests pass stand-ins.
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReceiptData, ReceiptEntry } from '@/types'
import { CLAIM_TTL_MS } from './book'
import { isCardPhoto, withSidecars } from './drop-match'
import { keptData, sidecarOf, sixAtATime, type InboxStorage } from './inbox-files'
import { lineTransaction } from './lines'
import { cashStateOf, cashWith, entryOfCash } from './cash-rows'
import { rowLabel, shaKey } from './receipt-match'
import { handReadOf } from './receipt-state'
import { claimHolder, loadLine, searchWithHand, setLineReceipt, ReceiptError, type HandReadDeps } from './receipts'

export const ENTRY_TEXT = {
  incomplete: 'Angaben unvollständig',
  gone: 'Das Foto ist nicht mehr da — Seite neu laden',
  changed: 'Auf einem anderen Gerät geändert',
  booked: 'Schon gebucht — bitte in Bookamat ändern',
  busy: 'Wird gerade gebucht — gleich nochmals',
  skipped: 'Zeile ist übersprungen — dort wieder öffnen',
} as const

// The entry saved meanwhile (null: none), for the device to show beside its own
export class EntryChanged extends ReceiptError {
  constructor(readonly current: ReceiptEntry | null) {
    super('entry_changed', ENTRY_TEXT.changed, 409)
    this.name = 'EntryChanged'
    Object.setPrototypeOf(this, EntryChanged.prototype)
  }
}

export type EntryDeps = Pick<HandReadDeps, 'load'> & { inbox: InboxStorage }
type EntryBody = Omit<ReceiptEntry, 'at'>

// Now, but always after `before`: an `at` says which of two is the newer one, and a line's is what a
// booking and every other step compare
const after = (now: number, before: string | null | undefined): string =>
  new Date(Math.max(now, (Date.parse(before ?? '') || 0) + 1)).toISOString()

// The database keeps an object's keys in an order of its own
const canon = (v: unknown): string => JSON.stringify(v, (_, x: unknown) =>
  (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))
const same = (a: ReceiptEntry | EntryBody, b: ReceiptEntry | EntryBody): boolean => canon({ ...a, at: '' }) === canon({ ...b, at: '' })
// Whether an entry kept beside a photo counts before the one its line (or its other copy) has: only a
// newer one, and never a draft before what the owner confirmed
const counts = (a: ReceiptEntry, b: ReceiptEntry | null | undefined): boolean => !b || (Date.parse(a.at) > Date.parse(b.at) && (a.confirmed || !b.confirmed))

/**
 * The entry onto the line that has the photo with these bytes; its `at` there, or null when the line
 * has it no more (or has it by hand, not read yet: nothing to keep an entry with). `base`: the `at`
 * the entry was based on, against the line's own; 'newer': an entry kept beside the photo, which only
 * a newer one on the line stands against, or, if it is a draft, a confirmed one. 409: EntryChanged, 'line_booked', 'line_skipped', or
 * 'line_busy' while a booking runs.
 */
export async function saveEntryOnLine(
  supabase: SupabaseClient, lineId: string, sha256: string, entry: ReceiptEntry, base: { at: string | null } | 'newer', now: () => number = Date.now,
): Promise<string | null> {
  // Changed between the read and the step: read once more
  for (let n = 0; n < 2; n++) {
    const line = await loadLine(supabase, lineId)
    const hand = handReadOf(line)
    if (!hand || hand.sha256 !== sha256) return null
    const data = hand.data?.sha256 === sha256 ? hand.data : null
    const kept = data?.entry ?? null
    if (kept && same(kept, entry)) return kept.at
    if (line.status === 'booked') throw new ReceiptError('line_booked', ENTRY_TEXT.booked, 409)
    if (line.status === 'skipped') throw new ReceiptError('line_skipped', ENTRY_TEXT.skipped, 409)
    if (line.bookamat_pending || (line.bookamat_claim && Date.parse(line.bookamat_claim) > now() - CLAIM_TTL_MS)) throw new ReceiptError('line_busy', ENTRY_TEXT.busy, 409)
    if (base === 'newer' ? !counts(entry, kept) : (kept?.at ?? null) !== base.at) throw new EntryChanged(kept)
    const at = after(now(), line.receipt_search?.at)
    const next: ReceiptData = { ...data, v: 1, sha256, not_lines: data?.not_lines ?? [], entry }
    const step = await setLineReceipt(supabase, line, {
      keys: null, label: rowLabel(lineTransaction(line)), path: line.receipt_path, name: line.receipt_name,
      search: searchWithHand(line.receipt_search, { ...hand, at, data: next }), gmail: null,
    })
    if (step.status === 'ok') return entry.at
  }
  throw new ReceiptError('line_busy', ENTRY_TEXT.busy, 409)
}

// The bytes' hash of a photo in the inbox (kept with its read; else from the file), or null: not there
async function shaInInbox(path: string, deps: EntryDeps): Promise<string | null> {
  if (!await deps.inbox.stat(path)) return null
  const [, readPath] = withSidecars(path)
  const kept = sidecarOf(await deps.inbox.loadText(readPath, { strict: true }))
  if (kept) return kept.sha256
  const bytes = await deps.load(path)
  return bytes ? createHash('sha256').update(bytes).digest('hex') : null
}

// The photo with these bytes under another name: „Beleg entfernen“ gives it a new one, and keeps its
// hash beside it
async function pathInInbox(sha256: string, inbox: InboxStorage): Promise<string | null> {
  const files = (await inbox.list()).filter(f => isCardPhoto(f.path)).reverse()
  const hits = await sixAtATime(files, async f => (sidecarOf(await inbox.loadText(withSidecars(f.path)[1], { strict: true }))?.sha256 === sha256 ? f.path : null))
  return hits.find(p => p) ?? null
}

// Looks for a photo that moves meanwhile: at most so many
const TRIES = 4

// Who has the photo with these bytes: a statement line, or a cash receipt's booking that has this very
// entry (`at`). Another entry it takes no more: what is booked stays as it was confirmed, also while it is
// being booked or nobody knows. (A row a request left behind before it sent anything holds nothing.)
async function holderOf(supabase: SupabaseClient, sha256: string, entry: ReceiptEntry | EntryBody, now: number): Promise<{ lineId: string } | { at: string } | null> {
  const holder = await claimHolder(supabase, shaKey(sha256))
  if (!holder || holder.bank_line_id) return holder?.bank_line_id ? { lineId: holder.bank_line_id } : null
  const cash = await cashWith(supabase, 'sha256', sha256)
  const state = cash ? cashStateOf(cash, now) : 'left'
  if (!cash || state === 'left') return null
  const kept = entryOfCash(cash)
  if (kept && same(kept, entry)) return { at: kept.at }
  if (state === 'booked') throw new ReceiptError('line_booked', ENTRY_TEXT.booked, 409)
  throw new ReceiptError('line_busy', ENTRY_TEXT.busy, 409)
}

/**
 * The owner's entry for a card photo, saved where the photo is: in the inbox under `path`, on the
 * line that has it, or in the inbox under another name (the answer has it then: `path`). `sha256`:
 * the bytes the device sent, by which a photo that left `path` is found. 404 'receipt_gone' when it
 * is nowhere; 409 as saveEntryOnLine. An error says that the entry is not where it counts: the device
 * keeps it and sends it again.
 */
export async function saveReceiptEntry(
  supabase: SupabaseClient, req: { path: string; sha256?: string | null; base_at: string | null; entry: EntryBody }, deps: EntryDeps, opts: { now?: () => number } = {},
): Promise<Saved> {
  return save(supabase, req, deps, opts.now ?? Date.now)
}

type Saved = { at: string; line_id?: string; path?: string }
// `carried`: an entry saved already whose photo moved on, with the `at` it has: put where the photo is
// now unless a newer one is there
type SaveRequest = { path: string; sha256?: string | null } & ({ carried: ReceiptEntry } | { carried?: undefined; base_at: string | null; entry: EntryBody })

async function save(supabase: SupabaseClient, req: SaveRequest, deps: EntryDeps, now: () => number): Promise<Saved> {
  // The entry to write over `kept`, or thrown when it was not based on it
  const over = (kept: ReceiptEntry | null): ReceiptEntry => {
    if (req.carried ? !counts(req.carried, kept) : (kept?.at ?? null) !== req.base_at) throw new EntryChanged(kept)
    return req.carried ?? { ...req.entry, at: after(now(), kept?.at) }
  }
  let path = req.path
  let sha256 = req.sha256 ?? null
  let missed = false
  const moved = () => (path === req.path ? {} : { path })
  for (let n = 0; n < TRIES; n++) {
    const here = await shaInInbox(path, deps)
    if (!here) {
      const holder = sha256 ? await holderOf(supabase, sha256, req.carried ?? req.entry, now()) : null
      if (holder && 'at' in holder) return holder
      if (holder && sha256) {
        const at = req.carried
          ? await saveEntryOnLine(supabase, holder.lineId, sha256, req.carried, 'newer', now)
          : await saveEntryOnLine(supabase, holder.lineId, sha256, { ...req.entry, at: after(now(), req.base_at) }, { at: req.base_at }, now)
        if (at) return { at, line_id: holder.lineId }
      }
      const other = sha256 ? await pathInInbox(sha256, deps.inbox) : null
      if (other) path = other
      // Between two looks it can have gone from the inbox to a line: only twice nowhere is gone
      else if (missed || !sha256) throw new ReceiptError('receipt_gone', ENTRY_TEXT.gone, 404)
      else missed = true
      continue
    }
    sha256 = here
    const [, , dataPath] = withSidecars(path)
    const before = keptData(await deps.inbox.loadText(dataPath, { strict: true }), sha256)
    const kept = before?.entry ?? null
    let entry = kept
    if (!entry || !same(entry, req.carried ?? req.entry)) {
      // Not there because the photo has just left: after it
      if (!kept && (req.carried || req.base_at) && !await deps.inbox.stat(path)) continue
      entry = over(kept)
      const data: ReceiptData = { ...before, v: 1, sha256, not_lines: before?.not_lines ?? [], entry }
      await deps.inbox.saveJson(dataPath, data)
    }
    // An attach that read the entry before this one was there has claimed the photo by now
    const holder = await holderOf(supabase, sha256, entry, now())
    const at = holder && 'lineId' in holder ? await saveEntryOnLine(supabase, holder.lineId, sha256, entry, 'newer', now) : null
    const still = await deps.inbox.stat(path)
    // The photo is gone, its entry would stay alone
    if (!still) await deps.inbox.remove([dataPath])
    if (at) return { at, line_id: (holder as { lineId: string }).lineId, ...moved() }
    if (!still) continue
    // „Beleg entfernen“ and a second device write there too: this one is saved only if it is there now
    const there = await deps.inbox.loadText(dataPath, { strict: true }).then(json => keptData(json, here)?.entry ?? null, () => entry)
    if (there && same(there, entry)) return { at: there.at, ...moved() }
  }
  throw new ReceiptError('line_busy', ENTRY_TEXT.busy, 409)
}

const onlyChanged = (err: unknown): null => {
  // A newer entry is on the line, or the one the owner confirmed: that one counts
  if (err instanceof EntryChanged) return null
  throw err
}

/**
 * A card photo's files leave the inbox: line `lineId` has the photo, with the entry of `attachedAt`
 * (null: none). An entry saved since goes to the line first; thrown when it can't, and then
 * everything stays in the inbox, as when the line has the photo no more. The photo goes before its entry: a save on its way sees it gone and
 * goes after it, and one that was quicker is found here.
 */
export async function leaveInbox(
  supabase: SupabaseClient, path: string, held: { lineId: string; sha256: string; attachedAt: string | null }, deps: EntryDeps, now: () => number = Date.now,
): Promise<void> {
  const [, readPath, dataPath] = withSidecars(path)
  const { lineId, sha256 } = held
  const late = keptData(await deps.inbox.loadText(dataPath, { strict: true }), sha256)?.entry ?? null
  if (late && late.at !== held.attachedAt) await saveEntryOnLine(supabase, lineId, sha256, late, 'newer', now).catch(onlyChanged)
  // „Beleg entfernen“ was quicker: the photo is on the line no more, and here it may have a newer entry
  if (handReadOf(await loadLine(supabase, lineId))?.sha256 !== sha256) return
  await deps.inbox.remove([path, readPath])
  const clearRest = async (): Promise<void> => {
    // Not removed (the bucket only logs it): entries are still saved beside it
    if (await deps.inbox.stat(path)) return
    const last = keptData(await deps.inbox.loadText(dataPath, { strict: true }), sha256)?.entry ?? null
    if (last && last.at !== (late?.at ?? held.attachedAt)) await save(supabase, { path, sha256, carried: last }, deps, now).catch(onlyChanged)
    await deps.inbox.remove([dataPath])
  }
  // The device of such an entry was told that it is saved: one step failing must not leave it where
  // nothing looks any more
  await clearRest().catch(clearRest)
}
