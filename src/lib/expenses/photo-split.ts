// What a photo of a Beleg asks before its debit is booked (Job 2): a bill with several VAT rates, a
// tip or a rate Mado could not read is not booked as a whole at a Buchungsregel's one rate. „So
// buchen“ (photoSplit) offers it as one line per rate, the tip on its own — or says why it can't.
//
// Pure and client-safe.
import type { BankLineHandRead, BankLineReview, BankLineSplit, PhotoRead } from '@/types'
import type { BookamatAccounts, BookingPayload, EasybankTransaction } from './types'
import type { Prepared } from './receipt-data'
import { isPrivateAccountName } from './ai-answer'
import { cents } from './money'
import { NOT_INVOICE } from './receipt-match'
import { handReadOf } from './receipt-state'
import { accountByTitle, taxTitleAt } from './rules'
import { keineVorsteuerOf, purchasePool, vorsteuerInlandOf } from './tax-accounts'
import { AT_VAT_RATES, isForeignCurrency, vatOrigin } from './vat-origin'

// Two amounts within 2 cents are the same, as everywhere in the expenses
const same = (a: number, b: number) => Math.abs(cents(a) - cents(b)) <= 2

/**
 * A tip only the debit shows: a restaurant's bill read, no tip and no paid total on it, and the debit
 * up to 25 % above it. More is no tip Mado works out, nor is anything above a card slip, which prints
 * what was charged.
 */
export function possibleTip(photo: PhotoRead, debit: number): boolean {
  if (!photo.is_restaurant || photo.card_slip_only || photo.bill == null || photo.tip != null || photo.paid_total != null) return false
  const over = cents(debit) - cents(photo.bill)
  return over > 2 && over * 4 <= cents(photo.bill)
}

const ratesSum = (photo: PhotoRead) => photo.vat_lines.reduce((s, l) => s + cents(l.amount_gross), 0) / 100
// The rates read are not all of the bill, whatever the reader said: one is missing or misread
const ratesMissing = (photo: PhotoRead) => photo.bill != null && !!photo.vat_lines.length && !same(ratesSum(photo), photo.bill)

/**
 * Whether the owner must look at the photo before its debit is booked: several rates, a tip, a rate
 * not read (also one only the sum shows: the rates read are not all of the bill), only a card slip, or
 * a bill other than the debit (a tip, or something else in between). A total not read is what the
 * rates add up to; with neither, nothing says that it is the debit — but one in another currency
 * (`foreign`) is compared by the card's stamp (hand-receipt.ts handReadNote). Of a restaurant also a
 * bill whose rates or total were not read: neither says there is one rate and no tip.
 */
export function photoAsks(photo: PhotoRead, debit: number, foreign = false): boolean {
  if (photo.card_slip_only || photo.vat_unread || photo.tip != null) return true
  if (new Set(photo.vat_lines.map(l => l.vat_percent)).size > 1) return true
  if (photo.is_restaurant && (photo.bill == null || !photo.vat_lines.length)) return true
  if (ratesMissing(photo)) return true
  if (foreign) return false
  const total = photo.bill ?? (photo.vat_lines.length ? ratesSum(photo) : null)
  return total == null || !same(total, debit)
}

// ─── „So buchen“ ────────────────────────────────────────────────────────────────

// Why no split is offered, in the order it is asked: the first one is said
export type SplitRefusal =
  | 'card_slip' | 'foreign' | 'car' | 'fee' | 'no_rates' | 'sum' | 'tip_high' | 'no_account' | 'private' | 'no_tax_account'
// `tipFrom`: the tip as the photo says it, or only what the debit is above the bill. `receipt`: what
// of the Beleg's figures speaks against the debit
export type PhotoSplit =
  | { kind: 'offer'; sha256: string; lines: BankLineSplit[]; tipFrom: 'receipt' | 'debit' | null }
  | { kind: 'refused'; why: SplitRefusal; receipt: number | null; debit: number }

export const TIP_LINE = 'Trinkgeld'
// A split line's label (review.ts parseSplits)
const LABEL_MAX = 100

export type RateValues = { bill: number | null; tip: number | null; paid: number | null; restaurant: boolean; lines: PhotoRead['vat_lines'] }
export type RateSplit =
  | { kind: 'lines'; lines: Pick<BankLineSplit, 'label' | 'amount_gross' | 'vat_percent'>[]; tipFrom: 'receipt' | 'debit' | null }
  | { kind: 'refused'; why: Extract<SplitRefusal, 'no_rates' | 'sum' | 'tip_high'>; receipt: number | null }

