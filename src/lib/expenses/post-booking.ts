// Posting a booking in Bookamat once and recording it in Mado, whatever is booked: the guards Mado's
// own sync has (lib/bookamat.ts). A claim per row; an earlier attempt settled first; a journal
// written before the post; nothing posted in a run's last seconds; a lost answer looked up in
// Bookamat (by title, date and amount) and only taken as never arrived two minutes on; the booking
// recorded once (bookamat_bookings). A booking that needs its Beleg is posted only once that Beleg is
// loaded and with time left to attach it; any other Beleg is attached after the post, as time allows.
//
// What is booked is described by data (BookableRow), so there is one set of queries. The module that
// books it (book.ts: statement lines; cash-book.ts: receipts paid in cash) puts the steps together:
// underClaim, settleAttempt, its own checks, postBooking. Whether it may be booked, and as what, is that
// module's to check.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankBookingKind, BankLine, BankLinePending } from '@/types'
import { BookamatError, bookamatFetch, conflictBookingId, validId, type BookamatCredentials } from '@/lib/bookamat'
import { bookamatWritesAllowed } from '@/lib/deployment'
import { toBookingLite, type BookingLike, type BookingLite } from './duplicates'
import { deDate } from './booking-dates'
import { adaptBookingPayload, safeAttachmentName } from './adapt-payload'
import { attachmentName } from './attachment'
import { normalizeCountry } from './vat-origin'
import type { BookingPayload } from './types'

export const CLAIM_TTL_MS = 3 * 60_000
// A post whose answer was lost is only taken as never arrived when Bookamat still has no such
// booking this long after it was sent (as Mado's own sync, src/lib/bookamat.ts)
export const UNCONFIRMED_MS = 2 * 60_000
// Below this much time left in a run nothing is posted any more, and no Beleg attached; that nothing
// is claimed either is the caller's check (book.ts bookLine). A booking that needs its Beleg
// (`beleg`) is posted only with time left for both: MIN_POST_MS + MIN_ATTACH_MS.
export const MIN_POST_MS = 8_000
export const MIN_ATTACH_MS = 10_000
// As Bookmatic: the first post and up to four corrections
const MAX_POSTS = 5

// What is said the same way whatever is booked. A text that names the row, or says what to do at
// it, comes with the row (RowText).
export const POST_TEXT = {
  preview: 'Diese Version bucht nicht in Bookamat — nur die Produktion bucht',
  unconfirmed: 'Bookamat hat die Buchung noch nicht bestätigt — in zwei Minuten erneut buchen: Mado sieht dann zuerst in Bookamat nach',
  // The storage failed to give it, twice (lib/expenses/receipt-load.ts): the copy is not proven
  // gone, nothing was sent and the row is free
  receiptLoadFailed: (detail: string) => `Der Beleg lässt sich nicht anhängen (Speicher nicht erreichbar: ${detail}) — nichts gebucht: später erneut buchen`,
  // A Beleg attached after the post that did not load
  receiptNotFound: 'Beleg nicht gefunden — nicht angehängt',
  // A 0-byte copy (empty on both tries) — never posted as an attachment
  receiptEmpty: 'Der Beleg ist eine leere Datei — nicht angehängt',
}

export type RowText = {
  // Another attempt has the claim, or the row is no longer open
  inProgress: string
  // The booking is recorded on something else
  recordedElsewhere: (bookingId: string) => string
  // Booked, but recorded nowhere yet (`why`: the database's words)
  notRecorded: (bookingId: string, why: string) => string
  // Booked and recorded, but the row not marked
  notMarked: (bookingId: string, why: string) => string
  // A refusal Bookamat names the cause of, not corrected and posted again (`heal: false`)
  notHealed: (said: string, corrections: readonly string[]) => string
  // The Beleg the booking needs cannot be attached: nothing is posted
  receiptUnavailable: (why: string) => string
  // A booking found from an earlier attempt (its answer was lost): its Beleg was not attached then
  receiptNotAttached: string
  // Booked, but the Beleg attached after the post did not load: no time left, or the storage failed
  receiptAttachNoTime: string
  receiptNotLoaded: (detail: string) => string
  // There is no booking to attach it to, or to forget
  nothingToAttach: string
  nothingToForget: string
  // An attempt not discarded: Bookamat accepted it, or has a booking that fits it
  accepted: (bookingId: string) => string
  inBookamat: (bookingId: string) => string
}

