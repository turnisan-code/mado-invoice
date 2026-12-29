// The grey placeholder shown while a page loads stands where the page will stand, so that nothing jumps. Next shows a
// folder's loading.tsx for every page below it too, and a link opened from elsewhere brings along the first one on the
// way: a list with pages below keeps its own in a group, (list).
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const APP = path.join(import.meta.dirname, '../../app/(app)')
const read = (file: string) => readFileSync(file, 'utf8')
// How wide the page is; its left edge follows from that. A placeholder can be another one's by name.
function column(file: string): string | undefined {
  const from = /^export \{ default \} from '(\..+)'$/m.exec(read(file))?.[1]
  return from ? column(path.join(path.dirname(file), `${from}.tsx`)) : /max-w-(\w+) mx-auto/.exec(read(file))?.[1]
}

test('On the way to a page there is one placeholder, as wide as the page', () => {
  const wrong: string[] = [], seen: string[] = []
  for (const page of readdirSync(APP, { recursive: true }).map(String).filter(f => path.basename(f) === 'page.tsx')) {
    const own = column(path.join(APP, page)), folders = path.dirname(page).split(path.sep)
    if (!own) continue
    const placeholders = folders.map((_, i) => path.join(APP, ...folders.slice(0, i + 1), 'loading.tsx')).filter(f => existsSync(f))
    if (/^(new|\[id\])$/.test(folders.at(-1)!) && !placeholders.length) wrong.push(`${page}: none`)
    if (placeholders.length > 1) wrong.push(`${page}: another page's first, ${path.relative(APP, placeholders[0])}`)
    for (const p of placeholders) if (column(p) !== own) wrong.push(`${page}: ${own}, but ${path.relative(APP, p)}: ${column(p)}`)
    seen.push(page)
  }
  assert.deepEqual(wrong, [])
  assert.ok(seen.length > 15, `only ${seen.length} pages compared`)
})
