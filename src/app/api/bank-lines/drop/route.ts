import { NextRequest, NextResponse } from 'next/server'
import { apiError, invalidJson, isUuid, readJsonObject, requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { dropPathOk } from '@/lib/expenses/input'
import { bucketStorage } from '@/lib/expenses/receipts'
import { bucketInbox, dropReceipt } from '@/lib/expenses/receipt-drop'
import { pdfReaderConfigured } from '@/lib/expenses/pdf-reader'
import { ATTACH_DEADLINE_MS, handDeps, READER_MISSING, receiptAccountGate, RECEIPT_SETTINGS_COLUMNS, type ReceiptSettings } from '@/lib/expenses/receipt-deps'

export const maxDuration = 60

// „Belege ablegen“ (D23): one PDF or photo the page put into the inbox ({ path, name? }), read and attached
// to the debit it belongs to, else left there with the debits it may belong to; { line_id } the
// owner's „Zu …“, { discard: true } „Verwerfen“ (lib/expenses/receipt-drop.ts). Gmail is not needed.
export async function POST(req: NextRequest) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (!dropPathOk(body.path)) return apiError(400, 'invalid_request', 'path must be a file in the inbox')
  if (body.name !== undefined && !(typeof body.name === 'string' && body.name.length <= 200)) return apiError(400, 'invalid_request', 'Invalid name')
  if (body.line_id !== undefined && !isUuid(body.line_id)) return apiError(400, 'invalid_request', 'Invalid line_id')
  if (body.discard !== undefined && body.discard !== true) return apiError(400, 'invalid_request', 'Invalid discard')
  const { data: settings, error } = await supabase.from('settings').select(RECEIPT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const s = settings as unknown as ReceiptSettings
  if (!body.discard && !pdfReaderConfigured()) return NextResponse.json({ error: READER_MISSING, code: 'reader_missing' }, { status: 503 })

  try {
    const signal = AbortSignal.timeout(ATTACH_DEADLINE_MS)
    return NextResponse.json(await dropReceipt(supabase, {
      path: body.path, name: body.name as string | undefined, lineId: body.line_id as string | undefined, discard: body.discard === true,
    }, { ...handDeps(s, supabase, signal), inbox: bucketInbox(supabase), storage: bucketStorage(supabase) }, {
      expensesFrom: s.expenses_from ?? null, accountGate: receiptAccountGate(s),
    }))
  } catch (err) {
    return expenseError(err)
  }
}
