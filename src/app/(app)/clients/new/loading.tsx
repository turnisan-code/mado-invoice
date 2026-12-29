const field = (
  <div className="space-y-1.5">
    <div className="h-3.5 w-20 bg-neutral-200 dark:bg-neutral-800 rounded" />
    <div className="h-10 sm:h-8 rounded-lg border border-neutral-200 dark:border-neutral-700" />
  </div>
)
const pair = <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{field}{field}</div>

export default function NewClientLoading() {
  return (
    <div className="p-4 sm:p-8 max-w-2xl mx-auto animate-pulse">
      <div className="h-8 w-36 mb-6 bg-neutral-200 dark:bg-neutral-800 rounded-md" />
      <div className="space-y-4">{pair}{field}{field}{pair}{field}{pair}</div>
    </div>
  )
}
