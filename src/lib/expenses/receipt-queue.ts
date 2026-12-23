// The photos under „Belege“ are read one after the other (Job 2): each once, a failed one again only
// when the owner asks for it — every reading costs money, and a photo that can't be read stays so.
//
// Pure: the page hands in the request and keeps one queue for as long as it is open.
import type { InboxPhoto } from './receipt-data'

// How a request to Mado or its storage ended when it brought nothing: signed out, no network, or why
export type Failed = 'auth' | 'offline' | { error: string }
export type ReadAnswer = { item: InboxPhoto } | Failed

export interface ReadQueue {
  // `again`: also one that was answered already („Nochmals lesen“)
  ask(path: string, again?: boolean): void
  state(path: string): 'waiting' | 'reading' | ReadAnswer | null
}

/** `changed`: a photo's state is another; ask `state` for it. */
export function createReadQueue(d: { read(path: string): Promise<ReadAnswer>; changed(): void }): ReadQueue {
  const states = new Map<string, 'waiting' | 'reading' | ReadAnswer>()
  const waiting: string[] = []
  let busy = false
  const set = (path: string, state: 'waiting' | 'reading' | ReadAnswer) => { states.set(path, state); d.changed() }

  async function run() {
    if (busy) return
    busy = true
    for (let path = waiting.shift(); path !== undefined; path = waiting.shift()) {
      set(path, 'reading')
      set(path, await (async () => d.read(path))().catch((e: unknown): ReadAnswer => ({ error: e instanceof Error ? e.message : String(e) })))
    }
    busy = false
  }
  return {
    ask(path, again = false) {
      const state = states.get(path)
      if (state === 'waiting' || state === 'reading' || (state && !again)) return
      waiting.push(path)
      set(path, 'waiting')
      void run()
    },
    state: path => states.get(path) ?? null,
  }
}
