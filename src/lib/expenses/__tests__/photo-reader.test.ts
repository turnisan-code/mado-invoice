import './owner'
// The photo reader (Job 2) without an API call: the request as sent (the photo as an image, its own
// prompt and schema), what is kept of the answer — the bill, its tip, what was charged, the VAT per
// rate — and the text written of it. Made-up receipts only.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  FALLBACK_BETA, PDF_READER_MAX_TOKENS, PDF_READER_MODEL, ReceiptUnreadableError, STRUCTURED_OUTPUTS_BETA, readerRequest, type ReaderAnswer,
} from '../pdf-reader'
import { photoFields, photoPrompt, photoRequest, photoText, readPhoto, type PhotoMediaType, type PhotoReaderMessages, type PhotoReaderRequest } from '../photo-reader'
import { printedInvoiceNumber } from '../hand-receipt'
import { receiptShowsVat, receiptVatRates } from '../receipt-facts'
import { TEST_OWNER } from './owner'

// A made-up lunch: food 27,50 at 10 %, drinks 12,50 at 20 %, a tip of 4,00
const FOOD = { label: 'Speisen', vat_percent: 10, amount_gross: 27.5, amount_net: 25, amount_vat: 2.5 }
const DRINKS = { label: 'Getränke', vat_percent: 20, amount_gross: 12.5, amount_net: 10.42, amount_vat: 2.08 }
const answer = (over: Record<string, unknown> = {}) => ({
  merchant: 'Testwirt am Eck', date: '2026-07-15', invoice_number: 'A-0042/7', amount: 40, tip: null, paid_total: null, cash_given: null, change: null,
  currency: 'EUR', payment_words: 'Bankomat', vatin: 'ATU12345675', country: 'AT', is_restaurant: true, car_cost: 'none', card_slip_only: false,
  document_type: 'receipt', vat_lines: [FOOD, DRINKS], ...over,
})
const fields = (over: Record<string, unknown> = {}) => photoFields(answer(over))

function standIn(...answers: ReaderAnswer[]) {
  const calls: PhotoReaderRequest[] = []
  const messages: PhotoReaderMessages = {
    create: async body => { calls.push(body); return answers[Math.min(calls.length, answers.length) - 1] },
  }
  return { messages, calls }
}
const ok = (json: unknown = answer()): ReaderAnswer => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(json) }] })

describe('readPhoto — the request', () => {
  test('a JPEG and a PNG go as an image with their own type, then the prompt with the owner’s UID; the rest as for a PDF', async () => {
    for (const mediaType of ['image/jpeg', 'image/png'] as PhotoMediaType[]) {
      const { messages, calls } = standIn(ok())
      await readPhoto('/9j/4A==', mediaType, { ownVatin: 'ATU00000000' }, messages)
      const { messages: sent, output_config, ...rest } = calls[0]
      assert.deepEqual(sent, [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: '/9j/4A==' } },
          { type: 'text', text: photoPrompt('ATU00000000') },
        ],
      }])
      assert.deepEqual(rest, { model: PDF_READER_MODEL, max_tokens: PDF_READER_MAX_TOKENS, betas: [FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA], fallbacks: 'default' })
      assert.equal(output_config.effort, 'low')
      assert.notDeepEqual(output_config.format, readerRequest('JVBERg==').output_config.format)
    }
  })
  test('the schema: every field required, nothing else; no enum, so a kind named otherwise is no failed read', () => {
    const schema = photoRequest('/9j/4A==', 'image/jpeg').output_config.format.schema as { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> }
    assert.deepEqual([...schema.required].sort(), Object.keys(answer()).sort())
    assert.equal(schema.additionalProperties, false)
    assert.ok(!JSON.stringify(schema).includes('"enum"'))
    assert.deepEqual(schema.properties.car_cost, { type: 'string', description: 'One of: running, rental, none' })
  })
  test('the prompt: the owner’s UID is never the seller’s, the tip and the card slip asked, the number whole', () => {
    const p = photoPrompt()
    assert.ok(p.includes(`The buyer's own VAT ID ${TEST_OWNER.vatin} is printed on many invoices`))
    assert.doesNotMatch(photoPrompt(''), /buyer's own VAT ID/)
    assert.ok(p.includes('"card_slip_only": true if only a card terminal slip is shown, no items or tax table'))
    assert.ok(p.includes('the total gross amount before any tip, as a number; if only one with the tip is printed, that one'))
    assert.ok(p.includes('exactly and completely as printed, letters and signs included'))
    // the only total printed, with the tip in it: named as charged, or the tip would be added to it
    assert.ok(p.includes('or the bill\'s own printed total when it already includes the tip, as a number; null if not shown'))
  })
  test('an answer outside the schema is „nicht lesbar“; „Running“ is a car cost, not a failed read', async () => {
    const car = await readPhoto('/9j/4A==', 'image/jpeg', {}, standIn(ok(answer({ car_cost: 'Running' }))).messages)
    assert.equal(car.photo.car_cost, 'running')
    await assert.rejects(readPhoto('/9j/4A==', 'image/jpeg', {}, standIn(ok(answer({ vat_lines: null }))).messages), ReceiptUnreadableError)
    // the PDF reader's answer has none of a photo's fields: held to the photo's own schema
    await assert.rejects(readPhoto('/9j/4A==', 'image/jpeg', {}, standIn(ok({
      date: null, invoice_number: null, amount: 40, currency: 'EUR', amount_due: null, vatin: null, document_type: 'receipt',
    })).messages), ReceiptUnreadableError)
  })
})