export type LoadedReceipt = { bytes: Uint8Array; name: string | null }
// Why a stored Beleg did not load (lib/expenses/receipt-load.ts): 'missing' — not there on both
// tries (or there is none); 'failed' — the storage failed, `detail` its words; 'no_time' — the load
// could not be done (again) before `deadline`
export type ReceiptLoadFailure = { ok: false; reason: 'missing' | 'failed' | 'no_time'; detail: string }
export type LoadReceipt = (
  row: Pick<BankLine, 'id' | 'receipt_path' | 'receipt_name'>, opts?: { deadline?: number },
) => Promise<({ ok: true } & LoadedReceipt) | ReceiptLoadFailure>

// A row that can be booked: its table, its column in bookamat_bookings, its id, what Mado says about
// it, and its Beleg as the loader takes it. The table keeps the claim, the journal and the status
// as bookamat_claim, bookamat_pending and status.
export type BookableRow = {
  table: 'bank_lines' | 'cash_receipts'
  column: 'bank_line_id' | 'cash_receipt_id'
  id: string
  text: RowText
  receipt: Parameters<LoadReceipt>[0]
}
// …without it where no Beleg is read
type RowRef = Omit<BookableRow, 'receipt'>

// A row claimed by this run. `at`: the claim's own value, so no journal is written and no claim
// released once another run took the row over (a booking that was made is marked all the same:
// markBooked). `pending`: the attempt that was open when claimed.
type Claimed = { supabase: SupabaseClient; row: RowRef; at: string; pending: BankLinePending | null }
// `deadline`: the end of the time the run has for Bookamat. `free`: settleAttempt found nothing open
// (any more), so one booking may be posted.
export type Claim = Claimed & { creds: BookamatCredentials; row: BookableRow; deadline?: number; free: boolean }

// `date`: null when the booking was recorded without its day. `recovered`: an earlier attempt's.
export type Booked = {
  status: 'booked'; bookingId: string; year: number; date: string | null; title: string; corrections: string[]; receiptError: string | null; recovered?: true
}
// `reason`: the words behind `error` — why the Beleg cannot be attached, or Bookamat's own for a
// refusal not posted again, with the `corrections` Mado would have made
export type NotBooked = { status: 'error'; error: string; code: string; reason?: string; corrections?: string[] }

// Only production writes (lib/deployment.ts): before anything is claimed, journaled or posted
export function refuseOutsideProduction(): void {
  if (!bookamatWritesAllowed()) throw new BookamatError('preview', POST_TEXT.preview, 403)
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500)

const booked = (bookingId: string, of: Pick<Booked, 'year' | 'date' | 'title'>, extra: Partial<Booked>): Booked =>
  ({ status: 'booked', bookingId, year: of.year, date: of.date, title: of.title, corrections: [], receiptError: null, ...extra })

// ─── The claim and the journal ────────────────────────────────────────────────

export type ClaimQuery = ReturnType<typeof claimQuery>
function claimQuery(supabase: SupabaseClient, { table, id }: RowRef, at: string, open: boolean) {
  const cutoff = new Date(Date.now() - CLAIM_TTL_MS).toISOString()
  const query = supabase.from(table).update({ bookamat_claim: at }).eq('id', id)
  return (open ? query.eq('status', 'open') : query).or(`bookamat_claim.is.null,bookamat_claim.lt."${cutoff}"`)
}

// The row's claim, or null when it is not to be had. `open`: only of an open row.
async function claimRow(
  supabase: SupabaseClient, row: RowRef, open: boolean, where: (query: ClaimQuery) => ClaimQuery = query => query,
): Promise<Claimed | null> {
  refuseOutsideProduction()
  const at = new Date().toISOString()
  const { data: claimed, error: claimErr } = await where(claimQuery(supabase, row, at, open)).select('bookamat_pending')
  if (claimErr) throw new BookamatError('database', claimErr.message)
  if (!claimed?.length) return null
  return { supabase, row, at, pending: (claimed[0] as { bookamat_pending: BankLinePending | null }).bookamat_pending }
}

const release = ({ supabase, row, at }: Claimed) =>
  supabase.from(row.table).update({ bookamat_claim: null }).eq('id', row.id).eq('bookamat_claim', at)

