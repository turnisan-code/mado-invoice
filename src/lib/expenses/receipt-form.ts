// The form for a receipt photographed on the phone (Job 2): what stands in it before the reading, once it
// came and after each change, whether „Passt“ or „bar buchen“ may be tapped, and the entry that is saved. What
// the owner entered is never changed by a reading; what they did not see is never confirmed as seen.
//
// Pure and client-safe: components/receipts/ReceiptForm.tsx shows it, the page keeps and sends it. The
// owner's own UID counts as none of the seller's only once lib/expenses/owner.ts setExpenseOwner ran.
import type { ReceiptEntry } from '@/types'
import type { BookamatAccounts } from './types'
import { locksOf } from './account-locks'
import { isPrivateAccountName } from './ai-answer'
import { cents } from './money'
import { entryOf, entryProblems, isMealAccount, linkTipPaid, MEAL_ACCOUNT, receiptFigures, receiptTitle, TITLE_MAX, type AccountChip, type InboxPhoto } from './receipt-data'
import { defaultDeductTaxPercent, isBewirtungAccount } from './row-defaults'
import { titleForMonth } from './rule-match'
import { AT_VAT_RATES, isForeignCurrency, vatOrigin } from './vat-origin'

export type EntryBody = Omit<ReceiptEntry, 'at'>
export type FormField = Exclude<keyof EntryBody, 'confirmed' | 'amounts_seen' | 'cash'>
type Rates = NonNullable<EntryBody['rates']>

export interface FormState {
  values: EntryBody
  touched: readonly FormField[]   // the owner's: a reading never changes these
  seenAt: number | null           // when the reading came on screen
  tipOffer: number | null         // a tip read that is only offered: over 25 % of the bill, or no bill
  chip: AccountChip | null        // the Steuerkonto chosen, with its rule's title
  dirty: boolean                  // changed since it was opened
  baseAt: string | null           // the `at` of the entry it was opened with
  // Of „Trinkgeld“ and „Bezahlt“, the one that stays when the bill changes; the other follows
  anchor: 'tip' | 'paid' | null
  // „Welcher Satz?“ answered: the rates there were, and the one for the rest of the bill
  pick: { base: Rates; percent: number } | null
  // The receipt's dates the chips' titles may have been made for
  chipDates: readonly string[]
}

// Amounts that just came on screen can't be confirmed for a second: a tap on its way was not for them
export const SETTLE_MS = 1000
// The rates „Welcher Satz?“ offers
export const RATE_CHOICES: readonly number[] = [...AT_VAT_RATES, 0]
const MEAL_CHIP: AccountChip = { account: MEAL_ACCOUNT, ba_amount: 50, ba_tax: 100, from: 'earlier' }
const MERCHANT_MAX = 120
const LABEL_MAX = 100
const AMOUNT_MAX = 1_000_000

const BLANK: EntryBody = {
  confirmed: false, amounts_seen: false, merchant: null, date: null, currency: null, bill: null, tip: null, paid: null, rates: null,
  with: '', title: '', account: '', ba_amount: 100, ba_tax: 100, rental: false,
}
const FIELDS = Object.keys(BLANK).filter(k => k !== 'confirmed' && k !== 'amounts_seen') as FormField[]
// Not there for a card receipt, so its entry stays what it always was
const paidIn = (e: Pick<EntryBody, 'cash'>): Pick<EntryBody, 'cash'> => (e.cash ? { cash: true } : {})

const DAY = 86_400_000
const near = (a: number, b: number) => Math.abs(cents(a) - cents(b)) <= 2
const isAtRate = (rate: number) => rate === 0 || AT_VAT_RATES.includes(rate)
const sumOf = (rates: Rates) => rates.reduce((s, r) => s + cents(r.gross), 0)
// An amount that can be saved (parseReceiptEntry): whole cents, not below 0
const amountOf = (v: number | null | undefined): number | null => (v == null || !Number.isFinite(v) || v < 0 || v > AMOUNT_MAX ? null : cents(v) / 100)
const whole = (percent: number, bill: number | null): Rates => [{ percent, gross: bill ?? 0, label: '' }]

