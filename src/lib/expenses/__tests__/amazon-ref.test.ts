import './owner'
// D23: Amazon's order number and Zahlungsreferenz in a bank text. Made-up orders, references and
// IBANs in the shapes easybank prints („|“ is a line break at 57 characters).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { amazonRef, amazonRefOf, orderKey, LINE_BREAK_AT } from '../amazon-ref'
import { normInvoiceNo, numberOnDocument } from '../receipt-match'
import { transactionOfCells } from '../csv-parser'

const OWN = 'AT611904300234573201'
const MKTP = '303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685|AMAZON PAYMENTS EUROPE S.C.A'
const BUSINESS = '303-3333333-4444444 AMZNBusiness 9ZYXWV8UTSRQ7PON|OG/000000689|AMAZON BUSINESS EU SARL'
const pick = (texts: (string | null)[]) => {
  const r = amazonRef(texts)
  return r && { order: r.order, payRef: r.payRef }
}

describe('amazonRef — the order and the Zahlungsreferenz (D23)', () => {
  test('easybank\'s two shapes: Mktp and AMZNBusiness, the reference ended by „|OG/…“', () => {
    assert.deepEqual(amazonRef([MKTP, 'AMAZON PAYMENTS EUROPE S.C.A']), {
      orders: ['303-1111111-2222222'], order: '303-1111111-2222222', keys: ['30311111112222222'], payRef: '1ABCDE2FGHIJ3KLM',
    })
    assert.deepEqual(pick([BUSINESS, 'AMAZON BUSINESS EU SARL']), { order: '303-3333333-4444444', payRef: '9ZYXWV8UTSRQ7PON' })
    // spaces around the bar
    assert.deepEqual(pick([MKTP.replace(/\|/g, ' | '), 'x']), { order: '303-1111111-2222222', payRef: '1ABCDE2FGHIJ3KLM' })
  })

  test('an order cut at a line break is read without the „|“; the payRef never from that joined text', () => {
    assert.deepEqual(pick(['303-11111|11-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685', 'AMAZON PAYMENTS EUROPE S.C.A']),
      { order: '303-1111111-2222222', payRef: '1ABCDE2FGHIJ3KLM' })
  })

  test('a digital order (D01-…), lower case upper-cased, two orders, Amazon named only in the counterparty, a card row', () => {
    assert.deepEqual(pick(['D01-1111111-2222222 AMZN Digital DE 1ABCDE2FGHIJ3KLM|OG/000000686', 'AMAZON']),
      { order: 'D01-1111111-2222222', payRef: '1ABCDE2FGHIJ3KLM' })
    assert.deepEqual(pick(['d01-1111111-2222222 amzn mktp de 1abcde2fghij3klm|OG/000000686', 'x']),
      { order: 'D01-1111111-2222222', payRef: '1ABCDE2FGHIJ3KLM' })
    const two = amazonRef(['303-1111111-2222222 303-3333333-4444444 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000687', 'x'])
    assert.deepEqual([two?.orders, two?.order, two?.keys], [['303-1111111-2222222', '303-3333333-4444444'], '303-1111111-2222222', ['30311111112222222', '30333333334444444']])
    assert.deepEqual(pick(['Bestellung 303-1111111-2222222|OG/000000688', 'AMAZON EU SARL']), { order: '303-1111111-2222222', payRef: null })
    assert.deepEqual(pick(['AMAZON.DE*AB12CD34 303-1111111-2222222|MC/000000123|AMAZON.DE LU', '']), { order: '303-1111111-2222222', payRef: null })
  })

  test('no payRef: cut at the 57-character break, a word, 9 characters, the order after the marker', () => {
    const cut = 'SEPA 12345678 303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGH|IJ3KLM|OG/000000700'
    assert.equal(cut.split('|')[0].length, LINE_BREAK_AT)
    assert.deepEqual(pick([cut, 'x']), { order: '303-1111111-2222222', payRef: null })
    assert.deepEqual(pick(['303-1111111-2222222 AMZN Mktp DE MARKETPLACE|OG/000000700', 'x']), { order: '303-1111111-2222222', payRef: null })
    assert.deepEqual(pick(['303-1111111-2222222 AMZN Mktp DE 6ABCDEFGH|OG/000000700', 'x']), { order: '303-1111111-2222222', payRef: null })
    assert.deepEqual(pick(['AMZN Mktp DE 302-1111111-2222222|OG/000000700', 'x']), { order: '302-1111111-2222222', payRef: null })
    // D23 review: digits only (a letter is needed), and 21 characters (never its first 20)
    assert.deepEqual(pick(['303-1111111-2222222 AMZN Mktp DE 1234567890|OG/000000700', 'x']), { order: '303-1111111-2222222', payRef: null })
    assert.deepEqual(pick(['303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM4NOPQ|OG/000000700', 'x']), { order: '303-1111111-2222222', payRef: null })
    // 20 characters still are one
    assert.deepEqual(pick(['303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM4NOP|OG/000000700', 'x']), { order: '303-1111111-2222222', payRef: '1ABCDE2FGHIJ3KLM4NOP' })
  })

  test('none: Amazon not named, Amazon Web Services, no order of Amazon\'s shape', () => {
    assert.equal(amazonRef(['Weiterverrechnung 303-1111111-2222222|OG/000000700', 'Muster Studio GmbH']), null)
    assert.equal(amazonRef(['Rechnung 303-1111111-2222222|OG/000000700', 'Muster Telekom']), null)
    assert.equal(amazonRef(['AMAZON WEB SERVICES EMEA SARL 303-1111111-2222222|OG/000000700', 'AMAZON WEB SERVICES EMEA SARL']), null)
    assert.equal(amazonRef(['1303-1111111-2222222 AMZN Mktp DE|OG/000000700', 'x']), null)
    assert.equal(amazonRef(['303-1111111-22222221 AMZN Mktp DE|OG/000000700', 'x']), null)
    assert.equal(amazonRef([null, undefined, '']), null)
  })

  test('amazonRefOf reads column 1, else the reference, and the counterparty', () => {
    const tx = transactionOfCells([OWN, MKTP, '20.12.2026', '20.12.2026', '-95,40', 'EUR'])!
    assert.equal(amazonRefOf(tx)?.payRef, '1ABCDE2FGHIJ3KLM')
    assert.equal(amazonRefOf({ reference: 'Bestellung 303-1111111-2222222', counterparty: 'AMAZON EU SARL', raw: {} })?.order, '303-1111111-2222222')
    assert.equal(amazonRefOf({ reference: 'Weiterverrechnung 303-1111111-2222222', counterparty: 'Muster Studio GmbH' }), null)
  })
})

describe('orderKey — an order as receipts compare numbers', () => {
  test('= normInvoiceNo', () => {
    assert.equal(orderKey('028-1234567-1234567'), '2812345671234567')
    assert.equal(normInvoiceNo('028-1234567-1234567'), '2812345671234567')
    assert.equal(orderKey('d01-1111111-2222222'), normInvoiceNo('d01-1111111-2222222'))
  })

  test('found on an Amazon invoice: inside „Invoice # DE-…“, in digit groups, a digital order', () => {
    const o = '303-5555555-6666666'
    assert.equal(numberOnDocument(orderKey(o), 'Invoice # DE-30355555556666666-2026-1234'), true)
    assert.equal(numberOnDocument(orderKey('303-1111111-2222222'), 'Bestellnummer 303 1111111 2222222'), true)
    assert.equal(numberOnDocument(orderKey('D01-1111111-2222222'), 'Bestellnr. D01-1111111-2222222'), true)
    assert.equal(numberOnDocument(orderKey('303-1111111-2222222'), 'Bestellnummer 303-1111111-2222223'), false)
  })
})
