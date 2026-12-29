'use client'

import { useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { Dialog } from '@/components/ui/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { useWrongField } from '@/components/ui/useWrongField'
import { clientLabel, type NamedClient } from '@/lib/utils/clients'
import { formatDuration, PROJECT_STATUSES } from '@/lib/projects'
import { projectProblem, projectRow, saveProject, type ProjectValues } from '@/lib/services/projects'
import { changedOnly, knownAfter } from '@/lib/utils/changed-only'
import { useT } from '@/lib/i18n/client'
import { apiErrorMessage } from '@/lib/api-errors'
import type { Project, ProjectStatus } from '@/types'
import { Select } from '@/components/ui/select'
import { inputClass, labelClass, textareaClass } from './ui'

export type ClientOption = NamedClient & { id: string }

type Values = ProjectValues

function initialValues(project: Project | undefined, defaultClientId: string | undefined): Values {
  return {
    client_id: project?.client_id ?? defaultClientId ?? '',
    name: project?.name ?? '',
    status: project?.status ?? 'active',
    hourly_rate: project?.hourly_rate ?? null,
    budget_hours: project?.budget_hours ?? null,
    budget_amount: project?.budget_amount ?? null,
    notes: project?.notes ?? '',
  }
}

// Creates a project (and opens it) or edits one. Mount it only while open, so it starts from the
// project as it is now.
export default function ProjectDialog({ project, clients, defaultClientId, lockClient = false, openMinutes = 0, onClose }: {
  project?: Project
  clients: ClientOption[]
  defaultClientId?: string
  // Billed entries keep the project with its client.
  lockClient?: boolean
  // The project's time a new rate changes as well (minutesAtProjectRate).
  openMinutes?: number
  onClose: () => void
}) {
  const router = useRouter()
  const supabase = createClient()
  const { t } = useT()
  const id = useId()
  const [values, setValues] = useState(() => initialValues(project, defaultClientId))
  const [saving, setSaving] = useState(false)
  // As it was when the fields were filled from it: a load of the page behind the dialog doesn't change them
  const [opened] = useState(project)
  const known = useRef<object>(project ?? {})
  // A new project's id: saved again after a lost answer, it is still one project
  const [newId] = useState(() => crypto.randomUUID())
  const wrong = useWrongField<keyof Values>()
  const set = (patch: Partial<Values>) => { setValues(v => ({ ...v, ...patch })); wrong.clear() }
  const repriced = openMinutes > 0 && project?.hourly_rate != null && values.hourly_rate !== project.hourly_rate

  async function save() {
    const invalid = projectProblem(values)
    if (invalid) { wrong.say(invalid); return }
    setSaving(true)
    const row = projectRow(values)
    if (opened) {
      const change = changedOnly(row, known.current)
      const { error } = await saveProject(supabase, change, opened.id)
      known.current = knownAfter(known.current, change, !!error)
      setSaving(false)
      if (error) { toast.error(apiErrorMessage(t, error, t('projects.form.saveFailed'))); return }
      toast.success(t('projects.form.saved'))
      onClose()
      router.refresh()
      return
    }
    const { id: createdId, error } = await saveProject(supabase, row, undefined, newId)
    if (error || !createdId) { setSaving(false); toast.error(apiErrorMessage(t, error, t('projects.form.saveFailed'))); return }
    toast.success(t('projects.form.created'))
    router.push(`/projects/${createdId}`)
  }

  const optional = <span className="font-normal text-neutral-500 dark:text-neutral-400">({t('projects.form.optional')})</span>

  return (
    <Dialog open onClose={onClose} title={project ? t('projects.form.editTitle') : t('projects.form.createTitle')} busy={saving} panelClassName="max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <form onSubmit={e => { e.preventDefault(); void save() }} className="space-y-4">
        <div className="space-y-3">
          <div>
            <label htmlFor={`${id}-client`} className={labelClass}>{t('projects.form.client')}</label>
            <Select id={`${id}-client`} value={values.client_id} onChange={e => set({ client_id: e.target.value })} disabled={saving || lockClient} {...wrong.mark('client_id')}>
              <option value="">{t('projects.form.selectClient')}</option>
              {clients.map(c => <option key={c.id} value={c.id}>{clientLabel(c)}</option>)}
            </Select>
            {wrong.why('client_id')}
          </div>
          <div>
            <label htmlFor={`${id}-name`} className={labelClass}>{t('projects.form.name')}</label>
            <input id={`${id}-name`} type="text" value={values.name} onChange={e => set({ name: e.target.value })} placeholder={t('projects.form.namePlaceholder')} maxLength={160} disabled={saving} className={inputClass} {...wrong.mark('name')} />
            {wrong.why('name')}
          </div>
          {project && (
            <div>
              <label htmlFor={`${id}-status`} className={labelClass}>{t('projects.form.status')}</label>
              <Select id={`${id}-status`} value={values.status} onChange={e => set({ status: e.target.value as ProjectStatus })} disabled={saving}>
                {PROJECT_STATUSES.map(s => <option key={s} value={s}>{t(`projects.statuses.${s}`)}</option>)}
              </Select>
            </div>
          )}
          <div>
            <label htmlFor={`${id}-rate`} className={labelClass}>{t('projects.form.hourlyRate')} {optional}</label>
            <MoneyInput id={`${id}-rate`} value={values.hourly_rate} onValueChange={v => set({ hourly_rate: v })} disabled={saving} className={inputClass} {...wrong.mark('hourly_rate', repriced ? `${id}-repriced` : undefined)} />
            {wrong.why('hourly_rate')}
            {repriced && <p id={`${id}-repriced`} className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">{t('projects.form.rateRepriced', { hours: t('projects.hours', { hours: formatDuration(openMinutes) }) })}</p>}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${id}-bh`} className={labelClass}>{t('projects.form.budgetHours')} {optional}</label>
              <MoneyInput id={`${id}-bh`} value={values.budget_hours} onValueChange={v => set({ budget_hours: v })} disabled={saving} className={inputClass} {...wrong.mark('budget_hours')} />
              {wrong.why('budget_hours')}
            </div>
            <div>
              <label htmlFor={`${id}-ba`} className={labelClass}>{t('projects.form.budgetAmount')} {optional}</label>
              <MoneyInput id={`${id}-ba`} value={values.budget_amount} onValueChange={v => set({ budget_amount: v })} disabled={saving} className={inputClass} {...wrong.mark('budget_amount')} />
              {wrong.why('budget_amount')}
            </div>
          </div>
          <div>
            <label htmlFor={`${id}-notes`} className={labelClass}>{t('projects.form.notes')} {optional}</label>
            <textarea id={`${id}-notes`} value={values.notes} onChange={e => set({ notes: e.target.value })} rows={3} disabled={saving} className={textareaClass} />
          </div>
        </div>
        <div className="flex gap-2 justify-end">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={saving}>{saving ? t('common.saving') : project ? t('common.save') : t('common.create')}</Button>
        </div>
      </form>
    </Dialog>
  )
}
