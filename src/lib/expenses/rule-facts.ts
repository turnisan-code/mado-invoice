// Decision D20 (Bookmatic audit P2-8, „Buchungsregeln are trusted most and checked least“): a
// Buchungsregel's row is checked by the fact guards the classifier's answers go through — the
// Vorsteuerkonto against the supplier's region and the rate (lib/expenses/classifier-guards.ts
// enforceRegionAccountConsistency), foreign VAT on the receipt (lib/expenses/expense-guards.ts
// foreignVatVerdict), the owner's own UID (dropOwnVatin) and an IG Erwerb's missing UID
// (flagMissingVatin) — with the rule's accounts and the facts of the receipt the row keeps.
//
// Notes only: the rule's accounts, rate, country and UID are never changed — the owner changes the
// rule. So the notes are worded for a rule (what does not fit, „Regel prüfen“), never as the
// guards' corrections („eingesetzt“, „→“, „auf 20 % gesetzt“). The guard chain's other checks
// (car costs, private payments, assets, payment processors) are left out: they would ask about
// what a rule settled on purpose. A rule row with a note is „Prüfen“, never „Bereit“
// (lib/expenses/analyse.ts withRuleFactNotes).
//
// Pure and client-safe.
import type { AiSuggestion, Vendor } from './types'
import { accountTaxRegion } from './tax-accounts'
import { foreignVatVerdict, supplierRegionOf, supplierVerdict, type GuardLists } from './expense-guards'
import type { GuardFacts } from './classifier-guards'
import { normalizeCountry, regionOfCountry } from './vat-origin'
import { counterpartyVatin } from './vatin'

// A rate as the notes write it: 20, 4,9
const pct = (n: number) => String(n).replace('.', ',')
const regionLabel = (r: 'AT' | 'EU' | 'third_country') => (r === 'AT' ? 'Inland' : r === 'EU' ? 'EU' : 'Drittland')

// The rule's values as the guards read a suggestion: its accounts, rate, BA Betrag, country (its
// region from that, '' = Austria), UID; its name for the title
export function ruleSuggestionView(rule: Vendor): AiSuggestion {
  const country = normalizeCountry(rule.country)
  return {
    cost_account_id: Number(rule.cost_account_id) || 0,
    purchasetax_account_id: Number(rule.purchasetax_account_id) || 0,
    bank_account_id: Number(rule.bank_account_id) || 0,
    tax_percent: Number(rule.tax_percent) || 0,
    deductibility_amount_percent: Number(rule.deductibility_amount_percent) || 0,
    country,
    supplier_region: regionOfCountry(country),
    vatin: rule.vatin ?? '',
    title: rule.name,
    category: rule.category ?? '',
    reasoning: '',
    requires_invoice: !rule.skip_invoice_search,
    source: 'rule',
  }
}

/**
 * The notes D20 adds to a Buchungsregel's row, in this order, or none:
 * 1. foreign VAT on the receipt (a supplier not Austrian charged its own VAT) while the rule books
 *    anything but „Keine Vorsteuer“ at 0 %;
 * 2. the region/account checks: „Keine Vorsteuer“ with a rate; a refund account without the
 *    foreign VAT it reclaims; the rule's country (its region) and its Vorsteuerkonto apart; a
 *    reverse charge with foreign VAT on the receipt (unless 1. said it), or at 0 %;
 * 3. a UID that is the owner's own or has no number;
 * 4. an IG Erwerb without the supplier's UID.
 * Foreign VAT is decided as the guard chain decides it: an ATU supplier's VAT on the receipt is
 * Austrian, whatever the rule's country.
 */
