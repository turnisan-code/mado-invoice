// Booking a batch of statement lines Claude prepared (9d, decision D9 (b)): 1–25 debits the
// „Kontoauszug“ page ticks by itself („Bereit“, the owner's answer to Q2), checked by the booking's
// own dry run (lib/expenses/batch.ts prepareBatch), then booked once the owner approved the batch
// in Mado with a fresh authenticator code (Q4 (a)) by „N buchen“'s own code (lib/expenses/book.ts
// bookLines): each line only with the booking pinned when it was prepared, and a booking Bookamat
// refuses not corrected and posted again (`heal: false`, Q9 (a)). Claude changes nothing on a line
// (Q6 (a)).
//
// Always approved in Mado: forceApp here, and the database whatever the app sends — stored as
// 'app', never claimed by confirm_action, never 'chat' in the policy, a fresh code even with the
// owner's code setting off (20261215_mcp_expenses.sql). Not in ACTION_KINDS, the owner's policy.
//
// What is stored: each line's id with the fingerprint of its booking (ActionPreparation.args, so
// the dry run runs once); the fingerprint of the Mado state the booking reads — each line's
// updated_at (the database moves it on every change: review, Beleg, „ohne Beleg“, Claude's answer,
// a claim), status and open attempt, the Buchungsregeln with their updated_at, and the settings the
// booking reads without the API key —, compared on view, on approve and before the run, without
// Bookamat (9d spec §4.4); and the approval card. Bookamat is read again by the run, as „N buchen“
// reads it, and each line's booking is compared with its pinned fingerprint just before it is
// posted.
//
// Imports nothing of the email or PDF services (common.ts), so its tests run under node.
import { z } from 'zod'
import { cutIbans, prepareBatch, readBatchState, dupText, type Batch, type BatchAmount, type BatchLine, type BatchPreview, type BatchState } from '@/lib/expenses/batch'
import { bookLines, type LineResult, type LineSettings } from '@/lib/expenses/book'
import { LINE_SETTINGS_COLUMNS } from '@/lib/expenses/input'
import { MAX_BOOK } from '@/lib/expenses/limits'
import { linesWithPhoto } from '@/lib/expenses/receipt-inbox'
import { bucketReceipt } from '@/lib/expenses/receipt-load'
import type { DictKey } from '@/lib/i18n'
import { appUrl } from '../config'
import { McpToolError } from '../errors'
import { fingerprintOf } from '../fingerprint'
import { defineAction, type ActionOutcome, type ServiceContext } from '../types'
import { notice, refuse } from './refuse'
import { money, word, type Worded } from './words'

// The run's own deadline: the approval's Server Action may take 300 s (approve/[id]/page.tsx
// maxDuration) and passes none (ctx.deadline null), and without one bookLines skips its time
// guards (no post in a run's last seconds, a Beleg's attach). Counted from the run's start, a few
// seconds after the Server Action's (the state compared, the code checked, the claim): the rest is
// kept for the last post and attach under way and for recording the outcome. A line without time
// left is not posted and says „erneut buchen“.
export const RUN_MS = 240_000
// What preparing leaves of the tool's deadline for storing the batch and answering
export const PREPARE_MARGIN_MS = 5_000

export const STATEMENT_PATH = '/bank'

const eachOnce = (ids: readonly string[]) => new Set(ids).size === ids.length
const ONCE = 'each statement line only once'

// What the tool passes: the lines' ids (step 3's prepare_expense_booking)
const inputSchema = z.object({
  line_ids: z.array(z.uuid()).min(1).max(MAX_BOOK).refine(eachOnce, ONCE),
})
// What is stored: each line with the fingerprint of the booking its dry run built (as „N buchen“
// sends it, lib/expenses/input.ts parseBookEntries)
const argsSchema = z.object({
  lines: z.array(z.object({ id: z.uuid(), fingerprint: z.string().regex(/^[0-9a-f]{8}$/) })).min(1).max(MAX_BOOK)
    .refine(lines => eachOnce(lines.map(l => l.id)), ONCE),
})
type Input = z.output<typeof inputSchema>
type Args = z.output<typeof argsSchema>

// The settings the booking reads (the booking route's columns), never the API key
const SETTINGS_KEYS = LINE_SETTINGS_COLUMNS.split(',').map(k => k.trim()).filter(k => k && k !== 'bookamat_api_key')

