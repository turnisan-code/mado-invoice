// A receipt paid in cash, booked in Bookamat with one tap on the phone („Belege“). Until then it is a
// photo in the inbox like any other, with what was read of it and what the owner entered beside it. The
// row in cash_receipts is made when the booking begins, since the claim and the journal need a place that
// is written in one step, and goes again when nothing was booked: a row is a booking, one on its way,
// or one nobody can tell yet. Its photo is copied to cash/<id>.jpg before anything is sent, so that a
// booking never stands without it, and leaves the inbox only once the booking is recorded.
//
// How a request ended is read from the row, not from what was thrown: with a journal left it is
// „unclear“, and only a look in Bookamat settles it.
//
// Server only: the route passes the bucket (deps); tests pass stand-ins.
import { createHash, randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReceiptData, ReceiptEntry } from '@/types'
import { BookamatError, credentialsOf, type BookamatCredentials } from '@/lib/bookamat'
import { readBankAccounts, readExpenseAccounts } from './accounts'
import { deDate, viennaDate } from './booking-dates'
import type { LineSettings } from './book'
import { cashBooking } from './cash-booking'
import type { BookamatAccounts } from './types'
import { cashHit, cashSide, sameBill, type CashSide } from './cash-match'
import type { CashAsk, CashRequest } from './cash-receipt'
import { bookingOf, cashPaidIn, cashPhoto, cashStateOf, cashTitle, cashWith, CASH_COLUMNS, entryOfCash, noCashTable, type CashRow } from './cash-rows'
import { CARD_LAG_DAYS, assignDuplicates } from './duplicates'
import { withSidecars } from './drop-match'
import { keptData, sidecarOf, type InboxStorage, type Sidecar } from './inbox-files'
import { readBookingsInWindow, readRecorded } from './lines'
import { eur } from './money'
import { setExpenseOwner, expenseOwnerOf } from './owner'
import { paidBy } from './photo-match'
import {
  adoptBooking, attachLater, errorText, forgetBooking, postBooking, refuseOutsideProduction, settleAttempt, underClaim,
  type BookableRow, type Booked, type NotBooked, type RowText,
} from './post-booking'
import { accountByTitle } from './rules'
import { cardDebits, dropCandidates } from './receipt-drop'
import { entryProblems, receiptFigures } from './receipt-data'
import { ENTRY_TEXT, EntryChanged } from './receipt-entry'
import { shaKey } from './receipt-match'
import { claimHolder, HAND_TEXT, ReceiptError, type HandReadDeps } from './receipts'
import type { LoadReceipt } from './post-booking'

export type CashDeps = Pick<HandReadDeps, 'load'> & { inbox: InboxStorage }
export type CashEnd =
  | { status: 'booked'; notes: string[] } | { status: 'ask'; ask: CashAsk } | { status: 'unclear' } | { status: 'free' }
  | { status: 'not'; code: string; error: string; detail?: Record<string, unknown> }

const KASSA = 'Barzahlung'
const LOOK = '„In Bookamat nachsehen“ holt es nach'
export const CASH_TEXT = {
  inProgress: 'Dieser Beleg wird gerade gebucht',
  recordedElsewhere: id => `Buchung #${id} ist in Mado schon bei etwas anderem vermerkt — in Bookamat prüfen`,
  notRecorded: (id, why) => `In Bookamat gebucht (#${id}), hier aber nicht vermerkt (${why}) — ${LOOK}`,
  notMarked: (id, why) => `In Bookamat gebucht (#${id}), hier aber nicht vermerkt (${why}) — ${LOOK}`,
  notHealed: (said, notes) => `Bookamat nimmt die Buchung so nicht an (${said})${notes.length ? ` — ${notes.join(', ')}` : ''}`,
  receiptUnavailable: why => `Das Foto lässt sich nicht anhängen (${why})`,
  receiptNotAttached: 'Das Foto fehlt noch in Bookamat — „Foto anhängen“',
  receiptAttachNoTime: 'Keine Zeit mehr für das Foto — „Foto anhängen“',
  receiptNotLoaded: why => `Foto nicht geladen (${why}) — „Foto anhängen“`,
  nothingToAttach: 'Keine Buchung, an der ein Foto fehlt',
  nothingToForget: 'Keine Buchung zu vergessen',
  accepted: id => `Bookamat hat Buchung #${id} angenommen — ${LOOK}`,
  inBookamat: id => `Bookamat hat Buchung #${id} dazu — ${LOOK}`,
} as const satisfies RowText
const TEXT = {
  noTable: 'Die Datenbank ist dafür noch nicht vorbereitet',
  noTime: 'Zu wenig Zeit — bitte nochmals',
  notBack: 'Steht nicht in Bookamat. Das Foto lässt sich gerade nicht laden — später erneut versuchen',
  onLine: (label: string) => `Das Foto hängt schon an ${label}`,
  notSwitched: 'Zuerst unter Buchungsregeln das Umstellungsdatum setzen',
  beforeSwitch: (from: string) => `Belege vor dem ${deDate(from)} bitte von Hand in Bookamat buchen`,
  future: 'Das Datum liegt in der Zukunft',
  noKassa: (name: string, year: number | string) => `Kein Konto „${name}“ in Bookamat ${year} — in den Einstellungen die Kassa wählen`,
  isGone: 'Diese Buchung steht nicht mehr in Bookamat — nochmals tippen',
  ambiguous: 'In Bookamat ist nicht eindeutig, ob das gebucht ist. Dort nachsehen: Gibt es die Buchung doppelt, eine löschen — dann hier nochmals nachsehen',
} as const

