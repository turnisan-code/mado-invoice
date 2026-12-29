// „Belege“ (Job 2): the receipts photographed on the phone that wait in the inbox for their debit, or to be
// booked as paid in cash (isCardPhoto; every other file there is „Belege ablegen“'s) — listed with what was
// read of them and what the owner entered, read, and matched against the statement's debits; and those paid
// in cash that are booked or being booked (cash-rows.ts). Nothing here writes to a line, and Bookamat is not
// asked: attached they are by the drop route, one by one (receipt-drop.ts `card`), booked by cash-book.ts.
//
// Server only: the routes pass the bucket and the reader (deps); tests pass stand-ins. The words that
// say how a receipt was paid stay on the server (inboxForPage), as they do of a line's Beleg.
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BookingRule, ReceiptEntry } from '@/types'
import { BookamatError, type BookamatCredentials } from '@/lib/bookamat'
import { viennaDate, cardDay, cardMoment, realIso } from './booking-dates'
import { inboxName, isCardPhoto, withSidecars } from './drop-match'
import { bucketInbox, keptData, sidecarOf, sixAtATime, type Sidecar } from './inbox-files'
import { expenseOwnerOf, setExpenseOwner, type OwnerSettings } from './owner'
import { matchPhotos, maybeAnothers, paidBy, photoLines, type MatchAnswer } from './photo-match'
import { entryOf, noDebitYet, receiptFigures, type AccountChip, type CashState, type InboxPhoto } from './receipt-data'
import { cardDebits, dropCandidates, type DropDeps } from './receipt-drop'
import { shaKey } from './receipt-match'
import { photoNotTried } from './receipt-state'
import { claimHolder, readHandFile, ReceiptError } from './receipts'
import { bookingOf, cashListed, cashOfAll, cashStateOf, cashTitle, cashWith, type CashRow } from './cash-rows'
import { sweepCash } from './cash-book'
import { UNCONFIRMED_MS } from './post-booking'
import { ENTRY_TEXT } from './receipt-entry'
import { generateTitle, suggestReceiptRules } from './rule-match'
import { normName } from './rule-accounts'
import { vendorsOf } from './rules'

export type InboxDeps = Omit<DropDeps, 'storage'>

const ELSEWHERE = 'einer anderen Zeile'

// ─── Accounts to choose with one tap ────────────────────────────────────────────

const CHIPS = 4
const EARLIER_LINES = 50

type ChipSource = { rules: BookingRule[]; earlier: AccountChip[] }

// The Buchungsregeln, and the accounts the owner chose for the last receipts, the newest first
async function chipSource(supabase: SupabaseClient): Promise<ChipSource> {
  const [rules, lines] = await Promise.all([
    supabase.from('booking_rules').select('*').order('name').order('id'),
    supabase.from('bank_lines').select('entry:receipt_search->hand->data->entry').not('receipt_search->hand->data->entry', 'is', null)
      .order('booked_on', { ascending: false }).order('id').limit(EARLIER_LINES),
  ])
  const failed = rules.error ?? lines.error
  if (failed) throw new BookamatError('database', failed.message)
  const earlier = ((lines.data ?? []) as unknown as { entry: ReceiptEntry | null }[]).flatMap(({ entry: e }): AccountChip[] =>
    (e?.confirmed && e.account?.trim() ? [{ account: e.account, ba_amount: e.ba_amount, ba_tax: e.ba_tax, from: 'earlier' }] : []))
  return { rules: (rules.data ?? []) as BookingRule[], earlier }
}

