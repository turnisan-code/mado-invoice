// A card receipt the owner prepared on the phone (Job 2): what they entered under „Belege“ waits with
// the photo, and once the statement has its debit and Mado attached the photo, the line is filled in
// with it (withReceiptData) — ticked only when the debit is, to the cent, what they confirmed and
// nothing else speaks against it. The entry is laid over the line's review at every read, never
// written into it: what the owner sets at the line wins, and with the photo its entry goes too.
//
// Pure and client-safe: the phone's page, the statement's page and the server read the same rules.
import type { BankLineHandRead, BankLineReview, BankLineSplit, PhotoRead, ReceiptData, ReceiptEntry } from '@/types'
import type { BookamatAccounts, MatchedTransaction } from './types'
import type { ReceiptRead } from './receipt-match'
import { isPrivateAccountName } from './ai-answer'
import { locksOf } from './account-locks'
import { bookingDateOf, cardAbroad, cardAtNight, cardDay, cardForeignAmount, realIso } from './booking-dates'
import { handPhotoNote, PHOTO_UNREAD_NOTE } from './hand-receipt'
import { cents, eur } from './money'
import { splitRates, type RateValues } from './photo-split'
import { defaultDeductTaxPercent, isBewirtungAccount, resolveExpenseDefaults } from './row-defaults'
import { normName } from './rule-accounts'
import { MONTHS } from './rule-match'
import { accountByTitle, taxTitleAt } from './rules'
import { purchasePool } from './tax-accounts'
import { AT_VAT_RATES, isForeignCurrency, vatOrigin } from './vat-origin'
import { counterpartyVatin } from './vatin'

// A restaurant's Steuerkonto, by this exact title only: a similar one („Besprechungsraum Miete“) is
// another account
export const MEAL_ACCOUNT = 'Besprechungskosten'
export const isMealAccount = (title: string | null | undefined): boolean => normName(title) === normName(MEAL_ACCOUNT)

const DAY = 86_400_000
const dayNo = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY
const near = (a: number, b: number) => Math.abs(a - b) <= 2
const isAtRate = (rate: number) => rate === 0 || AT_VAT_RATES.includes(rate)
const asPercent = (n: number) => `${String(n).replace('.', ',')} %`

// ─── The photos under „Belege“ ──────────────────────────────────────────────────

export type PhotoState = 'uploading' | 'reading' | 'unread' | 'missing' | 'check' | 'ready' | 'attached'
// A Steuerkonto offered with one tap: a Buchungsregel's that fits the merchant (with the title it
// makes), or an earlier booking's
export interface AccountChip { account: string; ba_amount: number; ba_tax: number; from: 'rule' | 'earlier'; title?: string }
export interface InboxPhoto {
  path: string; name: string
  added: string | null            // when it was uploaded
  sha256: string | null
  read: ReceiptRead | null; photo: PhotoRead | null; unread: BankLineHandRead['unread']
  data: ReceiptData | null; chips: AccountChip[]
  load_failed?: true              // what is kept beside it can't be read right now: no form, no save
  line?: { id: string; label: string } // the statement line that has it
  paid?: 'cash' | 'card'          // how it was paid, as the photo says it: a hint, no more
  cash?: CashState                // what became of its booking; not there: none, and none under way
}
// A receipt paid in cash, once „bar buchen“ was tapped. running: being booked right now; unclear: how the
// last attempt ended isn't known, `look_in` seconds from now Bookamat can say it
export interface CashState {
  state: 'running' | 'unclear' | 'booked'
  look_in?: number
  booking?: { id: string; date: string; amount: number; title: string }
  photo?: boolean                 // false: the photo isn't in Bookamat yet
}

// What the owner entered for this photo (another file's entry is none of its)
export const entryOf = (p: Pick<InboxPhoto, 'data' | 'sha256'>): ReceiptEntry | null =>
  p.data?.entry && (!p.sha256 || p.data.sha256 === p.sha256) ? p.data.entry : null

// Still to be read. One on a line, or booked as paid in cash or perhaps so, takes no reading any more
export const neverRead = (p: InboxPhoto): boolean => !p.read && !p.photo && !p.unread && !p.load_failed && !p.line && !p.cash

