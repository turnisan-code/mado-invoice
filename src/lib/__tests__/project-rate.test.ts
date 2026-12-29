// A project's hourly rate raised in January, while December's hours aren't billed yet: they are billed at the new
// rate too. The dialog says so, with the hours it concerns, once the rate in it differs from the project's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { entryAmount, minutesAtProjectRate } from '@/lib/projects'

const entry = (minutes: number, patch: { rate?: number | null; billable?: boolean; invoiced_document_id?: string | null; billed_rate?: number | null } = {}) =>
  ({ minutes, rate: null, billable: true, invoiced_document_id: null, billed_rate: null, ...patch })

test('the hours the sentence names are the ones a new rate changes', () => {
  const entries = [
    entry(120), entry(60), entry(45, { rate: 150 }), entry(30, { rate: 0 }), entry(15, { billable: false }),
    entry(90, { invoiced_document_id: 'r1', billed_rate: 100 }),
  ]
  assert.equal(minutesAtProjectRate(entries), 180)
  const changed = entries.filter(e => e.billable && entryAmount(e, { hourly_rate: 100 }) !== entryAmount(e, { hourly_rate: 120 }))
  assert.equal(changed.reduce((sum, e) => sum + e.minutes, 0), 180)
  assert.equal(minutesAtProjectRate([]), 0)
})

test('the dialog says it when the rate is changed, not when it is set for the first time', () => {
  const code = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', 'components', 'projects', file), 'utf8')
  assert.match(code('ProjectDialog.tsx'), /const repriced = openMinutes > 0 && project\?\.hourly_rate != null && values\.hourly_rate !== project\.hourly_rate/)
  assert.match(code('ProjectDialog.tsx'), /wrong\.mark\('hourly_rate', repriced \? (`\$\{id\}-repriced`) : undefined\)[^\n]*\n[^\n]*\n\s*\{repriced && <p id=\{\1\} [^>]*>\{t\('projects\.form\.rateRepriced', \{ hours: /)
  assert.match(code('ProjectDetail.tsx'), /<ProjectDialog project=\{project\}[^>]* openMinutes=\{minutesAtProjectRate\(entries\)\}/)
  assert.deepEqual((['de', 'en'] as const).map(lang => makeT(lang)('projects.form.rateRepriced', { hours: '3:00 h' })),
    ['Gilt auch für die noch nicht verrechneten 3:00 h ohne eigenen Satz.', 'Also applies to the 3:00 h not billed yet that have no rate of their own.'])
})
