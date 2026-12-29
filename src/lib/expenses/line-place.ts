// „Kontoauszug“ → Ausgaben (redesign): which group a line stands in („Braucht dich“, „Bereit zum
// Buchen“, „Erledigt“), its chip and its collapsed hint, the „Zu tun“ items of the open row, the
// ⚠ marker of a „Bereit“ row, the summary, the order and pinning of the rows, and the groups of
// the Ergebnis card. Reads only what lineOnPage returns (lib/expenses/line-state.ts) and the
// last booking's results: it decides nothing about what is booked.
//
// Pure and client-safe.
import type { DictKey } from '@/lib/i18n'
import type { LineView } from './statement'
import type { LineResult } from './book'
import type { DuplicateInfo, MatchedTransaction, UncertainPart } from './types'
import type { BookingProblem, ProblemCode } from './booking-validation'
import { blockingProblems } from './booking-validation'
import { openUnsure, UNSURE_FIELDS, type lineOnPage } from './line-state'
import { amazonWaiting, askCapped, noteKind, noteParts, receiptAttached, type NoteKind } from './ai-page'
import { isGmailSearchNote, receiptDoubt } from './receipt-match'
import { eur } from './money'
import type { FifteenDay } from './booking-dates'
import type { PhotoSplit } from './photo-split'
import type { Prepared } from './receipt-data'
import { canonical, OUT_OF_TIME_CODES } from './statement-page'

export type Key = DictKey
export type { ProblemCode }

// ─── Texts ──────────────────────────────────────────────────────────────────────

// A text the page words (a key and its values; a value may be a text itself, or a list of texts
// said with „, “), or a server's own words
export type Text = { key: Key; params?: Readonly<Record<string, TextParam>> } | { raw: string }
export type TextParam = string | number | Text | readonly Text[]

export function say(t: (key: Key, vars?: Record<string, string | number>) => string, x: Text): string {
  if ('raw' in x) return x.raw
  if (!x.params) return t(x.key)
  const vars: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(x.params)) {
    vars[k] = typeof v === 'string' || typeof v === 'number' ? v : Array.isArray(v) ? (v as readonly Text[]).map(p => say(t, p)).join(', ') : say(t, v as Text)
  }
  return t(x.key, vars)
}

// A booking found, in the words of `key`, and why Mado only asks: the owner booked it as paid in cash, it is on another account, or a line was skipped already
export function foundText(key: 'expenses.todo.dup' | 'expenses.duplicateCertain' | 'expenses.duplicatePossible', d: DuplicateInfo, day: (iso: string) => string): Text {
  const why = d.cash ? 'cash' : d.elsewhere && d.skipped ? 'both' : d.elsewhere ? 'elsewhere' : d.skipped ? 'skipped' : null
  return { key, params: { title: d.title, date: day(d.date), id: d.id, why: why ? { key: `expenses.dupWhy.${why}`, params: { bank: d.bank ?? '', amount: eur(d.total) } } : '' } }
}

// A server text's own head: up to its first „ — “ (its advice after it is the open row's)
export const head = (text: string): string => text.split(' — ')[0].trim()

// ─── Problems (§5.3) ────────────────────────────────────────────────────────────

const PROBLEM_KEY: Record<ProblemCode, Key> = {
  vatin_missing: 'expenses.problem.vatin_missing',
  cost_account_missing: 'expenses.problem.cost_account_missing',
  tax_account_missing: 'expenses.problem.tax_account_missing',
  account_gone: 'expenses.problem.account_gone',
  rate: 'expenses.problem.rate',
  ba: 'expenses.problem.ba',
  ba_tax: 'expenses.problem.ba_tax',
  split_sum: 'expenses.problem.split_sum',
  year: 'expenses.problem.year',
  invoice_date_missing: 'expenses.problem.invoice_date_missing',
  invoice_year: 'expenses.problem.invoice_year',
}
// Worded for a debit only („Steuerkonto“, „Vorsteuerkonto“, „UID des Lieferanten“): a credit's
// says its server text
const DEBIT_ONLY: ReadonlySet<ProblemCode> = new Set(['vatin_missing', 'cost_account_missing', 'tax_account_missing'])
// What „Konten wählen“ says already (an unknown line's second hint part skips them)
const ACCOUNTS_MISSING: ReadonlySet<ProblemCode> = new Set(['cost_account_missing', 'tax_account_missing'])

// The editor field a problem names (review.override's keys; 'split': the „Beschreibung,
// Aufteilung“ fold), for the ring and „{Feld} eintragen ↓“; null: none
export type ProblemField =
  | 'vatin' | 'cost_account_id' | 'purchasetax_account_id' | 'tax_percent' | 'deductibility_amount_percent' | 'deductibility_tax_percent'
  | 'date' | 'date_invoice' | 'split' | 'revenue_account_id' | 'vat_account_id' | 'vat_percent'

export function problemField(code: ProblemCode | undefined, kind: LineView['kind']): ProblemField | null {
  if (!code) return null
  if (kind === 'bank_income') {
    return code === 'cost_account_missing' ? 'revenue_account_id' : code === 'tax_account_missing' ? 'vat_account_id'
      : code === 'rate' ? 'vat_percent' : code === 'year' ? 'date' : code === 'invoice_year' ? 'date_invoice' : null
  }
  switch (code) {
    case 'vatin_missing': return 'vatin'
    case 'cost_account_missing': return 'cost_account_id'
    case 'tax_account_missing': return 'purchasetax_account_id'
    case 'rate': return 'tax_percent'
    case 'ba': return 'deductibility_amount_percent'
    case 'ba_tax': return 'deductibility_tax_percent'
    case 'year': return 'date'
    case 'invoice_date_missing': case 'invoice_year': return 'date_invoice'
    case 'split_sum': return 'split'
    case 'account_gone': return null
  }
}