const writeJournal = ({ supabase, row, at }: Claimed, pending: BankLinePending | null) =>
  supabase.from(row.table).update({ bookamat_pending: pending }).eq('id', row.id).eq('bookamat_claim', at).select('id')

// Whether the journal is written: not without the claim
async function saveJournal(claim: Claim, pending: BankLinePending | null): Promise<boolean> {
  const { data: kept, error: saveErr } = await writeJournal(claim, pending)
  return !saveErr && !!kept?.length
}

/**
 * `run` with the open row claimed: one attempt at a time, and the claim is released whatever
 * happens. `where`: the caller's own conditions, that the row is still as it was loaded. 'busy':
 * not claimed and nothing done — another attempt runs, the row is not open, or `where` does not
 * hold; the caller says which.
 */
export async function underClaim<T>(
  supabase: SupabaseClient, creds: BookamatCredentials, row: BookableRow,
  opts: { deadline?: number; where?: (query: ClaimQuery) => ClaimQuery },
  run: (claim: Claim) => Promise<T>,
): Promise<T | 'busy'> {
  const claimed = await claimRow(supabase, row, true, opts.where)
  if (!claimed) return 'busy'
  try {
    return await run({ ...claimed, row, creds, deadline: opts.deadline, free: false })
  } finally {
    await release(claimed)
  }
}

async function markBooked({ supabase, row }: Claim, bookingId: string): Promise<void> {
  const { error: updErr } = await supabase.from(row.table).update({ status: 'booked', bookamat_pending: null, bookamat_claim: null }).eq('id', row.id)
  if (updErr) throw new BookamatError('db_write', row.text.notMarked(bookingId, updErr.message))
}

async function record(claim: Claim, pending: BankLinePending, bookingId: string): Promise<void> {
  const { supabase, row } = claim
  const { error: insertErr } = await supabase.from('bookamat_bookings').insert({
    [row.column]: row.id, year: pending.year, booking_id: bookingId, amount: pending.amount, kind: pending.kind, booked_on: pending.date,
  })
  if (insertErr && insertErr.code !== '23505') throw new BookamatError('db_write', row.text.notRecorded(bookingId, insertErr.message))
  if (insertErr) {
    // Recorded already: on this row it is done, on anything else it is not this row's booking
    const { data: same, error: sameErr } = await supabase.from('bookamat_bookings').select(row.column).eq('year', pending.year).eq('booking_id', bookingId)
    if (sameErr) throw new BookamatError('db_write', row.text.notRecorded(bookingId, sameErr.message))
    if (!((same ?? []) as Record<string, string | null>[]).some(r => r[row.column] === row.id)) {
      // …and the attempt is not held to it: booked again, another is looked for, or it is discarded
      await saveJournal(claim, { ...pending, booking_id: null, before: [...(pending.before ?? []), Number(bookingId)] })
      throw new BookamatError('db_write', row.text.recordedElsewhere(bookingId))
    }
  }
  await markBooked(claim, bookingId)
}

// ─── An earlier attempt ───────────────────────────────────────────────────────

type ListAnswer = { results?: unknown; next?: unknown } | unknown[] | null

// A booking an earlier attempt may have created although its answer never arrived: the year's live
// booking with exactly the journal's title and date, its amount and its direction, that Mado has
// recorded nowhere and that was not there before the post (`before`: it is another payment's). Two
// such bookings: only the owner can tell.
export async function findLostBooking(
  supabase: SupabaseClient, creds: BookamatCredentials, entry: Pick<BankLinePending, 'year' | 'title' | 'date' | 'amount' | 'kind' | 'before'>, deadline?: number,
): Promise<string | null> {
  const q = (v: string) => encodeURIComponent(v).replace(/\./g, '%2E')
  const data = await bookamatFetch<ListAnswer>(creds, entry.year, `bookings/?title=${q(entry.title)}&date=${q(entry.date)}&format=json`, { deadline })
  const page = data && typeof data === 'object' && !Array.isArray(data) ? data : null
  const list = Array.isArray(data) ? data : Array.isArray(page?.results) ? page.results : null
  const unknown = () => new BookamatError('unknown_outcome', `In Bookamat ${entry.year} ist nicht eindeutig zu finden, ob „${entry.title}“ am ${deDate(entry.date)} gebucht wurde — dort nachsehen; danach den Versuch verwerfen (in Bookamat geprüft)`, 0, { year: entry.year, title: entry.title })
  if (!entry.title || !list || page?.next) throw unknown()
  const items = list as (BookingLike & { status?: unknown })[]
  if (items.some(i => !i || i.title !== entry.title || i.date !== entry.date)) throw unknown()
  const fits = items.filter(i => String(i.status ?? '1') !== '3' && Array.isArray(i.amounts)).filter(i => {
    const lite = toBookingLite({ ...i, id: Number(i.id) })
    return Math.abs(lite.total - Math.abs(entry.amount)) <= 0.005 && lite.income === (entry.kind === 'bank_income')
  }).map(i => validId(i.id)).filter((id): id is string => !!id && !entry.before?.includes(Number(id)))
  if (!fits.length) return null
  const { data: taken, error: takenErr } = await supabase.from('bookamat_bookings').select('booking_id').eq('year', entry.year).in('booking_id', fits)
  if (takenErr) throw new BookamatError('database', takenErr.message)
  const recorded = new Set(((taken ?? []) as { booking_id: string }[]).map(r => String(r.booking_id)))
  const free = fits.filter(id => !recorded.has(id))
  if (free.length > 1) throw unknown()
  return free[0] ?? null
}

