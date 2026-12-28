// Nothing the owner was told is safe gets lost, in whatever order things happen (saves.ts in
// photo-world.ts): Mado closed at any step, an answer or the store failing, two tabs, another device.
// Every order for a few short stories, then random orders of longer ones: the same ones each time.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { World } from './photo-world'

// `acts`: what the owner does, in this order. `extra`: what else happens once, at any point
interface Story { name: string; acts: string[]; faults: number; kills: number; extra: string[]; full?: boolean; noDisk?: boolean; slow?: boolean; tabs?: number }
type Pick = (n: number, what: () => string[]) => number

async function run(story: Story, pick: Pick, fresh: boolean): Promise<World> {
  const w = new World()
  w.noDisk = !!story.noDisk
  w.full = w.faulty = !!story.full
  w.slow = !!story.slow
  await w.open(true)
  let act = 0, { faults, kills } = story, tabs = story.tabs ?? 1
  const extra = [...story.extra]
  const knows = (t: World['tabs'][number], path: string) => !!t.saves.find(path) || (w.slow && !w.discardedAt.has(path) && !!t.list?.has(path))
  const once = (what: string) => { extra.splice(extra.indexOf(what), 1) }
  for (let i = 0; i < 120 && !w.bad.length; i++) {
    const live = w.tabs.filter(t => t.alive)
    const go: [string, () => Promise<unknown>][] = []
    for (const { step, variants } of w.ready()) for (const v of variants) {
      if (v !== 'ok' && !faults) continue
      go.push([`${step.label} ${v}`, async () => { if (v !== 'ok') faults--; await w.go(step, v) }])
    }
    for (const t of live) {
      const next = story.acts[act]
      if (next && t === live[live.length - 1 - (act % live.length)]) {
        const path = t.form?.path ?? [...w.photos.keys()].filter(p => knows(t, p)).at(-1)
        go.push([next, async () => {
          act++
          if (next.startsWith('photo')) return w.add(t, Number(next.slice(5)) || w.photos.size + 1)
          if (!path || !knows(t, path)) return
          if (next === 'open') return w.openForm(t, path)
          if (next === 'discard') return w.discard(t, path)
          if (!t.form) w.openForm(t, path)
          if (next === 'passt') return w.passt(t)
          if (next === 'later') return w.away(t)
          if (next === 'undo') return w.undo(t)
          if (next === 'types') return w.types(t)
        }])
      }
      if (kills) for (const yes of [true, false]) go.push([`kill ${yes}`, async () => { kills--; w.kill(t, () => yes); if (!w.tabs.some(t => t.alive)) await w.open(true) }])
      if (extra.includes('list')) go.push(['list', async () => { once('list'); await w.list(t) }])
      if (extra.includes('wake')) go.push(['wake', async () => { once('wake'); await w.wake(t) }])
    }
    if (live.length < tabs) go.push(['tab', async () => { tabs = 1; await w.open(true) }])
    if (extra.includes('attach')) go.push(['attach', async () => { if (w.attach(false)) once('attach') }])
    if (extra.includes('book')) go.push(['book', async () => { if (w.attach(true)) once('book') }])
    if (extra.includes('other')) go.push(['other', async () => { if (w.other()) once('other') }])
    if (extra.includes('roomy')) go.push(['room', async () => { w.full = false; once('roomy') }])
    if (!go.length || (act >= story.acts.length && !w.steps.length)) break
    await go[pick(go.length, () => go.map(g => g[0]))][1]()
  }
  if (!w.bad.length) await w.end(fresh)
  return w
}
const said = (story: Story, w: World) => `${story.name}: ${w.bad.join('; ')}\n  ${w.log.join('\n  ')}`

// Every order: the choices of the last run, the last one that has another counted up
async function every(story: Story): Promise<number> {
  let path: number[] = []
  for (let runs = 1; ; runs++) {
    const sizes: number[] = []
    let at = 0
    const w = await run(story, n => { sizes[at] = n; path[at] ??= 0; return path[at++] }, true)
    assert.deepEqual(w.bad, [], said(story, w))
    let i = at - 1
    while (i >= 0 && path[i] + 1 >= sizes[i]) i--
    if (i < 0) return runs
    path = [...path.slice(0, i), path[i] + 1]
  }
}

async function some(stories: Story[], runs: number, seed: number) {
  // mulberry32
  const r = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  for (let n = 0; n < runs; n++) {
    const story = stories[Math.floor(r() * stories.length)]
    const w = await run(story, (n, what) => {
      // Few of the choices are a closed page or a fault, so that a run gets somewhere
      for (;;) { const i = Math.floor(r() * n); if (!/^kill| (fail|silent|late|lost|cut|auth)$/.test(what()[i]) || r() < 0.25) return i }
    }, r() < 0.5)
    assert.deepEqual(w.bad, [], said(story, w))
  }
}

