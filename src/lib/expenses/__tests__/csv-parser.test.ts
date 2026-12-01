import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { parseEasybankCsv } from '../csv-parser'
import { bankLineKind, holderName, OWNER_NAME, ownTransfer } from '../own-transfer'

// PR „Payer names“ (spec § 2.1, § 2.2, § 2.4): the name lib/csv-parser.ts gives a row of
// easybank's headerless CSV. Synthetic rows in the bank's layout — column 1 is one text,
// „|“ a line break at 57 characters, the first line padded to its stamp. Documentation IBANs
// and made-up names only.
const OWN = 'AT000000000000000001'                 // the CSV's own account (column 0)
const DE = 'DE89370400440532013000'
const GB = 'GB29NWBK60161331926819'
const FR = 'FR1420041010050500013M02606'
const AT = 'AT380000000000000028'

// easybank's first line: its words, padded to 57 characters, its stamp at the end
const firstLine = (words: string, stamp: string) => words.padEnd(57 - stamp.length) + stamp
const CREDIT = firstLine('Gutschrift Überweisung', 'FE/900002096')
const CREDIT_NOW = firstLine('Gutschrift Echtzeitüberweisung', 'FE/900002097')
const ONLINE = firstLine('Abbuchung Onlinebanking', 'BG/900002099')
const STANDING = firstLine('Abbuchung Dauerauftrag', 'BG/900002100')
const INSTANT = firstLine('Abbuchung Echtzeitüberweisung', 'FE/900002101')
const DIRECT_DEBIT = firstLine('Abbuchung SEPA-Lastschrift', 'OG/900002102')

const parse = (col1: string, amount: string) => {
  // every line within easybank's 57 characters
  for (const line of col1.split('|')) assert.ok(line.length <= 57, `${line.length}: ${line}`)
  const { transactions, errors } = parseEasybankCsv(`${OWN};${col1};03.11.2026;03.11.2026;${amount};EUR`)
  assert.deepEqual(errors, [])
  return transactions[0]
}
const credit = (col1: string) => parse(col1, '1.200,00')
const debit = (col1: string) => parse(col1, '-120,00')