/**
 * An earlier attempt settled first; nothing is posted. Its booking, now recorded on the row; or that
 * its outcome is still open; or null, when none is open any more (`claim.pending`: the one that never
 * arrived, if there was one). Throws 'unknown_outcome' where only the owner can tell.
 */
export async function settleAttempt(claim: Claim): Promise<Booked | NotBooked | null> {
  const { supabase, creds, row, pending } = claim
  const { text, receipt } = row
  // Booked already: a booking recorded on this row that was not marked
  const { data: ledger, error: ledgerErr } = await supabase.from('bookamat_bookings').select('year, booking_id, booked_on, amount, pdf_attached_at').eq(row.column, row.id)
  if (ledgerErr) throw new BookamatError('database', ledgerErr.message)
  const mine = (ledger ?? [])[0] as { year: number; booking_id: string; booked_on: string | null; amount: number; pdf_attached_at?: string | null } | undefined
  if (mine) {
    await markBooked(claim, String(mine.booking_id))
    return booked(String(mine.booking_id), { year: mine.year, date: mine.booked_on, title: '' }, {
      recovered: true, receiptError: receipt.receipt_path && !mine.pdf_attached_at ? text.receiptNotAttached : null,
    })
  }

  // An attempt whose outcome is open: recorded if Bookamat has it; taken as never arrived only two
  // minutes after it was sent
  if (pending) {
    const found = pending.booking_id ?? await findLostBooking(supabase, creds, pending, claim.deadline)
    if (found) {
      await record(claim, pending, found)
      // The attempt that posted it never got to the attach
      return booked(found, pending, { recovered: true, receiptError: receipt.receipt_path ? text.receiptNotAttached : null })
    }
    if (Date.now() - Date.parse(pending.at) < UNCONFIRMED_MS) return { status: 'error', error: POST_TEXT.unconfirmed, code: 'unconfirmed' }
    if (!await saveJournal(claim, null)) throw new BookamatError('in_progress', text.inProgress, 409)
  }
  claim.free = true
  return null
}

/**
 * A booking the owner says is this row's, made in Bookamat by hand: recorded as an attempt that had
 * posted it would be. Nothing is posted; its Beleg is attachLater's.
 */
export async function adoptBooking(claim: Claim, of: Omit<BankLinePending, 'at' | 'before'> & { booking_id: string }): Promise<void> {
  if (!claim.free) throw new Error('settleAttempt comes before adoptBooking')
  claim.free = false
  const journal: BankLinePending = { ...of, at: new Date().toISOString() }
  if (!await saveJournal(claim, journal)) throw new BookamatError('in_progress', claim.row.text.inProgress, 409)
  await record(claim, journal, of.booking_id)
}

// ─── The post ─────────────────────────────────────────────────────────────────

// A Bookamat 400's body as adaptBookingPayload reads it
const refusalText = (err: BookamatError) =>
  err.body && typeof err.body === 'object' ? JSON.stringify(err.body) : String(err.body ?? err.message)

// What the caller's checks prepared. `receipt`: the row has a Beleg the booking attaches; `beleg`:
// the booking needs it, so it is loaded before the post and the post waits for time to attach it.
export type PreparedBooking = { payload: BookingPayload; year: number; kind: BankBookingKind; receipt: boolean; beleg: boolean }

