'use client'

// What stands in the form's place once „bar buchen“ was tapped: what Mado asks first, that nobody knows
// how it ended, or the booking. Where the receipt stands is said once, in the sheet's own line above it.
// The form stays behind it, untouched, and each of these has the next tap in it. What the taps do is the
// page's (useReceipts.tsx).
import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import { eur } from '@/lib/expenses/money'
import type { CashView } from './cash'

export interface ReceiptCashProps {
  view: CashView
  busy: boolean
  said: string | null             // how the last tap here ended
  onAnswer: (is?: string) => void // „Ja“ to what was asked; or the booking that is this one
  onCard: () => void              // „Ja, mit Karte“
  onBack: () => void
  onDiscard: () => void           // the same receipt twice
  onLook: () => void
  onAgain: () => void             // the list again, never the booking
  onAttach: () => void
  onForget: () => void
}

const QUIET = 'text-sm text-neutral-600 dark:text-neutral-400'
const BOX = 'space-y-3 rounded-lg border border-border p-3'
const WIDE = 'h-auto min-h-12 w-full whitespace-normal py-2 text-base'

export default function ReceiptCash({ view, busy, said, onAnswer, onCard, onBack, onDiscard, onLook, onAgain, onAttach, onForget }: ReceiptCashProps) {
  const { t, lang } = useT()
  const top = useRef<HTMLParagraphElement>(null)
  const [forgetting, setForgetting] = useState(false)
  // With VoiceOver the question is read out as it comes
  useEffect(() => { top.current?.focus() }, [view.is])
  const last = said && <p role="alert" className="break-words text-sm text-amber-700 dark:text-amber-400">{said}</p>
  // The dark button is the one that books nothing more, where there is one
  const yes = (text: string, go: () => void) => <Button type="button" className={WIDE} disabled={busy} onClick={go}>{busy && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />} {text}</Button>
  const no = (text: string, go: () => void) => <Button type="button" variant="outline" className={WIDE} disabled={busy} onClick={go}>{text}</Button>
  const day = (iso: string) => new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-AT', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))

  if (view.is === 'running') return <p className={QUIET} role="status">{t('receipts.cash.runningLong')}</p>

  if (view.is === 'ask') {
    const { ask, date } = view
    return (
      <div className={BOX}>
        <p ref={top} tabIndex={-1} className="break-words font-medium outline-none">
          {ask.kind === 'year' ? t('receipts.cash.ask.year', { date: day(date), year: ask.year }) : t(`receipts.cash.ask.${ask.kind}`)}
        </p>
        {ask.kind === 'card_debit' && ask.lines.map(l => <p key={l.id} className="break-words text-sm">{l.label}</p>)}
        {ask.kind === 'same_receipt' && <>
          <p className="break-words text-sm">{ask.label}</p>
          {/* Seen at once: the two are told apart by eye */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/receipts/photo?path=${encodeURIComponent(ask.path)}`} alt={t('receipts.form.photo')} className="max-h-64 w-full rounded-lg object-contain" />
        </>}
        {ask.kind === 'year' && yes(t('receipts.cash.yes.year', { year: ask.year }), () => onAnswer())}
        {ask.kind === 'notes' && <>{ask.texts.map(x => <p key={x} className="break-words text-sm">{x}</p>)}{yes(t('receipts.cash.yes.notes'), () => onAnswer())}</>}
        {(ask.kind === 'card_words' || ask.kind === 'card_debit') && <>{yes(t('receipts.cash.yes.card'), onCard)}{no(t('receipts.cash.no.card'), () => onAnswer())}</>}
        {ask.kind === 'same_receipt' && <>{yes(t('receipts.cash.yes.same'), onDiscard)}{no(t('receipts.cash.no.same'), () => onAnswer())}</>}
        {ask.kind === 'in_bookamat' && <>
          {ask.bookings.map(b => <Button key={b.id} type="button" variant="outline" className={`${WIDE} justify-start text-left`} disabled={busy} onClick={() => onAnswer(b.id)}>{b.label}</Button>)}
          {no(t('receipts.cash.no.booked'), () => onAnswer())}
        </>}
        <Button type="button" variant="ghost" className="h-11" disabled={busy} onClick={onBack}>{t('common.back')}</Button>
      </div>
    )
  }

  if (view.is === 'unclear' || view.is === 'no_answer') return (
    <div className="space-y-3">
      <p className={QUIET}>{t(view.is === 'unclear' ? 'receipts.cash.unclearText' : 'receipts.cash.noAnswer')}</p>
      {last}
      {view.is === 'unclear' ? yes(t('receipts.cash.look'), onLook) : yes(t('common.tryAgain'), onAgain)}
    </div>
  )

  const { booking, photo, notes } = view
  return (
    <div className="space-y-3">
      <p className="break-words font-medium">{booking.title}</p>
      <p className="text-sm">{day(booking.date)} · <span className="tabular-nums">{eur(booking.amount)}</span></p>
      {notes.map(n => <p key={n} className={`break-words ${QUIET}`}>{n}</p>)}
      {last}
      {!photo && yes(t('receipts.cash.attach'), onAttach)}
      {forgetting ? (
        <div className={BOX}>
          <p className="break-words text-sm">{t('receipts.cash.forgetText', { id: booking.id })}</p>
          {no(t('receipts.cash.forget'), onForget)}
        </div>
      ) : <Button type="button" variant="ghost" className="-ml-2.5 h-11" onClick={() => setForgetting(true)}>{t('expenses.forget')}</Button>}
    </div>
  )
}
