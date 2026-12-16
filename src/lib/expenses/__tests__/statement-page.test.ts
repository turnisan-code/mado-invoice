// What the „Kontoauszug“ page keeps of its own (lib/expenses/statement-page.ts): a tick that holds
// only for the Claude answer it was given under, the owner's copy of a line's review until the
// lines come back as saved, an automatic Gmail search an earlier drawing of the list never saw end,
// and the asks a list did not live to see end. Made-up times only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRefused, gmailHeld, localReviewShown, orphanAsks, sameReview, tickOf, ASK_FLIGHT_MS, GMAIL_FLIGHT_MS } from '../statement-page'
import { SEARCH_MAX_DURATION_S } from '../receipts'
import { CLASSIFY_MAX_DURATION_S } from '../classify'

const AT_1 = '2026-11-20T08:00:00.123456+00:00'
const AT_2 = '2026-11-20T08:00:41.5+00:00'

describe('a tick counts only under the Claude answer it was given under', () => {
  test('the same answer (or none, both times): the owner’s tick or untick', () => {
    assert.equal(tickOf({ on: true, ai: AT_1 }, AT_1), true)
    assert.equal(tickOf({ on: false, ai: AT_1 }, AT_1), false)
    assert.equal(tickOf({ on: true, ai: null }, null), true)
    assert.equal(tickOf({ on: true, ai: null }, undefined), true)
  })
  test('an answer that came since, or one that went: no tick of the owner’s counts', () => {
    // Ticked before Claude was asked, the answer came: the line is not ticked by that click
    assert.equal(tickOf({ on: true, ai: null }, AT_1), undefined)
    // „Erneut fragen“: a new answer
    assert.equal(tickOf({ on: true, ai: AT_1 }, AT_2), undefined)
    // The answer is gone (a Buchungsregel books the line now)
    assert.equal(tickOf({ on: false, ai: AT_1 }, null), undefined)
    assert.equal(tickOf(undefined, AT_1), undefined)
  })
})

describe('the owner’s copy of a line’s review, until the lines come back as saved', () => {
  test('an edit not saved yet, or one that cannot be saved: the copy', () => {
    assert.equal(localReviewShown({ unsaved: true, savedAt: AT_1 }, AT_2), true)
    assert.equal(localReviewShown({ unsaved: true, savedAt: null }, AT_2), true)
  })
  test('saved: the copy until the lines are read again after the save; then the line as read (another tab’s change since included)', () => {
    // The lines as read before the save
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_2 }, AT_1), true)
    // Read again: the line changed as late as the save, or later
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_2 }, AT_2), false)
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_1 }, AT_2), false)
  })
  test('the copy as saved is the review as read: what the owner is typing stays as typed („Adobe “ is saved as „Adobe“)', () => {
    const typing = { override: { title: 'Adobe ' } }
    const saved = { override: { title: 'Adobe' } }
    assert.equal(sameReview(typing, saved), true)
    // Read again after the save: the copy stays, the next word is „Adobe Cloud“, not „AdobeCloud“
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_1, same: sameReview(typing, saved) }, AT_2), true)
    // Another tab saved something else since: the review as read wins
    const other = { override: { title: 'Adobe Creative Cloud' } }
    assert.equal(sameReview(typing, other), false)
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_1, same: sameReview(typing, other) }, AT_2), false)
  })
  test('reviews compared as the server saves them: the database’s order of keys, empty parts and the trimming do not count', () => {
    const local = { override: { title: ' Adobe ', country: 'IE', vatin: '' }, no_receipt: true, lines: [] }
    const loaded = { no_receipt: true, override: { vatin: '', country: 'IE', title: 'Adobe' } }
    assert.equal(sameReview(local, loaded), true)
    assert.equal(sameReview({}, null), true)
    assert.equal(sameReview({ no_receipt: false }, {}), true)
    // A description keeps its spaces, as the server keeps them
    assert.equal(sameReview({ override: { description: 'Abo ' } }, { override: { description: 'Abo' } }), false)
    assert.equal(sameReview({ override: { title: 'Adobe' } }, { override: { title: 'Adobe' }, no_receipt: true }), false)
    // A copy the server would refuse is never the review as read
    assert.equal(sameReview({ override: { deductibility_amount_percent: '150' } }, {}), false)
  })
  test('a time missing or unreadable keeps the copy', () => {
    assert.equal(localReviewShown({ unsaved: false, savedAt: '' }, AT_2), true)
    assert.equal(localReviewShown({ unsaved: false, savedAt: undefined }, AT_2), true)
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_1 }, null), true)
    assert.equal(localReviewShown({ unsaved: false, savedAt: AT_1 }, 'gestern'), true)
  })
})

