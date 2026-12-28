// What the status menu says before a step that is hard or impossible to take back
// (components/layout/DocumentStatusBar.tsx), against the rules of lib/status.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { canTransition, DOCUMENT_STATUSES } from '@/lib/status'
import type { DocumentType } from '@/types'

test('before cancelling it says that this cannot be undone, before rejecting a quote that it is hard to', () => {
  for (const type of Object.keys(DOCUMENT_STATUSES) as DocumentType[]) {
    for (const to of DOCUMENT_STATUSES[type]) assert.equal(canTransition(type, 'cancelled', to), false, `${type}: cancelled → ${to}`)
  }
  assert.equal(canTransition('quote', 'rejected', 'accepted'), true)

  const menu = readFileSync(join(import.meta.dirname, '..', '..', 'components/layout/DocumentStatusBar.tsx'), 'utf8')
  assert.match(menu, /if \(DESTRUCTIVE\.has\(s\)\) parts\.push\(t\(s === 'cancelled' \? 'documents\.cannotUndo' : 'statusBar\.confirmDestructive'\)\)/)
  // An issued invoice's Storno keeps its own words
  assert.match(menu, /const confirmText = \(s: string\) => \{\s*if \(createsStorno\(s\)\) return t\('statusBar\.confirmStorno'/)
  assert.equal(makeT('de')('documents.cannotUndo'), 'Das kann nicht rückgängig gemacht werden.')
})
