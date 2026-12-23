// The record a phone keeps of a card receipt (photo-record.ts). Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { EntryBody } from '../receipt-form'
import { isDue, joined, type Note, type PhotoRecord } from '../photo-record'

const note = (id: string, confirmed: boolean, second: number): Note => ({ id, base: null, at: `2026-12-23T08:00:0${second}.000Z`, entry: { confirmed } as EntryBody })
const ids = (n: { send: Note | null; kept: Note | null }) => [n.send?.id ?? null, n.kept?.id ?? null]
const NONE = { send: null, kept: null }

describe('two tabs, one photo', () => {
  test('never a draft before a „Passt“, whichever came last; a later draft stays as a change', () => {
    const [passt, later, earlier] = [note('passt', true, 5), note('later', false, 6), note('earlier', false, 4)]
    for (const [a, b] of [[passt, later], [later, passt]]) assert.deepEqual(ids(joined({ ...NONE, send: a }, { ...NONE, send: b })), ['passt', 'later'])
    for (const [a, b] of [[passt, earlier], [earlier, passt]]) assert.deepEqual(ids(joined({ ...NONE, send: a }, { ...NONE, send: b })), ['passt', null])
  })
  test('of two „Passt“ the later one goes, and the other is not lost', () => {
    assert.deepEqual(ids(joined({ ...NONE, send: note('first', true, 1) }, { ...NONE, send: note('second', true, 2) })), ['second', 'first'])
  })
  test('of two changes the later one stays; what only one has is taken', () => {
    assert.deepEqual(ids(joined({ ...NONE, kept: note('a', false, 1) }, { ...NONE, kept: note('b', false, 2) })), [null, 'b'])
    assert.deepEqual(ids(joined({ ...NONE, kept: note('a', false, 3) }, { ...NONE, kept: note('b', false, 2) })), [null, 'a'])
    assert.deepEqual(ids(joined(NONE, { send: note('s', true, 1), kept: note('k', false, 2) })), ['s', 'k'])
  })
})

test('a record is for the account it was made under, and for this version of Mado', () => {
  const r = { v: 1, user: 'a' } as PhotoRecord
  assert.deepEqual([isDue(r, 'a'), isDue(r, 'b'), isDue({ ...r, v: 2 } as unknown as PhotoRecord, 'a')], [true, false, false])
})
