// What the create and the edit dialog of a recurring schedule share, without the components: the
// form's values, the schedule they describe, the check before saving, what a new schedule opens with,
// and what is said about the client's others.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DictKey, TFn } from '@/lib/i18n'
import { listRecurringSchedules } from '@/lib/services/queries'
import type { RecurringInterval, RecurringMode, RecurringSchedule } from '@/types'
import { clientDisplayName } from '@/lib/utils/clients'
import { orderItems, today } from '@/lib/utils/document'
import { anchorDayFor, defaultNextDate, definitionStartingOn, overlapping, ownPeriod, periodOn, periodsBilled, planNextPeriod, planOf, rangeText, scheduleState, shiftDays, uncoveredIn, type CoveredPeriod, type PeriodDefinition, type PeriodPlan, type ScheduleTemplate } from '@/lib/utils/recurring'

export interface ScheduleFormValues {
  name: string
  interval: RecurringInterval
  next_date: string
  // Set by "Bill from" (definitionStartingOn); null: the day of next_date, or the schedule's own
  // anchor while next_date is unchanged (anchorDayFor).
  anchor_day: number | null
  end_date: string
  in_advance: boolean
  mode: RecurringMode
}

// The schedule the form describes, as the generator reads it.
export function formDefinition(values: ScheduleFormValues, stored: Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null): PeriodDefinition {
  return {
    interval: values.interval,
    next_date: values.next_date,
    anchor_day: anchorDayFor(stored, values.next_date, values.anchor_day),
    in_advance: values.in_advance,
    end_date: values.end_date || null,
  }
}

// A new schedule creates at least one invoice (`own`: the period its template bills itself). An
// existing one may also end with what it has billed already: it is then saved as ended
// (saveScheduleEdit), as the plan under the form says.
export function validateSchedule(values: ScheduleFormValues, stored: Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null, own: readonly CoveredPeriod[] = []): { field: keyof ScheduleFormValues; why: DictKey } | null {
  if (!values.name.trim()) return { field: 'name', why: 'recurring.nameRequired' }
  if (!values.next_date) return { field: 'next_date', why: 'recurring.nextDateRequired' }
  const def = formDefinition(values, stored)
  if (!stored && planNextPeriod(def, billedUpTo(own, def)).ended) return { field: 'end_date', why: 'recurring.endBeforeNext' }
  return null
}

// What counts as billed for a new schedule: everything up to the end of its template's own period, so
// that it starts after it also where the form's first period lies before it.
export function billedUpTo(own: readonly CoveredPeriod[], def: PeriodDefinition): CoveredPeriod[] {
  const { start } = periodOn(def, def.next_date)
  return own.map(p => ({ start: p.start < start ? p.start : start, end: p.end }))
}

// "Bill from": what the form changes to so that the next period starts on `start`. Null when it can't:
// that period is billed already (`billed`, for the changed schedule), or lies past the end date.
export function startingOn(def: PeriodDefinition, start: string, billed: (def: PeriodDefinition) => readonly CoveredPeriod[]): Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null {
  const next = definitionStartingOn(def, start)
  const changed = { ...def, ...next }
  const { skipped, ended } = planNextPeriod(changed, billed(changed))
  return ended || skipped.length ? null : next
}

// A new schedule as it is saved
export function newSchedule(values: ScheduleFormValues, own: readonly CoveredPeriod[]): PeriodDefinition & Pick<RecurringSchedule, 'name' | 'mode'> {
  const def = formDefinition(values, null)
  return { ...def, name: values.name.trim(), mode: values.mode, next_date: planNextPeriod(def, billedUpTo(own, def)).date }
}

// Another schedule of the same client, with its template, the period that one bills itself and those its
// invoices cover
export type OtherSchedule = PeriodDefinition & Pick<RecurringSchedule, 'id' | 'name' | 'active'> & { source: ScheduleTemplate; own: CoveredPeriod[]; covered: CoveredPeriod[] }

