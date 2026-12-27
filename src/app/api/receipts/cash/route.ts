import { NextRequest, NextResponse } from 'next/server'
import { apiError, invalidJson, readJsonObject, requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import type { LineSettings } from '@/lib/expenses/book'
import { actOnCash, bookCash } from '@/lib/expenses/cash-book'
import type { CashAnswer, CashRequest } from '@/lib/expenses/cash-receipt'
import { dropPathOk, isCardPhoto } from '@/lib/expenses/drop-match'
import { bucketInbox } from '@/lib/expenses/inbox-files'
import { LINE_SETTINGS_COLUMNS } from '@/lib/expenses/input'
import { itemForPage } from '@/lib/expenses/receipt-inbox'
import { bucketReceipt } from '@/lib/expenses/receipt-load'
import { bucketFile } from '@/lib/expenses/receipts'

export const maxDuration = 60

const LATER = ['look', 'photo', 'forget'] as const
const short = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
const bookingOf = (b: Record<string, unknown>, path: string): CashRequest | null =>
  short(b.at, 40) && Array.isArray(b.anyway) && b.anyway.length <= 50 && b.anyway.every(k => short(k, 8000)) && (b.is === undefined || (short(b.is, 20) && /^\d+$/.test(b.is)))
    ? { path, at: b.at, anyway: b.anyway as string[], ...(b.is ? { is: b.is as string } : {}) } : null

// A receipt paid in cash: booked in Bookamat with one tap on the phone ({ do: 'book', path, at, anyway }), or
// what became of that („look“, „photo“, „forget“; lib/expenses/cash-book.ts). Every end that is certain is a
// 200, with the receipt as „Belege“ lists it now. After any other but „signed out“ the phone asks the list what
// became of a booking; of the rest it only says that it didn't work. Only production books.
export async function POST(req: NextRequest) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  const { path } = body
  if (!dropPathOk(path) || !isCardPhoto(path)) return apiError(400, 'invalid_request', 'path must be a card receipt in the inbox')
  const later = LATER.find(x => x === body.do)
  const booking = body.do === 'book' ? bookingOf(body, path) : null
  if (!later && !booking) return apiError(400, 'invalid_request', 'do must be book (with at and anyway), look, photo or forget')
  const { data: settings, error } = await supabase.from('settings').select(LINE_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)

  const s = settings as unknown as LineSettings
  const deps = { load: bucketFile(supabase), inbox: bucketInbox(supabase) }
  const deadline = Date.now() + 50_000
  try {
    const end = booking ? await bookCash(supabase, s, booking, deps, { deadline }) : await actOnCash(supabase, s, later!, path, deps, bucketReceipt(supabase), { deadline })
    // The end counts whatever the list says
    const item = await itemForPage(supabase, path, deps, Date.now()).catch(() => null)
    return NextResponse.json({ ...end, item } satisfies CashAnswer)
  } catch (err) {
    return expenseError(err)
  }
}
