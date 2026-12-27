// The checks PR „Vorsteuer“ adds to an expense suggestion (audit P0-5 a–c, car costs, the
// Austrian UID, foreign VAT). Each is a verdict — whether it applies, what it says, what it
// changes — so the classifier's guard chain applies it (lib/expenses/classifier-guards.ts
// applyGuards). Ported from Bookmatic main's lib/expense-guards.ts (PR 9c), word for word but
// for these comments; Bookmatic also runs it on drafts and old tabs (applyVorsteuerGuards),
// which Mado does not have yet. Mado's own: the business meal (businessMealVerdict, D21).
//
// Pure and client-safe: only types and pure helpers are imported (never the classifier, the
// Anthropic SDK or Supabase). lib/expenses/vatin.ts and own-transfer.ts hold the owner as
// Einstellungen give it (lib/expenses/owner.ts setExpenseOwner).
//
// Every verdict function returns null when it does not apply, and applyVerdict then
// returns its input unchanged (the same object): applyVorsteuerGuards reads „fired“ from
// that. A verdict without a note is a silent fix; one with a note lowers the certainty to
// „niedrig“ and puts the note first (flagWith).
import type { AiSuggestion, BookamatAccount, BookamatAccounts } from './types'
import { accountTaxRegion, keineVorsteuerOf, purchasePool, vorsteuerInlandOf, type TaxAccountLike, type TaxRegion } from './tax-accounts'
import { AT_VAT_RATES, allowedRates, countryFromVatin, isoCountry, looksOss, normalizeCountry, regionOfCountry } from './vat-origin'
import { counterpartyVatin } from './vatin'
import { GWG_LIMIT_NET, gwgExpenseAccount, isAssetAccount } from './account-locks'
import { isBewirtungAccount } from './row-defaults'
import { PRIVATE_TITLE } from './own-transfer'
import { processorPurchaseOf } from './refunds'
import { eur } from './money'

export type ReceiptState = 'none' | 'unread' | 'read'

// ── The car-cost type and accounts ───────────────────────────────────────────
// Bookmatic keeps these three in lib/receipt-vat.ts, the Belege form's module, so Job 1 and
// Job 2 propose a car cost on the same Steuerkonto. Mado has no Belege form yet (Job 2, item
// 10): until it is ported they live here, and then move there, still defined once.

// What a car cost is (decisions H2): the running costs of the owner's own car (covered by
// the owner's Kilometergeld: a Privatentnahme) or a rental / car sharing (a business expense
// without Vorsteuer). A ride with a driver (taxi, Uber, „Mietwagen mit Fahrer“) or public
// transport is neither.
export type CarCost = 'running' | 'rental'

const squash = (name: string) => name.replace(/\s+/g, '').toLowerCase()

// „Privatentnahmen (allgemein)“: that name (spaces and case aside), else the only Steuerkonto
// starting with „Privatentnahme“ — as the own-transfer rule finds it (lib/expenses/own-transfer.ts
// ownTransferExpenseSuggestion); undefined when the year's books have neither.
export function privateWithdrawalAccount<T extends { name: string }>(costAccounts: readonly T[] | null | undefined): T | undefined {
  const list = costAccounts ?? []
  const named = list.filter(a => /^privatentnahme/i.test(a.name.trim()))
  return list.find(a => squash(a.name) === 'privatentnahmen(allgemein)') ?? (named.length === 1 ? named[0] : undefined)
}

// A Steuerkonto a rental car or car sharing may stay on (decisions H2): a business one that
// allows „Keine Vorsteuer“ (its links resolved against the year's list) — never a private
// one, never an Anlagenkonto (bookamat writes it off over the years instead of deducting the
// rental), never „Kilometergelder“ (the allowance for the owner's own car, not a rental).
export function fitsCarRental(
  account: ({ name: string; inventory?: boolean | null } & { purchasetaxaccounts?: TaxAccountLike[] | null }) | null | undefined,
  ptAccounts?: readonly TaxAccountLike[] | null,
): boolean {
  return !!account && !isAssetAccount(account) && !/privat|kilometergeld/i.test(account.name) &&
    !!keineVorsteuerOf(purchasePool(ptAccounts, account.purchasetaxaccounts))
}

// What is known about the row beyond the model's answer. Every field may be missing: a
// row built without its receipt or bank text knows less than Analyse.
export type VorsteuerFacts = {
  receipt?: ReceiptState          // undefined = not known (Bookmatic: a draft's Gmail receipt, an old tab's row)
  vatShown?: boolean              // the receipt shows VAT charged (any country)
  vatRates?: number[]             // the rates of that VAT where readable (> 0)
  receiptVatin?: string | null    // the seller's UID as the receipt reader found it
  // The seller's country as the receipt reader read it (its address): a receipt attached by
  // hand (the re-classification, a draft's upload). Unset or none: Analyse's PDFs, which
  // are read without it — the model's answer stands for the seat then
  receiptCountry?: string | null
  textAtu?: string                // supplierAtuInText(receipt text)
  isRestaurant?: boolean          // the reader's is_restaurant
  // The reader's car_cost when it read the receipt: its answer decides, null included (no
  // car cost — wins over a keyword). undefined = not read: the bank text, the counterparty,
  // the AI's title and its category „KFZ“ decide.
  carCost?: CarCost | null
  amount?: number                 // the goods amount: the debit without the bank's SPESEN
  fee?: number                    // the bank's SPESEN in the debit
  bankText?: string               // CSV column 1, else the reference
  counterparty?: string
  hintCountry?: string            // a matched vendor hint's country ('' = AT); undefined = none
}

export type GuardLists = Pick<BookamatAccounts, 'cost_accounts' | 'purchasetax_accounts'>
export type GuardKind = 'atu' | 'uid-country' | 'foreign-vat' | 'restaurant' | 'car' | 'asset' | 'processor' | 'meal'
export type Verdict = {
  kind: GuardKind
  wrong: boolean                  // the suggestion books something wrong (Bookmatic refuses an old tab's row for it)
  note?: string                   // with its ⚠; none = a silent data fix
  patch?: Partial<AiSuggestion>   // none = flag only
}

// Lowers certainty and puts the reason first, so the row is flagged for review and its
// note says why. Bookmatic moved it here from its classifier, unchanged, so the
// classifier's older checks (lib/expenses/classifier-guards.ts) and these verdicts write
// their notes the same way.
export const flagWith = (s: AiSuggestion, note: string, patch: Partial<AiSuggestion> = {}): AiSuggestion =>
  ({ ...s, ...patch, certainty: 'niedrig', reasoning: `${note} ${s.reasoning}` })

// A verdict on a suggestion: flagged with its note, or patched silently. No verdict, or a
// silent one that changes nothing: the suggestion itself, unchanged.
export const applyVerdict = (s: AiSuggestion, v: Verdict | null | undefined): AiSuggestion =>
  !v ? s
    : v.note ? flagWith(s, v.note, v.patch)
    : v.patch && Object.keys(v.patch).length ? { ...s, ...v.patch }
    : s

// The supplier's region as the guards read it: the model's answer, else its country's
export const supplierRegionOf = (s: Pick<AiSuggestion, 'supplier_region' | 'country'>): 'AT' | 'EU' | 'third_country' =>
  s.supplier_region ?? regionOfCountry(s.country)

