// Next shows a page on Back and Forward as it was loaded: a list had the amount from before a price was changed, a client
// added in an invoice was missing, and the settings came with the old IBAN and wrote it back with the next save. A page
// older than the last save is loaded again (src/lib/kept-pages.ts), and no other: Back stays as quick as it is.
import { afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { Shown } from '@/lib/kept-pages'

// Next's own names: one it changes would make every page look old
const next = createRequire(import.meta.url)('next/dist/client/components/app-router-headers') as Record<string, string>
const PAGE = { [next.RSC_HEADER]: '1' }
const IN_ADVANCE = [{ ...PAGE, [next.NEXT_ROUTER_PREFETCH_HEADER]: '1' }, { ...PAGE, [next.NEXT_ROUTER_SEGMENT_PREFETCH_HEADER]: '/_tree' }]
const APP = 'http://localhost:3000', DB = 'http://db.test'

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  mock.method(performance, 'now', () => Date.now())
  Object.assign(globalThis, { window: { location: new URL(APP) } })
})
afterEach(() => { mock.timers.reset(); mock.restoreAll() })

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 10) {
    mock.timers.tick(10)
    for (let i = 0; i < 12; i++) await Promise.resolve()
  }
}

let tabs = 0
// A tab: Next, which loads pages, keeps them and shows them again, and PageTransition around the page that is shown
async function openTab(first: string) {
  const kept = await import(`../kept-pages.ts?tab=${++tabs}`) as typeof import('@/lib/kept-pages')
  const asked: string[] = [], there = new Set([first])
  const at = (address: string) => { const to = new URL(address, APP); return kept.addressOf(to.pathname, to.searchParams) }
  let here = first, shown: Shown = { address: at(first), arrival: null, old: false }, away: (() => void) | undefined
  const page = { fetch: (async input => {
    const answer = tab.answers[new URL(String(input), APP).pathname]
    if (answer === 'never') return new Promise<Response>(() => {})
    await pause(tab.takes)
    if (answer === 'cut') throw new TypeError('Load failed')
    return new Response(null, { status: answer ?? 200 })
  }) as typeof fetch }
  kept.watchRequests(page)

  const ask = (url: string, init?: RequestInit) => page.fetch(url, init).then(res => res.ok, () => false)
  const load = (address: string, headers: Record<string, string> = PAGE) => {
    const to = new URL(address, APP)
    to.searchParams.set(next.NEXT_RSC_UNION_QUERY, 'x1')
    if (headers === PAGE) asked.push(address)
    return ask(to.href, { headers })
  }
  function show(address: string) {
    if (address !== here) tab.leaves()
    here = address
    const last = shown
    shown = kept.nowShown(last, at(address))
    if (shown.arrival === last.arrival) return
    away?.()
    const upToDate = () => { shown = { ...shown, old: false } }
    away = shown.arrival ? kept.bringUpToDate(shown.arrival, {
      reachable: async () => { asked.push('reachable?'); await pause(tab.takes); return tab.up },
      load: () => { void load(here).then(ok => { if (ok) upToDate() }) },
      leaveIt: upToDate,
    }) : undefined
  }
  const tab = {
    // How long an answer takes, whether the database can be reached, answers that are not a plain 200
    takes: 20, up: true, answers: {} as Record<string, number | 'cut' | 'never'>,
    // What the page that is shown does when it is left
    leaves: () => {},
    ask, load, fetch: page.fetch,
    isOld: () => shown.old,
    // A link always loads; Back and Forward only what is not there any more
    async link(address: string, wait = 1000) {
      kept.setsOut(address, 'push')
      there.add(address)
      void load(address)
      await pass(tab.takes + 10)
      show(address)
      await pass(wait)
    },
    async back(address: string, wait = 1000) {
      kept.setsOut(APP + address, 'traverse')
      if (!there.has(address)) void load(address)
      there.add(address)
      show(address)
      await pass(wait)
    },
    // The address alone is written: by a filter, or by a new document's first save
    writes(address: string) { there.add(address); show(address) },
    async refresh() { there.clear(); there.add(here); void load(here); await pass(100) },
    async save(path = '/rest/v1/documents', method = 'PATCH', headers?: Record<string, string>) { void ask(DB + path, { method, headers }); await pass(tab.takes + 10) },
    // What was asked for since the last time, by Next and by us
    took: () => asked.splice(0),
  }
  return tab
}

