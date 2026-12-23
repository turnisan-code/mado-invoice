export default function ReceiptsLoading() {
  return (
    <div className="p-4 sm:p-8 max-w-2xl mx-auto space-y-6 animate-pulse">
      <div className="h-7 w-24 bg-neutral-200 dark:bg-neutral-800 rounded-md" />
      <div className="h-12 w-full sm:w-52 bg-neutral-100 dark:bg-neutral-800 rounded-lg" />
      <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700">
        {[...Array(3)].map((_, i) => (
          <div key={i} className="px-4 py-3 space-y-2 border-b border-neutral-100 dark:border-neutral-800 last:border-0">
            <div className="h-4 w-52 bg-neutral-100 dark:bg-neutral-800 rounded" />
            <div className="h-3.5 w-28 bg-neutral-100 dark:bg-neutral-800 rounded" />
          </div>
        ))}
      </div>
    </div>
  )
}
