'use client'

// One line of the Ausgaben list as it stands collapsed (redesign 2/5): the tick (only on a line
// that can be booked), then one toggle for the whole row — its title with ✦ (Claude's suggestion)
// and 📎 (a Beleg), the chip, the date and the amount; under the title, in „Braucht dich“, the short
// hint (amber, a red part when something blocks), replaced while Gmail, Claude or a Beleg read works
// on the line; elsewhere, grey, its Buchungsdatum where that lies in another month. Layout only: what
// the row says is ExpenseLines' (lib/expenses/line-place.ts).
// A phone and an upright iPad (below 1024 px, where a chip beside the title leaves it no room) put the
// amount right with the date under it, and in „Braucht dich“ the chip at the start of the hint line;
// „Erledigt“ rows show an icon there instead of the chip.
import { Check, ChevronDown, ChevronRight, Loader2, Minus, Paperclip, Sparkles } from 'lucide-react'
import { useT } from '@/lib/i18n/client'
import { n } from '@/lib/i18n'
import type { Group } from '@/lib/expenses/line-place'

export type RowChip = { text: string; title?: string; cls: string }
export type RowHint = { text: string; tone: 'warn' | 'error' | 'info' }

const CHIP_CLS = 'inline-block max-w-48 truncate align-middle text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap'
const HINT_CLS: Record<RowHint['tone'], string> = {
  warn: 'text-amber-700 dark:text-amber-400',
  error: 'text-red-600 dark:text-red-400',
  info: 'text-neutral-500 dark:text-neutral-400',
}
const CHECKBOX_CLS = 'h-4 w-4 shrink-0 rounded border-neutral-300 dark:border-neutral-600 accent-blue-500 disabled:opacity-40'
const DONE_ICON_CLS = { booked: 'text-green-600 dark:text-green-400', found: 'text-neutral-500 dark:text-neutral-400', other: 'text-neutral-500 dark:text-neutral-400' }

