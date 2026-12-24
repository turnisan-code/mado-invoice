// Back on a page of Mado (components/receipts/on-return.ts), with a stand-in for the browser's events.
import { afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { onReturn } from '@/components/receipts/on-return'

const real = { document: globalThis.document, window: globalThis.window }
let page: EventTarget & { visibilityState: string }
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] })
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  Object.assign(globalThis, { document: page, window: page })
})
afterEach(() => { mock.timers.reset(); Object.assign(globalThis, real) })
const event = (type: string, o: object = {}) => page.dispatchEvent(Object.assign(new Event(type), o))

test('several events at once: called once, a second later; the next time again', () => {
  let calls = 0
  onReturn(() => { calls++ })
  event('visibilitychange'); event('pageshow', { persisted: true }); event('online')
  mock.timers.tick(999)
  assert.equal(calls, 0)
  mock.timers.tick(1)
  assert.equal(calls, 1)
  event('online'); mock.timers.tick(1_000)
  assert.equal(calls, 2)
})
test('put away, online while put away, or loaded for the first time: not called', () => {
  let calls = 0
  onReturn(() => { calls++ })
  page.visibilityState = 'hidden'
  event('visibilitychange'); event('online'); event('pageshow', { persisted: false })
  mock.timers.tick(5_000)
  assert.equal(calls, 0)
})
test('stopped: not called any more, not even for what came before', () => {
  let calls = 0
  const stop = onReturn(() => { calls++ })
  const other = onReturn(() => { calls++ })
  event('online')
  stop()
  mock.timers.tick(1_000)
  assert.equal(calls, 1)
  other()
  event('visibilitychange'); event('online'); event('pageshow', { persisted: true })
  mock.timers.tick(5_000)
  assert.equal(calls, 1)
})
