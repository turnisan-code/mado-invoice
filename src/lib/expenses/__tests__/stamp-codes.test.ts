import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { bankLineKind, holderName, isHolderName, newBankLine } from '../own-transfer'
import { parseEasybankCsv } from '../csv-parser'
import { incomeTitle } from '../invoice-parsing'
import { authorityCredit, authorityMentionNote, authorityMentionNoteOf, refundQuestion, refundReason, unclearPayerQuestionNote } from '../refunds'
import { historyNameFits } from '../duplicates'
import type { EasybankTransaction } from '@/lib/expenses/types'

// PR „SEPA-Zahlung“ (review, rechecks and the docs check): easybank's eight newer stamp codes (VA,
// VB, AT, BX, IG, MB, RI, WF) count only where easybank prints them in the owner's exports: ending
// a line, from column 46. A line that holds only such a code, or a client's text with one
// elsewhere, stays text in every reader — the walk, the name test, the parser's fallback, the
// history — so it never turns a credit the app asks about into a decided Finanzamt or SVS refund,
// and never proves a same-day twin. Synthetic rows
// only: documentation IBANs, made-up names, stamp digits outside any real run.
const OWN = 'AT000000000000000001'                 // the CSV's own account (column 0)
const AT = 'AT380000000000000028'
const AT2 = 'AT611904300234573201'
const DE = 'DE89370400440532013000'
const firstLine = (words: string, stamp: string) => words.padEnd(57 - stamp.length) + stamp
const CREDIT = firstLine('Gutschrift Überweisung', 'FE/900000004')

const credit = (col1: string): EasybankTransaction => {
  for (const line of col1.split('|')) assert.ok(line.length <= 57, `${line.length}: ${line}`)
  const { transactions, errors } = parseEasybankCsv(`${OWN};${col1};03.11.2026;03.11.2026;300,00;EUR`)
  assert.deepEqual(errors, [])
  return transactions[0]
}

