// The form's row „Sprache … Leistung bis“ on an upright iPad: in five columns a date had 76 to 90 px of the 127 it
// needs there, and its year was cut off.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

test('up to 70rem a date takes two of four columns, from there on all five fields stand in one row', () => {
  const form = readFileSync(join(import.meta.dirname, '../../components/forms/DocumentBuilder.tsx'), 'utf8')
  const [, columns] = /className=\{`grid (grid-cols-2 [^$]*?) gap-3 \$\{showDetails/.exec(form) ?? assert.fail('the row is gone')
  assert.equal(columns, 'grid-cols-2 sm:grid-cols-4 min-[70rem]:grid-cols-[repeat(2,minmax(0,1fr))_minmax(0,1.4fr)_repeat(2,minmax(0,1fr))]')
  for (const [field, span] of [['tax', 'col-span-2'], ['service-from', 'sm:col-span-2'], ['service-to', 'sm:col-span-2']]) {
    assert.ok(form.includes(`<div className="${span} min-[70rem]:col-span-1 space-y-1.5">\n              <Label htmlFor={\`\${uid}-${field}\`}>`), field)
  }
})
