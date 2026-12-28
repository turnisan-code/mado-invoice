// The due date follows the document's date and its client only while nobody set it by hand; a credit note
// has none. The editor and Claude's draft tools share these rules (forms/builder/model.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clientChangeTerms, dateChangeTerms, initialForm } from '@/components/forms/builder/model'
import { applyClientChange, applyHeader } from '@/lib/mcp/draft-form'
import { draftPayload } from '@/lib/services/drafts'
import { addDays, today } from '@/lib/utils/document'
import type { PublicSettings } from '@/lib/public-settings'
import type { Client } from '@/types'

const settings = { default_payment_days: 14, default_quote_validity_days: 30, default_skonto_percent: null, default_skonto_days: null, default_vat_rate: 20, default_language: 'de' } as unknown as PublicSettings
const client = (id: string, payment_days: number | null, over: Partial<Client> = {}) => ({ id, payment_days, skonto_percent: null, skonto_days: null, tax_treatment: 'at_vat', language: 'de', ...over }) as Client
const a = client('a', 30), b = client('b', 7), none = client('c', null)
const form = (date: string, dueDate: string) => ({ ...initialForm('invoice', settings, [a, b, none], undefined, 'a'), date, dueDate })

test('a new date takes the due date along, by the client\'s days or else those of the settings', () => {
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', '2027-01-27'), a, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-02-03' })
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', '2027-01-11'), none, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-01-18' })
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', '2027-01-11'), null, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-01-18' })
  // A quote's validity, whatever the client's days
  assert.deepEqual(dateChangeTerms('quote', settings, form('2026-12-28', '2027-01-27'), b, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-02-03' })
  // Every step of a date typed digit by digit
  let f = form('2026-12-28', '2027-01-27')
  for (const date of ['2026-12-01', '2026-12-15', '2026-01-15', '2027-01-15']) f = { ...f, ...dateChangeTerms('invoice', settings, f, a, date) }
  assert.equal(f.dueDate, '2027-02-14')
})

test('a due date set by hand stays with a new date and with another client', () => {
  const byHand = form('2026-12-28', '2027-01-31')
  assert.deepEqual(dateChangeTerms('invoice', settings, byHand, a, '2027-01-04'), { date: '2027-01-04' })
  assert.deepEqual(clientChangeTerms('invoice', settings, byHand, a, b), { skontoPercent: '', skontoDays: '' })
  // One left empty stays so with a new date; another client fills it in, as issuing would
  assert.deepEqual(dateChangeTerms('invoice', settings, form('2026-12-28', ''), a, '2027-01-04'), { date: '2027-01-04' })
  assert.equal(clientChangeTerms('invoice', settings, form('2026-12-28', ''), a, b).dueDate, '2027-01-04')
})

test('another client brings its days while the due date is still the last one\'s; an emptied date counts as today', () => {
  assert.equal(clientChangeTerms('invoice', settings, form('2026-12-28', '2027-01-27'), a, b).dueDate, '2027-01-04')
  assert.equal(clientChangeTerms('invoice', settings, form('2026-12-28', '2027-01-11'), null, b).dueDate, '2027-01-04')
  const now = today(), emptied = { ...form(now, addDays(now, 30)), ...dateChangeTerms('invoice', settings, form(now, addDays(now, 30)), a, '') }
  assert.deepEqual([emptied.date, emptied.dueDate], ['', addDays(now, 30)])
  assert.deepEqual(dateChangeTerms('invoice', settings, emptied, a, '2027-01-04'), { date: '2027-01-04', dueDate: '2027-02-03' })
})

test('Claude\'s tools move it by the same rule, and a due date given wins', () => {
  const f = form('2026-12-28', '2027-01-27')
  const at = (g: typeof f) => [g.date, g.dueDate]
  assert.deepEqual(at(applyHeader('invoice', f, { date: '2027-01-04' }, { settings, client: a })), ['2027-01-04', '2027-02-03'])
  assert.deepEqual(at(applyHeader('invoice', f, { date: '2027-01-04', due_date: '2027-01-20' }, { settings, client: a })), ['2027-01-04', '2027-01-20'])
  assert.deepEqual(at(applyHeader('invoice', form('2026-12-28', '2027-01-31'), { date: '2027-01-04' }, { settings, client: a })), ['2027-01-04', '2027-01-31'])
  // A new date and a new client in one call: the new client's days from the new date
  const h = { date: '2027-01-04', client_id: 'b' }
  assert.deepEqual(at(applyClientChange('invoice', applyHeader('invoice', f, h, { settings, client: a }), h, settings, a, b)), ['2027-01-04', '2027-01-11'])
})

test('a credit note gets no due date: not when it is opened, not from its client, not when it is issued', () => {
  const credit = initialForm('credit_note', settings, [a, b], undefined, 'a')
  assert.equal(credit.dueDate, '')
  assert.equal(dateChangeTerms('credit_note', settings, credit, a, '2027-01-04').dueDate, undefined)
  assert.equal(clientChangeTerms('credit_note', settings, credit, a, b).dueDate, undefined)
  assert.equal(draftPayload('credit_note', credit, { mode: 'issue', settings, client: a }).fields.due_date, null)
  // An invoice still gets one
  assert.equal(draftPayload('invoice', form('2026-12-28', ''), { mode: 'issue', settings, client: a }).fields.due_date, '2027-01-27')
})