// One entry per rate, as it is booked: a discount read as a line of its own goes off its rate
function merged(rates: Rates): Rates {
  const by = new Map<number, { labels: string[]; amount: number }>()
  for (const r of rates) {
    const at = by.get(r.percent) ?? { labels: [], amount: 0 }
    const label = r.label.trim()
    if (label && !at.labels.includes(label)) at.labels.push(label)
    at.amount += cents(r.gross)
    by.set(r.percent, at)
  }
  return [...by].map(([percent, r]) => ({ percent, gross: r.amount / 100, label: r.labels.join(', ').slice(0, LABEL_MAX) }))
}

// Bottles given back or a voucher, on a line of its own at 0 %: nothing is booked below zero, so it goes off the
// highest rate that holds it, and the Vorsteuer is never more than the receipt shows
function withoutMinus(rates: Rates): Rates {
  const minus = rates.find(r => r.percent === 0 && r.gross < 0)
  const from = minus && rates.filter(r => cents(r.gross) + cents(minus.gross) > 0).sort((a, b) => b.percent - a.percent)[0]
  return minus && from ? merged(rates.flatMap(r => (r === minus ? [] : r === from ? [r, { ...minus, percent: r.percent }] : [r]))) : rates
}

// ─── What the photo says ────────────────────────────────────────────────────────

const hasReading = (item: InboxPhoto | null): boolean => !!item && (!!item.read || !!item.photo)

// Another country's bill, by the seller's country or UID, else by a rate that is none of Austria's
// unless the owner corrected it; both are 0 % on the line (receipt-data.ts isAbroad)
function abroadBy(rates: Rates | null, item: InboxPhoto | null): 'seller' | 'rate' | null {
  if (vatOrigin(item?.photo?.country, item?.read?.vatin).origin === 'foreign') return 'seller'
  if (rates?.some(r => r.percent > 0 && isAtRate(r.percent))) return null
  return item?.photo?.vat_lines.some(l => !isAtRate(l.vat_percent)) ? 'rate' : null
}

// The tip and the paid total the form begins with. A tip on the receipt up to 25 % of the bill, and a
// restaurant's paid total up to 25 % above it, are filled in; more is only offered, as is a tip without
// a bill to compare it with
function tipStart(bill: number | null, tip: number | null, paid: number | null, restaurant: boolean): Pick<FormState, 'tipOffer' | 'anchor'> & { tip: number | null; paid: number | null } {
  const none = { tip: null, paid: null, tipOffer: null, anchor: null }
  const usual = (t: number) => bill != null && cents(t) * 4 <= cents(bill)
  if (tip != null && cents(tip) > 2) {
    if (bill == null) return { ...none, paid, tipOffer: tip, anchor: paid == null ? null : 'paid' }
    return usual(tip) ? { tip, paid: paid ?? linkTipPaid(bill, 'tip', tip).paid, tipOffer: null, anchor: 'tip' } : { ...none, tipOffer: tip }
  }
  if (paid == null || (bill != null && cents(paid) === cents(bill))) return none
  if (bill == null || paid < bill || near(paid, bill)) return { ...none, paid, anchor: 'paid' }
  const over = (cents(paid) - cents(bill)) / 100
  return restaurant && usual(over) ? { tip: over, paid, tipOffer: null, anchor: 'paid' } : { ...none, tipOffer: over }
}

// ─── The state ──────────────────────────────────────────────────────────────────

// „Trinkgeld“ and „Bezahlt“ with this bill
function linked(v: EntryBody, anchor: FormState['anchor'], bill: number | null): Pick<EntryBody, 'tip' | 'paid'> {
  if (!anchor) return { tip: v.tip, paid: v.paid }
  if (bill == null) return { tip: anchor === 'tip' ? v.tip : null, paid: anchor === 'paid' ? v.paid : null }
  const next = linkTipPaid(bill, anchor, v[anchor])
  return { tip: next.tip != null && anchor === 'paid' && cents(next.tip) <= 2 ? null : next.tip, paid: next.paid }
}

