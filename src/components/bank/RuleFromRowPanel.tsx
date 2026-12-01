'use client'

// „Als Buchungsregel speichern“ (PR 9c): the Buchungsregel a statement line would make
// (lib/expenses/rule-from-row.ts ruleFromRow — what the row books now, the payee as its name and
// keyword), for the owner to check and change before it is saved (POST /api/booking-rules). The
// accounts by their Bookamat title, as the „Buchungsregeln“ page names them (decision D7).
import { useEffect, useRef, useState, type Ref } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useT } from '@/lib/i18n/client'
import type { BookamatAccounts } from '@/lib/expenses/types'
import type { RuleDraft } from '@/lib/expenses/rule-from-row'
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
  busy: boolean
  // Saves the rule; false when it was not saved (the caller said why)
  onSave: (draft: RuleDraft) => Promise<boolean>
  onCancel: () => void
}

const lines = (text: string) => text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
const percentOk = (v: number) => Number.isFinite(v) && v >= 0 && v <= 100

export default function RuleFromRowPanel({ lineId, draft, lists, year, busy, onSave, onCancel }: Props) {
  const { t } = useT()
  const [d, setD] = useState<RuleDraft>(draft)
  const [keywords, setKeywords] = useState(draft.match_strings.join('\n'))
  const [ba, setBa] = useState({ amount: String(draft.ba_amount), tax: String(draft.ba_tax) })
  const nameInput = useRef<HTMLInputElement>(null)
  const titleId = `rule-from-row-${lineId}`

  // Opened: the name first
  useEffect(() => { nameInput.current?.focus() }, [])

  const set = <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) => setD(x => ({ ...x, [key]: value }))
  const num = (v: string) => (v.trim() === '' ? NaN : Number(v.replace(',', '.')))
  const final: RuleDraft = {
    ...d,
    name: d.name.trim(),
    category: d.category.trim(),
    match_strings: lines(keywords),
    email_sender: d.email_sender.trim(),
    country: d.country.trim().toUpperCase(),
    vatin: d.vatin.trim(),
    title_template: d.title_template.trim(),
    ba_amount: num(ba.amount),
    ba_tax: num(ba.tax),
  }
  const complete = !!final.name && final.match_strings.length > 0 && !!final.cost_account
  const valid = complete && percentOk(final.tax_percent) && percentOk(final.ba_amount) && percentOk(final.ba_tax)

  const cost = lists?.cost_accounts?.find(a => a.name === d.cost_account)
  const purchaseSide = (lists?.purchasetax_accounts ?? []).filter(a => taxAccountSide(a) === 'purchase')
  const pool = cost ? purchasePool(lists?.purchasetax_accounts, cost.purchasetaxaccounts) : purchaseSide
  const issues = ruleAccountIssues(final, lists)
  const rates = [...new Set([...AT_VAT_RATES, 0, d.tax_percent])].sort((a, b) => b - a)

  const titleSelect = (label: string, value: string, options: { id: number; name: string }[], onChange: (v: string) => void, emptyLabel: string) => {
    const known = !value || options.some(a => a.name === value)
    return (
      <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
        <span className="block font-medium">{label}</span>
        <Select value={value} disabled={busy} onChange={e => onChange(e.target.value)}>
          <option value="">{emptyLabel}</option>
          {!known && <option value={value}>{t('bookingRules.missingInYear', { title: value, year })}</option>}
          {options.map(a => <option key={a.id} value={a.name}>{a.name}</option>)}
        </Select>
      </label>
    )
  }
  const field = (label: string, value: string, onChange: (v: string) => void, opts: { type?: string; hint?: string; inputRef?: Ref<HTMLInputElement> } = {}) => (
    <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
      <span className="block font-medium">{label}</span>
      <Input ref={opts.inputRef} type={opts.type ?? 'text'} value={value} disabled={busy} onChange={e => onChange(e.target.value)} />
      {opts.hint && <span className="block text-[11px] text-neutral-400">{opts.hint}</span>}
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
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {field(t('bookingRules.name'), d.name, v => set('name', v), { inputRef: nameInput })}
        {field(t('bookingRules.category'), d.category, v => set('category', v))}
      </div>
      <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
        <span className="block font-medium">{t('bookingRules.keywords')}</span>
        <Textarea rows={2} value={keywords} disabled={busy} onChange={e => setKeywords(e.target.value)} />
        <span className="block text-[11px] text-neutral-400">{t('bookingRules.keywordsHint')}</span>
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {titleSelect(t('bookingRules.costAccount'), d.cost_account, lists?.cost_accounts ?? [], v => set('cost_account', v), t('expenses.choose'))}
        {titleSelect(t('bookingRules.taxAccount'), d.tax_account, pool, v => set('tax_account', v), t('expenses.choose'))}
        {titleSelect(t('bookingRules.bankAccount'), d.bank_account, lists?.bank_accounts ?? [], v => set('bank_account', v), t('bookingRules.bankStatement'))}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1">
          <span className="block font-medium">{t('expenses.rate')}</span>
          <Select value={String(d.tax_percent)} disabled={busy} onChange={e => set('tax_percent', Number(e.target.value))}>
            {rates.map(r => <option key={r} value={r}>{r} %</option>)}
          </Select>
        </label>
        {field(t('expenses.baAmount'), ba.amount, v => setBa(x => ({ ...x, amount: v })), { type: 'number' })}
        {field(t('expenses.baTax'), ba.tax, v => setBa(x => ({ ...x, tax: v })), { type: 'number' })}
        {field(t('expenses.country'), d.country, v => set('country', v))}
        {field(t('expenses.vatin'), d.vatin, v => set('vatin', v))}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {field(t('bookingRules.emailSender'), d.email_sender, v => set('email_sender', v))}
        {field(t('bookingRules.titleTemplate'), d.title_template, v => set('title_template', v), { hint: t('bookingRules.titleHint') })}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={d.skip_receipt} disabled={busy} onChange={e => set('skip_receipt', e.target.checked)} /> {t('bookingRules.skipReceipt')}
      </label>
      {issues.map(i => (
        <p key={i.field} className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
          <AlertTriangle size={13} aria-hidden /> {t(i.issue === 'missing' ? 'bookingRules.issueMissing' : 'bookingRules.issueAmbiguous', { title: i.title, year })}
        </p>
      ))}
      {!complete && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('expenses.ruleFromRow.incomplete')}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" focusableWhenDisabled disabled={busy || !valid} onClick={() => void onSave(final)}>{t('expenses.ruleFromRow.save')}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
    </section>
  )
}
