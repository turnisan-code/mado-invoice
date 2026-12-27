// How „Belege“ names a receipt in one line, and two entries of one when they differ (Job 2). Pure.
import type { UiLang } from '@/lib/i18n'
import type { ReceiptEntry } from '@/types'
import { amountIn } from '@/lib/expenses/money'
import { entryOf, receiptFigures, type InboxPhoto } from '@/lib/expenses/receipt-data'
import type { EntryBody } from '@/lib/expenses/receipt-form'
import { isForeignCurrency } from '@/lib/expenses/vat-origin'
import { formatMoney } from '@/lib/utils/document'

// With its year where that is not this one: a year misread is seen
const shortDay = (iso: string, lang: UiLang, now: number): string => new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-AT', {
  day: 'numeric', month: lang === 'en' ? 'short' : 'numeric', timeZone: 'UTC', ...(iso.slice(0, 4) === String(new Date(now).getFullYear()) ? {} : { year: 'numeric' }),
}).format(new Date(`${iso.slice(0, 10)}T00:00:00Z`))

type Entry = EntryBody | ReceiptEntry
const amountOf = (e: Entry | null, item: InboxPhoto | null): string | null => {
  // Paid in cash in another currency: the euros it cost
  if (e?.cash && isForeignCurrency(e.currency) && e.paid != null) return formatMoney(e.paid)
  const currency = e?.currency ?? (e?.amounts_seen ? null : item?.read?.currency ?? null)
  if (isForeignCurrency(currency)) return item?.read?.foreign_total != null ? amountIn(item.read.foreign_total, currency!) : null
  const { charged } = receiptFigures(e, item?.photo ?? null)
  return charged == null ? null : formatMoney(charged)
}

/** „Musterwirt · 3.12. · € 44,00“: the owner's words before the reading's; '' while nothing is known. */
export function receiptLine(item: InboxPhoto | null, unsent: Entry | null, lang: UiLang, now: number = Date.now()): string {
  const e = unsent ?? (item && entryOf(item))
  const date = e?.date ?? (e?.amounts_seen ? null : item?.read?.date ?? null)
  const name = e?.merchant ?? (e?.amounts_seen ? null : item?.photo?.merchant ?? null)
  return [name?.trim() || e?.with.trim(), date && shortDay(date, lang, now), amountOf(e, item)].filter(Boolean).join(' · ')
}

/** What two entries for one receipt say: the guest or the merchant and the amount, and what else differs. */
export function differing(a: Entry, b: Entry, item: InboxPhoto | null, lang: UiLang, tip: string, now: number = Date.now()): [string, string] {
  const parts = (e: Entry) => ({
    who: e.with.trim() || e.merchant?.trim() || item?.photo?.merchant || '', amount: amountOf(e, item) ?? '', merchant: e.merchant?.trim() ?? '', date: e.date ? shortDay(e.date, lang, now) : '',
    tip: e.tip ? `${tip} ${formatMoney(e.tip)}` : '', rates: e.rates?.map(r => `${r.percent} %`).join(' + ') ?? '', account: e.account, title: e.title,
  })
  const [x, y] = [parts(a), parts(b)]
  const keys = (Object.keys(x) as (keyof typeof x)[]).filter(k => k === 'who' || k === 'amount' || x[k] !== y[k])
  const line = (p: typeof x) => [...new Set(keys.map(k => p[k]).filter(Boolean))].join(' · ') || '—'
  return [line(x), line(y)]
}
