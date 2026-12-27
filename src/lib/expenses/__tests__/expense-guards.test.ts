import './owner'
// The verdicts of PR „Vorsteuer“ (lib/expenses/expense-guards.ts) one by one. Ported from Bookmatic
// main's lib/__tests__/expense-guards.test.ts (PR 9c) on its made-up data; left out are the tests of
// what Mado does not have yet: applyVorsteuerGuards (drafts and old tabs), the Belege form's car
// accounts (lib/receipt-vat.ts) and a draft's receipt attached by hand (lib/import-drafts.ts),
// whose chain case runs through applyGuards here instead.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyVerdict, assetNet, assetVerdict, bankTextSaysFee, besprechungAccount, besprechungMoveNote, businessMealNote, businessMealVerdict, carCostKind, carVerdict,
  fitsCarRental, flagWith, foreignVatVerdict, isCarCost, isPrivateGuess, looksLikeFee, privateWithdrawalAccount, processorVerdict,
  restaurantVerdict, settlesPrivate, supplierRegionOf, supplierVerdict,
  BUSINESS_MEAL_VAT_NOTE, RESTAURANT_ABROAD_NOTE, RESTAURANT_NO_RECEIPT_NOTE, RESTAURANT_NO_VAT_NOTE, RESTAURANT_UNREADABLE_NOTE,
  type CarCost, type GuardLists, type VorsteuerFacts,
} from '../expense-guards'
import { applyGuards, classifierFacts } from '../classifier-guards'
import { OWN_VATIN } from '../vatin'
import type { AiSuggestion, BookamatAccount, EasybankTransaction } from '../types'

