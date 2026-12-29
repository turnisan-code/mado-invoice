'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Repeat, Zap, Pause, Play, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { ConfirmDialog, Dialog } from '@/components/ui/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { useWrongField } from '@/components/ui/useWrongField'
import { formatDate, today } from '@/lib/utils/document'
import { dismissUnbilled, notBilled, planOf, rangeText, saveScheduleEdit, scheduleState, type CoveredPeriod, type ScheduleState } from '@/lib/utils/recurring'
import { ScheduleFormFields } from '@/components/recurring/MakeRecurringDialog'
import { billedTwice, formDefinition, sameName, twiceText, validateSchedule, type BilledTwice, type ScheduleFormValues } from '@/components/recurring/schedule-form'
import { StatusBadge } from '@/components/lists/StatusBadge'
import { ClickableRow } from '@/components/lists/ListParts'
import { useT } from '@/lib/i18n/client'
import { n, type DictKey } from '@/lib/i18n'
import { apiErrorMessage } from '@/lib/api-errors'
import type { RecurringSchedule } from '@/types'

export interface ScheduleRow extends RecurringSchedule {
  client_id: string | null
  source: { id: string; number: string | null; status: string; client: string } | null
  last: { id: string; number: string | null } | null
  // The service period its template bills itself, and those its invoices already cover
  // (listRecurringSchedules).
  own: CoveredPeriod[]
  covered: CoveredPeriod[]
}

const actionClass = 'h-11 w-11 sm:h-8 sm:w-8 flex items-center justify-center rounded-md text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors disabled:opacity-40 disabled:pointer-events-none'
const linkClass = 'hover:underline underline-offset-2'
const rowClass = 'hover:bg-neutral-50 dark:hover:bg-neutral-800'

