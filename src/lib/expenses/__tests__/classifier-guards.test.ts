import './owner'
// The classifier's guard chain (lib/expenses/classifier-guards.ts applyGuards) and the checks it
// calls, ported from Bookmatic main's lib/__tests__/classifier-guards.test.ts (PR 9c) with made-up
// data: the owner is the test owner (Konrad Testmann, ./owner.ts), a supplier's ATU is never the
// owner's UID, the insurer and the invoices are Muster ones. Left out: the Belege form's half of
// GAP-1 (Job 2). Added: the facts the chain reads (classifierFacts, from Bookmatic's
// classifier-wiring test), the vendor hint, the order of the 14 steps proven by what they do (in
// place of Bookmatic's source pin), the notes analyse.ts shares, and the module's imports.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyGuards,
  classifierFacts,
  dropOwnVatin,
  enforceRegionAccountConsistency,
  flagHintCountryMismatch,
  flagBewirtungDeductibility,
  flagMissingVatin,
  flagOwnerNameInText,
  flagPrivateInsurance,
  flagPrivateMismatch,
  matchVendorHint,
  OWNER_NAME_NOTE,
  PRIVATE_GUESS_NOTE,
  PRIVATE_INSURANCE_NOTE,
  OWN_BUSINESS_DEBIT_NOTE,
  ownAccountNote,
  ownAccountRow,
  type GuardFacts,
  type VendorHint,
} from '../classifier-guards'
import type { ReceiptFacts } from '../receipt-facts'
import { accountTaxRegion } from '../tax-accounts'
import { BUSINESS_MEAL_VAT_NOTE, RESTAURANT_NO_RECEIPT_NOTE, besprechungMoveNote, businessMealNote } from '../expense-guards'
import { buildExpenseBookingPayload, payloadContext } from '../booking-payload'
import { lineReceiptOf } from '../ai-answer'
import { OWN_BUSINESS_IBANS } from '../own-transfer'
import { OWN_VATIN } from '../vatin'
import { OWN_BUSINESS_DEBIT_NOTE as ANALYSE_BUSINESS_NOTE, ownAccountNote as analyseOwnAccountNote } from '../analyse'
import type { AiSuggestion, BookamatAccount, EasybankTransaction, MatchedTransaction, Vendor } from '../types'

// A receipt the reader read, as a receipt attached by hand gives it (Bookmatic's
// receiptFactsFromUpload: Job 2's in Mado)
const readReceipt = (r: Omit<ReceiptFacts, 'state'>): ReceiptFacts => ({ isRestaurant: false, carCost: null, ...r, state: 'read' })

// bookamat's Umsatzsteuer/Vorsteuer accounts as the 2026 books list them: group "1" is
// the sales side, "2" the purchase side.
const UST_INLAND = { id: 6588, name: 'Umsatzsteuer Inland', group: '1' }
const VST_INLAND = { id: 6589, name: 'Vorsteuer Inland', group: '2' }
const IG_LIEFERUNGEN = { id: 6591, name: 'IG Lieferungen', group: '1' }
const IG_LEISTUNGEN = { id: 6592, name: 'IG Leistungen', group: '1' }
const IG_ERWERB_LIEF = { id: 6593, name: 'IG Erwerb von Lieferungen', group: '2' }
const IG_ERWERB_LEIST = { id: 6594, name: 'IG Erwerb von Leistungen', group: '2' }
const DL_LEISTUNGEN = { id: 6596, name: 'Drittland Leistungen', group: '1' }
const DL_ERWERB = { id: 6597, name: 'Drittland Erwerb von Leistungen', group: '2' }
const KEINE_UST = { id: 6600, name: 'Keine Umsatzsteuer', group: '1' }
const KEINE_VST = { id: 6601, name: 'Keine Vorsteuer', group: '2' }
const RUECK_EU = { id: 6603, name: 'Vorsteuer Rückforderung EU', group: '2' }
const RUECK_DL = { id: 6604, name: 'Vorsteuer Rückforderung Drittland', group: '2' }
const PARA19 = { id: 6605, name: 'Umsätze §19', group: '1' }

const ptAccounts = [
  UST_INLAND, VST_INLAND, IG_LIEFERUNGEN, IG_LEISTUNGEN, IG_ERWERB_LIEF, IG_ERWERB_LEIST,
  DL_LEISTUNGEN, DL_ERWERB, KEINE_UST, KEINE_VST, RUECK_EU, RUECK_DL, PARA19,
]

// A cost account's links as bookamat lists them ({id, name}, no group). Every expense
// account links „Keine Vorsteuer“. Lizenzgebühren (a service) links the services
// acquisitions; Materialaufwand (goods) only the goods one and no Drittland-Erwerb
// (goods from a third country are an import, not reverse charge).
const link = (...as: { id: number; name: string }[]) => as.map(({ id, name }) => ({ id, name }))
const lizenzLinked = link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST)
const materialLinked = link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST)
const fahrtLinked = link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST, RUECK_EU, RUECK_DL)
const mitgliedLinked = link(VST_INLAND, KEINE_VST)

const costAccounts = [
  { id: 701, name: 'Lizenzgebühren', purchasetaxaccounts: lizenzLinked },
  { id: 702, name: 'Materialaufwand', purchasetaxaccounts: materialLinked },
  { id: 703, name: 'Reisekosten (Fahrtkosten)', purchasetaxaccounts: fahrtLinked },
  { id: 704, name: 'Mitgliedsbeiträge', purchasetaxaccounts: mitgliedLinked },
]
const accounts = { cost_accounts: costAccounts, purchasetax_accounts: ptAccounts }

const base = {
  cost_account_id: 701, purchasetax_account_id: 0, bank_account_id: 1,
  tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1.0,
  country: '', supplier_region: 'AT', vatin: 'ATU11111116',
  title: 'X', category: 'Hardware', reasoning: 'Original reasoning.',
  requires_invoice: true, certainty: 'hoch',
} as unknown as AiSuggestion

const s = (over: Partial<AiSuggestion>) => ({ ...base, ...over }) as AiSuggestion
const flagged = (r: AiSuggestion) => r.certainty === 'niedrig' && r.reasoning.startsWith('⚠')
const us = (over: Partial<AiSuggestion>) => s({ supplier_region: 'third_country', country: 'US', vatin: '', ...over })
const gb = (over: Partial<AiSuggestion>) => s({ supplier_region: 'third_country', country: 'GB', vatin: 'GB123456789', ...over })
const de = (over: Partial<AiSuggestion>) => s({ supplier_region: 'EU', country: 'DE', vatin: 'DE123456789', ...over })

describe('accountTaxRegion', () => {
  test('reads the tax situation off the account name', () => {
    assert.equal(accountTaxRegion('IG Erwerb von Leistungen'), 'EU')
    assert.equal(accountTaxRegion('Drittland Erwerb von Leistungen'), 'third')
    assert.equal(accountTaxRegion('Vorsteuer 20%'), 'domestic')
    assert.equal(accountTaxRegion('Keine Vorsteuer'), 'none')
    assert.equal(accountTaxRegion('Sonstiges'), 'other')
  })
  test('the sales side comes first: „Drittland Leistungen“ is outbound, not reverse charge', () => {
    assert.equal(accountTaxRegion(DL_LEISTUNGEN), 'outbound')
    assert.equal(accountTaxRegion('Drittland Leistungen'), 'outbound')
    assert.equal(accountTaxRegion(UST_INLAND), 'outbound')
    assert.equal(accountTaxRegion(IG_LIEFERUNGEN), 'outbound')
    assert.equal(accountTaxRegion(KEINE_UST), 'outbound')
    assert.equal(accountTaxRegion(PARA19), 'outbound')
  })
  test('bookamat’s group decides over the name', () => {
    assert.equal(accountTaxRegion({ id: 1, name: 'Drittland Erwerb von Leistungen', group: '1' }), 'outbound')
    assert.equal(accountTaxRegion({ id: 1, name: 'Drittland Leistungen', group: 2 }), 'third')
  })
  test('a foreign-VAT refund account is not reverse charge', () => {
    assert.equal(accountTaxRegion(RUECK_DL), 'refund')
    assert.equal(accountTaxRegion(RUECK_EU), 'refund')
  })
})

describe('enforceRegionAccountConsistency — supplier region vs account', () => {
  test('AT supplier booked to IG Erwerb is flagged (the NUKI case)', () => {
    assert.ok(flagged(enforceRegionAccountConsistency(
      s({ supplier_region: 'AT', country: '', purchasetax_account_id: IG_ERWERB_LEIST.id }), ptAccounts)))
  })
  test('EU supplier booked to domestic Vorsteuer is flagged', () => {
    assert.ok(flagged(enforceRegionAccountConsistency(de({ purchasetax_account_id: VST_INLAND.id }), ptAccounts)))
  })
  test('third-country supplier booked to IG Erwerb is flagged', () => {
    assert.ok(flagged(enforceRegionAccountConsistency(us({ purchasetax_account_id: IG_ERWERB_LEIST.id }), ptAccounts)))
  })
  test('correct pairings pass clean', () => {
    assert.ok(!flagged(enforceRegionAccountConsistency(s({ purchasetax_account_id: VST_INLAND.id }), ptAccounts)))
    assert.ok(!flagged(enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_ERWERB_LEIST.id }), ptAccounts)))
    assert.ok(!flagged(enforceRegionAccountConsistency(us({ purchasetax_account_id: DL_ERWERB.id }), ptAccounts)))
    assert.ok(!flagged(enforceRegionAccountConsistency(
      us({ purchasetax_account_id: DL_ERWERB.id }), ptAccounts, lizenzLinked)))
  })
  test('Keine Vorsteuer at 0 % is not a contradiction, also for a foreign supplier', () => {
    assert.ok(!flagged(enforceRegionAccountConsistency(s({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), ptAccounts)))
    assert.ok(!flagged(enforceRegionAccountConsistency(
      gb({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), ptAccounts, fahrtLinked, { foreignVat: true })))
  })
  test('Keine Vorsteuer with a rate is flagged; with foreign VAT the rate goes to 0 %', () => {
    assert.ok(flagged(enforceRegionAccountConsistency(s({ purchasetax_account_id: KEINE_VST.id, tax_percent: 20 }), ptAccounts)))
    const out = enforceRegionAccountConsistency(
      gb({ purchasetax_account_id: KEINE_VST.id, tax_percent: 20 }), ptAccounts, fahrtLinked, { foreignVat: true })
    assert.equal(out.tax_percent, 0)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.ok(flagged(out))
  })
})

describe('enforceRegionAccountConsistency — reverse charge needs a rate', () => {
  test('IG-Erwerb at 0% is corrected to 20% and flagged', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_ERWERB_LEIST.id, tax_percent: 0 }), ptAccounts)
    assert.equal(out.tax_percent, 20)
    assert.ok(flagged(out))
  })
  test('Drittland-Erwerb at 0% is corrected to 20% and flagged', () => {
    const out = enforceRegionAccountConsistency(us({ purchasetax_account_id: DL_ERWERB.id, tax_percent: 0 }), ptAccounts)
    assert.equal(out.tax_percent, 20)
    assert.ok(flagged(out))
  })
  test('already 20% is left alone', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_ERWERB_LEIST.id, tax_percent: 20 }), ptAccounts)
    assert.equal(out.tax_percent, 20)
    assert.ok(!flagged(out))
  })
  test('the note names the reduced rates: Bücher 10 %, Grundnahrungsmittel 4,9 % (H1, TAX-06)', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_ERWERB_LIEF.id, tax_percent: 0 }), ptAccounts)
    assert.equal(out.reasoning, '⚠ Reverse Charge / IG-Erwerb („IG Erwerb von Lieferungen") mit 0% USt — automatisch auf 20% gesetzt (bookamat berechnet die IG-Erwerbsteuer selbst). Bei ermäßigten Waren bitte anpassen (z. B. Bücher 10 %, Grundnahrungsmittel 4,9 %). Original reasoning.')
    assert.doesNotMatch(out.reasoning, /Lebensmittel: 10%/)
  })
  // Foreign VAT on the receipt means no reverse charge at all: forcing 20 % would book
  // the very reverse charge the receipt rules out
  test('with foreign VAT on the receipt, 0 % is flagged, not forced to 20 %', () => {
    const out = enforceRegionAccountConsistency(
      gb({ purchasetax_account_id: DL_ERWERB.id, tax_percent: 0 }), ptAccounts, fahrtLinked, { foreignVat: true })
    assert.equal(out.tax_percent, 0)
    assert.ok(flagged(out))
    assert.match(out.reasoning, /ausländische USt/)
  })
  test('reverse charge at 20 % on a foreign-VAT receipt is flagged', () => {
    const out = enforceRegionAccountConsistency(
      de({ purchasetax_account_id: IG_ERWERB_LEIST.id, tax_percent: 20 }), ptAccounts, lizenzLinked, { foreignVat: true })
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LEIST.id)
    assert.ok(flagged(out))
  })
})

describe('enforceRegionAccountConsistency — outbound IG on an expense', () => {
  // "IG Lieferungen" (no "Erwerb") is the supplier/output side — your own 0%-exempt EU
  // sales. Using it on a purchase made bookamat reject the 20% rate. The remap must
  // honour the cost account's linkage: Lizenzgebühren is a SERVICE.
  test('Lizenzgebühren remaps to the services acquisition account', () => {
    const out = enforceRegionAccountConsistency(
      de({ purchasetax_account_id: IG_LIEFERUNGEN.id, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LEIST.id)
    assert.equal(out.tax_percent, 20)
    assert.ok(flagged(out))
  })
  test('Materialaufwand remaps to the goods acquisition account', () => {
    const out = enforceRegionAccountConsistency(
      de({ purchasetax_account_id: IG_LEISTUNGEN.id, tax_percent: 20 }), ptAccounts, materialLinked)
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LIEF.id)
    assert.ok(flagged(out))
  })
  test('without links, the noun picks the acquisition account', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_LEISTUNGEN.id, tax_percent: 0 }), ptAccounts)
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LEIST.id)
    assert.equal(out.tax_percent, 20) // then Check 2 sets the reverse-charge rate
    assert.ok(flagged(out))
  })
  test('a correct acquisition account is left untouched', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_ERWERB_LIEF.id, tax_percent: 20 }), ptAccounts)
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LIEF.id)
    assert.ok(!flagged(out))
  })
})