// A problem, short (§5.3): its code's text, else the server's up to „ — “; a split line's named
export function shortProblem(pr: BookingProblem, kind: LineView['kind'], year: number): Text {
  const code = pr.code
  const own = code && !(kind === 'bank_income' && DEBIT_ONLY.has(code))
  if (!own) return { raw: head(pr.message) }
  const text: Text = { key: PROBLEM_KEY[code], ...(code === 'account_gone' ? { params: { year } } : {}) }
  return pr.line != null ? { key: 'expenses.problem.inLine', params: { n: pr.line + 1, text } } : text
}

// ─── Places (§3.1) ──────────────────────────────────────────────────────────────

export type Shown = ReturnType<typeof lineOnPage<LineView>>
export type PlaceLine = Pick<Shown,
  'v' | 'typed' | 'review' | 'prepared' | 'row' | 'year' | 'rereads' | 'lists' | 'payload' | 'problems' | 'dup' | 'refund' | 'choice' | 'pill' | 'bookable' | 'pendingLine' | 'invalid' | 'ai' | 'askable' | 'net' | 'photoSplit' | 'fifteen' | 'ready' | 'photoWaits' | 'ticked'>

export type Group = 'needs' | 'ready' | 'done'
export type NeedsKind =
  | 'pending' | 'failedBooking' | 'attachLater' | 'checkFailed' | 'invalid' | 'possible' | 'choice' | 'blocking' | 'receipt'
  | 'currency' | 'unknown' | 'review'
export type DoneKind = 'inBookamat' | 'booked' | 'skipped' | 'notHere' | 'beforeSwitch'
export type PlaceKind = NeedsKind | 'ready' | DoneKind

// §3.1's ranks in „Braucht dich“
export const NEEDS_RANK: Record<NeedsKind, number> = {
  pending: 0, failedBooking: 0, attachLater: 1, checkFailed: 2, invalid: 2, possible: 3, choice: 4, blocking: 5, receipt: 5,
  currency: 6, unknown: 6, review: 7,
}
// §3.2: the sub-groups of „Erledigt“, in order
export const DONE_ORDER: readonly DoneKind[] = ['inBookamat', 'booked', 'skipped', 'notHere', 'beforeSwitch']
// §3.2: the closed „Erledigt“ line's parts, in order
export const DONE_LINE_ORDER: readonly DoneKind[] = ['booked', 'beforeSwitch', 'inBookamat', 'skipped', 'notHere']
export const GROUP_ORDER: readonly Group[] = ['needs', 'ready', 'done']

// A chip's colour: a pill's (ExpenseLines PILL_CLS; „Bereit“ blue), or text only in „Erledigt“
export type ChipTone = LinePillTone | 'done' | 'doneBooked'
type LinePillTone = Shown['pill']
export type Chip = { text: Text; tone: ChipTone; title?: Text }
// 'info': nothing to do
export type HintPart = { text: Text; tone: 'warn' | 'error' | 'info' }

export type Place = {
  id: string
  group: Group
  kind: PlaceKind
  rank: number
  chip: Chip
  hint: HintPart[]
  date: string
  // The line's status: a row held while it is booked, skipped or opened again leaves its pin at once
  status: LineView['line']['status']
  bookable: boolean
  ticked: boolean
}

// The last booking's result for a line on this visit; `seen`: the line's updated_at once the
// page had read the lines again after it (null until then; `unread`: they could not be read),
// `review`: the line's review then (reviewKey) — an edit since makes it none, made elsewhere
// (updated_at) or here (its review, e.g. „Trotzdem buchen“), saved or not
export type LastResult = { result: LineResult; seen: string | null; review?: string | null; unread?: boolean }

// A review as LastResult keeps it (the review the owner typed, saved or not; its keys in one order)
export const reviewKey = (review: unknown): string => JSON.stringify(canonical(review ?? {}))

export type PlaceCtx = {
  // StatementView.switchFrom (settings.expenses_from)
  switchFrom: string | null
  // ExpenseLines claudeReady: Claude can be asked at all
  claudeReady: boolean
  lastResults: ReadonlyMap<string, LastResult> | null
  // A date as the page writes it (formatDate(iso, lang))
  day: (iso: string) => string
  // The page's own note for a line, by its line_key (ExpenseLines `hints`: a credit suggested as
  // an invoice's payment); the last hint part of a line in „Braucht dich“ or „Bereit“
  pageHints: Readonly<Record<string, string>> | null
}

// What ExpenseLines reports for the tab badge
export type LineCounts = { needs: number; ready: number; done: number; booked: number }
// A booked or failed line as the Ergebnis card lists it (book() keeps one per line)
export type ResultLabel = { date: string; booked: string; amount: number; title: string }

const PILL_KEY: Record<Shown['pill'], Key> = {
  ready: 'expenses.pill.ready', receipt: 'expenses.pill.receipt', choice: 'expenses.pill.choice', review: 'expenses.pill.review',
  unknown: 'expenses.pill.unknown', duplicate: 'expenses.pill.duplicate', possible: 'expenses.pill.possible', booked: 'expenses.pill.booked',
  skipped: 'expenses.pill.skipped', pending: 'expenses.pill.pending', blocked: 'expenses.pill.blocked', failed: 'expenses.pill.failed',
}
const PART_KEY: Record<UncertainPart, Key> = {
  accounts: 'expenses.ai.part.accounts', vat_rate: 'expenses.ai.part.vat_rate', ba: 'expenses.ai.part.ba',
  receipt_needed: 'expenses.ai.part.receipt_needed', private: 'expenses.ai.part.private',
}
const PART_ORDER: readonly UncertainPart[] = ['accounts', 'private', 'vat_rate', 'ba', 'receipt_needed']

const warn = (key: Key, params?: Record<string, TextParam>): HintPart => ({ text: { key, ...(params ? { params } : {}) }, tone: 'warn' })
const error = (key: Key, params?: Record<string, TextParam>): HintPart => ({ text: { key, ...(params ? { params } : {}) }, tone: 'error' })

