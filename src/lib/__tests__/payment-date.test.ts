// „Zahlungsdatum“ starts with today. Money that came on 31 December and is entered by hand on 4 January would be
// income of the new year and of its first VAT quarter: in the first half of January the field asks for that day.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { paymentRefusal } from '@/lib/services/payments'
import { asksForDecember, paidBeforeInvoice } from '@/lib/status'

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
    assert.match(code, /(\{\.\.\.wrong\.mark\('date', |aria-describedby=\{).*december \? `\$\{uid\}-december` : undefined\)?\}/, file)
  }
  assert.deepEqual((['de', 'en'] as const).flatMap(lang => [makeT(lang)('payments.inDecember'), makeT(lang)('lifecycle.credit.refundInDecember')]), [
    'Schon im Dezember eingegangen? Dann den Tag des Eingangs eintragen.', 'Schon im Dezember zurückgezahlt? Dann den Tag der Rückzahlung eintragen.',
    'Already arrived in December? Then enter the day it arrived.', 'Already paid back in December? Then enter the day it was paid back.',
  ])
})

test('a payment dated before its invoice is pointed out under the date and taken all the same', () => {
  for (const [name, date, invoice, early] of [
    ['the year mistyped', '2025-12-20', '2026-12-12', true],
    ['the year typed with two digits', '0026-12-20', '2026-12-12', true],
    ['in January still the old year', '2026-01-04', '2026-12-12', true],
    ['the day before', '2026-12-11', '2026-12-12', true],
    ['the same day', '2026-12-12', '2026-12-12', false],
    ['later', '2026-12-20', '2026-12-12', false],
    ['the day being typed', '', '2026-12-12', false],
    ['no invoice selected', '2026-12-20', '', false],
  ] as const) assert.equal(paidBeforeInvoice(date, invoice), early, name)
  assert.equal(paymentRefusal({ type: 'invoice', number: 'RE-2026-0042', status: 'sent' }, '2025-12-20', '2026-12-28'), null)
  // In January next to the question about December: an invoice of the 10th paid on the 4th has both, one of the
  // 2nd paid on 30 December only this one
  assert.deepEqual([asksForDecember('2027-01-04', '2027-01-12'), paidBeforeInvoice('2027-01-04', '2027-01-10')], [true, true])
  assert.deepEqual([asksForDecember('2026-12-30', '2027-01-12'), paidBeforeInvoice('2026-12-30', '2027-01-02')], [false, true])

  const root = join(import.meta.dirname, '..', '..')
  for (const [file, invoiceDates] of [
    ['components/layout/PaymentPanel.tsx', [/early = paidBeforeInvoice\(payDate, date\)/]],
    // An issued invoice's own date; for a draft the one it is issued with
    ['components/layout/DocumentStatusBar.tsx', [/paymentFields\(doc\.date\)/, /paymentFields\(issueDate\)/]],
    // Of several invoices the newest the money is recorded on; paid ones and drafts have no say
    ['components/layout/CreditNoteSettlement.tsx', [/early = paidBeforeInvoice\(date, issuedOn\)/]],
    ['components/lists/InvoiceList.tsx', [/early = paidBeforeInvoice\(paidDate, newestOpen\)/, /newestOpen = bulkConfirm === 'paid' \? selection\.selectedVisible\.filter\(isOpen\)\.map\(d => d\.date \?\? ''\)\.sort\(\)\.at\(-1\)/]],
  ] as const) {
    const code = readFileSync(join(root, file), 'utf8')
    for (const date of invoiceDates) assert.match(code, date, file)
    assert.match(code, /CreditNote/.test(file) ? /\{early && <p id=\{`\$\{uid\}-early`\} [^>]*>\{t\('lifecycle\.credit\.refundBefore', / : /\{early && <p id=\{`\$\{uid\}-early`\} [^>]*>\{t\('payments\.beforeInvoice', /, file)
    // Read out with the field, with December's when both stand there
    assert.match(code, /(?:\{\.\.\.wrong\.mark\('date', |aria-describedby=\{).*early \? `\$\{uid\}-early\$\{december \? ` \$\{uid\}-december` : ''\}` : /, file)
  }
  // A draft's date is today's when it is moved there: the issue dialog tells it, the list's own sentence for drafts counts with it
  assert.match(readFileSync(join(root, 'components/forms/builder/IssueDialog.tsx'), 'utf8'), /issueDate = .*\? today\(\) : draftDate\n[\s\S]*\? children\(issueDate\) : children\}/)
  assert.match(readFileSync(join(root, 'components/lists/BulkIssue.tsx'), 'utf8'), /paidBefore = !!paidDate && drafts\.some\(d => paidBeforeInvoice\(paidDate, issuedOn\(d\)\)\)/)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('payments.beforeInvoice', { date: '12.12.2026' })), [
    'Liegt vor dem Rechnungsdatum 12.12.2026. Stimmen Tag und Jahr?', 'Before the invoice date, 12.12.2026. Are the day and year right?',
  ])
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('lifecycle.credit.refundBefore', { date: '12.12.2026' })), [
    'Liegt vor dem Datum der Gutschrift 12.12.2026. Stimmen Tag und Jahr?', 'Before the credit note’s date, 12.12.2026. Are the day and year right?',
  ])
  assert.match(readFileSync(join(root, 'app/(app)/credit-notes/[id]/page.tsx'), 'utf8'), /<CreditNoteSettlement[^>]* issuedOn=\{doc\.date\}/)
})
