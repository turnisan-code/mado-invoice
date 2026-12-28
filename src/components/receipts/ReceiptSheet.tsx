'use client'

// One receipt under „Belege“ (Job 2), over the whole screen of a phone: its form, or what became of „Bar“
// (ReceiptCash.tsx), what the match says of it („Zeile wählen“), the photo, and two questions of its own —
// „Verwerfen“, and which of two entries counts when another device changed it. A Dialog of its own and no
// route: without network another route would be an error page. What happens is the page's (useReceipts.tsx).
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { ChevronLeft, ImageIcon, Loader2, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/ConfirmDialog'
import { useT } from '@/lib/i18n/client'
import { CANT_TAKE, type MatchAnswer } from '@/lib/expenses/photo-match'
import type { InboxPhoto } from '@/lib/expenses/receipt-data'
import { eur } from '@/lib/expenses/money'
import { chargedIn, payBy, type FormState } from '@/lib/expenses/receipt-form'
import { placeOf, type RowHint } from '@/lib/expenses/receipt-list'
import type { CashView } from './cash'
import { stored } from './page-items'
import ReceiptCash, { type ReceiptCashProps } from './ReceiptCash'
import ReceiptForm from './ReceiptForm'
import { loadAccounts } from './requests'
import type { LocalPhoto } from './saves'

export interface ReceiptSheetProps {
  path: string
  back?: string                   // the page it lies over, where that is not „Belege“
  form: FormState
  onForm: (s: FormState) => void
  item: InboxPhoto | null
  local: LocalPhoto | null
  reading: boolean
  busy: boolean
  hint: RowHint
  // „Zeile wählen“, on „Belege“ only
  lineIds?: readonly string[]
  near?: readonly string[]        // to choose beside a line that can't take it
  lines?: MatchAnswer['lines']
  // A change to a confirmed entry that only „Passt“ sends: a line chosen now would leave without it
  changed: boolean
  failed: string | null           // why the photo is not there
  notRead: string | null          // why it has no reading: no network, signed out, the server
  signIn: React.ReactNode         // „Neu anmelden“, while signed out
  conflict: { mine: string; theirs: string } | null
  onConflict: (mine: boolean) => void
  onSubmit: () => void
  onClose: () => void
  onDiscard: () => void
  onUndo?: () => void
  onReadAgain?: () => void
  onRetry?: () => void
  onPick?: (lineId: string) => void
  // Paid in cash: what stands in the form's place, how the last tap ended, and the taps in it
  cash: CashView | null
  said: string | null
  onCash: Pick<ReceiptCashProps, 'onAnswer' | 'onCard' | 'onBack' | 'onLook' | 'onAgain' | 'onAttach' | 'onForget'>
}

// Its debit is there, or perhaps another shop's, but takes no photo as it is: named, with the way there
const FULL: readonly RowHint[] = [...CANT_TAKE, 'maybe_booked']
const NONE: readonly string[] = []
const NO_LINES: MatchAnswer['lines'] = {}
const WARN = 'text-sm text-amber-700 dark:text-amber-400'

// What the phone's keyboard covers: the sheet gets as much more to scroll, so „Passt“ is never under it
const onViewport = (listener: () => void) => {
  window.visualViewport?.addEventListener('resize', listener)
  return () => window.visualViewport?.removeEventListener('resize', listener)
}
const covered = () => {
  const v = window.visualViewport
  const height = v ? Math.round(window.innerHeight - v.height * v.scale) : 0
  return height > 80 ? height : 0
}

export default function ReceiptSheet({
  path, back: page, form, onForm, item, local, reading, busy, hint: told, lineIds = NONE, near = NONE, lines = NO_LINES, changed, failed, notRead, signIn, conflict, onConflict, onSubmit, onClose, onDiscard, onUndo, onReadAgain, onRetry, onPick, cash: view, said, onCash,
}: ReceiptSheetProps) {
  const { t } = useT()
  const heading = useRef<HTMLHeadingElement>(null)
  const keep = useRef<HTMLButtonElement>(null)
  const [asking, setAsking] = useState(false)
  const [picking, setPicking] = useState(false)
  const [photo, setPhoto] = useState<string | null>(null)
  const keyboard = useSyncExternalStore(onViewport, covered, () => 0)

  useEffect(() => () => { if (photo?.startsWith('blob:')) URL.revokeObjectURL(photo) }, [photo])
  useEffect(() => { if (asking) keep.current?.focus() }, [asking])
  // With VoiceOver: what Mado asks is read out as it comes (ReceiptCash.tsx); how it ended otherwise, here
  const ended = view && view.is !== 'running' && view.is !== 'ask' ? view.is : null
  useEffect(() => { if (ended) heading.current?.focus() }, [ended])

  const saved = local ? local.upload === 'ok' : !!item
  const there = saved && !local?.gone
  const here = local && stored(local)
  const blob = local?.blob ?? null
  // The form asks it beside the switch
  const hint = told === 'cash' && item?.paid === 'cash' ? null : told
  const known = (ids: readonly string[]) => ids.filter(id => lines[id])
  const full = FULL.includes(hint) ? known(lineIds) : null
  const choices = known(full ? near : lineIds)
  const back = () => (asking ? setAsking(false) : onClose())
  const cash = !!form.values.cash
  const euros = chargedIn(form)
  // Not known is never „noch nicht gebucht“; and no „Gespeichert ✓“ above an entry saved nowhere yet
  const at = !view ? (cash && there && local && !local.safe ? 'open' : null) : view.is === 'running' ? 'running' : view.is === 'no_answer' ? 'unclear' : item?.cash ? placeOf(item.cash) : 'open'

  return (
    <Dialog
      open
      onClose={back}
      keepsTyped
      title={t('nav.receipts')}
      hideTitle
      initialFocus={heading}
      panelClassName="overscroll-contain pt-4 max-sm:absolute max-sm:inset-0 max-sm:max-w-none max-sm:max-h-none max-sm:rounded-none max-sm:border-0 max-sm:pl-[max(1rem,env(safe-area-inset-left))] max-sm:pr-[max(1rem,env(safe-area-inset-right))] max-sm:pt-[calc(env(safe-area-inset-top)_+_0.5rem)] max-sm:pb-[calc(env(safe-area-inset-bottom)_+_1rem)] sm:max-w-md"
    >
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" className="-ml-2.5 h-11" onClick={onClose}><ChevronLeft aria-hidden /> {page ?? t('nav.receipts')}</Button>
        {(blob || there) && (
          <Button type="button" variant="outline" className="h-11" aria-pressed={!!photo} onClick={() => setPhoto(p => (p ? null : blob ? URL.createObjectURL(blob) : `/api/receipts/photo?path=${encodeURIComponent(path)}`))}>
            <ImageIcon aria-hidden /> {t('receipts.form.photo')}
          </Button>
        )}
      </div>

      <h3 ref={heading} tabIndex={-1} className={`flex items-center gap-2 text-sm outline-none ${at === 'running' ? 'text-neutral-600 dark:text-neutral-400' : at && at !== 'booked' ? 'font-medium text-amber-700 dark:text-amber-400' : there && !here ? 'font-medium text-green-700 dark:text-green-400' : 'text-neutral-600 dark:text-neutral-400'}`}>
        {local?.upload === 'running' && <Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
        {view?.is === 'running' && <Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
        {item?.line ? t('receipts.state.attached', { line: item.line.label }) : local?.gone ? t('receipts.gone') : at ? t(`receipts.cash.state.${at}`) : cash && there && !here ? t('receipts.cash.saved') : here ? t(`receipts.${here}`) : saved ? t('receipts.form.saved') : t('receipts.keep')}
      </h3>
      {failed && (
        <div className="space-y-2">
          <p role="alert" className="break-words text-sm text-red-600 dark:text-red-400">{failed}</p>
          {signIn ?? (onRetry && <Button type="button" variant="outline" className="h-11" onClick={onRetry}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>)}
        </div>
      )}
      {!failed && signIn}

      {/* The bucket's own link, or the photo still on this device: nothing for the image optimizer */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {photo && <img src={photo} alt={t('receipts.form.photo')} className="mx-auto max-h-[70dvh] w-full rounded-lg object-contain" />}

      {hint && hint !== 'load_failed' && !conflict && !asking && !view && (
        <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/30">
          <p className={WARN}>{t(`receipts.hint.${hint}`)}</p>
          {full?.map(id => <p key={id} className="break-words text-sm">{lines[id].label}</p>)}
          {full && <Link href="/bank" className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4">{t('expenses.receiptView')}</Link>}
          {choices.length > 0 && picker()}
        </div>
      )}
      {!hint && choices.length > 0 && !conflict && !asking && !view && picker()}

      {asking && (
        <div role="alertdialog" aria-label={t('receipts.discardAsk')} className="space-y-4 py-6">
          <p className="font-medium">{t('receipts.discardAsk')}</p>
          <div className="flex gap-2">
            <Button ref={keep} type="button" variant="outline" className="h-12 flex-1" onClick={() => setAsking(false)}>{t('common.cancel')}</Button>
            <Button type="button" className="h-12 flex-1 bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/40" onClick={onDiscard}>{t('expenses.drop.discard')}</Button>
          </div>
        </div>
      )}
      {conflict && !asking && (
        <div role="group" aria-label={t('receipts.conflict.title')} className="space-y-3">
          <p className="font-medium">{t('receipts.conflict.title')}</p>
          {([[true, conflict.mine], [false, conflict.theirs]] as const).map(([mine, text]) => (
            <div key={String(mine)} className="space-y-2 rounded-lg border border-border p-3">
              <p className="break-words text-sm">{text}</p>
              <Button type="button" variant="outline" className="h-11 w-full" disabled={busy} onClick={() => onConflict(mine)}>
                {busy && mine && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />} {t(mine ? 'receipts.conflict.mine' : 'receipts.conflict.theirs')}
              </Button>
            </div>
          ))}
        </div>
      )}
      {view && !conflict && <div hidden={asking}><ReceiptCash view={view} busy={busy} said={said} {...onCash} onDiscard={() => setAsking(true)} /></div>}
      {/* Hidden, not gone: what is open in it stays open */}
      <div hidden={asking || !!conflict || !!view}>
        <ReceiptForm
          kind={cash ? 'cash' : 'card'} onKind={on => onForm(payBy(form, on))}
          submitLabel={!cash ? t('receipts.form.ok') : euros == null ? t('receipts.cash.bookBare') : t('receipts.cash.book', { amount: eur(euros) })}
          why={cash && reading ? t(here === 'stored' ? 'receipts.cash.waitNet' : 'receipts.cash.wait') : undefined}
          said={said} state={form} onChange={onForm} item={item} reading={reading} busy={busy}
          uploaded={saved} notRead={notRead ?? undefined}
          loadAccounts={loadAccounts} onSubmit={onSubmit} onLater={onClose} onDiscard={() => setAsking(true)} onUndo={onUndo} onReadAgain={onReadAgain}
        />
      </div>
      {keyboard > 0 && <div aria-hidden style={{ height: keyboard }} />}
    </Dialog>
  )

  function picker() {
    return (
      <div className="space-y-2">
        <Button type="button" variant="outline" className="h-11 w-full bg-background" aria-expanded={picking} disabled={busy || changed} onClick={() => setPicking(o => !o)}>{t('receipts.pick')}</Button>
        {changed && hint !== 'changed' && <p className={WARN}>{t('receipts.hint.changed')}</p>}
        {picking && (
          <ul className="space-y-2">
            {choices.map(id => (
              <li key={id}>
                <Button type="button" variant="outline" className="h-auto min-h-11 w-full justify-start whitespace-normal bg-background py-1.5 text-left" disabled={busy || changed} onClick={() => onPick?.(id)}>{lines[id].label}</Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }
}