/**
 * The booking posted, recorded on the row, and its Beleg attached (`receiptError`: why not); or why
 * nothing is booked. 'no_time': too little time left in this run, for the Beleg too where the
 * booking needs it. Throws what Bookamat refuses, 'in_progress' when the journal is not kept
 * (nothing was sent), and 'unconfirmed' or 'db_write' where Bookamat has or may have the booking and
 * the row is not marked: the next attempt settles it.
 *
 * `aside`: the bookings the owner said are not this payment; `seen`: what Bookamat had before the
 * post. None of them is taken for the booking made here. `heal`: a booking Bookamat refuses for a
 * cause it names is corrected and posted again; false: not posted again, the result says Bookamat's
 * reason and the correction Mado would have made.
 */
export async function postBooking(
  claim: Claim, prep: PreparedBooking,
  opts: { aside: readonly number[]; seen: readonly Pick<BookingLite, 'id' | 'title' | 'date'>[]; loadReceipt?: LoadReceipt; heal: boolean },
): Promise<Booked | NotBooked | 'no_time'> {
  // Never over an attempt that was not looked up: Bookamat may have its booking
  if (!claim.free) throw new Error('settleAttempt comes before postBooking')
  claim.free = false
  const { supabase, creds, row, deadline } = claim
  const { text } = row

  // A Beleg the booking needs is loaded before anything is posted, with time left for the post
  // and the attach — else nothing is posted: a booking that needs its Beleg never goes to
  // Bookamat without it
  const minPost = prep.beleg ? MIN_POST_MS + MIN_ATTACH_MS : MIN_POST_MS
  let file: LoadedReceipt | null = null
  if (prep.beleg) {
    if (deadline && deadline - Date.now() < minPost) return 'no_time'
    // Loaded by the time the post and the attach must start — a retry never takes theirs
    const loaded = await loadAttachable(row.receipt, opts.loadReceipt, deadline ? deadline - minPost : undefined)
    if ('code' in loaded) {
      if (loaded.code === 'receipt_no_time') return 'no_time'
      const error = loaded.code === 'receipt_load_failed' ? POST_TEXT.receiptLoadFailed(loaded.reason) : text.receiptUnavailable(loaded.reason)
      return { status: 'error', error, code: loaded.code, reason: loaded.reason }
    }
    file = loaded.file
  }

  // The post: journaled first; Bookamat refusing it for a cause it names is corrected
  let payload: BookingPayload = { ...prep.payload, title: prep.payload.title.trim() }
  const corrections: string[] = []
  const country = normalizeCountry(payload.country)
  // Only a real alias (UK → GB), not upper-casing, is worth a line (as Bookmatic)
  if (country !== (payload.country || '').trim().toUpperCase()) corrections.push(`Land „${payload.country}“ → „${country}“`)
  payload = { ...payload, country }
  // The journal keeps what is posted (a split may be a cent or two off the bank's amount):
  // a lost answer is looked up by that
  const total = Math.round(payload.amounts.reduce((s, a) => s + (Number(a.amount) || 0), 0) * 100) / 100
  // …and not taken for a booking that was there before: one the owner set aside, or an equal payment's
  const before = [...new Set([
    ...opts.aside,
    ...opts.seen.filter(b => b.title === payload.title && b.date === payload.date).map(b => b.id),
  ])]
  const journal: BankLinePending = {
    year: prep.year, kind: prep.kind, booking_id: null, amount: prep.kind === 'expense' ? -total : total, date: payload.date, title: payload.title, at: new Date().toISOString(), before,
  }
  if (deadline && deadline - Date.now() < minPost) return 'no_time'
  if (!await saveJournal(claim, journal)) throw new BookamatError('in_progress', `${text.inProgress} — nichts gesendet`, 409)

  // A post whose Beleg must follow may not use the time the attach needs
  const postDeadline = deadline && prep.beleg ? deadline - MIN_ATTACH_MS : deadline
  let bookingId: string | null = null
  for (let attempt = 1; !bookingId; attempt++) {
    if (deadline && deadline - Date.now() < minPost) {
      // Nothing of this attempt was sent (a refused post books nothing)
      await saveJournal(claim, null)
      return 'no_time'
    }
    try {
      const answer = await bookamatFetch<{ id?: unknown }>(creds, prep.year, 'bookings/', { method: 'POST', body: payload, deadline: postDeadline })
      bookingId = validId(answer?.id)
      if (!bookingId) throw new BookamatError('unconfirmed', 'Bookamat hat die Buchung angenommen, aber keine Nummer genannt', 0)
    } catch (err) {
      if (err instanceof BookamatError && err.status === 409) {
        // One that was there before the post is another payment's: whether this one was made is open
        const named = conflictBookingId(err.body)
        const there = [...before, ...opts.seen.map(b => b.id)]
        if (named && !there.includes(Number(named))) { bookingId = named; break }
      }
      // No answer, Bookamat failing, or an answer without the booking: it may exist. The
      // journal stays; the next attempt looks it up first.
      if (err instanceof BookamatError && (err.code === 'timeout' || err.code === 'network' || err.code === 'unconfirmed' || err.status === 409 || err.status >= 500)) {
        // Bookamat's own words go with it: a failure that lasts is seen as what it is
        const said = err.status ? ` (Bookamat ${err.status}: ${err.message.slice(0, 200)})` : ''
        throw new BookamatError('unconfirmed', `${POST_TEXT.unconfirmed}${said}`, 0)
      }
      // Refused (a 4xx books nothing): healed where Bookamat names the cause, every correction
      // said; else the journal goes and the refusal is the answer
      const healed = err instanceof BookamatError && err.status === 400 && attempt < MAX_POSTS ? adaptBookingPayload(payload, refusalText(err)) : null
      if (!healed) {
        await saveJournal(claim, null)
        throw err
      }
      if (!opts.heal) {
        // What the owner approved is what is booked, or nothing — the refusal books nothing, the
        // journal goes, and the correction is only said
        await saveJournal(claim, null)
        const said = (err as BookamatError).message
        return { status: 'error', error: text.notHealed(said, healed.notes), code: 'refused', reason: said, corrections: healed.notes }
      }
      corrections.push(...healed.notes)
      payload = healed.payload
    }
  }
  journal.booking_id = bookingId
  await saveJournal(claim, journal)
  await record(claim, journal, bookingId)

  let receiptError: string | null = null
  if (file) {
    // The Beleg loaded before the post, in the time kept for it
    receiptError = await attachFile(supabase, creds, row, prep.year, bookingId, payload, file, deadline)
  } else if (prep.receipt && opts.loadReceipt) {
    receiptError = deadline && deadline - Date.now() < MIN_ATTACH_MS
      ? text.receiptAttachNoTime
      : (await attachTo(supabase, creds, row, prep.year, bookingId, payload, opts.loadReceipt, deadline))?.error ?? null
  }
  return booked(bookingId, journal, { corrections, receiptError })
}