// Where a photo stands; `local`: what only this device knows of it (null: a photo not on the server yet)
export function photoState(p: InboxPhoto | null, local?: 'uploading' | 'reading'): PhotoState {
  if (local === 'uploading' || !p) return local ?? 'uploading'
  if (p.line) return 'attached'
  if (p.load_failed) return 'unread'
  const entry = entryOf(p)
  if (entry?.confirmed && entry.amounts_seen) return 'ready'
  if (local) return local
  if (p.unread || (!p.read && !p.photo)) return 'unread'
  return entry?.confirmed ? 'check' : 'missing'
}

// Whether the debit should be on the statement by now: the newest line is 8 days or more after the
// receipt's date
export const noDebitYet = (date: string | null, newestBookedOn: string | null): boolean =>
  realIso(date) && realIso(newestBookedOn) && dayNo(newestBookedOn) - dayNo(date) >= 8

// ─── The entry ──────────────────────────────────────────────────────────────────

type EntryBody = Omit<ReceiptEntry, 'at'>

const AMOUNT_MAX = 1_000_000
const RATES_MAX = 6
const NAME_MAX = 120
const LABEL_MAX = 100
// A booking's title in Bookamat
export const TITLE_MAX = 50

const twoDecimals = (v: number) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6
const num = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && twoDecimals(v)
const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const orNull = (ok: (v: unknown) => boolean) => (v: unknown) => v === null || ok(v)
const bool = (v: unknown) => typeof v === 'boolean'
const amount = orNull(v => num(v, 0, AMOUNT_MAX))
const percent = (v: unknown) => num(v, 0, 100)
const RATE_KEYS = ['percent', 'gross', 'label']
const isRate = (v: unknown): boolean => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  // A discount can be read as a rate below 0: it is no rate to book (entryProblems), but nothing to lose
  return Object.keys(o).every(k => RATE_KEYS.includes(k)) && percent(o.percent) && num(o.gross, -AMOUNT_MAX, AMOUNT_MAX) && str(o.label, LABEL_MAX)
}
const ENTRY: Record<Exclude<keyof EntryBody, 'cash'>, (v: unknown) => boolean> = {
  confirmed: bool, amounts_seen: bool,
  merchant: orNull(v => str(v, NAME_MAX)), date: orNull(v => typeof v === 'string' && realIso(v)), currency: orNull(v => str(v, 40)),
  bill: amount, tip: amount, paid: amount,
  rates: orNull(v => Array.isArray(v) && v.length <= RATES_MAX && v.every(isRate)),
  with: v => str(v, NAME_MAX), title: v => str(v, TITLE_MAX), account: v => str(v, NAME_MAX),
  ba_amount: percent, ba_tax: percent, rental: bool,
}

/**
 * What the owner's device sends, checked: every field there and in its form, none unknown, else null.
 * The values come back as they were sent, so the device finds its own entry again in an answer.
 */
export function parseReceiptEntry(v: unknown): EntryBody | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const { cash, ...o } = v as Record<string, unknown>
  const keys = Object.keys(ENTRY) as (keyof typeof ENTRY)[]
  if (Object.keys(o).length !== keys.length || !keys.every(k => Object.hasOwn(o, k) && ENTRY[k](o[k]))) return null
  if (cash !== undefined && cash !== true) return null
  return { ...Object.fromEntries(keys.map(k => [k, o[k]])), ...(cash ? { cash } : {}) } as unknown as EntryBody
}

const total = (e: Pick<EntryBody, 'bill' | 'tip' | 'paid'>): number | null =>
  e.paid ?? (e.bill == null ? null : (cents(e.bill) + cents(e.tip ?? 0)) / 100)

/**
 * What keeps „Passt“ grey: no date; no total; a rate missing or none of Austria's, or nothing on it;
 * figures that don't add up (over 2 cents). Without the amounts seen, only what was entered is
 * checked: the reading fills in the rest. A receipt in another currency needs its date only (the euros
 * come from the bank); a rental car no rate (it is booked at 0 %).
 *
 * One paid in cash has no line to settle the rest at: it needs its euros, its Steuerkonto and what its
 * title is made of as well — a meal's guest, else the merchant.
 */
