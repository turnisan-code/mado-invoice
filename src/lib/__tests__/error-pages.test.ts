// „Erneut versuchen“ on the error pages. Next hands an error page its way to try again by name, and says nothing when
// a page asks for an old name: the button is there and does nothing, as after the update that dropped unstable_retry.
// So every error page takes its props by Next's own type, and the type check fails with the next new name.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..')
const code = (file: string) => readFileSync(join(root, file), 'utf8').replace(/^\s*\/\/.*$/gm, '')

test('every error page tries again with what Next hands it', () => {
  const pages = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => /(^|\/)(global-)?error\.tsx$/.test(f))
  assert.ok(pages.includes('app/global-error.tsx') && pages.includes('app/(app)/error.tsx'), pages.join())
  for (const page of pages) {
    assert.match(code(page), /\(\{ error, retry \}: ErrorPageProps\)/, `${page}: Next's own type`)
    assert.match(code(page), /\bretry=\{retry\}/, `${page}: the button gets Next's retry`)
  }
  assert.match(code('components/layout/RetryButton.tsx'), /ErrorPageProps = Pick<ErrorInfo, 'error' \| 'retry'>/)
})

// Next takes an error page away only for another path: a tap on the menu's link to this one, or Back to another period of
// the report, loaded everything and still showed the error. Run in the browser too
test('a tap on a link to this very page, and Back within it, are a try as well', () => {
  const button = code('components/layout/RetryButton.tsx')
  assert.match(button, /const again = \(\) => \{ if \(window\.location\.pathname === path\) startTransition\(retry\) \}/)
  // Only what Next's link took over, and only a link to this path: any other tap leaves the page alone
  assert.match(button, /e\.defaultPrevented && e\.target instanceof Element \? e\.target\.closest\('a'\) : null\s+if \(link\?\.origin === window\.location\.origin && link\.pathname === path\) again\(\)/)
  for (const what of ["'click', tapped", "'popstate', again"]) for (const way of ['add', 'remove']) assert.ok(button.includes(`window.${way}EventListener(${what})`), `${way} ${what}`)
  // No button that leads where one is
  assert.match(code('app/(app)/error.tsx'), /\{!home && <Link href="\/dashboard"/)
})

test('a receipt can be photographed at the till while the database is down', () => {
  assert.match(code('app/(app)/dashboard/error.tsx'), /<DashboardCamera owner=\{expenseOwnerOf\(\{\}\)\} \/>/)
  assert.match(code('app/(app)/receipts/page.tsx'), /const \{ data: settings, error \} = await [^\n]*\.maybeSingle\(\)\n\s+if \(error\) console\.error\(.*\)\n\s+return <ReceiptsPage owner=\{expenseOwnerOf\(settings \?\? \{\}\)\} \/>/)
})
