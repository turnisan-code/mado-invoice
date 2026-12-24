// A request sent the moment Mado is back can fail (iOS 18), and several of these events come at once
const BACK_MS = 1_000

/**
 * Mado is in front again, or online: also a page the browser had put away whole. Called once, a second
 * later. Returns how to stop.
 */
export function onReturn(back: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const soon = () => { timer ??= setTimeout(() => { timer = undefined; back() }, BACK_MS) }
  const visible = () => { if (document.visibilityState === 'visible') soon() }
  const shown = (e: PageTransitionEvent) => { if (e.persisted) soon() }
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('online', visible)
  window.addEventListener('pageshow', shown)
  return () => {
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', visible)
    window.removeEventListener('online', visible)
    window.removeEventListener('pageshow', shown)
  }
}