describe('a credit: the payer printed after the IBAN, letters in it too (spec § 2.1)', () => {
  test('the name on the account line is no longer glued to the BIC and the IBAN', () => {
    const lines = [
      `NWBKGB2LXXX ${GB} Example Client Ltd`,
      'ABNANL2AXXX NL91ABNA0417164300 Example Client Ltd',
      'AIBKIE2DXXX IE29AIBK93115212345678 Example Client Ltd',
      'BNBGBGSFXXX BG80BNBG96611020345678 Example Client Ltd',
      'AAAARO22XXX RO49AAAA1B31007593840000 Example Client Ltd',
      'BANKLV22XXX LV80BANK0000435195001 Example Client Ltd',
      'NWBKGIGIXXX GI75NWBK000000007099453 Example Client Ltd',
    ]
    for (const line of lines) assert.equal(credit(`${CREDIT}|${line}|RN-202612960`).counterparty, 'Example Client Ltd', line)
    // longer IBANs: a name that fits the line
    for (const line of ['BPMOIT22XXX IT60X0542811101000000123456 Example Ltd', 'MALTMTMTXXX MT84MALT011000012345MTLCAST001S Example Ltd',
      'ICRASMSMXXX SM86U0322509800000000270100 Example Ltd']) {
      assert.equal(credit(`${CREDIT}|${line}|RN-202612960`).counterparty, 'Example Ltd', line)
    }
  })
  test('a French or Liechtenstein IBAN no longer loses the name to easybank’s first line', () => {
    assert.equal(credit(`${CREDIT}|BNPAFRPPXXX ${FR} Example Ltd|RN-202612960`).counterparty, 'Example Ltd')
    assert.equal(credit(`${CREDIT}|LILALI2XXXX LI21088100002324013AA Example Ltd|RN-202612960`).counterparty, 'Example Ltd')
  })
  test('a BIC of another country than its IBAN’s, a SEPA country that joined lately too', () => {
    assert.equal(credit(`${CREDIT}|AGRIGPGXXXX FR7630006000011234567890189 Example Ltd`).counterparty, 'Example Ltd')
    assert.equal(credit(`${CREDIT}|NOTPROVIDED ME25505000012345678951 Example DOO|RN-202612960`).counterparty, 'Example DOO')
  })
  test('a name that starts like a card stamp is a name; the glued account line never is, the fallback included', () => {
    assert.equal(credit(`${CREDIT}|BKAUATWWXXX ${AT} POS Media GmbH|RN-202612960`).counterparty, 'POS Media GmbH')
    // no payer readable, a web address: easybank's first line, cut at 50 — never „NWBKGB2LXXX GB29…“
    assert.equal(credit(`${CREDIT}|NWBKGB2LXXX ${GB}|www.example.com`).counterparty, CREDIT.slice(0, 50))
  })
  test('a customer or policy number after the payer (two letters, 10+ digits) is passed over, as before', () => {
    assert.equal(credit(`${CREDIT_NOW}|BKAUATWWXXX ${AT}|Muster Studio GmbH|KUNDENNR KD1234567890|RN-202612960`).counterparty, 'Muster Studio GmbH')
    assert.equal(debit(`${STANDING}|BKAUATWWXXX ${AT}|Hausverwaltung Muster|KUNDENNR KD1234567890`).counterparty, 'Hausverwaltung Muster')
    assert.equal(debit(`${STANDING}|BKAUATWWXXX ${AT}|Hausverwaltung Muster|KUNDENNR KD1234567890 Miete`).counterparty, 'Hausverwaltung Muster')
    // a code of a table country's length whose check digits fail is no account line
    assert.equal(credit(`${CREDIT}|KUNDENNR ME12345678901234567890 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`).counterparty, 'Example Supplies GmbH')
  })
  test('a reference that looks like „BIC IBAN“ is never taken for the account line', () => {
    assert.equal(credit(`${CREDIT}|KUNDENNR KD12345678901234 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`).counterparty, 'Example Supplies GmbH')
    // it was „Danke“ and „VOM 01.10.2026“
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE}|Muster Studio GmbH|REFERENZ RF18539007547034 Danke`).counterparty, 'Muster Studio GmbH')
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE}|Muster Studio GmbH|RECHNUNG RE20261234567890 VOM 01.10.2026`).counterparty, 'Muster Studio GmbH')
  })
  test('Austrian and German same-line credits before an RN number or digits: as before', () => {
    assert.equal(credit(`${CREDIT_NOW}|BKAUATWWXXX ${AT} Muster KG|RN-202612960`).counterparty, 'Muster KG')
    assert.equal(credit(`${CREDIT_NOW}|COBADEFFXXX ${DE} Muster KG|202612960`).counterparty, 'Muster KG')
  })
})

describe('a credit: the payer, never a purpose line after it (spec § 2.2)', () => {
  test('the holder on the account line, whatever follows', () => {
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE} Muster KG|Projekt 12/2026`).counterparty, 'Muster KG')
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE} Muster KG|RN: 202612960`).counterparty, 'Muster KG')
    assert.equal(credit(`${CREDIT}|${AT} Muster KG|Rückzahlung Guthaben`).counterparty, 'Muster KG')     // an IBAN without a BIC
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE} DISTROKID|RN-202612960`).counterparty, 'DISTROKID')
  })
  test('an IBAN inside a purpose names no one: the walk, as before', () => {
    assert.equal(credit(`${CREDIT}|Zahlung an ${DE} Projekt|Muster KG`).counterparty, 'Muster KG')
  })
  test('the name alone on the last line, BIC-shaped too', () => {
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE}|DISTROKID`).counterparty, 'DISTROKID')
    assert.equal(credit(`${CREDIT}|BKAUATWWXXX ${AT}|Example Client Ltd`).counterparty, 'Example Client Ltd')
    assert.equal(credit(`${CREDIT}|BKAUATWWXXX ${AT}|Example Client Ltd|RN-202612960`).counterparty, 'Example Client Ltd')
  })
  test('as before: a web address is no name (easybank’s first line, cut at 50); a purpose after a name on its own line stays the name', () => {
    assert.equal(credit(`${CREDIT}|COBADEFFXXX ${DE}|www.example.com`).counterparty, CREDIT.slice(0, 50))
    // „…|BIC IBAN|Name|Zweck“: no layout of the owner's (spec § 6); the refund check does not read it as the payer
    assert.equal(credit(`${CREDIT}|BKAUATWWXXX ${AT}|Example Client Ltd|Projekt 12/2026`).counterparty, 'Projekt 12/2026')
  })
})