// The rule that fits the merchant, or each that ties, then the earlier accounts; one account once
function chipsOf(p: InboxPhoto, { rules, earlier }: ChipSource): AccountChip[] {
  const e = entryOf(p)
  const { charged } = receiptFigures(e, p.photo)
  const { rule, tie } = suggestReceiptRules({ vendor: e?.merchant ?? p.photo?.merchant, amount: charged ?? p.read?.amount }, vendorsOf(rules, null))
  const date = e?.date ?? p.read?.date ?? null
  const fitting = (rule ? [rule] : tie).flatMap((v): AccountChip[] => {
    const r = rules.find(x => x.id === v.id)
    if (!r?.cost_account.trim()) return []
    // A title names its month: none without a date
    return [{ account: r.cost_account, ba_amount: v.deductibility_amount_percent, ba_tax: v.deductibility_tax_percent, from: 'rule', ...(realIso(date) ? { title: generateTitle(v, date) } : {}) }]
  })
  // An account once; of two rules on one account, each title once
  const seen = new Set<string>()
  const once = (c: AccountChip) => {
    const key = `${normName(c.account)}|${c.title ?? ''}`
    return !seen.has(key) && !!seen.add(key)
  }
  const rulesOwn = fitting.filter(once)
  const taken = new Set(rulesOwn.map(c => normName(c.account)))
  return [...rulesOwn, ...earlier.filter(c => !taken.has(normName(c.account)) && once(c))].slice(0, CHIPS)
}

// ─── The photos ─────────────────────────────────────────────────────────────────

// A photo as its two files say it. One of them not to be had right now: `load_failed`, never „nothing
// entered“
async function photoAt(file: { path: string; added: string | null }, deps: Pick<InboxDeps, 'inbox'>): Promise<InboxPhoto> {
  const [path, readPath, dataPath] = withSidecars(file.path)
  const bare: InboxPhoto = { path, name: inboxName(path), added: file.added, sha256: null, read: null, photo: null, unread: null, data: null, chips: [] }
  try {
    const [readJson, dataJson] = await Promise.all([deps.inbox.loadText(readPath, { strict: true }), deps.inbox.loadText(dataPath, { strict: true })])
    const s = sidecarOf(readJson)
    const data = keptData(dataJson, s?.sha256 ?? null)
    if (dataJson && !data) return { ...bare, load_failed: true }
    // A photo from before Mado read them counts as never read
    const tried = !!s && !photoNotTried({ unread: s.unread ?? null, photo: s.photo })
    return {
      ...bare, sha256: s?.sha256 ?? data?.sha256 ?? null, data,
      ...(tried ? { read: s.read ?? null, photo: s.photo ?? null, unread: s.unread ?? null } : {}),
    }
  } catch (err) {
    console.error('[receipts] not loaded beside a photo:', err instanceof Error ? err.message : String(err))
    return { ...bare, load_failed: true }
  }
}

// The lines that have photos of the inbox (an attach that ended before the files were cleared away)
async function linesWith(supabase: SupabaseClient, photos: readonly InboxPhoto[]): Promise<Map<string, { id: string; label: string }>> {
  const keys = [...new Set(photos.flatMap(p => (p.sha256 ? [shaKey(p.sha256)] : [])))]
  const out = new Map<string, { id: string; label: string }>()
  for (let k = 0; k < keys.length; k += 100) {
    const { data, error } = await supabase.from('receipt_claims').select('key, bank_line_id, label').in('key', keys.slice(k, k + 100))
    if (error) throw new BookamatError('database', error.message)
    for (const c of (data ?? []) as { key: string; bank_line_id: string | null; label: string }[]) if (c.bank_line_id) out.set(c.key, { id: c.bank_line_id, label: c.label || ELSEWHERE })
  }
  return out
}

async function inboxPhotos(supabase: SupabaseClient, deps: Pick<InboxDeps, 'inbox'>): Promise<InboxPhoto[]> {
  const files = (await deps.inbox.list()).filter(f => isCardPhoto(f.path))
  const photos = await sixAtATime(files, f => photoAt(f, deps))
  const lines = await linesWith(supabase, photos)
  return photos.map(p => {
    const line = p.sha256 ? lines.get(shaKey(p.sha256)) : undefined
    return line ? { ...p, line } : p
  })
}

