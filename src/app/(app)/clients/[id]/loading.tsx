const card = 'bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700'

export default function ClientLoading() {
  return (
    <div className="p-4 sm:p-8 max-w-5xl mx-auto space-y-6 animate-pulse">
      <div className="flex items-center gap-4 pl-8">
        <div className="h-12 w-12 bg-neutral-200 dark:bg-neutral-800 rounded-xl" />
        <div className="h-6 w-40 bg-neutral-200 dark:bg-neutral-800 rounded-md" />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        {[...Array(3)].map((_, i) => (
          <div key={i} className={`${card} p-4 space-y-2`}>
            <div className="h-3 w-20 bg-neutral-100 dark:bg-neutral-800 rounded" />
            <div className="h-7 w-24 bg-neutral-100 dark:bg-neutral-800 rounded" />
          </div>
        ))}
      </div>
      <div className={`${card} h-28`} />
      <div className="grid grid-cols-1 lg:grid-cols-[320px_1fr] xl:grid-cols-[26rem_1fr] gap-6">
        <div className={`${card} h-72`} />
        <div className={card}>
          <div className="h-16 border-b border-neutral-100 dark:border-neutral-800" />
          {[...Array(5)].map((_, i) => (
            <div key={i} className="flex justify-between px-5 py-4">
              <div className="h-5 w-28 bg-neutral-100 dark:bg-neutral-800 rounded" />
              <div className="h-5 w-24 bg-neutral-100 dark:bg-neutral-800 rounded" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