export type EntryProblem = 'date' | 'total' | 'rate' | 'sum' | 'euros' | 'account' | 'with' | 'merchant'
export function entryProblems(e: EntryBody): EntryProblem[] {
  const out = figureProblems(e)
  if (!e.cash || !e.amounts_seen) return out
  if (isForeignCurrency(e.currency) && cents(e.paid ?? 0) <= 0) out.push('euros')
  const meal = isMealAccount(e.account)
  if (!e.account.trim()) out.push('account')
  if (!e.title.trim() && !(meal ? e.with : e.merchant ?? '').trim()) out.push(meal ? 'with' : 'merchant')
  return out
}
function figureProblems(e: EntryBody): EntryProblem[] {
  const out: EntryProblem[] = []
  if (!e.date && e.amounts_seen) out.push('date')
  if (isForeignCurrency(e.currency)) return out
  const charged = total(e)
  if (charged == null ? e.amounts_seen : cents(charged) <= 0) out.push('total')
  const rates = e.rental ? [] : e.rates ?? []
  if (rates.some(r => !isAtRate(r.percent) || cents(r.gross) <= 0) || (!rates.length && e.amounts_seen && !e.rental)) out.push('rate')
  const tip = cents(e.tip ?? 0)
  const sum = rates.reduce((s, r) => s + cents(r.gross), 0)
  const off = (e.bill != null && charged != null && !near(cents(e.bill) + tip, cents(charged)))
    || (rates.length > 0 && ((e.bill != null && !near(sum, cents(e.bill))) || (charged != null && !near(sum + tip, cents(charged)))))
  if (off) out.push('sum')
  return out
}

// „Trinkgeld“ and „Bezahlt“ hang together: one entered gives the other. Less paid than the bill gives
// no tip (entryProblems says that it doesn't add up)
export function linkTipPaid(bill: number, changed: 'tip' | 'paid', value: number | null): { tip: number | null; paid: number | null } {
  if (value == null) return { tip: null, paid: null }
  if (changed === 'tip') return { tip: value, paid: (cents(bill) + cents(value)) / 100 }
  const tip = cents(value) - cents(bill)
  return { tip: tip >= 0 ? tip / 100 : null, paid: value }
}

// The receipt's date: the owner's, else as read (receiptFigures)
export const entryDate = (e: Pick<ReceiptEntry, 'date' | 'amounts_seen'>, hand: Pick<BankLineHandRead, 'read'>): string | null =>
  e.date ?? (e.amounts_seen ? null : hand.read?.date ?? null)

// A guest's first names as initials: „Anna Muster“ → „A. Muster“
const withInitials = (guest: string) => {
  const words = guest.split(' ')
  return words.map((w, i) => (i < words.length - 1 ? `${[...w][0]}.` : w)).join(' ')
}
const oneLine = (s: string) => s.trim().replace(/\s+/g, ' ')

/**
 * The title of its booking, at most 50 characters: a meal's „Besprechungskosten - <Name> – <Monat
 * Jahr>“, a shop's „<Händler> – <Monat Jahr>“, by the receipt's month. Too long: first names become
 * initials, then the name is cut, never the month; `shortened` says so. '' without a date, or for a
 * shop without a name.
 */
export function receiptTitle(a: { meal: boolean; merchant: string; with: string; date: string }): { title: string; shortened: boolean } {
  const name = oneLine(a.meal ? a.with : a.merchant)
  if (!realIso(a.date) || (!a.meal && !name)) return { title: '', shortened: false }
  const head = a.meal ? `${MEAL_ACCOUNT}${name ? ' - ' : ''}` : ''
  const end = ` – ${MONTHS[Number(a.date.slice(5, 7)) - 1]} ${a.date.slice(0, 4)}`
  const room = TITLE_MAX - head.length - end.length
  if (name.length <= room) return { title: `${head}${name}${end}`, shortened: false }
  const short = a.meal ? name.split(/(\s*[,;&+]\s*|\s+und\s+)/).map((part, i) => (i % 2 ? part : withInitials(part))).join('') : name
  // Not in the middle of a character, nor after a comma
  const cut = short.slice(0, room).replace(/[\uD800-\uDBFF]$/, '').replace(/[\s,;&+-]+$/, '')
  return { title: `${head}${cut}${end}`, shortened: true }
}

