import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { extractIncomeInvoiceNumber, incomeTitle } from '../invoice-parsing'
import { parseEasybankCsv } from '../csv-parser'
import type { EasybankTransaction } from '@/lib/expenses/types'

// Bookmatic's lib/__tests__/matcher.test.ts (07a0818), its incomeTitle cases: who paid a credit,
// as the title „RN_<Nr> - <Name>“ names him (lib/expenses/invoice-parsing.ts payerName; PR
// „Payer names“ and „SEPA-Zahlung“). Nothing in Mado calls incomeTitle yet.

// Synthetic credits (house fixtures): Muster GmbH, invoice numbers 2025019xx
const tx = (reference: string, counterparty = 'Muster GmbH') =>
  ({ reference, counterparty, date: '2026-07-03', amount: 1200, type: 'income' }) as EasybankTransaction

describe('incomeTitle — „RN_<Nr> - <Name>“, the name the paying account’s holder (P1-10)', () => {
  // A credit as the CSV gives it: column 0 this account's own IBAN, column 1 the bank text
  const credit = (col1: string, counterparty: string) =>
    ({ ...tx(col1, counterparty), raw: { col0: 'AT000000000000000002', col1 } }) as EasybankTransaction
  test('the holder next to the IBAN, without „e.U.“; a GmbH keeps its „GmbH“', () => {
    const studio = credit('Gutschrift Echtzeitüberweisung FE/900002088|BKAUATWWXXX AT000000000000000001 Muster Studio e.U.|Projekt Juli', 'Projekt Juli')
    assert.equal(incomeTitle(studio, '202501901'), 'RN_202501901 - Muster Studio')
    const gmbh = credit('Gutschrift Echtzeitüberweisung FE/900002089|BKAUATWWXXX AT000000000000000001 Netzcom GmbH|RN-202501901', 'Netzcom GmbH')
    assert.equal(incomeTitle(gmbh, '202501901', 'Honorar Juli'), 'RN_202501901 - Netzcom GmbH')
  })
  test('the counterparty is the purpose line („RN: …“): never „RN_x - RN: x“', () => {
    // the holder on the last line: the purpose line itself
    const noName = credit('Gutschrift Echtzeitüberweisung FE/900002090|BKAUATWWXXX AT000000000000000001|RN: 202501901', 'RN: 202501901')
    assert.equal(incomeTitle(noName, '202501901'), 'RN_202501901')
    // the holder on its own line before the purpose line: the counterparty names it
    const named = credit('Gutschrift Echtzeitüberweisung FE/900002091|BKAUATWWXXX AT000000000000000001 Acme|RN: 202501901', 'RN: 202501901')
    assert.equal(incomeTitle(named, '202501901'), 'RN_202501901 - Acme')
  })
  test('without an account in the text: the counterparty, cleaned', () => {
    assert.equal(incomeTitle(tx('Gutschrift RN 202501901', 'MUSTER GMBH\\WIEN\\1010'), '202501901'), 'RN_202501901 - MUSTER GMBH')
    assert.equal(incomeTitle(tx('Gutschrift RN 202501901', 'Muster Studio e.U'), '202501901'), 'RN_202501901 - Muster Studio')
  })
  test('the CSV’s own IBAN is never the payer', () => {
    const own = credit('Gutschrift|BKAUATWWXXX AT000000000000000002 Eigenes Konto|BKAUATWWXXX AT000000000000000001 Acme|RN 202501901', 'Acme')
    assert.equal(incomeTitle(own, '202501901'), 'RN_202501901 - Acme')
  })
  test('without a number: the AI’s title, else the name, else the counterparty as given', () => {
    const c = credit('Gutschrift Echtzeitüberweisung FE/900002092|BKAUATWWXXX AT000000000000000001 Netzcom GmbH|Projekt Juli', 'Projekt Juli')
    assert.equal(incomeTitle(c, null, 'Honorar Juli - Netzcom'), 'Honorar Juli - Netzcom')
    assert.equal(incomeTitle(c, null, null), 'Netzcom GmbH')
    assert.equal(incomeTitle(tx('Gutschrift', 'Muster Studio e.U.'), null), 'Muster Studio e.U.')
  })
  test('at most 50 characters', () => {
    const long = incomeTitle(tx('Gutschrift', 'Muster Beratung und Entwicklung für Medienproduktion GmbH'), '202501901')
    assert.equal(long, 'RN_202501901 - Muster Beratung und Entwicklung für Medienproduktion GmbH'.slice(0, 50))
    assert.equal(long.length, 50)
  })
})

