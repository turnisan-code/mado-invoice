// What a field shows has to fit it: on an upright iPad beside the menu, and in the column a client's page gives its form.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const form = (name: string) => readFileSync(join(import.meta.dirname, '../../components/forms', name), 'utf8')

test('„Sprache … Leistung bis“: up to 70rem a date takes two of four columns, from there on all five fields stand in one row', () => {
  // In five columns a date had 76 to 90 px of the 127 it needs, and its year was cut off
  const code = form('DocumentBuilder.tsx')
  const [, columns] = /className=\{`grid (grid-cols-2 [^$]*?) gap-3 \$\{showDetails/.exec(code) ?? assert.fail('the row is gone')
  assert.equal(columns, 'grid-cols-2 sm:grid-cols-4 min-[70rem]:grid-cols-[repeat(2,minmax(0,1fr))_minmax(0,1.4fr)_repeat(2,minmax(0,1fr))]')
  for (const [field, span] of [['tax', 'col-span-2'], ['service-from', 'sm:col-span-2'], ['service-to', 'sm:col-span-2']]) {
    assert.ok(code.includes(`<div className="${span} min-[70rem]:col-span-1 space-y-1.5">\n              <Label htmlFor={\`\${uid}-${field}\`}>`), field)
  }
})

test('the next number stands alone in its field: behind „Wird beim Ausstellen vergeben“ it was cut off at every width', () => {
  assert.match(form('DocumentBuilder.tsx'), /t\(!doc\?\.number && nextNumber \? 'issueChecks\.numberNext' : 'issueChecks\.number'\)[^]{0,400}\{doc\?\.number \?\? \(nextNumber \|\| t\('issueChecks\.numberDraft'\)\)\}/)
})

test('a client\'s fields share a row by the form\'s own width, not the window\'s, and only where both can be read in full', () => {
  const code = form('ClientForm.tsx')
  assert.match(code, /<form [^>]*className="@container /)
  assert.doesNotMatch(code, /sm:grid-cols-2/)
  const limits = [...code.matchAll(/@\[(\d+)rem\]:grid-cols-2/g)].map(m => Number(m[1]) * 16)
  assert.equal(limits.length, 5)
  // „maria.musterfrau@beispiel.at“ needs 213 px at a phone's 16 px letters and 187 at 14 px, beside 22 px of padding and border
  for (const limit of limits) {
    const room = (width: number) => (width >= limit ? (width - 12) / 2 : width) - 22
    // A phone, half an iPad: a new client's form, and the one in the card of a client's page
    for (const window of [375, 390, 402, 430, 440, 507]) for (const width of [window - 32, window - 74]) assert.ok(room(width) >= 213, `${window} px: ${room(width)}`)
    // From 768 px on: a client's page at 1024 and 1280, both on an upright iPad, a new client on a computer
    for (const width of [278, 374, 438, 480, 490, 608]) assert.ok(room(width) >= 187, `${width} px: ${room(width)}`)
  }
})

test('a line\'s unit can be read in full: in the grid, and on a phone, where it shares its half with the quantity', () => {
  const code = form('builder/LineRow.tsx')
  // „pauschal“: 58 px at 14 px beside 28 px of padding, border and arrow; 67 px at a phone's 16 px
  assert.match(code, /return `16px 1fr 70px 88px 90px /)
  const [, left, right] = /grid-cols-\[minmax\(0,(\d+)fr\)_minmax\(0,(\d+)fr\)\] gap-3 linerow:contents/.exec(code) ?? assert.fail('the halves are gone')
  for (const phone of [375, 390, 402, 440]) {
    const halves = phone - 2 * 46 - 12, unit = halves * Number(left) / (Number(left) + Number(right)) - 64 - 6 - 28
    assert.ok(unit >= 67, `${phone} px: ${unit}`)
    assert.ok(halves - unit - 98 - 22 >= 61, `${phone} px: „1.234,56“ needs 61 px of the price's ${halves - unit - 98 - 22}`)
  }
})

test('the dashboard\'s chart is no scaled drawing: on a phone its months and amounts were 5 px high', () => {
  const code = readFileSync(join(import.meta.dirname, '../../components/charts/RevenueChart.tsx'), 'utf8')
  assert.doesNotMatch(code, /<svg|viewBox|fontSize/)
  assert.match(code, /text-\[11px\][^"]*">\{m\.label\}/)
  assert.match(code, /const BARS = 'h-\[max\(7rem,20cqw\)\]'/)
})

test('the client\'s web page: every amount stands at the right edge, with a subtotal and with a long web address', () => {
  const code = readFileSync(join(import.meta.dirname, '../../app/portal/[token]/page.tsx'), 'utf8')
  // A label over the columns a phone hides would open them again there
  const spans = code.split('\n').filter(l => l.includes('colSpan={columns - 1}'))
  assert.equal(spans.length, 1)
  assert.match(spans[0], /className=\{`hidden sm:table-cell /)
  assert.equal(code.match(/\{sumLabel\(/g)?.length, 3)
  // break-words leaves a table's column as wide as its longest word
  const descriptions = code.split('\n').filter(l => l.includes('{item.description}<'))
  assert.equal(descriptions.length, 3)
  for (const l of descriptions) assert.match(l, / wrap-anywhere"/)
})

test('the button for the first reminder says on a phone, too, what it does: its card has room for the words, or a line below', () => {
  const code = (file: string) => readFileSync(join(import.meta.dirname, '../../components/layout', file), 'utf8')
  assert.match(code('ReminderButton.tsx'), /<Bell size=\{14\} aria-hidden="true" \/>\n\s*\{gmailConfigured \? t\('reminders\.sendNext', \{ title: nextTitle \}\)/)
  assert.match(code('InvoicePageClient.tsx'), /<div className="flex flex-wrap [^"]*">\n\s*<h2 [^\n]*\{t\('reminders\.title'\)\}<\/h2>/)
})