const bookableOf = (r: Pick<CashRow, 'id'>): BookableRow =>
  ({ table: 'cash_receipts', column: 'cash_receipt_id', id: r.id, text: CASH_TEXT, receipt: { id: r.id, receipt_path: cashPhoto(r.id), receipt_name: null } })
// Nothing was booked, and why
class CashRefusal extends Error {
  constructor(readonly code: 'cash_incomplete' | 'not_switched' | 'before_switch' | 'future' | 'no_table' | 'on_line' | 'cash_busy' | 'cash_no_time' | 'no_kassa' | 'problems' | 'is_gone', message: string) {
    super(message)
    this.name = 'CashRefusal'
    Object.setPrototypeOf(this, CashRefusal.prototype)
  }
}
const refuse = (code: CashRefusal['code'], text: string) => new CashRefusal(code, text)
const dayAfter = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
const sideOf = (r: CashRow): CashSide => cashSide({ ...r, entry: entryOfCash(r), read: r.read?.read ?? null, photo: r.read?.photo ?? null })
const labelOf = (r: CashRow) => `${cashTitle(r)} · ${eur(Number(r.total))}`

// ─── The photo and its row ────────────────────────────────────────────────────

type Photo = { path: string; sha256: string; bytes: Uint8Array; read: (Partial<Sidecar> & Pick<Sidecar, 'sha256'>) | null; data: ReceiptData | null }
async function photoAt(path: string, deps: CashDeps): Promise<Photo | null> {
  const bytes = await deps.load(path)
  if (!bytes) return null
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const read = sidecarOf(await deps.inbox.loadText(withSidecars(path)[1], { strict: true }))
  return { path, sha256, bytes, read: read?.sha256 === sha256 ? read : null, data: await dataAt(path, sha256, deps) }
}
const dataAt = async (path: string, sha256: string, deps: CashDeps) => keptData(await deps.inbox.loadText(withSidecars(path)[2], { strict: true }), sha256)

async function rowById(supabase: SupabaseClient, id: string): Promise<CashRow | null> {
  const { data, error } = await supabase.from('cash_receipts').select(CASH_COLUMNS).eq('id', id).maybeSingle()
  if (error) throw new BookamatError('database', error.message)
  return data as unknown as CashRow | null
}

// The entry the owner sees, complete, and of a day Mado books
function bookable(data: ReceiptData | null, at: string, settings: LineSettings, now: number): ReceiptEntry & { date: string } {
  const e = data?.entry
  if (!e || e.at !== at) throw new EntryChanged(e ?? null)
  if (!e.cash || !e.confirmed || !e.amounts_seen || !e.date || entryProblems(e).length) throw refuse('cash_incomplete', ENTRY_TEXT.incomplete)
  if (!settings.expenses_from) throw refuse('not_switched', TEXT.notSwitched)
  if (e.date < settings.expenses_from) throw refuse('before_switch', TEXT.beforeSwitch(settings.expenses_from))
  if (e.date > viennaDate(new Date(now))) throw refuse('future', TEXT.future)
  return { ...e, date: e.date }
}

