import { NextRequest, NextResponse } from 'next/server'
import { apiError, databaseError, invalidJson, isUuid, readJsonObject, requireUser } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { parseReview, receiptPathOk } from '@/lib/expenses/input'
import { bucketInbox } from '@/lib/expenses/receipt-drop'
import { removeLineReceipt } from '@/lib/expenses/receipt-back'
import { bucketFile, bucketStorage, claimHandReceipt, ReceiptError, RECEIPT_TEXT } from '@/lib/expenses/receipts'
import type { BankLineStatus } from '@/types'

// A Beleg is loaded from the bucket on its way (its claim, its way back into the inbox)
export const maxDuration = 60

// What the owner sets on a line, saved as it changes: its review (the rule picked, the fields,
// the split lines, the bookings said not to be it), „Überspringen“ (skipped) and back (open), its
// Beleg (uploaded to the 'receipts' bucket by the page, here only its path and name;
// lib/expenses/receipts.ts claimHandReceipt; with `receipt_seen` in place of the one from Gmail the page
// showed there), or none: `receipt: null` with `receipt_seen`, the path the page showed — the Beleg goes
// back into the inbox (lib/expenses/receipt-back.ts), `back` in the answer. A booked line stays as it
// was booked (bank_lines_booking_guard; „Buchung vergessen“ first).
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { id } = await params
  if (!isUuid(id)) return apiError(404, 'not_found', 'Statement line not found')
  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (Object.keys(body).some(k => !['review', 'status', 'receipt', 'receipt_seen'].includes(k))) return apiError(400, 'invalid_request', 'Only review, status and receipt can be set')

  const update: Record<string, unknown> = {}
  if (body.review !== undefined) {
    const review = parseReview(body.review)
    if (!review) return apiError(400, 'invalid_request', 'Invalid review')
    update.review = review
  }
  if (body.status !== undefined) {
    if (body.status !== 'open' && body.status !== 'skipped') return apiError(400, 'invalid_request', 'status must be open or skipped')
    update.status = body.status as BankLineStatus
  }
  let receipt: { path: string; name: string } | null | undefined
  if (body.receipt !== undefined) {
    if (body.receipt !== null) {
      const r = body.receipt as Record<string, unknown>
      if (!r || typeof r !== 'object' || !receiptPathOk(id, r.path) || typeof r.name !== 'string' || r.name.length > 200) {
        return apiError(400, 'invalid_request', 'Invalid receipt')
      }
      receipt = { path: r.path, name: r.name }
    } else receipt = null
  }
  if (!Object.keys(update).length && receipt === undefined) return apiError(400, 'invalid_request', 'Nothing to save')

  // In one step with the line's claims, against the line as it is now; refused while the line is
  // booked or a booking attempt is open or running
  let back: string | null | undefined
  try {
    if (receipt) {
      const instead = typeof body.receipt_seen === 'string' ? { path: body.receipt_seen, storage: bucketStorage(supabase) } : undefined
      await claimHandReceipt(supabase, id, receipt, { load: bucketFile(supabase) }, instead)
    } else if (receipt === null) {
      // Without the path seen: a tab from before removals went through here. It deletes the copy
      // itself once this answers ok, so it is told to load the page again
      if (typeof body.receipt_seen !== 'string') throw new ReceiptError('line_changed', RECEIPT_TEXT.changed, 409)
      back = (await removeLineReceipt(supabase, id, body.receipt_seen, { load: bucketFile(supabase), inbox: bucketInbox(supabase), storage: bucketStorage(supabase) })).back
    }
  } catch (err) {
    return expenseError(err)
  }

  const query = Object.keys(update).length
    ? supabase.from('bank_lines').update(update).eq('id', id).neq('status', 'booked')
    : supabase.from('bank_lines').select('id').eq('id', id)
  const { data, error } = await query.select('id, status, review, receipt_path, receipt_name, updated_at')
  // A booked line, or one with a booking attempt open, stays as it is (MI050/MI051): a conflict
  if (error) return databaseError(error, /^MI05[01]$/.test(error.code ?? '') ? 409 : 500)
  if (!data?.length) {
    const { data: line, error: lineErr } = await supabase.from('bank_lines').select('status').eq('id', id).maybeSingle()
    if (lineErr) return databaseError(lineErr)
    return line ? apiError(409, 'invalid_status', 'This line is booked: forget its booking first') : apiError(404, 'not_found', 'Statement line not found')
  }
  return NextResponse.json({ ...data[0], ...(back !== undefined ? { back } : {}) })
}
