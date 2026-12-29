import { NextResponse } from 'next/server'
import type { BulkDraft } from '@/lib/pdf/bulk'
import { issueMany, startIssueBatches } from '@/lib/services/issue'
import { apiError, databaseError, invalidJson, isUuidList, issueFailure, readJsonObject, requireUser } from '@/lib/auth'
import { calcTotals, formatDate, today } from '@/lib/utils/document'
import { canTransition, DOCUMENT_STATUSES } from '@/lib/status'
import { IssueCheckError } from '@/lib/utils/issue-checks'
import { clientDisplayName, type NamedClient } from '@/lib/utils/clients'
import { deleteDrafts } from '@/lib/services/lifecycle'
import { closingPaymentId } from '@/lib/services/closing-payment'
import { insertPayments, markPaid } from '@/lib/services/payments'
import { getT } from '@/lib/i18n/server'
import type { DocumentStatus } from '@/types'

// Issuing renders, stores and archives each draft's PDF in turn.
export const maxDuration = 60

// "Mark sent" issues drafts and nothing else (overdue → sent is the cron's correction, paid → sent
// only follows a removed payment). "Mark paid" issues drafts first, then takes every status the
// transition table lets move to paid. Cancelling an issued invoice needs a Storno (per-document
// flow), so it is not offered here.
const TARGETS: readonly DocumentStatus[] = ['sent', 'paid']
const sourcesFor = (target: DocumentStatus) => target === 'sent'
  ? ['draft']
  : ['draft', ...DOCUMENT_STATUSES.invoice.filter(s => s !== 'draft' && canTransition('invoice', s, target))]
const ITEM_COLS = 'document_items(line_type, sort_order, quantity, unit_price, vat_rate, discount_type, discount_value)'

function isPastIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value && value <= today()
}

export async function PATCH(req: Request) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth

  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (!isUuidList(body.ids) || typeof body.status !== 'string') {
    return apiError(400, 'invalid_request', 'ids and status required')
  }
  const ids = body.ids
  const target = TARGETS.find(s => s === body.status)
  if (!target) return apiError(400, 'invalid_status', 'Invalid status')
  // The lists move drafts dated before today to today (their confirm says so); the status menu
  // has asked about the date itself before it sends one draft here.
  const redate = body.redate === true
  const paidDate: unknown = body.paidDate ?? today()
  const method: unknown = body.method ?? 'bank'
  if (target === 'paid' && (!isPastIsoDate(paidDate) || (method !== 'bank' && method !== 'cash'))) {
    return apiError(400, 'payment_date_invalid', 'Invalid payment date or method')
  }

  const { data: docs, error: lookupErr } = await supabase
    .from('documents')
    .select(`id, number, status, date, due_date, created_at, recurring_schedule_id, tax_treatment, discount_type, discount_value, clients(name, company, payment_days), ${ITEM_COLS}, payments(id, amount, kind), document_events(id)`)
    .in('id', ids)
    .eq('type', 'invoice')
    .in('document_events.type', ['payment_added', 'payment_removed'])
    .in('status', sourcesFor(target))
  if (lookupErr) return databaseError(lookupErr)
  const invoices = docs ?? []

  // Drafts get the next number in date order, plus their archive copy; issuing also sets them to
  // 'sent'. Each one's archive, Drive and project-link problems come back in `documents`. The first
  // incomplete draft stops the run: 422 says which one and why (problems, see issue-checks.ts).
  const drafts = invoices.filter(d => !d.number || d.status === 'draft').map(d => ({ ...d, type: 'invoice' as const }))
  const started = drafts.length ? await startIssueBatches(supabase, ['invoice'], redate, today()) : null
  if (started && 'error' in started) return databaseError(started.error)
  // Many-to-one: PostgREST returns the client as an object, the untyped client infers an array.
  const { notes, failed } = started ? await issueMany(supabase, started.batches, drafts as unknown as (BulkDraft & typeof drafts[number])[]) : { notes: [], failed: null }
  if (failed) {
    const { draft: d, error: err } = failed
    const issued = notes.length
    if (err instanceof IssueCheckError) {
      // The toast's title names the draft, so it is worded here in the UI language.
      const { t, lang } = await getT()
      const client = clientDisplayName(d.clients as unknown as NamedClient | null)
      const document = d.number ?? t('editor.bulk.draft', { client, date: formatDate(d.date, lang) })
      return apiError(422, 'incomplete', t('editor.bulk.incomplete', { document }), { problems: err.problems, documentId: d.id, issued, documents: notes })
    }
    return issueFailure(err, 'issue_failed', { issued, documents: notes })
  }
  for (const d of invoices) if (d.status === 'draft' && notes.some(n => n.id === d.id)) d.status = 'sent'

  // Paid by another request at the same moment, with the date and method of that one: left alone here
  let others = 0
  // Payments recorded here. An invoice an earlier try left open, though its money was stored, is only marked as paid
  let recorded = 0
  if (target === 'paid') {
    // "Paid" means money arrived: record the open balance as a payment on the date and by the
    // method the user confirmed (Ist-Besteuerung and the Bookamat account depend on both).
    // Exactly the open balance is recorded, and by its id only once when two requests at the same
    // moment counted the same one, so this can never overpay an invoice.
    const rows = invoices
      .map(d => ({
        id: closingPaymentId(d.id, d.payments ?? [], d.document_events?.length ?? 0),
        document_id: d.id,
        date: paidDate as string,
        amount: calcTotals(
          d.document_items ?? [],
          d.payments ?? [],
          d.discount_type && d.discount_value ? { type: d.discount_type as 'percent' | 'fixed', value: d.discount_value } : null,
          d.tax_treatment,
        ).balance_due,
        kind: 'payment' as const,
        method: method as 'bank' | 'cash',
        note: null,
      }))
      .filter(r => r.amount > 0)
    if (rows.length) {
      const { added, error: payErr } = await insertPayments(supabase, rows, { once: true })
      if (payErr) return databaseError(payErr)
      recorded = added.length
      others = rows.length - recorded
    }
    const { error } = await markPaid(supabase, invoices)
    if (error) return databaseError(error)
  }

  const updated = invoices.length - others
  return NextResponse.json({ updated, recorded, skipped: ids.length - updated, documents: notes })
}

// Only drafts can be deleted; issued invoices must be kept and are skipped (documents_delete_guard
// rejects them in the database as well).
export async function DELETE(req: Request) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response

  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (!isUuidList(body.ids)) return apiError(400, 'invalid_request', 'ids required')
  const ids = body.ids

  const { deleted, error } = await deleteDrafts(auth.supabase, ids, 'invoice')
  if (error) return databaseError(error)

  const count = deleted.length
  return NextResponse.json({ deleted: count, skipped: ids.length - count })
}