export function ruleFactNotes(rule: Vendor, lists: GuardLists, facts: GuardFacts): string[] {
  const s = ruleSuggestionView(rule)
  const head = `⚠ Buchungsregel „${rule.name}“`
  const rate = Number(s.tax_percent) || 0
  const tax = s.purchasetax_account_id ? lists.purchasetax_accounts.find(a => Number(a.id) === s.purchasetax_account_id) : undefined
  const region = tax ? accountTaxRegion(tax) : null
  const supplier = supplierRegionOf(s)
  const atuDomestic = supplierVerdict(s, lists, facts).atuDomestic
  const foreignVat = facts.vatShown != null ? facts.vatShown && !atuDomestic && supplier !== 'AT' : !!facts.foreignVat
  const out: string[] = []

  // 1. Foreign VAT on the receipt
  const foreign = foreignVatVerdict(s, lists, facts)
  if (foreign?.note) {
    // The guard's words, the seat as the rule (not the AI) gives it
    const said = foreign.note.replace(/^⚠\s*/, '').replace('laut KI', 'laut Regel')
    out.push(`${head} bucht ${tax ? `„${tax.name}“` : 'kein Vorsteuerkonto'} mit ${pct(rate)} %: ${said} Regel und Beleg prüfen.`)
  }

  // 2. The Vorsteuerkonto against the region and the rate
  if (tax && region === 'none' && rate > 0 && !foreign) {
    out.push(`${head}: „${tax.name}“ mit ${pct(rate)} % USt passt nicht zusammen — ${foreignVat ? 'die ausländische USt auf dem Beleg ist hier nicht abziehbar: 0 %' : 'bei österreichischer USt „Vorsteuer Inland“, sonst 0 %'}. Regel prüfen.`)
  }
  if (tax && region === 'refund') {
    const reclaim = /drittland/i.test(tax.name) ? 'third_country' : 'EU'
    if (!foreignVat || supplier !== reclaim) {
      out.push(`${head}: „${tax.name}“ setzt ausländische USt eines Lieferanten aus ${regionLabel(reclaim)} auf dem Beleg voraus (hier: Lieferant ${regionLabel(supplier)}${foreignVat ? '' : ', keine USt ausgewiesen'}) — sonst Reverse Charge bzw. „Vorsteuer Inland“. Regel prüfen.`)
    }
  }
  if (tax && (region === 'EU' || region === 'third' || region === 'domestic')) {
    const conflict =
      (supplier === 'AT' && (region === 'EU' || region === 'third')) ||
      (supplier === 'EU' && (region === 'third' || region === 'domestic')) ||
      (supplier === 'third_country' && (region === 'EU' || region === 'domestic'))
    if (conflict) {
      out.push(`${head}: Land „${s.country || 'AT'}“ (${regionLabel(supplier)}), aber Vorsteuerkonto „${tax.name}“ — Konto und Lieferantenregion passen nicht zusammen. Regel prüfen.`)
    }
  }
  if (tax && (region === 'EU' || region === 'third')) {
    if (foreignVat) {
      if (!foreign) out.push(`${head}: Reverse Charge („${tax.name}“), aber der Beleg weist ausländische USt aus — dann kein Reverse Charge, sondern 0 % und „Keine Vorsteuer“ (ausländische USt ist hier nicht abziehbar). Regel und Beleg prüfen.`)
    } else if (!rate) {
      out.push(`${head}: Reverse Charge („${tax.name}“) mit 0 % USt — die Erwerbsteuer rechnet der Empfänger selbst: 20 % (bei ermäßigten Waren 13, 10 oder 4,9 %). Regel prüfen.`)
    }
  }

  // 3. The owner's own UID, or one without a number
  const vatin = (rule.vatin ?? '').trim()
  if (vatin && !counterpartyVatin(vatin)) {
    out.push(`${head}: UID „${vatin}“ ist deine eigene UID oder unvollständig — in der Regel die UID des Lieferanten eintragen oder das Feld leeren.`)
  }
  // 4. An IG Erwerb without the supplier's UID
  if (tax && region === 'EU' && !counterpartyVatin(vatin)) {
    out.push(`${head}: UID-Nummer fehlt — „${tax.name}“ ist ein innergemeinschaftlicher Erwerb, dafür verlangt bookamat die UID des Lieferanten. In der Regel eintragen.`)
  }
  return out
}
