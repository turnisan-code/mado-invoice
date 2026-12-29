import { createClient } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import DocumentHeader from '@/components/layout/DocumentHeader'
import DocumentStatusBar from '@/components/layout/DocumentStatusBar'
import DeleteDocumentButton from '@/components/layout/DeleteDocumentButton'
import DuplicateDocumentButton from '@/components/layout/DuplicateDocumentButton'
import InvoicePageClient from '@/components/layout/InvoicePageClient'
import ShareLinkButton from '@/components/layout/ShareLinkButton'
import IssuedPdfLink from '@/components/layout/IssuedPdfLink'
import DocumentHistory from '@/components/layout/DocumentHistory'
import ConvertDocumentButton from '@/components/layout/ConvertDocumentButton'
import MakeRecurringDialog from '@/components/recurring/MakeRecurringDialog'
import ClaudePaymentsNotice from '@/components/layout/ClaudePaymentsNotice'
import ClaudeClientNotice from '@/components/layout/ClaudeClientNotice'
import { calcTotals, formatDate } from '@/lib/utils/document'
import { toPublicSettings } from '@/lib/public-settings'
import SettingsMissing from '@/components/layout/SettingsMissing'
import Link from 'next/link'
import { Info, Repeat } from 'lucide-react'
import { isUuid } from '@/lib/auth'
import { getT } from '@/lib/i18n/server'
import { documentTitle } from '@/lib/page-title'
import type { DictKey } from '@/lib/i18n'
import type { RecurringSchedule } from '@/types'
import { coveredPeriods, planOf, scheduleState } from '@/lib/utils/recurring'

export const generateMetadata = documentTitle('invoice')

