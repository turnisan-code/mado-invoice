import './owner'
// The income account guard (PR 9c), ported from Bookmatic's lib/__tests__/revenue-account.test.ts
// (origin/main 07a0818): the guard's tests, bankTextOf and the client-safe check. Bookmatic's
// tests of its drafts and stale tabs (guardRevenueDraftRows, revenueDraftNotice,
// staleRevenueGuess) are not ported with them: Mado builds every row afresh.
// Made-up names, a public example IBAN, stamp counters from 9.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bankTextOf, guardRevenueAccount, namesInterest, REVENUE_ACCOUNT, REVENUE_NONE_NOTE, type RevenueGuardContext } from '../revenue-account'
import { flagOwnAccountCredit, PRIVATE_DEPOSIT_GUESS_NOTE } from '../refunds'
import type { AiIncomeSuggestion, EasybankTransaction } from '@/lib/expenses/types'

// The year's lists, with made-up ids: every account is found by name
const UST_INLAND = { id: 8101, name: 'Umsatzsteuer Inland', group: '1' }
const KEINE_UST = { id: 8102, name: 'Keine Umsatzsteuer', group: '1' }
const IG_LEISTUNGEN = { id: 8103, name: 'IG Leistungen', group: '1' }
const DRITTLAND_LEISTUNGEN = { id: 8104, name: 'Drittland Leistungen', group: '1' }
const UST_FREI = { id: 8105, name: 'Umsatzsteuerfrei Inland', group: '1' }
const VST_INLAND = { id: 8201, name: 'Vorsteuer Inland', group: '2' }
const KEINE_VST = { id: 8202, name: 'Keine Vorsteuer', group: '2' }
const TAX = [UST_INLAND, KEINE_UST, IG_LEISTUNGEN, DRITTLAND_LEISTUNGEN, UST_FREI, VST_INLAND, KEINE_VST]

const EINNAHMEN = { id: 38180, name: 'Einnahmen', purchasetaxaccounts: [UST_INLAND, KEINE_UST, IG_LEISTUNGEN, DRITTLAND_LEISTUNGEN] }
const FREIE_DV = { id: 38181, name: 'Einnahmen aus freien Dienstverträgen', purchasetaxaccounts: [UST_INLAND, KEINE_UST, UST_FREI] }
const ANLAGEN = { id: 38182, name: 'Verkauf/Entnahme von Anlagen', purchasetaxaccounts: [UST_INLAND, KEINE_UST] }
const SONSTIGE = { id: 38183, name: 'Sonstige Einnahmen', purchasetaxaccounts: [UST_INLAND, KEINE_UST] }
const FINANZAMT = { id: 38184, name: 'Vom Finanzamt erstattete Umsatzsteuer', purchasetaxaccounts: [KEINE_UST] }
const ZINSEN = { id: 38185, name: 'Zinsen und ähnliche Erträge', purchasetaxaccounts: [KEINE_UST, UST_FREI] }
const SALDO = { id: 38186, name: 'Saldenausgleich (Einnahme)', purchasetaxaccounts: [KEINE_UST] }
const PRIVAT = { id: 38187, name: 'Privateinlagen (allgemein)', purchasetaxaccounts: [KEINE_UST] }
const UNGEKLAERT = { id: 38188, name: 'Ungeklärte Einnahmen', purchasetaxaccounts: [UST_INLAND, KEINE_UST] }
const DOKU = { id: 38189, name: 'Dokumentation Einnahmen', purchasetaxaccounts: [KEINE_UST] }
const REVENUE = [EINNAHMEN, FREIE_DV, ANLAGEN, SONSTIGE, FINANZAMT, ZINSEN, SALDO, PRIVAT, UNGEKLAERT, DOKU]