// A row the AI called private, by its title or its Steuerkonto. It is left to the private
// checks (lib/expenses/classifier-guards.ts), so their notes never sit beside these.
export const isPrivateGuess = (s: Pick<AiSuggestion, 'title' | 'category'>, costName?: string | null): boolean =>
  PRIVATE_TITLE.test(`${s.title || ''} ${s.category || ''}`) || /privat/i.test(costName || '')

// One note per row (decisions H2): once the car verdict fired, it has said whether the row
// is private — the PR 4a private checks (lib/expenses/classifier-guards.ts flagPrivateMismatch,
// flagPrivateInsurance, flagOwnerNameInText) add nothing more to it.
export const settlesPrivate = (v: Verdict | null | undefined): boolean => v?.kind === 'car'

// ── Shared reads ─────────────────────────────────────────────────────────────

type Account = BookamatAccount

const rateOf = (s: Pick<AiSuggestion, 'tax_percent'>): number => {
  const n = Number(s.tax_percent)
  return Number.isFinite(n) ? n : 0
}
const round2 = (n: number) => Math.round(n * 100) / 100
// A rate as the texts write it: 20, 4,9
const pct = (n: number) => String(n).replace('.', ',')
// A UID as booked and named in a note: no spaces, dots or hyphens, upper case
const normUid = (v: string | null | undefined) => (v || '').replace(/[\s.\-]/g, '').toUpperCase()

const costOf = (s: AiSuggestion, lists: GuardLists): Account | undefined =>
  s.cost_account_id ? lists.cost_accounts.find(a => Number(a.id) === Number(s.cost_account_id)) : undefined
const taxOf = (s: AiSuggestion, lists: GuardLists): Account | undefined =>
  s.purchasetax_account_id ? lists.purchasetax_accounts.find(a => Number(a.id) === Number(s.purchasetax_account_id)) : undefined
// The Vorsteuerkonten a Steuerkonto allows: the purchase side of its links (all of that
// side when it links none, or when it is unknown)
const poolOf = (lists: GuardLists, cost: Account | undefined): Account[] =>
  purchasePool(lists.purchasetax_accounts, cost?.purchasetaxaccounts)
// The row books „Keine Vorsteuer“ at 0 % already: the pool's one when it has one, else any
// account of that kind
const onNoVat = (s: AiSuggestion, tax: Account | undefined, kv: Account | undefined): boolean =>
  !!tax && accountTaxRegion(tax) === 'none' && !(rateOf(s) > 0) && (!kv || tax.id === kv.id)
// Moves the row to „Keine Vorsteuer“ at 0 % (no Vorsteuerkonto when the pool has none: the
// validation then asks for one)
const toNoVat = (kv: Account | undefined): Partial<AiSuggestion> => ({ purchasetax_account_id: kv?.id ?? 0, tax_percent: 0 })
// The row's Vorsteuerkonto as a note names it
const taxLabel = (s: AiSuggestion, tax: Account | undefined): string =>
  tax ? `„${tax.name}“` : s.purchasetax_account_id ? `Vorsteuerkonto-ID ${s.purchasetax_account_id}` : 'kein Vorsteuerkonto'

// Austria's VAT rates as the year's books take them on „Vorsteuer Inland“ (its
// tax_values: 20, 13, 10 and, since 1.7.2026, 4.9), else AT_VAT_RATES
function austrianRates(lists: GuardLists): readonly number[] {
  const rates = allowedRates(vorsteuerInlandOf(lists.purchasetax_accounts))?.filter(r => r > 0)
  return rates?.length ? rates : AT_VAT_RATES
}
// The receipt's VAT rates above 0, distinct, ascending
const shownRates = (facts: VorsteuerFacts): number[] =>
  Array.from(new Set((facts.vatRates ?? []).map(Number).filter(r => Number.isFinite(r) && r > 0))).sort((a, b) => a - b)

// A restaurant: the AI's category „Bewirtung“, a Bewirtung Steuerkonto, or the reader's
// is_restaurant
const isRestaurant = (s: AiSuggestion, cost: Account | undefined, facts: VorsteuerFacts): boolean =>
  s.category === 'Bewirtung' || isBewirtungAccount(cost?.name) || facts.isRestaurant === true

// The supplier's name in the bank counterparty („OMV 2345\WIEN\1100“ → „OMV 2345“,
// „PAYPAL *INTERNETBS“ → „INTERNETBS“); without a counterparty, the bank text's last field
// other than the bank's „SPESEN: …“ / „KURS …“ (easybank puts a card payment's merchant
// there, lib/csv-parser.ts)
function vendorName(facts: Pick<VorsteuerFacts, 'counterparty' | 'bankText'>): string {
  const fields = (facts.bankText ?? '').split('|').map(f => f.trim()).filter(f => f && !/^(?:SPESEN|KURS)\b/i.test(f))
  const raw = facts.counterparty?.trim() || fields[fields.length - 1] || ''
  let name = raw.split('\\')[0]
  if (name.includes('*')) name = name.split('*').slice(1).join('*')
  return name.replace(/\s+/g, ' ').trim()
}

// ── A restaurant is a business meal (D21) ────────────────────────────────────
// The owner's decision of 16 Dec 2026: every line Mado books is on the business account, so a
// restaurant paid from it is a Besprechung — „Besprechungskosten“ at BA Betrag 50 % (BA USt stays
// 100 %: lib/expenses/row-defaults.ts defaultDeductTaxPercent), Beleg required — never a
// Privatentnahme; the owner picks „Privatentnahmen (allgemein)“ by hand when it was private.
// Mado mostly knows a restaurant from Claude (the prompt's rule 7); this verdict acts on what the
// code can know, as restaurantVerdict reads it — the AI's category „Bewirtung“, a Bewirtung
// Steuerkonto, the reader's is_restaurant — but a „Repräsentation“ Steuerkonto alone is no meal
// here (a gift to a client is booked there too). Never on a car cost (REGEL 0d decides those).
// The tax is left to the checks after it (the UID, foreign VAT, restaurantVerdict: rule 7's).
// Mado reads no restaurant from the bank text, and only its photo reader gives is_restaurant (Job
// 2), its PDF reader does not: without a photo, Claude's plain „Privatentnahme“ (category, title and
// Steuerkonto) at a restaurant is no meal here — the prompt's rule 7 carries that case (D21 review,
// 16 Dec 2026). A meal Claude itself named is one (b) moves, its note saying only that: a
// Bewirtung, not a restaurant.

// „Besprechungskosten“ itself, spaces and case aside
const isBesprechungskosten = (a: { name: string }): boolean => squash(a.name) === 'besprechungskosten'

// The Steuerkonto a Besprechung books: „Besprechungskosten“, else the one „Besprechung…“ account;
// undefined when the year's books have none
export function besprechungAccount<T extends { name: string }>(costAccounts: readonly T[] | null | undefined): T | undefined {
  const list = costAccounts ?? []
  return list.find(isBesprechungskosten) ?? list.find(a => /besprechung/i.test(a.name))
}

// A meal by what the code knows: restaurantVerdict's restaurant, a „Repräsentation“ account aside
const isMeal = (s: AiSuggestion, cost: Account | undefined, facts: VorsteuerFacts): boolean =>
  s.category === 'Bewirtung' || /bewirtung|besprechung/i.test(cost?.name ?? '') || facts.isRestaurant === true