describe('a debit: the payee instead of easybank’s first line, for a transfer the owner made (spec § 2.4, D3)', () => {
  test('Onlinebanking, Dauerauftrag, Echtzeitüberweisung: the payee printed after the IBAN', () => {
    assert.equal(debit(`${ONLINE}|COBADEFFXXX ${DE} Example Supplier GmbH`).counterparty, 'Example Supplier GmbH')
    assert.equal(debit(`${ONLINE}|NWBKGB2LXXX ${GB} Example Supplier Ltd`).counterparty, 'Example Supplier Ltd')
    assert.equal(debit(`${STANDING}|BKAUATWWXXX ${AT} Hausverwaltung Muster`).counterparty, 'Hausverwaltung Muster')
    assert.equal(debit(`${firstLine('Abbuchung Echtzeitueberweisung', 'FE/900002103')}|COBADEFFXXX ${DE} Muster KG`).counterparty, 'Muster KG')
  })
  test('SEPA-Zahlung with any bracketed region, and easybank’s other stamp codes: the payee (PR „SEPA-Zahlung“, D1, D2)', () => {
    const SEPA = firstLine('Abbuchung SEPA-Zahlung (EU-Raum)', 'VB/900000001')
    assert.equal(debit(`${SEPA}|COBADEFFXXX ${DE} Example Supplies KG`).counterparty, 'Example Supplies KG')
    assert.equal(debit(`${firstLine('Abbuchung SEPA-Zahlung (Nicht-EU-Raum)', 'VB/900000002')}|NWBKGB2LXXX ${GB} Example Supplier Ltd`).counterparty,
      'Example Supplier Ltd')
    assert.equal(debit(`${firstLine('Abbuchung Echtzeitüberweisung', 'VA/900000003')}|COBADEFFXXX ${DE} Muster KG`).counterparty, 'Muster KG')
    // the owner's own account, his name the holder: named by it, as any payee — display only, the fixed rule still takes it (ownTransfer reads the bank text)
    const own = debit(`${SEPA}|COBADEFFXXX ${DE} ${OWNER_NAME}`)
    assert.equal(own.counterparty, OWNER_NAME)
    assert.ok(ownTransfer(own))
    // a purpose line after the payee stays the name, as for every transfer
    assert.equal(debit(`${SEPA}|COBADEFFXXX ${DE} Example Supplies KG|Rechnung 4711`).counterparty, 'Rechnung 4711')
    // a look-alike after easybank's words is no stamp: the line stays easybank's line, as before
    const lookAlike = 'Abbuchung SEPA-Zahlung PO/4711'
    assert.equal(debit(`${lookAlike}|COBADEFFXXX ${DE} Example Supplies KG`).counterparty, lookAlike)
  })
  test('a purpose that only looks like easybank’s stamp stays the name: „KW/45 Honorar“, „PO/4711“ (PR „SEPA-Zahlung“, D2)', () => {
    assert.equal(debit(`${STANDING}|BKAUATWWXXX ${AT} Hausverwaltung Muster|KW/45 Honorar`).counterparty, 'KW/45 Honorar')
    assert.equal(debit(`${ONLINE}|COBADEFFXXX ${DE} Example Shop GmbH|PO/4711`).counterparty, 'PO/4711')
    // easybank's own stamp alone on a later line (a long-known code) is passed over: the payee is named
    assert.equal(debit(`${ONLINE}|COBADEFFXXX ${DE} Muster Studio GmbH|BG/900000004`).counterparty, 'Muster Studio GmbH')
    // the fallback (lib/expenses/csv-parser.ts:192) skips it too, and a look-alike stays the name
    assert.equal(debit(`KW/45 Honorar|BG/900000005|COBADEFFXXX ${DE}|www.example.com`).counterparty, 'KW/45 Honorar')
    // a newer code alone on a line is a client's text, as on main: easybank prints the newer codes only at a line's end (docs check)
    assert.equal(debit(`${ONLINE}|COBADEFFXXX ${DE} Muster Studio GmbH|VA/900000004`).counterparty, 'VA/900000004')
  })
  test('a reference line before the account line: still the payee', () => {
    assert.equal(debit(`${ONLINE}|KUNDENNR KD12345678901234 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`).counterparty, 'Example Supplies GmbH')
    assert.equal(debit(`${ONLINE}|REFERENZ RF18539007547034 Miete|COBADEFFXXX ${DE} Hausverwaltung Muster`).counterparty, 'Hausverwaltung Muster')
  })
  test('a direct debit keeps easybank’s line: its creditor may collect for many shops', () => {
    assert.equal(debit(`${DIRECT_DEBIT}|PPLXLULLXXX LU280019400644750000 PayPal Europe|1040123456789 PP.1234.PP . EXAMPLESHOP`).counterparty, DIRECT_DEBIT)
    // the glued account line is no name any more
    assert.equal(debit(`${DIRECT_DEBIT}|AIBKIE2DXXX IE29AIBK93115212345678 Stripe Payments Europe|1040123456789 EXAMPLESHOP`).counterparty, DIRECT_DEBIT)
  })
  test('a purpose line stays a debit’s name, as before — an order or invoice number after an all-caps word too', () => {
    assert.equal(debit(`${INSTANT}|NWBKGB2LXXX ${GB} Example Supplier Ltd|Invoice 4711`).counterparty, 'Invoice 4711')
    assert.equal(debit(`${STANDING}|BKAUATWWXXX ${AT} Hausverwaltung Muster|Miete 11/2026`).counterparty, 'Miete 11/2026')
    assert.equal(debit(`${ONLINE}|COBADEFFXXX ${DE} Example Shop GmbH|BESTELLUNG BE12345678`).counterparty, 'BESTELLUNG BE12345678')
    assert.equal(debit(`${DIRECT_DEBIT}|COBADEFFXXX ${DE} Example Shop GmbH|RECHNUNGSNR RE123456`).counterparty, 'RECHNUNGSNR RE123456')
    // a web address after the payee: the payee
    assert.equal(debit(`${ONLINE}|NWBKGB2LXXX ${GB} Example Supplier Ltd|www.example.com`).counterparty, 'Example Supplier Ltd')
  })
  test('a code with letters that is no IBAN after an all-caps word: named as before — a card merchant, a debit’s purpose line', () => {
    assert.equal(debit(`${firstLine('Bezahlung Karte', 'MC/900001029')}|POS 123,45 0001 K001 01.11. 12:00|BOOKINGCOM BC12AB3456789012`).counterparty,
      'BOOKINGCOM BC12AB3456789012')
    assert.equal(debit(`${DIRECT_DEBIT}|COBADEFFXXX ${DE} Muster Versicherung AG|POLIZZENNR PZ12AB3456789012 Praemie`).counterparty,
      'POLIZZENNR PZ12AB3456789012 Praemie')
    // who paid still passes over it
    assert.equal(credit(`${CREDIT}|BKAUATWWXXX ${AT}|Muster Studio GmbH|KUNDENNR KD12A1234567890 Oktober`).counterparty, 'Muster Studio GmbH')
  })
  test('a reference word that spells its code’s country („MANDATREF AT…“) before the payer’s account line: the account whose check digits hold names the payer', () => {
    assert.equal(credit(`${CREDIT}|MANDATREF AT123456789012345678 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`).counterparty, 'Example Supplies GmbH')
  })
  test('a card merchant whose name ends in a code („EUROWINGS EW1234“): the merchant, as before — a card refund too', () => {
    const card = `${firstLine('Bezahlung Karte', 'MC/900001027')}|POS 123,45 0001 K001 01.11. 12:00|EUROWINGS EW1234`
    assert.equal(debit(card).counterparty, 'EUROWINGS EW1234')
    const back = `${firstLine('Gutschrift Karte', 'MC/900001028')}|POS 89,00 0001 K001 01.11. 12:00|EUROWINGS EW1234`
    assert.equal(credit(back).counterparty, 'EUROWINGS EW1234')
  })
})