describe('Claude waits for an automatic Gmail search the list never saw end', () => {
  const NOW = Date.parse('2026-11-20T08:01:00Z')
  const flight = (from: string | null) => ({ from, until: NOW + GMAIL_FLIGHT_MS })
  test('held while the lines show the search it started from (or none) and its time is not over', () => {
    assert.equal(gmailHeld(flight(null), null, NOW), true)
    assert.equal(gmailHeld(flight(null), undefined, NOW), true)
    // A line whose last search only failed is searched again: held until a newer one shows
    assert.equal(gmailHeld(flight(AT_1), AT_1, NOW), true)
  })
  test('released once the lines show another search, once its time is over, and without a search sent', () => {
    assert.equal(gmailHeld(flight(null), AT_2, NOW), false)
    assert.equal(gmailHeld(flight(AT_1), AT_2, NOW), false)
    assert.equal(gmailHeld(flight(null), null, NOW + GMAIL_FLIGHT_MS), false)
    assert.equal(gmailHeld(undefined, null, NOW), false)
  })
  test('the time covers the receipts route’s', () => {
    assert.ok(GMAIL_FLIGHT_MS > SEARCH_MAX_DURATION_S * 1000)
  })
})

describe('the asks a list did not live to see end', () => {
  // A clock and timers the test moves by hand
  const clock = () => {
    let now = 1_000
    let next = 0
    const due = new Map<number, { at: number; run: () => void }>()
    return {
      timers: {
        now: () => now,
        set: (run: () => void, ms: number) => { const h = ++next; due.set(h, { at: now + ms, run }); return h },
        clear: (h: unknown) => { due.delete(h as number) },
      },
      pending: () => due.size,
      advance(ms: number) {
        now += ms
        for (const [h, t] of [...due]) if (t.at <= now) { due.delete(h); t.run() }
      },
    }
  }

  test('the lines are read again once, when the last orphan has ended; none read before', () => {
    const c = clock()
    const asks = orphanAsks(c.timers)
    let reads = 0
    asks.attach(() => { reads++ })
    asks.orphan('a', 1_000 + ASK_FLIGHT_MS)
    asks.orphan('b', 5_000 + ASK_FLIGHT_MS)
    asks.ended('a')
    assert.deepEqual([reads, asks.running], [0, 1])
    asks.ended('b')
    assert.deepEqual([reads, asks.running, c.pending()], [1, 0, 0])
    // An ask the list saw end itself is no orphan: nothing read
    asks.ended('c')
    assert.equal(reads, 1)
  })

  test('at the latest once their time is over (one that never ends); the reading then is the only one', () => {
    const c = clock()
    const asks = orphanAsks(c.timers)
    let reads = 0
    asks.attach(() => { reads++ })
    asks.orphan('a', 1_000 + 10_000)
    asks.orphan('b', 1_000 + ASK_FLIGHT_MS)
    c.advance(10_000)
    assert.equal(reads, 0)
    c.advance(ASK_FLIGHT_MS)
    assert.deepEqual([reads, asks.running], [1, 0])
    asks.ended('b')
    assert.equal(reads, 1)
  })

  test('with no list on the page when they end, the next list drawn reads them at once; a list gone reads nothing', () => {
    const c = clock()
    const asks = orphanAsks(c.timers)
    let gone = 0
    const detach = asks.attach(() => { gone++ })
    detach()
    asks.orphan('a', 1_000 + ASK_FLIGHT_MS)
    asks.ended('a')
    assert.equal(gone, 0)
    let reads = 0
    asks.attach(() => { reads++ })
    assert.equal(reads, 1)
    // Read once only
    asks.attach(() => { reads++ })
    assert.equal(reads, 1)
  })

  test('the time covers the classify route’s', () => {
    assert.ok(ASK_FLIGHT_MS > CLASSIFY_MAX_DURATION_S * 1000)
  })
})

describe('D23 review: a Beleg uploaded on a line is removed again only when the line surely does not hold it', () => {
  test('a refusal (4xx) removes it; no answer or a 5xx may have set it on the line, and it stays', () => {
    for (const status of [400, 401, 404, 409]) assert.equal(copyRefused({ status }), true, String(status))
    // the connection dropped after the server set it, its last query failed, a gateway timed out
    assert.equal(copyRefused(null), false)
    for (const status of [500, 502, 504]) assert.equal(copyRefused({ status }), false, String(status))
    assert.equal(copyRefused({ status: 200 }), false)
  })
  test('the page: the new copy goes only on such a refusal, else the lines are read again', () => {
    const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    const upload = page.slice(page.indexOf('async function uploadReceipt('), page.indexOf('async function readReceipt('))
    assert.match(upload, /else if \(!await saved\(\[id\]\)\) await bucket\.remove\(\[path\]\)\n/)
    assert.match(upload, /if \(!attached && copyRefused\(res\)\) await bucket\.remove\(\[path\]\)\n\s+else await onChanged\(\)/)
    // no other removal of the new copy
    assert.equal(upload.split('bucket.remove([path])').length - 1, 2)
  })
})
