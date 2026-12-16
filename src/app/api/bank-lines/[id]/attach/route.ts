import { NextRequest, NextResponse } from 'next/server'
import { apiError, isUuid, requireUser, settingsUnavailable } from '@/lib/auth'
import { BOOKAMAT_SETTINGS_COLUMNS, type BookamatSettings } from '@/lib/bookamat'
import { expenseError } from '@/lib/expenses/api'
import { attachLineReceipt } from '@/lib/expenses/book'
import { bucketReceipt } from '@/lib/expenses/receipt-load'

export const maxDuration = 60

// „Beleg anhängen“: the Beleg of a booked line that was not attached when it was booked
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // D24 review: the load (a retry too) and the attachment's post within 50 s of the 60 — never cut
  // off while Bookamat may be storing it
  const deadline = Date.now() + 50_000
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { id } = await params
  if (!isUuid(id)) return apiError(404, 'not_found', 'Statement line not found')
  const { data: settings, error } = await supabase.from('settings').select(BOOKAMAT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const loadReceipt = bucketReceipt(supabase)
  try {
    return NextResponse.json(await attachLineReceipt(supabase, settings as unknown as BookamatSettings, id, loadReceipt, { deadline }))
  } catch (err) {
    return expenseError(err)
  }
}