export default async function InvoiceDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) notFound()
  const supabase = await createClient()
  const { t, lang } = await getT()

  const [{ data: doc }, { data: settings }, { data: clients }, { data: catalogue }, { data: reminderLog }, { data: scheduleRow }] = await Promise.all([
    supabase.from('documents').select('*, document_items(*), payments(*)').eq('id', id).eq('type', 'invoice').maybeSingle().throwOnError(),
    supabase.from('settings').select('*').maybeSingle().throwOnError(),
    supabase.from('clients').select('*').order('name').order('id').throwOnError(),
    supabase.from('catalogue_items').select('*').eq('active', true).order('sort_order').order('id').throwOnError(),
    supabase.from('reminder_log').select('*').eq('document_id', id).order('sent_at', { ascending: false }).order('id').throwOnError(),
    supabase.from('recurring_schedules').select('*').eq('source_document_id', id).maybeSingle().throwOnError(),
  ])

  if (!doc) notFound()
  if (!settings) return <SettingsMissing />

  // An issued final invoice that deducts this one keeps that deduction: no credit note here
  // (create_credit_note refuses it, MI020) until the final invoice is cancelled.
  const { data: finalInvoice } = doc.final_invoice_id
    ? await supabase.from('documents').select('id, number, status').eq('id', doc.final_invoice_id).maybeSingle().throwOnError()
    : { data: null }
  const deductedOn = finalInvoice?.number && finalInvoice.status !== 'cancelled'
    ? { id: finalInvoice.id as string, number: finalInvoice.number as string }
    : null

  const schedule = (scheduleRow ?? null) as RecurringSchedule | null
  // The invoice the schedule really creates next (past periods its invoices already cover) and its
  // state, as the schedule list, its editor and list_recurring say.
  const schedulePlan = schedule && planOf(schedule, (await coveredPeriods(supabase, [schedule.id])).get(schedule.id) ?? [], doc)
  const scheduleStatus = schedule && schedulePlan && scheduleState(schedule, schedulePlan)
  const publicSettings = toPublicSettings(settings)
  const payments = doc.payments ?? []
  const docWithItems = { ...doc, items: doc.document_items ?? [], payments }
  const totals = calcTotals(
    doc.document_items ?? [],
    payments,
    doc.discount_type && doc.discount_value ? { type: doc.discount_type as 'percent' | 'fixed', value: doc.discount_value } : null,
    doc.tax_treatment,
  )

  const client = clients.find(c => c.id === doc.client_id)

  return (
    <div className="p-4 sm:p-8 max-w-4xl mx-auto space-y-6">
      <DocumentHeader
        backTo="/invoices"
        backLabel={t('documents.backToInvoices')}
        title={
          <>
            <h1 className="text-xl sm:text-2xl font-semibold truncate">{doc.number ?? <span className="text-neutral-500 dark:text-neutral-400">{t('common.draft')}</span>}</h1>
            {doc.issued_at && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('documents.issued', { date: formatDate(doc.issued_at, lang) })}</p>}
            {schedule && schedulePlan && (
              <Link href="/recurring" className="inline-flex items-center gap-1 max-w-sm text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors">
                <Repeat size={12} className="shrink-0" />
                {scheduleStatus === 'active'
                  ? <>
                      {t('recurring.templateBanner', { interval: t(`recurring.intervals.${schedule.interval}` as DictKey), date: formatDate(schedulePlan.date, lang) })}
                      {/* A price changed in this draft applies to that whole period */}
                      {!doc.number && `, ${t('recurring.nextFor', { start: formatDate(schedulePlan.period.start, lang), end: formatDate(schedulePlan.period.end, lang) })}`}
                    </>
                  : t(scheduleStatus === 'template_cancelled' ? 'recurring.templateBannerCancelled' : 'recurring.templateBannerInactive', { interval: t(`recurring.intervals.${schedule.interval}` as DictKey), status: t(`recurring.statuses.${scheduleStatus}` as DictKey) })}
              </Link>
            )}
          </>
        }
        info={
          <>
            <DocumentStatusBar document={doc} stopsSchedule={schedulePlan && !schedulePlan.ended ? schedule?.name : undefined} />
            {doc.pdf_path && <IssuedPdfLink documentId={doc.id} driveFileId={doc.drive_file_id} cancelled={!!doc.number && doc.status === 'cancelled'} />}
            {doc.number && <ShareLinkButton documentId={doc.id} number={doc.number} kind="invoice" invoiceKind={doc.invoice_kind} language={doc.language} initialToken={doc.share_token ?? null} driveReady={publicSettings.drive_configured} />}
          </>
        }
        actions={
          <>
            {doc.number && doc.status !== 'cancelled' && !deductedOn && <ConvertDocumentButton kind="credit_note" sourceId={doc.id} />}
            {doc.status !== 'cancelled' && !schedule && <MakeRecurringDialog invoiceId={doc.id} />}
            <DuplicateDocumentButton docId={doc.id} docType="invoice" backTo="/invoices" />
            <DeleteDocumentButton id={doc.id} backTo="/invoices" docNumber={doc.number} docType="invoice" isTemplate={!!schedule} />
          </>
        }
      />
      {doc.number && doc.status !== 'cancelled' && deductedOn && (
        <p className="flex items-start gap-2 text-sm text-neutral-500 dark:text-neutral-400">
          <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            {t('deposits.errors.deducted')}{' '}
            <Link href={`/invoices/${deductedOn.id}`} className="underline underline-offset-2 hover:text-neutral-700 dark:hover:text-neutral-200">
              {t('deposits.quote.openFinal', { number: deductedOn.number })}
            </Link>
          </span>
        </p>
      )}
      {/* Payments a Claude session changed hold the automatic reminders and Bookamat sync until
          confirmed here, also on a paid or cancelled invoice. */}
      {doc.mcp_payments_at && doc.number && <ClaudePaymentsNotice documentId={doc.id} kind="invoice" seenAt={doc.mcp_payments_at} clientHeld={!!client?.mcp_written_at} />}
      {/* So does a client Claude changed (the whole row is read: a database without the column has
          no mark), and the archive copy and the share link's recipient block wait too. */}
      {doc.number && client?.mcp_written_at && <ClaudeClientNotice clientId={client.id} kind="invoice" t={t} />}
      <InvoicePageClient
        type="invoice"
        settings={publicSettings}
        clients={clients}
        catalogue={catalogue}
        document={docWithItems}
        futureInvoices={doc.status !== 'cancelled' && !!schedule && scheduleStatus !== 'ended'}
        total={totals.total}
        payments={payments}
        currency={doc.currency ?? 'EUR'}
        bookamatConfigured={publicSettings.bookamat_configured}
        bookamatBookingId={doc.bookamat_booking_id ?? null}
        reminderSentAt={doc.reminder_sent_at ?? null}
        reminderLevel={doc.reminder_level ?? 0}
        reminderLog={reminderLog}
      />
      <DocumentHistory documentId={doc.id} currency={doc.currency ?? 'EUR'} />
    </div>
  )
}