// A client's credit in easybank's layout; made-up names, a public example IBAN
const CLIENT_TEXT = 'Gutschrift Echtzeitüberweisung               FE/900001003|BKAUATWWXXX AT000000000000000004 Muster Studio GmbH|Honorar Oktober'
const credit = (col1 = CLIENT_TEXT, counterparty = 'Muster Studio GmbH'): EasybankTransaction => ({
  date: '2026-10-20', counterparty, amount: 120, type: 'income', currency: 'EUR', reference: col1,
  raw: { col0: 'AT611904300234573201', col1, col2: '20.10.2026', col3: '20.10.2026', col4: '120,00', col5: 'EUR' },
})
const ctx = (over: Partial<RevenueGuardContext> = {}): RevenueGuardContext =>
  ({ revenueAccounts: REVENUE, taxAccounts: TAX, bankText: bankTextOf(credit()), ...over })
const guess = (over: Partial<AiIncomeSuggestion> = {}): AiIncomeSuggestion => ({
  revenue_account_id: FREIE_DV.id, vat_account_id: UST_INLAND.id, bank_account_id: 5002, vat_percent: 20,
  country: '', vatin: '', title: 'Muster Studio GmbH', category: 'Honorar', reasoning: 'Honorar laut Zahlungstext.',
  certainty: 'hoch', source: 'ai', ...over,
})

const G7_FREIE_DV = '⚠ Ertragskonto „Einnahmen aus freien Dienstverträgen“ → „Einnahmen“: Betriebseinnahmen gehören auf „Einnahmen“. Ist es wirklich „Einnahmen aus freien Dienstverträgen“ (nur mit § 109a-Mitteilung des Auftraggebers), in den Details dort wählen.'

