'use client'

// „Als Buchungsregel speichern“ (PR 9c): the Buchungsregel a statement line would make
// (lib/expenses/rule-from-row.ts ruleFromRow — what the row books now, the payee as its name and
// keyword), for the owner to check and change before it is saved (POST /api/booking-rules). The
// accounts by their Bookamat title, as the „Buchungsregeln“ page names them (decision D7). What
// keeps it from being saved is named field by field; a keyword shorter than four characters is
// warned about, and the panel says how many of the page's other open lines the keywords fit too.
// Once the row would draft another rule (its fields, its split, Claude's answer, its receipt
// changed), the panel says so and „Neu laden“ drafts it again.
import { useEffect, useRef, useState, type Ref } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useT } from '@/lib/i18n/client'
import { n, type DictKey } from '@/lib/i18n'
import type { BookamatAccounts, EasybankTransaction } from '@/lib/expenses/types'
import {
  keywordMatches, ruleDraftProblems, shortKeywords, MAX_KEYWORDS, SHORT_KEYWORD, TEXT_MAX,
  type RuleDraft, type RuleDraftField, type RuleDraftProblem,
} from '@/lib/expenses/rule-from-row'
import { purchasePool, taxAccountSide } from '@/lib/expenses/tax-accounts'
import { ruleAccountIssues } from '@/lib/expenses/rules'
import { AT_VAT_RATES } from '@/lib/expenses/vat-origin'

interface Props {
  // The line's id: the panel's ids
  lineId: string
  draft: RuleDraft
  // The accounts of the year the line is booked in
  lists: BookamatAccounts | null
  year: number
  // The list is busy (a rule being saved, a booking): nothing can be done here
  busy: boolean
  // The line is locked (Gmail searched for it, Claude asked about it): the draft can be closed,
  // not changed or saved
  locked?: boolean
  // The row would draft another rule now: „Neu laden“ drafts it again (onReload)
  stale?: boolean
  onReload?: () => void
  // The page's other open lines: how many the keywords fit too
  others?: readonly Pick<EasybankTransaction, 'counterparty' | 'reference' | 'amount'>[]
  // Saves the rule; false when it was not saved (the caller said why)
  onSave: (draft: RuleDraft) => Promise<boolean>
  onCancel: () => void
}

const lines = (text: string) => text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)

// Each field's label, as the panel shows it
const FIELD_LABEL: Record<RuleDraftField, DictKey> = {
  name: 'bookingRules.name',
  category: 'bookingRules.category',
  match_strings: 'bookingRules.keywords',
  cost_account: 'bookingRules.costAccount',
  tax_account: 'bookingRules.taxAccount',
  bank_account: 'bookingRules.bankAccount',
  tax_percent: 'expenses.rate',
  ba_amount: 'expenses.baAmount',
  ba_tax: 'expenses.baTax',
  country: 'expenses.country',
  vatin: 'expenses.vatin',
  email_sender: 'bookingRules.emailSender',
  title_template: 'bookingRules.titleTemplate',
}

