// The card receipts on the phone's dashboard: the numbers, the one line on what this phone still has, and
// what a desktop never loads.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { counts, onPhone } from '@/components/receipts/dashboard-line'
import { LOST, UNREAD } from '@/components/receipts/saves'

type Groups = Parameters<typeof counts>[3]
const row = (o: object = {}) => ({ path: 'p', item: { line: null, load_failed: false }, ...o }) as unknown as Groups['check'][number]
const data = (o: object = {}) => ({ items: [], switch_from: '2026-11-17', newest_booked_on: null, reader: true, ...o }) as unknown as Parameters<typeof counts>[0]
const match = { pairs: [], open: [], lines: {} } as unknown as Parameters<typeof counts>[2]
const local = (o: object = {}) => ({ path: 'p', upload: 'ok', unsent: null, saving: false, sending: null, failed: null, gone: false, safe: true, ...o }) as unknown as Parameters<typeof onPhone>[0][number]

describe('„2 prüfen · 3 warten“', () => {
  const groups: Groups = { check: [row(), row()], waiting: [row()] }
  test('as „Belege“ lists them; what is no longer in the inbox is to be checked', () => assert.deepEqual(counts(data(), false, match, groups, [local({ gone: true })]), { check: 3, waiting: 1 }))
  test('no number while the list or the match is missing', () => {
    assert.equal(counts(null, false, match, groups, []), null)
    assert.equal(counts(data(), true, match, groups, []), null)
    assert.equal(counts(data(), false, null, groups, []), null)
  })
  test('without a switch-over date, or with nothing to match, the list alone says it', () => {
    assert.deepEqual(counts(data({ switch_from: null }), false, null, groups, []), { check: 2, waiting: 1 })
    assert.deepEqual(counts(data(), false, null, { check: [], waiting: [row({ item: null }), row({ item: { line: { id: 'l' }, load_failed: false } })] }, []), { check: 0, waiting: 2 })
  })
})

describe('what this phone still has', () => {
  const say = (l: ReturnType<typeof local>[], out = false) => { const a = onPhone(l, out); return a && `${a.say} ${a.count}` }
  test('nothing, or only an entry whose photo is no longer there (one to check): no line', () => assert.equal(say([local(), local({ gone: true, unsent: {}, sending: {} })]), null))
  test('stored and no network', () => assert.equal(say([local({ upload: 'offline' }), local({ upload: 'offline' })]), 'stored 2'))
  test('not stored: the paper is kept, also when signed out', () => {
    assert.equal(say([local({ upload: 'offline', safe: false }), local({ upload: 'offline' })]), 'keep 1')
    assert.equal(say([local({ upload: 'auth', safe: false }), local({ upload: 'auth' })], true), 'keep 1')
  })
  test('on its way: „Am Handy gesichert“ only if all of it is', () => {
    assert.equal(say([local({ upload: 'running' }), local({ upload: 'running', safe: false })]), 'uploading 2')
    assert.equal(say([local({ upload: 'running' }), local({ sending: {}, saving: true })]), 'storedUp 2')
  })
  test('refused by the server comes before what goes by itself', () => assert.deepEqual(onPhone([local({ upload: 'offline' }), local({ path: 'q', upload: { error: 'zu gross' } })], false), { say: 'failed', count: 1, paths: ['q'] }))
  test('one that is missing is not sent again, one refused is not taken again: never in one number, and first what has a button here', () => {
    const lost = local({ path: 'l', upload: LOST, safe: false }), refused = local({ path: 'r', upload: { error: 'zu gross' } })
    for (const both of [[lost, refused], [refused, lost]]) assert.deepEqual(onPhone(both, false), { say: 'failed', count: 1, paths: ['r'] })
    assert.deepEqual(onPhone([lost, local({ upload: 'offline' })], false), { say: 'lostOne', count: 1, paths: ['l'] })
  })
  test('stored, but not to be read just now: the reason and „Erneut versuchen“, as on „Belege“', () => assert.equal(say([local({ upload: UNREAD })]), 'failed 1'))
  test('an entry the server refused, or that is only in this page without network, is not on its way: „Belege“ says so', () => {
    const sending = { entry: {}, base: null }
    assert.equal(say([local({ unsent: sending, sending, failed: { error: 'kaputt' } })]), null)
    assert.equal(say([local({ unsent: sending, sending, failed: 'offline', safe: false })]), null)
    assert.equal(say([local({ unsent: sending, sending, failed: 'offline' })]), 'stored 1')
  })
  test('signed out', () => assert.equal(say([local({ upload: 'auth' })], true), 'storedAuth 1'))
  test('a change that waits for „Passt“ is not waiting for the network', () => assert.equal(say([local({ unsent: {} })]), null))
})

