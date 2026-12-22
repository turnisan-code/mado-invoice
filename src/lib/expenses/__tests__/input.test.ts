import './owner'
// What the expense routes accept from the page, and how a stored line is rebuilt from its cells
// (never from what the page says it is). Made-up values only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dropPathOk, parseBookEntries, parseLineInputs, parseReview, parseRule, receiptPathOk } from '../input'
import { MAX_LINES } from '../limits'
import { lineRecord } from '../statement'

const OWN = 'AT611904300234573201'
const LINE_ID = '0b9c8b1e-6c1f-4b8e-9d2a-1f2e3d4c5b6a'

test('a stored line comes from its cells: the signed amount, the Buchungsdatum, SPESEN, the payee', () => {
  const debit = lineRecord({ key: 'k1', cells: [OWN, 'Bezahlung Karte MC/900002086|POS 4711 D002 12.06. 09:15|SPESEN: 1,50|Musterladen', '15.06.2026', '15.06.2026', '-101,50', 'EUR'] })!
  assert.deepEqual([debit.amount, debit.booked_on, debit.value_on, debit.fee, debit.currency, debit.statement_iban], [-101.5, '2026-06-15', '2026-06-15', 1.5, 'EUR', OWN])
  const credit = lineRecord({ key: 'k2', cells: [OWN, 'Gutschrift|TESTATWWXXX AT991234567890123456 Max Muster|RN-209906001', '15.06.2026', '14.06.2026', '840,00', 'EUR'] })!
  assert.deepEqual([credit.amount, credit.value_on, credit.counterparty], [840, '2026-06-14', 'Max Muster'])
  assert.equal(lineRecord({ key: 'k3', cells: [OWN, 'kaputt', '31.06.2026', '', '10,00', 'EUR'] }), null)
})

test('the lines a page sends: 1–1500, each a key and 5–12 cells of text', () => {
  const line = (i: number) => ({ key: `k${i}`, cells: [OWN, 'x', '15.06.2026', '15.06.2026', '-1,00', 'EUR'] })
  assert.deepEqual(parseLineInputs([line(1)])?.length, 1)
  assert.equal(parseLineInputs(Array.from({ length: MAX_LINES }, (_, i) => line(i)))?.length, MAX_LINES)
  assert.equal(parseLineInputs(Array.from({ length: MAX_LINES + 1 }, (_, i) => line(i))), null)
  assert.equal(parseLineInputs([]), null)
  assert.equal(parseLineInputs([{ key: '', cells: [OWN, 'x', '15.06.2026', '15.06.2026', '-1,00'] }]), null)
  assert.equal(parseLineInputs([{ key: 'k', cells: [OWN, 1, '15.06.2026', '15.06.2026', '-1,00'] }]), null)
  assert.equal(parseLineInputs([{ key: 'k', cells: ['a', 'b'] }]), null)
})

test('a line\'s review: only the editor\'s fields, each in its form', () => {
  assert.deepEqual(parseReview({ override: { cost_account_id: '12', tax_percent: '20', date_invoice: '2026-06-01', vatin: '', title: 'Miete Juni ' } }),
    { override: { cost_account_id: '12', tax_percent: '20', date_invoice: '2026-06-01', vatin: '', title: 'Miete Juni' } })
  assert.equal(parseReview({ override: { amount: '1' } }), null)
  assert.equal(parseReview({ override: { cost_account_id: 'Miete' } }), null)
  assert.equal(parseReview({ override: { tax_percent: '120' } }), null)
  assert.equal(parseReview({ override: { date: '15.06.2026' } }), null)
  assert.equal(parseReview({ rule_id: 'r1' }), null)
  assert.deepEqual(parseReview({ rule_id: LINE_ID, ack_duplicate_ids: [7001] }), { rule_id: LINE_ID, ack_duplicate_ids: [7001] })
  const two = [{ label: 'Speisen', amount_gross: 33, vat_percent: 10, deductibility_amount_percent: 50 }, { label: 'Getränke', amount_gross: 12, vat_percent: 20 }]
  assert.deepEqual(parseReview({ lines: two }), { lines: two })
  // Job 2: the photo they were read from, only with them, and only a sha256
  const sha = 'a1'.repeat(32)
  assert.deepEqual(parseReview({ lines: two, split_from: sha }), { lines: two, split_from: sha })
  assert.deepEqual(parseReview({ split_from: sha }), {})
  assert.deepEqual(parseReview({ lines: two, split_from: undefined }), { lines: two })
  // … and whether the owner changed them since, only then
  assert.deepEqual(parseReview({ lines: two, split_from: sha, split_edited: true }), { lines: two, split_from: sha, split_edited: true })
  assert.deepEqual(parseReview({ lines: two, split_from: sha, split_edited: false }), { lines: two, split_from: sha })
  assert.deepEqual([parseReview({ lines: two, split_edited: true }), parseReview({ split_from: sha, split_edited: true })], [{ lines: two }, {}])
  assert.equal(parseReview({ lines: two, split_from: sha, split_edited: 'true' }), null)
  for (const split_from of ['a1', 'A1'.repeat(32), null, 7]) assert.equal(parseReview({ lines: two, split_from }), null)
  // One split line would book its own amount instead of the bank's
  assert.equal(parseReview({ lines: [two[0]] }), null)
  assert.equal(parseReview({ lines: [two[0], { label: 'x', amount_gross: 1, vat_percent: 10, cost_account_id: -1 }] }), null)
  assert.equal(parseReview({ other: 1 }), null)
  assert.deepEqual(parseReview({}), {})
})

