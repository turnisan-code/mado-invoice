'use client'

// The receipts on the phone's dashboard, the part that is there at once: the two buttons and the
// link to „Belege“. The rest (DashboardReceipts.tsx: form, upload, numbers) is loaded once the page
// stands, and only where these are shown: a desktop never asks for it.
//
// A photo can be taken before that code came, or without network never comes: it waits in `box`, and
// what keeps it from being handled is said.
import { useCallback, useEffect, useState, type ComponentType } from 'react'
import Link from 'next/link'
import { catchError, type ErrorInfo } from 'next/error'
import { ChevronRight, Loader2, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import type { ExpenseOwner } from '@/lib/expenses/owner'
import { box, type TakenFrom } from './camera-mark'
import type { DashboardReceiptsProps } from './DashboardReceipts'
import ReceiptCamera from './ReceiptCamera'

// An error in the receipts must not take the dashboard down. `reset`, not `retry`: that would fetch the
// page, and this part needs no server to be drawn again
const Guarded = catchError(function Broken({ broken }: { broken: (again: () => void) => React.ReactNode }, { reset }: ErrorInfo) { return broken(reset) })

export default function DashboardCamera({ owner }: { owner: ExpenseOwner }) {
  const { t } = useT()
  const [Part, setPart] = useState<ComponentType<DashboardReceiptsProps> | null>(null)
  const [failed, setFailed] = useState(false)
  const [signedOut, setSignedOut] = useState(false)
  // How many were taken; also those still in the box from an earlier visit
  const [came, setCame] = useState(() => box.length)

  // Not next/dynamic: code that does not come would throw, and take the dashboard and the photo with it
  const load = useCallback(() => {
    setFailed(false)
    import('./DashboardReceipts').then(m => setPart(() => m.default), () => setFailed(true))
  }, [])
  useEffect(() => {
    // The complement of `md:hidden` below. Turned to landscape later, it stays: a form may be open
    const wide = window.matchMedia('(min-width: 48rem)')
    const go = () => { if (!wide.matches) { load(); stop() } }
    const stop = () => { wide.removeEventListener('change', go) }
    wide.addEventListener('change', go)
    go()
    return stop
  }, [load])
  useEffect(() => {
    if (!failed) return
    window.addEventListener('online', load)
    return () => window.removeEventListener('online', load)
  }, [failed, load])

  const onTake = (files: File[], from: TakenFrom) => new Promise<void>(done => {
    box.push({ files, from, done })
    setCame(n => n + 1)
    if (failed) load()
  })
  // Said only once a photo was taken: before, the link is all there is to miss
  const again = (why: 'messages.network' | 'messages.generic', go: () => void) => came > 0 && (
    <div className="space-y-2 pt-1">
      <p role="alert" className="px-1 text-sm text-red-600 dark:text-red-400">{t(why)} {t('receipts.keep')}</p>
      <Button type="button" variant="outline" className="h-11" onClick={go}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>
    </div>
  )
  return (
    <div className="space-y-1 md:hidden">
      <ReceiptCamera onTake={onTake} hidden={signedOut} />
      {failed && again('messages.network', load)}
      {came > 0 && !Part && !failed && <p role="status" className="flex items-center gap-2 px-1 pt-1 text-sm text-neutral-600 dark:text-neutral-400"><Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" /> {t('receipts.keep')}</p>}
      {Part ? (
        <Guarded broken={reset => <>{again('messages.generic', reset)}<ReceiptsLink /></>}>
          <Part owner={owner} came={came} onSignedOut={setSignedOut} />
        </Guarded>
      ) : <ReceiptsLink />}
    </div>
  )
}

/** One line of the same height whatever it says, so nothing under it moves when the numbers come. */
export function ReceiptsLink({ children }: { children?: React.ReactNode }) {
  const { t } = useT()
  return (
    <Link href="/receipts" className="flex min-h-11 items-center justify-between gap-2 rounded-lg px-1 text-sm text-neutral-600 dark:text-neutral-400 hover:text-foreground dark:hover:text-foreground">
      <span className="min-w-0">{children ? <><span className="sr-only">{t('nav.receipts')}: </span>{children}</> : t('nav.receipts')}</span>
      <ChevronRight size={18} aria-hidden className="shrink-0 text-neutral-400 dark:text-neutral-500" />
    </Link>
  )
}