// The title without the AI's „Privatentnahme – …“, else the payee („MUSTERWIRT - X\WIEN“ → „MUSTERWIRT - X“)
const PRIVATE_IN_TITLE = new RegExp(PRIVATE_TITLE.source, 'gi')
const mealTitle = (s: AiSuggestion, facts: VorsteuerFacts): string => {
  const own = (s.title || '').replace(PRIVATE_IN_TITLE, ' ').replace(/^[\s\-–—:|,]+|[\s\-–—:|,]+$/g, '').replace(/\s+/g, ' ')
  return (own || vendorName(facts) || 'Besprechung').slice(0, 50).trim()
}

export const businessMealNote = (account: string, privateAccount: string): string =>
  `⚠ Restaurant — als Besprechung (Geschäftsessen) vorgeschlagen, nicht privat: „${account}“, BA Betrag 50 %, Beleg nötig. War es privat? Dann „${privateAccount}“ wählen.`
// A receipt that shows the VAT of an Austrian restaurant without an ATU number (with one, the UID
// verdict asks about it): the rates are the Beleg's, never guessed here (rule 7)
export const BUSINESS_MEAL_VAT_NOTE = ' Der Beleg zeigt USt: bei einem Foto „So buchen“, sonst die Sätze vom Beleg mit „Vorsteuer Inland“ eintragen (Speisen meist 10 %, Getränke 20 %, Trinkgeld 0 %).'
// (b)'s note: what moved, never „Restaurant“ — Claude's meal may be catering or a supermarket's;
// „vorgeschlagen“, as the line is not booked yet („gebucht“ is Bookamat's), and, as (a)'s, how
// to undo it (D21 review)
export const besprechungMoveNote = (from: string, to: string, privateAccount: string): string =>
  `⚠ Bewirtung als Besprechung vorgeschlagen (D21): Steuerkonto „${from}“ → „${to}“. War es privat? Dann „${privateAccount}“ wählen.`

// The receipt's VAT can be an Austrian restaurant's: no foreign UID (the AI's or the reader's),
// no foreign address or vendor hint, and only Austria's rates where they were read — a Munich or
// Paris restaurant charges its own VAT whatever region the AI gave (TAX-01; D21 review)
function austrianVatShown(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): boolean {
  const foreign = (c: string) => !!c && c !== 'AT'
  if ([s.vatin, facts.receiptVatin].some(v => foreign(countryFromVatin(v))) || foreign(isoCountry(facts.receiptCountry))) return false
  if (facts.hintCountry !== undefined && regionOfCountry(facts.hintCountry) !== 'AT') return false
  const at = austrianRates(lists)
  return shownRates(facts).every(r => at.includes(r))
}

// (a) A meal the AI called private → the business meal: „Besprechungskosten“ (else a Bewirtung
//     Steuerkonto; with neither, no verdict and the private checks ask), category „Bewirtung“,
//     BA Betrag 50 %, Beleg required, the title without „Privatentnahme“; Claude's doubt whether
//     it was private and of its BA Betrag goes, as rule 7 tells Claude itself.
// (b) A meal Claude itself named (its category „Bewirtung“, a Bewirtung Steuerkonto — not a
//     „Repräsentation“ one alone, isMeal) or the reader's restaurant, on another Bewirtung
//     Steuerkonto while the year's books have „Besprechungskosten“ → that one: the owner books a
//     meal paid from the business account there (D21). Only that name: besprechungAccount's other
//     „Besprechung…“ account may be no meal's („Besprechungsraum Miete“), and without
//     „Besprechungskosten“ rule 7 wants Claude's Bewirtung account (D21 review). Its note says a
//     Bewirtung moved, not that it was a restaurant. BA Betrag is left to the Bewirtung check.
//     Only Claude's answer is moved: the owner's own Steuerkonto (the row's override) and a
//     Buchungsregel win over it (lib/expenses/row-defaults.ts resolveExpenseDefaults).
export function businessMealVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): Verdict | null {
  const cost = costOf(s, lists)
  if (!isMeal(s, cost, facts) || carCostKind(facts, s) !== null) return null
  const privateName = privateWithdrawalAccount(lists.cost_accounts)?.name ?? 'Privatentnahmen (allgemein)'
  if (isPrivateGuess(s, cost?.name)) {
    const target = besprechungAccount(lists.cost_accounts) ?? lists.cost_accounts.find(a => /bewirtung/i.test(a.name))
    if (!target) return null
    const atu = !!facts.textAtu || [s.vatin, facts.receiptVatin].some(v => countryFromVatin(counterpartyVatin(v)) === 'AT')
    const rates = facts.vatShown === true && supplierRegionOf(s) === 'AT' && !atu && austrianVatShown(s, lists, facts) &&
      onNoVat(s, taxOf(s, lists), keineVorsteuerOf(poolOf(lists, target)))
    return {
      kind: 'meal', wrong: true,
      note: businessMealNote(target.name, privateName) + (rates ? BUSINESS_MEAL_VAT_NOTE : ''),
      patch: {
        cost_account_id: target.id, category: 'Bewirtung', title: mealTitle(s, facts),
        deductibility_amount_percent: 50, deductible_share: 0.5, requires_invoice: true,
        ...(s.uncertain ? { uncertain: s.uncertain.filter(p => p !== 'private' && p !== 'ba') } : {}),
      },
    }
  }
  const besprechung = lists.cost_accounts.find(isBesprechungskosten)
  if (!besprechung || !cost || cost.id === besprechung.id || !isBewirtungAccount(cost.name) || /besprechung/i.test(cost.name)) return null
  return { kind: 'meal', wrong: false, note: besprechungMoveNote(cost.name, besprechung.name, privateName), patch: { cost_account_id: besprechung.id } }
}

// ── (a) Restaurant without a receipt that shows VAT ──────────────────────────
// No Rechnung, no Vorsteuer (§ 12 Abs 1 Z 1 UStG): 0 % on „Keine Vorsteuer“, Beleg
// required, the rates come from the receipt once it is attached (the page splits it by
// rate plus the tip). BA Betrag and BA USt are not touched (the Bewirtung check asks for
// 50 %). Abroad, REGEL 0c's „Keine Vorsteuer“ at 0 % stays without a note. Mado reads a PDF
// uploaded by hand (D23) and a photo (Job 2: JPEG, PNG) — the notes say so.

export const RESTAURANT_NO_RECEIPT_NOTE = '⚠ Restaurant ohne Beleg — keine USt geschätzt: vorerst 0 %, „Keine Vorsteuer“. Rechnung als Foto (JPEG, PNG) oder PDF anhängen, dann werden Steuersätze und Trinkgeld gelesen. Schon mit dem Handy gebucht? Dann hier nicht buchen.'
export const RESTAURANT_UNREADABLE_NOTE = '⚠ Restaurant, Beleg nicht lesbar — keine USt geschätzt: vorerst 0 %, „Keine Vorsteuer“. Rechnung neu fotografieren oder als PDF hochladen (dann werden Steuersätze und Trinkgeld gelesen) oder die Sätze selbst als Zeilen eintragen.'
export const RESTAURANT_NO_VAT_NOTE = '⚠ Restaurant, aber auf dem Beleg keine USt gefunden — keine USt geschätzt: vorerst 0 %, „Keine Vorsteuer“. Richtiger Beleg? Dann die Steuersätze als Zeilen eintragen (Speisen meist 10 %, Getränke 20 %, Trinkgeld 0 %).'
export const RESTAURANT_ABROAD_NOTE = '⚠ Restaurant im Ausland — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.'

