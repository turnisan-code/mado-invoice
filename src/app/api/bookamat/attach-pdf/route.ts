import { NextRequest, NextResponse } from 'next/server'
import { apiError, databaseError, invalidJson, isUuid, readJsonObject, requireUser, settingsUnavailable } from '@/lib/auth'
import { attachPdf, BOOKAMAT_SETTINGS_COLUMNS, PREVIEW_REFUSAL, recordBookamatError, settingsT, type BookamatSettings } from '@/lib/bookamat'
import { bookamatWritesAllowed } from '@/lib/deployment'
import { isBookamatConfigured } from '@/lib/public-settings'
import { getIssuedPdf } from '@/lib/pdf/snapshot'

export const maxDuration = 60

// Attaches the frozen PDF to the document's existing Bookamat booking(s) again, without booking
// anything: to the bookings that have no attachment yet, or to all of them when every one has.
// Country, year and booking ids come from the database, never from the request.
export async function POST(req: NextRequest) {
  // The uploads within 50 s of the 60: one Bookamat cannot take in time is left unsent, never cut
  // off while Bookamat may be storing it
  const deadline = Date.now() + 50_000
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth

  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (!isUuid(body.documentId)) return apiError(400, 'invalid_request', 'documentId is required')
  const documentId = body.documentId
  // A preview neither uploads to Bookamat nor stores an error here.
  if (!bookamatWritesAllowed()) return NextResponse.json({ error: PREVIEW_REFUSAL, code: 'preview' }, { status: 403 })

  const [{ data: settingsRow, error: settingsErr }, { data: bookings, error: bookingsErr }] = await Promise.all([
    supabase.from('settings').select(BOOKAMAT_SETTINGS_COLUMNS).single(),
    supabase.from('bookamat_bookings').select('year, booking_id, pdf_attached_at').eq('document_id', documentId).order('year').order('id'),
  ])
  if (settingsErr || !settingsRow) return settingsUnavailable(settingsErr)
  if (bookingsErr) return databaseError(bookingsErr)
  const settings = settingsRow as unknown as BookamatSettings
  if (!isBookamatConfigured(settings)) return NextResponse.json({ error: 'Bookamat is not fully configured', code: 'not_configured' }, { status: 400 })
  if (!bookings?.length) return NextResponse.json({ error: 'This document has no Bookamat booking yet — sync it first', code: 'not_synced' }, { status: 400 })

  const missing = bookings.filter(b => !b.pdf_attached_at)
  const targets = missing.length ? missing : bookings
  const result = await attachPdf(supabase, settings, documentId, targets, async id => getIssuedPdf(supabase, id, 'on_demand'), deadline)
  if (!result.attached) {
    const error = result.error ?? settingsT(settings)('books.sync.attachNone')
    await recordBookamatError(supabase, settings.id, null, error)
    return NextResponse.json({ error, code: 'bookamat' }, { status: 502 })
  }
  return NextResponse.json({ ok: true, attached: result.attached, failed: targets.length - result.attached, error: result.error })
}
