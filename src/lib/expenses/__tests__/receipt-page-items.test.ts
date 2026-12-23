// What „Belege“ says of an entry only this device has (components/receipts/page-items.ts). Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { isChanged, isKept, pageItems } from '@/components/receipts/page-items'
import type { LocalPhoto, NotSaved } from '@/components/receipts/saves'
import type { EntryBody } from '../receipt-form'

const entry = (guest: string, confirmed: boolean): EntryBody => ({
  confirmed, amounts_seen: confirmed, merchant: 'Musterwirt', date: '2026-11-19', currency: 'EUR', bill: 40, tip: null, paid: null, rates: null,
  with: guest, title: '', account: '', ba_amount: 100, ba_tax: 100, rental: false,
})
const PASST = { entry: entry('Eva', true), base: null }
const CHANGE = { entry: entry('Eva, Max', false), base: null }
const photo = (o: Partial<LocalPhoto>): LocalPhoto => ({
  path: 'u/inbox/a__beleg.jpg', takenAt: '2026-11-19T12:00:00.000Z', blob: null, upload: 'ok', sha256: 'a'.repeat(64), saved: null, unsent: null, sending: null, saving: false, failed: null, gone: false, safe: true, ...o,
})
const items = (l: LocalPhoto) => pageItems([], [l], () => null, () => false)

describe('an entry only this device has', () => {
  test('a change beside a „Passt“ on its way is said at once; the „Passt“ itself only when it did not get there', () => {
    const both = photo({ unsent: CHANGE, sending: PASST, saving: true })
    assert.deepEqual([isKept(both), isChanged(both)], [true, true])
    const onItsWay = photo({ unsent: PASST, sending: PASST, saving: true })
    assert.deepEqual([isKept(onItsWay), isChanged(onItsWay)], [false, false])
    assert.equal(items(onItsWay).list[0].changed, false)
    const refused = photo({ unsent: PASST, sending: PASST, failed: 'busy' })
    assert.deepEqual([isKept(refused), isChanged(refused)], [false, true])
    assert.equal(items(refused).list[0].changed, true)
    assert.deepEqual([isKept(photo({})), isChanged(photo({}))], [false, false])
  })
  test('one whose line was booked meanwhile is no row to be opened: it is said below, once', () => {
    const { list, gone } = items(photo({ unsent: PASST, sending: PASST, failed: 'booked' }))
    assert.deepEqual([list.length, gone.length], [0, 1])
  })
  test('any other failure leaves it in the list', () => {
    for (const failed of ['busy', 'skipped', 'offline', 'auth', { error: 'x' }] satisfies NotSaved[]) {
      const { list, gone } = items(photo({ unsent: PASST, sending: PASST, failed }))
      assert.deepEqual([list.length, gone.length], [1, 0], JSON.stringify(failed))
    }
  })
})