// ─── The Beleg ────────────────────────────────────────────────────────────────

// A Beleg loaded before its booking is posted, as bookamat keeps it (PDF, JPG, PNG, GIF): the file,
// or why it cannot be attached — 'receipt_unavailable' (not there, empty, or a file bookamat does
// not keep: attach it again), 'receipt_load_failed' (the storage failed: book again later),
// 'receipt_no_time' (not loaded by `deadline`)
type Unattachable = { code: 'receipt_unavailable' | 'receipt_load_failed' | 'receipt_no_time'; reason: string }
async function loadAttachable(
  receipt: BookableRow['receipt'], loadReceipt?: LoadReceipt, deadline?: number,
): Promise<{ file: LoadedReceipt } | Unattachable> {
  if (!loadReceipt) return { code: 'receipt_unavailable', reason: 'nicht ladbar' }
  try {
    const got = await loadReceipt(receipt, { deadline })
    if (!got.ok) {
      return got.reason === 'missing' ? { code: 'receipt_unavailable', reason: 'nicht gefunden' }
        : got.reason === 'no_time' ? { code: 'receipt_no_time', reason: got.detail }
        : { code: 'receipt_load_failed', reason: got.detail }
    }
    // A 0-byte copy (empty on both tries) is broken — booking later cannot help
    if (!got.bytes?.length) return { code: 'receipt_unavailable', reason: 'leere Datei' }
    const named = attachmentName(got.bytes, 'Beleg', got.name)
    if (named.error !== undefined) return { code: 'receipt_unavailable', reason: named.error }
    return { file: { bytes: got.bytes, name: got.name } }
  } catch (err) {
    // A loader that throws failed; the copy is not proven gone
    return { code: 'receipt_load_failed', reason: errorText(err).slice(0, 200) }
  }
}