describe('photoFields — what is kept of the answer', () => {
  test('a receipt with two rates, no tip: the bill is what was charged', () => {
    assert.deepEqual(fields(), {
      read: {
        amount: 40, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: 'A-0042/7', date: '2026-07-15', vatin: 'ATU12345675', document_type: 'receipt',
      },
      photo: {
        merchant: 'Testwirt am Eck', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: null, paid_total: null, cash_given: null, change: null,
        payment_words: 'Bankomat', card_slip_only: false, vat_unread: false,
        vat_lines: [{ label: 'Speisen', vat_percent: 10, amount_gross: 27.5 }, { label: 'Getränke', vat_percent: 20, amount_gross: 12.5 }],
      },
    })
  })
  test('texts not shown („“) are not known', () => {
    const r = fields({ merchant: '', date: '', invoice_number: '', currency: '', payment_words: '', vatin: '', country: '', document_type: '' })
    assert.deepEqual([r.read.date, r.read.invoice_number, r.read.currency, r.read.vatin, r.read.document_type], [null, null, null, null, null])
    assert.deepEqual([r.photo.merchant, r.photo.payment_words, r.photo.country], [null, null, null])
    assert.equal(r.read.amount, 40)
  })
  test('a tip: charged is the bill with it, whether the total printed holds the tip or not', () => {
    for (const amount of [40, 44]) {
      const r = fields({ tip: 4, amount })
      assert.deepEqual([r.read.amount, r.photo.bill, r.photo.tip], [44, 40, 4], String(amount))
    }
    // a cent of rounding in the rates' sum is the same total
    assert.equal(fields({ tip: 4, amount: 44, vat_lines: [FOOD, { ...DRINKS, amount_gross: 12.49 }] }).photo.bill, 40)
  })
  test('the amount printed as charged comes first', () => {
    const r = fields({ paid_total: 44.5 })
    assert.deepEqual([r.read.amount, r.photo.bill, r.photo.paid_total, r.photo.tip], [44.5, 40, 44.5, null])
    // the bill's own total with the tip in it, its table there, not read whole, or missing
    for (const vat_lines of [[FOOD, DRINKS], [FOOD, { ...DRINKS, amount_gross: null }], []]) assert.equal(fields({ amount: 44, tip: 4, paid_total: 44, vat_lines }).read.amount, 44, String(vat_lines.length))
  })
  test('cash: 50 given, 10 back, 50 read as the total → the bill is 40 and nothing was charged by card', () => {
    const r = fields({ amount: 50, paid_total: 50, cash_given: 50, change: 10 })
    assert.deepEqual([r.read.amount, r.photo.bill, r.photo.paid_total], [40, 40, null])
    assert.deepEqual([r.photo.cash_given, r.photo.change], [50, 10])
    // paid exactly: the cash handed over is no amount charged either
    assert.equal(fields({ paid_total: 40, cash_given: 40 }).photo.paid_total, null)
  })
  test('a line without its amount is left out and said; one printed as net and VAT is their sum', () => {
    const missing = fields({ vat_lines: [FOOD, { ...DRINKS, amount_gross: null, amount_net: null, amount_vat: null }] }).photo
    assert.deepEqual([missing.vat_lines.length, missing.vat_unread], [1, true])
    assert.equal(fields({ vat_lines: [FOOD, { ...DRINKS, vat_percent: null }] }).photo.vat_unread, true)
    const summed = fields({ vat_lines: [FOOD, { ...DRINKS, amount_gross: null }] }).photo
    assert.deepEqual([summed.vat_lines[1].amount_gross, summed.vat_unread], [12.5, false])
  })
  test('a rate printed with nothing on it is none of the bill’s; one with a figure, or a 0 % line without its amount, is no such', () => {
    const lines = (l: Record<string, unknown>) => {
      const { photo } = fields({ vat_lines: [{ ...FOOD, amount_gross: 40 }, { ...DRINKS, ...l }] })
      return [photo.vat_lines.map(x => x.vat_percent), photo.vat_unread]
    }
    assert.deepEqual(lines({ amount_gross: 0, amount_net: 0, amount_vat: 0 }), [[10], false])
    assert.deepEqual(lines({ amount_gross: null, amount_net: 0, amount_vat: 0 }), [[10], false])
    assert.deepEqual(lines({ vat_percent: null, amount_gross: 0, amount_net: null, amount_vat: null }), [[10], false])
    // misread, not empty: kept, so the bill is not taken for one of a single rate
    assert.deepEqual(lines({ amount_gross: 0 }), [[10, 20], false])
    assert.deepEqual(lines({ vat_percent: 0, amount_gross: null, amount_net: null, amount_vat: 0 }), [[10], true])
  })
  test('a 0 % line called a tip is the tip, not a rate; „Pfand“ stays a line', () => {
    for (const vat_percent of [0, null]) {
      const r = fields({ vat_lines: [FOOD, DRINKS, { label: 'Trinkgeld (0 %)', vat_percent, amount_gross: 4, amount_net: null, amount_vat: null }] })
      assert.deepEqual([r.photo.tip, r.photo.vat_lines.length, r.photo.vat_unread, r.read.amount], [4, 2, false, 44], String(vat_percent))
    }
    const pfand = fields({ amount: 40.25, vat_lines: [FOOD, DRINKS, { label: 'Pfand', vat_percent: 0, amount_gross: 0.25, amount_net: null, amount_vat: null }] })
    assert.deepEqual([pfand.photo.tip, pfand.photo.vat_lines.length], [null, 3])
  })
  test('a car cost as asked, in any case; anything else is none', () => {
    assert.equal(fields({ car_cost: 'Running' }).photo.car_cost, 'running')
    assert.equal(fields({ car_cost: ' rental ' }).photo.car_cost, 'rental')
    for (const car_cost of ['none', 'fuel', 'Tanken', '']) assert.equal(fields({ car_cost }).photo.car_cost, null, car_cost)
  })
  test('another currency: only the foreign total, no amount in euros; the rates stay', () => {
    const { read, photo } = fields({ amount: 30, tip: 3, currency: 'CHF', country: 'CH', vat_lines: [{ ...FOOD, vat_percent: 8.1, amount_gross: 30 }] })
    assert.deepEqual([read.amount, read.foreign_total, read.currency], [null, 33, 'CHF'])
    assert.deepEqual([photo.bill, photo.tip, photo.paid_total], [null, null, null])
    assert.deepEqual(photo.vat_lines, [{ label: 'Speisen', vat_percent: 8.1, amount_gross: 0 }])
  })
})