describe('incomeTitle on rows the real parser reads (easybank’s layout: „|“ a line break at 57 characters)', () => {
  const row = (col1: string): EasybankTransaction => {
    const { transactions, errors } = parseEasybankCsv(`AT000000000000000002;${col1};03.07.2026;03.07.2026;1.200,00;EUR`)
    assert.deepEqual(errors, [])
    return transactions[0]
  }
  test('the purpose line „RN: …“ after the holder: the number from it, the holder as the name', () => {
    const tx = row('Gutschrift Echtzeitüberweisung               FE/900002093|BKAUATWWXXX AT000000000000000001 Muster GmbH|RN: 202501901')
    // the parser takes the holder as the counterparty (before PR „Payer names“ the purpose
    // line, and the title was „RN_x - RN: x“)
    assert.equal(tx.counterparty, 'Muster GmbH')
    assert.equal(extractIncomeInvoiceNumber(tx), '202501901')
    assert.equal(incomeTitle(tx, extractIncomeInvoiceNumber(tx)), 'RN_202501901 - Muster GmbH')
  })
  test('no holder after the IBAN: the purpose line is no name — „RN_<Nr>“ alone', () => {
    const tx = row('Gutschrift Echtzeitüberweisung               FE/900002094|BKAUATWWXXX AT000000000000000001|RN: 202501901')
    assert.equal(tx.counterparty, 'RN: 202501901')
    assert.equal(incomeTitle(tx, extractIncomeInvoiceNumber(tx)), 'RN_202501901')
  })

  // PR „Payer names“ (spec § 2.6): who paid is the holder after the paying account's IBAN;
  // easybank's first line, an account line or a reference never names him
  const GB = 'GB29NWBK60161331926819'
  const DE = 'DE89370400440532013000'
  const titleOf = (col1: string) => {
    const tx = row(col1)
    return incomeTitle(tx, extractIncomeInvoiceNumber(tx))
  }
  test('no payer printed: „RN_<Nr>“ alone — never the glued account line, never easybank’s first line with its padding', () => {
    assert.equal(titleOf(`Gutschrift Überweisung                       FE/900002096|NWBKGB2LXXX ${GB}|RN-202612960`), 'RN_202612960')
    assert.equal(titleOf('Gutschrift Echtzeitüberweisung               FE/900002097|BKAUATWWXXX AT611904300234573201|RN-202612960'), 'RN_202612960')
  })
  test('an IBAN inside a purpose names no one: the holder printed after the account line', () => {
    assert.equal(titleOf(`Gutschrift Überweisung                       FE/900002098|Bitte auf ${DE} überweisen|RN-202612960|NWBKGB2LXXX ${GB}|Example Client Ltd`),
      'RN_202612960 - Example Client Ltd')
  })
  test('a reference before the account line, or after a name on its own line, is no name', () => {
    const kunde = row(`Gutschrift Überweisung                       FE/900002099|KUNDENNR KD12345678901234 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`)
    assert.equal(incomeTitle(kunde, extractIncomeInvoiceNumber(kunde)), 'Example Supplies GmbH')
    const danke = row(`Gutschrift Überweisung                       FE/900002100|COBADEFFXXX ${DE}|Muster Studio GmbH|REFERENZ RF18539007547034 Danke`)
    assert.equal(incomeTitle(danke, extractIncomeInvoiceNumber(danke)), 'Muster Studio GmbH')
  })
  test('„Gutschrift SEPA-Zahlung …“ without a payer: easybank’s line is never the payer — „RN_<Nr>“ alone (PR „SEPA-Zahlung“, D1)', () => {
    const first = `${'Gutschrift SEPA-Zahlung (EU-Raum)'.padEnd(45)}VB/900000021`
    assert.equal(titleOf(`${first}|COBADEFFXXX ${DE}|RN-202501901`), 'RN_202501901')
    // a payer printed: the payer, as before
    assert.equal(titleOf(`${first}|COBADEFFXXX ${DE} Example Client GmbH|RN-202501901`), 'RN_202501901 - Example Client GmbH')
  })
  test('a customer number after the account line is no payer: „RN_<Nr>“ alone', () => {
    assert.equal(titleOf('Gutschrift Überweisung                       FE/900002107|COBADEFFXXX DE89370400440532013000|KUNDENNR KD1234567890|RN-202612960'),
      'RN_202612960')
  })
  test('a name that starts like a card stamp stays a name; one that reads as an invoice word is no name and is never cut down to a wrong one', () => {
    assert.equal(titleOf(`Gutschrift Überweisung                       FE/900002105|BKAUATWWXXX AT483200000012345864 POS Media GmbH|RN-202612960`),
      'RN_202612960 - POS Media GmbH')
    // „RE 2“ reads as an invoice reference: „RN_<Nr>“ alone, never „RN_<Nr> - 2 Media GmbH“
    assert.equal(titleOf(`Gutschrift Überweisung                       FE/900002106|BKAUATWWXXX AT483200000012345864 RE 2 Media GmbH|RN-202612960`),
      'RN_202612960')
  })
  test('a name that starts like an invoice word stays a name; a printed payer as before', () => {
    assert.equal(titleOf(`Gutschrift Überweisung                       FE/900002101|COBADEFFXXX ${DE} RE/MAX Immobilien GmbH|RN-202612960`),
      'RN_202612960 - RE/MAX Immobilien GmbH')
    assert.equal(titleOf(`Gutschrift Überweisung                       FE/900002102|NWBKGB2LXXX ${GB} Example Client Ltd|RN-202612960`),
      'RN_202612960 - Example Client Ltd')
    assert.equal(titleOf('Gutschrift Überweisung                       FE/900002103|BKAUATWWXXX AT611904300234573201|Example Client Ltd|RN-202612960'),
      'RN_202612960 - Example Client Ltd')
  })
  test('a draft’s row with an older reader’s name: easybank’s first line or the glued line never becomes the name', () => {
    const col1 = `Gutschrift Überweisung                       FE/900002104|NWBKGB2LXXX ${GB}|RN-202612960`
    const old = { counterparty: 'Gutschrift Überweisung                       FE/900002104', reference: col1 }
    assert.equal(incomeTitle(old, '202612960'), 'RN_202612960')
    assert.equal(incomeTitle({ counterparty: `NWBKGB2LXXX ${GB}`, reference: col1 }, '202612960'), 'RN_202612960')
  })
})