// How it stands with a receipt that has a row already
const standing = (r: CashRow): CashEnd => (r.status === 'booked' ? { status: 'booked', notes: [] } : { status: 'unclear' })
// The photo's row, new; or how it stands with the one it has
async function take(supabase: SupabaseClient, creds: BookamatCredentials, p: Photo, entry: ReceiptEntry & { date: string }, deps: CashDeps, now: number): Promise<CashRow | CashEnd> {
  for (let n = 0; n < 2; n++) {
    const id = randomUUID()
    const { error } = await supabase.from('cash_receipts').insert({ id, sha256: p.sha256, path: p.path, paid_on: entry.date, total: receiptFigures(entry, null).charged, read: p.read, data: p.data })
    if (!error) return (await rowById(supabase, id))!
    if (noCashTable(error)) throw refuse('no_table', TEXT.noTable)
    if (error.code !== '23505') throw new BookamatError('database', error.message)
    const there = await cashWith(supabase, 'sha256', p.sha256)
    if (!there) {
      const holder = await claimHolder(supabase, shaKey(p.sha256))
      if (holder?.bank_line_id) throw refuse('on_line', TEXT.onLine(holder.label || 'einer Abbuchung'))
      continue
    }
    if (cashStateOf(there, now) !== 'left') return standing(there)
    await settleCash(supabase, creds, there, deps)
  }
  throw refuse('cash_busy', CASH_TEXT.inProgress)
}

// The photo back where it lay in the inbox, what was beside it first: once it is listed, nothing is missing.
// A copy the storage has but does not give stays, and its row with it: it is often the only one (receipt-back.ts)
async function putBack(row: CashRow, deps: CashDeps): Promise<void> {
  const [path, readPath, dataPath] = withSidecars(row.path)
  const copy = cashPhoto(row.id)
  // Sent up again by a phone whose first try had no answer, it lies there with nothing beside it
  if (!await deps.inbox.stat(path) || !await deps.inbox.loadText(dataPath, { strict: true })) {
    const bytes = await deps.load(copy)
    if (!bytes) {
      if (await deps.inbox.stat(copy)) throw new ReceiptError('receipt_load_failed', HAND_TEXT.loadFailed('Foto'), 503)
      return
    }
    if (row.read) await deps.inbox.saveJson(readPath, row.read)
    await deps.inbox.saveJson(dataPath, row.data)
    await deps.inbox.saveFile(path, Buffer.from(bytes), 'image/jpeg')
  }
  await deps.inbox.remove([copy], { strict: true })
}
// Only one nobody works on, with nothing sent
async function removeRow(supabase: SupabaseClient, id: string): Promise<void> {
  const { error } = await supabase.from('cash_receipts').delete().eq('id', id).eq('status', 'open').is('bookamat_pending', null).is('bookamat_claim', null)
  if (error) throw new BookamatError('database', error.message)
}

// ─── Settled, without a new booking ───────────────────────────────────────────

/** What became of a row's booking: recorded if Bookamat has it; nothing sent, or it never arrived: the photo is free again. */
export async function settleCash(supabase: SupabaseClient, creds: BookamatCredentials, row: CashRow, deps: CashDeps, deadline?: number): Promise<Booked | NotBooked | 'free' | 'busy'> {
  // Forgotten, and the row not opened again
  if (row.status === 'booked' && !bookingOf(row)) await forgetBooking(supabase, creds, bookableOf(row))
  const out = await underClaim(supabase, creds, bookableOf(row), { deadline }, async claim => {
    const settled = await settleAttempt(claim)
    if (settled) return settled
    // Certain by now that nothing is booked: said, as the receipt stays „Unklar“ until its photo is back
    await putBack(row, deps).catch((err: unknown) => { throw err instanceof ReceiptError && err.code === 'receipt_load_failed' ? new ReceiptError(err.code, TEXT.notBack, 503) : err })
    return 'free' as const
  })
  if (out === 'free') await removeRow(supabase, row.id)
  return out
}

/** Rows a request left behind, settled where Bookamat isn't needed for it. A failure waits for the next time.
 *  Side by side: „Belege“ waits for it, and a copy the storage does not answer for takes 20 s */
