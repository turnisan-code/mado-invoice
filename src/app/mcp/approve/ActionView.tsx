// The stored preview and outcome of an action, as the owner reads them before and after approving.
// Everything comes from the mcp_actions row the server wrote; text in it (client names, addresses,
// subjects, bodies) is shown as text, never as markup.
import { Fragment } from 'react'
import { AlertTriangle, ChevronDown, Eye, Paperclip } from 'lucide-react'
import type { TFn, UiLang } from '@/lib/i18n'
import { StatusBadge } from '@/components/lists/StatusBadge'
import { errorText, isWorded, word, type Worded } from '@/lib/mcp/actions/words'
import type { ActionState } from '@/lib/mcp/confirm'
import { formatDate, formatMoney } from '@/lib/utils/document'
import type { McpAction } from '@/types'
import AttachBeleg from './AttachBeleg'

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {})
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const strings = (v: unknown): string[] => list(v).map(text).filter(Boolean)
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v) || 0)

const BADGE: Record<ActionState, string> = {
  pending: 'sent', running: 'paused', unknown: 'partially_paid', done: 'paid', failed: 'overdue', rejected: 'cancelled', expired: 'draft',
}

export function StateBadge({ state, t }: { state: ActionState; t: TFn }) {
  return <StatusBadge status={BADGE[state]} label={t(`mcp.approve.status.${state}`)} />
}

export function wordedList(t: TFn, lang: UiLang, value: unknown): string[] {
  return list(value).filter(isWorded).map(w => word(t, lang, w as Worded))
}

const cardCls = 'rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900'
const labelCls = 'text-xs text-neutral-500 dark:text-neutral-400'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-1 py-1.5 text-sm">
      <dt className={labelCls + ' pt-0.5'}>{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

function DocLine({ d, t, lang, expected }: { d: Obj; t: TFn; lang: UiLang; expected?: boolean }) {
  const currency = text(d.currency) || 'EUR'
  const number = text(expected ? d.expected_number : d.number)
  return (
    <li className="py-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
      <div className="min-w-0">
        <a href={text(d.app_url)} className="font-medium underline-offset-2 hover:underline">{number || t('mcp.approve.preview.draft')}</a>
        {d.type ? <span className="text-neutral-500 dark:text-neutral-400"> · {t(`mcp.approve.types.${text(d.type) as 'invoice'}`)}</span> : null}
        <div className="text-neutral-600 dark:text-neutral-300 truncate">{text(obj(d.client).name ?? d.client)}</div>
      </div>
      <div className="text-right tabular-nums">
        {d.gross !== undefined && <div className="font-medium">{formatMoney(num(d.gross), currency, lang)}</div>}
        {d.issue_date ? (
          <div className={labelCls}>
            {formatDate(text(d.issue_date), lang)}{d.due_date ? ` → ${formatDate(text(d.due_date), lang)}` : ''}
          </div>
        ) : null}
      </div>
    </li>
  )
}

// Addresses not on the client record, or on it but never emailed from Mado, stand out.
function Addresses({ values, foreign, unconfirmed, t }: { values: string[]; foreign: string[]; unconfirmed: string[]; t: TFn }) {
  const strange = new Set(foreign.map(a => a.toLowerCase()))
  const fresh = new Set(unconfirmed.map(a => a.toLowerCase()))
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-1">
      {values.map(a => {
        const hint = strange.has(a.toLowerCase()) ? t('mcp.approve.preview.notOnRecord') : fresh.has(a.toLowerCase()) ? t('mcp.approve.preview.firstEmail') : null
        return (
          <span key={a} className={hint ? 'font-medium text-amber-700 dark:text-amber-400' : ''}>
            {a}{hint && <span className="ml-1 text-xs font-normal">({hint})</span>}
          </span>
        )
      })}
    </span>
  )
}

