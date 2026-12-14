import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  accountLine,
  bankLineKind,
  BIC_IBAN_LINE,
  bicIbanLine,
  holderName,
  holderNameOf,
  holderPlace,
  holderTextOf,
  isHolderName,
  isIban,
  isReferenceLine,
  ownTransfer,
} from '../own-transfer'
import { cardIssuerOf, issuerCreditReason } from '../card-issuers'

// PR „Payer names“ (spec § 2.1, § 2.2, § 2.4, § 3.4): easybank's account line with letters
// in the IBAN, who paid, and easybank's own first line. Synthetic rows in the bank's layout
// (column 1: „|“ is a line break at 57 characters). Documentation IBANs and made-up names
// only — never a real account's.
const OWN = 'AT000000000000000001'                 // the CSV's own account (column 0)
const DE = 'DE89370400440532013000'
const GB = 'GB29NWBK60161331926819'
const FR = 'FR1420041010050500013M02606'
const AT = 'AT380000000000000028'
const FIRST = 'Gutschrift Überweisung                       FE/900002096'

const row = (col1: string) => ({
  reference: col1,
  raw: { col0: OWN, col1, col2: '03.11.2026', col3: '03.11.2026', col4: '1.200,00', col5: 'EUR' },
})

describe('isIban — shape, the country’s length, and the check digits of an IBAN with letters', () => {
  test('documentation IBANs of 42 countries, and the tests’ all-digit accounts', () => {
    const docs = [
      'AT611904300234573201', AT, 'BE68539007547034', 'BG80BNBG96611020345678', 'CH9300762011623852957',
      'CY17002001280000001200527600', 'CZ6508000000192000145399', DE, 'DK5000400440116243', 'EE382200221020145685',
      'ES9121000418450200051332', 'FI2112345600000785', FR, 'FR7630006000011234567890189', GB, 'GI75NWBK000000007099453',
      'GR1601101250000000012300695', 'HR1210010051863000160', 'HU42117730161111101800000000', 'IE29AIBK93115212345678',
      'IS140159260076545510730339', 'IT60X0542811101000000123456', 'LI21088100002324013AA', 'LT121000011101001000',
      'LU280019400644750000', 'LV80BANK0000435195001', 'MC5811222000010123456789030', 'MT84MALT011000012345MTLCAST001S',
      'NL91ABNA0417164300', 'NO9386011117947', 'PL61109010140000071219812874', 'PT50000201231234567890154',
      'RO49AAAA1B31007593840000', 'SE7280000810340009783242', 'SI56263300012039086', 'SK3112000000198742637541',
      'SM86U0322509800000000270100', 'AD1200012030200359100100', 'VA59001123000012345678',
      // the SEPA countries that joined lately
      'AL47212110090000000235698741', 'ME25505000012345678951', 'MK07250120000058984', 'MD24AG000225100013104168', 'RS35260005601001611379',
    ]
    assert.equal(new Set(docs.map(d => d.slice(0, 2))).size, 42)
    for (const d of docs) assert.ok(isIban(d), d)
    // all digits after the check digits: not checked (the fixtures' accounts)
    assert.ok(isIban(OWN) && isIban('DE00000000000000000000') && isIban('gb29 nwbk 6016 1331 9268 19'))
  })
  test('none: a creditor reference, a purpose read as an IBAN, a creditor id, a cut or a wrong length', () => {
    assert.equal(isIban('RF18539007547034'), false)                    // ISO 11649 creditor reference
    assert.equal(isIban('AT12MIETE2026OKTOBER'), false)                // AT's length, wrong check digits
    assert.equal(isIban('MT12ZZZ012345678901234567890123'), false)     // a SEPA creditor id, MT's length
    assert.equal(isIban('LI2108810000232'), false)                     // cut at the line break
    assert.equal(isIban('LI210881000023240132'), false)                // a character short
    assert.equal(isIban('GB29NWBK6016133192681'), false)
    assert.equal(isIban('GB29NWBK60161331926818'), false)              // one digit changed
  })
})