const picked = (base: Rates, percent: number, bill: number | null): Rates => {
  const rest = cents(bill ?? 0) - sumOf(base)
  return rest > 2 && base.some(r => r.gross > 0) ? merged([...base, { percent, gross: rest / 100, label: '' }]) : whole(percent, bill)
}

// The rates with this bill: „Welcher Satz?“ answered again for the new rest; the one rate that was the
// whole bill stays it; others are the owner's to change
function ratesAt(s: FormState, bill: number | null): EntryBody['rates'] {
  const { rates, bill: was } = s.values
  if (s.pick) return picked(s.pick.base, s.pick.percent, bill)
  if (bill == null || rates?.length !== 1 || (was != null && !near(rates[0].gross, was))) return rates
  return [{ ...rates[0], gross: bill }]
}

const touch = (s: FormState, ...fields: FormField[]) => [...s.touched.filter(f => !fields.includes(f)), ...fields]

// The account the form begins with: the one Buchungsregel that fits; else Besprechungskosten for a
// restaurant, or where a guest was named before the reading
function preselect(s: FormState, item: InboxPhoto | null): FormState {
  if (s.touched.includes('account')) return s
  const rules = (item?.chips ?? []).filter(c => c.from === 'rule')
  const chip = rules.length === 1 ? rules[0] : s.values.with.trim() || item?.photo?.is_restaurant ? MEAL_CHIP : null
  const own = (f: 'ba_amount' | 'ba_tax') => (s.touched.includes(f) ? s.values[f] : chip?.[f] ?? 100)
  return { ...s, chip, values: { ...s.values, account: chip?.account ?? '', ba_amount: own('ba_amount'), ba_tax: own('ba_tax') } }
}

const sameChip = (a: AccountChip, b: AccountChip) => isSameTitle(a.account, b.account) && (a.title ?? '') === (b.title ?? '')
const isSameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

// A stored entry as values and what of it is the owner's: all of it once the amounts were seen, else
// what is there. A tip of 0 says that there is none (toEntry)
function fromEntry(e: EntryBody): Pick<FormState, 'values' | 'touched' | 'anchor'> {
  const values = { ...BLANK, ...Object.fromEntries(FIELDS.map(f => [f, e[f]])), ...paidIn(e) } as EntryBody
  const touched = FIELDS.filter(f => e.amounts_seen
    || (f === 'ba_amount' || f === 'ba_tax' ? !!e.account || e[f] !== 100 : e[f] != null && e[f] !== '' && e[f] !== false))
  const anchor = values.tip != null ? 'tip' : values.paid != null ? 'paid' : null
  return { values: { ...values, tip: values.tip || null }, touched, anchor }
}

/**
 * The form as it opens: what the owner entered before (`kept`: changes of theirs that are only on this
 * device, before what is stored), then the reading if there is one. `item` null: the photo is not on
 * the server yet.
 */
export function startForm(item: InboxPhoto | null, now: number, kept?: EntryBody | null): FormState {
  const stored = item ? entryOf(item) : null
  const from = kept ?? stored
  let s: FormState = {
    ...(from ? fromEntry(from) : { values: BLANK, touched: [], anchor: null }),
    seenAt: null, tipOffer: null, chip: null, dirty: !!kept, baseAt: stored?.at ?? null, pick: null,
    chipDates: [stored?.date, item?.read?.date].flatMap(d => (d ? [d] : [])),
  }
  if (from?.account) {
    const same = (item?.chips ?? []).filter(c => isSameTitle(c.account, from.account))
    // The title it was saved with is the rule's: not one the owner typed
    const chip = same.find(c => ruleTitle({ ...s, chip: c }) === from.title) ?? same[0]
      ?? { account: from.account, ba_amount: from.ba_amount, ba_tax: from.ba_tax, from: 'earlier' as const }
    s = { ...s, chip }
    if (from.title && ruleTitle(s) === from.title) s = { ...s, values: { ...s.values, title: '' }, touched: s.touched.filter(f => f !== 'title') }
  }
  return item ? withReading(s, item, now) : preselect(s, null)
}

