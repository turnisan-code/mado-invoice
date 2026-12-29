// One colour per status for every list, the dashboard, the portal and the recurring schedules
// (documents, clients, schedules). No hooks, so server and client components can both render it.
export const STATUS_BADGE: Record<string, string> = {
  draft: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-400',
  sent: 'text-blue-700 bg-blue-100 dark:bg-blue-950 dark:text-blue-300',
  paid: 'text-green-700 bg-green-100 dark:bg-green-950 dark:text-green-300',
  overdue: 'text-red-700 bg-red-100 dark:bg-red-950 dark:text-red-300',
  accepted: 'text-green-700 bg-green-100 dark:bg-green-950 dark:text-green-300',
  rejected: 'text-red-700 bg-red-100 dark:bg-red-950 dark:text-red-300',
  expired: 'text-red-700 bg-red-100 dark:bg-red-950 dark:text-red-300',
  cancelled: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-400',
  // Derived from payments (src/lib/status.ts displayStatus), never stored.
  partially_paid: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  written_off: 'text-orange-700 bg-orange-100 dark:bg-orange-950 dark:text-orange-300',
  settled: 'text-green-700 bg-green-100 dark:bg-green-950 dark:text-green-300',
  active: 'text-green-700 bg-green-100 dark:bg-green-950 dark:text-green-300',
  inactive: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-400',
  lead: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  // Recurring schedules.
  paused: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
  ended: 'text-neutral-600 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-400',
  template_cancelled: 'text-amber-700 bg-amber-100 dark:bg-amber-950 dark:text-amber-300',
}

// The same colours as plain text, where a status is a word rather than a badge (the status menu).
export const STATUS_TEXT: Record<string, string> = {
  paid: 'text-green-700 dark:text-green-400',
  overdue: 'text-red-600 dark:text-red-400',
  accepted: 'text-green-700 dark:text-green-400',
  rejected: 'text-red-600 dark:text-red-400',
  cancelled: 'text-neutral-500 dark:text-neutral-400',
}

export function StatusBadge({ status, label, className = '' }: { status: string; label: string; className?: string }) {
  return (
    <span className={`text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap ${STATUS_BADGE[status] ?? STATUS_BADGE.draft} ${className}`}>
      {label}
    </span>
  )
}