describe('guardRevenueAccount — only „Einnahmen“ for a client’s payment (P0-5 d)', () => {
  test('„Einnahmen aus freien Dienstverträgen“ at „hoch“ → „Einnahmen“, „niedrig“, the note first, corrected, marked', () => {
    const g = guardRevenueAccount(guess(), ctx())
    assert.equal(g.outcome, 'corrected')
    assert.equal(g.note, G7_FREIE_DV)
    assert.deepEqual(g.suggestion, {
      ...guess(),
      revenue_account_id: EINNAHMEN.id,
      vat_account_id: UST_INLAND.id,     // „Einnahmen“ allows it: kept
      certainty: 'niedrig',
      reasoning: `${G7_FREIE_DV} Honorar laut Zahlungstext.`,
      revenue_checked: true,
    })
    // the rate is never touched
    assert.equal(g.suggestion.vat_percent, 20)
  })

  test('the Umsatzsteuerkonto stays when „Einnahmen“ allows it; else „Umsatzsteuer Inland“ above 0 % or „Keine Umsatzsteuer“ at 0 %, named in the note', () => {
    assert.equal(guardRevenueAccount(guess({ vat_account_id: IG_LEISTUNGEN.id, vat_percent: 0 }), ctx()).suggestion.vat_account_id, IG_LEISTUNGEN.id)
    const zero = guardRevenueAccount(guess({ vat_account_id: UST_FREI.id, vat_percent: 0 }), ctx())
    assert.equal(zero.suggestion.vat_account_id, KEINE_UST.id)
    assert.equal(zero.note, `${G7_FREIE_DV} Umsatzsteuerkonto „Umsatzsteuerfrei Inland“ → „Keine Umsatzsteuer“.`)
    // a Vorsteuerkonto the model put on income (P2-10) goes with it
    const taxed = guardRevenueAccount(guess({ vat_account_id: VST_INLAND.id }), ctx())
    assert.equal(taxed.suggestion.vat_account_id, UST_INLAND.id)
    assert.match(taxed.note ?? '', / Umsatzsteuerkonto „Vorsteuer Inland“ → „Umsatzsteuer Inland“\.$/)
    // an id the list lacks, or none
    assert.match(guardRevenueAccount(guess({ vat_account_id: 999 }), ctx()).note ?? '', / Umsatzsteuerkonto „#999“ → „Umsatzsteuer Inland“\.$/)
    assert.match(guardRevenueAccount(guess({ vat_account_id: 0 }), ctx()).note ?? '', / Umsatzsteuerkonto „Umsatzsteuer Inland“\.$/)
  })

  test('strict re-pick: without an account of that name it stays (the validation names the ones allowed)', () => {
    const onlyReverse = REVENUE.map(a => a.id === EINNAHMEN.id ? { ...EINNAHMEN, purchasetaxaccounts: [IG_LEISTUNGEN, DRITTLAND_LEISTUNGEN] } : a)
    const g = guardRevenueAccount(guess({ vat_account_id: UST_FREI.id }), ctx({ revenueAccounts: onlyReverse }))
    assert.equal(g.outcome, 'corrected')
    assert.equal(g.suggestion.revenue_account_id, EINNAHMEN.id)
    assert.equal(g.suggestion.vat_account_id, UST_FREI.id)
    assert.equal(g.note, G7_FREIE_DV)
  })

  test('every other revenue account is corrected, Zinsen without interest words too', () => {
    for (const account of [SALDO, UNGEKLAERT, DOKU, ZINSEN]) {
      const g = guardRevenueAccount(guess({ revenue_account_id: account.id, vat_account_id: KEINE_UST.id, vat_percent: 0 }), ctx())
      assert.equal(g.outcome, 'corrected', account.name)
      assert.equal(g.suggestion.revenue_account_id, EINNAHMEN.id, account.name)
      assert.equal(g.note, `⚠ Ertragskonto „${account.name}“ → „Einnahmen“: Betriebseinnahmen gehören auf „Einnahmen“. Ist es wirklich „${account.name}“, in den Details dort wählen.`)
    }
  })

  test('„Verkauf/Entnahme von Anlagen“ and „Sonstige Einnahmen“ are kept and asked, never moved to „Einnahmen“ (decisions L6)', () => {
    const asset = guardRevenueAccount(guess({ revenue_account_id: ANLAGEN.id }), ctx())
    assert.equal(asset.outcome, 'asked')
    assert.equal(asset.note, '⚠ Anlagenverkauf: „Verkauf/Entnahme von Anlagen“ nur für den Verkauf eines Anlageguts — eine Kundenzahlung gehört auf „Einnahmen“.')
    assert.deepEqual(asset.suggestion, { ...guess({ revenue_account_id: ANLAGEN.id }), certainty: 'niedrig', reasoning: `${asset.note} Honorar laut Zahlungstext.`, revenue_checked: true })
    const other = guardRevenueAccount(guess({ revenue_account_id: SONSTIGE.id, vat_account_id: KEINE_UST.id, vat_percent: 0 }), ctx())
    assert.equal(other.outcome, 'asked')
    assert.equal(other.suggestion.revenue_account_id, SONSTIGE.id)
    assert.equal(other.suggestion.certainty, 'niedrig')
    assert.equal(other.note, '⚠ „Sonstige Einnahmen“ nur für Einnahmen, die keine Kundenzahlung sind (z. B. eine Versicherungsleistung) — eine Kundenzahlung gehört auf „Einnahmen“.')
    // another year's wording of the asset account
    assert.equal(guardRevenueAccount(guess({ revenue_account_id: 1 }), ctx({ revenueAccounts: [EINNAHMEN, { id: 1, name: 'Erlöse aus Anlagenverkauf' }] })).outcome, 'asked')
  })

  test('„Einnahmen“ stays, at the model’s certainty, unchanged and marked', () => {
    for (const certainty of ['hoch', 'niedrig'] as const) {
      const g = guardRevenueAccount(guess({ revenue_account_id: EINNAHMEN.id, certainty }), ctx())
      assert.equal(g.outcome, 'unchanged')
      assert.equal(g.note, null)
      assert.deepEqual(g.suggestion, { ...guess({ revenue_account_id: EINNAHMEN.id, certainty }), revenue_checked: true })
    }
    assert.equal(REVENUE_ACCOUNT, 'Einnahmen')
  })

  test('an unknown id or none → „Einnahmen“, „niedrig“, G7b', () => {
    for (const id of [999, 0]) {
      const g = guardRevenueAccount(guess({ revenue_account_id: id }), ctx())
      assert.equal(g.outcome, 'corrected')
      assert.equal(g.suggestion.revenue_account_id, EINNAHMEN.id)
      assert.equal(g.suggestion.certainty, 'niedrig')
      assert.equal(g.note, REVENUE_NONE_NOTE)
    }
    assert.equal(REVENUE_NONE_NOTE, '⚠ Kein gültiges Ertragskonto von der KI → „Einnahmen“ — bitte prüfen.')
  })

  test('a Privateinlage guess is never turned into revenue: the private checks after it make it unsure', () => {
    const g = guardRevenueAccount(guess({ revenue_account_id: PRIVAT.id, vat_account_id: KEINE_UST.id, vat_percent: 0 }), ctx())
    assert.equal(g.outcome, 'unchanged')
    assert.equal(g.suggestion.revenue_account_id, PRIVAT.id)
    assert.equal(g.suggestion.certainty, 'hoch')
    const flagged = flagOwnAccountCredit(g.suggestion, credit(), PRIVAT.name)
    assert.equal(flagged.revenue_account_id, PRIVAT.id)
    assert.equal(flagged.certainty, 'niedrig')
    assert.ok(flagged.reasoning.startsWith(PRIVATE_DEPOSIT_GUESS_NOTE))
    assert.equal(flagged.revenue_checked, true)
  })

  test('„Vom Finanzamt erstattete Umsatzsteuer“ is never turned into revenue: kept, „niedrig“, G2, asked', () => {
    const g = guardRevenueAccount(guess({ revenue_account_id: FINANZAMT.id, vat_account_id: KEINE_UST.id, vat_percent: 0 }), ctx())
    assert.equal(g.outcome, 'asked')
    assert.equal(g.suggestion.revenue_account_id, FINANZAMT.id)
    assert.equal(g.suggestion.certainty, 'niedrig')
    assert.equal(g.note, '⚠ „Vom Finanzamt erstattete Umsatzsteuer“, aber die Gutschrift kommt nicht erkennbar vom Finanzamt — nur so buchen, wenn es die USt-Erstattung ist; Einkommensteuer-Erstattung: Privateinlage; Kundenzahlung: „Einnahmen“.')
  })

  test('„Zinsen und ähnliche Erträge“ kept and asked when the bank text names interest; without → „Einnahmen“', () => {
    const interest = (col1: string) => guardRevenueAccount(guess({ revenue_account_id: ZINSEN.id, vat_account_id: KEINE_UST.id, vat_percent: 0 }),
      ctx({ bankText: bankTextOf(credit(col1, 'Beispielbank AG')) }))
    for (const col1 of ['Habenzinsen 3. Quartal 2026 VD/900001010', 'Gutschrift|BKAUATWWXXX AT000000000000000004 Muster GmbH|Verzugszinsen RN-202603960',
      'Zinsgutschrift Festgeld VD/900001011', 'Gutschrift|Interest payment Q3']) {
      const g = interest(col1)
      assert.equal(g.outcome, 'asked', col1)
      assert.equal(g.suggestion.revenue_account_id, ZINSEN.id, col1)
      assert.equal(g.note, '⚠ Zinsen: „Zinsen und ähnliche Erträge“ ohne Umsatzsteuer (0 %, „Keine Umsatzsteuer“) — eine Kundenzahlung gehört auf „Einnahmen“.')
    }
    assert.equal(interest(CLIENT_TEXT).outcome, 'corrected')
    assert.equal(guardRevenueAccount(guess({ revenue_account_id: ZINSEN.id }), ctx({ bankText: null })).outcome, 'corrected')
  })

  test('no single „Einnahmen“ in the year’s list: the model’s account stays, „niedrig“, G6', () => {
    const withoutEinnahmen = REVENUE.filter(a => a.id !== EINNAHMEN.id)
    const g = guardRevenueAccount(guess(), ctx({ revenueAccounts: withoutEinnahmen }))
    assert.equal(g.outcome, 'asked')
    assert.equal(g.suggestion.revenue_account_id, FREIE_DV.id)
    assert.equal(g.suggestion.certainty, 'niedrig')
    assert.equal(g.note, '⚠ Ertragskonto „Einnahmen aus freien Dienstverträgen“ von der KI, und „Einnahmen“ gibt es in bookamat nicht — Ertragskonto in den Details selbst wählen.')
    assert.equal(guardRevenueAccount(guess({ revenue_account_id: 999 }), ctx({ revenueAccounts: withoutEinnahmen })).note,
      '⚠ Ertragskonto „#999“ von der KI, und „Einnahmen“ gibt es in bookamat nicht — Ertragskonto in den Details selbst wählen.')
    assert.equal(guardRevenueAccount(guess({ revenue_account_id: 0 }), ctx({ revenueAccounts: [] })).note,
      '⚠ Kein Ertragskonto von der KI, und „Einnahmen“ gibt es in bookamat nicht — Ertragskonto in den Details selbst wählen.')
    // two of that name: none is „the“ one, even the model's
    const twice = [...REVENUE, { id: 1, name: ' einnahmen ' }]
    const two = guardRevenueAccount(guess({ revenue_account_id: EINNAHMEN.id }), ctx({ revenueAccounts: twice }))
    assert.equal(two.outcome, 'asked')
    assert.equal(two.note, '⚠ Ertragskonto „Einnahmen“ von der KI, und „Einnahmen“ gibt es in bookamat mehrmals — Ertragskonto in den Details selbst wählen.')
  })

  test('by name in the year’s lists: other ids, any case and spaces; „Einnahmen aus …“ is not „Einnahmen“', () => {
    const year = [{ ...EINNAHMEN, id: 1, name: '  EINNAHMEN ' }, { ...FREIE_DV, id: 2 }]
    const g = guardRevenueAccount(guess({ revenue_account_id: 2 }), ctx({ revenueAccounts: year }))
    assert.equal(g.suggestion.revenue_account_id, 1)
    assert.equal(guardRevenueAccount(guess({ revenue_account_id: 1 }), ctx({ revenueAccounts: year })).outcome, 'unchanged')
    // the id is compared as a number
    assert.equal(guardRevenueAccount(guess({ revenue_account_id: '1' as unknown as number }), ctx({ revenueAccounts: year })).outcome, 'unchanged')
  })

  test('a fixed rule’s suggestion and a checked one are left alone; guarding twice adds nothing', () => {
    const rule = guardRevenueAccount(guess({ revenue_account_id: PRIVAT.id, source: 'rule' }), ctx())
    assert.equal(rule.outcome, 'unchanged')
    assert.equal(rule.suggestion.revenue_account_id, PRIVAT.id)
    const once = guardRevenueAccount(guess(), ctx()).suggestion
    const twice = guardRevenueAccount(once, ctx())
    assert.equal(twice.outcome, 'unchanged')
    assert.equal(twice.suggestion, once)
    assert.equal(twice.note, null)
    // an empty reasoning: the note alone
    assert.equal(guardRevenueAccount(guess({ reasoning: '' }), ctx()).suggestion.reasoning, G7_FREIE_DV)
  })
})

describe('bankTextOf — what the guard reads of the bank row', () => {
  test('column 1 and the payer; a row without CSV columns: its reference', () => {
    assert.equal(bankTextOf(credit()), `${CLIENT_TEXT} Muster Studio GmbH`)
    assert.equal(bankTextOf({ reference: 'Habenzinsen', counterparty: 'Beispielbank AG' }), 'Habenzinsen Beispielbank AG')
    assert.equal(bankTextOf({ raw: { col1: 42 } as never, reference: 'Zinsgutschrift' }), 'Zinsgutschrift')
    assert.equal(bankTextOf(null), '')
  })
  test('namesInterest: the bank text names interest', () => {
    assert.equal(namesInterest(credit('Habenzinsen 3. Quartal 2026 VD/900001010', 'Beispielbank AG')), true)
    assert.equal(namesInterest(credit()), false)
    assert.equal(namesInterest(null), false)
  })
})

describe('client-safe', () => {
  test('lib/expenses/revenue-account.ts imports only pure modules and reads no env variable', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'revenue-account.ts'), 'utf8')
    const imports = Array.from(src.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*['"]([^'"]+)['"]/g)).map(m => m[1])
    assert.deepEqual(imports, ['./types', './rule-accounts', './tax-accounts'])
    assert.doesNotMatch(src, /process\.env/)
  })
})
