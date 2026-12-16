import { NextRequest, NextResponse } from 'next/server'
import { apiError, isUuid, requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { readHandReceipt } from '@/lib/expenses/receipts'
import { pdfReaderConfigured } from '@/lib/expenses/pdf-reader'
import { ATTACH_DEADLINE_MS, handDeps, READER_MISSING, receiptAccountGate, RECEIPT_SETTINGS_COLUMNS, type ReceiptSettings } from '@/lib/expenses/receipt-deps'

export const maxDuration = 60

// „Beleg lesen“ (D23): the line's Beleg uploaded by hand read as a Gmail receipt is — its text
// layer, then Claude (Anthropic) — and kept on the line (lib/expenses/receipts.ts readHandReceipt).
// Gmail is not needed; the page sends it after an upload too.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { id } = await params
  if (!isUuid(id)) return apiError(404, 'not_found', 'Statement line not found')
  const { data: settings, error } = await supabase.from('settings').select(RECEIPT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const s = settings as unknown as ReceiptSettings
  if (!pdfReaderConfigured()) return NextResponse.json({ error: READER_MISSING, code: 'reader_missing' }, { status: 503 })

  try {
    const signal = AbortSignal.timeout(ATTACH_DEADLINE_MS)
    const { hand, alsoOn } = await readHandReceipt(supabase, id, handDeps(s, supabase, signal), { accountGate: receiptAccountGate(s) })
    const r = hand.read
    return NextResponse.json({
      status: r ? 'read' : 'not_read', unread: hand.unread,
      read: r ? { invoice_number: r.invoice_number, date: r.date, amount: r.amount, currency: r.currency, document_type: r.document_type } : null,
      also_on: alsoOn,
    })
  } catch (err) {
    return expenseError(err)
  }
}
