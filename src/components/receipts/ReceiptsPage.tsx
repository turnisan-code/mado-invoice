'use client'

// „Belege“ (Job 2): receipts photographed on the phone. A photo is uploaded and read, and the owner says who
// was there. One paid by card: „Passt“, and once the statement has the debit the photo goes to it by itself;
// one paid in cash is booked from its form. The photos stand in three lists (lib/expenses/receipt-list.ts);
// one opens as its form (ReceiptSheet.tsx). The list, the session and the form are useReceipts.tsx, which the
// phone's dashboard shares.
//
// Nothing is matched or attached while a form is open. A card receipt is never booked here; one paid in
// cash is, and only by the owner's tap in its form.
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import Link from 'next/link'
import { ChevronRight, Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import type { ExpenseOwner } from '@/lib/expenses/owner'
import type { ListRow } from '@/lib/expenses/receipt-list'
import { isKept, stored } from './page-items'
import ReceiptCamera from './ReceiptCamera'
import ReceiptSheet from './ReceiptSheet'
import { attach, matchReceipts, photos, till } from './requests'
import { isFailed, isLost, type LocalPhoto } from './saves'
import { takenAt } from './taken-at'
import { useReceipts } from './useReceipts'
import { receiptLine } from './words'

const QUIET = 'text-sm text-neutral-600 dark:text-neutral-400'
const WARN = 'text-sm text-amber-700 dark:text-amber-400'
const CARD = 'divide-y divide-neutral-100 overflow-hidden rounded-xl border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-700 dark:bg-neutral-900'
const ROW = 'flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left'

// „Zeile wählen“: the owner's word, not the match's
const choose = (path: string, lineId: string) => attach(path, lineId, false)

export default function ReceiptsPage({ owner }: { owner: ExpenseOwner }) {
  const {
    t, lang, data, failed, signedOut, signIn, gone, groups, setMatch, matching, load, alive, openPath, open, heard, take, form, words, notRead, uploadError,
  } = useReceipts({ owner, page: '/receipts', readAll: true, attach: choose })
  // Pairs attached or tried on this visit: one that did not go is tried again on the next
  const tried = useRef(new Set<string>())
  const attaching = useRef<Promise<void>>(Promise.resolve())

  useEffect(() => {
    if (!matching || !data) return
    let live = true
    const go = async () => {
      if (!live) return
      const answer = await matchReceipts()
      if (!answer || !live) return
      setMatch(answer)
      const went: string[] = []
      for (const { path, lineId } of answer.pairs) {
        // An entry only this device has would stay behind
        if (!live || openPath.current || !data.reader) break
        if (tried.current.has(`${path} ${lineId}`) || photos.dropped(path) || photos.find(path)?.unsent) continue
        tried.current.add(`${path} ${lineId}`)
        const out = await attach(path, lineId, true)
        if (!isFailed(out) && out.status === 'attached') went.push(out.label)
      }
      if (!went.length || !alive.current) return
      toast.success(went.length === 1 ? t('receipts.state.attached', { line: went[0] }) : t('expenses.phone.attached', { count: went.length }))
      await load()
    }
    attaching.current = attaching.current.then(go)
    return () => { live = false }
  }, [matching, data, load, t, setMatch, alive, openPath])

  // „Erneut versuchen“ after a list that did not come: it turns until the next answer, whose end is drawn at once
  // like every other here (useReceipts.tsx)
  const [asking, setAsking] = useState(false)
  const again = () => {
    if (asking) return
    setAsking(true)
    void load().finally(() => flushSync(() => setAsking(false)))
  }

  const taken = (at: string | null) => [t('receipts.form.photo'), at && takenAt(at, lang)].filter(Boolean).join(' · ')

  function row(r: ListRow) {
    const l = photos.find(r.path)
    const name = receiptLine(r.item, l?.unsent?.entry ?? null, lang) || taken(r.takenAt)
    const here = l && r.hint !== 'load_failed' && r.hint !== 'changed' && (r.local === 'stored' || r.local === 'uploading') ? stored(l) : null
    // What only this phone has comes before what the match says
    const hint = here ? null : r.hint
    const error = r.item || here ? null : uploadError(l)
    const cash = r.state === 'uploading' || r.state === 'reading' ? null : till.running(r.path) ? 'running' : r.cash === 'open' && till.lost(r.path) ? 'unclear' : r.cash
    const note = error ?? (hint === 'load_failed' ? t('receipts.loadFailed') : hint ? t(`receipts.hint.${hint}`) : cash ? [t(`receipts.cash.state.${cash}`), here && t(`receipts.${here}`)].filter(Boolean).join(' · ') : here ? t(`receipts.${here}`) : (r.state === 'unread' ? notRead(r.path) : null) ?? t(`receipts.state.${r.state}`, { line: r.item?.line?.label ?? '' }))
    const spins = cash === 'running' || (r.local !== 'stored' && (r.state === 'uploading' || r.state === 'reading'))
    const tone = error ? 'text-sm text-red-600 dark:text-red-400' : hint || (cash ? cash !== 'booked' && cash !== 'running' : r.state === 'unread' && !here) ? WARN : cash === 'running' ? QUIET : cash || r.state === 'ready' ? 'text-sm text-green-700 dark:text-green-400' : QUIET
    const text = (
      <span className="min-w-0 flex-1">
        <span className="block break-words font-medium">{name}</span>
        <span className={`flex items-center gap-1.5 ${tone}`}>
          {spins && !error && <Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
          <span className="min-w-0 break-words">{note}</span>
        </span>
      </span>
    )
    const more = <ChevronRight size={18} aria-hidden className="shrink-0 text-neutral-400 dark:text-neutral-500" />
    // What is kept beside it can't be read right now: opened, an entry could be overwritten unseen
    if (r.item?.load_failed) return <li key={r.path} className={ROW}>{text}</li>
    // The statement page finishes it, and there it is edited
    if (r.item?.line) return <li key={r.path}><Link href="/bank" className={`${ROW} hover:bg-muted`}>{text}{more}</Link></li>
    return (
      <li key={r.path} className="sm:flex sm:items-center">
        <button type="button" className={`${ROW} min-w-0 sm:flex-1 hover:bg-muted focus-visible:bg-muted focus-visible:outline-none`} onClick={() => open(r.path, r.item)}>{text}{(!error || isLost(l)) && more}</button>
        {error && !signedOut && !isLost(l) && <Button type="button" variant="outline" className="mb-3 ml-4 h-11 sm:mr-3 sm:mb-0 sm:ml-0" onClick={() => void photos.retry(r.path)}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>}
      </li>
    )
  }

  // No longer in the inbox, with an entry only this device has: sent again it finds the photo's line. Booked
  // by now, it can only be let go
  const goneRow = (l: LocalPhoto) => (
    <li key={l.path} className="space-y-2 px-4 py-3">
      <p className="break-words font-medium">{receiptLine(null, l.unsent!.entry, lang) || l.unsent!.entry.with || taken(l.takenAt)}</p>
      <p className={WARN}>{l.failed === 'busy' || l.failed === 'skipped' || l.failed === 'booked' ? t(`receipts.notSaved.${l.failed}`) : `${t('receipts.gone')} · ${t('receipts.hint.changed')}`}</p>
      <div className="flex flex-wrap gap-2">
        {l.failed && l.failed !== 'booked' && !isKept(l) && <Button type="button" variant="outline" className="h-11" disabled={l.saving} onClick={() => void photos.retry(l.path).then(out => out && heard(out))}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>}
        <Button type="button" variant="ghost" className="h-11" disabled={l.saving} onClick={() => photos.keep(l.path, null)}>{t('expenses.drop.discard')}</Button>
      </div>
    </li>
  )

  const section = (title: string, content: React.ReactNode[]) => content.length > 0 && (
    <section className="space-y-2">
      <h2 className="text-sm font-medium text-neutral-700 dark:text-neutral-300">{title}</h2>
      <ul className={CARD}>{content}</ul>
    </section>
  )

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 sm:p-8">
      <h1 className="text-xl font-semibold sm:text-2xl">{t('nav.receipts')}</h1>
      <div className="space-y-2">
        {signIn}
        <ReceiptCamera onTake={take} hidden={signedOut} />
        {photos.storage() === 'none' && <p className={QUIET}>{t('receipts.keep')}</p>}
      </div>

      {data && !data.switch_from && (
        <p className={WARN}>{t('expenses.drop.noSwitch')} <Link href="/settings/rules" className="underline underline-offset-2">{t('statement.rulesLink')}</Link></p>
      )}
      {failed && failed !== 'auth' && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="min-w-0 break-words text-sm text-red-600 dark:text-red-400">{words(failed)}</p>
          <Button type="button" variant="outline" className="h-11" aria-busy={asking} onClick={again}>
            {asking ? <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" /> : <RotateCcw aria-hidden />} {t('common.tryAgain')}
          </Button>
        </div>
      )}
      {!data && !failed && <p className={`flex items-center gap-2 ${QUIET}`}><Loader2 size={14} aria-hidden className="animate-spin motion-reduce:animate-none" /> {t('common.loading')}</p>}
      {data && !groups.check.length && !groups.waiting.length && !groups.booked.length && !gone.length && <p className={QUIET}>{t('receipts.empty')}</p>}

      {section(t('receipts.check'), [...gone.map(goneRow), ...groups.check.map(row)])}
      {section(t('receipts.waiting'), groups.waiting.map(row))}
      {section(t('receipts.cash.list'), groups.booked.map(row))}

      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('receipts.privacy')} {t('receipts.privacyPhone')}</p>

      {form && <ReceiptSheet {...form} key={form.key} />}
    </div>
  )
}
