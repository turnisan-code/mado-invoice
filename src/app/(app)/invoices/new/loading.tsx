// Also for a new quote and a new credit note: the three forms begin alike.
export default function NewDocumentLoading() {
  return (
    <div className="p-4 sm:p-8 max-w-4xl mx-auto space-y-6 animate-pulse">
      <div className="h-8 w-44 bg-neutral-200 dark:bg-neutral-800 rounded-md" />
      <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 sm:p-6 space-y-6">
        <div className="h-4 w-28 bg-neutral-100 dark:bg-neutral-800 rounded" />
        <div className="h-10 sm:h-8 bg-neutral-100 dark:bg-neutral-800 rounded-lg" />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 sm:gap-3">
          {[...Array(3)].map((_, i) => <div key={i} className="h-10 sm:h-8 bg-neutral-100 dark:bg-neutral-800 rounded-lg" />)}
        </div>
        <div className="space-y-2 pt-6 border-t border-neutral-100 dark:border-neutral-800">
          {[...Array(4)].map((_, i) => <div key={i} className="h-9 bg-neutral-100 dark:bg-neutral-800 rounded-md" />)}
        </div>
      </div>
    </div>
  )
}
