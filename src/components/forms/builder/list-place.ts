// The list under a field and a line's small windows are `position: fixed`, as the row they stand in would cut them off.
// Fixed to the window they stay where they are while the page moves, so each is put back to its place every time. By its
// distance from the top only: how high the window is with the phone's keyboard open, the browsers tell differently.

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

// Runs `place`, and again whenever the page scrolls, the window changes or the phone's keyboard comes, until the
// function it returns is called.
function whileItMoves(place: () => void): () => void {
  place()
  const ended = new AbortController()
  for (const event of ['scroll', 'resize']) for (const moves of [window, window.visualViewport]) moves?.addEventListener(event, place, { signal: ended.signal })
  return () => ended.abort()
}

// A line's list of catalogue items, at its field
export function keepAtField(field: HTMLElement, list: HTMLElement): () => void {
  return whileItMoves(() => {
    const view = window.visualViewport
    const rect = field.getBoundingClientRect()
    const seen = view ? { top: view.offsetTop, bottom: view.offsetTop + view.height } : { top: 0, bottom: window.innerHeight }
    const phone = window.matchMedia('(max-width: 639px)').matches
    Object.assign(list.style, listPlace(rect, seen, window.innerHeight), { left: phone ? '1rem' : `${rect.left}px` })
  })
}

// A line's small window (service date, discount), at the button that opened it: below, or `above` where it opened there.
// It ends where the button ends, or further right where a phone's screen would cut it off at the left.
export function buttonPlace(button: HTMLElement, above: boolean, boxWidth = 0) {
  const rect = button.getBoundingClientRect()
  const page = document.documentElement.clientWidth
  return {
    top: `${above ? rect.top - GAP : rect.bottom + GAP}px`,
    transform: above ? 'translateY(-100%)' : 'none',
    right: `${Math.max(EDGE, Math.min(page - rect.right, page - EDGE - boxWidth))}px`,
  }
}

export function keepAtButton(button: HTMLElement, box: HTMLElement, above: boolean): () => void {
  return whileItMoves(() => { Object.assign(box.style, buttonPlace(button, above, box.offsetWidth)) })
}
