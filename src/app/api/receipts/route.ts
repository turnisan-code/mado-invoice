import { NextResponse } from 'next/server'
import { requireUser, settingsUnavailable } from '@/lib/auth'
import { credentialsOf } from '@/lib/bookamat'
import { expenseError } from '@/lib/expenses/api'
import { pdfReaderConfigured } from '@/lib/expenses/pdf-reader'
import { bucketInbox } from '@/lib/expenses/receipt-drop'
import { ATTACH_DEADLINE_MS, handDeps, RECEIPT_SETTINGS_COLUMNS, type ReceiptSettings } from '@/lib/expenses/receipt-deps'
import { inboxForPage } from '@/lib/expenses/receipt-inbox'

export const maxDuration = 60

// „Belege“ (Job 2): the receipts photographed on the phone that wait for their debit or for „bar buchen“,
// with what was read of them and what the owner entered (lib/expenses/receipt-inbox.ts); the statement's
// newest day, the switch-over date and whether Claude can read photos. And those paid in cash that are
// booked or being booked: what a request that ended early left of one is put in order first (cash-book.ts
// sweepCash). Neither Claude nor Bookamat is asked.
export async function GET() {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { data: settings, error } = await supabase.from('settings').select(RECEIPT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const s = settings as unknown as ReceiptSettings
  try {
    const deps = { ...handDeps(s, supabase, AbortSignal.timeout(ATTACH_DEADLINE_MS)), inbox: bucketInbox(supabase) }
    const answer = await inboxForPage(supabase, deps, { switchFrom: s.expenses_from ?? null, reader: pdfReaderConfigured(), creds: credentialsOf(s) })
    return NextResponse.json(answer, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    return expenseError(err)
  }
}
