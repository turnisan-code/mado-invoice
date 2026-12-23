import './owner'
// Job 2: what the owner enters for a card receipt on the phone (lib/expenses/receipt-entry.ts), saved
// where the photo is: beside it in the inbox, or on the line that has it — also while it is being
// attached or taken off, in whatever order the steps come. Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { EntryChanged, ENTRY_TEXT, saveEntryOnLine, saveReceiptEntry } from '../receipt-entry'
import { ReceiptError } from '../receipts'
import type { ReceiptEntry } from '@/types'
import { AT, BODY, dataOf, entry, L1, L2, P, pathOf, SHA, world } from './card-inbox'

type World = ReturnType<typeof world>
const LATER = { ...BODY, with: 'Berta Muster' }
const save = (s: World, base_at: string | null, body: Omit<ReceiptEntry, 'at'> = LATER, o: { path?: string; sha256?: string | null } = {}) =>
  saveReceiptEntry(s.db, { path: P, sha256: SHA, base_at, entry: body, ...o }, s.deps, { now: s.now })
const refusal = (code: string, status: number, text?: string) => (err: unknown) =>
  err instanceof ReceiptError && err.code === code && err.status === status && (text === undefined || err.message === text)
// Another device saved: with what it saved
const changed = (current: ReceiptEntry | null) => (err: unknown) => {
  assert.ok(err instanceof EntryChanged && err.status === 409 && err.code === 'entry_changed')
  assert.deepEqual(err.current, current)
  return true
}
// Once, right before the first step whose name matches
const once = (s: World, step: RegExp, fn: () => void | Promise<unknown>) => {
  s.w.before = async name => {
    if (!step.test(name)) return
    s.w.before = null
    await fn()
  }
}

describe('saved beside the photo', () => {
  test('the first entry, then one based on it; every other field of the file stays', async () => {
    const s = world()
    s.photo(P, { data: { ...dataOf({ not_lines: [L2] }), later: 'x' } as ReturnType<typeof dataOf> })
    const first = await save(s, null, BODY)
    assert.deepEqual(Object.keys(first), ['at'])
    const second = await save(s, first.at)
    assert.ok(Date.parse(second.at) > Date.parse(first.at), 'a new one is always the newer')
    assert.deepEqual(s.json(`${P}.data.json`), { v: 1, sha256: SHA, not_lines: [L2], later: 'x', entry: { ...LATER, at: second.at } })
    assert.deepEqual(s.writes, [`${P}.data.json`, `${P}.data.json`])
  })
  test('based on an older one: 409 with the one there, nothing written', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    await assert.rejects(save(s, null), changed(entry()))
    await assert.rejects(save(s, '2026-11-19T13:00:00.000Z'), changed(entry()))
    assert.deepEqual(s.writes, [])
    assert.equal(ENTRY_TEXT.changed, 'Auf einem anderen Gerät geändert')
  })
  test('the same entry again (its answer was lost): saved, with the time it has', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    assert.deepEqual(await save(s, null, BODY), { at: AT })
    assert.deepEqual(s.writes, [])
  })
  test('a photo nobody read yet: its bytes say which it is', async () => {
    const s = world()
    s.photo(P, { read: null })
    await save(s, null, LATER, { sha256: null })
    assert.equal(s.json(`${P}.data.json`)?.sha256, SHA)
  })
  test('what is there can’t be loaded: 503, never overwritten', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.w.before = name => { if (name === `load ${P}.data.json`) throw new Error('down') }
    await assert.rejects(save(s, AT), refusal('receipt_load_failed', 503))
    assert.deepEqual(s.writes, [])
  })
  test('overwritten by another device in the same moment: not said to be saved', async () => {
    const s = world()
    s.photo()
    once(s, /^receipt_claims/, () => { s.photo(P, { data: dataOf({ entry: entry({ with: 'Carl Muster' }) }) }) })
    await assert.rejects(save(s, null), changed(entry({ with: 'Carl Muster' })))
  })
})