export function restaurantVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): Verdict | null {
  const cost = costOf(s, lists)
  if (!isRestaurant(s, cost, facts) || isPrivateGuess(s, cost?.name)) return null
  // Unknown (a draft's Gmail receipt): no guess either way
  const receipt = facts.receipt
  if (receipt === undefined) return null
  if (receipt !== 'none' && facts.vatShown === true) return null
  const kv = keineVorsteuerOf(poolOf(lists, cost))
  const already = onNoVat(s, taxOf(s, lists), kv)
  if (supplierRegionOf(s) !== 'AT') {
    return already ? null : { kind: 'restaurant', wrong: true, note: RESTAURANT_ABROAD_NOTE, patch: { ...toNoVat(kv), requires_invoice: true } }
  }
  const note = receipt === 'none' ? RESTAURANT_NO_RECEIPT_NOTE : receipt === 'unread' ? RESTAURANT_UNREADABLE_NOTE : RESTAURANT_NO_VAT_NOTE
  return already
    ? { kind: 'restaurant', wrong: false, note, patch: { requires_invoice: true } }
    : { kind: 'restaurant', wrong: true, note, patch: { ...toNoVat(kv), requires_invoice: true } }
}

// ── (b) Asset accounts ───────────────────────────────────────────────────────

// The Anschaffungskosten the GWG limit compares (tax Q6): the Vorsteuer that comes back is
// not part of the cost. Austrian VAT (and foreign VAT reclaimed abroad) comes off; a
// reverse charge was paid net; VAT not deductible („Keine Vorsteuer“, no account) is part
// of the cost. In cents; null when the amount is not known.
export function assetNet(amount: number | null | undefined, rate: number, region: TaxRegion): number | null {
  if (amount == null || !Number.isFinite(Number(amount))) return null
  const a = Number(amount)
  return region === 'domestic' || region === 'refund' ? round2(a / (1 + (Number(rate) || 0) / 100)) : round2(a)
}

const SOFTWARE_LIKE = /software|lizenz/i
const MULTIPLE_ITEMS = 'Mehrere Gegenstände, je höchstens 1.000 €? Dann GWG.'

// An asset account (bookamat's inventory flag) with an Anlage of up to 1.000 € is switched
// to „Geringwertige WG (Betriebsausgabe)“ (§ 13 EStG; the owner's books: 9 bookings there,
// none on an asset account); software is asked instead (an Abo is no asset). Over the
// limit the account stays and the note asks for the Anlagenverzeichnis. The GWG account
// itself over the limit is asked. `applied`: as in carVerdict; else the note asks for the switch.
export function assetVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts, applied = true): Verdict | null {
  const cost = costOf(s, lists)
  if (!cost || isPrivateGuess(s, cost.name)) return null
  const gwg = gwgExpenseAccount(lists.cost_accounts)
  const tax = taxOf(s, lists)
  const net = assetNet(facts.amount, rateOf(s), tax ? accountTaxRegion(tax) : 'none')
  const amount = net == null ? '' : eur(net)
  const bgaAccount = lists.cost_accounts.find(a => /gesch(?:ä|ae)ftsausstattung/i.test(a.name) && a.id !== gwg?.id)
  const bga = bgaAccount ? `„${bgaAccount.name}“` : 'ein Anlagenkonto'
  const gwgName = gwg?.name ?? 'Geringwertige WG (Betriebsausgabe)'

  if (gwg && cost.id === gwg.id) {
    return net != null && net > GWG_LIMIT_NET
      ? { kind: 'asset', wrong: false, note: `⚠ „${cost.name}“ gilt nur bis 1.000 € je Gegenstand — hier Anschaffungskosten ${amount}: ein Gegenstand? Dann ${bga} wählen und nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen. Mehrere Gegenstände, je höchstens 1.000 €? Dann GWG: so lassen.` }
      : null
  }
  if (!isAssetAccount(cost)) return null
  // Where the row stays on the asset account, a 0 % business share (the model copying the
  // asset lock) becomes 100 %, as the switch below does: BA USt follows the share
  // (lib/row-defaults.ts), and bookamat's lock books BA Betrag 0 all the same
  const keep: Pick<Verdict, 'patch'> = Number(s.deductibility_amount_percent) > 0
    ? {} : { patch: { deductibility_amount_percent: 100, deductible_share: 1 } }
  const software = SOFTWARE_LIKE.test(cost.name)
  if (net == null) {
    return { kind: 'asset', wrong: false, note: `⚠ „${cost.name}“ ist ein Anlagenkonto — Anschaffungskosten bis 1.000 €: „${gwgName}“ (sofort absetzbar); darüber nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen.`, ...keep }
  }
  if (net > GWG_LIMIT_NET) {
    return /geringwertig/i.test(cost.name) && !software
      ? { kind: 'asset', wrong: false, note: `⚠ „${cost.name}“ gilt nur bis 1.000 € — hier Anschaffungskosten ${amount}: ${bga} wählen und nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen. ${MULTIPLE_ITEMS}`, ...keep }
      : { kind: 'asset', wrong: false, note: `⚠ Anlage über 1.000 € (Anschaffungskosten ${amount}) — „${cost.name}“ bleibt (bookamat setzt nichts sofort ab, abgeschrieben wird über die Nutzungsdauer): nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen. ${MULTIPLE_ITEMS}`, ...keep }
  }
  if (software) {
    return { kind: 'asset', wrong: true, note: `⚠ „${cost.name}“ ist ein Anlagenkonto (bookamat setzt dort nichts sofort ab) — Anschaffungskosten ${amount}: ein Abo oder eine Software bis 1.000 € wird sofort abgesetzt — „Lizenzgebühren“ oder „${gwgName}“ wählen.`, ...keep }
  }
  // The switch checks the link itself, so the guard stays pure for drafts: the GWG account
  // must allow the row's Vorsteuerkonto (or link none)
  const links = gwg?.purchasetaxaccounts ?? []
  const linked = !!gwg && (!s.purchasetax_account_id || !links.length || links.some(a => Number(a.id) === Number(s.purchasetax_account_id)))
  if (gwg && linked && applied) {
    // The business share stays; a 0 % share (the model copying the asset lock) becomes 100 %
    const share = Number(s.deductibility_amount_percent) > 0 ? Number(s.deductibility_amount_percent) : 100
    return {
      kind: 'asset', wrong: true,
      note: `⚠ Anlagenkonto „${cost.name}“ → „${gwg.name}“: Anschaffungskosten ${amount}, bis 1.000 € sofort absetzbar (auf dem Anlagenkonto setzt bookamat nichts sofort ab). Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.`,
      patch: { cost_account_id: gwg.id, deductibility_amount_percent: share, deductible_share: round2(share / 100) },
    }
  }
  return { kind: 'asset', wrong: true, note: `⚠ „${cost.name}“ ist ein Anlagenkonto (bookamat setzt dort nichts sofort ab) — Anschaffungskosten ${amount}, bis 1.000 € sofort absetzbar: ${gwg && linked ? `„${gwg.name}“ wählen. Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.` : 'das Steuerkonto für geringwertige Wirtschaftsgüter (Betriebsausgabe) wählen.'}`, ...keep }
}

// ── (c) A purchase through a payment processor guessed as its fee ────────────

// A bank text that names a fee itself: „Gebühr“, „Fee“, „Entgelt“. The bank's own
// „SPESEN: 1,38“ (its foreign-currency fee, booked by the page as its own 0 % line) and
// „KURS: …“ are removed first: they say nothing about what the processor charged.
export function bankTextSaysFee(text: string | null | undefined): boolean {
  const t = (text || '').replace(/\|?\s*SPESEN\s*:?\s*[\d.,]+/gi, ' ').replace(/KURS\s*:?\s*[\d.,]+/gi, ' ')
  return /geb(?:ü|ue|u)hr|\bfees?\b|entgelt/i.test(t)
}

