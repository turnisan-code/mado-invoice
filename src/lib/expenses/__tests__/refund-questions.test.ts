import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  authorityCredit, authorityMention, authorityMentionNoteOf, ownCreditNote, privateDepositKind, refundNote, refundQuestion, refundQuestionOf,
  refundReason, withoutRefundQuestion, withoutRefundQuestionGuess, FINANZAMT_CREDIT_NOTE, OWN_BUSINESS_CREDIT_NOTE, type RuleKeywords,
} from '../refunds'
import { OWN_BUSINESS_IBANS, OWNER_NAME } from '../own-transfer'
import { parseEasybankCsv } from '../csv-parser'
import type { EasybankTransaction } from '@/lib/expenses/types'

// PR „Payer names“ (spec § 2.3, D2 „always ask“): a Buchungsregel decides no credit. Where
// who paid and the text point different ways — or who paid cannot be read —, the row asks.
// Every row of the spec's table, through the real parser. Synthetic rows in easybank's
// layout („|“ a line break at 57 characters); documentation IBANs, made-up names.
const OWN = 'AT000000000000000001'                 // the CSV's own account (column 0)
const DE = 'DE89370400440532013000'
const GB = 'GB29NWBK60161331926819'
const AT = 'AT380000000000000028'
const firstLine = (words: string, stamp: string) => words.padEnd(57 - stamp.length) + stamp
const CREDIT = firstLine('Gutschrift Überweisung', 'FE/900002096')

const credit = (col1: string): EasybankTransaction => {
  for (const line of col1.split('|')) assert.ok(line.length <= 57, `${line.length}: ${line}`)
  const { transactions, errors } = parseEasybankCsv(`${OWN};${col1};03.11.2026;03.11.2026;1.200,00;EUR`)
  assert.deepEqual(errors, [])
  assert.equal(transactions[0].type, 'income')
  return transactions[0]
}
const rule = (name: string, ...match_strings: string[]): RuleKeywords => ({ name, match_strings, active: true })

const REFUND = 'Erstattung (dann nicht hier, sondern in bookamat als Aufwandsminderung buchen)'
const askA = (payer: string, ruleName: string, text?: string) =>
  `⚠ Gezahlt hat „${payer}“ (Buchungsregel „${ruleName}“) — ${REFUND} oder Einnahme? Bitte prüfen.${text ? ` Text: „${text}“` : ''}`
const askB = (keyword: string, ruleName: string, payer: string) =>
  `⚠ Der Text enthält „${keyword}“ (Buchungsregel „${ruleName}“), gezahlt hat aber „${payer}“ — ${REFUND} oder Kundenzahlung (dann Einnahme)? Bitte prüfen.`
const askC = (line: string, keyword: string, ruleName: string) =>
  `⚠ Wer gezahlt hat, ist nicht eindeutig (nach dem Konto steht „${line}“); der Text enthält „${keyword}“ (Buchungsregel „${ruleName}“) — ${REFUND} oder Einnahme? Bitte prüfen.`

