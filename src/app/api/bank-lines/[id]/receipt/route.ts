import { NextRequest, NextResponse } from 'next/server'
import { apiError, isUuid, requireUser } from '@/lib/auth'
import { receiptView } from '@/lib/expenses/receipt-view'

// „Ansehen“: the line's Beleg as Mado keeps it, through a link of the private bucket's signed for
// ten minutes (lib/expenses/receipt-view.ts). Nothing is written.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { id } = await params
  if (!isUuid(id)) return apiError(404, 'not_found', 'Statement line not found')
  const view = await receiptView(auth.supabase, id)
  if (!view.ok) return apiError(view.status, view.code, view.error)
  return NextResponse.redirect(view.url, { status: 303, headers: { 'Cache-Control': 'private, no-store' } })
}
