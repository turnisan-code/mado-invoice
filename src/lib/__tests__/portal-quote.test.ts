// The client answers a quote on its page: the badge above changes with the answer, not only on the next visit. A node
// test can't run a .tsx, so its text is checked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'

const portal = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', 'app', 'portal', '[token]', file), 'utf8')

test('an answer that Mado took changes the badge of the quote; one it refused does not', () => {
  const actions = portal('QuoteActions.tsx')
  // Sent once, and only after the server took the answer
  assert.equal(actions.match(/dispatchEvent/g)?.length, 1)
  assert.match(actions, /if \(res\.ok\) \{\s+setAnswer\(action\)\s+window\.dispatchEvent\(new CustomEvent<Action>\(ANSWERED, \{ detail: action \}\)\)\s+\}/)
  // The badge takes the answer as its status and is told in the quote's language
  assert.match(actions, /const answered = \(e: Event\) => setStatus\(\(e as CustomEvent<Action>\)\.detail\)\s+window\.addEventListener\(ANSWERED, answered\)\s+return \(\) => window\.removeEventListener\(ANSWERED, answered\)/)
  assert.match(actions, /<StatusBadge status=\{status\} label=\{makeT\(lang\)\(`status\.\$\{status\}`\)\}/)
  assert.deepEqual((['sent', 'accepted', 'rejected'] as const).map(s => makeT('de')(`status.${s}`)), ['Gesendet', 'Angenommen', 'Abgelehnt'])
  // It stands where the buttons do: a quote that still waits for an answer
  assert.match(portal('page.tsx'), /\{expired\s+\? <StatusBadge status="expired" [^\n]+\s+: doc\.type === 'quote' && doc\.status === 'sent'\s+\? <QuoteBadge lang=\{lang\} \/>/)
})
