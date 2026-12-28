// What issuing points out and never refuses: the rule (lib/utils/issue-checks.ts) and every place that asks
// before a number is taken — the issue dialog of the editor and the status menu, the lists' bulk dialog, and
// what Claude prepares for approval. The components and the PDF renderer behind Claude's actions do not load
// here, so those are read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { dueBeforeDate } from '@/lib/utils/issue-checks'

const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', file), 'utf8')

test('a due date before the document\'s own date is pointed out', () => {
  for (const [name, type, date, due, early] of [
    ['the year mistyped', 'invoice', '2026-12-28', '2026-01-11', true],
    ['the day before', 'invoice', '2026-12-28', '2026-12-27', true],
    ['due at once', 'invoice', '2026-12-28', '2026-12-28', false],
    ['an ordinary one', 'invoice', '2026-12-28', '2027-01-11', false],
    ['none typed: the terms fill it in', 'invoice', '2026-12-28', null, false],
    ['a quote valid until before its date', 'quote', '2026-12-28', '2026-01-11', true],
    ['an ordinary quote', 'quote', '2026-12-28', '2027-01-27', false],
    ['a credit note has none', 'credit_note', '2026-12-28', '2026-01-11', false],
  ] as const) assert.equal(dueBeforeDate(type, date, due), early, name)
})

test('it is said wherever issuing asks, about the dates the document gets', () => {
  const dialog = read('components/forms/builder/IssueDialog.tsx')
  // Issued with today's date the due date is counted anew
  assert.match(dialog, /earlyDue = !redated && dueBeforeDate\(type, draftDate, draftDue\) \? draftDue : null/)
  assert.match(dialog, /\{earlyDue && \(\s*<p role="alert"[^>]*>\s*\{t\(type === 'quote' \? 'issueChecks\.validBeforeDate' : 'issueChecks\.dueBeforeDate'/)
  // Not of an emptied date: it becomes today's, and a due date that follows the terms comes along
  assert.match(read('components/forms/DocumentBuilder.tsx'), /draftDue=\{\(date && dueDate\) \|\| null\}/)
  const menu = read('components/layout/DocumentStatusBar.tsx')
  assert.match(menu, /\.select\('date, due_date, /)
  assert.match(menu, /draftDue: d\.due_date,/)
  assert.match(menu, /draftDue=\{issue\?\.draftDue \?\? null\}/)
  const bulk = read('components/lists/BulkIssue.tsx')
  assert.match(bulk, /dueBefore = drafts\.filter\(d => issuedOn\(d\) === d\.date && dueBeforeDate\(type, d\.date, d\.due_date\)\)/)
  assert.match(bulk, /\{dueBefore\.length > 0 && \(\s*<p role="alert"/)
  assert.match(read('lib/services/issue.ts'), /due_before_date: dueBeforeDate\(d\.type, plan\.date, plan\.due\)/)
  assert.match(read('lib/mcp/actions/issue.ts'), /if \(d\.due_before_date && d\.due_date\) \{\s*out\.push\(notice\(d\.type === 'quote' \? 'mcp\.approve\.notices\.validBeforeDate' : 'mcp\.approve\.notices\.dueBeforeDate'/)

  const t = makeT('de'), vars = { number: 'RE-2026-0043', due: '11.01.2026', date: '28.12.2026', clients: 'Beispiel GmbH' }
  assert.deepEqual([t('issueChecks.dueBeforeDate', vars), t('issueChecks.validBeforeDate', vars), t('views.bulkIssue.dueBefore', vars), t('mcp.approve.notices.dueBeforeDate', vars)], [
    'Das Fälligkeitsdatum 11.01.2026 liegt vor dem Rechnungsdatum. Trotzdem ausstellen?',
    '„Gültig bis 11.01.2026“ liegt vor dem Angebotsdatum. Trotzdem ausstellen?',
    'Fälligkeitsdatum vor dem Rechnungsdatum: Beispiel GmbH',
    'RE-2026-0043: Das Fälligkeitsdatum 11.01.2026 liegt vor dem Rechnungsdatum 28.12.2026.',
  ])
})
