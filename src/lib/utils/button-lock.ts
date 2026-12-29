/** How long the browser waits for an answer: the routes end within a minute. */
export const ANSWER_MS = 70_000

/**
 * What buttons start, one at a time: a second tap while it runs does nothing, and `show` says what runs (null:
 * nothing). A request that is never answered must not lock them for good, so after ANSWER_MS they are free again,
 * and `late` says so. The signal ends the requests of the work itself then: going on unseen beside the next tap,
 * it would hand over the same file a second time.
 */
export function buttonLock<K>(show: (runs: K | null) => void) {
  let running = false
  return async (what: K, work: (signal: AbortSignal) => Promise<unknown>, late?: () => void): Promise<void> => {
    if (running) return
    running = true
    show(what)
    const limit = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeUp = new Promise<void>(free => {
      timer = setTimeout(() => { limit.abort(new DOMException('No answer in time', 'TimeoutError')); late?.(); free() }, ANSWER_MS)
    })
    try {
      await Promise.race([work(limit.signal), timeUp])
    } finally {
      clearTimeout(timer)
      running = false
      show(null)
    }
  }
}