function EmailBlock({ email, t }: { email: Obj; t: TFn }) {
  const marks = { foreign: strings(email.foreign), unconfirmed: strings(email.unconfirmed), t }
  const body = text(email.body)
  return (
    <section className={cardCls + ' p-4 sm:p-5'}>
      <h3 className="text-sm font-semibold mb-1">{t('mcp.approve.preview.email')}</h3>
      <dl className="divide-y divide-neutral-100 dark:divide-neutral-800">
        {email.from ? <Field label={t('mcp.approve.preview.from')}>{text(email.from)}</Field> : null}
        <Field label={t('mcp.approve.preview.to')}><Addresses values={strings(email.to)} {...marks} /></Field>
        {strings(email.cc).length > 0 && <Field label={t('mcp.approve.preview.cc')}><Addresses values={strings(email.cc)} {...marks} /></Field>}
        {strings(email.bcc).length > 0 && <Field label={t('mcp.approve.preview.bcc')}><Addresses values={strings(email.bcc)} {...marks} /></Field>}
        {email.subject !== undefined && <Field label={t('mcp.approve.preview.subject')}>{text(email.subject)}</Field>}
        {strings(email.attachments).length > 0 && <Field label={t('mcp.approve.preview.attachments')}>{strings(email.attachments).join(', ')}</Field>}
      </dl>
      {body && (
        <div className="mt-3">
          <div className={labelCls + ' mb-1'}>{t('mcp.approve.preview.text')}</div>
          <pre className="whitespace-pre-wrap break-words font-sans text-sm rounded-lg bg-neutral-50 dark:bg-neutral-950 border border-neutral-100 dark:border-neutral-800 p-3 max-h-96 overflow-y-auto">{body}</pre>
        </div>
      )}
    </section>
  )
}

function Documents({ docs, t, lang, expected }: { docs: unknown[]; t: TFn; lang: UiLang; expected?: boolean }) {
  return (
    <section className={cardCls + ' px-4 sm:px-5 py-2'}>
      <h3 className="text-sm font-semibold pt-2">{t(docs.length > 1 ? 'mcp.approve.preview.documents' : 'mcp.approve.preview.document')}</h3>
      <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
        {docs.map((d, i) => <DocLine key={text(obj(d).id) || i} d={obj(d)} t={t} lang={lang} expected={expected} />)}
      </ul>
    </section>
  )
}

function Figures({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="divide-y divide-neutral-100 dark:divide-neutral-800">
      {rows.map(([label, value]) => <Field key={label} label={label}><span className="tabular-nums">{value}</span></Field>)}
    </dl>
  )
}

// ─── A batch of statement lines (9d) ───────────────────────────────────────

const accountName = (a: unknown) => {
  const acc = obj(a)
  return acc.id == null ? '' : `${text(acc.name) || '—'} (#${num(acc.id)})`
}

// The Beleg's mark on a line's compact row
function belegMark(beleg: Obj, t: TFn): string {
  if (beleg.state === 'attached') return t('mcp.approve.expenses.markReceipt')
  if (beleg.state === 'owner_none') return t('mcp.approve.expenses.markOwnerNone')
  return t('mcp.approve.expenses.markNotNeeded')
}

function sourceText(source: Obj, t: TFn, lang: UiLang): string {
  switch (source.kind) {
    case 'rule': {
      const pick = source.pick === 'owner' ? t('mcp.approve.expenses.sourcePickOwner') : source.pick === 'address' ? t('mcp.approve.expenses.sourcePickAddress') : ''
      return t('mcp.approve.expenses.sourceRule', { name: text(source.name) }) + (pick ? ` · ${pick}` : '')
    }
    case 'fixed':
      return [t('mcp.approve.expenses.sourceFixed'), text(source.reasoning)].filter(Boolean).join(': ')
    case 'ai': {
      const about = [text(source.model), source.at ? formatDate(text(source.at).slice(0, 10), lang) : ''].filter(Boolean).join(', ')
      return `${t('mcp.approve.expenses.sourceAi')}${about ? ` (${about})` : ''}${source.reasoning ? `: ${text(source.reasoning)}` : ''}`
    }
    case 'phone':
      return t('mcp.approve.expenses.sourcePhone')
    default:
      return t('mcp.approve.expenses.sourceOwner')
  }
}

function BelegField({ id, beleg, t }: { id: string; beleg: Obj; t: TFn }) {
  if (beleg.state !== 'attached') {
    return <>{t(beleg.state === 'owner_none' ? 'mcp.approve.expenses.receiptOwnerNone' : 'mcp.approve.expenses.receiptNotNeeded')}</>
  }
  const name = text(beleg.name) || t('expenses.receipt')
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <Paperclip size={12} aria-hidden="true" /> <span className="break-all">{name}</span>
      <span className={labelCls}>· {beleg.from === 'gmail' ? t('expenses.gmailTag') : t('mcp.approve.expenses.uploaded')}</span>
      {/* The line's own Beleg, as „Ansehen“ on the bank page opens it (the owner's session) */}
      <a href={`/api/bank-lines/${id}/receipt`} target="_blank" rel="noopener noreferrer"
        aria-label={t('expenses.receiptViewOf', { file: name })}
        className="inline-flex items-center gap-1 underline underline-offset-2">
        <Eye size={12} aria-hidden="true" /> {t('expenses.receiptView')}
      </a>
      {beleg.required === true && <span className={'block w-full ' + labelCls}>{t('mcp.approve.expenses.receiptRequired')}</span>}
    </span>
  )
}

