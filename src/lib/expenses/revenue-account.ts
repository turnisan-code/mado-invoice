// The income account guard (Bookmatic PR „Vorsteuer“, AUDIT.md P0-5 d), ported for PR 9c from
// Bookmatic's lib/revenue-account.ts: a client's payment goes on „Einnahmen“, whatever the model
// said. Bookmatic's income prompt said „always Einnahmen“ since July, and the model still proposed
// „Einnahmen aus freien Dienstverträgen“ at „hoch“. That account is right only for income the
// payer reported under § 109a, so code never picks it: the owner does, on the row, and the
// owner's pick is booked.
//
// Not every credit is revenue. Booked on „Einnahmen“ (locked 100/100) it would also be charged
// Umsatzsteuer, so these accounts are kept and asked, never moved to „Einnahmen“: Privateinlagen
// (their own checks speak, lib/expenses/refunds.ts), the Finanzamt's refund, interest the bank
// text names, the sale of an asset and „Sonstige Einnahmen“ (Bookmatic decisions L6). Accounts
// are found by name in the year's lists: every id differs per year.
//
// Mado runs it on every answer of the income classifier (lib/expenses/income-guards.ts), each
// time the row is built. Bookmatic's draft and stale-tab checks (guardRevenueDraftRows,
// staleRevenueGuess) are not ported: Mado keeps no drafts and builds every row afresh.
//
// Pure and client-safe: no env variable, no server module.
import type { AiIncomeSuggestion } from './types'
import { normName } from './rule-accounts'
import { linkedTaxAccounts, taxAccountForRate, type TaxAccountLike } from './tax-accounts'

export const REVENUE_ACCOUNT = 'Einnahmen'

// An Ertragskonto as bookamat lists it: the Umsatzsteuerkonten it links
export type RevenueAccountLike = { id: number; name: string; purchasetaxaccounts?: readonly TaxAccountLike[] | null }

export type RevenueGuardContext = {
  revenueAccounts: readonly RevenueAccountLike[] | null | undefined // the year's Ertragskonten
  taxAccounts: readonly TaxAccountLike[] | null | undefined         // all Umsatz-/Vorsteuerkonten, with bookamat's group
  bankText?: string | null                                          // bankTextOf(tx)
}

// 'unchanged': kept as the model said (marked); 'asked': kept, but unsure with a note;
// 'corrected': moved to „Einnahmen“, unsure with a note
export type RevenueGuardOutcome = 'unchanged' | 'corrected' | 'asked'

type BankText = { raw?: Record<string, string> | null; reference?: string | null; counterparty?: string | null }

// What the guard reads of the bank row: column 1 (else the reference) and the payer
export function bankTextOf(tx: BankText | null | undefined): string {
  const col1 = tx?.raw?.col1
  const text = typeof col1 === 'string' ? col1 : (typeof tx?.reference === 'string' ? tx.reference : '')
  return `${text} ${typeof tx?.counterparty === 'string' ? tx.counterparty : ''}`.trim()
}

const PRIVATE_DEPOSIT_ACCOUNT = /^privateinlage/i
const FINANZAMT_ACCOUNT = /finanzamt/i
// „Verkauf/Entnahme von Anlagen“ (KZ 9060), „Anlagenverkauf“, „Erlöse aus Anlagenabgang“
const ASSET_SALE_ACCOUNT = /(?:verkauf|entnahme)\b.*anlage|anlage\w*(?:verkauf|abgang)/i
const INTEREST_ACCOUNT = /^zinsen\b/i
// „Sonstige Einnahmen“ (KZ 9090: insurance payouts and the like)
const OTHER_INCOME_ACCOUNT = /^sonstige\b/i
const INTEREST_WORDS = /zinsen|zinsgutschrift|habenzins|\binterest\b/i
// Whether a bank row's text names interest („Habenzinsen 3. Quartal“): no client's payment
export const namesInterest = (tx: BankText | null | undefined): boolean => INTEREST_WORDS.test(bankTextOf(tx))
// „Einnahmen aus freien Dienstverträgen“ (KZ 9050): only for income the payer reported
const SECTION_109A_ACCOUNT = /freie[nr]?\s+dienstvertr/i