/**
 * A receipt's figures: the owner's, else as read — nothing read once the amounts were seen, as they
 * confirmed what was on screen. A bill or tip they entered other than the one read leaves out the
 * total read. `charged`: what the debit should be.
 */
export function receiptFigures(
  e: Pick<ReceiptEntry, 'amounts_seen' | 'bill' | 'tip' | 'paid'> | null, photo: Pick<PhotoRead, 'bill' | 'tip' | 'paid_total'> | null,
): { bill: number | null; tip: number | null; paid: number | null; charged: number | null } {
  const read = e?.amounts_seen ? null : photo
  const other = (own: number | null | undefined, was: number | null | undefined) => own != null && (was == null || cents(own) !== cents(was))
  const f = {
    bill: e?.bill ?? read?.bill ?? null,
    tip: e?.tip ?? read?.tip ?? null,
    paid: e?.paid ?? (other(e?.bill, read?.bill) || other(e?.tip, read?.tip) ? null : read?.paid_total ?? null),
  }
  return { ...f, charged: total(f) }
}

// ─── The line ───────────────────────────────────────────────────────────────────

// Why a prepared line is not ticked
export type HoldWhy = 'cash' | 'unseen' | 'amount' | 'cents' | 'tip' | 'foreign' | 'card_day' | 'year' | 'account' | 'name' | 'edited' | 'photo' | 'checks'
export interface Prepared {
  sha256: string; at: string; merchant: string; with: string
  accountFound: boolean           // the phone's Steuerkonto is the line's: Claude isn't asked for one
  offer: RateValues | null        // the bill, when the debit holds another tip: „So buchen“ takes the bank's
  holds: { why: HoldWhy; text: string }[]
  ready: boolean                  // no holds
}
type Hold = (why: HoldWhy, text: string) => void
type Lines = Pick<BankLineSplit, 'label' | 'amount_gross' | 'vat_percent'>[]

// Another country's bill: no Vorsteuer Inland from it. By its currency, the card stamp's, the bank's
// SPESEN, the seller's country or UID (the owner's edit, the photo's, else the row's), a rate that is
// none of Austria's — one the owner corrected to an Austrian one is not —, and where nothing names a
// country, the card stamp's
function isAbroad(e: ReceiptEntry, hand: BankLineHandRead, row: MatchedTransaction, own: Record<string, string>): boolean {
  const tx = row.transaction
  if (isForeignCurrency(e.currency ?? hand.read?.currency) || isForeignCurrency(tx.currency) || cardForeignAmount(tx) || tx.fee) return true
  const d = resolveExpenseDefaults(row, own)
  const { origin } = vatOrigin(own.country || (hand.photo?.country ?? d.country), own.vatin || (hand.read?.vatin ?? d.vatin))
  if (origin === 'foreign' || (origin === 'unknown' && cardAbroad(tx))) return true
  const entered = (e.rates ?? []).map(r => r.percent)
  if (entered.some(r => !isAtRate(r))) return true
  return !entered.some(r => r > 0) && (hand.photo?.vat_lines ?? []).some(l => !isAtRate(l.vat_percent))
}

// „So buchen“ was tapped at the line and its lines are untouched: that settles the tip
function tookOffer(offer: RateValues, stored: BankLineReview, sha256: string, debit: number): boolean {
  if (stored.split_from !== sha256 || stored.split_edited) return false
  const split = splitRates(offer, debit)
  const lines = stored.lines ?? []
  return split.kind === 'lines' && split.lines.length === lines.length
    && split.lines.every((l, i) => cents(l.amount_gross) === cents(lines[i].amount_gross) && l.vat_percent === lines[i].vat_percent)
}

/**
 * The bill as the lines the debit is booked in: exactly what was confirmed (up to 2 cents off: booked,
 * and said), else, for a restaurant, its rates without the tip entered — the bill alone, or an `offer`
 * with the bank's tip. Neither: one line at 0 %.
 */