// book.ts LINE_TEXT.currency, word for word (book.ts is server code; a test pins the two)
export const currencyGate = (currency: string) => `In ${currency}, nicht in Euro — in Bookamat selbst buchen`
export const lineCurrency = (p: Pick<PlaceLine, 'row'>): string => (p.row.transaction.currency || 'EUR').trim().toUpperCase()

// Today's „Beleg anhängen“ in the editor's footer (ExpenseLines): booked, its Beleg here, not in Bookamat
export const attachLaterDue = (v: Pick<LineView, 'receiptDropped' | 'booking'> & { line: Pick<LineView['line'], 'status' | 'receipt_path'> }): boolean =>
  v.line.status === 'booked' && !!v.line.receipt_path && !v.receiptDropped && !!v.booking && !v.booking.pdf_attached_at

// Before the switch-over: Bookmatic books it (the gate is the switch-over's, not the account's)
export const beforeSwitch = (v: Pick<LineView, 'gate' | 'accountGate'> & { line: Pick<LineView['line'], 'booked_on'> }, switchFrom: string | null): boolean =>
  !!v.gate && v.gate !== v.accountGate && !!switchFrom && String(v.line.booked_on) < switchFrom

export function lastResultOf(p: Pick<PlaceLine, 'v' | 'pendingLine' | 'typed'>, ctx: Pick<PlaceCtx, 'lastResults'>): Extract<LineResult, { status: 'error' | 'duplicate' }> | null {
  const last = ctx.lastResults?.get(p.v.line.id)
  if (!last || p.v.line.status !== 'open' || p.pendingLine) return null
  if (last.seen !== null && (last.seen !== p.v.line.updated_at || (last.review != null && last.review !== reviewKey(p.typed)))) return null
  const r = last.result
  // A check since then knows more: another line opened again, booked or skipped moves the booking on
  if (r.status === 'duplicate' && last.seen !== null && !last.unread && !p.v.row.duplicate_check_failed) {
    const now = p.v.row.duplicate_of
    return now?.id === r.existing.id ? { ...r, existing: now } : null
  }
  return r.status === 'error' || r.status === 'duplicate' ? r : null
}

// §7.3: why the last booking did not book the line, short, for its hint
export function rowReason(r: Extract<LineResult, { status: 'error' | 'duplicate' }>, kind: LineView['kind'], year: number): Text {
  if (r.status === 'duplicate') return { key: r.existing.certain ? 'expenses.hint.reason.duplicate' : 'expenses.hint.reason.possible', params: { id: r.existing.id } }
  if (r.code && OUT_OF_TIME_CODES.has(r.code)) return { key: 'expenses.hint.reason.noTime' }
  if (r.code === 'receipt_unavailable') return { key: 'expenses.hint.reason.receipt' }
  if (r.code === 'receipt_load_failed') return { key: 'expenses.hint.reason.receiptLoad' }
  const first = r.code === 'problems' ? blockingProblems(r.problems)[0] : undefined
  return first ? shortProblem(first, kind, year) : { raw: head(r.error) }
}

// Claude's „Unsicher“ parts still open on the line (openUnsure's fields, as parts)
export function unsureParts(p: Pick<PlaceLine, 'v' | 'row' | 'typed' | 'review' | 'lists' | 'net' | 'ai' | 'pendingLine'>): UncertainPart[] {
  const u = openUnsure(p)
  const said = new Set<UncertainPart>(p.ai?.uncertain ?? [])
  const table = UNSURE_FIELDS[p.v.kind] as Record<string, readonly UncertainPart[]>
  const parts = new Set<UncertainPart>()
  for (const f of u.fields) for (const x of table[f] ?? []) if (said.has(x)) parts.add(x)
  if (u.receipt) parts.add('receipt_needed')
  return PART_ORDER.filter(x => parts.has(x))
}

// The year the 15-day question asks about
const yearBefore = (q: FifteenDay): number => Number(q.paid.slice(0, 4)) - 1

const hasRuleFact = (note: string | null | undefined): boolean => noteParts(note).some(x => noteKind(x) === 'ruleFact')

// Job 2: what the photo of the line's Beleg asks comes before what else its hint would say
const photoHint = (p: Pick<PlaceLine, 'photoSplit'>): Key | null =>
  !p.photoSplit ? null : p.photoSplit.kind === 'offer' ? 'expenses.hint.reviewPhoto' : 'expenses.hint.reviewPhotoOwn'

// A line Mado books: open, no gate (switch-over, currency, account), not a Mado document's money —
// only its problems are said (as the field rings and „Hinweise“ say them)
export const booksHere = (p: Pick<PlaceLine, 'v'>): boolean => p.v.line.status === 'open' && !p.v.gate && !p.v.madoDocument

// „Trotzdem buchen“ in the editor's footer: only where the booking then takes the owner's word (book.ts
// prepareLine) — whatever they say, it refuses a line Mado does not book, a Mado document's money and a refund
export const bookAnywayDue = (p: Pick<PlaceLine, 'v' | 'dup' | 'refund'>): boolean => !!p.dup && booksHere(p) && !p.refund

// Before the rest of the hint, „Noch für 2026?“ where a tick on the closed row would book it into January
// (or nothing else is open); after it the first blocking problem, short, red (§3.1 notes)
function withProblem(p: PlaceLine, said: HintPart[], kind: NeedsKind): HintPart[] {
  if (!booksHere(p)) return said
  const parts = p.fifteen && (p.bookable || p.ready) ? [warn('expenses.hint.fifteen', { year: yearBefore(p.fifteen) }), ...(p.ready && !p.photoWaits ? [] : said)] : said
  const first = blockingProblems(p.problems).find(pr => !(kind === 'unknown' && !!pr.code && ACCOUNTS_MISSING.has(pr.code)))
  return first ? [...parts, { text: shortProblem(first, p.v.kind, p.year), tone: 'error' }] : parts
}

/**
 * §3.1: the line's group, its kind there, its chip and its hint, the first match winning. Reads
 * only lineOnPage's result, the switch-over date, the page's own notes and the last booking's
 * results.
 */
