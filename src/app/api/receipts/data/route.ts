import { NextRequest, NextResponse } from 'next/server'
import { apiError, invalidJson, readJsonObject, requireUser } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { dropPathOk, isCardPhoto } from '@/lib/expenses/drop-match'
import { bucketInbox } from '@/lib/expenses/receipt-drop'
import { ENTRY_TEXT, saveReceiptEntry } from '@/lib/expenses/receipt-entry'
import { entryProblems, parseReceiptEntry } from '@/lib/expenses/receipt-data'
import { bucketFile } from '@/lib/expenses/receipts'

export const maxDuration = 60

const SHA256 = /^[0-9a-f]{64}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/
const timeOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && ISO_TIME.test(v) && !Number.isNaN(Date.parse(v)))

// What the owner entered for a receipt on the phone ({ path, sha256?, base_at, entry }), saved where the
// photo is: in the inbox, or on the statement line that has it by now (`line_id`; lib/expenses/receipt-entry.ts).
// One booked as paid in cash, or that may be, takes no other. `base_at`: the entry it was based on; another
// one there by now is answered as `current` (409). „Passt“ on amounts that were on screen needs them complete.
export async function POST(req: NextRequest) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (!dropPathOk(body.path) || !isCardPhoto(body.path)) return apiError(400, 'invalid_request', 'path must be a card receipt in the inbox')
  if (body.sha256 != null && !(typeof body.sha256 === 'string' && SHA256.test(body.sha256))) return apiError(400, 'invalid_request', 'Invalid sha256')
  if (!timeOrNull(body.base_at)) return apiError(400, 'invalid_request', 'Invalid base_at')
  const entry = parseReceiptEntry(body.entry)
  if (!entry) return apiError(400, 'invalid_request', ENTRY_TEXT.incomplete)
  const problems = entry.confirmed && entry.amounts_seen ? entryProblems(entry) : []
  if (problems.length) return apiError(400, 'invalid_request', ENTRY_TEXT.incomplete, { problems })
  try {
    return NextResponse.json(await saveReceiptEntry(supabase, { path: body.path, sha256: body.sha256 as string | null | undefined, base_at: body.base_at, entry }, {
      load: bucketFile(supabase), inbox: bucketInbox(supabase),
    }))
  } catch (err) {
    return expenseError(err)
  }
}