describe('a client’s text that starts like one of easybank’s eight newer codes stays text in the name test and the fallback too', () => {
  test('a payer printed as „IG/Metall Muster“ stays the payer, the name and the title’s name', () => {
    const col1 = `${CREDIT}|BKAUATWWXXX ${AT} IG/Metall Muster|Honorar Oktober`
    assert.equal(holderName(col1, OWN), 'IG/Metall Muster')
    const tx = credit(col1)
    assert.equal(tx.counterparty, 'IG/Metall Muster')
    assert.equal(incomeTitle(tx, '202501906'), 'RN_202501906 - IG/Metall Muster')
  })
  test('no account printed, a web address last: the fallback keeps „AT/2026 Projekt“, so the Finanzamt in the text is asked, not decided', () => {
    const tx = credit('Gutschrift Auslandszahlung|Rueckzahlung Finanzamt Wien|AT/2026 Projekt|www.example.com')
    assert.equal(refundReason(tx, []), null)
    assert.ok(authorityMentionNoteOf(tx) ?? refundQuestion(tx, []))
  })
  test('two account lines: a first holder „AT/Muster Verein“ is the payer, the second line’s Finanzamt decides nothing', () => {
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT} AT/Muster Verein|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`)
    assert.equal(refundReason(tx, []), null)
    assert.ok(authorityMentionNoteOf(tx))
  })
  test('the same with digits only: „MB/12“ as the first holder, „AT/2026“ before the web address', () => {
    assert.equal(refundReason(credit(`${CREDIT}|BKAUATWWXXX ${AT} MB/12|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`), []), null)
    assert.equal(refundReason(credit('Gutschrift Auslandszahlung|Rueckzahlung Finanzamt Wien|AT/2026|www.example.com'), []), null)
  })
  test('easybank’s own stamp alone on a line is no name for the five long-known codes; a newer code alone is a client’s text, as on main', () => {
    for (const c of ['OG', 'BG', 'MC', 'VD', 'FE']) assert.equal(isHolderName(`${c}/900000001`), false, c)
    for (const c of ['VA', 'VB', 'AT', 'BX', 'IG', 'MB', 'RI', 'WF']) assert.ok(isHolderName(`${c}/900000001`), c)
  })
})

describe('a client’s line that reads like easybank’s words and a newer code cut short stays text (second recheck)', () => {
  test('a first holder „Rückbuchung MB/12“ is the payer: the second line’s Finanzamt decides nothing', () => {
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT} Rückbuchung MB/12|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`)
    assert.equal(refundReason(tx, []), null)
    assert.ok(authorityMentionNoteOf(tx))
  })
  test('a first holder „Gutschrift AT/2026“ with the SVS as the second holder: asked, not decided', () => {
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT} Gutschrift AT/2026|BAWAATWWXXX ${AT2} Sozialversicherungsansta`)
    assert.equal(refundReason(tx, []), null)
    assert.ok(authorityMentionNoteOf(tx))
  })
  test('the Finanzamt named before a holder-less account, „Gutschrift AT/2026“ after it: still asked', () => {
    const tx = credit(`${CREDIT}|Rueckzahlung Finanzamt Wien|BKAUATWWXXX ${AT}|Gutschrift AT/2026`)
    assert.equal(refundReason(tx, []), null)
    assert.ok(authorityMentionNoteOf(tx) ?? refundQuestion(tx, []))
  })
})

describe('a newer code’s whole stamp makes no line the payer, and proves a row only where easybank prints its stamp (check of PR „SEPA-Zahlung“’s docs)', () => {
  test('a purpose naming the SVS before a client’s „VA/123456789“ is not the payer: asked, as on main', () => {
    const col1 = `${CREDIT}|BKAUATWWXXX ${AT}|Honorar abzgl. SVS-Beitrag|VA/123456789`
    assert.equal(holderName(col1, OWN), '')
    const tx = credit(col1)
    assert.equal(refundReason(tx, []), null)
    assert.ok(authorityMentionNoteOf(tx) ?? refundQuestion(tx, []))
  })
  test('the same for the Finanzamt before „VB/123456789“, and before a newer stamp of easybank’s shape on the last line', () => {
    for (const col1 of [
      `${CREDIT}|BKAUATWWXXX ${AT}|Rueckzahlung Finanzamt Wien|VB/123456789`,
      `${CREDIT}|BKAUATWWXXX ${AT}|Honorar abzgl. SVS-Beitrag|VA/900000005`,
    ]) {
      const tx = credit(col1)
      assert.equal(refundReason(tx, []), null, col1)
      assert.ok(authorityMentionNoteOf(tx) ?? refundQuestion(tx, []), col1)
    }
  })
  test('a purpose line before a newer code’s stamp proves no same-day twin: held as possible', () => {
    const twin = credit(`${firstLine('Gutschrift Überweisung', 'FE/900000006')}|BKAUATWWXXX ${AT}|Honorar Oktober|VA/123456789`)
    assert.equal(historyNameFits('Honorar Oktober', twin), false)
  })
  test('a client’s „Zahlung Ref AT/123456789“ proves nothing where easybank’s stamp is missing, cut or eight digits long: held, as on main', () => {
    for (const rest of [`COBADEFFXXX ${DE}`, `VB/90000|COBADEFFXXX ${DE}`, `VB/90000001|COBADEFFXXX ${DE}`]) {
      assert.equal(historyNameFits('Zahlung Ref AT/123456789', credit(`Zahlung Ref AT/123456789|${rest}`)), false, rest)
    }
  })
  test('easybank’s own newer stamp at its column still proves the row', () => {
    const fits = (first: string) => historyNameFits(first, credit(`${first}|COBADEFFXXX ${DE}|www.example.com`))
    assert.equal(fits(firstLine('Gutschrift Überweisung', 'VA/900000011')), true)
    assert.equal(fits(firstLine('Gutschrift SEPA-Zahlung (EU-Raum)', 'VB/900000012')), true)
  })
})

describe('a newer code counts as easybank’s stamp only ending a line from column 46: every route the fix check found asks or holds, as on main (recheck of the docs check)', () => {
  const asked = (col1: string) => {
    const tx = credit(col1)
    assert.equal(refundReason(tx, []), null, col1)
    assert.ok(authorityMentionNoteOf(tx) ?? refundQuestion(tx, []), col1)
  }
  test('no account printed: a purpose naming the Finanzamt or the SVS before a newer code alone on the last line is asked', () => {
    asked('Gutschrift Auslandszahlung|Rueckzahlung Finanzamt Wien|VA/123456789')
    asked('Gutschrift Auslandszahlung|Honorar abzgl. SVS-Beitrag|VB/900000001')
    asked('Gutschrift Auslandszahlung|Rueckzahlung Finanzamt Wien|VB/900000001|RN-202604901')
    asked('SVS|VA/123456789|www.example.com')
  })
  test('a padded newer code, or one followed by a reference line, makes no payer after a holder-less account line', () => {
    for (const col1 of [`${CREDIT}|BKAUATWWXXX ${AT}|Honorar abzgl. SVS-Beitrag|  VA/123456789  `, `${CREDIT}|BKAUATWWXXX ${AT}|Honorar abzgl. SVS-Beitrag|VA/123456789|4711`]) {
      assert.equal(holderName(col1, OWN), '', col1)
      asked(col1)
    }
  })
  test('two account lines: a newer code as the first holder, or on the line after it, passes no payer to the second account', () => {
    for (const second of ['Finanzamt Oesterreich', 'Sozialversicherungsansta']) {
      asked(`${CREDIT}|BKAUATWWXXX ${AT} VA/123456789|BAWAATWWXXX ${AT2} ${second}`)
      asked(`Gutschrift Überweisung|BKAUATWWXXX ${AT}|VA/900000001|BAWAATWWXXX ${AT2} ${second}`)
    }
  })
  test('the Finanzamt named before a holder-less account line, a newer code after it: asked', () => {
    asked(`${CREDIT}|Rueckzahlung Finanzamt Wien|BKAUATWWXXX ${AT}|VA/123456789`)
  })
  test('history: a client’s newer code is no proof alone on line 1, before column 46, after a „ß“, or outside easybank’s column 1', () => {
    assert.equal(historyNameFits('VA/123456789', credit(`VA/123456789|COBADEFFXXX ${DE}`)), false)
    const at44 = 'Zahlung Ref Rechnung Oktober Muster Projekt'.padEnd(44) + 'AT/123456789'
    assert.equal(historyNameFits(at44, credit(`${at44}|COBADEFFXXX ${DE}`)), false)
    const sharp = 'Gruß Zahlung Ref Rechnung Oktober Muster'.padEnd(44) + 'AT/123456789'
    assert.equal(historyNameFits(sharp, credit(`${sharp}|COBADEFFXXX ${DE}`)), false)
    const ref = 'Zahlung fuer Rechnung Oktober 2026 Projekt Beispiel Ref AT/123456789'
    assert.equal(historyNameFits(ref, { counterparty: 'Muster Client GmbH', reference: ref, date: '2026-11-03', raw: { Buchungstext: ref } }), false)
  })
  test('history: a client’s newer code at column 46 beside easybank’s stamp cut or short is no proof', () => {
    const first = firstLine('Honorar Muster Oktober 2026 Projekt Wien', 'VA/123456789')
    for (const easybank of ['FE/90000002', 'FE/90000', 'FE/90000  ']) {
      const twin = credit(`${first}|${'RN-202604901'.padEnd(45)}${easybank}|COBADEFFXXX ${DE}`)
      assert.equal(historyNameFits(first, twin), false, easybank)
    }
  })
})

describe('a payer read past easybank’s line that only this PR reads as one decides nothing, and a newer code proves a row only on easybank’s 57-character line (recheck 4 of PR „SEPA-Zahlung“)', () => {
  const FINANZAMT_UNCLEAR = authorityMentionNote({ authority: 'Finanzamt', holder: null })
  const SVS_UNCLEAR = authorityMentionNote({ authority: 'Sozialversicherung', holder: null })
  test('newBankLine: only a line this PR newly reads as easybank’s — its „SEPA-Zahlung“ words, or a newer code from column 46', () => {
    assert.equal(newBankLine('Gutschrift SEPA-Zahlung (EU-Raum)'), true)
    assert.equal(newBankLine(firstLine('Abbuchung SEPA-Zahlung (Nicht-EU-Raum)', 'FE/900000001')), true)
    assert.equal(newBankLine(firstLine('Gutschrift Überweisung', 'VA/123456789')), true)
    assert.equal(newBankLine('Gutschrift Überweisung'.padEnd(45) + 'VA/'), true)
    assert.equal(newBankLine('Gutschrift Überweisung'), false)
    assert.equal(newBankLine(CREDIT), false)
    assert.equal(newBankLine('Gutschrift VA/123456789'), false)
    assert.equal(newBankLine('Example Client GmbH'), false)
  })
  test('two account lines, such a line where the first holder would stand: the second holder’s Finanzamt or SVS decides nothing, and the note names no payer (before this PR it quoted that line as the payer)', () => {
    for (const [col1, note] of [
      [`${CREDIT}|BKAUATWWXXX ${AT}|Gutschrift SEPA-Zahlung (EU-Raum)|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`, FINANZAMT_UNCLEAR],
      [`${CREDIT}|BKAUATWWXXX ${AT}|${firstLine('Gutschrift Überweisung', 'VA/123456789')}|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`, FINANZAMT_UNCLEAR],
      [`${CREDIT}|BKAUATWWXXX ${AT} Gutschrift SEPA-Zahlung|BAWAATWWXXX ${AT2} Sozialversicherungsansta`, SVS_UNCLEAR],
    ]) {
      const tx = credit(col1)
      assert.equal(authorityCredit(tx), null, col1)
      assert.equal(refundReason(tx, []), null, col1)
      assert.equal(authorityMentionNoteOf(tx), note, col1)
    }
    const fa = credit(`${CREDIT}|BKAUATWWXXX ${AT} Gutschrift SEPA-Zahlung|BAWAATWWXXX ${AT2}|Wien 3/6/7/11/15 Schwechat Gerasd`)
    assert.equal(authorityCredit(fa), null)
    assert.equal(refundReason(fa, []), null)
  })
  test('easybank’s long-known words there, the CSV’s own account there, or such a line after the payer’s account: the second holder decides, as before this PR', () => {
    for (const col1 of [
      `${CREDIT}|BKAUATWWXXX ${AT}|Gutschrift Überweisung|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`,
      `${CREDIT}|BKAUATWWXXX ${AT} Gutschrift Überweisung|BAWAATWWXXX ${AT2}|Wien 3/6/7/11/15 Schwechat Gerasd`,
      `${CREDIT}|BKAUATWWXXX ${OWN}|Gutschrift SEPA-Zahlung (EU-Raum)|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`,
      `${CREDIT}|BAWAATWWXXX ${AT2} Finanzamt Oesterreich|BKAUATWWXXX ${AT}|Gutschrift SEPA-Zahlung (EU-Raum)`,
      // the old name test refused this line anyway (a web address), so the walk passed it before this PR too
      `${CREDIT}|BKAUATWWXXX ${AT}|Gutschrift SEPA-Zahlung (www.muster.at)|BAWAATWWXXX ${AT2} Finanzamt Oesterreich`,
    ]) {
      const tx = credit(col1)
      assert.equal(authorityCredit(tx), 'Finanzamt', col1)
      assert.equal(refundReason(tx, []), 'Finanzamt', col1)
    }
  })
  test('a holder-less account line, easybank’s words after it, the Finanzamt named before it or only in another account line: asked, who paid not certain', () => {
    for (const col1 of [
      `${CREDIT}|Rueckzahlung Finanzamt Wien|BKAUATWWXXX ${AT}|Gutschrift SEPA-Zahlung (EU-Raum)`,
      `${CREDIT}|Rueckzahlung Finanzamt Wien|BKAUATWWXXX ${AT}|${firstLine('Gutschrift Überweisung', 'VA/123456789')}`,
      `${CREDIT}|BKAUATWWXXX ${AT}|Gutschrift SEPA-Zahlung (EU-Raum)|${AT2} Finanzamt Oesterreich`,
      // easybank's long-known words: main asked nothing here, now asked too
      `${CREDIT}|Rueckzahlung Finanzamt Wien|BKAUATWWXXX ${AT}|Gutschrift Überweisung`,
    ]) {
      const tx = credit(col1)
      assert.equal(refundReason(tx, []), null, col1)
      assert.equal(authorityMentionNoteOf(tx), null, col1)
      assert.equal(refundQuestion(tx, []), FINANZAMT_UNCLEAR, col1)
    }
  })
  test('the lines after a holder-less account line keep main’s question; the Finanzamt or SVS named elsewhere only asks where they leave it silent', () => {
    const rule = { name: 'Miete Aufnahmeraum', match_strings: ['Muster Hausverwaltung|Miete', 'Aufnahmeraum'], active: true }
    const svsFirst = credit(`${CREDIT}|Honorar abzgl. SVS-Beitrag|BKAUATWWXXX ${AT}|Rueckzahlung Finanzamt Wien|Mai 2026`)
    assert.equal(refundQuestion(svsFirst, []), FINANZAMT_UNCLEAR)
    const ruleAfter = credit(`${CREDIT}|Rueckzahlung Finanzamt 2025|BKAUATWWXXX ${AT}|Miete Aufnahmeraum|Zahlung Mai`)
    assert.equal(refundQuestion(ruleAfter, [rule]), unclearPayerQuestionNote('Miete Aufnahmeraum', 'Miete', 'Miete Aufnahmeraum'))
    assert.equal(refundQuestion(ruleAfter, []), FINANZAMT_UNCLEAR)
  })
  test('the Finanzamt as the only account’s holder still decides, and one of your invoice numbers still silences the question', () => {
    const tx = credit(`${CREDIT}|BAWAATWWXXX ${AT2} Finanzamt Oesterreich|Rueckzahlung`)
    assert.equal(authorityCredit(tx), 'Finanzamt')
    assert.equal(refundQuestion(credit(`${CREDIT}|Rueckzahlung Finanzamt Wien|BKAUATWWXXX ${AT}|RN-202604901`), []), null)
  })
  test('bankLineKind: a newer code before column 46 — at column 45, or without digits at column 12 — is no stamp of easybank’s, and such a client’s line stays a name; from column 46 a cut one is', () => {
    assert.equal(bankLineKind('Abbuchung SEPA-Zahlung (EU-Raum)'.padEnd(44) + 'VB/900000001'), null)
    assert.equal(isHolderName('Gutschrift Überweisung'.padEnd(44) + 'VA/900000001'), true)
    assert.equal(bankLineKind('Gutschrift VA/'), null)
    assert.equal(bankLineKind(firstLine('Abbuchung SEPA-Zahlung (EU-Raum)', 'VB/900000001')), 'transfer')
    assert.equal(bankLineKind('Gutschrift Überweisung'.padEnd(45) + 'VA/'), 'credit')
  })
  test('history: a client’s newer code at column 46 proves no twin beside easybank’s stamp glued to the text, without digits, under a code the list does not know, or in lower case', () => {
    const first = firstLine('Honorar Muster Oktober 2026 Projekt Wien', 'VA/123456789')
    for (const easybank of [
      'Honorar Muster Oktober 2026 Projekt Wien OktoFE/90000002',
      'RN-202604901 Honorar Muster Oktober 2026 Wie' + 'FE/90000002',
      'Gutschrift Überweisung'.padEnd(45) + 'FE/',
      'ZZ/90000002',
      'Gutschrift Überweisung'.padEnd(45) + 'fe/90000',
      'zz/90000002',
    ]) {
      const twin = credit(`${first}|${easybank}|COBADEFFXXX ${DE}`)
      assert.equal(historyNameFits(first, twin), false, easybank)
    }
  })
  test('history: beside a newer code’s stamp any line ending in two letters, „/“ and up to eight digits withholds the proof — ordinary text too („Honorar Okt/2026“), as before this PR', () => {
    const first = firstLine('Gutschrift Überweisung', 'VA/900000600')
    for (const purpose of ['Honorar Okt/2026', 'www.muster.at/', 'RG/1234']) {
      assert.equal(historyNameFits(first, credit(`${first}|${purpose}`)), false, purpose)
    }
    assert.equal(historyNameFits(first, credit(`${first}|Honorar 10/2026`)), true)
  })
  test('history: a newer code proves nothing on a line longer than easybank’s 57 characters, in a CSV without a header too', () => {
    const ref = 'Zahlung fuer Rechnung Oktober 2026 Projekt Beispiel Ref AT/123456789'
    assert.equal(ref.length, 68)
    const { transactions, errors } = parseEasybankCsv(`${OWN};${ref};03.11.2026;03.11.2026;300,00;EUR`)
    assert.deepEqual(errors, [])
    assert.equal(historyNameFits(ref, transactions[0]), false)
    const at47 = 'Zahlung fuer Rechnung Oktober Muster Projekt'.padEnd(46) + 'AT/123456789'
    assert.equal(at47.length, 58)
    const row = parseEasybankCsv(`${OWN};${at47}|COBADEFFXXX ${DE};03.11.2026;03.11.2026;300,00;EUR`)
    assert.deepEqual(row.errors, [])
    assert.equal(historyNameFits(at47, row.transactions[0]), false)
  })
  test('history: the header path’s text is no proof for a newer code, at column 46 of 57 characters too', () => {
    const ref = firstLine('Honorar Muster Oktober 2026 Projekt Wien', 'VA/123456789')
    assert.equal(historyNameFits(ref, { counterparty: 'Muster Client GmbH', reference: ref, date: '2026-11-03', raw: { Buchungstext: ref } }), false)
  })
  test('history: the column is measured on the trimmed line — leading spaces move no client’s code to column 46, trailing spaces keep easybank’s stamp there', () => {
    const lead = '   ' + 'Zahlung Ref Rechnung Oktober Muster'.padEnd(42) + 'AT/123456789'
    assert.equal(historyNameFits(lead.trim(), credit(`${lead}|COBADEFFXXX ${DE}`)), false)
    const padded = 'Gutschrift Überweisung'.padEnd(45) + 'VA/900000011' + '  '
    const { transactions, errors } = parseEasybankCsv(`${OWN};${padded}|COBADEFFXXX ${DE}|www.example.com;03.11.2026;03.11.2026;300,00;EUR`)
    assert.deepEqual(errors, [])
    assert.equal(historyNameFits(padded.trim(), transactions[0]), true)
  })
})