describe('saved on the line that has the photo', () => {
  test('its files gone from the inbox: on the line, in one step with a new time', async () => {
    const s = world()
    s.onLine(L1, dataOf({ entry: entry(), not_lines: [L2] }))
    const before = s.line(L1).receipt_search!.at
    const r = await save(s, AT)
    assert.equal(r.line_id, L1)
    assert.deepEqual(s.entryOn(L1), { ...LATER, at: r.at })
    const hand = s.line(L1).receipt_search!.hand!
    assert.deepEqual(hand.data?.not_lines, [L2])
    assert.ok(Date.parse(hand.at) > Date.parse(before))
    assert.equal(s.line(L1).receipt_search!.at, hand.at)
    assert.deepEqual(s.w.claims.map(c => c.bank_line_id), [L1], 'its claim stays')
    assert.deepEqual(s.writes, ['set_line_receipt'])
  })
  test('based on an older one: 409 with the line’s; the same again: saved', async () => {
    const s = world()
    s.onLine(L1, dataOf({ entry: entry() }))
    await assert.rejects(save(s, null), changed(entry()))
    assert.deepEqual(await save(s, null, BODY), { at: AT, line_id: L1 })
    assert.deepEqual(s.writes, [])
  })
  test('a second copy of the photo: its draft never replaces what was confirmed for the first, however new; „Passt“ does', async () => {
    const s = world()
    s.onLine(L1, dataOf({ entry: entry() }))
    const second = pathOf('b')
    s.photo(second)
    const draft = { ...LATER, confirmed: false }
    await assert.rejects(save(s, null, draft, { path: second }), changed(entry()))
    assert.deepEqual(s.entryOn(L1), entry())
    // Nor when it was saved before the first came to the line, and the page clears the copy away
    const kept = s.json(`${second}.data.json`)?.entry
    assert.equal(kept?.with, 'Berta Muster')
    const r = await s.drop({ path: second, lineId: L1, card: true })
    assert.deepEqual([r.status, s.inbox(), s.entryOn(L1)], ['attached', [], entry()])
    // Confirmed, the newer one counts; a draft still takes another draft's place
    const t = world()
    t.onLine(L1, dataOf({ entry: entry() }))
    t.photo(second)
    const { at } = await save(t, null, LATER, { path: second })
    assert.deepEqual(t.entryOn(L1), { ...LATER, at })
    const u = world()
    u.onLine(L1, dataOf({ entry: entry({ confirmed: false }) }))
    u.photo(second)
    assert.equal((await save(u, null, draft, { path: second })).line_id, L1)
  })
  test('booked, skipped, a booking running: said, and nothing changed', async () => {
    const cases = [
      [{ status: 'booked' }, 'line_booked', ENTRY_TEXT.booked], [{ status: 'skipped' }, 'line_skipped', ENTRY_TEXT.skipped],
      [{ bookamat_claim: '2026-11-23T07:59:00.000Z' }, 'line_busy', ENTRY_TEXT.busy], [{ bookamat_pending: { at: 'x' } }, 'line_busy', ENTRY_TEXT.busy],
    ] as const
    for (const [o, code, text] of cases) {
      const s = world()
      s.onLine(L1, dataOf({ entry: entry() }), o as object)
      await assert.rejects(save(s, AT), refusal(code, 409, text))
      assert.deepEqual([s.entryOn(L1), s.writes, s.steps.includes('set_line_receipt')], [entry(), [], false])
    }
    // A claim over three minutes old is none
    const s = world()
    s.onLine(L1, dataOf({ entry: entry() }), { bookamat_claim: '2026-11-23T07:50:00.000Z' })
    assert.equal((await save(s, AT)).line_id, L1)
  })
  test('a booking claims between the look and the step: „gleich nochmals“, the booking’s line as it was', async () => {
    const s = world()
    s.onLine(L1, dataOf({ entry: entry() }))
    once(s, /^set_line_receipt/, () => { s.w.lines[0] = { ...s.line(L1), bookamat_claim: '2026-11-23T08:00:00.000Z' } })
    await assert.rejects(save(s, AT), refusal('line_busy', 409))
    assert.deepEqual(s.entryOn(L1), entry())
  })
  test('saved before the claim: what a booking checks is another, so it books nothing', async () => {
    const s = world()
    s.onLine(L1, dataOf({ entry: entry() }))
    // lib/expenses/book.ts claims a line only with the time it prepared
    const prepared = s.line(L1).receipt_search!.at
    await save(s, AT)
    assert.notEqual(s.line(L1).receipt_search!.at, prepared)
  })
  test('the line has another photo, or it by hand and unread: nothing written there', async () => {
    const s = world()
    s.onLine(L1, null)
    assert.equal(await saveEntryOnLine(s.db, L1, 'b'.repeat(64), entry(), 'newer', s.now), null)
    s.w.lines[0] = { ...s.line(L1), receipt_search: null }
    assert.equal(await saveEntryOnLine(s.db, L1, SHA, entry(), 'newer', s.now), null)
    await assert.rejects(save(s, null), refusal('receipt_gone', 404))
    assert.deepEqual(s.writes, [])
  })
})

