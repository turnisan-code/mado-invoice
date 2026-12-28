// The number shown before a document is issued, across New Year. With „Jedes Jahr wieder bei 1 beginnen“ the
// first number of 2027 closes 2026, and a December date is refused (MI002): no number is shown for one then.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectedNumber, type NumberingSettings } from '@/components/forms/builder/model'
import { makeT } from '@/lib/i18n'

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

// A schedule resumed in January issues one missed period with today's date and leaves the others as drafts. With
// the first number of 2027 the date of one of December gets none any more, so it isn't what Mado advises.
test('a missed period left as a draft: the advice holds in January too', () => {
  assert.equal(expectedNumber(settings(true, 2027, 2), 'invoice', '2026-12-01'), '')
  assert.equal(makeT('de')('views.recurring.dateTaken', { date: '01.12.2026' }), '01.12.2026: als Entwurf erstellt, nicht ausgestellt – das heutige Datum ist für eine andere Rechnung dieses Zeitplans vorgesehen. Auf der Rechnungsseite mit einem anderen Datum ausstellen.')
  assert.equal(makeT('en')('views.recurring.dateTaken', { date: '1 Dec 2026' }), '1 Dec 2026: created as a draft, not issued — today’s date is reserved for another invoice of this schedule. Issue it from its page with another date.')
})

test('what the server refuses is asked in the same words', () => {
  const issue = readFileSync(join(import.meta.dirname, '..', 'services', 'issue.ts'), 'utf8')
  assert.match(issue, /if \(closedYear\(counterYear, n\.resetYearly, n\.format, year\)\) \{\s+throw numberingRefusal\('MI002'/)
})
