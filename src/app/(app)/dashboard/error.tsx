'use client'

import type { ErrorPageProps } from '@/components/layout/RetryButton'
import DashboardCamera from '@/components/receipts/DashboardCamera'
import { expenseOwnerOf } from '@/lib/expenses/owner'
import AppError from '../error'

// Mado starts here on the phone, also at the till while the database is down: a receipt can be photographed all the
// same, it waits on the phone. The owner's UID is not known until the page is there.
export default function DashboardError({ error, retry }: ErrorPageProps) {
  return (
    <>
      <AppError error={error} retry={retry} />
      <div className="px-4 pb-4 md:hidden"><DashboardCamera owner={expenseOwnerOf({})} /></div>
    </>
  )
}
