'use client'

import { Camera, Images } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'

// Whether the header and the camera's buttons take one row or two depends on their words and the phone's
// width. So the same words stand here unseen: nothing moves under the finger when the page comes
const GREY = 'pointer-events-none bg-neutral-200 text-transparent dark:bg-neutral-800'

export default function DashboardLoading() {
  const { t } = useT()
  return (
    <div className="p-4 sm:p-8 max-w-5xl mx-auto space-y-6 animate-pulse">
      <div aria-hidden className="flex items-center justify-between gap-3 flex-wrap">
        <div className={`rounded-md text-2xl font-semibold ${GREY}`}>{t('dashboard.title')}</div>
        <div className="flex gap-2">
          <div className={buttonVariants({ variant: 'ghost', className: GREY })}>{t('dashboard.newQuote')}</div>
          <div className={buttonVariants({ variant: 'ghost', className: GREY })}>{t('dashboard.newInvoice')}</div>
        </div>
      </div>
      <div aria-hidden className="space-y-1 md:hidden">
        <div className="flex flex-wrap gap-2">
          <div className={buttonVariants({ variant: 'ghost', className: `h-12 flex-auto gap-2 px-4 text-base ${GREY}` })}><Camera /> {t('receipts.camera')}</div>
          <div className={buttonVariants({ variant: 'ghost', className: `h-12 flex-auto gap-2 px-4 text-base ${GREY}` })}><Images /> {t('receipts.library')}</div>
        </div>
        <div className="h-11" />
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[...Array(4)].map((_, i) => (
          <div key={i} className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 space-y-3">
            <div className="flex justify-between">
              <div className="h-4 w-20 bg-neutral-100 dark:bg-neutral-800 rounded" />
              <div className="h-7 w-7 bg-neutral-100 dark:bg-neutral-800 rounded-md" />
            </div>
            <div className="h-7 w-24 bg-neutral-100 dark:bg-neutral-800 rounded" />
          </div>
        ))}
      </div>
      {/* Revenue chart */}
      <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700">
        <div className="px-5 py-4 border-b border-neutral-100 dark:border-neutral-800 flex justify-between">
          <div className="h-4 w-40 bg-neutral-100 dark:bg-neutral-800 rounded" />
          <div className="h-4 w-20 bg-neutral-100 dark:bg-neutral-800 rounded" />
        </div>
        <div className="px-5 pt-4 pb-3 flex items-end gap-1 h-40">
          {[...Array(12)].map((_, i) => (
            <div key={i} className="flex-1 bg-neutral-100 dark:bg-neutral-800 rounded-sm" style={{ height: `${30 + ((i * 37) % 60)}%` }} />
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700">
          <div className="px-5 py-4 border-b border-neutral-100 dark:border-neutral-800">
            <div className="h-4 w-32 bg-neutral-100 dark:bg-neutral-800 rounded" />
          </div>
          <div className="divide-y divide-neutral-50 dark:divide-neutral-800">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="flex items-center px-5 py-3 gap-3">
                <div className="flex-1 space-y-1.5">
                  <div className="h-3.5 w-24 bg-neutral-100 dark:bg-neutral-800 rounded" />
                  <div className="h-3 w-16 bg-neutral-100 dark:bg-neutral-800 rounded" />
                </div>
                <div className="h-4 w-16 bg-neutral-100 dark:bg-neutral-800 rounded" />
                <div className="h-5 w-14 bg-neutral-100 dark:bg-neutral-800 rounded-full" />
              </div>
            ))}
          </div>
        </div>
        <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700">
          <div className="px-5 py-4 border-b border-neutral-100 dark:border-neutral-800">
            <div className="h-4 w-28 bg-neutral-100 dark:bg-neutral-800 rounded" />
          </div>
          <div className="divide-y divide-neutral-50 dark:divide-neutral-800">
            {[...Array(3)].map((_, i) => (
              <div key={i} className="flex items-center px-5 py-3 gap-3">
                <div className="flex-1 space-y-1.5">
                  <div className="h-3.5 w-20 bg-neutral-100 dark:bg-neutral-800 rounded" />
                  <div className="h-3 w-14 bg-neutral-100 dark:bg-neutral-800 rounded" />
                </div>
                <div className="h-5 w-12 bg-neutral-100 dark:bg-neutral-800 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