/**
 * A bill as the lines it is booked in, in whole cents: one per VAT rate, then the tip at 0 % — a tip
 * is no part of the bill, and holds no USt. They make up the debit exactly (up to 2 cents of
 * rounding go onto the largest taxed line), or it says why not: the rates' sum is the bill, and with
 * the tip what was paid and what was debited. A tip nobody wrote down is what a restaurant's debit is
 * above the bill, up to 25 % — never without the bill's own total to say that the rates are all of
 * it. No accounts: photoSplit adds them.
 */
export function splitRates({ bill, tip, paid, restaurant, lines }: RateValues, debit: number): RateSplit {
  const byRate = new Map<number, { labels: string[]; amount: number }>()
  for (const l of lines) {
    const rate = byRate.get(l.vat_percent) ?? { labels: [], amount: 0 }
    const label = l.label.trim()
    if (label && !rate.labels.includes(label)) rate.labels.push(label)
    rate.amount += cents(l.amount_gross)
    byRate.set(l.vat_percent, rate)
  }
  const rates = [...byRate].map(([vat_percent, r]) => ({ label: r.labels.join(', ').slice(0, LABEL_MAX), vat_percent, amount: r.amount }))
  // A rate with nothing on it, or less, is none that can be booked
  if (!rates.length || rates.some(r => r.amount <= 0)) return { kind: 'refused', why: 'no_rates', receipt: bill }

  const near = (a: number, b: number) => Math.abs(a - b) <= 2
  const charged = cents(debit)
  const sum = rates.reduce((s, r) => s + r.amount, 0)
  // The first of these figures that is not the debit: one that is would ask nothing
  const refused = (...figures: (number | null)[]): RateSplit =>
    ({ kind: 'refused', why: 'sum', receipt: (figures.find(f => f != null && !near(cents(f), charged)) ?? sum / 100) })

  if (bill != null && !near(sum, cents(bill))) return refused(sum / 100, bill)
  const withTip = tip == null ? null : (sum + cents(tip)) / 100
  // What the bill says was paid is the debit, and so are its rates with the tip it names
  if ((paid != null && !near(cents(paid), charged)) || (withTip != null && !near(cents(withTip), charged))) {
    return bill == null ? refused(sum / 100, withTip, paid) : refused(paid, withTip, sum / 100)
  }
  let tipCents = tip == null ? 0 : cents(tip)
  let tipFrom: 'receipt' | 'debit' | null = tipCents > 0 ? 'receipt' : null
  const over = charged - sum - tipCents
  if (over < -2 || over > 2) {
    if (bill == null || !restaurant || over < 0) return refused(sum / 100)
    if (over * 4 > sum) return paid == null ? { kind: 'refused', why: 'tip_high', receipt: bill } : refused(sum / 100)
    tipCents = over
    tipFrom = paid == null ? 'debit' : 'receipt'
  }
  const taxed = rates.filter(r => r.vat_percent > 0)
  const largest = (taxed.length ? taxed : rates).reduce((a, b) => (b.amount > a.amount ? b : a))
  largest.amount += charged - sum - tipCents
  return {
    kind: 'lines', tipFrom,
    lines: [...rates, ...(tipCents > 0 ? [{ label: TIP_LINE, vat_percent: 0, amount: tipCents }] : [])]
      .map(({ label, vat_percent, amount }) => ({ label, amount_gross: amount / 100, vat_percent })),
  }
}

// Whether the photo leaves a split to decide: several rates, a tip (named, paid, or only in a
// restaurant's debit; `goods`: without the bank's SPESEN), a rate not read or missing, only a card
// slip. Not one rate alone, nor a bill without USt: as one line it is booked right
function splitDue(photo: PhotoRead, goods: number): boolean {
  if (photo.card_slip_only || photo.vat_unread) return true
  if (!photo.vat_lines.length) return photo.is_restaurant || photo.tip != null
  if (ratesMissing(photo)) return true
  const rates = new Set(photo.vat_lines.map(l => l.vat_percent))
  if (![...rates].some(r => r > 0)) return false
  const sum = ratesSum(photo)
  return rates.size > 1 || photo.tip != null
    || (photo.paid_total != null && !same(photo.paid_total, sum))
    || (photo.is_restaurant && cents(goods) - cents(sum) > 2)
}