/** The fingerprint of the Mado state a batch's booking reads (no Bookamat, no API key). */
export function batchFingerprint(state: BatchState, settings: object): string {
  const s = settings as Record<string, unknown>
  return fingerprintOf({
    lines: state.lines,
    rules: state.rules,
    settings: Object.fromEntries(SETTINGS_KEYS.map(k => [k, s[k] ?? null])),
  })
}

/** The lines another batch waiting for the owner holds (any connection's, unexpired). */
export async function pendingBatchLines(ctx: ServiceContext, now = Date.now()): Promise<Set<string>> {
  const { data, error } = await ctx.supabase.from('mcp_actions').select('args')
    .eq('kind', 'book_expenses').eq('status', 'pending').gt('expires_at', new Date(now).toISOString())
  if (error) throw error
  const out = new Set<string>()
  for (const row of (data ?? []) as { args: unknown }[]) {
    const parsed = argsSchema.safeParse(row.args)
    if (parsed.success) for (const l of parsed.data.lines) out.add(l.id)
  }
  return out
}

type ReadyLine = Extract<BatchLine, { ok: true }>
export type CardLine = BatchPreview & { id: string }

// Nothing is prepared while a line is refused: each refusal, in the owner's German as Mado shows
// it, goes to Claude with the line's id (as prepare_issue lists an incomplete draft's problems),
// any IBAN in it cut to its last four characters as in Claude's list of the lines (a line from an
// account that is not a business account names that account). Bookamat busy or at its limit is
// said first: preparing again later helps.
function refusedBatch(ctx: ServiceContext, batch: Batch): McpToolError {
  const refused = batch.lines.filter((l): l is Extract<BatchLine, { ok: false }> => !l.ok)
  const vars = { count: refused.length, total: batch.lines.length }
  const key: DictKey = batch.refusedForNow === 'rate_limited' ? 'mcp.approve.refusals.expensesRateLimited'
    : batch.refusedForNow === 'busy' ? 'mcp.approve.refusals.expensesBusy'
    : refused.length === 1 ? 'mcp.approve.refusals.expenseLineOne' : 'mcp.approve.refusals.expenseLines'
  return refuse(ctx, key, vars, 'invalid_input', {
    lines: refused.map(l => ({ id: l.id, code: l.code, reason: cutIbans(l.reason), ...(l.pill ? { state: l.pill } : {}) })),
    ...(batch.refusedForNow ? { bookamat: batch.refusedForNow } : {}),
    statement_url: appUrl(STATEMENT_PATH),
  })
}

const cents = (n: number) => Math.round(n * 100) / 100
const yearsOf = (lines: readonly CardLine[]) => [...new Set(lines.map(l => l.bookingDate.slice(0, 4)))].sort()

export function batchSummary(lines: readonly CardLine[]): Worded {
  const amount = money(cents(lines.reduce((s, l) => s + Math.abs(l.amount), 0)))
  const years = { list: yearsOf(lines) }
  return lines.length === 1
    ? notice('mcp.approve.labels.bookExpensesOne', { amount, years })
    : notice('mcp.approve.labels.bookExpenses', { count: lines.length, amount, years })
}

// What the owner should know before approving: Bookamat's refusals are not corrected (Q9 (a)); a
// Buchungsregel's Beleg follows the post as time allows; bookings set aside with „Trotzdem buchen“
export function batchNotices(lines: readonly CardLine[]): Worded[] {
  const out: Worded[] = [notice('mcp.approve.notices.expensesNoHeal')]
  if (lines.some(l => l.beleg.state === 'attached' && !l.beleg.required)) out.push(notice('mcp.approve.notices.expensesBelegAfter'))
  const acknowledged = lines.filter(l => l.acknowledged.length).length
  if (acknowledged) out.push(acknowledged === 1 ? notice('mcp.approve.notices.expensesAcknowledgedOne') : notice('mcp.approve.notices.expensesAcknowledged', { count: acknowledged }))
  return out
}

// What Claude gets of a batch in prepare's answer (ActionPreparation.answer; 9d spec §3): per line
// its id, bank date, Buchungsdatum if that is another day, payee, amount, the accounts it is booked on
// by name (each pair once, at most ANSWER_ACCOUNTS, the rest counted) and its Beleg — far under
// MAX_RESULT_CHARS for 25 lines however long their texts and split lines. The approval card keeps the
// whole booking.
export const ANSWER_ACCOUNTS = 3

export type AnswerAccount = { cost: string; tax: string | null; rate: string }
export type AnswerLine = {
  id: string; date: string; books_on?: string; payee: string; amount: number
  accounts: AnswerAccount[]; more_accounts?: number; beleg: CardLine['beleg']['state']
}

