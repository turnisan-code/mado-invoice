// Which debit a card receipt photographed on the phone belongs to (Job 2). Mado attaches one by itself
// only when the card was used on the receipt's day (or in the night after it) and the debit is what was
// charged — or, for a restaurant, up to 25 % more (a tip) and the bank names the same merchant — and
// only while nothing else could be meant: no second debit, no second photo, no other merchant abroad.
// Else the photo is offered, never attached. (A PDF or photo dropped on „Belege ablegen“ goes by its
// numbers: drop-match.ts.)
//
// Pure and client-safe.
import type { PhotoRead } from '@/types'
import type { DropCandidate } from './drop-match'
import type { InboxPhoto } from './receipt-data'
import { cardAbroad, cardAtNight, cardDay, cardForeignAmount, realIso, viennaDate } from './booking-dates'
import { cents } from './money'
import { entryOf, isMealAccount, receiptFigures } from './receipt-data'
import { isNegative, NOT_INVOICE } from './receipt-match'
import { isForeignCurrency, vatOrigin } from './vat-origin'

// Why a photo is left to the owner, in the order it is asked
export type OpenWhy = 'booked' | 'has_beleg' | 'skipped' | 'several' | 'cash' | 'removed' | 'no_stamp' | 'none'
// … of which these name debits that can't take it
export const CANT_TAKE: readonly Extract<OpenWhy, 'booked' | 'has_beleg' | 'skipped'>[] = ['booked', 'has_beleg', 'skipped']
// What /api/receipts/match answers: every line named, and for a photo without one it could take the
// free debits nearest its day
export type MatchAnswer = ReturnType<typeof matchPhotos> & {
  lines: Record<string, { label: string; amount: number; booked_on: string }>
  near: Record<string, string[]>
}
// A photo left to the owner may be this line's: not one paid in cash or taken off it, nor where the
// debit can't take one
const MAY_BE_ITS: ReadonlySet<OpenWhy> = new Set<OpenWhy>(['several', 'no_stamp', 'none'])
/** The lines a photo not on one yet may belong to, also the one it goes to by itself (line-state.ts heldForPhoto). */
export const photoLines = ({ pairs, open }: Pick<MatchAnswer, 'pairs' | 'open'>): Set<string> =>
  new Set([...pairs.map(p => p.lineId), ...open.flatMap(o => (MAY_BE_ITS.has(o.why) ? o.lineIds : []))])

// Lines offered at most
const OFFERED = 5
const dayNo = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000

// Paid in cash, by the words that say how: „Bar“, „Barzahlung“, never „bargeldlos“ or „Barista“
const CASH = /(?<![a-zäöüß])(?:bar(?:zahlung|geld|verkauf|bezahlt)?|cash)(?![a-zäöüß])/i
// … and by card, never „Speisekarte“ or „Kundenkarte“
const CARD = /(?<![a-zäöüß])(?:(?:bankomat|kredit|debit|giro|ec-?)?karten?(?:zahlung)?|bankomat|visa|master ?card|debit|credit|maestro|amex|american express|diners|v ?pay|apple ?pay|google ?pay|kontaktlos|contactless|card)(?![a-zäöüß])/i

/**
 * How a receipt says it was paid. Tills name both („Kreditkarte / Bar“): then only the change or what was
 * handed over proves cash. null: it says nothing. A hint and a question, never a decision.
 */
export function paidBy(photo: PhotoRead | null | undefined): 'cash' | 'card' | null {
  if (!photo) return null
  const words = photo.payment_words ?? ''
  if (photo.cash_given != null || photo.change != null) return 'cash'
  if (photo.card_slip_only || CARD.test(words)) return 'card'
  return CASH.test(words) ? 'cash' : null
}

