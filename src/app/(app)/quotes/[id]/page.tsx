import { createClient } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import DocumentBuilder from '@/components/forms/DocumentBuilder'
import DocumentHeader from '@/components/layout/DocumentHeader'
import DocumentStatusBar from '@/components/layout/DocumentStatusBar'
import ShareLinkButton from '@/components/layout/ShareLinkButton'
import IssuedPdfLink from '@/components/layout/IssuedPdfLink'
import DocumentHistory from '@/components/layout/DocumentHistory'
import DuplicateDocumentButton from '@/components/layout/DuplicateDocumentButton'
import DeleteDocumentButton from '@/components/layout/DeleteDocumentButton'
import ClaudeClientNotice from '@/components/layout/ClaudeClientNotice'
import { toPublicSettings } from '@/lib/public-settings'
import SettingsMissing from '@/components/layout/SettingsMissing'
import { formatDate } from '@/lib/utils/document'
import { isUuid } from '@/lib/auth'
import { getT } from '@/lib/i18n/server'
import MarkResponsesRead from './MarkResponsesRead'
import { QuoteDepositList, QuoteInvoicingActions } from './QuoteDeposits'
import { documentTitle } from '@/lib/page-title'

export const generateMetadata = documentTitle('quote')

export default async function QuoteDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) notFound()
  const supabase = await createClient()
  const { t, lang } = await getT()

  const [{ data: doc }, { data: settings }, { data: clients }, { data: catalogue }, { count: unreadResponses }] = await Promise.all([
    supabase.from('documents').select('*, document_items(*), payments(*)').eq('id', id).eq('type', 'quote').maybeSingle().throwOnError(),
    supabase.from('settings').select('*').maybeSingle().throwOnError(),
    supabase.from('clients').select('*').order('name').order('id').throwOnError(),
    supabase.from('catalogue_items').select('*').eq('active', true).order('sort_order').order('id').throwOnError(),
    supabase.from('document_events').select('id', { count: 'exact', head: true }).eq('document_id', id).eq('type', 'portal_responded').is('read_at', null).throwOnError(),
  ])

  if (!doc) notFound()
  if (!settings) return <SettingsMissing />

  const publicSettings = toPublicSettings(settings)
  const docWithItems = { ...doc, items: doc.document_items ?? [], payments: doc.payments ?? [] }
  const client = clients.find(c => c.id === doc.client_id)

  return (
    <div className="p-4 sm:p-8 max-w-4xl mx-auto space-y-6">
      <DocumentHeader
        backTo="/quotes"
        backLabel={t('documents.backToQuotes')}
        title={
          <>
            <h1 className="text-xl sm:text-2xl font-semibold truncate">{doc.number ?? <span className="text-neutral-500 dark:text-neutral-400">{t('common.draft')}</span>}</h1>
            {doc.issued_at && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('documents.issued', { date: formatDate(doc.issued_at, lang) })}</p>}
          </>
        }
        info={
          <>
            <DocumentStatusBar document={doc} />
            {doc.pdf_path && <IssuedPdfLink documentId={doc.id} driveFileId={doc.drive_file_id} cancelled={!!doc.number && doc.status === 'cancelled'} />}
            {doc.number && <ShareLinkButton documentId={doc.id} number={doc.number} kind="quote" language={doc.language} initialToken={doc.share_token ?? null} driveReady={publicSettings.drive_configured} />}
          </>
        }
        actions={
          <>
            {/* Once converted, the quote links to its invoice instead of offering a second conversion. */}
            <QuoteInvoicingActions quote={doc} />
            <DuplicateDocumentButton docId={doc.id} docType="quote" backTo="/quotes" />
            <DeleteDocumentButton id={doc.id} backTo="/quotes" docNumber={doc.number} docType="quote" />
          </>
        }
      />
      {/* A client Claude changed: no archive copy is made from it and the share link leaves out the
          recipient block until it is saved. */}
      {doc.number && client?.mcp_written_at && <ClaudeClientNotice clientId={client.id} kind="quote" t={t} />}
      <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 sm:p-6">
        <DocumentBuilder
          type="quote"
          settings={publicSettings}
          clients={clients}
          catalogue={catalogue}
          document={docWithItems}
        />
      </div>
      <QuoteDepositList quote={doc} />
      <DocumentHistory documentId={doc.id} currency={doc.currency ?? 'EUR'} />
      {!!unreadResponses && <MarkResponsesRead documentId={doc.id} />}
    </div>
  )
}
