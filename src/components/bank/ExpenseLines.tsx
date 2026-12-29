'use client'

// The lines booked straight into Bookamat (PR 9a): the statement's debits („Ausgaben“) and the
// credits that pay no invoice („Andere Gutschriften“). Each line as the Analyse made it, with
// what the owner sets on it — the rule among those that fit, the accounts and VAT, the dates,
// split lines, a Beleg —, saved as it changes. The booking each line would make is built and
// checked here with the server's own engine (lib/expenses), and its fingerprint goes with the
// line when it is booked: the server books it only as shown. Only „Bereit“ lines are ticked on
// their own; the server checks every line again. A debit's receipt is searched in Gmail (PR 9b):
// on „In Gmail suchen“, and by itself for the lines from the switch-over date on (decision D11);
// what the search found and did not attach is listed with „Vorschau“ and „Anhängen“, and the Beleg a
// line has (from Gmail or uploaded by hand) opens with „Ansehen“, as Mado keeps it. A line no
// Buchungsregel books gets Claude's suggestion (PR 9c): on „KI fragen“, and for a debit by itself
// once its Gmail search is over (decision D14); never ticked on its own. Both run by themselves
// only after a statement was uploaded on this visit (`auto`), never on a plain visit, and never
// on the line the owner has open or an edit of theirs not saved yet. A line Claude is asked about
// is locked — no tick, no „Trotzdem buchen“, no booking — until the lines are read again with
// its answer, and a tick never outlives the answer it was given under. Such a debit on a business
// Steuerkonto needs its Beleg or the owner's „ohne Beleg“ (D15), and can become a Buchungsregel.
// D23: a PDF uploaded on a debit is read (Claude reads it, „Beleg lesen“ again), and a line read on
// this visit is asked about again once Claude's answer is outdated by it; several PDFs dropped at
// once („Belege ablegen“, ReceiptDrop) go to the debits they belong to, „N buchen“ waiting meanwhile.
// Job 2: the card receipts prepared on the phone are read, matched and attached once the lines are here,
// before Gmail is searched and Claude asked (lib/expenses/phone-run.ts); what the owner entered there
// shows in the line's fields (`review`), and is never saved as an edit of the line (`typed`).
// D24: „N buchen“ sends the lines a request had no time for again by itself (bookInTurns).
// Redesign (2/5): the lines stand in „Braucht dich“, „Bereit zum Buchen“ and „Erledigt“ as
// lib/expenses/line-place.ts places them, under a summary; a row Gmail, Claude or a Beleg read works
// on, and the row open, keep their place until that is over (pinning); the tab's badge gets the counts.
// Redesign (4/5): „N buchen“ in a bar at the bottom while a line is ticked or a booking runs; the
// booking's outcome in the Ergebnis card (BookResult) under the summary.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, BookmarkPlus, Check, ChevronRight, Eye, FileSearch, Info, Loader2, Mail, Paperclip, Plus, Sparkles, Trash2, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button, buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { Select } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import RuleFromRowPanel from './RuleFromRowPanel'
import ReceiptDrop, { type InboxChanges } from './ReceiptDrop'
import ExpenseRow from './ExpenseRow'
import LinesSummary from './LinesSummary'
import BookResult from './BookResult'
import { createClient } from '@/lib/supabase/client'
import { useT } from '@/lib/i18n/client'
import { n, type DictKey, type TFn } from '@/lib/i18n'
import { apiErrorMessage, uploadErrorMessage } from '@/lib/api-errors'
import { formatDate, formatMoney } from '@/lib/utils/document'
import { oneByOne } from '@/lib/utils/one-by-one'
import type { BankLineHandRead, BankLineReview, BankLineSplit } from '@/types'
import type { GmailCandidate } from '@/lib/expenses/types'
import { bankInvoice, gmailAttachable, gmailCandidateLine, gmailPreviewable } from '@/lib/expenses/receipt-match'
import { handPdfLike, handReadable, handReadOf, handReceipt, onlyFailed } from '@/lib/expenses/receipt-state'
import { inboxName, isCardPhoto, isPdfFile, isPhotoFile, type DropResponse } from '@/lib/expenses/drop-match'
import { prepareReceiptFile } from '@/lib/expenses/receipt-image'
import { bookedPrivately } from '@/lib/expenses/ai-answer'
import { lineAtRate, reviewWithField, splitOnLine, TIP_LINE } from '@/lib/expenses/photo-split'
import { phoneRuns, PhoneRequestError, type PhoneRunStep } from '@/lib/expenses/phone-run'
import { entryOf } from '@/lib/expenses/receipt-data'
import { noteOfSplit } from '@/lib/expenses/hand-receipt'
import type { LineView } from '@/lib/expenses/statement'
import type { LineResult } from '@/lib/expenses/book'
import type { InboxPhoto } from '@/lib/expenses/receipt-data'
import type { MatchAnswer } from '@/lib/expenses/photo-match'
import type { ClassifyLineResult } from '@/lib/expenses/classify'
import type { AiIncomeRowSuggestion, AiSuggestion, BookamatAccount, BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction } from '@/lib/expenses/types'
import { resolveExpenseDefaults, resolveIncomeDefaults, type AccountLookup } from '@/lib/expenses/row-defaults'
import { linkedTaxAccounts, purchasePool } from '@/lib/expenses/tax-accounts'
import { allowedRates, AT_VAT_RATES } from '@/lib/expenses/vat-origin'
import { payloadFingerprint } from '@/lib/expenses/fingerprint'
import { setExpenseOwner, type ExpenseOwner } from '@/lib/expenses/owner'
import { parseReview } from '@/lib/expenses/review'
import { amazonWaiting, askCapped, autoAskDue, noteKind, noteLines, noteParts, ownerDecided, receiptAttached, rereadDue, type NoteKind } from '@/lib/expenses/ai-page'
import { accountsErrorText, dateBack, fieldUnsure, heldForPhoto, lineOnPage, receiptUnsure, wholeUnsure, type LinePill, type UnsureField } from '@/lib/expenses/line-state'
import { rateStillOpen, ruleFromRow, ruleFromRowFits, type RuleDraft } from '@/lib/expenses/rule-from-row'
import {
  bookInTurns, copyRefused, gmailHeld, localReviewShown, orphanAsks, photoKey, sameReview, tickOf, ASK_FLIGHT_MS, GMAIL_FLIGHT_MS, type GmailFlight, type Tick,
} from '@/lib/expenses/statement-page'
import {
  beforeSwitchIds, bookAnywayDue, doneGroupOf, foundText, head, holdPlaces, needsOf, nextInGroup, okayOf, placeOf, problemField, resultHead, reviewKey, samePins, say, shortProblem, sortPlaces, summaryOf, warnNotes,
  DONE_LINE_ORDER, DONE_ORDER, NOTE_KEY,
  type ChipTone, type DoneKind, type Group, type LineCounts, type Pin, type Place, type PlaceCtx, type ProblemField, type ResultLabel, type TodoItem,
} from '@/lib/expenses/line-place'

interface Props {
  kind: 'expense' | 'bank_income'
  lines: LineView[]
  accounts: Record<number, BookamatAccounts>
  accountsErrors: Record<number, string>
  owner: ExpenseOwner
  // A note per line key the page knows (a credit the „Einnahmen“ tab suggests for an invoice)
  hints?: Record<string, string>
  // Reads the lines again; resolves once they are there — false: they could not be read
  onChanged: () => Promise<boolean>
  // A Beleg removed from a line lies in the inbox of „Belege ablegen“ again: the page counts it
  // (`inboxChanges`), since a credit's Beleg goes there too and only the debits' list shows it. null:
  // the phone's photos went from there to their lines
  onReceiptBack: (lineId: string | null) => void
  inboxChanges: InboxChanges
  // Debits only (PR 9b): whether Mado may read Gmail (gmail.readonly granted), whether Claude can
  // read what it finds (ANTHROPIC_API_KEY), and the switch-over date from which it searches by itself
  gmail?: { read: boolean; reader: boolean; switchFrom: string | null }
  // PR 9c: whether Claude can be asked for a line's accounts (ANTHROPIC_API_KEY); not given: asked,
  // and the route says
  claude?: boolean
  // Debits only: a statement was uploaded on this visit — Gmail is searched and Claude asked by
  // themselves (D11, D14); without one, only on a click
  auto?: boolean
  // The switch-over date (StatementView.switchFrom), for both lists: the lines before it stand in
  // „Erledigt › Vor dem … · bucht Bookmatic“
  switchOver?: string | null
  // The page's notices, under the summary (a failed reload, no switch-over date, lines not read)
  notices?: React.ReactNode
  // The tab's badge: the list's counts while it is shown, null once it is gone
  onCounts?: (counts: LineCounts | null) => void
}

// Searches running at a time (each one line's request, up to 60 s)
const SEARCHES_AT_ONCE = 2
// The lines searched by themselves while the page is open: never twice, whatever re-renders or
// remounts the list
const AUTO_TRIED = new Set<string>()
// The automatic searches sent whose end the list that sent them has not seen (a list drawn again
// meanwhile never sees it): Claude waits for each until the lines show its search, or its time is
// over — so a remount keeps „search, then ask“
const GMAIL_IN_FLIGHT = new Map<string, GmailFlight>()
// The asks to Claude a list did not live to see end (it was drawn again — a new upload, the file
// removed — while they ran; lib/expenses/statement-page.ts orphanAsks): the list drawn since reads
// the lines again once they have ended, at the latest once their time is over, and asks none again
const ORPHAN_ASKS = orphanAsks({
  now: () => Date.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
})
// The runs over the phone's card receipts, one at a time whatever remounts the list, and how long the
// page waits for one of their requests: the routes' maxDuration (60 s) and a margin
const PHONE_RUNS = phoneRuns()
const PHONE_REQUEST_MS = 70_000
// Claude asked by itself (PR 9c, decision D14): one line at a time (each one request, up to 60 s;
// the owner's „go easy“ under Bookamat's limit of one request at a time), and the lines asked about
// while the page is open — never twice, whatever re-renders or remounts the list
const ASKS_AT_ONCE = 1
const AUTO_ASKED = new Set<string>()
// D23: the lines asked again after Mado read their Beleg, each once per read (`${id}@${receipt_search.at}`)
const REREAD_ASKED = new Set<string>()
const rereadKey = (v: LineView) => `${v.line.id}@${v.line.receipt_search?.at ?? ''}`
// D23: why a Beleg by hand was not read, as the chip says it
const NOT_READ_KEY: Record<NonNullable<BankLineHandRead['unread']>, DictKey> = {
  not_pdf: 'expenses.receiptNotRead.notPdf', too_large: 'expenses.receiptNotRead.tooLarge', image_too_large: 'expenses.receiptNotRead.imageTooLarge',
  pages: 'expenses.receiptNotRead.pages', failed: 'expenses.receiptNotRead.failed',
}
// The read route's refusals the page's own read after an upload leaves unsaid: the button stays
const QUIET_READ_CODES = new Set(['not_readable', 'not_hand'])
// A refusal of the classify route that says the page's view of the line is old: read again
const STALE_CODES = new Set(['line_booked', 'line_skipped', 'line_pending', 'line_changed', 'rule_row', 'mado_document', 'invoice_payment'])
// The classify route's refusals the page words itself: another ask holds the line (another tab;
// its claim lasts 90 s), and the owner's UID is not set in Einstellungen (no line is asked until it is)
const AI_IN_PROGRESS = 'ai_in_progress'
const UID_MISSING = 'uid_missing'
// A booking's results the page words itself: the Beleg the line needs is not there (or not a file
// bookamat keeps), the storage failed to give it (D24), or no time was left to post and attach it
// — nothing was posted either way. `why`: with the result's `reason`
const RESULT_TEXT = new Map<string, { text: DictKey; why?: DictKey }>([
  ['receipt_unavailable', { text: 'expenses.resultReceiptUnavailable', why: 'expenses.resultReceiptUnavailableWhy' }],
  ['receipt_load_failed', { text: 'expenses.resultReceiptLoadFailed', why: 'expenses.resultReceiptLoadFailedWhy' }],
  ['receipt_no_time', { text: 'expenses.resultReceiptNoTime' }],
])


// A line's state (lib/expenses/line-state.ts lineOnPage)
type Pill = LinePill

const PILL_CLS: Record<Pill, string> = {
  ready: 'text-blue-700 bg-blue-100 dark:bg-blue-950 dark:text-blue-300',
  booked: 'text-green-700 bg-green-100 dark:bg-green-950 dark:text-green-300',
  receipt: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  choice: 'text-blue-700 bg-blue-100 dark:bg-blue-950 dark:text-blue-300',
  review: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  possible: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  pending: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  duplicate: 'text-red-700 bg-red-100 dark:bg-red-950 dark:text-red-300',
  failed: 'text-red-700 bg-red-100 dark:bg-red-950 dark:text-red-300',
  blocked: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-300',
  unknown: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-300',
  skipped: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-400',
}
// „Erledigt“: chips are text only, grey, or green for „Gebucht #id“
const CHIP_DONE = 'text-neutral-500 dark:text-neutral-400'
const CHIP_DONE_BOOKED = 'text-green-700 dark:text-green-400'
const chipCls = (tone: ChipTone): string => (tone === 'done' ? CHIP_DONE : tone === 'doneBooked' ? CHIP_DONE_BOOKED : PILL_CLS[tone])
const GROUP_KEY: Record<Group, DictKey> = { needs: 'expenses.group.needs', ready: 'expenses.group.ready', done: 'expenses.group.done' }
// A group's count by its name (legible in light: neutral-400 on white is too faint)
const COUNT_CLS = 'text-neutral-500 dark:text-neutral-400'
const GROUP_DOT: Record<Group, string> = { needs: 'bg-amber-500', ready: 'bg-blue-500', done: 'bg-neutral-400 dark:bg-neutral-500' }
const DONE_HEAD: Record<DoneKind, DictKey> = {
  inBookamat: 'expenses.doneHead.inBookamat', booked: 'expenses.pill.booked', skipped: 'expenses.pill.skipped',
  notHere: 'expenses.doneHead.notHere', beforeSwitch: 'expenses.doneHead.beforeSwitch',
}
// Rows an „Erledigt“ sub-group shows before „{count} weitere anzeigen“
const DONE_ROWS = 8
// No page notes: one object for every render (a new `{}` would place every line again)
const NO_HINTS: Record<string, string> = {}
// The ids a state record marks
const idsOn = (r: Record<string, boolean>): string[] => Object.keys(r).filter(k => r[k])
// A field's label: its words muted, never the value under it (a Select or Input keeps the text colour)
const LABEL_CLS = 'text-neutral-500 dark:text-neutral-400'
const CHECKBOX_CLS = 'h-4 w-4 shrink-0 rounded border-neutral-300 dark:border-neutral-600 accent-blue-500 disabled:opacity-40'
const UNSURE_CLS = 'inline-block text-[10px] leading-none px-1.5 py-0.5 rounded-full font-medium text-amber-800 bg-amber-100 dark:bg-amber-950 dark:text-amber-300'
// How each note the page knows is shown (its words: lib/expenses/line-place.ts NOTE_KEY)
const NOTE_TONE: Record<NoteKind, 'warn' | 'error' | 'info'> = {
  outdated: 'warn', unreadable: 'warn', belegNet: 'warn', skipped: 'warn', handReceipt: 'warn', noText: 'warn', listsMissing: 'error', ruleFact: 'warn', warn: 'warn', info: 'info',
}
// The open row (redesign 3/5): the label of the field a problem names, for „{Feld} eintragen ↓“, and
// the fields chosen from a list („{Feld} wählen ↓“; the others are typed)
const FIELD_LABEL: Record<ProblemField, DictKey> = {
  vatin: 'expenses.vatin', cost_account_id: 'expenses.costAccount', purchasetax_account_id: 'expenses.taxAccount', tax_percent: 'expenses.rate',
  deductibility_amount_percent: 'expenses.baAmount', deductibility_tax_percent: 'expenses.baTax', date: 'expenses.bookingDate',
  date_invoice: 'expenses.invoiceDate', split: 'expenses.details.more', revenue_account_id: 'expenses.revenueAccount',
  vat_account_id: 'expenses.vatAccount', vat_percent: 'expenses.rate',
}
// A phone gives an account's select the whole row (two columns cut its name)
const ACCOUNT_CELL = 'max-sm:col-span-2'
const PICK_FIELDS: ReadonlySet<ProblemField> = new Set<ProblemField>(['cost_account_id', 'purchasetax_account_id', 'tax_percent', 'revenue_account_id', 'vat_account_id', 'vat_percent'])
// A field a problem names: its control ringed in the problem's tone (the split editor: the whole block)
const FIELD_RING: Record<'error' | 'warn', string> = {
  error: '[&_input]:border-red-500 [&_select]:border-red-500 [&_input]:ring-1 [&_select]:ring-1 [&_input]:ring-red-500 [&_select]:ring-red-500',
  warn: '[&_input]:border-amber-500 [&_select]:border-amber-500 [&_input]:ring-1 [&_select]:ring-1 [&_input]:ring-amber-500 [&_select]:ring-amber-500',
}
const SPLIT_RING: Record<'error' | 'warn', string> = {
  error: 'rounded-md p-2 -m-2 ring-2 ring-red-500/60',
  warn: 'rounded-md p-2 -m-2 ring-2 ring-amber-500/60',
}
const NOTE_CLS: Record<'error' | 'warn' | 'info', string> = {
  error: 'text-red-600 dark:text-red-400',
  warn: 'text-amber-700 dark:text-amber-400',
  info: 'text-neutral-500 dark:text-neutral-400',
}
// „Zu tun“: an item's number, red where something is wrong, else amber
const TODO_RED: ReadonlySet<TodoItem['kind']> = new Set<TodoItem['kind']>(['notBooked', 'checkFailed', 'invalid', 'problem', 'aiError'])
const TODO_NUM_CLS = 'mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums'
// A fold's header: one toggle; buttons sit beside it, never inside. The toggle is as wide as its title
// (flex-auto, not a basis of 0): buttons that do not fit beside it go below it, never over it. Its
// title and „Unsicher“ wrap under each other where even they do not fit (FOLD_TITLE_CLS); the peek
// takes what room is left and adds none (FOLD_PEEK_CLS)
const FOLD_HEAD_CLS = 'flex min-w-0 flex-auto items-center gap-2 text-left text-sm rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800'
const FOLD_TITLE_CLS = 'flex flex-wrap items-center gap-x-2 gap-y-1'
const FOLD_PEEK_CLS = 'hidden sm:block min-w-0 flex-1 truncate contain-inline-size text-neutral-500 dark:text-neutral-400'
// A phone (down to 268 px): a small button in the open row wraps its words rather than stick out of the
// row. Small ones only: a default button („Passt — ankreuzen“) keeps its 40 px touch height
const PHONE_BUTTONS_CLS = 'max-sm:[&_[data-slot=button][data-size=sm]]:h-auto max-sm:[&_[data-slot=button][data-size=sm]]:min-h-7 max-sm:[&_[data-slot=button][data-size=sm]]:py-1 max-sm:[&_[data-slot=button][data-size=sm]]:shrink max-sm:[&_[data-slot=button][data-size=sm]]:whitespace-normal'
const FOLD_BOX_CLS = 'rounded-lg border border-neutral-200 dark:border-neutral-800'
// While a book bar shows: what the keyboard focuses or a scroll brings into view stays above it (and
// above a phone's tab bar); counted, as both lists may show one
const BAR_PADDING = ['scroll-pb-[calc(8rem+env(safe-area-inset-bottom))]', 'md:scroll-pb-20']
let barsShown = 0
// The folds of an open row, each open or closed while the page is open
type FoldKey = 'ai' | 'notes' | 'more' | 'done' | 'rules' | 'hint'
const SAVE_DELAY_MS = 600
// Lines per booking request: each request stays well inside the server's time
const BOOK_CHUNK = 15
// Codes the app words itself; the expense routes' own refusals come worded in `error`
const GENERIC_CODES = new Set(['invalid_request', 'invalid_json', 'unauthorized', 'mfa_required', 'sign_in_unchecked', 'settings_missing', 'database', 'not_found', 'server_error', 'invalid_status'])

