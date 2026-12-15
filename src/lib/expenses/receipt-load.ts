// A statement line's Beleg as a booking attaches it (PR 9a): Mado's copy in the private
// 'receipts' bucket (one uploaded by hand, or the one the Gmail search attached, decision D12),
// read with the caller's client — the owner's session, under the bucket's select policy. „N
// buchen“, „Beleg anhängen“ and the approval of a batch Claude prepared (9d) load it the same way.
// null: the line has none, or the copy cannot be read; the booking says what that means.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { LoadReceipt } from './book'

const BUCKET = 'receipts'

export const bucketReceipt = (supabase: SupabaseClient): LoadReceipt => async line => {
  if (!line.receipt_path) return null
  const { data, error } = await supabase.storage.from(BUCKET).download(line.receipt_path)
  if (error || !data) return null
  return { bytes: new Uint8Array(await data.arrayBuffer()), name: line.receipt_name }
}
