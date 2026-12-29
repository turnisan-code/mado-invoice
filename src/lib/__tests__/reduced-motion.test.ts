// With „Bewegung reduzieren“ the grey placeholders stand still and the bar for selected rows is there at once. One rule
// in the style sheet does it, by the classes that move them.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const SRC = path.join(import.meta.dirname, '../..')
const read = (file: string) => readFileSync(path.join(SRC, file), 'utf8')

test('Nothing slides in or pulses with „Bewegung reduzieren“, and spinners go on turning', () => {
  const rule = /@media \(prefers-reduced-motion: reduce\) \{\n([\s\S]*?)\n\}/.exec(read('app/globals.css'))?.[1] ?? ''
  assert.match(rule, /\.animate-pulse \{\s*animation: none;/)
  assert.match(rule, /\.transition-all \{\s*transition: none;/)
  assert.doesNotMatch(rule, /spin|\*/)

  assert.match(read('components/lists/ListParts.tsx'), /aria-label=\{t\('lists\.bulkActions'\)\}[\s\S]{0,120}className=\{`fixed [^`]* transition-all /)
  for (const file of readdirSync(path.join(SRC, 'app'), { recursive: true }).map(String).filter(f => path.basename(f) === 'loading.tsx')) {
    const moving = read(path.join('app', file)).match(/animate-[\w-]+|transition[\w-]*/g) ?? []
    assert.deepEqual(moving.filter(c => c !== 'animate-pulse'), [], file)
  }
})