const lookup = (list?: BookamatAccount[] | null): AccountLookup => {
  const m = new Map((list ?? []).map(a => [a.id, a]))
  return id => m.get(id)
}
const safeName = (name: string) => name.replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_').slice(-120) || 'beleg'

async function failText(t: TFn, res: Response | null): Promise<string> {
  if (!res) return t('messages.network')
  const body = await res.json().catch(() => ({})) as { error?: unknown; code?: unknown }
  const code = typeof body.code === 'string' ? body.code : ''
  if (typeof body.error === 'string' && body.error && !GENERIC_CODES.has(code) && !/^MI0\d\d$/.test(code)) return body.error
  return apiErrorMessage(t, body)
}

// The record without these keys (itself when it has none of them)
function without<T>(record: Record<string, T>, ids: readonly string[]): Record<string, T> {
  if (!ids.some(id => id in record)) return record
  const next = { ...record }
  for (const id of ids) delete next[id]
  return next
}

// Saving as the owner types: each line's latest review after a short pause, one save after the
// other per line (a later one never overtaken by an earlier); before a booking every line whose
// latest review is not saved yet is sent again, and the booking waits for all of them. What is
// not saved when the list goes away is sent on its way out. Which lines hold an edit not saved
// yet (`unsaved`: one waiting, failed, or one the server would refuse — `hold`), and when each
// line's last save was stored (`savedAt`, the line's updated_at the save answered with).
function useAutosave(save: (id: string, review: BankLineReview) => Promise<string | null>) {
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const latest = useRef<Record<string, BankLineReview>>({})
  const typed = useRef<Record<string, BankLineReview>>({})
  const version = useRef<Record<string, number>>({})
  const saved = useRef<Record<string, number>>({})
  const chain = useRef<Record<string, Promise<boolean>>>({})
  const invalid = useRef(new Set<string>())
  const gone = useRef(false)
  const [unsaved, setUnsaved] = useState<Record<string, true>>({})
  const [savedAt, setSavedAt] = useState<Record<string, string>>({})

  // Read where state is too late (a request about to be sent)
  const isUnsaved = useCallback((id: string): boolean =>
    invalid.current.has(id) || (saved.current[id] ?? 0) < (version.current[id] ?? 0), [])
  const mark = useCallback((id: string) => {
    const on = isUnsaved(id)
    setUnsaved(s => (!!s[id] === on ? s : on ? { ...s, [id]: true } : without(s, [id])))
  }, [isUnsaved])

  const run = useCallback((id: string): Promise<boolean> => {
    const v = version.current[id] ?? 0
    const next = (chain.current[id] ?? Promise.resolve(true)).then(() => save(id, latest.current[id])).then(at => {
      if (at !== null) {
        saved.current[id] = Math.max(saved.current[id] ?? 0, v)
        setSavedAt(s => ({ ...s, [id]: at }))
      }
      mark(id)
      return at !== null
    })
    chain.current[id] = next
    return next
  }, [save, mark])

  const queue = useCallback((id: string, review: BankLineReview) => {
    latest.current[id] = typed.current[id] = review
    version.current[id] = (version.current[id] ?? 0) + 1
    invalid.current.delete(id)
    mark(id)
    clearTimeout(timers.current[id])
    timers.current[id] = setTimeout(() => { delete timers.current[id]; void run(id) }, SAVE_DELAY_MS)
  }, [run, mark])

  // The line's review saved now: whether it could be, whatever else is set meanwhile (saved after it)
  const saveNow = useCallback((id: string): Promise<boolean> => {
    clearTimeout(timers.current[id])
    delete timers.current[id]
    return run(id)
  }, [run])

  // An edit the server would refuse (lib/expenses/review.ts parseReview): never sent, the line
  // unsaved until the owner corrects it
  const hold = useCallback((id: string, review: BankLineReview) => {
    typed.current[id] = review
    invalid.current.add(id)
    mark(id)
  }, [mark])

  // The given lines' changes saved now: the ids whose latest change could not be saved
  const flush = useCallback(async (ids: readonly string[]): Promise<string[]> => {
    for (const id of ids) {
      if (!timers.current[id]) continue
      clearTimeout(timers.current[id])
      delete timers.current[id]
    }
    const dirty = ids.filter(id => (saved.current[id] ?? 0) < (version.current[id] ?? 0))
    await Promise.all(dirty.map(run))
    return ids.filter(id => (saved.current[id] ?? 0) < (version.current[id] ?? 0))
  }, [run])

  useEffect(() => {
    const pending = timers.current
    const versions = version.current
    const done = saved.current
    const reviews = latest.current
    gone.current = false
    return () => {
      gone.current = true
      for (const timer of Object.values(pending)) clearTimeout(timer)
      for (const id of Object.keys(versions)) {
        if ((done[id] ?? 0) >= (versions[id] ?? 0)) continue
        void fetch(`/api/bank-lines/${id}`, { method: 'PATCH', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ review: reviews[id] }) }).catch(() => {})
      }
    }
  }, [])

  // The review the owner last made of a line — also one the server would refuse, which `latest` never is —,
  // read where state is too late; none once the list is gone
  const latestOf = useCallback((id: string): BankLineReview | null => (gone.current ? null : typed.current[id] ?? null), [])

  return { queue, saveNow, hold, flush, isUnsaved, unsaved, savedAt, latestOf }
}

