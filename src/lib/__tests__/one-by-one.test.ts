// One reading of the lines at a time (utils/one-by-one.ts): each asks Bookamat ten times, one after the other.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { oneByOne } from '../utils/one-by-one'

// A run that ends when told to, and how often it was started
function runs() {
  const ends: ((ok: boolean) => void)[] = []
  const again = oneByOne(() => new Promise<boolean>(resolve => { ends.push(resolve) }))
  return { again, ends }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const open = Symbol('open')
const now = (p: Promise<boolean>) => Promise.race([p, Promise.resolve(open)])

test('asked for while it runs, it runs once more after that — once for all who asked', async () => {
  const { again, ends } = runs()
  const first = again(), second = again(), third = again()
  await settle()
  assert.equal(ends.length, 1)
  ends[0](true)
  await settle()
  // The first has its answer, the others wait for the run begun after they asked
  assert.deepEqual([ends.length, await now(first), await now(second), await now(third)], [2, true, open, open])
  // Asked for during the second: a third, not another beside it
  const fourth = again()
  await settle()
  assert.equal(ends.length, 2)
  ends[1](true)
  await settle()
  assert.deepEqual([ends.length, await now(second), await now(third), await now(fourth)], [3, true, true, open])
  ends[2](true)
  assert.equal(await fourth, true)
  // Nothing left over: asked for later, it runs at once
  void again()
  assert.equal(ends.length, 4)
})

test('a run that failed waits for the one after it: that one read what was asked for too', async () => {
  const { again, ends } = runs()
  const first = again(), second = again()
  ends[0](false)
  await settle()
  assert.deepEqual([ends.length, await now(first)], [2, open])
  ends[1](true)
  assert.deepEqual([await first, await second], [true, true])
  // Both failed, or none came after it: said so
  const third = again(), fourth = again()
  ends[2](false)
  await settle()
  ends[3](false)
  assert.deepEqual([await third, await fourth], [false, false])
  const fifth = again()
  ends[4](false)
  assert.equal(await fifth, false)
})