describe('the owner’s real layouts, in synthetic form: as before', () => {
  test('debits with the holder alone on the last line (the Irish IBANs), and a Dauerauftrag', () => {
    assert.equal(debit(`${INSTANT}|AIBKIE2DXXX IE29AIBK93115212345678|Example Studio Ltd`).counterparty, 'Example Studio Ltd')
    assert.equal(debit(`${STANDING}|BKAUATWWXXX ${AT}|Hausverwaltung Muster GmbH`).counterparty, 'Hausverwaltung Muster GmbH')
  })
  test('credits: the holder on the account line or alone after it, an RN number after it', () => {
    assert.equal(credit(`${CREDIT_NOW}|BKAUATWWXXX ${AT} Example Client GmbH|RN-202612960`).counterparty, 'Example Client GmbH')
    assert.equal(credit(`${CREDIT}|BKAUATWWXXX ${AT}|Example Client GmbH`).counterparty, 'Example Client GmbH')
  })
  test('card rows, the PayLife statement, an Amazon order line, a private deposit, interest', () => {
    assert.equal(debit('Bezahlung Karte                              MC/900001027|E-COMM 9,57 USD 0,00 01.11. 23:26|ADOBE SYSTEMS SOFTWARE\\SAGGAR').counterparty,
      'ADOBE SYSTEMS SOFTWARE\\SAGGAR')
    const paylife = `PAYLIFE ABRECHNUNG VOM 18.10.2026            OG/900001022|BAWAATWWXXX ${AT} PayLife`
    assert.equal(debit(paylife).counterparty, paylife.split('|')[0])
    assert.equal(debit(`${firstLine('AMZN Mktp DE 302-1234567-1234567', 'OG/900001023')}|BKAUATWWXXX AT000000000000000005|Amazon EU S.a.r.l.`).counterparty,
      'Amazon EU S.a.r.l.')
    assert.equal(credit(firstLine('Private Einzahlung', 'VD/900002044')).counterparty, firstLine('Private Einzahlung', 'VD/900002044'))
    assert.equal(parse(firstLine('Habenzinsen 3. Quartal 2026', 'VD/900002046'), '0,12').counterparty, firstLine('Habenzinsen 3. Quartal 2026', 'VD/900002046'))
  })
})

