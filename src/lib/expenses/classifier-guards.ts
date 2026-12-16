// The checks on a classification of the expense classifier (lib/expenses/classifier.ts), in the
// order Bookmatic main runs them (applyGuards), and the facts they read (classifierFacts). Ported
// from Bookmatic main's lib/ai-classifier.ts (PR 9c): applyGuards and every check it calls there —
// the Vorsteuerkonto and region checks, Bewirtung, the owner's own accounts, the private checks,
// the owner's own UID, an IG Erwerb's missing UID, the vendor hint's seat — word for word but for
// these comments; the verdicts of PR „Vorsteuer“ are lib/expenses/expense-guards.ts's. Mado runs
// its business meal (D21) before them (applyGuards' step 0.).
//
// Mado stores Claude's answer as it came and runs these checks each time the row is built, so a
// new Buchungsregel, vendor hint or account list applies without asking Claude again.
//
// Pure and client-safe: no Anthropic SDK, no Supabase, no env variable. The owner (name, UID,
// business accounts) is the one lib/expenses/owner.ts setExpenseOwner set from Einstellungen.
import type { AiSuggestion, BookamatAccounts, EasybankTransaction } from './types'
import { counterpartyVatin } from './vatin'
import { normalizeCountry, regionOfCountry, supplierAtuInText } from './vat-origin'
import {
  accountTaxRegion, keineVorsteuerOf, purchasePool, taxAccountSide, vorsteuerInlandOf, type TaxAccountLike, type TaxRegion,
} from './tax-accounts'
import {
  applyVerdict, assetVerdict, businessMealVerdict, carVerdict, flagWith, foreignVatVerdict, processorVerdict, restaurantVerdict,
  settlesPrivate, supplierRegionOf, supplierVerdict, type ReceiptState, type VorsteuerFacts,
} from './expense-guards'
import { receiptShowsVat, receiptVatRates, type ReceiptFacts } from './receipt-facts'
import { findCounterpartyAccount, ownTransfer, ownerNameInText, ownerNameWithExtras, OWN_BUSINESS_IBANS, PRIVATE_TITLE } from './own-transfer'

// Reconcile the model's supplier_region against the resolved country. The model's
// answer wins when it's one of the three valid values; otherwise we derive it from
// the country code (empty/AT ⇒ AT, known EU code ⇒ EU, anything else ⇒ third_country;
// lib/expenses/vat-origin.ts regionOfCountry, which normalises the code as bookamat does it
// first: „EL“ is Greece (EU), „UK“ is GB). The classifier's parse reads it too.
export function normalizeSupplierRegion(
  raw: string | undefined,
  country: string
): 'AT' | 'EU' | 'third_country' {
  if (raw === 'AT' || raw === 'EU' || raw === 'third_country') return raw
  return regionOfCountry(country)
}

// What the checks know beyond the model's answer: lib/expenses/expense-guards.ts VorsteuerFacts —
// the receipt (read or not, VAT shown and its rates, the seller's UID, restaurant, car
// cost), the bank line (the goods amount, the bank's SPESEN, its text — which the private
// checks read too —, the counterparty) and a matched vendor hint's country ('' = AT) —
// plus:
// - foreignVat: a non-Austrian supplier charged its own VAT, decided by a caller without
//   receipt facts (vatShown wins when given). Never reverse charge: 0 % and „Keine
//   Vorsteuer“ (audit P1-3, Hertz UK);
// - ownTransfer: the row is a transfer to one of the owner's own accounts
//   (lib/expenses/own-transfer.ts) — booked by the fixed rule, so true only if one reaches
//   the AI;
// - ownIban (Mado): the statement's own IBAN (CSV column 0), never the counterparty's account
//   — as lib/expenses/analyse.ts ownAccountNoteOf reads the bank text without the AI.
export type GuardFacts = VorsteuerFacts & { foreignVat?: boolean; ownTransfer?: boolean; ownIban?: string | null }

// Guard against the classic "confident but wrong" failure: the model reasons about one
// tax situation but emits a Vorsteuerkonto for a different one. Two passes:
//  1. correctTaxAccount replaces an account an expense cannot book on: none at all or
//     an unknown id, a sales-side account („Drittland Leistungen“ for Anthropic and
//     Hertz UK — bookamat refused both), or one bookamat doesn't link to the chosen
//     Steuerkonto.
//  2. checkTaxAccountRegion checks what is left against the supplier's region, the rate
//     and the receipt.
// Every correction lowers certainty to 'niedrig' and puts a ⚠ note first, so the row is
// reviewed and never silently trusted. Returns the (possibly adjusted) suggestion.
export function enforceRegionAccountConsistency(
  s: AiSuggestion,
  // The whole purchasetax list (both sides), with bookamat's group
  ptAccounts: TaxAccountLike[],
  // The cost account's OWN linked purchasetaxaccounts — bookamat's authority on which
  // Vorsteuerkonto is valid for it. Corrections pick from these (goods vs services
  // included), not from accounts that merely match a noun.
  costAccountPtAccounts?: TaxAccountLike[],
  facts: GuardFacts = {}
): AiSuggestion {
  const foreignVat = !!facts.foreignVat
  const corrected = correctTaxAccount(s, ptAccounts, costAccountPtAccounts ?? [], foreignVat)
  return checkTaxAccountRegion(corrected, ptAccounts, foreignVat)
}