// Words two different merchants share: no proof that a restaurant's debit is this bill
const GENERAL = new Set([
  'restaurant', 'gasthaus', 'gasthof', 'gaststaette', 'gastwirtschaft', 'gastronomie', 'cafe', 'caffe', 'kaffee', 'kaffeehaus', 'coffee', 'pizzeria', 'pizza', 'ristorante',
  'trattoria', 'osteria', 'wirtshaus', 'hotel', 'imbiss', 'bistro', 'brasserie', 'baeckerei', 'konditorei', 'kebab', 'sushi', 'heuriger', 'kantine', 'buffet', 'kueche', 'kitchen', 'burger', 'grill', 'food',
  'gmbh', 'filiale', 'shop', 'store', 'markt', 'haus', 'betriebs', 'betrieb', 'betriebe', 'handels', 'service', 'group', 'zentrum', 'center', 'city', 'station',
  'wien', 'vienna', 'graz', 'linz', 'salzburg', 'innsbruck', 'klagenfurt', 'villach', 'wels', 'poelten', 'sankt', 'dornbirn', 'steyr', 'bregenz', 'eisenstadt', 'leoben', 'baden', 'krems', 'neustadt', 'moedling', 'schwechat',
  'austria', 'oesterreich', 'bahnhof', 'hauptbahnhof', 'flughafen', 'airport', 'strasse', 'platz', 'gasse', 'hauptplatz', 'bezahlung', 'karte', 'sumup', 'zettle', 'paypal',
])
// Trades beside food. Only for what is offered: what is attached goes by GENERAL
const TRADE = new Set(['taxi', 'tankstelle', 'garage', 'parkgarage', 'parkhaus', 'apotheke', 'drogerie', 'trafik', 'supermarkt', 'papier', 'elektro', 'blumen'])
const wordsOf = (s: string) => new Set(s.toLowerCase()
  .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .split(/[^a-z]+/).filter(w => w.length >= 4 && !GENERAL.has(w)))
// The bank's payee without its town and postcode („MUSTERWIRT\WIEN\1020“)
const payee = (tx: DropCandidate['tx']) => tx.counterparty.split('\\')[0]
const shareName = (words: ReadonlySet<string>, tx: DropCandidate['tx']) => [...wordsOf(payee(tx))].some(w => words.has(w))

/**
 * An Austrian bill, but the card stamp names a merchant abroad, and another one than the bill: hardly
 * its debit. A foreign stamp alone is none — an Austrian shop can have its card payments settled abroad.
 */
export const otherMerchantAbroad = (tx: DropCandidate['tx'], bill: { merchant: string; country?: string | null; vatin?: string | null }): boolean =>
  cardAbroad(tx) && vatOrigin(bill.country, bill.vatin).origin === 'AT' && !shareName(wordsOf(bill.merchant), tx)

/**
 * The debits named can't take the photo (one has a Beleg, is skipped or booked), and the bank names its
 * merchant at none of them: as well another shop's of the same amount, so the owner needs a choice.
 * Two taxis share no more than the trade.
 */
export function maybeAnothers(p: InboxPhoto, o: { why: OpenWhy }, named: readonly DropCandidate[]): boolean {
  const words = new Set([...wordsOf(merchantOf(p))].filter(w => !TRADE.has(w)))
  return (CANT_TAKE as readonly OpenWhy[]).includes(o.why) && !named.some(d => shareName(words, d.tx))
}

const merchantOf = (p: InboxPhoto) => entryOf(p)?.merchant ?? p.photo?.merchant ?? ''

// What a photo says to the match, the owner's entry before the reading
function factsOf(p: InboxPhoto) {
  const e = entryOf(p)
  const { bill, charged } = receiptFigures(e, p.photo)
  const currency = (e?.currency ?? p.read?.currency ?? '').trim().toUpperCase()
  const foreign = isForeignCurrency(currency)
  // In another currency the reading's total is no euro amount, and stands apart. What the owner
  // confirmed beside it was seen with it
  const amount = charged ?? (foreign ? p.read?.foreign_total ?? null : null)
  const read = !!p.photo && !p.load_failed
  const date = e?.date ?? p.read?.date ?? null
  const uploaded = p.added && !Number.isNaN(Date.parse(p.added)) ? viennaDate(new Date(p.added)) : null
  const merchant = merchantOf(p)
  return {
    p, date: realIso(date) ? date : null, amount, currency: foreign ? currency : null, bill: foreign ? null : bill, read, uploaded,
    // A slip, a credit note, an order: no bill of its own
    wrong: !!p.photo?.card_slip_only || p.read?.document_type === 'credit_note' || isNegative(p.read) || NOT_INVOICE.includes(p.read?.document_type ?? ''),
    cash: p.photo?.cash_given != null || p.photo?.change != null || CASH.test(p.photo?.payment_words ?? ''),
    restaurant: !!p.photo?.is_restaurant || isMealAccount(e?.account), words: wordsOf(merchant), seller: { merchant, country: p.photo?.country, vatin: p.read?.vatin },
    not: new Set(p.data?.not_lines ?? []),
  }
}
type Facts = ReturnType<typeof factsOf>
type Dated = Facts & { date: string }