export default function RecurringList({ schedules }: { schedules: ScheduleRow[] }) {
  const router = useRouter()
  const supabase = createClient()
  const { t, lang } = useT()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [editing, setEditing] = useState<ScheduleRow | null>(null)
  const [form, setForm] = useState<ScheduleFormValues | null>(null)
  const wrong = useWrongField<keyof ScheduleFormValues>()
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState<ScheduleRow | null>(null)
  const [resuming, setResuming] = useState<{ schedule: ScheduleRow; twice: BilledTwice[] } | null>(null)

  const intervalLabel = (s: ScheduleRow) => t(`recurring.intervals.${s.interval}` as DictKey)
  const modeLabel = (s: ScheduleRow) => t(`recurring.modes.${s.mode}` as DictKey)
  const statusLabel = (status: ScheduleState) => t(`recurring.statuses.${status}` as DictKey)
  const docLabel = (d: { number: string | null }) => d.number ?? t('common.draft')
  const scheduleCount = (count: number) => n(count, t('recurring.countOne', { count }), t('recurring.countOther', { count }))

  async function generate(s: ScheduleRow) {
    setBusyId(s.id)
    const res = await fetch(`/api/recurring/${s.id}/generate`, { method: 'POST' }).catch(() => null)
    const data = res ? await res.json().catch(() => ({})) : {}
    setBusyId(null)
    if (!res) { toast.error(`${t('recurring.generateFailed')} ${t('messages.network')}`); return }
    if (!res.ok) {
      if (data.code === 'template_cancelled') {
        // Cancelled since the list was loaded; refresh so the row says so.
        toast.error(t('recurring.templateCancelled'))
        router.refresh()
        return
      }
      toast.error(data.code === 'inactive' ? t('recurring.generateInactive') : apiErrorMessage(t, data, t('recurring.generateFailed')))
      return
    }
    if (!data.documentId) {
      // `notice`: periods skipped because invoices of the schedule cover part of them, or an invoice still a draft
      toast.info(data.notice ?? t('recurring.nothingGenerated'))
      router.refresh()
      return
    }
    if (data.warning) toast.warning(data.warning)
    const count: number = data.generated ?? 1
    toast.success(
      <span>
        {n(count, t('recurring.generated', { date: formatDate(data.date, lang) }), t('recurring.generatedMany', { count }))}{' '}
        <Link href={`/invoices/${data.documentId}`} className="underline">{t('recurring.openInvoice')}</Link>
      </span>,
      { duration: 6000 },
    )
    router.refresh()
  }

  async function setActive(s: ScheduleRow, active: boolean) {
    setBusyId(s.id)
    const { error } = await supabase.from('recurring_schedules').update({ active }).eq('id', s.id)
    setBusyId(null)
    setResuming(null)
    if (error) { toast.error(apiErrorMessage(t, error, t('recurring.updateFailed'))); return }
    toast.success(active ? t('recurring.resumedToast') : t('recurring.pausedToast'))
    router.refresh()
  }

  // Asks first when another schedule of the same name bills days this one would bill then
  function resume(s: ScheduleRow) {
    const twice = billedTwice(plans.get(s.id)!, s.covered, sameName(s, schedules))
    if (twice.length) setResuming({ schedule: s, twice })
    else void setActive(s, true)
  }

  function openEdit(s: ScheduleRow) {
    setForm({ name: s.name, interval: s.interval, next_date: s.next_date, anchor_day: null, end_date: s.end_date ?? '', in_advance: s.in_advance, mode: s.mode })
    setEditing(s)
    wrong.clear()
  }

  // Saves the next date the editor shows (past the periods already covered); a moved next date
  // re-anchors the day of month, and an ended schedule whose end moved out again resumes.
  async function saveEdit() {
    if (!editing || !form) return
    const invalid = validateSchedule(form, editing)
    if (invalid) { wrong.say(invalid); return }
    setSaving(true)
    const before = stateOf(editing)
    const result = await saveScheduleEdit(supabase, editing, { name: form.name.trim(), mode: form.mode, ...formDefinition(form, editing) }, editing.covered)
    setSaving(false)
    if (!result.ok) {
      toast.error(result.changed ? t('recurring.changedMeanwhile') : apiErrorMessage(t, result.error, t('recurring.updateFailed')))
      if (result.changed) { setEditing(null); router.refresh() }
      return
    }
    const after = scheduleState(result, result.plan)
    toast.success(t(after === before ? 'recurring.saved' : after === 'ended' ? 'recurring.savedEnded' : 'recurring.savedActive'))
    setEditing(null)
    router.refresh()
  }

  // Hides the days a run left unbilled (notBilled); refused when a run moved the schedule on since
  // the list was loaded, so days recorded meanwhile are not hidden unseen.
  async function dismiss(s: ScheduleRow) {
    setBusyId(s.id)
    const result = await dismissUnbilled(supabase, s)
    setBusyId(null)
    if (!result.ok) toast.error(result.changed ? t('recurring.unbilledChanged') : apiErrorMessage(t, result.error, t('recurring.updateFailed')))
    else toast.success(t('recurring.unbilledDismissed'))
    router.refresh()
  }

  // The invoice each schedule creates next (planNextPeriod): its date and service period; and the
  // days no invoice of the schedule covers: just before it, and those a run skipped that neither an
  // invoice of the schedule nor one it still creates covers (notBilled).
  const asOf = today()
  const plans = new Map(schedules.map(s => [s.id, planOf(s, s.covered, s.source, asOf)]))
  // From the row itself: the one in the editor may be gone from the list
  const stateOf = (s: ScheduleRow) => scheduleState(s, planOf(s, s.covered, s.source))
  // With its template cancelled, no date in the editor brings another invoice
  const copyable = (s: ScheduleRow) => s.source?.status !== 'cancelled'
  // null: the schedule creates no further invoice (ended, or its template is cancelled), as its editor
  // and list_recurring (next_invoice: null) say.
  const nextDate = (s: ScheduleRow) => {
    const plan = plans.get(s.id)!
    return plan.ended ? null : plan.date
  }
  function planNote(s: ScheduleRow) {
    const plan = plans.get(s.id)!
    const open = !plan.ended
    const unbilled = notBilled(s.unbilled, s.covered, s, plan)
    if (!open && copyable(s) && !unbilled.ranges.length) return null
    return (
      <>
        {!copyable(s) && <span className="block">{t('recurring.templateCancelledHint')}</span>}
        {open && <span className="block">{t('recurring.nextFor', { start: formatDate(plan.period.start, lang), end: formatDate(plan.period.end, lang) })}</span>}
        {unbilled.ranges.length > 0 && (
          <span className="block text-amber-700 dark:text-amber-400">
            {t('recurring.notCovered', { ranges: unbilled.ranges.map(r => rangeText(r, d => formatDate(d, lang))).join(', ') })}
            {unbilled.dismissable && (
              <>
                {' '}
                <button type="button" onClick={() => dismiss(s)} disabled={busyId === s.id} title={t('recurring.dismissUnbilledHint')} className="underline underline-offset-2 hover:text-amber-900 dark:hover:text-amber-200 disabled:opacity-50">
                  {t('recurring.dismissUnbilled')}
                </button>
              </>
            )}
          </span>
        )}
      </>
    )
  }

  async function confirmDelete() {
    if (!deleting) return
    setSaving(true)
    const { error } = await supabase.from('recurring_schedules').delete().eq('id', deleting.id)
    setSaving(false)
    if (error) { toast.error(apiErrorMessage(t, error, t('recurring.deleteFailed'))); return }
    toast.success(t('recurring.deleted'))
    setDeleting(null)
    router.refresh()
  }

  function renderActions(s: ScheduleRow) {
    const status = stateOf(s)
    const busy = busyId === s.id
    return (
      <div className="flex items-center gap-0.5">
        <button type="button" onClick={() => generate(s)} disabled={busy || status !== 'active'} title={t('recurring.generateNow')} aria-label={t('recurring.generateNow')} className={actionClass}>
          <Zap size={15} />
        </button>
        {(status === 'active' || status === 'paused') && (
          s.active
            ? <button type="button" onClick={() => setActive(s, false)} disabled={busy} title={t('recurring.pause')} aria-label={t('recurring.pause')} className={actionClass}><Pause size={15} /></button>
            : <button type="button" onClick={() => resume(s)} disabled={busy} title={t('recurring.resume')} aria-label={t('recurring.resume')} className={actionClass}><Play size={15} /></button>
        )}
        {copyable(s) && (
          <button type="button" onClick={() => openEdit(s)} disabled={busy} title={t('common.edit')} aria-label={t('common.edit')} className={actionClass}>
            <Pencil size={15} />
          </button>
        )}
        <button type="button" onClick={() => setDeleting(s)} disabled={busy} title={t('common.delete')} aria-label={t('common.delete')} className={`${actionClass} hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30`}>
          <Trash2 size={15} />
        </button>
      </div>
    )
  }

  const emptyState = (
    <div className="py-16 px-6 text-center">
      <Repeat size={32} className="mx-auto mb-3 text-neutral-200 dark:text-neutral-700" />
      <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('recurring.empty')}</p>
      <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1 max-w-sm mx-auto">{t('recurring.emptyHint')}</p>
      <Link href="/invoices" className="mt-3 inline-block text-sm text-neutral-600 dark:text-neutral-400 underline underline-offset-2">
        {t('recurring.goToInvoices')}
      </Link>
    </div>
  )

  return (
    <div className="space-y-4">
      <div className="relative bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 overflow-x-auto">
        {/* Cards, with every button in view, wherever the table does not fit */}
        <div className="xl:hidden divide-y divide-neutral-100 dark:divide-neutral-800">
          {schedules.length === 0 && emptyState}
          {schedules.map(s => {
            const status = stateOf(s)
            const note = planNote(s)
            const next = nextDate(s)
            return (
              <div key={s.id} className="px-4 py-3.5 space-y-1.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-sm truncate">{s.name}</p>
                    <p className="text-sm text-neutral-500 dark:text-neutral-400 truncate">{s.source?.client ?? '—'}</p>
                  </div>
                  <StatusBadge status={status} label={statusLabel(status)} className="shrink-0" />
                </div>
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  {intervalLabel(s)} · {next ? <>{t('recurring.next')} {formatDate(next, lang)}</> : t('recurring.noFurtherInvoice')}
                  {s.end_date && <> · {t('recurring.until')} {formatDate(s.end_date, lang)}</>}
                  {' · '}{modeLabel(s)}
                </p>
                {note && <p className="text-xs text-neutral-500 dark:text-neutral-400">{note}</p>}
                <p className="text-xs text-neutral-500 dark:text-neutral-400 flex flex-wrap gap-x-3">
                  {s.source && <Link href={`/invoices/${s.source.id}`} className={linkClass}>{t('recurring.template')}: {docLabel(s.source)}</Link>}
                  <span>
                    {t('recurring.lastInvoice')}:{' '}
                    {s.last ? <Link href={`/invoices/${s.last.id}`} className={linkClass}>{docLabel(s.last)}</Link> : t('recurring.noLastInvoice')}
                  </span>
                </p>
                <div className="-ml-2.5 -mb-1">{renderActions(s)}</div>
              </div>
            )
          })}
        </div>

        {/* Table: nine columns, so closer cells than the other lists and names in columns of about one width:
            their words stay whole, only a very long one breaks, and the buttons at the end stay in view */}
        <table className="hidden xl:table w-full text-sm">
          <thead className="border-b border-neutral-100 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-800">
            <tr className="text-left">
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.name')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.client')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.interval')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.next')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.until')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.mode')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.status')}</th>
              <th className="px-2 py-3 font-medium text-neutral-500 dark:text-neutral-400">{t('recurring.lastInvoice')}</th>
              <th className="px-2 py-3"><span className="sr-only">{t('common.actions')}</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-50 dark:divide-neutral-800">
            {schedules.length === 0 && (
              <tr><td colSpan={9}>{emptyState}</td></tr>
            )}
            {schedules.map(s => {
              const status = stateOf(s)
              const next = nextDate(s)
              const cells = (
                <>
                  <td className="px-2 py-3 min-w-34 max-w-36 wrap-break-word">
                    <p className="font-medium">{s.name}</p>
                    {s.source && (
                      <Link href={`/invoices/${s.source.id}`} className={`text-xs text-neutral-500 dark:text-neutral-400 ${linkClass}`}>
                        {t('recurring.template')}: {docLabel(s.source)}
                      </Link>
                    )}
                  </td>
                  <td className="px-2 py-3 min-w-34 max-w-36 wrap-break-word text-neutral-600 dark:text-neutral-400">{s.source?.client ?? '—'}</td>
                  <td className="px-2 py-3 text-neutral-600 dark:text-neutral-400">{intervalLabel(s)}</td>
                  <td className="px-2 py-3 text-neutral-500 dark:text-neutral-400">
                    {next ? <span className="whitespace-nowrap">{formatDate(next, lang)}</span> : t('recurring.noFurtherInvoice')}
                    <span className="block text-xs">{planNote(s)}</span>
                  </td>
                  <td className="px-2 py-3 text-neutral-500 dark:text-neutral-400 whitespace-nowrap">{s.end_date ? formatDate(s.end_date, lang) : '—'}</td>
                  <td className="px-2 py-3 text-neutral-600 dark:text-neutral-400">{modeLabel(s)}</td>
                  <td className="px-2 py-3">
                    <StatusBadge status={status} label={statusLabel(status)} />
                  </td>
                  <td className="px-2 py-3 text-neutral-600 dark:text-neutral-400">
                    {s.last ? <Link href={`/invoices/${s.last.id}`} className={`font-medium ${linkClass}`}>{docLabel(s.last)}</Link> : <span className="text-neutral-500 dark:text-neutral-400">{t('recurring.noLastInvoice')}</span>}
                  </td>
                  <td data-row-ignore className="pr-1 py-2 text-right">{renderActions(s)}</td>
                </>
              )
              // The row opens the template invoice; its link in the name cell stays the keyboard target.
              return s.source
                ? <ClickableRow key={s.id} href={`/invoices/${s.source.id}`} className={rowClass}>{cells}</ClickableRow>
                : <tr key={s.id} className={`transition-colors ${rowClass}`}>{cells}</tr>
            })}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-neutral-500 dark:text-neutral-400">{scheduleCount(schedules.length)}</p>

      <Dialog open={!!editing && !!form} onClose={() => setEditing(null)} title={t('recurring.editTitle')} description={editing && stateOf(editing) !== 'ended' && t(editing.source?.number ? 'recurring.newPrice' : 'recurring.newPriceDraft')} busy={saving} panelClassName="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        {form && (
          <form onSubmit={e => { e.preventDefault(); void saveEdit() }} className="space-y-4">
            <ScheduleFormFields values={form} onChange={patch => { setForm(f => (f ? { ...f, ...patch } : f)); wrong.clear() }} wrong={wrong} disabled={saving} stored={editing} covered={editing?.covered ?? []} others={editing ? sameName(editing, schedules) : []} paused={!!editing && stateOf(editing) === 'paused'} />
            <div className="flex gap-2 justify-end">
              <Button type="button" variant="outline" onClick={() => setEditing(null)} disabled={saving}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={saving}>{saving ? t('common.saving') : t('common.save')}</Button>
            </div>
          </form>
        )}
      </Dialog>

      <ConfirmDialog
        open={!!resuming}
        title={t('recurring.resumeTitle')}
        description={resuming?.twice.map(o => <span key={o.id} className="block break-words">{twiceText(t, o, d => formatDate(d, lang))}</span>)}
        confirmLabel={t('recurring.resume')}
        busy={!!resuming && busyId === resuming.schedule.id}
        onConfirm={() => { if (resuming) void setActive(resuming.schedule, true) }}
        onCancel={() => setResuming(null)}
      />

      <ConfirmDialog
        open={!!deleting}
        title={t('recurring.deleteTitle')}
        description={<>{t('recurring.deleteDesc')}{deleting && stateOf(deleting) !== 'ended' && ` ${t(stateOf(deleting) === 'template_cancelled' ? 'recurring.deleteReplaceFirst' : 'recurring.deleteReplace')}`}</>}
        confirmLabel={saving ? t('common.deleting') : t('common.delete')}
        destructive
        busy={saving}
        onConfirm={confirmDelete}
        onCancel={() => setDeleting(null)}
      />
    </div>
  )
}
