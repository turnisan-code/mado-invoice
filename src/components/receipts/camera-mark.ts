// A photo the phone lost. While the camera is open iOS may end Mado's page, and the photo with it: the
// page starts anew and knows nothing. So opening the camera or the photos leaves a mark on this device,
// taken off once the photo can't be lost any more or none was taken. A mark of another page is a photo
// that never arrived, and the buttons say so (ReceiptCamera.tsx) until ✕ or until one of them is tapped.
//
// Without storage (private mode) there is no mark, and nothing is said.

export type TakenFrom = 'camera' | 'library'
export interface Mark { page: string; at: number; from: TakenFrom }

const KEY = 'mado-camera'
// Long enough for a phone taken up again after the weekend; later the receipt is hardly at hand any more
export const MARK_MS = 7 * 86_400_000

/** The mark another page left within the last week; null: nothing is missing. */
export function photoLost(raw: string | null, page: string, now: number): Mark | null {
  if (!raw) return null
  try {
    const m = JSON.parse(raw) as Partial<Mark> | null
    if (!m || typeof m.page !== 'string' || typeof m.at !== 'number' || m.page === page || now - m.at >= MARK_MS) return null
    return { page: m.page, at: m.at, from: m.from === 'library' ? 'library' : 'camera' }
  } catch {
    return null
  }
}

// This page, until it is loaded anew; moving between Mado's pages keeps it
const PAGE = Math.random().toString(36).slice(2)
const listeners = new Set<() => void>()
const get = () => { try { return window.localStorage.getItem(KEY) } catch { return null } }
const put = (value: string | null) => {
  try { if (value === null) window.localStorage.removeItem(KEY); else window.localStorage.setItem(KEY, value) } catch { /* storage blocked */ }
  for (const l of listeners) l()
}
const isMine = () => { try { return (JSON.parse(get() ?? 'null') as Mark | null)?.page === PAGE } catch { return false } }

/** Photos taken on the dashboard before the code that handles them came: here, not in the component, so that they survive a change of page. */
export const box: { files: File[]; from: TakenFrom; done: () => void }[] = []

// Each visit to the camera until its photo is safe, or it was closed without one: a second one can begin
// while the first photo is still on its way. The newest is the mark
const visits: Mark[] = []
const ended = (visit: Mark | undefined) => {
  const i = visit ? visits.indexOf(visit) : -1
  if (i < 0) return
  visits.splice(i, 1)
  const last = visits.at(-1)
  if (last) put(JSON.stringify(last))
  else if (isMine()) put(null)
}

let open: Mark | undefined
const arrived = (): Mark | undefined => {
  const visit = open
  open = undefined
  return visit
}
const closed = () => ended(arrived())

export const cameraMark = {
  /** The camera or the photos are being opened. Another page's mark gives way: its photo is taken anew. */
  set(from: TakenFrom) {
    closed()
    open = { page: PAGE, at: Date.now(), from }
    visits.push(open)
    put(JSON.stringify(open))
    // Older iOS has no `cancel` event: a tap on the page says as well that the camera is closed
    window.addEventListener('pointerdown', closed, { capture: true, once: true })
  },
  /** A photo came: its mark stays until `safe(visit)`, whatever is tapped or taken meanwhile. */
  arrived,
  safe: ended,
  /** Closed without a photo. This alone leaves another page's mark. */
  closed,
  /** ✕ */
  dismiss() { put(null) },
  /** `storage`: another tab, whose camera was open, took its mark off. */
  subscribe(listener: () => void) {
    listeners.add(listener)
    window.addEventListener('storage', listener)
    return () => { listeners.delete(listener); window.removeEventListener('storage', listener) }
  },
  /** The mark as it is stored, while it says that a photo is missing. */
  lost: (): string | null => { const raw = get(); return photoLost(raw, PAGE, Date.now()) ? raw : null },
  none: (): string | null => null,
}