function linesOf(v: RateValues, charged: number | null, debit: number, hold: Hold): { lines: Lines | null; offer: RateValues | null } {
  const none = { lines: null, offer: null }
  if (charged == null) { hold('amount', 'Kein Betrag am Handy — bitte prüfen'); return none }
  const differs = `Am Handy ${eur(charged)}, abgebucht ${eur(debit)}`
  if (!v.lines.length) {
    if (cents(charged) !== cents(debit)) hold('amount', differs)
    hold('amount', 'Kein Steuersatz am Handy — gebucht mit 0 %')
    return none
  }
  if (near(cents(charged), cents(debit))) {
    const split = splitRates(v, debit)
    if (split.kind !== 'lines') { hold('amount', 'Steuersätze ergeben nicht den Betrag — gebucht mit 0 %'); return none }
    if (cents(charged) !== cents(debit)) hold('cents', differs)
    return { lines: split.lines, offer: null }
  }
  const bill = v.bill == null ? null : cents(v.bill)
  const bare: RateValues = { ...v, tip: null, paid: null }
  const split = bill == null ? null : splitRates(bare, debit)
  if (bill == null || split?.kind !== 'lines') { hold('amount', differs); return none }
  const byBank = split.tipFrom ? cents(debit) - bill : 0
  hold('tip', `Trinkgeld am Handy ${eur((cents(charged) - bill) / 100)}, laut Abbuchung ${eur(byBank / 100)}`)
  return split.tipFrom ? { lines: null, offer: bare } : { lines: split.lines, offer: null }
}

/**
 * The line's review with what the owner prepared on the phone for its photo laid under what they set
 * at the line (`stored`), field by field: their edit, the phone, then the row's own (a Buchungsregel,
 * Claude). `prepared`: whose photo it is, and all that keeps the line from being ticked; null without
 * a confirmed entry of exactly this photo, or a draft that says „Bar“. Any other draft gives its title and
 * guest only, once „So buchen“ took the photo's lines.
 *
 * The phone's Steuerkonto, „Vorsteuer Inland“ and „Keine Vorsteuer“ are found by their exact titles
 * among the year's `lists`, each once, or the line says so. A rule the owner picked at the line keeps
 * its accounts, BA values and title. A bill from abroad, a private Steuerkonto and a rental car are
 * one line at 0 %. The Buchungsdatum is never the phone's.
 */