// One amount line as it will be posted: the accounts by name (and id), rate and business shares
// Bookamat's percentages ('20.00') as the owner reads them (20 %)
const percent = (v: unknown, lang: UiLang) => {
  const n = Number(text(v))
  return Number.isFinite(n) && text(v) !== '' ? `${n.toLocaleString(lang === 'de' ? 'de-AT' : 'en-GB', { maximumFractionDigits: 2 })} %` : text(v)
}

function AmountLine({ a, n, many, t, lang }: { a: Obj; n: number; many: boolean; t: TFn; lang: UiLang }) {
  const share = (v: unknown) => (v == null || v === '' ? t('mcp.approve.expenses.accountDefault') : percent(v, lang))
  const rows: [string, string][] = [
    [many ? t('mcp.approve.expenses.amountLine', { n }) : t('mcp.approve.expenses.gross'), formatMoney(Math.abs(num(a.amount)), 'EUR', lang)],
    [t('expenses.costAccount'), accountName(a.costAccount)],
    [t('expenses.taxAccount'), a.taxAccount ? accountName(a.taxAccount) : t('mcp.approve.expenses.noTaxAccount')],
    [t('mcp.approve.expenses.bankAccount'), accountName(a.bankAccount)],
    [t('expenses.rate'), percent(a.rate, lang)],
    [t('expenses.baAmount'), share(a.baAmount)],
    [t('expenses.baTax'), share(a.baTax)],
  ]
  return <Figures rows={rows} />
}

// One line: a compact row for the phone (date, payee, amount, Steuerkonto, Beleg mark); tapped, the
// booking as it will be posted (9d spec §3 „In Mado“). Everything is stored text, shown as text.
function ExpenseLine({ line, t, lang }: { line: Obj; t: TFn; lang: UiLang }) {
  const id = text(line.id)
  const amounts = list(line.amounts).map(obj)
  const first = obj(amounts[0]?.costAccount)
  const beleg = obj(line.beleg)
  const acknowledged = list(line.acknowledged).map(obj)
  const notes = strings(line.notes)
  const dates: [string, string][] = [
    [t('expenses.title'), text(line.title)],
    [t('expenses.bookingDate'), formatDate(text(line.bookingDate), lang)],
    ...(line.invoiceDate ? [[t('expenses.invoiceDate'), formatDate(text(line.invoiceDate), lang)] as [string, string]] : []),
    ...(line.deliveryDate ? [[t('expenses.deliveryDate'), formatDate(text(line.deliveryDate), lang)] as [string, string]] : []),
    ...(text(line.description) ? [[t('expenses.description'), text(line.description)] as [string, string]] : []),
    [t('mcp.approve.expenses.purpose'), text(line.purpose)],
  ]
  return (
    <li>
      <details className="group">
        <summary className="flex items-center gap-2 py-2.5 min-h-11 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline justify-between gap-3 text-sm">
              <span className="font-medium truncate">{text(line.payee) || '—'}</span>
              <span className="tabular-nums whitespace-nowrap">{formatMoney(num(line.amount), 'EUR', lang)}</span>
            </span>
            <span className={labelCls + ' flex flex-wrap gap-x-1.5'}>
              <span>{formatDate(text(line.date), lang)}</span>
              <span className="truncate max-w-full">· {text(first.name) || `#${num(first.id)}`}{amounts.length > 1 ? ` +${amounts.length - 1}` : ''}</span>
              <span className={beleg.state === 'attached' ? 'inline-flex items-center gap-0.5' : ''}>
                · {beleg.state === 'attached' && <Paperclip size={10} aria-hidden="true" />}{belegMark(beleg, t)}
              </span>
            </span>
          </span>
          <ChevronDown size={16} aria-hidden="true" className="shrink-0 text-neutral-500 transition-transform group-open:rotate-180" />
        </summary>
        <div className="pb-3 space-y-2">
          <dl className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {dates.map(([label, value]) => <Field key={label} label={label}>{value}</Field>)}
          </dl>
          {amounts.map((a, i) => (
            <div key={i} className="rounded-lg border border-neutral-100 dark:border-neutral-800 px-3">
              <AmountLine a={a} n={i + 1} many={amounts.length > 1} t={t} lang={lang} />
            </div>
          ))}
          <dl className="divide-y divide-neutral-100 dark:divide-neutral-800">
            <Field label={t('expenses.country')}>{text(line.country) || '—'}</Field>
            <Field label={t('expenses.vatin')}>{text(line.vatin) || '—'}</Field>
            <Field label={t('mcp.approve.expenses.source')}>{sourceText(obj(line.source), t, lang)}</Field>
            <Field label={t('expenses.receipt')}><BelegField id={id} beleg={beleg} t={t} /></Field>
            {acknowledged.length > 0 && (
              <Field label={t('mcp.approve.expenses.acknowledged')}>
                <ul className="space-y-0.5">
                  {acknowledged.map(b => (
                    <li key={num(b.id)} className="tabular-nums">
                      #{num(b.id)}
                      {b.date ? ` · ${formatDate(text(b.date), lang)}` : ''}
                      {b.amount != null ? ` · ${formatMoney(num(b.amount), 'EUR', lang)}` : ''}
                      {b.title ? ` · ${text(b.title)}` : ''}
                    </li>
                  ))}
                </ul>
              </Field>
            )}
            {notes.length > 0 && (
              <Field label={t('mcp.approve.expenses.notes')}>
                <ul className="list-disc pl-4 space-y-0.5">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
              </Field>
            )}
          </dl>
        </div>
      </details>
    </li>
  )
}