/**
 * The photos under „Belege“ and the debits they may belong to: the pairs Mado attaches by itself, and
 * of every other photo why it doesn't, with the free lines to offer (`booked`, `has_beleg`, `skipped`:
 * the ones that can't take it), the nearest day first. `debits`: every one of the statement's a card can
 * have paid, those with a Beleg, booked or skipped too. A photo a line has already (`line`) takes no part,
 * nor does one the owner paid in cash: it leaves its equal debit to the others.
 *
 * First the debits that are to the cent what was charged, then a restaurant's with a tip. A photo
 * nobody read is never attached, but may be the one a debit belongs to: by its date and amount typed,
 * or — not both known — any debit's of the days around its upload.
 */
export function matchPhotos(photos: readonly InboxPhoto[], debits: readonly DropCandidate[]): {
  pairs: { path: string; lineId: string; on: 'card' | 'tip' }[]
  open: { path: string; why: OpenWhy; lineIds: string[] }[]
} {
  const all = photos.filter(p => !p.line && !entryOf(p)?.cash).map(factsOf)
  const card = new Map(debits.map(d => [d.id, cardDay(d.tx)]))
  // Days from the receipt to the payment: the card's, else (no stamp) the bank's
  const gap = (f: Dated, d: DropCandidate) => dayNo(card.get(d.id) ?? d.tx.date) - dayNo(f.date)
  const inTime = (f: Dated, d: DropCandidate) => gap(f, d) >= 0 && gap(f, d) <= (card.get(d.id) ? 1 : 7)
  // … and by itself only with a card used that day, or before the next morning: tomorrow's lunch costs the same
  const sameDay = (f: Dated, d: DropCandidate) => !!card.get(d.id) && gap(f, d) >= 0 && gap(f, d) <= (cardAtNight(d.tx) ? 1 : 0)
  // Another currency only against the card stamp's own amount, never the euros debited
  const exact = (f: Facts, d: DropCandidate) => {
    const stamp = cardForeignAmount(d.tx)
    if (f.amount == null || isForeignCurrency(d.tx.currency)) return false
    if (f.currency) return stamp?.currency === f.currency && cents(stamp.amount) === cents(f.amount)
    return !stamp && cents(d.tx.amount) === cents(f.amount)
  }
  const withTip = (f: Facts, d: DropCandidate) => {
    if (!f.restaurant || f.bill == null || cardForeignAmount(d.tx) || isForeignCurrency(d.tx.currency)) return false
    const over = cents(d.tx.amount) - cents(f.bill)
    return over > 2 && over * 4 <= cents(f.bill) && shareName(f.words, d.tx)
  }

  // Photos whose date or amount nobody knows: whose debit is meant can't be said while one may be its.
  // A slip or a cash bill is none
  const unknown = all.filter(f => !f.wrong && !f.cash && (!f.date || f.amount == null))
  const unclear = (d: DropCandidate) => unknown.some(f => {
    const day = card.get(d.id)
    if (!day || f.not.has(d.id)) return false
    // Photographed from the day before the payment to three days after it (not known: any day)
    const added = f.uploaded ? dayNo(f.uploaded) - dayNo(day) : 0
    const around = added >= -1 && added <= 3
    if (!f.read) return around
    if (!(f.date ? inTime(f as Dated, d) : around)) return false
    return f.amount == null ? !f.currency || cardForeignAmount(d.tx)?.currency === f.currency : exact(f, d) || withTip(f, d)
  })

  const pairs: ReturnType<typeof matchPhotos>['pairs'] = []
  const open = new Map<string, { why: OpenWhy; lineIds: string[] }>()
  const taken = new Set<string>()
  const contested = new Set<string>()
  const nearest = (f: Dated, ds: readonly DropCandidate[]) => [...ds]
    .sort((a, b) => Math.abs(gap(f, a)) - Math.abs(gap(f, b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, OFFERED).map(d => d.id)
  const done = (f: Facts) => open.has(f.p.path) || pairs.some(x => x.path === f.p.path)

  // The bill alone is exactly one debit, but the bank names its merchant at another: with a tip, or just
  // like it with its Beleg (or skipped) — the same receipt photographed twice, as likely as this shop's
  const itsOwn = (f: Dated, d: DropCandidate) => (shareName(f.words, d.tx) ? []
    : debits.filter(x => x.id !== d.id && !f.not.has(x.id) && sameDay(f, x) && (withTip(f, x) || (exact(f, x) && shareName(f.words, x.tx)))))

  const run = (on: 'card' | 'tip', fits: (f: Facts, d: DropCandidate) => boolean) => {
    // Every debit it fits that has no Beleg yet, also a booked one: the photo may be that one's
    const hits = all.filter((f): f is Dated => !!f.date && !f.wrong && !f.cash && !done(f)).map(f => ({
      f, ds: debits.filter(d => !d.beleg && d.state !== 'has_receipt' && d.state !== 'skipped' && !f.not.has(d.id) && !taken.has(d.id) && sameDay(f, d) && fits(f, d)),
    }))
    const wanted = new Map<string, number>()
    const meant = new Set<string>()
    for (const { ds } of hits) for (const d of ds) wanted.set(d.id, (wanted.get(d.id) ?? 0) + 1)
    for (const { f, ds } of hits) {
      if (!ds.length || !f.read) continue
      const [d] = ds
      const own = on === 'card' && ds.length === 1 ? itsOwn(f, d) : []
      for (const x of own) meant.add(x.id)
      const either = [...ds, ...own.filter(x => !x.beleg)]
      if (ds.length === 1 && d.state === 'free' && wanted.get(d.id) === 1 && !contested.has(d.id) && !unclear(d) && !own.length && !otherMerchantAbroad(d.tx, f.seller)) {
        pairs.push({ path: f.p.path, lineId: d.id, on })
        taken.add(d.id)
      } else if (either.every(x => x.state !== 'free')) {
        // Booked too, the one the bank names the merchant at (`own`) is named as well; a skipped one is not booked
        open.set(f.p.path, { why: 'booked', lineIds: nearest(f, either.filter(x => x.state !== 'skipped')) })
      } else open.set(f.p.path, { why: 'several', lineIds: nearest(f, either.filter(x => x.state === 'free')) })
    }
    // A debit that is exactly a photo's, attached or not, is no other's with a tip
    for (const id of [...wanted.keys(), ...meant]) contested.add(id)
  }
  run('card', exact)
  run('tip', withTip)

  for (const f of all) {
    if (done(f)) continue
    if (!f.date) { open.set(f.p.path, { why: f.cash ? 'cash' : 'none', lineIds: [] }); continue }
    const dated = f as Dated
    const about = (d: DropCandidate, n: number | null) => !f.currency && n != null && Math.abs(cents(d.tx.amount) - cents(n)) <= 2
    const like = debits.filter(d => d.state === 'free' && !taken.has(d.id) && inTime(dated, d)
      && (exact(f, d) || withTip(f, d) || about(d, f.bill) || about(d, f.amount)))
    const booked = debits.filter(d => (d.state === 'booked' || d.state === 'pending') && !f.not.has(d.id) && inTime(dated, d) && exact(f, d))
    // Its own debit is there, but can't take it: said, or the owner looks for it among others. None it
    // was taken off
    const [has, skipped] = like.length || booked.length ? [[], []] : (['has_receipt', 'skipped'] as const)
      .map(state => debits.filter(d => d.state === state && !f.not.has(d.id) && sameDay(dated, d) && (exact(f, d) || withTip(f, d))))
    const why: OpenWhy = !like.length && booked.length ? 'booked'
      : has.length ? 'has_beleg'
      : skipped.length ? 'skipped'
      : f.cash ? 'cash'
      : like.length && like.every(d => f.not.has(d.id)) ? 'removed'
      : like.length && like.every(d => !card.get(d.id)) ? 'no_stamp'
      : 'none'
    open.set(f.p.path, { why, lineIds: nearest(dated, why === 'booked' ? booked : why === 'has_beleg' ? has : why === 'skipped' ? skipped : like) })
  }
  // A line one photo got is none to offer for another
  return { pairs, open: all.flatMap(f => { const o = open.get(f.p.path); return o ? [{ path: f.p.path, why: o.why, lineIds: o.lineIds.filter(id => !taken.has(id)) }] : [] }) }
}