function correctTaxAccount(
  s: AiSuggestion,
  ptAccounts: TaxAccountLike[],
  links: TaxAccountLike[],
  foreignVat: boolean
): AiSuggestion {
  const byId = (id: number) => ptAccounts.find(a => a.id === id)
  // Corrections only ever pick a purchase-side account the cost account links (its side
  // read from the flat list, which carries the group). No links known: the whole
  // purchase side (lib/expenses/tax-accounts.ts purchasePool).
  const linked = links.map(l => byId(l.id) ?? l)
  const pool = purchasePool(ptAccounts, links)
  const ofRegion = (r: TaxRegion) => pool.filter(a => accountTaxRegion(a) === r)
  const keineVorsteuer = keineVorsteuerOf(pool)
  const vorsteuerInland = vorsteuerInlandOf(pool)
  const drittlandErwerb = ofRegion('third').find(a => /erwerb/i.test(a.name))
  // The IG-Erwerb account: the only one linked, else the one with the same noun
  // („IG Leistungen“ → „IG Erwerb von Leistungen“, Lieferungen → Lieferungen)
  const igErwerb = (noun: string | null) => {
    const erwerb = ofRegion('EU').filter(a => /erwerb/i.test(a.name))
    if (erwerb.length === 1) return erwerb[0]
    return noun ? erwerb.find(a => new RegExp(noun, 'i').test(a.name)) : undefined
  }

  const domestic = supplierRegionOf(s) === 'AT'
  const tax = Number(s.tax_percent) || 0
  const id = s.purchasetax_account_id
  const acct = id ? byId(id) : undefined

  // No account, or an id bookamat doesn't have. bookamat refuses a booking without a
  // Vorsteuerkonto (the VDT case), so 0 % gets „Keine Vorsteuer“. On a domestic row
  // (SVS, Finanzamt, Kleinunternehmer) that is exactly what „no account“ meant; on a
  // foreign one it may be a reverse charge the model missed, so it is flagged.
  if (!acct) {
    const what = id ? `Vorsteuerkonto-ID ${id} gibt es in bookamat nicht` : 'Kein Vorsteuerkonto gewählt'
    if (tax === 0 && keineVorsteuer) {
      const patch = { purchasetax_account_id: keineVorsteuer.id }
      if (!id && domestic) return { ...s, ...patch }
      return flagWith(s, `⚠ ${what} — „${keineVorsteuer.name}“ eingesetzt (0 %, bookamat verlangt ein Vorsteuerkonto)${domestic ? '' : '. Wäre es Reverse Charge, gehört ein „… Erwerb …“-Konto mit 20 % hierher'} — bitte prüfen.`, patch)
    }
    if (tax > 0 && domestic && vorsteuerInland) {
      return flagWith(s, `⚠ ${what} — „${vorsteuerInland.name}“ eingesetzt (${tax} % österreichische USt) — bitte prüfen.`, { purchasetax_account_id: vorsteuerInland.id })
    }
    return flagWith(s, `⚠ ${what} — bitte ein Vorsteuerkonto wählen (bookamat verlangt eines).`, { purchasetax_account_id: 0 })
  }

  const sales = taxAccountSide(acct) === 'sales'
  const unlinked = linked.length > 0 && !linked.some(a => a.id === acct.id)
  if (!sales && !unlinked) return s

  const why = sales
    ? 'ein Ausgangskonto (eigene Verkäufe) ist für eine Ausgabe falsch'
    : 'mit diesem Steuerkonto nicht verknüpft, bookamat lehnt es ab'
  const to = (target: TaxAccountLike | undefined, because: string, taxPercent?: number): AiSuggestion | null => {
    if (!target) return null
    const rate = taxPercent != null && taxPercent !== tax ? `, ${taxPercent} %` : ''
    return flagWith(s, `⚠ Vorsteuerkonto „${acct.name}“ → „${target.name}“${rate}: ${why}; ${because}.`,
      { purchasetax_account_id: target.id, ...(taxPercent != null ? { tax_percent: taxPercent } : {}) })
  }
  // „Vorsteuer Rückforderung …“ means foreign VAT was paid: no reverse charge either
  const isRefund = accountTaxRegion(acct) === 'refund'
  const isIG = !isRefund && /\bIG\b|innergemeinschaftl/i.test(acct.name)
  const isDrittland = !isRefund && /drittland/i.test(acct.name)
  const noun = /leistung/i.test(acct.name) ? 'leistung' : /lieferung/i.test(acct.name) ? 'lieferung' : null

  const fixed =
    // Foreign VAT on the receipt: never reverse charge, whatever the account said
    (foreignVat ? to(keineVorsteuer, 'ausländische USt auf dem Beleg ist hier nicht abziehbar, kein Reverse Charge', 0) : null) ??
    (isRefund ? to(keineVorsteuer, 'ausländische USt ist hier nicht abziehbar', 0) : null) ??
    (!foreignVat && isIG ? to(igErwerb(noun), 'ein EU-Einkauf ist IG-Erwerb') : null) ??
    (!foreignVat && isDrittland
      ? to(drittlandErwerb, 'eine Leistung aus dem Drittland ist Reverse Charge') ??
        to(keineVorsteuer, 'ein Drittland-Erwerb ist für dieses Steuerkonto nicht vorgesehen', 0)
      : null) ??
    (!isIG && !isDrittland && tax > 0 && domestic ? to(vorsteuerInland, `${tax} % österreichische USt`) : null) ??
    (tax === 0 ? to(keineVorsteuer, '0 % USt') : null)
  if (fixed) return fixed

  // Nothing fits: the account must not stay (bookamat refuses it), and guessing between
  // reverse charge and foreign VAT is not ours to do
  return flagWith(s, `⚠ Vorsteuerkonto „${acct.name}“ entfernt: ${why}; nichts Passendes verknüpft — bitte wählen.`, { purchasetax_account_id: 0 })
}