describe('enforceRegionAccountConsistency — Drittland and other sales-side accounts (audit P1-3)', () => {
  test('Anthropic: „Drittland Leistungen“ without foreign VAT → „Drittland Erwerb von Leistungen“', () => {
    const out = enforceRegionAccountConsistency(
      us({ purchasetax_account_id: DL_LEISTUNGEN.id, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, DL_ERWERB.id)
    assert.equal(out.tax_percent, 20)
    assert.ok(flagged(out))
    assert.match(out.reasoning, /^⚠ Vorsteuerkonto „Drittland Leistungen“ → „Drittland Erwerb von Leistungen“: ein Ausgangskonto/)
  })
  test('… at 0 % it also gets the reverse-charge rate', () => {
    const out = enforceRegionAccountConsistency(
      us({ purchasetax_account_id: DL_LEISTUNGEN.id, tax_percent: 0 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, DL_ERWERB.id)
    assert.equal(out.tax_percent, 20)
  })
  test('Hertz UK: „Drittland Leistungen“ with UK VAT on the receipt → 0 % and „Keine Vorsteuer“', () => {
    const out = enforceRegionAccountConsistency(
      gb({ purchasetax_account_id: DL_LEISTUNGEN.id, tax_percent: 20 }), ptAccounts, fahrtLinked, { foreignVat: true })
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.equal(out.tax_percent, 0)
    assert.ok(flagged(out))
    assert.match(out.reasoning, /„Keine Vorsteuer“, 0 %/)
    assert.match(out.reasoning, /ausländische USt/)
  })
  test('a Steuerkonto that links no Drittland-Erwerb → 0 % and „Keine Vorsteuer“', () => {
    const out = enforceRegionAccountConsistency(
      us({ purchasetax_account_id: DL_LEISTUNGEN.id, tax_percent: 20 }), ptAccounts, materialLinked)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.equal(out.tax_percent, 0)
    assert.ok(flagged(out))
  })
  test('„Umsatzsteuer Inland“ on a domestic 20 % expense → „Vorsteuer Inland“', () => {
    const out = enforceRegionAccountConsistency(s({ purchasetax_account_id: UST_INLAND.id, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, VST_INLAND.id)
    assert.equal(out.tax_percent, 20)
    assert.ok(flagged(out))
  })
  test('a sales-side account at 0 % → „Keine Vorsteuer“', () => {
    for (const acct of [KEINE_UST, PARA19, UST_INLAND]) {
      const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: acct.id, tax_percent: 0 }), ptAccounts, lizenzLinked)
      assert.equal(out.purchasetax_account_id, KEINE_VST.id, acct.name)
      assert.ok(flagged(out), acct.name)
    }
  })
  test('a sales-side account with no fitting target is removed, never kept', () => {
    // A German supplier at 20 % on „Umsatzsteuer Inland“: reverse charge or foreign VAT —
    // not ours to guess
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: UST_INLAND.id, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, 0)
    assert.ok(flagged(out))
    assert.match(out.reasoning, /bitte wählen/)
  })
})

describe('enforceRegionAccountConsistency — a Vorsteuerkonto the Steuerkonto does not link', () => {
  test('an unlinked IG-Erwerb is replaced by the linked one', () => {
    const out = enforceRegionAccountConsistency(
      de({ purchasetax_account_id: IG_ERWERB_LIEF.id, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LEIST.id)
    assert.ok(flagged(out))
    assert.match(out.reasoning, /nicht verknüpft/)
  })
  test('an unlinked Drittland-Erwerb on a goods account → 0 % and „Keine Vorsteuer“', () => {
    const out = enforceRegionAccountConsistency(
      us({ purchasetax_account_id: DL_ERWERB.id, tax_percent: 20 }), ptAccounts, materialLinked)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.equal(out.tax_percent, 0)
    assert.ok(flagged(out))
  })
  test('an unlinked refund account → 0 % and „Keine Vorsteuer“', () => {
    const out = enforceRegionAccountConsistency(
      gb({ purchasetax_account_id: RUECK_DL.id, tax_percent: 20 }), ptAccounts, mitgliedLinked)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.equal(out.tax_percent, 0)
    assert.ok(flagged(out))
  })
  test('a linked refund account is left alone', () => {
    const out = enforceRegionAccountConsistency(
      gb({ purchasetax_account_id: RUECK_DL.id, tax_percent: 20 }), ptAccounts, fahrtLinked, { foreignVat: true })
    assert.equal(out.purchasetax_account_id, RUECK_DL.id)
    assert.ok(!flagged(out))
  })
  test('without known links nothing counts as unlinked', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: IG_ERWERB_LIEF.id, tax_percent: 20 }), ptAccounts, [])
    assert.equal(out.purchasetax_account_id, IG_ERWERB_LIEF.id)
    assert.ok(!flagged(out))
  })
})

