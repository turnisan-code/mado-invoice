'use client'

// The Ergebnis card (redesign 4/5): what the last „N buchen“ did, under the summary until ✕ or the
// next booking. Its head by outcome — all booked ✓ green, some not ⚠ amber, none ⊗ red — then the
// lines not booked, by reason, each a button that opens its row, and „Die n wieder ankreuzen“ for
// those out of time; the bookings Bookamat may hold („Offen“); the duplicates with „Trotzdem
// buchen“; the lines left out; the corrections and Belege not attached, each text once with its
// lines; and, folded, the bookings with what the server wrote on each. Layout only: what it says is
// lib/expenses/line-place.ts' (resultHead, groupFailures, groupCorrections, bookedRange) and
// ExpenseLines' (`worded`: its resultError).
import { AlertTriangle, CheckCircle2, ChevronRight, Info, X, XCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import { n } from '@/lib/i18n'
import { formatDate, formatMoney } from '@/lib/utils/document'
import type { LineResult } from '@/lib/expenses/book'
import type { LineView } from '@/lib/expenses/statement'
import { bookedRange, foundText, groupCorrections, groupFailures, resultHead, say, unsettled, type ResultLabel } from '@/lib/expenses/line-place'

type ErrorResult = Extract<LineResult, { status: 'error' }>

const TONE = {
  ok: { box: 'border-green-300 bg-green-50/60 dark:border-green-800 dark:bg-green-950/20', icon: 'text-green-600 dark:text-green-400', Icon: CheckCircle2 },
  mixed: { box: 'border-amber-300 bg-amber-50/60 dark:border-amber-700/80 dark:bg-amber-950/20', icon: 'text-amber-600 dark:text-amber-400', Icon: AlertTriangle },
  none: { box: 'border-red-300 bg-red-50/60 dark:border-red-800 dark:bg-red-950/20', icon: 'text-red-600 dark:text-red-400', Icon: XCircle },
} as const
const PART_CLS = 'text-neutral-600 dark:text-neutral-300'

export default function BookResult({ id, items, labels, worded, now, kindOf, present, busy, lineBusy, onOpen, onRetick, onBookAnyway, onClose }: {
  // `book-result-{kind}`: what the page scrolls to after a booking; its head `{id}-head` takes the focus
  id: string
  items: LineResult[]
  // Each line booked as it was then: its date at the bank, its Buchungsdatum, amount and title (a booked line may
  // leave the list)
  labels: Record<string, ResultLabel>
  // A booking's error as the page words it (ExpenseLines resultError)
  worded: (r: ErrorResult) => string
  // Whether a line can be booked now and is ticked (null: no longer in the list)
  now: (id: string) => { bookable: boolean; checked: boolean } | null
  kindOf: (id: string) => { kind: LineView['kind']; year: number } | null
  // The line is still in the list (its row can be opened, „Trotzdem buchen“ given)
  present: (id: string) => boolean
  busy: boolean
  lineBusy: (id: string) => boolean
  onOpen: (id: string) => void
  onRetick: (ids: string[]) => void
  onBookAnyway: (lineId: string, bookingId: number) => void
  onClose: () => void
}) {
  const { t, lang } = useT()
  const head = resultHead(items)
  const tone = TONE[head.tone]
  const failures = groupFailures(items, worded, now, kindOf)
  // The lines in the list's order (by date, then id: line-place.ts placeOrder); the bookings by number
  const date = (lineId: string) => String(labels[lineId]?.date ?? '')
  const byDay = (a: string, b: string) => (date(a) < date(b) ? -1 : date(a) > date(b) ? 1 : a < b ? -1 : a > b ? 1 : 0)
  const inOrder = <R extends { id: string }>(rs: R[]) => [...rs].sort((a, b) => byDay(a.id, b.id))
  const open = inOrder(items.filter((r): r is ErrorResult => unsettled(r)))
  const dups = inOrder(items.flatMap(r => (r.status === 'duplicate' ? [r] : [])))
  const skipped = inOrder(items.flatMap(r => (r.status === 'skipped' ? [r] : [])))
  const booked = items.flatMap(r => (r.status === 'booked' ? [r] : [])).sort((a, b) => Number(a.bookingId) - Number(b.bookingId))
  const { corrections, receiptErrors } = groupCorrections(items)
  const range = bookedRange(items)

  // „02.12.“ as the rows write it („02.12.26“ when the lines span two years)
  const twoYears = new Set(Object.values(labels).flatMap(l => [l.date, l.booked].map(d => String(d).slice(0, 4)))).size > 1
  const day = (iso: string) => {
    const [y, m, d] = String(iso).slice(0, 10).split('-')
    return lang === 'de' ? `${d}.${m}.${twoYears ? y.slice(2) : ''}` : `${d}/${m}${twoYears ? `/${y.slice(2)}` : ''}`
  }
  const money = (amount: number) => formatMoney(amount, 'EUR', lang)
  const titleOf = (lineId: string) => labels[lineId]?.title ?? lineId

  // One line: its title, day (a phone leaves it to a screen reader) and amount; a button that
  // opens its row while the line is in the list
  const line = (lineId: string) => {
    const l = labels[lineId]
    const link = present(lineId)
    const body = (
      <>
        <span className={`min-w-0 flex-1 break-words max-sm:line-clamp-2 sm:truncate ${link ? 'underline underline-offset-2 decoration-neutral-400 dark:decoration-neutral-500 group-hover/line:decoration-current' : ''}`}>{l?.title ?? lineId}</span>
        {l && <span className="max-sm:sr-only shrink-0 tabular-nums text-neutral-500 dark:text-neutral-400"><span className="sr-only"> · </span>{day(l.date)}</span>}
        {l && <span className="shrink-0 tabular-nums font-medium"><span className="sr-only"> · </span>{money(l.amount)}</span>}
      </>
    )
    return link
      ? <button type="button" onClick={() => onOpen(lineId)} className="group/line flex w-full items-baseline gap-3 text-left rounded outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800">{body}</button>
      : <div className="flex w-full items-baseline gap-3">{body}</div>
  }

  return (
    <section id={id} aria-labelledby={`${id}-head`} className={`mx-4 sm:mx-6 scroll-mt-20 md:scroll-mt-4 rounded-lg border px-3 sm:px-4 py-3 space-y-3 text-sm ${tone.box}`}>
      <div className="flex items-start gap-2">
        <tone.Icon size={16} aria-hidden className={`mt-0.5 shrink-0 ${tone.icon}`} />
        <h3 id={`${id}-head`} tabIndex={-1} className="flex-1 font-semibold outline-none">{head.parts.map(x => say(t, x)).join(' · ')}</h3>
        <button type="button" onClick={onClose} aria-label={t('expenses.result.close')} title={t('expenses.result.close')}
          className={`-m-1 p-1 shrink-0 rounded hover:bg-black/5 dark:hover:bg-white/10 outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800 ${tone.icon}`}>
          <X size={16} aria-hidden />
        </button>
      </div>

      {/* (1) Not booked, by reason: they stand under „Braucht dich“ again */}
      {failures.length > 0 && (
        <div className="space-y-2">
          <p className={PART_CLS}>{t('expenses.result.back')}</p>
          {failures.map(g => (
            <div key={g.key} className="space-y-1">
              <p className="flex items-start gap-2 text-red-600 dark:text-red-400">
                <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1 whitespace-pre-line break-words">
                  {say(t, g.reason)}{' '}
                  <span className="inline-block rounded-full bg-neutral-200/80 dark:bg-neutral-800 px-1.5 text-xs tabular-nums text-neutral-600 dark:text-neutral-300">{g.ids.length}</span>
                </span>
              </p>
              <ul className="pl-6 space-y-0.5">
                {[...g.ids].sort(byDay).map(lineId => <li key={lineId}>{line(lineId)}</li>)}
              </ul>
              {g.retick.length > 0 && (
                <div className="pt-1">
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onRetick(g.retick)}>
                    {n(g.retick.length, t('expenses.result.retickOne', { count: g.retick.length }), t('expenses.result.retickOther', { count: g.retick.length }))}
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* (1b) Bookamat may have the booking, the line does not record it: looked up there */}
      {open.length > 0 && (
        <div className="space-y-1">
          <p className={PART_CLS}>{t('expenses.result.openTitle')}</p>
          <ul className="pl-6 space-y-1.5">
            {open.map(r => (
              <li key={r.id}>
                {line(r.id)}
                <p className="text-xs whitespace-pre-line break-words text-amber-700 dark:text-amber-400">{r.error}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* (2) Found in Bookamat, for certain or perhaps: not booked, „Trotzdem buchen“ as before */}
      {dups.length > 0 && (
        <div className="space-y-1">
          <p className={PART_CLS}>{t('expenses.result.dupTitle')}</p>
          <ul className="pl-6 space-y-1.5">
            {dups.map(r => (
              <li key={r.id}>
                {line(r.id)}
                <p className="break-words text-xs text-amber-700 dark:text-amber-400">
                  {say(t, foundText(r.existing.certain ? 'expenses.duplicateCertain' : 'expenses.duplicatePossible', r.existing, iso => formatDate(iso, lang)))}{' '}
                  {present(r.id) && (
                    <button type="button" className="underline underline-offset-2 disabled:opacity-50" disabled={busy || lineBusy(r.id)} onClick={() => onBookAnyway(r.id, r.existing.id)}>{t('expenses.bookAnyway')}</button>
                  )}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* (3) Left out */}
      {skipped.length > 0 && (
        <div className="space-y-1">
          <p className={PART_CLS}>{t('expenses.result.skippedTitle')}</p>
          <ul className="pl-6 space-y-1.5">
            {skipped.map(r => (
              <li key={r.id}>
                {line(r.id)}
                <p className="text-xs whitespace-pre-line break-words text-neutral-500 dark:text-neutral-400">{r.reason}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* (4) What the bookings corrected, and the Belege not attached: each text once, with its lines */}
      {(corrections.length > 0 || receiptErrors.length > 0) && (
        <div className="space-y-1.5">
          {[...corrections.map(g => ({ ...g, k: `c:${g.text}` })), ...receiptErrors.map(g => ({ ...g, k: `r:${g.text}` }))].map(g => (
            <p key={g.k} className="flex items-start gap-2 text-amber-700 dark:text-amber-400">
              <Info size={14} aria-hidden className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">
                {g.text}: <span className="text-neutral-700 dark:text-neutral-300">{[...g.ids].sort(byDay).map(titleOf).join(' · ')}</span>
              </span>
            </p>
          ))}
        </div>
      )}

      {/* (5) The bookings, folded: each with what the server wrote on it */}
      {range && (
        <details className="group/booked border-t border-neutral-200 dark:border-neutral-700/70 pt-2">
          <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer flex items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800">
            <ChevronRight size={14} aria-hidden className="shrink-0 text-neutral-400 transition-transform group-open/booked:rotate-90" />
            <CheckCircle2 size={14} aria-hidden className="shrink-0 text-green-600 dark:text-green-400" />
            <span className="font-medium">
              {range.consecutive
                ? t('expenses.result.bookedFold', { count: range.count, first: range.first, last: range.last })
                : t('expenses.result.bookedFoldSome', { count: range.count })}
            </span>
          </summary>
          <ul className="mt-2 pl-6 space-y-1.5 text-xs">
            {booked.map(r => {
              const l = labels[r.id]
              return (
                <li key={r.id}>
                  <p className="break-words">
                    {/* the amount in one piece („-€ 1.234,56“ never breaks after its minus) */}
                    {l ? <>{day(l.booked)} · {l.title} · <span className="whitespace-nowrap">{money(l.amount)}</span></> : r.title}{' — '}
                    <span className="text-green-700 dark:text-green-400">{t('expenses.resultBooked', { id: r.bookingId })}</span>
                  </p>
                  {[...r.corrections, ...(r.receiptError ? [r.receiptError] : [])].map((note, i) => (
                    <p key={i} className="break-words text-amber-700 dark:text-amber-400">{note}</p>
                  ))}
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </section>
  )
}