const FEE_ACCOUNT = /geldverkehr|bankspesen|kontof(?:ü|ue)hrung|zahlungsverkehr/i
const FEE_TITLE = /(?:^|[^a-zäöüß])(?:geb(?:ü|ue)hr(?:en)?|spesen|fees?|entgelte?)(?![a-zäöüß])|(?:paypal|klarna|paddle|stripe|sumup|square|mollie|bank|konto|transaktions|zahlungs|kreditkarten|karten|w(?:ä|ae)hrungs|umrechnungs|fremdw(?:ä|ae)hrungs)[\s-]?(?:geb(?:ü|ue)hr(?:en)?|spesen|entgelte?)/i

// The AI called it a fee: the fee account, or a title/category that says fee as a word of
// its own or after a payment word („PayPal Gebühren“, „Transaktionsgebühr“, „Spesen“,
// „Fee“) — never „Lizenzgebühren“, „Jahresgebühr“ or „Domaingebühr“.
export function looksLikeFee(s: Pick<AiSuggestion, 'title' | 'category'>, costName?: string | null): boolean {
  return FEE_ACCOUNT.test(costName || '') || FEE_TITLE.test(`${s.title || ''} ${s.category || ''}`)
}

// The processors whose purchases this verdict knows, as the notes name them. Paddle is
// not among them (decisions M5): Paddle.com Market Ltd (UK) is the merchant of record and
// sells itself — its invoice and its country decide, not the maker's behind the asterisk.
const PROCESSOR_LABELS: Record<string, string> = {
  PAYPAL: 'PayPal', KLARNA: 'Klarna', MOL: 'Mollie', SQ: 'Square', SUMUP: 'SumUp', STRIPE: 'Stripe',
}

// A purchase from Paddle guessed as a fee: Paddle (UK) is the seller (M5), so the note
// names Paddle, never the maker behind the asterisk, and says how its invoice is booked —
// without VAT (the owner's UID stored there) a Drittland reverse charge at 20 %, with VAT
// none of it deductible (tax Q8)
const PADDLE_NOTE = '⚠ Kauf bei Paddle (UK, Verkäufer), keine Gebühr — Steuerkonto der gekauften Sache wählen (z. B. „Lizenzgebühren“); Rechnung ohne USt (mit deiner UID): „Drittland Erwerb von Leistungen“ 20 %, Land GB; mit USt: „Keine Vorsteuer“ 0 %.'

// „PAYPAL *INTERNETBS“ on the fee account: a purchase from Internet.bs, not a PayPal fee
// (tax Q8: the processor is not the supplier; its fees are exempt and the bank's SPESEN
// are a line of their own). Flag only — what was bought is not ours to guess — and the
// purchase needs its Beleg. „PADDLE.NET* KLANGIO“ likewise, as a purchase from Paddle.
export function processorVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): Verdict | null {
  const p = processorPurchaseOf(facts.bankText) ?? processorPurchaseOf(facts.counterparty)
  if (!p) return null
  const paddle = /^PADDLE/.test(p.processor)
  const label: string | undefined = PROCESSOR_LABELS[p.processor]
  if (!label && !paddle) return null
  const cost = costOf(s, lists)
  if (isPrivateGuess(s, cost?.name) || bankTextSaysFee(facts.bankText) || !looksLikeFee(s, cost?.name)) return null
  if (paddle) {
    return {
      kind: 'processor', wrong: true,
      note: PADDLE_NOTE + (facts.receipt === 'none' ? ' Rechnung anhängen.' : ''),
      patch: { requires_invoice: true },
    }
  }
  const fee = Number(facts.fee) || 0
  return {
    kind: 'processor', wrong: true,
    note: `⚠ Kauf bei „${p.vendor}“ über ${label}, keine ${label}-Gebühr — Steuerkonto der gekauften Sache wählen (z. B. „Lizenzgebühren“ für Domain oder Software), Vorsteuerkonto und USt nach der Rechnung${facts.receipt === 'none' ? '; Rechnung anhängen' : ''}.${fee > 0 ? ` Die Bankspesen (${eur(fee)}) bleiben eine eigene Zeile mit 0 %.` : ''}`,
    patch: { requires_invoice: true },
  }
}

// ── Car costs ────────────────────────────────────────────────────────────────

// A car's own running cost (decisions H2, tax Q4): fuel and charging, parking and
// garages, tolls and the vignette, the car wash, workshop, tyres, Pickerl, ÖAMTC/ARBÖ.
// For the owner's own car these are covered by the owner's Kilometergeld (KmGV § 3). No bare
// „57a“ (a house number „Hauptstraße 57A“): „Pickerl“, „§ 57a“, „57a-Begutachtung“.
// „tankst…“, „reifen…“, „…vignette“ and „…maut“ count in compounds („Tankstellenshop“,
// „Reifenwechsel“, „Autobahnvignette“, „Streckenmaut“); „tank“ otherwise only as
// „tanken“, „Tankkarte“, „Tankautomat“ (never „Think Tank“, „Tankred“). The umlaut may be
// printed as „oe“ or dropped (card texts: „OAMTC“, „ARBO“, „TURMOL“). „BP“ and „Shell“ only
// as the first word of the counterparty (bpFirst, shellFirst). Left out on purpose:
// „Mietwagen“ (in Austria also a ride with a driver), „Auto“ alone (Auto-Tune, Autodesk),
// „Diesel“/„Benzin“ (a fashion brand), „MOL“ (Mollie's prefix), „Garage“ and „Park“ alone
// (Parkhotel).
export const RUNNING_CAR_COST = /(?:^|[^a-zäöüß0-9])(?:tankst(?:elle)?[a-zäöüß]*|tanken|tankkarte|tankautomat|omv|eni|agip|jet|avia|turm(?:ö|oe|o)l|genol|socar|esso|aral|q8|lukoil|tamoil|totalenergies|parkgarage|parkhaus|tiefgarage|garagierung|parkplatz|parkschein|parkticket|parkgeb(?:ü|ue)hr(?:en)?|parking|parken|kurzparkzone|handyparken|easypark|paybyphone|apcoa|wipark|contipark|[a-zäöüß]*vignette|asfinag|[a-zäöüß]*maut|waschstra(?:ß|ss)e|autow(?:ä|ae)sche|autowasch[a-zäöüß]*|waschpark|waschanlage|car\s?wash|kfz|pkw|autowerkstatt|autohaus|autoservice|reifen[a-zäöüß]*|pneu|verg(?:ö|oe|o)lst|forstinger|pickerl|§\s*57a|57a[\s-]?begutachtung|(?:ö|oe|o)amtc|arb(?:ö|oe|o)|ladestation|ladestrom|ladepunkt|smatrics|ionity|supercharger|treibstoff|kraftstoff)(?![a-zäöüß0-9])/i
// A car rental or car sharing: a business expense without Vorsteuer (§ 12 Abs 2 Z 2 lit b
// UStG: Miete of a Pkw, short-term too)
export const RENTAL_CAR = /(?:^|[^a-zäöüß0-9])(?:autovermietung|leihwagen|rent[\s-]?a[\s-]?car|car\s?rental|car[\s-]?sharing|sixt|hertz|avis|europcar|enterprise\s+rent|budget\s+rent|buchbinder|megadrive|share\s?now|free2move|getaround|zipcar|flinkster)(?![a-zäöüß0-9])/i
// Never a car cost: a ride or a ticket is passenger transport, its VAT is deductible
// (taxi, Uber/Bolt, „Mietwagen mit Fahrer“, train, bus, flight, e-scooter, bike sharing)
export const NOT_A_CAR_COST = /(?:^|[^a-zäöüß0-9])(?:taxi|uber|bolt|(?:ö|oe|o)bb|westbahn|wiener\s+linien|flixbus|postbus|bahn|railjet|flug|airlines?|airways|ryanair|easyjet|wizz|lufthansa|lime|tier|bird|voi|e-?scooter|citybike|nextbike|mietwagen\s+mit\s+fahrer)(?![a-zäöüß0-9])/i