describe('bicIbanLine — easybank’s account line „BIC IBAN Name“', () => {
  test('letters in the IBAN: the name after it', () => {
    assert.deepEqual(bicIbanLine(`NWBKGB2LXXX ${GB} Example Client Ltd`), { iban: GB, holder: 'Example Client Ltd' })
    assert.deepEqual(bicIbanLine(`BNPAFRPPXXX ${FR} Example Ltd`), { iban: FR, holder: 'Example Ltd' })
    assert.deepEqual(bicIbanLine(`ABNANL2A NL91ABNA0417164300 Voorbeeld BV`), { iban: 'NL91ABNA0417164300', holder: 'Voorbeeld BV' })
    assert.deepEqual(bicIbanLine(`COBADEFFXXX ${DE}`), { iban: DE, holder: '' })
  })
  test('a BIC of another country: the IBAN’s country must be in the table, at its length', () => {
    assert.deepEqual(bicIbanLine('AGRIGPGXXXX FR7630006000011234567890189 Example Ltd'), { iban: 'FR7630006000011234567890189', holder: 'Example Ltd' })
    assert.deepEqual(bicIbanLine(`HBUKJESHXXX ${GB} Example Ltd`), { iban: GB, holder: 'Example Ltd' })
    assert.deepEqual(bicIbanLine(`NOTPROVIDED ${DE} Example GmbH`), { iban: DE, holder: 'Example GmbH' })
    // the SEPA countries that joined lately
    for (const iban of ['ME25505000012345678951', 'AL47212110090000000235698741', 'MK07250120000058984', 'MD24AG000225100013104168', 'RS35260005601001611379']) {
      assert.deepEqual(bicIbanLine(`NOTPROVIDED ${iban} Example DOO`), { iban, holder: 'Example DOO' }, iban)
    }
  })
  test('a reference that looks like „BIC IBAN“ is none — a code of a table country’s length too, when its check digits fail', () => {
    assert.equal(bicIbanLine('KUNDENNR KD12345678901234 Oktober'), null)
    for (const code of ['ME12345678901234567890', 'RS12345678901234567890', 'MK1234567890123456', 'DE12345678901234567890']) {
      assert.equal(bicIbanLine(`KUNDENNR ${code} Oktober`), null, code)
    }
    assert.equal(bicIbanLine('REFERENZ RF18539007547034 Danke'), null)
    assert.equal(bicIbanLine('RECHNUNG RE20261234567890 VOM 01.10.2026'), null)
    assert.equal(bicIbanLine(`NWBKGB2LXXX GB29NWBK60161331926818 Example Ltd`), null)   // check digits fail
    assert.equal(bicIbanLine('Example Client Ltd'), null)
    assert.equal(bicIbanLine(null), null)
  })
  test('accountLine: also a line that starts with an IBAN of a country in the table', () => {
    assert.deepEqual(accountLine(`${AT} Muster KG`), { iban: AT, holder: 'Muster KG' })
    assert.equal(accountLine('KD12345678901234 Muster KG'), null)      // KD: no country of the table
    assert.equal(accountLine(`Zahlung an ${DE} Projekt`), null)
  })
})