/** Every card photo in the inbox, the oldest first — for the server: inboxForPage is the browser's. */
export async function listInboxPhotos(supabase: SupabaseClient, deps: InboxDeps): Promise<InboxPhoto[]> {
  const [photos, chips] = await Promise.all([inboxPhotos(supabase, deps), chipSource(supabase)])
  return photos.map(p => (p.load_failed ? p : { ...p, chips: chipsOf(p, chips) }))
}

const forPage = (p: InboxPhoto): InboxPhoto => {
  if (!p.photo) return p
  const paid = paidBy(p.photo)
  return { ...p, ...(paid ? { paid } : {}), photo: { ...p.photo, payment_words: null } }
}

// The statement's newest line: whether a debit should be there by now
async function newestBookedOn(supabase: SupabaseClient): Promise<string | null> {
  const { data, error } = await supabase.from('bank_lines').select('booked_on').order('booked_on', { ascending: false }).limit(1)
  if (error) throw new BookamatError('database', error.message)
  return ((data ?? []) as { booked_on: string }[])[0]?.booked_on ?? null
}

// ─── Paid in cash ───────────────────────────────────────────────────────────────

function cashOf(r: CashRow, now: number): CashState | null {
  const state = cashStateOf(r, now), b = bookingOf(r)
  if (state === 'left') return null
  if (state !== 'booked' || !b) return { state: state === 'running' ? state : 'unclear', ...(r.bookamat_pending ? { look_in: Math.max(0, Math.ceil((Date.parse(r.bookamat_pending.at) + UNCONFIRMED_MS - now) / 1000)) } : {}) }
  return { state, booking: { id: b.booking_id, date: b.booked_on ?? r.paid_on, amount: Math.abs(Number(b.amount)), title: cashTitle(r) }, ...(b.pdf_attached_at ? {} : { photo: false }) }
}

// Each receipt once: its photo in the inbox with what became of its booking, or, once that has left, the
// row itself. Also for a photo a phone sent up again, as its first try had no answer: under the same path, with
// nothing beside it
function withCashRows(photos: readonly InboxPhoto[], rows: readonly CashRow[], now: number): InboxPhoto[] {
  const states = new Map(rows.map(r => [r.sha256, cashOf(r, now)]))
  const held = new Set(rows.flatMap(r => (states.get(r.sha256) ? [r.path] : [])))
  const known = photos.filter(p => p.sha256 || !held.has(p.path))
  const there = new Set(known.flatMap(p => p.sha256 ?? []))
  return [
    ...known.map(p => { const cash = p.sha256 && states.get(p.sha256); return cash ? { ...p, cash } : p }),
    ...rows.filter(r => !there.has(r.sha256)).map((r): InboxPhoto => ({
      path: r.path, name: r.read?.name ?? inboxName(r.path), added: r.created_at, sha256: r.sha256, read: r.read?.read ?? null, photo: r.read?.photo ?? null,
      unread: (r.read?.unread ?? null) as InboxPhoto['unread'], data: r.data, chips: [], cash: states.get(r.sha256) ?? { state: 'unclear' },
    })),
  ]
}

/** What GET /api/receipts answers. */
export async function inboxForPage(
  supabase: SupabaseClient, deps: InboxDeps, o: { switchFrom: string | null; reader: boolean; creds?: BookamatCredentials; now?: () => number },
): Promise<{ items: InboxPhoto[]; newest_booked_on: string | null; switch_from: string | null; reader: boolean }> {
  const now = (o.now ?? Date.now)()
  // A row a request left behind gives its photo back before the inbox is listed
  let rows = await cashListed(supabase, now)
  if (o.creds && await sweepCash(supabase, o.creds, rows, deps, now)) rows = await cashListed(supabase, now)
  const [photos, newest] = await Promise.all([listInboxPhotos(supabase, deps), newestBookedOn(supabase)])
  // Booked longer ago than is listed, and clearing its photo away had failed: never „noch nicht gebucht“.
  // Not cleared away here: „Buchung vergessen“ may just have put it back
  const known = new Set(rows.map(r => r.sha256))
  rows = [...rows, ...await cashOfAll(supabase, 'sha256', photos.flatMap(p => (p.sha256 && entryOf(p)?.cash && !known.has(p.sha256) ? [p.sha256] : [])))]
  return { items: withCashRows(photos, rows, now).map(forPage), newest_booked_on: newest, switch_from: o.switchFrom, reader: o.reader }
}