function ExpenseBatch({ p, t, lang }: { p: Obj; t: TFn; lang: UiLang }) {
  const lines = list(p.lines).map(obj)
  const years = list(p.years).map(text).filter(Boolean)
  return (
    <>
      <section className={cardCls + ' px-4 sm:px-5 py-2'}>
        <Figures rows={[
          [t('mcp.approve.expenses.lines'), String(lines.length)],
          [t('mcp.approve.expenses.total'), formatMoney(num(p.total), 'EUR', lang)],
          [t(years.length > 1 ? 'mcp.approve.expenses.years' : 'mcp.approve.expenses.year'), years.join(', ')],
        ]} />
      </section>
      <section className={cardCls + ' px-4 sm:px-5 py-2'}>
        <h3 className="text-sm font-semibold pt-2">{t('mcp.approve.expenses.lines')}</h3>
        <p className={labelCls}>{t('mcp.approve.expenses.tapHint')}</p>
        <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
          {lines.map((line, i) => <ExpenseLine key={text(line.id) || i} line={line} t={t} lang={lang} />)}
        </ul>
      </section>
    </>
  )
}

// What came of each line of a batch, with the line as the card showed it
function ExpenseOutcomes({ data, preview, t, lang }: { data: Obj; preview: Obj; t: TFn; lang: UiLang }) {
  const shown = new Map(list(preview.lines).map(obj).map(l => [text(l.id), l]))
  return (
    <ul className="divide-y divide-green-200/70 dark:divide-green-900/70">
      {list(data.lines).map(obj).map(o => {
        const line = shown.get(text(o.id)) ?? {}
        const booked = o.status === 'booked'
        return (
          <li key={text(o.id)} className="py-1.5">
            <span className="flex items-baseline justify-between gap-3">
              <span className="truncate">{formatDate(text(line.date), lang)} · {text(line.payee) || text(o.id)}</span>
              <span className="tabular-nums whitespace-nowrap">{line.amount != null ? formatMoney(num(line.amount), 'EUR', lang) : ''}</span>
            </span>
            {booked
              ? (
                <span className="block">
                  {t('mcp.approve.expenses.booked', { id: text(o.booking_id), year: num(o.year) })}
                  {o.recovered === true && <span className={labelCls}> · {t('mcp.approve.expenses.recovered')}</span>}
                  {o.receipt_error ? <span className="block text-amber-800 dark:text-amber-300">{text(o.receipt_error)}</span> : null}
                  {/* Its Beleg attached here: „Kontoauszug“ without the statement's file lists only open lines (9d review) */}
                  {o.receipt_error ? <AttachBeleg lineId={text(o.id)} /> : null}
                </span>
              )
              : o.status === 'unsettled'
                // Bookamat may have it: never shown as not booked (UNSETTLED_CODES)
                ? (
                  <span className="block text-amber-800 dark:text-amber-300">
                    {t('mcp.approve.expenses.unsettled')}: {text(o.reason)}
                  </span>
                )
                : (
                  <span className="block text-red-800 dark:text-red-300">
                    {t('mcp.approve.expenses.notBooked')}: {text(o.reason)}
                  </span>
                )}
          </li>
        )
      })}
    </ul>
  )
}

