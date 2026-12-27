// What the „Kontoauszug“ page keeps of its own while the owner and its automatic runs work on the
// lines (src/components/bank/ExpenseLines.tsx): a tick that holds only for the Claude answer and the
// photo it was given under, the owner's own copy of a line's review until the lines are read again
// after it was saved, an automatic Gmail search an earlier drawing of the list sent and never saw
// end, the asks to Claude a list did not live to see end, and „N buchen“ going on by itself with the
// lines a request had no time for (D24). The server decides again on every request: this only keeps
// the page from showing, ticking or asking with what is out of date.
//
// Pure and client-safe.
import type { BankLineReview } from '@/types'
import { handReadOf } from './receipt-state'
import { parseReview } from './review'

/**
 * A tick the owner gave a line, or took from it, with the Claude answer (LineView.ai.at; null: none)
 * and the Beleg by hand (photoKey) it was given under, and whether the line asked „Noch für 2026?“ then.
 */
export type Tick = { on: boolean; ai: string | null; photo: string | null; asked?: boolean }

/**
 * Which Beleg by hand the line has, and what the owner entered for it on the phone and when (Job 2):
 * another photo or another entry books something else. null: none read.
 */
export const photoKey = (line: Parameters<typeof handReadOf>[0]): string | null => {
  const hand = handReadOf(line)
  return hand ? `${hand.sha256}:${hand.data?.entry?.at ?? ''}` : null
}

/**
 * The owner's tick on a line as it counts now: only under the Claude answer it was given under —
 * an answer that came since (or one that went) makes it none, and the line is ticked as the page
 * ticks a line by itself. Another Beleg (`photo`) ends a tick too, but not an untick: a line the
 * owner took out is not ticked again by a photo from the phone. Nor does a tick answer a question
 * the line didn't ask then (`asked`: „Noch für 2026?“ again, its Buchungsdatum cleared or gone
 * back). undefined: no tick of the owner's counts.
 */
export function tickOf(tick: Tick | undefined, aiAt: string | null | undefined, photo: string | null, asked = false): boolean | undefined {
  if (!tick || tick.ai !== (aiAt ?? null) || (tick.on && (tick.photo !== photo || (asked && !tick.asked)))) return undefined
  return tick.on
}

// A value with its objects' keys in one order (the database keeps its own): reviews compared as data
export const canonical = (v: unknown): unknown => (Array.isArray(v) ? v.map(canonical)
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

/**
 * D24: the results of a booking request that sent nothing for a line for want of time in its run
 * (lib/expenses/book.ts): 'timeout' — not claimed, or a lookup of an earlier attempt that ran out
 * of time, nothing posted —, and 'receipt_no_time' — a line that needs its Beleg, not posted
 * without the time to attach it. Its claim released and its journal cleared, the line is sent
 * again as the owner would book it again; any other result ('unconfirmed', 'in_progress',
 * 'changed' …) is the line's answer and never sent again by itself — 'receipt_load_failed' too
 * (D24 (3/3)): the storage failed its Beleg twice in the request, seconds later it is no better.
 */
export const OUT_OF_TIME_CODES: ReadonlySet<string> = new Set(['timeout', 'receipt_no_time'])

/**
 * D24: further requests per turn of „N buchen“ at most. A request has 50 s; a line that needs its
 * Beleg is posted with 18 s left, so a request books far more than one line (the owner's 14 lines
 * on 16 Dec 2026: 11, the 3 left need one more). Three more cover a turn of 15 even when Bookamat
 * answers slowly (about 4 lines a request: 4 + 4 + 4 + 3) and keep a turn under 4 × 60 s;
 * anything slower is said („Keine Zeit mehr …“), and the owner books again.
 */
export const MAX_CONTINUES = 3

type BookResultLike = { id: string; status: string; code?: string }
const outOfTime = (r: BookResultLike | undefined): boolean => !!r && r.status === 'error' && !!r.code && OUT_OF_TIME_CODES.has(r.code)

/**
 * D24: „N buchen“ in turns of `chunk` lines, each line with the fingerprint the page showed; the
 * lines a request had no time for (OUT_OF_TIME_CODES) are sent again, with the same fingerprints,
 * in further requests of their own — only while the request before settled at least one line,
 * and at most `maxContinues` times a turn. `send`: one request, its results, null when it failed
 * (the page says so: nothing more is sent, and the lines it carried have no result — their
 * outcome is not known); a line a request ran for but did not answer (a body that could not be
 * read) has none either. `onContinue`: before each further request, with its number of lines,
 * and 0 as a turn after the first starts (no line of it is sent again). The results: each line's
 * last, in the order the lines first had one.
 */
export async function bookInTurns<E extends { id: string }, R extends BookResultLike>(
  entries: readonly E[],
  send: (entries: E[]) => Promise<readonly R[] | null>,
  opts: { chunk: number; maxContinues?: number; onContinue?: (count: number) => void },
): Promise<{ items: R[]; failed: boolean }> {
  const max = opts.maxContinues ?? MAX_CONTINUES
  const last = new Map<string, R>()
  for (let i = 0; i < entries.length; i += opts.chunk) {
    // D24 review: the count of a turn before is not said while fresh lines go
    if (i > 0) opts.onContinue?.(0)
    let batch = entries.slice(i, i + opts.chunk)
    for (let further = 0; ; further++) {
      const got = await send(batch)
      if (!got) {
        for (const e of batch) last.delete(e.id)
        return { items: [...last.values()], failed: true }
      }
      for (const r of got) last.set(r.id, r)
      const byId = new Map(got.map(r => [r.id, r]))
      // D24 review: a line the request ran for and did not answer may be booked now — its
      // „Keine Zeit mehr … nichts gesendet“ of the request before is no longer true
      for (const e of batch) if (!byId.has(e.id)) last.delete(e.id)
      const left = batch.filter(e => outOfTime(byId.get(e.id)))
      // No progress (nothing settled), or the turn's further requests spent: the lines left
      // keep their „Keine Zeit mehr …“
      if (!left.length || !got.some(r => !outOfTime(r)) || further >= max) break
      opts.onContinue?.(left.length)
      batch = left
    }
  }
  return { items: [...last.values()], failed: false }
}
