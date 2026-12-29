// The list under a field is `position: fixed`, as the row it stands in would cut it off. Fixed to the window it stays
// where it is while the page moves, so it is put back to its field each time. By its distance from the top only: how
// high the window is with the phone's keyboard open, the browsers tell differently.

const HIGHEST = 288
// Between the field and its list, and what stays free at the edge of what can be seen
const GAP = 4
const EDGE = 8
// About four entries: with less than that above the phone's keyboard the list goes above the field
const ENOUGH = 160

interface Edges { top: number; bottom: number }

// Below the field, or above it where the list would run out of the window or the keyboard leaves it too little, and
// there is more room. `seen` is what can be seen of the window: behind the keyboard no entry can be tapped.
export function listPlace(field: Edges, seen: Edges, windowHeight: number) {
  const below = seen.bottom - field.bottom - GAP - EDGE
  const above = field.top - seen.top - GAP - EDGE
  if ((field.bottom + HIGHEST > windowHeight || below < ENOUGH) && above > below) {
    return { top: `${field.top - GAP}px`, transform: 'translateY(-100%)', maxHeight: `min(${HIGHEST}px, ${above}px - env(safe-area-inset-top, 0px))` }
  }
  return { top: `${field.bottom + GAP}px`, transform: 'none', maxHeight: `${Math.min(HIGHEST, below)}px` }
}

// Puts the list to its field, and again whenever the page scrolls, the window changes or the phone's keyboard comes,
// until the function it returns is called.
export function keepAtField(field: HTMLElement, list: HTMLElement): () => void {
  const view = window.visualViewport
  const place = () => {
    const rect = field.getBoundingClientRect()
    const seen = view ? { top: view.offsetTop, bottom: view.offsetTop + view.height } : { top: 0, bottom: window.innerHeight }
    const phone = window.matchMedia('(max-width: 639px)').matches
    Object.assign(list.style, listPlace(rect, seen, window.innerHeight), { left: phone ? '1rem' : `${rect.left}px` })
  }
  place()
  const ended = new AbortController()
  for (const event of ['scroll', 'resize']) for (const moves of [window, view]) moves?.addEventListener(event, place, { signal: ended.signal })
  return () => ended.abort()
}