/** One receipt as inboxForPage lists it; null: not there. */
export async function itemForPage(supabase: SupabaseClient, path: string, deps: Pick<InboxDeps, 'inbox'>, now: number): Promise<InboxPhoto | null> {
  const [row, file] = await Promise.all([cashWith(supabase, 'path', path), deps.inbox.stat(path)])
  const photo = file && await photoAt({ path, added: file.added }, deps)
  const rows = row ? [row] : photo?.sha256 ? await cashOfAll(supabase, 'sha256', [photo.sha256]) : []
  const [item] = withCashRows(photo ? [{ ...photo, chips: photo.load_failed ? [] : chipsOf(photo, await chipSource(supabase)) }] : [], rows, now)
  return item ? forPage(item) : null
}

/**
 * One photo read, for the page: once — only a read that failed is tried again —, and never one a line
 * has already. The read is kept beside it under the name it is known by. 404 'receipt_gone': no longer
 * in the inbox; 503 'reader_missing', 'receipt_load_failed'.
 */
export async function readInboxPhoto(supabase: SupabaseClient, path: string, deps: InboxDeps, opts: { now?: () => number } = {}): Promise<InboxPhoto> {
  const gone = () => new ReceiptError('receipt_gone', ENTRY_TEXT.gone, 404)
  const [, readPath] = withSidecars(path)
  const file = await deps.inbox.stat(path)
  if (!file) throw gone()
  const now = opts.now ?? Date.now
  const answer = async (sha256: string): Promise<InboxPhoto> => {
    const [p, chips, holder] = await Promise.all([photoAt({ path, added: file.added }, deps), chipSource(supabase), claimHolder(supabase, shaKey(sha256))])
    return forPage({ ...p, sha256, chips: p.load_failed ? [] : chipsOf(p, chips), ...(holder?.bank_line_id ? { line: { id: holder.bank_line_id, label: holder.label || ELSEWHERE } } : {}) })
  }
  const kept = sidecarOf(await deps.inbox.loadText(readPath, { strict: true }))
  if (kept && (kept.read || kept.unread) && kept.unread !== 'failed' && !photoNotTried({ unread: kept.unread ?? null, photo: kept.photo })) return answer(kept.sha256)
  const bytes = await deps.load(path)
  if (!bytes) throw gone()
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (await claimHolder(supabase, shaKey(sha256))) return answer(sha256)
  const hand = await readHandFile(bytes, deps)
  const json: Sidecar = { v: 1, ...hand, name: inboxName(path), at: new Date(now()).toISOString() }
  const saved = await deps.inbox.saveJson(readPath, json).then(() => true, (err: unknown) => {
    console.error('[receipts] read not kept:', err instanceof Error ? err.message : String(err))
    return false
  })
  // Attached or discarded while it was read: its read would stay alone
  if (!await deps.inbox.stat(path)) {
    await deps.inbox.remove([readPath])
    throw gone()
  }
  const item = await answer(sha256)
  // Not kept: said all the same, and read again on the next visit
  return saved ? item : forPage({ ...item, read: hand.read, photo: hand.photo ?? null, unread: hand.unread })
}

// ─── The match ──────────────────────────────────────────────────────────────────

const NEAR = 5
const dayNo = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000

