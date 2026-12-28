// What the create and the edit dialog of a recurring schedule share, without the components: the
// form's values, the schedule they describe, the check before saving, and what a new schedule opens
// with and says about the client's others.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DictKey } from '@/lib/i18n'
import { listRecurringSchedules } from '@/lib/services/queries'
import type { RecurringInterval, RecurringMode, RecurringSchedule } from '@/types'
import { clientDisplayName } from '@/lib/utils/clients'
import { orderItems, today } from '@/lib/utils/document'
import { anchorDayFor, defaultNextDate, definitionStartingOn, overlapping, ownPeriod, periodOn, periodsBilled, planNextPeriod, planOf, scheduleState, shiftDays, type CoveredPeriod, type PeriodDefinition, type PeriodPlan, type ScheduleTemplate } from '@/lib/utils/recurring'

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
export function validateSchedule(values: ScheduleFormValues, stored: Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null, own: readonly CoveredPeriod[] = []): DictKey | null {
  if (!values.name.trim()) return 'recurring.nameRequired'
  if (!values.next_date) return 'recurring.nextDateRequired'
  const def = formDefinition(values, stored)
  if (!stored && planNextPeriod(def, billedUpTo(own, def)).ended) return 'recurring.endBeforeNext'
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

// The days the dialog names as billed by no invoice: after a period that was skipped, and for a new
// schedule also those since its template's own one, which may be any old invoice. Not said again where
// one of `notes` (besideOthers) offers to bill from the same day.
export function gapToSay(plan: Pick<PeriodPlan, 'gap' | 'period' | 'skipped'>, stored: boolean, notes: readonly OtherNote[] = []): CoveredPeriod | null {
  const gap = plan.gap && (stored || plan.skipped.length || plan.gap.start >= shiftDays(plan.period.start, -SHORT_BY_DAYS)) ? plan.gap : null
  return gap && notes.some(o => o.until && shiftDays(o.until, 1) === gap.start) ? null : gap
}

// The client's other schedules a new one bills days twice with, or leaves days unbilled after, e.g. the
// one a copy with a new price takes over from; the earliest end first. The dialog only says it: they may
// bill something else.
export function besideOthers(def: PeriodDefinition, own: readonly CoveredPeriod[], others: readonly OtherSchedule[]): OtherNote[] {
  const { period } = planNextPeriod(def, billedUpTo(own, def))
  const billed = (o: OtherSchedule, until: string) => [...o.own, ...periodsBilled(o, o.covered, o.source, until)]
  return others.flatMap((o): OtherNote[] => {
    const state = scheduleState(o, planOf(o, o.covered, o.source), o.source)
    const ends = state === 'active' && !o.end_date ? [] : billed(o, o.end_date ?? period.end).map(p => p.end)
    const until = ends.length ? ends.reduce((a, b) => (a > b ? a : b)) : null
    const note = { id: o.id, name: o.name, until, paused: state === 'paused' }
    if (overlapping(billed(o, period.end), period).length) return [{ ...note, short: false }]
    const from = until && shiftDays(until, 1)
    if (!from || from >= period.start || from < shiftDays(period.start, -SHORT_BY_DAYS)) return []
    const bills = (days: readonly CoveredPeriod[]) => overlapping(days, { start: from, end: from }).length > 0
    // Followed on already: by the template itself, a schedule of the same name or one that starts right then
    const followed = bills(own) || others.some(s => {
      const days = billed(s, from)
      return bills(days) && (s.name === o.name || !days.some(d => d.start < from))
    })
    return followed ? [] : [{ ...note, short: true }]
  }).sort((a, b) => (a.until ?? '9999').localeCompare(b.until ?? '9999'))
}