describe('enforceRegionAccountConsistency — 0 % never leaves the Vorsteuerkonto empty', () => {
  // bookamat refuses a booking without a Vorsteuerkonto (VDT-Jahresbeitrag, July)
  test('a domestic 0 % row gets „Keine Vorsteuer“ without a flag (SVS, Kleinunternehmer)', () => {
    const out = enforceRegionAccountConsistency(s({ purchasetax_account_id: 0, tax_percent: 0 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.ok(!flagged(out))
  })
  test('VDT: a foreign 0 % row gets „Keine Vorsteuer“ and is flagged', () => {
    const out = enforceRegionAccountConsistency(de({ purchasetax_account_id: 0, tax_percent: 0 }), ptAccounts, mitgliedLinked)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.ok(flagged(out))
  })
  test('no input at 0 % ends on id 0', () => {
    const inputs = [0, 999999, ...ptAccounts.map(a => a.id)]
    const rows = [s, de, us, gb]
    for (const id of inputs) for (const row of rows) for (const links of [lizenzLinked, fahrtLinked, mitgliedLinked, []]) {
      for (const foreignVat of [false, true]) {
        const out = enforceRegionAccountConsistency(row({ purchasetax_account_id: id, tax_percent: 0 }), ptAccounts, links, { foreignVat })
        if (out.tax_percent === 0) assert.notEqual(out.purchasetax_account_id, 0, `id ${id}, ${row({}).country || 'AT'}, foreignVat ${foreignVat}`)
      }
    }
  })
  test('an unknown id is replaced and flagged', () => {
    const out = enforceRegionAccountConsistency(s({ purchasetax_account_id: 999999, tax_percent: 0 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.ok(flagged(out))
  })
  test('no account at a domestic 20 % → „Vorsteuer Inland“, flagged', () => {
    const out = enforceRegionAccountConsistency(s({ purchasetax_account_id: 0, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, VST_INLAND.id)
    assert.ok(flagged(out))
  })
  test('no account at a foreign 20 % is flagged, not guessed', () => {
    const out = enforceRegionAccountConsistency(us({ purchasetax_account_id: 0, tax_percent: 20 }), ptAccounts, lizenzLinked)
    assert.equal(out.purchasetax_account_id, 0)
    assert.ok(flagged(out))
  })
})

describe('every correction lowers certainty', () => {
  const corrections: [string, AiSuggestion, { id: number; name: string }[], boolean][] = [
    ['Drittland Leistungen, no foreign VAT', us({ purchasetax_account_id: DL_LEISTUNGEN.id }), lizenzLinked, false],
    ['Drittland Leistungen, foreign VAT', gb({ purchasetax_account_id: DL_LEISTUNGEN.id }), fahrtLinked, true],
    ['IG Leistungen', de({ purchasetax_account_id: IG_LEISTUNGEN.id }), lizenzLinked, false],
    ['IG Leistungen, foreign VAT', de({ purchasetax_account_id: IG_LEISTUNGEN.id }), lizenzLinked, true],
    ['Umsatzsteuer Inland, domestic', s({ purchasetax_account_id: UST_INLAND.id }), lizenzLinked, false],
    ['Keine Umsatzsteuer at 0 %', s({ purchasetax_account_id: KEINE_UST.id, tax_percent: 0 }), lizenzLinked, false],
    ['unlinked IG Erwerb', de({ purchasetax_account_id: IG_ERWERB_LIEF.id }), lizenzLinked, false],
    ['unlinked Drittland Erwerb', us({ purchasetax_account_id: DL_ERWERB.id }), materialLinked, false],
    ['unknown id', s({ purchasetax_account_id: 424242, tax_percent: 0 }), lizenzLinked, false],
    ['no account, foreign 0 %', de({ purchasetax_account_id: 0, tax_percent: 0 }), mitgliedLinked, false],
    ['no account, domestic 20 %', s({ purchasetax_account_id: 0 }), lizenzLinked, false],
  ]
  for (const [name, row, links, foreignVat] of corrections) {
    test(name, () => {
      const out = enforceRegionAccountConsistency(row, ptAccounts, links, { foreignVat })
      assert.ok(out.purchasetax_account_id !== row.purchasetax_account_id || out.tax_percent !== row.tax_percent,
        'expected a correction')
      assert.equal(out.certainty, 'niedrig')
      assert.ok(out.reasoning.startsWith('⚠'))
      assert.ok(out.reasoning.endsWith('Original reasoning.'), 'the model’s reasoning is kept after the note')
    })
  }
})

describe('applyGuards — the whole chain', () => {
  test('Anthropic as proposed in July → Drittland-Erwerb, niedrig', () => {
    const out = applyGuards(us({ cost_account_id: 701, purchasetax_account_id: DL_LEISTUNGEN.id }), accounts)
    assert.equal(out.purchasetax_account_id, DL_ERWERB.id)
    assert.equal(out.tax_percent, 20)
    assert.equal(out.certainty, 'niedrig')
  })
  test('Hertz UK as proposed in July, with UK VAT on the receipt → Keine Vorsteuer 0 %, niedrig', () => {
    const out = applyGuards(gb({ cost_account_id: 703, purchasetax_account_id: DL_LEISTUNGEN.id, category: 'Reise' }), accounts, { foreignVat: true })
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.equal(out.tax_percent, 0)
    assert.equal(out.certainty, 'niedrig')
  })
  test('VDT as proposed in July (no Vorsteuerkonto, 0 %, DE) → Keine Vorsteuer, niedrig', () => {
    const out = applyGuards(de({ cost_account_id: 704, purchasetax_account_id: 0, tax_percent: 0, vatin: '' }), accounts)
    assert.equal(out.purchasetax_account_id, KEINE_VST.id)
    assert.equal(out.certainty, 'niedrig')
  })
  test('a clean domestic row stays hoch', () => {
    const out = applyGuards(s({ cost_account_id: 701, purchasetax_account_id: VST_INLAND.id }), accounts)
    assert.equal(out.certainty, 'hoch')
    assert.equal(out.reasoning, 'Original reasoning.')
  })
  test('an unknown Steuerkonto is flagged instead of skipping the link checks', () => {
    const out = applyGuards(s({ cost_account_id: 999, purchasetax_account_id: VST_INLAND.id }), accounts)
    assert.ok(flagged(out))
    assert.match(out.reasoning, /Steuerkonto/)
  })
  test('the vendor hint is checked only when one matched', () => {
    assert.ok(!flagged(applyGuards(de({ purchasetax_account_id: IG_ERWERB_LEIST.id }), accounts)))
    assert.ok(flagged(applyGuards(de({ purchasetax_account_id: IG_ERWERB_LEIST.id }), accounts, { hintCountry: '' })))
  })
})

describe('flagHintCountryMismatch', () => {
  test('flags when the AI’s country disagrees with the stored vendor seat', () => {
    assert.ok(flagged(flagHintCountryMismatch(s({ supplier_region: 'EU', country: 'DE' }), 'AT')))
    assert.ok(flagged(flagHintCountryMismatch(s({ supplier_region: 'third_country', country: 'US' }), 'AT')))
  })
  test('agrees → no flag', () => {
    assert.ok(!flagged(flagHintCountryMismatch(s({ supplier_region: 'AT', country: '' }), 'AT')))
    assert.ok(!flagged(flagHintCountryMismatch(s({ supplier_region: 'EU', country: 'DE' }), 'DE')))
  })
  test('hint codes are read as bookamat reads them: UK is a third country, EL is Greece (EU)', () => {
    assert.ok(!flagged(flagHintCountryMismatch(s({ supplier_region: 'third_country', country: 'GB' }), 'UK')))
    assert.ok(!flagged(flagHintCountryMismatch(s({ supplier_region: 'EU', country: 'GR' }), 'EL')))
  })
})

describe('flagBewirtungDeductibility', () => {
  // Austrian rule: a business meal is 50% deductible. bookamat accepts 100 without
  // complaint, so nothing but this guard stops it booking silently wrong.
  test('Bewirtung at 100% is flagged for review', () => {
    assert.ok(flagged(flagBewirtungDeductibility(
      s({ category: 'Bewirtung', deductibility_amount_percent: 100 }), 'Werbekosten')))
  })
  test('flags on the cost-account name even if the category is wrong', () => {
    assert.ok(flagged(flagBewirtungDeductibility(
      s({ category: 'Sonstiges', deductibility_amount_percent: 100 }), 'Besprechungskosten')))
  })
  test('50% passes, and ordinary expenses at 100% are untouched', () => {
    assert.ok(!flagged(flagBewirtungDeductibility(
      s({ category: 'Bewirtung', deductibility_amount_percent: 50 }), 'Besprechungskosten')))
    assert.ok(!flagged(flagBewirtungDeductibility(
      s({ category: 'Software', deductibility_amount_percent: 100 }), 'Lizenzgebühren')))
  })
})

describe('flagMissingVatin', () => {
  // bookamat rejects an IG-Erwerb booking outright with "Vatin is required because of
  // the selected purchasetax account" — it needs the UID for the Zusammenfassende
  // Meldung. Catch it during review, not as a 400 after the run.
  test('IG-Erwerb without a UID is flagged', () => {
    assert.ok(flagged(flagMissingVatin(s({ purchasetax_account_id: IG_ERWERB_LEIST.id, vatin: '' }), ptAccounts)))
  })
  test('IG-Erwerb with a UID passes', () => {
    assert.ok(!flagged(flagMissingVatin(s({ purchasetax_account_id: IG_ERWERB_LEIST.id, vatin: 'DE123456789' }), ptAccounts)))
  })
  test('third-country is NOT flagged — a US supplier has no EU UID', () => {
    assert.ok(!flagged(flagMissingVatin(s({ purchasetax_account_id: DL_ERWERB.id, vatin: '' }), ptAccounts)))
  })
  test('domestic, no-VAT and outbound accounts are untouched', () => {
    assert.ok(!flagged(flagMissingVatin(s({ purchasetax_account_id: VST_INLAND.id, vatin: '' }), ptAccounts)))
    assert.ok(!flagged(flagMissingVatin(s({ purchasetax_account_id: KEINE_VST.id, vatin: '' }), ptAccounts)))
    assert.ok(!flagged(flagMissingVatin(s({ purchasetax_account_id: IG_LIEFERUNGEN.id, vatin: '' }), ptAccounts)))
    assert.ok(!flagged(flagMissingVatin(s({ purchasetax_account_id: 0, vatin: '' }), ptAccounts)))
  })
})

describe('dropOwnVatin', () => {
  test('dropping the owner’s own UID lowers certainty', () => {
    const out = dropOwnVatin(s({ vatin: OWN_VATIN }))
    assert.equal(out.vatin, '')
    assert.ok(flagged(out))
  })
  test('a supplier’s UID leaves certainty alone', () => {
    assert.equal(dropOwnVatin(s({ vatin: 'DE123456789' })).certainty, 'hoch')
  })
})

describe('review fixes — region and reclaim accounts', () => {
  test('UK named, EU assumed: an IG Erwerb for a GB supplier is flagged', () => {
    const r = applyGuards(s({ country: 'UK', supplier_region: 'EU', vatin: 'GB987654321', purchasetax_account_id: 6594, tax_percent: 20 }), accounts)
    assert.ok(flagged(r))
    assert.match(r.reasoning, /Land „GB“ \(Drittland\) passt nicht zur Region „EU“/)
  })
  test('a country that fits its region is not flagged', () => {
    const r = applyGuards(de({ purchasetax_account_id: 6594, tax_percent: 20 }), accounts)
    assert.equal(r.certainty, 'hoch')
  })
  test('TAX-08: a Northern Ireland UID (XI…) is EU for goods — its IG Erwerb with country GB or XI is no mismatch; a GB UID still is', () => {
    const ni = (vatin: string, country = 'GB') =>
      applyGuards(s({ cost_account_id: 702, purchasetax_account_id: IG_ERWERB_LIEF.id, tax_percent: 20, country, supplier_region: 'EU', vatin }), accounts, {})
    for (const r of [ni('XI123456789'), ni('XI 123 4567 89'), ni('XI123456789', 'XI')]) {
      assert.doesNotMatch(r.reasoning, /passt nicht zur Region/)
      assert.equal(r.certainty, 'hoch')
    }
    assert.match(ni('GB123456789').reasoning, /^⚠ Land „GB“ \(Drittland\) passt nicht zur Region „EU“ — Vorsteuerkonto „IG Erwerb von Lieferungen“ bitte prüfen\./)
  })
  test('„Vorsteuer Rückforderung“ needs foreign VAT of a supplier of its region', () => {
    const reise = (over: Partial<AiSuggestion>) => s({ cost_account_id: 703, tax_percent: 20, ...over })
    // a DE reverse-charge service without VAT booked as a reclaim: flagged
    assert.ok(flagged(applyGuards(reise({ supplier_region: 'EU', country: 'DE', vatin: 'DE123456789', purchasetax_account_id: 6603 }), accounts)))
    // an Austrian supplier on the Drittland reclaim: flagged
    assert.ok(flagged(applyGuards(reise({ purchasetax_account_id: 6604 }), accounts)))
    // UK VAT on a UK rental, reclaimed from the UK: left alone
    const ok = applyGuards(reise({ supplier_region: 'third_country', country: 'GB', vatin: 'GB123456789', purchasetax_account_id: 6604 }), accounts, { foreignVat: true })
    assert.equal(ok.certainty, 'hoch')
  })
})

// The bank texts the private checks read: synthetic, in the bank's real layouts (public
// example IBANs only)
const POLICY = 'Nulltarifversicherung Optik, Praemie 07/2026 bis 06/20|27, Vers.-Nr.9100000000, Testmann Konrad|OG/900001022|BKAUATWWXXX DE89370400440532013000|Muster Versicherung AG Krankenversich'
const TRANSFER = 'Abbuchung Echtzeitüberweisung FE/900001024|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann|Private Auszahlung'
const SUPPLIER = 'Abbuchung Echtzeitüberweisung FE/900001018|BKAUATWWXXX CH9300762011623852957 Max Mustermann|INV-123456-78'
const notes = (r: AiSuggestion) => (r.reasoning.match(/⚠/g) || []).length
const privat = (over: Partial<AiSuggestion> = {}) => s({ title: 'Privatentnahme', category: 'Privatentnahme', ...over })

describe('flagPrivateMismatch — a private guess is the owner’s to confirm (P1-12)', () => {
  test('July: a health insurer’s debit titled „Privatentnahme“ on „Betriebliche Versicherungen“ — one note that says which account to pick', () => {
    const r = flagPrivateMismatch(privat(), 'Betriebliche Versicherungen')
    assert.ok(flagged(r))
    assert.match(r.reasoning, /^⚠ Als Privatentnahme erkannt, aber Steuerkonto „Betriebliche Versicherungen“ — privat: Steuerkonto „Privatentnahmen \(allgemein\)“, „Keine Vorsteuer“, 0 % wählen; betrieblich: Titel ändern/)
    assert.equal(notes(r), 1)
    assert.ok(r.reasoning.endsWith('Original reasoning.'))
  })
  test('a Privatentnahme on a business account with Vorsteuer: the same instruction', () => {
    const r = flagPrivateMismatch(privat({ purchasetax_account_id: VST_INLAND.id }), 'Bürobedarf')
    assert.match(r.reasoning, /Steuerkonto „Bürobedarf“ — privat: Steuerkonto „Privatentnahmen \(allgemein\)“/)
    assert.equal(notes(r), 1)
  })
  test('agreeing on private without an own transfer: the private-guess note; a private account under a business title says what to change', () => {
    const r = flagPrivateMismatch(privat(), 'Privatentnahmen (allgemein)')
    assert.ok(flagged(r))
    assert.ok(r.reasoning.startsWith(PRIVATE_GUESS_NOTE))
    assert.equal(notes(r), 1)
    const b = flagPrivateMismatch(s({ title: 'Amazon Bestellung', category: 'Bürobedarf' }), 'Privatentnahmen (allgemein)')
    assert.match(b.reasoning, /^⚠ Steuerkonto „Privatentnahmen \(allgemein\)“, aber nicht als privat erkannt — betrieblich: Steuerkonto und Vorsteuerkonto ändern; privat: Titel „Privatentnahme“/)
    // the Steuerkonto unknown: the title alone says private
    assert.ok(flagPrivateMismatch(privat()).reasoning.startsWith(PRIVATE_GUESS_NOTE))
  })
  test('an own transfer: title and Steuerkonto must agree; agreement stays hoch', () => {
    const own = { ownTransfer: true }
    const r = flagPrivateMismatch(privat(), 'Betriebliche Versicherungen', own)
    assert.ok(flagged(r))
    assert.match(r.reasoning, /Als Privatentnahme erkannt, aber Steuerkonto „Betriebliche Versicherungen“/)
    assert.equal(notes(r), 1)
    assert.ok(flagged(flagPrivateMismatch(s({ title: 'Amazon Bestellung', category: 'Bürobedarf' }), 'Privatentnahmen (allgemein)', own)))
    assert.equal(flagPrivateMismatch(privat(), 'Privatentnahmen (allgemein)', own).certainty, 'hoch')
  })
  test('a business row is left alone', () => {
    assert.equal(flagPrivateMismatch(s({ title: 'Magenta Internet', category: 'Telekommunikation' }), 'Internet').certainty, 'hoch')
    assert.equal(flagPrivateMismatch(s({ title: 'Magenta Internet', category: 'Telekommunikation' }), 'Internet', { ownTransfer: true }).certainty, 'hoch')
  })
})

describe('flagOwnerNameInText — the owner’s name in the text of a business row', () => {
  const biz = s({ title: 'Muster Versicherung', category: 'Sonstiges' })
  test('in a reference on a business account: flagged', () => {
    const r = flagOwnerNameInText(biz, 'Bürobedarf', { bankText: POLICY })
    assert.ok(flagged(r))
    assert.ok(r.reasoning.startsWith(OWNER_NAME_NOTE))
  })
  test('a personal insurance asks its own question instead (one note)', () => {
    assert.equal(flagOwnerNameInText(biz, 'Betriebliche Versicherungen', { bankText: POLICY }).certainty, 'hoch')
  })
  test('not on a row the AI called private, nor with the name only as the holder, nor without a text', () => {
    assert.equal(flagOwnerNameInText(privat(), 'Betriebliche Versicherungen', { bankText: POLICY }).certainty, 'hoch')
    assert.equal(flagOwnerNameInText(biz, 'Privatentnahmen (allgemein)', { bankText: POLICY }).certainty, 'hoch')
    assert.equal(flagOwnerNameInText(biz, 'Lizenzgebühren', { bankText: TRANSFER }).certainty, 'hoch')
    assert.equal(flagOwnerNameInText(biz, 'Lizenzgebühren', { bankText: SUPPLIER }).certainty, 'hoch')
    assert.equal(flagOwnerNameInText(biz, 'Betriebliche Versicherungen').certainty, 'hoch')
  })
})

describe('flagPrivateInsurance — a personal insurance on a business account', () => {
  const ins = s({ title: 'Versicherung', category: 'Sonstiges' })
  test('Kranken-/Nulltarif keywords on „Betriebliche Versicherungen“: flagged', () => {
    const r = flagPrivateInsurance(ins, 'Betriebliche Versicherungen', { bankText: POLICY })
    assert.ok(flagged(r))
    assert.ok(r.reasoning.startsWith(PRIVATE_INSURANCE_NOTE))
    // a keyword cut at the bank's line break
    assert.ok(flagged(flagPrivateInsurance(ins, 'Versicherungen', { bankText: 'Praemie 2026 Unfallve|rsicherung|OG/1' })))
  })
  test('an instrument insurance is not asked about', () => {
    const instrument = 'M001234567/EUR 123.45/21.09.26-21.09.27|OG/900001017|DRESDEFFXXX DE89370400440532013000|Muster Versicherung Aktiengesel'
    assert.equal(flagPrivateInsurance(ins, 'Betriebliche Versicherungen', { bankText: instrument }).certainty, 'hoch')
  })
  test('a row already called private is not asked again (its own note asked)', () => {
    assert.equal(flagPrivateInsurance(privat(), 'Betriebliche Versicherungen', { bankText: POLICY }).certainty, 'hoch')
  })
  test('the SVS on „Sozialversicherung“ is not, nor another account', () => {
    const svs = 'Sozialvers.Anstalt d. Selbstaendige|Vorschreib. 2. Quartal 2026 Krankenversicherung'
    assert.equal(flagPrivateInsurance(ins, 'Sozialversicherung', { bankText: svs }).certainty, 'hoch')
    assert.equal(flagPrivateInsurance(ins, 'Lizenzgebühren', { bankText: POLICY }).certainty, 'hoch')
  })
})

describe('applyGuards — the private checks in the chain', () => {
  const PRIVATENTNAHMEN = { id: 705, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: link(KEINE_VST) }
  const VERSICHERUNG = { id: 706, name: 'Betriebliche Versicherungen', purchasetaxaccounts: link(VST_INLAND, KEINE_VST) }
  const accts = { cost_accounts: [...costAccounts, PRIVATENTNAHMEN, VERSICHERUNG], purchasetax_accounts: ptAccounts }
  const zero = { purchasetax_account_id: KEINE_VST.id, tax_percent: 0, vatin: '', requires_invoice: false }

  test('an AI Privatentnahme that is no own transfer: niedrig, one note', () => {
    const r = applyGuards(privat({ cost_account_id: 705, ...zero }), accts, { bankText: POLICY })
    assert.equal(r.certainty, 'niedrig')
    assert.ok(r.reasoning.startsWith(PRIVATE_GUESS_NOTE))
    assert.equal(notes(r), 1)
  })
  test('an own transfer that reached the AI, on the private account: hoch', () => {
    const r = applyGuards(privat({ cost_account_id: 705, ...zero }), accts, { bankText: TRANSFER, ownTransfer: true })
    assert.equal(r.certainty, 'hoch')
    assert.equal(r.reasoning, 'Original reasoning.')
  })
  test('the private insurance booked as business: one question, which says what private means', () => {
    const r = applyGuards(s({ cost_account_id: 706, ...zero, title: 'Muster Versicherung', category: 'Sonstiges' }), accts, { bankText: POLICY })
    assert.equal(r.certainty, 'niedrig')
    assert.ok(r.reasoning.startsWith(PRIVATE_INSURANCE_NOTE))
    assert.match(r.reasoning, /privat: Steuerkonto „Privatentnahmen \(allgemein\)“, „Keine Vorsteuer“, 0 %/)
    assert.equal(notes(r), 1)
  })
  test('July’s shape through the chain: private title on the business insurance — one note naming the account', () => {
    const r = applyGuards(privat({ cost_account_id: 706, purchasetax_account_id: VST_INLAND.id, tax_percent: 20 }), accts, { bankText: POLICY })
    assert.equal(r.certainty, 'niedrig')
    assert.match(r.reasoning, /^⚠ Als Privatentnahme erkannt, aber Steuerkonto „Betriebliche Versicherungen“/)
    assert.equal(notes(r), 1)
  })
  const toBusiness = `Abbuchung Echtzeitüberweisung FE/900001032|BAWAATWWXXX ${OWN_BUSINESS_IBANS[0]} Konrad Testmann|Umbuchung`
  const toFirm = 'Abbuchung Echtzeitüberweisung FE/900001034|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann e.U.|Private Auszahlung'
  const toTitled = 'Abbuchung SEPA-Zahlung (EU-Raum) VB/900002002|NTSBDEB1XXX DE89370400440532013000 Mag. Konrad Testmann'
  const umbuchung = s({ cost_account_id: 701, purchasetax_account_id: VST_INLAND.id, title: 'Umbuchung' })

  test('the owner’s other business account: not booked here — neither an expense nor a Privatentnahme, whatever the guess', () => {
    assert.deepEqual(ownAccountRow({ bankText: toBusiness }), { business: true, holder: 'Konrad Testmann' })
    // the IBAN decides, whoever the bank prints as its holder
    assert.equal(ownAccountRow({ bankText: `X|BAWAATWWXXX ${OWN_BUSINESS_IBANS[0]}|Testkunde Nord GmbH` })?.business, true)
    for (const guess of [umbuchung, privat({ cost_account_id: 705, ...zero }), privat({ cost_account_id: 701, purchasetax_account_id: VST_INLAND.id, tax_percent: 20 })]) {
      const r = applyGuards(guess, accts, { bankText: toBusiness })
      assert.equal(r.certainty, 'niedrig')
      assert.ok(r.reasoning.startsWith(OWN_BUSINESS_DEBIT_NOTE))
      assert.match(r.reasoning, /hier nicht buchen, in bookamat als Übertrag zwischen den Zahlungsmittelkonten erfassen/)
      assert.equal(notes(r), 1)
    }
  })
  test('a holder that is the owner’s name with a title or „e.U.“: asked once — Umbuchung or Privatentnahme, with what each takes', () => {
    for (const [bankText, holder] of [[toFirm, 'Konrad Testmann e.U.'], [toTitled, 'Mag. Konrad Testmann']]) {
      assert.deepEqual(ownAccountRow({ bankText }), { business: false, holder })
      for (const guess of [umbuchung, privat({ cost_account_id: 705, ...zero })]) {
        const r = applyGuards(guess, accts, { bankText })
        assert.equal(r.certainty, 'niedrig')
        assert.equal(r.reasoning, `${ownAccountNote(holder)} Original reasoning.`)
        assert.equal(notes(r), 1)
      }
    }
    assert.match(ownAccountNote('Konrad Testmann e.U.'), /^⚠ Empfänger trägt deinen Namen \(„Konrad Testmann e\.U\.“\) — eine Umbuchung zwischen deinen Konten oder eine Privatentnahme, keine Betriebsausgabe\? Privatentnahme: Steuerkonto „Privatentnahmen \(allgemein\)“, „Keine Vorsteuer“, 0 %; Umbuchung: hier nicht buchen\.$/)
  })
  test('there, a private title on a business Steuerkonto keeps its account instruction — in the one note', () => {
    for (const bankText of [toFirm, toTitled]) {
      const r = applyGuards(privat({ cost_account_id: 701, purchasetax_account_id: VST_INLAND.id, tax_percent: 20 }), accts, { bankText })
      assert.equal(r.certainty, 'niedrig')
      assert.equal(notes(r), 1)
      assert.match(r.reasoning, /^⚠ Empfänger trägt deinen Namen/)
      assert.match(r.reasoning, /Titel „Privatentnahme“, aber Steuerkonto „Lizenzgebühren“ — Privatentnahme: Steuerkonto „Privatentnahmen \(allgemein\)“, „Keine Vorsteuer“, 0 % wählen\. Original reasoning\.$/)
    }
  })
  test('a firm or a second person in the owner’s name is somebody else: the other checks apply', () => {
    for (const holder of ['Konrad Testmann GmbH', 'Konrad Testmann OG', 'Konrad Testmann KG', 'Konrad Testmann AG',
      'Konrad Testmann sen.', 'Konrad Testmann u. Anna Muster', 'Konrad Testmann Tonstudio']) {
      const bankText = `Abbuchung Echtzeitüberweisung FE/900002003|NTSBDEB1XXX DE89370400440532013000 ${holder}|Rechnung 12`
      assert.equal(ownAccountRow({ bankText }), null, holder)
      // a business guess stays hoch; a private one gets the private-guess note
      assert.equal(applyGuards(umbuchung, accts, { bankText }).certainty, 'hoch', holder)
      assert.ok(applyGuards(privat({ cost_account_id: 705, ...zero }), accts, { bankText }).reasoning.startsWith(PRIVATE_GUESS_NOTE), holder)
    }
  })
  test('not for an own transfer, a supplier, the name only in the reference, or no text', () => {
    assert.equal(ownAccountRow({ bankText: TRANSFER, ownTransfer: true }), null)
    assert.equal(ownAccountRow({ bankText: SUPPLIER }), null)
    assert.equal(ownAccountRow({ bankText: POLICY }), null)
    assert.equal(ownAccountRow({}), null)
  })
  test('a supplier paid by transfer stays hoch', () => {
    const r = applyGuards(s({ cost_account_id: 701, purchasetax_account_id: VST_INLAND.id, title: 'Mischung Max Mustermann' }), accts, { bankText: SUPPLIER })
    assert.equal(r.certainty, 'hoch')
  })
})

// PR „Vorsteuer“: the new verdicts (lib/expense-guards.ts) in applyGuards' chain, with the
// facts built as classifyTransaction builds them (classifierFacts) from a synthetic bank
// row (easybank's layouts, example IBANs) and receipt text. The figures named after a case
// (381,90 €, ATU73569248) are AUDIT.md's published ones; every other name and number is
// made up.
describe('applyGuards — the Vorsteuer guards in the chain (PR „Vorsteuer“)', () => {
  // The rates bookamat 2026 takes on the purchase side (tax_values, decisions § B)
  const RATES = ['20.00', '10.00', '13.00', '4.90']
  const pt: BookamatAccount[] = ptAccounts.map(a =>
    a.id === VST_INLAND.id || a.id === IG_ERWERB_LIEF.id ? { ...a, tax_values: RATES }
      : a.id === IG_ERWERB_LEIST.id || a.id === DL_ERWERB.id ? { ...a, tax_values: RATES.slice(0, 3) }
        : a.id === KEINE_VST.id ? { ...a, tax_values: ['0.00'] }
          : a.id === RUECK_EU.id || a.id === RUECK_DL.id ? { ...a, tax_values: [''] }
            : a)
  const [LIZENZ, MATERIAL, REISE] = costAccounts
  const PRIVAT = { id: 705, name: 'Privatentnahmen (allgemein)', deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00', purchasetaxaccounts: link(KEINE_VST) }
  const BESPRECHUNG = { id: 707, name: 'Besprechungskosten', purchasetaxaccounts: link(VST_INLAND, KEINE_VST, RUECK_EU, RUECK_DL) }
  const BGA = { id: 708, name: 'Betriebs- und Geschäftsausstattung', inventory: true, deductibility_amount_percent: '0.00', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST) }
  const GWG = { id: 709, name: 'Geringwertige WG (Betriebsausgabe)', inventory: false, purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST) }
  const GELD = { id: 710, name: 'Geschäftskonto & Geldverkehr', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST) }
  const FAHRT = { id: 711, name: 'Fahrtkosten', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, KEINE_VST, RUECK_EU, RUECK_DL) }
  // A Steuerkonto that links no „Keine Vorsteuer“
  const MOBIL = { id: 712, name: 'Mobilität', purchasetaxaccounts: link(VST_INLAND) }
  const lists = { cost_accounts: [...costAccounts, PRIVAT, BESPRECHUNG, BGA, GWG, GELD, FAHRT, MOBIL] as BookamatAccount[], purchasetax_accounts: pt }

  const ai = (over: Partial<AiSuggestion> = {}): AiSuggestion => ({
    cost_account_id: MATERIAL.id, purchasetax_account_id: VST_INLAND.id, bank_account_id: 1,
    tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1,
    country: '', supplier_region: 'AT', vatin: '', title: 'Muster GmbH – Juni 2026', category: 'Sonstiges',
    reasoning: 'Begründung der KI.', requires_invoice: true, certainty: 'hoch', source: 'ai', ...over,
  })
  // A card debit as easybank prints it, and the transaction the CSV gives for a debit
  const cardText = (merchant: string, amount: string) =>
    `Bezahlung Karte                              MC/900001010|POS          ${amount}  K002 03.07. 18:12|${merchant}|SPESEN: 0,00`
  const debit = (counterparty: string, col1: string, amount: number, extra: Partial<EasybankTransaction> = {}): EasybankTransaction =>
    ({ date: '2026-07-14', counterparty, amount, type: 'expense', currency: 'EUR', reference: col1, raw: { col1 }, ...extra })
  // The chain with the facts as classifyTransaction builds them
  const guard = (s: AiSuggestion, tx: EasybankTransaction, invoiceText: string | null, receipt: ReceiptFacts, hintCountry?: string) =>
    applyGuards(s, lists, classifierFacts({ transaction: tx, invoiceText, receipt, hintCountry }))
  const noteCount = (r: AiSuggestion) => (r.reasoning.match(/⚠/g) || []).length
  const MODEL = 'Begründung der KI.'

  // The notes as the verdicts write them
  const U1 = (from: string, uid: string, extra = '') =>
    `⚠ Österreichische USt (20 %) mit ATU-Nummer ${uid} auf dem Beleg — Inlandsumsatz, kein Reverse Charge: ${from} → „Vorsteuer Inland“, Land Österreich.${extra}`
  const OSS = (uid: string) => `⚠ Österreichische USt eines EU-Händlers ohne ATU-Nummer (UID ${uid}) — als Unternehmer nicht als Vorsteuer abziehbar: 0 %, „Keine Vorsteuer“. Künftig deine UID beim Marktplatz hinterlegen, dann kommt die Rechnung ohne USt (IG Erwerb).`
  const U4 = (from: string, to: string, uid: string) => `⚠ Land „${from}“ → „${to}“ laut UID des Lieferanten (${uid}).`
  const KM1 = '⚠ Kfz-Kosten fürs eigene Auto — mit dem Kilometergeld abgegolten, keine Betriebsausgabe: als Privatentnahme vorgeschlagen („Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 %). Mietwagen oder Carsharing auf Geschäftsreise? Dann ein betriebliches Steuerkonto (z. B. „Reisekosten (Fahrtkosten)“) mit „Keine Vorsteuer“, 0 % (§ 12 Abs 2 Z 2 lit b UStG).'
  const KR1 = '⚠ Mietwagen/Carsharing — keine Vorsteuer (§ 12 Abs 2 Z 2 lit b UStG): 0 %, „Keine Vorsteuer“. Privat genutzt? Dann „Privatentnahmen (allgemein)“. Elektroauto? Dann „Vorsteuer Inland“ mit dem Satz vom Beleg.'
  const KR2 = '⚠ Mietwagen/Carsharing im Ausland — ausländische USt ist hier nicht abziehbar: 0 %, „Keine Vorsteuer“. Privat genutzt? Dann „Privatentnahmen (allgemein)“.'
  const BEWIRTUNG = '⚠ Bewirtung ist in Österreich nur zu 50% abzugsfähig — hier stehen 100% (BA Betrag). Bitte prüfen: bei einer Geschäftsessen-Bewirtung 50% (Vorsteuer bleibt 100%).'
  const A1 = '⚠ Anlagenkonto „Betriebs- und Geschäftsausstattung“ → „Geringwertige WG (Betriebsausgabe)“: Anschaffungskosten 318,25 €, bis 1.000 € sofort absetzbar (auf dem Anlagenkonto setzt bookamat nichts sofort ab). Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.'
  const P1 = (vendor: string, tail: string) =>
    `⚠ Kauf bei „${vendor}“ über PayPal, keine PayPal-Gebühr — Steuerkonto der gekauften Sache wählen (z. B. „Lizenzgebühren“ für Domain oder Software), Vorsteuerkonto und USt nach der Rechnung${tail}`

  // Amazon's marketplace debit (a SEPA Lastschrift) and an invoice of Amazon EU S.à r.l.
  // with its ATU number, 20 % Austrian VAT and the owner's own UID as the buyer's
  const AMAZON_TEXT = '028-1234567-1234567 AMZN Mktp DE 6ABCDEFGH|OG/900001017|TUBDDEDDXXX DE89370400440532013000|AMAZON PAYMENTS EUROPE'
  const amazonTx = debit('AMAZON PAYMENTS EUROPE', AMAZON_TEXT, 23.9)
  const invoice = (seller: string, uid: string, vat: string) =>
    [seller, `USt-IdNr. ${uid}`, `Rechnung an: Muster, USt-IdNr. ${OWN_VATIN}`, 'Artikel 19,92 €', vat, 'Gesamt 23,90 €'].join('\n')
  const amazonInvoice = invoice('Amazon EU S.à r.l., Luxemburg', 'ATU73569248', 'USt 20 % 3,98 €')
  const amazonRow = (over: Partial<AiSuggestion> = {}) =>
    ai({ country: 'LU', supplier_region: 'EU', vatin: 'LU12345678', title: 'Amazon – USB-Kabel', category: 'Hardware', ...over })

  test('Amazon on IG Erwerb with its ATU number and 20 % on the receipt → „Vorsteuer Inland“ 20 %, Austria, the ATU: U1 and no other note, no Amazon Business tip (D23)', () => {
    const r = guard(amazonRow({ purchasetax_account_id: IG_ERWERB_LIEF.id }), amazonTx, amazonInvoice, { vatin: 'ATU73569248', state: 'read' }, 'LU')
    assert.deepEqual(
      [r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.vatin, r.certainty],
      [VST_INLAND.id, 20, '', 'AT', 'ATU73569248', 'niedrig'])
    // No region „Widerspruch“, no foreign-VAT advice, no missing UID, no hint flag (a LU hint)
    assert.equal(r.reasoning, `${U1('„IG Erwerb von Lieferungen“', 'ATU73569248')} ${MODEL}`)
    // The ATU number from the receipt text alone, when the reader gave the owner's own UID
    const own = guard(amazonRow({ purchasetax_account_id: IG_ERWERB_LIEF.id, vatin: OWN_VATIN }), amazonTx, amazonInvoice, { vatin: OWN_VATIN, state: 'read' })
    assert.equal(own.vatin, 'ATU73569248')
    assert.equal(own.reasoning, `${U1('„IG Erwerb von Lieferungen“', 'ATU73569248')} ${MODEL}`)
  })
  test('Amazon already on „Vorsteuer Inland“ with LU: region, country and UID set right silently — no Widerspruch, still hoch', () => {
    const r = guard(amazonRow(), amazonTx, amazonInvoice, { vatin: 'ATU73569248', state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.vatin], [VST_INLAND.id, 20, '', 'AT', 'ATU73569248'])
    assert.equal(r.certainty, 'hoch')
    assert.equal(r.reasoning, MODEL)
  })
  test('foreign VAT is decided after the UID: an ATU supplier’s VAT is never foreign, also where the UID rule only asks (U2)', () => {
    const r = guard(amazonRow({ purchasetax_account_id: KEINE_VST.id }), amazonTx, amazonInvoice, { vatin: 'ATU73569248', state: 'read' })
    assert.ok(r.reasoning.startsWith('⚠ „Keine Vorsteuer“ mit 20 % USt passt nicht zusammen — bei österreichischer USt „Vorsteuer Inland“, sonst 0 %.'), r.reasoning)
    assert.match(r.reasoning, /⚠ Österreichische USt \(20 %\) mit ATU-Nummer ATU73569248 auf dem Beleg, aber „Keine Vorsteuer“ — abziehbar\? Dann „Vorsteuer Inland“ mit 20 % wählen\./)
    assert.doesNotMatch(r.reasoning, /ausländische/)
    // A German supplier's VAT on the receipt is foreign: „Keine Vorsteuer“ 0 % (M1)
    const hotel = guard(ai({ cost_account_id: REISE.id, country: 'DE', supplier_region: 'EU', vatin: 'DE123456789', tax_percent: 19, title: 'Hotel Muster München' }),
      debit('HOTEL MUSTER\\MUENCHEN', cardText('HOTEL MUSTER\\MUENCHEN', '119,00'), 119), 'Hotel Muster, München\nÜbernachtung 100,00 €\nMwSt. 19 % 19,00 €', { state: 'read' })
    assert.deepEqual([hotel.purchasetax_account_id, hotel.tax_percent], [KEINE_VST.id, 0])
    assert.equal(hotel.reasoning, `⚠ Ausländischer Beleg (DE) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“. ${MODEL}`)
  })
  test('a marketplace seller with a PL UID and Austrian VAT on „Vorsteuer Inland“: U4, then the OSS note — „Keine Vorsteuer“ 0 %, country PL', () => {
    const r = guard(ai({ country: 'DE', supplier_region: 'EU', vatin: 'PL1234567890', title: 'Muster Sp. z o.o. – Lampe', category: 'Hardware' }),
      amazonTx, invoice('Muster Sp. z o.o., Warszawa', 'PL1234567890', 'USt 20 % 3,98 €'), { vatin: 'PL1234567890', state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.certainty], [KEINE_VST.id, 0, 'PL', 'EU', 'niedrig'])
    // The later step's note reads first
    assert.equal(r.reasoning, `${OSS('PL1234567890')} ${U4('DE', 'PL', 'PL1234567890')} ${MODEL}`)
  })
  test('TAX-01/GAP-2: a Paris restaurant’s receipt (FR UID, 10 % and 20 %) on „Vorsteuer Inland“ → 0 % „Keine Vorsteuer“ with the plain foreign note — no marketplace advice, BA Betrag 50 kept', () => {
    const BRASSERIE = 'BRASSERIE EXEMPLE\\PARIS'
    const r = guard(ai({ cost_account_id: BESPRECHUNG.id, title: 'Brasserie Exemple', category: 'Bewirtung', country: 'FR', supplier_region: 'EU', vatin: 'FR12345678901', tax_percent: 10, deductibility_amount_percent: 50, deductible_share: 0.5 }),
      debit(BRASSERIE, cardText(BRASSERIE, '66,00'), 66), null,
      readReceipt({ vatin: 'FR12345678901', country: 'FR', isRestaurant: true, vatLines: [{ vat_percent: 10 }, { vat_percent: 20 }] }))
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.deductibility_amount_percent, r.certainty], [KEINE_VST.id, 0, 'FR', 50, 'niedrig'])
    assert.equal(r.reasoning, `⚠ Ausländischer Beleg (FR) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“. ${MODEL}`)
    assert.doesNotMatch(r.reasoning, /Marktplatz|EU-Händler/)
  })
  test('TAX-03: Amazon found by Analyse’s keyword search (no reader UID), the model reading a LU number → U1 with the LU number said both ways, no „ausländische USt“ advice; on „Keine Vorsteuer“ asked both ways (U2)', () => {
    const footer = `${amazonInvoice}\nAmazon EU S.à r.l., L-1234 Luxembourg, USt-IdNr. LU87654321`
    const CAVEAT_LU = ' Gelesen wurde aber die UID LU87654321: gehört die ATU-Nummer z. B. dem Marktplatz, nicht dem Verkäufer, dann „Keine Vorsteuer“ mit 0 %, Land LU und UID LU87654321.'
    const r = guard(amazonRow({ purchasetax_account_id: IG_ERWERB_LIEF.id, vatin: 'LU87654321' }), amazonTx, footer, { vatin: null, state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.vatin, r.certainty],
      [VST_INLAND.id, 20, '', 'AT', 'ATU73569248', 'niedrig'])
    assert.equal(r.reasoning, `${U1('„IG Erwerb von Lieferungen“', 'ATU73569248', CAVEAT_LU)} ${MODEL}`)
    assert.doesNotMatch(r.reasoning, /der Beleg weist ausländische USt aus/)
    const kv = guard(amazonRow({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0, vatin: 'LU87654321' }), amazonTx, footer, { vatin: null, state: 'read' })
    assert.deepEqual([kv.purchasetax_account_id, kv.tax_percent, kv.certainty], [KEINE_VST.id, 0, 'niedrig'])
    assert.equal(kv.reasoning, `⚠ Österreichische USt (20 %) und die ATU-Nummer ATU73569248 auf dem Beleg, gelesen wurde aber die UID LU87654321: gehört die ATU-Nummer dem Verkäufer, dann „Vorsteuer Inland“ mit 20 %, Land Österreich und UID ATU73569248 wählen; gehört sie z. B. dem Marktplatz, „Keine Vorsteuer“ mit 0 %, Land LU und UID LU87654321. ${MODEL}`)
  })

  test('TAX-03 (b): an OSS seller’s invoice that also prints the marketplace’s ATU, the model on „Vorsteuer Inland“ with the seller’s PL UID — booked as the ATU says, but said („niedrig“)', () => {
    const text = ['Verkauft von Muster Sp. z o.o., Warszawa, USt-IdNr. PL1234567890', 'Rechnung ausgestellt von Amazon EU S.à r.l. im Namen des Verkäufers, USt-IdNr. ATU73569248',
      'Lampe 41,58 €', 'USt 20 % 8,32 €', 'Gesamt 49,90 €'].join('\n')
    const r = guard(ai({ country: 'PL', supplier_region: 'EU', vatin: 'PL1234567890', title: 'Muster – Lampe', category: 'Hardware' }), amazonTx, text, { state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.vatin, r.certainty], [VST_INLAND.id, 20, '', 'ATU73569248', 'niedrig'])
    assert.equal(r.reasoning, `⚠ UID PL1234567890 gelesen, auf dem Beleg steht aber auch die ATU-Nummer ATU73569248: als Inlandsumsatz vorgeschlagen (Land Österreich, UID ATU73569248), falls die ATU-Nummer dem Verkäufer gehört. Gehört sie z. B. dem Marktplatz? Dann „Keine Vorsteuer“ mit 0 %, Land PL und UID PL1234567890. ${MODEL}`)
  })

  test('Amazon Business EU’s own invoice as it is printed (the ATU as the seller’s, no other VAT number), the model on IG Erwerb → U1, nothing else said (no Amazon Business tip, D23); a LU number read beside a text-only ATU is said, never silent', () => {
    const own = ['Verkauft von Amazon Business EU S.à.r.l', 'USt-IDNr. ATU73569248', `Geschäftsadresse … USt-IDNr. ${OWN_VATIN}`,
      'Muster Kabeltasche 15,03 € 20.0%', 'USt Gesamt 18,04 € 3,01 €', 'Amazon Business EU S.à r.l. · Musterstraße 1, L-1234 Luxembourg'].join('\n')
    const reader = { vatin: 'ATU73569248', vatLines: [{ vat_percent: 20 }], state: 'read' as const }
    const r = guard(amazonRow({ purchasetax_account_id: IG_ERWERB_LIEF.id, vatin: 'ATU73569248' }), amazonTx, own, reader)
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.vatin], [VST_INLAND.id, 20, '', 'ATU73569248'])
    assert.equal(r.reasoning, `${U1('„IG Erwerb von Lieferungen“', 'ATU73569248')} ${MODEL}`)
    // Already on „Vorsteuer Inland“ with the ATU: nothing to say, „hoch“ kept
    const vi = guard(amazonRow({ purchasetax_account_id: VST_INLAND.id, vatin: 'ATU73569248', country: '', supplier_region: 'AT' }), amazonTx, own, reader)
    assert.deepEqual([vi.purchasetax_account_id, vi.certainty, vi.reasoning], [VST_INLAND.id, 'hoch', MODEL])
    // The model reading a LU number while only the text has the ATU: said, „niedrig“
    const lu = guard(amazonRow({ purchasetax_account_id: VST_INLAND.id, vatin: 'LU87654321', country: 'LU', supplier_region: 'EU' }), amazonTx,
      `${amazonInvoice}\nAmazon EU S.à r.l., L-1234 Luxembourg, USt-IdNr. LU87654321`, { state: 'read' })
    assert.equal(lu.certainty, 'niedrig')
    assert.match(lu.reasoning, /^⚠ UID LU87654321 gelesen, auf dem Beleg steht aber auch die ATU-Nummer ATU73569248: .* Land LU und UID LU87654321\. /)
  })

  // D23: the owner already buys through Amazon Business; its invoices charge Austrian VAT all the same
  test('D23: an AMZNBusiness debit with Amazon Business EU’s invoice (ATU73569248, 20 %), the model on IG Erwerb → „Vorsteuer Inland“ 20 %, Austria, the ATU: U1, no Amazon Business tip', () => {
    const tx = debit('AMAZON BUSINESS EU SARL', '303-3333333-4444444 AMZNBusiness 9ZYXWV8UTSRQ7PON|OG/000000689|AMAZON BUSINESS EU SARL', 18.04)
    const text = ['Verkauft von Amazon Business EU S.à r.l.', 'USt-IDNr. ATU73569248', `Rechnung an: Muster, USt-IdNr. ${OWN_VATIN}`,
      'Muster Kabeltasche 15,03 €', 'USt 20 % 3,01 €', 'Gesamt 18,04 €'].join('\n')
    const r = guard(amazonRow({ purchasetax_account_id: IG_ERWERB_LIEF.id, title: 'Amazon Business – Kabeltasche' }), tx, text,
      { vatin: 'ATU73569248', vatLines: [{ vat_percent: 20 }], state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.vatin], [VST_INLAND.id, 20, '', 'ATU73569248'])
    assert.equal(r.reasoning, `${U1('„IG Erwerb von Lieferungen“', 'ATU73569248')} ${MODEL}`)
    assert.doesNotMatch(r.reasoning, /Amazon-Business/)
  })
  test('D23 regression: a marketplace seller from Hong Kong with a CZ UID at 0 % and „Steuerfrei – Innergemeinschaftliche Lieferung“ → IG Erwerb von Lieferungen 20 %, CZ, nothing said', () => {
    const text = ['Verkauft von Muster Trading Ltd., Hong Kong', 'USt-IdNr. CZ12345678', `Rechnung an: Muster, USt-IdNr. ${OWN_VATIN}`,
      'Muster Ladegerät 24,90 €', 'USt 0 % 0,00 €', 'Steuerfrei – Innergemeinschaftliche Lieferung', 'Gesamt 24,90 €'].join('\n')
    const r = guard(ai({ purchasetax_account_id: IG_ERWERB_LIEF.id, country: 'CZ', supplier_region: 'EU', vatin: 'CZ12345678', title: 'Muster Trading – Ladegerät', category: 'Hardware' }),
      amazonTx, text, { vatin: 'CZ12345678', vatLines: [{ vat_percent: 0 }], state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.vatin], [IG_ERWERB_LIEF.id, 20, 'CZ', 'EU', 'CZ12345678'])
    assert.equal(r.reasoning, MODEL)
  })

  // GAP-1: a Graz shop that prints only a German UID, 20 % VAT, no vendor hint — attached
  // by hand on the import page (the re-classification), and the same receipt in Belege
  const GRAZ = 'GRAZ SHOP GMBH\\GRAZ\\8010'
  const grazTx = debit(GRAZ, cardText(GRAZ, '120,00'), 120)
  const grazReceipt = readReceipt({ vatin: 'DE123456789', country: 'AT', vatLines: [{ vat_percent: 20 }] })
  const GAP1_ASK = '⚠ Die UID ist aus DE, der Lieferant laut Beleg aus Österreich — sitzt er in Österreich, so lassen (unter Einstellungen einen Lieferanten-Hinweis mit AT anlegen); sonst „Keine Vorsteuer“ mit 0 % und Land DE.'

  test('GAP-1: a Graz receipt with only a German UID, read at its Austrian address — Job 1 keeps „Vorsteuer Inland“ and asks (Bookmatic’s Belege half is Job 2’s)', () => {
    const row = ai({ vatin: 'DE123456789', title: 'Graz Shop – Ware', category: 'Büro' })
    const r = guard(row, grazTx, null, grazReceipt)
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.certainty], [VST_INLAND.id, 20, '', 'AT', 'niedrig'])
    assert.equal(r.reasoning, `${GAP1_ASK} ${MODEL}`)
    // Read at a German address: zeroed
    const de = guard(row, grazTx, null, { ...grazReceipt, country: 'DE' })
    assert.deepEqual([de.purchasetax_account_id, de.tax_percent, de.country], [KEINE_VST.id, 0, 'DE'])
  })
  test('GAP-1 in Analyse (no address read): the model’s Austrian supplier keeps „Vorsteuer Inland“ with the question „laut KI“; its German one gets the OSS note', () => {
    const text = 'Graz Shop GmbH, Graz\nUSt-IdNr. DE123456789\nWare 100,00 €\nUSt 20 % 20,00 €\nGesamt 120,00 €'
    const r = guard(ai({ vatin: 'DE123456789', title: 'Graz Shop – Ware', category: 'Büro' }), grazTx, text, { vatin: 'DE123456789', state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.reasoning], [VST_INLAND.id, 20, `${GAP1_ASK.replace('laut Beleg', 'laut KI')} ${MODEL}`])
    const de = guard(ai({ vatin: 'DE123456789', country: 'DE', supplier_region: 'EU', title: 'Graz Shop – Ware', category: 'Büro' }), grazTx, text, { vatin: 'DE123456789', state: 'read' })
    assert.deepEqual([de.purchasetax_account_id, de.tax_percent], [KEINE_VST.id, 0])
    assert.ok(de.reasoning.startsWith(OSS('DE123456789')), de.reasoning)
  })
  test('TAX-01 in Analyse (no address read): the model’s Austrian seat for a Paris brasserie at 10 % or a UK shop at 20 % is no question — their own VAT, 0 % „Keine Vorsteuer“ with the plain foreign note', () => {
    const BRASSERIE = 'BRASSERIE EXEMPLE\\PARIS'
    const r = guard(ai({ cost_account_id: BESPRECHUNG.id, title: 'Brasserie Exemple', category: 'Bewirtung', vatin: 'FR12345678901', tax_percent: 10, deductibility_amount_percent: 50, deductible_share: 0.5 }),
      debit(BRASSERIE, cardText(BRASSERIE, '33,00'), 33), 'Brasserie Exemple, Paris\nTVA FR12345678901\nTVA 10 % 3,00 €\nTotal 33,00 €', { vatin: 'FR12345678901', state: 'read' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.deductibility_amount_percent, r.certainty],
      [KEINE_VST.id, 0, 'FR', 'EU', 50, 'niedrig'])
    assert.equal(r.reasoning, `⚠ Ausländischer Beleg (FR) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“. ${MODEL}`)
    const SHOP = 'MUSTER SHOP LTD\\LONDON'
    const uk = guard(ai({ vatin: 'GB123456789', title: 'Muster Shop – Kabel', category: 'Hardware' }),
      debit(SHOP, cardText(SHOP, '120,00'), 120), 'Muster Shop Ltd, London\nVAT Reg GB123456789\nVAT 20 % 20,00\nTotal 120,00 EUR', { vatin: 'GB123456789', state: 'read' })
    assert.deepEqual([uk.purchasetax_account_id, uk.tax_percent, uk.country, uk.supplier_region], [KEINE_VST.id, 0, 'GB', 'third_country'])
    assert.ok(uk.reasoning.startsWith('⚠ Ausländischer Beleg (GB) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.'), uk.reasoning)
    assert.doesNotMatch(`${r.reasoning} ${uk.reasoning}`, /Die UID ist aus|so lassen/)
  })

  // NUKI: seat in Graz (the vendor hint says AT), a German UID on its invoice
  const NUKI_CP = 'MOL*NUKI HOME SOLUTION\\433162'
  const nukiTx = debit(NUKI_CP, cardText(NUKI_CP, '381,90'), 381.9)
  const nukiInvoice = 'Nuki Home Solutions GmbH, Graz\nUSt-IdNr. DE123456789\nSmart Lock 318,25 €\nUSt 20 % 63,65 €\nGesamt 381,90 €'
  const nuki = (over: Partial<AiSuggestion> = {}) =>
    ai({ cost_account_id: GWG.id, vatin: 'DE123456789', title: 'NUKI Smart Lock', category: 'Hardware', ...over })

  test('NUKI with the vendor hint AT: unchanged — the German UID moves nothing, no foreign-VAT verdict', () => {
    const row = nuki()
    const r = guard(row, nukiTx, nukiInvoice, { vatin: 'DE123456789', state: 'read' }, '')
    assert.deepEqual(r, { ...row, vorsteuer_checked: true })
    // The model calling it German: still „Vorsteuer Inland“ 20 % — the seat is asked, as before
    const de = guard(nuki({ country: 'DE', supplier_region: 'EU' }), nukiTx, nukiInvoice, { vatin: 'DE123456789', state: 'read' }, '')
    assert.deepEqual([de.purchasetax_account_id, de.tax_percent], [VST_INLAND.id, 20])
    assert.ok(de.reasoning.startsWith('⚠ Lieferantensitz weicht ab: hinterlegt „AT", KI erkannte „DE"'), de.reasoning)
    assert.doesNotMatch(de.reasoning, /Keine Vorsteuer|EU-Händler/)
  })
  test('NUKI-like 381,90 € on „Betriebs- und Geschäftsausstattung“ → „Geringwertige WG (Betriebsausgabe)“ (318,25 €), one note, no hint mismatch', () => {
    const r = guard(nuki({ cost_account_id: BGA.id, deductibility_amount_percent: 0, deductible_share: 0 }), nukiTx, nukiInvoice, { vatin: 'DE123456789', state: 'read' }, '')
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.deductibility_amount_percent, r.deductible_share],
      [GWG.id, VST_INLAND.id, 20, 100, 1])
    assert.equal(r.reasoning, `${A1} ${MODEL}`)
  })

  // Hertz UK (PR 3, audit P1-3): a GBP card payment, UK VAT on the receipt
  const HERTZ = 'HERTZ UK\\LONDON'
  const hertzTx = debit(HERTZ, 'Bezahlung Karte                              MC/900001012|POS          252,00 GBP K002 05.07. 10:51|HERTZ UK\\LONDON', 296.94)
  const hertzInvoice = 'Hertz UK Ltd\nVAT Reg No: GB 123 4567 89\nRental charges £244.71\nVAT @ 20% £48.94\nTotal £293.65'
  const hertz = (over: Partial<AiSuggestion> = {}) =>
    ai({ cost_account_id: REISE.id, country: 'GB', supplier_region: 'third_country', vatin: 'GB123456789', title: 'Hertz UK Mietwagen', category: 'Reise', ...over })

  test('Hertz UK as proposed in July, with its receipt and bank text: still „Keine Vorsteuer“ 0 %, niedrig, as in PR 3 — one note, the rental abroad (KR2)', () => {
    const r = guard(hertz({ purchasetax_account_id: DL_LEISTUNGEN.id }), hertzTx, hertzInvoice, { vatin: 'GB123456789', state: 'read' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.country, r.certainty], [REISE.id, KEINE_VST.id, 0, 'GB', 'niedrig'])
    assert.equal(r.reasoning, `${KR2} ${MODEL}`)
    // Booked by REGEL 0c already: the note only
    const ok = guard(hertz({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), hertzTx, hertzInvoice, { vatin: 'GB123456789', state: 'read' })
    assert.deepEqual([ok.purchasetax_account_id, ok.tax_percent], [KEINE_VST.id, 0])
    assert.equal(ok.reasoning, `${KR2} ${MODEL}`)
  })

  // Fuel at an Austrian petrol station, paid by card, no receipt
  const OMV = 'OMV 2345\\WIEN\\1100'
  const omvTx = debit(OMV, cardText(OMV, '62,40'), 62.4)

  test('a running car cost → a Privatentnahme with KM1, and no PR 4a private note', () => {
    const r = guard(ai({ cost_account_id: FAHRT.id, title: 'OMV Tanken', category: 'Reise' }), omvTx, null, { state: 'none' })
    assert.deepEqual(
      [r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.category, r.title, r.requires_invoice, r.certainty],
      [PRIVAT.id, KEINE_VST.id, 0, 'Privatentnahme', 'Privatentnahme – OMV 2345', false, 'niedrig'])
    // The private checks would call the proposal a private guess (title and Steuerkonto
    // agree, no own transfer): skipped once the car verdict fired
    assert.ok(!r.reasoning.includes(PRIVATE_GUESS_NOTE))
    assert.equal(r.reasoning, `${KM1} ${MODEL}`)
  })
  test('the AI’s own Privatentnahme for fuel (REGEL 0d): nothing to change and no note — but niedrig, never ticked', () => {
    const own = ai({ cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'Privatentnahme – OMV 2345', category: 'Privatentnahme', requires_invoice: false })
    const r = guard(own, omvTx, null, { state: 'none' })
    assert.deepEqual(r, { ...own, certainty: 'niedrig', vorsteuer_checked: true })
  })
  test('a car rental in Austria → a business expense without Vorsteuer: KR1, „Keine Vorsteuer“ 0 %, the Steuerkonto kept', () => {
    const SIXT = 'SIXT GMBH\\WIEN'
    const r = guard(ai({ cost_account_id: REISE.id, title: 'Sixt Mietwagen', category: 'Reise' }), debit(SIXT, cardText(SIXT, '189,00'), 189), null, { state: 'none' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.certainty], [REISE.id, KEINE_VST.id, 0, 'niedrig'])
    assert.equal(r.reasoning, `${KR1} ${MODEL}`)
  })
  test('the Vorsteuerkonto checks read the Steuerkonto the car verdict moved the row to, not the AI’s', () => {
    // „Mobilität“ links no „Keine Vorsteuer“: the rental goes to „Reisekosten (Fahrtkosten)“,
    // whose links take it — nothing is removed again
    const SHARE = 'SHARE NOW\\WIEN'
    const r = guard(ai({ cost_account_id: MOBIL.id, title: 'Share Now Fahrt', category: 'Reise' }), debit(SHARE, cardText(SHARE, '18,90'), 18.9), null, { state: 'none' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent], [REISE.id, KEINE_VST.id, 0])
    assert.equal(r.reasoning, `${KR1} Steuerkonto „Mobilität“ → „Reisekosten (Fahrtkosten)“. ${MODEL}`)
    // A running cost there: the Privatentnahme keeps „Keine Vorsteuer“
    const fuel = guard(ai({ cost_account_id: MOBIL.id, title: 'OMV Tanken', category: 'Reise' }), omvTx, null, { state: 'none' })
    assert.deepEqual([fuel.cost_account_id, fuel.purchasetax_account_id, fuel.reasoning], [PRIVAT.id, KEINE_VST.id, `${KM1} ${MODEL}`])
  })
  test('IMPORT-3: the car verdict gives a row without a known Steuerkonto its own — step 1’s „Steuerkonto“ note goes; without a car cost it stays', () => {
    const fuel = guard(ai({ cost_account_id: 0, title: 'OMV Tanken', category: 'Reise' }), omvTx, null, { state: 'none' })
    assert.deepEqual([fuel.cost_account_id, fuel.purchasetax_account_id, fuel.tax_percent, fuel.certainty], [PRIVAT.id, KEINE_VST.id, 0, 'niedrig'])
    assert.equal(fuel.reasoning, `${KM1} ${MODEL}`)
    const SIXT = 'SIXT GMBH\\WIEN'
    const rental = guard(ai({ cost_account_id: 999, title: 'Sixt Mietwagen', category: 'Reise' }), debit(SIXT, cardText(SIXT, '189,00'), 189), null, { state: 'none' })
    assert.deepEqual([rental.cost_account_id, rental.purchasetax_account_id, rental.tax_percent, rental.certainty], [REISE.id, KEINE_VST.id, 0, 'niedrig'])
    assert.equal(rental.reasoning, `${KR1} Steuerkonto → „Reisekosten (Fahrtkosten)“. ${MODEL}`)
    // No car cost: nothing gives the row a Steuerkonto, the note stays
    const other = guard(ai({ cost_account_id: 0 }), debit('MUSTER GMBH', 'MUSTER GMBH', 120), null, { state: 'none' })
    assert.equal(other.reasoning, `⚠ Kein Steuerkonto gewählt — bitte wählen. ${MODEL}`)
    // A year without „Privatentnahmen“: the fuel stays without a Steuerkonto, so the note stays beside KM1
    const noPrivat = { ...lists, cost_accounts: lists.cost_accounts.filter(a => a.id !== PRIVAT.id) }
    const kept = applyGuards(ai({ cost_account_id: 0, title: 'OMV Tanken', category: 'Reise' }), noPrivat, classifierFacts({ transaction: omvTx, invoiceText: null, receipt: { state: 'none' } }))
    assert.ok(kept.reasoning.startsWith('⚠ Kfz-Kosten fürs eigene Auto — mit dem Kilometergeld abgegolten, keine Betriebsausgabe: als Privatentnahme buchen — „Privatentnahmen (allgemein)“ gibt es in bookamat nicht: dort anlegen, dann mit „Keine Vorsteuer“, 0 % buchen.'), kept.reasoning)
    assert.ok(kept.reasoning.includes('⚠ Kein Steuerkonto gewählt — bitte wählen.'))
  })
  test('a Pkw bought at an Autohaus on an asset account → the car verdict alone: a Privatentnahme — no asset note (the Steuerkonto after the car verdict) and no private-guess note (settlesPrivate)', () => {
    const AUTOHAUS = 'AUTOHAUS MUSTER\\GRAZ'
    const r = guard(ai({ cost_account_id: BGA.id, title: 'Autohaus Muster – Pkw', category: 'Hardware' }), debit(AUTOHAUS, cardText(AUTOHAUS, '18.000,00'), 18000), null, { state: 'none' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.category, r.title, r.requires_invoice, r.certainty],
      [PRIVAT.id, KEINE_VST.id, 0, 'Privatentnahme', 'Privatentnahme – AUTOHAUS MUSTER', false, 'niedrig'])
    assert.equal(r.reasoning, `${KM1} ${MODEL}`)
    assert.ok(!r.reasoning.includes(PRIVATE_GUESS_NOTE))
  })
  test('the receipt reader decides the car cost when it read the receipt: its „no car cost“ beats the keyword', () => {
    const row = ai({ cost_account_id: FAHRT.id, title: 'OMV Shop', category: 'Sonstiges' })
    const r = guard(row, omvTx, 'OMV Shop Wien\nKaffee 4,20 €\nUSt 20 % 0,70 €', { state: 'read', carCost: null })
    assert.equal(r.cost_account_id, FAHRT.id)
    assert.doesNotMatch(r.reasoning, /Kfz-Kosten/)
  })

  // A business meal at a Viennese restaurant, paid by card, no receipt (the MAGDAS shape)
  const GASTHAUS = 'GASTHAUS MUSTER\\WIEN\\1050'
  const mealTx = debit(GASTHAUS, cardText(GASTHAUS, '53,00'), 53)
  const meal = (over: Partial<AiSuggestion> = {}) =>
    ai({ cost_account_id: BESPRECHUNG.id, title: 'Gasthaus Muster', category: 'Bewirtung', ...over })

  test('a restaurant without a receipt → 0 % „Keine Vorsteuer“, Beleg required, its note before the Bewirtung one', () => {
    const r = guard(meal(), mealTx, null, { state: 'none' })
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.requires_invoice, r.certainty], [KEINE_VST.id, 0, true, 'niedrig'])
    assert.equal(r.reasoning, `${RESTAURANT_NO_RECEIPT_NOTE} ${BEWIRTUNG} ${MODEL}`)
    // With the receipt read and its VAT lines on it (the reclassify route): left to the model
    const read = guard(meal({ deductibility_amount_percent: 50, deductible_share: 0.5 }), mealTx, null,
      { state: 'read', vatLines: [{ vat_percent: 10 }, { vat_percent: 20 }], isRestaurant: true })
    assert.deepEqual([read.purchasetax_account_id, read.tax_percent, read.certainty, read.reasoning], [VST_INLAND.id, 20, 'hoch', MODEL])
    // A receipt read without any VAT on it: R3
    assert.ok(guard(meal(), mealTx, 'Gasthaus Muster\nSumme 53,00 €', { state: 'read' }).reasoning.startsWith('⚠ Restaurant, aber auf dem Beleg keine USt gefunden'))
  })

  // D21 (16 Dec 2026): a restaurant paid from the business account is a Besprechung, never a
  // Privatentnahme — the made-up Musterwirt, paid by card
  const WIRT = 'MUSTERWIRT - ASIAN KITCHEN\\WIEN\\1030'
  const wirtTx = debit(WIRT, cardText(WIRT, '36,00'), 36)
  // Claude's private guess as rule 1 gives it
  const privateMeal = (over: Partial<AiSuggestion> = {}) => ai({
    cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'Privatentnahme', category: 'Privatentnahme',
    requires_invoice: false, certainty: 'niedrig', uncertain: ['accounts', 'ba', 'private'], ...over,
  })
  const MEAL_NOTE = businessMealNote('Besprechungskosten', 'Privatentnahmen (allgemein)')
  const BEWIRTUNG_K = { id: 713, name: 'Bewirtungskosten', purchasetaxaccounts: link(VST_INLAND, KEINE_VST, RUECK_EU, RUECK_DL) }
  const withBewirtung = { ...lists, cost_accounts: [...lists.cost_accounts, BEWIRTUNG_K] }

  test('D21: a restaurant the receipt reader read, Claude said private → „Besprechungskosten“, „Bewirtung“, BA Betrag 50 %, Beleg needed, one note — booked with BA Betrag 50 and BA USt 100', () => {
    const r = guard(privateMeal(), wirtTx, null, readReceipt({ isRestaurant: true, vatLines: [{ vat_percent: 10 }, { vat_percent: 20 }] }))
    assert.deepEqual(
      [r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.deductibility_amount_percent, r.deductible_share, r.category, r.title, r.requires_invoice, r.certainty, r.uncertain],
      [BESPRECHUNG.id, KEINE_VST.id, 0, 50, 0.5, 'Bewirtung', 'MUSTERWIRT - ASIAN KITCHEN', true, 'niedrig', ['accounts']])
    // No private note: the title and the Steuerkonto are a business meal's now
    assert.equal(r.reasoning, `${MEAL_NOTE}${BUSINESS_MEAL_VAT_NOTE} ${MODEL}`)
    const row = { transaction: wirtTx, vendor: null, confidence: 0, title: r.title, status: 'needs_review', ai_suggested: r } as MatchedTransaction
    const line = buildExpenseBookingPayload(row, {}, payloadContext(lists)).amounts[0]
    assert.deepEqual([line.costaccount, line.purchasetaxaccount, line.tax_percent, line.deductibility_amount_percent, line.deductibility_tax_percent],
      [BESPRECHUNG.id, KEINE_VST.id, '0.00', '50.00', '100.00'])
  })
  test('D21 without a Beleg: Claude’s „Bewirtung“ on „Privatentnahmen“ → „Besprechungskosten“ at „Keine Vorsteuer“ 0 %, the restaurant’s „ohne Beleg“ note before the meal’s', () => {
    const r = guard(privateMeal({ category: 'Bewirtung' }), wirtTx, null, { state: 'none' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.deductibility_amount_percent, r.requires_invoice],
      [BESPRECHUNG.id, KEINE_VST.id, 0, 50, true])
    assert.equal(r.reasoning, `${RESTAURANT_NO_RECEIPT_NOTE} ${MEAL_NOTE} ${MODEL}`)
  })
  test('D21 abroad: a Munich restaurant Claude called private, German VAT on the receipt → „Besprechungskosten“, still 0 % on „Keine Vorsteuer“ (REGEL 0c), country DE', () => {
    const MUENCHEN_WIRT = 'MUSTERWIRT\\MUENCHEN'
    const r = guard(privateMeal({ country: 'DE', supplier_region: 'EU' }), debit(MUENCHEN_WIRT, cardText(MUENCHEN_WIRT, '53,00'), 53), null,
      readReceipt({ isRestaurant: true, vatin: 'DE123456789', vatLines: [{ vat_percent: 7 }, { vat_percent: 19 }] }))
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.deductibility_amount_percent, r.country],
      [BESPRECHUNG.id, KEINE_VST.id, 0, 50, 'DE'])
    assert.equal(r.reasoning, `${MEAL_NOTE} ${MODEL}`)
  })
  test('D21: Claude’s meal on „Bewirtungskosten“ → „Besprechungskosten“ where the year’s books have it, with or without the reader’s restaurant, BA USt 100; kept where they don’t', () => {
    const row = meal({ cost_account_id: BEWIRTUNG_K.id, tax_percent: 10, deductibility_amount_percent: 50, deductible_share: 0.5 })
    const MOVE = besprechungMoveNote('Bewirtungskosten', 'Besprechungskosten', 'Privatentnahmen (allgemein)')
    for (const receipt of [readReceipt({ isRestaurant: true, vatLines: [{ vat_percent: 10 }, { vat_percent: 20 }] }), readReceipt({ vatLines: [{ vat_percent: 10 }, { vat_percent: 20 }] })]) {
      const facts = classifierFacts({ transaction: wirtTx, invoiceText: null, receipt })
      const r = applyGuards(row, withBewirtung, facts)
      assert.equal(r.cost_account_id, BESPRECHUNG.id)
      assert.equal(r.reasoning, `${MOVE} ${MODEL}`)
      const line = buildExpenseBookingPayload({ transaction: wirtTx, vendor: null, confidence: 0, title: r.title, status: 'needs_review', ai_suggested: r } as MatchedTransaction,
        {}, payloadContext(withBewirtung)).amounts[0]
      assert.deepEqual([line.costaccount, line.deductibility_amount_percent, line.deductibility_tax_percent], [BESPRECHUNG.id, '50.00', '100.00'])
      const noBesprechung = { ...withBewirtung, cost_accounts: withBewirtung.cost_accounts.filter(a => a.id !== BESPRECHUNG.id) }
      const kept = applyGuards(row, noBesprechung, facts)
      assert.deepEqual([kept.cost_account_id, kept.reasoning], [BEWIRTUNG_K.id, MODEL])
    }
  })
  test('D21 moves Claude’s own „Bewirtung“ on „Bewirtungskosten“ without a Beleg (the Probelauf’s answer: „Bewirtungskosten“, „Bewirtung“, 50 %) to „Besprechungskosten“, its note naming a Bewirtung, not a restaurant; the restaurant’s „ohne Beleg“ note stays its own', () => {
    const row = meal({ cost_account_id: BEWIRTUNG_K.id, title: 'Musterwirt', deductibility_amount_percent: 50, deductible_share: 0.5 })
    const r = applyGuards(row, withBewirtung, classifierFacts({ transaction: wirtTx, invoiceText: null, receipt: lineReceiptOf({ receipt_path: null }).facts }))
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.deductibility_amount_percent, r.requires_invoice], [BESPRECHUNG.id, KEINE_VST.id, 0, 50, true])
    assert.equal(r.reasoning, `${RESTAURANT_NO_RECEIPT_NOTE} ${besprechungMoveNote('Bewirtungskosten', 'Besprechungskosten', 'Privatentnahmen (allgemein)')} ${MODEL}`)
    assert.equal(besprechungMoveNote('Bewirtungskosten', 'Besprechungskosten', 'Privatentnahmen (allgemein)'), '⚠ Bewirtung als Besprechung vorgeschlagen (D21): Steuerkonto „Bewirtungskosten“ → „Besprechungskosten“. War es privat? Dann „Privatentnahmen (allgemein)“ wählen.')
    // A supermarket's food for a meeting, as Claude booked it: moved, nothing calls it a restaurant
    const MARKT = 'MUSTERMARKT 1234\\WIEN'
    const markt = applyGuards(meal({ cost_account_id: BEWIRTUNG_K.id, title: 'Mustermarkt – Besprechung', deductibility_amount_percent: 50, deductible_share: 0.5 }), withBewirtung,
      classifierFacts({ transaction: debit(MARKT, cardText(MARKT, '24,00'), 24), invoiceText: 'Mustermarkt\nBrötchen 20,00 €\nUSt 10 % 2,00 €\nSumme 24,00 €', receipt: readReceipt({ vatLines: [{ vat_percent: 10 }] }) }))
    assert.deepEqual([markt.cost_account_id, markt.reasoning], [BESPRECHUNG.id, `${besprechungMoveNote('Bewirtungskosten', 'Besprechungskosten', 'Privatentnahmen (allgemein)')} ${MODEL}`])
    // A supermarket's non-meal: unchanged
    const paper = ai({ title: 'Mustermarkt – Druckerpapier', category: 'Büro' })
    const office = applyGuards(paper, withBewirtung, classifierFacts({ transaction: debit(MARKT, cardText(MARKT, '24,00'), 24), invoiceText: null, receipt: { state: 'none' } }))
    assert.deepEqual([office.cost_account_id, office.reasoning], [MATERIAL.id, MODEL])
  })
  test('D21 never undoes the owner’s own choice: the moved meal books the Steuerkonto the owner set („Bewirtungskosten“, „Privatentnahmen (allgemein)“), and a Buchungsregel’s', () => {
    const r = applyGuards(meal({ cost_account_id: BEWIRTUNG_K.id, deductibility_amount_percent: 50, deductible_share: 0.5 }), withBewirtung,
      classifierFacts({ transaction: wirtTx, invoiceText: null, receipt: { state: 'none' } }))
    assert.equal(r.cost_account_id, BESPRECHUNG.id)
    const row = { transaction: wirtTx, vendor: null, confidence: 0, title: r.title, status: 'needs_review', ai_suggested: r } as MatchedTransaction
    const ctx = payloadContext(withBewirtung)
    const book = (ov: Record<string, string>, m: MatchedTransaction = row) => buildExpenseBookingPayload(m, ov, ctx).amounts[0]
    assert.equal(book({}).costaccount, BESPRECHUNG.id)
    assert.equal(book({ cost_account_id: String(BEWIRTUNG_K.id) }).costaccount, BEWIRTUNG_K.id)
    const privat = book({ cost_account_id: String(PRIVAT.id) })
    assert.deepEqual([privat.costaccount, privat.deductibility_amount_percent, privat.deductibility_tax_percent], [PRIVAT.id, '0.00', '0.00'])
    const rule: Vendor = {
      id: 'r1', name: 'Musterwirt', match_strings: ['MUSTERWIRT'], email_sender: '', cost_account_id: BEWIRTUNG_K.id, purchasetax_account_id: KEINE_VST.id,
      bank_account_id: 1, tax_percent: 0, deductibility_tax_percent: 100, deductibility_amount_percent: 50, country: '', vatin: '', title_template: 'Musterwirt',
      category: 'Bewirtung', active: true, amount_min: null, amount_max: null, invoice_address_match: '', email_body_keywords: [], notes_template: '', skip_invoice_search: false,
    }
    assert.equal(book({}, { ...row, vendor: rule }).costaccount, BEWIRTUNG_K.id)
  })
  test('D21’s guard needs a sign of the meal in the answer: Claude’s plain „Privatentnahme“ at a restaurant without a Beleg (the 16 Dec Probelauf’s answer) stays the private checks’ — Mado reads no restaurant from the bank text, so the prompt’s rule 7 carries that case', () => {
    const r = guard(privateMeal(), wirtTx, null, lineReceiptOf({ receipt_path: null }).facts)
    assert.deepEqual([r.cost_account_id, r.category, r.deductibility_amount_percent, r.requires_invoice, r.uncertain],
      [PRIVAT.id, 'Privatentnahme', 100, false, ['accounts', 'ba', 'private']])
    assert.equal(r.reasoning, `${PRIVATE_GUESS_NOTE} ${MODEL}`)
  })
  test('D21 abroad, Claude’s private „Bewirtung“ still saying Austria: a Munich or a Paris receipt read with its UID → „Besprechungskosten“ at 0 % „Keine Vorsteuer“, and no note to enter its foreign VAT on „Vorsteuer Inland“', () => {
    for (const [payee, vatin, rates] of [['MUSTERWIRT\\MUENCHEN', 'DE123456789', [7, 19]], ['BISTROT MUSTER\\PARIS', 'FR12345678901', [10, 20]]] as const) {
      const r = guard(privateMeal({ category: 'Bewirtung' }), debit(payee, cardText(payee, '53,00'), 53), null,
        readReceipt({ vatin, vatLines: rates.map(vat_percent => ({ vat_percent })) }))
      assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent], [BESPRECHUNG.id, KEINE_VST.id, 0], payee)
      assert.equal(r.reasoning, `${MEAL_NOTE} ${MODEL}`, payee)
    }
  })
  test('D21 leaves what is no meal alone: Claude’s „Bewirtung“ at a petrol station stays the car verdict’s Privatentnahme, a private guess to the owner’s own account stays asked about', () => {
    const omv = applyGuards(meal({ cost_account_id: BEWIRTUNG_K.id, title: 'OMV Bistro' }), withBewirtung, classifierFacts({ transaction: omvTx, invoiceText: null, receipt: { state: 'none' } }))
    assert.deepEqual([omv.cost_account_id, omv.category], [PRIVAT.id, 'Privatentnahme'])
    assert.doesNotMatch(omv.reasoning, /Besprechung/)
    // Claude's private „Bewirtung“ paid to an account in the owner's name: no meal, the own-account
    // question (and the Bewirtung check on Claude's 100 %)
    const toFirm = 'Abbuchung Echtzeitüberweisung FE/900001034|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann e.U.|Private Auszahlung'
    const own = applyGuards(privateMeal({ category: 'Bewirtung' }), lists, { bankText: toFirm })
    assert.deepEqual([own.cost_account_id, own.reasoning], [PRIVAT.id, `${ownAccountNote('Konrad Testmann e.U.')} ${BEWIRTUNG} ${MODEL}`])
    // An own transfer (booked by the fixed rule; should one reach the chain): no meal either
    const transfer = applyGuards(privateMeal({ category: 'Bewirtung' }), lists, { bankText: wirtTx.reference, ownTransfer: true })
    assert.equal(transfer.cost_account_id, PRIVAT.id)
    assert.doesNotMatch(transfer.reasoning, /Besprechung/)
    // Claude's own Privatentnahme with nothing that says restaurant: still the private checks'
    const shop = guard(privateMeal({ title: 'Privatentnahme – Muster Spielwaren' }), debit('MUSTER SPIELWAREN\\WIEN', cardText('MUSTER SPIELWAREN\\WIEN', '36,00'), 36), null, { state: 'none' })
    assert.deepEqual([shop.cost_account_id, shop.reasoning], [PRIVAT.id, `${PRIVATE_GUESS_NOTE} ${MODEL}`])
  })
  test('D21 (b) leaves the owner’s own accounts alone too: Claude’s business „Bewirtung“ on „Bewirtungskosten“ paid to an account in the owner’s name, or an own transfer, is not moved to „Besprechungskosten“', () => {
    const row = meal({ cost_account_id: BEWIRTUNG_K.id, deductibility_amount_percent: 50, deductible_share: 0.5 })
    const toFirm = 'Abbuchung Echtzeitüberweisung FE/900001034|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann e.U.|Private Auszahlung'
    const own = applyGuards(row, withBewirtung, { bankText: toFirm })
    assert.deepEqual([own.cost_account_id, own.reasoning], [BEWIRTUNG_K.id, `${ownAccountNote('Konrad Testmann e.U.')} ${MODEL}`])
    const transfer = applyGuards(row, withBewirtung, { bankText: wirtTx.reference, ownTransfer: true })
    assert.equal(transfer.cost_account_id, BEWIRTUNG_K.id)
    assert.doesNotMatch(transfer.reasoning, /Besprechung|D21/)
    // The same row to the Musterwirt: moved
    assert.equal(applyGuards(row, withBewirtung, { bankText: wirtTx.reference }).cost_account_id, BESPRECHUNG.id)
  })

  // „PAYPAL *INTERNETBS“ 40,65 = 39,27 for the domain + 1,38 bank SPESEN
  const internetbsTx = debit('PAYPAL *INTERNETBS',
    'Bezahlung Karte                              MC/900001005|E-COMM        40,65 826 K002 02.06. 08:08|PAYPAL *INTERNETBS|SPESEN: 1,38',
    40.65, { fee: 1.38, net_amount: 39.27 })

  test('a PayPal purchase guessed as PayPal’s fee → the processor note with the Spesen sentence, Beleg required, the accounts kept', () => {
    const row = ai({ cost_account_id: GELD.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'PayPal Gebühren', category: 'Sonstiges' })
    const r = guard(row, internetbsTx, null, { state: 'none' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.requires_invoice, r.certainty], [GELD.id, KEINE_VST.id, 0, true, 'niedrig'])
    assert.equal(r.reasoning, `${P1('INTERNETBS', '; Rechnung anhängen. Die Bankspesen (1,38 €) bleiben eine eigene Zeile mit 0 %.')} ${MODEL}`)
  })

  test('the order of the ⚠ notes: the last step reads first — processor, asset, then the ATU number', () => {
    const SHOP = 'PAYPAL *MUSTERSHOP'
    const r = guard(
      ai({ cost_account_id: BGA.id, purchasetax_account_id: IG_ERWERB_LIEF.id, country: 'LU', supplier_region: 'EU', vatin: 'LU12345678', title: 'PayPal Gebühren', category: 'Hardware' }),
      debit(SHOP, cardText(SHOP, '381,90'), 381.9), 'Mustershop GmbH\nUSt-IdNr. ATU87654321\nLampe 318,25 €\nUSt 20 % 63,65 €\nGesamt 381,90 €', { vatin: 'ATU87654321', state: 'read' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.country], [GWG.id, VST_INLAND.id, 20, ''])
    assert.equal(r.reasoning, `${P1('MUSTERSHOP', '.')} ${A1} ${U1('„IG Erwerb von Lieferungen“', 'ATU87654321')} ${MODEL}`)
  })
  test('the order of the ⚠ notes: the asset note before a Vorsteuerkonto correction or a region conflict on the same row', () => {
    const LAMP = 'MUSTER LEUCHTEN\\WIEN'
    const lampTx = debit(LAMP, cardText(LAMP, '381,90'), 381.9)
    const lamp = (over: Partial<AiSuggestion>) => ai({ cost_account_id: BGA.id, title: 'Muster Leuchten – Lampe', category: 'Hardware', ...over })
    // The sales side's „Umsatzsteuer Inland“ → „Vorsteuer Inland“ (7.), then the switch to GWG (10.) on that account and rate
    const sales = guard(lamp({ purchasetax_account_id: UST_INLAND.id }), lampTx, null, { state: 'none' })
    assert.deepEqual([sales.cost_account_id, sales.purchasetax_account_id, sales.tax_percent, sales.certainty], [GWG.id, VST_INLAND.id, 20, 'niedrig'])
    assert.equal(sales.reasoning, `${A1} ⚠ Vorsteuerkonto „Umsatzsteuer Inland“ → „Vorsteuer Inland“: ein Ausgangskonto (eigene Verkäufe) ist für eine Ausgabe falsch; 20 % österreichische USt. ${MODEL}`)
    // An Austrian supplier on IG Erwerb: the region conflict, then the switch counting the amount paid
    const ig = guard(lamp({ purchasetax_account_id: IG_ERWERB_LIEF.id, vatin: 'DE123456789' }), lampTx, null, { state: 'none' })
    assert.equal(ig.cost_account_id, GWG.id)
    assert.equal(ig.reasoning, [
      '⚠ Anlagenkonto „Betriebs- und Geschäftsausstattung“ → „Geringwertige WG (Betriebsausgabe)“: Anschaffungskosten 381,90 €, bis 1.000 € sofort absetzbar (auf dem Anlagenkonto setzt bookamat nichts sofort ab). Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.',
      '⚠ Widerspruch: Lieferant österreichisch (Inland), aber Vorsteuerkonto „IG Erwerb von Lieferungen" — Konto und Lieferantenregion passen nicht zusammen, bitte manuell prüfen.',
      MODEL,
    ].join(' '))
  })
  test('TAX-05: an Anlage over 1.000 € with the model’s BA Betrag 0 — the share becomes 100 %, so bookamat books BA USt 100 and, by the lock, BA Betrag 0', () => {
    const FOTO = 'FOTOHAUS MUSTER\\WIEN'
    const fotoTx = debit(FOTO, cardText(FOTO, '1.440,00'), 1440)
    const r = guard(ai({ cost_account_id: BGA.id, deductibility_amount_percent: 0, deductible_share: 0, title: 'Fotohaus – Kamera', category: 'Hardware' }), fotoTx, null, { state: 'none' })
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.deductibility_amount_percent, r.deductible_share, r.certainty], [BGA.id, VST_INLAND.id, 100, 1, 'niedrig'])
    assert.ok(r.reasoning.startsWith('⚠ Anlage über 1.000 € (Anschaffungskosten 1.200,00 €)'), r.reasoning)
    const row = { transaction: fotoTx, vendor: null, confidence: 0, title: r.title, status: 'needs_review', ai_suggested: r } as MatchedTransaction
    const line = buildExpenseBookingPayload(row, {}, payloadContext(lists)).amounts[0]
    assert.deepEqual([line.purchasetaxaccount, line.tax_percent, line.deductibility_tax_percent, line.deductibility_amount_percent], [VST_INLAND.id, '20.00', '100.00', '0.00'])
  })
  test('the order of the ⚠ notes: own UID before the restaurant, the Bewirtung and an unknown Steuerkonto; the missing UID first of all', () => {
    const r = guard(meal({ cost_account_id: 999, vatin: OWN_VATIN }), mealTx, null, { state: 'none' })
    assert.equal(r.reasoning, [
      `⚠ UID „${OWN_VATIN}“ ist die eigene UID oder unvollständig — nicht als Lieferanten-UID übernommen.`,
      RESTAURANT_NO_RECEIPT_NOTE, BEWIRTUNG,
      '⚠ Steuerkonto-ID 999 gibt es in bookamat nicht — bitte Steuerkonto wählen.', MODEL,
    ].join(' '))
    const ig = applyGuards(ai({ cost_account_id: LIZENZ.id, purchasetax_account_id: IG_ERWERB_LEIST.id, country: 'DE', supplier_region: 'EU', vatin: OWN_VATIN }), lists, {})
    assert.ok(ig.reasoning.startsWith('⚠ UID-Nummer fehlt — „IG Erwerb von Leistungen" ist ein innergemeinschaftlicher Erwerb'), ig.reasoning)
    assert.equal(noteCount(ig), 2)
    assert.equal(ig.vatin, '')
  })

  test('every result carries vorsteuer_checked: flagged or not, any Steuerkonto, any facts; the input is never changed', () => {
    const rows: [AiSuggestion, Parameters<typeof applyGuards>[2]][] = [
      [ai(), {}],
      [ai({ cost_account_id: 999 }), {}],
      [ai({ cost_account_id: 0 }), { foreignVat: true }],
      [ai({ title: 'Privatentnahme', category: 'Privatentnahme', cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), { bankText: 'X' }],
      [hertz({ purchasetax_account_id: DL_LEISTUNGEN.id }), classifierFacts({ transaction: hertzTx, invoiceText: hertzInvoice, receipt: { state: 'read' } })],
      [meal(), classifierFacts({ transaction: mealTx, invoiceText: null, receipt: { state: 'none' } })],
    ]
    for (const [row, facts] of rows) {
      const copy = JSON.parse(JSON.stringify(row))
      assert.equal(applyGuards(row, lists, facts).vorsteuer_checked, true, row.title)
      assert.deepEqual(row, copy, 'the input is not changed in place')
    }
    // A row no guard touches: hoch, its reasoning, the marker
    const clean = applyGuards(ai(), lists, classifierFacts({ transaction: debit('MUSTER GMBH', 'MUSTER GMBH', 120), invoiceText: null, receipt: { state: 'none' } }))
    assert.deepEqual([clean.certainty, clean.reasoning, clean.vorsteuer_checked], ['hoch', MODEL, true])
  })

  // Mado: in place of Bookmatic's pin of applyGuards' source (classifier-wiring.test.ts), the
  // order of its 14 steps, and of Mado's 0. before them (D21), proven by what they do. Each test
  // runs a row on which two neighbouring steps both act, and its outcome holds only in this order:
  // a step's note goes first (flagWith), so the later step's note reads first, or one step reads
  // what the other left. (9.) and (10.) are alternatives: an own account is asked instead of the
  // private checks.
  describe('the order of the 14 steps, proven by what they do', () => {
    const STEUERKONTO_999 = '⚠ Steuerkonto-ID 999 gibt es in bookamat nicht — bitte Steuerkonto wählen.'
    const OWN_UID = `⚠ UID „${OWN_VATIN}“ ist die eigene UID oder unvollständig — nicht als Lieferanten-UID übernommen.`
    const FOREIGN_DE = '⚠ Ausländischer Beleg (DE) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.'
    const HINT_DE = '⚠ Lieferantensitz weicht ab: hinterlegt „DE", KI erkannte „AT" — Firmen führen oft mehrere UIDs; Land und Vorsteuerkonto bitte prüfen (bei AT-Sitz i.d.R. Inlandsumsatz).'
    const HINT_AT = '⚠ Lieferantensitz weicht ab: hinterlegt „AT", KI erkannte „DE" — Firmen führen oft mehrere UIDs; Land und Vorsteuerkonto bitte prüfen (bei AT-Sitz i.d.R. Inlandsumsatz).'
    const WIDERSPRUCH_EU = '⚠ Widerspruch: Lieferant EU, aber Vorsteuerkonto „Vorsteuer Inland" — Konto und Lieferantenregion passen nicht zusammen, bitte manuell prüfen.'
    const gasthausText = 'Gasthaus Muster, Wien\nUSt-IdNr. ATU87654321\nSpeisen und Getränke 44,17 €\nUSt 20 % 8,83 €\nSumme 53,00 €'
    const MUENCHEN = 'GASTHAUS MUSTER\\MUENCHEN'

    test('0. (D21) before 1., 2. and 5.: Claude’s private „Bewirtung“ on an unknown Steuerkonto at 100 % gets „Besprechungskosten“ at 50 % first — no Steuerkonto or Bewirtung note — and the restaurant verdict, which skips a private row, then sets its tax', () => {
      const r = guard(meal({ cost_account_id: 999, title: 'Privatentnahme' }), mealTx, null, { state: 'none' })
      assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.deductibility_amount_percent, r.title],
        [BESPRECHUNG.id, KEINE_VST.id, 0, 50, 'GASTHAUS MUSTER'])
      assert.equal(r.reasoning, `${RESTAURANT_NO_RECEIPT_NOTE} ${MEAL_NOTE} ${MODEL}`)
    })
    test('1. before 2.: the Bewirtung note reads before the unknown Steuerkonto’s', () => {
      const r = guard(meal({ cost_account_id: 999 }), mealTx, gasthausText, { state: 'read' })
      assert.equal(r.reasoning, `${BEWIRTUNG} ${STEUERKONTO_999} ${MODEL}`)
    })
    test('2. before 3.: the ATU number’s switch (U1) reads before the Bewirtung note', () => {
      const r = guard(meal({ purchasetax_account_id: RUECK_EU.id, vatin: 'ATU87654321' }), mealTx, gasthausText, { state: 'read' })
      assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country], [VST_INLAND.id, 20, ''])
      assert.equal(r.reasoning, `${U1('„Vorsteuer Rückforderung EU“', 'ATU87654321')} ${BEWIRTUNG} ${MODEL}`)
    })
    test('3. before 4.: the UID’s country (U4) first, then foreign VAT under that UID (OSS); an ATU supplier’s VAT is never foreign', () => {
      const pl = guard(ai({ country: 'DE', supplier_region: 'EU', vatin: 'PL1234567890', title: 'Muster Sp. z o.o. – Lampe', category: 'Hardware' }),
        amazonTx, invoice('Muster Sp. z o.o., Warszawa', 'PL1234567890', 'USt 20 % 3,98 €'), { vatin: 'PL1234567890', state: 'read' })
      assert.equal(pl.reasoning, `${OSS('PL1234567890')} ${U4('DE', 'PL', 'PL1234567890')} ${MODEL}`)
      const atu = guard(amazonRow({ purchasetax_account_id: KEINE_VST.id }), amazonTx, amazonInvoice, { vatin: 'ATU73569248', state: 'read' })
      assert.doesNotMatch(atu.reasoning, /Ausländischer Beleg|ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %/)
    })
    test('4. before 5.: a meal abroad the model says shows foreign VAT is zeroed by the foreign-VAT verdict, so the restaurant verdict has nothing left to say', () => {
      const tx = debit(MUENCHEN, cardText(MUENCHEN, '53,00'), 53)
      const row = meal({ country: 'DE', supplier_region: 'EU', tax_percent: 19 })
      const r = applyGuards(row, lists, classifierFacts({ transaction: tx, invoiceText: null, receipt: { state: 'none' }, modelForeignVat: true }))
      assert.deepEqual([r.purchasetax_account_id, r.tax_percent], [KEINE_VST.id, 0])
      assert.equal(r.reasoning, `${FOREIGN_DE} ${BEWIRTUNG} ${MODEL}`)
    })
    test('5. before 6.: a „Bewirtung“ at a petrol station — the restaurant note, then the car verdict makes it a Privatentnahme', () => {
      const r = guard(meal({ title: 'OMV Bistro' }), omvTx, null, { state: 'none' })
      assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.category, r.requires_invoice], [PRIVAT.id, KEINE_VST.id, 0, 'Privatentnahme', false])
      assert.equal(r.reasoning, `${KM1} ${RESTAURANT_NO_RECEIPT_NOTE} ${BEWIRTUNG} ${MODEL}`)
    })
    test('6. before 7.: the Vorsteuerkonto checks read the Steuerkonto the car verdict moved the row to — „Keine Vorsteuer“ is not removed from „Mobilität“ first', () => {
      const SHARE = 'SHARE NOW\\WIEN'
      const r = guard(ai({ cost_account_id: MOBIL.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'Share Now Fahrt', category: 'Reise' }),
        debit(SHARE, cardText(SHARE, '18,90'), 18.9), null, { state: 'none' })
      assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent], [REISE.id, KEINE_VST.id, 0])
      assert.equal(r.reasoning, `${KR1} Steuerkonto „Mobilität“ → „Reisekosten (Fahrtkosten)“. ${MODEL}`)
    })
    test('7. before 8.: the vendor hint’s seat reads before the region conflict', () => {
      const r = guard(nuki({ country: 'DE', supplier_region: 'EU' }), nukiTx, nukiInvoice, { vatin: 'DE123456789', state: 'read' }, '')
      assert.equal(r.reasoning, `${HINT_AT} ${WIDERSPRUCH_EU} ${MODEL}`)
    })
    test('8. before 9.: the owner’s own account reads before the vendor hint’s seat', () => {
      const toFirm = 'Abbuchung Echtzeitüberweisung FE/900001034|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann e.U.|Private Auszahlung'
      const r = applyGuards(ai({ title: 'Umbuchung' }), lists, { bankText: toFirm, hintCountry: 'DE' })
      assert.equal(r.reasoning, `${ownAccountNote('Konrad Testmann e.U.')} ${HINT_DE} ${MODEL}`)
    })
    test('9. instead of 10.: an own account is asked, and the private checks say nothing more', () => {
      const toFirm = 'Abbuchung Echtzeitüberweisung FE/900001034|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann e.U.|Private Auszahlung'
      const r = applyGuards(ai({ title: 'Privatentnahme', category: 'Privatentnahme', cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, { bankText: toFirm })
      assert.equal(r.reasoning, `${ownAccountNote('Konrad Testmann e.U.')} ${MODEL}`)
    })
    test('10. before 11.: the asset switch reads before the owner’s name in the text', () => {
      const r = applyGuards(ai({ cost_account_id: BGA.id, title: 'Muster Versicherung', category: 'Hardware' }), lists, { bankText: POLICY, amount: 381.9 })
      assert.equal(r.cost_account_id, GWG.id)
      assert.equal(r.reasoning, `${A1} ${OWNER_NAME_NOTE} ${MODEL}`)
    })
    test('11. before 12.: the processor note reads before the asset switch', () => {
      const SHOP = 'PAYPAL *MUSTERSHOP'
      const r = guard(ai({ cost_account_id: BGA.id, title: 'PayPal Gebühren', category: 'Hardware' }), debit(SHOP, cardText(SHOP, '381,90'), 381.9), null, { state: 'none' })
      assert.equal(r.cost_account_id, GWG.id)
      assert.equal(r.reasoning, `${P1('MUSTERSHOP', '; Rechnung anhängen.')} ${A1} ${MODEL}`)
    })
    test('12. before 13.: the owner’s own UID dropped reads before the processor note', () => {
      const row = ai({ cost_account_id: GELD.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'PayPal Gebühren', category: 'Sonstiges', vatin: OWN_VATIN })
      const r = guard(row, internetbsTx, null, { state: 'none' })
      assert.equal(r.reasoning, `${OWN_UID} ${P1('INTERNETBS', '; Rechnung anhängen. Die Bankspesen (1,38 €) bleiben eine eigene Zeile mit 0 %.')} ${MODEL}`)
    })
    test('13. before 14.: an IG Erwerb whose only UID was the owner’s own is left without one — and said', () => {
      const r = applyGuards(ai({ cost_account_id: LIZENZ.id, purchasetax_account_id: IG_ERWERB_LEIST.id, country: 'DE', supplier_region: 'EU', vatin: OWN_VATIN }), lists, {})
      assert.equal(r.vatin, '')
      assert.equal(r.reasoning, `⚠ UID-Nummer fehlt — „IG Erwerb von Leistungen" ist ein innergemeinschaftlicher Erwerb, dafür verlangt bookamat die UID des Lieferanten. Ohne sie schlägt die Buchung fehl. ${OWN_UID} ${MODEL}`)
    })
  })
})

