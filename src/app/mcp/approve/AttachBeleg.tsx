'use client'

// „Beleg anhängen“ on a batch's result (9d review): the Beleg of a line the run booked but could
// not attach (out of time, Bookamat refused the file), attached as on „Kontoauszug“ (POST
// /api/bank-lines/{id}/attach, which checks the line, its booking and its Beleg). Without the
// statement's file „Kontoauszug“ lists only open lines, so a booked line is reached here.
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api-errors'
import { useT } from '@/lib/i18n/client'

// Answers whose own words are not the owner's to read (as „Kontoauszug“ words them)
const GENERIC_CODES = new Set(['invalid_request', 'unauthorized', 'mfa_required', 'sign_in_unchecked', 'settings_missing', 'database', 'not_found', 'server_error'])

export default function AttachBeleg({ lineId }: { lineId: string }) {
  const { t } = useT()
  const [state, setState] = useState<'idle' | 'busy' | 'attached'>('idle')
  const [error, setError] = useState<string | null>(null)

  async function attach() {
    setState('busy')
    setError(null)
    const res = await fetch(`/api/bank-lines/${lineId}/attach`, { method: 'POST' }).catch(() => null)
    if (res?.ok) {
      setState('attached')
      return
    }
    const body = res ? await res.json().catch(() => ({})) as { error?: unknown; code?: unknown } : null
    const own = body && typeof body.error === 'string' && body.error && !GENERIC_CODES.has(String(body.code ?? '')) ? body.error : null
    setError(!res ? t('messages.network') : own ?? apiErrorMessage(t, body))
    setState('idle')
  }

  if (state === 'attached') return <span className="block">{t('expenses.attached')}</span>
  return (
    <span className="block pt-1 space-y-1">
      <Button type="button" variant="outline" size="sm" disabled={state === 'busy'} onClick={() => void attach()}>{t('expenses.attach')}</Button>
      {error && <span role="alert" className="block text-red-800 dark:text-red-300">{error}</span>}
    </span>
  )
}