// What approving would do, per kind.
export function ActionPreview({ row, t, lang }: { row: Pick<McpAction, 'kind' | 'preview'>; t: TFn; lang: UiLang }) {
  const p = obj(row.preview)
  const money = (v: unknown, currency?: unknown) => formatMoney(num(v), text(currency) || 'EUR', lang)
  switch (row.kind) {
    case 'issue':
      return <Documents docs={list(p.documents)} t={t} lang={lang} expected />
    case 'issue_and_send':
      return <><Documents docs={list(p.documents)} t={t} lang={lang} expected /><EmailBlock email={obj(p.email)} t={t} /></>
    case 'send_email':
      return <><Documents docs={[p.document]} t={t} lang={lang} /><EmailBlock email={obj(p.email)} t={t} /></>
    case 'send_reminder': {
      const inv = obj(p.invoice)
      const f = obj(p.figures)
      const rows: [string, string][] = [
        [t('mcp.approve.preview.reminder'), `${text(p.title)} · ${t('mcp.approve.preview.level', { level: num(p.level) })}`],
        [t('mcp.approve.preview.balance'), money(f.balance, inv.currency)],
      ]
      if (num(f.fee) > 0) rows.push([t('mcp.approve.preview.fee'), money(f.fee, inv.currency)])
      if (num(f.interest) > 0) rows.push([t('mcp.approve.preview.interest'), money(f.interest, inv.currency)])
      rows.push([t('mcp.approve.preview.totalDue'), money(f.total_due, inv.currency)])
      if (f.new_deadline) rows.push([t('mcp.approve.preview.newDeadline'), formatDate(text(f.new_deadline), lang)])
      return (
        <>
          <Documents docs={[{ ...inv, type: 'invoice' }]} t={t} lang={lang} />
          <section className={cardCls + ' px-4 sm:px-5 py-2'}><Figures rows={rows} /></section>
          {p.mode === 'gmail'
            ? <EmailBlock email={obj(p.email)} t={t} />
            : <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('mcp.approve.preview.recordedOnly')}</p>}
        </>
      )
    }
    case 'storno': {
      const inv = obj(p.invoice)
      const cn = obj(p.credit_note)
      const rows: [string, string][] = [
        [t('mcp.approve.preview.creditNote'), `${text(cn.expected_number)} · ${formatDate(text(cn.date), lang)}`],
        [t('mcp.approve.preview.amount'), money(cn.amount, inv.currency)],
        [t('mcp.approve.preview.applied'), money(cn.applied, inv.currency)],
      ]
      if (num(cn.refund) > 0) rows.push([t('mcp.approve.preview.refund'), money(cn.refund, inv.currency)])
      if (p.reason) rows.push([t('mcp.approve.preview.reason'), text(p.reason)])
      return (
        <>
          <Documents docs={[{ ...inv, type: 'invoice', gross: inv.total }]} t={t} lang={lang} />
          <section className={cardCls + ' px-4 sm:px-5 py-2'}><Figures rows={rows} /></section>
        </>
      )
    }
    case 'cancel':
      return <Documents docs={[p.document]} t={t} lang={lang} />
    case 'delete': {
      const target = obj(p.target)
      if (target.kind === 'draft') return <Documents docs={[target]} t={t} lang={lang} />
      return (
        <section className={cardCls + ' px-4 sm:px-5 py-2'}>
          <Figures rows={[
            ...(target.project ? [[t('mcp.approve.preview.project'), text(target.project)] as [string, string]] : []),
            [t('mcp.approve.preview.client'), text(target.client)],
          ]} />
        </section>
      )
    }
    case 'bookamat_sync': {
      const doc = obj(p.document)
      const bookings = list(p.bookings).map(obj)
      const accounts = obj(p.accounts)
      const account = (v: unknown) => (v == null || v === '' ? t('mcp.approve.preview.accountMissing') : `#${text(v)}`)
      const accountRows: [string, string][] = p.accounts ? [
        [t('mcp.approve.preview.accountBank'), account(accounts.bank)],
        ...('cash' in accounts ? [[t('mcp.approve.preview.accountCash'), account(accounts.cash)] as [string, string]] : []),
        [t('mcp.approve.preview.accountIncome'), account(accounts.income)],
        ...list(accounts.vat).map(obj).map(v => [t('mcp.approve.preview.accountVat', { rate: num(v.rate) }), account(v.account)] as [string, string]),
      ] : []
      return (
        <>
          <Documents docs={[{ ...doc, gross: doc.total }]} t={t} lang={lang} />
          <section className={cardCls + ' px-4 sm:px-5 py-2'}>
            <h3 className="text-sm font-semibold pt-2">{t('mcp.approve.preview.bookings')}</h3>
            <ul className="divide-y divide-neutral-100 dark:divide-neutral-800 text-sm">
              {bookings.map(b => (
                <li key={`${num(b.year)}-${text(b.kind)}-${text(b.paymentId)}-${text(b.date)}`} className="py-2 flex justify-between gap-3">
                  <span>
                    {num(b.year)} · {t('mcp.approve.preview.bookingDate')} {formatDate(text(b.date), lang)}
                    {num(b.part) > 0 && <span className={'block ' + labelCls}>{t('mcp.approve.preview.part', { part: num(b.part) })}</span>}
                  </span>
                  <span className="tabular-nums text-right">
                    {money(b.kind === 'refund' ? -num(b.amount) : b.amount)}
                    {num(b.cash) > 0 && <span className={'block ' + labelCls}>{t('mcp.approve.preview.cash', { amount: money(b.cash) })}</span>}
                  </span>
                </li>
              ))}
            </ul>
            {num(p.fees) > 0 && <Figures rows={[[t('mcp.approve.preview.fees'), money(p.fees)]]} />}
          </section>
          {accountRows.length > 0 && (
            <section className={cardCls + ' px-4 sm:px-5 py-2'}>
              <h3 className="text-sm font-semibold pt-2">{t('mcp.approve.preview.accounts')}</h3>
              <Figures rows={accountRows} />
            </section>
          )}
        </>
      )
    }
    case 'book_expenses':
      return <ExpenseBatch p={p} t={t} lang={lang} />
  }
}