test('Back to a list after a save loads it again, once, and Forward the document', async () => {
  const tab = await openTab('/invoices')
  await tab.link('/invoices/7')
  await tab.save()
  assert.deepEqual(tab.took(), ['/invoices/7'])
  // It is there at once, and known to be old until the new one is there
  await tab.back('/invoices', 50)
  assert.deepEqual([tab.took(), tab.isOld()], [[], true])
  await pass(1000)
  assert.deepEqual([tab.took(), tab.isOld()], [['reachable?', '/invoices'], false])
  await tab.back('/invoices/7')
  assert.deepEqual(tab.took(), ['reachable?', '/invoices/7'])
  for (const address of ['/invoices', '/invoices/7', '/invoices']) await tab.back(address)
  await pass(60_000)
  assert.deepEqual(tab.took(), [])
})

test('nothing saved: nothing is asked for, whatever the page asked for meanwhile', async () => {
  const tab = await openTab('/invoices')
  await tab.link('/bank')
  for (const [path, method] of [
    ['/rest/v1/bank_lines', 'GET'], ['/rest/v1/settings', 'HEAD'], ['/auth/v1/token?grant_type=refresh_token', 'POST'], ['/auth/v1/logout?scope=others', 'POST'],
    ['/storage/v1/object/list/receipts', 'POST'], ['/storage/v1/object/sign/receipts/a.jpg', 'POST'],
  ]) await tab.save(path, method)
  tab.took()
  await tab.back('/invoices')
  await tab.back('/bank')
  assert.deepEqual([tab.took(), tab.isOld()], [[], false])
})

test('every other request that is no reading is a save, also one that failed: it may have been stored', async () => {
  for (const [path, method, answer, headers] of [
    ['/rest/v1/documents', 'PATCH'], ['/rest/v1/clients', 'POST'], ['/rest/v1/catalogue', 'DELETE'], ['/rest/v1/rpc/replace_document_items', 'POST'],
    ['/storage/v1/object/logos/logo.png', 'POST'], ['/storage/v1/object/receipts', 'DELETE'], ['/auth/v1/user', 'PUT'], ['/auth/v1/factors/f1', 'DELETE'],
    ['/api/invoices/bulk', 'PATCH'], ['/api/bank-lines/7/book', 'POST'], ['/account', 'POST', 200, { 'next-action': 'a1' }],
    ['/rest/v1/documents', 'patch'], ['/rest/v1/documents', 'PATCH', 500], ['/rest/v1/documents', 'PATCH', 'cut'], ['/api/invoices/bulk', 'PATCH', 'cut'],
  ] as [string, string, (number | 'cut')?, Record<string, string>?][]) {
    const tab = await openTab('/invoices')
    await tab.link('/clients')
    if (answer) tab.answers[path] = answer
    await tab.save(path, method, headers)
    tab.took()
    await tab.back('/invoices')
    assert.deepEqual(tab.took(), ['reachable?', '/invoices'], `${method} ${path} ${answer ?? ''}`)
  }
})

test('a page is as new as the beginning of its load, and only a load of the page itself that came counts', async () => {
  // Saved while the page was on its way: it may have the old amount
  const tab = await openTab('/clients')
  tab.takes = 200
  const opened = tab.link('/invoices', 0)
  tab.takes = 20
  await tab.save()
  await opened
  await tab.link('/clients')
  tab.took()
  await tab.back('/invoices')
  assert.deepEqual(tab.took(), ['reachable?', '/invoices'])
  // Loaded in advance for a link in view, or a load that failed: what is kept is still the old page
  await tab.link('/clients')
  await tab.save()
  for (const headers of IN_ADVANCE) void tab.load('/invoices', headers)
  tab.answers['/invoices'] = 500
  void tab.load('/invoices')
  await pass(500)
  delete tab.answers['/invoices']
  tab.took()
  await tab.back('/invoices')
  assert.deepEqual(tab.took(), ['reachable?', '/invoices'])
})