export default function RuleFromRowPanel({ lineId, draft, lists, year, busy, locked = false, stale = false, onReload, others = [], onSave, onCancel }: Props) {
  const { t } = useT()
  const [d, setD] = useState<RuleDraft>(draft)
  const [keywords, setKeywords] = useState(draft.match_strings.join('\n'))
  const [ba, setBa] = useState<{ amount: number | null; tax: number | null }>({ amount: draft.ba_amount, tax: draft.ba_tax })
  const nameInput = useRef<HTMLInputElement>(null)
  const titleId = `rule-from-row-${lineId}`
  const idOf = (part: string) => `${titleId}-${part}`
  const frozen = busy || locked

  // Opened: the name first
  useEffect(() => { nameInput.current?.focus() }, [])

  const set = <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) => setD(x => ({ ...x, [key]: value }))
  const final: RuleDraft = {
    ...d,
    name: d.name.trim(),
    category: d.category.trim(),
    match_strings: lines(keywords),
    email_sender: d.email_sender.trim(),
    country: d.country.trim().toUpperCase(),
    vatin: d.vatin.trim(),
    title_template: d.title_template.trim(),
    ba_amount: ba.amount ?? NaN,
    ba_tax: ba.tax ?? NaN,
  }
  const problems = ruleDraftProblems(final)
  const problemOf = (field: RuleDraftField) => problems.find(p => p.field === field)
  const short = shortKeywords(final.match_strings)
  const fits = final.match_strings.length ? keywordMatches(final.match_strings, others) : 0

  const cost = lists?.cost_accounts?.find(a => a.name === d.cost_account)
  const purchaseSide = (lists?.purchasetax_accounts ?? []).filter(a => taxAccountSide(a) === 'purchase')
  const pool = cost ? purchasePool(lists?.purchasetax_accounts, cost.purchasetaxaccounts) : purchaseSide
  const issues = ruleAccountIssues(final, lists)
  const rates = [...new Set([...AT_VAT_RATES, 0, d.tax_percent])].sort((a, b) => b - a)

  // Why the field keeps the draft from being saved, the field named
  const problemText = (p: RuleDraftProblem): string => {
    const field = t(FIELD_LABEL[p.field])
    switch (p.problem) {
      case 'missing':
        return p.field === 'match_strings' ? t('expenses.ruleFromRow.problem.keywordsMissing')
          : p.field === 'cost_account' ? t('expenses.ruleFromRow.problem.choose', { field })
          : t('expenses.ruleFromRow.problem.missing', { field })
      case 'range': return t('expenses.ruleFromRow.problem.range', { field })
      case 'tooMany': return t('expenses.ruleFromRow.problem.tooMany', { max: MAX_KEYWORDS })
      case 'tooLong': return t('expenses.ruleFromRow.problem.tooLong', { field, max: TEXT_MAX })
    }
  }
  // A field's own problem is read with it (aria-describedby), and it is marked invalid
  const invalidProps = (field: RuleDraftField, ...more: (string | false)[]) => {
    const ids = [problemOf(field) && idOf(`problem-${field}`), ...more].filter(Boolean).join(' ')
    return { 'aria-invalid': problemOf(field) ? true : undefined, 'aria-describedby': ids || undefined }
  }

  const titleSelect = (field: RuleDraftField, value: string, options: { id: number; name: string }[], onChange: (v: string) => void, emptyLabel: string) => {
    const known = !value || options.some(a => a.name === value)
    return (
      <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
        <span className="block font-medium">{t(FIELD_LABEL[field])}</span>
        <Select value={value} disabled={frozen} onChange={e => onChange(e.target.value)} {...invalidProps(field)}>
          <option value="">{emptyLabel}</option>
          {!known && <option value={value}>{t('bookingRules.missingInYear', { title: value, year })}</option>}
          {options.map(a => <option key={a.id} value={a.name}>{a.name}</option>)}
        </Select>
      </label>
    )
  }
  const numberField = (name: RuleDraftField, value: number | null, onChange: (v: number | null) => void) => (
    <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
      <span className="block font-medium">{t(FIELD_LABEL[name])}</span>
      <MoneyInput value={value} disabled={frozen} onValueChange={onChange} {...invalidProps(name)} />
    </label>
  )
  const field = (name: RuleDraftField, value: string, onChange: (v: string) => void, opts: { hint?: string; inputRef?: Ref<HTMLInputElement> } = {}) => (
    <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
      <span className="block font-medium">{t(FIELD_LABEL[name])}</span>
      <Input ref={opts.inputRef} value={value} disabled={frozen} onChange={e => onChange(e.target.value)}
        {...invalidProps(name, !!opts.hint && idOf(`hint-${name}`))} />
      {opts.hint && <span id={idOf(`hint-${name}`)} className="block text-[11px] text-neutral-500 dark:text-neutral-400">{opts.hint}</span>}
    </label>
  )

  return (
    <section
      role="group"
      aria-labelledby={titleId}
      onKeyDown={e => { if (e.key === 'Escape' && !busy) { e.stopPropagation(); onCancel() } }}
      className="rounded-md border border-blue-200 dark:border-blue-900 bg-white dark:bg-neutral-900 px-3 py-3 space-y-3"
    >
      <div>
        <h3 id={titleId} className="text-xs font-semibold">{t('expenses.ruleFromRow.title')}</h3>
        <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('expenses.ruleFromRow.hint')}</p>
        {/* Said as it appears: the row would draft another rule now */}
        <div role="status">
          {stale && (
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-200 dark:border-amber-900 bg-amber-50/60 dark:bg-amber-950/20 px-2.5 py-1.5">
              <p className="flex items-center gap-1.5 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle size={13} aria-hidden className="shrink-0" /> {t('expenses.ruleFromRow.stale')}
              </p>
              {onReload && <Button type="button" size="sm" variant="outline" disabled={frozen} onClick={onReload}>{t('expenses.ruleFromRow.reload')}</Button>}
            </div>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {field('name', d.name, v => set('name', v), { inputRef: nameInput })}
        {field('category', d.category, v => set('category', v))}
      </div>
      <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
        <span className="block font-medium">{t('bookingRules.keywords')}</span>
        <Textarea rows={2} value={keywords} disabled={frozen} onChange={e => setKeywords(e.target.value)}
          {...invalidProps('match_strings', idOf('keywords-hint'), short.length > 0 && idOf('keywords-short'), fits > 0 && idOf('keywords-fits'))} />
        <span id={idOf('keywords-hint')} className="block text-[11px] text-neutral-500 dark:text-neutral-400">{t('bookingRules.keywordsHint')}</span>
      </label>
      {(short.length > 0 || fits > 0) && (
        <div className="space-y-1">
          {short.length > 0 && (
            <p id={idOf('keywords-short')} className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
              <AlertTriangle size={13} aria-hidden className="shrink-0 mt-px" />
              {(() => {
                const vars = { keywords: short.map(k => `„${k}“`).join(', '), min: SHORT_KEYWORD }
                return n(short.length, t('expenses.ruleFromRow.shortKeywordOne', vars), t('expenses.ruleFromRow.shortKeywordOther', vars))
              })()}
            </p>
          )}
          {fits > 0 && (
            <p id={idOf('keywords-fits')} className="text-xs text-amber-700 dark:text-amber-400">
              {n(fits, t('expenses.ruleFromRow.fitsOne', { count: fits }), t('expenses.ruleFromRow.fitsOther', { count: fits }))}
            </p>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {titleSelect('cost_account', d.cost_account, lists?.cost_accounts ?? [], v => set('cost_account', v), t('expenses.choose'))}
        {titleSelect('tax_account', d.tax_account, pool, v => set('tax_account', v), t('expenses.choose'))}
        {titleSelect('bank_account', d.bank_account, lists?.bank_accounts ?? [], v => set('bank_account', v), t('bookingRules.bankStatement'))}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
          <span className="block font-medium">{t('expenses.rate')}</span>
          <Select value={String(d.tax_percent)} disabled={frozen} onChange={e => set('tax_percent', Number(e.target.value))} {...invalidProps('tax_percent')}>
            {rates.map(r => <option key={r} value={r}>{r} %</option>)}
          </Select>
        </label>
        {numberField('ba_amount', ba.amount, v => setBa(x => ({ ...x, amount: v })))}
        {numberField('ba_tax', ba.tax, v => setBa(x => ({ ...x, tax: v })))}
        {field('country', d.country, v => set('country', v))}
        {field('vatin', d.vatin, v => set('vatin', v))}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {field('email_sender', d.email_sender, v => set('email_sender', v))}
        {field('title_template', d.title_template, v => set('title_template', v), { hint: t('bookingRules.titleHint') })}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={d.skip_receipt} disabled={frozen} onChange={e => set('skip_receipt', e.target.checked)} /> {t('bookingRules.skipReceipt')}
      </label>
      {issues.map(i => (
        <p key={i.field} className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
          <AlertTriangle size={13} aria-hidden /> {t(i.issue === 'missing' ? 'bookingRules.issueMissing' : 'bookingRules.issueAmbiguous', { title: i.title, year })}
        </p>
      ))}
      {problems.length > 0 && (
        <ul id={idOf('problems')} className="space-y-0.5 text-xs text-red-600 dark:text-red-400">
          {problems.map(p => <li key={p.field} id={idOf(`problem-${p.field}`)}>{problemText(p)}</li>)}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" focusableWhenDisabled disabled={frozen || problems.length > 0}
          aria-describedby={problems.length ? idOf('problems') : undefined} onClick={() => void onSave(final)}>
          {t('expenses.ruleFromRow.save')}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
    </section>
  )
}
