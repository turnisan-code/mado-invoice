import { NextResponse } from 'next/server'
import { requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { expenseOwnerOf, setExpenseOwner } from '@/lib/expenses/owner'
import { bucketInbox, DROP_TEXT } from '@/lib/expenses/receipt-drop'
import { ATTACH_DEADLINE_MS, handDeps, RECEIPT_SETTINGS_COLUMNS, type ReceiptSettings } from '@/lib/expenses/receipt-deps'
import { matchInbox } from '@/lib/expenses/receipt-inbox'
import { ReceiptError } from '@/lib/expenses/receipts'

export const maxDuration = 60

// Which debits the card receipts from the phone belong to (lib/expenses/receipt-inbox.ts matchInbox):
// the pairs the page attaches by itself, one by one (/api/bank-lines/drop `card`), and what to offer
// for the others. Nothing is written, and neither Claude nor Bookamat is asked.
export async function POST() {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { data: settings, error } = await supabase.from('settings').select(RECEIPT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const s = settings as unknown as ReceiptSettings
  setExpenseOwner(expenseOwnerOf(s))
  try {
    if (!s.expenses_from) throw new ReceiptError('no_switch', DROP_TEXT.noSwitch, 409)
    const deps = { ...handDeps(s, supabase, AbortSignal.timeout(ATTACH_DEADLINE_MS)), inbox: bucketInbox(supabase) }
    return NextResponse.json(await matchInbox(supabase, deps, s.expenses_from))
  } catch (err) {
    return expenseError(err)
  }
}
