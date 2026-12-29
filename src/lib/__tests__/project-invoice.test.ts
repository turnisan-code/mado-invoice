// The window that puts a project's unbilled entries on an invoice, opened while the page still loads a time just saved:
// it used to tick only the rows it opened with, so the new time came in without a tick and stayed off the invoice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ticked, toggleTick, type Ticks } from '@/lib/projects'

test('a row that comes while the window is open is ticked like the rest, after „Keine auswählen“ it is not', () => {
  const chosen = (ticks: Ticks, ...ids: string[]) => ids.filter(id => ticked(ticks, id))
  // As it opens, with one row taken out and with it put back
  const all: Ticks = { all: true, but: new Set() }
  assert.deepEqual(chosen(all, 'a', 'b', 'new'), ['a', 'b', 'new'])
  assert.deepEqual(chosen(toggleTick(all, 'a'), 'a', 'b', 'new'), ['b', 'new'])
  assert.deepEqual(chosen(toggleTick(toggleTick(all, 'a'), 'a'), 'a', 'b', 'new'), ['a', 'b', 'new'])
  // After „Keine auswählen“ only what the owner ticks is billed
  const none: Ticks = { all: false, but: new Set() }
  assert.deepEqual(chosen(none, 'a', 'b', 'new'), [])
  assert.deepEqual(chosen(toggleTick(none, 'b'), 'a', 'b', 'new'), ['b'])
})

test('the window keeps its ticks that way, for hours and expenses', () => {
  const code = readFileSync(join(import.meta.dirname, '../../components/projects/InvoiceUnbilledDialog.tsx'), 'utf8')
  assert.match(code, /useState<Ticks>\(\{ all: true, but: new Set\(\) \}\)/)
  assert.match(code, /setTicks\(\{ all: !allSelected, but: new Set\(\) \}\)/)
  for (const [rows, row] of [['entries', 'e'], ['expenses', 'x']]) {
    assert.ok(code.includes(`${rows}.filter(${row} => ticked(ticks, ${row}.id))`), rows)
    assert.ok(code.includes(`checked={ticked(ticks, ${row}.id)} onChange={() => setTicks(s => toggleTick(s, ${row}.id))}`), rows)
  }
})

test('a row that comes once the invoice is being made is not ticked: it is not on it', () => {
  const code = readFileSync(join(import.meta.dirname, '../../components/projects/InvoiceUnbilledDialog.tsx'), 'utf8')
  const create = code.slice(code.indexOf('async function create()'), code.indexOf('router.push('))
  // Ticked are the rows the request names, and no others. When it failed, rows that come are ticked as before
  assert.match(create, /setCreating\(true\)\n(?:\s*\/\/.*\n)?\s*setTicks\(\{ all: false, but: new Set\(\[\.\.\.chosenEntries, \.\.\.chosenExpenses\]\.map\(row => row\.id\)\) \}\)\n\s*const res = await fetch/)
  assert.match(create, /timeEntryIds: chosenEntries\.map\(e => e\.id\), expenseIds: chosenExpenses\.map\(x => x\.id\)/)
  assert.match(create, /setCreating\(false\)\n\s*setTicks\(ticks\)\n/)
})