/** The reading came: it fills in what the owner has not entered. Without one, or a second time, nothing changes. */
export function withReading(s: FormState, item: InboxPhoto, now: number): FormState {
  if (!hasReading(item) || s.seenAt != null) return s.seenAt == null ? preselect(s, item) : s
  const own = (f: FormField) => s.touched.includes(f)
  const { read, photo } = item
  const v = s.values
  const currency = own('currency') ? v.currency : read?.currency?.trim().slice(0, 40) || null
  const foreign = isForeignCurrency(currency)
  const readBill = foreign ? null : amountOf(photo?.bill)
  const bill = own('bill') ? v.bill : readBill
  const next: EntryBody = {
    ...v, currency, bill,
    merchant: own('merchant') ? v.merchant : photo?.merchant?.trim().slice(0, MERCHANT_MAX) || null,
    date: own('date') ? v.date : read?.date ?? null,
    rental: own('rental') ? v.rental : photo?.car_cost === 'rental',
  }
  // A slip says no tax, a bill from abroad none that Mado books: one line at 0 %
  if (!own('rates')) {
    const lines = (photo?.vat_lines ?? []).map(l => ({ percent: l.vat_percent, gross: l.amount_gross, label: l.label }))
    const rates = withoutMinus(merged(lines).filter(r => cents(r.gross) !== 0))
    const one = rates.length === 1 && readBill != null && near(rates[0].gross, readBill) && bill != null
    next.rates = foreign ? null : abroadBy(null, item) || photo?.card_slip_only ? whole(0, bill) : one ? [{ ...rates[0], gross: bill }] : rates
  } else next.rates = ratesAt(s, bill)
  const tip = own('tip') || own('paid')
    ? { ...(bill === v.bill ? { tip: v.tip, paid: v.paid } : linked(v, s.anchor, bill)), tipOffer: null, anchor: s.anchor }
    : foreign ? { tip: null, paid: null, tipOffer: null, anchor: null }
    : tipStart(bill, amountOf(photo?.tip), own('bill') && bill !== readBill ? null : amountOf(photo?.paid_total), !!photo?.is_restaurant)
  const dates = [...s.chipDates, ...(read?.date && !s.chipDates.includes(read.date) ? [read.date] : [])]
  return preselect({ ...s, values: { ...next, tip: tip.tip, paid: tip.paid }, tipOffer: tip.tipOffer, anchor: tip.anchor, seenAt: now, chipDates: dates }, item)
}

/** A field the owner changed. */
export function edit<K extends FormField>(s: FormState, field: K, value: EntryBody[K]): FormState {
  const values: EntryBody = { ...s.values, [field]: value }
  const next: FormState = { ...s, values, touched: touch(s, field), dirty: true }
  if (field === 'bill') {
    const bill = amountOf(value as number | null)
    // The bill was misread, not its rates: they make up this one, so none is asked for any more
    const read = s.pick && s.pick.base.length > 1 && bill != null && Math.abs(sumOf(s.pick.base) - cents(bill)) <= 2 ? s.pick.base : null
    return { ...next, ...(read ? { pick: null } : {}), values: { ...values, bill, ...linked(s.values, s.anchor, bill), rates: read ?? ratesAt(s, bill) } }
  }
  if (field === 'tip' || field === 'paid') {
    const amount = amountOf(value as number | null)
    const typed = { ...s.values, tip: null, paid: null, [field]: amount }
    // Only the one entered is the owner's: the other follows it, whatever is read
    const touched = [...s.touched.filter(f => f !== 'tip' && f !== 'paid'), field]
    return { ...next, touched, tipOffer: null, anchor: field, values: { ...typed, ...linked(typed, field, s.values.bill) } }
  }
  if (field === 'rates') return { ...next, pick: null }
  // BA USt follows a private share as it does at the line (row-defaults.ts), unless it was set apart
  if (field === 'ba_amount') {
    const follows = (share: number) => defaultDeductTaxPercent(isBewirtungAccount(values.account), share)
    return s.values.ba_tax === follows(s.values.ba_amount)
      ? { ...next, touched: touch(next, 'ba_tax'), values: { ...values, ba_tax: follows(values.ba_amount) } } : next
  }
  // A guest named before the reading: a meal
  return field === 'with' && s.seenAt == null ? preselect(next, null) : next
}