describe('the photo moves meanwhile', () => {
  test('nowhere any more: 404, and nothing is left behind', async () => {
    const s = world()
    await assert.rejects(save(s, null), refusal('receipt_gone', 404, ENTRY_TEXT.gone))
    await assert.rejects(save(s, null, LATER, { sha256: null }), refusal('receipt_gone', 404))
    // Discarded while it was saved
    s.photo()
    once(s, /^receipt_claims/, () => { s.w.files.clear() })
    await assert.rejects(save(s, null), refusal('receipt_gone', 404))
    assert.deepEqual(s.inbox(), [])
  })
  test('„Beleg entfernen“ on another device gave it a new name: saved there, and the answer has it', async () => {
    const s = world()
    s.onLine(L1, dataOf({ entry: entry() }))
    const { back } = await s.back(L1)
    const r = await save(s, AT)
    assert.equal(r.path, back)
    assert.deepEqual(s.json(`${back}.data.json`), { v: 1, sha256: SHA, not_lines: [L1], entry: { ...LATER, at: r.at } })
  })
  test('saved in every moment of an attach: on the line in the end, never beside a photo that left', async () => {
    const count = world()
    count.photo(P, { data: dataOf({ entry: entry() }) })
    assert.equal((await count.drop({ lineId: L1, card: true })).status, 'attached')
    const steps = count.steps.length
    assert.ok(steps > 10)
    for (let k = 0; k < steps; k++) {
      const s = world()
      s.photo(P, { data: dataOf({ entry: entry() }) })
      let n = 0
      let saved: Awaited<ReturnType<typeof save>> | null = null
      s.w.before = async () => {
        if (n++ !== k) return
        s.w.before = null
        saved = await save(s, AT)
      }
      assert.equal((await s.drop({ lineId: L1, card: true })).status, 'attached', `step ${k}`)
      assert.deepEqual(s.entryOn(L1), { ...LATER, at: saved!.at }, `step ${k}: ${count.steps[k]}`)
      assert.deepEqual(s.inbox(), [], `step ${k}`)
    }
  })
  test('an attach in every moment of a save: the same', async () => {
    const count = world()
    count.photo(P, { data: dataOf({ entry: entry() }) })
    await save(count, AT)
    for (let k = 0; k < count.steps.length; k++) {
      const s = world()
      s.photo(P, { data: dataOf({ entry: entry() }) })
      let n = 0
      s.w.before = async () => {
        if (n++ !== k) return
        s.w.before = null
        assert.equal((await s.drop({ lineId: L1, card: true })).status, 'attached')
      }
      const r = await save(s, AT)
      assert.equal(r.line_id, L1, `step ${k}: ${count.steps[k]}`)
      assert.deepEqual(s.entryOn(L1), { ...LATER, at: r.at }, `step ${k}`)
      assert.deepEqual(s.inbox(), [], `step ${k}`)
    }
  })
  test('„Beleg entfernen“ in every moment of a save on the line: beside the photo, or still on the line', async () => {
    const count = world()
    count.onLine(L1, dataOf({ entry: entry() }))
    await save(count, AT)
    for (let k = 0; k < count.steps.length; k++) {
      const s = world()
      s.onLine(L1, dataOf({ entry: entry() }))
      let n = 0
      let back = ''
      s.w.before = async () => {
        if (n++ !== k) return
        s.w.before = null
        back = (await s.back(L1)).back!
      }
      const r = await save(s, AT)
      assert.equal(r.path, back, `step ${k}: ${count.steps[k]}`)
      assert.deepEqual(s.json(`${back}.data.json`)?.entry, { ...LATER, at: r.at }, `step ${k}`)
    }
  })
  test('two copies of one photo in the inbox: each keeps its own entry', async () => {
    const s = world()
    s.photo(P, { data: dataOf({ entry: entry() }) })
    s.photo(pathOf('b'), { data: dataOf({ entry: entry({ with: 'Carl Muster' }) }) })
    assert.equal((await save(s, AT)).path, undefined)
    assert.equal(s.json(`${pathOf('b')}.data.json`)?.entry?.with, 'Carl Muster')
  })
})
