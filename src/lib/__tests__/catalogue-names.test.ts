// A catalogue item needs a name in one language: without one it is a blank row in the catalogue, and picked for a line
// it empties the line's text. The catalogue page and the small form under a line both ask before they save.
// Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { draftNames } from '../utils/catalogue'

test('an item without a name in either language is no item; one name stands for both', () => {
  for (const none of [{}, { name_de: '', name_en: '' }, { name_de: '  ', name_en: '\t' }, { name_de: null, name_en: null }]) assert.equal(draftNames(none), null, JSON.stringify(none))
  assert.deepEqual(draftNames({ name_de: ' Mischung ', name_en: '' }), { name_de: 'Mischung', name_en: 'Mischung' })
  assert.deepEqual(draftNames({ name_de: ' ', name_en: 'Mixing' }), { name_de: 'Mixing', name_en: 'Mixing' })
  assert.deepEqual(draftNames({ name_de: 'Mischung', name_en: 'Mixing' }), { name_de: 'Mischung', name_en: 'Mixing' })
})

const forms = join(import.meta.dirname, '../../components/forms')

test('both forms refuse to save a nameless item and say so', () => {
  for (const [file, name] of [['builder/CatalogueField.tsx', 'createItem'], ['CatalogueManager.tsx', 'addItem'], ['CatalogueManager.tsx', 'saveEdit']] as const) {
    const code = readFileSync(join(forms, file), 'utf8')
    const start = code.indexOf(`async function ${name}()`)
    assert.ok(start > 0, `${file}: ${name}`)
    const before = code.slice(start, code.indexOf('.from(', start))
    assert.match(before, /const names = draftNames\(\w+\)\n\s*if \(!names\) \{[^}]*\breturn \}/, `${file} ${name}: asks before it writes`)
    // The names saved are the checked ones, never the typed ones beside them
    assert.doesNotMatch(before, /name_(de|en):/, `${file} ${name}`)
    assert.ok(code.includes("t('catalogue.nameRequired')"), `${file}: the message`)
  }
})

test('the small form asks for a name only after a try to save, and no longer once it is opened again', () => {
  const code = readFileSync(join(forms, 'builder/CatalogueField.tsx'), 'utf8')
  assert.match(code, /const noName = nameMissing && !draftNames\(draft\)\n/)
  assert.match(code, /\{noName && <p [^>]*role="alert"[^>]*>\{t\('catalogue\.nameRequired'\)\}<\/p>\}/)
  assert.match(code, /function startAdding\(\) \{\n\s*setAdding\(true\)\n\s*setNameMissing\(false\)\n\s*\}/)
  // A section of spaces only is none
  assert.match(code, /category: draft\.category\.trim\(\) \|\| null,/)
})

test('a second tap while a new item is being saved does not save it twice', () => {
  for (const [file, name] of [['builder/CatalogueField.tsx', 'createItem'], ['CatalogueManager.tsx', 'addItem']] as const) {
    const code = readFileSync(join(forms, file), 'utf8'), start = code.indexOf(`async function ${name}()`)
    const body = code.slice(start, code.indexOf('toast.success(', start))
    assert.match(body, /if \((\w+)\.current\) return\n\s*\1\.current = true\n[\s\S]*\.insert\(payload\)\.select\(\)\.single\(\)\n\s*\1\.current = false\n/, `${file} ${name}`)
  }
})
