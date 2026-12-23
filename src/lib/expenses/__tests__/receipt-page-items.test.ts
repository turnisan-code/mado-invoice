// What „Belege“ says of what only this device has (components/receipts/page-items.ts). Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { isChanged, isKept, pageItems, stored } from '@/components/receipts/page-items'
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
      const { list, gone } = items(photo({ unsent: PASST, sending: PASST, failed, safe: false }))
      assert.deepEqual([list.length, gone.length], [1, 0], JSON.stringify(failed))
    }
  })
})

describe('a photo or an entry stored on the phone', () => {
  const UP = { unsent: PASST, sending: PASST }
  const said = (o: Partial<LocalPhoto>) => { const l = photo(o); const { list: [row] } = items(l); return [stored(l), row.local, row.changed] }
  test('a photo on its way up, waiting for network or for signing in: said as that, and no failure', () => {
    assert.deepEqual(said({ upload: 'running' }), ['storedUp', 'uploading', false])
    assert.deepEqual(said({ upload: 'offline' }), ['stored', 'stored', false])
    assert.deepEqual(said({ upload: 'auth' }), ['storedAuth', 'stored', false])
  })
  test('the same, but not stored: a failure', () => {
    assert.deepEqual(said({ upload: 'running', safe: false }), [null, 'uploading', false])
    for (const upload of ['offline', 'auth'] as const) assert.deepEqual(said({ upload, safe: false }), [null, 'failed', false])
  })
  test('stored, and refused by the server: only the owner can settle it', () => {
    assert.deepEqual(said({ upload: { error: 'zu groß' } }), [null, 'failed', false])
    for (const failed of ['busy', 'skipped', { current: null }, { error: 'x' }] satisfies NotSaved[]) assert.deepEqual(said({ ...UP, failed }), [null, null, true])
  })
  test('its photo is there and the entry waits: not „Änderung nicht übernommen“', () => {
    assert.deepEqual(said({ ...UP, failed: 'offline' }), ['stored', 'stored', false])
    assert.deepEqual(said({ ...UP, failed: 'auth' }), ['storedAuth', 'stored', false])
    assert.deepEqual(said({ ...UP, failed: 'offline', safe: false }), [null, null, true])
  })
  test('an entry being sent is on the phone until the server has it: said as one that goes up', () => {
    assert.deepEqual(said({ ...UP, saving: true }), ['storedUp', 'stored', false])
    assert.deepEqual(said({ ...UP, saving: true, safe: false }), [null, null, false])
  })
  test('beside it a change that only „Passt“ sends: both are said', () => {
    assert.deepEqual(said({ unsent: CHANGE, sending: PASST, failed: 'offline' }), ['stored', 'stored', true])
    assert.deepEqual(said({ unsent: CHANGE }), [null, null, true])
  })
})