export function withReceiptData(
  stored: BankLineReview, hand: BankLineHandRead | null, row: MatchedTransaction, lists: BookamatAccounts | null,
): { review: BankLineReview; prepared: Prepared | null } {
  const e = hand?.data?.entry
  if (!hand || !e || hand.data?.sha256 !== hand.sha256) return { review: stored, prepared: null }
  const tx = row.transaction
  const photo = hand.photo ?? null
  const own = stored.override ?? {}
  // An empty field is not set; an account, UID or country cleared on purpose is (row-defaults.ts)
  const set = (k: string) => own[k] !== undefined && (own[k] !== '' || k.endsWith('_account_id') || k === 'vatin' || k === 'country')
  const picked = !!stored.rule_id
  const rule = row.vendor
  const meal = isMealAccount(e.account)
  const merchant = oneLine(e.merchant ?? photo?.merchant ?? '')
  const date = entryDate(e, hand)

  const phone: Record<string, string> = {}
  if (!picked) {
    // A Buchungsregel's own title stays a shop's
    const title = oneLine(e.title) || (date && (meal || !rule) ? receiptTitle({ meal, merchant, with: e.with, date }).title : '')
    if (title) phone.title = title
  }
  const guest = oneLine(e.with)
  if (guest && !phone.title?.includes(guest)) phone.description = [guest, tx.reference].filter(Boolean).join(' · ').slice(0, 500)
  const withPhone = (lines?: BankLineSplit[]): BankLineReview => ({
    ...stored,
    override: { ...phone, ...Object.fromEntries(Object.entries(own).filter(([k]) => set(k) || !(k in phone))) },
    ...(lines ? { lines } : {}),
  })
  if (!e.confirmed && !e.cash) return { review: stored.split_from === hand.sha256 ? withPhone() : stored, prepared: null }
  if (date) phone.date_invoice = date

  const holds: Prepared['holds'] = []
  const hold: Hold = (why, text) => { holds.push({ why, text }) }
  // Said on one device while another gave this debit the photo: one of the two is wrong
  if (e.cash) hold('cash', 'Am Handy steht „Bar“ — gehört der Beleg wirklich zu dieser Abbuchung?')
  const year = bookingDateOf(tx, own, 'expense').slice(0, 4)
  if (!lists) hold('account', `Konten ${year} nicht geladen`)

  // The Steuerkonto: the phone's, unless the owner chose one or a rule at the line
  const found = accountByTitle(lists?.cost_accounts, e.account)
  const chosen = set('cost_account_id') ? Number(own.cost_account_id) || 0 : null
  if (found.id && !picked) phone.cost_account_id = String(found.id)
  const booked = chosen ?? (Number(phone.cost_account_id) || Number(rule ? rule.cost_account_id : row.ai_suggested?.cost_account_id) || 0)
  const cost = lists?.cost_accounts?.find(a => Number(a.id) === booked)
  if (!picked && !chosen && lists && !found.id) {
    hold('account', e.account.trim() ? `Steuerkonto „${e.account.trim()}“ gibt es in Bookamat ${year} ${found.issue === 'ambiguous' ? 'zweimal' : 'nicht'} — bitte wählen`
      : !booked ? 'Steuerkonto wählen'
      // Filled in below, but the owner named none: they look at it
      : `Steuerkonto von ${rule ? 'der Buchungsregel' : 'Claude'} — bitte prüfen`)
  }
  if (found.id && !picked) {
    const [ownShare, ownTaxShare] = [set('deductibility_amount_percent'), set('deductibility_tax_percent')]
    // BA USt follows a share changed at the line where it followed the phone's (row-defaults.ts)
    const follows = (share: number) => defaultDeductTaxPercent(isBewirtungAccount(cost?.name ?? e.account), share)
    phone.deductibility_amount_percent = String(e.ba_amount)
    phone.deductibility_tax_percent = String(ownShare && !ownTaxShare && e.ba_tax === follows(e.ba_amount) ? follows(Number(own.deductibility_amount_percent)) : e.ba_tax)
    // The form shows a share only when it is not 100: one the rule sets lower can be missed there
    if (rule && booked === found.id && booked === Number(rule.cost_account_id) && !ownShare && !ownTaxShare) {
      const [locks, share, taxShare] = [locksOf(cost), Number(rule.deductibility_amount_percent), Number(rule.deductibility_tax_percent ?? 100)]
      if ((locks.amount == null && e.ba_amount !== share) || (locks.tax == null && e.ba_tax !== taxShare)) {
        hold('account', `Die Buchungsregel rechnet mit ${asPercent(share)} / ${asPercent(taxShare)} — bitte prüfen`)
      }
    }
  }

  // The amounts
  const abroad = isAbroad(e, hand, row, own)
  const untaxed = isPrivateAccountName(cost?.name ?? e.account) || e.rental
  const figures = receiptFigures(e, photo)
  let lines: Lines | null = null
  let offer: RateValues | null = null
  if (!e.amounts_seen) hold('unseen', 'Beträge am Handy nicht bestätigt')
  if (abroad) hold('foreign', 'Ausländischer Beleg — Konten und Satz prüfen')
  else if (untaxed) {
    if (figures.charged == null) hold('amount', 'Kein Betrag am Handy — bitte prüfen')
    else if (cents(figures.charged) !== cents(tx.amount)) hold('amount', `Am Handy ${eur(figures.charged)}, abgebucht ${eur(tx.amount)}`)
  } else {
    const rates = e.rates?.map(r => ({ label: r.label, vat_percent: r.percent, amount_gross: r.gross })) ?? (e.amounts_seen ? [] : photo?.vat_lines ?? [])
    const values: RateValues = { bill: figures.bill, tip: figures.tip, paid: figures.paid, restaurant: meal || !!photo?.is_restaurant, lines: rates };
    ({ lines, offer } = linesOf(values, figures.charged, tx.amount, hold))
  }
  const took = !!offer && tookOffer(offer, stored, hand.sha256, tx.amount)
  if (took) holds.splice(holds.findIndex(h => h.why === 'tip'), 1)
  // „Passt“ can't be tapped on figures that don't add up: should some be here all the same, no tick
  if (e.amounts_seen && !holds.some(h => h.why === 'amount') && entryProblems(e).includes('sum')) hold('amount', 'Beträge am Handy passen nicht zusammen — bitte prüfen')

  // Never without a rate: an empty one would book the rule's, or 20 %
  phone.tax_percent = String(lines?.length === 1 ? lines[0].vat_percent : 0)
  const split = lines && lines.length > 1 && !stored.lines?.length && !set('tax_percent') ? lines : null
  const ownTax = set('purchasetax_account_id')
  const pool = purchasePool(lists?.purchasetax_accounts, cost?.purchasetaxaccounts)
  const lacking = new Set<string>()
  const taxAt = (rate: number): number | undefined => {
    const title = taxTitleAt(rate)
    const a = accountByTitle(pool, title)
    if (!a.id && lists && booked) lacking.add(`Vorsteuerkonto „${title}“ gibt es beim Steuerkonto in Bookamat ${year} ${a.issue === 'ambiguous' ? 'zweimal' : 'nicht'} — bitte wählen`)
    return a.id || undefined
  }
  if (!ownTax && booked) {
    // Lines that name no Vorsteuerkonto, as the owner's own do, take the row's
    const taxed = (split ?? stored.lines ?? []).some(l => l.vat_percent > 0)
    const id = taxAt(taxed ? 20 : Number(set('tax_percent') ? own.tax_percent : phone.tax_percent))
    if (id) phone.purchasetax_account_id = String(id)
  }
  const booking = split?.map(l => {
    const id = ownTax || !booked ? undefined : taxAt(l.vat_percent)
    return { ...l, ...(id ? { purchasetax_account_id: id } : {}) }
  })
  for (const text of lacking) hold('account', text)
  // A rule's own UID and country stay: said when they are another country's than an Austrian bill
  if (!rule) {
    const uid = counterpartyVatin(hand.read?.vatin)
    if (uid) phone.vatin = uid
    if (photo?.country) phone.country = photo.country
  } else if (!abroad && !untaxed) {
    const d = resolveExpenseDefaults(row, own)
    const from = vatOrigin(d.country, d.vatin)
    if (from.origin === 'foreign') hold('foreign', `Die Buchungsregel nennt ein anderes Land (${from.country}) als der Beleg — bitte prüfen`)
  }

  // The days
  if (!date) hold('card_day', 'Kein Belegdatum am Handy')
  else {
    const card = cardDay(tx)
    const gap = dayNo(card ?? tx.date) - dayNo(date)
    // The next day only after midnight, as the match has it (photo-match.ts)
    if (gap < 0 || gap > (!card ? 7 : cardAtNight(tx) ? 1 : 0)) hold('card_day', 'Belegdatum und Kartenzahlung passen nicht zusammen')
    if (date.slice(0, 4) !== year) hold('year', `Beleg von ${date.slice(0, 4)}, gebucht wird ${year}`)
  }

  // The line has no such field: a title written there is where the guest goes, and the owner's to tick
  if (meal && !guest && !set('title')) hold('name', '„Mit wem?“ fehlt — im Titel ergänzen')
  if (Object.keys(own).length || picked || (!took && (stored.lines?.length || stored.split_from))) hold('edited', 'An der Zeile geändert — prüfen und ankreuzen')
  // Without a reading nothing says what kind of bill it is
  const said = handPhotoNote(hand) ?? (photo ? null : PHOTO_UNREAD_NOTE)
  if (said) hold('photo', said)
  for (const text of row.receipt_checks ?? ['Noch nicht geprüft — Seite neu laden']) hold('checks', text)

  return {
    review: withPhone(booking),
    prepared: { sha256: hand.sha256, at: e.at, merchant, with: guest, accountFound: !!found.id && !picked, offer, holds, ready: !holds.length },
  }
}
