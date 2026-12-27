// What „Belege“ says of what only this device has (components/receipts/page-items.ts). Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { inForm, isChanged, isKept, pageItems, stored } from '@/components/receipts/page-items'
import type { LocalPhoto, NotSaved } from '@/components/receipts/saves'
import { neverRead, type InboxPhoto } from '../receipt-data'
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

describe('a photo never read', () => {
  test('is read on the next visit; one booked as paid in cash, or perhaps so, no more', () => {
    const p = (cash?: InboxPhoto['cash']): InboxPhoto => ({ path: 'inbox/a', name: 'foto-karte.jpg', added: null, sha256: null, read: null, photo: null, unread: null, data: null, chips: [], ...(cash ? { cash } : {}) })
    assert.deepEqual([p(), p({ state: 'booked' }), p({ state: 'running' }), p({ state: 'unclear' })].map(neverRead), [true, false, false, false])
  })
})

describe('the photo of an open form', () => {
  const sha256 = 'a'.repeat(64)
  const listed = (guest: string | null, at: string, o: Partial<InboxPhoto> = {}): InboxPhoto => ({
    path: 'inbox/a', name: 'Foto.jpg', added: null, sha256, read: null, photo: null, unread: null, chips: [],
    data: guest ? { v: 1, sha256, not_lines: [], entry: { ...entry(guest, true), at } } : null, ...o,
  })
  const [EARLY, LATE] = ['2026-11-19T12:00:00.000Z', '2026-11-19T12:05:00.000+00:00']
  const guest = (p: InboxPhoto | null) => p?.data?.entry?.with ?? null
  test('the entry of another device the owner took counts until the list has it too, or a later one', () => {
    const taken = listed('Dora', LATE)
    for (const old of [listed(null, EARLY, { unread: 'failed' }), listed('Anna', EARLY, { unread: 'failed' })]) {
      const p = inForm(old, taken)
      // The rest is as listed: a reading may have come since
      assert.deepEqual([guest(p), p?.unread], ['Dora', 'failed'])
    }
    assert.equal(guest(inForm(listed('Emil', '2026-11-19T12:06:00.000Z'), taken)), 'Emil')
    const same = listed('Dora', LATE)
    assert.equal(inForm(same, taken), same)
  })
  test('a list that can’t tell what is beside the photo right now takes nothing from the form', () => {
    const had = listed('Anna', EARLY)
    assert.equal(inForm(listed(null, EARLY, { sha256: null, load_failed: true }), had), had)
  })
  test('listed for the first time, or no longer', () => {
    const p = listed('Anna', EARLY)
    assert.deepEqual([inForm(p, null), inForm(null, p), inForm(null, null)], [p, p, null])
  })
})