function checkTaxAccountRegion(s: AiSuggestion, ptAccounts: TaxAccountLike[], foreignVat: boolean): AiSuggestion {
  if (!s.purchasetax_account_id) return s
  const acct = ptAccounts.find(a => a.id === s.purchasetax_account_id)
  if (!acct) return s
  const acctRegion = accountTaxRegion(acct)

  let out = s
  const warn = (msg: string) => { out = flagWith(out, msg) }

  // „Keine Vorsteuer“ carries no rate. With foreign VAT on the receipt the rate is that
  // VAT, which is not deductible here: 0 %. Otherwise one of the two is wrong, and only
  // a person can say which.
  if (acctRegion === 'none') {
    const tax = Number(s.tax_percent) || 0
    if (tax > 0 && foreignVat) {
      out = { ...out, tax_percent: 0 }
      warn(`⚠ „${acct.name}“ mit ${tax} % — auf 0 % gesetzt: die ausländische USt auf dem Beleg ist hier nicht abziehbar.`)
    } else if (tax > 0) {
      warn(`⚠ „${acct.name}“ mit ${tax} % USt passt nicht zusammen — bei österreichischer USt „Vorsteuer Inland“, sonst 0 %. Bitte prüfen.`)
    }
    return out
  }
  // The model's region and the country it named must agree („UK“ is GB, Drittland; an
  // IG Erwerb for a GB supplier would pass every other check). Not with a Northern
  // Ireland UID (XI…): EU for goods, so country GB (or XI) and region EU both fit
  // (decisions L1, tax rule 12).
  const region = supplierRegionOf(s)
  const countryRegion = s.country ? normalizeSupplierRegion(undefined, s.country) : null
  const regionLabelOf = (r: string) => r === 'AT' ? 'Inland' : r === 'EU' ? 'EU' : 'Drittland'
  const northernIreland = /^XI/i.test((s.vatin || '').replace(/[\s.\-]/g, ''))
  if (countryRegion && s.supplier_region && countryRegion !== s.supplier_region && !northernIreland &&
      (acctRegion === 'EU' || acctRegion === 'third' || acctRegion === 'domestic' || acctRegion === 'refund')) {
    warn(`⚠ Land „${normalizeCountry(s.country)}“ (${regionLabelOf(countryRegion)}) passt nicht zur Region „${regionLabelOf(s.supplier_region)}“ — Vorsteuerkonto „${acct.name}“ bitte prüfen.`)
  }

  // A reclaim account („Vorsteuer Rückforderung EU/Drittland“) books foreign VAT charged
  // on the receipt by a supplier of that region; anything else is a missed reverse
  // charge or plain Austrian Vorsteuer
  if (acctRegion === 'refund') {
    const reclaim = /drittland/i.test(acct.name) ? 'third_country' : 'EU'
    if (!foreignVat || region !== reclaim) {
      warn(`⚠ „${acct.name}“ setzt ausländische USt eines Lieferanten aus ${regionLabelOf(reclaim)} auf dem Beleg voraus (hier: Lieferant ${regionLabelOf(region)}${foreignVat ? '' : ', keine USt ausgewiesen'}) — sonst Reverse Charge bzw. „Vorsteuer Inland“. Bitte prüfen.`)
    }
    return out
  }
  if (acctRegion !== 'EU' && acctRegion !== 'third' && acctRegion !== 'domestic') return out

  // Check 1 — supplier region vs. account region (domestic booked as IG Erwerb, etc.)
  const conflict =
    (region === 'AT' && (acctRegion === 'EU' || acctRegion === 'third')) ||
    (region === 'EU' && (acctRegion === 'third' || acctRegion === 'domestic')) ||
    (region === 'third_country' && (acctRegion === 'EU' || acctRegion === 'domestic'))
  if (conflict) {
    const regionLabel = region === 'AT' ? 'österreichisch (Inland)' : region === 'EU' ? 'EU' : 'Drittland'
    warn(`⚠ Widerspruch: Lieferant ${regionLabel}, aber Vorsteuerkonto „${acct.name}" — Konto und Lieferantenregion passen nicht zusammen, bitte manuell prüfen.`)
  }

  // Check 2 — a reverse-charge account (IG Erwerb / Drittland) requires a self-assessment
  // rate. The supplier's invoice shows 0% ("steuerfreie IG-Lieferung"), but the RECIPIENT
  // must self-assess at 20% (or a reduced rate: 13, 10, 4.9 %) so bookamat books KZ 057/066.
  // tax_percent 0 on such an account is wrong — correct to 20 and flag for review. Not
  // when the receipt shows foreign VAT: then reverse charge itself is wrong, and 20 %
  // would book it anyway — flag only.
  if (acctRegion === 'EU' || acctRegion === 'third') {
    if (foreignVat) {
      warn(`⚠ Reverse Charge („${acct.name}“), aber der Beleg weist ausländische USt aus — dann kein Reverse Charge, sondern 0 % und „Keine Vorsteuer“ (ausländische USt ist hier nicht abziehbar). Bitte prüfen.`)
    } else if (!Number(out.tax_percent)) {
      out = { ...out, tax_percent: 20 }
      warn(`⚠ Reverse Charge / IG-Erwerb („${acct.name}") mit 0% USt — automatisch auf 20% gesetzt (bookamat berechnet die IG-Erwerbsteuer selbst). Bei ermäßigten Waren bitte anpassen (z. B. Bücher 10 %, Grundnahrungsmittel 4,9 %).`)
    }
  }

  return out
}