/** „Karte“ or „Bar“: nothing else in the form changes. */
export function payBy(s: FormState, cash: boolean): FormState {
  if (!s.values.cash === !cash) return s
  const values = { ...s.values }
  delete values.cash
  return { ...s, dirty: true, values: { ...values, ...(cash ? { cash } : {}) } }
}

/** „Wofür war das?“ answered, with the account's BA values; null: no longer. */
export function takeChip(s: FormState, chip: AccountChip | null): FormState {
  const { account, ba_amount, ba_tax } = chip ?? { account: '', ba_amount: 100, ba_tax: 100 }
  return { ...s, chip, dirty: true, touched: touch(s, 'account', 'ba_amount', 'ba_tax'), values: { ...s.values, account, ba_amount, ba_tax } }
}

/** „Welcher Satz?“ answered: the rate of what the rates read leave of the bill, or of all of it. */
export function pickRate(s: FormState, percent: number): FormState {
  const pick = { base: s.pick?.base ?? s.values.rates ?? [], percent }
  return { ...s, pick, dirty: true, touched: touch(s, 'rates'), values: { ...s.values, rates: picked(pick.base, percent, s.values.bill) } }
}

// ─── The entry ──────────────────────────────────────────────────────────────────

// A Buchungsregel's own title, for the receipt's month: the one it was made for when the owner did not
// change the date. A restaurant's is always „Besprechungskosten - …“ (receiptTitle)
function ruleTitle(s: Pick<FormState, 'chip' | 'values' | 'chipDates'>): string {
  const { chip, values } = s
  if (chip?.from !== 'rule' || !chip.title || isMealAccount(chip.account)) return ''
  const title = !values.date || s.chipDates.some(d => d.slice(0, 7) === values.date?.slice(0, 7)) ? chip.title
    : s.chipDates.reduce((t, d) => titleForMonth(t, d, values.date!), chip.title)
  return title.slice(0, TITLE_MAX).trim()
}

// What stands in the form as an entry whose amounts were seen
function shown(s: FormState): EntryBody {
  const v = s.values
  const foreign = isForeignCurrency(v.currency)
  return {
    ...v, confirmed: true, amounts_seen: true, merchant: v.merchant?.trim() || null, date: v.date || null,
    ...(foreign ? { bill: null, tip: null, paid: v.cash ? v.paid : null } : {}),
    // A line read that is none of the bill's is emptied: it stays on screen and isn't sent
    rates: foreign || v.rental ? null : v.rates?.some(r => cents(r.gross) > 0) ? v.rates.filter(r => cents(r.gross) !== 0) : v.rates,
    with: v.with.trim(), title: v.title.trim() || ruleTitle(s),
  }
}

/**
 * The entry as it is saved. `confirmed` („Passt“): as everything is shown, once the reading was on
 * screen or all that is needed was typed; before that the amounts are not seen, and what the owner did
 * not enter is null, for the reading to fill in. Not confirmed (a draft): what the owner entered.
 */