// Ported from Bookmatic main's classifier-wiring.test.ts (its receipt attached by hand aside):
// the facts the chain reads, as the classifier builds them for a row
describe('classifierFacts — what the guards know beyond the model’s answer (job1 § 1)', () => {
  // A card purchase through PayPal with the bank's SPESEN (synthetic, easybank's layout)
  const col1 = 'Bezahlung Karte                              MC/900001005|E-COMM        40,65 826 K002 02.06. 08:08|PAYPAL *MUSTERSHOP|SPESEN: 1,38'
  const tx: EasybankTransaction = {
    date: '2026-06-02', counterparty: 'PAYPAL *MUSTERSHOP', amount: 40.65, fee: 1.38, net_amount: 39.27,
    type: 'expense', currency: 'EUR', reference: 'PAYPAL *MUSTERSHOP 40,65', raw: { col1 },
  }
  // Its invoice: the seller's ATU number, the owner's own UID as the buyer's, 20 % VAT
  const text = `Mustershop GmbH, Wien\nUSt-IdNr. ATU87654321\nRechnung an: Muster, UID ${OWN_VATIN}\nNetto 32,73 €\nUSt 20 % 6,54 €\nGesamt 39,27 €`

  test('the bank line: the goods amount without the bank’s SPESEN, the SPESEN, CSV column 1, the counterparty', () => {
    const f = classifierFacts({ transaction: tx })
    assert.deepEqual([f.amount, f.fee, f.bankText, f.counterparty, f.ownTransfer], [39.27, 1.38, col1, 'PAYPAL *MUSTERSHOP', false])
    // Without SPESEN the amount; without column 1 the reference
    const plain = classifierFacts({ transaction: { ...tx, fee: undefined, net_amount: undefined, raw: {} } })
    assert.deepEqual([plain.amount, plain.fee, plain.bankText], [40.65, undefined, 'PAYPAL *MUSTERSHOP 40,65'])
  })
  test('the receipt: read with receipt text, none without; the caller’s state wins', () => {
    assert.equal(classifierFacts({ transaction: tx, invoiceText: text }).receipt, 'read')
    assert.equal(classifierFacts({ transaction: tx }).receipt, 'none')
    assert.equal(classifierFacts({ transaction: tx, invoiceText: null, receipt: { state: 'unread' } }).receipt, 'unread')
  })
  test('VAT shown and its rates, the seller’s UID as read, the one other ATU number in the text — never the owner’s own', () => {
    const f = classifierFacts({ transaction: tx, invoiceText: text, receipt: { vatin: 'ATU87654321', state: 'read' } })
    assert.deepEqual([f.vatShown, f.vatRates, f.receiptVatin, f.textAtu], [true, [20], 'ATU87654321', 'ATU87654321'])
    // The reader's VAT lines
    const lines = classifierFacts({ transaction: tx, receipt: { vatLines: [{ vat_percent: 10 }, { vat_percent: 20 }], state: 'read' } })
    assert.deepEqual([lines.vatShown, lines.vatRates, lines.receiptVatin], [true, [10, 20], null])
    // The model's foreign_vat counts as VAT shown, as JSON true or the string
    for (const v of [true, 'true']) assert.equal(classifierFacts({ transaction: tx, modelForeignVat: v }).vatShown, true)
    assert.equal(classifierFacts({ transaction: tx, modelForeignVat: false }).vatShown, false)
    assert.equal(classifierFacts({ transaction: tx, invoiceText: `Rechnung an: UID ${OWN_VATIN}` }).textAtu, '')
  })
  test('the seller’s country as the reader read it (a receipt attached by hand); Analyse’s PDFs give none', () => {
    assert.equal(classifierFacts({ transaction: tx, receipt: { country: 'AT', state: 'read' } }).receiptCountry, 'AT')
    assert.equal(classifierFacts({ transaction: tx, invoiceText: text, receipt: { vatin: 'ATU87654321', state: 'read' } }).receiptCountry, undefined)
    assert.equal(classifierFacts({ transaction: tx }).receiptCountry, undefined)
  })
  test('restaurant and car cost from the reader; the car cost only from a receipt it read', () => {
    assert.equal(classifierFacts({ transaction: tx, receipt: { isRestaurant: true, state: 'read' } }).isRestaurant, true)
    assert.equal(classifierFacts({ transaction: tx, receipt: { carCost: 'running', state: 'read' } }).carCost, 'running')
    assert.equal(classifierFacts({ transaction: tx, receipt: { carCost: null, state: 'read' } }).carCost, null)
    assert.equal(classifierFacts({ transaction: tx, receipt: { carCost: null, state: 'unread' } }).carCost, undefined)
    assert.equal(classifierFacts({ transaction: tx }).carCost, undefined)
  })
  test('the vendor hint: its country, \'\' for Austria; no hint: undefined', () => {
    assert.equal(classifierFacts({ transaction: tx, hintCountry: '' }).hintCountry, '')
    assert.equal(classifierFacts({ transaction: tx, hintCountry: 'PT' }).hintCountry, 'PT')
    assert.equal(classifierFacts({ transaction: tx }).hintCountry, undefined)
  })
  test('Mado: the statement’s own IBAN (column 0), so the owner’s own-account check never takes it for the counterparty’s', () => {
    const OWN = 'AT611904300234573201'
    assert.equal(classifierFacts({ transaction: { ...tx, raw: { col0: OWN, col1 } } }).ownIban, OWN)
    assert.equal(classifierFacts({ transaction: tx }).ownIban, null)
    // A text that names the statement's own account first: without column 0 its holder (the
    // owner) would be asked about; with it, the payee behind it is a supplier
    const bankText = `Abbuchung Echtzeitüberweisung FE/900001040|BKAUATWWXXX ${OWN} Konrad Testmann|NTSBDEB1XXX DE89370400440532013000 Muster GmbH|Rechnung 12`
    assert.deepEqual(ownAccountRow({ bankText }), { business: false, holder: 'Konrad Testmann' })
    assert.equal(ownAccountRow({ bankText, ownIban: OWN }), null)
  })
})