describe('the spec’s table (§ 2.3): a Buchungsregel decides nothing; the row asks', () => {
  test('b) a client whose purpose holds a rule’s keyword („Magenta“), and a vendor’s own number that names no invoice of the owner', () => {
    const magenta = credit(`${CREDIT}|COBADEFFXXX ${DE} Agentur X GmbH|Honorar Jingle Magenta Kampagne`)
    assert.equal(refundReason(magenta, [rule('Magenta', 'Magenta')]), null)
    assert.equal(refundQuestion(magenta, [rule('Magenta', 'Magenta')]), askB('Magenta', 'Magenta', 'Agentur X GmbH'))
    const telekom = credit(`${CREDIT}|COBADEFFXXX ${DE} Example Telekom GmbH|Gutschrift Testnetz Rechnung 912345678901`)
    assert.equal(refundReason(telekom, [rule('Testnetz', 'Testnetz')]), null)
    assert.equal(refundQuestion(telekom, [rule('Testnetz', 'Testnetz')]), askB('Testnetz', 'Testnetz', 'Example Telekom GmbH'))
  })
  test('a) a rule names the payer: a landlord’s Betriebskosten, royalties, a self-billed invoice, nothing after the payer', () => {
    const landlord = credit(`${CREDIT}|COBADEFFXXX ${DE} Hausverwaltung Muster|Guthaben BK-Abrechnung 2025`)
    assert.equal(refundReason(landlord, [rule('Miete Studio', 'Hausverwaltung Muster')]), null)
    assert.equal(refundQuestion(landlord, [rule('Miete Studio', 'Hausverwaltung Muster')]),
      askA('Hausverwaltung Muster', 'Miete Studio', 'Guthaben BK-Abrechnung 2025'))
    for (const purpose of ['Royalties October 2026', 'DISTROKID ROYALTIES 10/2026']) {
      const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} DISTROKID|${purpose}`)
      assert.equal(refundReason(tx, [rule('DistroKid', 'DistroKid')]), null)
      assert.equal(refundQuestion(tx, [rule('DistroKid', 'DistroKid')]), askA('DISTROKID', 'DistroKid', purpose))
    }
    const selfBilled = credit(`${CREDIT}|COBADEFFXXX ${DE} Muster Records GmbH|Gutschrift GS-2026-0042 Lizenzen Q3`)
    assert.equal(refundQuestion(selfBilled, [rule('Muster Records', 'Muster Records')]),
      askA('Muster Records GmbH', 'Muster Records', 'Gutschrift GS-2026-0042 Lizenzen Q3'))
    const bare = credit(`${CREDIT}|COBADEFFXXX ${DE} Muster KG`)
    assert.equal(refundReason(bare, [rule('Muster KG', 'Muster KG')]), null)
    assert.equal(refundQuestion(bare, [rule('Muster KG', 'Muster KG')]), askA('Muster KG', 'Muster KG'))
  })
  test('one of the owner’s invoices named — an RN number or a number in his form —: revenue, not asked', () => {
    for (const purpose of ['Re-Nr. 202604960', 'RN-202604960', '202604960', 'Rechnung 202604960 Danke']) {
      const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Muster KG|${purpose}`)
      assert.equal(refundReason(tx, [rule('Muster KG', 'Muster KG')]), null, purpose)
      assert.equal(refundQuestion(tx, [rule('Muster KG', 'Muster KG')]), null, purpose)
    }
  })
  test('c) an account line, then a name on its own line and a purpose: who paid is unclear — a rule’s keyword in the lines after the account', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE}|Agentur X GmbH|Honorar Jingle Magenta Kampagne`)
    // the parser keeps the purpose line as the name (spec § 6), but no purpose line decides
    assert.equal(tx.counterparty, 'Honorar Jingle Magenta Kampagne')
    assert.equal(refundReason(tx, [rule('Magenta', 'Magenta')]), null)
    assert.deepEqual(refundQuestionOf(tx, [rule('Magenta', 'Magenta')]), { case: 'c', note: askC('Agentur X GmbH', 'Magenta', 'Magenta') })
    // nothing a rule or the authorities name: nothing to ask
    assert.equal(refundQuestion(tx, [rule('Testmann', 'Testmann')]), null)
  })
  test('c) the Finanzamt or the SVS named after the account line, nobody readable as the payer: their own two-way text', () => {
    const fa = credit(`${CREDIT}|BUNDATWWXXX AT080000000000000083|FINANZAMT OESTERREICH|Rückzahlung ESt 2025`)
    assert.equal(authorityCredit(fa), null)
    assert.equal(refundReason(fa, []), null)
    assert.equal(refundQuestion(fa, []),
      '⚠ Der Text nennt das Finanzamt; wer gezahlt hat, ist nicht eindeutig — Kundenzahlung (dann Einnahme) oder Erstattung vom Finanzamt (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.')
    // a rule for the Finanzamt too: the authority's text, not the rule's
    assert.equal(refundQuestion(fa, [rule('Finanzamt', 'Finanzamt')]), refundQuestion(fa, []))
  })
  test('a client’s line that starts like one of easybank’s newer stamp codes („AT/2026 …“) is no reference: who paid stays unread, the authority is asked, not decided (review of PR „SEPA-Zahlung“)', () => {
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT}|Workshop Finanzamt Wien|AT/2026 Projekt`)
    assert.equal(authorityCredit(tx), null)
    assert.equal(refundReason(tx, []), null)
    assert.equal(refundQuestion(tx, []),
      '⚠ Der Text nennt das Finanzamt; wer gezahlt hat, ist nicht eindeutig — Kundenzahlung (dann Einnahme) oder Erstattung vom Finanzamt (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.')
  })
  test('the Finanzamt as the payer: its refund, decided before any Buchungsregel — never an Aufwandsminderung', () => {
    const fa = credit(`${CREDIT}|BUNDATWWXXX AT080000000000000083 FINANZAMT OESTERREICH`)
    assert.equal(refundReason(fa, [rule('Finanzamt', 'Finanzamt')]), 'Finanzamt')
    assert.equal(refundNote('Finanzamt'), FINANZAMT_CREDIT_NOTE)
    assert.equal(refundQuestion(fa, [rule('Finanzamt', 'Finanzamt')]), null)
  })
  test('the owner’s business account naming a rule’s keyword: the own-account question only', () => {
    const tx = credit(`${CREDIT}|GIBAATWGXXX ${OWN_BUSINESS_IBANS[0]} ${OWNER_NAME}|Umbuchung Magenta Rechnung Okt`)
    assert.equal(refundReason(tx, [rule('Magenta', 'Magenta')]), null)
    assert.equal(ownCreditNote(tx), OWN_BUSINESS_CREDIT_NOTE)
    assert.equal(refundQuestion(tx, [rule('Magenta', 'Magenta')]), null)
    // his private account naming one: a Privateinlage by the fixed rule, nothing asked
    const own = credit(`${CREDIT}|NTSBDEB1XXX ${DE} ${OWNER_NAME}|Magenta Rückzahlung`)
    assert.equal(refundQuestion(own, [rule('Magenta', 'Magenta')]), null)
  })
  test('a keyword before the account line, the payer last: neither a refund nor asked (July’s „MIETE“ credit)', () => {
    const tx = credit(`0000900123/MIETE 06/26/01.07.2026/MIETE 07/26/|VD/900001006|BKAUATWWXXX AT380000000000000028|Testakademie Wien Rechnungswesen`)
    const rules = [rule('Studio 1 Miete', 'Testmann Anton|Miete', 'Aufnahmeraum')]
    assert.equal(refundReason(tx, rules), null)
    assert.equal(refundQuestion(tx, rules), null)
  })
})