// „BP“ as the first word of the counterparty („BP 9213\WIEN“), never inside a reference
// („BP-12345“)
const bpFirst = (facts: Pick<VorsteuerFacts, 'counterparty' | 'bankText'>): boolean =>
  /^bp[.,;:]?$/i.test(vendorName(facts).split(' ')[0] ?? '')
// „Shell“ as the first word of the counterparty, then nothing, a station number, the
// Austrian company's name, its charging network or a station („SHELL 1234\WIEN“, „SHELL
// AUSTRIA 4711“, „SHELL RECHARGE“, „SHELL STATION 4711“) — never a firm that only starts
// so („SHELL RECORDS\LONDON“)
const shellFirst = (facts: Pick<VorsteuerFacts, 'counterparty' | 'bankText'>): boolean => {
  const [first, second] = vendorName(facts).split(' ')
  return /^shell$/i.test(first ?? '') && (second === undefined || /^\d/.test(second) || /^(?:austria|recharge|station)$/i.test(second))
}

// Which car cost the row is, or null. The receipt reader decides when it read the receipt
// (its null wins over a keyword); else the AI's category „KFZ“ or the keywords in the bank
// text, the counterparty and the AI's title — and none of them may name a ride. A rental
// company's name makes it a rental; anything else a running cost.
export function carCostKind(
  facts: Pick<VorsteuerFacts, 'bankText' | 'counterparty' | 'carCost'>,
  s: Pick<AiSuggestion, 'title' | 'category'>,
): CarCost | null {
  if (facts.carCost !== undefined) return facts.carCost === 'running' || facts.carCost === 'rental' ? facts.carCost : null
  const texts = [facts.bankText, facts.counterparty, s.title].filter((t): t is string => !!t)
  if (texts.some(t => NOT_A_CAR_COST.test(t))) return null
  if (texts.some(t => RENTAL_CAR.test(t))) return 'rental'
  if (/^kfz$/i.test((s.category || '').trim()) || texts.some(t => RUNNING_CAR_COST.test(t)) || bpFirst(facts) || shellFirst(facts)) return 'running'
  return null
}
export const isCarCost = (
  facts: Pick<VorsteuerFacts, 'bankText' | 'counterparty' | 'carCost'>,
  s: Pick<AiSuggestion, 'title' | 'category'>,
): boolean => carCostKind(facts, s) !== null

const carRentalNote = (abroad: boolean): string => abroad
  ? '⚠ Mietwagen/Carsharing im Ausland — ausländische USt ist hier nicht abziehbar: 0 %, „Keine Vorsteuer“. Privat genutzt? Dann „Privatentnahmen (allgemein)“.'
  : '⚠ Mietwagen/Carsharing — keine Vorsteuer (§ 12 Abs 2 Z 2 lit b UStG): 0 %, „Keine Vorsteuer“. Privat genutzt? Dann „Privatentnahmen (allgemein)“. Elektroauto? Dann „Vorsteuer Inland“ mit dem Satz vom Beleg.'

// Car costs (decisions H2; the owner drives their own car and claims Kilometergeld):
// - running costs → a Privatentnahme: „Privatentnahmen (allgemein)“, „Keine Vorsteuer“,
//   0 %, category „Privatentnahme“, title „Privatentnahme – {vendor}“, no Beleg, at home
//   and abroad alike;
// - a rental or car sharing → a business expense without Vorsteuer: the AI's Steuerkonto
//   when it is a business account allowing „Keine Vorsteuer“, else „Reisekosten
//   (Fahrtkosten)“, at 0 % on „Keine Vorsteuer“.
// Always „niedrig“. A row the AI called private is left to the private checks — except a
// running cost already on a private Steuerkonto: that is the proposal itself, so a silent
// verdict (a Vorsteuer on it set right) tells the classifier to add no private note.
// `applied`: the patch is taken, so the note may say it is proposed; else it asks for it.
export function carVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts, applied = true): Verdict | null {
  const kind = carCostKind(facts, s)
  if (!kind) return null
  const cost = costOf(s, lists)
  const pt = lists.purchasetax_accounts

  if (isPrivateGuess(s, cost?.name)) {
    if (kind !== 'running' || !cost || !/privat/i.test(cost.name)) return null
    const kv = keineVorsteuerOf(poolOf(lists, cost))
    return onNoVat(s, taxOf(s, lists), kv) || !kv
      ? { kind: 'car', wrong: false }
      : { kind: 'car', wrong: false, patch: toNoVat(kv) }
  }

  if (kind === 'running') {
    const priv = privateWithdrawalAccount(lists.cost_accounts)
    const kv = keineVorsteuerOf(purchasePool(pt, (priv ?? cost)?.purchasetaxaccounts))
    const vendor = vendorName(facts) || (s.title || '').trim()
    const kvName = kv?.name ?? 'Keine Vorsteuer'
    // Without that Steuerkonto in the year's books, the note says to create it first
    const proposal = priv
      ? `${applied ? 'als Privatentnahme vorgeschlagen' : 'bitte als Privatentnahme buchen'} („${priv.name}“, „${kvName}“, 0 %).`
      : `als Privatentnahme buchen — „Privatentnahmen (allgemein)“ gibt es in bookamat nicht: dort anlegen, dann mit „${kvName}“, 0 % buchen.`
    return {
      kind: 'car', wrong: true,
      note: `⚠ Kfz-Kosten fürs eigene Auto — mit dem Kilometergeld abgegolten, keine Betriebsausgabe: ${proposal} Mietwagen oder Carsharing auf Geschäftsreise? Dann ein betriebliches Steuerkonto (z. B. „Reisekosten (Fahrtkosten)“) mit „Keine Vorsteuer“, 0 % (§ 12 Abs 2 Z 2 lit b UStG).`,
      patch: priv
        ? {
            cost_account_id: priv.id, ...toNoVat(kv), category: 'Privatentnahme',
            title: (vendor ? `Privatentnahme – ${vendor}` : 'Privatentnahme').slice(0, 50).trim(),
            requires_invoice: false,
          }
        // No such Steuerkonto in the year's books: at least no Vorsteuer; the note says
        // which account to book on
        : toNoVat(kv),
    }
  }

  // A rental or car sharing: a business Steuerkonto that allows „Keine Vorsteuer“ — never
  // an asset account, nor „Kilometergelder“ (the allowance for the own car, not a rental).
  // The Belege form's rule in Bookmatic (fitsCarRental above), so both jobs agree.
  const usable = (a: Account | undefined) => fitsCarRental(a, pt)
  const travel = lists.cost_accounts.find(a => /^reisekosten\s*\(\s*fahrtkosten\s*\)/i.test(a.name.trim()))
  const target = usable(cost) ? cost : usable(travel) ? travel : cost
  const kv = keineVorsteuerOf(poolOf(lists, target))
  const moved = !!target && target.id !== cost?.id
  const already = !moved && onNoVat(s, taxOf(s, lists), kv)
  return {
    kind: 'car', wrong: !already,
    // From an unknown Steuerkonto (none, or an id bookamat lacks) only where it goes
    note: carRentalNote(supplierRegionOf(s) !== 'AT') + (!moved ? '' : applied ? ` Steuerkonto ${cost ? `„${cost.name}“ ` : ''}→ „${target!.name}“.` : ` Steuerkonto „${target!.name}“ wählen.`),
    ...(already ? {} : { patch: { ...(moved ? { cost_account_id: target!.id } : {}), ...toNoVat(kv) } }),
  }
}

