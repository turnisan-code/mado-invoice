// What the „Kontoauszug“ page keeps of its own (lib/expenses/statement-page.ts): a tick that holds
// only for the Claude answer and the photo it was given under, the owner's copy of a line's review
// until the lines come back as saved, an automatic Gmail search an earlier drawing of the list never
// saw end, the asks a list did not live to see end, and „N buchen“ going on with the lines a request
// had no time for (D24). Made-up times, ids and fingerprints only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bookInTurns, copyRefused, gmailHeld, localReviewShown, orphanAsks, photoKey, sameReview, tickOf, ASK_FLIGHT_MS, GMAIL_FLIGHT_MS, MAX_CONTINUES, OUT_OF_TIME_CODES,
} from '../statement-page'
import { SEARCH_MAX_DURATION_S } from '../receipts'
import { CLASSIFY_MAX_DURATION_S } from '../classify'
import { LINE_TEXT } from '../book'
import { makeT } from '@/lib/i18n'

const AT_1 = '2026-11-20T08:00:00.123456+00:00'
const AT_2 = '2026-11-20T08:00:41.5+00:00'

describe('a tick counts only under the Claude answer and the photo it was given under', () => {
  const none = null
  test('the same answer (or none, both times): the owner’s tick or untick', () => {
    assert.equal(tickOf({ on: true, ai: AT_1, photo: none }, AT_1, none), true)
    assert.equal(tickOf({ on: false, ai: AT_1, photo: none }, AT_1, none), false)
    assert.equal(tickOf({ on: true, ai: null, photo: none }, null, none), true)
    assert.equal(tickOf({ on: true, ai: null, photo: none }, undefined, none), true)
  })
  test('an answer that came since, or one that went: no tick of the owner’s counts', () => {
    // Ticked before Claude was asked, the answer came: the line is not ticked by that click
    assert.equal(tickOf({ on: true, ai: null, photo: none }, AT_1, none), undefined)
    // „Erneut fragen“: a new answer
    assert.equal(tickOf({ on: true, ai: AT_1, photo: none }, AT_2, none), undefined)
    // The answer is gone (a Buchungsregel books the line now)
    assert.equal(tickOf({ on: false, ai: AT_1, photo: none }, null, none), undefined)
    assert.equal(tickOf(undefined, AT_1, none), undefined)
  })
  test('a photo that came since, or another entry for it: the tick is gone, an untick stays', () => {
    const line = (hand: object | null) => ({ receipt_path: 'l-1/hand-0000aaaa-foto.jpg', receipt_search: hand && { origin: 'hand', hand: { path: 'l-1/hand-0000aaaa-foto.jpg', at: AT_1, sha256: 'a'.repeat(64), pages: null, text: null, unread: null, read: null, ...hand } } }) as unknown as Parameters<typeof photoKey>[0]
    const first = photoKey(line({ data: { entry: { at: AT_1 } } })), later = photoKey(line({ data: { entry: { at: AT_2 } } }))
    assert.equal(photoKey(line(null)), null)
    assert.equal(new Set([null, photoKey(line({})), first, later, photoKey(line({ sha256: 'b'.repeat(64), data: { entry: { at: AT_1 } } }))]).size, 5)
    for (const now of [first, later]) {
      const before = now === first ? null : first
      assert.equal(tickOf({ on: true, ai: null, photo: before }, null, now), undefined)
      assert.equal(tickOf({ on: false, ai: null, photo: before }, null, now), false)
    }
    assert.equal(tickOf({ on: true, ai: null, photo: first }, null, first), true)
  })
  test('a line that asks „Noch für 2026?“ again: a tick given while it didn’t is gone, one given beside the question counts, an untick stays', () => {
    const tick = (on: boolean, asked?: boolean) => ({ on, ai: null, photo: none, asked })
    for (const before of [false, undefined]) {
      assert.equal(tickOf(tick(true, before), null, none, true), undefined)
      assert.equal(tickOf(tick(true, before), null, none), true)
      assert.equal(tickOf(tick(false, before), null, none, true), false)
    }
    // Its own box, ticked with the question open: also once that is answered
    for (const now of [true, false]) assert.equal(tickOf(tick(true, true), null, none, now), true)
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

describe('D24: „N buchen“ sends the lines a request had no time for again by itself', () => {
  type Entry = { id: string; fingerprint: string }
  type Result = { id: string; status: string; code?: string; error?: string }
  const entry = (id: string): Entry => ({ id, fingerprint: `f-${id}` })
  const booked = (id: string): Result => ({ id, status: 'booked' })
  const noTime = (id: string): Result => ({ id, status: 'error', code: 'timeout', error: 'Keine Zeit mehr in diesem Durchgang — nichts gesendet, erneut buchen' })
  const receiptNoTime = (id: string): Result => ({ id, status: 'error', code: 'receipt_no_time', error: 'Keine Zeit mehr, um zu buchen und den Beleg anzuhängen — nichts gesendet, erneut buchen' })
  // A stand-in for the booking route: each request's answer from the script, in order; what was sent
  const server = (script: ((lines: Entry[]) => Result[] | null)[]) => {
    const sent: Entry[][] = []
    const send = async (lines: Entry[]) => {
      sent.push(lines)
      const answer = script[sent.length - 1]
      if (!answer) throw new Error(`request ${sent.length} not expected`)
      return answer(lines)
    }
    return { sent, send }
  }
  const ids = (lines: Entry[][]) => lines.map(l => l.map(e => e.id))

  test('the owner\'s batch: 14 lines, 11 booked and 3 with a Beleg out of time — the 3 go again, with their fingerprints, and are booked', async () => {
    const lines = Array.from({ length: 14 }, (_, k) => entry(`l${k + 1}`))
    const late = new Set(['l12', 'l13', 'l14'])
    const s = server([
      ls => ls.map(e => (late.has(e.id) ? receiptNoTime(e.id) : booked(e.id))),
      ls => ls.map(e => booked(e.id)),
    ])
    const again: number[] = []
    const { items, failed } = await bookInTurns(lines, s.send, { chunk: 15, onContinue: n => again.push(n) })
    assert.equal(failed, false)
    assert.deepEqual(ids(s.sent), [lines.map(e => e.id), ['l12', 'l13', 'l14']])
    assert.deepEqual(s.sent[1], [entry('l12'), entry('l13'), entry('l14')])
    assert.deepEqual(again, [3])
    // One result per line, its last, in the lines' order
    assert.deepEqual(items.map(r => [r.id, r.status]), lines.map(e => [e.id, 'booked']))
  })

  test('only „Keine Zeit mehr“ goes again: an open outcome, a line held by another attempt, a changed line, a duplicate, a refusal never', async () => {
    const answers: Result[] = [
      noTime('a'), receiptNoTime('b'),
      { id: 'c', status: 'error', code: 'unconfirmed' }, { id: 'd', status: 'error', code: 'in_progress' },
      { id: 'e', status: 'error', code: 'changed' }, { id: 'f', status: 'duplicate' }, { id: 'g', status: 'error', code: 'refused' },
      { id: 'h', status: 'error' }, { id: 'i', status: 'skipped' }, booked('j'),
    ]
    const s = server([() => answers, ls => ls.map(e => booked(e.id))])
    const { items } = await bookInTurns(answers.map(r => entry(r.id)), s.send, { chunk: 15 })
    assert.deepEqual(ids(s.sent)[1], ['a', 'b'])
    assert.deepEqual(items.map(r => `${r.id}:${r.status}`), ['a:booked', 'b:booked', 'c:error', 'd:error', 'e:error', 'f:duplicate', 'g:error', 'h:error', 'i:skipped', 'j:booked'])
    assert.deepEqual([...OUT_OF_TIME_CODES].sort(), ['receipt_no_time', 'timeout'])
  })

  test('a request that settled nothing ends it: the lines keep their „Keine Zeit mehr …“', async () => {
    // The first request settles one, the second none: no third
    const s = server([
      ls => [booked(ls[0].id), ...ls.slice(1).map(e => receiptNoTime(e.id))],
      ls => ls.map(e => receiptNoTime(e.id)),
    ])
    const { items } = await bookInTurns(['a', 'b', 'c'].map(entry), s.send, { chunk: 15 })
    assert.equal(s.sent.length, 2)
    assert.deepEqual(items.map(r => `${r.id}:${r.code ?? r.status}`), ['a:booked', 'b:receipt_no_time', 'c:receipt_no_time'])
    // Nothing settled by the first request: nothing sent again
    const none = server([ls => ls.map(e => noTime(e.id))])
    const first = await bookInTurns(['a', 'b'].map(entry), none.send, { chunk: 15 })
    assert.equal(none.sent.length, 1)
    assert.deepEqual(first.items.map(r => r.code), ['timeout', 'timeout'])
  })

  test('at most MAX_CONTINUES further requests a turn, each settling a line: the rest keep their „Keine Zeit mehr …“', async () => {
    assert.equal(MAX_CONTINUES, 3)
    // Each request books its first line only
    const slow = (ls: Entry[]) => [booked(ls[0].id), ...ls.slice(1).map(e => noTime(e.id))]
    const s = server(Array.from({ length: 10 }, () => slow))
    const lines = ['a', 'b', 'c', 'd', 'e', 'f'].map(entry)
    const { items } = await bookInTurns(lines, s.send, { chunk: 15 })
    assert.equal(s.sent.length, 1 + MAX_CONTINUES)
    assert.deepEqual(ids(s.sent), [['a', 'b', 'c', 'd', 'e', 'f'], ['b', 'c', 'd', 'e', 'f'], ['c', 'd', 'e', 'f'], ['d', 'e', 'f']])
    assert.deepEqual(items.map(r => `${r.id}:${r.code ?? r.status}`), ['a:booked', 'b:booked', 'c:booked', 'd:booked', 'e:timeout', 'f:timeout'])
    // The cap is per turn: the next turn of lines is sent, and goes on by itself again
    const t = server(Array.from({ length: 10 }, () => slow))
    const two = await bookInTurns(['a', 'b', 'c', 'd'].map(entry), t.send, { chunk: 2 })
    assert.deepEqual(ids(t.sent), [['a', 'b'], ['b'], ['c', 'd'], ['d']])
    assert.deepEqual(two.items.map(r => r.status), ['booked', 'booked', 'booked', 'booked'])
  })

  test('a request that fails ends the booking: its lines have no result (their outcome is not known), the turns after it are not sent', async () => {
    const s = server([
      ls => [booked(ls[0].id), noTime(ls[1].id)],
      () => null,
    ])
    const { items, failed } = await bookInTurns(['a', 'b', 'c'].map(entry), s.send, { chunk: 2 })
    assert.equal(failed, true)
    assert.deepEqual(ids(s.sent), [['a', 'b'], ['b']])
    assert.deepEqual(items.map(r => `${r.id}:${r.status}`), ['a:booked'])
    // The first request failing: nothing
    const f = server([() => null])
    assert.deepEqual(await bookInTurns(['a'].map(entry), f.send, { chunk: 15 }), { items: [], failed: true })
  })

  test('D24 review: the hint says the lines sent again only while they are: a turn of lines sent for the first time is not announced as one', async () => {
    // The count as the page holds it (onContinue: setContinuing), seen as each request goes out
    let shown: number | null = null
    const seen: (number | null)[] = []
    const lines = Array.from({ length: 20 }, (_, k) => entry(`l${k + 1}`))
    const late = new Set(['l13', 'l14', 'l15'])
    const s = server([
      ls => ls.map(e => (late.has(e.id) ? receiptNoTime(e.id) : booked(e.id))),
      ls => ls.map(e => booked(e.id)),
      ls => ls.map(e => booked(e.id)),
    ])
    const send = (ls: Entry[]) => { seen.push(shown); return s.send(ls) }
    const { items } = await bookInTurns(lines, send, { chunk: 15, onContinue: n => { shown = n } })
    assert.deepEqual(ids(s.sent).map(l => l.length), [15, 3, 5])
    // l16–l20 go out with no count said (0: the page shows its hint)
    assert.deepEqual(seen, [null, 3, 0])
    assert.equal(items.length, 20)
    // Turn 1's lines left as they were (no progress): turn 2 is not said to send them again
    shown = null
    seen.length = 0
    const stuck = server([
      ls => [booked(ls[0].id), ...ls.slice(1).map(e => receiptNoTime(e.id))],
      ls => ls.map(e => receiptNoTime(e.id)),
      ls => ls.map(e => booked(e.id)),
    ])
    const sendStuck = (ls: Entry[]) => { seen.push(shown); return stuck.send(ls) }
    await bookInTurns(['a', 'b', 'c', 'd'].map(entry), sendStuck, { chunk: 3, onContinue: n => { shown = n } })
    assert.deepEqual(ids(stuck.sent), [['a', 'b', 'c'], ['b', 'c'], ['d']])
    assert.deepEqual(seen, [null, 2, 0])
  })

  test('D24 review: a further request answered without its lines (a 200 whose body could not be read): they have no result, not the „nichts gesendet“ of before', async () => {
    const s = server([
      ls => [booked(ls[0].id), ...ls.slice(1).map(e => receiptNoTime(e.id))],
      () => [],
      ls => ls.map(e => booked(e.id)),
    ])
    const { items, failed } = await bookInTurns(['a', 'b', 'c', 'd'].map(entry), s.send, { chunk: 3 })
    // The request ran: b and c may be booked now — no result for them; the next turn is sent, as
    // before D24 an unreadable answer's lines had none and the next request went
    assert.equal(failed, false)
    assert.deepEqual(ids(s.sent), [['a', 'b', 'c'], ['b', 'c'], ['d']])
    assert.deepEqual(items.map(r => `${r.id}:${r.status}`), ['a:booked', 'd:booked'])
    // Answered for one of them only: the other has none
    const half = server([
      ls => ls.map(e => receiptNoTime(e.id)).map((r, k) => (k === 0 ? booked(r.id) : r)),
      ls => [booked(ls[0].id)],
    ])
    const part = await bookInTurns(['a', 'b', 'c'].map(entry), half.send, { chunk: 15 })
    assert.deepEqual(part.items.map(r => `${r.id}:${r.status}`), ['a:booked', 'b:booked'])
  })

  test('the codes are the booking\'s own for „nothing sent, no time“', () => {
    const book = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'book.ts'), 'utf8')
    assert.match(book, /return error\(line\.id, LINE_TEXT\.noTime, 'timeout'\)/)
    assert.match(book, /error\(line\.id, LINE_TEXT\.receiptNoTime, 'receipt_no_time'\) : error\(line\.id, LINE_TEXT\.noTime, 'timeout'\)/)
  })

  test('D24 (3/3): a Beleg the storage failed twice is the line\'s answer, never sent again by itself (nothing gained seconds later); a request out of time for it is', async () => {
    const failed = (id: string): Result => ({ id, status: 'error', code: 'receipt_load_failed', error: LINE_TEXT.receiptLoadFailed('503 Service Unavailable') })
    const s = server([() => [booked('a'), failed('b'), receiptNoTime('c')], ls => ls.map(e => booked(e.id))])
    const { items } = await bookInTurns(['a', 'b', 'c'].map(entry), s.send, { chunk: 15 })
    assert.deepEqual(ids(s.sent), [['a', 'b', 'c'], ['c']])
    assert.deepEqual(items.map(r => `${r.id}:${r.status}:${r.code ?? ''}`), ['a:booked:', 'b:error:receipt_load_failed', 'c:booked:'])
    assert.equal(OUT_OF_TIME_CODES.has('receipt_load_failed'), false)
  })

  test('D24 (3/3): the page words each Beleg not loaded with its own advice — „Beleg neu anhängen“ for one not there, „später erneut buchen“ for the storage failing — in de and en', () => {
    const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /\['receipt_unavailable', \{ text: 'expenses\.resultReceiptUnavailable', why: 'expenses\.resultReceiptUnavailableWhy' \}\]/)
    assert.match(page, /\['receipt_load_failed', \{ text: 'expenses\.resultReceiptLoadFailed', why: 'expenses\.resultReceiptLoadFailedWhy' \}\]/)
    assert.match(page, /\['receipt_no_time', \{ text: 'expenses\.resultReceiptNoTime' \}\]/)
    assert.match(page, /return own\.why && r\.reason \? t\(own\.why, \{ reason: r\.reason \}\) : t\(own\.text\)/)
    const de = makeT('de')
    const en = makeT('en')
    // The page's German is the booking's own, as the MCP's result says it
    assert.equal(de('expenses.resultReceiptLoadFailedWhy', { reason: '503 Service Unavailable' }), `${LINE_TEXT.receiptLoadFailed('503 Service Unavailable')}.`)
    assert.equal(de('expenses.resultReceiptUnavailableWhy', { reason: 'nicht gefunden' }), `${LINE_TEXT.receiptUnavailable('nicht gefunden')}.`)
    assert.equal(en('expenses.resultReceiptLoadFailedWhy', { reason: '503 Service Unavailable' }), 'The receipt cannot be attached (storage not reachable: 503 Service Unavailable) — nothing booked: book again later.')
    assert.match(en('expenses.resultReceiptUnavailableWhy', { reason: 'nicht gefunden' }), /attach the receipt again, then book\.$/)
    assert.match(de('expenses.resultReceiptLoadFailed'), /später erneut buchen\.$/)
    assert.match(en('expenses.resultReceiptLoadFailed'), /book again later\.$/)
  })

  test('the page: book() sends its lines only through bookInTurns, in turns of BOOK_CHUNK, and says while it goes on', () => {
    const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    const book = page.slice(page.indexOf('async function book('), page.indexOf('async function forgetBooking('))
    assert.match(book, /await bookInTurns\(entries, async lines => \{/)
    assert.match(book, /\{ chunk: BOOK_CHUNK, onContinue: setContinuing \}\)/)
    // D24 review: a failed request is null (bookInTurns sends nothing more), never an empty answer
    assert.match(book, /if \(!res\?\.ok\) \{\n\s+toast\.error\(t\('expenses\.bookFailed', \{ error: await failText\(t, res\) \}\)\)\n\s+return null\n\s+\}/)
    // … and the lines go with the fingerprints the page showed
    assert.match(book, /const entries = now\.map\(p => \(\{ id: p\.v\.line\.id, fingerprint: payloadFingerprint\(p\.payload\) \}\)\)/)
    assert.match(book, /body: JSON\.stringify\(\{ lines \}\)/)
    assert.equal(book.split("fetch('/api/bank-lines/book'").length - 1, 1)
    assert.doesNotMatch(book, /for \(let i = 0; i < entries\.length/)
    assert.match(page, /busy && continuing \? plural\(continuing, 'expenses\.bookContinueOne', 'expenses\.bookContinueOther'\)/)
  })
})