// The Vorsteuerkonto a split line of a photo names, of those its Steuerkonto allows: „Vorsteuer
// Inland“, at 0 % „Keine Vorsteuer“
function taxAccountAt(rate: number, lists: BookamatAccounts | null, costAccountId: number): number | undefined {
  const pool = purchasePool(lists?.purchasetax_accounts, lists?.cost_accounts?.find(c => c.id === costAccountId)?.purchasetaxaccounts)
  return (rate > 0 ? vorsteuerInlandOf(pool) : keineVorsteuerOf(pool))?.id
}

/**
 * „So buchen“ for a debit whose Beleg is a photo Mado read: the lines to book it in, or why Mado
 * offers none. null: nothing to split; the owner decided it — a split, a rate by hand, or a
 * Vorsteuerkonto other than „Vorsteuer Inland“; or the photo is a credit note or no invoice, which
 * the row asks about first (hand-receipt.ts handReadNote).
 *
 * Only an Austrian bill in euros is split, at Austrian rates, on a business Steuerkonto: abroad there
 * is no Vorsteuer Inland, a car's costs have accounts of their own (no Vorsteuer from most cars), and
 * the bank's SPESEN are on no bill. The Steuerkonto is the row's (`costAccountId`; 0: none yet), whose
 * 50 % / 100 % each line takes over (row-defaults.ts lineDefaults); `country` and `vatin` are the
 * row's too, for a photo that shows none.
 */
export function photoSplit(a: {
  hand: Pick<BankLineHandRead, 'sha256' | 'read' | 'photo'> | null
  tx: Pick<EasybankTransaction, 'amount' | 'fee'>; review: BankLineReview
  costAccountId: number; country: string; vatin: string; lists: BookamatAccounts | null
}): PhotoSplit | null {
  const { hand, tx, review, lists } = a
  const photo = hand?.photo
  const read = hand?.read
  if (!hand || !photo || !read || review.lines?.length || review.override?.tax_percent) return null
  if (read.document_type === 'credit_note' || NOT_INVOICE.includes(read.document_type ?? '')) return null
  if (!splitDue(photo, tx.amount - (tx.fee ?? 0))) return null
  const refused = (why: SplitRefusal, receipt = photo.bill): PhotoSplit => ({ kind: 'refused', why, receipt, debit: tx.amount })

  if (photo.card_slip_only) return refused('card_slip')
  const abroad = vatOrigin(photo.country ?? a.country, read.vatin ?? a.vatin).origin === 'foreign'
  if (abroad || isForeignCurrency(read.currency) || photo.vat_lines.some(l => l.vat_percent !== 0 && !AT_VAT_RATES.includes(l.vat_percent))) return refused('foreign')
  if (photo.car_cost) return refused('car')
  if (tx.fee) return refused('fee')
  if (photo.vat_unread) return refused('no_rates')
  const split = splitRates({ bill: photo.bill, tip: photo.tip, paid: photo.paid_total, restaurant: photo.is_restaurant, lines: photo.vat_lines }, tx.amount)
  if (split.kind === 'refused') return refused(split.why, split.receipt)
  // The 2 cents of rounding were all there was between them: one line, as the row books it
  if (split.lines.length < 2) return null

  if (!a.costAccountId) return refused('no_account')
  // Without the year's lists nothing is booked at all, and the row says that
  if (!lists) return null
  const cost = lists.cost_accounts?.find(c => c.id === a.costAccountId)
  if (isPrivateAccountName(cost?.name)) return refused('private')
  const own = Number(review.override?.purchasetax_account_id) || 0
  if (own && own !== taxAccountAt(20, lists, a.costAccountId)) return null
  // Each line names its Vorsteuerkonto: left out, it takes the row's (booking-payload.ts), and the
  // food would be booked on the „Keine Vorsteuer“ of an answer given before the photo
  const lines = split.lines.map(l => ({ ...l, purchasetax_account_id: taxAccountAt(l.vat_percent, lists, a.costAccountId) }))
  if (lines.some(l => !l.purchasetax_account_id)) return refused('no_tax_account')
  return { kind: 'offer', sha256: hand.sha256, lines, tipFrom: split.tipFrom }
}