describe('matchVendorHint — the owner’s vendor hint for a counterparty (D17)', () => {
  const hints: VendorHint[] = [
    { prefix: 'MOL*NUKI', name: 'Nuki', country: 'AT', note: 'Smart Home' },
    { prefix: 'paddle.net* muster', name: 'Muster App', country: 'PT' },
    { prefix: '', name: 'leer', country: 'DE' },
    { prefix: 'MOL*', name: 'Mollie-Händler', country: 'NL' },
  ]
  test('the first hint whose prefix the counterparty holds, case aside; an empty prefix never matches', () => {
    assert.equal(matchVendorHint('MOL*NUKI HOME SOLUTION\\433162', hints)?.name, 'Nuki')
    assert.equal(matchVendorHint('PADDLE.NET* MUSTER\\LISBOA\\10', hints)?.country, 'PT')
    assert.equal(matchVendorHint('MOL*ASP GALERIEBEDARF', hints)?.name, 'Mollie-Händler')
    assert.equal(matchVendorHint('MUSTER GMBH', hints), undefined)
    assert.equal(matchVendorHint('MOL*NUKI', []), undefined)
  })
  test('its country goes to the guards as the hint’s: \'\' is Austria', () => {
    const hint = matchVendorHint('MOL*NUKI HOME SOLUTION', [{ prefix: 'MOL*NUKI', name: 'Nuki', country: '' }])
    const facts: GuardFacts = { hintCountry: hint ? hint.country || '' : undefined }
    const r = applyGuards(s({ purchasetax_account_id: VST_INLAND.id, country: 'DE', supplier_region: 'EU', vatin: 'DE123456789' }), accounts, facts)
    assert.ok(r.reasoning.startsWith('⚠ Lieferantensitz weicht ab: hinterlegt „AT", KI erkannte „DE"'), r.reasoning)
  })
})