// The user-maintained vendor hint records where a vendor is actually established
// (NUKI → AT, even though its invoice may carry a German UID). If the AI's determined
// country lands in a different region than the hint, flag for review — a company with
// multiple VAT registrations is exactly where the reverse-charge/domestic call goes wrong.
export function flagHintCountryMismatch(s: AiSuggestion, hintCountry: string): AiSuggestion {
  const hintRegion = normalizeSupplierRegion(undefined, hintCountry)
  if (supplierRegionOf(s) === hintRegion) return s
  return flagWith(s,
    `⚠ Lieferantensitz weicht ab: hinterlegt „${hintCountry || 'AT'}", KI erkannte „${s.country || 'AT'}" — ` +
    'Firmen führen oft mehrere UIDs; Land und Vorsteuerkonto bitte prüfen (bei AT-Sitz i.d.R. Inlandsumsatz).')
}

// Private by its title or by its Steuerkonto. Only a transfer to one of the owner's own
// accounts is private for certain, and the fixed rule books that before the AI
// (lib/expenses/own-transfer.ts). Any other private guess is the owner's to confirm: the old IBAN
// rule titled nine business payments „Privatentnahme“, two without a warning. For an own
// transfer that reaches the AI anyway, title and Steuerkonto must agree — private by its
// title, business by its Steuerkonto, or the other way round: one of the two is wrong
// (Bookmatic's July test run: a health insurer's debit came back titled „Privatentnahme“ on
// „Betriebliche Versicherungen“ at BA Betrag 100 %). One note per row, whichever applies: a title
// and Steuerkonto that disagree say which account to pick either way.
export const PRIVATE_GUESS_NOTE = '⚠ Als privat eingestuft, aber nicht als Überweisung auf ein eigenes Konto erkannt — nur buchen, wenn das wirklich privat ist; sonst ein betriebliches Steuerkonto wählen und den Titel ändern.'
export function flagPrivateMismatch(s: AiSuggestion, costAccountName?: string, facts: GuardFacts = {}): AiSuggestion {
  const saysPrivate = PRIVATE_TITLE.test(`${s.title || ''} ${s.category || ''}`)
  const privateAccount = /privat/i.test(costAccountName || '')
  if (!saysPrivate && !privateAccount) return s
  if (costAccountName && saysPrivate !== privateAccount) {
    return flagWith(s, saysPrivate
      ? `⚠ Als Privatentnahme erkannt, aber Steuerkonto „${costAccountName}“ — privat: Steuerkonto „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 % wählen; betrieblich: Titel ändern. Bitte prüfen.`
      : `⚠ Steuerkonto „${costAccountName}“, aber nicht als privat erkannt — betrieblich: Steuerkonto und Vorsteuerkonto ändern; privat: Titel „Privatentnahme“. Bitte prüfen.`)
  }
  // Title and Steuerkonto agree on private: certain only for a transfer to an own account
  return facts.ownTransfer ? s : flagWith(s, PRIVATE_GUESS_NOTE)
}

