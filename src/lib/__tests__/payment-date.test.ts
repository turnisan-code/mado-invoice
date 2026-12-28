// „Zahlungsdatum“ starts with today. Money that came on 31 December and is entered by hand on 4 January would be
// income of the new year and of its first VAT quarter: in the first half of January the field asks for that day.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { asksForDecember } from '@/lib/status'

test('from 1 to 15 January the date asks for December, until a day of December is in it', () => {
  for (const [name, date, today, asks] of [
    ['New Year\'s day, today suggested', '2027-01-01', '2027-01-01', true],
    ['4 January, today suggested', '2027-01-04', '2027-01-04', true],
    ['4 January, 2 January chosen', '2027-01-02', '2027-01-04', true],
    ['4 January, the day being typed', '', '2027-01-04', true],
    ['15 January', '2027-01-15', '2027-01-15', true],
    ['4 January, 31 December chosen', '2026-12-31', '2027-01-04', false],
    ['16 January', '2027-01-16', '2027-01-16', false],
    ['31 December', '2026-12-31', '2026-12-31', false],
    ['the rest of the year', '2027-04-02', '2027-04-02', false],
  ] as const) assert.equal(asksForDecember(date, today), asks, name)
})

test('every field for the date of a payment or refund asks', () => {
  const root = join(import.meta.dirname, '..', '..')
  const fields = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx')).flatMap(file => {
    const code = readFileSync(join(root, file), 'utf8')
    return /t\('(payments\.paymentDate|lifecycle\.credit\.refundDate)'\)/.test(code) ? [{ file, code }] : []
  })
  assert.deepEqual(fields.map(f => f.file).sort(), [
    'components/layout/CreditNoteSettlement.tsx', 'components/layout/DocumentStatusBar.tsx',
    'components/layout/PaymentPanel.tsx', 'components/lists/InvoiceList.tsx',
  ])
  for (const { file, code } of fields) {
    assert.match(code, /const december = asksForDecember\((payDate|paidDate|date), (today\(\)|todayStr)\)/, file)
    const [, words] = /\{december && <p id=\{`\$\{uid\}-december`\} [^>]*>\{t\('([\w.]+)'\)\}<\/p>\}/.exec(code) ?? []
    assert.equal(words, /CreditNote/.test(file) ? 'lifecycle.credit.refundInDecember' : 'payments.inDecember', file)
    // Read out with the field
    assert.match(code, /aria-describedby=\{.*december \? `\$\{uid\}-december` : undefined\}/, file)
  }
  assert.deepEqual((['de', 'en'] as const).flatMap(lang => [makeT(lang)('payments.inDecember'), makeT(lang)('lifecycle.credit.refundInDecember')]), [
    'Schon im Dezember eingegangen? Dann den Tag des Eingangs eintragen.', 'Schon im Dezember zurückgezahlt? Dann den Tag der Rückzahlung eintragen.',
    'Already arrived in December? Then enter the day it arrived.', 'Already paid back in December? Then enter the day it was paid back.',
  ])
})