// A payee's or an account's name in a row, cut to this many characters (the bank's text can make a
// payee of a whole line)
const ANSWER_NAME_MAX = 120
const clip = (text: string) => (text.length > ANSWER_NAME_MAX ? `${text.slice(0, ANSWER_NAME_MAX - 1)}…` : text)
const accountName = (a: BatchAmount['costAccount']) => clip(a.name ?? `#${a.id}`)

export function answerLine(l: CardLine): AnswerLine {
  const pairs = new Map<string, AnswerAccount>()
  for (const a of l.amounts) {
    const pair = { cost: accountName(a.costAccount), tax: a.taxAccount ? accountName(a.taxAccount) : null, rate: a.rate }
    pairs.set(JSON.stringify(pair), pair)
  }
  const accounts = [...pairs.values()]
  return {
    id: l.id, date: l.date, ...(l.bookingDate !== l.date ? { books_on: l.bookingDate } : {}), payee: clip(cutIbans(l.payee ?? '')), amount: l.amount,
    accounts: accounts.slice(0, ANSWER_ACCOUNTS),
    ...(accounts.length > ANSWER_ACCOUNTS ? { more_accounts: accounts.length - ANSWER_ACCOUNTS } : {}),
    beleg: l.beleg.state,
  }
}

// ─── The run's outcome ───────────────────────────────────────────────────────

export type LineOutcome =
  | { id: string; status: 'booked'; booking_id: string; year: number; date: string; title: string; receipt_error: string | null; corrections?: string[]; recovered?: true }
  // `reason`: the booking's own words (German, as „N buchen“ shows them); `corrections`: what Mado
  // would have corrected of a booking Bookamat refused (Q9 (a))
  | { id: string; status: 'not_booked'; code: string; reason: string; corrections?: string[] }
  // A booking Bookamat has or may have that the line does not record (UNSETTLED_CODES)
  | { id: string; status: 'unsettled'; code: string; reason: string }

// What the booking says after it sent the post (lib/expenses/post-booking.ts): booked in Bookamat
// but not recorded in Mado ('db_write': the line not marked, the booking not noted, or noted at
// something else), or sent without Bookamat's answer ('unconfirmed'). Not „nicht gebucht“: the
// line stays open with its attempt on „Kontoauszug“, where booking it again looks in Bookamat
// first — booked again by hand it would be booked twice (9d review).
export const UNSETTLED_CODES: readonly string[] = ['db_write', 'unconfirmed']

// Every text of a line's outcome reaches Claude (get_action_status) with its IBANs cut, as
// prepare's refusals and the list do: a line from an account that is not a business account names
// that account (9d review)
export function lineOutcome(r: LineResult): LineOutcome {
  switch (r.status) {
    case 'booked':
      return {
        id: r.id, status: 'booked', booking_id: r.bookingId, year: r.year, date: r.date, title: r.title, receipt_error: r.receiptError === null ? null : cutIbans(r.receiptError),
        ...(r.corrections.length ? { corrections: r.corrections.map(cutIbans) } : {}), ...(r.recovered ? { recovered: true as const } : {}),
      }
    case 'duplicate':
      return { id: r.id, status: 'not_booked', code: r.existing.certain ? 'duplicate' : 'possible_duplicate', reason: cutIbans(dupText(r.existing)) }
    case 'skipped':
      return { id: r.id, status: 'not_booked', code: 'skipped', reason: cutIbans(r.reason) }
    case 'error':
      if (r.code && UNSETTLED_CODES.includes(r.code)) return { id: r.id, status: 'unsettled', code: r.code, reason: cutIbans(r.error) }
      return { id: r.id, status: 'not_booked', code: r.code ?? 'error', reason: cutIbans(r.error), ...(r.corrections?.length ? { corrections: r.corrections.map(cutIbans) } : {}) }
    // A run books or says why not; a dry run's answer never comes back from it
    case 'dry_run':
      return { id: r.id, status: 'not_booked', code: 'not_run', reason: 'Nicht gebucht' }
  }
}

/**
 * What came of a run: done whatever each line's outcome, also when nothing was booked — „N von M
 * gebucht“, then each line booked (#id, year; a Beleg not attached said), not booked with its
 * reason, or not settled (Bookamat may have it: settled on „Kontoauszug“, never by hand). English
 * for Claude, the report in the owner's language on the approval page.
 */
