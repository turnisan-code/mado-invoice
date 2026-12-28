import ReceiptsPage from '@/components/receipts/ReceiptsPage'
import { expenseOwnerOf } from '@/lib/expenses/owner'
import { createClient } from '@/lib/supabase/server'

// „Belege“ (Job 2): the receipts photographed on the phone, prepared here and attached to their debit once
// the bank statement has it, or booked as paid in cash. The browser loads the photos (GET /api/receipts):
// the page is there at once, also when the list takes a moment.
export default async function ReceiptsRoute() {
  const supabase = await createClient()
  const { data: settings } = await supabase.from('settings').select('owner_name, uid_number, iban, own_ibans').maybeSingle().throwOnError()
  return <ReceiptsPage owner={expenseOwnerOf(settings ?? {})} />
}