export function placeOf(p: PlaceLine, ctx: PlaceCtx): Place {
  const { v, pill, row, dup } = p
  const line = v.line
  const at = (group: Group, kind: PlaceKind, chip: Chip, hint: HintPart[] = []): Place => {
    const pageHint = group !== 'done' ? ctx.pageHints?.[line.line_key] : undefined
    return {
      id: line.id, group, kind, chip, hint: pageHint ? [...hint, { text: { raw: pageHint }, tone: 'warn' }] : hint,
      date: String(line.booked_on), status: line.status, bookable: p.bookable, ticked: p.ticked,
      rank: group === 'needs' ? NEEDS_RANK[kind as NeedsKind] : group === 'done' ? DONE_ORDER.indexOf(kind as DoneKind) : 0,
    }
  }
  const pillChip: Chip = { text: { key: PILL_KEY[pill] }, tone: pill }
  const bookedAs: Text = v.booking ? { key: 'expenses.pill.bookedAs', params: { id: v.booking.booking_id } } : { key: 'expenses.pill.booked' }
  // The row shows the bank's day: what is booked in another month than that says so (a card payment of 30.12.
  // posted on 04.01., a bill set to 31.12.)
  const bookedOn = (day: string | null | undefined): HintPart[] => (day && day.slice(0, 7) !== String(line.booked_on).slice(0, 7)
    ? [{ text: { key: 'expenses.hint.bookingDate', params: { date: ctx.day(day) } }, tone: 'info' }] : [])
  const dupTitle = (d: DuplicateInfo): Text => foundText(d.certain ? 'expenses.duplicateCertain' : 'expenses.duplicatePossible', d, ctx.day)

  // 1–3
  if (attachLaterDue(v)) return at('needs', 'attachLater', { text: bookedAs, tone: 'booked' }, [warn('expenses.hint.attachLater')])
  if (line.status === 'booked') return at('done', 'booked', { text: bookedAs, tone: 'doneBooked' }, bookedOn(v.booking?.booked_on))
  if (line.status === 'skipped') return at('done', 'skipped', { text: { key: 'expenses.pill.skipped' }, tone: 'done' })
  // 4
  if (p.pendingLine) return at('needs', 'pending', pillChip, withProblem(p, [warn('expenses.hint.pending')], 'pending'))
  // 5
  const last = lastResultOf(p, ctx)
  if (last) return at('needs', 'failedBooking', pillChip, [error('expenses.hint.notBooked', { reason: rowReason(last, v.kind, p.year) })])
  // 6–8
  if (beforeSwitch(v, ctx.switchFrom)) {
    return at('done', 'beforeSwitch', {
      text: { key: dup?.certain ? 'expenses.chip.bookmaticFound' : 'expenses.chip.bookmatic' }, tone: 'done', title: dup ? dupTitle(dup) : { raw: v.gate! },
    })
  }
  if (v.gate && v.gate === v.accountGate && v.gate === currencyGate(lineCurrency(p))) {
    return at('needs', 'currency', { text: { key: 'expenses.chip.notHere' }, tone: 'blocked', title: { raw: v.gate } }, [warn('expenses.hint.currency', { currency: lineCurrency(p) })])
  }
  if (v.madoDocument) return at('done', 'notHere', { text: { key: 'expenses.chip.viaMado' }, tone: 'done', title: { raw: v.madoDocument } })
  if (p.refund) return at('done', 'notHere', { text: { key: 'expenses.chip.refund' }, tone: 'done', title: { raw: row.match_note ?? p.refund } })
  if (v.gate) return at('done', 'notHere', { text: { key: 'expenses.chip.notHere' }, tone: 'done', title: { raw: v.gate } })
  // 9–11
  if (pill === 'failed') return at('needs', 'checkFailed', { text: { key: 'expenses.chip.failed' }, tone: 'failed' }, [error('expenses.hint.checkFailed')])
  if (pill === 'duplicate' && dup) return at('done', 'inBookamat', { text: { key: 'expenses.chip.inBookamat', params: { id: dup.id } }, tone: 'done', title: dupTitle(dup) })
  if (pill === 'possible' && dup) {
    return at('needs', 'possible', { text: { key: 'expenses.chip.possible' }, tone: 'possible', title: dupTitle(dup) },
      withProblem(p, [warn('expenses.hint.possible', { id: dup.id })], 'possible'))
  }
  // 12–13
  if (p.invalid) return at('needs', 'invalid', pillChip, withProblem(p, [error('expenses.hint.invalid')], 'invalid'))
  if (pill === 'choice') {
    const count = (row as MatchedTransaction).rule_choices?.length ?? 0
    return at('needs', 'choice', pillChip, withProblem(p, [warn('expenses.hint.choice', { count })], 'choice'))
  }
  // 14–15
  if (pill === 'ready' && p.bookable) return at('ready', 'ready', pillChip, bookedOn(p.payload.date))
  if (pill === 'ready') {
    const first = blockingProblems(p.problems)[0]
    return at('needs', 'blocking', pillChip, first ? [{ text: shortProblem(first, v.kind, p.year), tone: 'error' }]
      : p.net.required ? [warn('expenses.hint.receiptNet')] : [])
  }
  // 16–18
  const amazon = ctx.claudeReady && amazonWaiting(v, row, ctx.switchFrom)
  if (pill === 'receipt') {
    const key: Key = amazon ? 'expenses.hint.amazon' : p.net.required ? 'expenses.hint.receiptNet' : p.bookable ? 'expenses.hint.receiptTick' : 'expenses.hint.receipt'
    return at('needs', 'receipt', pillChip, withProblem(p, [warn(key)], 'receipt'))
  }
  const photo = photoHint(p)
  if (pill === 'unknown') {
    // „So buchen“ waits for its tap; without one, the accounts still missing come first
    const key: Key = photo && (p.bookable || p.photoSplit?.kind === 'offer') ? photo
      : p.bookable ? 'expenses.hint.unknownSet'
      : amazon ? 'expenses.hint.amazon'
      : !(p.askable && ctx.claudeReady) ? 'expenses.hint.unknownNoAi'
      : v.ai?.outdated ? 'expenses.ai.note.outdated'
      : row.ai_error ? 'expenses.hint.aiFailed'
      : 'expenses.hint.unknown'
    return at('needs', 'unknown', pillChip, withProblem(p, [warn(key)], 'unknown'))
  }
  // pill === 'review' (the pills before are all placed above)
  const parts = p.ai ? unsureParts(p) : []
  const held = p.prepared?.holds[0]
  const first: HintPart = p.photoWaits ? warn('expenses.hint.photoWaits')
    : held && p.photoSplit?.kind !== 'offer' ? { text: { raw: held.text }, tone: 'warn' }
    : photo ? warn(photo)
    : p.ai ? parts.length ? warn('expenses.hint.reviewAiUnsure', { parts: parts.map(x => ({ key: PART_KEY[x] })) }) : warn('expenses.hint.reviewAi')
    : v.kind === 'expense' && receiptDoubt(row as MatchedTransaction) ? warn('expenses.hint.reviewReceipt')
    : hasRuleFact(row.match_note) ? warn('expenses.hint.reviewRule')
    : warn('expenses.hint.review')
  return at('needs', 'review', pillChip, withProblem(p, [first], 'review'))
}