test('watching changes nothing for the one who asks: the same answer, the same failure, an address without its host', async () => {
  const tab = await openTab('/invoices')
  const answers = [tab.ask(`${DB}/rest/v1/clients`, { method: 'POST' }), tab.ask('/invoices?_rsc=x1', { headers: PAGE })]
  tab.answers['/rest/v1/documents'] = 'cut'
  const failed = assert.rejects(tab.fetch(`${DB}/rest/v1/documents`, { method: 'PATCH' }), /Load failed/)
  await pass(50)
  assert.deepEqual(await Promise.all(answers), [true, true])
  await failed
})

test('what the editor saves only when it is left is in the next page, by Back and by a link; nothing unsaved, nothing asked', async () => {
  for (const way of ['back', 'link'] as const) for (const editor of ['/invoices/7', '/quotes/new', '/credit-notes/7?from=1']) {
    const tab = await openTab('/invoices')
    await tab.link(editor)
    tab.took()
    await tab[way]('/invoices')
    assert.deepEqual(tab.took(), way === 'link' ? ['/invoices'] : [], `${editor}, ${way}, nothing unsaved`)
    await tab.link(editor)
    tab.took()
    // First the document, a moment later its lines
    tab.leaves = () => {
      void tab.ask(`${DB}/rest/v1/documents`, { method: 'PATCH' }).then(() => pause(60)).then(() => tab.ask(`${DB}/rest/v1/rpc/replace_document_items`, { method: 'POST' }))
    }
    tab.takes = 300
    await tab[way]('/invoices', 550)
    // Both are waited for
    assert.deepEqual(tab.took(), way === 'link' ? ['/invoices'] : [], `${editor}, ${way}, still saving`)
    tab.leaves = () => {}
    await pass(2000)
    assert.deepEqual(tab.took(), ['reachable?', '/invoices'], `${editor}, ${way}`)
  }
})

test('one who goes on at once is not called back: only the page one stays on is loaded again', async () => {
  // A tap on a link right after Back: before anything is asked, while it is asked, and while something is still saved
  for (const after of [0, 60, 110, 150, 300]) {
    const tab = await openTab('/invoices')
    await tab.link('/settings')
    await tab.link('/catalogue')
    await tab.save()
    tab.takes = 100
    tab.took()
    await tab.back('/settings', after)
    await tab.link('/clients', 3000)
    assert.deepEqual(tab.took().filter(a => a !== 'reachable?'), after < 300 ? ['/clients'] : ['/settings', '/clients'], `${after} ms`)
  }
  const tab = await openTab('/invoices')
  await tab.link('/settings')
  await tab.link('/catalogue')
  await tab.save()
  tab.took()
  await tab.back('/settings', 0)
  await tab.back('/invoices')
  assert.deepEqual(tab.took(), ['reachable?', '/invoices'])
})

test('without a network the page stays as it is and can be used, and is loaded with the next Back', async () => {
  const tab = await openTab('/settings')
  await tab.link('/invoices/7')
  await tab.save()
  tab.up = false
  tab.took()
  await tab.back('/settings')
  assert.deepEqual([tab.took(), tab.isOld()], [['reachable?'], false])
  await pass(60_000)
  assert.deepEqual(tab.took(), [])
  tab.up = true
  await tab.back('/invoices/7')
  tab.took()
  await tab.back('/settings')
  assert.deepEqual(tab.took(), ['reachable?', '/settings'])
})

test('a request that never ends keeps no page waiting: ten seconds, and the settings can be typed in again', async () => {
  const tab = await openTab('/settings')
  await tab.link('/invoices/7')
  await tab.save()
  // A save that iOS cut off
  tab.answers['/rest/v1/clients'] = 'never'
  await tab.save('/rest/v1/clients', 'POST')
  tab.took()
  await tab.back('/settings', 5000)
  assert.deepEqual([tab.took(), tab.isOld()], [[], true])
  await pass(6000)
  assert.deepEqual([tab.took(), tab.isOld()], [['reachable?', '/settings'], false])
  // It keeps up no other page either
  await tab.back('/invoices/7')
  assert.deepEqual(tab.took(), ['reachable?', '/invoices/7'])
  // The load itself: usable after a while, and still known to be old
  await tab.save()
  tab.answers['/settings'] = 'never'
  await tab.back('/settings', 5000)
  assert.deepEqual([tab.took(), tab.isOld()], [['reachable?', '/settings'], true])
  await pass(6000)
  assert.deepEqual([tab.took(), tab.isOld()], [[], false])
  await tab.back('/invoices/7')
  await pass(10_000)
  delete tab.answers['/settings']
  tab.took()
  await tab.back('/settings')
  assert.deepEqual(tab.took(), ['reachable?', '/settings'])
})