describe('BIC_IBAN_LINE and isReferenceLine — what the parser passes over', () => {
  test('a „BIC IBAN“ line: two letters and 10+ digits, as the walk always skipped, or a code of 15+ characters with letters', () => {
    assert.ok(BIC_IBAN_LINE.test(`NWBKGB2LXXX ${GB} Example Client Ltd`))
    assert.ok(BIC_IBAN_LINE.test(`COBADEFFXXX ${DE}`))
    for (const line of ['KUNDENNR KD12345678901234 Oktober', 'KUNDENNR KD1234567890', 'KUNDENNR KD1234567890 Miete', 'REFERENZ RF1234567890',
      'POLIZZENNR PZ1234567890']) {
      assert.ok(BIC_IBAN_LINE.test(line), line)
      assert.ok(isReferenceLine(line), line)
      assert.equal(isHolderName(line), false, line)
    }
    assert.ok(isReferenceLine(`NWBKGB2LXXX ${GB} Example Client Ltd`))
  })
  test('an order, flight or invoice number after an all-caps word stays readable — inside the line or at its end (a card merchant, a purpose)', () => {
    for (const line of ['BESTELLUNG BE12345678 EXAMPLESHOP', 'EUROWINGS EW1234 Flug', 'EUROWINGS EW1234', 'LUFTHANSA LH12345678',
      'RECHNUNGSNR RE123456', 'BESTELLUNG BE12345678', 'KUNDENNR KD123456']) {
      assert.equal(BIC_IBAN_LINE.test(line), false, line)
      assert.equal(isReferenceLine(line), false, line)
    }
  })
  test('today’s skip rules, unchanged: a bare BIC, an IBAN, SPESEN, the stamp, RN-, digits, short', () => {
    for (const line of ['BKAUATWWXXX', `${AT} Muster KG`, 'SPESEN: 1,50', 'FE/900002096', 'RN-202612960', 'RE/2026/1',
      '202612960', '0000900123/MIETE 03/26', 'ab', '']) {
      assert.ok(isReferenceLine(line), line)
    }
    // names the walk passes over, as before: who paid is read by the name test instead
    for (const name of ['DISTROKID', 'RE/MAX Immobilien GmbH', 'A1']) {
      assert.ok(isReferenceLine(name), name)
      assert.ok(isHolderName(name), name)
    }
    for (const line of ['Example Client Ltd', 'Projekt 12/2026', 'Honorar Oktober']) assert.equal(isReferenceLine(line), false, line)
  })
  test('easybank’s stamp alone on a line: the five long-known codes are passed over; the eight newer ones count only where easybank prints them, ending a line from column 46 (PR „SEPA-Zahlung“, D2, review, docs check)', () => {
    // every code, as literal lists: a list built from STAMP_CODES would shrink with it
    for (const c of ['OG', 'BG', 'MC', 'VD', 'FE']) {
      assert.ok(isReferenceLine(`${c}/900000001`), c)
      assert.equal(isHolderName(`${c}/900000001`), false, c)
    }
    // alone on a line, a newer code is a client's text and a name, as on main: in your exports easybank prints them only at a line's end
    for (const c of ['VA', 'VB', 'AT', 'BX', 'IG', 'MB', 'RI', 'WF']) {
      assert.equal(isReferenceLine(`${c}/900000001`), false, c)
      assert.ok(isHolderName(`${c}/900000001`), c)
    }
    // every code where easybank prints it, at column 46, whole or cut
    for (const c of ['OG', 'BG', 'MC', 'VD', 'FE', 'VA', 'VB', 'AT', 'BX', 'IG', 'MB', 'RI', 'WF']) {
      assert.equal(bankLineKind(`${'Abbuchung SEPA-Zahlung'.padEnd(45)}${c}/9`), 'transfer', c)
      assert.equal(bankLineKind(`${'Abbuchung SEPA-Zahlung'.padEnd(45)}${c}/900000001`), 'transfer', c)
    }
    // a client's line that merely starts like a newer code stays text, and a name
    for (const line of ['KW/45 Honorar', 'PO/4711', 'AZ/2026-11 Mietvertrag', 'AT/2026 Mitgliedsbeitrag', 'MB/12 Miete', 'RI/5', 'WF/9']) {
      assert.equal(isReferenceLine(line), false, line)
    }
    for (const name of ['AT/Muster Verein', 'IG/Metall Muster', 'MB/12']) assert.ok(isHolderName(name), name)
    // the five long-known codes as before: a digit after „/“ is enough, and a cut stamp is no name
    assert.ok(isReferenceLine('FE/9'))
    assert.equal(isHolderName('FE/'), false)
  })
})

