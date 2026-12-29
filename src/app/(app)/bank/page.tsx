import Link from 'next/link'
import { ArrowLeft, CircleHelp } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { getT } from '@/lib/i18n/server'
import { calcTotals, formatDate, roundCents } from '@/lib/utils/document'
import { isBookamatConfigured } from '@/lib/public-settings'
import StatementPage from '@/components/bank/StatementPage'
import { expenseOwnerOf } from '@/lib/expenses/owner'
import { GMAIL_READONLY_SCOPE } from '@/lib/google/reauth'
import { pdfReaderConfigured } from '@/lib/expenses/reader-config'
import { readUntil } from '@/lib/expenses/read-until'
import { isImportedPayment } from '@/lib/services/payments'
import type { OpenInvoice } from '@/lib/bank/match'
import { pageTitle } from '@/lib/page-title'

const INVOICE_COLS = 'id, number, date, due_date, tax_treatment, discount_type, discount_value, skonto_percent, skonto_days, reminder_level, reminder_log(level), clients(name, company), document_items(line_type, sort_order, quantity, unit_price, vat_rate, discount_type, discount_value), payments(date, amount, kind, import_ref)'

export const generateMetadata = pageTitle('statement.title')

// „Kontoauszug“ (PR 9a, decision D5): the bank statement once, its credits recorded on the
// invoices they pay („Einnahmen“), everything else booked straight into Bookamat („Ausgaben“,
// „Andere Gutschriften“). The page's explanations sit behind „Wie funktioniert das?“ (a <details>,
// server-rendered).
export default async function StatementRoute() {
  const supabase = await createClient()
  const { t, lang } = await getT()

  const [{ data: docs }, { data: closedDocs }, { data: refs }, { data: settings }, { data: lineBooked }] = await Promise.all([
    supabase.from('documents').select(INVOICE_COLS).eq('type', 'invoice').in('status', ['sent', 'overdue']).not('number', 'is', null).order('date').order('number').throwOnError(),
    // Paid invoices: a credit naming one is most likely recorded already (D3: the same statement
    // is imported here and in Bookmatic, and payments were entered by hand until now). A cancelled
    // one is not among them: its client may pay it under the reissued invoice's amount.
    supabase.from('documents').select('id, number').eq('type', 'invoice').eq('status', 'paid').not('number', 'is', null).order('date', { ascending: false }).order('number', { ascending: false }).limit(1000).throwOnError(),
    supabase.from('payments').select('import_ref').not('import_ref', 'is', null).throwOnError(),
    supabase.from('settings').select('bookamat_username, bookamat_api_key, bookamat_bank_account_id, bookamat_cost_account_id, quote_prefix, credit_note_prefix, owner_name, uid_number, iban, own_ibans, gmail_refresh_token, gmail_scopes, expenses_from').maybeSingle().throwOnError(),
    // Credits booked in Bookamat from this page (or being booked): no invoice payment any more
    supabase.from('bank_lines').select('line_key').gt('amount', 0).or('status.eq.booked,bookamat_pending.not.is.null').limit(5000).throwOnError(),
  ])

  // Oldest first (of one day the lowest number), so a client's repeated credits settle their
  // invoices in order.
  const invoices: OpenInvoice[] = docs.flatMap(d => {
    const totals = calcTotals(
      d.document_items ?? [],
      d.payments ?? [],
      d.discount_type && d.discount_value ? { type: d.discount_type as 'percent' | 'fixed', value: d.discount_value } : null,
      d.tax_treatment,
    )
    if (!d.number || totals.balance_due <= 0.005) return []
    // PostgREST types the to-one relation as an array; at runtime it is a single row.
    const client = (Array.isArray(d.clients) ? d.clients[0] : d.clients) as { name: string; company: string | null } | null | undefined
    return [{
      id: d.id,
      number: d.number,
      clientName: client?.name ?? '',
      clientCompany: client?.company ?? null,
      date: d.date,
      dueDate: d.due_date ?? null,
      total: totals.total,
      paid: totals.total_paid,
      balance: roundCents(totals.balance_due),
      skontoPercent: d.skonto_percent ?? null,
      skontoDays: d.skonto_days ?? null,
      taxTreatment: d.tax_treatment ?? null,
      payments: (d.payments ?? []).filter((p: { kind: string }) => p.kind === 'payment')
        .map((p: { date: string; amount: number; import_ref: string | null }) => ({ date: p.date, amount: Number(p.amount), imported: isImportedPayment(p) })),
      // From the reminder history: reminder_level goes back to 0 when the due date is extended
      // (20261107_dunning.sql), the reminders that went out stay in reminder_log.
      reminderLevel: Math.max(d.reminder_level ?? 0, ...(d.reminder_log ?? []).map((r: { level: number | null }) => r.level ?? 0)),
    }]
  })
  // The Skonto, fee and bank-charge rows of a transaction carry its id with a suffix; any of them marks it imported.
  const importedRefs = [...new Set(refs.map(r => (r.import_ref as string).replace(/:(?:skonto|fee|bankfees)$/, '')))]
  const lineBookedRefs = (lineBooked as { line_key: string }[]).map(l => l.line_key)
  const bookamatConfigured = !!settings && isBookamatConfigured(settings)
  // Receipts from Gmail (PR 9b): whether Mado may read Gmail, whether Claude can read what it
  // finds, and from when it searches by itself — booleans and a date; the token and the key stay here.
  // The same key lets Claude suggest a line's accounts (PR 9c „KI fragen“).
  const claude = pdfReaderConfigured()
  const gmail = {
    read: !!settings?.gmail_refresh_token && (settings.gmail_scopes ?? '').split(/\s+/).includes(GMAIL_READONLY_SCOPE),
    reader: claude,
    switchFrom: (settings?.expenses_from as string | null | undefined) ?? null,
  }
  // The help's note on the switch-over: its date, else — with Gmail to read — that Mado searches
  // only on „In Gmail suchen“ until there is one
  const switchNote = gmail.switchFrom ? t('statement.switchFrom', { date: formatDate(gmail.switchFrom, lang) }) : gmail.read ? t('expenses.gmailAutoHint') : null

  return (
    <div className="p-4 sm:p-8 max-w-5xl mx-auto space-y-6">
      <div className="relative">
        <div className="flex items-start gap-3 min-[360px]:pr-44 sm:pr-56">
          <Link href="/invoices" aria-label={t('bankImport.backToInvoices')} className="h-11 w-11 -m-3.5 mt-[-0.5rem] inline-flex items-center justify-center rounded-md text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors shrink-0">
            <ArrowLeft size={16} />
          </Link>
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-semibold">{t('statement.title')}</h1>
          </div>
        </div>
        {/* „Wie funktioniert das?“: on the right of the title, below it on the narrowest phones; open,
            a card under the header */}
        <details className="group">
          <summary className="absolute right-0 top-1 max-[359px]:static max-[359px]:mt-3 list-none cursor-pointer inline-flex items-center gap-1.5 text-sm text-neutral-500 dark:text-neutral-400 underline underline-offset-4 hover:text-neutral-700 dark:hover:text-neutral-200 group-open:text-neutral-700 dark:group-open:text-neutral-200 [&::-webkit-details-marker]:hidden">
            <CircleHelp size={16} aria-hidden /> {t('statement.howLink')}
          </summary>
          <div className="mt-4 rounded-xl border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-4 text-sm">
            <p className="font-medium mb-2">{t('statement.howLink')}</p>
            <ul className="list-disc pl-5 space-y-1 text-neutral-600 dark:text-neutral-300">
              <li>{t('statement.intro')}</li>
              {switchNote && <li>{switchNote}</li>}
              <li>{t('statement.how.groups')}</li>
              <li>{t('expenses.bookHint')}</li>
              {/* „Belege ablegen“ only where the strip reads PDFs (Claude's reader, a switch-over date) */}
              {claude && gmail.switchFrom && (
                <li>
                  <span className="hidden pointer-fine:inline">{t('statement.how.drop')}</span>
                  <span className="pointer-fine:hidden">{t('statement.how.dropTouch')}</span>
                </li>
              )}
            </ul>
          </div>
        </details>
      </div>
      <StatementPage
        invoices={invoices}
        importedRefs={importedRefs}
        bookamatConfigured={bookamatConfigured}
        owner={expenseOwnerOf(settings ?? {})}
        lineBookedRefs={lineBookedRefs}
        gmail={gmail}
        claude={claude}
        readUntil={await readUntil(supabase, settings)}
        otherPrefixes={[settings?.quote_prefix ?? 'A', settings?.credit_note_prefix ?? 'G']}
        closedInvoices={[
          ...(closedDocs as { id: string; number: string }[]),
          // Sent but settled (a credit note applied in full): no longer open either.
          ...docs.filter(d => d.number && !invoices.some(i => i.id === d.id)).map(d => ({ id: d.id, number: d.number as string })),
        ]}
      />
    </div>
  )
}