export function batchOutcome(ctx: ServiceContext, results: readonly LineResult[]): ActionOutcome {
  const lines = results.map(lineOutcome)
  const booked = lines.filter(l => l.status === 'booked')
  const notBooked = lines.filter(l => l.status === 'not_booked').length
  const unsettled = lines.filter(l => l.status === 'unsettled').length
  const unattached = booked.filter(l => l.receipt_error).length
  const report: Worded[] = [notice('mcp.approve.result.expenses', { booked: booked.length, total: lines.length })]
  if (notBooked) report.push(notice(notBooked === 1 ? 'mcp.approve.result.expensesNotBookedOne' : 'mcp.approve.result.expensesNotBooked', { count: notBooked }))
  const warnings: Worded[] = []
  if (unsettled) warnings.push(notice(unsettled === 1 ? 'mcp.approve.result.expensesUnsettledOne' : 'mcp.approve.result.expensesUnsettled', { count: unsettled }))
  if (unattached) warnings.push(notice(unattached === 1 ? 'mcp.approve.result.expensesBelegOne' : 'mcp.approve.result.expensesBeleg', { count: unattached }))
  report.push(...warnings)
  return {
    summary: report.map(w => word(ctx.t, 'en', w)).join(' '),
    data: { booked: booked.length, total: lines.length, unsettled, lines, report, statement_url: appUrl(STATEMENT_PATH) },
    ...(warnings.length ? { warnings: warnings.map(w => word(ctx.t, 'en', w)) } : {}),
  }
}

export const runDeadline = (deadline: number | null, now = Date.now()) => Math.min(deadline ?? Infinity, now + RUN_MS)

export const bookExpensesAction = defineAction<Args, unknown, Input>({
  kind: 'book_expenses',
  argsSchema,
  inputSchema,
  async prepare(ctx, input) {
    const settings = await ctx.settings()
    const [inOtherBatch, withPhoto] = await Promise.all([pendingBatchLines(ctx), linesWithPhoto(ctx.supabase, settings)])
    const batch = await prepareBatch(ctx.supabase, settings as unknown as LineSettings, input.line_ids, {
      deadline: ctx.deadline - PREPARE_MARGIN_MS, inOtherBatch, withPhoto,
    })
    if (!batch.ready) throw refusedBatch(ctx, batch)
    const ready = batch.lines as ReadyLine[]
    const lines: CardLine[] = ready.map(l => ({ id: l.id, ...l.preview }))
    const summary = batchSummary(lines)
    const notices = batchNotices(lines)
    const total = cents(lines.reduce((s, l) => s + Math.abs(l.amount), 0))
    const years = yearsOf(lines).map(Number)
    return {
      args: { lines: ready.map(l => ({ id: l.id, fingerprint: l.fingerprint })) },
      label: word(ctx.t, 'en', summary),
      preview: { summary, notices, lines, total, years, statement_url: appUrl(STATEMENT_PATH) },
      // Claude's copy: a compact row per line (the card's texts stay in Mado)
      answer: { summary, notices, lines: lines.map(answerLine), total, years, statement_url: appUrl(STATEMENT_PATH) },
      warnings: notices.map(n => word(ctx.t, 'en', n)),
      forceApp: true,
      fingerprint: batchFingerprint(batch.state, settings),
    }
  },
  // A receipt photographed since may be a line's Beleg, and a line once booked takes no photo: a change
  // like any other. Not read, the lines stand as prepared: preparing did look
  async fingerprint(ctx, args) {
    const settings = await ctx.settings()
    const ids = args.lines.map(l => l.id)
    const [state, withPhoto] = await Promise.all([
      readBatchState(ctx.supabase, ids), linesWithPhoto(ctx.supabase, settings).catch(() => new Set<string>()),
    ])
    if (ids.some(id => withPhoto.has(id))) throw new McpToolError('state_changed')
    return batchFingerprint(state, settings)
  },
  // Lines one after another, as „N buchen“ books them; a line's failure is its result, never the
  // action's. A throw before any post (the lines, the rules, Mado's numbers or the settings not
  // read; a version that does not book, lib/deployment.ts) fails the action, nothing posted.
  async execute(ctx, args) {
    const settings = await ctx.settings() as unknown as LineSettings
    const results = await bookLines(ctx.supabase, settings, args.lines, {
      deadline: runDeadline(ctx.deadline), loadReceipt: bucketReceipt(ctx.supabase), heal: false, pinned: true,
    })
    return batchOutcome(ctx, results)
  },
})