export async function sweepCash(supabase: SupabaseClient, creds: BookamatCredentials, rows: readonly CashRow[], deps: CashDeps, now: number): Promise<boolean> {
  const left = rows.filter(r => {
    const known = !r.bookamat_pending || !!r.bookamat_pending.booking_id || !!bookingOf(r)
    return r.status === 'booked' ? !bookingOf(r) : cashStateOf(r, now) !== 'running' && known
  })
  const swept = await Promise.all(left.map(r => settleCash(supabase, creds, r, deps).then(() => true, (err: unknown) => { console.error('[cash] row not settled:', errorText(err)); return false })))
  return swept.includes(true)
}

// ─── What is asked first ──────────────────────────────────────────────────────

// „kind:“ and what was found, a line each: every one counts by itself, so that one more asks again
const keyOf = (kind: string, found: readonly string[]) => found.map(x => `${kind}:${x}`).join('\n')
const saidOf = (anyway: readonly string[]) => new Set(anyway.flatMap(k => k.split('\n')))

async function askedHere(supabase: SupabaseClient, row: CashRow, said: ReadonlySet<string>, now: number): Promise<CashAsk | null> {
  const side = sideOf(row)
  const year = Number(row.paid_on.slice(0, 4))
  if (paidBy(row.read?.photo) === 'card' && !said.has('card_words')) return { kind: 'card_words', key: 'card_words' }
  if (year !== Number(viennaDate(new Date(now)).slice(0, 4)) && !said.has(`year:${year}`)) return { kind: 'year', key: `year:${year}`, year }
  const debits = cardDebits(await dropCandidates(supabase, row.paid_on, now, dayAfter(row.paid_on, 32))).filter(d => cashHit(side, d.tx) && !said.has(`card_debit:${d.id}`))
  if (debits.length) return { kind: 'card_debit', key: keyOf('card_debit', debits.map(d => d.id)), lines: debits.map(d => ({ id: d.id, label: d.label })) }
  // By its photo: a row is a new one with every tap. Two tapped at once ask about each other
  const twin = (await cashPaidIn(supabase, row.paid_on, row.paid_on)).find(r => r.id !== row.id && cashStateOf(r, now) !== 'left' && sameBill(sideOf(r), side) && !said.has(`same_receipt:${r.sha256}`))
  return twin ? { kind: 'same_receipt', key: `same_receipt:${twin.sha256}`, path: twin.path, label: labelOf(twin) } : null
}

// The Kassa of the settings, else „Barzahlung“: by its title in the receipt's year, as every year has ids of
// its own. Nothing is saved: with a Kassa set, Mado's own invoices paid in cash would be booked too
async function kassaIn(creds: BookamatCredentials, settings: LineSettings, lists: BookamatAccounts, deadline?: number): Promise<{ id: number; name: string }> {
  const { bookamat_accounts_year: own, bookamat_cash_account_id: set } = settings
  const here = lists.bank_accounts.find(b => b.id === set)
  if (here) return here
  const name = set == null ? KASSA : own ? (await readBankAccounts(creds, own, deadline)).find(b => b.id === set)?.name : null
  const { id } = accountByTitle(lists.bank_accounts, name)
  if (!name || !id) throw refuse('no_kassa', TEXT.noKassa(name ?? KASSA, String(lists.year)))
  return { id, name }
}

// ─── „bar buchen“ ─────────────────────────────────────────────────────────────

