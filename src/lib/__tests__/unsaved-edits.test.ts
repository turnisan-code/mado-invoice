// The buttons beside the editor that take the document from the database. What was typed in the last two seconds still
// waits for the autosave, so each has it saved first and does nothing when that fails: the copy would lack it unsaid.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FLUSH_EDITS_EVENT, flushPendingEdits, type FlushEditsDetail } from '../issued-pdf'
import { ANSWER_MS } from '../utils/button-lock'

const READS = {
  'components/layout/DuplicateDocumentButton.tsx': 'await duplicateDocument(',
  'components/layout/ConvertDocumentButton.tsx': 'await fetch(',
  'components/layout/EInvoiceButton.tsx': ".from('documents')",
  'app/(app)/quotes/[id]/AdvanceInvoiceButton.tsx': 'await fetch(',
  // The e-invoice of an email
  'components/forms/DocumentBuilder.tsx': "await fetch('/api/gmail/send'",
}

test('a document is copied, turned into another, exported or sent as an e-invoice only with the last edits saved', () => {
  for (const [file, read] of Object.entries(READS)) {
    const code = readFileSync(join(import.meta.dirname, '../..', file), 'utf8')
    const saved = code.search(/!\(await flushPendingEdits\([\w.]+\)\)\) \{\s*toast\.error\(t\('messages\.unsavedEdits'\)\)/)
    assert.ok(saved > 0, `${file}: saves what was typed, and says when it can't`)
    assert.match(code.slice(saved).split(read)[0], /\breturn\b/, `${file}: and stops there`)
    assert.ok(code.indexOf(read) > saved, `${file}: before it reads`)
  }
})

test('a save that never ends is waited for no longer than any other answer: the button is locked meanwhile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = Object.assign(globalThis, { window: new EventTarget() }).window
  let pending: Promise<unknown> = Promise.resolve()
  page.addEventListener(FLUSH_EDITS_EVENT, e => (e as CustomEvent<FlushEditsDetail>).detail.waitUntil(pending))
  assert.equal(await flushPendingEdits('d1'), true)
  pending = Promise.reject(new Error('Pending edits not saved'))
  assert.equal(await flushPendingEdits('d1'), false)
  pending = new Promise(() => {})
  let answer: boolean | undefined
  void flushPendingEdits('d1').then(saved => { answer = saved })
  t.mock.timers.tick(ANSWER_MS - 1)
  await new Promise(setImmediate)
  assert.equal(answer, undefined)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  assert.equal(answer, false)
})