// bookamat 2026's Vorsteuer/Umsatzsteuer accounts as facts.md and decisions § B read them
// (made-up ids): group "2" the purchase side, "1" the sales side, tax_values the rates
// bookamat takes
const VST_INLAND = { id: 6589, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00', '4.90'] }
const IG_ERWERB_LIEF = { id: 6593, name: 'IG Erwerb von Lieferungen', group: '2', tax_values: ['20.00', '10.00', '13.00', '4.90'] }
const IG_ERWERB_LEIST = { id: 6594, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00', '10.00', '13.00'] }
const DL_ERWERB = { id: 6597, name: 'Drittland Erwerb von Leistungen', group: '2', tax_values: ['20.00', '10.00', '13.00'] }
const EUST = { id: 6598, name: 'Einfuhr-UST (Zollbehörde)', group: '2' }
const KEINE_VST = { id: 6601, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] }
const RUECK_EU = { id: 6603, name: 'Vorsteuer Rückforderung EU', group: '2', tax_values: [''] }
const RUECK_DL = { id: 6604, name: 'Vorsteuer Rückforderung Drittland', group: '2', tax_values: [''] }
const UST_INLAND = { id: 6588, name: 'Umsatzsteuer Inland', group: '1' }
const IG_LIEFERUNGEN = { id: 6591, name: 'IG Lieferungen', group: '1' }
const PT: BookamatAccount[] = [UST_INLAND, VST_INLAND, IG_LIEFERUNGEN, IG_ERWERB_LIEF, IG_ERWERB_LEIST, DL_ERWERB, EUST, KEINE_VST, RUECK_EU, RUECK_DL]

// A Steuerkonto's links as bookamat lists them ({id, name}, no group)
const link = (...as: { id: number; name: string }[]) => as.map(({ id, name }) => ({ id, name }))
const LIZENZ = { id: 28207, name: 'Lizenzgebühren', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST) }
const BUERO = { id: 28210, name: 'Büromaterial', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST, EUST) }
const FAHRT = { id: 28204, name: 'Fahrtkosten', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, KEINE_VST, RUECK_EU, RUECK_DL) }
const REISE = { id: 28205, name: 'Reisekosten (Fahrtkosten)', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST, RUECK_EU, RUECK_DL) }
const GWG = { id: 28212, name: 'Geringwertige WG (Betriebsausgabe)', inventory: false, purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST, EUST) }
const BGA = { id: 28229, name: 'Betriebs- und Geschäftsausstattung', inventory: true, deductibility_amount_percent: '0.00', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST, EUST) }
const GWG_AFA = { id: 28230, name: 'Geringwertige WG (Abschreibung)', inventory: true, deductibility_amount_percent: '0.00', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LIEF, KEINE_VST) }
const SOFTWARE_AFA = { id: 28231, name: 'Software (Abschreibung)', inventory: true, deductibility_amount_percent: '0.00', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST) }
const GELD = { id: 28194, name: 'Geschäftskonto & Geldverkehr', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST) }
const BESPRECHUNG = { id: 28221, name: 'Besprechungskosten', purchasetaxaccounts: link(VST_INLAND, KEINE_VST, RUECK_EU, RUECK_DL) }
const PRIVAT = { id: 28234, name: 'Privatentnahmen (allgemein)', deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00', purchasetaxaccounts: link(KEINE_VST) }
const EUST_KONTO = { id: 28240, name: 'Einfuhrumsatzsteuer', deductibility_amount_percent: '0.00', purchasetaxaccounts: link(EUST) }
const COST: BookamatAccount[] = [LIZENZ, BUERO, FAHRT, REISE, GWG, BGA, GWG_AFA, SOFTWARE_AFA, GELD, BESPRECHUNG, PRIVAT, EUST_KONTO]
const lists: GuardLists = { cost_accounts: COST, purchasetax_accounts: PT }
const withCost = (...extra: BookamatAccount[]): GuardLists => ({ cost_accounts: [...COST, ...extra], purchasetax_accounts: PT })

const base: AiSuggestion = {
  cost_account_id: LIZENZ.id, purchasetax_account_id: VST_INLAND.id, bank_account_id: 1,
  tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1,
  country: '', supplier_region: 'AT', vatin: '', title: 'Muster GmbH – Juni 2026', category: 'Sonstiges',
  reasoning: 'Begründung der KI.', requires_invoice: true, certainty: 'hoch', source: 'ai',
}
const s = (over: Partial<AiSuggestion> = {}): AiSuggestion => ({ ...base, ...over })

// Synthetic easybank card debits (the shape of lib/csv-parser.ts's input; no real row)
const card = (merchant: string, amount = '53,00', spesen = '0,00') =>
  `Bezahlung Karte                              MC/900001010|POS          ${amount}  K002 03.07. 18:12|${merchant}|SPESEN: ${spesen}`
const at = (merchant: string, extra: VorsteuerFacts = {}): VorsteuerFacts =>
  ({ bankText: card(merchant), counterparty: merchant, ...extra })

describe('flagWith and applyVerdict — how a verdict lands on the suggestion', () => {
  test('flagWith: „niedrig“, the note first, the model’s reasoning kept at the end, the patch applied', () => {
    const r = flagWith(s(), '⚠ Hinweis.', { tax_percent: 0 })
    assert.equal(r.certainty, 'niedrig')
    assert.equal(r.reasoning, '⚠ Hinweis. Begründung der KI.')
    assert.equal(r.tax_percent, 0)
  })
  test('no verdict, or a silent one that changes nothing: the same object', () => {
    const x = s()
    assert.equal(applyVerdict(x, null), x)
    assert.equal(applyVerdict(x, undefined), x)
    assert.equal(applyVerdict(x, { kind: 'car', wrong: false }), x)
    assert.equal(applyVerdict(x, { kind: 'atu', wrong: false, patch: {} }), x)
  })
  test('a silent patch keeps certainty and reasoning; a note flags', () => {
    const x = s()
    const silent = applyVerdict(x, { kind: 'atu', wrong: false, patch: { country: '' , supplier_region: 'AT', vatin: 'ATU73569248' } })
    assert.notEqual(silent, x)
    assert.equal(silent.vatin, 'ATU73569248')
    assert.equal(silent.certainty, 'hoch')
    assert.equal(silent.reasoning, x.reasoning)
    const noted = applyVerdict(x, { kind: 'processor', wrong: true, note: '⚠ N.', patch: { requires_invoice: true } })
    assert.equal(noted.certainty, 'niedrig')
    assert.ok(noted.reasoning.startsWith('⚠ N. '))
  })
  test('settlesPrivate: only a car verdict ends the private checks', () => {
    assert.equal(settlesPrivate({ kind: 'car', wrong: false }), true)
    for (const kind of ['atu', 'uid-country', 'foreign-vat', 'restaurant', 'asset', 'processor', 'meal'] as const) {
      assert.equal(settlesPrivate({ kind, wrong: true }), false, kind)
    }
    assert.equal(settlesPrivate(null), false)
  })
})

describe('supplierRegionOf and isPrivateGuess', () => {
  test('the model’s region, else its country’s (EL is Greece, UK is GB)', () => {
    assert.equal(supplierRegionOf({ supplier_region: 'EU', country: '' }), 'EU')
    assert.equal(supplierRegionOf({ country: '' }), 'AT')
    assert.equal(supplierRegionOf({ country: 'DE' }), 'EU')
    assert.equal(supplierRegionOf({ country: 'EL' }), 'EU')
    assert.equal(supplierRegionOf({ country: 'UK' }), 'third_country')
  })
  test('private by its title, category or Steuerkonto; „Privatuniversität“ is no private title', () => {
    assert.equal(isPrivateGuess({ title: 'Privatentnahme', category: 'Sonstiges' }), true)
    assert.equal(isPrivateGuess({ title: 'X', category: 'Privat-Entnahme' }), true)
    assert.equal(isPrivateGuess({ title: 'X', category: 'Sonstiges' }, 'Privatentnahmen (allgemein)'), true)
    assert.equal(isPrivateGuess({ title: 'Privatuniversität Kursgebühr', category: 'Sonstiges' }, 'Fortbildung'), false)
  })
})

describe('restaurantVerdict — P0-5 a: a restaurant without a receipt that shows VAT', () => {
  const meal = (over: Partial<AiSuggestion> = {}) =>
    s({ cost_account_id: BESPRECHUNG.id, category: 'Bewirtung', title: 'Gasthaus Muster', deductibility_amount_percent: 50, deductible_share: 0.5, ...over })
  const facts = (extra: VorsteuerFacts = {}) => at('GASTHAUS MUSTER\\WIEN\\1050', { receipt: 'none', ...extra })

  test('a Vienna restaurant debit without a receipt: 0 %, „Keine Vorsteuer“, niedrig, Beleg verlangt', () => {
    const v = restaurantVerdict(meal(), lists, facts())!
    assert.deepEqual(v, {
      kind: 'restaurant', wrong: true, note: RESTAURANT_NO_RECEIPT_NOTE,
      patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0, requires_invoice: true },
    })
    // Mado reads a PDF uploaded by hand (D23) and a photo (Job 2)
    assert.equal(RESTAURANT_NO_RECEIPT_NOTE, '⚠ Restaurant ohne Beleg — keine USt geschätzt: vorerst 0 %, „Keine Vorsteuer“. Rechnung als Foto (JPEG, PNG) oder PDF anhängen, dann werden Steuersätze und Trinkgeld gelesen. Schon mit dem Handy gebucht? Dann hier nicht buchen.')
    const r = applyVerdict(meal(), v)
    assert.equal(r.certainty, 'niedrig')
    assert.ok(r.reasoning.startsWith(RESTAURANT_NO_RECEIPT_NOTE))
    assert.ok(r.reasoning.endsWith('Begründung der KI.'))
    // BA Betrag and BA USt are not touched (the Bewirtung check asks for 50 %)
    assert.equal(r.deductibility_amount_percent, 50)
    assert.equal(r.deductible_share, 0.5)
  })
  test('recognised by the Steuerkonto alone (category „Reise“ on „Besprechungskosten“) and by the reader’s is_restaurant', () => {
    assert.equal(restaurantVerdict(meal({ category: 'Reise' }), lists, facts())?.kind, 'restaurant')
    const v = restaurantVerdict(s({ cost_account_id: BUERO.id, category: 'Sonstiges' }), lists, facts({ isRestaurant: true }))
    assert.equal(v?.note, RESTAURANT_NO_RECEIPT_NOTE)
  })
  test('a receipt that was read and shows VAT: left to the model', () => {
    assert.equal(restaurantVerdict(meal(), lists, facts({ receipt: 'read', vatShown: true, vatRates: [10, 20] })), null)
    assert.equal(restaurantVerdict(meal(), lists, facts({ receipt: 'unread', vatShown: true })), null)
  })
  test('an unreadable receipt: R2; a read receipt without any VAT line: R3', () => {
    assert.equal(restaurantVerdict(meal(), lists, facts({ receipt: 'unread' }))?.note, RESTAURANT_UNREADABLE_NOTE)
    assert.equal(RESTAURANT_UNREADABLE_NOTE, '⚠ Restaurant, Beleg nicht lesbar — keine USt geschätzt: vorerst 0 %, „Keine Vorsteuer“. Rechnung neu fotografieren oder als PDF hochladen (dann werden Steuersätze und Trinkgeld gelesen) oder die Sätze selbst als Zeilen eintragen.')
    assert.equal(restaurantVerdict(meal(), lists, facts({ receipt: 'read', vatShown: false }))?.note, RESTAURANT_NO_VAT_NOTE)
    assert.equal(RESTAURANT_NO_VAT_NOTE, '⚠ Restaurant, aber auf dem Beleg keine USt gefunden — keine USt geschätzt: vorerst 0 %, „Keine Vorsteuer“. Richtiger Beleg? Dann die Steuersätze als Zeilen eintragen (Speisen meist 10 %, Getränke 20 %, Trinkgeld 0 %).')
  })
  test('already 0 % „Keine Vorsteuer“ in Austria: the note and niedrig, only the Beleg asked, not wrong', () => {
    const v = restaurantVerdict(meal({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, facts())
    assert.deepEqual(v, { kind: 'restaurant', wrong: false, note: RESTAURANT_NO_RECEIPT_NOTE, patch: { requires_invoice: true } })
  })
  test('abroad: REGEL 0c’s „Keine Vorsteuer“ 0 % stays, no note; reverse charge, Inland or a refund account abroad → 0 % with R4', () => {
    const abroad = (over: Partial<AiSuggestion>) => meal({ country: 'DE', supplier_region: 'EU', ...over })
    assert.equal(restaurantVerdict(abroad({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, facts()), null)
    for (const id of [VST_INLAND.id, RUECK_EU.id, IG_ERWERB_LEIST.id]) {
      assert.deepEqual(restaurantVerdict(abroad({ purchasetax_account_id: id }), lists, facts()), {
        kind: 'restaurant', wrong: true, note: RESTAURANT_ABROAD_NOTE,
        patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0, requires_invoice: true },
      }, String(id))
    }
    assert.equal(RESTAURANT_ABROAD_NOTE, '⚠ Restaurant im Ausland — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.')
  })
  test('receipt unknown (a draft’s Gmail receipt): no verdict', () => {
    assert.equal(restaurantVerdict(meal(), lists, facts({ receipt: undefined })), null)
  })
  test('a private meal, and a software row without a receipt: no verdict', () => {
    assert.equal(restaurantVerdict(meal({ title: 'Privatentnahme', category: 'Privatentnahme' }), lists, facts()), null)
    assert.equal(restaurantVerdict(s({ category: 'Software' }), lists, facts()), null)
  })
  test('a Steuerkonto that links no „Keine Vorsteuer“: no Vorsteuerkonto at all (the validation asks for one)', () => {
    const odd = { id: 9001, name: 'Bewirtung Spezial', purchasetaxaccounts: link(VST_INLAND) }
    const v = restaurantVerdict(s({ cost_account_id: odd.id, category: 'Bewirtung' }), withCost(odd), facts())
    assert.deepEqual(v?.patch, { purchasetax_account_id: 0, tax_percent: 0, requires_invoice: true })
    assert.equal(v?.wrong, true)
  })
})

// D21 (16 Dec 2026): every line is on the business account — a restaurant paid from it is a
// Besprechung on „Besprechungskosten“ at BA Betrag 50 %, never a Privatentnahme (the owner picks
// that by hand). The restaurant is made up.
describe('businessMealVerdict — D21: a restaurant paid from the business account is a Besprechung', () => {
  const BEWIRTUNG_K = { id: 28215, name: 'Bewirtungskosten', purchasetaxaccounts: link(VST_INLAND, KEINE_VST, RUECK_EU, RUECK_DL) }
  const REPRAESENTATION = { id: 28216, name: 'Repräsentationsaufwand', purchasetaxaccounts: link(VST_INLAND, KEINE_VST) }
  const WIRT = 'MUSTERWIRT - ASIAN KITCHEN\\WIEN\\1030'
  // Claude's private guess as rule 1 gives it: „Privatentnahmen (allgemein)“, „Keine Vorsteuer“ 0 %, no Beleg
  const privateGuess = (over: Partial<AiSuggestion> = {}) => s({
    cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'Privatentnahme – Musterwirt', category: 'Privatentnahme',
    requires_invoice: false, certainty: 'niedrig', uncertain: ['accounts', 'ba', 'private'], ...over,
  })
  // The receipt reader read the receipt and says restaurant
  const read = (extra: VorsteuerFacts = {}) => at(WIRT, { receipt: 'read', isRestaurant: true, ...extra })
  const none = at(WIRT, { receipt: 'none' })
  const NOTE = businessMealNote('Besprechungskosten', 'Privatentnahmen (allgemein)')
  const without = (id: number, ...extra: BookamatAccount[]): GuardLists => ({ cost_accounts: [...COST.filter(a => a.id !== id), ...extra], purchasetax_accounts: PT })

  test('(a) the receipt says restaurant, Claude said private → „Besprechungskosten“, „Bewirtung“, BA Betrag 50 %, Beleg needed, the note; Claude’s doubt of private and BA gone; the tax left to the checks after it', () => {
    const v = businessMealVerdict(privateGuess(), lists, read())
    assert.deepEqual(v, {
      kind: 'meal', wrong: true, note: NOTE,
      patch: { cost_account_id: BESPRECHUNG.id, category: 'Bewirtung', title: 'Musterwirt', deductibility_amount_percent: 50, deductible_share: 0.5, requires_invoice: true, uncertain: ['accounts'] },
    })
    assert.equal(NOTE, '⚠ Restaurant — als Besprechung (Geschäftsessen) vorgeschlagen, nicht privat: „Besprechungskosten“, BA Betrag 50 %, Beleg nötig. War es privat? Dann „Privatentnahmen (allgemein)“ wählen.')
    const r = applyVerdict(privateGuess(), v)
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.certainty], [KEINE_VST.id, 0, 'niedrig'])
    assert.ok(r.reasoning.startsWith(`${NOTE} `))
    assert.equal(isPrivateGuess(r, BESPRECHUNG.name), false)
  })
  test('(a) the title: Claude’s without „Privatentnahme“, else the payee; a meal by Claude’s category „Bewirtung“ or a Bewirtung Steuerkonto too, without a receipt', () => {
    assert.equal(businessMealVerdict(privateGuess({ title: 'Privatentnahme' }), lists, read())?.patch?.title, 'MUSTERWIRT - ASIAN KITCHEN')
    assert.equal(businessMealVerdict(privateGuess({ title: 'Privat-Entnahme: Mittagessen Musterwirt' }), lists, read())?.patch?.title, 'Mittagessen Musterwirt')
    assert.equal(businessMealVerdict(privateGuess({ category: 'Bewirtung' }), lists, none)?.patch?.cost_account_id, BESPRECHUNG.id)
    assert.equal(businessMealVerdict(privateGuess({ cost_account_id: BESPRECHUNG.id, title: 'Privatentnahme' }), lists, none)?.patch?.category, 'Bewirtung')
    // Nothing says restaurant: Claude's private guess stays (the private checks ask)
    assert.equal(businessMealVerdict(privateGuess(), lists, none), null)
  })
  test('(a) „Besprechungskosten“ when the year’s books have it, else a Bewirtung Steuerkonto — never a „Repräsentation“ one; neither: no verdict', () => {
    assert.equal(businessMealVerdict(privateGuess(), withCost(BEWIRTUNG_K, REPRAESENTATION), read())?.patch?.cost_account_id, BESPRECHUNG.id)
    const v = businessMealVerdict(privateGuess(), without(BESPRECHUNG.id, REPRAESENTATION, BEWIRTUNG_K), read())
    assert.equal(v?.patch?.cost_account_id, BEWIRTUNG_K.id)
    assert.equal(v?.note, businessMealNote('Bewirtungskosten', 'Privatentnahmen (allgemein)'))
    assert.equal(businessMealVerdict(privateGuess(), without(BESPRECHUNG.id, REPRAESENTATION), read()), null)
  })
  const meal = (over: Partial<AiSuggestion> = {}) => s({ cost_account_id: BEWIRTUNG_K.id, category: 'Bewirtung', title: 'Musterwirt', deductibility_amount_percent: 50, deductible_share: 0.5, ...over })
  // A suggestion on a line not booked yet: „vorgeschlagen“, never „gebucht“ (Bookamat's), and how to undo it (D21 review)
  const MOVE = '⚠ Bewirtung als Besprechung vorgeschlagen (D21): Steuerkonto „Bewirtungskosten“ → „Besprechungskosten“. War es privat? Dann „Privatentnahmen (allgemein)“ wählen.'
  test('(b) Claude’s own meal on another Bewirtung Steuerkonto → „Besprechungskosten“ where the books have it, with or without the reader’s restaurant (BA Betrag left to the Bewirtung check); kept where they don’t', () => {
    for (const facts of [none, read()]) {
      assert.deepEqual(businessMealVerdict(meal(), withCost(BEWIRTUNG_K), facts), {
        kind: 'meal', wrong: false, note: MOVE, patch: { cost_account_id: BESPRECHUNG.id },
      })
    }
    assert.equal(besprechungMoveNote('Bewirtungskosten', 'Besprechungskosten', 'Privatentnahmen (allgemein)'), MOVE)
    assert.doesNotMatch(MOVE, /gebucht/)
    // Claude's „Bewirtung“ on „Repräsentationsaufwand“, and Claude's other category on „Bewirtungskosten“
    assert.equal(businessMealVerdict(meal({ cost_account_id: REPRAESENTATION.id }), withCost(REPRAESENTATION), none)?.patch?.cost_account_id, BESPRECHUNG.id)
    assert.equal(businessMealVerdict(meal({ category: 'Sonstiges' }), withCost(BEWIRTUNG_K), none)?.patch?.cost_account_id, BESPRECHUNG.id)
    // The reader's restaurant on „Repräsentationsaufwand“ under another category: still moved
    assert.equal(businessMealVerdict(meal({ cost_account_id: REPRAESENTATION.id, category: 'Sonstiges' }), withCost(REPRAESENTATION), read())?.patch?.cost_account_id, BESPRECHUNG.id)
    // No „Besprechungskosten“ in the books: kept; on it already: nothing
    assert.equal(businessMealVerdict(meal(), without(BESPRECHUNG.id, BEWIRTUNG_K), none), null)
    assert.equal(businessMealVerdict(meal({ cost_account_id: BESPRECHUNG.id }), withCost(BEWIRTUNG_K), none), null)
    // A Steuerkonto that is no Bewirtung one (a meal on a business trip), or another „Besprechung…“ one: kept
    assert.equal(businessMealVerdict(meal({ cost_account_id: REISE.id }), lists, read()), null)
    const INTERN = { id: 28217, name: 'Bewirtung & Besprechung intern', purchasetaxaccounts: link(VST_INLAND, KEINE_VST) }
    assert.equal(businessMealVerdict(meal({ cost_account_id: INTERN.id }), withCost(INTERN), read()), null)
  })
  test('(b) only onto „Besprechungskosten“ itself: books with another „Besprechung…“ Steuerkonto („Besprechungsraum Miete“) and none of that name keep Claude’s „Bewirtungskosten“ (rule 7’s fallback)', () => {
    const RAUM = { id: 28300, name: 'Besprechungsraum Miete', purchasetaxaccounts: link(VST_INLAND, KEINE_VST) }
    for (const facts of [none, read()]) {
      assert.equal(businessMealVerdict(meal(), without(BESPRECHUNG.id, BEWIRTUNG_K, RAUM), facts), null)
      const kept = applyGuards(meal(), without(BESPRECHUNG.id, BEWIRTUNG_K, RAUM), facts)
      assert.equal(kept.cost_account_id, BEWIRTUNG_K.id)
      assert.doesNotMatch(kept.reasoning, /Besprechungsraum/)
    }
    // With „Besprechungskosten“ beside it: that one, whatever the order
    assert.equal(businessMealVerdict(meal(), { cost_accounts: [RAUM, ...withCost(BEWIRTUNG_K).cost_accounts], purchasetax_accounts: PT }, none)?.patch?.cost_account_id, BESPRECHUNG.id)
  })
  test('(b) Claude’s meal as the Probelauf answered one (28215 „Bewirtungskosten“, „Bewirtung“, 50 %), nothing read: moved, the note naming a Bewirtung — never a restaurant (it may be catering or a supermarket’s)', () => {
    for (const facts of [none, at('MUSTERMARKT 1234\\WIEN', { receipt: 'none' }), read({ isRestaurant: false })]) {
      const v = businessMealVerdict(meal({ title: 'Mustermarkt – Besprechung' }), withCost(BEWIRTUNG_K), facts)
      assert.deepEqual([v?.patch?.cost_account_id, v?.note], [BESPRECHUNG.id, MOVE])
      assert.doesNotMatch(v?.note ?? '', /Restaurant/)
    }
    // A supermarket's non-meal (office supplies, a gift on „Repräsentationsaufwand“): no verdict
    assert.equal(businessMealVerdict(s({ cost_account_id: BUERO.id, category: 'Büro', title: 'Mustermarkt – Druckerpapier' }), withCost(BEWIRTUNG_K), at('MUSTERMARKT 1234\\WIEN', { receipt: 'none' })), null)
    assert.equal(businessMealVerdict(meal({ cost_account_id: REPRAESENTATION.id, category: 'Geschenke', title: 'Mustermarkt – Präsentkorb' }), withCost(REPRAESENTATION), none), null)
  })
  test('besprechungAccount: „Besprechungskosten“ (spaces and case aside) before any other „Besprechung…“ Steuerkonto, else the first of those; none: undefined', () => {
    const raum = { id: 1, name: 'Besprechungsraum Miete' }
    assert.equal(besprechungAccount([raum, { id: 2, name: 'besprechungs kosten' }])?.id, 2)
    assert.equal(besprechungAccount([raum, { id: 3, name: 'Bewirtungskosten' }])?.id, 1)
    assert.equal(besprechungAccount([{ id: 3, name: 'Bewirtungskosten' }]), undefined)
    assert.equal(besprechungAccount(null), undefined)
  })
  test('no meal, no verdict: software, a private insurance, a gift on „Repräsentationsaufwand“, a car cost — even Claude’s „Bewirtung“ at a petrol station', () => {
    const shop = at('MUSTER SOFTWARE\\WIEN', { receipt: 'none' })
    assert.equal(businessMealVerdict(s({ category: 'Software' }), withCost(BEWIRTUNG_K), shop), null)
    assert.equal(businessMealVerdict(privateGuess({ title: 'Privatentnahme – Muster Krankenversicherung' }), lists, at('MUSTER VERSICHERUNG AG', { receipt: 'none' })), null)
    assert.equal(businessMealVerdict(s({ cost_account_id: REPRAESENTATION.id, category: 'Geschenke', title: 'Präsentkorb' }), withCost(REPRAESENTATION), shop), null)
    const omv = at('OMV 2345\\WIEN\\1100', { receipt: 'none' })
    assert.equal(businessMealVerdict(s({ cost_account_id: BEWIRTUNG_K.id, category: 'Bewirtung', title: 'OMV Bistro' }), withCost(BEWIRTUNG_K), omv), null)
    assert.equal(businessMealVerdict(privateGuess({ category: 'Bewirtung', title: 'Privatentnahme – OMV 2345' }), lists, omv), null)
  })
  test('(a) a read receipt with an Austrian restaurant’s VAT and no ATU number, the row on „Keine Vorsteuer“ 0 %: the note says to enter the Beleg’s rates; not with an ATU number (the UID verdict asks) nor abroad (REGEL 0c)', () => {
    assert.equal(businessMealVerdict(privateGuess(), lists, read({ vatShown: true, vatRates: [10, 20] }))?.note, NOTE + BUSINESS_MEAL_VAT_NOTE)
    assert.equal(BUSINESS_MEAL_VAT_NOTE, ' Der Beleg zeigt USt: bei einem Foto „So buchen“, sonst die Sätze vom Beleg mit „Vorsteuer Inland“ eintragen (Speisen meist 10 %, Getränke 20 %, Trinkgeld 0 %).')
    assert.equal(businessMealVerdict(privateGuess(), lists, read({ vatShown: true, vatRates: [10], textAtu: 'ATU87654321' }))?.note, NOTE)
    assert.equal(businessMealVerdict(privateGuess({ country: 'DE', supplier_region: 'EU' }), lists, read({ vatShown: true, vatRates: [7, 19] }))?.note, NOTE)
  })
  test('(a) the VAT note only where the receipt’s VAT can be an Austrian restaurant’s, whatever region Claude gave (TAX-01): not under a foreign UID (the reader’s or Claude’s), a foreign address or vendor hint, or rates Austria does not have', () => {
    const vat = (extra: VorsteuerFacts = {}) => read({ vatShown: true, vatRates: [10, 20], ...extra })
    assert.equal(businessMealVerdict(privateGuess(), lists, vat({ receiptVatin: 'FR12345678901' }))?.note, NOTE)
    assert.equal(businessMealVerdict(privateGuess({ vatin: 'FR12345678901' }), lists, vat())?.note, NOTE)
    assert.equal(businessMealVerdict(privateGuess(), lists, vat({ receiptCountry: 'FR' }))?.note, NOTE)
    assert.equal(businessMealVerdict(privateGuess(), lists, vat({ hintCountry: 'DE' }))?.note, NOTE)
    assert.equal(businessMealVerdict(privateGuess(), lists, vat({ vatRates: [7, 19] }))?.note, NOTE)
    // An Austrian address and hint, Austria's rates: the note
    assert.equal(businessMealVerdict(privateGuess(), lists, vat({ receiptCountry: 'AT', hintCountry: '' }))?.note, NOTE + BUSINESS_MEAL_VAT_NOTE)
    // An ATU number the reader read or Claude gave: the UID verdict asks, no second note
    assert.equal(businessMealVerdict(privateGuess(), lists, vat({ receiptVatin: 'ATU87654321' }))?.note, NOTE)
    assert.equal(businessMealVerdict(privateGuess({ vatin: 'ATU87654321' }), lists, vat())?.note, NOTE)
    // A rate on „Vorsteuer Inland“ already (Claude's mixed answer): nothing to enter
    assert.equal(businessMealVerdict(privateGuess({ category: 'Bewirtung', purchasetax_account_id: VST_INLAND.id, tax_percent: 10 }), lists, vat())?.note, NOTE)
  })
})

describe('assetVerdict — P0-5 b: asset accounts', () => {
  const asset = (over: Partial<AiSuggestion> = {}) => s({ cost_account_id: BGA.id, title: 'Muster Smart Lock', category: 'Hardware', ...over })
  const A1 = (from: string, amount: string) => `⚠ Anlagenkonto „${from}“ → „Geringwertige WG (Betriebsausgabe)“: Anschaffungskosten ${amount}, bis 1.000 € sofort absetzbar (auf dem Anlagenkonto setzt bookamat nichts sofort ab). Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.`
  const A4 = (from: string, amount: string) => `⚠ Anlage über 1.000 € (Anschaffungskosten ${amount}) — „${from}“ bleibt (bookamat setzt nichts sofort ab, abgeschrieben wird über die Nutzungsdauer): nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen. Mehrere Gegenstände, je höchstens 1.000 €? Dann GWG.`

  test('NUKI shape: 381,90 € at 20 % on an asset account → GWG (Betriebsausgabe), 318,25 € Anschaffungskosten in the note, share kept', () => {
    const v = assetVerdict(asset(), lists, { amount: 381.9 })
    assert.deepEqual(v, {
      kind: 'asset', wrong: true, note: A1('Betriebs- und Geschäftsausstattung', '318,25 €'),
      patch: { cost_account_id: GWG.id, deductibility_amount_percent: 100, deductible_share: 1 },
    })
    const r = applyVerdict(asset(), v)
    assert.equal(r.cost_account_id, GWG.id)
    assert.equal(r.certainty, 'niedrig')
    // Nothing switches it (a receipt from the phone): the note asks for that account, and says of none that it is there
    assert.deepEqual(assetVerdict(asset(), lists, { amount: 381.9 }, false), {
      kind: 'asset', wrong: true,
      note: '⚠ „Betriebs- und Geschäftsausstattung“ ist ein Anlagenkonto (bookamat setzt dort nichts sofort ab) — Anschaffungskosten 318,25 €, bis 1.000 € sofort absetzbar: „Geringwertige WG (Betriebsausgabe)“ wählen. Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.',
    })
  })
  test('the limit: 1.200,00 € gross at 20 % (1.000,00 €) is GWG; 1.200,01 € is an Anlage (A4, account kept, not wrong)', () => {
    assert.equal(assetVerdict(asset(), lists, { amount: 1200 })?.note, A1('Betriebs- und Geschäftsausstattung', '1.000,00 €'))
    assert.deepEqual(assetVerdict(asset(), lists, { amount: 1200.01 }), {
      kind: 'asset', wrong: false, note: A4('Betriebs- und Geschäftsausstattung', '1.000,01 €'),
    })
  })
  test('the cost by the Vorsteuerkonto: reverse charge and „Keine Vorsteuer“ count the amount paid (L5); the bank’s SPESEN are no part of it', () => {
    // An IG Erwerb is paid net
    assert.equal(assetVerdict(asset({ purchasetax_account_id: IG_ERWERB_LIEF.id }), lists, { amount: 1150 })?.note,
      A4('Betriebs- und Geschäftsausstattung', '1.150,00 €'))
    // VAT not deductible is part of the cost: 1.100 gross is over the limit at 0 %, under it at 20 %
    assert.equal(assetVerdict(asset({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, { amount: 1100 })?.wrong, false)
    assert.equal(assetVerdict(asset(), lists, { amount: 1100 })?.note, A1('Betriebs- und Geschäftsausstattung', '916,67 €'))
    // The goods amount decides; the fee beside it is the bank's
    assert.equal(assetVerdict(asset(), lists, { amount: 1200, fee: 5 })?.wrong, true)
  })
  test('assetNet: Austrian or reclaimed VAT comes off (4.9 % too), everything else counts in full; no amount → null', () => {
    assert.equal(assetNet(381.9, 20, 'domestic'), 318.25)
    assert.equal(assetNet(104.9, 4.9, 'domestic'), 100)
    assert.equal(assetNet(119, 19, 'refund'), 100)
    for (const region of ['EU', 'third', 'none', 'other', 'outbound'] as const) assert.equal(assetNet(1150, 20, region), 1150, region)
    assert.equal(assetNet(undefined, 20, 'domestic'), null)
    assert.equal(assetNet(null, 20, 'domestic'), null)
  })
  test('„Geringwertige WG (Abschreibung)“: up to the limit → the Betriebsausgabe account; over it → A5 naming „Betriebs- und Geschäftsausstattung“', () => {
    const v = assetVerdict(asset({ cost_account_id: GWG_AFA.id }), lists, { amount: 240 })
    assert.equal(v?.note, A1('Geringwertige WG (Abschreibung)', '200,00 €'))
    assert.equal(v?.patch?.cost_account_id, GWG.id)
    assert.deepEqual(assetVerdict(asset({ cost_account_id: GWG_AFA.id }), lists, { amount: 1500 }), {
      kind: 'asset', wrong: false,
      note: '⚠ „Geringwertige WG (Abschreibung)“ gilt nur bis 1.000 € — hier Anschaffungskosten 1.250,00 €: „Betriebs- und Geschäftsausstattung“ wählen und nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen. Mehrere Gegenstände, je höchstens 1.000 €? Dann GWG.',
    })
  })
  test('„Software (Abschreibung)“ up to the limit: asked (A3), not switched; over it: A4', () => {
    assert.deepEqual(assetVerdict(asset({ cost_account_id: SOFTWARE_AFA.id }), lists, { amount: 120 }), {
      kind: 'asset', wrong: true,
      note: '⚠ „Software (Abschreibung)“ ist ein Anlagenkonto (bookamat setzt dort nichts sofort ab) — Anschaffungskosten 100,00 €: ein Abo oder eine Software bis 1.000 € wird sofort abgesetzt — „Lizenzgebühren“ oder „Geringwertige WG (Betriebsausgabe)“ wählen.',
    })
    assert.equal(assetVerdict(asset({ cost_account_id: SOFTWARE_AFA.id }), lists, { amount: 3000 })?.note, A4('Software (Abschreibung)', '2.500,00 €'))
  })
  test('„Geringwertige WG (Betriebsausgabe)“ over the limit: A7, not wrong; up to it nothing', () => {
    assert.deepEqual(assetVerdict(asset({ cost_account_id: GWG.id }), lists, { amount: 1500 }), {
      kind: 'asset', wrong: false,
      note: '⚠ „Geringwertige WG (Betriebsausgabe)“ gilt nur bis 1.000 € je Gegenstand — hier Anschaffungskosten 1.250,00 €: ein Gegenstand? Dann „Betriebs- und Geschäftsausstattung“ wählen und nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen. Mehrere Gegenstände, je höchstens 1.000 €? Dann GWG: so lassen.',
    })
    assert.equal(assetVerdict(asset({ cost_account_id: GWG.id }), lists, { amount: 1200 }), null)
  })
  test('no GWG account in the year, or one not linking the Vorsteuerkonto: A2, no switch', () => {
    const A2 = '⚠ „Betriebs- und Geschäftsausstattung“ ist ein Anlagenkonto (bookamat setzt dort nichts sofort ab) — Anschaffungskosten 318,25 €, bis 1.000 € sofort absetzbar: das Steuerkonto für geringwertige Wirtschaftsgüter (Betriebsausgabe) wählen.'
    const noGwg: GuardLists = { cost_accounts: COST.filter(a => a.id !== GWG.id), purchasetax_accounts: PT }
    assert.deepEqual(assetVerdict(asset(), noGwg, { amount: 381.9 }), { kind: 'asset', wrong: true, note: A2 })
    const odd = { ...BGA, id: 9002, purchasetaxaccounts: link(VST_INLAND, RUECK_EU, KEINE_VST) }
    const v = assetVerdict(asset({ cost_account_id: odd.id, purchasetax_account_id: RUECK_EU.id }), withCost(odd), { amount: 381.9 })
    assert.equal(v?.patch, undefined)
    assert.ok(v?.note?.includes('das Steuerkonto für geringwertige Wirtschaftsgüter (Betriebsausgabe) wählen'))
  })
  test('the amount unknown: A6, not wrong', () => {
    assert.deepEqual(assetVerdict(asset(), lists, {}), {
      kind: 'asset', wrong: false,
      note: '⚠ „Betriebs- und Geschäftsausstattung“ ist ein Anlagenkonto — Anschaffungskosten bis 1.000 €: „Geringwertige WG (Betriebsausgabe)“ (sofort absetzbar); darüber nach dem Buchen in bookamat ins Anlagenverzeichnis eintragen.',
    })
  })
  test('an asset only by bookamat’s inventory flag: Privatentnahmen and Einfuhrumsatzsteuer (BA Betrag 0) are not; a list without the flag gives no verdict', () => {
    assert.equal(assetVerdict(asset({ cost_account_id: EUST_KONTO.id }), lists, { amount: 300 }), null)
    const unflagged = { ...BGA, inventory: undefined }
    assert.equal(assetVerdict(asset(), { cost_accounts: [unflagged, GWG], purchasetax_accounts: PT }, { amount: 300 }), null)
  })
  test('a 0 % share (the model copying the asset lock) becomes 100 %; 60 % stays', () => {
    assert.deepEqual(assetVerdict(asset({ deductibility_amount_percent: 0, deductible_share: 0 }), lists, { amount: 381.9 })?.patch,
      { cost_account_id: GWG.id, deductibility_amount_percent: 100, deductible_share: 1 })
    assert.deepEqual(assetVerdict(asset({ deductibility_amount_percent: 60, deductible_share: 0.6 }), lists, { amount: 381.9 })?.patch,
      { cost_account_id: GWG.id, deductibility_amount_percent: 60, deductible_share: 0.6 })
  })
  test('TAX-05: where the row stays on the asset account, a 0 % share becomes 100 % too — over the limit, the amount unknown, software, no GWG account; the note stays', () => {
    const zero = { deductibility_amount_percent: 0, deductible_share: 0 }
    const full = { deductibility_amount_percent: 100, deductible_share: 1 }
    // A 1.440 € camera at 20 % (1.200,00 €): A4 with the share set right
    assert.deepEqual(assetVerdict(asset({ ...zero, title: 'Fotohaus – Kamera' }), lists, { amount: 1440 }), {
      kind: 'asset', wrong: false, note: A4('Betriebs- und Geschäftsausstattung', '1.200,00 €'), patch: full,
    })
    assert.deepEqual(assetVerdict(asset(zero), lists, {})?.patch, full)
    assert.deepEqual(assetVerdict(asset({ ...zero, cost_account_id: SOFTWARE_AFA.id }), lists, { amount: 120 })?.patch, full)
    assert.deepEqual(assetVerdict(asset({ ...zero, cost_account_id: GWG_AFA.id }), lists, { amount: 1500 })?.patch, full)
    assert.deepEqual(assetVerdict(asset(zero), { cost_accounts: COST.filter(a => a.id !== GWG.id), purchasetax_accounts: PT }, { amount: 381.9 })?.patch, full)
    // A share the model gave stays: nothing to patch
    assert.equal(assetVerdict(asset({ deductibility_amount_percent: 60, deductible_share: 0.6 }), lists, { amount: 1440 })?.patch, undefined)
  })
  test('the GWG account is found by name in another year’s books (every id differs)', () => {
    const next: GuardLists = {
      cost_accounts: COST.map(a => ({ ...a, id: a.id + 100000 })),
      purchasetax_accounts: PT,
    }
    assert.equal(assetVerdict(asset({ cost_account_id: BGA.id + 100000 }), next, { amount: 381.9 })?.patch?.cost_account_id, GWG.id + 100000)
  })
  test('a private row or any other Steuerkonto: no verdict', () => {
    assert.equal(assetVerdict(asset({ title: 'Privatentnahme' }), lists, { amount: 381.9 }), null)
    assert.equal(assetVerdict(s(), lists, { amount: 381.9 }), null)
  })
})

describe('processorVerdict — P0-5 c: a purchase through a payment processor guessed as its fee', () => {
  const fee = (over: Partial<AiSuggestion> = {}) =>
    s({ cost_account_id: GELD.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'PayPal Gebühren', category: 'Sonstiges', ...over })
  const internetbs: VorsteuerFacts = {
    bankText: 'Bezahlung Karte                              MC/900001005|E-COMM        40,65 826 K002 02.06. 08:08|PAYPAL *INTERNETBS|SPESEN: 1,38',
    counterparty: 'PAYPAL *INTERNETBS', fee: 1.38, receipt: 'none',
  }

  test('INTERNETBS shape on „Geschäftskonto & Geldverkehr“: the vendor, „PayPal“, the Spesen sentence; Beleg required; no account change', () => {
    const v = processorVerdict(fee(), lists, internetbs)
    assert.deepEqual(v, {
      kind: 'processor', wrong: true,
      note: '⚠ Kauf bei „INTERNETBS“ über PayPal, keine PayPal-Gebühr — Steuerkonto der gekauften Sache wählen (z. B. „Lizenzgebühren“ für Domain oder Software), Vorsteuerkonto und USt nach der Rechnung; Rechnung anhängen. Die Bankspesen (1,38 €) bleiben eine eigene Zeile mit 0 %.',
      patch: { requires_invoice: true },
    })
    const r = applyVerdict(fee(), v)
    assert.equal(r.cost_account_id, GELD.id)
    assert.equal(r.purchasetax_account_id, KEINE_VST.id)
  })
  test('every processor shape is named as the notes name it', () => {
    const cases: [string, string, string][] = [
      ['PAYPAL *STEAM GAMES', 'STEAM GAMES', 'PayPal'], ['KLARNA*THOMANN', 'THOMANN', 'Klarna'],
      ['MOL*ASP GALERIEBEDARF', 'ASP GALERIEBEDARF', 'Mollie'], ['SQ *CAFE MUSTER', 'CAFE MUSTER', 'Square'],
      ['SUMUP *MARKTSTAND', 'MARKTSTAND', 'SumUp'], ['STRIPE*MUSTER SAAS', 'MUSTER SAAS', 'Stripe'],
    ]
    for (const [cp, vendor, label] of cases) {
      const v = processorVerdict(fee(), lists, { counterparty: cp, receipt: 'read' })
      assert.ok(v?.note?.startsWith(`⚠ Kauf bei „${vendor}“ über ${label}, keine ${label}-Gebühr — `), cp)
    }
  })
  test('Paddle is the seller itself (M5): a purchase from Paddle, never „über Paddle“ from the maker behind the asterisk', () => {
    const PADDLE = '⚠ Kauf bei Paddle (UK, Verkäufer), keine Gebühr — Steuerkonto der gekauften Sache wählen (z. B. „Lizenzgebühren“); Rechnung ohne USt (mit deiner UID): „Drittland Erwerb von Leistungen“ 20 %, Land GB; mit USt: „Keine Vorsteuer“ 0 %.'
    const guess = fee({ title: 'Paddle Gebühr' })
    const v = processorVerdict(guess, lists, at('PADDLE.NET* KLANGIO\\LISBOA\\10'))
    assert.deepEqual(v, { kind: 'processor', wrong: true, note: PADDLE, patch: { requires_invoice: true } })
    assert.doesNotMatch(v!.note!, /KLANGIO|über Paddle/i)
    // „Rechnung anhängen“ only without a receipt; PADDLE* alike
    assert.equal(processorVerdict(guess, lists, { counterparty: 'PADDLE.NET* KLANGIO\\LISBOA\\10', receipt: 'none' })?.note, `${PADDLE} Rechnung anhängen.`)
    assert.equal(processorVerdict(guess, lists, { bankText: card('PADDLE*MUSTER APP'), counterparty: 'PADDLE*MUSTER APP' })?.note, PADDLE)
    // Booked as what was bought: no verdict; nor when the bank text says fee, or for a private row
    assert.equal(processorVerdict(s({ cost_account_id: LIZENZ.id, purchasetax_account_id: DL_ERWERB.id, title: 'Klangio – Abo' }), lists, at('PADDLE.NET* KLANGIO\\LISBOA\\10')), null)
    assert.equal(processorVerdict(guess, lists, at('PADDLE.NET* KLANGIO Gebühr')), null)
    assert.equal(processorVerdict(fee({ title: 'Privatentnahme' }), lists, at('PADDLE.NET* KLANGIO\\LISBOA\\10')), null)
  })
  test('a fee title alone is a fee guess („PayPal Gebühren“, „Transaktionsgebühr“); „Lizenzgebühren“, „Jahresgebühr“, „Domaingebühr“ are not', () => {
    for (const title of ['PayPal Gebühren', 'Transaktionsgebühr', 'Spesen', 'Fee', 'PayPal-Gebühr', 'Bankspesen']) {
      assert.ok(processorVerdict(fee({ cost_account_id: LIZENZ.id, title }), lists, internetbs), title)
      assert.equal(looksLikeFee({ title, category: '' }, 'Lizenzgebühren'), true, title)
    }
    for (const title of ['Lizenzgebühren', 'Jahresgebühr', 'Domaingebühr', 'Internet.bs Domain', 'Reisespesen']) {
      assert.equal(processorVerdict(fee({ cost_account_id: LIZENZ.id, title }), lists, internetbs), null, title)
      assert.equal(looksLikeFee({ title, category: '' }, 'Lizenzgebühren'), false, title)
    }
    assert.equal(looksLikeFee({ title: 'X', category: '' }, 'Geschäftskonto & Geldverkehr'), true)
  })
  test('bankTextSaysFee: „Gebühr“, „Fee“, „Entgelt“ count; the bank’s „SPESEN: 1,38“ and „KURS: 0,85“ do not', () => {
    for (const t of ['PAYPAL *X Gebühr', 'PAYPAL *X GEBUEHR', 'KLARNA*X fee', 'MOL*X Entgelt']) assert.equal(bankTextSaysFee(t), true, t)
    for (const t of [internetbs.bankText!, 'PAYPAL *X|KURS: 0,8512|SPESEN 2,10', '', null, undefined]) assert.equal(bankTextSaysFee(t), false, String(t))
    assert.equal(processorVerdict(fee(), lists, { ...internetbs, bankText: `${internetbs.bankText} Gebühr` }), null)
  })
  test('„Rechnung anhängen“ only without a receipt; no Spesen sentence without a fee', () => {
    assert.equal(processorVerdict(fee(), lists, { counterparty: 'PAYPAL *INTERNETBS', receipt: 'read' })?.note,
      '⚠ Kauf bei „INTERNETBS“ über PayPal, keine PayPal-Gebühr — Steuerkonto der gekauften Sache wählen (z. B. „Lizenzgebühren“ für Domain oder Software), Vorsteuerkonto und USt nach der Rechnung.')
  })
  test('no processor in the bank text, or a private row: no verdict', () => {
    assert.equal(processorVerdict(fee(), lists, at('MUSTER BANK AG')), null)
    assert.equal(processorVerdict(fee({ title: 'Privatentnahme' }), lists, internetbs), null)
  })
})

describe('car costs — which kind (M6 keywords)', () => {
  test('running costs of a car: fuel, charging, parking, garage, tolls, vignette, car wash, workshop, tyres, Pickerl, ÖAMTC', () => {
    for (const cp of [
      'OMV 2345\\WIEN\\1100', 'BP 9213\\WIEN\\1100', 'SHELL AUSTRIA 4711', 'TANKSTELLE MUSTER', 'JET TANKSTELLE', 'TURMOEL 12',
      'SMATRICS', 'IONITY GMBH', 'TESLA SUPERCHARGER', 'LADESTATION MUSTER',
      'PARKGARAGE OPER\\WIEN', 'WIPARK GARAGEN', 'APCOA PARKING', 'EASYPARK', 'HANDYPARKEN WIEN', 'TIEFGARAGE MUSTER',
      'ASFINAG SERVICE', 'STRECKENMAUT A10', 'DIGITALE AUTOBAHNVIGNETTE',
      'WASCHSTRASSE MUSTER', 'AUTOWAESCHE MUSTER', 'AUTOWERKSTATT MUSTER', 'KFZ MUSTER GMBH', 'REIFEN MUSTER', 'FORSTINGER',
      'PICKERL MUSTER', '§ 57a BEGUTACHTUNG MUSTER', 'OEAMTC', 'ÖAMTC STUETZPUNKT', 'ARBÖ',
    ]) {
      assert.equal(carCostKind({ counterparty: cp }, { title: 'X', category: 'Sonstiges' }), 'running', cp)
    }
    // Compounds („Reifenwechsel“), and by the AI's title or category alone
    assert.equal(carCostKind({}, { title: 'Reifenwechsel Muster', category: 'Sonstiges' }), 'running')
    assert.equal(carCostKind({}, { title: 'Tankautomat', category: 'Sonstiges' }), 'running')
    assert.equal(carCostKind({}, { title: 'Muster GmbH', category: 'KFZ' }), 'running')
    // easybank's card text: the merchant before „|SPESEN“ counts, „BP“ there too
    assert.equal(carCostKind({ bankText: card('BP 9213\\WIEN\\1100') }, { title: 'X', category: 'Sonstiges' }), 'running')
  })
  test('rental and car sharing are their own kind', () => {
    for (const cp of ['SIXT GMBH', 'HERTZ UK\\LONDON', 'EUROPCAR WIEN', 'AVIS BUDGET', 'SHARE NOW', 'FREE2MOVE', 'GETAROUND',
      'BUCHBINDER RENT-A-CAR', 'AUTOVERMIETUNG MUSTER', 'MUSTER CAR SHARING', 'CARSHARING MUSTER', 'LEIHWAGEN MUSTER', 'ZIPCAR']) {
      assert.equal(carCostKind({ counterparty: cp }, { title: 'X', category: 'KFZ' }), 'rental', cp)
    }
  })
  test('rides and tickets are never car costs: taxi, Uber, Bolt, ÖBB, Westbahn, flights, Lime, „Mietwagen mit Fahrer“', () => {
    for (const cp of ['TAXI 31300', 'UBER *TRIP', 'BOLT.EU', 'ÖBB TICKETSHOP', 'OEBB PERSONENVERKEHR', 'WESTBAHN', 'AUSTRIAN AIRLINES',
      'RYANAIR', 'LIME*RIDE', 'MUSTER MIETWAGEN MIT FAHRER', 'TAXI 40100 PARKPLATZ']) {
      assert.equal(carCostKind({ counterparty: cp }, { title: 'X', category: 'KFZ' }), null, cp)
    }
  })
  test('look-alikes: Auto-Tune, Autodesk, Parkhotel, JetBrains, PowerShell, MOL*X, a „DIESEL“ store, „Mietwagen“, „Mautner“, a house number „57A“, „BP-12345“', () => {
    const none = { title: 'X', category: 'Sonstiges' }
    for (const cp of ['ANTARES AUTO-TUNE', 'AUTODESK IRELAND', 'PARKHOTEL MUSTER', 'JETBRAINS S.R.O.', 'POWERSHELL KURS', 'MOL*NUKI HOME SOLUTION',
      'DIESEL STORE WIEN', 'MIETWAGEN MUSTER', 'MAUTNER MUSTER', 'GARAGE BAND STUDIO', 'MUSTER GMBH\\HAUPTSTRASSE 57A\\WIEN']) {
      assert.equal(carCostKind({ counterparty: cp }, none), null, cp)
    }
    // „BP“ only as the counterparty's first word, never inside a reference
    assert.equal(carCostKind({ bankText: 'Gutschrift|BP-12345|MUSTER GMBH', counterparty: 'MUSTER GMBH' }, none), null)
    assert.equal(carCostKind({ counterparty: 'BP-12345 MUSTER' }, none), null)
    assert.equal(isCarCost({ counterparty: 'MUSTER GMBH' }, none), false)
  })
  test('TAX-07: the umlaut printed as „oe“ or dropped (OAMTC, ARBO, TURMOL, VERGOLST, OBB); „tank“ only as Tankstelle, tanken, Tankkarte, Tankautomat; „Shell“ only as the first word, alone or with a station number, AUSTRIA, RECHARGE or STATION', () => {
    const none = { title: 'X', category: 'Sonstiges' }
    const debit = (m: string) => ({ bankText: card(m), counterparty: m })
    for (const m of ['OAMTC STUETZPUNKT\\WIEN', 'ARBO PRUEFZENTRUM', 'TURMOL 123\\LINZ', 'VERGOLST\\WIEN', 'SHELL 1234\\WIEN', 'SHELL', 'TANKSTELLE MUSTER', 'TANKSTELLENSHOP MUSTER', 'MUSTER TANKKARTE']) {
      assert.equal(carCostKind(debit(m), none), 'running', m)
    }
    // Shell's charging network and a station by its word (lost with the bare „shell“)
    for (const m of ['SHELL RECHARGE\\WIEN', 'Shell Recharge Solutions', 'SHELL STATION 4711\\GRAZ']) {
      assert.equal(carCostKind(debit(m), none), 'running', m)
    }
    assert.equal(carCostKind({}, { title: 'Tanken Wien', category: 'Sonstiges' }), 'running')
    for (const m of ['Think Tank Consulting GmbH', 'Tankred Muster', 'SHELL RECORDS\\LONDON', 'MUSTER SHELL GMBH']) {
      assert.equal(carCostKind(debit(m), none), null, m)
    }
    // The ÖAMTC's membership fee by SEPA, its name printed with the umlaut, as „OE“ or without it
    for (const holder of ['ÖAMTC', 'OEAMTC', 'OAMTC']) {
      assert.equal(carCostKind({ bankText: `Mitgliedsbeitrag 2026 OG/900001022|BAWAATWWXXX|${holder}`, counterparty: holder }, { title: 'Mitgliedsbeitrag', category: 'Sonstiges' }), 'running', holder)
    }
    // „OBB“ is the ÖBB: a ticket stays no car cost, whatever the category
    assert.equal(carCostKind({ counterparty: 'OBB PV AG\\WIEN' }, { title: 'Ticket Wien–Graz', category: 'KFZ' }), null)
  })
  test('the receipt reader decides when it read the receipt: its null wins over a keyword', () => {
    assert.equal(carCostKind({ counterparty: 'MUSTER GMBH', carCost: 'running' }, { title: 'X', category: 'Sonstiges' }), 'running')
    assert.equal(carCostKind({ counterparty: 'OMV 2345', carCost: null }, { title: 'X', category: 'KFZ' }), null)
    assert.equal(carCostKind({ counterparty: 'OMV 2345', carCost: 'rental' }, { title: 'X', category: 'Sonstiges' }), 'rental')
    assert.equal(isCarCost({ counterparty: 'OMV 2345', carCost: undefined }, { title: 'X', category: 'Sonstiges' }), true)
  })
  test('privateWithdrawalAccount: „Privatentnahmen (allgemein)“ by name, else the only „Privatentnahme…“', () => {
    assert.equal(privateWithdrawalAccount(COST), PRIVAT)
    assert.equal(privateWithdrawalAccount([{ id: 1, name: ' Privatentnahmen  (Allgemein) ' }])?.id, 1)
    assert.equal(privateWithdrawalAccount([{ id: 2, name: 'Privatentnahme' }])?.id, 2)
    assert.equal(privateWithdrawalAccount([{ id: 2, name: 'Privatentnahme Kfz' }, { id: 3, name: 'Privatentnahme Sonst' }]), undefined)
    assert.equal(privateWithdrawalAccount(null), undefined)
  })
})

describe('carVerdict — decisions H2: the owner’s own car runs on Kilometergeld', () => {
  const KM1 = '⚠ Kfz-Kosten fürs eigene Auto — mit dem Kilometergeld abgegolten, keine Betriebsausgabe: als Privatentnahme vorgeschlagen („Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 %). Mietwagen oder Carsharing auf Geschäftsreise? Dann ein betriebliches Steuerkonto (z. B. „Reisekosten (Fahrtkosten)“) mit „Keine Vorsteuer“, 0 % (§ 12 Abs 2 Z 2 lit b UStG).'
  const KR1 = '⚠ Mietwagen/Carsharing — keine Vorsteuer (§ 12 Abs 2 Z 2 lit b UStG): 0 %, „Keine Vorsteuer“. Privat genutzt? Dann „Privatentnahmen (allgemein)“. Elektroauto? Dann „Vorsteuer Inland“ mit dem Satz vom Beleg.'
  const KR2 = '⚠ Mietwagen/Carsharing im Ausland — ausländische USt ist hier nicht abziehbar: 0 %, „Keine Vorsteuer“. Privat genutzt? Dann „Privatentnahmen (allgemein)“.'
  const fuel = (over: Partial<AiSuggestion> = {}) => s({ cost_account_id: FAHRT.id, title: 'OMV Tanken', category: 'Reise', ...over })

  test('Austrian fuel: a Privatentnahme on „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 %, no Beleg, KM1, wrong', () => {
    const v = carVerdict(fuel(), lists, at('OMV 2345\\WIEN\\1100'))
    assert.deepEqual(v, {
      kind: 'car', wrong: true, note: KM1,
      patch: {
        cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0,
        category: 'Privatentnahme', title: 'Privatentnahme – OMV 2345', requires_invoice: false,
      },
    })
    const r = applyVerdict(fuel(), v)
    assert.equal(r.certainty, 'niedrig')
    assert.ok(r.reasoning.startsWith(KM1))
    assert.equal(settlesPrivate(v), true)
  })
  test('every running cost gets the same proposal: parking, vignette, toll, wash, workshop, tyres, Pickerl, ÖAMTC, charging', () => {
    for (const cp of ['PARKGARAGE OPER\\WIEN', 'ASFINAG SERVICE', 'STRECKENMAUT A10', 'WASCHSTRASSE MUSTER', 'AUTOWERKSTATT MUSTER',
      'REIFEN MUSTER', 'PICKERL MUSTER', 'OEAMTC', 'SMATRICS']) {
      const v = carVerdict(fuel({ title: 'X' }), lists, at(cp))
      assert.equal(v?.note, KM1, cp)
      assert.equal(v?.patch?.cost_account_id, PRIVAT.id, cp)
    }
  })
  test('abroad alike: fuel in Germany on „Keine Vorsteuer“ 0 % is a Privatentnahme too', () => {
    const v = carVerdict(fuel({ country: 'DE', supplier_region: 'EU', purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, at('ARAL 1234\\MUENCHEN'))
    assert.equal(v?.note, KM1)
    assert.equal(v?.patch?.title, 'Privatentnahme – ARAL 1234')
    assert.equal(v?.wrong, true)
  })
  test('the title: the counterparty’s name, else the bank text’s merchant, else the AI’s title — at most 50 characters', () => {
    const long = carVerdict(fuel(), lists, at('TANKSTELLE MUSTERMANN UND SOEHNE GESELLSCHAFT MBH UND CO KG\\WIEN'))
    assert.equal(long?.patch?.title, 'Privatentnahme – TANKSTELLE MUSTERMANN UND SOEHNE')
    assert.ok((long?.patch?.title ?? '').length <= 50)
    assert.equal(carVerdict(fuel(), lists, { bankText: card('SHELL 4711\\WIEN\\1100') })?.patch?.title, 'Privatentnahme – SHELL 4711')
    assert.equal(carVerdict(fuel({ title: 'Vignette 2026' }), lists, {})?.patch?.title, 'Privatentnahme – Vignette 2026')
  })
  test('a year without „Privatentnahmen“: no account switch, no Vorsteuer, the note says to create the account and book it so', () => {
    const v = carVerdict(fuel(), { cost_accounts: COST.filter(a => a.id !== PRIVAT.id), purchasetax_accounts: PT }, at('OMV 2345'))
    assert.deepEqual(v?.patch, { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 })
    assert.equal(v?.note, '⚠ Kfz-Kosten fürs eigene Auto — mit dem Kilometergeld abgegolten, keine Betriebsausgabe: als Privatentnahme buchen — „Privatentnahmen (allgemein)“ gibt es in bookamat nicht: dort anlegen, dann mit „Keine Vorsteuer“, 0 % buchen. Mietwagen oder Carsharing auf Geschäftsreise? Dann ein betriebliches Steuerkonto (z. B. „Reisekosten (Fahrtkosten)“) mit „Keine Vorsteuer“, 0 % (§ 12 Abs 2 Z 2 lit b UStG).')
  })
  test('a row the AI called private is left to the private checks — except a running cost already on a private Steuerkonto: silent', () => {
    // Private title on a business account: the private checks say which account to pick
    assert.equal(carVerdict(fuel({ title: 'Privatentnahme' }), lists, at('OMV 2345')), null)
    // A rental the AI called private: the private checks again
    assert.equal(carVerdict(fuel({ cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, at('SIXT GMBH')), null)
    // The proposal itself: nothing more to say, the same object
    const own = fuel({ cost_account_id: PRIVAT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, title: 'Privatentnahme', category: 'Privatentnahme', requires_invoice: false })
    const v = carVerdict(own, lists, at('OMV 2345'))
    assert.deepEqual(v, { kind: 'car', wrong: false })
    assert.equal(applyVerdict(own, v), own)
    assert.equal(settlesPrivate(v), true)
    // A Vorsteuer on it is set right without a note
    const vat = carVerdict({ ...own, purchasetax_account_id: VST_INLAND.id, tax_percent: 20 }, lists, at('OMV 2345'))
    assert.deepEqual(vat, { kind: 'car', wrong: false, patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 } })
  })
  test('a rental in Austria: business, 0 % „Keine Vorsteuer“, KR1; the Steuerkonto stays', () => {
    const rental = s({ cost_account_id: REISE.id, title: 'Sixt Mietwagen', category: 'Reise' })
    assert.deepEqual(carVerdict(rental, lists, at('SIXT GMBH\\WIEN')), {
      kind: 'car', wrong: true, note: KR1, patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 },
    })
  })
  test('a rental abroad: KR2; already „Keine Vorsteuer“ 0 % (REGEL 0c, the Hertz UK shape): the note only, not wrong', () => {
    const hertz = s({ cost_account_id: REISE.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, country: 'GB', supplier_region: 'third_country', title: 'Hertz UK', category: 'Reise' })
    const v = carVerdict(hertz, lists, { bankText: card('HERTZ UK\\LONDON', '252,00 GBP'), counterparty: 'HERTZ UK\\LONDON' })
    assert.deepEqual(v, { kind: 'car', wrong: false, note: KR2 })
    assert.equal(applyVerdict(hertz, v).certainty, 'niedrig')
    // On a reverse-charge account abroad: corrected
    assert.deepEqual(carVerdict({ ...hertz, purchasetax_account_id: DL_ERWERB.id, tax_percent: 20 }, lists, at('HERTZ UK'))?.patch,
      { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 })
  })
  test('a rental on an asset or a Steuerkonto without „Keine Vorsteuer“: „Reisekosten (Fahrtkosten)“, the switch named', () => {
    const v = carVerdict(s({ cost_account_id: BGA.id, title: 'Europcar', category: 'Hardware' }), lists, at('EUROPCAR WIEN'))
    assert.deepEqual(v, {
      kind: 'car', wrong: true,
      note: `${KR1} Steuerkonto „Betriebs- und Geschäftsausstattung“ → „Reisekosten (Fahrtkosten)“.`,
      patch: { cost_account_id: REISE.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 },
    })
    // Nothing switches it (a receipt from the phone): asked for
    assert.equal(carVerdict(s({ cost_account_id: BGA.id, title: 'Europcar', category: 'Hardware' }), lists, at('EUROPCAR WIEN'), false)?.note,
      `${KR1} Steuerkonto „Reisekosten (Fahrtkosten)“ wählen.`)
    const odd = { id: 9003, name: 'Mobilität', purchasetaxaccounts: link(VST_INLAND) }
    assert.equal(carVerdict(s({ cost_account_id: odd.id }), withCost(odd), at('SHARE NOW'))?.patch?.cost_account_id, REISE.id)
    // No Steuerkonto, or an id bookamat lacks: only where it goes is named (IMPORT-3)
    for (const id of [0, 999]) {
      assert.deepEqual(carVerdict(s({ cost_account_id: id, title: 'Sixt Mietwagen', category: 'Reise' }), lists, at('SIXT GMBH\\WIEN')), {
        kind: 'car', wrong: true,
        note: `${KR1} Steuerkonto → „Reisekosten (Fahrtkosten)“.`,
        patch: { cost_account_id: REISE.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 },
      }, String(id))
    }
    // „Kilometergelder“ is the allowance for the own car, never a rental's account
    const km = { id: 28202, name: 'Kilometergelder', deductibility_tax_percent: '0.00', deductibility_amount_percent: '100.00', purchasetaxaccounts: link(KEINE_VST) }
    assert.equal(carVerdict(s({ cost_account_id: km.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), withCost(km), at('SIXT GMBH'))?.patch?.cost_account_id, REISE.id)
  })
  test('rides are no car costs: taxi, Uber and the train keep their Vorsteuer', () => {
    for (const cp of ['TAXI 31300', 'UBER *TRIP', 'ÖBB TICKETSHOP']) assert.equal(carVerdict(fuel({ title: 'Fahrt' }), lists, at(cp)), null, cp)
  })
})

// W5 (Bookmatic): the car-cost type, the „Privatentnahmen“ finder and the rental rule are defined
// once, so Job 1 and the Belege form cannot drift apart. Mado has no Belege form yet: they are
// lib/expenses/expense-guards.ts's until it comes (Job 2, item 10)
describe('one definition: the car-cost type, the Privatentnahmen finder and the rental rule', () => {
  test('CarCost is the two kinds; privateWithdrawalAccount and fitsCarRental are functions of this module', () => {
    const kinds: CarCost[] = ['running', 'rental']
    assert.deepEqual(kinds, ['running', 'rental'])
    assert.equal(typeof privateWithdrawalAccount, 'function')
    assert.equal(typeof fitsCarRental, 'function')
  })
  test('no other module in lib/expenses declares a CarCost type, a privateWithdrawalAccount or a fitsCarRental of its own', () => {
    const LIB = join(import.meta.dirname, '..')
    const files = readdirSync(LIB).filter(f => f.endsWith('.ts'))
    const declaring = (re: RegExp) => files.filter(f => re.test(readFileSync(join(LIB, f), 'utf8')))
    assert.deepEqual(declaring(/\btype\s+CarCost\s*=/), ['expense-guards.ts'])
    assert.deepEqual(declaring(/\b(?:function\s+privateWithdrawalAccount\b|privateWithdrawalAccount\s*=)/), ['expense-guards.ts'])
    assert.deepEqual(declaring(/\b(?:function\s+fitsCarRental\b|fitsCarRental\s*=)/), ['expense-guards.ts'])
  })
  test('a rental lands on its own Steuerkonto where it may stay, else „Reisekosten (Fahrtkosten)“', () => {
    const km = { id: 28202, name: 'Kilometergelder', deductibility_tax_percent: '0.00', deductibility_amount_percent: '100.00', purchasetaxaccounts: link(KEINE_VST) }
    const mobil = { id: 9003, name: 'Mobilität', purchasetaxaccounts: link(VST_INLAND) }
    const books = withCost(km, mobil)
    const expected: [BookamatAccount, number][] = [
      [REISE, REISE.id], [FAHRT, FAHRT.id], [LIZENZ, LIZENZ.id], [BUERO, BUERO.id], [GWG, GWG.id], [GELD, GELD.id], [BESPRECHUNG, BESPRECHUNG.id],
      // An Anlagenkonto, „Kilometergelder“, one without „Keine Vorsteuer“: moved
      [BGA, REISE.id], [GWG_AFA, REISE.id], [SOFTWARE_AFA, REISE.id], [km, REISE.id], [mobil, REISE.id], [EUST_KONTO, REISE.id],
    ]
    for (const [account, id] of expected) {
      const job1 = carVerdict(s({ cost_account_id: account.id, title: 'Sixt Mietwagen', category: 'Reise' }), books, at('SIXT GMBH\\WIEN'))
      assert.equal(job1?.patch?.cost_account_id ?? account.id, id, account.name)
      assert.equal(fitsCarRental(account, books.purchasetax_accounts), id === account.id, account.name)
    }
  })
})

describe('supplierVerdict — the Austrian UID (Amazon) and the UID’s country', () => {
  const amazonFacts: VorsteuerFacts = {
    vatShown: true, vatRates: [20], receiptVatin: 'ATU73569248', receipt: 'read',
    bankText: '028-1234567-1234567 AMZN Mktp DE 6ABCDEFGH|OG/900001017|TUBDDEDDXXX DE00000000000000000000|AMAZON PAYMENTS EUROPE',
    counterparty: 'AMAZON PAYMENTS EUROPE',
  }
  const amazon = (over: Partial<AiSuggestion> = {}) => s({
    cost_account_id: BUERO.id, purchasetax_account_id: IG_ERWERB_LIEF.id, country: 'LU', supplier_region: 'EU',
    vatin: 'LU12345678', title: 'Amazon – Kabel', category: 'Hardware', ...over,
  })
  const U1 = (from: string, rate = '20', extra = '') =>
    `⚠ Österreichische USt (${rate} %) mit ATU-Nummer ATU73569248 auf dem Beleg — Inlandsumsatz, kein Reverse Charge: ${from} → „Vorsteuer Inland“, Land Österreich.${extra}`
  const domestic = { purchasetax_account_id: VST_INLAND.id, supplier_region: 'AT', country: '', vatin: 'ATU73569248' }

  test('Amazon EU shape: IG Erwerb von Lieferungen, LU, the reader’s ATU, 20 % → „Vorsteuer Inland“ 20 %, Austria (booked as an empty country), the ATU; U1, no Amazon Business tip (D23); wrong', () => {
    const r = supplierVerdict(amazon(), lists, amazonFacts)
    assert.equal(r.atuDomestic, true)
    assert.deepEqual(r.verdict, {
      kind: 'atu', wrong: true, note: U1('„IG Erwerb von Lieferungen“'),
      patch: { ...domestic, tax_percent: 20 },
    })
    assert.doesNotMatch(r.verdict?.note ?? '', /Amazon-Business-Konto/)
  })
  test('the ATU from the model, from the reader, or the only one in the text when neither gave an Austrian one; never the owner’s own', () => {
    const noAmazon = { ...amazonFacts, bankText: 'MUSTER HANDEL', counterparty: 'MUSTER HANDEL' }
    const plain = { title: 'Muster – Kabel' }
    assert.equal(supplierVerdict(amazon({ ...plain, vatin: 'ATU73569248' }), lists, { ...noAmazon, receiptVatin: null }).verdict?.note, U1('„IG Erwerb von Lieferungen“'))
    assert.equal(supplierVerdict(amazon(plain), lists, noAmazon).verdict?.note, U1('„IG Erwerb von Lieferungen“'))
    // Both gave the owner's own UID: the text's only other ATU
    const own = supplierVerdict(amazon({ ...plain, vatin: OWN_VATIN }), lists, { ...noAmazon, receiptVatin: OWN_VATIN, textAtu: 'ATU73569248' })
    assert.equal(own.verdict?.patch?.vatin, 'ATU73569248')
    // A foreign UID that was read does not hide the text's ATU (owner answer 3): Austrian
    // VAT with an ATU number on the receipt is a domestic supply
    const foreign = supplierVerdict(amazon(plain), lists, { ...noAmazon, receiptVatin: 'DE123456789', textAtu: 'ATU73569248' })
    assert.equal(foreign.atuDomestic, true)
    assert.equal(foreign.verdict?.kind, 'atu')
    assert.equal(foreign.verdict?.patch?.vatin, 'ATU73569248')
    // … but only with Austrian VAT on the receipt
    assert.deepEqual(supplierVerdict(amazon(plain), lists, { ...noAmazon, receiptVatin: 'DE123456789', textAtu: 'ATU73569248', vatRates: [19] }),
      { verdict: null, atuDomestic: false })
    // The owner's own UID alone: nothing
    assert.equal(supplierVerdict(amazon({ ...plain, vatin: OWN_VATIN }), lists, { ...noAmazon, receiptVatin: null }).atuDomestic, false)
  })
  test('TAX-03: Amazon read with a LU number, its ATU only in the text, 20 % → U1, the LU number said both ways (TAX-03 b); on „Keine Vorsteuer“ asked both ways', () => {
    const keyword = { ...amazonFacts, receiptVatin: null, textAtu: 'ATU73569248' }
    const lu = amazon({ vatin: 'LU87654321', country: 'LU', supplier_region: 'EU' })
    const CAVEAT_LU = ' Gelesen wurde aber die UID LU87654321: gehört die ATU-Nummer z. B. dem Marktplatz, nicht dem Verkäufer, dann „Keine Vorsteuer“ mit 0 %, Land LU und UID LU87654321.'
    assert.deepEqual(supplierVerdict(lu, lists, keyword), {
      atuDomestic: true,
      verdict: {
        kind: 'atu', wrong: true, note: U1('„IG Erwerb von Lieferungen“', '20', CAVEAT_LU),
        patch: { purchasetax_account_id: VST_INLAND.id, tax_percent: 20, supplier_region: 'AT', country: '', vatin: 'ATU73569248' },
      },
    })
    // The reader's LU number alike
    assert.equal(supplierVerdict(amazon({ vatin: '' }), lists, { ...keyword, receiptVatin: 'LU87654321' }).verdict?.note, U1('„IG Erwerb von Lieferungen“', '20', CAVEAT_LU))
    const kv = supplierVerdict({ ...lu, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }, lists, keyword).verdict
    assert.equal(kv?.wrong, false)
    assert.ok(kv?.note?.startsWith('⚠ Österreichische USt (20 %) und die ATU-Nummer ATU73569248 auf dem Beleg, gelesen wurde aber die UID LU87654321:'), kv?.note)
  })
  test('TAX-03 (b): only the text’s ATU over a foreign UID that was read, on „Vorsteuer Inland“ — the same fix, said: the ATU may be a marketplace’s beside an OSS seller’s UID', () => {
    const keyword = { ...amazonFacts, receiptVatin: null, textAtu: 'ATU73569248', bankText: 'MUSTER SP Z O O', counterparty: 'MUSTER SP Z O O' }
    const pl = amazon({ purchasetax_account_id: VST_INLAND.id, country: 'PL', supplier_region: 'EU', vatin: 'PL1234567890', title: 'Muster – Lampe' })
    const fix = { supplier_region: 'AT', country: '', vatin: 'ATU73569248' }
    const SAID = '⚠ UID PL1234567890 gelesen, auf dem Beleg steht aber auch die ATU-Nummer ATU73569248: als Inlandsumsatz vorgeschlagen (Land Österreich, UID ATU73569248), falls die ATU-Nummer dem Verkäufer gehört. Gehört sie z. B. dem Marktplatz? Dann „Keine Vorsteuer“ mit 0 %, Land PL und UID PL1234567890.'
    assert.deepEqual(supplierVerdict(pl, lists, keyword), { atuDomestic: true, verdict: { kind: 'atu', wrong: false, note: SAID, patch: fix } })
    assert.equal(applyVerdict(pl, supplierVerdict(pl, lists, keyword).verdict).certainty, 'niedrig')
    // The reader's foreign UID alike, the model's country already Austrian
    assert.equal(supplierVerdict({ ...pl, vatin: '', country: '', supplier_region: 'AT' }, lists, { ...keyword, receiptVatin: 'PL1234567890' }).verdict?.note, SAID)
    // Silent as before: the ATU read by the model or the reader; no UID read; a car row
    assert.deepEqual(supplierVerdict(pl, lists, { ...keyword, receiptVatin: 'ATU73569248' }).verdict, { kind: 'atu', wrong: false, patch: fix })
    assert.deepEqual(supplierVerdict({ ...pl, vatin: '' }, lists, keyword).verdict, { kind: 'atu', wrong: false, patch: fix })
    assert.deepEqual(supplierVerdict({ ...pl, title: 'Tanken' }, lists, keyword).verdict, { kind: 'atu', wrong: false, patch: fix })
    // A vendor hint stating an Austrian seat: the ATU is the seller's — silent
    assert.deepEqual(supplierVerdict(pl, lists, { ...keyword, hintCountry: '' }).verdict, { kind: 'atu', wrong: false, patch: fix })
    assert.deepEqual(supplierVerdict(pl, lists, { ...keyword, hintCountry: 'AT' }).verdict, { kind: 'atu', wrong: false, patch: fix })
    assert.equal(supplierVerdict(pl, lists, { ...keyword, hintCountry: 'PL' }).verdict?.note, SAID)
  })
  test('TAX-03 (b) on Amazon as anywhere: its own invoices print the ATU as the seller’s (read by the model or the reader) — silent; a LU number read beside a text-only ATU is said', () => {
    const keyword = { ...amazonFacts, receiptVatin: null, textAtu: 'ATU73569248' }
    const fix = { supplier_region: 'AT', country: '', vatin: 'ATU73569248' }
    const vi = amazon({ purchasetax_account_id: VST_INLAND.id, vatin: 'LU87654321', country: 'LU', supplier_region: 'EU' })
    // Amazon Business EU S.à r.l.'s invoice: „Verkauft von …, USt-IDNr. ATU73569248“, no other VAT number
    assert.deepEqual(supplierVerdict({ ...vi, vatin: 'ATU73569248' }, lists, keyword).verdict, { kind: 'atu', wrong: false, patch: fix })
    assert.deepEqual(supplierVerdict({ ...vi, vatin: '' }, lists, { ...keyword, receiptVatin: 'ATU73569248' }).verdict, { kind: 'atu', wrong: false, patch: fix })
    // A LU number read beside the text's ATU: said, the row „niedrig“
    const lu = supplierVerdict(vi, lists, keyword).verdict
    assert.match(lu?.note ?? '', /^⚠ UID LU87654321 gelesen, .* Land LU und UID LU87654321\.$/)
    assert.equal(applyVerdict(vi, lu).certainty, 'niedrig')
  })
  test('TAX-03 (b) in U1 and U2: the text’s ATU beside a foreign UID that was read — the reverse charge moved with the caveat, „Keine Vorsteuer“ asked both ways', () => {
    const keyword = { ...amazonFacts, receiptVatin: null, textAtu: 'ATU73569248', bankText: 'MUSTER SP Z O O', counterparty: 'MUSTER SP Z O O' }
    const ig = amazon({ vatin: 'PL1234567890', country: 'PL', title: 'Muster – Lampe' })
    const CAVEAT = ' Gelesen wurde aber die UID PL1234567890: gehört die ATU-Nummer z. B. dem Marktplatz, nicht dem Verkäufer, dann „Keine Vorsteuer“ mit 0 %, Land PL und UID PL1234567890.'
    const u1 = supplierVerdict(ig, lists, keyword).verdict
    assert.equal(u1?.note, U1('„IG Erwerb von Lieferungen“', '20', CAVEAT))
    assert.equal(u1?.patch?.purchasetax_account_id, VST_INLAND.id)
    // On Amazon's marketplace the same: no Amazon Business tip after the caveat (D23)
    assert.equal(supplierVerdict(ig, lists, { ...keyword, bankText: amazonFacts.bankText, counterparty: amazonFacts.counterparty }).verdict?.note,
      U1('„IG Erwerb von Lieferungen“', '20', CAVEAT))
    const kv = supplierVerdict({ ...ig, purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }, lists, keyword).verdict
    assert.deepEqual(kv, { kind: 'atu', wrong: false,
      note: '⚠ Österreichische USt (20 %) und die ATU-Nummer ATU73569248 auf dem Beleg, gelesen wurde aber die UID PL1234567890: gehört die ATU-Nummer dem Verkäufer, dann „Vorsteuer Inland“ mit 20 %, Land Österreich und UID ATU73569248 wählen; gehört sie z. B. dem Marktplatz, „Keine Vorsteuer“ mit 0 %, Land PL und UID PL1234567890.' })
    // U3 („Vorsteuer Inland“ not linked to the Steuerkonto) carries it too
    const odd = { id: 9004, name: 'Wareneinkauf EU', purchasetaxaccounts: link(IG_ERWERB_LIEF, KEINE_VST) }
    assert.equal(supplierVerdict({ ...ig, cost_account_id: odd.id }, withCost(odd), keyword).verdict?.note,
      `⚠ Österreichische USt mit ATU-Nummer ATU73569248 auf dem Beleg — Inlandsumsatz, kein Reverse Charge; „Vorsteuer Inland“ ist mit „Wareneinkauf EU“ nicht verknüpft: Steuerkonto prüfen.${CAVEAT}`)
    // A vendor hint stating an Austrian seat: plain U1
    assert.equal(supplierVerdict(ig, lists, { ...keyword, hintCountry: '' }).verdict?.note, U1('„IG Erwerb von Lieferungen“'))
  })
  test('D23: no Amazon Business tip — Amazon Business EU charges Austrian VAT to businesses too: Mktp, AMZNBusiness and AWS get the same U1', () => {
    const business = { ...amazonFacts, bankText: '303-3333333-4444444 AMZNBusiness 9ZYXWV8UTSRQ7PON|OG/000000689|AMAZON BUSINESS EU SARL', counterparty: 'AMAZON BUSINESS EU SARL' }
    const aws = { ...amazonFacts, receiptVatin: 'ATU73569248', bankText: 'AWS EMEA|AMAZON WEB SERVICES EMEA SARL', counterparty: 'AMAZON WEB SERVICES EMEA SARL' }
    for (const [facts, title] of [[amazonFacts, 'Amazon – Kabel'], [business, 'Amazon Business – Kabel'], [aws, 'AWS – EC2 10/2026'], [amazonFacts, 'Amazon – AWS Lehrbuch']] as const) {
      const note = supplierVerdict(amazon({ title }), lists, facts).verdict?.note ?? ''
      assert.equal(note, U1('„IG Erwerb von Lieferungen“'), title)
      assert.doesNotMatch(note, /Amazon-Business-Konto/, title)
    }
  })
  test('only with VAT shown at Austrian rates: 19 % or no VAT → no verdict; 4,9 % is Austrian (H1)', () => {
    assert.equal(supplierVerdict(amazon(), lists, { ...amazonFacts, vatRates: [19] }).verdict, null)
    assert.equal(supplierVerdict(amazon(), lists, { ...amazonFacts, vatShown: false }).verdict, null)
    assert.equal(supplierVerdict(amazon(), lists, { ...amazonFacts, vatShown: undefined }).atuDomestic, false)
    const v = supplierVerdict(amazon(), lists, { ...amazonFacts, vatRates: [4.9] }).verdict
    assert.equal(v?.note, U1('„IG Erwerb von Lieferungen“', '4,9'))
    assert.equal(v?.patch?.tax_percent, 4.9)
  })
  test('the year’s „Vorsteuer Inland“ rates decide which are Austrian (its tax_values), AT_VAT_RATES without them', () => {
    const noValues = PT.map(a => a.id === VST_INLAND.id ? { ...a, tax_values: undefined } : a)
    assert.equal(supplierVerdict(amazon(), { cost_accounts: COST, purchasetax_accounts: noValues }, { ...amazonFacts, vatRates: [13] }).verdict?.patch?.tax_percent, 13)
    const only20 = PT.map(a => a.id === VST_INLAND.id ? { ...a, tax_values: ['20.00'] } : a)
    assert.equal(supplierVerdict(amazon(), { cost_accounts: COST, purchasetax_accounts: only20 }, { ...amazonFacts, vatRates: [10] }).verdict, null)
  })
  test('two Austrian rates: the model’s if among them, else the highest; U1 asks to split', () => {
    const split = ' Mehrere Steuersätze (10 %, 20 %) — Zeilen nach Steuersatz aufteilen.'
    const v10 = supplierVerdict(amazon({ tax_percent: 10 }), lists, { ...amazonFacts, vatRates: [20, 10] }).verdict
    assert.equal(v10?.patch?.tax_percent, 10)
    assert.equal(v10?.note, U1('„IG Erwerb von Lieferungen“', '10', split))
    assert.equal(supplierVerdict(amazon({ tax_percent: 13 }), lists, { ...amazonFacts, vatRates: [10, 20] }).verdict?.patch?.tax_percent, 20)
  })
  test('VAT shown, no rate readable: the model’s Austrian rate, else 20 %; „Steuersatz am Beleg prüfen“', () => {
    const v13 = supplierVerdict(amazon({ tax_percent: 13 }), lists, { ...amazonFacts, vatRates: [] }).verdict
    assert.equal(v13?.patch?.tax_percent, 13)
    assert.equal(v13?.note, U1('„IG Erwerb von Lieferungen“', '13', ' Steuersatz am Beleg prüfen.'))
    assert.equal(supplierVerdict(amazon({ tax_percent: 0 }), lists, { ...amazonFacts, vatRates: undefined }).verdict?.patch?.tax_percent, 20)
  })
  test('M3: every account that is neither „Vorsteuer Inland“ nor „Keine Vorsteuer“ is switched — refund, sales side, Einfuhr, an unknown id, none', () => {
    const cases: [number, string][] = [
      [RUECK_EU.id, '„Vorsteuer Rückforderung EU“'], [IG_LIEFERUNGEN.id, '„IG Lieferungen“'],
      [EUST.id, '„Einfuhr-UST (Zollbehörde)“'], [9999, 'Vorsteuerkonto-ID 9999'], [0, 'kein Vorsteuerkonto'],
    ]
    for (const [id, from] of cases) {
      const v = supplierVerdict(amazon({ purchasetax_account_id: id }), lists, amazonFacts).verdict
      assert.equal(v?.note, U1(from), from)
      assert.equal(v?.patch?.purchasetax_account_id, VST_INLAND.id, from)
      assert.equal(v?.wrong, true, from)
    }
  })
  test('„Keine Vorsteuer“ is asked (U2), not switched — not on a car or a private row', () => {
    const kv = amazon({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 })
    assert.deepEqual(supplierVerdict(kv, lists, amazonFacts).verdict, {
      kind: 'atu', wrong: false,
      note: '⚠ Österreichische USt (20 %) mit ATU-Nummer ATU73569248 auf dem Beleg, aber „Keine Vorsteuer“ — abziehbar? Dann „Vorsteuer Inland“ mit 20 % wählen.',
    })
    // A car row: only the silent fix (the car verdict decides the accounts)
    const fuel = s({ cost_account_id: FAHRT.id, purchasetax_account_id: KEINE_VST.id, tax_percent: 0, country: 'AT', supplier_region: 'AT', vatin: '' })
    assert.deepEqual(supplierVerdict(fuel, lists, { ...amazonFacts, counterparty: 'OMV 2345', bankText: card('OMV 2345') }).verdict,
      { kind: 'atu', wrong: false, patch: { supplier_region: 'AT', country: '', vatin: 'ATU73569248' } })
    const priv = { ...kv, title: 'Privatentnahme' }
    assert.equal(supplierVerdict(priv, lists, amazonFacts).verdict, null)
    assert.equal(supplierVerdict(priv, lists, amazonFacts).atuDomestic, true)
  })
  test('„Vorsteuer Inland“ not linked to the Steuerkonto: U3, the account kept', () => {
    const odd = { id: 9004, name: 'Wareneinkauf EU', purchasetaxaccounts: link(IG_ERWERB_LIEF, KEINE_VST) }
    assert.deepEqual(supplierVerdict(amazon({ cost_account_id: odd.id }), withCost(odd), amazonFacts).verdict, {
      kind: 'atu', wrong: true,
      note: '⚠ Österreichische USt mit ATU-Nummer ATU73569248 auf dem Beleg — Inlandsumsatz, kein Reverse Charge; „Vorsteuer Inland“ ist mit „Wareneinkauf EU“ nicht verknüpft: Steuerkonto prüfen.',
    })
  })
  test('already „Vorsteuer Inland“ with LU: region, country and UID set right silently (certainty kept); right already: no verdict', () => {
    const v = supplierVerdict(amazon({ purchasetax_account_id: VST_INLAND.id }), lists, amazonFacts).verdict
    assert.deepEqual(v, { kind: 'atu', wrong: false, patch: { supplier_region: 'AT', country: '', vatin: 'ATU73569248' } })
    assert.equal(applyVerdict(amazon({ purchasetax_account_id: VST_INLAND.id }), v).certainty, 'hoch')
    const right = amazon({ purchasetax_account_id: VST_INLAND.id, country: '', supplier_region: 'AT', vatin: 'ATU 735 692 48' })
    assert.deepEqual(supplierVerdict(right, lists, amazonFacts), { verdict: null, atuDomestic: true })
  })
  test('the country follows the UID: DE → PL, CN → IT (region EU), EL… → GR; U4, not wrong', () => {
    const seller = (country: string, vatin: string) => s({ cost_account_id: BUERO.id, country, supplier_region: country === 'CN' ? 'third_country' : 'EU', vatin })
    assert.deepEqual(supplierVerdict(seller('DE', 'PL1234567890'), lists, {}).verdict, {
      kind: 'uid-country', wrong: false, note: '⚠ Land „DE“ → „PL“ laut UID des Lieferanten (PL1234567890).',
      patch: { country: 'PL', supplier_region: 'EU' },
    })
    assert.deepEqual(supplierVerdict(seller('CN', 'IT12345678901'), lists, {}).verdict?.patch, { country: 'IT', supplier_region: 'EU' })
    assert.deepEqual(supplierVerdict(seller('DE', 'EL123456789'), lists, {}).verdict?.patch, { country: 'GR', supplier_region: 'EU' })
    // The reader's UID when the model gave none
    assert.equal(supplierVerdict(seller('DE', ''), lists, { receiptVatin: 'PL1234567890' }).verdict?.patch?.country, 'PL')
  })
  test('no country change: a vendor hint states the seat; an Austrian seat (NUKI); XI (L1); an EU OSS number; no UID; the same country', () => {
    const seller = (over: Partial<AiSuggestion>) => s({ cost_account_id: BUERO.id, country: 'DE', supplier_region: 'EU', ...over })
    assert.equal(supplierVerdict(seller({ vatin: 'PL1234567890' }), lists, { hintCountry: 'DE' }).verdict, null)
    assert.equal(supplierVerdict(seller({ vatin: 'PL1234567890' }), lists, { hintCountry: '' }).verdict, null)
    assert.equal(supplierVerdict(seller({ country: '', supplier_region: 'AT', vatin: 'DE123456789' }), lists, {}).verdict, null)
    assert.equal(supplierVerdict(seller({ country: 'AT', supplier_region: 'AT', vatin: 'DE123456789' }), lists, {}).verdict, null)
    assert.equal(supplierVerdict(seller({ vatin: 'XI123456789' }), lists, {}).verdict, null)
    assert.equal(supplierVerdict(seller({ vatin: 'EU123456789' }), lists, {}).verdict, null)
    assert.equal(supplierVerdict(seller({ country: 'US', supplier_region: 'third_country', vatin: '' }), lists, {}).verdict, null)
    assert.equal(supplierVerdict(seller({ vatin: 'DE123456789' }), lists, {}).verdict, null)
    // A car row or a private row: left to their verdicts
    assert.equal(supplierVerdict(seller({ vatin: 'PL1234567890', title: 'Muster Kabel' }), lists, at('ORLEN 12')).verdict?.kind, 'uid-country')
    assert.equal(supplierVerdict(seller({ vatin: 'PL1234567890', title: 'Tanken' }), lists, at('ORLEN 12')).verdict, null)
    assert.equal(supplierVerdict(seller({ vatin: 'PL1234567890', category: 'KFZ' }), lists, {}).verdict, null)
    assert.equal(supplierVerdict(seller({ vatin: 'PL1234567890', title: 'Privatentnahme' }), lists, {}).verdict, null)
  })
})

describe('foreignVatVerdict — M1: VAT shown by a supplier that is not Austrian (OSS included)', () => {
  const OSS = (uid: string) => `⚠ Österreichische USt eines EU-Händlers ohne ATU-Nummer (UID ${uid}) — als Unternehmer nicht als Vorsteuer abziehbar: 0 %, „Keine Vorsteuer“. Künftig deine UID beim Marktplatz hinterlegen, dann kommt die Rechnung ohne USt (IG Erwerb).`
  const FOREIGN = (c: string) => `⚠ Ausländischer Beleg${c ? ` (${c})` : ''} — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.`
  const seller = (over: Partial<AiSuggestion> = {}) => s({ cost_account_id: BUERO.id, vatin: 'PL1234567890', title: 'Muster Kabel', category: 'Hardware', ...over })
  const shown = (extra: VorsteuerFacts = {}): VorsteuerFacts => ({ vatShown: true, vatRates: [20], receipt: 'read', ...extra })

  test('a marketplace seller with a PL UID and 20 % on „Vorsteuer Inland“: „Keine Vorsteuer“ 0 %, the OSS note, the country from the UID', () => {
    // The model took the seat for Austrian, the receipt's address is abroad (a CN address): its seat is not
    assert.deepEqual(foreignVatVerdict(seller(), lists, shown({ receiptCountry: 'CN' })), {
      kind: 'foreign-vat', wrong: true, note: OSS('PL1234567890'),
      patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0, country: 'PL', supplier_region: 'EU' },
    })
    // No address read: the model's Austrian seat cannot be told from NUKI's — asked, its
    // source named (GAP-1); the model saying PL is zeroed (below)
    assert.equal(foreignVatVerdict(seller(), lists, shown())?.note,
      '⚠ Die UID ist aus PL, der Lieferant laut KI aus Österreich — sitzt er in Österreich, so lassen (unter Einstellungen einen Lieferanten-Hinweis mit AT anlegen); sonst „Keine Vorsteuer“ mit 0 % und Land PL.')
    // The country already right (U4 ran before): no country in the patch
    assert.deepEqual(foreignVatVerdict(seller({ country: 'PL', supplier_region: 'EU' }), lists, shown())?.patch,
      { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 })
    // 4,9 % under an EU UID is Austrian VAT too; the reader's UID counts like the model's
    assert.equal(foreignVatVerdict(seller({ vatin: '', country: 'IT', supplier_region: 'EU' }), lists, shown({ vatRates: [4.9], receiptVatin: 'IT12345678901' }))?.note, OSS('IT12345678901'))
  })
  test('TAX-01: an EU state’s own rate is its own VAT, not OSS — a hotel in Paris, Rome or Split, a French shop; the PL and IT sellers at 20 % stay OSS', () => {
    const abroad = (country: string, vatin: string, rate: number, over: Partial<AiSuggestion> = {}) =>
      seller({ country, supplier_region: 'EU', vatin, tax_percent: rate, ...over })
    assert.deepEqual(foreignVatVerdict(abroad('FR', 'FR12345678901', 10, { cost_account_id: REISE.id, title: 'Hôtel Exemple' }), lists, shown({ vatRates: [10] })), {
      kind: 'foreign-vat', wrong: true, note: FOREIGN('FR'), patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 },
    })
    for (const [country, vatin, rate] of [['FR', 'FR12345678901', 20], ['IT', 'IT12345678901', 10], ['HR', 'HR12345678901', 13], ['GR', 'EL123456789', 13]] as const) {
      assert.equal(foreignVatVerdict(abroad(country, vatin, rate), lists, shown({ vatRates: [rate] }))?.note, FOREIGN(country), `${vatin} ${rate}`)
    }
    assert.equal(foreignVatVerdict(abroad('PL', 'PL1234567890', 20), lists, shown())?.note, OSS('PL1234567890'))
    assert.equal(foreignVatVerdict(abroad('IT', 'IT12345678901', 20), lists, shown())?.note, OSS('IT12345678901'))
  })
  test('GAP-2: a restaurant’s VAT is its own country’s, never OSS — by the reader, the category „Bewirtung“ or a Bewirtung Steuerkonto', () => {
    // A Paris restaurant at 10 % and 20 %, booked on „Vorsteuer Inland“: the plain foreign note, BA Betrag 50 kept
    const paris = s({ cost_account_id: BESPRECHUNG.id, category: 'Bewirtung', country: 'FR', supplier_region: 'EU', vatin: 'FR12345678901', tax_percent: 10, deductibility_amount_percent: 50, deductible_share: 0.5 })
    const v = foreignVatVerdict(paris, lists, shown({ vatRates: [10, 20], isRestaurant: true }))
    assert.deepEqual(v, { kind: 'foreign-vat', wrong: true, note: FOREIGN('FR'), patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 } })
    assert.equal(applyVerdict(paris, v).deductibility_amount_percent, 50)
    // A Bratislava restaurant at 20 % (SK's rate before 2025, not in the table): OSS by the rates, a restaurant all the same
    const bratislava = { vatin: 'SK1234567890', country: 'SK', supplier_region: 'EU' as const }
    assert.equal(foreignVatVerdict(seller(bratislava), lists, shown())?.note, OSS('SK1234567890'))
    assert.equal(foreignVatVerdict(seller(bratislava), lists, shown({ isRestaurant: true }))?.note, FOREIGN('SK'))
    assert.equal(foreignVatVerdict(seller({ ...bratislava, category: 'Bewirtung' }), lists, shown())?.note, FOREIGN('SK'))
    assert.equal(foreignVatVerdict(seller({ ...bratislava, cost_account_id: BESPRECHUNG.id }), lists, shown())?.note, FOREIGN('SK'))
  })
  test('foreign VAT otherwise: the REGEL 0c wording — a German hotel at 7/19 %, a UK supplier on reverse charge', () => {
    const hotel = s({ cost_account_id: REISE.id, country: 'DE', supplier_region: 'EU', vatin: '', tax_percent: 19, title: 'Hotel München' })
    assert.deepEqual(foreignVatVerdict(hotel, lists, shown({ vatRates: [7, 19] })), {
      kind: 'foreign-vat', wrong: true, note: FOREIGN('DE'), patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 },
    })
    const uk = s({ cost_account_id: LIZENZ.id, purchasetax_account_id: DL_ERWERB.id, country: 'GB', supplier_region: 'third_country', vatin: 'GB123456789' })
    assert.equal(foreignVatVerdict(uk, lists, shown())?.note, FOREIGN('GB'))
    // A region without a country
    assert.equal(foreignVatVerdict(s({ supplier_region: 'EU', country: '' }), lists, shown({ vatRates: [21] }))?.note, FOREIGN(''))
  })
  test('wrong on „Vorsteuer Inland“, a refund account, reverse charge, „Keine Vorsteuer“ with a rate, the sales side, none', () => {
    for (const [id, rate] of [[VST_INLAND.id, 20], [RUECK_EU.id, 20], [IG_ERWERB_LIEF.id, 20], [KEINE_VST.id, 19], [IG_LIEFERUNGEN.id, 20], [0, 20], [9999, 20]]) {
      const v = foreignVatVerdict(seller({ country: 'PL', supplier_region: 'EU', purchasetax_account_id: id, tax_percent: rate }), lists, shown())
      assert.deepEqual(v?.patch, { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }, String(id))
      assert.equal(v?.wrong, true, String(id))
    }
  })
  test('already „Keine Vorsteuer“ at 0 % (REGEL 0c): no note; Einfuhr-USt is not judged', () => {
    assert.equal(foreignVatVerdict(seller({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, shown()), null)
    assert.equal(foreignVatVerdict(seller({ country: 'CN', supplier_region: 'third_country', vatin: '', purchasetax_account_id: EUST.id }), lists, shown()), null)
  })
  test('Austrian after all: an ATU number anywhere (model, reader, receipt text), a vendor hint stating AT (NUKI), an Austrian supplier without UID', () => {
    assert.equal(foreignVatVerdict(seller({ vatin: 'ATU73569248' }), lists, shown()), null)
    assert.equal(foreignVatVerdict(seller(), lists, shown({ receiptVatin: 'ATU73569248' })), null)
    assert.equal(foreignVatVerdict(seller(), lists, shown({ textAtu: 'ATU73569248' })), null)
    // NUKI: seat AT by the hint, a German UID on the invoice
    assert.equal(foreignVatVerdict(seller({ cost_account_id: GWG.id, vatin: 'DE123456789' }), lists, shown({ hintCountry: '' })), null)
    assert.equal(foreignVatVerdict(seller({ vatin: 'DE123456789' }), lists, shown({ hintCountry: 'AT' })), null)
    assert.equal(foreignVatVerdict(seller({ vatin: '' }), lists, shown()), null)
  })
  test('a vendor hint stating a foreign seat makes it foreign; the country then is the hint’s (no country patch)', () => {
    const v = foreignVatVerdict(seller({ vatin: '' }), lists, shown({ hintCountry: 'DE', vatRates: [19] }))
    assert.deepEqual(v, { kind: 'foreign-vat', wrong: true, note: FOREIGN('DE'), patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 } })
  })
  test('no VAT shown, a private row, a car row: no verdict', () => {
    assert.equal(foreignVatVerdict(seller(), lists, { vatShown: false }), null)
    assert.equal(foreignVatVerdict(seller(), lists, {}), null)
    assert.equal(foreignVatVerdict(seller({ title: 'Privatentnahme' }), lists, shown()), null)
    assert.equal(foreignVatVerdict(seller({ country: 'DE', supplier_region: 'EU', vatin: '' }), lists, shown({ counterparty: 'ARAL 1234\\MUENCHEN' })), null)
  })
  test('a Steuerkonto without „Keine Vorsteuer“: no Vorsteuerkonto (the validation asks)', () => {
    const odd = { id: 9005, name: 'Wareneinkauf Inland', purchasetaxaccounts: link(VST_INLAND) }
    assert.deepEqual(foreignVatVerdict(seller({ cost_account_id: odd.id, country: 'PL', supplier_region: 'EU' }), withCost(odd), shown())?.patch,
      { purchasetax_account_id: 0, tax_percent: 0 })
  })
})

// GAP-1 (decisions L2 in Job 1 too): an Austrian address beats a foreign UID — the NUKI
// rule without a vendor hint. A Graz shop that prints only a German UID, 20 % VAT.
describe('foreignVatVerdict — an Austrian seat with only a foreign UID is asked, not zeroed (GAP-1)', () => {
  // `source`: where the seat comes from — the receipt's address, else the model
  const ASK = (uc: string, source = 'Beleg', action = 'so lassen') => `⚠ Die UID ist aus ${uc}, der Lieferant laut ${source} aus Österreich — sitzt er in Österreich, ${action} (unter Einstellungen einen Lieferanten-Hinweis mit AT anlegen); sonst „Keine Vorsteuer“ mit 0 % und Land ${uc}.`
  const OSS = (uid: string) => `⚠ Österreichische USt eines EU-Händlers ohne ATU-Nummer (UID ${uid}) — als Unternehmer nicht als Vorsteuer abziehbar: 0 %, „Keine Vorsteuer“. Künftig deine UID beim Marktplatz hinterlegen, dann kommt die Rechnung ohne USt (IG Erwerb).`
  const FOREIGN = (c: string) => `⚠ Ausländischer Beleg (${c}) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.`
  const GRAZ = 'GRAZ SHOP GMBH\\GRAZ\\8010'
  const graz = (over: Partial<AiSuggestion> = {}) =>
    s({ cost_account_id: BUERO.id, vatin: 'DE123456789', title: 'Graz Shop – Ware', category: 'Büro', ...over })
  const receipt = (extra: VorsteuerFacts = {}): VorsteuerFacts =>
    ({ ...at(GRAZ), vatShown: true, vatRates: [20], receipt: 'read', receiptVatin: 'DE123456789', ...extra })

  test('the receipt’s address in Austria: „Vorsteuer Inland“ 20 % kept, no country moved — asked („niedrig“), not wrong', () => {
    const v = foreignVatVerdict(graz(), lists, receipt({ receiptCountry: 'AT' }))
    assert.deepEqual(v, { kind: 'foreign-vat', wrong: false, note: ASK('DE') })
    const r = applyVerdict(graz(), v)
    assert.deepEqual([r.purchasetax_account_id, r.tax_percent, r.country, r.supplier_region, r.vatin, r.certainty],
      [VST_INLAND.id, 20, '', 'AT', 'DE123456789', 'niedrig'])
    assert.ok(r.reasoning.startsWith(ASK('DE')))
    // The address decides over the model's foreign answer (as the Belege form's
    // Herkunftsland); its German country on „Vorsteuer Inland“ is wrong either way, so the
    // note says what to pick for the Austrian seat — nothing moved
    assert.deepEqual(foreignVatVerdict(graz({ country: 'DE', supplier_region: 'EU' }), lists, receipt({ receiptCountry: 'at' })),
      { kind: 'foreign-vat', wrong: true, note: ASK('DE', 'Beleg', '„Vorsteuer Inland“ mit 20 % und Land AT wählen') })
  })
  test('a reverse charge with the VAT shown, read at an Austrian address: never „so lassen“ — „Vorsteuer Inland“ with the receipt’s rate(s) and AT, or „Keine Vorsteuer“', () => {
    const igl = graz({ purchasetax_account_id: IG_ERWERB_LIEF.id, country: 'DE', supplier_region: 'EU' })
    assert.deepEqual(foreignVatVerdict(igl, lists, receipt({ receiptCountry: 'AT' })),
      { kind: 'foreign-vat', wrong: true, note: ASK('DE', 'Beleg', '„Vorsteuer Inland“ mit 20 % und Land AT wählen') })
    // The model's Austrian seat on a refund account, two rates on the receipt
    const refund = graz({ purchasetax_account_id: RUECK_EU.id, tax_percent: 10 })
    assert.equal(foreignVatVerdict(refund, lists, receipt({ receiptCountry: 'AT', vatRates: [20, 10] }))?.note,
      ASK('DE', 'Beleg', '„Vorsteuer Inland“ mit den Sätzen vom Beleg (10 %, 20 %) und Land AT wählen'))
  })
  test('no address read (Analyse’s PDFs): the model’s Austrian supplier (no country or AT) decides where only Austrian VAT fits the UID — „laut KI“', () => {
    assert.deepEqual(foreignVatVerdict(graz(), lists, receipt()), { kind: 'foreign-vat', wrong: false, note: ASK('DE', 'KI') })
    assert.equal(foreignVatVerdict(graz({ country: 'AT' }), lists, receipt({ receiptCountry: null }))?.note, ASK('DE', 'KI'))
    // The model's rate when the receipt's could not be read
    assert.equal(foreignVatVerdict(graz(), lists, receipt({ vatRates: [] }))?.note, ASK('DE', 'KI'))
    // An address that is no country code is none
    assert.equal(foreignVatVerdict(graz(), lists, receipt({ receiptCountry: 'Österreich' }))?.note, ASK('DE', 'KI'))
  })
  test('no address read, the model’s Austrian supplier, but the VAT is the UID state’s own (TAX-01): zeroed with the plain foreign note — a Paris brasserie or hotel at 10 %, an FR conference at 20 %, a UK or Swiss supplier at 20 %', () => {
    const zeroed = (c: string, region: 'EU' | 'third_country') =>
      ({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0, country: c, supplier_region: region })
    // c4: the brasserie the model put on „Vorsteuer Inland“ 10 %, BA Betrag 50 kept
    const brasserie = graz({ cost_account_id: BESPRECHUNG.id, category: 'Bewirtung', vatin: 'FR12345678901', tax_percent: 10, deductibility_amount_percent: 50, deductible_share: 0.5 })
    const v = foreignVatVerdict(brasserie, lists, receipt({ receiptVatin: 'FR12345678901', vatRates: [10] }))
    assert.deepEqual(v, { kind: 'foreign-vat', wrong: true, note: FOREIGN('FR'), patch: zeroed('FR', 'EU') })
    assert.equal(applyVerdict(brasserie, v).deductibility_amount_percent, 50)
    // c8: the hotel at 10 %; the conference at 20 % (France's own rates)
    const hotel = graz({ cost_account_id: REISE.id, category: 'Reise', vatin: 'FR12345678901', tax_percent: 10 })
    assert.deepEqual(foreignVatVerdict(hotel, lists, receipt({ receiptVatin: 'FR12345678901', vatRates: [10] })),
      { kind: 'foreign-vat', wrong: true, note: FOREIGN('FR'), patch: zeroed('FR', 'EU') })
    assert.equal(foreignVatVerdict(graz({ vatin: 'FR12345678901' }), lists, receipt({ receiptVatin: 'FR12345678901' }))?.note, FOREIGN('FR'))
    // A restaurant at a rate that is not its state's own (Bratislava at 20 %): a meal's VAT
    // is its own country's all the same
    assert.equal(foreignVatVerdict(graz({ category: 'Bewirtung', vatin: 'SK1234567890' }), lists, receipt({ receiptVatin: 'SK1234567890' }))?.note, FOREIGN('SK'))
    // A UK or Swiss UID: never Austrian VAT under OSS
    assert.deepEqual(foreignVatVerdict(graz({ cost_account_id: REISE.id, vatin: 'GB123456789' }), lists, receipt({ receiptVatin: 'GB123456789' })),
      { kind: 'foreign-vat', wrong: true, note: FOREIGN('GB'), patch: zeroed('GB', 'third_country') })
    assert.equal(foreignVatVerdict(graz({ vatin: 'CHE-123.456.789 MWST' }), lists, receipt({ receiptVatin: null }))?.note, FOREIGN('CH'))
    // … while the receipt's Austrian address still asks (L2)
    assert.equal(foreignVatVerdict(hotel, lists, receipt({ receiptVatin: 'FR12345678901', vatRates: [10], receiptCountry: 'AT' }))?.note, ASK('FR'))
  })
  test('an address abroad (DE, a PL UID with a CN address), or the model’s foreign supplier without one: the OSS or foreign verdict as before', () => {
    assert.deepEqual(foreignVatVerdict(graz(), lists, receipt({ receiptCountry: 'DE' })), {
      kind: 'foreign-vat', wrong: true, note: OSS('DE123456789'),
      patch: { purchasetax_account_id: KEINE_VST.id, tax_percent: 0, country: 'DE', supplier_region: 'EU' },
    })
    assert.equal(foreignVatVerdict(graz({ vatin: 'PL1234567890' }), lists, receipt({ receiptCountry: 'CN', receiptVatin: 'PL1234567890' }))?.note, OSS('PL1234567890'))
    assert.deepEqual(foreignVatVerdict(graz({ country: 'DE', supplier_region: 'EU' }), lists, receipt())?.patch, { purchasetax_account_id: KEINE_VST.id, tax_percent: 0 })
  })
  test('not for a foreign rate, a vendor hint, or a row on „Keine Vorsteuer“ 0 % already', () => {
    // 19 % is German VAT, whatever the address says (the Belege form: foreign by the rate)
    const v19 = foreignVatVerdict(graz({ tax_percent: 19 }), lists, receipt({ receiptCountry: 'AT', vatRates: [19] }))
    assert.equal(v19?.wrong, true)
    assert.equal(v19?.note, '⚠ Ausländischer Beleg (DE) — ausländische USt ist hier nicht abziehbar, kein Reverse Charge: 0 %, „Keine Vorsteuer“.')
    // A hint stating a foreign seat makes it foreign; one stating AT keeps it Austrian, without a word
    assert.equal(foreignVatVerdict(graz(), lists, receipt({ receiptCountry: 'AT', hintCountry: 'DE' }))?.note, OSS('DE123456789'))
    assert.equal(foreignVatVerdict(graz(), lists, receipt({ receiptCountry: 'AT', hintCountry: '' })), null)
    assert.equal(foreignVatVerdict(graz({ purchasetax_account_id: KEINE_VST.id, tax_percent: 0 }), lists, receipt({ receiptCountry: 'AT' })), null)
  })
  test('a receipt read with its address: the NUKI shape on an asset account → GWG with its Vorsteuer, asked (Bookmatic: a draft’s receipt attached by hand)', () => {
    const NUKI = 'MOL*NUKI HOME SOLUTION\\433162'
    const tx = { date: '2026-06-02', counterparty: NUKI, amount: 381.9, type: 'expense', currency: 'EUR', reference: card(NUKI, '381,90'), raw: { col1: card(NUKI, '381,90') } } as EasybankTransaction
    const ai = s({ cost_account_id: BGA.id, vatin: 'DE123456789', title: 'NUKI Smart Lock', category: 'Hardware' })
    const read = { vatin: 'DE123456789', country: 'AT', isRestaurant: false, carCost: null, vatLines: [{ vat_percent: 20 }], state: 'read' as const }
    assert.equal(classifierFacts({ transaction: tx, receipt: read }).receiptCountry, 'AT')
    const r = applyGuards(ai, lists, classifierFacts({ transaction: tx, receipt: read }))
    assert.deepEqual([r.cost_account_id, r.purchasetax_account_id, r.tax_percent, r.country], [GWG.id, VST_INLAND.id, 20, ''])
    assert.ok(r.reasoning.includes(ASK('DE')), r.reasoning)
    assert.ok(r.reasoning.startsWith('⚠ Anlagenkonto „Betriebs- und Geschäftsausstattung“ → „Geringwertige WG (Betriebsausgabe)“'), r.reasoning)
    // Read at a German address: zeroed as before
    const de = applyGuards(ai, lists, classifierFacts({ transaction: tx, receipt: { ...read, country: 'DE' } }))
    assert.deepEqual([de.purchasetax_account_id, de.tax_percent, de.country], [KEINE_VST.id, 0, 'DE'])
  })
})

describe('client-safe: the guards run wherever the row is built', () => {
  const read = (rel: string) => readFileSync(join(import.meta.dirname, '..', rel), 'utf8')
  const importsOf = (src: string) => Array.from(src.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*['"]([^'"]+)['"]/g)).map(m => m[1])

  test('lib/expenses/expense-guards.ts imports only types and pure helpers, and reads no env variable', () => {
    const src = read('expense-guards.ts')
    assert.deepEqual(importsOf(src), ['./types', './tax-accounts', './vat-origin', './vatin', './account-locks', './row-defaults', './own-transfer', './refunds', './money'])
    assert.match(src, /^import type \{[^}]*\} from '\.\/types'/m)
    assert.doesNotMatch(src, /process\.env/)
  })
  test('nothing it reaches imports a server module (Anthropic, Supabase, Google, bookamat, the classifier, the readers) or reads an env variable', () => {
    const SERVER = /^(?:@anthropic-ai\/|@supabase\/|googleapis|google-auth-library|unpdf|pdf-lib|next\/|server-only|@\/lib\/(?:supabase|bookamat)|\.\/(?:classifier|pdf-reader|reader-config|ai-call|gmail|gmail-parts|gmail-receipt|receipts|receipt-deps|api|book|accounts|input|lines|statement|analyse-run|mado-numbers)$)/
    const seen = new Set<string>()
    const queue = ['expense-guards.ts']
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
