// Cancelling a draft of any type or an issued quote. Cancelled is final; an issued invoice needs
// a Storno and an issued credit note can never be cancelled (documents_status_guard).
import { z } from 'zod'
import { setDocumentStatus } from '@/lib/services/lifecycle'
import { canTransition } from '@/lib/status'
import { clientDisplayName } from '@/lib/utils/clients'
import { calcTotals } from '@/lib/utils/document'
import type { DocumentStatus, DocumentType } from '@/types'
import { documentUrl } from '../config'
import { McpToolError } from '../errors'
import { cents, exact, fingerprintOf } from '../fingerprint'
import { scheduleStopped } from '../recurring'
import { defineAction, type ServiceContext } from '../types'
import { codedError, ITEMS_STATE_EMBED, itemsState, notice, refuse } from './common'
import { clip, entries, money, word, type Worded } from './words'

type CancelDoc = {
  id: string
  type: DocumentType
  number: string | null
  status: DocumentStatus
  client_id: string | null
  currency: string | null
  tax_treatment: string | null
  discount_type: 'percent' | 'fixed' | null
  discount_value: number | null
  invoice_kind: string | null
  clients: { name: string; company: string | null } | null
  document_items: (Parameters<typeof calcTotals>[0][number] & Record<string, unknown>)[] | null
}

async function ids(ctx: ServiceContext, table: string, column: string, id: string): Promise<string[]> {
  const { data, error } = await ctx.supabase.from(table).select('id').eq(column, id)
  if (error) throw error
  return (data ?? []).map(r => r.id as string).sort()
}

async function loadCancel(ctx: ServiceContext, id: string) {
  const { data, error } = await ctx.supabase.from('documents')
    .select(`id, type, number, status, client_id, currency, tax_treatment, discount_type, discount_value, invoice_kind, clients(name, company), ${ITEMS_STATE_EMBED}`)
    .eq('id', id).maybeSingle()
  if (error) throw error
  const doc = data as unknown as CancelDoc | null
  if (!doc) throw new McpToolError('not_found', { details: { document_id: id } })
  if (doc.status === 'cancelled') throw refuse(ctx, 'mcp.approve.refusals.alreadyCancelled', undefined, 'invalid_input', { document_id: id })
  if (doc.number && doc.type === 'invoice') throw codedError('MI012')
  if (doc.number && doc.type === 'credit_note') throw codedError('MI013')
  if (!canTransition(doc.type, doc.status, 'cancelled')) throw codedError('MI010')
  // Cancelling frees the project entries an invoice billed and the invoices a final one deducts.
  const released = doc.type === 'invoice'
    ? { time: await ids(ctx, 'time_entries', 'invoiced_document_id', id), expenses: await ids(ctx, 'project_expenses', 'invoiced_document_id', id), deposits: await ids(ctx, 'documents', 'final_invoice_id', id) }
    : { time: [], expenses: [], deposits: [] }
  const stops = doc.type === 'invoice' ? await scheduleStopped(ctx.supabase, doc) : null
  const discount = doc.discount_type && doc.discount_value ? { type: doc.discount_type, value: doc.discount_value } : null
  const gross = calcTotals(doc.document_items ?? [], [], discount, doc.tax_treatment).total
  const client = clip(clientDisplayName(doc.clients))
  // What the label shows (number or client and gross) and what it is computed from.
  const fingerprint = fingerprintOf({
    id: doc.id, type: doc.type, number: doc.number, status: doc.status, released,
    client_id: doc.client_id, client, currency: doc.currency ?? 'EUR', tax_treatment: doc.tax_treatment,
    discount: { type: doc.discount_type, value: exact(doc.discount_value) }, items: itemsState(doc.document_items), gross: cents(gross),
    ...(stops ? { schedule: stops.id } : {}),
  })
  return { doc, released, stops, gross, client, fingerprint }
}

const argsSchema = z.object({ document_id: z.uuid() })
type Args = z.output<typeof argsSchema>

export const cancelAction = defineAction<Args>({
  kind: 'cancel',
  argsSchema,
  async prepare(ctx, args) {
    const { doc, released, stops, gross, client, fingerprint } = await loadCancel(ctx, args.document_id)
    const notices: Worded[] = [notice('mcp.approve.notices.cancelFinal')]
    // An issued quote: its PDF carries the cancelled stamp from then on (src/lib/pdf/stamp.ts).
    if (doc.number) notices.push(notice('mcp.approve.notices.cancelStamped', { number: doc.number }))
    if (released.time.length || released.expenses.length) notices.push(notice('mcp.approve.notices.releasesEntries', { entries: entries(released.time.length, released.expenses.length) }))
    if (released.deposits.length) notices.push(notice(released.deposits.length === 1 ? 'mcp.approve.notices.releasesDepositsOne' : 'mcp.approve.notices.releasesDeposits', { count: released.deposits.length }))
    if (stops) notices.push(notice('mcp.approve.notices.stopsSchedule', { name: clip(stops.name) }))
    const summary = doc.number
      ? notice('mcp.approve.labels.cancelIssued', { type: { docType: doc.type }, number: doc.number, client })
      : notice('mcp.approve.labels.cancelDraft', { type: { docType: doc.type }, client, gross: money(gross, doc.currency) })
    return {
      label: word(ctx.t, 'en', summary),
      preview: {
        summary,
        notices,
        document: { id: doc.id, type: doc.type, number: doc.number, status: doc.status, client, gross, currency: doc.currency ?? 'EUR', app_url: documentUrl(doc.type, doc.id) },
      },
      warnings: notices.map(n => word(ctx.t, 'en', n)),
      forceApp: false,
      fingerprint,
    }
  },
  async fingerprint(ctx, args) {
    return (await loadCancel(ctx, args.document_id)).fingerprint
  },
  async execute(ctx, args) {
    const { error, from } = await setDocumentStatus(ctx.supabase, args.document_id, 'cancelled')
    if (error) throw error
    const report = [notice('mcp.approve.result.cancelled')]
    return { summary: word(ctx.t, 'en', report[0]), data: { document_id: args.document_id, from, report } }
  },
})