export default function ExpenseRow({ id, zone, title, titleAttr, chip, doneIcon, hint, live, warn, ai, receipt, date, amount, box, tinted, expanded, onToggle, children }: {
  // The line's id: the wrapper is `line-{id}`, the toggle `line-{id}-toggle`
  id: string
  // The group the row is shown in
  zone: Group
  title: string
  titleAttr: string
  chip: RowChip
  // Below 1024 px, in „Erledigt“: ✓ green (booked) / ✓ grey (found in Bookamat) / – grey
  doneIcon: 'booked' | 'found' | 'other' | null
  hint: RowHint[]
  // Replaces the hint, with a spinner: Gmail searched, Claude asked, a Beleg read
  live: string | null
  // A „Bereit“ row's ⚠ notes: their count on the row, in full in its tooltip
  warn: string[]
  ai: boolean
  receipt: boolean
  date: string
  amount: string
  box: { checked: boolean; disabled: boolean; label: string; onChange: (on: boolean) => void } | null
  tinted: boolean
  expanded: boolean
  onToggle: () => void
  // The open row, under the row line
  children?: React.ReactNode
}) {
  const { t } = useT()
  const done = zone === 'done'
  const warnLabel = warn.length ? n(warn.length, t('expenses.chip.warnOne'), t('expenses.chip.warnOther', { count: warn.length })) : null
  const warnEl = warnLabel && (
    <span className="text-[11px] leading-5 font-medium whitespace-nowrap text-amber-700 dark:text-amber-400" title={warn.join('\n')}>{warnLabel}</span>
  )
  const DoneIcon = doneIcon === 'other' ? Minus : Check
  return (
    <div id={`line-${id}`} className={tinted ? 'bg-blue-50/60 dark:bg-blue-950/20' : ''}>
      <div className="flex items-start gap-2 sm:gap-3 px-4 sm:px-6 py-3">
        {/* The tick only where the line can be booked; a spacer keeps the rows aligned (none on a phone in „Erledigt“) */}
        <div className={`h-5 w-5 shrink-0 items-center justify-center ${done ? 'hidden sm:flex' : 'flex'}`}>
          {box && (
            <label className="-m-2.5 flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center">
              <input type="checkbox" className={CHECKBOX_CLS} checked={box.checked} disabled={box.disabled} aria-label={box.label}
                onChange={e => box.onChange(e.target.checked)} />
            </label>
          )}
        </div>
        <button type="button" id={`line-${id}-toggle`} aria-expanded={expanded} onClick={onToggle}
          className="flex-1 min-w-0 flex items-start gap-1 scroll-mt-20 md:scroll-mt-4 text-left rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-blue-300 dark:focus-visible:ring-blue-800">
          {expanded
            ? <ChevronDown size={14} aria-hidden className="shrink-0 mt-[3px] text-neutral-400" />
            : <ChevronRight size={14} aria-hidden className="shrink-0 mt-[3px] text-neutral-400" />}
          <span className="flex-1 min-w-0 grid grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,1fr)_auto_3.5rem_6.5rem] gap-x-3 items-start">
            <span className="min-w-0 flex flex-col">
              {/* Below 1024 px the title and its markers flow as text (up to 2 lines, ✦ right after the last
                  word); from there on the title is one truncated line with the markers beside it */}
              <span className="min-w-0 text-sm leading-5 break-words max-lg:line-clamp-2 lg:flex lg:items-start lg:gap-1.5">
                <span title={titleAttr} className={`lg:min-w-0 lg:truncate ${done ? 'text-neutral-600 dark:text-neutral-300' : 'font-medium'}`}>{title}</span>
                {ai && (
                  <span className="ml-1 lg:ml-0 inline-block align-[-1px] lg:shrink-0 lg:mt-1 text-violet-600 dark:text-violet-400">
                    <Sparkles size={11} aria-hidden /><span className="sr-only">{t('expenses.ai.title')}</span>
                  </span>
                )}
                {receipt && (
                  <span className="ml-1 lg:ml-0 inline-block align-[-1px] lg:shrink-0 lg:mt-1 text-neutral-400">
                    <Paperclip size={12} aria-hidden /><span className="sr-only">{t('expenses.receipt')}</span>
                  </span>
                )}
              </span>
              {/* The hint flows as text, so a long one wraps after the chip, not under it */}
              <span className="mt-0.5 block text-xs leading-5">
                {zone === 'needs' && <span className={`lg:hidden mr-1.5 ${CHIP_CLS} ${chip.cls}`} title={chip.title}>{chip.text}</span>}
                <span aria-live="polite" className="text-neutral-500 dark:text-neutral-400">
                  {live && <><Loader2 size={12} className="inline-block mr-1 align-[-2px] animate-spin" aria-hidden />{live}</>}
                </span>
                {!live && hint.map((h, i) => (
                  <span key={i} className={HINT_CLS[h.tone]}>{i > 0 && <><span aria-hidden className="text-neutral-400"> · </span><span className="sr-only">, </span></>}{h.text}</span>
                ))}
                {warnEl && <span className="lg:hidden ml-1.5">{warnEl}</span>}
              </span>
            </span>
            <span className="hidden lg:inline-flex items-center gap-2 justify-self-end">
              <span className={`${CHIP_CLS} ${chip.cls}`} title={chip.title}>{chip.text}</span>
              {warnEl}
            </span>
            <span className="hidden lg:block text-xs leading-5 tabular-nums text-neutral-500 dark:text-neutral-400">{date}</span>
            <span className="flex flex-col items-end">
              <span className={`text-sm leading-5 tabular-nums whitespace-nowrap text-right ${done ? 'text-neutral-500 dark:text-neutral-400' : 'font-semibold'}`}>{amount}</span>
              <span className="lg:hidden mt-0.5 inline-flex items-center gap-1 text-[11.5px] tabular-nums text-neutral-500 dark:text-neutral-400">
                {done && doneIcon && (
                  <span role="img" aria-label={chip.text} title={chip.text} className={DONE_ICON_CLS[doneIcon]}><DoneIcon size={12} aria-hidden /></span>
                )}
                {date}
              </span>
            </span>
          </span>
        </button>
      </div>
      {children}
    </div>
  )
}