// The Beleg, after the booking exists: a failure never fails the booking, it is said — with its
// kind for attachLater's answer. The attachment's post keeps MIN_POST_MS after the load.
type NotAttached = { error: string; code: 'receipt_gone' | 'receipt_load_failed' | 'timeout' | 'bookamat' }
async function attachTo(
  supabase: SupabaseClient, creds: BookamatCredentials, row: BookableRow,
  year: number, bookingId: string, payload: Pick<BookingPayload, 'title' | 'date'>, loadReceipt: LoadReceipt, deadline?: number,
): Promise<NotAttached | null> {
  let got: Awaited<ReturnType<LoadReceipt>>
  try {
    got = await loadReceipt(row.receipt, { deadline: deadline ? deadline - MIN_POST_MS : undefined })
  } catch (err) {
    return { error: `Beleg nicht angehängt (${errorText(err)})`.slice(0, 300), code: 'receipt_load_failed' }
  }
  if (!got.ok) {
    return got.reason === 'missing' ? { error: POST_TEXT.receiptNotFound, code: 'receipt_gone' }
      : got.reason === 'no_time' ? { error: row.text.receiptAttachNoTime, code: 'timeout' }
      : { error: row.text.receiptNotLoaded(got.detail).slice(0, 300), code: 'receipt_load_failed' }
  }
  // A 0-byte copy is never posted (a „.pdf“ name alone would pass attachmentName)
  if (!got.bytes?.length) return { error: POST_TEXT.receiptEmpty, code: 'receipt_gone' }
  const failed = await attachFile(supabase, creds, row, year, bookingId, payload, { bytes: got.bytes, name: got.name }, deadline)
  return failed === null ? null : { error: failed, code: 'bookamat' }
}

// A loaded Beleg attached to the booking, its attachment recorded; a failure is said, never thrown
async function attachFile(
  supabase: SupabaseClient, creds: BookamatCredentials, row: BookableRow,
  year: number, bookingId: string, payload: Pick<BookingPayload, 'title' | 'date'>, file: LoadedReceipt, deadline?: number,
): Promise<string | null> {
  try {
    const named = attachmentName(file.bytes, `${payload.title}_${payload.date}`.replace(/\s+/g, '_'), file.name)
    if (named.error !== undefined) return named.error
    await bookamatFetch(creds, year, 'bookings/attachments/', {
      method: 'POST', body: { booking: Number(bookingId), name: safeAttachmentName(named.name ?? ''), file: Buffer.from(file.bytes).toString('base64') },
      timeoutMs: 30_000, deadline,
    })
    const { error: markErr } = await supabase.from('bookamat_bookings').update({ pdf_attached_at: new Date().toISOString() }).eq(row.column, row.id).eq('booking_id', bookingId)
    if (markErr) console.error('[expenses] pdf_attached_at not recorded:', markErr.message)
    return null
  } catch (err) {
    return `Beleg nicht angehängt (${errorText(err)})`.slice(0, 300)
  }
}

// A booked row's Beleg that was not attached when it was booked. `deadline`: the load and its retry
// keep MIN_POST_MS for the attachment's post.
export async function attachLater(
  supabase: SupabaseClient, creds: BookamatCredentials, row: BookableRow, loadReceipt: LoadReceipt, opts: { deadline?: number } = {},
): Promise<{ attached: true }> {
  refuseOutsideProduction()
  const { data: rows, error: rowErr } = await supabase.from('bookamat_bookings').select('year, booking_id, booked_on, pdf_attached_at').eq(row.column, row.id)
  if (rowErr) throw new BookamatError('database', rowErr.message)
  const mine = (rows ?? [])[0] as { year: number; booking_id: string; booked_on: string | null; pdf_attached_at: string | null } | undefined
  if (!mine) throw new BookamatError('not_found', row.text.nothingToAttach, 404)
  if (mine.pdf_attached_at) return { attached: true }
  const failed = await attachTo(supabase, creds, row, mine.year, String(mine.booking_id), { title: 'Beleg', date: mine.booked_on ?? '' }, loadReceipt, opts.deadline)
  // The Beleg not loaded is said as such, with the storage's words — not as Bookamat failing
  if (failed) throw new BookamatError(failed.code, failed.error, failed.code === 'receipt_gone' ? 404 : failed.code === 'receipt_load_failed' ? 503 : 502)
  return { attached: true }
}