export async function bookCash(supabase: SupabaseClient, settings: LineSettings, req: CashRequest, deps: CashDeps, o: { deadline?: number; now?: () => number } = {}): Promise<CashEnd> {
  const now = o.now ?? Date.now
  const { deadline } = o
  const creds = credentialsOf(settings)
  let row: CashRow
  let p: Photo
  try {
    refuseOutsideProduction()
    setExpenseOwner(expenseOwnerOf(settings))
    const photo = await photoAt(req.path, deps)
    if (!photo) {
      const there = await cashWith(supabase, 'path', req.path)
      if (there) return standing(there)
      throw new ReceiptError('receipt_gone', ENTRY_TEXT.gone, 404)
    }
    p = photo
    const taken = await take(supabase, creds, p, bookable(p.data, req.at, settings, now()), deps, now())
    if (!('id' in taken)) return taken
    row = taken
  } catch (err) { return refusal(err) }

  const end = await underClaim(supabase, creds, bookableOf(row), { deadline }, async (claim): Promise<CashEnd> => {
    // Read again now that the photo has its row: a save writes beside the photo first and looks for the row then
    const entry = bookable(await dataAt(p.path, p.sha256, deps), req.at, settings, now())
    // Never booked before under this row, but only the core says so
    if (await settleAttempt(claim)) throw refuse('cash_busy', CASH_TEXT.inProgress)
    const said = saidOf(req.anyway)
    const ask = await askedHere(supabase, row, said, now())
    if (ask) return { status: 'ask', ask }

    const year = Number(entry.date.slice(0, 4))
    const lists = await readExpenseAccounts(creds, year, deadline)
    const kassa = await kassaIn(creds, settings, lists, deadline)
    const hand = { path: cashPhoto(row.id), via: 'upload' as const, at: p.read?.at ?? '', sha256: p.sha256, pages: null, text: null, read: p.read?.read ?? null, unread: p.read?.unread ?? null, ...(p.read?.photo !== undefined ? { photo: p.read.photo } : {}) }
    const prep = cashBooking(entry, hand, lists, kassa.id)
    if ('refused' in prep) throw refuse('problems', prep.refused)
    const notes = prep.notes.filter(n => !said.has(`notes:${n}`))
    if (notes.length) return { status: 'ask', ask: { kind: 'notes', key: keyOf('notes', notes), texts: notes } }

    const side = sideOf(row)
    const w = { from: entry.date, until: dayAfter(entry.date, CARD_LAG_DAYS) }
    const window = await readBookingsInWindow(creds, w, deadline)
    const recorded = await readRecorded(supabase, [year, year + 1])
    const like = window.filter(b => !recorded.onLines.has(b.id) && !recorded.onDocuments.has(b.id) && !recorded.onCash.has(b.id) && assignDuplicates([{
      date: entry.date, amount: side.bill ?? side.total, netAmount: side.total, income: false, direction: 'forward', restaurant: side.tips, bank: kassa.name, title: prep.payload.title,
    }], [b])[0])
    const is = like.find(b => String(b.id) === req.is)
    const open = like.filter(b => !said.has(`in_bookamat:${b.id}`))
    // „That one“ is no „book it“: gone from Bookamat by now, it takes another tap
    if (req.is && !is && !open.length) throw refuse('is_gone', TEXT.isGone)
    if (!is && open.length) return { status: 'ask', ask: { kind: 'in_bookamat', key: keyOf('in_bookamat', open.map(b => String(b.id))), bookings: open.map(b => ({ id: String(b.id), label: `${b.title} · ${deDate(b.date)} · ${eur(b.total)}` })) } }

    await deps.inbox.saveFile(cashPhoto(row.id), Buffer.from(p.bytes), 'image/jpeg')
    const loadReceipt: LoadReceipt = async () => ({ ok: true, bytes: p.bytes, name: null })
    if (is) {
      await adoptBooking(claim, { year: Number(is.date.slice(0, 4)), kind: 'expense', booking_id: String(is.id), amount: -is.total, date: is.date, title: is.title })
      return { status: 'booked', notes: await attachLater(supabase, creds, bookableOf(row), loadReceipt, { deadline }).then(() => [], (err: unknown) => [errorText(err)]) }
    }
    const posted = await postBooking(claim, { payload: prep.payload, year, kind: 'expense', receipt: true, beleg: true }, {
      aside: [...said].flatMap(k => (k.startsWith('in_bookamat:') ? [Number(k.slice(12))] : [])), seen: window, loadReceipt, heal: said.has('heal'),
    })
    if (posted === 'no_time') throw refuse('cash_no_time', TEXT.noTime)
    // Bookamat takes it only otherwise than the form shows it: the owner sees how first
    if (posted.status === 'error' && posted.code === 'refused') return { status: 'ask', ask: { kind: 'notes', key: 'heal', texts: posted.corrections ?? [] } }
    return posted.status === 'booked' ? { status: 'booked', notes: [...posted.corrections, ...(posted.receiptError ? [posted.receiptError] : [])] } : not(posted.code, posted.error)
  }).catch(refusal)

  // What is there now says how it ended: thrown here, the phone has no answer and looks at the list
  const last = await rowById(supabase, row.id)
  if (last?.status === 'booked') {
    await deps.inbox.remove(withSidecars(p.path))
    return end !== 'busy' && end.status === 'booked' ? end : { status: 'booked', notes: [] }
  }
  if (last?.bookamat_pending) return { status: 'unclear' }
  if (last) await deps.inbox.remove([cashPhoto(row.id)], { strict: true }).then(() => removeRow(supabase, row.id)).catch((err: unknown) => console.error('[cash] row left behind:', errorText(err)))
  return end === 'busy' ? refusal(refuse('cash_busy', CASH_TEXT.inProgress)) : end
}

