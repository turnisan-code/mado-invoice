import ReceiptsPage from '@/components/receipts/ReceiptsPage'
import { expenseOwnerOf } from '@/lib/expenses/owner'
import { createClient } from '@/lib/supabase/server'
import { pageTitle } from '@/lib/page-title'

export const generateMetadata = pageTitle('nav.receipts')

// „Belege“ (Job 2): the receipts photographed on the phone, prepared here and attached to their debit once
// the bank statement has it, or booked as paid in cash. The browser loads the photos (GET /api/receipts):
// the page is there at once, also when the list takes a moment, and while the database is down: a receipt can
// be photographed at the till all the same, it waits on the phone. Only the owner's UID is not known then.
export default async function ReceiptsRoute() {
  const supabase = await createClient()
  const { data: settings, error } = await supabase.from('settings').select('owner_name, uid_number, iban, own_ibans').maybeSingle()
  if (error) console.error('[receipts] settings not loaded:', error.message)
  return <ReceiptsPage owner={expenseOwnerOf(settings ?? {})} />
}