export default function ExpenseLines({ kind, lines, accounts, accountsErrors, owner, hints = NO_HINTS, onChanged, onReceiptBack, inboxChanges, gmail, claude, auto = false, switchOver, notices, onCounts }: Props) {
  const { t, lang } = useT()
  // The owner's own copy of each line's review they changed here (shown while it is newer than the
  // lines as read: localReviewShown), and their ticks, each with the Claude answer it was given under
  const [reviews, setReviews] = useState<Record<string, BankLineReview>>({})
  const [selection, setSelection] = useState<Record<string, Tick>>({})
  // The line open in the editor (one at a time); the same for a request about to be sent
  const [open, setOpen] = useState<string | null>(null)
  const openRef = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  // „N buchen“ running (book() only): its button says „Buchen…“, and the bar stays while it runs
  const [booking, setBooking] = useState(false)
  // The last booking's results; `reloaded`: the lines were read again after it, `seen`: each line's
  // updated_at as read then — a line edited since no longer stands as „Nicht gebucht“ (line-place.ts);
  // `closed`: its card hidden (✕, or the next booking running), the rows keep their place
  const [results, setResults] = useState<{
    items: LineResult[]; labels: Record<string, ResultLabel>; reloaded: boolean; unread?: boolean; seen: Record<string, string> | null; reviewed?: Record<string, string>; closed: boolean
  } | null>(null)
  // D24: how many lines „N buchen“ sends again by itself right now (a request had no time for them)
  const [continuing, setContinuing] = useState<number | null>(null)
  const [saving, setSaving] = useState<Record<string, 'saving' | 'saved' | 'failed'>>({})
  const [forget, setForget] = useState<LineView | null>(null)
  const [forceDiscard, setForceDiscard] = useState<LineView | null>(null)
  // The lines whose Gmail search is running; Gmail found unreadable (a grant without gmail.readonly)
  const [searching, setSearching] = useState<Record<string, boolean>>({})
  const [gmailBlocked, setGmailBlocked] = useState(false)
  // PR 9c: the lines Claude is being asked about — from the ask until the lines are read again with
  // its answer (their editor locked, not ticked); Claude found not set up by a request; the owner's
  // UID found missing in Einstellungen by a request (Claude is not asked by itself any more, and
  // the list says why once); what the list last said to a screen reader
  const [asking, setAsking] = useState<Record<string, boolean>>({})
  const [claudeMissing, setClaudeMissing] = useState(false)
  const [uidMissing, setUidMissing] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  // The Buchungsregel drafted from a line („Als Buchungsregel speichern“; `n` counts the drafts, so
  // „Neu laden“ starts the panel over), and where the focus goes back to: the button, else the
  // line's editor (one editor is open at a time)
  const [ruleDraft, setRuleDraft] = useState<{ id: string; draft: RuleDraft; n: number } | null>(null)
  const ruleButton = useRef<HTMLButtonElement>(null)
  const editorBox = useRef<HTMLDivElement>(null)
  // The lines whose automatic Gmail search is due or running: Claude is asked about them after it
  const gmailWait = useRef(new Set<string>())
  // The reading again planned for when a search an earlier list sent must be over
  const flightReload = useRef<ReturnType<typeof setTimeout> | null>(null)
  // This list's asks to Claude still running, and when each is over at the latest
  const asksRunning = useRef(new Map<string, number>())
  // Claude asked by itself (D14): the lines waiting, the requests running, the lines answered (or
  // found changed) and still locked until the lines are read again, how many were answered, when
  // the lines were last read again, the reading again planned
  // D23: the lines being asked about now (D14 and a re-read never ask one twice) and the re-read
  // asks among them, by their REREAD_ASKED key
  const asks = useRef({
    queue: [] as string[], running: 0, settling: [] as string[], answered: 0, lastReload: 0, reload: null as ReturnType<typeof setTimeout> | null,
    current: new Set<string>(), reread: new Map<string, string>(),
  })
  // D23: the lines whose Beleg by hand is being read (`reading`, and for a request about to be
  // sent), and those read on this visit — asked again once their answer is outdated
  const [reading, setReading] = useState<Record<string, boolean>>({})
  const readingRef = useRef(new Set<string>())
  const readThisVisit = useRef(new Set<string>())
  // D23: PDFs dropped („Belege ablegen“) being assigned: „N buchen“ waits (critic 9)
  const [dropping, setDropping] = useState(false)
  // Job 2: how far the run over the phone's card receipts is (none for the credits, nor without
  // Claude's reader or the switch-over date): Gmail, Claude and „N buchen“ wait for 'done' (a line
  // booked before takes no photo any more), „Belege ablegen“ only while it attaches; what it did, to
  // say, and the lines a photo still waits for. `runWaits`: what waits for a booking or a drop to end;
  // `phoneRan`: the list's life it ran in
  const [phoneRun, setPhoneRun] = useState<PhoneRunStep>(kind === 'expense' && gmail?.reader && gmail.switchFrom ? 'waiting' : 'done')
  const [phoneSaid, setPhoneSaid] = useState<{ count: number; error: string | null } | null>(null)
  const [photoWaits, setPhotoWaits] = useState<ReadonlySet<string>>(new Set())
  const runHeld = useRef(false)
  const runWaits = useRef<(() => void)[]>([])
  const phoneRan = useRef<AbortSignal | null>(null)
  // „Alle {count} überspringen…“: the lines its dialog asks about; the „Erledigt“ sub-groups shown whole
  const [skipAllIds, setSkipAllIds] = useState<string[] | null>(null)
  const [doneMore, setDoneMore] = useState<Partial<Record<DoneKind, boolean>>>({})
  // The open row's folds by line (redesign 3/5): Claude's, „Hinweise“, „Beschreibung, Aufteilung“,
  // „Erledigt“'s one fold, the other rules that fit, the „ohne Beleg“ hint
  const [folds, setFolds] = useState<Record<string, Partial<Record<FoldKey, boolean>>>>({})
  // Aborted when the list leaves the page: its searches stop
  const alive = useRef(new AbortController())
  const plural = (count: number, one: DictKey, other: DictKey) => n(count, t(one, { count }), t(other, { count }))
  const money = (amount: number) => formatMoney(amount, 'EUR', lang)
  const plainNumber = (x: number, digits = 0) => new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'de-AT', { minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(x)
  // The switch-over date: the page's, for both lists (a credit's list has no `gmail`)
  const switchDate = switchOver ?? gmail?.switchFrom ?? null

  // The owner's details from Einstellungen: the owner's UID is never a counterparty's (the server
  // does the same with the same settings)
  setExpenseOwner(owner)

  // ─── Saving what the owner sets ────────────────────────────────────────────

  // The line's review saved: when it was stored (the line's updated_at; '' if the answer did not
  // say), null when it was not
  const save = useCallback(async (id: string, review: BankLineReview): Promise<string | null> => {
    setSaving(s => ({ ...s, [id]: 'saving' }))
    const res = await fetch(`/api/bank-lines/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ review }) }).catch(() => null)
    if (res?.ok) {
      setSaving(s => ({ ...s, [id]: 'saved' }))
      const body = await res.json().catch(() => null) as { updated_at?: unknown } | null
      return typeof body?.updated_at === 'string' ? body.updated_at : ''
    }
    setSaving(s => ({ ...s, [id]: 'failed' }))
    toast.error(t('expenses.saveFailed', { error: await failText(t, res) }))
    return null
  }, [t])
  const autosave = useAutosave(save)
  const { unsaved, savedAt, isUnsaved, flush: flushSaves, queue: queueSave, hold: holdSave, saveNow, latestOf } = autosave

  // The review the line shows: the owner's copy while it holds an edit not saved yet, while it is
  // the review as read once saved as the server saves it (what they are typing stays as typed:
  // „Adobe “ is not cut to „Adobe“ by a reading), and until the lines are read again after its last
  // save; then the line's as read — another tab's change made since is never covered by an old copy
  const reviewOf = useCallback((v: LineView): BankLineReview => {
    const local = reviews[v.line.id]
    return local && localReviewShown({ unsaved: !!unsaved[v.line.id], savedAt: savedAt[v.line.id], same: sameReview(local, v.line.review) }, v.line.updated_at)
      ? local : v.line.review ?? {}
  }, [reviews, unsaved, savedAt])
  // The lines as read again after a booking: what each line was then, as read and as the owner set it
  // here (an edit since, saved or not, is newer: „Trotzdem buchen“ included)
  if (results?.reloaded && !results.seen) {
    setResults({ ...results, seen: Object.fromEntries(lines.map(l => [l.line.id, l.line.updated_at])), reviewed: Object.fromEntries(lines.map(l => [l.line.id, reviewKey(reviewOf(l))])) })
  }

  // Each line's booking as it would be posted, and what stops it (lib/expenses/line-state.ts: the
  // rules Claude's batches keep to as well)
  const prepared = useMemo(() => lines.map(v => heldForPhoto(lineOnPage(v, reviewOf(v), year => accounts[year] ?? null, year =>
    accountsErrors[year] ? accountsErrorText(t, year, accountsErrors[year]) : t('expenses.yearLoading', { year })), photoWaits)),
  [lines, reviewOf, accounts, accountsErrors, photoWaits, t])

  type Prepared = (typeof prepared)[number]
  // A line Gmail is searched for, Claude is asked about (until the lines are read again with
  // the answer) or whose Beleg is being read (D23): no tick, no „Trotzdem buchen“, no booking
  const lineBusy = (id: string) => !!searching[id] || !!asking[id] || !!reading[id]
  // The lines whose Buchungsdatum went back (readInYear): not ticked by themselves until the owner sets one again
  const [wentBack, setWentBack] = useState<Record<string, true>>({})
  // The owner's tick counts only under the Claude answer and the photo it was given under (one that
  // came since drops it), and not for a question asked since; else the line is ticked as the page
  // ticks it: „Bereit“ and bookable
  const isChecked = (p: Prepared) => p.bookable && !lineBusy(p.v.line.id) && (tickOf(selection[p.v.line.id], p.v.ai?.at, photoKey(p.v.line), !!p.fifteen) ?? (p.ticked && !wentBack[p.v.line.id]))
  const chosen = prepared.filter(isChecked)
  // Every tick and untick the owner gives, with the answer, the photo and the question the line shows now
  const tickLines = (on: boolean, lineViews: readonly LineView[]) => setSelection(s => ({
    ...s, ...Object.fromEntries(lineViews.map(v => [v.line.id, { on, ai: v.ai?.at ?? null, photo: photoKey(v.line), asked: prepared.some(p => p.v.line.id === v.line.id && !!p.fifteen) }])),
  }))
  // The line open in the editor, also for a request about to be sent
  const toggleOpen = (id: string) => {
    const next = open === id ? null : id
    openRef.current = next
    setOpen(next)
  }
  // A row opened from elsewhere (the Ergebnis card): kept as toggleOpen keeps it (D14 leaves it alone)
  const openLine = (id: string) => {
    openRef.current = id
    setOpen(id)
  }

  // The owner's copy of a line's review, shown and saved
  const setReview = useCallback((id: string, review: BankLineReview) => {
    setReviews(r => ({ ...r, [id]: review }))
    const stored = parseReview(review)
    if (stored) queueSave(id, stored)
    else holdSave(id, review)
  }, [queueSave, holdSave])
  const setOverride = (p: Prepared, key: string, value: string | null) => {
    setReview(p.v.line.id, reviewWithField(p.typed, key, value))
    if (key === 'date') setWentBack(s => without(s, [p.v.line.id]))
  }

  // A line whose Buchungsdatum lies in another year than it was read for (`rereads`) is read again with that year's
  // accounts, whatever set the date: one reading for all that wait, as each asks Bookamat ten times. Not saved, or
  // not read: the date goes back to the one it was read with (line-state.ts dateBack), and its tick is gone
  const readAgain = useMemo(() => oneByOne(onChanged), [onChanged])
  const linesNow = useRef(lines)
  useEffect(() => { linesNow.current = lines }, [lines])
  const inYear = useRef(new Set<string>())
  const [yearsRead, setYearsRead] = useState(0)
  const readInYear = useCallback(async (id: string, stored: BankLineReview) => {
    const saved = await saveNow(id)
    const v = saved && await readAgain() ? undefined : linesNow.current.find(x => x.line.id === id)
    const back = v && dateBack(latestOf(id), stored, v.line.review)
    if (back) {
      setReview(id, back)
      setSelection(s => (s[id]?.on ? without(s, [id]) : s))
      setWentBack(s => ({ ...s, [id]: true }))
      if (saved) toast.error(t('expenses.dateNotSet'))
    }
    inYear.current.delete(id)
    setYearsRead(x => x + 1)
  }, [saveNow, readAgain, latestOf, setReview, t])
  useEffect(() => {
    for (const p of prepared) {
      if (!p.rereads || inYear.current.has(p.v.line.id)) continue
      inYear.current.add(p.v.line.id)
      void readInYear(p.v.line.id, p.stored)
    }
  }, [prepared, yearsRead, readInYear])

  async function post(path: string, body?: unknown): Promise<boolean> {
    const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => null)
    if (res?.ok) return true
    toast.error(await failText(t, res))
    return false
  }

  // The PATCH's answer (null: none came), a failure said
  async function patchRes(id: string, body: unknown): Promise<Response | null> {
    const res = await fetch(`/api/bank-lines/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    if (!res?.ok) toast.error(await failText(t, res))
    return res
  }
  const patch = async (id: string, body: unknown): Promise<boolean> => !!(await patchRes(id, body))?.ok

  // The lines acted on saved first; a change that cannot be saved stops what was asked, and the
  // line is named
  async function saved(ids: readonly string[]): Promise<boolean> {
    const invalid = prepared.filter(p => ids.includes(p.v.line.id) && p.invalid)
    const left = await autosave.flush(ids.filter(id => !invalid.some(p => p.v.line.id === id)))
    const names = [...invalid.map(p => p.v.line.id), ...left].map(id => {
      const p = prepared.find(x => x.v.line.id === id)
      return p ? `„${p.payload.title || p.row.transaction.counterparty || '—'}“` : id
    })
    if (!names.length) return true
    toast.error(t('expenses.unsavedLines', { lines: names.join(', ') }))
    return false
  }

  // The rule picked among those that fit, saved as every edit is (so the copy shown is the one
  // saved), then the lines read again: the row is built with it
  async function pickRuleFor(p: Prepared, ruleId: string) {
    setBusy(true)
    setReview(p.v.line.id, { ...p.typed, rule_id: ruleId })
    if (await saved([p.v.line.id])) await onChanged()
    setBusy(false)
  }

  async function setStatus(p: Prepared, status: 'open' | 'skipped') {
    setBusy(true)
    if (await saved([p.v.line.id]) && await patch(p.v.line.id, { status })) await onChanged()
    setBusy(false)
  }

  // „Alle {count} überspringen…“ (Q2): the lines before the switch-over, Bookmatic's, skipped one
  // after the other as „Überspringen“ skips one — each saved first (a line whose edit cannot be
  // saved is left, the others skipped), one toast naming those not skipped with why, the lines read
  // again once. A line Gmail, Claude or a read works on is left (and not counted).
  async function skipAll(ids: readonly string[]) {
    const todo = ids.filter(id => !lineBusy(id))
    const nameOf = (id: string) => {
      const p = prepared.find(x => x.v.line.id === id)
      return p ? `„${p.payload.title || p.row.transaction.counterparty || '—'}“` : id
    }
    setBusy(true)
    const invalid = new Set(prepared.filter(p => todo.includes(p.v.line.id) && p.invalid).map(p => p.v.line.id))
    const unsavedIds = new Set([...invalid, ...await autosave.flush(todo.filter(id => !invalid.has(id)))])
    const failed: string[] = [...unsavedIds].map(id => `${nameOf(id)} (${t('expenses.skipAllUnsaved')})`)
    for (const id of todo) {
      if (unsavedIds.has(id)) continue
      const res = await fetch(`/api/bank-lines/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'skipped' }) }).catch(() => null)
      if (!res?.ok) failed.push(`${nameOf(id)} (${await failText(t, res)})`)
    }
    if (failed.length) toast.error(t('expenses.skipAllFailed', { lines: failed.join(', ') }))
    await onChanged()
    setSkipAllIds(null)
    setBusy(false)
    // The button is gone with its lines: the focus goes to „Erledigt“ (after the dialog gave it back)
    requestAnimationFrame(() => (document.getElementById(`done-${kind}`) ?? document.getElementById(`group-needs-${kind}`))?.focus())
  }

  // The line saved as the owner answered it, and ticked — but where its year is still asked („Noch für
  // 2026?“) the tick comes with that answer
  function saveAndTick(v: LineView, review: BankLineReview) {
    setReview(v.line.id, review)
    if (!lineOnPage(v, review, year => accounts[year] ?? null, String).fifteen) tickLines(true, [v])
  }

  // „Trotzdem buchen“: the booking said not to be this payment, and the line ticked — never while
  // Gmail is searched for it or Claude is asked about it
  function ackDuplicate(lineId: string, bookingId: number) {
    const v = lines.find(l => l.line.id === lineId)
    if (!v || lineBusy(lineId)) return
    const review = reviewOf(v)
    saveAndTick(v, { ...review, ack_duplicate_ids: [...new Set([...(review.ack_duplicate_ids ?? []), bookingId])] })
  }

  // „So buchen“ (Job 2): the photo's lines as the line's split, with the photo they are of
  // (`split_from`), and the line ticked — never while Gmail, Claude or a read works on it
  function bookAsRead(p: Prepared) {
    const id = p.v.line.id
    if (p.photoSplit?.kind !== 'offer' || lineBusy(id)) return
    saveAndTick(p.v, { ...p.typed, lines: p.photoSplit.lines, split_from: p.photoSplit.sha256, split_edited: undefined })
    // The button goes with the offer: the focus stays in the row
    requestAnimationFrame(() => editorBox.current?.focus({ preventScroll: true }))
  }

  // The 15-day question answered: the Buchungsdatum is the owner's from here on (line-state.ts). The buttons
  // go with it: the focus stays in the row
  function answerYear(p: Prepared, date: string) {
    if (lineBusy(p.v.line.id)) return
    setOverride(p, 'date', date)
    requestAnimationFrame(() => editorBox.current?.focus({ preventScroll: true }))
  }

  // D23: a name of its own (never over another copy), never in place of another Beleg (the server
  // refuses it, a tab from before that one came); a PDF or photo (JPEG, PNG) on an open debit Mado
  // books is read by itself — not one booked on a Privatentnahme only (its „Beleg lesen“ stays). A
  // tick given before the Beleg was there goes, here and wherever else one comes: it may change what
  // is booked. Job 2: a photo too large for the reader is made smaller first
  async function uploadReceipt(p: Prepared, picked: File) {
    setBusy(true)
    const { file, failed } = await prepareReceiptFile(picked)
    if (file.size > 15 * 1024 * 1024) { setBusy(false); toast.error(t('expenses.receiptTooLarge')); return }
    const id = p.v.line.id
    const path = `${id}/hand-${crypto.randomUUID().slice(0, 8)}-${safeName(file.name)}`
    const bucket = createClient().storage.from('receipts')
    const { error } = await bucket.upload(path, file, { upsert: false, contentType: file.type || undefined })
    let attached = false
    if (error) toast.error(t('expenses.receiptFailed', { error: uploadErrorMessage(t, error) }))
    else if (!await saved([id])) await bucket.remove([path])
    else {
      // One from Gmail the row dropped gives way to it
      const res = await patchRes(id, { receipt: { path, name: file.name }, ...(p.v.receiptDropped ? { receipt_seen: p.v.line.receipt_path } : {}) })
      attached = !!res?.ok
      if (attached) setSelection(s => without(s, [id]))
      if (attached && failed) toast.warning(t('expenses.receiptShrinkFailed'))
      // D23 review: the copy goes only on a refusal; no answer or a 5xx may have set it on the
      // line — it stays, and the line read again shows which Beleg it has
      if (!attached && copyRefused(res)) await bucket.remove([path])
      else await onChanged()
    }
    setBusy(false)
    if (attached && (isPdfFile(file) || isPhotoFile(file)) && gmail?.reader && p.v.line.status === 'open' && !p.pendingLine && !p.v.gate && !p.v.madoDocument
      && !bookedPrivately(p.row as MatchedTransaction, p.typed, p.lists)) void readReceipt(id, { auto: true })
  }

  // D23: „Beleg lesen“, and the read after an upload (`auto`: a refusal of the line is left
  // unsaid, the button stays); the lines read again after it
  async function readReceipt(id: string, opts: { auto?: boolean } = {}) {
    if (readingRef.current.has(id)) return
    readingRef.current.add(id)
    setReading(s => ({ ...s, [id]: true }))
    const res = await fetch(`/api/bank-lines/${id}/receipt/read`, { method: 'POST' }).catch(() => null)
    const body = res ? await res.clone().json().catch(() => ({})) as { code?: unknown; also_on?: unknown } : {}
    if (!res?.ok) {
      if (!(opts.auto && typeof body.code === 'string' && QUIET_READ_CODES.has(body.code))) toast.error(await failText(t, res))
    } else {
      if (typeof body.also_on === 'string' && body.also_on) toast.info(t('expenses.receiptAlsoOn', { line: body.also_on }))
      readThisVisit.current.add(id)
      setSelection(s => without(s, [id]))
    }
    if (!alive.current.signal.aborted) await onChanged()
    readingRef.current.delete(id)
    setReading(s => without(s, [id]))
  }

  // „Beleg entfernen“: one by hand goes back into the inbox, where only „Verwerfen“ deletes it (the
  // server's step, lib/expenses/receipt-back.ts); the path this page shows says which Beleg is meant
  async function removeReceipt(p: Prepared) {
    const id = p.v.line.id
    const seen = p.v.line.receipt_path
    if (!seen) return
    setBusy(true)
    const res = await saved([id]) ? await patchRes(id, { receipt: null, receipt_seen: seen }) : null
    if (res?.ok) {
      const { back } = await res.json().catch(() => ({})) as { back?: unknown }
      setSelection(s => without(s, [id]))
      if (typeof back === 'string') toast.success(isCardPhoto(back) ? t('expenses.receiptBackPhoto') : t('expenses.receiptBack', { file: inboxName(back) }))
      onReceiptBack(id)
      await onChanged()
    }
    setBusy(false)
  }

  async function book() {
    const now = chosen
    if (!now.length) return
    // What the results name, as it is now: the lines leave the list once booked
    const labels = Object.fromEntries(now.map(p => [p.v.line.id, { date: p.v.line.booked_on, booked: p.payload.date, amount: Number(p.v.line.amount), title: p.payload.title || p.row.transaction.counterparty || '—' }]))
    setBusy(true)
    setBooking(true)
    // The last card goes; its lines keep their place until the new results are there
    setResults(r => r && { ...r, closed: true })
    if (!await saved(now.map(p => p.v.line.id))) { setBusy(false); setBooking(false); return }
    const entries = now.map(p => ({ id: p.v.line.id, fingerprint: payloadFingerprint(p.payload) }))
    // D24: the lines a request had no time for go again by themselves (bookInTurns), each line's
    // last result shown
    const { items } = await bookInTurns(entries, async lines => {
      const res = await fetch('/api/bank-lines/book', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lines }) }).catch(() => null)
      if (!res?.ok) {
        toast.error(t('expenses.bookFailed', { error: await failText(t, res) }))
        return null
      }
      const body = await res.json().catch(() => null) as { results?: LineResult[] } | null
      return body?.results ?? []
    }, { chunk: BOOK_CHUNK, onContinue: setContinuing })
    setContinuing(null)
    setResults({ items, labels, reloaded: false, seen: null, closed: false })
    // The card mounts with its words: a screen reader hears the outcome here
    if (items.length) setAnnouncement(resultHead(items).parts.map(x => say(t, x)).join(' · '))
    setSelection({})
    const read = await onChanged()
    setResults(r => r && { ...r, reloaded: true, unread: !read })
    setBusy(false)
    setBooking(false)
    // The card in view, its head focused (the bar and its button are gone when nothing is ticked)
    requestAnimationFrame(() => {
      document.getElementById(`book-result-${kind}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      document.getElementById(`book-result-${kind}-head`)?.focus({ preventScroll: true })
    })
  }

  async function forgetBooking(v: LineView) {
    setBusy(true)
    const ok = await post(`/api/bank-lines/${v.line.id}/forget`)
    setForget(null)
    if (ok) await onChanged()
    setBusy(false)
  }

  async function discardAttempt(v: LineView, force = false) {
    setBusy(true)
    const res = await fetch(`/api/bank-lines/${v.line.id}/discard${force ? '?force=1' : ''}`, { method: 'POST' }).catch(() => null)
    setForceDiscard(null)
    if (res?.ok) await onChanged()
    else {
      const body = res ? await res.clone().json().catch(() => ({})) as { error?: string } : {}
      toast.error(await failText(t, res))
      // Two bookings Mado cannot tell apart: the owner looks in Bookamat and decides
      if (!force && typeof body.error === 'string' && body.error.includes('nicht eindeutig')) setForceDiscard(v)
    }
    setBusy(false)
  }

  // ─── Receipts from Gmail (PR 9b) ───────────────────────────────────────────

  // One request per line, two at a time. Every line of the batch is marked (and its receipt
  // locked) until its turn has passed; the lines are read again after a search found something
  // (at most every 15 s while the batch runs, and once at its end). Leaving the page stops the
  // batch. `byItself`: the search after an upload (the server takes only lines from the
  // switch-over date on, never searched before), each line with its last search (`from`,
  // receipt_search.at): from the moment its request is sent until this list sees it end, the line
  // is held for Claude (GMAIL_IN_FLIGHT) — a list drawn again meanwhile waits for it too. A grant
  // without gmail.readonly stops it and says so.
  const searchGmail = useCallback(async (ids: readonly string[], byItself: boolean, from: Readonly<Record<string, string | null>> = {}) => {
    const queue = [...ids]
    const signal = alive.current.signal
    let changed = false
    let lastReload = Date.now()
    setSearching(s => ({ ...s, ...Object.fromEntries(ids.map(id => [id, true])) }))
    // A line's turn is over: Claude may be asked about it (PR 9c)
    const done = (id: string) => {
      gmailWait.current.delete(id)
      setSearching(s => ({ ...s, [id]: false }))
    }
    const worker = async () => {
      for (let id = queue.shift(); id && !signal.aborted; id = queue.shift()) {
        if (byItself) GMAIL_IN_FLIGHT.set(id, { from: from[id] ?? null, until: Date.now() + GMAIL_FLIGHT_MS })
        const res = await fetch(`/api/bank-lines/${id}/receipts`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: byItself }), signal,
        }).catch(() => null)
        // The list left: the request may still run on the server, the line stays held
        if (signal.aborted) return
        GMAIL_IN_FLIGHT.delete(id)
        done(id)
        const body = res ? await res.clone().json().catch(() => ({})) as { status?: string; reason?: string; code?: string } : {}
        if (res?.ok) {
          if (body.status === 'searched') changed = true
          else if (!byItself && body.reason) toast.info(body.reason)
        } else if (body.code === 'google_reauth') {
          setGmailBlocked(true)
          for (const left of queue.splice(0)) done(left)
        } else {
          // A line changed meanwhile: read again; any other failure said when asked for
          if (res?.status === 409) changed = true
          if (!byItself) toast.error(t('expenses.gmailSearchFailed', { error: await failText(t, res) }))
        }
        if (changed && Date.now() - lastReload > 15_000 && queue.length) {
          changed = false
          lastReload = Date.now()
          await onChanged()
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(SEARCHES_AT_ONCE, ids.length) }, worker))
    // Lines the batch never reached (the list left): searched by themselves only after a statement
    // holding them is uploaded again (D11: never on a plain visit), else on „In Gmail suchen“
    if (signal.aborted) for (const left of queue) AUTO_TRIED.delete(left)
    for (const left of queue) done(left)
    for (const id of ids) gmailWait.current.delete(id)
    if (changed && !signal.aborted) await onChanged()
  }, [onChanged, t])

  // Leaving the page stops the searches it started (each line's request ends on the server); the
  // asks to Claude still running go on without the list (ORPHAN_ASKS)
  useEffect(() => {
    const controller = new AbortController()
    const running = asksRunning.current
    alive.current = controller
    return () => {
      controller.abort()
      if (flightReload.current) clearTimeout(flightReload.current)
      flightReload.current = null
      for (const [id, until] of running) ORPHAN_ASKS.orphan(id, until)
      running.clear()
    }
  }, [])

  // The asks an earlier list did not live to see end: this list reads the lines again once they have
  useEffect(() => ORPHAN_ASKS.attach(() => {
    if (!alive.current.signal.aborted) void onChanged()
  }), [onChanged])

  // By itself, once per line and visit of the page, after a statement was uploaded on this visit
  // (D11: never on a plain visit): the open debits Mado will book — from the switch-over date on,
  // on a business account, in euro — that have no receipt and were never searched, or whose last
  // search only failed; once the phone's receipts are attached
  useEffect(() => {
    if (phoneRun !== 'done' || kind !== 'expense' || !auto || !gmail?.read || !gmail.switchFrom || gmailBlocked) return
    const due = lines.filter(v => v.kind === 'expense' && v.line.status === 'open' && !v.line.bookamat_pending && !v.line.receipt_path
      && !v.gate && !v.madoDocument && String(v.line.booked_on) >= gmail.switchFrom!
      && (!v.line.receipt_search || onlyFailed(v.line.receipt_search)) && !AUTO_TRIED.has(v.line.id))
    if (!due.length) return
    const ids = due.map(v => v.line.id)
    for (const id of ids) {
      AUTO_TRIED.add(id)
      // Claude is asked about the line once its search is over (PR 9c, below)
      gmailWait.current.add(id)
    }
    const from = Object.fromEntries(due.map(v => [v.line.id, v.line.receipt_search?.at ?? null]))
    // Started once this render is done: the batch marks its lines as it begins
    queueMicrotask(() => void searchGmail(ids, true, from))
  }, [phoneRun, kind, auto, lines, gmail, gmailBlocked, searchGmail])

  // ─── Claude's suggestions (PR 9c) ──────────────────────────────────────────

  const claudeReady = claude !== false && !claudeMissing
  const lineLabel = (p: Prepared) => p.payload.title || p.row.transaction.counterparty || '—'

  // ─── Where each line stands (redesign 2/5, lib/expenses/line-place.ts) ─────

  // Each line's group, chip and hint, with the last booking's result for the lines it did not book
  const lastResults = useMemo(() => results ? new Map(results.items.map(r => [r.id, { result: r, seen: results.seen?.[r.id] ?? null, review: results.reviewed?.[r.id] ?? null, unread: results.unread }])) : null, [results])
  const placeCtx = useMemo<PlaceCtx>(() => ({ switchFrom: switchDate, claudeReady, lastResults, pageHints: hints, day: (iso: string) => formatDate(iso, lang) }), [switchDate, claudeReady, lastResults, hints, lang])
  const places = useMemo(() => prepared.map(p => placeOf(p, placeCtx)), [prepared, placeCtx])
  const byId = useMemo(() => new Map(prepared.map(p => [p.v.line.id, p])), [prepared])
  // Pinning: the row open, and a row Gmail, Claude or a Beleg read works on, keep their group and
  // rank until that is over — kept in state, set here only when they changed; a row that leaves its
  // group then is said to a screen reader
  const held = useMemo(() => new Set([...(open ? [open] : []), ...idsOn(searching), ...idsOn(asking), ...idsOn(reading)]), [open, searching, asking, reading])
  const [pinned, setPinned] = useState<Record<string, Pin>>({})
  const hold = useMemo(() => holdPlaces(places, held, pinned), [places, held, pinned])
  // A row that leaves its group while the owner works on it (open, or the focus in it): the focus
  // follows it, or — gone into „Erledigt“ (closed) — goes to the row after it in its old group,
  // else to „Erledigt“; given once the rows are drawn, only if it was lost
  const [moveFocus, setMoveFocus] = useState<{ to: string; n: number } | null>(null)
  if (!samePins(hold.pins, pinned)) {
    setPinned(hold.pins)
    if (hold.moved.length) {
      setAnnouncement(hold.moved.map(m => t('expenses.group.moved', { group: t(GROUP_KEY[m.group]) })).join(' '))
      const active = typeof document === 'undefined' ? null : document.activeElement
      const m = hold.moved.find(x => open === x.id || (!!active && !!document.getElementById(`line-${x.id}`)?.contains(active)))
      const at = m && hold.shown.find(pl => pl.id === m.id)
      if (m && at) {
        const after = nextInGroup(sortPlaces(hold.shown), { id: m.id, date: at.date, group: m.from.group, rank: m.from.rank })
        const to = m.group !== 'done' ? `line-${m.id}-toggle` : after ? `line-${after}-toggle` : `done-${kind}`
        setMoveFocus(f => ({ to, n: (f?.n ?? 0) + 1 }))
      }
    }
  }
  useEffect(() => {
    if (!moveFocus) return
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement
      if (!active || active === document.body) document.getElementById(moveFocus.to)?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [moveFocus])
  const shown = useMemo(() => sortPlaces(hold.shown), [hold])
  // Counted from the rows as shown, so the summary, the group heads and the badge agree
  const summary = useMemo(() => summaryOf(shown, { file: auto, noSwitch: kind === 'expense' && !switchDate }), [shown, auto, kind, switchDate])
  const { needs, ready, done, booked } = summary
  useEffect(() => { onCounts?.({ needs, ready, done, booked }) }, [onCounts, needs, ready, done, booked])
  useEffect(() => () => onCounts?.(null), [onCounts])
  // The book bar shows while lines are ticked or a booking runs
  const barShown = chosen.length > 0 || booking
  useEffect(() => {
    if (!barShown) return
    const root = document.documentElement
    if (barsShown++ === 0) root.classList.add(...BAR_PADDING)
    return () => { if (--barsShown === 0) root.classList.remove(...BAR_PADDING) }
  }, [barShown])
  // The lines Gmail, Claude or a Beleg read works on now (the open row aside)
  const working = held.size - (open && !searching[open] && !asking[open] && !reading[open] ? 1 : 0)

  // ─── The open row (redesign 3/5) ───────────────────────────────────────────

  const fold = (id: string, k: FoldKey, on: boolean) => setFolds(f => ({ ...f, [id]: { ...f[id], [k]: on } }))
  // The row after this one in „Braucht dich“ as shown, else the first other one there
  const nextNeedsId = (id: string): string | null => {
    const ids = shown.filter(pl => pl.group === 'needs').map(pl => pl.id)
    return ids.slice(ids.indexOf(id) + 1).find(x => x !== id) ?? ids.find(x => x !== id) ?? null
  }
  // „Passt — ankreuzen“: the line ticked (ExpenseRow's box would tick it the same way), its row closed
  // — also for D14, which leaves the owner's open line alone (openRef) — and the focus on the next
  // row in „Braucht dich“ (none left: back on this row)
  const looksRight = (p: Prepared) => {
    const next = nextNeedsId(p.v.line.id) ?? p.v.line.id
    tickLines(true, [p.v])
    openRef.current = null
    setOpen(null)
    requestAnimationFrame(() => document.getElementById(`line-${next}-toggle`)?.focus())
  }
  // „{Feld} eintragen ↓“: the field a problem names, in view and focused (a split line's: its fold
  // opened first)
  const jumpTo = (lineId: string, field: ProblemField) => {
    if (field === 'split') fold(lineId, 'more', true)
    requestAnimationFrame(() => {
      const el = document.getElementById(`field-${lineId}-${field}`)
      el?.scrollIntoView({ block: 'center' })
      el?.querySelector<HTMLElement>('input,select,textarea,button')?.focus({ preventScroll: true })
    })
  }

  // A line Claude is asked about is never ticked by an earlier click: the answer changes what it books
  const untick = (id: string) => setSelection(s => without(s, [id]))
  const unlock = useCallback((ids: readonly string[]) => setAsking(s => without(s, ids)), [])
  // The owner's UID is missing in Einstellungen: Claude is not asked by itself any more, the list
  // says why (once, also to a screen reader)
  const noteUidMissing = useCallback(() => {
    setUidMissing(true)
    setAnnouncement(t('expenses.ai.uidMissing'))
  }, [t])

  // The lines the owner has decided themselves (lib/expenses/ai-page.ts ownerDecided): ticked, a
  // field set by hand, split, „ohne Beleg“, its Steuerkonto chosen on the phone — the same for a
  // request about to be sent
  const decided = useMemo(() => new Set(prepared
    .filter(p => ownerDecided(p.typed, tickOf(selection[p.v.line.id], p.v.ai?.at, photoKey(p.v.line), !!p.fifteen) === true) || p.prepared?.accountFound)
    .map(p => p.v.line.id)), [prepared, selection])
  const decidedRef = useRef(decided)
  useEffect(() => { decidedRef.current = decided }, [decided])

  // The line the owner works on or has decided: open in the editor, an edit of theirs not saved yet
  // (or one that cannot be saved), or decided by them. The automatic run leaves it alone — D14 asks
  // Claude only where the owner has not decided yet („KI fragen“ asks all the same) — and comes back
  // to a line once it is closed and saved, if still undecided; read where the run decides, in the
  // effect and as the request is about to go.
  const ownersLine = useCallback((id: string) => openRef.current === id || isUnsaved(id) || decidedRef.current.has(id), [isUnsaved])

  // One ask, not cut off when the list goes: its answer is written all the same, and the list drawn
  // since reads the lines again once it has ended (ORPHAN_ASKS)
  const askLine = useCallback(async (id: string, byItself: boolean): Promise<Response | null> => {
    asksRunning.current.set(id, Date.now() + ASK_FLIGHT_MS)
    const res = await fetch(`/api/bank-lines/${id}/classify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(byItself ? { auto: true } : {}),
    }).catch(() => null)
    asksRunning.current.delete(id)
    ORPHAN_ASKS.ended(id)
    return res
  }, [])

  // D14, by itself: one request per line, one line at a time, each line once per visit. A line is
  // locked from its ask until the lines are read again with its answer (or with the change the
  // route found), read at most every 15 s (a Gmail search ending line by line would otherwise read
  // them again for every line); a line nothing changed on is unlocked at once. Silent: a line not
  // asked or refused is said on „KI fragen“, and another ask running for it (another tab) is left
  // to answer. Claude not set up, or the owner's UID missing (said once), stops the run; leaving
  // the page stops it — the asks running go on (askLine) — and the lines it never reached are asked
  // by themselves only after a statement holding them is uploaded again (D14: never on a plain
  // visit), else on „KI fragen“. Once it is over, the lines answered last are read again at once.
  // D23: `reread`, the lines asked again after their Beleg was read, by their REREAD_ASKED key: a
  // normal ask (the route's `auto` takes only lines without an answer); a line queued or asked
  // already is asked once
  const askAuto = useCallback((ids: readonly string[], opts: { reread?: ReadonlyMap<string, string> } = {}) => {
    const signal = alive.current.signal
    const pool = asks.current
    // Its mark goes: asked again by a later run
    const forget = (id: string) => {
      const key = pool.reread.get(id) ?? opts.reread?.get(id)
      pool.reread.delete(id)
      if (key) REREAD_ASKED.delete(key)
      else AUTO_ASKED.delete(id)
    }
    if (signal.aborted) {
      for (const id of ids) forget(id)
      return
    }
    // `now`: the run is over — the lines answered last are read again at once, not after the pause
    const reloadSoon = (now = false) => {
      if (pool.reload && !now) return
      if (pool.reload) clearTimeout(pool.reload)
      pool.reload = setTimeout(() => {
        pool.reload = null
        if (signal.aborted || !pool.settling.length) return
        // The lines answered so far are unlocked once this reading is there; one answered while it
        // runs waits for the next
        const answered = pool.settling.splice(0)
        pool.lastReload = Date.now()
        void onChanged().then(() => {
          if (signal.aborted) return
          unlock(answered)
          if (pool.settling.length) reloadSoon()
        })
      }, now ? 0 : Math.max(0, pool.lastReload + 15_000 - Date.now()))
    }
    // The run stops: the lines it did not reach are asked by a later run (after an upload holding them)
    const stop = () => {
      for (const left of pool.queue.splice(0)) forget(left)
    }
    for (const id of ids) {
      const key = opts.reread?.get(id)
      if (pool.queue.includes(id) || pool.current.has(id)) {
        if (key) REREAD_ASKED.delete(key)
        continue
      }
      if (key) pool.reread.set(id, key)
      pool.queue.push(id)
    }
    const worker = async () => {
      pool.running++
      let last: string | null = null
      // The list left: no line is taken from the queue any more (those left wait for an upload holding them)
      while (!signal.aborted && pool.queue.length) {
        if (last) pool.current.delete(last)
        const id = pool.queue.shift()!
        pool.current.add((last = id))
        // The line the owner works on now, or whose Beleg is being read (D23): left, and asked once
        // it is closed and saved, or read
        if (ownersLine(id) || readingRef.current.has(id)) {
          forget(id)
          continue
        }
        setAsking(s => ({ ...s, [id]: true }))
        setSelection(s => without(s, [id]))
        // Its edits saved first (Claude reads the Buchungsdatum as set); one that cannot be: left
        const left = await flushSaves([id])
        if (signal.aborted) break
        if (left.length) {
          unlock([id])
          forget(id)
          continue
        }
        const again = pool.reread.get(id)
        pool.reread.delete(id)
        const res = await askLine(id, !again)
        if (signal.aborted) break
        const body = res ? await res.clone().json().catch(() => ({})) as { status?: string; code?: string } : {}
        const answered = !!res?.ok && (body.status === 'classified' || body.status === 'failed')
        if (answered || (!res?.ok && !!body.code && STALE_CODES.has(body.code))) {
          // Locked until the lines are read again with the answer (or the change)
          if (body.status === 'classified') pool.answered++
          pool.settling.push(id)
          reloadSoon()
          continue
        }
        // Nothing changed on the line (not asked, another ask running, refused): unlocked now
        unlock([id])
        if (body.code === 'ai_not_configured') {
          setClaudeMissing(true)
          pool.queue.splice(0)
        } else if (body.code === UID_MISSING) {
          noteUidMissing()
          if (again) REREAD_ASKED.delete(again)
          else AUTO_ASKED.delete(id)
          stop()
        }
      }
      if (last) pool.current.delete(last)
      pool.running--
      if (signal.aborted) {
        stop()
        return
      }
      if (pool.running || pool.queue.length) return
      if (pool.settling.length) reloadSoon(true)
      if (!pool.answered) return
      setAnnouncement(n(pool.answered, t('expenses.ai.autoOne', { count: pool.answered }), t('expenses.ai.autoOther', { count: pool.answered })))
      pool.answered = 0
    }
    while (pool.running < ASKS_AT_ONCE && pool.queue.length) void worker()
  }, [onChanged, t, unlock, ownersLine, flushSaves, noteUidMissing, askLine])

  // Whether Claude waits for the line's automatic Gmail search (D14): one this list started and
  // has not seen end (gmailWait, `searching`), or one an earlier list sent (GMAIL_IN_FLIGHT) —
  // until the lines show its search, or its time is over (the entry goes then)
  const gmailPending = useCallback((v: LineView, now: number): boolean => {
    if (gmailWait.current.has(v.line.id)) return true
    const flight = GMAIL_IN_FLIGHT.get(v.line.id)
    if (!flight) return false
    if (gmailHeld(flight, v.line.receipt_search?.at, now)) return true
    GMAIL_IN_FLIGHT.delete(v.line.id)
    return false
  }, [])

  // D14, after a statement was uploaded on this visit (never on a plain visit): the open debits no
  // Buchungsregel and no fixed rule books, from the switch-over date on, never asked or whose last
  // attempt failed — each once its automatic Gmail search is over (the receipt it attaches is part
  // of what Claude reads, and would outdate an answer given before it); a line no search waits for
  // (Gmail not connected, or searched on an earlier visit) at once. Not the line the owner works
  // on: once it is closed and saved. The route decides again. Credits only on „KI fragen“.
  useEffect(() => {
    if (phoneRun !== 'done' || kind !== 'expense' || !auto || !claudeReady || uidMissing) return
    const switchFrom = gmail?.switchFrom ?? null
    const now = Date.now()
    const due = prepared.filter(p => autoAskDue(p.v, p.row, switchFrom) && !AUTO_ASKED.has(p.v.line.id)
      && !searching[p.v.line.id] && !asking[p.v.line.id] && !reading[p.v.line.id] && !gmailPending(p.v, now) && !ownersLine(p.v.line.id))
    if (!due.length) return
    const ids = due.map(p => p.v.line.id)
    for (const id of ids) AUTO_ASKED.add(id)
    // Started once this render is done: each request marks its line as it begins
    queueMicrotask(() => askAuto(ids))
    // `open`, `unsaved`, `decided`: the owner's line, read by ownersLine, is asked once it is closed
    // and saved, if still undecided
  }, [phoneRun, kind, auto, claudeReady, uidMissing, gmail, prepared, searching, asking, reading, open, unsaved, decided, gmailPending, ownersLine, askAuto])

  // D23 (owner decision 1): a line whose Beleg Mado read on this visit is asked about again by
  // itself, once per read, when its answer is outdated by it (or it has none, or its ask failed) —
  // also an answer of an ask that was still running when the read ended. A normal ask, one line at
  // a time, after a plain visit too. Never a line the owner decided (never unticked): „Erneut
  // fragen“; the line open or not saved: once it is closed and saved.
  useEffect(() => {
    if (phoneRun !== 'done' || kind !== 'expense' || !claudeReady || uidMissing) return
    const switchFrom = gmail?.switchFrom ?? null
    const due = prepared.filter(p => readThisVisit.current.has(p.v.line.id) && rereadDue(p.v, p.row, switchFrom) && !REREAD_ASKED.has(rereadKey(p.v))
      && !searching[p.v.line.id] && !asking[p.v.line.id] && !reading[p.v.line.id] && !ownersLine(p.v.line.id))
    if (!due.length) return
    const keys = new Map(due.map(p => [p.v.line.id, rereadKey(p.v)]))
    for (const key of keys.values()) REREAD_ASKED.add(key)
    queueMicrotask(() => askAuto([...keys.keys()], { reread: keys }))
  }, [phoneRun, kind, claudeReady, uidMissing, gmail?.switchFrom, prepared, searching, asking, reading, open, unsaved, decided, ownersLine, askAuto])

  // D23: a drop's run is over — the lines its PDFs were attached to count as read on this visit (asked
  // about again by the effect above, once their answer is outdated), then the lines are read again.
  // `byPhone`: a photo from the phone, attached by itself — a line the owner took out stays out (a
  // tick goes with the photo that came: tickOf)
  const dropDone = useCallback(async (attached: string[], byPhone = false) => {
    if (!byPhone) setSelection(s => without(s, attached))
    for (const id of attached) readThisVisit.current.add(id)
    if (!alive.current.signal.aborted) await onChanged()
  }, [onChanged])

  // ─── The card receipts from the phone (Job 2, lib/expenses/phone-run.ts) ───

  // A booking or a drop under way: nothing is attached until it is over
  useEffect(() => {
    runHeld.current = busy || dropping
    if (!runHeld.current) for (const go of runWaits.current.splice(0)) go()
  }, [busy, dropping])

  // Once per list, on a plain visit too: photos nobody read are read, then those that belong to one
  // debit are attached to it and the lines read again once. A line the owner has open or not saved is
  // left for the next visit; one they set a field of is not (their edits win, and the photo would wait
  // for good). However it ends, Gmail and Claude go on
  useEffect(() => {
    const { signal } = alive.current
    if (kind !== 'expense' || !gmail?.reader || !gmail.switchFrom || phoneRan.current === signal) return
    phoneRan.current = signal
    const request = async (path: string, body?: unknown): Promise<Response> => {
      const res = await fetch(path, {
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(PHONE_REQUEST_MS),
      }).catch(() => null)
      if (!res?.ok) throw new PhoneRequestError(await failText(t, res), res?.status ?? null)
      return res
    }
    const go = async () => {
      if (signal.aborted) return
      try {
        const { attached, count, waiting, changed, error } = await PHONE_RUNS.run({
          list: async () => (await (await request('/api/receipts')).json() as { items: InboxPhoto[] }).items,
          read: async path => (await (await request('/api/receipts/read', { path })).json() as { item: InboxPhoto }).item,
          match: async () => await (await request('/api/receipts/match', {})).json() as MatchAnswer,
          attach: async (path, line_id) => (await (await request('/api/bank-lines/drop', { path, line_id, card: true })).json() as DropResponse).status === 'attached',
          idle: () => new Promise<void>(resolve => {
            if (!runHeld.current || signal.aborted) return resolve()
            runWaits.current.push(resolve)
            signal.addEventListener('abort', () => resolve(), { once: true })
          }),
          skip: id => openRef.current === id || isUnsaved(id),
          step: step => { if (!signal.aborted) setPhoneRun(step) },
          stopped: () => signal.aborted,
          now: () => Date.now(),
        })
        if (signal.aborted) return
        setPhoneSaid({ count, error })
        setPhotoWaits(new Set(waiting))
        if (count || error) setAnnouncement([count ? t('expenses.phone.attached', { count }) : '', error ? t('expenses.phone.failed', { error }) : ''].filter(Boolean).join(' '))
        if (!changed) return
        onReceiptBack(null)
        await dropDone(attached, true)
      } finally {
        if (!signal.aborted) setPhoneRun('done')
      }
    }
    queueMicrotask(() => void go())
  }, [kind, gmail, t, isUnsaved, onReceiptBack, dropDone])

  // A search an earlier list sent ends on the server: the lines are read again once its time is
  // over, so the line is asked even when nothing else reads them again
  useEffect(() => {
    if (kind !== 'expense' || !auto || flightReload.current) return
    const now = Date.now()
    const ends = lines.flatMap(v => {
      const flight = GMAIL_IN_FLIGHT.get(v.line.id)
      return flight && !searching[v.line.id] && gmailHeld(flight, v.line.receipt_search?.at, now) ? [flight.until] : []
    })
    if (!ends.length) return
    flightReload.current = setTimeout(() => {
      flightReload.current = null
      if (!alive.current.signal.aborted) void onChanged()
    }, Math.min(...ends) - now + 1000)
  }, [kind, auto, lines, searching, onChanged])

  // „KI fragen“ / „Erneut fragen“: Claude asked about one line, the line's edits saved first (Claude
  // reads the year of the Buchungsdatum as set), then the lines read again — the line stays locked
  // until they are there. Its own lock: the rest of the list stays usable while Claude answers (up
  // to a minute). A click takes the line out of the automatic run.
  async function askClaude(p: Prepared) {
    const id = p.v.line.id
    const label = lineLabel(p)
    asks.current.queue = asks.current.queue.filter(x => x !== id)
    asks.current.reread.delete(id)
    AUTO_ASKED.add(id)
    setAsking(s => ({ ...s, [id]: true }))
    untick(id)
    setAnnouncement(t('expenses.ai.asking'))
    if (await saved([id])) {
      const signal = alive.current.signal
      const res = await askLine(id, false)
      if (signal.aborted) return
      if (res?.ok) {
        const body = await res.json().catch(() => null) as ClassifyLineResult | null
        if (body?.status === 'classified') setAnnouncement(t('expenses.ai.answered', { line: label }))
        else {
          const error = (body && 'error' in body && body.error) || (body && 'reason' in body && body.reason) || t('messages.generic')
          toast.error(t('expenses.ai.failed', { line: label, error }))
          setAnnouncement(t('expenses.ai.failed', { line: label, error }))
        }
        await onChanged()
      } else {
        const code = res ? (await res.clone().json().catch(() => ({})) as { code?: unknown }).code : null
        if (code === AI_IN_PROGRESS) {
          // Another ask for the line is running (another tab): its answer shows once the lines are read again
          toast.info(t('expenses.ai.inProgress'))
          setAnnouncement(t('expenses.ai.inProgress'))
        } else {
          const error = code === UID_MISSING ? t('expenses.ai.uidMissing') : await failText(t, res)
          if (code === 'ai_not_configured') setClaudeMissing(true)
          if (code === UID_MISSING) setUidMissing(true)
          toast.error(t('expenses.ai.askFailed', { error }))
          setAnnouncement(t('expenses.ai.askFailed', { error }))
          if (res?.status === 409 && code !== UID_MISSING) await onChanged()
        }
      }
    } else setAnnouncement('')
    unlock([id])
  }

  // D15 (1): the owner's „ohne Beleg“, in the review as every save sends it; the row's state (its
  // pill, „Beleg fehlt“) is the server's: read again once it is saved
  function setNoReceipt(p: Prepared, on: boolean) {
    const review: BankLineReview = { ...p.typed }
    if (on) review.no_receipt = true
    else delete review.no_receipt
    setReview(p.v.line.id, review)
    void autosave.flush([p.v.line.id]).then(left => (left.length ? undefined : onChanged()))
  }

  // „Als Buchungsregel speichern“: the rule the row would make, for the owner to check; once saved,
  // the lines are read again and the row is booked by it.

  // Whether the row can still take a rule: a debit no rule books, open, no booking attempt, not split,
  // its rate settled
  const canRuleOf = (p: Prepared): boolean =>
    p.v.kind === 'expense' && p.v.line.status === 'open' && !p.pendingLine && ruleFromRowFits(p.row as MatchedTransaction, p.review) && !rateStillOpen(p.prepared, p.typed)

  // The rule the row would make as it is now: its fields, its split, Claude's answer, its receipt's sender
  const draftOf = (p: Prepared): RuleDraft => {
    const sender = p.v.line.receipt_gmail?.candidate.from ?? p.v.line.receipt_search?.chosen?.from ?? null
    return ruleFromRow({ row: p.row as MatchedTransaction, override: p.review.override, lists: p.lists, sender })
  }

  // Opened, or drafted again from the row as it is now („Neu laden“): the panel starts over
  function openRuleDraft(p: Prepared) {
    setRuleDraft(d => ({ id: p.v.line.id, draft: draftOf(p), n: (d?.n ?? 0) + 1 }))
  }

  function closeRuleDraft() {
    setRuleDraft(null)
    setTimeout(() => (ruleButton.current ?? editorBox.current)?.focus(), 0)
  }

  async function saveRule(draft: RuleDraft): Promise<boolean> {
    setBusy(true)
    const res = await fetch('/api/booking-rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) }).catch(() => null)
    if (!res?.ok) {
      toast.error(t('expenses.ruleFromRow.failed', { error: await failText(t, res) }))
      setBusy(false)
      return false
    }
    toast.success(t('expenses.ruleFromRow.saved'))
    setAnnouncement(t('expenses.ruleFromRow.saved'))
    setRuleDraft(null)
    await onChanged()
    setBusy(false)
    // The row is the rule's now: its button is gone, the editor keeps the focus
    setTimeout(() => (ruleButton.current ?? editorBox.current)?.focus(), 0)
    return true
  }

  async function attachCandidate(p: Prepared, c: GmailCandidate) {
    setBusy(true)
    if (await saved([p.v.line.id])) {
      const res = await fetch(`/api/bank-lines/${p.v.line.id}/receipts/attach`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message_id: c.message_id, part_id: c.part_id }),
      }).catch(() => null)
      if (res?.ok) await onChanged()
      else {
        const body = res ? await res.clone().json().catch(() => ({})) as { code?: string } : {}
        if (body.code === 'google_reauth') setGmailBlocked(true)
        toast.error(t('expenses.gmailAttachFailed', { error: await failText(t, res) }))
        if (res?.status === 409) await onChanged()
      }
    }
    setBusy(false)
  }

  // Gmail can be read: the grant has gmail.readonly and no call said otherwise
  const gmailReadable = kind === 'expense' && !!gmail?.read && !gmailBlocked
  // Whether a line can be searched: an open debit Mado would book (the switch-over aside), no
  // attempt open, not a Mado document's money, no search running and Claude not being asked about
  // it, and no Beleg the owner attached (one the search attached is searched again)
  const searchable = (p: Prepared): boolean => gmailReadable && p.v.line.status === 'open' && !p.pendingLine && !p.v.madoDocument
    && !p.v.accountGate && !lineBusy(p.v.line.id) && !p.v.line.receipt_gmail && !handReceipt(p.v.line)

  async function attachLater(v: LineView) {
    setBusy(true)
    if (await post(`/api/bank-lines/${v.line.id}/attach`)) {
      toast.success(t('expenses.attached'))
      await onChanged()
    }
    setBusy(false)
  }

  // ─── Rendering ─────────────────────────────────────────────────────────────

  // „Unsicher“: a part of Claude's suggestion Claude was not sure of (PR 9c)
  const unsureBadge = () => <span className={UNSURE_CLS} title={t('expenses.ai.unsureHint')}>{t('expenses.ai.unsure')}</span>
  // A field's label, marked „Unsicher“ while it shows a value Claude was not sure of
  // ✦ by a field's label while the field shows Claude's value (its wrapper in the open row says so:
  // data-ai)
  const aiMark = <Sparkles size={11} aria-hidden className="hidden shrink-0 text-violet-600 dark:text-violet-400 in-data-[ai]:inline-block" />
  const fieldLabel = (label: string, unsure?: boolean) => (
    <span className={`flex flex-wrap items-center gap-1.5 font-medium ${LABEL_CLS}`}>{label}{aiMark}{unsure && unsureBadge()}</span>
  )

  function accountSelect(value: number, list: BookamatAccount[], onChange: (id: string) => void, label: string, disabled: boolean, unsure?: boolean) {
    const known = list.some(a => a.id === value)
    return (
      <label className="block text-xs space-y-1">
        {fieldLabel(label, unsure)}
        <Select value={value ? String(value) : ''} disabled={disabled} onChange={e => onChange(e.target.value)}>
          <option value="">{t('expenses.choose')}</option>
          {!known && value > 0 && <option value={value}>#{value}</option>}
          {list.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </Select>
      </label>
    )
  }

  function textField(label: string, value: string, onChange: (v: string) => void, disabled: boolean, type: 'text' | 'date' = 'text', placeholder?: string) {
    return (
      <label className="block text-xs space-y-1">
        <span className={`flex items-center gap-1.5 font-medium ${LABEL_CLS}`}>{label}{aiMark}</span>
        <Input type={type} value={value} placeholder={placeholder} disabled={disabled} onChange={e => onChange(e.target.value)} />
      </label>
    )
  }

  function percentField(label: string, value: number, locked: number | null, onChange: (v: string) => void, disabled: boolean, unsure?: boolean) {
    return (
      <label className="block text-xs space-y-1">
        {fieldLabel(label, unsure && locked === null)}
        {locked !== null
          ? <p className="text-sm text-neutral-700 dark:text-neutral-200 py-2">{t('expenses.locked', { value: locked })}</p>
          : <MoneyInput value={value} disabled={disabled} onValueChange={v => onChange(v === null ? '' : String(v))} />}
      </label>
    )
  }

  function rateSelect(value: number, rates: number[], onChange: (v: string) => void, label: string, disabled: boolean, unsure?: boolean) {
    const list = [...new Set([...rates, value])].sort((a, b) => b - a)
    return (
      <label className="block text-xs space-y-1">
        {fieldLabel(label, unsure)}
        <Select value={String(value)} disabled={disabled} onChange={e => onChange(e.target.value)}>
          {list.map(r => <option key={r} value={r}>{r} %</option>)}
        </Select>
      </label>
    )
  }

  // The open row (redesign 3/5), top to bottom: the bank's line (payee, Buchungstag, Spesen) with the
  // autosave status; the Beleg; „Zu tun“ in „Braucht dich“ (what lib/expenses/line-place.ts needsOf
  // says is missing, each with its fix); „Buchung“, its fields ringed where a problem names them and
  // ✦ where they show Claude's value; the folds (Claude, Hinweise, Beschreibung and Aufteilung); the
  // footer with „Passt — ankreuzen“. A row in „Erledigt“: its okay line, the footer, and one fold
  // holding the Beleg, „Buchung“ and the folds.
  function editor(p: Prepared, pl: Place) {
    const { v, row, lists, payload } = p
    // What the fields show: the owner's edits, else what they prepared on the phone (Job 2); saved are
    // only the edits (`typed`). A text field shows an edit as it is typed, one emptied stays empty
    const ov = (p.review.override ?? {}) as Record<string, string>
    const own = (p.typed.override ?? {}) as Record<string, string>
    const shownText = (key: string, value: string) => own[key] ?? ov[key] ?? value
    // The phone's lines, none of the owner's own: a rate for the whole row would book all of it at that
    // one, the tip too
    const phoneLines = !!p.prepared && !p.typed.lines?.length && !!p.review.lines?.length
    const set = (key: string) => (value: string) => setOverride(p, key, value)
    // Nothing on the line can be changed: not open, an attempt open, the list busy, Gmail searched
    // for it or Claude asked about it (until the lines are read again with the answer). The accounts and
    // rates, and „So buchen“ with its own, not while the line is read again for another year: it gets that year's
    const locked = v.line.status !== 'open' || p.pendingLine || busy || lineBusy(v.line.id)
    const accountsLocked = locked || p.rereads
    const rates = (id: number) => allowedRates(lists?.purchasetax_accounts?.find(a => a.id === id)) ?? [...AT_VAT_RATES, 0]
    // PR 9c: „Unsicher“ on a field while it shows Claude's value; none once the owner set it (a
    // rate or BA value left empty is still Claude's, an account cleared on purpose is not;
    // lib/expenses/line-state.ts fieldUnsure)
    const unsureCost = (key: UnsureField<'expense'>) => fieldUnsure(p.ai, ov, 'expense', key)
    const unsureIncome = (key: UnsureField<'bank_income'>) => fieldUnsure(p.ai, ov, 'bank_income', key)
    const id = v.line.id
    const tx = row.transaction
    // „Zu tun“ (a row in „Braucht dich“ only)
    const todo = needsOf(p, pl, placeCtx)
    // ✦: the field shows Claude's value, as fieldUnsure reads it
    const claudes = (key: string) => !!p.ai && (ov[key] === undefined || (!key.endsWith('_account_id') && ov[key] === ''))
    // The problems a field shows, on an open line Mado books: its ring in their tone and the first
    // one's short text under it (in full in its title); a split line's: the split editor's
    const fieldProblems = v.line.status === 'open' && !v.gate && !v.madoDocument
      ? p.problems.filter(pr => pr.line != null || problemField(pr.code, v.kind)) : []
    const field = (name: string, el: React.ReactNode, opts: { ai?: boolean; cls?: string } = {}) => {
      const on = fieldProblems.filter(pr => (pr.line != null ? 'split' : problemField(pr.code, v.kind)) === name)
      const pr = on.find(x => x.blocking) ?? on[0]
      const tone = !pr ? null : pr.blocking ? 'error' : 'warn'
      return (
        <div id={`field-${v.line.id}-${name}`} data-ai={opts.ai || undefined}
          className={[opts.cls ?? '', tone ? (name === 'split' ? SPLIT_RING : FIELD_RING)[tone] : ''].join(' ').trim() || undefined}>
          {el}
          {pr && tone && (
            <p title={pr.message} className={`mt-1 text-xs leading-snug ${NOTE_CLS[tone]}`}>
              {pr.code === 'vatin_missing' && v.kind === 'expense' ? t('expenses.field.vatinMissing') : say(t, shortProblem(pr, v.kind, p.year))}
            </p>
          )}
        </div>
      )
    }
    const fields = v.kind === 'expense' ? (() => {
      const costLookup = lookup(lists?.cost_accounts)
      const d = resolveExpenseDefaults(row as MatchedTransaction, ov, id => lists?.cost_accounts?.find(a => a.id === id)?.name, 0, costLookup)
      const cost = lists?.cost_accounts?.find(a => a.id === d.costAccountId)
      const pool = purchasePool(lists?.purchasetax_accounts, cost?.purchasetaxaccounts)
      const s = p.ai as AiSuggestion | null
      return (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {field('cost_account_id', accountSelect(d.costAccountId, lists?.cost_accounts ?? [], set('cost_account_id'), t('expenses.costAccount'), accountsLocked, unsureCost('cost_account_id')), { ai: claudes('cost_account_id'), cls: ACCOUNT_CELL })}
          {field('purchasetax_account_id', accountSelect(d.purchasetaxAccountId, pool, set('purchasetax_account_id'), t('expenses.taxAccount'), accountsLocked, unsureCost('purchasetax_account_id')), { ai: claudes('purchasetax_account_id'), cls: ACCOUNT_CELL })}
          {field('tax_percent', rateSelect(d.taxPercent, rates(d.purchasetaxAccountId), set('tax_percent'), t('expenses.rate'), accountsLocked || phoneLines, unsureCost('tax_percent')), { ai: claudes('tax_percent') })}
          {field('deductibility_amount_percent', percentField(t('expenses.baAmount'), d.deductAmountPercent, d.locks.amount, set('deductibility_amount_percent'), locked, unsureCost('deductibility_amount_percent')), { ai: claudes('deductibility_amount_percent') && d.locks.amount === null })}
          {field('deductibility_tax_percent', percentField(t('expenses.baTax'), d.deductTaxPercent, d.locks.tax, set('deductibility_tax_percent'), locked))}
          {field('vatin', textField(t('expenses.vatin'), shownText('vatin', d.vatin), set('vatin'), locked), { ai: !!s?.vatin && claudes('vatin') })}
          {field('country', textField(t('expenses.country'), shownText('country', d.country), set('country'), locked, 'text', 'AT'), { ai: !!s?.country && claudes('country') })}
        </div>
      )
    })() : (() => {
      const revLookup = lookup(lists?.revenue_accounts)
      const d = resolveIncomeDefaults(row as MatchedIncomeTransaction, ov, 0, revLookup)
      const revenue = lists?.revenue_accounts?.find(a => a.id === d.revenueAccountId)
      const pool = linkedTaxAccounts(lists?.purchasetax_accounts, revenue?.purchasetaxaccounts, 'sales')
      const s = p.ai as AiIncomeRowSuggestion | null
      return (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {field('revenue_account_id', accountSelect(d.revenueAccountId, lists?.revenue_accounts ?? [], set('revenue_account_id'), t('expenses.revenueAccount'), accountsLocked, unsureIncome('revenue_account_id')), { ai: claudes('revenue_account_id'), cls: ACCOUNT_CELL })}
          {field('vat_account_id', accountSelect(d.vatAccountId, pool, set('vat_account_id'), t('expenses.vatAccount'), accountsLocked, unsureIncome('vat_account_id')), { ai: claudes('vat_account_id'), cls: ACCOUNT_CELL })}
          {field('vat_percent', rateSelect(d.vatPercent, rates(d.vatAccountId), set('vat_percent'), t('expenses.rate'), accountsLocked, unsureIncome('vat_percent')), { ai: claudes('vat_percent') })}
          {field('vatin', textField(t('expenses.vatin'), shownText('vatin', d.vatin), set('vatin'), locked), { ai: !!s?.vatin && claudes('vatin') })}
          {field('country', textField(t('expenses.country'), shownText('country', d.country), set('country'), locked, 'text', 'AT'), { ai: !!s?.country && claudes('country') })}
        </div>
      )
    })()

    const splits = p.typed.lines?.length ? p.typed.lines : p.review.lines ?? []
    const setSplits = (next: BankLineSplit[]) => setReview(v.line.id, splitOnLine(p.typed, p.prepared, ov.tax_percent, next))
    const total = Math.abs(Number(v.line.amount))
    const choices = v.kind === 'expense' ? ((row as MatchedTransaction).rule_choices ?? []) : []
    const vendorId = v.kind === 'expense' ? (row as MatchedTransaction).vendor?.id : undefined
    // D23: a Beleg by hand, what Mado read of it, and whether „Beleg lesen“ can read it (a PDF or a
    // photo not read yet, or whose read failed; shown while it reads). A photo from before Mado read
    // them (Job 2) is one not read yet; on a credit, or of another kind (HEIC), Mado never reads it
    const readDue = handReadable(v) && !!gmail?.reader && v.line.status === 'open' && !p.pendingLine
    const hand = handReceipt(v.line)
    const handRead = hand ? handReadOf(v.line) : null
    const handTag = !hand ? null
      : handRead && !(handRead.unread === 'not_pdf' && handReadable(v)) ? (handRead.unread ? t(NOT_READ_KEY[handRead.unread]) : t('expenses.receiptReadTag'))
      : !handPdfLike(v.line) ? t(readDue ? 'expenses.receiptPhoto' : 'expenses.receiptPhotoUnread') : null
    const canRead = readDue && (!!reading[v.line.id] || !locked)
    // Job 2: whose receipt it is as entered on the phone, not „Passt“ yet or not
    const entry = handRead?.data ? entryOf({ data: handRead.data, sha256: handRead.sha256 }) : null
    const fromPhone = [p.prepared?.merchant ?? entry?.merchant, p.prepared?.with ?? entry?.with].map(x => x?.trim()).filter(Boolean).join(', ')

    // 0. The bank's line, and whether the owner's edits are saved
    const meta = (
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-neutral-500 dark:text-neutral-400">
        <p className="min-w-0 break-words">
          {t('expenses.details.meta', { payee: tx.counterparty || '—', date: formatDate(v.line.booked_on, lang) })}
          {v.line.fee ? ` · ${t('expenses.fee', { amount: money(Number(v.line.fee)) })}` : ''}
        </p>
        {saving[v.line.id] && (
          <span className={`sm:ml-auto inline-flex items-center gap-1 text-[11px] ${saving[v.line.id] === 'failed' ? 'text-red-600 dark:text-red-400' : 'text-neutral-500 dark:text-neutral-400'}`}>
            {saving[v.line.id] === 'saved' && <Check size={12} aria-hidden />}{t(`expenses.save.${saving[v.line.id]}`)}
          </span>
        )}
      </div>
    )

    // 1. The Beleg: the one attached (read again, searched again), else „keiner“ with its upload and
    // Gmail search — unless „Zu tun › Beleg“ holds those; „Ohne Beleg buchen“ once per row
    const hasReceiptItem = todo.some(x => x.kind === 'receipt')
    const upload = !locked && !receiptAttached(v) && (
      // as the Buttons beside it: cn adds the focus ring of the input inside, and its data-slot and data-size,
      // so a phone wraps it as them
      <label data-slot="button" data-size="sm" className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50')}>
        <Upload size={12} aria-hidden /> {t('expenses.receiptUpload')}
        <input type="file" accept=".pdf,.jpg,.jpeg,.png,.gif,application/pdf,image/*" className="sr-only" onChange={e => { const f = e.target.files?.[0]; if (f) void uploadReceipt(p, f); e.target.value = '' }} />
      </label>
    )
    const gmailButton = searchable(p) && (
      <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => void searchGmail([v.line.id], false)}>
        {searching[v.line.id] ? <Loader2 size={12} className="animate-spin" /> : <Mail size={12} />}
        {searching[v.line.id] ? t('expenses.gmailSearching') : t(v.line.receipt_search ? 'expenses.gmailSearchAgain' : 'expenses.gmailSearch')}
      </Button>
    )
    const receiptLine = v.line.receipt_path ? (
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex flex-wrap items-center gap-1.5 text-xs px-2 py-1 rounded-md bg-neutral-100 dark:bg-neutral-800">
          <Paperclip size={12} /> {v.line.receipt_name ?? t('expenses.receipt')}
          {(v.line.receipt_search?.chosen || v.line.receipt_gmail) && <span className="text-[10px] text-neutral-500 dark:text-neutral-400">· {t('expenses.gmailTag')}</span>}
          {handTag && <span className="text-[10px] text-neutral-500 dark:text-neutral-400">· {handTag}</span>}
          {v.receiptDropped && <span className="text-[10px] text-amber-700 dark:text-amber-400">· {t('expenses.receiptDropped')}</span>}
          <a href={`/api/bank-lines/${v.line.id}/receipt`} target="_blank" rel="noopener noreferrer"
            aria-label={t('expenses.receiptViewOf', { file: v.line.receipt_name ?? t('expenses.receipt') })}
            className="ml-1 inline-flex items-center gap-1 underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100">
            <Eye size={12} aria-hidden /> {t('expenses.receiptView')}
          </a>
          {!locked && <button type="button" aria-label={t('expenses.receiptRemove')} onClick={() => void removeReceipt(p)} className="relative ml-1 text-neutral-500 dark:text-neutral-400 hover:text-red-600 dark:hover:text-red-400 after:absolute after:-inset-x-2 after:-inset-y-2.5"><X size={12} /></button>}
        </span>
        {canRead && (
          <Button type="button" variant="outline" size="sm" disabled={locked} aria-busy={reading[v.line.id] || undefined} onClick={() => void readReceipt(v.line.id)}>
            {reading[v.line.id] ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <FileSearch size={12} aria-hidden />}
            {reading[v.line.id] ? t('expenses.receiptReading') : t(handRead ? 'expenses.receiptReadAgain' : 'expenses.receiptRead')}
          </Button>
        )}
        {!hasReceiptItem && gmailButton}
        {fromPhone && <p className="basis-full text-xs text-neutral-600 dark:text-neutral-300 break-words">{t('expenses.phone.from', { who: fromPhone })}</p>}
      </div>
    ) : !hasReceiptItem && (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-neutral-600 dark:text-neutral-300"><span className="font-medium">{t('expenses.receipt')}:</span> {t('expenses.details.receiptNone')}</span>
        {upload}
        {gmailButton}
      </div>
    )
    const receiptBlock = (
      <div className="space-y-2 empty:hidden">
        {receiptLine}
        {!hasReceiptItem && candidates(p, locked)}
        {hasReceiptItem ? null : noReceiptBox(p, locked)}
      </div>
    )

    // The rules that fit as well (today's buttons): in „Zu tun“ while one is to be chosen, else
    // behind the link in „Buchung“
    const ruleButtons = (
      <div className="flex flex-wrap gap-2">
        {choices.map(r => (
          <Button key={r.id} type="button" variant={r.id === vendorId ? 'default' : 'outline'} disabled={locked || r.id === vendorId} onClick={() => void pickRuleFor(p, r.id)}>
            {r.name}{r.id === vendorId ? ` · ${t('expenses.chosen')}` : ''}
          </Button>
        ))}
      </div>
    )
    const canSkip = v.line.status === 'open' && !p.pendingLine
    const skipButton = (
      <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => void setStatus(p, 'skipped')}>{t('expenses.skip')}</Button>
    )
    // „Speisen 10 % 27,50“; the tip without its 0 %
    const splitLineText = (l: BankLineSplit) => [
      l.label, l.label === TIP_LINE ? null : `${plainNumber(l.vat_percent)} %`, plainNumber(l.amount_gross, 2),
    ].filter(Boolean).join(' ')
    // The UID's Vorsteuerkonto by name („„IG Erwerb …“ braucht sie“)
    const vatinAccount = lists?.purchasetax_accounts?.find(a => a.id === Number(payload.amounts[0]?.purchasetaxaccount))?.name ?? null

    // 2. „Zu tun“: each item and its fix
    const todoItem = (item: TodoItem): React.ReactNode => {
      switch (item.kind) {
        case 'photoSplit': {
          const split = item.split
          return split.kind === 'offer' ? (
            <>
              {/* one line per rate may be long: it wraps, on a desktop too */}
              <div>
                <Button type="button" size="sm" disabled={accountsLocked} className="h-auto min-h-7 max-w-full py-1 text-left whitespace-normal" onClick={() => bookAsRead(p)}>
                  {t('expenses.photo.book', { lines: split.lines.map(splitLineText).join(' · ') })}
                </Button>
              </div>
              {split.tipFrom === 'debit' && <p className="text-neutral-600 dark:text-neutral-300">{t('expenses.photo.tipFromDebit')}</p>}
            </>
          ) : <p className="break-words">{t(`expenses.photo.refused.${split.why}`, { receipt: money(split.receipt ?? 0), debit: money(split.debit) })}</p>
        }
        case 'phone': return (
          <>
            <p className="font-semibold">{t('expenses.phone.todo')}</p>
            <ul className="list-disc pl-4 space-y-1">{item.holds.map((h, i) => <li key={i} className="break-words">{h.text}</li>)}</ul>
          </>
        )
        case 'photoWaits': return (
          <>
            <p className="break-words">{t('expenses.todo.photoWaits')}</p>
            <p><Link href="/receipts" className="inline-flex min-h-9 items-center text-xs font-medium underline underline-offset-2">{t('nav.receipts')}</Link></p>
          </>
        )
        case 'fifteen': {
          const { moveTo } = item
          return (
            <>
              <p className="break-words">{say(t, item.text)}</p>
              <div className="flex flex-wrap gap-2">
                {moveTo && <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => answerYear(p, moveTo)}>{t('expenses.fifteen.move', { date: placeCtx.day(moveTo) })}</Button>}
                <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => answerYear(p, payload.date)}>{t('expenses.fifteen.stay', { date: placeCtx.day(payload.date) })}</Button>
              </div>
            </>
          )
        }
        case 'attachLater': return (
          <>
            <p>{t('expenses.todo.attachLater', { id: item.bookingId })}</p>
            <div><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void attachLater(v)}>{t('expenses.attach')}</Button></div>
          </>
        )
        case 'notBooked': return <p className={`whitespace-pre-line break-words ${NOTE_CLS.error}`}>{t('expenses.hint.notBooked', { reason: resultError(item.result) })}</p>
        case 'pending': return (
          <>
            <p>{t('expenses.pendingHint')}</p>
            <div><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void discardAttempt(v)}>{t('expenses.discard')}</Button></div>
          </>
        )
        case 'checkFailed': return <p className={`break-words ${NOTE_CLS.error}`}>{t('expenses.checkFailed', { error: item.error })}</p>
        case 'dup': {
          const dupId = item.dup.id
          return (
            <>
              <p className="break-words">{say(t, foundText('expenses.todo.dup', item.dup, placeCtx.day))}</p>
              <div className="flex flex-wrap gap-2">
                {canSkip && skipButton}
                <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => ackDuplicate(v.line.id, dupId)}>{t('expenses.bookAnyway')}</Button>
              </div>
            </>
          )
        }
        case 'currency': return (
          <>
            <p>{t('expenses.hint.currency', { currency: item.currency })}</p>
            {canSkip && <div>{skipButton}</div>}
          </>
        )
        case 'invalid': return <p className={NOTE_CLS.error}>{t('expenses.invalid')}</p>
        case 'choice': return (
          <>
            <p>{t('expenses.choiceTitle')}</p>
            {ruleButtons}
          </>
        )
        case 'receipt': {
          const box = item.box || p.typed.no_receipt ? noReceiptBox(p, locked, 'inline') : null
          return (
            <>
              <p className="flex min-w-0 items-baseline gap-1.5">
                <span className="shrink-0 font-semibold">{t('expenses.receipt')}</span>
                {(item.gmail || item.none) && (
                  <>
                    <span aria-hidden className="text-neutral-400">—</span>
                    <span className="min-w-0 truncate text-neutral-600 dark:text-neutral-300" title={item.gmail ?? undefined}>{item.gmail ?? t('expenses.todo.receiptNone')}</span>
                  </>
                )}
              </p>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-2 empty:hidden">
                {upload}
                {gmailButton}
                {item.tickWithout && <span className="text-neutral-600 dark:text-neutral-300">{t('expenses.todo.tickWithout')}</span>}
                {box && (upload || gmailButton) && <span className="text-neutral-500 dark:text-neutral-400">{t('expenses.todo.or')}</span>}
                {box}
              </div>
              {item.amazon && <p className="text-amber-800 dark:text-amber-300">{t('expenses.todo.amazon')}</p>}
              {candidates(p, locked)}
            </>
          )
        }
        case 'problem': {
          const pr = item.problem
          const target = item.field
          const short = say(t, item.short)
          // The UID: why it is needed (the server's words in the title); else the server's words
          // after what the short text says already
          const why = pr.code === 'vatin_missing' && v.kind === 'expense' && vatinAccount ? t('expenses.todo.vatinWhy', { account: vatinAccount }) : null
          const top = head(pr.message)
          const rest = top === short || short.endsWith(top) ? pr.message.slice(top.length).replace(/^\s*—\s*/, '') : pr.message
          const more = why ?? rest
          return (
            <>
              <p className="break-words">
                <span className={`font-semibold ${NOTE_CLS.error}`}>{short}</span>
                {more && <span className="text-neutral-700 dark:text-neutral-300" title={why ? pr.message : undefined}> — {more}</span>}
              </p>
              {target && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Button type="button" variant="outline" size="sm" onClick={() => jumpTo(v.line.id, target)}>
                    {target === 'split' ? `${t('expenses.details.more')} ↓`
                      : t(PICK_FIELDS.has(target) ? 'expenses.todo.goToPick' : 'expenses.todo.goTo', { field: t(FIELD_LABEL[target]) })}
                  </Button>
                  {why && <span className="text-neutral-600 dark:text-neutral-300">{t('expenses.todo.vatinOr')}</span>}
                </div>
              )}
            </>
          )
        }
        case 'unknown': {
          const capped = item.capped
          return (
            <>
              <p className="break-words">
                {item.ask || v.ai ? say(t, item.lead) : t('expenses.hint.unknownNoAi')}
                {capped != null && ` ${n(capped, t('expenses.ai.cappedOne', { count: capped }), t('expenses.ai.cappedOther', { count: capped }))}`}
              </p>
              {item.ask && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {askButton(p, locked)}
                  <span className="text-neutral-600 dark:text-neutral-300">{t('expenses.todo.ownAccounts')}</span>
                </div>
              )}
            </>
          )
        }
        case 'aiError': return <p className={`break-words ${NOTE_CLS.error}`}>{say(t, item.text)}</p>
        case 'reviewAi': return (
          <p>
            {t('expenses.todo.checkAi')}
            {item.parts.length > 0 && <span className={`${UNSURE_CLS} ml-1.5`}>{t('expenses.ai.unsureParts', { parts: item.parts.map(x => t(`expenses.ai.part.${x}`)).join(', ') })}</span>}
          </p>
        )
        case 'reviewNote': return <p className="break-words text-amber-800 dark:text-amber-300">{item.note}</p>
      }
    }
    const todoBlock = todo.length > 0 && (
      <section aria-labelledby={`todo-${v.line.id}`} className="rounded-lg border border-amber-300 dark:border-amber-800/80 bg-amber-50/60 dark:bg-amber-950/20 px-3 sm:px-4 pt-3 pb-1">
        <h4 id={`todo-${v.line.id}`} className="text-sm font-semibold">
          <span className="text-amber-700 dark:text-amber-400">{t('expenses.todo.title')}</span>
          <span className="text-neutral-500 dark:text-neutral-400"> · {t('expenses.todo.left', { count: todo.length })}</span>
        </h4>
        <ol className="divide-y divide-amber-200 dark:divide-amber-900/60">
          {todo.map((item, i) => (
            <li key={i} className="flex gap-3 py-3">
              <span aria-hidden className={`${TODO_NUM_CLS} ${TODO_RED.has(item.kind) ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-900/60 dark:text-amber-300'}`}>{i + 1}</span>
              <div className="min-w-0 flex-1 space-y-2 text-sm text-neutral-800 dark:text-neutral-200">{todoItem(item)}</div>
            </li>
          ))}
        </ol>
      </section>
    )

    // 3. „Buchung“: the fields, as today (the other rules that fit behind a link)
    const hasChoiceItem = todo.some(x => x.kind === 'choice')
    const rulesOpen = !!folds[id]?.rules
    const bookingBlock = (
      <div className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">{t('expenses.details.booking')}</h4>
          {choices.length > 1 && !hasChoiceItem && (
            <button type="button" aria-expanded={rulesOpen} onClick={() => fold(id, 'rules', !rulesOpen)}
              className="text-xs text-neutral-600 dark:text-neutral-300 underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100">
              {t('expenses.choiceOtherLink')}
            </button>
          )}
        </div>
        {choices.length > 1 && !hasChoiceItem && rulesOpen && ruleButtons}
        {fields}
        {/* the title and the dates: four columns from 1024 px only (a date field needs its width; at
            640–1023 px four cut the Lieferdatum off) */}
        <div className="grid grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1fr] gap-3">
          {field('title', textField(t('expenses.title'), shownText('title', payload.title), set('title'), locked), { cls: 'col-span-2 lg:col-span-1' })}
          {field('date', textField(t('expenses.bookingDate'), shownText('date', payload.date), set('date'), locked, 'date'))}
          {field('date_invoice', textField(t('expenses.invoiceDate'), shownText('date_invoice', payload.date_invoice ?? ''), set('date_invoice'), locked, 'date'))}
          {/* D24 review: one cleared shows the date that is sent (a reverse charge always sends one) */}
          {field('date_delivery', textField(t('expenses.deliveryDate'), ov.date_delivery || payload.date_delivery || '', set('date_delivery'), locked, 'date'))}
        </div>
      </div>
    )

    // 4. The folds: Claude's suggestion (or the Buchungsregel's name), with RuleFromRowPanel under
    // it; „Hinweise“; „Beschreibung, Aufteilung“ (open by itself once there is a split or a
    // Beschreibung)
    const noteList = notes(p, { todo })
    const notesOpen = !!folds[id]?.notes
    const moreOpen = folds[id]?.more ?? (splits.length > 0 || !!(ov.description ?? ''))
    const chevron = (on: boolean) => <ChevronRight size={14} aria-hidden className={`shrink-0 text-neutral-400 transition-transform ${on ? 'rotate-90' : ''}`} />
    const foldBlocks = (
      <div className="space-y-2">
        {claudeFold(p, locked, todo)}
        {canRuleOf(p) && ruleDraft?.id === v.line.id && (
          // While the row can still take a rule; its draft as opened, said to be out of date once the
          // row's fields, split, Claude's answer or receipt would draft another („Neu laden“)
          <RuleFromRowPanel key={`${v.line.id}:${ruleDraft.n}`} lineId={v.line.id} draft={ruleDraft.draft} lists={lists} year={p.year} busy={busy} locked={locked}
            stale={JSON.stringify(draftOf(p)) !== JSON.stringify(ruleDraft.draft)} onReload={() => openRuleDraft(p)}
            others={prepared.filter(x => x.v.line.id !== v.line.id && x.v.line.status === 'open').map(x => x.row.transaction)}
            onSave={saveRule} onCancel={closeRuleDraft} />
        )}
        {noteList.length > 0 && (
          <div className={FOLD_BOX_CLS}>
            <button type="button" aria-expanded={notesOpen} onClick={() => fold(id, 'notes', !notesOpen)} className={`${FOLD_HEAD_CLS} w-full px-3 py-2`}>
              {chevron(notesOpen)}
              <span className={FOLD_TITLE_CLS}>
                <span className="font-semibold">{t('expenses.details.notes')}</span>
                <span className="shrink-0 rounded-full bg-neutral-100 dark:bg-neutral-800 px-1.5 text-xs tabular-nums text-neutral-600 dark:text-neutral-400">{noteList.length}</span>
              </span>
              {!notesOpen && <span className={FOLD_PEEK_CLS}>{noteList[0].text}</span>}
            </button>
            {notesOpen && (
              <ul className="border-t border-neutral-200 dark:border-neutral-800 px-3 py-2 space-y-1.5">
                {noteList.map((note, i) => <li key={i} className={`text-xs leading-snug break-words whitespace-pre-line ${NOTE_CLS[note.tone]}`}>{note.text}</li>)}
              </ul>
            )}
          </div>
        )}
        <div className={FOLD_BOX_CLS}>
          <button type="button" aria-expanded={moreOpen} onClick={() => fold(id, 'more', !moreOpen)} className={`${FOLD_HEAD_CLS} w-full px-3 py-2`}>
            {chevron(moreOpen)}
            <span className="font-semibold">{v.kind === 'expense' ? t('expenses.details.more') : t('expenses.description')}</span>
            {v.kind === 'expense' && (
              <span className={FOLD_PEEK_CLS}>
                {splits.length ? t('expenses.details.lines', { count: splits.length }) : t('expenses.details.oneLine')}
              </span>
            )}
          </button>
          {moreOpen && (
            <div className="border-t border-neutral-200 dark:border-neutral-800 px-3 py-3 space-y-4">
              {textField(t('expenses.description'), shownText('description', payload.description), set('description'), locked)}
              {v.kind === 'expense' && field('split', (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">{t('expenses.splitTitle')}</p>
                    <div className="flex gap-2">
                      {splits.length > 0 && <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => setSplits([])}>{t('expenses.splitRemove')}</Button>}
                      <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => setSplits(splits.length
                        ? [...splits, { label: '', amount_gross: 0, vat_percent: 0 }]
                        : [{ label: '', amount_gross: total, vat_percent: Number(payload.amounts[0]?.tax_percent ?? 20) }, { label: '', amount_gross: 0, vat_percent: 0 }])}>
                        <Plus size={14} /> {t('expenses.splitAdd')}
                      </Button>
                    </div>
                  </div>
                  {splits.map((s, i) => (
                    <div key={i} className="grid grid-cols-[1fr_6rem_2.5rem] sm:grid-cols-[1fr_7rem_6rem_2.5rem] gap-2 items-end">
                      <div className="col-span-3 sm:col-span-1">{textField(t('expenses.splitLabel'), s.label, value => setSplits(splits.map((x, k) => (k === i ? { ...x, label: value } : x))), locked)}</div>
                      <label className="block text-xs space-y-1">
                        <span className={`block font-medium ${LABEL_CLS}`}>{t('expenses.splitAmount')}</span>
                        <MoneyInput value={s.amount_gross} disabled={locked} onValueChange={value => setSplits(splits.map((x, k) => (k === i ? { ...x, amount_gross: value ?? 0 } : x)))} />
                      </label>
                      {rateSelect(s.vat_percent, [...AT_VAT_RATES, 0], value => setSplits(splits.map((x, k) => (k === i ? lineAtRate(x, Number(value), lists, Number(payload.amounts[0]?.costaccount) || 0) : x))), t('expenses.rate'), accountsLocked)}
                      <button type="button" aria-label={t('common.remove')} disabled={locked} onClick={() => setSplits(splits.length > 2 ? splits.filter((_, k) => k !== i) : [])} className="h-9 w-9 flex items-center justify-center rounded-md text-neutral-500 hover:text-red-600 disabled:opacity-40">
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    )

    // 5. The footer: today's actions under today's conditions (not twice: one „Zu tun“ or the okay
    // line holds already), and on an open line Mado books „Passt — ankreuzen“
    const done = pl.group === 'done'
    const okayKind = done ? pl.kind : null
    const inRow = new Set<string>([
      ...todo.flatMap(x => (x.kind === 'attachLater' ? ['attach'] : x.kind === 'pending' ? ['discard'] : x.kind === 'dup' ? ['skip', 'bookAnyway'] : x.kind === 'currency' ? ['skip'] : [])),
      ...(okayKind === 'inBookamat' && p.dup ? ['skip', 'bookAnyway'] : okayKind === 'skipped' ? ['reopen'] : []),
    ])
    const footerLeft = (
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {!inRow.has('attach') && v.line.status === 'booked' && v.line.receipt_path && !v.receiptDropped && v.booking && !v.booking.pdf_attached_at && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void attachLater(v)}>{t('expenses.attach')}</Button>
        )}
        {!inRow.has('skip') && v.line.status === 'open' && !p.pendingLine && <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => void setStatus(p, 'skipped')}>{t('expenses.skip')}</Button>}
        {!inRow.has('reopen') && v.line.status === 'skipped' && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void setStatus(p, 'open')}>{t('expenses.reopen')}</Button>}
        {!inRow.has('bookAnyway') && bookAnywayDue(p) && <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => ackDuplicate(v.line.id, p.dup!.id)}>{t('expenses.bookAnyway')}</Button>}
        {v.line.status === 'booked' && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setForget(v)}>{t('expenses.forget')}</Button>}
        {!inRow.has('discard') && p.pendingLine && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void discardAttempt(v)}>{t('expenses.discard')}</Button>}
      </div>
    )
    const looksRightId = `looks-right-${v.line.id}`
    const primary = !done && v.line.status === 'open' && (
      !p.bookable || (p.fifteen && !isChecked(p)) ? (
        <span title={t('expenses.looksRightFirst')} className="ml-auto">
          <Button type="button" variant="outline" focusableWhenDisabled disabled aria-describedby={looksRightId}><Check size={14} aria-hidden /> {t('expenses.looksRight')}</Button>
          <span id={looksRightId} className="sr-only">{t('expenses.looksRightFirst')}</span>
        </span>
      ) : isChecked(p) ? (
        <span className="ml-auto text-sm font-medium text-blue-700 dark:text-blue-300">{t('expenses.ticked')}</span>
      ) : (
        <Button type="button" className="ml-auto" disabled={busy || lineBusy(v.line.id)} onClick={() => looksRight(p)}><Check size={14} aria-hidden /> {t('expenses.looksRight')}</Button>
      )
    )
    const editorCls = `space-y-4 px-4 sm:pl-[4.625rem] sm:pr-6 pb-5 pt-1 outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800 rounded-md ${PHONE_BUTTONS_CLS}`

    if (done) {
      // „Erledigt“: what happened to the line, its actions, and the rest behind one fold
      const okay = okayOf(p, pl, placeCtx)
      const doneOpen = !!folds[id]?.done
      return (
        <div ref={editorBox} tabIndex={-1} className={editorCls}>
          {meta}
          {okay.length > 0 && (
            <div className="space-y-2">
              <p className="flex items-start gap-1.5 text-sm text-neutral-600 dark:text-neutral-300">
                <Check size={14} aria-hidden className={`mt-0.5 shrink-0 ${okayKind === 'booked' ? 'text-green-600 dark:text-green-400' : 'text-neutral-400'}`} />
                <span className="min-w-0 break-words">{okay.map(x => say(t, x)).join(' ')}</span>
              </p>
              {okayKind === 'inBookamat' && p.dup && v.line.status === 'open' && (
                <div className="flex flex-wrap items-center gap-2 pl-5">
                  {canSkip && skipButton}
                  <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => ackDuplicate(v.line.id, p.dup!.id)}>{t('expenses.bookAnyway')}</Button>
                  <span className="text-xs text-neutral-500 dark:text-neutral-400">{t('expenses.okay.otherPayment')}</span>
                </div>
              )}
              {okayKind === 'skipped' && v.line.status === 'skipped' && (
                <div className="pl-5"><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void setStatus(p, 'open')}>{t('expenses.reopen')}</Button></div>
              )}
            </div>
          )}
          {footerLeft}
          <div className={FOLD_BOX_CLS}>
            <button type="button" aria-expanded={doneOpen} onClick={() => fold(id, 'done', !doneOpen)} className={`${FOLD_HEAD_CLS} w-full px-3 py-2`}>
              {chevron(doneOpen)}
              <span className="font-semibold">{t('expenses.details.doneFold')}</span>
            </button>
            {doneOpen && (
              <div className="border-t border-neutral-200 dark:border-neutral-800 px-3 py-3 space-y-4">
                {receiptBlock}
                {bookingBlock}
                {foldBlocks}
              </div>
            )}
          </div>
        </div>
      )
    }

    return (
      <div ref={editorBox} tabIndex={-1} className={editorCls}>
        {meta}
        {receiptBlock}
        {todoBlock}
        {bookingBlock}
        {foldBlocks}
        <div className="flex flex-wrap items-center gap-2">
          {footerLeft}
          {primary}
        </div>
      </div>
    )
  }

  // „KI fragen“ / „Erneut fragen“ (PR 9c): Claude asked about the line now
  function askButton(p: Prepared, locked: boolean) {
    const { v } = p
    const running = !!asking[v.line.id]
    return (
      <Button type="button" variant="outline" size="sm" focusableWhenDisabled disabled={locked} aria-busy={running || undefined}
        aria-label={running ? undefined : t(v.ai ? 'expenses.ai.askAgainOf' : 'expenses.ai.askOf', { line: lineLabel(p) })}
        onClick={() => void askClaude(p)}>
        {running ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Sparkles size={12} aria-hidden />}
        {running ? t('expenses.ai.asking') : t(v.ai ? 'expenses.ai.askAgain' : 'expenses.ai.ask')}
      </Button>
    )
  }

  // „✦ Vorschlag von Claude“ in the open row (PR 9c): closed, its title, „Unsicher“ and a peek, with
  // „KI fragen“ / „Erneut fragen“ (unless „Zu tun“ has it) and „Als Buchungsregel speichern“ beside
  // it; open, Claude's values (G11), by which model and when, its title, what it was unsure of and
  // its reasoning in full (a guard's ⚠ note leads it) — or why there is none. A Buchungsregel's row
  // without Claude: the rule's name.
  function claudeFold(p: Prepared, locked: boolean, todo: readonly TodoItem[]) {
    const { v, row } = p
    const id = v.line.id
    const s = p.ai
    const askable = p.askable && claudeReady
    const canRule = canRuleOf(p)
    const label = lineLabel(p)
    const drafting = canRule && ruleDraft?.id === v.line.id
    const ruleButtonEl = canRule && (
      <Button ref={ruleButton} type="button" variant="ghost" size="sm" disabled={locked} aria-expanded={drafting}
        aria-label={t('expenses.ruleFromRow.buttonOf', { line: label })}
        onClick={() => (drafting ? closeRuleDraft() : openRuleDraft(p))}>
        <BookmarkPlus size={12} aria-hidden /> {t('expenses.ruleFromRow.button')}
      </Button>
    )
    const unknown = todo.find(x => x.kind === 'unknown')
    const ask = askable && !(unknown?.kind === 'unknown' && unknown.ask) && askButton(p, locked)
    const buttons = (ask || ruleButtonEl) && <div className="flex flex-wrap items-center gap-2">{ask}{ruleButtonEl}</div>
    // Nothing of Claude's to show or ask (Claude not set up, never asked): the rule's button alone, or
    // the Buchungsregel's name
    if (!s && !v.ai && !askable) {
      const vendor = v.kind === 'expense' ? (row as MatchedTransaction).vendor : null
      return buttons || (vendor && <p className="px-3 text-xs text-neutral-500 dark:text-neutral-400">{t('expenses.details.rule', { name: vendor.name })}</p>)
    }
    // Without a suggestion, one line says why — unless „Zu tun › Nicht erkannt“ says it: an answer the
    // line has outgrown (not used — its note alone, no title, no model), an answer Mado cannot use (the
    // row's notes say why; after too many failed asks the automatic run asks no more), or none asked yet
    const capped = askCapped(v.ai)
    const cappedText = () => {
      const count = v.ai?.attempts ?? 0
      return n(count, t('expenses.ai.cappedOne', { count }), t('expenses.ai.cappedOther', { count }))
    }
    const lead = s || unknown ? null
      : v.ai?.outdated ? { text: t('expenses.ai.note.outdated'), warn: true }
      : v.ai ? { text: capped ? `${t('expenses.ai.noAnswer')} ${cappedText()}` : t('expenses.ai.noAnswer'), warn: true }
      : askable ? { text: t(v.kind === 'expense' ? 'expenses.ai.none' : 'expenses.ai.noneCredit'), warn: false }
      : null
    if (!s && !lead) return buttons || null
    const open = !!folds[id]?.ai
    const unsure = !!s && (p.unsure.length > 0 || wholeUnsure(s))
    return (
      <div className="rounded-lg border border-violet-300 dark:border-violet-800/80">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
          <button type="button" aria-expanded={open} onClick={() => fold(id, 'ai', !open)} className={FOLD_HEAD_CLS}>
            <ChevronRight size={14} aria-hidden className={`shrink-0 text-neutral-400 transition-transform ${open ? 'rotate-90' : ''}`} />
            <Sparkles size={13} aria-hidden className="shrink-0 text-violet-600 dark:text-violet-400" />
            <span className={FOLD_TITLE_CLS}>
              <span className="font-semibold">{t('expenses.ai.title')}</span>
              {unsure && (
                <span className={`${UNSURE_CLS} shrink-0`} title={p.unsure.length ? t('expenses.ai.unsureParts', { parts: p.unsure.map(x => t(`expenses.ai.part.${x}`)).join(', ') }) : t('expenses.ai.unsureHint')}>
                  {t('expenses.ai.unsure')}
                </span>
              )}
            </span>
            <span className={FOLD_PEEK_CLS}>{s ? t('expenses.details.aiPeek') : lead?.text}</span>
          </button>
          {buttons}
        </div>
        {open && (
          <div className="border-t border-violet-200 dark:border-violet-900/70 px-3 py-2 space-y-1.5 text-xs text-neutral-700 dark:text-neutral-300">
            {s ? (
              <>
                {aiValues(p)}
                {v.ai && <p className="text-neutral-500 dark:text-neutral-400">{t('expenses.ai.meta', { model: v.ai.model, date: formatDate(v.ai.at, lang) })}</p>}
                <p className="break-words"><span className="font-medium">{t('expenses.title')}:</span> {s.title || '—'}</p>
                {p.unsure.length > 0 && (
                  <p className="text-amber-800 dark:text-amber-300">{t('expenses.ai.unsureParts', { parts: p.unsure.map(x => t(`expenses.ai.part.${x}`)).join(', ') })}</p>
                )}
                {s.reasoning && <p className="whitespace-pre-line break-words"><span className="font-medium">{t('expenses.ai.reasoning')}:</span> {s.reasoning}</p>}
              </>
            ) : lead && (
              <p className={`break-words ${lead.warn ? 'text-amber-800 dark:text-amber-300' : 'text-neutral-600 dark:text-neutral-400'}`}>{lead.text}</p>
            )}
          </div>
        )}
      </div>
    )
  }

  // D15 (1): a debit no Buchungsregel books, on a business Steuerkonto (a fixed rule's row: one the
  // owner moved off the rule's own), without a Beleg — „Ohne Beleg buchen“ when there is none
  // (lib/expenses/ai-page.ts receiptNet). Shown while it is ticked, so it can be unticked. `inline`:
  // in „Zu tun › Beleg“, its hint (with the safety net's sentence) behind ⓘ
  function noReceiptBox(p: Prepared, locked: boolean, mode: 'box' | 'inline' = 'box') {
    const { v } = p
    if (v.kind !== 'expense' || v.line.status !== 'open' || p.pendingLine || receiptAttached(v)) return null
    if (!p.net.applies && !p.typed.no_receipt) return null
    const hintId = `no-receipt-${v.line.id}`
    if (mode === 'inline') {
      const hint = `${t('expenses.noReceiptHint')} ${t('expenses.ai.note.belegNet')}`
      const shown = !!folds[v.line.id]?.hint
      return (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className={CHECKBOX_CLS} checked={!!p.typed.no_receipt} disabled={locked} aria-describedby={hintId}
              onChange={e => setNoReceipt(p, e.target.checked)} />
            <span>{t('expenses.noReceipt')}</span>
          </label>
          <button type="button" aria-label={t('expenses.noReceiptHintToggle')} aria-expanded={shown} aria-controls={hintId} onClick={() => fold(v.line.id, 'hint', !shown)}
            className="rounded-full text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800">
            <Info size={14} aria-hidden />
          </button>
          {receiptUnsure(p.ai) && <span className={UNSURE_CLS}>{t('expenses.ai.receiptUnsure')}</span>}
          <span id={hintId} className={shown ? 'basis-full text-xs text-neutral-600 dark:text-neutral-400' : 'sr-only'}>{hint}</span>
        </span>
      )
    }
    return (
      <div className="rounded-md border border-amber-200 dark:border-amber-900 bg-amber-50/60 dark:bg-amber-950/20 px-3 py-2 space-y-1">
        <label className="flex flex-wrap items-center gap-2 text-sm">
          <input type="checkbox" className={CHECKBOX_CLS} checked={!!p.typed.no_receipt} disabled={locked} aria-describedby={hintId}
            onChange={e => setNoReceipt(p, e.target.checked)} />
          <span>{t('expenses.noReceipt')}</span>
          {receiptUnsure(p.ai) && <span className={UNSURE_CLS}>{t('expenses.ai.receiptUnsure')}</span>}
        </label>
        <p id={hintId} className="text-[11px] text-neutral-600 dark:text-neutral-400">{t('expenses.noReceiptHint')}</p>
      </div>
    )
  }

  // Claude's suggestion as Claude made it, first in its fold (G11; the fields show what is booked):
  // the accounts by name, the rate, BA Betrag, the country, the UID; „Unsicher“ where it was not sure
  function aiValues(p: Prepared) {
    const s = p.ai
    if (!s) return null
    const nameOf = (list: BookamatAccount[] | undefined, id: number) => (id ? list?.find(a => a.id === id)?.name ?? `#${id}` : '—')
    const values = p.v.kind === 'expense'
      ? (() => {
        const e = s as AiSuggestion
        return [nameOf(p.lists?.cost_accounts, e.cost_account_id), nameOf(p.lists?.purchasetax_accounts, e.purchasetax_account_id),
          t('expenses.ai.rateOf', { value: e.tax_percent }), t('expenses.ai.baOf', { value: e.deductibility_amount_percent })]
      })()
      : (() => {
        const i = s as AiIncomeRowSuggestion
        return [nameOf(p.lists?.revenue_accounts, i.revenue_account_id), nameOf(p.lists?.purchasetax_accounts, i.vat_account_id), t('expenses.ai.rateOf', { value: i.vat_percent })]
      })()
    const where = [s.country || 'AT', s.vatin ? t('expenses.ai.vatinOf', { value: s.vatin }) : ''].filter(Boolean)
    return (
      <p className="leading-snug text-violet-800 dark:text-violet-300 break-words">
        <Sparkles size={11} aria-hidden className="inline-block align-[-1px] mr-1" />
        {[...values, ...where].join(' · ')}
        {p.unsure.length > 0
          ? <span className={`${UNSURE_CLS} ml-1.5`}>{t('expenses.ai.unsureParts', { parts: p.unsure.map(x => t(`expenses.ai.part.${x}`)).join(', ') })}</span>
          : wholeUnsure(s) && <span className={`${UNSURE_CLS} ml-1.5`}>{t('expenses.ai.unsure')}</span>}
      </p>
    )
  }

  // What the line's Gmail search found and did not attach, each with „Vorschau“ and „Anhängen“
  function candidates(p: Prepared, locked: boolean) {
    const list = kind === 'expense' ? (p.row as MatchedTransaction).gmail_candidates ?? [] : []
    if (!list.length) return null
    const tx = p.row.transaction
    const bankNumber = bankInvoice(tx)?.number ?? null
    return (
      <div className="space-y-1">
        <p className="text-xs font-medium text-neutral-600 dark:text-neutral-300">{t('expenses.gmailFound')}</p>
        <ul className="space-y-1">
          {list.map(c => (
            <li key={`${c.message_id}:${c.part_id ?? ''}`} className="flex flex-wrap items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
              <span className="min-w-0 break-words">{gmailCandidateLine(c, tx, bankNumber)}</span>
              {gmailReadable && gmailPreviewable(c) && (
                <a href={`/api/bank-lines/${p.v.line.id}/receipts/preview?message_id=${encodeURIComponent(c.message_id)}&part_id=${encodeURIComponent(c.part_id ?? '')}`}
                  target="_blank" rel="noopener noreferrer" aria-label={t('expenses.gmailPreviewOf', { file: c.file_name ?? c.subject })}
                  className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100">
                  <Eye size={12} /> {t('expenses.gmailPreview')}
                </a>
              )}
              {gmailReadable && gmailAttachable(c) && p.v.line.status === 'open' && !p.pendingLine && !handReceipt(p.v.line) && (
                <button type="button" disabled={locked} onClick={() => void attachCandidate(p, c)} aria-label={t('expenses.gmailAttachOf', { file: c.file_name ?? c.subject })}
                  className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100 disabled:opacity-50">
                  <Paperclip size={12} /> {t('expenses.gmailAttach')}
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    )
  }


  // „Hinweise“ in the open row: the row's notes, but what „Zu tun“ says already (its Gmail note, a
  // fact check, why Claude failed, the duplicate, …) and a problem its field says under it
  function notes(p: Prepared, { todo }: { todo: readonly TodoItem[] }) {
    const { v, row, dup, problems, refund } = p
    const has = (kind: TodoItem['kind']) => todo.some(x => x.kind === kind)
    const said = new Set<string | null>(todo.flatMap(x =>
      (x.kind === 'reviewNote' ? [x.note] : x.kind === 'receipt' && x.gmail ? [x.gmail] : x.kind === 'photoSplit' ? [noteOfSplit(x.split)] : [])))
    const inTodo = new Set(todo.flatMap(x => (x.kind === 'problem' ? [x.problem] : [])))
    const dupInTodo = todo.some(x => x.kind === 'dup' && x.dup.id === dup?.id)
    const out: { text: string; tone: 'warn' | 'error' | 'info' }[] = []
    if (v.madoDocument) out.push({ text: v.madoDocument, tone: 'info' })
    if (v.gate) out.push({ text: v.gate, tone: 'info' })
    if (hints[v.line.line_key]) out.push({ text: hints[v.line.line_key], tone: 'warn' })
    if (refund) out.push({ text: row.match_note ?? refund, tone: 'info' })
    else {
      // The row's notes (PR 9c): those the page knows in the UI's language, each on a line; the
      // safety net's (D15) as the owner set the line now, after an outdated answer's
      const parts = noteLines(noteParts(row.match_note).filter(x => !said.has(x)).join(' · '))
        .filter(x => x.kind !== 'belegNet' && !(x.kind === 'outdated' && has('unknown')))
      const word = (x: { kind: NoteKind; text: string }) => {
        const key = NOTE_KEY[x.kind]
        return { text: key ? t(key) : x.text, tone: NOTE_TONE[x.kind] }
      }
      out.push(...parts.filter(x => x.kind === 'outdated').map(word))
      if (p.net.required && v.line.status === 'open' && !v.gate && !v.madoDocument) out.push({ text: t('expenses.ai.note.belegNet'), tone: 'warn' })
      out.push(...parts.filter(x => x.kind !== 'outdated').map(word))
    }
    // Why Claude gave no suggestion (PR 9c): a note the page words itself (the lists not loadable,
    // the answer unreadable), else as the server put it
    if (row.ai_error && !has('aiError')) {
      const key = NOTE_KEY[noteKind(row.ai_error)]
      out.push({ text: key ? t(key) : row.ai_error, tone: 'error' })
    }
    if (row.duplicate_check_failed && !has('checkFailed')) out.push({ text: t('expenses.checkFailed', { error: row.duplicate_check_failed }), tone: 'error' })
    if (dup && !dupInTodo) out.push({ text: say(t, foundText(dup.certain ? 'expenses.duplicateCertain' : 'expenses.duplicatePossible', dup, placeCtx.day)), tone: dup.certain ? 'info' : 'warn' })
    if (p.pendingLine && !has('pending')) out.push({ text: t('expenses.pendingHint'), tone: 'warn' })
    if (p.invalid && v.line.status === 'open' && !has('invalid')) out.push({ text: t('expenses.invalid'), tone: 'error' })
    if (v.line.status === 'open' && !v.gate && !v.madoDocument && !p.rereads) {
      for (const pr of problems) {
        if (inTodo.has(pr) || (pr.line == null && problemField(pr.code, v.kind))) continue
        out.push({ text: pr.message, tone: pr.blocking ? 'error' : 'warn' })
      }
    }
    return out
  }

  // A booking's error as the page words it (the Beleg's own reason kept), else as the server put it
  const resultError = (r: Extract<LineResult, { status: 'error' }>): string => {
    const own = r.code ? RESULT_TEXT.get(r.code) : undefined
    if (!own) return r.error
    return own.why && r.reason ? t(own.why, { reason: r.reason }) : t(own.text)
  }

  // The last booking's Ergebnis card (redesign 4/5), until ✕ or the next booking: a line in it opens
  // its row (held there while open), „Die n wieder ankreuzen“ ticks the lines out of time again
  const resultCard = results && results.items.length > 0 && !results.closed && (
    <BookResult id={`book-result-${kind}`} items={results.items} labels={results.labels} worded={resultError}
      now={id => { const p = byId.get(id); return p ? { bookable: p.bookable && !lineBusy(id), checked: isChecked(p) } : null }}
      kindOf={id => { const p = byId.get(id); return p ? { kind: p.v.kind, year: p.year } : null }}
      present={id => lines.some(l => l.line.id === id)} busy={busy} lineBusy={lineBusy}
      onOpen={id => {
        openLine(id)
        // Its row's head in view and focused (the editor under it may be taller than the screen) — a
        // row in „Erledigt“ (a line left out) with „Erledigt“ opened first
        requestAnimationFrame(() => {
          const toggle = document.getElementById(`line-${id}-toggle`)
          const fold = toggle?.closest('details')
          if (fold && !fold.open) fold.open = true
          toggle?.scrollIntoView({ block: 'start' })
          toggle?.focus({ preventScroll: true })
        })
      }}
      onRetick={ids => {
        tickLines(true, lines.filter(l => ids.includes(l.line.id) && !lineBusy(l.line.id)))
        // The button goes with the ticks: the focus to „N buchen“, which the ticks bring
        requestAnimationFrame(() => document.getElementById(`book-${kind}`)?.focus())
      }}
      onBookAnyway={ackDuplicate}
      onClose={() => {
        setResults(r => r && { ...r, closed: true })
        // The focus to „Braucht dich“ (a credits list without one: its first group)
        requestAnimationFrame(() => (document.getElementById(`group-needs-${kind}`) ?? document.getElementById(`group-ready-${kind}`) ?? document.getElementById(`done-${kind}`))?.focus())
      }} />
  )

  const dialogs = (
    <>
      <ConfirmDialog
        open={!!forget}
        title={t('expenses.forgetTitle')}
        description={forget?.booking ? t('expenses.forgetText', { id: forget.booking.booking_id }) : ''}
        confirmLabel={t('expenses.forget')}
        destructive
        busy={busy}
        onConfirm={() => { if (forget) void forgetBooking(forget) }}
        onCancel={() => setForget(null)}
      />
      <ConfirmDialog
        open={!!forceDiscard}
        title={t('expenses.discardForceTitle')}
        description={t('expenses.discardForceText')}
        confirmLabel={t('expenses.discardForce')}
        destructive
        busy={busy}
        onConfirm={() => { if (forceDiscard) void discardAttempt(forceDiscard, true) }}
        onCancel={() => setForceDiscard(null)}
      />
      <ConfirmDialog
        open={!!skipAllIds}
        title={skipAllIds ? plural(skipAllIds.filter(id => !lineBusy(id)).length, 'expenses.skipAllTitleOne', 'expenses.skipAllTitle') : ''}
        description={t('expenses.skipAllText')}
        confirmLabel={t('expenses.skip')}
        busy={busy}
        onConfirm={() => { if (skipAllIds) void skipAll(skipAllIds) }}
        onCancel={() => setSkipAllIds(null)}
      />
    </>
  )

  // D23: „Belege ablegen“, with Claude's reader (it reads every PDF); the Amazon debits D14 leaves
  // until their Beleg is there
  const switchFrom = gmail?.switchFrom ?? null
  // D23 review: also without the reader — the inbox's PDFs are listed to discard (none: nothing shown)
  const drop = kind === 'expense' && (
    <div className="px-4 sm:px-6 empty:hidden">
      <ReceiptDrop reader={!!gmail?.reader} switchFrom={switchFrom} disabled={busy || phoneRun === 'attaching'} onRunning={setDropping} onDone={dropDone} inboxChanges={inboxChanges}
        amazonWaiting={claudeReady ? prepared.filter(p => amazonWaiting(p.v, p.row, switchFrom)).length : 0} compact level={lines.length ? 4 : 3} />
    </div>
  )

  // Job 2: what the run over the phone's card receipts does or did; nothing while it only looks
  const phoneNote = phoneRun === 'reading' || phoneRun === 'attaching' ? (
    <p className="flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300 px-4 sm:px-6"><Loader2 size={13} aria-hidden className="shrink-0 animate-spin" /> {t('expenses.phone.running')}</p>
  ) : phoneSaid && (phoneSaid.count > 0 || phoneSaid.error) ? (
    <div className="space-y-1 text-xs px-4 sm:px-6">
      {phoneSaid.count > 0 && <p className="flex items-center gap-1.5 text-neutral-600 dark:text-neutral-300"><Check size={13} aria-hidden className="shrink-0 text-green-600 dark:text-green-400" /> {t('expenses.phone.attached', { count: phoneSaid.count })}</p>}
      {phoneSaid.error && <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400"><AlertTriangle size={13} aria-hidden className="shrink-0 mt-px" /> <span className="min-w-0 break-words">{t('expenses.phone.failed', { error: phoneSaid.error })}</span></p>}
    </div>
  ) : null

  // The summary of the debits (none for the credits): what still needs the owner, what is done
  const summaryBlock = kind === 'expense' && (
    <LinesSummary headline={say(t, summary.headline)} sub={lines.length ? say(t, summary.sub) : t('expenses.noDebits')}
      working={working ? plural(working, 'expenses.sum.workingOne', 'expenses.sum.workingOther') : null}
      aria={say(t, summary.aria)} bar={{ booked, other: done - booked, ready, needs }} />
  )

  if (!lines.length) {
    return (
      <>
        {summaryBlock}
        {notices}
        {phoneNote}
        {resultCard}
        {drop}
        {/* The debits' summary says it already */}
        {kind !== 'expense' && <p className="text-sm text-neutral-500 dark:text-neutral-400 px-4 sm:px-6 py-4">{t('expenses.noOtherCredits')}</p>}
        {dialogs}
      </>
    )
  }

  // Receipts from Gmail (PR 9b): why none can be searched or read
  const gmailNote = kind === 'expense' && gmail && (
    !gmail.read || gmailBlocked ? (
      <p role="status" className="mx-4 sm:mx-6 rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
        {t('expenses.gmailReconnect')} <a href="/api/gmail/auth" className="underline underline-offset-2">{t('expenses.gmailReconnectLink')}</a>
      </p>
    ) : !gmail.reader && (
      <p className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400 px-4 sm:px-6"><AlertTriangle size={13} /> {t('expenses.gmailReaderMissing')}</p>
    )
  )

  // A date as the rows write it: „02.12.“ („02.12.26“ when the lines span two years)
  const twoYears = new Set(lines.map(l => String(l.line.booked_on).slice(0, 4))).size > 1
  const shortDate = (iso: string) => {
    const [y, m, d] = String(iso).slice(0, 10).split('-')
    return lang === 'de' ? `${d}.${m}.${twoYears ? y.slice(2) : ''}` : `${d}/${m}${twoYears ? `/${y.slice(2)}` : ''}`
  }

  // One row as placed: collapsed its title, chip, hint, date and amount; open, the editor
  const row = (pl: Place) => {
    const p = byId.get(pl.id)
    if (!p) return null
    const { v, payload } = p
    const id = v.line.id
    const tx = p.row.transaction
    const chip = { text: say(t, pl.chip.text), title: pl.chip.title ? say(t, pl.chip.title) : undefined, cls: chipCls(pl.chip.tone) }
    return (
      <ExpenseRow key={id} id={id} zone={pl.group}
        title={payload.title || tx.counterparty || '—'} titleAttr={`${formatDate(v.line.booked_on, lang)} · ${tx.counterparty || '—'}`}
        chip={chip}
        doneIcon={pl.group !== 'done' ? null : pl.kind === 'booked' ? 'booked' : pl.kind === 'inBookamat' || (pl.kind === 'beforeSwitch' && p.dup?.certain) ? 'found' : 'other'}
        hint={pl.hint.map(h => ({ text: say(t, h.text), tone: h.tone }))}
        live={searching[id] ? t('expenses.gmailSearching') : asking[id] ? t('expenses.ai.asking') : reading[id] ? t('expenses.receiptReading') : p.rereads ? t('expenses.yearLoading', { year: p.year }) : null}
        warn={pl.group === 'ready' ? warnNotes(p, hints[v.line.line_key]).map(x => say(t, x)) : []}
        ai={!!p.ai && pl.group !== 'done'} receipt={!!v.line.receipt_path}
        date={shortDate(v.line.booked_on)} amount={money(Number(v.line.amount))}
        box={p.bookable ? { checked: isChecked(p), disabled: busy || lineBusy(id), label: t(p.pendingLine ? 'expenses.rebook' : 'expenses.select'), onChange: on => tickLines(on, [v]) } : null}
        tinted={isChecked(p)} expanded={open === id} onToggle={() => toggleOpen(id)}>
        {open === id && editor(p, pl)}
      </ExpenseRow>
    )
  }

  // A group's head: its dot, name and count (the target of the focus when its rows go)
  const groupHead = (g: Group, count: number, lead?: React.ReactNode) => (
    <div className="flex items-center gap-2 sm:gap-3 px-4 sm:px-6 py-3">
      {lead}
      <h3 id={`group-${g}-${kind}`} tabIndex={-1} className="flex items-center gap-2 text-sm font-semibold outline-none">
        <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${GROUP_DOT[g]}`} />
        {t(GROUP_KEY[g])}
        <span className={`font-normal tabular-nums ${COUNT_CLS}`}>{count}</span>
      </h3>
    </div>
  )

  const needsRows = shown.filter(pl => pl.group === 'needs')
  const readyRows = shown.filter(pl => pl.group === 'ready')
  const doneRows = shown.filter(pl => pl.group === 'done')
  // „alle“: the „Bereit“ group's lines that can be booked and are „Bereit“ (today's bulk: bookable,
  // pill 'ready'), ticked and unticked together — never a row only held there (one booked, skipped,
  // edited past booking, or of another pill)
  const readyLines = readyRows.flatMap(pl => byId.get(pl.id) ?? []).filter(p => p.bookable && p.pill === 'ready')
  const allChecked = readyLines.length > 0 && readyLines.every(isChecked)
  // „Erledigt“ by sub-group, in their order; a sub-group shows 8 rows (and the row open) until „weitere anzeigen“
  const doneGroups = DONE_ORDER.map(k => ({ k, rows: doneRows.filter(pl => doneGroupOf(pl) === k) })).filter(g => g.rows.length > 0)
  const doneParts = DONE_LINE_ORDER.filter(k => summary.doneBy[k] > 0)
  // „Alle {count} überspringen…“: the lines it skips (not one Gmail, Claude or a read works on)
  const skipIds = beforeSwitchIds(shown).filter(id => !lineBusy(id))
  const showMore = (k: DoneKind, rows: readonly Place[]) => {
    // The first row shown now takes the focus from the button, which goes
    const next = rows.find((pl, i) => i >= DONE_ROWS && pl.id !== open)
    setDoneMore(m => ({ ...m, [k]: true }))
    if (next) requestAnimationFrame(() => document.getElementById(`line-${next.id}-toggle`)?.focus())
  }

  return (
    <div className="space-y-3">
      <p role="status" className="sr-only">{announcement}</p>
      {summaryBlock}
      {notices}
      {phoneNote}
      {gmailNote}
      {!claudeReady && prepared.some(p => p.askable) && (
        <p className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400 px-4 sm:px-6"><AlertTriangle size={13} aria-hidden /> {t('expenses.ai.missing')}</p>
      )}
      {uidMissing && (
        <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400 px-4 sm:px-6">
          <AlertTriangle size={13} aria-hidden className="shrink-0 mt-px" />
          <span>{t('expenses.ai.uidMissing')} <Link href="/settings" className="underline underline-offset-2">{t('expenses.ai.uidMissingLink')}</Link></span>
        </p>
      )}
      {Object.entries(accountsErrors).filter(([year]) => prepared.some(p => String(p.year) === year && p.problems[0]?.code !== 'year')).map(([year, error]) => (
        <p key={year} className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400 px-4 sm:px-6"><AlertTriangle size={13} /> {accountsErrorText(t, year, error)}</p>
      ))}
      {resultCard}

      <div className="divide-y divide-neutral-100 dark:divide-neutral-800 border-y border-neutral-100 dark:border-neutral-800">
        {(kind === 'expense' || needsRows.length > 0) && (
          <section aria-labelledby={`group-needs-${kind}`} className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {/* the strip „Belege ablegen“ under the head, with room below it when it shows */}
            <div className="[&>div+div:not(:empty)]:pb-3">
              {groupHead('needs', needsRows.length)}
              {drop}
            </div>
            {needsRows.length ? needsRows.map(row) : (
              <p className="px-4 sm:px-6 py-3 text-sm text-neutral-500 dark:text-neutral-400">{t('expenses.group.needsEmpty')}</p>
            )}
          </section>
        )}
        {(kind === 'expense' || readyRows.length > 0) && (
          <section aria-labelledby={`group-ready-${kind}`} className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {groupHead('ready', readyRows.length, readyLines.length > 0 && (
              <label className="flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400 cursor-pointer">
                <input type="checkbox" className={CHECKBOX_CLS} checked={allChecked} disabled={busy} aria-label={t('expenses.selectAll')}
                  onChange={e => tickLines(e.target.checked, readyLines.map(p => p.v))} />
                {t('expenses.group.all')}
              </label>
            ))}
            {readyRows.length ? readyRows.map(row) : (
              <p className="px-4 sm:px-6 py-3 text-sm text-neutral-500 dark:text-neutral-400">{t('expenses.group.readyEmpty')}</p>
            )}
          </section>
        )}
        {doneRows.length > 0 && (
          <details className="group/done">
            <summary id={`done-${kind}`}
              className="list-none [&::-webkit-details-marker]:hidden cursor-pointer flex flex-wrap items-center gap-x-2 sm:gap-x-3 gap-y-1 px-4 sm:px-6 py-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                <ChevronRight size={14} aria-hidden className="text-neutral-400 transition-transform group-open/done:rotate-90" />
              </span>
              {/* a heading (allowed in a summary), so the sub-groups' h4s stand under „Erledigt“ */}
              <h3 id={`group-done-${kind}`} className="flex items-center gap-2 text-sm font-normal">
                <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${GROUP_DOT.done}`} />
                <span className="font-semibold">{t('expenses.group.done')}</span>
                <span className={`tabular-nums ${COUNT_CLS}`}>{doneRows.length}</span>
              </h3>
              <span className="order-last basis-full pl-7 sm:order-none sm:basis-auto sm:pl-0 text-xs sm:text-sm text-neutral-500 dark:text-neutral-400">
                {summary.doneLine.map((part, i) => (
                  <span key={doneParts[i]}>
                    {i > 0 && ' · '}
                    <span className={doneParts[i] === 'booked' ? 'text-green-700 dark:text-green-400' : ''}>{say(t, part)}</span>
                  </span>
                ))}
              </span>
              <span className="sm:ml-auto text-xs sm:text-sm text-neutral-500 dark:text-neutral-400 underline underline-offset-4">
                <span className="group-open/done:hidden">{t('expenses.group.show')}</span>
                <span className="hidden group-open/done:inline">{t('expenses.group.hide')}</span>
              </span>
            </summary>
            <div className="divide-y divide-neutral-100 dark:divide-neutral-800 border-t border-neutral-100 dark:border-neutral-800">
              {doneGroups.map(({ k, rows }) => {
                const visible = doneMore[k] ? rows : rows.filter((pl, i) => i < DONE_ROWS || pl.id === open)
                const more = rows.length - visible.length
                return (
                  <div key={k} className="divide-y divide-neutral-100 dark:divide-neutral-800">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 sm:pl-[3.25rem] sm:pr-6 py-2 bg-neutral-50/60 dark:bg-neutral-800/30">
                      <h4 className="text-xs font-semibold text-neutral-600 dark:text-neutral-300">
                        {k === 'beforeSwitch' ? t(DONE_HEAD[k], { date: formatDate(switchDate ?? '', lang) }) : t(DONE_HEAD[k])}{' '}
                        <span className={`ml-1.5 font-normal tabular-nums ${COUNT_CLS}`}>{rows.length}</span>
                      </h4>
                      {k === 'beforeSwitch' && skipIds.length > 0 && (
                        <button type="button" disabled={busy} onClick={() => setSkipAllIds(skipIds)}
                          className="ml-auto text-xs text-neutral-600 dark:text-neutral-300 underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100 disabled:opacity-50">
                          {plural(skipIds.length, 'expenses.skipAllOne', 'expenses.skipAll')}
                        </button>
                      )}
                    </div>
                    {visible.map(row)}
                    {more > 0 && (
                      <div className="px-4 sm:pl-[3.25rem] sm:pr-6 py-2">
                        <button type="button" onClick={() => showMore(k, rows)}
                          className="text-xs text-neutral-600 dark:text-neutral-300 underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100">
                          {t('expenses.group.more', { count: more })}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </details>
        )}
      </div>

      {/* The book bar (redesign 4/5): while a line is ticked or a booking runs, at the bottom of the
          screen (above a phone's tab bar) until the list ends; in it D24's status while „N buchen“
          goes on by itself with the lines a request had no time for */}
      {barShown && (
        <div className="sticky bottom-[calc(3.5rem_+_env(safe-area-inset-bottom))] md:bottom-0 z-10 -mx-px -mt-[calc(0.75rem+1px)] px-4 sm:px-6 py-3 bg-white/95 dark:bg-neutral-900/95 backdrop-blur border-t border-neutral-200 dark:border-neutral-700 flex flex-wrap items-center gap-3">
          <Button type="button" id={`book-${kind}`} disabled={!chosen.length || busy || dropping || phoneRun !== 'done'} onClick={() => void book()} className="px-4 flex-1 sm:flex-none" aria-describedby={`book-hint-${kind}`}>
            {booking ? t('expenses.booking') : plural(chosen.length, 'expenses.bookOne', 'expenses.bookOther')}
          </Button>
          <span className="text-sm tabular-nums">{money(Math.round(chosen.reduce((s, p) => s + Number(p.v.line.amount), 0) * 100) / 100)}</span>
          <span title={t('expenses.bookHint')} aria-hidden className="max-sm:hidden text-neutral-400 dark:text-neutral-500"><Info size={14} aria-hidden /></span>
          <span id={`book-hint-${kind}`} className="sr-only">{t('expenses.bookHint')}</span>
          <p role="status" className="empty:sr-only text-xs text-neutral-500 dark:text-neutral-400">
            {busy && continuing ? plural(continuing, 'expenses.bookContinueOne', 'expenses.bookContinueOther') : null}
          </p>
        </div>
      )}

      {dialogs}
    </div>
  )
}