type Not = CashEnd & { status: 'not' }
// The page words these by their code (lib/bookamat-client.ts); by any other of Bookamat's it would say what
// to do with an invoice
const WORDED = new Set(['auth', 'year_missing', 'timeout', 'network', 'bookamat', 'database', 'preview', 'busy', 'rate_limited', 'forget_not_found'])
const not = (code: string, error: string, detail?: Record<string, unknown>): Not =>
  ({ status: 'not', code: WORDED.has(code) ? code : `cash_${code.replace(/^cash_/, '')}`, error: code === 'unknown_outcome' ? TEXT.ambiguous : error, ...(detail ? { detail } : {}) })
function refusal(err: unknown): Not {
  // Bookamat's own fault, answered with a page or a line of English (`body`): it is down, and refused nothing
  if (err instanceof BookamatError) return not(err.code === 'bookamat' && err.status >= 500 && err.body !== undefined ? 'network' : err.code, err.message, err.detail)
  if (err instanceof EntryChanged) return { status: 'not', code: err.code, error: err.message, detail: { current: err.current } }
  if (err instanceof ReceiptError || err instanceof CashRefusal) return { status: 'not', code: err.code, error: err.message }
  console.error('[cash]', err)
  return { status: 'not', code: 'server_error', error: errorText(err) }
}

// ─── What the owner does later ────────────────────────────────────────────────

// By where its photo lies or lay; or another copy of it in the inbox
async function cashAt(supabase: SupabaseClient, path: string, deps: CashDeps): Promise<CashRow | null> {
  const row = await cashWith(supabase, 'path', path)
  if (row) return row
  const read = sidecarOf(await deps.inbox.loadText(withSidecars(path)[1], { strict: true }))
  const bytes = read ? null : await deps.load(path)
  const sha256 = read?.sha256 ?? (bytes && createHash('sha256').update(bytes).digest('hex'))
  return sha256 ? cashWith(supabase, 'sha256', sha256) : null
}

/**
 * „In Bookamat nachsehen“, „Foto anhängen“, „Buchung vergessen“. 'free': not in Bookamat, and its photo in the
 * inbox again. „Vergessen“ while Bookamat still has the booking: 'booked', as it is.
 */
export async function actOnCash(supabase: SupabaseClient, settings: LineSettings, what: 'look' | 'photo' | 'forget', path: string, deps: CashDeps, loadReceipt: LoadReceipt, o: { deadline?: number } = {}): Promise<CashEnd> {
  const creds = credentialsOf(settings)
  try {
    refuseOutsideProduction()
    let row = await cashAt(supabase, path, deps)
    // Settled on another device
    if (!row) return { status: 'free' }
    if (what === 'photo') { await attachLater(supabase, creds, bookableOf(row), loadReceipt, o); return { status: 'booked', notes: [] } }
    if (what === 'forget') {
      try { await forgetBooking(supabase, creds, bookableOf(row)) } catch (err) {
        if (err instanceof BookamatError && err.code === 'forget_still_booked') return { status: 'booked', notes: [] }
        throw err
      }
      row = await rowById(supabase, row.id)
      if (!row) return { status: 'free' }
    }
    if (row.status === 'booked' && bookingOf(row)) return { status: 'booked', notes: [] }
    const out = await settleCash(supabase, creds, row, deps, o.deadline)
    if (out === 'free') return { status: 'free' }
    // Too early to tell, or another request is at it
    if (out === 'busy' || out.status === 'error') return { status: 'unclear' }
    await deps.inbox.remove(withSidecars(row.path))
    return { status: 'booked', notes: out.receiptError ? [out.receiptError] : [] }
  } catch (err) { return refusal(err) }
}