// G2: the Finanzamt's refund account, but the credit is not recognisably the Finanzamt's
// (lib/expenses/refunds.ts takes those before the AI)
export const finanzamtRevenueNote = (name: string): string =>
  `⚠ „${name}“, aber die Gutschrift kommt nicht erkennbar vom Finanzamt — nur so buchen, wenn es die USt-Erstattung ist; Einkommensteuer-Erstattung: Privateinlage; Kundenzahlung: „Einnahmen“.`
// G4: interest, and the bank text names it
export const interestRevenueNote = (name: string): string =>
  `⚠ Zinsen: „${name}“ ohne Umsatzsteuer (0 %, „Keine Umsatzsteuer“) — eine Kundenzahlung gehört auf „Einnahmen“.`
// L6: the sale of an asset
export const assetSaleRevenueNote = (name: string): string =>
  `⚠ Anlagenverkauf: „${name}“ nur für den Verkauf eines Anlageguts — eine Kundenzahlung gehört auf „Einnahmen“.`
// L6: other income that is no client's payment
export const otherRevenueNote = (name: string): string =>
  `⚠ „${name}“ nur für Einnahmen, die keine Kundenzahlung sind (z. B. eine Versicherungsleistung) — eine Kundenzahlung gehört auf „Einnahmen“.`
// G6: the year's list has no single „Einnahmen“ to move it to. `chosen`: the model's
// account (its name, „#id“ for an id the list lacks), null for none
export const noRevenueAccountNote = (chosen: string | null, einnahmenCount: number): string =>
  `⚠ ${chosen ? `Ertragskonto „${chosen}“` : 'Kein Ertragskonto'} von der KI, und „${REVENUE_ACCOUNT}“ gibt es in bookamat ${einnahmenCount === 0 ? 'nicht' : 'mehrmals'} — Ertragskonto in den Details selbst wählen.`
// G7: moved to „Einnahmen“
export const revenueCorrectedNote = (name: string): string =>
  `⚠ Ertragskonto „${name}“ → „${REVENUE_ACCOUNT}“: Betriebseinnahmen gehören auf „${REVENUE_ACCOUNT}“. Ist es wirklich „${name}“${SECTION_109A_ACCOUNT.test(name) ? ' (nur mit § 109a-Mitteilung des Auftraggebers)' : ''}, in den Details dort wählen.`
// G7b: an id the year's list lacks, or none
export const REVENUE_NONE_NOTE = `⚠ Kein gültiges Ertragskonto von der KI → „${REVENUE_ACCOUNT}“ — bitte prüfen.`

/**
 * The model's Ertragskonto, checked (first match wins):
 * 0. a fixed rule's suggestion or one checked already: as it is;
 * 1. Privateinlagen: unchanged — flagOwnAccountCredit / flagPrivateDepositGuess judge it;
 * 2. „Vom Finanzamt erstattete Umsatzsteuer“: kept, asked (G2);
 * 3. „Verkauf/Entnahme von Anlagen“: kept, asked;
 * 4. „Zinsen und ähnliche Erträge“ when the bank text names interest: kept, asked (G4);
 * 5. „Sonstige Einnahmen“: kept, asked;
 * 6. „Einnahmen“: unchanged, at the model's certainty;
 * 7. no single „Einnahmen“ in the year's list: kept, asked (G6);
 * 8. anything else („Einnahmen aus freien Dienstverträgen“, „Saldenausgleich (Einnahme)“,
 *    „Ungeklärte Einnahmen“, „Dokumentation Einnahmen“, Zinsen without interest words, an
 *    unknown id, none): „Einnahmen“, asked (G7, G7b). Its Umsatzsteuerkonto stays when
 *    „Einnahmen“ allows it; else „Umsatzsteuer Inland“ above 0 %, „Keine Umsatzsteuer“ at
 *    0 % (taxAccountForRate, strict: without such an account it stays, and the validation
 *    names the ones allowed). The rate is never touched.
 * Every suggestion it returns carries revenue_checked. A note goes in front of the
 * reasoning (and is returned for the row's match_note); guarding twice adds nothing.
 */