test('a page that Next loads by itself is not loaded a second time', async () => {
  const tab = await openTab('/invoices')
  await tab.link('/recurring')
  await tab.save('/rest/v1/recurring_schedules')
  // router.refresh() after a save throws all kept pages away
  await tab.refresh()
  tab.took()
  await tab.back('/invoices')
  assert.deepEqual([tab.took(), tab.isOld()], [['/invoices'], false])
  // Both are new now
  await tab.back('/recurring')
  await tab.back('/invoices')
  assert.deepEqual(tab.took(), [])
})

test('a filter writes its own address: the same page, as old as it was', async () => {
  const tab = await openTab('/invoices')
  await tab.link('/invoices/7')
  await tab.save()
  tab.took()
  // Chosen right after Back: the list is loaded with it
  await tab.back('/invoices', 50)
  tab.writes('/invoices?status=draft')
  assert.equal(tab.isOld(), true)
  await pass(1000)
  assert.deepEqual([tab.took(), tab.isOld()], [['reachable?', '/invoices?status=draft'], false])
  // Another filter on the new list, a document, and Back without a save
  tab.writes('/invoices?status=paid')
  await tab.link('/invoices/7')
  tab.took()
  await tab.back('/invoices?status=paid')
  assert.deepEqual(tab.took(), [])
})

test('the page a new document is typed in is never loaded: its first save gives it its own address', async () => {
  const tab = await openTab('/invoices')
  await tab.link('/invoices/new')
  await tab.link('/clients')
  await tab.save()
  tab.took()
  // Back to it, typed at once and saved by itself, while it is known to be old
  await tab.back('/invoices/new', 50)
  tab.writes('/invoices/8')
  await pass(20_000)
  assert.deepEqual([tab.took(), tab.isOld()], [[], false])
  // Come back to later on, it is a page like any other
  await tab.link('/clients')
  tab.took()
  await tab.back('/invoices/8')
  assert.deepEqual(tab.took(), ['reachable?', '/invoices/8'])
})

const code = (file: string) => readFileSync(join(import.meta.dirname, '../../', file), 'utf8').replace(/^\s*\/\/.*$/gm, '')

test('every request is seen from the start, and the page alone is loaded again', () => {
  const start = code('instrumentation-client.ts')
  assert.match(start, /^watchRequests\(window\)$/m)
  assert.match(start, /^export const onRouterTransitionStart = setsOut$/m)
  const page = code('components/layout/PageTransition.tsx')
  // router.refresh() would throw all the other kept pages away, with the place one was at in each
  assert.match(page, /load: \(\) => startTransition\(\(\) => \{\s+router\.replace\(window\.location\.pathname \+ window\.location\.search, \{ scroll: false \}\)\s+upToDate\(\)\s+\}\)/)
  assert.doesNotMatch(page, /router\.refresh/)
  // The small request before it: no second try, and an end
  assert.match(page, /\.retry\(false\)\.abortSignal\(AbortSignal\.timeout\(\d+\)\)\)\.error/)
})

test('a part that keeps its own copy of what was loaded cannot be typed in while it is old, and starts anew', () => {
  assert.match(code('components/layout/PageTransition.tsx'), /<div key=\{String\(old\)\} inert=\{old\} /)
  for (const [page, part] of [['settings', 'SettingsForm'], ['catalogue', 'CatalogueManager'], ['account', 'TwoFactorSettings'], ['clients/[id]', 'ClientRates']]) {
    assert.match(code(`app/(app)/${page}/page.tsx`), new RegExp(`<AsStored><${part} [^\\n]*/></AsStored>`), page)
  }
})
