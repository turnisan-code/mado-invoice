import { NextResponse } from 'next/server'
import { requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { pdfReaderConfigured } from '@/lib/expenses/pdf-reader'
import { bucketInbox } from '@/lib/expenses/receipt-drop'
import { ATTACH_DEADLINE_MS, handDeps, RECEIPT_SETTINGS_COLUMNS, type ReceiptSettings } from '@/lib/expenses/receipt-deps'
import { inboxForPage } from '@/lib/expenses/receipt-inbox'

export const maxDuration = 60

// „Belege“ (Job 2): the card receipts photographed on the phone that wait for their debit, with what
// was read of them and what the owner entered (lib/expenses/receipt-inbox.ts); the statement's newest
// day, the switch-over date and whether Claude can read photos. Claude is not asked, nothing is written.
export async function GET() {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { data: settings, error } = await supabase.from('settings').select(RECEIPT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const s = settings as unknown as ReceiptSettings
  try {
    const deps = { ...handDeps(s, supabase, AbortSignal.timeout(ATTACH_DEADLINE_MS)), inbox: bucketInbox(supabase) }
    const answer = await inboxForPage(supabase, deps, { switchFrom: s.expenses_from ?? null, reader: pdfReaderConfigured() })
    return NextResponse.json(answer, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    return expenseError(err)
  }
}