const SHORT: Story[] = [
  { name: 'a photo, closed at any step', acts: ['photo'], faults: 0, kills: 1, extra: [] },
  { name: 'a photo, closed twice', acts: ['photo'], faults: 0, kills: 2, extra: [] },
  { name: 'a photo, two faults, closed', acts: ['photo'], faults: 2, kills: 1, extra: [] },
  { name: 'a photo and „Passt“, closed', acts: ['photo', 'passt'], faults: 0, kills: 1, extra: [] },
]
const LONG: Story[] = [
  { name: 'draft, „Passt“, change', acts: ['photo', 'later', 'passt', 'later'], faults: 2, kills: 2, extra: ['list', 'wake'] },
  { name: '„Passt“, change, undo', acts: ['photo', 'passt', 'later', 'undo'], faults: 2, kills: 1, extra: ['list', 'wake'] },
  { name: '„Passt“, typed over, undo', acts: ['photo', 'passt', 'types', 'undo'], faults: 2, kills: 1, extra: ['list', 'wake'] },
  { name: '„Passt“, change, opened again, put away', acts: ['photo', 'passt', 'later', 'open', 'later'], faults: 1, kills: 2, extra: ['list'] },
  { name: '„Passt“ twice', acts: ['photo', 'passt', 'passt'], faults: 2, kills: 2, extra: ['list', 'wake'] },
  { name: 'attached and booked elsewhere', acts: ['photo', 'later', 'passt'], faults: 1, kills: 1, extra: ['book', 'list', 'wake'] },
  { name: 'attached elsewhere', acts: ['photo', 'later', 'passt'], faults: 1, kills: 1, extra: ['attach', 'list'] },
  { name: 'changed elsewhere', acts: ['photo', 'later', 'passt', 'later'], faults: 1, kills: 1, extra: ['other', 'list', 'other'] },
  { name: 'typed, never put away', acts: ['photo', 'types', 'types'], faults: 1, kills: 2, extra: ['list', 'wake'] },
  { name: 'typed, then „Passt“, typed again', acts: ['photo', 'types', 'passt', 'types', 'later'], faults: 1, kills: 2, extra: ['list', 'wake'] },
  { name: 'typed over a „Passt“, then „Passt“', acts: ['photo', 'passt', 'types', 'types', 'passt'], faults: 1, kills: 2, extra: ['list'] },
  { name: 'two tabs, typed', acts: ['photo', 'types', 'types', 'passt', 'types'], faults: 1, kills: 1, extra: ['list', 'wake'], tabs: 2 },
  { name: 'discarded', acts: ['photo', 'later', 'discard'], faults: 2, kills: 2, extra: ['wake'] },
  { name: 'three photos', acts: ['photo', 'passt', 'photo', 'later', 'photo'], faults: 2, kills: 1, extra: ['list', 'wake'] },
  { name: 'the same photo twice, typed before it is known', acts: ['photo7', 'passt', 'photo7', 'types', 'passt'], faults: 1, kills: 1, extra: ['list'] },
  { name: 'the same photo twice', acts: ['photo7', 'passt', 'photo7', 'passt'], faults: 1, kills: 1, extra: ['list'] },
  { name: 'two tabs', acts: ['photo', 'later', 'passt', 'later', 'passt'], faults: 1, kills: 1, extra: ['list', 'wake', 'wake'], tabs: 2 },
  { name: 'two tabs, discarded', acts: ['photo', 'later', 'discard'], faults: 1, kills: 1, extra: ['wake', 'wake'], tabs: 2 },
  { name: 'the phone is full', acts: ['photo', 'passt', 'later'], faults: 1, kills: 1, extra: ['list', 'roomy', 'wake'], full: true },
]
const SLOW: Story[] = [
  { name: '„Passt“ again and again', acts: ['photo', 'passt', 'passt', 'passt'], faults: 2, kills: 2, extra: ['list', 'wake'], slow: true },
  { name: 'typed, put away, „Passt“', acts: ['photo', 'types', 'later', 'types', 'passt', 'later'], faults: 1, kills: 2, extra: ['list', 'wake'], slow: true },
  { name: '„Passt“, then a change', acts: ['photo', 'passt', 'later'], faults: 2, kills: 2, extra: ['list', 'wake'], slow: true },
  { name: 'discarded', acts: ['photo', 'passt', 'discard'], faults: 2, kills: 1, extra: ['list', 'wake'], slow: true },
]
const NO_STORE: Story[] = [{ name: 'no store', acts: ['photo', 'later', 'passt', 'later'], faults: 2, kills: 0, extra: ['list', 'wake', 'wake'], noDisk: true }]

describe('nothing said to be safe is lost', () => {
  for (const story of SHORT) test(`every order: ${story.name}`, async () => { assert.ok(await every(story) > 10) })
  // Which guard of saves.ts these runs need is chance: whoever changes one takes each out again and sees
  // a test fail
  test('random orders of longer stories', () => some(LONG, 6000, 2))
  test('random orders, the page used before the phone’s store was read', () => some(SLOW, 2000, 1))
  test('random orders without a store', () => some(NO_STORE, 500, 1))
})
