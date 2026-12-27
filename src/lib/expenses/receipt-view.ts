// „Ansehen“ on a statement line's Beleg: Mado's copy in the private 'receipts' bucket (one uploaded
// by hand, or the one the Gmail search attached, decision D12), the file the booking attaches to
// Bookamat. The browser is sent to a link of the bucket's, signed for ten minutes, not handed the
// file: a Beleg can be larger than a response Vercel lets a function send (4.5 MB; one uploaded by
// hand is up to 15 MB, a PDF from Gmail up to 10 MB), and the PDF viewer loads it again on reload
// or download. Only read: the line through RLS, the link under the bucket's select policy
// („receipts owner select“, 20261117_expenses.sql).
import type { SupabaseClient } from '@supabase/supabase-js'
import { cashPhoto, cashWith } from './cash-rows'
import { receiptPathOk } from './input'

const BUCKET = 'receipts'
export const RECEIPT_VIEW_SECONDS = 10 * 60

export type ReceiptView =
  | { ok: true; url: string }
  | { ok: false; status: 404; code: 'not_found'; error: string }
  | { ok: false; status: 500; code: 'database'; error: string }
  | { ok: false; status: 502; code: 'server_error'; error: string }

export async function receiptView(supabase: SupabaseClient, lineId: string): Promise<ReceiptView> {
  const { data, error } = await supabase.from('bank_lines').select('receipt_path').eq('id', lineId).maybeSingle()
  if (error) return { ok: false, status: 500, code: 'database', error: error.message }
  if (!data) return { ok: false, status: 404, code: 'not_found', error: 'Statement line not found' }
  const path = (data as { receipt_path: string | null }).receipt_path
  if (!path) return { ok: false, status: 404, code: 'not_found', error: 'The line has no Beleg' }
  // Only a path in the line's own folder is signed: what the line's PATCH takes and the Gmail
  // copies are stored under (lib/expenses/receipts.ts copyPath)
  if (!receiptPathOk(lineId, path)) return { ok: false, status: 404, code: 'not_found', error: 'The line’s Beleg is not in its folder' }
  return signed(supabase, path)
}

// A photo under „Belege“, still in the inbox (the route has checked its path: drop-match.ts isCardPhoto),
// or that lay there until it was booked as paid in cash
export async function inboxPhotoView(supabase: SupabaseClient, path: string): Promise<ReceiptView> {
  const view = await signed(supabase, path)
  const row = !view.ok && view.status === 404 ? await cashWith(supabase, 'path', path) : null
  return row ? signed(supabase, cashPhoto(row.id)) : view
}

async function signed(supabase: SupabaseClient, path: string): Promise<ReceiptView> {
  const { data: link, error: signError } = await supabase.storage.from(BUCKET).createSignedUrl(path, RECEIPT_VIEW_SECONDS)
  // A copy gone from the bucket is not found (storage answers it with statusCode '404', newer
  // versions with HTTP 404), not a failure of the server
  const missing = signError as { status?: unknown; statusCode?: unknown } | null
  if (missing && (String(missing.statusCode) === '404' || missing.status === 404)) {
    return { ok: false, status: 404, code: 'not_found', error: 'The line’s Beleg is not in the bucket' }
  }
  if (signError || !link?.signedUrl) return { ok: false, status: 502, code: 'server_error', error: signError?.message ?? 'No signed link' }
  return { ok: true, url: link.signedUrl }
}
