// The quote list's status filter: „Abgelaufen“ finds what the list marks as expired, and „Gesendet“ goes on finding
// every quote that was sent, the expired ones too. Made-up data only.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { quoteInFilter, quoteShownStatus } from '@/lib/services/queries'

const TODAY = '2026-12-28'
const QUOTES = [
  { name: 'draft, its date gone by', status: 'draft', due_date: '2026-12-01' },
  { name: 'sent, valid until yesterday', status: 'sent', due_date: '2026-12-27' },
  { name: 'sent, valid until today', status: 'sent', due_date: '2026-12-28' },
  { name: 'sent, without an end', status: 'sent', due_date: null },
  { name: 'accepted, its date gone by', status: 'accepted', due_date: '2026-12-01' },
]
const found = (filter: string) => QUOTES.filter(q => quoteInFilter(q, filter, TODAY)).map(q => q.name)

test('„Abgelaufen“ finds the sent quotes past their date, „Gesendet“ finds them as before', () => {
  assert.deepEqual(found('expired'), ['sent, valid until yesterday'])
  assert.deepEqual(found('sent'), ['sent, valid until yesterday', 'sent, valid until today', 'sent, without an end'])
  assert.deepEqual(found('draft'), ['draft, its date gone by'])
  assert.deepEqual(found('accepted'), ['accepted, its date gone by'])
})

test('The filter offers every status the list shows', () => {
  const source = readFileSync(new URL('../../components/lists/QuoteList.tsx', import.meta.url), 'utf8')
  const offered = /const STATUSES = \[([^\]]+)\]/.exec(source)![1].match(/\w+/g)!
  for (const status of ['draft', 'sent', 'accepted', 'rejected', 'cancelled']) for (const due_date of ['2026-12-27', null]) {
    assert.ok(offered.includes(quoteShownStatus({ status, due_date }, TODAY)), `${status}, ${due_date}`)
  }
  assert.match(source, /quoteInFilter\(d, status, todayStr\)/)
})