describe('a Buchungsregel that names an account (a keyword saved from an older reading of a debit)', () => {
  const tx = credit(`${CREDIT}|NWBKGB2LXXX ${GB} Example Supplies Ltd|Gutschrift Retoure`)
  test('„BIC IBAN Name“, „BIC IBAN“ or a bare IBAN that stands in the bank text: a) by the payer’s name', () => {
    for (const keyword of [`NWBKGB2LXXX ${GB} Example Supplies Ltd`, `NWBKGB2LXXX ${GB}`, GB, 'gb29 nwbk 6016 1331 9268 19']) {
      assert.equal(refundReason(tx, [rule('Example Supplies', keyword)]), null, keyword)
      assert.equal(refundQuestion(tx, [rule('Example Supplies', keyword)]), askA('Example Supplies Ltd', 'Example Supplies', 'Gutschrift Retoure'), keyword)
    }
    // another account: not named
    assert.equal(refundQuestion(tx, [rule('Other', `COBADEFFXXX ${DE}`)]), null)
  })
  test('the payer unreadable: „Konto <IBAN>“, the lines after the account as the text', () => {
    const unclear = credit(`${CREDIT}|NWBKGB2LXXX ${GB}|Example Supplies Ltd|Gutschrift Retoure`)
    assert.deepEqual(refundQuestionOf(unclear, [rule('Example Supplies', GB)]),
      { case: 'a', note: askA(`Konto ${GB}`, 'Example Supplies', 'Example Supplies Ltd / Gutschrift Retoure') })
  })
})

