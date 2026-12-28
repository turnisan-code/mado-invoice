// The buttons beside the editor that take the document from the database. What was typed in the last two seconds still
// waits for the autosave, so each has it saved first and does nothing when that fails: the copy would lack it unsaid.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const READS = {
  'components/layout/DuplicateDocumentButton.tsx': 'await duplicateDocument(',
  'components/layout/ConvertDocumentButton.tsx': 'await fetch(',
  'components/layout/EInvoiceButton.tsx': ".from('documents')",
  'app/(app)/quotes/[id]/AdvanceInvoiceButton.tsx': 'await fetch(',
}

test('a document is copied, turned into another or exported only with the last edits saved', () => {
  for (const [file, read] of Object.entries(READS)) {
    const code = readFileSync(join(import.meta.dirname, '../..', file), 'utf8')
    const saved = code.search(/if \(!\(await flushPendingEdits\(\w+\)\)\) \{\s*toast\.error\(t\('messages\.unsavedEdits'\)\)/)
    assert.ok(saved > 0, `${file}: saves what was typed, and says when it can't`)
    assert.match(code.slice(saved).split(read)[0], /\breturn\b/, `${file}: and stops there`)
    assert.ok(code.indexOf(read) > saved, `${file}: before it reads`)
  }
})
