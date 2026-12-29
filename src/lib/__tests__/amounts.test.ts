// Amounts, percentages and quantities as they are typed: with a comma or a point, grouped or not. A slip of the finger is
// no number, so the field marks it and keeps the last one that was, instead of a value ten or a hundred times as large.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseLocaleNumber } from '@/lib/utils/number'

const read = (typed: Record<string, number | null>) => assert.deepEqual(Object.fromEntries(Object.keys(typed).map(t => [t, parseLocaleNumber(t)])), typed)

test('comma or point, grouped or not, Austrian or English', () => {
  read({ '12,5': 12.5, '12.5': 12.5, '12,': 12, ',5': 0.5, '1.234,56': 1234.56, '1,234.56': 1234.56, '1.234,': 1234, '1.234.567,89': 1234567.89, '-1.234,56': -1234.56, '€ 1 234,56': 1234.56, '-3': -3 })
  read({ '1.500': 1500, '12.500': 12500, '1.234.567': 1234567, '1,234,567': 1234567, '1,500': 1.5 })
})

test('a separator hit twice in a row counts once, not as no number: the field would keep the 12 of „12,,50“', () => {
  read({ '12,,50': 12.5, '7,,5': 7.5, '12..50': 12.5, '12.,50': 12.5, '1.234..567': 1234567 })
})

test('digits not in groups of three are no number', () => {
  read({ '12,50,': null, '12,5,': null, '1,234,56': null, '1.23,45,6': null, '1.234.56': null })
})

test('a point after a zero is a decimal one: 0.250 hours are a quarter, not 250', () => {
  read({ '0.250': 0.25, '0.125': 0.125, '-0.500': -0.5, '0,250': 0.25, '0.25': 0.25 })
})

test('an emptied percentage of a booking rule keeps its value: 0 would make every debit of the rule not deductible', () => {
  const code = readFileSync(join(import.meta.dirname, '../../components/bank/BookingRulesEditor.tsx'), 'utf8')
  for (const key of ['ba_amount', 'ba_tax']) assert.ok(code.includes(`v => { if (v !== null) set('${key}', v) }`), key)
})