// What "Make recurring" opens with: the form's proposal, the period the invoice bills itself and the
// client's other schedules. Read as the dialog opens: the editor on the same page may have changed the
// client or the service period since the page was loaded.
export async function readTemplate(supabase: SupabaseClient, invoiceId: string): Promise<{ values: ScheduleFormValues; own: CoveredPeriod[]; others: OtherSchedule[] }> {
  const [{ data, error }, schedules] = await Promise.all([
    supabase.from('documents').select('number, client_id, service_date, service_date_end, clients(name, company), document_items(line_type, description, sort_order)').eq('id', invoiceId).single(),
    listRecurringSchedules(supabase),
  ])
  if (error) throw error
  // Without generated DB types supabase-js types the to-one `clients` embed as an array.
  const doc = data as unknown as {
    number: string | null; client_id: string; service_date: string | null; service_date_end: string | null
    clients: { name: string; company: string | null } | null
    document_items: { line_type: string | null; description: string | null; sort_order: number }[]
  }
  const line = orderItems(doc.document_items).find(i => (i.line_type ?? 'item') === 'item')
  const name = [clientDisplayName(doc.clients), line?.description?.trim().split('\n')[0]].filter(Boolean).join(' – ').slice(0, 60).trim()
  const others = schedules.filter(s => s.client_id === doc.client_id)
  // The same line for the same client, e.g. a copy with a new price: billed as often as the schedule it
  // takes over from, the newest one. Issuing automatically is chosen anew: a number can't be taken back.
  const [like] = others.filter(o => o.name === name).sort((a, b) => b.created_at.localeCompare(a.created_at))
  return {
    values: {
      name, interval: like?.interval ?? 'monthly', next_date: defaultNextDate(today()), anchor_day: null, end_date: '',
      in_advance: like?.in_advance ?? false, mode: 'draft',
    },
    own: ownPeriod(doc),
    others,
  }
}

// What the dialog says about another schedule of the client. `until`: the last day it bills, null while
// it goes on without an end date. `short`: it stops before the first period of the new one and nothing
// follows on it; otherwise it bills days of that first period too. `paused`: it goes on when resumed.
export type OtherNote = Pick<OtherSchedule, 'id' | 'name'> & { until: string | null; short: boolean; paused: boolean }

// What stopped longer ago than a quarter is not taken over from
const SHORT_BY_DAYS = 92

// What another schedule bills up to `until`, its template's own period included
const billedBy = (o: OtherSchedule, until: string): CoveredPeriod[] => [...o.own, ...periodsBilled(o, o.covered, o.source, until)]

// The days the dialog names as billed by no invoice: after a period that was skipped, and for a new
// schedule also those since its template's own one, which may be any old invoice, without those that one
// of `others` of the same name bills (under another name it may be another service). Not said again where
// one of `notes` (besideOthers) offers to bill from the same day. `from`: the day "Bill from" offers; null
// when the last of them stop before the next period, as it would bill the days in between again.
export function gapToSay(plan: Pick<PeriodPlan, 'gap' | 'period' | 'skipped'>, stored: boolean, name = '', others: readonly OtherSchedule[] = [], notes: readonly OtherNote[] = []): { ranges: CoveredPeriod[]; from: string | null } {
  const { gap } = plan
  if (!gap || !(stored || plan.skipped.length || gap.start >= shiftDays(plan.period.start, -SHORT_BY_DAYS))) return { ranges: [], from: null }
  const ranges = uncoveredIn(gap, others.filter(o => o.name === name.trim()).flatMap(o => billedBy(o, gap.end)))
    .filter(r => !notes.some(o => o.until && shiftDays(o.until, 1) === r.start))
  return { ranges, from: ranges.find(r => r.end === gap.end)?.start ?? null }
}

