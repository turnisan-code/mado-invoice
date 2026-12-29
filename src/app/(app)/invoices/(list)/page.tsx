import { Suspense } from 'react'
import { createClient } from '@/lib/supabase/server'
import InvoiceList, { type Invoice } from '@/components/lists/InvoiceList'
import { isBookamatConfigured } from '@/lib/public-settings'
import { listDocuments } from '@/lib/services/queries'
import { pageTitle } from '@/lib/page-title'

export const generateMetadata = pageTitle('invoices.title')

export default async function InvoicesPage() {
  const supabase = await createClient()

  const [docs, { data: schedules }, { data: settings }] = await Promise.all([
    listDocuments(supabase, 'invoice'),
    supabase.from('recurring_schedules').select('source_document_id').throwOnError(),
    supabase.from('settings').select('bookamat_username, bookamat_api_key, bookamat_bank_account_id, bookamat_cost_account_id').maybeSingle().throwOnError(),
  ])

  return (
    <div className="p-4 sm:p-8 max-w-5xl mx-auto">
      <Suspense>
        <InvoiceList
          invoices={docs as unknown as Invoice[]}
          recurringSourceIds={schedules.map(s => s.source_document_id)}
          bookamatConfigured={!!settings && isBookamatConfigured(settings)}
        />
      </Suspense>
    </div>
  )
}