const src = (...p: string[]) => readFileSync(join(import.meta.dirname, '..', '..', '..', ...p), 'utf8').replace(/^\s*\/\/.*$/gm, '')
describe('the dashboard', () => {
  const shell = src('components', 'receipts', 'DashboardCamera.tsx'), part = src('components', 'receipts', 'DashboardReceipts.tsx'), page = src('app', '(app)', 'dashboard', 'page.tsx')
  const hook = src('components', 'receipts', 'useReceipts.tsx')
  test('a desktop never asks for the receipts’ code: loaded in one place, behind the width', () => {
    assert.equal(shell.split("import('./DashboardReceipts')").length - 1, 1)
    assert.match(shell, /matchMedia\('\(min-width: 48rem\)'\)/)
    assert.match(shell, /if \(!wide\.matches\) \{ load\(\)/)
    assert.match(shell, /className="space-y-1 md:hidden"/)
    // Type imports are gone from the bundle; anything else would bring the part along
    for (const line of [...shell.split('\n'), ...page.split('\n')]) assert.doesNotMatch(line, /^import (?!type ).*(DashboardReceipts|useReceipts|requests|saves|ReceiptSheet|words)'/, line)
    for (const line of [...src('components', 'receipts', 'ReceiptCamera.tsx').split('\n'), ...src('components', 'receipts', 'camera-mark.ts').split('\n')]) assert.doesNotMatch(line, /^import (?!type ).*(useReceipts|requests|saves|words|drop-match)'/, line)
  })
  test('code that did not come is asked for again: on the network’s return, with the next photo, by the owner', () => {
    assert.match(shell, /, \(\) => setFailed\(true\)\)/)
    assert.match(shell, /window\.addEventListener\('online', load\)/)
    assert.match(shell, /if \(failed\) load\(\)/)
    assert.match(shell, /failed && again\('messages\.network', load\)/)
  })
  test('an error in the receipts leaves the dashboard standing, and has a button', () => {
    assert.match(shell, /const Guarded = catchError\(/)
    assert.match(shell, /<Guarded broken=\{reset => <>\{again\('messages\.generic', reset\)\}<ReceiptsLink \/><\/>\}>\s+<Part /)
  })
  test('nothing is attached here, no line is offered and no reading of other photos is started', () => {
    assert.doesNotMatch(part, /attach\(|attach:|onPick/)
    assert.match(part, /readAll: false/)
    assert.match(hook, /if \(!out\.reader \|\| !readAll\) return/)
    // „Mehrere Abbuchungen passen“ without „Zeile wählen“ would lead nowhere
    assert.match(hook, /hint: \(attach && openRow\?\.hint\) \?\? \(changed \? 'changed' : null\)/)
    assert.match(hook, /\.\.\.\(attach && \{ lineIds: /)
  })
  test('a photo taken before the code was there outlives a change of page, and is taken once', () => {
    assert.match(src('components', 'receipts', 'camera-mark.ts'), /^export const box: /m)
    assert.doesNotMatch(shell, /\bbox = /)
    assert.match(shell, /useState\(\(\) => box\.length\)/)
    assert.match(hook, /for \(let x = box\.shift\(\); x; x = box\.shift\(\)\) void taker\.current\(x\.files, x\.from\)\.then\(x\.done\)\s+\}, \[came\]\)/)
  })
  test('back on the page the list is asked for again after a minute, at once if it was not had', () => {
    assert.match(part, /every: FRESH_MS/)
    assert.match(hook, /if \(isFailed\(out\)\) \{\s+if \(mine !== loads\.current\) return\s+asked\.current = 0\n/)
  })
  test('„Gespeichert ✓“ only for what the server has: not for one it refused or that another tab discarded', () => {
    assert.match(part, /const there = \(path: string\) => \{ const l = photos\.find\(path\); return !!l && l\.upload === 'ok' && !l\.sending \}/)
    assert.match(part, /if \(before\.length && !here && !form && before\.every\(there\) && !refused\) toast\.success\(/)
    // Nor „noch nicht gebucht“ of one being booked: its own toast says how that ended
    assert.match(part, /waited\.current = here && !form \? here\.paths\.filter\(p => !till\.running\(p\)\) : \[\]/)
    assert.match(hook, /\.then\(out => \{ if \(isDone\(out\) && alive\.current\) onSaved\?\.\(\); return out \}\)/)
  })
  test('… and never in place of an error still to be read: „Nicht gelöscht“ stays when what was typed goes up right after it', () => {
    assert.match(part, /const refused = toast\.getToasts\(\)\.some\(x => x\.id === 'receipts' && 'type' in x && x\.type === 'error'\)/)
    assert.match(hook, /if \(out !== 'ok' && alive\.current\) say\(out\)/)
    assert.match(hook, /toast\.error\(words\(f\), \{ id: 'receipts' \}\)/)
  })
  test('signing in leads back to the page it was asked for on, and its form says where „‹“ leads', () => {
    assert.match(hook, /href=\{`\/login\?next=\$\{page\}`\}/)
    assert.match(part, /page: '\/dashboard'/)
    assert.match(part, /back=\{t\('nav\.dashboard'\)\}/)
  })
  test('the inputs stay in the page while signed out, as on „Belege“', () => assert.match(shell, /\n\s+<ReceiptCamera onTake=\{\w+\} hidden=\{signedOut\} \/>/))
  test('the place is kept while the page loads', () => assert.match(src('app', '(app)', 'dashboard', 'loading.tsx'), /md:hidden/))
})