// ── The supplier's UID: Amazon's ATU and the UID's country ────────────────────

type AustrianVat = { rate: number; rates: number[]; unclear: boolean }

// Austrian VAT on the receipt of a supplier with an ATU number: VAT shown, every rate
// read an Austrian one (20, 13, 10, 4.9 — as the year's „Vorsteuer Inland“ takes them).
// Several rates: the model's when it is one of them, else the highest. None readable: the
// model's when Austrian, else 20 — „unclear“.
function austrianVat(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): AustrianVat | null {
  if (facts.vatShown !== true) return null
  const at = austrianRates(lists)
  const rates = shownRates(facts)
  if (rates.length) {
    if (!rates.every(r => at.includes(r))) return null
    const rate = rates.length === 1 ? rates[0] : rates.includes(rateOf(s)) ? rateOf(s) : Math.max(...rates)
    return { rate, rates, unclear: false }
  }
  return { rate: at.includes(rateOf(s)) ? rateOf(s) : 20, rates: [], unclear: true }
}

export type SupplierResult = {
  verdict: Verdict | null
  // An ATU supplier charged Austrian VAT: the vendor hint's seat check has nothing to add
  atuDomestic: boolean
}

// The supplier's UID (job1 § 3.5, decisions M3 and owner answer 3):
// - an Austrian UID (the model's, the reader's, or the only other ATU in the receipt text
//   when neither gave an Austrian one — also over a foreign UID either read: Amazon's LU
//   number from the invoice's footer, owner answer 3) with Austrian VAT on the receipt is
//   a domestic supply, whatever the seat (Amazon EU S.à r.l., LU, ATU73569248): every
//   Vorsteuerkonto that is neither „Vorsteuer Inland“ nor „Keine Vorsteuer“ (reverse
//   charge, refund, the sales side, an unknown id, none) → „Vorsteuer Inland“ with the
//   receipt's rate, country Austria (U1);
//   „Vorsteuer Inland“ already → region and country set right silently; „Keine Vorsteuer“
//   → asked (U2: it can be deliberate). Where only the text's ATU stands beside a foreign
//   UID that was read, every one of these says so, with both ways out — the ATU may be a
//   marketplace's — unless a vendor hint states an Austrian seat;
// - else a foreign model country that differs from the supplier UID's → the UID's (U4),
//   unless a vendor hint states the seat. An Austrian seat is never moved by a foreign
//   UID (the NUKI rule), and no country is derived from XI (decisions L1).
// Private rows are left to the private checks; car rows to the car verdict (only the
// silent ATU fix applies to them).
export function supplierVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): SupplierResult {
  const cost = costOf(s, lists)
  const m = counterpartyVatin(s.vatin)
  const r = counterpartyVatin(facts.receiptVatin)
  const atuRaw = [m, r].find(v => countryFromVatin(v) === 'AT') ?? facts.textAtu ?? ''
  const uid = normUid(atuRaw)
  const at = uid ? austrianVat(s, lists, facts) : null
  const result = (verdict: Verdict | null): SupplierResult => ({ verdict, atuDomestic: !!at })
  if (isPrivateGuess(s, cost?.name)) return result(null)
  const car = carCostKind(facts, s) !== null

  if (at) {
    const tax = taxOf(s, lists)
    const region = tax ? accountTaxRegion(tax) : null
    const domesticFix: Partial<AiSuggestion> = { supplier_region: 'AT', country: '', vatin: uid }
    // Only the text's ATU beside a foreign UID that the model or the reader read: said,
    // never silent, with both ways out — the ATU may be a marketplace's, printed beside a
    // seller's own UID (TAX-03 b). Amazon's own invoices print its ATU as the seller's and
    // no other VAT number (Amazon Business EU S.à r.l., checked on the owner's 2026
    // invoices), so the model or the reader reads the ATU there and nothing is said. A
    // vendor hint stating an Austrian seat says the ATU is the seller's: silent.
    const foreign = (v: string | null | undefined): boolean => { const c = countryFromVatin(v); return !!c && c !== 'AT' }
    const fromText = ![m, r].some(v => countryFromVatin(v) === 'AT')
    const hintAt = facts.hintCountry !== undefined && ['', 'AT'].includes(normalizeCountry(facts.hintCountry))
    const readRaw = !car && fromText && !hintAt ? [m, r].find(foreign) ?? '' : ''
    const read = readRaw ? normUid(readRaw) : ''
    const readC = read ? countryFromVatin(read) : ''
    const marketplace = `„Keine Vorsteuer“ mit 0 %, Land ${readC} und UID ${read}`
    const caveat = read ? ` Gelesen wurde aber die UID ${read}: gehört die ATU-Nummer z. B. dem Marktplatz, nicht dem Verkäufer, dann ${marketplace}.` : ''
    if (car || region === 'domestic') {
      const differs = s.supplier_region !== 'AT' || normalizeCountry(s.country) !== '' || normUid(s.vatin) !== uid
      if (read && differs) {
        return result({
          kind: 'atu', wrong: false,
          note: `⚠ UID ${read} gelesen, auf dem Beleg steht aber auch die ATU-Nummer ${uid}: als Inlandsumsatz vorgeschlagen (Land Österreich, UID ${uid}), falls die ATU-Nummer dem Verkäufer gehört. Gehört sie z. B. dem Marktplatz? Dann ${marketplace}.`,
          patch: domesticFix,
        })
      }
      return result(differs ? { kind: 'atu', wrong: false, patch: domesticFix } : null)
    }
    const pool = poolOf(lists, cost)
    const vi = vorsteuerInlandOf(pool)
    if (region === 'none') {
      const viName = (vi ?? vorsteuerInlandOf(lists.purchasetax_accounts))?.name ?? 'Vorsteuer Inland'
      return result({
        kind: 'atu', wrong: false,
        note: read
          ? `⚠ Österreichische USt (${pct(at.rate)} %) und die ATU-Nummer ${uid} auf dem Beleg, gelesen wurde aber die UID ${read}: gehört die ATU-Nummer dem Verkäufer, dann „${viName}“ mit ${pct(at.rate)} %, Land Österreich und UID ${uid} wählen; gehört sie z. B. dem Marktplatz, „${tax!.name}“ mit 0 %, Land ${readC} und UID ${read}.`
          : `⚠ Österreichische USt (${pct(at.rate)} %) mit ATU-Nummer ${uid} auf dem Beleg, aber „${tax!.name}“ — abziehbar? Dann „${viName}“ mit ${pct(at.rate)} % wählen.`,
      })
    }
    if (!vi) {
      return result({ kind: 'atu', wrong: true, note: `⚠ Österreichische USt mit ATU-Nummer ${uid} auf dem Beleg — Inlandsumsatz, kein Reverse Charge; „Vorsteuer Inland“ ${cost ? `ist mit „${cost.name}“ nicht verknüpft` : 'fehlt'}: Steuerkonto prüfen.${caveat}` })
    }
    // No Amazon Business tip (D23): Amazon Business EU S.à r.l. (ATU73569248) charges Austrian VAT to
    // Austrian businesses too, with or without their UID — „Vorsteuer Inland“ is right
    const note = `⚠ Österreichische USt (${pct(at.rate)} %) mit ATU-Nummer ${uid} auf dem Beleg — Inlandsumsatz, kein Reverse Charge: ${taxLabel(s, tax)} → „${vi.name}“, Land Österreich.` +
      (at.rates.length > 1 ? ` Mehrere Steuersätze (${at.rates.map(pct).join(' %, ')} %) — Zeilen nach Steuersatz aufteilen.` : '') +
      (at.unclear ? ' Steuersatz am Beleg prüfen.' : '') +
      caveat
    return result({ kind: 'atu', wrong: true, note, patch: { purchasetax_account_id: vi.id, tax_percent: at.rate, ...domesticFix } })
  }

  if (car || facts.hintCountry !== undefined) return result(null)
  const uidRaw = m || r
  const uidC = countryFromVatin(uidRaw)
  const modelC = normalizeCountry(s.country)
  if (!uidC || uidC === 'AT' || !modelC || modelC === 'AT' || modelC === uidC) return result(null)
  return result({
    kind: 'uid-country', wrong: false,
    note: `⚠ Land „${modelC}“ → „${uidC}“ laut UID des Lieferanten (${normUid(uidRaw)}).`,
    patch: { country: uidC, supplier_region: regionOfCountry(uidC) },
  })
}