// ─── The ⚠ marker of a „Bereit“ row (§5.1) ──────────────────────────────────────

// The notes the page words itself (moved here from ExpenseLines NOTE_TEXT)
export const NOTE_KEY: Partial<Record<NoteKind, Key>> = {
  outdated: 'expenses.ai.note.outdated', unreadable: 'expenses.ai.note.unreadable', belegNet: 'expenses.ai.note.belegNet',
  skipped: 'expenses.ai.note.skipped', handReceipt: 'expenses.ai.note.handReceipt', noText: 'expenses.ai.note.noText',
  listsMissing: 'expenses.ai.note.listsMissing',
}

/**
 * The warnings a „Bereit“ row's marker counts and its tooltip lists: the page's own note for the
 * line (`pageHint`: ExpenseLines `hints[line_key]`), each ⚠ part of the row's note (a
 * Buchungsregel's fact check, a Beleg by hand, a Beleg without text, any other ⚠), and the
 * non-blocking problems but the empty Rechnungsdatum (its field says it).
 */
export function warnNotes(p: Pick<PlaceLine, 'row' | 'problems'>, pageHint?: string | null): Text[] {
  const out: Text[] = pageHint ? [{ raw: pageHint }] : []
  for (const part of noteParts(p.row.match_note)) {
    const kind = noteKind(part)
    if (kind === 'warn' || kind === 'ruleFact') out.push({ raw: part })
    else if (kind === 'handReceipt' || kind === 'noText') out.push({ key: NOTE_KEY[kind]! })
  }
  for (const pr of p.problems) if (!pr.blocking && pr.code !== 'invoice_date_missing') out.push({ raw: pr.message })
  return out
}

// ─── Order and pinning (§3.1 notes) ─────────────────────────────────────────────

type Sortable = Pick<Place, 'group' | 'rank' | 'date' | 'id'>
// „Braucht dich“ by rank, then date (oldest first); „Bereit“ by date; „Erledigt“ by sub-group, then date
export const placeOrder = (a: Sortable, b: Sortable): number =>
  GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.rank - b.rank || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
  || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
export const sortPlaces = <P extends Sortable>(places: readonly P[]): P[] => [...places].sort(placeOrder)

export type Pin = { group: Group; rank: number; status: Place['status'] }

/**
 * Pinning: a held line (the open row; one Gmail, Claude or a Beleg read works on) keeps the group
 * and rank it had when it was first held, until it is no longer held — never in „Erledigt“ once
 * it can be booked, and never past a change of its status: booked, skipped or opened again, it
 * leaves its pin at once (and is pinned where it stands now while still held). `pins`: the pins
 * of the render before (ExpenseLines keeps them in state). `moved`: the lines that leave their
 * pinned group now (for the sr-only announcement), with the pin they leave.
 */
export function holdPlaces<P extends Place>(places: readonly P[], held: ReadonlySet<string>, pins: Readonly<Record<string, Pin>>): {
  shown: P[]; pins: Record<string, Pin>; moved: { id: string; group: Group; from: Pin }[]
} {
  const next: Record<string, Pin> = {}
  const moved: { id: string; group: Group; from: Pin }[] = []
  const shown = places.map(pl => {
    const pin = pins[pl.id]
    const keep = held.has(pl.id) ? pin ?? { group: pl.group, rank: pl.rank, status: pl.status } : null
    if (keep && keep.status === pl.status && !(keep.group === 'done' && pl.bookable)) {
      next[pl.id] = keep
      return keep.group === pl.group && keep.rank === pl.rank ? pl : { ...pl, group: keep.group, rank: keep.rank }
    }
    if (pin && pin.group !== pl.group) moved.push({ id: pl.id, group: pl.group, from: pin })
    // let go of its pin while still held: pinned where it stands now
    if (keep) next[pl.id] = { group: pl.group, rank: pl.rank, status: pl.status }
    return pl
  })
  return { shown, pins: next, moved }
}

// The row after a place in its group as shown (a row that left it: after where it stood), else null
export function nextInGroup(shown: readonly Sortable[], at: Sortable): string | null {
  return shown.find(pl => pl.group === at.group && pl.id !== at.id && placeOrder(at, pl) < 0)?.id ?? null
}

// The same pins (ExpenseLines sets them in render only when they changed)
export const samePins = (a: Readonly<Record<string, Pin>>, b: Readonly<Record<string, Pin>>): boolean => {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(k => Object.prototype.hasOwnProperty.call(b, k) && a[k].group === b[k].group && a[k].rank === b[k].rank && a[k].status === b[k].status)
}

