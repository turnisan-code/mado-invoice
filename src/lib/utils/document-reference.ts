import type { SupabaseClient } from '@supabase/supabase-js'

// Every lookup here throws when the database does not answer: read as "no reference", a Storno would
// be printed, sent and archived as a plain credit note.

// kind 'correction' is a plain credit note that corrects the invoice it was created from;
// without a kind the reference is a Storno's.
export type DocReference = { number: string; date: string; kind?: 'storno' | 'correction' }

// Only a credit note that explicitly cancels an issued invoice is a Storno and shows the
// original's number and date. converted_from_id alone is just provenance (quote → invoice,
// plain credit note from an invoice) and must never be rendered as a cancellation.
export async function fetchReference(
  supabase: SupabaseClient,
  doc: { type: string; cancels_document_id?: string | null },
): Promise<DocReference | null> {
  if (doc.type !== 'credit_note' || !doc.cancels_document_id) return null
  const { data } = await supabase.from('documents').select('number, date, type').eq('id', doc.cancels_document_id).maybeSingle().throwOnError()
  return data?.number && data.type === 'invoice' ? { number: data.number, date: data.date } : null
}

// What a credit note prints about its invoice: the Storno reference, otherwise the issued
// invoice it was created from, as a correction (Rechnungskorrektur).
export async function fetchCreditReference(
  supabase: SupabaseClient,
  doc: { type: string; cancels_document_id?: string | null; converted_from_id?: string | null },
): Promise<DocReference | null> {
  if (doc.type !== 'credit_note') return null
  const storno = await fetchReference(supabase, doc)
  if (storno) return { ...storno, kind: 'storno' }
  if (!doc.converted_from_id) return null
  const { data } = await supabase.from('documents').select('number, date, type').eq('id', doc.converted_from_id).maybeSingle().throwOnError()
  return data?.number && data.type === 'invoice' ? { number: data.number, date: data.date, kind: 'correction' } : null
}

// The Storno that cancelled an issued invoice (create_credit_note with p_cancel): the numbered
// credit note pointing at it with cancels_document_id. Null when there is none (a quote, or an
// invoice cancelled before a Storno was required).
export async function fetchStorno(supabase: SupabaseClient, invoiceId: string): Promise<{ number: string; date: string } | null> {
  const { data, error } = await supabase.from('documents').select('number, date')
    .eq('type', 'credit_note').eq('cancels_document_id', invoiceId).not('number', 'is', null)
    .order('date').order('number').limit(1)
  if (error) throw new Error(error.message)
  const row = data?.[0] as { number: string | null; date: string } | undefined
  return row?.number ? { number: row.number, date: row.date } : null
}

// The buyer reference a document prints, resolved as its e-invoice resolves it
// (src/lib/einvoice/export.ts): its own once set ('' = cleared on purpose); while never set, that
// of the invoice a credit note corrects, else the client's default.
export async function fetchBuyerReference(
  supabase: SupabaseClient,
  doc: { type: string; buyer_reference?: string | null; cancels_document_id?: string | null; converted_from_id?: string | null },
  client: { buyer_reference?: string | null } | null | undefined,
): Promise<string | null> {
  if (doc.buyer_reference != null) return doc.buyer_reference.trim() || null
  const sourceId = doc.type === 'credit_note' ? doc.cancels_document_id ?? doc.converted_from_id : null
  if (sourceId) {
    const { data } = await supabase.from('documents').select('buyer_reference').eq('id', sourceId).maybeSingle().throwOnError()
    const source = (data?.buyer_reference as string | null | undefined)?.trim()
    if (source) return source
  }
  return client?.buyer_reference?.trim() || null
}