// ── Foreign VAT on the receipt, OSS included ─────────────────────────────────

// VAT shown by a supplier that is not Austrian is never Vorsteuer here (decisions M1,
// owner answer 2; tax Q1, Q3): 0 % on „Keine Vorsteuer“, gross as the expense. Not
// Austrian: a UID of another country (the model's or the reader's), or another country or
// region, with no ATU number anywhere (the model's, the reader's, the receipt text's).
// A vendor hint stating an Austrian seat keeps it Austrian (the NUKI rule); one stating
// a foreign seat makes it foreign. Without a hint, an Austrian seat whose only foreign
// sign is the UID, with Austrian rates only, is asked, not zeroed (the Belege form's
// rule, decisions L2: an Austrian address beats a foreign UID). The seat is the receipt's
// address; with none read (Analyse's PDFs) the model's Austrian supplier, but only where
// the VAT can be nothing but Austrian VAT under that UID (looksOss below, no restaurant):
// a Paris hotel at 10 %, a French shop at 20 %, a UK or Swiss supplier, a restaurant
// abroad charge their own country's VAT, whatever the model said (TAX-01). Austrian rates
// under an EU UID, none of them that state's own, are OSS (lib/vat-origin.ts looksOss;
// never a restaurant): the note says to store the UID at the marketplace. Already „Keine
// Vorsteuer“ at 0 % (REGEL 0c): no note. Einfuhr-USt & Co. are not judged (the customs'
// Austrian import VAT is deductible). Private rows are left to the private checks, car
// rows to the car verdict.
export function foreignVatVerdict(s: AiSuggestion, lists: GuardLists, facts: VorsteuerFacts): Verdict | null {
  if (facts.vatShown !== true) return null
  const cost = costOf(s, lists)
  if (isPrivateGuess(s, cost?.name) || carCostKind(facts, s) !== null) return null
  const m = counterpartyVatin(s.vatin)
  const r = counterpartyVatin(facts.receiptVatin)
  if (countryFromVatin(m) === 'AT' || countryFromVatin(r) === 'AT' || facts.textAtu) return null
  const hint = facts.hintCountry
  if (hint !== undefined && regionOfCountry(hint) === 'AT') return null
  const uidRaw = countryFromVatin(m) ? m : countryFromVatin(r) ? r : ''
  const uidC = countryFromVatin(uidRaw)
  const modelC = normalizeCountry(s.country)
  const modelForeign = supplierRegionOf(s) !== 'AT' || (!!modelC && modelC !== 'AT')
  if (hint === undefined && !uidC && !modelForeign) return null

  const tax = taxOf(s, lists)
  const region = tax ? accountTaxRegion(tax) : null
  if (region === 'other') return null
  const kv = keineVorsteuerOf(poolOf(lists, cost))
  if (onNoVat(s, tax, kv)) return null

  const shown = shownRates(facts)
  const rates = shown.length ? shown : rateOf(s) > 0 ? [rateOf(s)] : []
  const at = austrianRates(lists)
  const restaurant = isRestaurant(s, cost, facts)
  // NUKI without a hint: a seat in Austria by the receipt's address, else by the model
  // where only Austrian VAT fits the UID — nothing zeroed, no country moved; the owner
  // says where the supplier sits. The note names where the seat comes from, and for a row
  // that is not on „Vorsteuer Inland“ with Austria already (a reverse charge with VAT
  // shown, a foreign country on „Vorsteuer Inland“: wrong either way) what to pick for an
  // Austrian seat.
  const address = isoCountry(facts.receiptCountry)
  const austrianSeat = address ? address === 'AT' : !modelForeign && !restaurant && looksOss(uidC, rates, at)
  if (hint === undefined && uidC && austrianSeat && rates.length > 0 && rates.every(x => at.includes(x))) {
    const keep = region === 'domestic' && !modelForeign
    const vi = vorsteuerInlandOf(poolOf(lists, cost)) ?? vorsteuerInlandOf(lists.purchasetax_accounts)
    const pick = `„${vi?.name ?? 'Vorsteuer Inland'}“ mit ${rates.length === 1 ? `${pct(rates[0])} %` : `den Sätzen vom Beleg (${rates.map(pct).join(' %, ')} %)`} und Land AT wählen`
    return {
      kind: 'foreign-vat', wrong: !keep,
      note: `⚠ Die UID ist aus ${uidC}, der Lieferant laut ${address ? 'Beleg' : 'KI'} aus Österreich — sitzt er in Österreich, ${keep ? 'so lassen' : pick} (unter Einstellungen einen Lieferanten-Hinweis mit AT anlegen); sonst „Keine Vorsteuer“ mit 0 % und Land ${uidC}.`,
    }
  }

  // The booked country follows the UID when the row still says Austria (Q3: the country
  // of the UID the invoice was issued under) — unless a hint states the seat
  const countryFix: Partial<AiSuggestion> = hint === undefined && uidC && supplierRegionOf(s) === 'AT'
    ? { country: uidC, supplier_region: regionOfCountry(uidC) } : {}
  const oss = !restaurant && looksOss(uidC, rates, at)
  const country = uidC || (hint !== undefined ? normalizeCountry(hint) : modelC)
  return {
    kind: 'foreign-vat', wrong: true,
    note: oss
      ? `⚠ Österreichische USt eines EU-Händlers ohne ATU-Nummer (UID ${normUid(uidRaw)}) — als Unternehmer nicht als Vorsteuer abziehbar: 0 %, „Keine Vorsteuer“. Künftig deine UID beim Marktplatz hinterlegen, dann kommt die Rechnung ohne USt (IG Erwerb).`
      : `⚠ Ausländischer Beleg${country ? ` (${country})` : ''} — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.`,
    patch: { ...toNoVat(kv), ...countryFix },
  }
}