describe('the notes lib/expenses/analyse.ts shares for a row without the AI', () => {
  test('the other business account and a holder in the owner’s name: the same words with or without the AI', () => {
    assert.equal(OWN_BUSINESS_DEBIT_NOTE, ANALYSE_BUSINESS_NOTE)
    for (const holder of ['Konrad Testmann e.U.', 'Mag. Konrad Testmann']) assert.equal(ownAccountNote(holder), analyseOwnAccountNote(holder))
  })
})

describe('client-safe: the chain runs wherever the row is built', () => {
  const read = (rel: string) => readFileSync(join(import.meta.dirname, '..', rel), 'utf8')
  const importsOf = (src: string) => Array.from(src.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*['"]([^'"]+)['"]/g)).map(m => m[1])
  test('lib/expenses/classifier-guards.ts and receipt-facts.ts: types and pure helpers only, never the classifier, the SDK, a server module or an env variable', () => {
    assert.deepEqual(importsOf(read('classifier-guards.ts')), ['./types', './vatin', './vat-origin', './tax-accounts', './expense-guards', './receipt-facts', './own-transfer'])
    assert.deepEqual(importsOf(read('receipt-facts.ts')), ['./expense-guards'])
    const SERVER = /^(?:@anthropic-ai\/|@supabase\/|googleapis|google-auth-library|unpdf|pdf-lib|next\/|server-only|zod|@\/lib\/(?:supabase|bookamat)|\.\/(?:classifier|pdf-reader|reader-config|ai-call|gmail|gmail-parts|gmail-receipt|receipts|receipt-deps|api|book|accounts|input|lines|statement|analyse|analyse-run|mado-numbers)$)/
    const seen = new Set<string>()
    const queue = ['classifier-guards.ts']
    while (queue.length) {
      const file = queue.shift()!
      if (seen.has(file)) continue
      seen.add(file)
      for (const spec of importsOf(read(file))) {
        assert.doesNotMatch(spec, SERVER, `${file} imports ${spec}`)
        if (spec.startsWith('./')) {
          const next = `${spec.slice(2)}.ts`
          assert.ok(existsSync(join(import.meta.dirname, '..', next)), next)
          queue.push(next)
        }
      }
    }
    for (const file of Array.from(seen)) assert.doesNotMatch(read(file), /process\.env/, file)
  })
})