// One file under two names (an attach whose files stayed, then „Beleg entfernen“): a line it was
// removed from is none of either's
function withSharedRemovals(photos: readonly InboxPhoto[]): InboxPhoto[] {
  const removed = new Map<string, Set<string>>()
  for (const p of photos) if (p.sha256) removed.set(p.sha256, new Set([...removed.get(p.sha256) ?? [], ...p.data?.not_lines ?? []]))
  return photos.map(p => {
    const lines = p.sha256 ? [...removed.get(p.sha256)!] : []
    return lines.length > (p.data?.not_lines.length ?? 0) ? { ...p, data: { ...p.data, v: 1, sha256: p.sha256!, not_lines: lines } } : p
  })
}

/**
 * The photos and the debits from the switch-over date on (photo-match.ts matchPhotos): which belong
 * together, and what to offer for every other photo. For one without any line that should have its
 * debit by now, or that Mado couldn't read: the free debits nearest its day (`near`) — also where the
 * bill says cash, since some print that whatever was used, and beside a debit that can't take it but may
 * be another shop's. Nothing is written.
 */
export async function matchInbox(supabase: SupabaseClient, deps: Pick<InboxDeps, 'inbox'>, expensesFrom: string, opts: { now?: () => number } = {}): Promise<MatchAnswer> {
  const [listed, rows, newest] = await Promise.all([
    inboxPhotos(supabase, deps), dropCandidates(supabase, expensesFrom, (opts.now ?? Date.now)()), newestBookedOn(supabase),
  ])
  const photos = withSharedRemovals(listed)
  const debits = cardDebits(rows)
  const { pairs, open } = matchPhotos(photos, debits)
  const taken = new Set(pairs.map(p => p.lineId))
  const free = debits.filter(d => d.state === 'free' && !taken.has(d.id)).map(d => ({ id: d.id, day: dayNo(cardDay(d.tx) ?? d.tx.date) }))

  const near: MatchAnswer['near'] = {}
  for (const o of open) {
    const p = photos.find(x => x.path === o.path)
    if (!p || p.load_failed) continue
    const beside = maybeAnothers(p, o, debits.filter(d => o.lineIds.includes(d.id)))
    if (!beside && ((o.why !== 'none' && o.why !== 'cash') || o.lineIds.length)) continue
    const entered = entryOf(p)?.date ?? p.read?.date ?? null
    const date = realIso(entered) ? entered : null
    const about = date ?? (p.photo || !p.added || Number.isNaN(Date.parse(p.added)) ? null : viennaDate(new Date(p.added)))
    if (!about || (!beside && p.photo && !noDebitYet(date, newest))) continue
    near[o.path] = [...free].sort((a, b) => Math.abs(a.day - dayNo(about)) - Math.abs(b.day - dayNo(about)) || (a.id < b.id ? -1 : 1)).slice(0, NEAR).map(d => d.id)
  }

  const named = new Set([...pairs.map(p => p.lineId), ...open.flatMap(o => o.lineIds), ...Object.values(near).flat()])
  // The label begins with the bank's day: two lunches at one price can share it, never the card's day and time
  const labelOf = (c: (typeof rows)[number]['c']) => { const at = cardMoment(c.tx); return at ? `${c.label} · Karte ${at}` : c.label }
  const lines = Object.fromEntries(rows.filter(r => named.has(r.c.id)).map(r => [r.c.id, { label: labelOf(r.c), amount: r.c.tx.amount, booked_on: String(r.line.booked_on) }]))
  return { pairs, open, lines, near }
}

/**
 * The lines a photo that waits here may belong to, for Claude's batches (batch.ts): „Kontoauszug“ attaches
 * it or holds its line as it opens, and a batch is prepared without that page. One not read yet names none.
 */
export async function linesWithPhoto(supabase: SupabaseClient, settings: OwnerSettings & { expenses_from?: string | null }): Promise<Set<string>> {
  const inbox = bucketInbox(supabase)
  if (!settings.expenses_from || !(await inbox.list()).some(f => isCardPhoto(f.path))) return new Set()
  setExpenseOwner(expenseOwnerOf(settings))
  return photoLines(await matchInbox(supabase, { inbox }, settings.expenses_from))
}
