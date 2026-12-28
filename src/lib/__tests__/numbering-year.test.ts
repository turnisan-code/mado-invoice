// The number shown before a document is issued, across New Year. With „Jedes Jahr wieder bei 1 beginnen“ the
// first number of 2027 closes 2026, and a December date is refused (MI002): no number is shown for one then.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectedNumber, type NumberingSettings } from '@/components/forms/builder/model'

const settings = (reset: boolean, counterYear: number | null, next: number, format = '{prefix}-{YYYY}{MM}{NNN}'): Partial<NumberingSettings> =>
  ({ invoice_number_format: format, invoice_prefix: 'R', next_invoice_number: next, invoice_counter_year: counterYear, invoice_number_reset_yearly: reset })

test('the number shown in December, over New Year and after it', () => {
  for (const [name, s, date, number] of [
    ['December, before any of 2027', settings(true, 2026, 28), '2026-12-31', 'R-202612028'],
    ['the first of 2027', settings(true, 2026, 28), '2027-01-01', 'R-202701001'],
    ['the next of 2027', settings(true, 2027, 2), '2027-01-04', 'R-202701002'],
    ['December, once 2027 has begun', settings(true, 2027, 2), '2026-12-31', ''],
    ['without the restart, a December date in January', settings(false, 2027, 29), '2026-12-31', 'R-202612029'],
    ['a format without the year has no restart', settings(true, 2027, 29, '{prefix}-{NNN}'), '2026-12-31', 'R-029'],
    ['never used yet', settings(true, null, 5), '2026-12-31', 'R-202612005'],
  ] as const) assert.equal(expectedNumber(s, 'invoice', date), number, name)
})

test('what the server refuses is asked in the same words', () => {
  const issue = readFileSync(join(import.meta.dirname, '..', 'services', 'issue.ts'), 'utf8')
  assert.match(issue, /if \(closedYear\(counterYear, n\.resetYearly, n\.format, year\)\) \{\s+throw numberingRefusal\('MI002'/)
})
