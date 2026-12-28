// Dialogs one types in, e.g. an email rewritten before it goes out: a tap beside them, often only meant to put the
// phone's keyboard away, or Escape threw the text away. Once something was typed, only a button closes them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '../..')
const files = ['app', 'components'].flatMap(d => readdirSync(join(root, d), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx')).map(f => join(d, f)))
const sources = files.map(f => [f, readFileSync(join(root, f), 'utf8')] as const)
const SHELL = 'components/ui/ConfirmDialog.tsx'
const shell = sources.find(([f]) => f === SHELL)![1]

test('Escape and a tap beside a dialog leave it open once something was typed', () => {
  assert.equal((shell.match(/if \((?:e\.target === e\.currentTarget && )?!busy && !typed\.current\) onClose\(\)/g) ?? []).length, 2)
  assert.equal((shell.match(/\bonClose\(\)/g) ?? []).length, 2, 'no third way out')
  // From the first letter, and anew each time it opens; a tick or a choice alone changes nothing
  assert.match(shell, /if \(!open\) return\s+typed\.current = false/)
  assert.match(shell, /onInput=\{e => \{ if \(!keepsTyped && \(e\.target as Element\)\.matches\(TYPED\)\) typed\.current = true \}\}/)
  assert.match(shell, /TYPED = 'textarea, input:not\(\[type="checkbox"\], \[type="radio"\]\)'/)
})

test('the form of a receipt closes all the same: its page keeps what was typed', () => {
  assert.deepEqual(sources.filter(([, code]) => /\bkeepsTyped\b/.test(code)).map(([f]) => f).sort(), ['components/receipts/ReceiptSheet.tsx', SHELL])
})

test('every dialog has a button that closes it, the only way out after typing', () => {
  const dialogs = sources.flatMap(([f, code]) => (code.match(/<Dialog\b[\s\S]*?<\/Dialog>/g) ?? []).map(d => [f, d] as const))
  assert.ok(dialogs.length > 10, String(dialogs.length))
  for (const [f, dialog] of dialogs) assert.match(dialog, /t\('(?:common|dialogs)\.(?:cancel|close)'\)/, f)
})