// The counterparty account is one of the owner's own although the fixed rule did not
// take it. Asked instead of the other private notes, in one note:
// - one of the owner's business accounts (OWN_BUSINESS_IBANS): a transfer between two
//   Zahlungsmittelkonten — neither an expense nor a Privatentnahme, not booked here;
// - a holder that is the owner's name with a title or „e.U.“ besides („Konrad Testmann e.U.“,
//   „Mag. Konrad Testmann“, lib/expenses/own-transfer.ts ownerNameWithExtras): a transfer between
//   the owner's accounts, or a Privatentnahme — no business expense either way, and the AI cannot
//   tell. A private title on a business Steuerkonto says which account a Privatentnahme
//   takes (as flagPrivateMismatch would). A firm (GmbH, OG …) or a second person is
//   somebody else: the other checks apply.
// lib/expenses/analyse.ts holds the same two notes for a row without the AI (its tests check
// they stay the same).
export const OWN_BUSINESS_DEBIT_NOTE = '⚠ Überweisung auf dein anderes Geschäftskonto — keine Ausgabe und keine Privatentnahme: hier nicht buchen, in bookamat als Übertrag zwischen den Zahlungsmittelkonten erfassen.'
export const ownAccountNote = (holder: string): string =>
  `⚠ Empfänger trägt deinen Namen („${holder}“) — eine Umbuchung zwischen deinen Konten oder eine Privatentnahme, keine Betriebsausgabe? Privatentnahme: Steuerkonto „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 %; Umbuchung: hier nicht buchen.`
export type OwnAccount = { business: boolean; holder: string }
export function ownAccountRow(facts: GuardFacts = {}): OwnAccount | null {
  if (!facts.bankText || facts.ownTransfer) return null
  const account = findCounterpartyAccount(facts.bankText, facts.ownIban)
  if (!account) return null
  if (OWN_BUSINESS_IBANS.includes(account.iban)) return { business: true, holder: account.holder }
  return ownerNameWithExtras(account.holder) ? { business: false, holder: account.holder } : null
}
export function flagOwnAccount(s: AiSuggestion, costAccountName: string | undefined, own: OwnAccount): AiSuggestion {
  if (own.business) return flagWith(s, OWN_BUSINESS_DEBIT_NOTE)
  const saysPrivate = PRIVATE_TITLE.test(`${s.title || ''} ${s.category || ''}`)
  return flagWith(s, saysPrivate && costAccountName && !/privat/i.test(costAccountName)
    ? `${ownAccountNote(own.holder)} Titel „Privatentnahme“, aber Steuerkonto „${costAccountName}“ — Privatentnahme: Steuerkonto „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 % wählen.`
    : ownAccountNote(own.holder))
}

// The owner's own name in the bank text, outside the account holder (a policy „…,
// Testmann Konrad“), on a row the AI booked as business: a private insurance or purchase
// in the owner's name looks like that. Private or business is the owner's call.
export const OWNER_NAME_NOTE = '⚠ Dein Name steht im Verwendungszweck — privat oder betrieblich? Bitte prüfen.'
export function flagOwnerNameInText(s: AiSuggestion, costAccountName?: string, facts: GuardFacts = {}): AiSuggestion {
  if (!facts.bankText) return s
  if (PRIVATE_TITLE.test(`${s.title || ''} ${s.category || ''}`) || /privat/i.test(costAccountName || '')) return s
  // A personal insurance asks its own question, which already says what private means
  if (isPersonalInsurance(costAccountName, facts)) return s
  return ownerNameInText(facts.bankText) ? flagWith(s, OWNER_NAME_NOTE) : s
}

