import { createClient } from '@/lib/supabase/server'
import BookingRulesEditor from '@/components/bank/BookingRulesEditor'
import { today } from '@/lib/utils/document'
import { vendorHintsOf } from '@/lib/expenses/vendor-hints'
import type { BookingRule } from '@/types'
import { pageTitle } from '@/lib/page-title'

export const generateMetadata = pageTitle('bookingRules.title')

// Einstellungen → „Buchungsregeln“ (PR 9a), with the vendor hints Claude reads (PR 9c)
export default async function BookingRulesPage() {
  const supabase = await createClient()
  const [{ data: rules }, { data: settings }] = await Promise.all([
    supabase.from('booking_rules').select('*').order('name').order('id').throwOnError(),
    supabase.from('settings').select('id, iban, own_ibans, expenses_from, vendor_hints').maybeSingle().throwOnError(),
  ])
  return (
    <div className="p-4 sm:p-8 max-w-5xl mx-auto">
      <BookingRulesEditor
        rules={rules as BookingRule[]}
        settingsId={settings?.id ?? ''}
        invoiceIban={settings?.iban ?? ''}
        ownIbans={(settings?.own_ibans as string[] | null) ?? []}
        expensesFrom={(settings?.expenses_from as string | null) ?? null}
        year={Number(today().slice(0, 4))}
        vendorHints={vendorHintsOf(settings?.vendor_hints)}
      />
    </div>
  )
}