describe('bankLineKind — easybank’s own first line, by kind', () => {
  test('a transfer the owner made', () => {
    for (const line of ['Abbuchung Onlinebanking                   BG/900002099', 'Abbuchung Online-Banking', 'Abbuchung Online Banking',
      'Abbuchung Dauerauftrag                    BG/900001021', 'Abbuchung Echtzeitüberweisung FE/900001024',
      'Abbuchung Echtzeitueberweisung            FE/900001024', 'Abbuchung SEPA-Überweisung', 'Abbuchung SEPA Überweisung',
      'Abbuchung Auslandsüberweisung', 'Abbuchung Inlands-Ueberweisung', 'Abbuchung Überweisung']) {
      assert.equal(bankLineKind(line), 'transfer', line)
    }
  })
  test('„SEPA-Zahlung“ with any bracketed region, and easybank’s other stamp codes — the parser’s cut stamp too (PR „SEPA-Zahlung“, D1, D2)', () => {
    // as easybank prints it: the wording padded to column 46, then the stamp
    for (const line of [`${'Abbuchung SEPA-Zahlung (EU-Raum)'.padEnd(45)}VB/900000001`, `${'Abbuchung SEPA-Zahlung (Nicht-EU-Raum)'.padEnd(45)}VB/900000002`,
      'Abbuchung SEPA Zahlung', 'Abbuchung SEPA-Zahlung', `${'Abbuchung SEPA-Zahlung (EU-Raum)'.padEnd(45)}VB/9`,
      `${'Abbuchung SEPA-Zahlung'.padEnd(45)}IG/`, `${'Abbuchung Echtzeitüberweisung'.padEnd(45)}VA/900000003`,
      `${'Abbuchung Dauerauftrag'.padEnd(45)}WF/900000004`, 'Abbuchung SEPA-Zahlung (Nicht-EU-Raum) FE/900000002']) {
      assert.equal(bankLineKind(line), 'transfer', line)
    }
    for (const line of [`${'Gutschrift SEPA-Zahlung (EU-Raum)'.padEnd(45)}VB/900000005`, `${'Gutschrift Überweisung'.padEnd(45)}AT/900000006`, `${'Gutschrift'.padEnd(45)}VA/9`]) {
      assert.equal(bankLineKind(line), 'credit', line)
    }
    // a newer code before column 46, cut short or whole, is a client's text, not easybank's stamp: the line stays a name (recheck, docs check)
    for (const line of ['Gutschrift AT/2026', 'Rückbuchung MB/12', 'Gutschrift va/9', 'Gutschrift VA/900000001', 'Gutschrift Überweisung AT/900000006',
      'Abbuchung SEPA-Zahlung (Nicht-EU-Raum) VB/900000002']) {
      assert.equal(bankLineKind(line), null, line)
      assert.ok(isHolderName(line), line)
    }
  })
  test('a direct debit', () => {
    for (const line of ['Abbuchung SEPA-Lastschrift                OG/900002001', 'Abbuchung SEPA Firmenlastschrift', 'Abbuchung SEPA-Firmen-Lastschrift',
      'Abbuchung Einzugsermächtigung', 'Abbuchung Einzugsermaechtigung', 'SEPA-Lastschrift', 'Lastschrift']) {
      assert.equal(bankLineKind(line), 'debit', line)
    }
  })
  test('a credit: Gutschrift alone or with any of these, Rückbuchung, Rücküberweisung — the parser’s cut stamp too', () => {
    for (const line of [FIRST, 'Gutschrift Echtzeitüberweisung               FE/900001003', 'Gutschrift Echtzeitueberweisung',
      'Gutschrift', 'Gutschrift SEPA-Lastschrift', 'Gutschrift Überweisung                       FE/00', 'Rückbuchung', 'Rueckbuchung',
      'Gutschrift Rücküberweisung', 'Rück-Überweisung']) {
      assert.equal(bankLineKind(line), 'credit', line)
    }
  })
  test('anything else is none', () => {
    for (const line of ['Bezahlung Karte                              MC/900001027', 'Private Einzahlung', 'PAYLIFE ABRECHNUNG VOM 18.10.2026',
      'AMAZON EU SARL 302-1234567-1234567', 'Abbuchung SEPA-Zahlungsverkehr GmbH', 'Abbuchung SEPA-Zahlung PO/4711',
      'Abbuchung Dauerauftrag KW/45', 'Gutschrift RE/2026', 'Abbuchung', 'Überweisung Muster KG',
      'Gutschrift Muster KG', 'Example Client Ltd', '', null]) {
      assert.equal(bankLineKind(line), null, String(line))
    }
  })
})

