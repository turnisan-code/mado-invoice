'use client'

import { useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, Repeat } from 'lucide-react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { Dialog } from '@/components/ui/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { fieldClass } from '@/components/ui/control'
import { useWrongField, type WrongField } from '@/components/ui/useWrongField'
import { formatDate, today } from '@/lib/utils/document'
import { MAX_PERIODS_PER_RUN, planNextPeriod, rangeText, shiftDays, type CoveredPeriod, type PeriodDefinition } from '@/lib/utils/recurring'
import { flushPendingEdits } from '@/lib/issued-pdf'
import { besideOthers, billedTwice, billedUpTo, formDefinition, gapToSay, newSchedule, readTemplate, startingOn, twiceText, validateSchedule, type OtherSchedule, type ScheduleFormValues } from './schedule-form'
import { useT } from '@/lib/i18n/client'
import { n, type DictKey } from '@/lib/i18n'
import { apiErrorMessage } from '@/lib/api-errors'
import type { RecurringInterval, RecurringMode } from '@/types'

export const INTERVALS: RecurringInterval[] = ['weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly']

const inputClass = fieldClass
const labelClass = 'block text-xs font-medium text-neutral-500 dark:text-neutral-400 mb-1'

// What the schedule creates next as the form stands (planNextPeriod): the invoice's date and service
// period, or that it creates none (any more); the client's other schedules that bill the same days, for a
// new schedule also those that leave days unbilled before it, with "Bill from", which starts it right after
// them; the periods skipped because invoices of the schedule (of a new one: its template) already cover them;
// the days no invoice covers, with "Bill from", which makes the next period start on the first of
// them; with an end date the last invoice, the days up to that date that none bills and those after
// it that one bills all the same; how many invoices are already due; and later periods skipped too.
function SchedulePlan({ values, stored, covered, others, paused, onChange, disabled }: {
  values: ScheduleFormValues
  stored: Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null
  covered: readonly CoveredPeriod[]
  others: readonly OtherSchedule[]
  paused: boolean
  onChange: (patch: Partial<ScheduleFormValues>) => void
  disabled: boolean
}) {
  const { t, lang } = useT()
  const box = useRef<HTMLDivElement>(null)
  const def = formDefinition(values, stored)
  const billed = (d: PeriodDefinition) => (stored ? covered : billedUpTo(covered, d))
  const plan = planNextPeriod(def, billed(def), today())
  const day = (date: string) => formatDate(date, lang)
  const ranges = (days: CoveredPeriod[]) => days.map(r => rangeText(r, day)).join(', ')
  const billFrom = (start: string) => {
    const next = startingOn(def, start, billed)
    return next && (
      <>
        {' '}
        <button type="button" disabled={disabled} onClick={() => { onChange(next); box.current?.focus() }} className="underline underline-offset-2 hover:text-amber-900 dark:hover:text-amber-200 disabled:opacity-50">
          {t('recurring.plan.fillGap', { start: day(start) })}
        </button>
      </>
    )
  }
  const first = plan.skipped[0]
  const last = plan.skipped[plan.skipped.length - 1]
  const notes = stored || plan.ended ? [] : besideOthers(def, covered, others)
  const twice = stored ? billedTwice(plan, covered, others) : []
  const gap = gapToSay(plan, !!stored, values.name, stored ? [] : others, notes)
  const invoice = (key: DictKey, i: { date: string; period: CoveredPeriod }) => t(key, { date: day(i.date), start: day(i.period.start), end: day(i.period.end) })
  const only = plan.last?.date === plan.date
  return (
    // Takes the focus of a "Bill from" button, which goes once pressed
    <div ref={box} tabIndex={-1} className="text-xs text-neutral-500 dark:text-neutral-400 space-y-1 outline-none" aria-live="polite">
      {plan.ended
        ? <p>{t(stored ? 'recurring.plan.ended' : 'recurring.endBeforeNext')}</p>
        : <p className="text-neutral-700 dark:text-neutral-300">{invoice(stored ? (only ? 'recurring.plan.nextLast' : 'recurring.plan.next') : only ? 'recurring.plan.firstLast' : 'recurring.plan.first', plan)}</p>}
      {notes.map(o => (
        <p key={o.id} className="text-amber-700 dark:text-amber-400 break-words">
          {o.until
            ? <>{t(`recurring.plan.${o.short ? 'short' : 'beside'}${o.paused ? 'Paused' : ''}`, { name: o.name, end: day(o.until) })}{billFrom(shiftDays(o.until, 1))}</>
            : t('recurring.plan.besideOpen', { name: o.name })}
        </p>
      ))}
      {twice.map(o => <p key={o.id} className="text-amber-700 dark:text-amber-400 break-words">{twiceText(t, o, day)}</p>)}
      {first && <p>{stored ? t('recurring.plan.skipped', { start: day(first.start), end: day(last.end) }) : t('recurring.plan.own', { range: rangeText(covered[0], day) })}</p>}
      {gap.ranges.length > 0 && (
        <p className="text-amber-700 dark:text-amber-400">
          {t(stored ? 'recurring.plan.gap' : 'recurring.plan.gapNew', { range: ranges(gap.ranges) })}
          {gap.from && billFrom(gap.from)}
        </p>
      )}
      {plan.last && !only && <p className="text-neutral-700 dark:text-neutral-300">{invoice('recurring.plan.last', plan.last)}</p>}
      {plan.rest.length > 0 && <p className="text-amber-700 dark:text-amber-400">{t('recurring.plan.rest', { ranges: ranges(plan.rest) })}</p>}
      {(stored || !plan.ended) && plan.beyond.length > 0 && <p className="text-amber-700 dark:text-amber-400">{t('recurring.plan.beyond', { ranges: ranges(plan.beyond) })}</p>}
      {!plan.ended && plan.due > 0 && (
        <p>
          {paused
            ? t('recurring.plan.duePaused', { count: plan.due })
            : plan.due > MAX_PERIODS_PER_RUN
              ? t('recurring.plan.dueMany', { count: plan.due, max: MAX_PERIODS_PER_RUN })
              : n(plan.due, t('recurring.plan.dueOne'), t('recurring.plan.dueOther', { count: plan.due }))}
        </p>
      )}
      {!plan.ended && plan.later && (
        <p className={plan.later.uncovered.length ? 'text-amber-700 dark:text-amber-400' : undefined}>
          {plan.later.uncovered.length
            ? t('recurring.plan.laterGap', { start: day(plan.later.start), end: day(plan.later.end), gap: ranges(plan.later.uncovered) })
            : t('recurring.plan.later', { start: day(plan.later.start), end: day(plan.later.end) })}
        </p>
      )}
    </div>
  )
}