describe('properties over generated rows', () => {
  // A small seeded generator: the same rows on every run. Park–Miller: every product stays
  // below 2^53, so the low bits never collapse (an LCG mod 2^31 with a large multiplier
  // loses them in a double and picks the same layout again and again)
  type Row = { col1: string; amount: string; layout: { name: 'none' | 'account line' | 'own line'; before: boolean; after: boolean; debit: boolean } }
  function rows(n: number): Row[] {
    const out: Row[] = []
    let seed = 20261117
    const pick = <T>(xs: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647
      return xs[seed % xs.length]
    }
    const firsts = [CREDIT, CREDIT_NOW, ONLINE, STANDING, INSTANT, DIRECT_DEBIT, firstLine('Gutschrift', 'FE/900002104')]
    const accounts = [`BKAUATWWXXX ${AT}`, `COBADEFFXXX ${DE}`, `NWBKGB2LXXX ${GB}`, `BNPAFRPPXXX ${FR}`, 'AIBKIE2DXXX IE29AIBK93115212345678', AT]
    const names = ['', 'Muster KG', 'Example Client Ltd', 'DISTROKID', 'RE/MAX Immobilien GmbH', 'A1 Telekom Austria AG', 'Hausverwaltung Muster']
    const before = ['', 'KUNDENNR KD12345678901234 Oktober', 'REFERENZ RF18539007547034 Danke', '202612960']
    const after = ['', 'RN-202612960', 'RN: 202612960', 'Projekt 12/2026', 'Honorar Oktober', 'Invoice 4711', '1040123456789 EXAMPLESHOP', 'SPESEN: 1,50']
    const amounts = ['1.200,00', '-120,00', '0,83', '-1.234,56']
    while (out.length < n) {
      const account = pick(accounts)
      const name = pick(names)
      const nameOwnLine = pick([true, false])
      const head = pick(before)
      const tail = pick(after)
      const lines = [pick(firsts), head, name && !nameOwnLine ? `${account} ${name}` : account, name && nameOwnLine ? name : '', tail]
        .filter(Boolean)
      const amount = pick(amounts)
      // easybank breaks its lines at 57 characters: a longer generated line is no real row
      if (lines.some(l => l.length > 57)) continue
      out.push({
        col1: lines.join('|'),
        amount,
        layout: { name: !name ? 'none' : nameOwnLine ? 'own line' : 'account line', before: !!head, after: !!tail, debit: amount.startsWith('-') },
      })
    }
    return out
  }

  test('the generator covers the layouts: names on the account line and on their own, references before, purposes after, debits', () => {
    const all = rows(400)
    const count = (f: (r: Row) => boolean) => all.filter(f).length
    assert.ok(count(r => r.layout.debit) >= 120, 'debits')
    assert.ok(count(r => !r.layout.debit) >= 120, 'credits')
    assert.ok(count(r => r.layout.name === 'account line') >= 100, 'a name on the account line')
    assert.ok(count(r => r.layout.name === 'own line') >= 100, 'a name on its own line')
    assert.ok(count(r => r.layout.name === 'none') >= 25, 'no name')
    assert.ok(count(r => r.layout.before) >= 200, 'a reference before the account line')
    assert.ok(count(r => r.layout.after) >= 250, 'a line after the payer')
    assert.ok(count(r => r.layout.name === 'account line' && r.layout.after && r.layout.debit) >= 20, 'a debit with a purpose after the payee')
    assert.equal(new Set(all.map(r => r.col1)).size > 300, true, 'distinct rows')
  })

  test('the name is a line of column 1 or the end of one; type, amount, date, reference and raw as the CSV says', () => {
    let seen = 0
    for (const { col1, amount } of rows(400)) {
      const cells = [OWN, col1, '03.11.2026', '04.11.2026', amount, 'EUR']
      const { transactions, errors } = parseEasybankCsv(cells.join(';'))
      assert.deepEqual(errors, [])
      const tx = transactions[0]
      const lines = col1.split('|').map(l => l.trim())
      // a whole line, or the text after an account line's IBAN — never the two fallbacks
      // (the generated rows always have a line that names something)
      assert.ok(lines.some(l => l === tx.counterparty || (l.endsWith(` ${tx.counterparty}`) && tx.counterparty.length > 0)), `${tx.counterparty} ← ${col1}`)
      const signed = Number(amount.replace(/\./g, '').replace(',', '.'))
      assert.equal(tx.type, signed > 0 ? 'income' : 'expense')
      assert.equal(tx.amount, Math.abs(signed))
      assert.equal(tx.date, '2026-11-03')
      assert.equal(tx.reference, col1)
      assert.deepEqual(tx.raw, Object.fromEntries(cells.map((v, i) => [`col${i}`, v])))
      // a printed holder never leaves easybank's own line of a transfer or a credit as the name
      const kind = bankLineKind(tx.counterparty)
      if (kind === 'transfer' || kind === 'credit') assert.equal(holderName(col1, OWN), '', col1)
      // a credit's name is its printed payer
      if (tx.type === 'income' && holderName(col1, OWN)) assert.equal(tx.counterparty, holderName(col1, OWN), col1)
      seen++
    }
    assert.equal(seen, 400)
  })
})
