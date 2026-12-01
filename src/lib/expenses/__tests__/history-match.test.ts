import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { historyNameFits, pickHistoryMatch, type BookingLike, type HistoryRecord } from '../duplicates'
import { parseEasybankCsv } from '../csv-parser'
import type { EasybankTransaction } from '@/lib/expenses/types'

// PR „Payer names“ (spec § 2.5): a credit booked before on an edited Buchungsdatum is found
// in the history by its bank date and amount, whatever name a reader gave the row; certain
// only when the stored name identifies the row. Synthetic rows; documentation IBANs and
// made-up names only. Mado: Bookmatic's check of lib/matcher.ts findIncomeBookedByCsv, the
// caller, is left out — Mado keeps no processed_bookings history, so nothing calls these yet.
const OWN = 'AT000000000000000001'
const DE = 'DE89370400440532013000'
const GB = 'GB29NWBK60161331926819'
const AT = 'AT380000000000000028'
const firstLine = (words: string, stamp: string) => words.padEnd(57 - stamp.length) + stamp
const CREDIT = firstLine('Gutschrift Überweisung', 'FE/900002096')

const credit = (col1: string): EasybankTransaction => {
  const { transactions, errors } = parseEasybankCsv(`${OWN};${col1};03.11.2026;03.11.2026;1.200,00;EUR`)
  assert.deepEqual(errors, [])
  return transactions[0]
}

