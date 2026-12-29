import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { getIssuedPdf } from '@/lib/pdf/snapshot'
import { pdfFilename } from '@/lib/pdf/render'
import { withCancelStamp } from '@/lib/pdf/stamp'
import { isUuid } from '@/lib/auth'
import { isShareExpired } from '@/lib/share'
import { documentLanguage, documentT } from '@/lib/document-labels'
import type { DictKey } from '@/lib/i18n'

export const maxDuration = 60

// Opened from the portal's download link, so a refusal is for the client to read: in the
// document's language, or in German and English when the token matches no document or the lookup
// failed.
function notice(status: number, text: string) {
  return new NextResponse(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

const inBoth = (separator: string, key: DictKey) => [documentT('de')(key), documentT('en')(key)].join(separator)

export async function GET(_req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const notFound = () => notice(404, inBoth(' / ', 'pdfPortal.portal.notFoundTitle'))
  if (!isUuid(token)) return notFound()
  const supabase = createServiceClient()

  const { data: doc, error } = await supabase.from('documents').select('id, number, share_expires_at, language').eq('share_token', token).maybeSingle()
  if (error) {
    console.error('[portal/pdf] link not looked up:', error.code, error.message)
    return notice(503, inBoth('\n\n', 'messages.portalPdfUnavailable'))
  }
  if (!doc?.number) return notFound()
  const t = documentT(documentLanguage(doc.language))
  if (isShareExpired(doc.share_expires_at)) return notice(410, t('pdfPortal.portal.expiredTitle'))

  // Only ever the frozen copy, the PDF every other copy is: a document issued before archive
  // copies existed gets it stored now, unless Claude changed its client and the owner has not
  // saved it in Mado since (then the notice below). A stored copy that cannot be read right now
  // is not replaced by a render of today's data. A cancelled document's copy carries the cancelled
  // stamp, laid over it here.
  let pdf: Uint8Array
  try {
    const issued = await getIssuedPdf(supabase, doc.id, 'on_demand')
    pdf = await withCancelStamp(supabase, issued.doc, issued.buffer)
  } catch (err) {
    console.error('[portal/pdf] issued PDF unavailable:', err)
    return notice(503, t('messages.portalPdfUnavailable'))
  }

  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${pdfFilename(doc.number)}"`,
    },
  })
}
