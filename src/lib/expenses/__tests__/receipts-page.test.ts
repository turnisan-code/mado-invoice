// Job 2: what the page „Belege“ is made of, as its source says it (the browser's part has no tests of
// its own; what the form fills in and allows is receipt-form.test.ts).
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { de } from '../../i18n/de'
import { en } from '../../i18n/en'

const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'receipts', file), 'utf8')
const count = (text: string, part: string) => text.split(part).length - 1

describe('ReceiptForm', () => {
  const form = read('ReceiptForm.tsx')
  const code = form.replace(/^\s*\/\/.*$/gm, '')
  test('it knows no route and no storage: a cash receipt can have the same form', () => {
    assert.doesNotMatch(code, /fetch\(|createClient|\/api\/|localStorage|indexedDB|supabase/i)
    assert.match(code, /kind: 'card' \| 'cash'/)
  })
  test('every field 44 px high, „Passt“ 48 px and as wide as the form, „Fertig“ under „Mit wem?“', () => {
    assert.match(code, /const FIELD = 'h-11'/)
    const inputs = [...code.matchAll(/<(?:Input|MoneyInput)\b[\s\S]*?\/>/g)].map(m => m[0])
    assert.equal(inputs.length, 7)
    for (const input of inputs) assert.match(input, /className=\{(?:FIELD|`\$\{FIELD\} )/, input)
    assert.match(code, /className="h-12 w-full text-base" disabled=\{busy \|\| !view\.canConfirm\}/)
    assert.match(inputs.find(i => i.includes('values.with'))!, /enterKeyHint="done"/)
  })
  test('chips, rates and the tip offered wait the same second as „Passt“', () => {
    assert.match(code, /const locked = busy \|\| !view\.settled/)
    for (const act of ["set('tip', state.tipOffer)", 'onChange(pickRate(state, r))', 'choose(chip)', "set('rental', !values.rental)"]) {
      const at = code.indexOf(`onClick={() => ${act}}`)
      assert.match(code.slice(code.lastIndexOf('<Button', at), at), /disabled=\{locked\}/, act)
    }
  })
  test('what changes is said to a screen reader in one place, and that place is always there', () => {
    assert.equal(count(code, 'aria-live="polite"'), 1)
    assert.match(code, /<div className=\{status \? '[^']+' : 'sr-only'\}>\s*<p aria-live="polite"/)
  })
  test('amber and grey text has its dark colour', () => {
    for (const cls of code.match(/'[^']*text-(?:neutral|amber)-\d00[^']*'/g) ?? []) assert.match(cls, /dark:text-/, cls)
  })
})

test('the same texts in both languages, each with its placeholders', () => {
  const leaves = (o: object, at = ''): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' ? [`${at}${k} ${v.match(/\{\w+\}/g) ?? ''}`] : leaves(v, `${at}${k}.`)))
  assert.deepEqual(leaves(de.receipts), leaves(en.receipts))
})