// „So buchen“ for a line prepared on the phone whose debit holds another tip than confirmed there
// (`offer`): the bill's rates as confirmed, the tip as debited. The other prepared lines are booked as
// confirmed, or their holds say why not (receipt-data.ts withReceiptData): nothing is offered. Its
// Vorsteuerkonten are found by their exact titles, as the phone's lines' are
function preparedSplit(prepared: Prepared, tx: Pick<EasybankTransaction, 'amount'>, review: BankLineReview, costAccountId: number, lists: BookamatAccounts | null): PhotoSplit | null {
  const { offer, sha256 } = prepared
  if (!offer || !lists || review.lines?.length || review.override?.tax_percent) return null
  const refused = (why: SplitRefusal, receipt = offer.bill): PhotoSplit => ({ kind: 'refused', why, receipt, debit: tx.amount })
  if (!costAccountId) return refused('no_account')
  const pool = purchasePool(lists.purchasetax_accounts, lists.cost_accounts?.find(c => Number(c.id) === costAccountId)?.purchasetaxaccounts)
  const taxAt = (rate: number) => accountByTitle(pool, taxTitleAt(rate)).id
  const own = Number(review.override?.purchasetax_account_id) || 0
  if (own && own !== taxAt(20)) return null
  const split = splitRates(offer, tx.amount)
  if (split.kind === 'refused') return refused(split.why, split.receipt)
  const lines = split.lines.map(l => ({ ...l, purchasetax_account_id: taxAt(l.vat_percent) }))
  return lines.some(l => !l.purchasetax_account_id) ? refused('no_tax_account') : { kind: 'offer', sha256, lines, tipFrom: split.tipFrom }
}

/**
 * photoSplit of a line as it would be booked (`payload`): what the page offers (line-state.ts), and
 * what the booking checks again (book.ts), so both ask the same. `review`: what the owner set at the
 * line, never with the phone's values in it; `prepared`: what they prepared there.
 */
export function lineSplit(
  line: Parameters<typeof handReadOf>[0], tx: Pick<EasybankTransaction, 'amount' | 'fee'>, review: BankLineReview,
  payload: Pick<BookingPayload, 'amounts' | 'country' | 'vatin'>, lists: BookamatAccounts | null, prepared: Prepared | null = null,
): PhotoSplit | null {
  const costAccountId = Number(payload.amounts[0]?.costaccount) || 0
  if (prepared) return preparedSplit(prepared, tx, review, costAccountId, lists)
  return photoSplit({ hand: handReadOf(line), tx, review, lists, costAccountId, country: payload.country ?? '', vatin: payload.vatin ?? '' })
}

/**
 * A split line at the rate the owner gives it. One that names its Vorsteuerkonto („So buchen“) names
 * the new rate's: the editor shows none for a split line, and the old one would block the booking.
 * The owner's own lines name none: they take the row's (booking-payload.ts).
 */
export const lineAtRate = (l: BankLineSplit, rate: number, lists: BookamatAccounts | null, costAccountId: number): BankLineSplit =>
  ({ ...l, vat_percent: rate, ...(l.purchasetax_account_id ? { purchasetax_account_id: taxAccountAt(rate, lists, costAccountId) } : {}) })

/**
 * The review with a split the owner changed: one taken from a photo is theirs now (`split_edited`),
 * but holds that photo's rates still, so with another Beleg the row is not „Bereit“ (lines.ts). One
 * they begin themselves, also after the photo's was removed, is no photo's.
 */
export const reviewWithSplit = (review: BankLineReview, lines: BankLineSplit[]): BankLineReview =>
  ({ ...review, lines, ...(lines.length && review.split_from ? { split_edited: true } : { split_from: undefined, split_edited: undefined }) })

/**
 * reviewWithSplit as the line's editor saves it (`typed`: the owner's own review). The lines it shows
 * may be those prepared on the phone, in no review: changed, they are the owner's, of that photo's
 * rates; emptied, the rate the row shows is kept with that (`rate`) — with none of their own set, the
 * phone's lines would be back.
 */
export function splitOnLine(typed: BankLineReview, prepared: Pick<Prepared, 'sha256'> | null, rate: string | undefined, lines: BankLineSplit[]): BankLineReview {
  if (!prepared) return reviewWithSplit(typed, lines)
  const next = reviewWithSplit(typed.lines?.length ? typed : { ...typed, split_from: prepared.sha256 }, lines)
  return lines.length || next.override?.tax_percent ? next : { ...next, override: { ...next.override, tax_percent: rate || '0' } }
}

/**
 * The review with a field the owner set (`null`: taken back). Their Vorsteuerkonto for the row is
 * also its split lines': „So buchen“'s stop naming theirs, or the row would show „Keine Vorsteuer“
 * and book „Vorsteuer Inland“.
 */
export function reviewWithField(review: BankLineReview, key: string, value: string | null): BankLineReview {
  const override = { ...(review.override ?? {}) }
  if (value === null) delete override[key]
  else override[key] = value
  if (key !== 'purchasetax_account_id' || !review.lines?.length) return { ...review, override }
  return { ...review, override, lines: review.lines.map(l => ({ ...l, purchasetax_account_id: undefined })) }
}