// Shared by the create dialog here and the edit dialog in RecurringList. `stored` and `covered`:
// the schedule being edited and the periods its invoices cover; when creating one, `covered` is the
// period its template bills itself. `others`: the client's other schedules. `paused`: it stays
// paused when saved, so nothing due is created until it is resumed.
export function ScheduleFormFields({ values, onChange, disabled = false, stored = null, covered = [], others = [], paused = false, wrong }: {
  values: ScheduleFormValues
  onChange: (patch: Partial<ScheduleFormValues>) => void
  wrong: WrongField<keyof ScheduleFormValues>
  disabled?: boolean
  stored?: Pick<PeriodDefinition, 'next_date' | 'anchor_day'> | null
  covered?: readonly CoveredPeriod[]
  others?: readonly OtherSchedule[]
  paused?: boolean
}) {
  const { t } = useT()
  const id = useId()

  return (
    <div className="space-y-3">
      <div>
        <label htmlFor={`${id}-name`} className={labelClass}>{t('recurring.name')}</label>
        <input id={`${id}-name`} type="text" value={values.name} onChange={e => onChange({ name: e.target.value })} maxLength={120} disabled={disabled} className={inputClass} {...wrong.mark('name')} />
        {wrong.why('name')}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor={`${id}-interval`} className={labelClass}>{t('recurring.interval')}</label>
          <Select id={`${id}-interval`} value={values.interval} onChange={e => onChange({ interval: e.target.value as RecurringInterval })} disabled={disabled}>
            {INTERVALS.map(i => <option key={i} value={i}>{t(`recurring.intervals.${i}` as DictKey)}</option>)}
          </Select>
        </div>
        <div>
          <label htmlFor={`${id}-next`} className={labelClass}>{t('recurring.nextDate')}</label>
          <input id={`${id}-next`} type="date" value={values.next_date} onChange={e => onChange({ next_date: e.target.value, anchor_day: null })} disabled={disabled} className={inputClass} {...wrong.mark('next_date')} />
          {wrong.why('next_date')}
        </div>
      </div>
      <div>
        <label htmlFor={`${id}-end`} className={labelClass}>{t('recurring.endDate')}</label>
        <input id={`${id}-end`} type="date" value={values.end_date} onChange={e => onChange({ end_date: e.target.value })} disabled={disabled} className={inputClass} {...wrong.mark('end_date')} />
        {wrong.why('end_date')}
      </div>
      <div>
        <label className="flex items-center gap-2.5 text-sm text-neutral-700 dark:text-neutral-300 cursor-pointer select-none">
          <input type="checkbox" checked={values.in_advance} onChange={e => onChange({ in_advance: e.target.checked })} disabled={disabled} className="w-4 h-4 rounded border-neutral-300 dark:border-neutral-600 accent-neutral-900 dark:accent-white" />
          {t('recurring.inAdvance')}
        </label>
      </div>
      {values.next_date && <SchedulePlan values={values} stored={stored} covered={covered} others={others} paused={paused} onChange={onChange} disabled={disabled} />}
      <fieldset className="space-y-1.5">
        <legend className={labelClass}>{t('recurring.mode')}</legend>
        {(['draft', 'issue'] as RecurringMode[]).map(mode => (
          <label key={mode} className="flex items-center gap-2.5 text-sm text-neutral-700 dark:text-neutral-300 cursor-pointer select-none">
            <input type="radio" name={`${id}-mode`} value={mode} checked={values.mode === mode} onChange={() => onChange({ mode })} disabled={disabled} className="w-4 h-4 accent-neutral-900 dark:accent-white" />
            {mode === 'draft' ? t('recurring.modeDraft') : t('recurring.modeIssue')}
          </label>
        ))}
      </fieldset>
    </div>
  )
}

