import './owner'
// The duplicate check's read of Bookamat (lib/expenses/lines.ts readBookingsInWindow): every
// booking dated in the window, page by page, each once, against a stand-in of Bookamat's list
// (lib/__tests__/bookamat-list.ts). Made-up bookings and credentials only.
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readBookingsInWindow } from '../lines'
import { bookamatBooks, dayOf, type ListedBooking } from '@/lib/__tests__/bookamat-list'

const CREDS = { username: 'synthetic', apiKey: 'not-a-key', country: 'at' }
const WINDOW = { from: '2026-01-01', until: '2026-12-31' }
const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const booking = (id: number, date: string): ListedBooking =>
  ({ id, status: '1', title: `Beispiel ${id}`, date, amounts: [{ group: '2', amount: '12.00', tax_percent: '20.00' }] })

// `before` bookings on days of their own, then ten of 30 June. With 100 before, the page break
// falls between two days; with 95, five of that day end page 1 and five start page 2.
const yearOf = (before: number) => [
  ...Array.from({ length: before }, (_, k) => booking(9100 + k, dayOf(2026, k))),
  ...Array.from({ length: 10 }, (_, k) => booking(9300 + k, '2026-06-30')),
]

for (const [where, before] of [['between two days', 100], ['across a day', 95]] as const) {
  test(`every booking of the window once, with the page break ${where}`, async () => {
    const books = bookamatBooks({ 2026: yearOf(before) })
    globalThis.fetch = books.fetch
    const read = await readBookingsInWindow(CREDS, WINDOW)
    // Bookamat answers 100 a page, whatever the limit asked
    assert.equal(books.calls.length, 2)
    assert.deepEqual(read.map(b => b.id).sort((a, b) => a - b), yearOf(before).map(b => b.id))
  })
}

test('every page is asked for by date, then id, the window first', async () => {
  const books = bookamatBooks({ 2026: yearOf(95) })
  globalThis.fetch = books.fetch
  await readBookingsInWindow(CREDS, WINDOW)
  assert.deepEqual(books.calls, [
    '2026 bookings/?date_from=2026-01-01&date_until=2026-12-31&limit=500&ordering=date,id&format=json',
    '2026 bookings/?date_from=2026-01-01&date_until=2026-12-31&limit=500&ordering=date,id&page=2&format=json',
  ])
})