// A personal insurance (Kranken-, Zusatz-, Brillen-/Nulltarif-, Lebens-, Unfall-,
// Haushalts-, Rechtsschutzversicherung) booked on a business insurance account: a Nulltarif
// premium in Bookmatic's July test run was private. An instrument or liability insurance, and
// the Sozialversicherung, are not asked about; nor a row already called private (its
// own note asked).
const PERSONAL_INSURANCE = /(kranken|zusatzvers|brille|fielmann|nulltarif|lebensvers|unfallvers|haushalt|rechtsschutz)/i
export const PRIVATE_INSURANCE_NOTE = '⚠ Versicherung — betrieblich oder privat? Eine private Versicherung ist keine Betriebsausgabe; privat: Steuerkonto „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 %.'
function isPersonalInsurance(costAccountName: string | undefined, facts: GuardFacts): boolean {
  const name = costAccountName || ''
  if (!/versicherung/i.test(name) || /sozialversicherung/i.test(name)) return false
  // The bank cuts words at its line break („Kranken|versicherung“): joined first
  return PERSONAL_INSURANCE.test((facts.bankText || '').split('|').join(''))
}
export function flagPrivateInsurance(s: AiSuggestion, costAccountName?: string, facts: GuardFacts = {}): AiSuggestion {
  if (PRIVATE_TITLE.test(`${s.title || ''} ${s.category || ''}`)) return s
  return isPersonalInsurance(costAccountName, facts) ? flagWith(s, PRIVATE_INSURANCE_NOTE) : s
}

// Bewirtung (business meals) is only 50% deductible in Austria. bookamat's history
// shows Besprechungskosten booked at BA Betrag 50 in 12 of 13 lines — a 100% here is
// almost always the "confident but wrong" case (full deduction on a meal). bookamat
// won't reject it (the field is editable), so it would book silently wrong. We don't
// override the number blind — flag it niedrig so the reviewer confirms 50 vs 100.
export function flagBewirtungDeductibility(s: AiSuggestion, costAccountName?: string): AiSuggestion {
  const isBewirtung = s.category === 'Bewirtung' || /bewirtung|besprechung|repräsentation/i.test(costAccountName || '')
  if (!isBewirtung) return s
  if (s.deductibility_amount_percent === 50) return s // already the expected rate
  return flagWith(s,
    `⚠ Bewirtung ist in Österreich nur zu 50% abzugsfähig — hier stehen ${s.deductibility_amount_percent}% ` +
    '(BA Betrag). Bitte prüfen: bei einer Geschäftsessen-Bewirtung 50% (Vorsteuer bleibt 100%).')
}

// An intra-community acquisition ("IG Erwerb …") has to be reported in the
// Zusammenfassende Meldung, which is keyed on the supplier's UID — so bookamat rejects
// the booking outright with "Vatin is required because of the selected purchasetax
// account." Nothing can invent that number, but discovering it as a 400 *after* the
// run is the worst moment: flag it during review, while the field is right there.
//
// Scoped to EU deliberately. A third-country supplier (US software, say) has no EU UID
// and bookamat doesn't ask for one, so flagging 'third' would put a permanent warning
// on every Anthropic/Adobe row.
export function flagMissingVatin(
  s: AiSuggestion,
  ptAccounts: TaxAccountLike[]
): AiSuggestion {
  if (!s.purchasetax_account_id) return s
  const acct = ptAccounts.find(a => a.id === s.purchasetax_account_id)
  if (!acct) return s
  if (accountTaxRegion(acct) !== 'EU') return s
  if (s.vatin && s.vatin.trim()) return s
  return flagWith(s,
    `⚠ UID-Nummer fehlt — „${acct.name}" ist ein innergemeinschaftlicher Erwerb, ` +
    'dafür verlangt bookamat die UID des Lieferanten. Ohne sie schlägt die Buchung fehl.')
}

// The owner's own UID is printed on every invoice the owner receives, and the model keeps
// copying it (or a bare „ATU“) as the supplier's UID. A supplier never has it: drop
// it and say so. flagMissingVatin then flags an IG-Erwerb that is left without one.
// A model that misread the UID may have misread the supplier too: 'niedrig'.
export function dropOwnVatin(s: AiSuggestion): AiSuggestion {
  if (!s.vatin || counterpartyVatin(s.vatin)) return s
  return flagWith(s, `⚠ UID „${s.vatin}“ ist die eigene UID oder unvollständig — nicht als Lieferanten-UID übernommen.`, { vatin: '' })
}