export function guardRevenueAccount<T extends AiIncomeSuggestion>(
  s: T,
  ctx: RevenueGuardContext,
): { suggestion: T; outcome: RevenueGuardOutcome; note: string | null } {
  const checked = (x: T): T => (x.revenue_checked ? x : { ...x, revenue_checked: true })
  const unchanged = { suggestion: checked(s), outcome: 'unchanged' as const, note: null }
  if (s.source === 'rule' || s.revenue_checked) return unchanged

  const accounts = ctx.revenueAccounts ?? []
  const id = Number(s.revenue_account_id) || 0
  const chosen = id ? accounts.find(a => Number(a.id) === id) : undefined
  const name = chosen ? chosen.name.trim() : ''
  const flagged = (x: T, note: string): T =>
    ({ ...x, certainty: 'niedrig' as const, reasoning: `${note} ${x.reasoning || ''}`.trim(), revenue_checked: true })
  const ask = (note: string) => ({ suggestion: flagged(s, note), outcome: 'asked' as const, note })

  if (chosen) {
    if (PRIVATE_DEPOSIT_ACCOUNT.test(name)) return unchanged
    if (FINANZAMT_ACCOUNT.test(name)) return ask(finanzamtRevenueNote(name))
    if (ASSET_SALE_ACCOUNT.test(name)) return ask(assetSaleRevenueNote(name))
    if (INTEREST_ACCOUNT.test(name) && INTEREST_WORDS.test(ctx.bankText || '')) return ask(interestRevenueNote(name))
    if (OTHER_INCOME_ACCOUNT.test(name)) return ask(otherRevenueNote(name))
  }
  const einnahmen = accounts.filter(a => normName(a.name) === normName(REVENUE_ACCOUNT))
  if (einnahmen.length === 1 && chosen && Number(chosen.id) === Number(einnahmen[0].id)) return unchanged
  if (einnahmen.length !== 1) return ask(noRevenueAccountNote(chosen ? name : id ? `#${id}` : null, einnahmen.length))

  // Moved to „Einnahmen“: its Umsatzsteuerkonto, as the page re-picks it for a new
  // Ertragskonto, but strict (Bookmatic decisions M4)
  const target = einnahmen[0]
  const taxes = ctx.taxAccounts ?? []
  const allowed = linkedTaxAccounts(taxes, target.purchasetaxaccounts, 'sales')
  const vatId = Number(s.vat_account_id) || 0
  let vatAccountId: number = s.vat_account_id
  let vatSentence = ''
  if (allowed.length && !allowed.some(a => Number(a.id) === vatId)) {
    const pick = taxAccountForRate(allowed, Number(s.vat_percent) || 0, 'sales')
    if (pick) {
      const old = taxes.find(a => Number(a.id) === vatId)?.name ?? (vatId ? `#${vatId}` : null)
      vatSentence = old ? ` Umsatzsteuerkonto „${old}“ → „${pick.name}“.` : ` Umsatzsteuerkonto „${pick.name}“.`
      vatAccountId = pick.id
    }
  }
  const note = `${chosen ? revenueCorrectedNote(name) : REVENUE_NONE_NOTE}${vatSentence}`
  return {
    suggestion: flagged({ ...s, revenue_account_id: target.id, vat_account_id: vatAccountId }, note),
    outcome: 'corrected',
    note,
  }
}
