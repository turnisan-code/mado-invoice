import { NextRequest, NextResponse } from 'next/server'
import { apiError, invalidJson, readJsonObject, requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { dropPathOk, isCardPhoto } from '@/lib/expenses/drop-match'
import { bucketInbox } from '@/lib/expenses/receipt-drop'
import { ATTACH_DEADLINE_MS, handDeps, RECEIPT_SETTINGS_COLUMNS, type ReceiptSettings } from '@/lib/expenses/receipt-deps'
import { readInboxPhoto } from '@/lib/expenses/receipt-inbox'

export const maxDuration = 60

// One card receipt from the phone ({ path }) read by Claude, once (lib/expenses/receipt-inbox.ts
// readInboxPhoto); the photo as GET /api/receipts lists it. No switch-over date is needed.
export async function POST(req: NextRequest) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (!dropPathOk(body.path) || !isCardPhoto(body.path)) return apiError(400, 'invalid_request', 'path must be a card receipt in the inbox')
  const { data: settings, error } = await supabase.from('settings').select(RECEIPT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  try {
    const deps = { ...handDeps(settings as unknown as ReceiptSettings, supabase, AbortSignal.timeout(ATTACH_DEADLINE_MS)), inbox: bucketInbox(supabase) }
    return NextResponse.json({ item: await readInboxPhoto(supabase, body.path, deps) })
  } catch (err) {
    return expenseError(err)
  }
}
