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