export function toEntry(s: FormState, confirmed: boolean): EntryBody {
  const all = shown(s)
  if (confirmed && (s.seenAt != null || !entryProblems(all).length)) return all
  const own = (f: FormField) => s.touched.includes(f)
  const chosen = confirmed || own('account')
  // Taken out by the owner: 0, or the tip read would come back
  const noTip = (own('tip') || own('paid')) && all.tip == null && all.paid == null
  return {
    ...BLANK, confirmed, ...paidIn(all),
    merchant: own('merchant') ? all.merchant : null, date: own('date') ? all.date : null, currency: own('currency') ? all.currency : null,
    bill: own('bill') ? all.bill : null, tip: noTip ? 0 : own('tip') ? all.tip : null, paid: own('paid') ? all.paid : null,
    rates: own('rates') ? all.rates : null, with: all.with, title: chosen ? all.title : s.values.title.trim(), rental: own('rental') && all.rental,
    account: chosen ? all.account : '',
    ba_amount: chosen || own('ba_amount') ? all.ba_amount : 100, ba_tax: chosen || own('ba_tax') ? all.ba_tax : 100,
  }
}

/** What „bar buchen“ names: the euros paid, as they stand in the form. */
export const chargedIn = (s: FormState): number | null => receiptFigures(shown(s), null).charged

// Once the amounts were seen, a tip of 0 is none
const key = (e: EntryBody) => JSON.stringify([
  e.confirmed, e.amounts_seen, !!e.cash, ...FIELDS.map(f => (f === 'rates' ? e.rates?.map(r => [r.percent, r.gross, r.label]) ?? null : f === 'tip' && e.amounts_seen ? e.tip || null : e[f])),
])
/** Whether two entries say the same, whenever they were saved. */
export const sameEntry = (a: EntryBody, b: EntryBody): boolean => key(a) === key(b)

/**
 * The form closed without „Passt“ („Später“, the app put away): changes are sent as a draft, but never
 * in place of an entry the owner confirmed. Those are only kept on this device (`keep`), and said.
 */
export function putAway(s: FormState, stored: EntryBody | null): { send?: EntryBody; keep?: EntryBody } {
  if (!s.dirty || (!s.touched.length && !s.values.cash === !stored?.cash)) return {}
  const draft = toEntry(s, false)
  if (!stored?.confirmed) return sameEntry(draft, stored ?? BLANK) ? {} : { send: draft }
  if (stored.amounts_seen) return sameEntry(toEntry(s, true), stored) ? {} : { keep: draft }
  // Confirmed before the reading, with the account then preselected: only what the owner chose counts
  const own = <F extends 'title' | 'account' | 'ba_amount' | 'ba_tax'>(f: F) => (s.touched.includes(f) ? draft : stored)[f]
  return sameEntry({ ...draft, confirmed: true, title: own('title'), account: own('account'), ba_amount: own('ba_amount'), ba_tax: own('ba_tax') }, stored) ? {} : { keep: draft }
}

// ─── What the form shows ────────────────────────────────────────────────────────

export interface FormView {
  // Only a card slip; a car's running costs, which the mileage allowance covers, or a rental car; from
  // abroad; Besprechungskosten; anything else
  mode: 'reading' | 'meal' | 'shop' | 'foreign' | 'car' | 'slip' | 'unread'
  title: ReturnType<typeof receiptTitle> | null
  problems: (ReturnType<typeof entryProblems>[number] | 'future')[]
  settled: boolean                // the amounts have been on screen long enough for a tap
  canConfirm: boolean             // „Passt“; „bar buchen“ not while Mado still reads, as it books what is shown
  who: boolean                    // „Mit wem?“
  tips: boolean                   // „Trinkgeld“ and „Bezahlt“
  rate: 'ask' | 'change' | null   // „Welcher Satz?“: due, only under „Ändern“, or none to choose
  what: boolean                   // „Wofür war das?“: not where a restaurant says it
}

