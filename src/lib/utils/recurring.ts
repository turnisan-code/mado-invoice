import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js'
import type { RecurringInterval, RecurringSchedule } from '@/types'
import type { TFn } from '@/lib/i18n'

// Date math is self-contained (type-only imports) so plain node can run this module for checks.
const MONTHS_PER_INTERVAL: Record<Exclude<RecurringInterval, 'weekly'>, number> = {
  monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12,
}

// How many invoices one run (the cron or "Generate now") creates for a schedule at most; the rest
// follow on the next runs.
export const MAX_PERIODS_PER_RUN = 12

function parse(date: string): [number, number, number] {
  const [y, m, d] = date.split('-').map(Number)
  return [y, m, d]
}

function fmt(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function daysInMonth(y: number, m: number): number {
  return new Date(y, m, 0).getDate()
}

export function dayOfMonth(date: string): number {
  return parse(date)[2]
}

export function shiftDays(date: string, days: number): string {
  const [y, m, d] = parse(date)
  const r = new Date(y, m - 1, d + days)
  return fmt(r.getFullYear(), r.getMonth() + 1, r.getDate())
}

// Whole months forward or back, landing on anchorDay clamped to the target month's length,
// so a schedule anchored on the 31st goes 31 Jan → 28 Feb → 31 Mar instead of drifting.
function shiftMonths(date: string, months: number, anchorDay: number): string {
  const [y, m] = parse(date)
  const total = y * 12 + (m - 1) + months
  const ny = Math.floor(total / 12)
  const nm = ((total % 12) + 12) % 12 + 1
  return fmt(ny, nm, Math.min(anchorDay, daysInMonth(ny, nm)))
}

export function advanceDate(date: string, interval: RecurringInterval, anchorDay: number): string {
  if (interval === 'weekly') return shiftDays(date, 7)
  return shiftMonths(date, MONTHS_PER_INTERVAL[interval], anchorDay)
}

// Whether the schedule creates no invoice dated `date` any more because of its end date. It bills
// whole periods up to that day. In arrears those that are over by then: an invoice is dated the day
// after its period, so the one of 1 January, for December, still comes with the end date 31 December.
// In advance those that have started by then, in full: an invoice is dated the first day of its
// period. Whether an invoice still comes is decided only here (recurring.test.ts looks through the
// code for other comparisons).
export function pastEnd(schedule: Pick<RecurringSchedule, 'end_date' | 'in_advance'>, date: string): boolean {
  return !!schedule.end_date && (schedule.in_advance ? date : shiftDays(date, -1)) > schedule.end_date
}

export type ScheduleState = 'active' | 'paused' | 'ended' | 'template_cancelled'

// The status of the invoice a schedule copies
export type ScheduleTemplate = { status: string } | null

// As the schedule list, the invoice page and Claude's tools name it. Ended: its plan (planOf) names no
// further invoice; e.g. also when an invoice's service period was extended over the last period.
// Template cancelled: that stopped it before its end. Both whether or not a run has switched it off
// yet. Any other inactive one is paused.
export function scheduleState(schedule: Pick<RecurringSchedule, 'active'>, plan: Pick<PeriodPlan, 'ended' | 'stopped'>): ScheduleState {
  return plan.stopped ? 'template_cancelled' : plan.ended ? 'ended' : schedule.active ? 'active' : 'paused'
}

// Whether `date` is the date of a period the schedule has still to generate (from next_date up to its
// last one, pastEnd). The unique index documents_recurring_period_key allows one invoice per schedule
// and date, so no other invoice of the schedule may be moved onto such a day.
export function isUpcomingPeriodDate(schedule: PeriodDefinition, date: string): boolean {
  if (pastEnd(schedule, date)) return false
  let next = schedule.next_date
  while (next < date) next = advanceDate(next, schedule.interval, schedule.anchor_day)
  return next === date
}

// The same, for a schedule still to be read (before a draft of it is issued with today's date): the
// daily run would find the day taken. When the schedule can't be read the answer is yes: the draft
// keeps its date.
export async function todayIsPeriodDate(supabase: SupabaseClient, scheduleId: string, today: string): Promise<boolean> {
  const { data, error } = await supabase.from('recurring_schedules').select('next_date, interval, anchor_day, end_date, in_advance').eq('id', scheduleId).maybeSingle()
  if (error) {
    console.error(`[recurring] schedule ${scheduleId} not read:`, error.message)
    return true
  }
  return !!data && isUpcomingPeriodDate(data, today)
}

// In arrears: the interval that ends the day before `date`. In advance: the interval that
// starts on `date`. Monthly in arrears on the 1st is therefore the whole previous calendar month.
export function servicePeriod(
  date: string,
  interval: RecurringInterval,
  inAdvance: boolean,
  anchorDay: number = dayOfMonth(date),
): { start: string; end: string } {
  if (inAdvance) return { start: date, end: shiftDays(advanceDate(date, interval, anchorDay), -1) }
  const start = interval === 'weekly' ? shiftDays(date, -7) : shiftMonths(date, -MONTHS_PER_INTERVAL[interval], anchorDay)
  return { start, end: shiftDays(date, -1) }
}

// First of next month.
export function defaultNextDate(today: string): string {
  const [y, m] = parse(today)
  return m === 12 ? fmt(y + 1, 1, 1) : fmt(y, m + 1, 1)
}

// ─── Periods already covered ─────────────────────────────────────────────────
// What the schedule has billed is pinned down by its invoices, not by its dates: each one it
// generated (drafts and cancelled ones included) covers its service period, service_date to
// service_date_end. An edit of the interval, the next date (and with it the anchor day) or billing
// in advance or in arrears changes the periods the schedule generates from then on, but not those
// invoices. So the generator never creates a period that shares a day with one of them (those days
// would be billed twice: createPeriodInvoice skips it), and the schedule editor shows the invoice
// the schedule creates next, the periods it skips and the days no invoice covers (planNextPeriod).
export type CoveredPeriod = { start: string; end: string }

export type PeriodDefinition = Pick<RecurringSchedule, 'next_date' | 'interval' | 'anchor_day' | 'in_advance' | 'end_date'>

// The service period of the schedule's invoice dated `date`.
export function periodOn(def: Omit<PeriodDefinition, 'next_date' | 'end_date'>, date: string): CoveredPeriod {
  return servicePeriod(date, def.interval, def.in_advance, def.anchor_day)
}

export function overlapping(covered: readonly CoveredPeriod[], period: CoveredPeriod): CoveredPeriod[] {
  return covered.filter(c => c.start <= period.end && c.end >= period.start)
}

// The days of `period` that none of `covered` covers, as ranges in date order: what stays unbilled
// when a period overlapping covered ones is skipped.
export function uncoveredIn(period: CoveredPeriod, covered: readonly CoveredPeriod[]): CoveredPeriod[] {
  const out: CoveredPeriod[] = []
  let from = period.start
  for (const c of [...overlapping(covered, period)].sort((a, b) => a.start.localeCompare(b.start))) {
    if (c.start > from) out.push({ start: from, end: shiftDays(c.start, -1) })
    if (c.end >= from) from = shiftDays(c.end, 1)
  }
  if (from <= period.end) out.push({ start: from, end: period.end })
  return out
}

// Days as the pages and messages name them: a range, or the one day
export function rangeText(r: CoveredPeriod, day: (date: string) => string): string {
  return r.start === r.end ? day(r.start) : `${day(r.start)} – ${day(r.end)}`
}

// Ranges in date order, adjacent and overlapping ones joined.
function joinRanges(ranges: readonly CoveredPeriod[]): CoveredPeriod[] {
  const out: CoveredPeriod[] = []
  for (const r of [...ranges].sort((a, b) => a.start.localeCompare(b.start))) {
    const last = out[out.length - 1]
    if (last && r.start <= shiftDays(last.end, 1)) { if (r.end > last.end) last.end = r.end } else out.push({ ...r })
  }
  return out
}

// PostgREST returns at most 1000 rows per request (max_rows) and .in() lists travel in the URL, so
// coveredPeriods reads a page at a time, for 100 schedules at a time.
const COVERED_PAGE = 1000
const COVERED_IDS = 100

// An invoice as a run wrote it, which nobody has saved since (insertPeriodInvoice), and one whose lines
// that run didn't get to.
type RunState = { status: string; notes_internal: string | null }
const unsaved = (d: RunState) => d.status === 'draft' && d.notes_internal === ''
const unfinished = (d: RunState & { document_items: unknown[] }) => unsaved(d) && !d.document_items.length

// The service periods the invoices of these schedules cover, by schedule (every invoice generated
// for a schedule counts, drafts and cancelled ones included, but not an unfinished one: the next run
// makes it anew). Everything that creates or names a schedule's next invoice reads them here.
export async function coveredPeriods(supabase: SupabaseClient, scheduleIds: readonly string[]): Promise<Map<string, CoveredPeriod[]>> {
  const out = new Map<string, CoveredPeriod[]>(scheduleIds.map(id => [id, []]))
  for (let i = 0; i < scheduleIds.length; i += COVERED_IDS) {
    const ids = scheduleIds.slice(i, i + COVERED_IDS)
    for (let from = 0; ; from += COVERED_PAGE) {
      const { data, error } = await supabase.from('documents').select('recurring_schedule_id, service_date, service_date_end, status, notes_internal, document_items(id)')
        .in('recurring_schedule_id', ids).not('service_date', 'is', null).not('service_date_end', 'is', null)
        .limit(1, { referencedTable: 'document_items' })
        .order('service_date_end').order('id').range(from, from + COVERED_PAGE - 1)
      if (error) throw new Error(error.message)
      const rows = (data ?? []) as (RunState & { recurring_schedule_id: string; service_date: string; service_date_end: string; document_items: unknown[] })[]
      for (const d of rows) if (!unfinished(d)) out.get(d.recurring_schedule_id)?.push({ start: d.service_date, end: d.service_date_end })
      if (rows.length < COVERED_PAGE) break
    }
  }
  return out
}

export interface PeriodPlan {
  // The invoice the schedule creates next: its date and service period. From next_date on, every
  // period that overlaps a covered one is skipped; `date` is the first that does not.
  date: string
  period: CoveredPeriod
  // The skipped periods, first to last; empty when next_date's own period is free.
  skipped: (CoveredPeriod & { date: string })[]
  // The days between the last covered period before `period` and `period` that no invoice of the
  // schedule covers; null when `period` follows on directly or nothing came before it.
  gap: CoveredPeriod | null
  // The schedule creates no further invoice: `date` is past the end date (pastEnd), or it is `stopped`.
  ended: boolean
  // Its template was cancelled before it ended (planOf)
  stopped?: boolean
  // With an end date: the last invoice the schedule creates; null once it is ended (and when the end
  // date is further off than the walk goes).
  last: { date: string; period: CoveredPeriod } | null
  // In arrears with an end date inside a period, the days of that period up to the end date: no
  // invoice bills them, as a period is billed only once it is over.
  rest: CoveredPeriod[]
  // The days after the end date that an invoice bills all the same: in advance a period is billed in
  // full, and the end date may be set before days billed already.
  beyond: CoveredPeriod[]
  // With `asOf`: how many invoices are already due (from `date` up to asOf, none past the end date),
  // which the next run creates at once.
  due: number
  // Further on (a next date moved back before invoices the schedule already created): the span of
  // the later periods skipped because invoices cover part of them, and the days they leave
  // unbilled; null when none is. Periods covered exactly (already generated) are not counted.
  later: (CoveredPeriod & { uncovered: CoveredPeriod[] }) | null
}

// Bounds the walk over periods (1000 weeks is about 19 years).
const MAX_PLAN_STEPS = 1000

export function planNextPeriod(def: PeriodDefinition, covered: readonly CoveredPeriod[], asOf?: string): PeriodPlan {
  const skipped: PeriodPlan['skipped'] = []
  let date = def.next_date
  let period = periodOn(def, date)
  for (let i = 0; i < MAX_PLAN_STEPS && overlapping(covered, period).length; i++) {
    skipped.push({ date, ...period })
    date = advanceDate(date, def.interval, def.anchor_day)
    period = periodOn(def, date)
  }
  let before: string | null = null
  for (const c of covered) if (c.end < period.start && (!before || c.end > before)) before = c.end
  const gapStart = before ? shiftDays(before, 1) : null
  const gap = gapStart && gapStart < period.start ? { start: gapStart, end: shiftDays(period.start, -1) } : null
  const ended = pastEnd(def, date)
  let due = 0
  for (let d = date, i = 0; asOf && d <= asOf && !pastEnd(def, d) && i < MAX_PLAN_STEPS; d = advanceDate(d, def.interval, def.anchor_day), i++) {
    if (!overlapping(covered, periodOn(def, d)).length) due++
  }
  let last: PeriodPlan['last'] = null
  let rest: CoveredPeriod[] = []
  let beyond: CoveredPeriod[] = []
  if (def.end_date) {
    let d = def.next_date
    let i = 0
    for (; !pastEnd(def, d) && i < MAX_PLAN_STEPS; d = advanceDate(d, def.interval, def.anchor_day), i++) {
      const p = periodOn(def, d)
      if (!overlapping(covered, p).length) last = { date: d, period: p }
    }
    // `d` is now the first date past the end date
    if (i === MAX_PLAN_STEPS) last = null
    else rest = uncoveredIn({ start: periodOn(def, d).start, end: def.end_date }, covered)
    const after = shiftDays(def.end_date, 1)
    beyond = joinRanges([...covered, ...(last ? [last.period] : [])].filter(p => p.end >= after).map(p => ({ start: p.start > after ? p.start : after, end: p.end })))
  }
  let lastEnd: string | null = null
  for (const c of covered) if (!lastEnd || c.end > lastEnd) lastEnd = c.end
  const partly: CoveredPeriod[] = []
  for (let d = advanceDate(date, def.interval, def.anchor_day), i = 0; lastEnd && !pastEnd(def, d) && i < MAX_PLAN_STEPS; d = advanceDate(d, def.interval, def.anchor_day), i++) {
    const p = periodOn(def, d)
    if (p.start > lastEnd) break
    if (overlapping(covered, p).length && !covered.some(c => c.start === p.start && c.end === p.end)) partly.push(p)
  }
  const later = partly.length
    ? { start: partly[0].start, end: partly[partly.length - 1].end, uncovered: joinRanges(partly.flatMap(p => uncoveredIn(p, covered))) }
    : null
  return { date, period, skipped, gap, ended, last, rest, beyond, due, later }
}

// The plan of a stored schedule. Nothing is copied from a cancelled template any more, and cancelled is
// final, so neither resuming nor a later end date brings another invoice.
export function planOf(schedule: PeriodDefinition, covered: readonly CoveredPeriod[], template: ScheduleTemplate, asOf?: string): PeriodPlan {
  const plan = planNextPeriod(schedule, covered, asOf)
  return template?.status === 'cancelled' && !plan.ended ? { ...plan, ended: true, stopped: true, last: null, due: 0 } : plan
}

// The next date and anchor day that make the schedule's next period start on `start` (the editor's
// "bill from" for a gap): that date itself in advance, one interval later in arrears.
export function definitionStartingOn(def: Pick<PeriodDefinition, 'interval' | 'in_advance'>, start: string): Pick<PeriodDefinition, 'next_date' | 'anchor_day'> {
  const anchor = dayOfMonth(start)
  return { next_date: def.in_advance ? start : advanceDate(start, def.interval, anchor), anchor_day: anchor }
}

// The anchor day an edited next date gets: the one the editor set (definitionStartingOn) or the
// schedule's own while the date is unchanged, but only where it falls on that very date (31 also on
// 30 November); else the day of the date. A weekly schedule moves on by days, so its anchor is the
// day it started with: changed to months, its first period would be a few days or almost two months.
export function anchorDayFor(stored: Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null, nextDate: string, explicit?: number | null): number {
  const [y, m, d] = parse(nextDate)
  const anchor = explicit || (stored?.next_date === nextDate ? stored.anchor_day : d)
  return Math.min(anchor, daysInMonth(y, m)) === d ? anchor : d
}

// ─── Days a run left unbilled ────────────────────────────────────────────────
// A run that skips a period because invoices of the schedule already cover part of it records the
// days they leave uncovered on the schedule (recurring_schedules.unbilled, 20261107_recurring.sql).
// Such a skip happens unattended: a generated invoice whose service period was moved into the next
// period (in the invoice editor or by Claude's update_document) or a schedule changed outside the
// editor. The plan's gap names those days only until the schedule's next invoice is created; the
// record keeps them on the schedule list and in Claude's list_recurring until an invoice of the
// schedule covers them or the owner dismisses them there (dismissUnbilled). The run that ends the
// schedule records the days of an unfinished period up to the end date the same way (the plan's rest).
// What a save itself leaves unbilled (a gap, or such days when it ends the schedule) is not recorded:
// the editor showed it.
export type NotBilled = { ranges: CoveredPeriod[]; dismissable: boolean }

// What the schedule list and list_recurring show as not billed: the recorded days that no invoice of
// the schedule covers, nor one it still creates (e.g. after "Bill from" its next invoice bills the
// recorded days), and the plan's gap just before the next invoice, joined. Once the schedule ended,
// there is no such gap, and the recorded days follow the end date as it is now, which the owner may have
// moved since: none after it, and of the period it cuts off all up to it (the plan's `rest`).
// `dismissable`: recorded days lie outside the gap (the gap itself is billed with "Bill from" in the
// editor).
export function notBilled(
  recorded: readonly CoveredPeriod[] | null | undefined,
  covered: readonly CoveredPeriod[],
  def: PeriodDefinition,
  plan: PeriodPlan,
): NotBilled {
  let days: readonly CoveredPeriod[] = Array.isArray(recorded) ? recorded : []
  const gap = plan.ended ? null : plan.gap
  const end = plan.ended ? def.end_date : null
  if (end) {
    if (plan.rest.length && days.some(r => r.end >= plan.rest[0].start)) days = [...days, ...plan.rest]
    // One that starts after it is empty (uncoveredIn)
    days = days.map(r => (r.end > end ? { start: r.start, end } : r))
  }
  const billed = [...covered, ...periodsAhead(def, covered, plan, days.reduce((until, r) => (r.end > until ? r.end : until), ''))]
  const open = joinRanges(days.flatMap(r => uncoveredIn(r, billed)))
  const outside = gap ? open.flatMap(r => uncoveredIn(r, [gap])) : open
  return { ranges: joinRanges(gap ? [...open, gap] : open), dismissable: outside.length > 0 }
}

// The periods the schedule still creates from its plan on, as far as `until`: the plan's next invoice
// and every later one that no invoice of the schedule covers in part (the generator skips those), none
// past the end date.
function periodsAhead(def: PeriodDefinition, covered: readonly CoveredPeriod[], plan: PeriodPlan, until: string): CoveredPeriod[] {
  const out: CoveredPeriod[] = []
  if (plan.ended) return out
  for (let d = plan.date, i = 0; !pastEnd(def, d) && i < MAX_PLAN_STEPS; d = advanceDate(d, def.interval, def.anchor_day), i++) {
    const p = periodOn(def, d)
    if (p.start > until) break
    if (!overlapping(covered, p).length) out.push(p)
  }
  return out
}

// The service period an issued invoice bills itself, made the template of a schedule: the schedule
// starts after it. A draft bills nothing, nor does a cancelled one, and a single service day says
// nothing about its month.
export function ownPeriod(doc: { number: string | null; status?: string; service_date: string | null; service_date_end: string | null }): CoveredPeriod[] {
  const { number, status, service_date: start, service_date_end: end } = doc
  return number && status !== 'cancelled' && start && end && end > start ? [{ start, end }] : []
}

// The periods a schedule has billed and, while it is active, those it still bills, as far as `until`:
// what a new schedule of the same client would bill a second time (besideOthers in schedule-form.ts).
export function periodsBilled(schedule: PeriodDefinition & Pick<RecurringSchedule, 'active'>, covered: readonly CoveredPeriod[], template: ScheduleTemplate, until: string): CoveredPeriod[] {
  if (!schedule.active) return [...covered]
  return [...covered, ...periodsAhead(schedule, covered, planOf(schedule, covered, template), until)]
}

// The list's "Dismiss": forgets the recorded days. Only while the next date is still the one the list
// showed: a run records days only together with moving the schedule on, so days recorded after the
// list was loaded are never dismissed unseen ({ changed: true }).
export async function dismissUnbilled(
  supabase: SupabaseClient,
  schedule: Pick<RecurringSchedule, 'id' | 'next_date'>,
): Promise<{ ok: true } | { ok: false; changed: true } | { ok: false; changed?: false; error: PostgrestError }> {
  const { data, error } = await supabase.from('recurring_schedules').update({ unbilled: [] })
    .eq('id', schedule.id).eq('next_date', schedule.next_date).select('id')
  if (error) return { ok: false, error }
  if (!data?.length) return { ok: false, changed: true }
  return { ok: true }
}

// The days to record after a run skipped periods, or ended the schedule, leaving `uncovered` unbilled:
// those recorded so far (read afresh, so a dismissal made while the run went on is kept) that
// `covered` does not cover yet, and the new ones. null when the schedule has no record
// (20261107_recurring.sql not applied).
async function unbilledAfterSkip(supabase: SupabaseClient, schedule: RecurringSchedule, covered: readonly CoveredPeriod[], uncovered: readonly CoveredPeriod[]): Promise<CoveredPeriod[] | null> {
  if (!('unbilled' in schedule)) return null
  const { data, error } = await supabase.from('recurring_schedules').select('unbilled').eq('id', schedule.id).maybeSingle()
  if (error) throw new Error(error.message)
  const recorded = (data as { unbilled?: unknown } | null)?.unbilled
  const kept = (Array.isArray(recorded) ? recorded as CoveredPeriod[] : []).flatMap(r => uncoveredIn(r, covered))
  return joinRanges([...kept, ...uncovered])
}

// Changes a schedule only while its periods are still the ones `read`: no row when a run or the owner
// changed its next date, end date, interval, anchor day or billing in advance meanwhile.
function updateAsRead(supabase: SupabaseClient, read: PeriodDefinition & Pick<RecurringSchedule, 'id'>, values: Partial<RecurringSchedule>) {
  const query = supabase.from('recurring_schedules').update(values)
    .eq('id', read.id).eq('next_date', read.next_date).eq('interval', read.interval)
    .eq('anchor_day', read.anchor_day).eq('in_advance', read.in_advance)
  return read.end_date ? query.eq('end_date', read.end_date) : query.is('end_date', null)
}

export type StoredSchedule = PeriodDefinition & Pick<RecurringSchedule, 'id' | 'active'>
export type ScheduleEdit = PeriodDefinition & Pick<RecurringSchedule, 'name' | 'mode'>

// Saves the schedule editor's form. The next date saved is the plan's, past the periods the
// schedule's invoices already cover, so the list shows the date of the invoice that really comes
// next. A schedule whose next invoice is past its end date is saved as ended; an ended one
// whose end moved out resumes. The update lands only while the schedule is as the editor read it
// (its dates, interval and active flag): { changed: true } when a run or another tab changed it
// meanwhile, so a stale form never moves the schedule back onto a period generated since.
export async function saveScheduleEdit(
  supabase: SupabaseClient,
  stored: StoredSchedule,
  edit: ScheduleEdit,
  covered: readonly CoveredPeriod[],
  asOf?: string,
): Promise<{ ok: true; plan: PeriodPlan; active: boolean } | { ok: false; changed: true } | { ok: false; changed?: false; error: PostgrestError }> {
  const plan = planNextPeriod(edit, covered, asOf)
  const wasEnded = planNextPeriod(stored, covered).ended
  const active = !plan.ended && (wasEnded || stored.active)
  const { data, error } = await updateAsRead(supabase, stored, {
    name: edit.name,
    mode: edit.mode,
    interval: edit.interval,
    in_advance: edit.in_advance,
    end_date: edit.end_date,
    next_date: plan.date,
    anchor_day: edit.anchor_day,
    active,
  }).eq('active', stored.active).select('id')
  if (error) return { ok: false, error }
  if (!data?.length) return { ok: false, changed: true }
  return { ok: true, plan, active }
}

export interface GenerateResult {
  generated: { scheduleId: string; documentId: string; date: string }[]
  // Periods that already existed (retry after a crash, overlapping runs), so the cron log shows them,
  // with a `message` when the schedule issues its invoices and this one is still a draft; and periods
  // that overlap one an invoice of the schedule already covers ('overlaps': a schedule whose interval,
  // next date or billing in advance changed). Those are not generated, so no day is billed twice;
  // `message` says so (both worded as `errors`).
  // `uncovered`: the days of a skipped period that no invoice covers, which stay unbilled; they are
  // recorded on the schedule (notBilled).
  skipped: { scheduleId: string; date: string; skipped: 'already_generated' | 'overlaps'; message?: string; covered?: CoveredPeriod[]; uncovered?: CoveredPeriod[] }[]
  // `message` is worded (in the UI language when the caller passes t); `detail` is the raw cause,
  // for the log only.
  errors: { scheduleId: string; message: string; code?: 'template_cancelled'; detail?: string }[]
}

// Issuing (number, archive copy, Drive) lives in the server-only src/lib/pdf/issue.ts. This module
// is also imported by client components for its date math, so the route handlers pass it in. It is
// called with `unattended`: a client a Claude session changed is refused there with code
// 'client_changed' just before the number is taken, and gets no archive copy (snapshotCode
// 'client_changed') should it change after that.
export type IssueDocumentFn = (supabase: SupabaseClient, documentId: string, opts: { unattended: true }) => Promise<{
  snapshotError: string | null
  snapshotCode?: string | null
  driveError: DriveError | null
}>

type SourceDocument = Record<string, unknown> & {
  id: string
  client_id: string
  status: string
  document_items: Record<string, unknown>[] | null
  clients: { payment_days: number | null } | null
}

// Same fallback chain as DocumentBuilder: the client's terms, then the settings default.
function paymentDaysOf(source: SourceDocument, defaultPaymentDays: number | null): number {
  return source.clients?.payment_days ?? defaultPaymentDays ?? 14
}

// Whether a Claude session changed the client since the owner last saved it in Mado
// (clients.mcp_written_at, 20261105_mcp_drafts.sql). Issuing numbers what the client record says
// (the recipient block of the stored PDF, the e-invoice data) and the due date comes from its
// terms, so a schedule that issues automatically leaves such a client's invoice a draft until the
// owner has saved the client: no invoice is numbered with data Claude wrote without anyone
// approving it. Read afresh for each period; a client read without the column (that migration not
// applied) has not been changed by Claude. A Claude write landing after this read is caught where it
// would be used: issueDocument checks the mark again just before the number is taken and in the read
// the archive copy is rendered from (`unattended`).
async function clientChangedByClaude(supabase: SupabaseClient, clientId: string): Promise<boolean> {
  const { data, error } = await supabase.from('clients').select('*').eq('id', clientId).maybeSingle()
  if (error) throw new Error(error.message)
  return !!(data as { mcp_written_at?: string | null } | null)?.mcp_written_at
}

// How many days before its own date a period's invoice may move when that date is taken.
const MAX_DAYS_BACK = 6
const datesFor = (date: string) => Array.from({ length: MAX_DAYS_BACK + 1 }, (_, back) => shiftDays(date, -back))

// Longer than any run lasts (maxDuration of the daily cron and of "Generate now": one minute).
const RUN_MS = 5 * 60_000

type PeriodInvoice = { id: string; date: string }

// An invoice of the schedule that covers a day of a period (createPeriodInvoice).
type PeriodHolder = RunState & {
  id: string; created_at: string | null; service_date: string; service_date_end: string; document_items: { id: string }[]
}

type PeriodOutcome =
  | { created: PeriodInvoice }
  // The period exists already: billed before (a next date moved back onto it) or by a run that
  // stopped before moving the schedule on. `exists` is the invoice holding it.
  | { exists: PeriodHolder }
  // Another run is making its invoice right now.
  | { busy: true }
  // Invoices of the schedule already cover some of its days (an edited schedule).
  | { overlaps: CoveredPeriod[] }

// Copies the template invoice into a new draft for the period dated `date`, unless an invoice of
// the schedule already covers a day of that period (found by service period: an issued catch-up
// period is dated today, see runSchedule): the very same period exists already, or the schedule was
// edited and the period overlaps one billed before; either way nothing is created, so no day is
// billed twice. When another invoice of the schedule already holds `date`
// (documents_recurring_period_key: one invoice per schedule and date, e.g. one moved to today by
// hand), the draft takes the nearest free day before it, so no period is skipped. `issueDate`: the
// date to try before those, for an invoice issued later than its own date.
//
// An invoice without its lines bills nothing, so it must not hold its period: left behind by a run
// that was cut off between its two writes, it is removed and the period created afresh. Only as that
// run wrote it (`unfinished`): a draft saved or cancelled since counts, with lines or without. One that
// is younger than a run lasts is left to the run making it, and so is one of this very period that has
// its lines: that run may still have to issue it, or remove it.
async function createPeriodInvoice(supabase: SupabaseClient, schedule: RecurringSchedule, source: SourceDocument, date: string, defaultPaymentDays: number | null, issueDate: string | null): Promise<PeriodOutcome> {
  const period = periodOn(schedule, date)
  const paymentDays = paymentDaysOf(source, defaultPaymentDays)

  const holders = async () => {
    const { data, error } = await supabase.from('documents')
      .select('id, created_at, status, notes_internal, service_date, service_date_end, document_items(id)')
      .eq('recurring_schedule_id', schedule.id).lte('service_date', period.end).gte('service_date_end', period.start)
    return { data: (data ?? []) as PeriodHolder[], error }
  }
  const { data: found, error: lookupErr } = await holders()
  if (lookupErr) throw new Error(lookupErr.message)
  const isSame = (h: Pick<PeriodHolder, 'service_date' | 'service_date_end'>) => h.service_date === period.start && h.service_date_end === period.end
  const rows: PeriodHolder[] = []
  for (const h of found) {
    if ((unfinished(h) || (unsaved(h) && isSame(h))) && Date.now() - Date.parse(h.created_at ?? '') < RUN_MS) return { busy: true }
    if (!unfinished(h)) { rows.push(h); continue }
    const { data: removed, error } = await removeUnsaved(supabase, h.id)
    if (error) throw new Error(error.message)
    // Saved since it was read, or removed by another run
    if (!removed?.length) return { busy: true }
  }
  const same = rows.find(isSame)
  if (same) return { exists: same }
  if (rows.length) return { overlaps: rows.map(h => ({ start: h.service_date, end: h.service_date_end })) }

  for (const day of issueDate ? [issueDate, ...datesFor(date)] : datesFor(date)) {
    const created = await insertPeriodInvoice(supabase, schedule, source, day, shiftDays(day, paymentDays), period)
    if (created !== 'taken') {
      // The date keeps two runs apart only while both choose the same one: around midnight, or with the
      // client changed in between, they don't. Each looks again, so at least one of them gives way.
      if ((await holders()).data.every(h => h.id === created.id)) return { created }
      await takeBack(supabase, created.id)
      return { busy: true }
    }
    const { data: holder, error: holderErr } = await supabase.from('documents').select('service_date, service_date_end')
      .eq('recurring_schedule_id', schedule.id).eq('date', day).limit(1).maybeSingle()
    if (holderErr) throw new Error(holderErr.message)
    if (!holder) throw new Error(`the invoice dated ${day} could not be read`)
    // An overlapping run has just created this very period.
    if (isSame(holder)) return { busy: true }
  }
  throw new Error(`no free date for the invoice of ${period.start} to ${period.end}`)
}

// Removes an invoice only as a run wrote it (`unsaved`): what someone saves, cancels or issues at that very
// moment stays.
const removeUnsaved = (supabase: SupabaseClient, id: string) =>
  supabase.from('documents').delete().eq('id', id).eq('status', 'draft').eq('notes_internal', '').is('number', null).select('id')

async function takeBack(supabase: SupabaseClient, id: string): Promise<void> {
  const { error } = await removeUnsaved(supabase, id)
  if (error) console.error(`[recurring] unfinished invoice ${id} not removed:`, error.message)
}

// 'taken' when another invoice of the schedule already has `date`. What is copied from the template
// here is what a Claude session may not change on the template of any recurring schedule
// (documents_mcp_template_guard in 20261105_mcp_drafts.sql): keep both lists alike. What comes
// from the client record instead (the due date from its terms, the recipient block at issue) is
// held back by clientChangedByClaude. When a write fails here, or its answer is lost, what there is
// of the invoice is removed again, and the period stays due.
async function insertPeriodInvoice(supabase: SupabaseClient, schedule: RecurringSchedule, source: SourceDocument, date: string, dueDate: string, period: { start: string; end: string }): Promise<PeriodInvoice | 'taken'> {
  // The id is chosen here, so that the invoice is found also when the insert's answer is lost
  const id = crypto.randomUUID()
  // The service dates of the template's lines (one made from a project has them on every line) are
  // the template's own; this invoice bills the period in its header. A deduction line belongs to an
  // invoice that the template deducts.
  const items = (source.document_items ?? []).filter(item => item.line_type !== 'deduction').map(item => {
    const copy: Record<string, unknown> = { ...item, document_id: id, service_date: null, service_date_end: null }
    delete copy.id
    delete copy.created_at
    return copy
  })
  const { error } = await supabase.from('documents').insert({
    id,
    type: 'invoice',
    status: 'draft',
    number: null,
    client_id: source.client_id,
    date,
    due_date: dueDate,
    service_date: period.start,
    service_date_end: period.end,
    recurring_schedule_id: schedule.id,
    converted_from_id: source.id,
    // A period bills the service anew, in EUR: a template that was a final invoice deducts
    // nothing here, and an advance or partial one is not repeated as such.
    invoice_kind: 'standard',
    language: source.language,
    currency: 'EUR',
    exchange_rate: 1,
    tax_treatment: source.tax_treatment,
    notes: source.notes ?? null,
    // Every save writes null or a text here (docFields): '' says that lines belong to it and nobody has
    // saved it since a run made it (unsaved, unfinished).
    notes_internal: items.length ? '' : null,
    discount_type: source.discount_type ?? null,
    discount_value: source.discount_value ?? null,
    skonto_percent: source.skonto_percent ?? null,
    skonto_days: source.skonto_days ?? null,
  })

  if (error) {
    if (error.code === '23505') return 'taken'
    await takeBack(supabase, id)
    throw new Error(error.message)
  }
  if (items.length > 0) {
    const { error: itemsErr } = await supabase.from('document_items').insert(items)
    if (itemsErr) {
      await takeBack(supabase, id)
      throw new Error(itemsErr.message)
    }
  }
  return { id, date }
}

// Issue failures as the manual button shows them: in the UI language when the route passes t
// (describeError words database errors, describeDriveError Google's, formatDate the period's
// date), in English for the cron log. The raw text of an archive or Drive failure only goes to the log.
function issueMessages({ t, describeError, describeDriveError, formatDate }: Wording) {
  const reason = (err: unknown) => describeError ? describeError(err) : err instanceof Error ? err.message : String(err)
  const day = (date: string) => formatDate ? formatDate(date) : date
  return {
    snapshot: (date: string) => t ? t('lifecycle.recurring.snapshotFailed', { date: day(date) }) : `${date}: issued, but the archive copy failed`,
    drive: (date: string, driveError: DriveError) => t
      ? t('lifecycle.recurring.driveFailed', {
        date: day(date),
        error: describeDriveError ? describeDriveError(driveError) : t(driveError.code === 'google_reauth' ? 'messages.api.google_reauth' : 'messages.api.google_failed'),
      })
      : `${date}: issued, but the Drive archive failed`,
    issue: (date: string, err: unknown) => t ? t('lifecycle.recurring.issueFailed', { date: day(date), error: reason(err) }) : `${date}: created as draft, issuing failed (${reason(err)})`,
    dateTaken: (date: string) => t ? t('views.recurring.dateTaken', { date: day(date) }) : `${date}: created as draft, today's date is reserved for another invoice of this schedule`,
    dateHeld: (date: string, draftDate: string) => t
      ? t('views.recurring.dateHeld', { date: day(date), draftDate: day(draftDate) })
      : `${date}: created as draft dated ${draftDate}, another invoice of this schedule already has ${date}`,
    clientChanged: (date: string) => t
      ? t('views.recurring.clientChanged', { date: day(date) })
      : `${date}: created as draft, not issued: the client was changed from a Claude connection; check it and save it in Mado, then issue the draft`,
    stillDraft: (date: string) => t
      ? t('views.recurring.stillDraft', { date: day(date) })
      : `${date}: its invoice is still a draft, not issued; check it and issue it from its page`,
    overlaps: (date: string, period: CoveredPeriod, uncovered: CoveredPeriod[], ended: boolean) => {
      if (!t) return `${date}: not created, ${period.start} to ${period.end} overlaps an invoice this schedule already created${uncovered.length ? `; not billed: ${uncovered.map(p => `${p.start} to ${p.end}`).join(', ')}` : ''}`
      const vars = { date: day(date), start: day(period.start), end: day(period.end) }
      const skipped = uncovered.length
        ? t('views.recurring.overlapSkippedGap', { ...vars, gap: uncovered.map(p => rangeText(p, day)).join(', ') })
        : t('views.recurring.overlapSkipped', vars)
      return ended ? skipped : `${skipped} ${t('views.recurring.goesOn')}`
    },
    clientChangedIssued: (date: string) => t
      ? t('views.recurring.clientChangedIssued', { date: day(date) })
      : `${date}: issued, but no archive copy was made: the client was changed from a Claude connection while it was issued; check it and save it in Mado, then create the archive copy on the invoice's page`,
  }
}

// Whether `holder`, the invoice found holding the period at a forced run's next date, was billed
// before the schedule's last generated invoice was: it is that invoice (as the run read the schedule
// when it started) or older than it, by created_at (both set by the database). The run that created
// it then moved the schedule past it, and the next date was moved back onto it since (the schedule
// editor saved the date as typed before saveScheduleEdit): "Generate now" skips it, as the list
// does, and goes on to the first free period. A newer invoice belongs to a run that stopped before
// moving the schedule on. Without a last generated invoice (none yet, or deleted), none was billed
// before.
async function billedBefore(supabase: SupabaseClient, schedule: RecurringSchedule, holder: PeriodHolder): Promise<boolean> {
  if (!schedule.last_document_id) return false
  if (holder.id === schedule.last_document_id) return true
  if (!holder.created_at) return false
  const { data, error } = await supabase.from('documents').select('created_at').eq('id', schedule.last_document_id).maybeSingle()
  if (error) throw new Error(error.message)
  const last = (data as { created_at?: string | null } | null)?.created_at
  return !!last && Date.parse(holder.created_at) < Date.parse(last)
}

type DriveError = { error: string; code?: string }

type Wording = {
  t?: TFn
  describeError?: (err: unknown) => string
  describeDriveError?: (driveError: DriveError) => string
  formatDate?: (date: string) => string
}

async function runSchedule(supabase: SupabaseClient, schedule: RecurringSchedule, asOf: string, force: boolean, defaultPaymentDays: number | null, issue: IssueDocumentFn, result: GenerateResult, wording: Wording) {
  const messages = issueMessages(wording)
  const { data: source, error } = await supabase
    .from('documents')
    .select('*, document_items(*), clients(payment_days)')
    .eq('id', schedule.source_document_id)
    .single()
  if (error || !source) throw new Error(error?.message ?? 'Template invoice not found')

  // A template cancelled (Storno) after the schedule was created must not be copied any
  // further: pause the schedule and report it instead of generating.
  if ((source as SourceDocument).status === 'cancelled') {
    const { error: pauseErr } = await supabase.from('recurring_schedules').update({ active: false }).eq('id', schedule.id)
    if (pauseErr) throw new Error(pauseErr.message)
    result.errors.push({ scheduleId: schedule.id, message: wording.t ? wording.t('messages.api.template_cancelled') : 'template cancelled', code: 'template_cancelled' })
    return
  }

  let next = schedule.next_date
  // The manual button generates the upcoming period regardless of date: the first one no invoice of
  // the schedule covers yet, as planNextPeriod shows it. After that only catch-up. A period that
  // exists already ends it too when another run, the cron or a second tab, is creating it (or one
  // stopped before moving the schedule on): the button then says so instead of creating the period
  // after it ahead of its date. One billed before the next date was moved back onto it does not
  // (billedBefore), nor do periods skipped as 'overlaps' (an edited schedule): they are skipped and
  // the first free one is created.
  let forced = force
  // A run creates up to MAX_PERIODS_PER_RUN invoices; skipping covered periods (one step for all
  // of them in a row, landing on a free one) does not count, so it never takes more than twice as
  // many steps.
  let periods = 0
  for (let i = 0; i < 2 * MAX_PERIODS_PER_RUN && periods < MAX_PERIODS_PER_RUN; i++) {
    if (!forced && next > asOf) break
    if (pastEnd(schedule, next)) {
      const { error: endErr } = await updateAsRead(supabase, { ...schedule, next_date: next }, { active: false })
      if (endErr) throw new Error(endErr.message)
      break
    }

    let advanced = advanceDate(next, schedule.interval, schedule.anchor_day)
    const issues = schedule.mode === 'issue'
    // Read before there is an invoice: a read that fails then leaves the period due, not a draft that
    // no later run issues.
    const clientChanged = issues && await clientChangedByClaude(supabase, (source as SourceDocument).client_id)
    // An invoice is dated the day it is issued: a period caught up late is issued with today's date
    // and the due date from today, and keeps the period as its service period, so it never gets a
    // number after invoices dated later than it. The period key allows one invoice per schedule and
    // date, so only one catch-up can take today, and none when today is a period date of the schedule
    // itself. The others stay drafts at their period's date and are reported: issued with that date,
    // they would be dated before the day they were issued. It is created with that date, not moved to
    // it: moved, it would leave its own date free for an overlapping run to bill the period again.
    const late = issues && !clientChanged && next < asOf
    const issueDate = late && !isUpcomingPeriodDate({ ...schedule, next_date: advanced }, asOf) ? asOf : null
    const outcome = await createPeriodInvoice(supabase, schedule, source as SourceDocument, next, defaultPaymentDays, issueDate)
    // The run making the invoice moves the schedule on itself. Moved on here, the period would never
    // be billed if that run failed and removed its invoice again.
    if ('busy' in outcome) {
      result.skipped.push({ scheduleId: schedule.id, date: next, skipped: 'already_generated' })
      break
    }
    const created = 'created' in outcome ? outcome.created : null
    const documentId = created?.id ?? null
    let unbilled: CoveredPeriod[] | null = null
    if (!created) {
      // Invoices of the schedule already cover the period at `next`: the very same period
      // ('already_generated', quietly unless it was to be issued and wasn't) or part of it (the
      // schedule was edited: 'overlaps', worded, with the days left unbilled). This one and every
      // following covered period are skipped in one step, up to the one planNextPeriod names: the
      // date the editor, the list and list_recurring show.
      if ('exists' in outcome && forced && !(await billedBefore(supabase, schedule, outcome.exists))) forced = false
      const covered = (await coveredPeriods(supabase, [schedule.id])).get(schedule.id) ?? []
      if ('overlaps' in outcome) covered.push(...outcome.overlaps)
      const plan = planNextPeriod({ ...schedule, next_date: next, end_date: null }, covered)
      if (plan.date > next) advanced = plan.date
      // The run that made it was cut off before it was issued. No later run issues a draft it finds:
      // the owner may have changed it or left it one on purpose.
      const stillDraft = issues && 'exists' in outcome && outcome.exists.status === 'draft' ? messages.stillDraft(next) : null
      const skipped = plan.skipped.filter((p, k) => k === 0 || !pastEnd(schedule, p.date))
      const partly = skipped.some(p => !covered.some(c => c.start === p.start && c.end === p.end))
      if (partly || ('overlaps' in outcome && !skipped.length)) {
        const own = periodOn(schedule, next)
        const span = { start: skipped[0]?.start ?? own.start, end: skipped[skipped.length - 1]?.end ?? own.end }
        const uncovered = joinRanges(skipped.flatMap(p => uncoveredIn(p, covered)))
        result.skipped.push({ scheduleId: schedule.id, date: next, skipped: 'overlaps', message: [stillDraft, messages.overlaps(next, span, uncovered, pastEnd(schedule, advanced))].filter(Boolean).join(' '), covered: overlapping(covered, span), uncovered })
        // Kept on the schedule until an invoice covers them or the owner dismisses them (notBilled).
        if (uncovered.length) unbilled = await unbilledAfterSkip(supabase, schedule, covered, uncovered)
      } else {
        for (const p of skipped.length ? skipped : [{ date: next }]) {
          result.skipped.push({ scheduleId: schedule.id, date: p.date, skipped: 'already_generated', ...(stillDraft && p.date === next ? { message: stillDraft } : {}) })
        }
      }
    } else {
      periods++
      forced = false
      result.generated.push({ scheduleId: schedule.id, documentId: created.id, date: next })
      // Why the invoice stays a draft in 'issue' mode; the log says it in either mode. For a client
      // Claude changed the draft keeps its period's dates (see clientChangedByClaude).
      let held: string | null = null
      if (clientChanged) held = messages.clientChanged(next)
      else if (late) held = created.date === asOf ? null : messages.dateTaken(next)
      else if (created.date !== next) held = messages.dateHeld(next, created.date)
      if (held) {
        result.errors.push({ scheduleId: schedule.id, message: held })
      } else if (issues) {
        // A second try, as one failed read would leave the invoice a draft for good. What the first
        // one numbered keeps its number.
        const issueIt = () => issue(supabase, created.id, { unattended: true })
        try {
          const { snapshotError, snapshotCode, driveError } = await issueIt().catch(issueIt)
          if (snapshotError) {
            result.errors.push({ scheduleId: schedule.id, message: snapshotCode === 'client_changed' ? messages.clientChangedIssued(next) : messages.snapshot(next), detail: snapshotError })
          }
          if (driveError) result.errors.push({ scheduleId: schedule.id, message: messages.drive(next, driveError), detail: driveError.error })
        } catch (err) {
          // A client Claude changed after the check above: the invoice stays a draft, as held.
          const changed = !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'client_changed'
          result.errors.push({ scheduleId: schedule.id, message: changed ? messages.clientChanged(next) : messages.issue(next, err) })
          // The draft gets its period's dates, as after a failed bulk issue.
          if (created.date !== next) {
            for (const date of datesFor(next)) {
              const { error: restoreErr } = await supabase.from('documents')
                .update({ date, due_date: shiftDays(date, paymentDaysOf(source as SourceDocument, defaultPaymentDays)) })
                .eq('id', created.id).is('number', null)
              if (restoreErr?.code === '23505') continue
              if (restoreErr) console.error(`[recurring] dates of ${created.id} not restored:`, restoreErr.message)
              break
            }
          }
        }
      }
    }

    // Only what this iteration changed goes into the update: last_* only when a document was
    // created here (an overlapping run must not overwrite them with a stale id), active only
    // when the schedule ended, so a Pause clicked mid-run is not undone, and unbilled only when
    // this iteration left days unbilled, always together with the move (dismissUnbilled relies
    // on that). And only while the schedule's periods are still the ones this run read: when the
    // owner edited its next date, end date, interval or billing in advance meanwhile, or an
    // overlapping run moved it on, it stays as it is now and this run stops (the next run goes on
    // from there).
    const ended = pastEnd(schedule, advanced)
    if (ended) {
      const covered = (await coveredPeriods(supabase, [schedule.id])).get(schedule.id) ?? []
      const { rest } = planNextPeriod({ ...schedule, next_date: next }, covered)
      if (rest.length) unbilled = await unbilledAfterSkip(supabase, schedule, covered, [...(unbilled ?? []), ...rest])
    }
    const patch: Partial<RecurringSchedule> = { next_date: advanced }
    if (documentId) {
      patch.last_document_id = documentId
      patch.last_generated_at = new Date().toISOString()
    }
    if (ended) patch.active = false
    if (unbilled) patch.unbilled = unbilled
    const { data: moved, error: updErr } = await updateAsRead(supabase, { ...schedule, next_date: next }, patch).select('id')
    if (updErr) throw new Error(updErr.message)
    if (!moved?.length) break

    next = advanced
    if (ended) break
  }
}

// Generates every invoice that is due as of `asOf` for the active schedules (one schedule with
// opts.scheduleId; opts.force also generates its upcoming period before it is due). Works with
// the service client (cron) and the user client (manual button) alike.
export async function generateDueSchedules(
  supabase: SupabaseClient,
  asOf: string,
  opts: { scheduleId?: string; force?: boolean; issue: IssueDocumentFn } & Wording,
): Promise<GenerateResult> {
  const result: GenerateResult = { generated: [], skipped: [], errors: [] }
  const unread = (error: { message: string }) => {
    result.errors.push({ scheduleId: opts.scheduleId ?? '*', message: opts.t ? opts.t('messages.api.generate_failed') : error.message, detail: error.message })
    return result
  }

  // Due-date fallback for clients without payment terms, loaded once for the whole run. Unread, nothing
  // is created: an invoice due after 14 days instead would not be noticed.
  const { data: settings, error: settingsError } = await supabase.from('settings').select('default_payment_days').maybeSingle()
  if (settingsError) return unread(settingsError)
  const defaultPaymentDays: number | null = settings?.default_payment_days ?? null

  let query = supabase.from('recurring_schedules').select('*').eq('active', true)
  if (opts.scheduleId) query = query.eq('id', opts.scheduleId)
  if (!opts.force) query = query.lte('next_date', asOf)
  const { data: schedules, error } = await query.order('next_date').order('id')
  if (error) return unread(error)

  for (const schedule of (schedules ?? []) as RecurringSchedule[]) {
    try {
      await runSchedule(supabase, schedule, asOf, !!opts.force, defaultPaymentDays, opts.issue, result, opts)
    } catch (err) {
      // A lookup or write that failed partway; the periods generated before it stay.
      const detail = err instanceof Error ? err.message : String(err)
      result.errors.push({ scheduleId: schedule.id, message: opts.t ? opts.t('messages.recurringStopped') : detail, detail })
    }
  }
  return result
}