// The „Erledigt“ sub-group a shown place stands in: its own kind, else (held there with another
// kind) the pinned rank's
export const doneGroupOf = (pl: Pick<Place, 'group' | 'kind' | 'rank'>): DoneKind | null =>
  pl.group !== 'done' ? null : (DONE_ORDER as readonly string[]).includes(pl.kind) ? pl.kind as DoneKind : DONE_ORDER[pl.rank] ?? 'notHere'

// ─── Summary (§4) ───────────────────────────────────────────────────────────────

export type Summary = {
  needs: number; ready: number; done: number; booked: number; total: number
  doneBy: Record<DoneKind, number>
  headline: Text
  sub: Text
  doneLine: Text[]
  aria: Text
}

const DONE_LINE_KEY: Record<DoneKind, Key> = {
  booked: 'expenses.done.booked', beforeSwitch: 'expenses.done.bookmatic', inBookamat: 'expenses.done.inBookamat',
  skipped: 'expenses.done.skipped', notHere: 'expenses.done.notHere',
}
const plural = (count: number, one: Key, other: Key): Text => ({ key: count === 1 ? one : other, params: { count } })

/**
 * The summary block of the shown (held) places, so its numbers, the group headers and the badge
 * agree. `file`: a statement file is loaded (else only open lines of earlier statements);
 * `noSwitch`: no switch-over date — never „Alles erledigt“ then.
 */
export function summaryOf(places: readonly Pick<Place, 'group' | 'kind' | 'rank'>[], opts: { file: boolean; noSwitch?: boolean }): Summary {
  const doneBy: Record<DoneKind, number> = { inBookamat: 0, booked: 0, skipped: 0, notHere: 0, beforeSwitch: 0 }
  let needs = 0
  let ready = 0
  for (const pl of places) {
    if (pl.group === 'needs') needs++
    else if (pl.group === 'ready') ready++
    else doneBy[doneGroupOf(pl) ?? 'notHere']++
  }
  const done = places.length - needs - ready
  const booked = doneBy.booked
  return {
    needs, ready, done, booked, total: places.length, doneBy,
    headline: needs ? plural(needs, 'expenses.sum.needsOne', 'expenses.sum.needsOther')
      : opts.noSwitch ? { key: 'expenses.sum.noSwitch' }
      : ready ? plural(ready, 'expenses.sum.readyOne', 'expenses.sum.readyOther')
      : { key: 'expenses.sum.allDone' },
    sub: opts.file ? { key: 'expenses.sum.of', params: { done, total: places.length } } : { key: 'expenses.sum.openOnly' },
    doneLine: DONE_LINE_ORDER.filter(k => doneBy[k] > 0).map(k => ({ key: DONE_LINE_KEY[k], params: { count: doneBy[k] } })),
    aria: { key: 'expenses.sum.aria', params: { booked, other: done - booked, ready, needs: plural(needs, 'expenses.sum.ariaNeedsOne', 'expenses.sum.ariaNeedsOther') } },
  }
}

// ─── Ergebnis (§7.2) ────────────────────────────────────────────────────────────

// lib/mcp/actions/book-expenses.ts UNSETTLED_CODES, word for word (a test pins the two): a
// booking Bookamat has or may have that the line does not record — not „nicht gebucht“
export const UNSETTLED_CODES: ReadonlySet<string> = new Set(['db_write', 'unconfirmed'])

type ErrorResult = Extract<LineResult, { status: 'error' }>
export const unsettled = (r: LineResult): boolean => r.status === 'error' && !!r.code && UNSETTLED_CODES.has(r.code)

export type ResultHead = { tone: 'ok' | 'mixed' | 'none'; parts: Text[] }

export function resultHead(items: readonly LineResult[]): ResultHead {
  const booked = items.filter(r => r.status === 'booked').length
  const open = items.filter(unsettled).length
  const failed = items.filter(r => r.status === 'duplicate' || (r.status === 'error' && !unsettled(r))).length
  const openPart: Text[] = open ? [{ key: 'expenses.result.openPart', params: { count: open } }] : []
  // „Nichts gebucht · {n} Zeilen“: the lines not booked (§7.2 {f}) — not those left out, nor those
  // Bookamat may hold (openPart says them)
  if (!booked) return { tone: 'none', parts: [failed ? plural(failed, 'expenses.result.noneOne', 'expenses.result.none') : { key: 'expenses.result.noneBare' }, ...openPart] }
  if (!failed && !open) return { tone: 'ok', parts: [{ key: 'expenses.result.all', params: { count: booked } }] }
  return { tone: 'mixed', parts: [failed ? { key: 'expenses.result.mixed', params: { booked, failed } } : { key: 'expenses.result.all', params: { count: booked } }, ...openPart] }
}

export type FailureGroup = {
  // 'noTime', a code with its reason, or the text itself
  key: string
  reason: Text
  ids: string[]
  // „Die {n} wieder ankreuzen“: the lines of a „Keine Zeit mehr“ group that can be booked now and
  // are not ticked (empty: no button)
  retick: string[]
}

/**
 * The errors of a booking, by reason (§7.2 (1)): „Keine Zeit mehr“ once for 'timeout' and
 * 'receipt_no_time'; a Beleg's with its reason as the page words it (`worded`: ExpenseLines
 * resultError, kept there); the problems by the first blocking one, short; any other by its text.
 * Not the unsettled ones (UNSETTLED_CODES: their own list), nor duplicates (section 2).
 * `now`: whether a line can be booked now and whether it is ticked.
 */
