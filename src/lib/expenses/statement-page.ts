// What the „Kontoauszug“ page keeps of its own while the owner and its automatic runs work on the
// lines (src/components/bank/ExpenseLines.tsx): a tick that holds only for the Claude answer it was
// given under, the owner's own copy of a line's review until the lines are read again after it was
// saved, an automatic Gmail search an earlier drawing of the list sent and never saw end, and the
// asks to Claude a list did not live to see end. The server decides again on every request: this
// only keeps the page from showing, ticking or asking with what is out of date.
//
// Pure and client-safe.
import type { BankLineReview } from '@/types'
import { parseReview } from './review'

/**
 * A tick the owner gave a line, or took from it, with the Claude answer it was given under
 * (LineView.ai.at; null: none).
 */
export type Tick = { on: boolean; ai: string | null }

/**
 * The owner's tick on a line as it counts now: only under the Claude answer it was given under —
 * an answer that came since (or one that went) makes it none, and the line is ticked as the page
 * ticks a line by itself. undefined: no tick of the owner's counts.
 */
export function tickOf(tick: Tick | undefined, aiAt: string | null | undefined): boolean | undefined {
  return tick && tick.ai === (aiAt ?? null) ? tick.on : undefined
}

// A value with its objects' keys in one order (the database keeps its own): reviews compared as data
const canonical = (v: unknown): unknown => (Array.isArray(v) ? v.map(canonical)
  : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])]))
    : v)

/**
 * Whether the owner's copy of a review is the review the lines were read with, once it is saved
 * as the server saves it (lib/expenses/review.ts parseReview: trimmed, empty parts left out):
 * „Adobe “ as the owner is typing it is „Adobe“ as saved. Not when either is no review the server
 * takes.
 */
export function sameReview(local: BankLineReview, loaded: BankLineReview | null | undefined): boolean {
  const a = parseReview(local)
  const b = parseReview(loaded ?? {})
  return !!a && !!b && JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

/**
 * Whether the page shows its own copy of a line's review rather than the one the lines were read
 * with: while the copy holds an edit not saved yet (or one that cannot be saved), while it is the
 * review as read once saved (`same`, sameReview: what the owner is typing stays as typed), and
 * until the lines are read again after its last save — a line changed as late as that save, or
 * later (updated_at), brings the review back as saved, or as another tab changed it since. A time
 * missing or unreadable keeps the copy.
 */
export function localReviewShown(
  local: { unsaved: boolean; savedAt: string | null | undefined; same?: boolean },
  lineUpdatedAt: string | null | undefined,
): boolean {
  if (local.unsaved || local.same) return true
  const saved = Date.parse(local.savedAt ?? '')
  const line = Date.parse(lineUpdatedAt ?? '')
  if (!Number.isFinite(saved) || !Number.isFinite(line)) return true
  return line < saved
}

/**
 * An automatic Gmail search of a line, sent: the line's last search when it was sent
 * (receipt_search.at; null: none) and when it is over at the latest (the route's time and a margin).
 */
export type GmailFlight = { from: string | null; until: number }

// How long a search may run: the receipts route's maxDuration (60 s) and a margin
export const GMAIL_FLIGHT_MS = 70_000

/**
 * Whether Claude still waits for a line's automatic Gmail search (decision D14: the receipt it
 * attaches is part of what Claude reads): one the list sent and never saw end — it was drawn
 * again meanwhile — until the lines show a search other than the one it started from, or its time
 * is over.
 */
export function gmailHeld(flight: GmailFlight | undefined, searchAt: string | null | undefined, now: number): boolean {
  return !!flight && (searchAt ?? null) === flight.from && now < flight.until
}

/**
 * D23 review: whether a Beleg the page uploaded on a line is surely not the line's after its PATCH
 * failed — only a refusal (4xx) says so. No answer, or a 5xx, may come after the line was set to
 * it: the copy stays (receipts.ts thrownStep: an unused copy harms nothing, a line whose copy is
 * gone loses its Beleg).
 */
export const copyRefused = (res: { status: number } | null): boolean => !!res && res.status >= 400 && res.status < 500

// How long an ask may run: the classify route's maxDuration (60 s) and a margin
export const ASK_FLIGHT_MS = 70_000

/**
 * The asks a list did not live to see end — it was drawn again (a new upload, the file removed)
 * while they ran; each goes on, and its answer is written all the same. The lines are read again
 * once: when the last of them has ended, or when their time is over at the latest; with no list on
 * the page then, by the next one drawn. None is asked again. `timers`: the clock and timers (the
 * page's own; the tests' stand-ins).
 */
export function orphanAsks(timers: {
  now: () => number
  set: (run: () => void, ms: number) => unknown
  clear: (handle: unknown) => void
}) {
  const until = new Map<string, number>()
  const readers = new Set<() => void>()
  let timer: unknown = null
  let due = false
  const read = () => {
    if (timer !== null) timers.clear(timer)
    timer = null
    until.clear()
    const reader = readers.values().next().value
    if (reader) reader()
    else due = true
  }
  return {
    // A list went with this ask running, over at `at` at the latest
    orphan(id: string, at: number) {
      until.set(id, at)
      if (timer !== null) timers.clear(timer)
      timer = timers.set(read, Math.max(0, Math.max(...until.values()) - timers.now()))
    },
    // An ask ended: the lines are read again once the last orphan has
    ended(id: string) {
      if (until.delete(id) && !until.size) read()
    },
    // How many orphans are still running
    get running(): number { return until.size },
    // A list drawn: it reads the lines for the orphans (one reading due before it was drawn, at
    // once); what it calls when it goes
    attach(reader: () => void): () => void {
      readers.add(reader)
      if (due) {
        due = false
        reader()
      }
      return () => { readers.delete(reader) }
    },
  }
}