// Every check on a classification, in order (PR „Vorsteuer“, job1 § 4). Pure: what the
// receipt and the bank line say comes in as facts (classifierFacts). Each step runs on
// what the ones before it left, so the order follows what each reads — Bookmatic's 14 steps,
// and Mado's 0. before them:
//  0. a restaurant is a business meal (D21, 16 Dec 2026; lib/expenses/expense-guards.ts
//     businessMealVerdict): one the AI called private while its answer names the meal (category
//     „Bewirtung“, a Bewirtung Steuerkonto) → „Besprechungskosten“ at 50 % (a plain
//     „Privatentnahme“ is the prompt's to prevent); a meal Claude named (or the reader read) on
//     another Bewirtung Steuerkonto → „Besprechungskosten“ — first, so every step after it reads
//     the meal as a business one (the private-skipping UID, foreign-VAT and restaurant verdicts
//     check its tax; 1. finds its Steuerkonto; 2. its 50 %). Not on a counterparty account of the
//     owner's own (9.): no meal;
//  1. a Steuerkonto unknown or missing is said first (its links can't be checked) — the
//     note goes again when the car verdict (6.) gives the row its Steuerkonto;
//  2. Bewirtung at 50 % (reads only BA Betrag and the Steuerkonto);
//  3. the supplier's UID (lib/expenses/expense-guards.ts): an ATU number with Austrian VAT
//     on the receipt is a domestic supply (Amazon EU S.à r.l.), a foreign UID names the
//     country — before anything that reads the Vorsteuerkonto, the rate or the region;
//  4. foreign VAT, OSS included, decided only now: an ATU supplier's VAT is never foreign;
//  5.–6. a restaurant without a receipt and a car cost set „Keine Vorsteuer“ at 0 % (a
//     running car cost becomes a Privatentnahme; the AI's own one is „niedrig“) before
//  7. the Vorsteuerkonto and region checks, on the Steuerkonto the car verdict left, which
//     then have nothing more to say;
//  8. the vendor hint's seat, unless the ATU rule decided the supply is domestic;
//  9. a counterparty account of the owner's own (another business account, or the owner's
//     name with a title or „e.U.“) — instead of 10.;
//  10. private title or Steuerkonto, a personal insurance, the owner's name in the text —
//     not once the car verdict said whether the row is private (one note per row,
//     decisions H2);
//  11.–12. an asset account, and a processor purchase guessed as a fee, on the final
//     Steuerkonto and rate;
//  13.–14. the owner's own UID and an IG Erwerb's missing UID, on the final UID and account.
// A note goes first (flagWith), so the last step's note reads first. Every result carries
// vorsteuer_checked (Bookmatic: a suggestion without it was made before these checks).
export function applyGuards(
  s: AiSuggestion,
  accounts: Pick<BookamatAccounts, 'cost_accounts' | 'purchasetax_accounts'>,
  facts: GuardFacts = {}
): AiSuggestion {
  const costOf = (x: AiSuggestion) => accounts.cost_accounts.find(a => a.id === x.cost_account_id)
  const ownAccount = ownAccountRow(facts)
  // 0. D21: the business meal, unless the row pays one of the owner's own accounts
  const meal = ownAccount || facts.ownTransfer ? s : applyVerdict(s, businessMealVerdict(s, accounts, facts))
  const cost = costOf(meal)
  // Without the Steuerkonto, its links can't be checked: say so instead of skipping
  const missingCostNote = cost ? null : meal.cost_account_id
    ? `⚠ Steuerkonto-ID ${meal.cost_account_id} gibt es in bookamat nicht — bitte Steuerkonto wählen.`
    : '⚠ Kein Steuerkonto gewählt — bitte wählen.'
  let out = missingCostNote ? flagWith(meal, missingCostNote) : meal
  out = flagBewirtungDeductibility(out, cost?.name)
  const supplier = supplierVerdict(out, accounts, facts)
  out = applyVerdict(out, supplier.verdict)
  // Foreign VAT only now: an ATU supplier's VAT is Austrian whatever region the model
  // said — also where the UID rule only asks (U2, U3) and sets no region. A caller
  // without receipt facts may have decided it itself (foreignVat).
  const foreignVat = facts.vatShown != null
    ? facts.vatShown && !supplier.atuDomestic && supplierRegionOf(out) !== 'AT'
    : !!facts.foreignVat
  const gf: GuardFacts = { ...facts, foreignVat }
  out = applyVerdict(out, foreignVatVerdict(out, accounts, gf))
  out = applyVerdict(out, restaurantVerdict(out, accounts, gf))
  const car = carVerdict(out, accounts, gf)
  out = applyVerdict(out, car)
  // A running car cost the AI booked as a Privatentnahme itself: the car verdict has
  // nothing to change or say (one note per row), but it is a private guess all the same —
  // the owner's to confirm, never ticked (decisions H2; PR 4a: only a transfer to an own
  // account is private for certain)
  if (car && !car.note) out = { ...out, certainty: 'niedrig' }
  // The Steuerkonto as it stands now: the car verdict may have moved the row
  const now = costOf(out)
  // It gave a row without a known Steuerkonto one: step 1's note no longer applies (one
  // note per row; the car note keeps the row „niedrig“)
  if (missingCostNote && now) out = { ...out, reasoning: out.reasoning.replace(`${missingCostNote} `, '') }
  out = enforceRegionAccountConsistency(out, accounts.purchasetax_accounts, now?.purchasetaxaccounts, gf)
  if (facts.hintCountry != null && !supplier.atuDomestic) out = flagHintCountryMismatch(out, facts.hintCountry)
  if (ownAccount) {
    out = flagOwnAccount(out, now?.name, ownAccount)
  } else if (!settlesPrivate(car)) {
    out = flagPrivateMismatch(out, now?.name, facts)
    out = flagPrivateInsurance(out, now?.name, facts)
    out = flagOwnerNameInText(out, now?.name, facts)
  }
  out = applyVerdict(out, assetVerdict(out, accounts, gf))
  out = applyVerdict(out, processorVerdict(out, accounts, gf))
  out = dropOwnVatin(out)
  out = flagMissingVatin(out, accounts.purchasetax_accounts)
  return { ...out, vorsteuer_checked: true }
}


