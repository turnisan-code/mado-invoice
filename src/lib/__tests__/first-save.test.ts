// A new document gets its own address with its first save, two seconds after the first letters and while it is still
// being typed in. When the page was keyed by its address, that threw the form away: what was typed next was gone, the
// question „Diese Rechnung ausstellen?“ closed, and an invoice sent by Gmail at once was issued without its mail window.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = join(import.meta.dirname, '../..')
const code = (file: string) => readFileSync(join(src, file), 'utf8').replace(/^\s*\/\/.*$/gm, '')

test('the page is keyed by the page that is shown, not by its address', () => {
  // The case it is about: the first save changes the address and nothing else
  assert.match(code('components/forms/builder/useDocumentForm.ts'), /window\.history\.replaceState\(null, '', `\/\$\{PATHS\[type\]\}\/\$\{id\}`\)/)
  assert.match(code('components/layout/PageTransition.tsx'), /const page = useSelectedLayoutSegments\(\)\.join\('\/'\)\n[\s\S]*<div key=\{page\} /)
})

test('nothing else is keyed by the address', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx'))
  assert.ok(files.includes('components/layout/PageTransition.tsx') && files.length > 100)
  for (const file of files) {
    const text = code(file)
    for (const [, name] of text.matchAll(/const (\w+) = usePathname\(\)/g)) assert.doesNotMatch(text, new RegExp(`key=\\{[^}]*\\b${name}\\b`), file)
    assert.doesNotMatch(text, /key=\{[^}]*(usePathname\(\)|location\.pathname)/, file)
  }
})