describe('photoText — what the photo says, as text', () => {
  test('one fact per line; how it was paid is not in it', () => {
    assert.equal(photoText(fields({ tip: 4 })), [
      'Foto eines Belegs', 'Händler: Testwirt am Eck', 'Land: AT', 'Datum: 15.07.2026', 'UID: ATU12345675', 'Rechnungsnummer: A-0042/7',
      'Speisen: 10 % USt, brutto 27,50', 'Getränke: 20 % USt, brutto 12,50', 'Rechnungsbetrag: 40,00', 'Trinkgeld: 4,00',
    ].join('\n'))
  })
  test('the classifier finds its rates and its number in it', () => {
    const r = fields()
    assert.deepEqual(receiptVatRates(photoText(r)), [10, 20])
    assert.equal(printedInvoiceNumber(r.read.invoice_number, photoText(r)), 'A-0042/7')
  })
  test('a card slip shows no VAT, whatever was read as a rate', () => {
    const slip = fields({ card_slip_only: true, vat_lines: [FOOD], amount: 44, paid_total: 44 })
    assert.deepEqual([slip.photo.vat_lines, slip.photo.vat_unread, slip.read.amount], [[], false, 44])
    const text = photoText(slip)
    assert.ok(text.endsWith('Rechnungsbetrag: 44,00\nNur Kartenbeleg'))
    assert.ok(!text.includes('USt'))
    assert.equal(receiptShowsVat(text), false)
  })
  test('another currency: its total with the code, the rates without an amount; a name over two lines stays one fact', () => {
    const text = photoText(fields({ merchant: 'Testwirt\nam Eck', amount: 30, currency: 'CHF', country: 'CH', vat_lines: [{ ...FOOD, vat_percent: 8.1 }] }))
    assert.ok(text.includes('\nHändler: Testwirt am Eck\n'))
    assert.ok(text.includes('\nSpeisen: 8,1 % USt\nRechnungsbetrag: 30,00 CHF'))
  })
})