describe('isHolderName — the narrow name test', () => {
  test('names, the all-caps and the short ones too, and names that start like an invoice word or a card stamp', () => {
    for (const name of ['DISTROKID', 'SOUNDCLOUD', 'RE/MAX Immobilien GmbH', 'A1', 'Example Client Ltd', 'Wien 3/6/7/11/15 Schwechat Gerasd',
      'Muster KG', 'Rechnungshof Muster', 'Invoicely GmbH', 'SVS', 'Inv-Holding GmbH', 'Rgb Studio', 'Rechnungswesen Muster GmbH', 'Regina Muster',
      'Invest AG', 'POS Media GmbH', 'E-COMM Solutions GmbH', 'KW/45 Honorar', 'PO/4711']) {
      assert.ok(isHolderName(name), name)
    }
  })
  test('no names: empty, digits, an invoice word, an IBAN or a „BIC IBAN“ line, SPESEN, a stamp, a card stamp, a web address, easybank’s first line', () => {
    for (const line of ['', '   ', '202612960', '12345 Ref', 'RN-202612960', 'RN: 202612960', 'RN 202612960', 'RE-2026-001', 'Re-Nr. 202604960',
      'RG 4711', 'Rechnung', 'Rechnung 202612960', 'Rechnungsnummer 4711', 'Invoice 4711', 'Invoice No. 4711', 'Rechnung Nr. 4711', 'Rechnung Nr 4711',
      'Rechnung Nummer 4711', 'Rg.Nr. 4711', 'Rg.-Nr. 4711', 'Rg Nr 4711', 'INV-2026-001', `${AT} Muster KG`,
      `NWBKGB2LXXX ${GB} Example Client Ltd`, 'SPESEN: 1,50', 'Auslandsspesen 1,50', 'FE/900002096', 'FE/', 'POS 23,90 0001 K002',
      'POS', 'E-COMM 9,57 USD', 'E-COMM      X7Y2Z9 K002 22.11. 10:30', 'E-COMM                 D002 05.08. 07:45', 'www.example.com',
      'shop.example.co.uk', FIRST, 'Gutschrift', 'Abbuchung Dauerauftrag', 'Abbuchung', 'OG/900000006', 'BG/900000009', 'VD/900000007',
      `${'Abbuchung SEPA-Zahlung (EU-Raum)'.padEnd(45)}VB/900000008`, 'Gutschrift SEPA-Zahlung', null]) {
      assert.equal(isHolderName(line), false, String(line))
    }
  })
})

