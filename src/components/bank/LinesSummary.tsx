'use client'

// The Ausgaben list's summary (redesign 2/5): how many lines still need the owner, how many of the
// statement's debits are done, while anything works on a line a spinner and „Mado prüft gerade …“,
// and a thin bar — booked (green), otherwise done (grey), ready (blue), needs you (amber). Layout
// only: the numbers and texts are ExpenseLines' (lib/expenses/line-place.ts summaryOf).
import { Loader2 } from 'lucide-react'

const SEGMENTS = [
  ['booked', 'bg-green-500'],
  ['other', 'bg-neutral-300 dark:bg-neutral-600'],
  ['ready', 'bg-blue-500'],
  ['needs', 'bg-amber-500'],
] as const

export default function LinesSummary({ headline, sub, working, aria, bar }: {
  headline: string
  sub: string
  working: string | null
  aria: string
  bar: { booked: number; other: number; ready: number; needs: number }
}) {
  const total = bar.booked + bar.other + bar.ready + bar.needs
  return (
    <div className="px-4 sm:px-6 pb-1">
      <p className="text-base font-semibold">{headline}</p>
      <p className="text-[12.5px] text-neutral-500 dark:text-neutral-400">{sub}</p>
      {total > 0 && (
        <div role="img" aria-label={aria} className="mt-3 flex gap-0.5 h-1.5 rounded-full overflow-hidden">
          {SEGMENTS.filter(([k]) => bar[k] > 0).map(([k, cls]) => (
            <span key={k} className={`min-w-1 basis-0 ${cls}`} style={{ flexGrow: bar[k] }} />
          ))}
        </div>
      )}
      {working && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400">
          <Loader2 size={12} className="animate-spin" aria-hidden /> {working}
        </p>
      )}
    </div>
  )
}