// ── Vendor hints ─────────────────────────────────────────────────────────────────
// The owner's „Lieferanten-Hinweise (KI)“ (Einstellungen, decision D17): a payment processor's
// prefix in the bank's counterparty and the vendor behind it, with the country where that vendor
// is established ('' = AT). Claude reads every hint (lib/expenses/classifier.ts); the first whose
// prefix the counterparty holds gives the guards its country (flagHintCountryMismatch, and the
// seat the UID and foreign-VAT verdicts respect).
export interface VendorHint {
  prefix: string    // substring to match in the counterparty (case-insensitive)
  name: string      // real vendor/company name
  country: string   // ISO 2-letter country code where the vendor is established ("" = AT)
  note?: string     // free-text context, e.g. "Künstlerbedarf, Sitz Hamburg"
}

// The hint whose prefix appears in the transaction counterparty (case-insensitive), the first
// in the owner's order
export function matchVendorHint(counterparty: string, hints: readonly VendorHint[]): VendorHint | undefined {
  const cp = counterparty.toUpperCase()
  return hints.find(h => h.prefix && cp.includes(h.prefix.toUpperCase()))
}

// ── The facts ────────────────────────────────────────────────────────────────────
// What the guards know about a row beyond the model's answer (lib/expenses/expense-guards.ts
// VorsteuerFacts; job1 § 1): whether a receipt was read, the VAT it shows (the receipt's own
// reading, or the model's foreign_vat) and its rates, the seller's UID and the one other ATU
// number in its text; the bank line — the goods amount without the bank's SPESEN, the SPESEN,
// the text, the counterparty, the statement's own IBAN —; and a matched vendor hint's country
// ('' = AT, undefined = no hint).
export function classifierFacts(p: {
  transaction: EasybankTransaction
  invoiceText?: string | null
  receipt?: ReceiptFacts
  modelForeignVat?: unknown
  hintCountry?: string
}): GuardFacts {
  const { transaction: tx, invoiceText, receipt } = p
  const state: ReceiptState = receipt?.state ?? (invoiceText ? 'read' : 'none')
  return {
    receipt: state,
    vatShown: p.modelForeignVat === true || p.modelForeignVat === 'true' || receiptShowsVat(invoiceText, receipt?.vatLines),
    vatRates: receiptVatRates(invoiceText, receipt?.vatLines),
    receiptVatin: receipt?.vatin ?? null,
    // The address the reader read (a receipt attached by hand); Analyse's PDFs have none
    receiptCountry: receipt?.country,
    textAtu: supplierAtuInText(invoiceText),
    isRestaurant: receipt?.isRestaurant,
    // The reader's car cost only from a receipt it read: an unreadable one says nothing
    carCost: state === 'read' ? receipt?.carCost : undefined,
    amount: tx.net_amount ?? tx.amount,
    fee: tx.fee,
    // What the private checks read too
    bankText: tx.raw?.col1 ?? tx.reference,
    counterparty: tx.counterparty,
    hintCountry: p.hintCountry,
    // An own transfer is booked by the fixed rule and never gets here: normally false
    ownTransfer: !!ownTransfer(tx),
    ownIban: tx.raw?.col0 ?? null,
  }
}
