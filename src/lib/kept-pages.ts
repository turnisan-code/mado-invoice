// Next keeps every page as it was loaded and shows it again on Back and Forward: the list had the amount from before a
// price was changed, and saving the bank's name in such settings wrote the old IBAN back. Noted here is what this tab
// saved and when each page was loaded, so that a page one comes back to is loaded again when something was saved since,
// and only then (components/layout/PageTransition.tsx).
import type { RouterTransitionType } from 'next'

// Sent by POST, and nothing is different afterwards: the session renewed or ended, files listed, links to them made
const CHANGES_NOTHING = /\/auth\/v1\/(token|logout)|\/storage\/v1\/object\/(list|sign)\//
// Over in a moment and worth waiting for. Claude's answer to an expense takes a minute, a photo's upload as well
const BRIEF = /\/(rest|auth)\/v1\//
// The editor saves what was typed last when it is left, and by then the next page is there
const SAVES_WHEN_LEFT = /^\/(invoices|quotes|credit-notes)\/[^?]/
// Between two requests of one save lies less than this
const QUIET_MS = 100
// One that iOS cut off may never end: nothing waits longer for it
const LONGEST_MS = 10_000

let saves = 0
let quietSince = -Infinity
let going: { to: string; back: boolean } | null = null
// What was sent and is waited for, and when
const underWay = new Map<Promise<Response>, number>()
// An address, and how many saves there were when its last load began: a load may or may not see what is saved meanwhile
const loads = new Map<string, number>()

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const since = (time: number) => performance.now() - time
const pathOf = (address: string) => address.split('?')[0]
const isOld = (address: string) => (loads.get(address) ?? 0) < saves
const isBusy = () => since(quietSince) < QUIET_MS || [...underWay.values()].some(sent => since(sent) < LONGEST_MS)

/** An address as it is compared here: `usePathname()` and `useSearchParams()` give the same */
export const addressOf = (path: string, search: { toString(): string }) => `${path}?${search}`

/** Sees every request of the page, whoever makes it: a save forgotten here would be a list that stays old. */
export function watchRequests(page: { fetch: typeof fetch }) {
  const ask = page.fetch.bind(page)
  page.fetch = (input, init) => {
    const answer = ask(input, init), url = String(input), headers = new Headers(init?.headers)
    const wait = (over: (ok: boolean) => void) => {
      underWay.set(answer, performance.now())
      void answer.then(res => res.ok, () => false).then(ok => { underWay.delete(answer); quietSince = performance.now(); over(ok) })
    }
    if (!/^(GET|HEAD)$/i.test(init?.method ?? 'GET')) {
      // One that failed or whose answer got lost counts too: the change may have been stored
      const saved = () => { if (!CHANGES_NOTHING.test(url)) saves++ }
      if (BRIEF.test(url)) wait(saved)
      else void answer.then(saved, saved)
    } else if (headers.has('rsc') && !headers.has('next-router-prefetch') && !headers.has('next-router-segment-prefetch')) {
      // Next loads a page: these headers are in its guide „CDN caching“. In advance, for a link in view, it is not the page
      const to = new URL(url, window.location.href)
      to.searchParams.delete('_rsc')
      const began = saves
      wait(ok => { if (ok) loads.set(addressOf(to.pathname, to.searchParams), began) })
    }
    return answer
  }
}

/** One sets out for another page, or this one again (Next's hook, src/instrumentation-client.ts). */
export function setsOut(href: string, type: RouterTransitionType) {
  const to = new URL(href, window.location.href)
  going = { to: addressOf(to.pathname, to.searchParams), back: type === 'traverse' }
  quietSince = performance.now()
}

export interface Arrival { address: string; from: string; old: boolean }
/** The page in view: how one came to it, and whether it is known to be older than the last save. */
export interface Shown { address: string; arrival: Arrival | null; old: boolean }

/** What is shown at `address`, after what was shown last. */
export function nowShown(last: Shown, address: string): Shown {
  if (going?.to === address) {
    const old = going.back && isOld(address)
    return { address, arrival: { address, from: last.address, old }, old }
  }
  // Nobody set out for it: a filter wrote its address, or a new document got its own with the first save. It is the
  // same page still, as old as it was; and a new document's page must not be loaded while one is typing in it
  if (!loads.has(address)) loads.set(address, loads.get(last.address) ?? 0)
  const same = pathOf(address) === pathOf(last.address)
  return { address, arrival: same ? last.arrival : null, old: same && last.old }
}

/** Loads the page one came to again if something was saved since it was loaded: once, and never into the next move. */
export function bringUpToDate({ address, from, old }: Arrival, page: { reachable(): Promise<boolean>; load(): void; leaveIt(): void }) {
  if (!old && !SAVES_WHEN_LEFT.test(from)) return
  let here = true
  const quiet = async () => {
    while (here && isBusy()) await pause(QUIET_MS / 2)
    return here
  }
  void (async () => {
    await pause(QUIET_MS)
    if (await quiet() && isOld(address) && await page.reachable() && await quiet()) {
      page.load()
      // By then the new content is there, or it will not come any more
      await pause(LONGEST_MS)
    }
    if (here) page.leaveIt()
  })()
  return () => { here = false }
}