// ─── A booking forgotten, an attempt discarded ────────────────────────────────

/** A recorded booking as Bookamat has it now: asked for by its number, whatever its day is. null: the owner deleted it there. */
export async function liveBooking(creds: BookamatCredentials, b: { year: number; booking_id: string }, deadline?: number): Promise<object | null> {
  try {
    const live = await bookamatFetch<unknown>(creds, b.year, `bookings/${b.booking_id}/?format=json`, { deadline })
    // Whatever else it answered: not that it is gone
    const booking: { status?: unknown } = live && typeof live === 'object' ? live : {}
    return String(booking.status ?? '1') === '3' ? null : booking
  } catch (err) {
    // Bookamat answers 404 for a booking it does not have (bookamatFetch calls any 404 year_missing)
    if (err instanceof BookamatError && err.code === 'year_missing') return null
    throw err
  }
}

// A row's booking was deleted in Bookamat: forgotten in Mado, the row open again. Bookamat is asked
// first: while it still has the booking, nothing is forgotten. A booked row without a booking (an
// earlier forget that did not finish) is opened again.
export async function forgetBooking(supabase: SupabaseClient, creds: BookamatCredentials, row: RowRef): Promise<{ forgotten: string | null }> {
  refuseOutsideProduction()
  const { data, error: rowErr } = await supabase.from('bookamat_bookings').select('year, booking_id').eq(row.column, row.id)
  if (rowErr) throw new BookamatError('database', rowErr.message)
  const mine = (data ?? [])[0] as { year: number; booking_id: string } | undefined
  if (!mine) {
    const { data: reopened, error: reopenErr } = await supabase.from(row.table).update({ status: 'open' }).eq('id', row.id).eq('status', 'booked').select('id')
    if (reopenErr) throw new BookamatError('database', reopenErr.message)
    if (!reopened?.length) throw new BookamatError('forget_not_found', row.text.nothingToForget, 404)
    return { forgotten: null }
  }
  if (await liveBooking(creds, mine)) throw new BookamatError('forget_still_booked', `Bookamat hat Buchung #${mine.booking_id} noch — zuerst dort löschen, dann hier vergessen`, 409, { id: mine.booking_id, year: mine.year })
  const { error: delErr } = await supabase.from('bookamat_bookings').delete().eq(row.column, row.id).eq('booking_id', mine.booking_id)
  if (delErr) throw new BookamatError('database', delErr.message)
  const { error: updErr } = await supabase.from(row.table).update({ status: 'open' }).eq('id', row.id)
  if (updErr) throw new BookamatError('database', updErr.message)
  return { forgotten: mine.booking_id }
}

// An attempt whose outcome is open, discarded under the row's claim: never within two minutes of
// its post; not while Bookamat has a booking of it (booking the row again records that one) —
// unless the owner checked Bookamat (`force`) for an attempt Bookamat never confirmed.
export async function discardAttempt(
  supabase: SupabaseClient, creds: BookamatCredentials, row: RowRef, opts: { force?: boolean } = {},
): Promise<{ discarded: boolean }> {
  const { text } = row
  const claim = await claimRow(supabase, row, false)
  if (!claim) throw new BookamatError('in_progress', text.inProgress, 409)
  try {
    const { pending } = claim
    if (!pending) return { discarded: false }
    if (Date.now() - Date.parse(pending.at) < UNCONFIRMED_MS) throw new BookamatError('unconfirmed', POST_TEXT.unconfirmed, 409)
    if (pending.booking_id) throw new BookamatError('unknown_outcome', text.accepted(pending.booking_id), 409, { id: pending.booking_id, year: pending.year, title: pending.title })
    if (!opts.force) {
      const found = await findLostBooking(supabase, creds, pending)
      if (found) throw new BookamatError('unknown_outcome', text.inBookamat(found), 409, { id: found, year: pending.year, title: pending.title })
    }
    const { data: kept, error: updErr } = await writeJournal(claim, null)
    if (updErr) throw new BookamatError('database', updErr.message)
    if (!kept?.length) throw new BookamatError('in_progress', text.inProgress, 409)
    return { discarded: true }
  } finally {
    await release(claim)
  }
}