export function groupFailures(
  items: readonly LineResult[],
  worded: (r: ErrorResult) => string,
  now: (id: string) => { bookable: boolean; checked: boolean } | null,
  kindOf: (id: string) => { kind: LineView['kind']; year: number } | null,
): FailureGroup[] {
  const groups = new Map<string, FailureGroup>()
  for (const r of items) {
    if (r.status !== 'error' || unsettled(r)) continue
    let key: string
    let reason: Text
    if (r.code && OUT_OF_TIME_CODES.has(r.code)) { key = 'noTime'; reason = { key: 'expenses.result.noTime' } }
    else if (r.code === 'problems' && blockingProblems(r.problems).length) {
      const k = kindOf(r.id)
      reason = shortProblem(blockingProblems(r.problems)[0], k?.kind ?? 'expense', k?.year ?? 0)
      key = `problems:${JSON.stringify(reason)}`
    } else { reason = { raw: worded(r) }; key = `text:${(reason as { raw: string }).raw}` }
    const g = groups.get(key) ?? { key, reason, ids: [], retick: [] }
    g.ids.push(r.id)
    const n = now(r.id)
    if (key === 'noTime' && n?.bookable && !n.checked) g.retick.push(r.id)
    groups.set(key, g)
  }
  return [...groups.values()]
}

export type NoteGroup = { text: string; ids: string[] }

// A booking's corrections and Belege not attached, each text once with its lines (§7.2 (4));
// its ISO dates set aside, so „… Zahlungsdatum JJJJ-MM-TT eingesetzt …“ on several lines is one
export const withoutDates = (text: string): string => text.replace(/\s*\d{4}-\d{2}-\d{2}/g, '')

export function groupCorrections(items: readonly LineResult[]): { corrections: NoteGroup[]; receiptErrors: NoteGroup[] } {
  const add = (m: Map<string, NoteGroup>, text: string, id: string) => {
    const g = m.get(text) ?? { text, ids: [] }
    if (!g.ids.includes(id)) g.ids.push(id)
    m.set(text, g)
  }
  const corrections = new Map<string, NoteGroup>()
  const receiptErrors = new Map<string, NoteGroup>()
  for (const r of items) {
    if (r.status !== 'booked') continue
    for (const c of r.corrections) add(corrections, withoutDates(c), r.id)
    if (r.receiptError) add(receiptErrors, withoutDates(r.receiptError), r.id)
  }
  return { corrections: [...corrections.values()], receiptErrors: [...receiptErrors.values()] }
}

// ─── „Erledigt“ and the open row (§3.2, §6) ─────────────────────────────────────

export const doneKind = (pl: Pick<Place, 'group' | 'kind'>): DoneKind | null =>
  pl.group === 'done' && (DONE_ORDER as readonly string[]).includes(pl.kind) ? pl.kind as DoneKind : null

// „Alle {count} überspringen…“ (Q2): the open lines of „Vor dem … · bucht Bookmatic“
export const beforeSwitchIds = (places: readonly Pick<Place, 'id' | 'group' | 'kind'>[]): string[] =>
  places.filter(pl => pl.group === 'done' && pl.kind === 'beforeSwitch').map(pl => pl.id)

// An „Erledigt“ row's okay line (§6)
export function okayOf(p: PlaceLine, pl: Pick<Place, 'group' | 'kind'>, ctx: Pick<PlaceCtx, 'switchFrom' | 'day'>): Text[] {
  const { v, dup } = p
  switch (doneKind(pl)) {
    case 'booked': return v.booking ? [{ key: 'expenses.okay.booked', params: { id: v.booking.booking_id } }] : []
    case 'inBookamat': return dup ? [{ key: 'expenses.okay.inBookamat', params: { title: dup.title, date: ctx.day(dup.date), id: dup.id } }] : []
    case 'beforeSwitch': return [
      { key: 'expenses.okay.bookmatic', params: { date: ctx.day(ctx.switchFrom!) } },
      ...(dup ? [{ key: dup.certain ? 'expenses.okay.bookmaticFound' : 'expenses.okay.bookmaticSimilar', params: { title: dup.title, date: ctx.day(dup.date), id: dup.id } } as Text] : []),
    ]
    case 'notHere': return [{ raw: v.madoDocument ?? (p.refund ? p.row.match_note ?? p.refund : v.gate ?? '') }]
    case 'skipped': return [{ key: 'expenses.okay.skipped' }]
    default: return []
  }
}

type ErrorOrDuplicate = Extract<LineResult, { status: 'error' | 'duplicate' }>
export type TodoItem =
  | { kind: 'attachLater'; bookingId: string }
  // Job 2: „So buchen: Speisen …“, or why the photo's rates are not offered
  | { kind: 'photoSplit'; split: PhotoSplit }
  // Prepared on the phone: all that keeps the line from being ticked, in the server's words
  | { kind: 'phone'; holds: Prepared['holds'] }
  // A photo under „Belege“ may be this line's (line-state.ts heldForPhoto)
  | { kind: 'photoWaits' }
  // Paid 1.–15. January, perhaps December's (line-state.ts `fifteen`): `moveTo` its 31.12., where it can be
  // moved there
  | { kind: 'fifteen'; text: Text; moveTo: string | null }
  // the last booking's error (worded by ExpenseLines resultError)
  | { kind: 'notBooked'; result: Extract<LineResult, { status: 'error' }> }
  | { kind: 'pending' }
  | { kind: 'checkFailed'; error: string }
  // „Evtl. gebucht“, or the last booking found it: „Bookamat hat „{title}“ am {date} (#{id})“
  | { kind: 'dup'; dup: DuplicateInfo }
  | { kind: 'currency'; currency: string }
  | { kind: 'invalid' }
  | { kind: 'choice' }
  // `box`: D15's „☐ Ohne Beleg buchen ⓘ“; `tickWithout`: „oder ankreuzen und ohne Beleg buchen“;
  // `amazon`: waits for the Amazon Beleg; `unsure`: „Unsicher, ob ein Beleg nötig ist“; `gmail`: what
  // the Gmail search said (its ⚠ note part, in full); `none`: the search found nothing at all
  | { kind: 'receipt'; box: boolean; tickWithout: boolean; amazon: boolean; unsure: boolean; gmail: string | null; none: boolean }
  // `field`: 'split' for a split line's problem (its fold opens)
  | { kind: 'problem'; problem: BookingProblem; short: Text; field: ProblemField | null }
  // `capped`: Claude's failed asks in a row once Mado no longer asks by itself, else null
  | { kind: 'unknown'; lead: Text; ask: boolean; capped: number | null }
  // why Claude's last ask failed (row.ai_error)
  | { kind: 'aiError'; text: Text }
  | { kind: 'reviewAi'; parts: UncertainPart[] }
  // a receipt doubt's or a Buchungsregel's fact check (D20): the ⚠ note in full
  | { kind: 'reviewNote'; note: string }