// The client's other schedules a new one bills days twice with, or leaves days unbilled after, e.g. the
// one a copy with a new price takes over from; the earliest end first. The dialog only says it: they may
// bill something else.
export function besideOthers(def: PeriodDefinition, own: readonly CoveredPeriod[], others: readonly OtherSchedule[]): OtherNote[] {
  const { period } = planNextPeriod(def, billedUpTo(own, def))
  return others.flatMap((o): OtherNote[] => {
    const state = scheduleState(o, planOf(o, o.covered, o.source))
    const ends = state === 'active' && !o.end_date ? [] : billedBy(o, o.end_date ?? period.end).map(p => p.end)
    const until = ends.length ? ends.reduce((a, b) => (a > b ? a : b)) : null
    const note = { id: o.id, name: o.name, until, paused: state === 'paused' }
    if (overlapping(billedBy(o, period.end), period).length) return [{ ...note, short: false }]
    const from = until && shiftDays(until, 1)
    if (!from || from >= period.start || from < shiftDays(period.start, -SHORT_BY_DAYS)) return []
    const bills = (days: readonly CoveredPeriod[]) => overlapping(days, { start: from, end: from }).length > 0
    // Followed on already: by the template itself, a schedule of the same name or one that starts right then
    const followed = bills(own) || others.some(s => {
      const days = billedBy(s, from)
      return bills(days) && (s.name === o.name || !days.some(d => d.start < from))
    })
    return followed ? [] : [{ ...note, short: true }]
  }).sort((a, b) => (a.until ?? '9999').localeCompare(b.until ?? '9999'))
}

// A schedule without an end date bills for good. Not the last day a date can name: the one after it is
// compared too (uncoveredIn).
const OPEN_END = '9999-01-01'

// The days a schedule still bills, those it has missed included
function daysAhead(plan: PeriodPlan, covered: readonly CoveredPeriod[]): CoveredPeriod[] {
  if (plan.ended) return []
  return uncoveredIn({ start: plan.period.start, end: plan.last?.period.end ?? OPEN_END }, [...covered, ...(plan.later?.uncovered ?? [])])
}

// The client's other schedules that bill days an existing one still bills (`plan` and `covered`: as its
// form or the list has it), e.g. a copy with a new price once the old one's end date moves out, and which
// days: up to the last ones both bill, `end` null when neither has an end date. Resumed, a schedule catches
// up on all it missed, so the days since its next date count too.
export type BilledTwice = Pick<OtherSchedule, 'id' | 'name'> & { ranges: { start: string; end: string | null }[] }

export function billedTwice(plan: PeriodPlan, covered: readonly CoveredPeriod[], others: readonly OtherSchedule[]): BilledTwice[] {
  const mine = daysAhead(plan, covered)
  return others.flatMap((o): BilledTwice[] => {
    const theirs = [...o.own, ...o.covered, ...(o.active ? daysAhead(planOf(o, o.covered, o.source), o.covered) : [])]
    // The days of mine that theirs cover
    const both = mine.flatMap(days => uncoveredIn(days, uncoveredIn(days, theirs)))
    return both.length ? [{ id: o.id, name: o.name, ranges: both.map(r => ({ start: r.start, end: r.end === OPEN_END ? null : r.end })) }] : []
  })
}

// Which of them that is asked of: those of the same name, as a copy gets it (readTemplate). Under another
// name it is most likely another service, billed beside this one for good.
export const sameName = <S extends { id: string; name: string; client_id: string | null }>(schedule: S, all: readonly S[]): S[] =>
  all.filter(o => o.id !== schedule.id && !!schedule.client_id && o.client_id === schedule.client_id && o.name === schedule.name)

export const twiceText = (t: TFn, { name, ranges }: BilledTwice, day: (date: string) => string): string =>
  t('recurring.plan.twice', { name, ranges: ranges.map(({ start, end }) => (end ? rangeText({ start, end }, day) : t('recurring.plan.from', { start: day(start) }))).join(', ') })