describe('one question per row, and none where something else speaks', () => {
  test('a rule naming the payer and another’s keyword in the text: a) only', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Hausverwaltung Muster|Guthaben Magenta Anteil`)
    const q = refundQuestionOf(tx, [rule('Magenta', 'Magenta'), rule('Miete Studio', 'Hausverwaltung Muster')])
    assert.deepEqual(q, { case: 'a', note: askA('Hausverwaltung Muster', 'Miete Studio', 'Guthaben Magenta Anteil') })
  })
  test('the authority question speaks first: a client’s text naming the Finanzamt, and a rule’s keyword too', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Muster GmbH|Workshop Finanzamt Magenta`)
    assert.ok(authorityMention(tx))
    assert.equal(refundQuestion(tx, [rule('Magenta', 'Magenta')]), null)
  })
  test('a refund decided by the card path is not asked (a card purchase given back)', () => {
    const tx = credit('Gutschrift Überweisung MC/900001016|E-COMM 12,40 620 K002 20.07. 00:00|HERTZ UK\\LONDON\\GB|SPESEN: 0,00')
    assert.equal(refundReason(tx, [rule('Hertz', 'HERTZ')]), 'Kartenzahlung bei HERTZ UK zurück')
    assert.equal(refundQuestion(tx, [rule('Hertz', 'HERTZ')]), null)
  })
  test('an inactive rule, a blank keyword, a word inside another, a keyword shorter than three characters: nothing', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Hausverwaltung Muster|Guthaben BK-Abrechnung 2025`)
    assert.equal(refundQuestion(tx, [{ name: 'Miete Studio', match_strings: ['Hausverwaltung Muster'], active: false }]), null)
    assert.equal(refundQuestion(tx, [rule('Leer', '', '  ', '|')]), null)
    assert.equal(refundQuestion(tx, [rule('Verwaltung', 'verwaltung')]), null)
    assert.equal(refundQuestion(tx, [rule('BK', 'BK')]), null)
  })
})

describe('easybank’s export with a header line: the bank text in the reference, the own IBAN in its column', () => {
  test('a rule naming the payer is asked', () => {
    const text = `${CREDIT}|COBADEFFXXX ${DE} Hausverwaltung Muster|Guthaben BK-Abrechnung 2025`
    const { transactions, errors } = parseEasybankCsv(`IBAN;Buchungstext;Buchungsdatum;Valutadatum;Betrag;Währung\n${OWN};${text};03.11.2026;03.11.2026;120,50;EUR`)
    assert.deepEqual(errors, [])
    const tx = transactions[0]
    assert.equal(tx.raw?.col1, undefined)
    assert.equal(refundQuestion(tx, [rule('Miete Studio', 'Hausverwaltung Muster')]),
      askA('Hausverwaltung Muster', 'Miete Studio', 'Guthaben BK-Abrechnung 2025'))
  })
})

describe('who paid and what follows, read wider (review of PR „Payer names“)', () => {
  test('a rule naming a payer from a SEPA country that joined lately, a name that starts like a card stamp, or a holder the name test rejects: a)', () => {
    const me = credit(`${CREDIT}|NOTPROVIDED ME25505000012345678951 Example Software DOO`)
    assert.equal(refundReason(me, [rule('Example Software', 'Example Software')]), null)
    assert.equal(refundQuestion(me, [rule('Example Software', 'Example Software')]), askA('Example Software DOO', 'Example Software'))
    const pos = credit(`${CREDIT}|BKAUATWWXXX ${AT} POS Media GmbH`)
    assert.equal(refundQuestion(pos, [rule('POS Media', 'POS Media')]), askA('POS Media GmbH', 'POS Media'))
    // „…spesen“ fails the name test, but the rule names what the bank printed there
    const spesen = credit(`${CREDIT}|BKAUATWWXXX ${AT} Reisespesen Service GmbH`)
    assert.equal(refundQuestion(spesen, [rule('Reisespesen Service', 'Reisespesen Service')]), askA('Reisespesen Service GmbH', 'Reisespesen Service'))
  })
  test('the payer alone on the next line, or a name the bank cut before its „GmbH“: a) without a text', () => {
    const ownLine = credit(`${CREDIT}|BKAUATWWXXX ${AT}|Hausverwaltung Muster`)
    assert.equal(refundQuestion(ownLine, [rule('Miete Studio', 'Hausverwaltung Muster')]), askA('Hausverwaltung Muster', 'Miete Studio'))
    const cut = credit(`${CREDIT}|${`COBADEFFXXX ${DE} Hausverwaltung Muster`.padEnd(57)}|GmbH`)
    assert.equal(refundQuestion(cut, [rule('Miete Studio', 'Hausverwaltung Muster')]), askA('Hausverwaltung Muster', 'Miete Studio'))
  })
  test('b) and c) look for a keyword in every line after the payer: a purpose starting with a vendor’s number or „KW45“, a name alone on its line', () => {
    const telekom = credit(`${CREDIT}|COBADEFFXXX ${DE} Example Telekom GmbH|912345678901 Testnetz Gutschrift`)
    assert.equal(refundQuestion(telekom, [rule('Testnetz', 'Testnetz')]), askB('Testnetz', 'Testnetz', 'Example Telekom GmbH'))
    const week = credit(`${CREDIT}|COBADEFFXXX ${DE} Agentur X GmbH|KW45 Jingle Magenta Kampagne`)
    assert.equal(refundQuestion(week, [rule('Magenta', 'Magenta')]), askB('Magenta', 'Magenta', 'Agentur X GmbH'))
    const distro = credit(`${CREDIT}|COBADEFFXXX ${DE}|DISTROKID|Royalties October 2026`)
    assert.deepEqual(refundQuestionOf(distro, [rule('DistroKid', 'DistroKid')]), { case: 'c', note: askC('DISTROKID', 'DistroKid', 'DistroKid') })
    // the line after the account is named as it stands
    const magenta = credit(`${CREDIT}|COBADEFFXXX ${DE}|DISTROKID|Royalties Magenta Kampagne`)
    assert.deepEqual(refundQuestionOf(magenta, [rule('Magenta', 'Magenta')]), { case: 'c', note: askC('DISTROKID', 'Magenta', 'Magenta') })
    // an inactive rule asks nothing
    const agentur = credit(`${CREDIT}|COBADEFFXXX ${DE} Agentur X GmbH|Honorar Jingle Magenta Kampagne`)
    assert.equal(refundQuestion(agentur, [{ name: 'Magenta', match_strings: ['Magenta'], active: false }]), null)
  })
  test('the authority question names who paid as the refund check reads him: the account line’s holder, never an IBAN inside a purpose; the counterparty when no account is printed', () => {
    const before = credit(`${CREDIT}|Rückzahlung lt. ${DE} Finanzamt|NWBKGB2LXXX ${GB} Example Client Ltd`)
    assert.equal(refundReason(before, []), null)
    assert.deepEqual(authorityMention(before), { authority: 'Finanzamt', holder: 'Example Client Ltd' })
    const noAccount = credit(`${CREDIT}|Workshop Finanzamt Zahlung an ${DE}|Muster KG`)
    assert.equal(noAccount.counterparty, 'Muster KG')
    assert.equal(refundReason(noAccount, []), null)
    assert.deepEqual(authorityMention(noAccount), { authority: 'Finanzamt', holder: 'Muster KG' })
  })
  test('a card purchase given back whose merchant ends in a code: its refund names the merchant', () => {
    const back = credit(`${firstLine('Gutschrift Karte', 'MC/900001028')}|POS 89,00 0001 K001 01.11. 12:00|EUROWINGS EW1234`)
    assert.equal(refundReason(back, []), 'Kartenzahlung bei EUROWINGS EW1234 zurück')
  })
  test('withoutRefundQuestion: a credit Mado’s booking covers drops the refund question, whatever rule it names; other notes stay', () => {
    const a = askA('Magenta Werbeagentur', 'Magenta')
    assert.equal(withoutRefundQuestion(`${a} · Drive: keine Rechnung gefunden`), 'Drive: keine Rechnung gefunden')
    assert.equal(withoutRefundQuestion(a), null)
    assert.equal(withoutRefundQuestion(askC('DISTROKID', 'Magenta', 'Magenta')), null)
    const unclear = '⚠ Der Text nennt die Sozialversicherung; wer gezahlt hat, ist nicht eindeutig — Kundenzahlung (dann Einnahme) oder Gutschrift der Sozialversicherung (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.'
    assert.equal(withoutRefundQuestion(unclear), null)
    const mention = '⚠ Der Text nennt das Finanzamt, gezahlt hat aber „Muster GmbH“ — Kundenzahlung (dann Einnahme) oder Erstattung vom Finanzamt (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.'
    assert.equal(withoutRefundQuestion(mention), mention)
    assert.equal(withoutRefundQuestion(null), null)
  })
})

describe('the authority question and the owner, read like the refund check (recheck of PR „Payer names“)', () => {
  const UNCLEAR_SVS = '⚠ Der Text nennt die Sozialversicherung; wer gezahlt hat, ist nicht eindeutig — Kundenzahlung (dann Einnahme) oder Gutschrift der Sozialversicherung (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.'
  test('a printed holder the name test rejects is named by the authority question, as main named it — the purpose before the account line too', () => {
    const tx = credit(`Honorar Oktober abzgl. SVS-Anteil|VD/900001006|BKAUATWWXXX ${AT} 12345 Media GmbH`)
    assert.deepEqual(authorityMention(tx), { authority: 'Sozialversicherung', holder: '12345 Media GmbH' })
    assert.equal(authorityMentionNoteOf(tx), '⚠ Der Text nennt die Sozialversicherung, gezahlt hat aber „12345 Media GmbH“ — Kundenzahlung (dann Einnahme) oder Gutschrift der Sozialversicherung (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.')
    assert.equal(refundQuestion(tx, []), null)
  })
  test('no account printed and no name to quote („GmbH“, „GUTSCHRIFT“): the authority question with who paid unclear', () => {
    const tx = credit(`${CREDIT}|Hausverwaltung Muster|Rückzahlung Sozialversicherung|GmbH`)
    assert.equal(tx.counterparty, 'GmbH')
    assert.equal(authorityMention(tx), null)
    assert.deepEqual(refundQuestionOf(tx, []), { case: 'c', note: UNCLEAR_SVS })
    const header = parseEasybankCsv('Buchungsdatum;Buchungstext;Auftraggeber/Empfänger;Verwendungszweck;Betrag;Währung\n03.11.2026;GUTSCHRIFT;Sozialversicherungsanstalt der Selbst.;Beitragsgutschrift 2025 SVS;1.200,00;EUR').transactions[0]
    assert.equal(header.counterparty, 'GUTSCHRIFT')
    assert.deepEqual(refundQuestionOf(header, []), { case: 'c', note: UNCLEAR_SVS })
  })
  test('c) finds the authority in any line after the account line, a reference-shaped one too; a second account line is no text', () => {
    assert.deepEqual(refundQuestionOf(credit(`${CREDIT}|COBADEFFXXX ${DE}|Agentur X GmbH|Projekt 12/2026|12345 SVS Anteil`), []), { case: 'c', note: UNCLEAR_SVS })
    assert.equal(refundQuestion(credit(`${CREDIT}|COBADEFFXXX ${DE} Agentur X GmbH|NWBKGB2LXXX ${GB} Magenta Ltd`), [rule('Magenta', 'Magenta')]), null)
  })
  test('the owner himself as the payer (his name alone on the line after the account line): no refund question', () => {
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT}|${OWNER_NAME}|912345678901 Magenta`)
    assert.equal(refundQuestion(tx, [rule('Magenta Home Office', 'Magenta')]), null)
    assert.equal(authorityMention(credit(`${CREDIT}|BKAUATWWXXX ${AT}|${OWNER_NAME}|912345678901 Finanzamt`)), null)
  })
  test('the owner’s own account, his name alone after the IBAN and a reference after it: the own-account question, no refund question', () => {
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT}|${OWNER_NAME}|RE-2026-0042 Magenta`)
    assert.equal(ownCreditNote(tx), `⚠ Von einem Konto auf deinen Namen („${OWNER_NAME}“) — Übertrag zwischen deinen Konten (dann hier nicht buchen), Privateinlage oder Kundenzahlung? Bitte prüfen.`)
    assert.equal(refundQuestion(tx, [rule('Magenta Home Office', 'Magenta')]), null)
    assert.equal(privateDepositKind(tx), null)
    // his name alone as the last line stays the fixed Privateinlage rule's, as before
    assert.equal(privateDepositKind(credit(`${CREDIT}|BKAUATWWXXX ${AT}|${OWNER_NAME}`)), 'own')
  })
  test('another bank’s export with no payer column („Unknown“): the authority question with who paid unclear', () => {
    const unknown = parseEasybankCsv('Datum;Verwendungszweck;Betrag;Währung\n03.11.2026;Workshop Finanzamt Wien;1.200,00;EUR').transactions[0]
    assert.equal(unknown.counterparty, 'Unknown')
    assert.equal(authorityMention(unknown), null)
    assert.deepEqual(refundQuestionOf(unknown, []), { case: 'c', note: '⚠ Der Text nennt das Finanzamt; wer gezahlt hat, ist nicht eindeutig — Kundenzahlung (dann Einnahme) oder Erstattung vom Finanzamt (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.' })
  })
  test('a reference word spelling its code’s country before the payer’s account line never hides a rule naming the payer', () => {
    const tx = credit(`${CREDIT}|MANDATREF AT123456789012345678 Oktober|COBADEFFXXX ${DE} Example Supplies GmbH`)
    assert.equal(refundQuestion(tx, [rule('Example Supplies', 'Example Supplies')]), askA('Example Supplies GmbH', 'Example Supplies'))
  })
  test('withoutRefundQuestionGuess: the AI’s reasoning without the question in front; anything else as it is', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Magenta Werbeagentur`)
    const rules = [rule('Magenta', 'Magenta')]
    const note = refundQuestion(tx, rules)!
    const guess = { certainty: 'niedrig' as const, reasoning: `${note} Kundenzahlung.` }
    assert.deepEqual(withoutRefundQuestionGuess(guess, tx, rules), { certainty: 'niedrig', reasoning: 'Kundenzahlung.' })
    assert.equal(withoutRefundQuestionGuess(undefined, tx, rules), undefined)
    const other = { certainty: 'hoch' as const, reasoning: 'Laut Zahlungstext.' }
    assert.equal(withoutRefundQuestionGuess(other, tx, rules), other)
  })
})