/** `reading`: the photo is still on its way up, waiting to be read or being read. */
export function formView(s: FormState, item: InboxPhoto | null, reading: boolean, now: number): FormView {
  const v = s.values
  const photo = s.seenAt == null ? null : item?.photo ?? null
  const all = shown(s)
  const meal = isMealAccount(v.account)
  const abroad = isForeignCurrency(v.currency) ? 'currency' : s.seenAt == null ? null : abroadBy(v.rates, item)
  const mode: FormView['mode'] = s.seenAt == null ? (reading || hasReading(item) ? 'reading' : 'unread')
    : photo?.card_slip_only ? 'slip'
    : photo?.car_cost ? 'car'
    : abroad ? 'foreign'
    : meal ? 'meal' : 'shop'
  // While the reading is still to come it fills in what is missing
  const problems: FormView['problems'] = entryProblems({ ...all, amounts_seen: mode !== 'reading' })
  // It would wait for that day's statement. A day of grace: the phone may be ahead of UTC
  if (all.date && Date.parse(`${all.date}T00:00:00Z`) - now > DAY) problems.unshift('future')
  const settled = s.seenAt == null || now - s.seenAt >= SETTLE_MS
  const own = v.title.trim()
  const made = own || ruleTitle(s)
  const title = made ? { title: made.slice(0, TITLE_MAX), shortened: false } : receiptTitle({ meal, merchant: all.merchant ?? '', with: v.with, date: v.date ?? '' })
  const running = mode === 'car' && !v.rental
  const fixed = running || v.rental || mode === 'slip' || abroad === 'seller' || abroad === 'currency'
  const rest = v.bill != null && !!v.rates?.length && cents(v.bill) - sumOf(v.rates) > 2
  return {
    mode, problems, settled, canConfirm: settled && !problems.length && !running && !(v.cash && mode === 'reading'),
    title: title.title ? title : null,
    who: !running && (mode === 'reading' || mode === 'unread' || meal || !!v.with),
    // Once there they stay, also emptied: a tip misread is typed again
    tips: !running && abroad !== 'currency' && (s.anchor != null || s.tipOffer != null || (mode !== 'reading' && (meal || !!photo?.is_restaurant))),
    rate: fixed ? null : mode === 'unread' || problems.includes('rate') || rest ? 'ask' : 'change',
    what: !running && !(meal && !!photo?.is_restaurant && !item?.chips.some(c => c.from === 'rule')),
  }
}

/** The Steuerkonten offered with one tap: the photo's, Besprechungskosten where it can be a meal, and the one chosen. */
export function offeredChips(s: FormState, item: InboxPhoto | null): { chip: AccountChip; chosen: boolean }[] {
  const chips = [...(item?.chips ?? [])]
  const add = (c: AccountChip) => { if (!chips.some(x => isSameTitle(x.account, c.account))) chips.push(c) }
  if (item?.photo?.is_restaurant || s.values.with.trim() || (item?.unread && !hasReading(item))) add(MEAL_CHIP)
  if (s.chip) add(s.chip)
  const at = s.chip && (chips.find(c => sameChip(c, s.chip!)) ?? chips.find(c => isSameTitle(c.account, s.chip!.account)))
  return chips.map(chip => ({ chip, chosen: chip === at }))
}

// ─── „Anderes …“ ────────────────────────────────────────────────────────────────

export type AccountChoice = Omit<AccountChip, 'from' | 'title'>
/** A year's; 'year_missing': the owner has to create the year in Bookamat first; null: not readable right now. */
export type AccountsRead = AccountChoice[] | 'year_missing' | null

/**
 * The year's Steuerkonten to search in, with the BA values each is booked with: Bookamat's fixed ones,
 * else all of it — a meal half. No „Privatentnahmen“: what was paid by the business card and is
 * private is chosen at the line.
 */
export function accountChoices(lists: Pick<BookamatAccounts, 'cost_accounts'>): AccountChoice[] {
  const out: AccountChoice[] = []
  for (const a of lists.cost_accounts ?? []) {
    if (isPrivateAccountName(a.name) || out.some(o => o.account === a.name)) continue
    const lock = locksOf(a)
    out.push({ account: a.name, ba_amount: lock.amount ?? (isMealAccount(a.name) ? MEAL_CHIP.ba_amount : 100), ba_tax: lock.tax ?? 100 })
  }
  return out
}
