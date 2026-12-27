'use client'

// The card receipts on the phone's dashboard, loaded by DashboardCamera.tsx: a photo just taken opens as
// its form right here, what this phone still has goes up, and one line says how many receipts need the
// owner. Nothing is attached here: „Belege“ and „Kontoauszug“ do that. The match is asked for only to
// count as „Belege“ would.
import { useEffect, useRef } from 'react'
import { Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { n } from '@/lib/i18n'
import { useT } from '@/lib/i18n/client'
import type { ExpenseOwner } from '@/lib/expenses/owner'
import { ReceiptsLink } from './DashboardCamera'
import { counts, onPhone } from './dashboard-line'
import ReceiptSheet from './ReceiptSheet'
import { matchReceipts, photos, till, type Inbox } from './requests'
import { useReceipts } from './useReceipts'

const QUIET = 'text-sm text-neutral-600 dark:text-neutral-400'
const WARN = 'text-sm text-amber-700 dark:text-amber-400'
const ERROR = 'text-sm text-red-600 dark:text-red-400'
// Back on the page: the numbers are asked for again only after a minute
const FRESH_MS = 60_000

export interface DashboardReceiptsProps {
  owner: ExpenseOwner
  came: number                    // how many photos were taken: one more, and the box is emptied
  onSignedOut: (on: boolean) => void
}

export default function DashboardReceipts({ owner, came, onSignedOut }: DashboardReceiptsProps) {
  const { t } = useT()
  const saved = () => { toast.success(t('receipts.form.saved'), { id: 'receipts' }) }
  const { local, data, failed, signedOut, signIn, groups, gone, match, setMatch, matching, form, uploadError } = useReceipts({ owner, page: '/dashboard', readAll: false, every: FRESH_MS, came, onSaved: saved })

  useEffect(() => { onSignedOut(signedOut) }, [signedOut, onSignedOut])

  // Once per list, and again after a form was open or something went up: the numbers may differ then. A
  // photo taken since is one that waits
  const matched = useRef<Inbox | null>(null)
  useEffect(() => {
    if (!matching || !data || matched.current === data) return
    matched.current = data
    let live = true
    void matchReceipts().then(answer => { if (live) setMatch(answer) })
    return () => { live = false; if (matched.current === data) matched.current = null }
  }, [matching, data, setMatch])

  const here = onPhone(local, signedOut)
  // What waited here has arrived: said, unless its own form says so
  const waited = useRef<string[]>([])
  useEffect(() => {
    const before = waited.current
    // One being booked is none of them: its own toast says how that ended
    waited.current = here && !form ? here.paths.filter(p => !till.running(p)) : []
    // Not one the server refused, or that another tab discarded
    const there = (path: string) => { const l = photos.find(path); return !!l && l.upload === 'ok' && !l.sending }
    // Nor in place of an error still to be read: what was typed goes up again as „Verwerfen“ is refused, and
    // a green „Gespeichert“ would pass for its answer
    const refused = toast.getToasts().some(x => x.id === 'receipts' && 'type' in x && x.type === 'error')
    if (before.length && !here && !form && before.every(there) && !refused) toast.success(t(before.some(p => photos.find(p)?.saved?.cash) ? 'receipts.cash.saved' : 'receipts.form.saved'), { id: 'receipts' })
  }, [here, form, t])

  const c = counts(data, !!failed, match, groups, gone)
  const parts = c ? [
    c.check > 0 && <span key="check" className="font-medium text-amber-700 dark:text-amber-400">{t('receipts.countCheck', { count: c.check })}</span>,
    c.waiting > 0 && <span key="waiting">{n(c.waiting, t('receipts.countWaitingOne'), t('receipts.countWaitingOther', { count: c.waiting }))}</span>,
  ].filter(Boolean) : []
  const going = here?.say === 'uploading' || here?.say === 'storedUp'
  return (
    <>
      {signIn}
      <p aria-live="polite" className={here ? `flex items-center gap-2 px-1 pt-1 ${going ? QUIET : here.say === 'failed' || here.say === 'lostOne' ? ERROR : WARN}` : 'sr-only'}>
        {going && <Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
        {here && (here.say === 'failed' ? uploadError(photos.find(here.paths[0])) : here.say === 'uploading' ? t('receipts.state.uploading') : t(`receipts.${here.say}`))}
        {here && here.count > 1 && ` · ${here.count}`}
      </p>
      {here?.say === 'failed' && <Button type="button" variant="outline" className="h-11" onClick={() => here.paths.forEach(p => void photos.retry(p))}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>}
      <ReceiptsLink>{parts.length ? parts.flatMap((p, i) => (i ? [' · ', p] : [p])) : undefined}</ReceiptsLink>
      {form && <ReceiptSheet {...form} key={form.key} back={t('nav.dashboard')} />}
    </>
  )
}
