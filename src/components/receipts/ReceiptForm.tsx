'use client'

// The form for a receipt photographed on the phone (Job 2): who was there, tip and total, the rate and
// the Steuerkonto where they are not clear, and „Passt“. What stands in it and what may be confirmed is
// lib/expenses/receipt-form.ts; this shows it. It knows no route and no storage: the page around it
// loads, saves and discards, so a cash receipt can have the same form with another button.
//
// The guest can be typed while Mado still reads: that field stays the same element when the reading
// comes, so neither the text nor the keyboard goes. What is missing opens its own fields, and they stay
// open while they are being filled in.
import { useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Loader2, RotateCcw, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { useT } from '@/lib/i18n/client'
import { amountIn, cents } from '@/lib/expenses/money'
import { TITLE_MAX, type AccountChip, type InboxPhoto } from '@/lib/expenses/receipt-data'
import { edit, formView, offeredChips, pickRate, takeChip, RATE_CHOICES, SETTLE_MS, type AccountsRead, type FormState } from '@/lib/expenses/receipt-form'
import { isForeignCurrency } from '@/lib/expenses/vat-origin'
import { formatMoney } from '@/lib/utils/document'

export interface ReceiptFormProps {
  kind: 'card' | 'cash'
  onKind: (cash: boolean) => void // „Karte“ or „Bar“
  submitLabel: string
  why?: string                    // why the button is grey, where nothing on the bill is
  said?: string | null            // how the last tap on it ended
  state: FormState
  onChange: (s: FormState) => void
  item: InboxPhoto | null         // null: not on the server yet
  reading: boolean                // on its way up, waiting to be read or being read
  uploaded: boolean               // until then the line above says it all; this one stays empty, so nothing moves
  notRead?: string                // why there is no reading, where that is not the photo's fault
  busy: boolean
  loadAccounts: (year: number) => Promise<AccountsRead>
  onSubmit: () => void
  onLater: () => void
  onDiscard: () => void
  onUndo?: () => void             // back to the entry confirmed before
  onReadAgain?: () => void        // a photo Mado could not read
}

const FIELD = 'h-11'
const LABEL = 'text-sm text-neutral-700 dark:text-neutral-300'
const QUIET = 'text-sm text-neutral-600 dark:text-neutral-400'
const WARN = 'text-sm text-amber-700 dark:text-amber-400'
const ROW = 'flex min-h-11 items-center justify-between gap-3'

// The field left: „Fertig“ on the phone's keyboard puts it away
const doneOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }

