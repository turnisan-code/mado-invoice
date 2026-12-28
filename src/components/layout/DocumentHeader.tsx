import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'

// The row above a document: what it is, where it stands (state, PDF, share link) and what can be
// done with it. A group that does not fit beside the one before it moves to the next line as a
// whole, so the number is never cut and no button leaves the column, however wide the window is.
export default function DocumentHeader({ backTo, backLabel, title, info, actions }: {
  backTo: string
  backLabel: string
  title: React.ReactNode
  info: React.ReactNode
  actions: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pl-7">
      <div className="relative min-w-0">
        <Link href={backTo} aria-label={backLabel} className="absolute -left-10.5 top-1/2 -translate-y-1/2 h-11 w-11 inline-flex items-center justify-center rounded-md text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors">
          <ArrowLeft size={16} />
        </Link>
        {title}
      </div>
      <div className="flex flex-wrap items-center gap-2">{info}</div>
      <div className="flex flex-wrap items-center gap-2 ml-auto sm:ml-0">{actions}</div>
    </div>
  )
}