test('a Beleg\'s path is in the line\'s own folder', () => {
  assert.equal(receiptPathOk(LINE_ID, `${LINE_ID}/Rechnung_Juni.pdf`), true)
  assert.equal(receiptPathOk(LINE_ID, `${LINE_ID}/../x.pdf`), false)
  assert.equal(receiptPathOk(LINE_ID, `${LINE_ID}/a/b.pdf`), false)
  assert.equal(receiptPathOk(LINE_ID, 'other/x.pdf'), false)
})

// D23: a PDF dropped on „Kontoauszug“ („Belege ablegen“): one file in the inbox
test('a dropped PDF\'s path is one file in the inbox: never a name of dots, a sidecar or a line\'s folder', () => {
  assert.equal(dropPathOk('inbox/0123456789abcdef-x.pdf'), true)
  assert.equal(dropPathOk('inbox/0123456789abcdef-Rechnung_05_2026.pdf'), true)
  assert.equal(dropPathOk('inbox/0123456789abcdef-..'), false)
  assert.equal(dropPathOk('inbox/0123456789abcdef-x.pdf.read.json'), false)
  assert.equal(dropPathOk('inbox/0123456789abcdef-x.pdf.data.json'), false)
  assert.equal(dropPathOk('inbox/../x.pdf'), false)
  assert.equal(dropPathOk('inbox/0123456789abcdef-../x.pdf'), false)
  assert.equal(dropPathOk(`${LINE_ID}/x.pdf`), false)
  assert.equal(dropPathOk('inbox/0123456789abcdef-a/b.pdf'), false)
  assert.equal(dropPathOk('inbox/0123456789abcde-x.pdf'), false)
  assert.equal(dropPathOk(42), false)
})

test('a Buchungsregel: its name, its texts, its rates and its range', () => {
  const ok = {
    name: ' Software Abo ', active: true, category: 'Software', match_strings: ['MUSTER SOFTWARE', ' '], email_sender: '', email_body_keywords: [],
    cost_account: 'Lizenzgebühren', tax_account: 'IG Erwerb von Leistungen', bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100,
    country: 'ie', vatin: 'IE1234567X', title_template: 'Software {month_short}', notes_template: '', amount_min: 9, amount_max: 12,
    invoice_address_match: '', skip_receipt: false,
  }
  const r = parseRule(ok)!
  assert.deepEqual([r.name, r.match_strings, r.country, r.amount_min, r.amount_max], ['Software Abo', ['MUSTER SOFTWARE'], 'IE', 9, 12])
  assert.equal(parseRule({ ...ok, name: ' ' }), null)
  assert.equal(parseRule({ ...ok, tax_percent: 120 }), null)
  assert.equal(parseRule({ ...ok, amount_min: 20, amount_max: 10 }), null)
  assert.equal(parseRule({ ...ok, amount_min: '' })?.amount_min, null)
  assert.equal(parseRule({ ...ok, skip_receipt: 'yes' }), null)
})

test('the lines a booking takes: 1–25 ids, each with the fingerprint of the booking the page showed', () => {
  const id = '0b9c8b1e-6c1f-4b8e-9d2a-1f2e3d4c5b6a'
  assert.deepEqual(parseBookEntries([{ id, fingerprint: '0a1b2c3d' }]), [{ id, fingerprint: '0a1b2c3d' }])
  assert.equal(parseBookEntries([{ id }]), null)
  assert.equal(parseBookEntries([{ id, fingerprint: 'XYZ' }]), null)
  assert.equal(parseBookEntries([{ id, fingerprint: '0A1B2C3D' }]), null)
  assert.equal(parseBookEntries([{ id: 'l1', fingerprint: '0a1b2c3d' }]), null)
  assert.equal(parseBookEntries([]), null)
  assert.equal(parseBookEntries(Array.from({ length: 26 }, () => ({ id, fingerprint: '0a1b2c3d' }))), null)
})