export default function ReceiptForm({ kind, onKind, submitLabel, why, said, state, onChange, item, reading, uploaded, notRead, busy, loadAccounts, onSubmit, onLater, onDiscard, onUndo, onReadAgain }: ReceiptFormProps) {
  const { t, lang } = useT()
  const id = useId()
  const top = useRef<HTMLDivElement>(null)
  const reason = useRef<HTMLParagraphElement>(null)
  const [now, setNow] = useState(() => Date.now())
  const [editing, setEditing] = useState(false)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [accounts, setAccounts] = useState<{ year: number; list: AccountsRead } | null>(null)

  const { values } = state
  const view = formView(state, item, reading, now)
  const { mode, problems } = view
  const running = mode === 'car' && !values.rental
  const seen = mode !== 'reading' && mode !== 'unread'

  // „Passt“ comes alive a second after the amounts did. Drawn within the timer itself: once iOS has ended
  // Safari's network process, React draws nothing any more that a timer sets, and „Passt“ stayed grey
  // It is over then, also where the phone's clock was set back meanwhile
  const { seenAt } = state
  useEffect(() => {
    if (seenAt == null) return
    const timer = setTimeout(() => flushSync(() => setNow(Math.max(Date.now(), seenAt + SETTLE_MS))), Math.max(0, seenAt + SETTLE_MS - Date.now()) + 20)
    return () => clearTimeout(timer)
  }, [seenAt])

  // After „Wird gebucht …“ the form comes back at its top, and why it is not booked stands at its end
  useEffect(() => { if (said) reason.current?.scrollIntoView({ block: 'center' }) }, [said])

  // What is missing opens its fields, once: closing them again as soon as the first digit fits would
  // take the field away while it is typed in
  const rates = values.rates ?? []
  const sum = rates.reduce((s, r) => s + cents(r.gross), 0)
  // What the rates leave of the bill: „Welcher Satz?“ asks for that
  const rest = values.bill != null && rates.length > 0 ? cents(values.bill) - sum : 0
  const off = Math.abs(rest) > 2 && view.rate !== 'ask'
  if (seen && !running && !editing && (problems.includes('date') || problems.includes('future') || problems.includes('total') || problems.includes('merchant') || off)) setEditing(true)
  const fields = !running && (editing || mode === 'unread')

  const year = Number((values.date ?? '').slice(0, 4)) || new Date(now).getFullYear()
  useEffect(() => {
    if (!searching) return
    let live = true
    void loadAccounts(year).catch(() => null).then(list => { if (live) setAccounts({ year, list }) })
    return () => { live = false }
  }, [searching, year, loadAccounts])

  const set = <K extends Parameters<typeof edit>[1]>(field: K, value: FormState['values'][K]) => onChange(edit(state, field, value))
  const percent = (p: number) => `${new Intl.NumberFormat(lang === 'en' ? 'en-GB' : 'de-AT', { maximumFractionDigits: 2 }).format(p)}${lang === 'en' ? '' : ' '}%`
  const deductible = (p: number) => t('receipts.form.deductible', { percent: p })
  const day = values.date && new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-AT', { weekday: 'short', day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${values.date}T00:00:00Z`))
  const foreign = isForeignCurrency(values.currency)
  // A taxi's tip isn't on its receipt either: by card the debit shows it, in cash nothing does
  const tips = view.tips || (kind === 'cash' && fields && !foreign)
  const chosen = state.pick?.percent ?? (rates.length === 1 && rest <= 2 ? rates[0].percent : null)
  const locked = busy || !view.settled

  const choose = (chip: AccountChip) => { onChange(takeChip(state, chip)); setSearching(false); setQuery('') }
  const chips = offeredChips(state, item)
  const found = accounts?.year === year ? accounts : null
  const choices = Array.isArray(found?.list) ? found.list : null
  const wanted = query.trim().toLowerCase()

  // Label above, field below
  const field = (name: string, label: React.ReactNode, input: (id: string) => React.ReactNode) => (
    <div key={name} className="space-y-1.5">
      <label htmlFor={`${id}-${name}`} className={`block ${LABEL}`}>{label}</label>
      {input(`${id}-${name}`)}
    </div>
  )
  // Label left, amount right
  const amount = (name: string, label: React.ReactNode, value: number | null, onValue: (v: number | null) => void) => (
    <div key={name} className={ROW}>
      <label htmlFor={`${id}-${name}`} className={`min-w-0 break-words ${LABEL}`}>{label}</label>
      <span className="flex w-32 shrink-0 items-center gap-1.5">
        <MoneyInput id={`${id}-${name}`} value={value} onValueChange={onValue} onKeyDown={doneOnEnter} enterKeyHint="done" className={`${FIELD} text-right tabular-nums`} />
        <span aria-hidden className={QUIET}>€</span>
      </span>
    </div>
  )
  const figure = (key: string, label: React.ReactNode, value: string) => (
    <p key={key} className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="min-w-0 break-words text-neutral-700 dark:text-neutral-300">{label}</span>
      <span className="shrink-0 tabular-nums">{value}</span>
    </p>
  )

  const status = mode === 'reading' ? (uploaded ? t('receipts.state.reading') : '') : mode === 'unread' ? notRead ?? t('receipts.state.unread')
    : running ? t('receipts.form.car') : mode === 'slip' ? t('receipts.form.slip')
    : foreign ? t(kind === 'cash' ? 'receipts.cash.foreign' : 'receipts.form.foreign') : mode === 'foreign' ? t('receipts.form.abroad') : ''
  // A rate chosen before the total has nothing on it yet: only the total is missing
  const missing = running ? [] : problems.filter(p => !(p === 'rate' && chosen != null && problems.includes('total'))).map(p => t(`receipts.form.need.${p}`))

  return (
    <div ref={top} className="space-y-4">
      {/* First, so that it stays where it is when the reading comes */}
      <div role="group" aria-labelledby={`${id}-kind`} className="space-y-1.5">
        <div className={ROW}>
          <p id={`${id}-kind`} className={LABEL}>{t('receipts.cash.how')}</p>
          <span className="flex gap-2">
            {(['card', 'cash'] as const).map(k => (
              <Button key={k} type="button" variant={kind === k ? 'default' : 'outline'} aria-pressed={kind === k} className={`${FIELD} min-w-20`} disabled={busy} onClick={() => onKind(k === 'cash')}>{t(`receipts.cash.${k}`)}</Button>
            ))}
          </span>
        </div>
        {item?.paid && item.paid !== kind && <p className={WARN}>{t(`receipts.cash.says.${item.paid}`)}</p>}
      </div>

      <div className={status || mode === 'reading' ? 'flex min-h-5 flex-wrap items-center justify-between gap-2' : 'sr-only'}>
        <p aria-live="polite" className={`flex items-center gap-2 ${mode === 'reading' ? QUIET : WARN}`}>
          {mode === 'reading' && uploaded && <Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
          {status}
        </p>
        {mode === 'unread' && onReadAgain && (
          <Button type="button" variant="outline" className={FIELD} disabled={busy} onClick={onReadAgain}><RotateCcw aria-hidden /> {t('receipts.readAgain')}</Button>
        )}
      </div>

      {!fields && (values.merchant || day) && <p className="break-words font-medium">{[values.merchant, day].filter(Boolean).join(' · ')}</p>}
      {fields && field('merchant', t('receipts.form.merchant'), fid => (
        <Input id={fid} value={values.merchant ?? ''} maxLength={120} autoComplete="off" enterKeyHint="done" onKeyDown={doneOnEnter} className={FIELD} onChange={e => set('merchant', e.target.value || null)} />
      ))}
      {fields && field('date', t('common.date'), fid => (
        <Input id={fid} type="date" value={values.date ?? ''} className={FIELD} onChange={e => set('date', e.target.value || null)} />
      ))}

      {view.who && field('with', t('receipts.form.with'), fid => (
        <Input id={fid} value={values.with} maxLength={120} autoComplete="off" autoCapitalize="words" enterKeyHint="done" onKeyDown={doneOnEnter} className={FIELD} onChange={e => set('with', e.target.value)} />
      ))}

      {mode === 'car' && (
        <Button type="button" variant={values.rental ? 'default' : 'outline'} aria-pressed={values.rental} className={FIELD} disabled={locked} onClick={() => set('rental', !values.rental)}>{t('receipts.form.rental')}</Button>
      )}

      {!running && (
        <div className="space-y-1 empty:hidden">
          {foreign && item?.read?.foreign_total != null && figure('foreign', t('receipts.form.bill'), amountIn(item.read.foreign_total, values.currency ?? ''))}
          {foreign && kind === 'cash' && amount('euros', t('receipts.cash.euros'), values.paid, v => set('paid', v))}
          {!foreign && fields && amount('bill', t('receipts.form.bill'), values.bill, v => set('bill', v))}
          {!foreign && !values.rental && (fields && rates.length > 1
            ? rates.map((r, i) => amount(`rate-${i}`, `${r.label || t('receipts.form.bill')} ${percent(r.percent)}`, r.gross, v => set('rates', rates.map((x, k) => (k === i ? { ...x, gross: v ?? 0 } : x)))))
            : !fields && rates.map((r, i) => figure(`rate-${i}`, `${r.label || t(view.tips || rates.length > 1 || rest > 2 ? 'receipts.form.bill' : 'receipts.form.paid')} ${percent(r.percent)}`, formatMoney(r.gross))))}
          {!foreign && !fields && values.bill != null && (rates.length !== 1 || rest > 2 || values.rental) && figure('total', t('receipts.form.bill'), formatMoney(values.bill))}
          {tips && amount('tip', t('receipts.form.tip'), values.tip, v => set('tip', v))}
          {tips && amount('paid', t('receipts.form.paid'), values.paid, v => set('paid', v))}
          {view.tips && state.tipOffer != null && (
            <Button type="button" variant="outline" className={`${FIELD} w-full`} disabled={locked} onClick={() => set('tip', state.tipOffer)}>
              {t('receipts.form.takeTip', { amount: formatMoney(state.tipOffer) })}
            </Button>
          )}
          {view.tips && seen && values.tip == null && values.paid == null && state.tipOffer == null && <p className={QUIET}>{t(kind === 'cash' ? 'receipts.cash.paidMore' : 'receipts.form.paidMore')}</p>}
        </div>
      )}

      {/* Once answered it stays, to be answered again; not where the rates read make up the bill after all */}
      {view.rate && (view.rate === 'ask' || state.pick != null || (fields && rates.length <= 1)) && (
        <div role="group" aria-labelledby={`${id}-rate`} className="space-y-1.5">
          <p id={`${id}-rate`} className={LABEL}>{t('receipts.form.rate')}{rest > 2 && <span className="tabular-nums"> · {formatMoney(rest / 100)}</span>}</p>
          <div className="flex flex-wrap gap-2">
            {RATE_CHOICES.map(r => (
              <Button key={r} type="button" variant={chosen === r ? 'default' : 'outline'} aria-pressed={chosen === r} className={`${FIELD} min-w-12 tabular-nums`} disabled={locked} onClick={() => onChange(pickRate(state, r))}>
                {percent(r)}
              </Button>
            ))}
          </div>
        </div>
      )}

      {(view.what || fields) && !running && (
        <div role="group" aria-labelledby={`${id}-what`} className="space-y-1.5">
          <p id={`${id}-what`} className={LABEL}>{t('receipts.form.what')}</p>
          <div className="flex flex-wrap gap-2">
            {chips.map(({ chip, chosen: on }) => (
              <Button key={`${chip.account} ${chip.title ?? ''}`} type="button" variant={on ? 'default' : 'outline'} aria-pressed={on} className="h-auto min-h-11 max-w-full whitespace-normal py-1.5 text-left" disabled={locked} onClick={() => choose(chip)}>
                {chip.account}
              </Button>
            ))}
            <Button type="button" variant="outline" aria-expanded={searching} className={FIELD} disabled={locked} onClick={() => setSearching(o => !o)}>{t('receipts.form.other')}</Button>
          </div>
          {searching && (
            <div className="space-y-2 rounded-lg border border-border p-2">
              {found && !choices ? <p className={WARN}>{found.list === 'year_missing' ? t('books.errors.year_missing', { year }) : t('receipts.form.accountsFailed')}</p> : (
                <>
                  <div className="relative">
                    <Search size={16} aria-hidden className="pointer-events-none absolute left-3 top-3.5 text-neutral-500 dark:text-neutral-400" />
                    <Input value={query} aria-label={t('receipts.form.search')} placeholder={t('receipts.form.search')} autoComplete="off" enterKeyHint="search" onKeyDown={doneOnEnter} className={`${FIELD} pl-9`} onChange={e => setQuery(e.target.value)} />
                  </div>
                  {!choices ? <p className={`flex items-center gap-2 px-1 py-2 ${QUIET}`}><Loader2 size={14} aria-hidden className="animate-spin motion-reduce:animate-none" /> {t('common.loading')}</p> : (
                    <ul className="max-h-64 overflow-y-auto overscroll-contain">
                      {choices.filter(a => a.account.toLowerCase().includes(wanted)).map(a => (
                        <li key={a.account}>
                          <button type="button" className="min-h-11 w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted" onClick={() => choose({ ...a, from: 'earlier' })}>
                            {a.account}{a.ba_amount !== 100 && <span className="text-neutral-600 dark:text-neutral-400"> · {deductible(a.ba_amount)}</span>}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {fields && editing && field('title', t('expenses.title'), fid => (
        <Input id={fid} value={values.title} placeholder={view.title?.title} maxLength={TITLE_MAX} autoComplete="off" enterKeyHint="done" onKeyDown={doneOnEnter} className={FIELD} onChange={e => set('title', e.target.value)} />
      ))}
      {fields && editing && (
        <div className="grid grid-cols-2 gap-3">
          {(['ba_amount', 'ba_tax'] as const).map(f => field(f, t(f === 'ba_amount' ? 'expenses.baAmount' : 'expenses.baTax'), fid => (
            <MoneyInput id={fid} value={values[f]} enterKeyHint="done" onKeyDown={doneOnEnter} className={`${FIELD} text-right tabular-nums`}
              onValueChange={v => { if (v != null && v >= 0 && v <= 100) set(f, v) }} />
          )))}
        </div>
      )}

      {!running && (view.title || values.ba_amount !== 100) && (
        <div className={QUIET}>
          {view.title && <p className="break-words">{view.title.title}</p>}
          {values.ba_amount !== 100 && <p>{deductible(values.ba_amount)}</p>}
        </div>
      )}

      <div className="space-y-2">
        {said && <p ref={reason} role="alert" className={`break-words ${WARN}`}>{said}</p>}
        {(missing.length > 0 || why) && <p id={`${id}-missing`} className={missing.length ? WARN : QUIET}>{missing.join(' · ') || why}</p>}
        <Button type="button" className="h-12 w-full text-base" disabled={busy || !view.canConfirm} aria-describedby={missing.length || why ? `${id}-missing` : undefined} onClick={onSubmit}>
          {busy && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />} {submitLabel}
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-x-1">
          {!running && (
            <Button type="button" variant="ghost" className={FIELD} aria-expanded={editing} disabled={busy} onClick={() => { setEditing(o => !o); top.current?.scrollIntoView({ block: 'nearest' }) }}>{t('receipts.form.edit')}</Button>
          )}
          {onUndo && <Button type="button" variant="ghost" className={FIELD} disabled={busy} onClick={onUndo}>{t('receipts.form.undo')}</Button>}
          <Button type="button" variant="ghost" className={FIELD} disabled={busy} onClick={onLater}>{t('receipts.form.later')}</Button>
          <Button type="button" variant="ghost" className={FIELD} disabled={busy} onClick={onDiscard}>{t('expenses.drop.discard')}</Button>
        </div>
      </div>
    </div>
  )
}