describe('holderName — who paid: the holder printed after the account’s IBAN', () => {
  test('on the account line, letters in the IBAN too; a reference line after it', () => {
    assert.equal(holderName(`${FIRST}|NWBKGB2LXXX ${GB} Example Client Ltd|RN-202612960`, OWN), 'Example Client Ltd')
    assert.equal(holderName(`${FIRST}|BNPAFRPPXXX ${FR} Example Ltd|RN-202612960`, OWN), 'Example Ltd')
    assert.equal(holderName(`${FIRST}|COBADEFFXXX ${DE} Muster KG|Projekt 12/2026`, OWN), 'Muster KG')
  })
  test('on the next line when only reference lines follow it — the name alone, BIC-shaped too', () => {
    assert.equal(holderName(`${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd`, OWN), 'Example Client Ltd')
    assert.equal(holderName(`${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd|RN-202612960`, OWN), 'Example Client Ltd')
    assert.equal(holderName(`${FIRST}|COBADEFFXXX ${DE}|DISTROKID`, OWN), 'DISTROKID')
    // a purpose line follows the next line: no name can be read
    assert.equal(holderName(`${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd|Projekt 12/2026`, OWN), '')
    // a web address is no name
    assert.equal(holderName(`${FIRST}|COBADEFFXXX ${DE}|www.example.com`, OWN), '')
  })
  test('a reference before the account line does not count', () => {
    assert.equal(holderName(`${FIRST}|KUNDENNR KD12345678901234 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`, OWN), 'Example Supplies GmbH')
    assert.equal(holderName(`${FIRST}|REFERENZ RF18539007547034 Danke|COBADEFFXXX ${DE}|Muster Studio GmbH`, OWN), 'Muster Studio GmbH')
  })
  test('without an account line: only a line that starts with an IBAN (the Finanzamt’s layout); an IBAN inside a line never names anyone', () => {
    assert.equal(holderName(`${FIRST}|${AT} Muster KG|Rückzahlung Guthaben`, OWN), 'Muster KG')
    assert.equal(holderName(`Abbuchung Echtzeitüberweisung FE/900001019|${GB} Wien 3/6/7/11/15 Schwechat Gerasd|2601/03+10000E`, OWN),
      'Wien 3/6/7/11/15 Schwechat Gerasd')
    assert.equal(holderName(`${FIRST}|Zahlung an ${DE} Projekt|Muster KG`, OWN), '')
    assert.equal(holderName(`${FIRST}|Bitte auf ${DE} überweisen|RN-202612960`, OWN), '')
    assert.equal(holderName('Bezahlung Karte MC/900001027|E-COMM 9,57 USD|ADOBE SYSTEMS SOFTWARE\\SAGGAR', OWN), '')
  })
  test('two account lines: the one whose check digits hold names the payer — a reference word may spell its code’s country', () => {
    assert.equal(holderName(`${FIRST}|MANDATREF AT123456789012345678 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`, OWN), 'Example Supplies GmbH')
    assert.equal(holderName(`${FIRST}|SCHADENNR DE12345678901234567890 Oktober|NWBKGB2LXXX ${GB} Example Client Ltd`, OWN), 'Example Client Ltd')
    // an all-digit fixture account still reads when it is the only one
    assert.equal(holderName(`${FIRST}|BKAUATWWXXX AT000000000000000013 Hausverwaltung Muster`, OWN), 'Hausverwaltung Muster')
  })
  test('two account lines, the first without a name: the second’s holder; the CSV’s own account is skipped', () => {
    assert.equal(holderName(`${FIRST}|BKAUATWWXXX ${AT}|COBADEFFXXX ${DE} Muster KG|RN-202612960`, OWN), 'Muster KG')
    assert.equal(holderName(`${FIRST}|BKAUATWWXXX ${OWN} Ich selbst|COBADEFFXXX ${DE} Muster KG`, OWN), 'Muster KG')
    assert.deepEqual(holderPlace(`${FIRST}|BKAUATWWXXX ${AT}|COBADEFFXXX ${DE} Muster KG|RN-202612960`, OWN),
      { account: 2, iban: DE, line: 2, name: 'Muster KG' })
  })
  test('holderPlace says where: the account line, and -1 for a name that cannot be read', () => {
    assert.deepEqual(holderPlace(`${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd|RN-202612960`, OWN), { account: 1, iban: DE, line: 2, name: 'Example Client Ltd' })
    assert.deepEqual(holderPlace(`${FIRST}|COBADEFFXXX ${DE}|Agentur X GmbH|Honorar Jingle`, OWN), { account: 1, iban: DE, line: -1, name: '' })
    assert.deepEqual(holderPlace(`${FIRST}|Honorar Jingle`, OWN), { account: -1, iban: '', line: -1, name: '' })
  })
})