export function Notices({ items, t }: { items: string[]; t: TFn }) {
  if (!items.length) return null
  return (
    <section role="note" className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">
      <h3 className="font-medium flex items-center gap-1.5 mb-1"><AlertTriangle size={14} aria-hidden="true" /> {t('mcp.approve.noticesHeading')}</h3>
      <ul className="list-disc pl-5 space-y-1">
        {items.map((item, i) => <li key={i}>{item}</li>)}
      </ul>
    </section>
  )
}

// What came of it: the result lines in the owner's language, with links to what was made (a
// batch of statement lines: each line's outcome, and the statement page).
export function ActionResult({ row, state, t, lang }: { row: Pick<McpAction, 'kind' | 'preview' | 'result' | 'error'>; state: ActionState; t: TFn; lang: UiLang }) {
  if (state === 'failed') {
    return (
      <section role="alert" className="rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-800 dark:text-red-300">
        <h3 className="font-medium mb-1">{t('mcp.approve.failedHeading')}</h3>
        <p>{errorText(t, lang, row.error)}</p>
      </section>
    )
  }
  if (state !== 'done') return null
  const data = obj(obj(row.result).data)
  const lines = wordedList(t, lang, data.report)
  const links = [
    ...list(data.issued).map(obj).map(d => ({ href: text(d.app_url), pdf: text(d.pdf_url), label: text(d.number) })),
    ...(data.credit_note_id ? [{ href: text(data.app_url), pdf: text(data.pdf_url), label: text(data.number) }] : []),
  ].filter(l => l.href)
  return (
    <section className="rounded-xl border border-green-200 dark:border-green-900 bg-green-50 dark:bg-green-950/30 px-4 py-3 text-sm text-green-900 dark:text-green-200 space-y-2">
      <h3 className="font-medium">{t('mcp.approve.doneHeading')}</h3>
      <ul className="space-y-1">{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
      {row.kind === 'book_expenses' && (
        <>
          <ExpenseOutcomes data={data} preview={obj(row.preview)} t={t} lang={lang} />
          {data.statement_url ? (
            <p><a href={text(data.statement_url)} className="underline underline-offset-2">{t('mcp.approve.expenses.statementLink')}</a></p>
          ) : null}
        </>
      )}
      {links.length > 0 && (
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          {links.map(l => (
            <Fragment key={l.href}>
              <a href={l.href} className="underline underline-offset-2">{t('mcp.approve.open')} {l.label}</a>
              {l.pdf && <a href={l.pdf} target="_blank" rel="noopener" className="underline underline-offset-2">{t('mcp.approve.openPdf')}</a>}
            </Fragment>
          ))}
        </p>
      )}
    </section>
  )
}