// "Make recurring" on an invoice page: the invoice becomes the template of a new schedule, which
// starts after the period the invoice bills itself.
export default function MakeRecurringDialog({ invoiceId }: { invoiceId: string }) {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState<Awaited<ReturnType<typeof readTemplate>> | null>(null)
  const wrong = useWrongField<keyof ScheduleFormValues>()
  const router = useRouter()
  const supabase = createClient()
  const { t } = useT()

  // The button keeps the focus meanwhile: the dialog gives it back when it closes
  async function show() {
    if (loading) return
    setLoading(true)
    try {
      if (!(await flushPendingEdits(invoiceId))) { toast.error(t('messages.unsavedEdits')); return }
      setForm(await readTemplate(supabase, invoiceId))
      wrong.clear()
    } catch (err) {
      console.error('[recurring] invoice or schedules not read:', err)
      toast.error(t('messages.generic'))
    } finally {
      setLoading(false)
    }
  }

  async function create() {
    if (!form) return
    const invalid = validateSchedule(form.values, null, form.own)
    if (invalid) { wrong.say(invalid); return }
    setSaving(true)
    const { error } = await supabase.from('recurring_schedules').insert({ source_document_id: invoiceId, ...newSchedule(form.values, form.own) })
    if (error) { toast.error(apiErrorMessage(t, error, t('recurring.createFailed'))); setSaving(false); return }
    toast.success(t('recurring.created'))
    router.push('/recurring')
  }

  return (
    <>
      <Button type="button" variant="outline" onClick={() => void show()} aria-busy={loading || undefined} title={t('recurring.makeRecurring')}>
        {loading ? <Loader2 size={14} className="animate-spin" /> : <Repeat size={14} />} <span className="sr-only sm:not-sr-only">{t('recurring.makeRecurring')}</span>
      </Button>
      <Dialog open={!!form} onClose={() => setForm(null)} title={t('recurring.dialogTitle')} description={t('recurring.dialogDesc')} busy={saving} panelClassName="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        {form && (
          <form onSubmit={e => { e.preventDefault(); void create() }} className="space-y-4">
            <ScheduleFormFields values={form.values} onChange={patch => { setForm(f => f && { ...f, values: { ...f.values, ...patch } }); wrong.clear() }} wrong={wrong} disabled={saving} covered={form.own} others={form.others} />
            <div className="flex gap-2 justify-end">
              <Button type="button" variant="outline" onClick={() => setForm(null)} disabled={saving}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={saving}>{saving ? t('recurring.creating') : t('recurring.create')}</Button>
            </div>
          </form>
        )}
      </Dialog>
    </>
  )
}