describe('historyNameFits — certain only when the stored name identifies the row', () => {
  test('the old glued account line, and the text after its IBAN (today’s name)', () => {
    const tx = credit(`${CREDIT}|NWBKGB2LXXX ${GB} Example Client Ltd|RN-202612960`)
    assert.equal(historyNameFits(`NWBKGB2LXXX ${GB} Example Client Ltd`, tx), true)
    assert.equal(historyNameFits('Example Client Ltd', tx), true)
    assert.equal(historyNameFits('  example   client ltd ', tx), true)          // spaces and case
  })
  test('the holder on its own line, and a line starting with an IBAN (the Finanzamt’s layout)', () => {
    assert.equal(historyNameFits('Example Client Ltd', credit(`${CREDIT}|BKAUATWWXXX ${AT}|Example Client Ltd|RN-202612960`)), true)
    assert.equal(historyNameFits('Muster KG', credit(`${CREDIT}|${AT} Muster KG|Rückzahlung Guthaben`)), true)
    assert.equal(historyNameFits(`${AT} Muster KG`, credit(`${CREDIT}|${AT} Muster KG|Rückzahlung Guthaben`)), true)
  })
  test('easybank’s first line with its full stamp, and the 40-character cut that keeps it', () => {
    // today's name of a French credit was the first line
    const tx = credit(`${CREDIT}|BNPAFRPPXXX FR1420041010050500013M02606 Example Ltd|RN-202612960`)
    assert.equal(historyNameFits(CREDIT, tx), true)
    const short = 'Gutschrift Überweisung FE/900002098'
    const col1 = `${short}|COBADEFFXXX ${DE}|www.example.com`
    const cut = col1.replace(/\s+/g, ' ').trim().substring(0, 40)
    assert.match(cut, /FE\/900002098/)
    assert.equal(historyNameFits(cut, credit(col1)), true)
  })
  test('easybank’s full stamp: one of its codes after a space or at the start, exactly nine digits — a look-alike is no proof (PR „SEPA-Zahlung“, D2)', () => {
    const fits = (first: string) => historyNameFits(first, credit(`${first}|COBADEFFXXX ${DE}|www.example.com`))
    // the codes of the owner's exports that the app did not know: proof now
    assert.equal(fits(firstLine('Gutschrift Überweisung', 'VA/900000011')), true)
    assert.equal(fits(firstLine('Gutschrift SEPA-Zahlung (EU-Raum)', 'VB/900000012')), true)
    // a client's text shaped like a stamp (a code outside the list), a tenth digit: no proof
    assert.equal(fits('Zahlung Ref AB/123456789'), false)
    assert.equal(fits('P.IVA/01234567890 FATTURA 7'), false)
    assert.equal(fits('Gutschrift Überweisung FE/9000020960'), false)
    // a code joined to the word before it, exactly nine digits: only the space guard rejects it (main took both as proof)
    assert.equal(fits('Zahlung CAFE/123456789'), false)
    assert.equal(fits('Rechnung Nr.VB/123456789'), false)
  })
  test('a client’s look-alike beside easybank’s own stamp is no proof, for the row nor for its twin (review of PR „SEPA-Zahlung“)', () => {
    // no payer printed, easybank's stamp alone on a later line: the row is named by its first line
    const booked = credit(`Zahlung Ref FE/123456789|BG/900000033|COBADEFFXXX ${DE}`)
    const twin = credit(`Zahlung Ref FE/123456789|BG/900000034|COBADEFFXXX ${DE}`)
    assert.equal(booked.counterparty, 'Zahlung Ref FE/123456789')
    assert.equal(historyNameFits(booked.counterparty, booked), false)
    assert.equal(historyNameFits(booked.counterparty, twin), false)
    // a stamp-shaped reference inside the first line, easybank's own stamp alone after it: no proof for the row nor its twin
    const rif = credit(`Rif. VA/123456789 Honorar|FE/900000035|COBADEFFXXX ${DE}`)
    const rifTwin = credit(`Rif. VA/123456789 Honorar|FE/900000036|COBADEFFXXX ${DE}`)
    assert.equal(rif.counterparty, 'Rif. VA/123456789 Honorar')
    assert.equal(historyNameFits(rif.counterparty, rif), false)
    assert.equal(historyNameFits(rif.counterparty, rifTwin), false)
    // a row with two stamp-shaped tokens proves nothing by its stamp, not even easybank's first line: held as possible
    const two = credit(`${firstLine('Gutschrift Überweisung', 'FE/900000039')}|COBADEFFXXX ${DE} Muster KG|Rif. VA/123456789 Honorar`)
    assert.equal(historyNameFits(firstLine('Gutschrift Überweisung', 'FE/900000039'), two), false)
  })
  test('a stamp after easybank’s line break inside a cut name is no proof: a client’s reference alone on a line looks the same — held as possible (recheck of PR „SEPA-Zahlung“)', () => {
    const tx = credit(`RN-202501903|FE/900000037|COBADEFFXXX ${DE}`)
    assert.match(tx.counterparty, /\|FE\/900000037\|/)
    assert.equal(historyNameFits(tx.counterparty, tx), false)
    // no stamp of easybank's at all, a client's reference alone on a line: no proof for its twin either
    const stampless = credit('RN-202501904|AT/123456789')
    assert.equal(historyNameFits(stampless.counterparty, credit('RN-202501904|AT/123456789')), false)
  })
  test('easybank’s one stamp per row, whatever its code: a client’s token beside it is no proof, under a code the list does not know too (recheck of PR „SEPA-Zahlung“)', () => {
    // a code the list does not know yet ends line 2; the client's listed-looking token ends line 1
    const text = 'Zahlung fuer Projekt Muster Wien Honorar Ref VA/123456789'
    const booked = credit(`${text}|${firstLine('RN-202501905', 'ZZ/900000033')}`)
    const twin = credit(`${text}|${firstLine('RN-202501905', 'ZZ/900000034')}`)
    assert.equal(booked.counterparty, text)
    assert.equal(historyNameFits(booked.counterparty, twin), false)
    // a stamp of ten digits is no listed stamp, but still a stamp-shaped token
    assert.equal(historyNameFits('Zahlung Ref AT/123456789', credit(`Zahlung Ref AT/123456789|FE/9000000340|COBADEFFXXX ${DE}`)), false)
    // a 40-character cut that keeps nine digits of a client's longer number
    const cut = credit(`RN-202501906 Projekt Muster FE/1234567890 Honorar Wien|BG/900000041|COBADEFFXXX ${DE}`)
    assert.equal(cut.counterparty, 'RN-202501906 Projekt Muster FE/123456789')
    assert.equal(historyNameFits(cut.counterparty, credit(`RN-202501906 Projekt Muster FE/1234567890 Honorar Wien|BG/900000042|COBADEFFXXX ${DE}`)), false)
    // the row's stamp ends a line: a listed token inside line 1 of a row without easybank's stamp is no proof
    const rif = credit(`Rif. AT/123456789 Fattura 7|COBADEFFXXX ${DE}`)
    assert.equal(rif.counterparty, 'Rif. AT/123456789 Fattura 7')
    assert.equal(historyNameFits(rif.counterparty, rif), false)
    // easybank's stamp glued to a full 45-character line, as in older exports, still counts as the row's stamp
    const line2 = 'RN-202501908 Projekt Muster Wien Oktober 2026'
    assert.equal(line2.length, 45)
    const glued = credit(`Zahlung Ref AT/123456789|${line2}FE/900000043`)
    assert.equal(glued.counterparty, 'Zahlung Ref AT/123456789')
    assert.equal(historyNameFits(glued.counterparty, credit(`Zahlung Ref AT/123456789|${line2}FE/900000044`)), false)
    // no stamp of easybank's: a 40-character cut keeping nine of a client's ten digits is no proof (the listed-stamp and the name-holds-it rules together)
    const ten = `RN-202501907 Projekt Muster FE/1234567890|COBADEFFXXX ${DE}`
    assert.equal(credit(ten).counterparty, 'RN-202501907 Projekt Muster FE/123456789')
    assert.equal(historyNameFits(credit(ten).counterparty, credit(ten)), false)
  })
  test('easybank’s own long-known stamp still proves its row beside a client’s short code ending another line, as on main (recheck 4 of PR „SEPA-Zahlung“)', () => {
    const first = 'Honorar Oktober Muster'.padEnd(45) + 'FE/900000045'
    for (const ref of ['RN-202501909 AT/2026', 'RN-202501909 FE/12', 'RN-202501909 Mitglied MB/7', '12345 Projekt RI/3']) {
      const tx = credit(`${first}|${ref}|COBADEFFXXX ${DE}`)
      assert.equal(tx.counterparty, first, ref)
      assert.equal(historyNameFits(tx.counterparty, tx), true, ref)
    }
  })
  test('a name kept with its booking id after a retried insert: „Name (#195734)“', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Example Client Ltd|RN-202612960`)
    assert.equal(historyNameFits('Example Client Ltd (#195734)', tx), true)
    assert.equal(historyNameFits(`NWBKGB2LXXX ${GB} Example Client Ltd (#195734)`, credit(`${CREDIT}|NWBKGB2LXXX ${GB} Example Client Ltd`)), true)
  })
  test('a purpose line is no proof: „Honorar“ of another credit, „Projekt 12/2026“ even where it is the row’s name', () => {
    assert.equal(historyNameFits('Honorar', credit(`${CREDIT}|COBADEFFXXX ${DE} Muster KG|Honorar`)), false)
    const tx = credit(`${CREDIT}|BKAUATWWXXX ${AT}|Example Client Ltd|Projekt 12/2026`)
    assert.equal(tx.counterparty, 'Projekt 12/2026')
    assert.equal(historyNameFits('Projekt 12/2026', tx), false)
  })
  test('a cut that kept only „FE/00“, a first line without its stamp, a name inside another: no proof', () => {
    const tx = credit(`${CREDIT}|COBADEFFXXX ${DE}|www.example.com`)
    assert.equal(tx.counterparty, CREDIT.slice(0, 50))
    assert.equal(historyNameFits(CREDIT.slice(0, 50), tx), false)
    assert.equal(historyNameFits('Private Einzahlung', credit(`Private Einzahlung|BKAUATWWXXX ${AT} Muster KG`)), false)
    assert.equal(historyNameFits('AKM', credit(`${CREDIT}|BKAUATWWXXX ${AT} Hakmann Tonstudio GmbH|RN-202612960`)), false)
    assert.equal(historyNameFits('Muster GmbH', credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster GmbH & Co KG|RN-202612960`)), false)
    assert.equal(historyNameFits('', credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster KG`)), false)
    assert.equal(historyNameFits(null, credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster KG`)), false)
  })
  test('a row without the CSV’s columns (a draft’s): read from the reference', () => {
    const col1 = `${CREDIT}|NWBKGB2LXXX ${GB} Example Client Ltd|RN-202612960`
    const draft = { date: '2026-11-03', counterparty: `NWBKGB2LXXX ${GB} Example Client Ltd`, reference: col1 }
    assert.equal(historyNameFits('Example Client Ltd', draft), true)
    assert.equal(historyNameFits(`NWBKGB2LXXX ${GB} Example Client Ltd`, draft), true)
  })
})

describe('pickHistoryMatch — the history’s records of a bank date and amount, confirmed in bookamat', () => {
  const tx = credit(`${CREDIT}|COBADEFFXXX ${DE} Example Client Ltd|RN-202612960`)
  const booking = (id: number, date: string, title = 'RN_202612960 - Example Client Ltd', group = '1'): BookingLike =>
    ({ id, title, date, amounts: [{ group, amount: '1200.00', tax_percent: '20' }] })
  // bookamat as a table of bookings by id and year; any other is gone
  const bookamat = (books: Record<string, BookingLike>) => {
    const asked: string[] = []
    const getBooking = async (id: number, year: number) => {
      asked.push(`${id}/${year}`)
      return books[`${id}/${year}`] ?? null
    }
    return { getBooking, asked }
  }

  test('a record whose name fits is tried first: certain', async () => {
    const records: HistoryRecord[] = [{ bookamat_booking_id: 801, vendor_name: 'Honorar' }, { bookamat_booking_id: 802, vendor_name: 'Example Client Ltd' }]
    const { getBooking } = bookamat({ '801/2026': booking(801, '2026-11-05'), '802/2026': booking(802, '2026-11-06') })
    assert.deepEqual(await pickHistoryMatch(records, tx, getBooking),
      { id: 802, title: 'RN_202612960 - Example Client Ltd', date: '2026-11-06', total: 1200, certain: true })
  })
  test('only a record whose name does not fit: „possible“', async () => {
    const { getBooking } = bookamat({ '801/2026': booking(801, '2026-11-05') })
    assert.deepEqual(await pickHistoryMatch([{ bookamat_booking_id: 801, vendor_name: 'Projekt 12/2026' }], tx, getBooking),
      { id: 801, title: 'RN_202612960 - Example Client Ltd', date: '2026-11-05', total: 1200, certain: false })
  })
  test('an excluded id is skipped, and never read', async () => {
    const records: HistoryRecord[] = [{ bookamat_booking_id: 802, vendor_name: 'Example Client Ltd' }, { bookamat_booking_id: 801, vendor_name: 'Honorar' }]
    const { getBooking, asked } = bookamat({ '801/2026': booking(801, '2026-11-05'), '802/2026': booking(802, '2026-11-06') })
    assert.deepEqual((await pickHistoryMatch(records, tx, getBooking, [802]))?.id, 801)
    assert.ok(!asked.some(a => a.startsWith('802/')))
  })
  test('a booking on the bank date (the window judged it), one that is no income, and one that is gone are skipped', async () => {
    const records: HistoryRecord[] = [
      { bookamat_booking_id: 801, vendor_name: 'Example Client Ltd' },
      { bookamat_booking_id: 802, vendor_name: 'Example Client Ltd' },
      { bookamat_booking_id: 803, vendor_name: 'Example Client Ltd' },
    ]
    const { getBooking, asked } = bookamat({ '801/2026': booking(801, '2026-11-03'), '802/2026': booking(802, '2026-11-05', 'Muster', '2') })
    assert.equal(await pickHistoryMatch(records, tx, getBooking), null)
    // the one that is gone was looked for in the year before and after too
    assert.deepEqual(asked.filter(a => a.startsWith('803/')), ['803/2026', '803/2025', '803/2027'])
  })
  test('a booking dated in the year before', async () => {
    const { getBooking } = bookamat({ '801/2025': booking(801, '2025-12-30') })
    assert.equal((await pickHistoryMatch([{ bookamat_booking_id: '801', vendor_name: 'Example Client Ltd' }], tx, getBooking))?.date, '2025-12-30')
  })
  test('this app’s booking of another invoice’s payment is not this credit', async () => {
    const { getBooking } = bookamat({ '801/2026': booking(801, '2026-11-05', 'RN_202612961 - Example Client Ltd') })
    const records = [{ bookamat_booking_id: 801, vendor_name: 'Example Client Ltd' }]
    assert.equal(await pickHistoryMatch(records, tx, getBooking, [], '202612960'), null)
    assert.equal((await pickHistoryMatch(records, tx, getBooking, [], '202612961'))?.id, 801)
  })
  test('no records, or none with an id: nothing', async () => {
    const { getBooking } = bookamat({})
    assert.equal(await pickHistoryMatch([], tx, getBooking), null)
    assert.equal(await pickHistoryMatch([{ bookamat_booking_id: null, vendor_name: 'Example Client Ltd' }], tx, getBooking), null)
  })
})
