'use client'

import { useState } from 'react'
import { formatMoney } from '@/lib/utils/document'
import { useT } from '@/lib/i18n/client'

export interface MonthData {
  label: string   // "Jan", "Feb" …
  yearMonth: string // "2025-01"
  revenue: number
  current: boolean
}

// A fifth of the chart's width, on a phone more
const BARS = 'h-[max(7rem,20cqw)]'

export default function RevenueChart({ months, currency = 'EUR', label }: { months: MonthData[]; currency?: string; label?: string }) {
  const { t, lang } = useT()
  const [hovered, setHovered] = useState<number | null>(null)
  // Focus from the keyboard: the active month gets a ring and its value is announced.
  const [keyboard, setKeyboard] = useState(false)
  const max = Math.max(...months.map(m => m.revenue), 1)
  const start = Math.max(0, months.findIndex(m => m.current))
  const share = (m: MonthData) => Math.max(0, (m.revenue / max) * 100)

  // One tab stop for the whole chart; the arrow keys, Home and End move between the months.
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const last = months.length - 1
    const from = hovered ?? start
    const next = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? Math.max(0, from - 1)
      : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? Math.min(last, from + 1)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? last
      : null
    if (next === null) return
    e.preventDefault()
    setKeyboard(true)
    setHovered(next)
  }

  const active = hovered != null ? months[hovered] : null
  const announced = keyboard ? active : null
  // Where its middle is, in % of the width; its amount is shifted by the same share, so it never leaves the chart
  const at = hovered != null ? ((hovered + 0.5) / months.length) * 100 : 0

  return (
    <div className="w-full" style={{ fontFamily: 'inherit' }}>
      {/* Screen readers get the numbers as a table; the bars only repeat them. */}
      <div className="sr-only">
        <table>
          {label && <caption>{label}</caption>}
          <thead>
            <tr><th scope="col">{t('views.chart.month')}</th><th scope="col">{t('views.chart.revenue')}</th></tr>
          </thead>
          <tbody>
            {months.map(m => (
              <tr key={m.yearMonth}><th scope="row">{m.label} {m.yearMonth.slice(0, 4)}</th><td>{formatMoney(m.revenue, currency)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      <div
        tabIndex={0}
        role="group"
        aria-label={t('views.chartKeyboard.label')}
        onFocus={e => {
          if (!e.currentTarget.matches(':focus-visible')) return
          setKeyboard(true)
          setHovered(h => h ?? start)
        }}
        onBlur={() => { setKeyboard(false); setHovered(null) }}
        onKeyDown={onKeyDown}
        className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-neutral-400 focus-visible:ring-offset-4 focus-visible:ring-offset-white dark:focus-visible:ring-offset-neutral-900"
      >
        {/* No drawing that is scaled: on a phone its words were 5 px high */}
        <div className="@container relative" aria-hidden="true" onMouseLeave={() => { if (!keyboard) setHovered(null) }}>
          <div className="flex gap-[3px] @lg:gap-1.5">
            {months.map((m, i) => (
              <div key={m.yearMonth} onMouseEnter={() => setHovered(i)} onClick={() => setHovered(i)}
                className={`flex-1 min-w-0 rounded ${keyboard && hovered === i ? 'ring-2 ring-neutral-900 dark:ring-neutral-100' : ''}`}>
                <div className={`${BARS} flex items-end`}>
                  <div style={{ height: `${share(m)}%` }}
                    className={`w-full rounded-[3px] transition-colors ${m.revenue > 0 ? 'min-h-[3px]' : ''} ${
                      m.current ? 'bg-neutral-800 dark:bg-neutral-100'
                      : hovered === i ? 'bg-neutral-400 dark:bg-neutral-500'
                      : 'bg-neutral-200 dark:bg-neutral-700'}`} />
                </div>
                <div className="pt-1 text-center text-[11px] leading-4 @lg:text-xs text-neutral-500 dark:text-neutral-400">{m.label}</div>
              </div>
            ))}
          </div>
          {/* The amount: by keyboard also for a month without revenue */}
          {active && (active.revenue !== 0 || keyboard) && (
            <div className={`absolute inset-x-0 top-0 ${BARS} pointer-events-none`}>
              <div style={{ left: `${at}%`, transform: `translateX(-${at}%)`, bottom: `min(calc(${share(active)}% + 6px), calc(100% - 2.5rem))` }}
                className="absolute rounded px-2 py-1 text-center text-xs whitespace-nowrap ring-2 ring-white dark:ring-neutral-900 bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900">
                <div className="font-semibold tabular-nums">{formatMoney(active.revenue, currency)}</div>
                <div className="text-[11px] text-neutral-300 dark:text-neutral-600">{active.label}</div>
              </div>
            </div>
          )}
        </div>
        <p className="sr-only" aria-live="polite">
          {announced ? t('views.chartKeyboard.value', { month: announced.label, year: announced.yearMonth.slice(0, 4), amount: formatMoney(announced.revenue, currency, lang) }) : ''}
        </p>
      </div>
    </div>
  )
}