/**
 * The open row's „Zu tun“ (§6 item 2), in this order, for a line in „Braucht dich“ only (none
 * elsewhere): each says what is missing; the page puts its fix next to it. Read from the line's
 * own place now, not the one it is held in (`shown`: the row as shown — none in „Erledigt“'s
 * layout): a row held in „Bereit“ that can no longer be booked lists why.
 */
export function needsOf(p: PlaceLine, shown: Pick<Place, 'group'>, ctx: PlaceCtx): TodoItem[] {
  const pl = placeOf(p, ctx)
  if (shown.group === 'done' || pl.group !== 'needs') return []
  const { v, row, pill } = p
  if (pl.kind === 'attachLater') return [{ kind: 'attachLater', bookingId: v.booking!.booking_id }]
  const out: TodoItem[] = []
  if (p.photoSplit && booksHere(p)) out.push({ kind: 'photoSplit', split: p.photoSplit })
  if (p.prepared?.holds.length && booksHere(p)) out.push({ kind: 'phone', holds: p.prepared.holds })
  if (p.photoWaits && booksHere(p)) out.push({ kind: 'photoWaits' })
  if (p.fifteen) {
    const { paid, invoice, december, moveTo } = p.fifteen
    const key: Key = !moveTo ? 'expenses.fifteen.vat' : december ? 'expenses.fifteen.december' : 'expenses.fifteen.regular'
    out.push({ kind: 'fifteen', text: { key, params: { paid: ctx.day(paid), year: yearBefore(p.fifteen), ...(invoice ? { invoice: ctx.day(invoice) } : {}) } }, moveTo })
  }
  const last: ErrorOrDuplicate | null = lastResultOf(p, ctx)
  if (last?.status === 'error') out.push({ kind: 'notBooked', result: last })
  if (p.pendingLine) out.push({ kind: 'pending' })
  if (pill === 'failed') out.push({ kind: 'checkFailed', error: row.duplicate_check_failed ?? '' })
  if (last?.status === 'duplicate') out.push({ kind: 'dup', dup: last.existing })
  else if (p.dup && pill === 'possible') out.push({ kind: 'dup', dup: p.dup })
  if (pl.kind === 'currency') out.push({ kind: 'currency', currency: lineCurrency(p) })
  if (p.invalid) out.push({ kind: 'invalid' })
  if (pill === 'choice') out.push({ kind: 'choice' })
  const amazon = ctx.claudeReady && amazonWaiting(v, row, ctx.switchFrom)
  const receiptFailed = last?.status === 'error' && last.code === 'receipt_unavailable'
  if (v.kind === 'expense' && v.line.status === 'open' && !p.pendingLine
    && (pill === 'receipt' || p.net.required || amazon || receiptFailed || (!!p.typed.no_receipt && !receiptAttached(v)))) {
    const box = p.net.applies && !receiptAttached(v)
    const gmail = noteParts(row.match_note).find(x => noteKind(x) === 'warn' && isGmailSearchNote(x)) ?? null
    const search = v.line.receipt_search
    const none = !gmail && !!search && search.origin !== 'hand' && !search.chosen && !search.candidates?.length && !search.failed?.length
      && !(row as MatchedTransaction).gmail_candidates?.length
    out.push({ kind: 'receipt', box, tickWithout: !box && p.bookable && !receiptAttached(v), amazon, unsure: openUnsure(p).receipt, gmail, none })
  }
  // A line Mado does not book (another currency, an attempt before the switch-over) asks for no field, nor
  // does one being read again for another year: its row says so
  for (const pr of booksHere(p) && !p.rereads ? blockingProblems(p.problems) : []) {
    if (pill === 'unknown' && pr.code && ACCOUNTS_MISSING.has(pr.code)) continue
    out.push({ kind: 'problem', problem: pr, short: shortProblem(pr, v.kind, p.year), field: pr.line != null ? 'split' : problemField(pr.code, v.kind) })
  }
  if (pill === 'unknown') {
    const lead: Text = v.ai?.outdated ? { key: 'expenses.ai.note.outdated' }
      : v.ai ? { key: 'expenses.ai.noAnswer' }
      : { key: v.kind === 'expense' ? 'expenses.ai.none' : 'expenses.ai.noneCredit' }
    out.push({ kind: 'unknown', lead, ask: p.askable && ctx.claudeReady, capped: askCapped(v.ai) ? v.ai?.attempts ?? 0 : null })
  }
  if (row.ai_error) {
    const key = NOTE_KEY[noteKind(row.ai_error)]
    out.push({ kind: 'aiError', text: key ? { key } : { raw: row.ai_error } })
  }
  if (pill === 'review') {
    if (p.ai) out.push({ kind: 'reviewAi', parts: unsureParts(p) })
    else if (!p.prepared) {
      const note = noteParts(row.match_note).find(x => noteKind(x) === 'ruleFact' || (noteKind(x) === 'warn' && v.kind === 'expense' && receiptDoubt(row as MatchedTransaction)))
      if (note) out.push({ kind: 'reviewNote', note })
    }
  }
  return out
}

// The fold „✓ 3 gebucht · #101–#103“, „✓ 1 gebucht · #101“: no `ids` when the bookings' numbers don't follow each other
export function bookedRange(items: readonly LineResult[]): { count: number; ids: string | null } | null {
  const ids = items.flatMap(r => (r.status === 'booked' ? [Number(r.bookingId)] : [])).filter(Number.isFinite).sort((a, b) => a - b)
  if (!ids.length) return null
  const first = ids[0], last = ids[ids.length - 1]
  return { count: ids.length, ids: first === last ? `#${first}` : last - first + 1 === ids.length ? `#${first}–#${last}` : null }
}