describe('holderNameOf — read from the bank text, never from the counterparty', () => {
  test('column 1, with column 0 as the own account', () => {
    assert.equal(holderNameOf(row(`${FIRST}|NWBKGB2LXXX ${GB} Example Client Ltd|RN-202612960`)), 'Example Client Ltd')
    assert.equal(holderNameOf({ ...row(`${FIRST}|BKAUATWWXXX ${OWN} Ich selbst`), counterparty: 'Ich selbst' }), '')
  })
  test('easybank’s export with a header line: the reference, its IBAN column the own account', () => {
    const text = `${FIRST}|BKAUATWWXXX ${AT} Ich selbst|COBADEFFXXX ${DE} Muster KG`
    assert.equal(holderNameOf({ reference: text, raw: { IBAN: AT, Buchungstext: text } }), 'Muster KG')
  })
  test('an old or hand-built draft row without the columns: the reference, with an account line or in the Finanzamt’s layout', () => {
    assert.equal(holderNameOf({ reference: `${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd` }), 'Example Client Ltd')
    assert.equal(holderNameOf({ reference: `${FIRST}|${GB} Wien 3/6/7/11/15 Schwechat Gerasd|Rückzahlung Guthaben` }), 'Wien 3/6/7/11/15 Schwechat Gerasd')
    assert.equal(holderTextOf({ reference: `${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd` }), `${FIRST}|COBADEFFXXX ${DE}|Example Client Ltd`)
  })
  test('another bank’s Verwendungszweck never names the payer', () => {
    assert.equal(holderNameOf({ reference: `Honorar Oktober, bitte auf ${DE} Muster`, raw: { Verwendungszweck: 'Honorar Oktober' } }), '')
    assert.equal(holderTextOf({ reference: 'Honorar Oktober' }), null)
  })
  test('never throws', () => {
    for (const g of [null, undefined, {}, { reference: '|||' }, { raw: null, reference: OWN }, { raw: { col1: 42 } },
      { raw: { col0: 7, col1: `${FIRST}|COBADEFFXXX ${DE} Muster KG` } }, { reference: 'AT'.repeat(5000) + '|' + '|'.repeat(500) }]) {
      assert.doesNotThrow(() => holderNameOf(g as never))
    }
    assert.equal(holderNameOf(null), '')
    assert.equal(holderNameOf({ raw: { col0: 7, col1: `${FIRST}|COBADEFFXXX ${DE} Muster KG` } } as never), 'Muster KG')
  })
})

describe('the stricter isIban: findCounterpartyAccount’s readers (spec § 3.4)', () => {
  // A creditor reference before the account line used to be taken for the account
  test('an RF reference before the owner’s own account: his own transfer now', () => {
    const tx = row(`Abbuchung Echtzeitüberweisung FE/900001024|REFERENZ RF18539007547034 Miete|NTSBDEB1XXX ${DE} Konrad Testmann`)
    assert.deepEqual(ownTransfer(tx), { iban: DE, holder: 'Konrad Testmann', invoiceRef: null })
  })
  test('an RF reference before a card issuer’s account: the issuer’s credit', () => {
    const tx = row(`Gutschrift Echtzeitüberweisung               FE/900002030|REFERENZ RF18539007547034 Guthaben|BAWAATWWXXX ${AT} PayLife`)
    assert.equal(cardIssuerOf(tx)?.by, 'holder')
    assert.equal(issuerCreditReason(tx), 'Guthaben aus der Kreditkartenabrechnung PayLife')
  })
})
