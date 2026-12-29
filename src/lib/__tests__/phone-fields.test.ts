// Fields on the iPhone: a list's search says „Suchen“ and closes the keyboard, a list of addresses doesn't start with a
// capital, no field has letters under 16 px, at which Safari zooms the page when it is tapped, and an amount or a
// percentage takes a comma, which a field of the type „number“ throws away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '../..')
const files = ['app', 'components'].flatMap(d => readdirSync(join(root, d), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx')).map(f => join(d, f)))
const sources = files.map(f => [f, readFileSync(join(root, f), 'utf8')] as const)

test('every search field is the one that closes the keyboard', () => {
  assert.deepEqual(sources.filter(([, code]) => /type="search"/.test(code)).map(([f]) => f), ['components/ui/SearchInput.tsx'])
  assert.ok(sources.filter(([, code]) => code.includes('<SearchInput')).length >= 7)
  assert.match(sources.find(([f]) => f.endsWith('SearchInput.tsx'))![1], /enterKeyHint="search" onKeyDown=\{e => \{ if \(e\.key === 'Enter' && window\.matchMedia\('\(pointer: coarse\)'\)\.matches\) e\.currentTarget\.blur\(\) \}\}/)
})

test('a field for several addresses starts without a capital', () => {
  const lists = sources.flatMap(([f, code]) => (code.match(/<(?:input|Input)\b[^>]*?inputMode="email"[\s\S]*?\/>/g) ?? []).filter(tag => !/type="email"/.test(tag)).map(tag => [f, tag] as const))
  assert.equal(lists.length, 3)
  for (const [f, tag] of lists) assert.match(tag, /autoCapitalize="none"/, f)
})

test('no field is given letters under 16 px on a phone', () => {
  for (const [f, code] of sources) for (const line of code.split('\n')) {
    if (/\b(fieldClass|controlClass|inputClass|fieldCls|inputCls|searchClass)\b/.test(line)) assert.doesNotMatch(line, /[ '"`]text-(xs|sm)\b/, `${f}: ${line.trim().slice(0, 120)}`)
  }
})

test('no field for an amount or a percentage is one of the type number', () => {
  assert.deepEqual(sources.filter(([, code]) => /type(=|: )["']number["']/.test(code)).map(([f]) => f), [])
})
