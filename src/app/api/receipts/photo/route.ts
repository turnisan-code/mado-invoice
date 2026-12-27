import { NextRequest, NextResponse } from 'next/server'
import { apiError, requireUser } from '@/lib/auth'
import { dropPathOk, isCardPhoto } from '@/lib/expenses/drop-match'
import { inboxPhotoView } from '@/lib/expenses/receipt-view'

export const maxDuration = 30

// A receipt from the phone (?path=: where its photo lies in the inbox, or lay until it was booked as paid in
// cash), through a link of the private bucket's signed for ten minutes, as a line's Beleg is shown
// (lib/expenses/receipt-view.ts). Nothing is written.
export async function GET(req: NextRequest) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const path = req.nextUrl.searchParams.get('path')
  if (!dropPathOk(path) || !isCardPhoto(path)) return apiError(400, 'invalid_request', 'path must be a card receipt in the inbox')
  const view = await inboxPhotoView(auth.supabase, path)
  if (!view.ok) return apiError(view.status, view.code, view.error)
  return NextResponse.redirect(view.url, { status: 303, headers: { 'Cache-Control': 'private, no-store' } })
}
