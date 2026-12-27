// The card receipts from the phone and the statement page (Job 2): once the page shows the lines, it
// reads the photos under „Belege“ nobody read yet, asks which debit each belongs to, and attaches
// them one after the other (/api/receipts, /api/bank-lines/drop `card`; the server decides each
// again). Gmail and Claude wait for the end of the run, whatever its outcome: a photo attached is no
// search and no question. Nothing is booked here.
//
// Pure and client-safe: the page passes its requests, the tests stand-ins.
import type { MatchAnswer, OpenWhy } from './photo-match'
import type { InboxPhoto } from './receipt-data'

// 'waiting': nothing said yet — most visits find no photo; 'reading': photos are there
export type PhoneRunStep = 'waiting' | 'reading' | 'attaching' | 'done'

// Photos read before the match, and until when one is begun: each may take up to a minute, and the
// lines' own searches wait. The others are read under „Belege“, or on the next visit
export const PHONE_READS_MAX = 5
export const PHONE_READS_MS = 30_000

/** A request that failed: worded for the owner; `status` null: no answer came. */
export class PhoneRequestError extends Error {
  constructor(message: string, readonly status: number | null) { super(message) }
}

export interface PhoneRunIo {
  list: () => Promise<InboxPhoto[]>
  read: (path: string) => Promise<InboxPhoto>
  match: () => Promise<Pick<MatchAnswer, 'pairs' | 'open'>>
  // Whether the line has the photo now; false: it can't be this one's any more
  attach: (path: string, lineId: string) => Promise<boolean>
  // Resolves once no booking and no drop runs (or the page is left)
  idle: () => Promise<void>
  // A line the owner has open, or an edit of theirs not saved yet: left for the next visit. Read as
  // the request is about to go
  skip: (lineId: string) => boolean
  step: (step: PhoneRunStep) => void
  // The list left the page: nothing more is begun
  stopped: () => boolean
  now: () => number
}

export type PhoneRunResult = {
  attached: string[]     // the lines a photo went to, or that got what was left of one
  count: number          // the photos attached, to say
  waiting: string[]      // the lines a photo may belong to that didn't go there: not ticked by themselves
  changed: boolean       // lines may have changed: they are read again
  error: string | null   // the first request that failed, to say
}

// Taken, gone or booked meanwhile: no error, the next visit tries again
const passedOver = (err: unknown): boolean => err instanceof PhoneRequestError && (err.status === 404 || err.status === 409)
// A photo left to the owner may be this line's: not one paid in cash or taken off it, nor where the
// debit can't take one
const MAY_BE_ITS: ReadonlySet<OpenWhy> = new Set<OpenWhy>(['several', 'no_stamp', 'none'])
// One booked as paid in cash, or that may be, is no debit's: it takes no reading, and no match
const neverRead = (p: InboxPhoto): boolean => !p.read && !p.photo && !p.unread && !p.load_failed && !p.line && !p.cash

async function runOnce(io: PhoneRunIo, before: PhoneRunResult): Promise<PhoneRunResult> {
  const out: PhoneRunResult = { ...before, attached: [...before.attached] }
  const waits = new Set<string>()
  const failed = (err: unknown) => { if (!passedOver(err)) out.error ??= err instanceof Error ? err.message : String(err) }
  try {
    const photos = [...await io.list()]
    if (!photos.length || io.stopped()) return out
    io.step('reading')
    const begun = io.now()
    let reads = 0
    for (const [k, p] of photos.entries()) {
      if (io.stopped() || reads >= PHONE_READS_MAX || io.now() - begun >= PHONE_READS_MS) break
      if (!neverRead(p)) continue
      reads++
      try { photos[k] = await io.read(p.path) } catch (err) { failed(err) }
    }
    if (io.stopped()) return out
    // What is left of a photo a line has already, then the photos that belong to one
    const jobs = photos.flatMap(p => (p.line ? [{ path: p.path, lineId: p.line.id, fresh: false }] : []))
    if (photos.some(p => !p.line && !p.load_failed && !p.cash)) {
      const { pairs, open } = await io.match()
      for (const { path, lineId } of pairs) { jobs.push({ path, lineId, fresh: true }); waits.add(lineId) }
      for (const o of open) if (MAY_BE_ITS.has(o.why)) for (const id of o.lineIds) waits.add(id)
    }
    if (!jobs.length) return out
    await io.idle()
    if (io.stopped()) return out
    io.step('attaching')
    for (const { path, lineId, fresh } of jobs) {
      if (io.stopped()) break
      if (io.skip(lineId)) continue
      try {
        if (!await io.attach(path, lineId)) continue
        out.attached.push(lineId)
        out.changed = true
        if (fresh) out.count++
      } catch (err) {
        failed(err)
        if (err instanceof PhoneRequestError && err.status === 404) waits.delete(lineId)
        if (passedOver(err)) continue
        // It may have been attached all the same: the lines are read again
        out.changed = true
        if (err instanceof PhoneRequestError && err.status === null) break
      }
    }
  } catch (err) {
    failed(err)
  } finally {
    out.waiting = [...waits].filter(id => !out.attached.includes(id))
  }
  return out
}

/**
 * The page's runs, one at a time: a list drawn again (a new upload) while a run is under way waits
 * for the request that one still has open — so no photo is read twice —, and takes over the lines it
 * attached to and could not show any more. A run never throws: what failed is in its `error`.
 */
export function phoneRuns() {
  const none: PhoneRunResult = { attached: [], count: 0, waiting: [], changed: false, error: null }
  let before: Promise<PhoneRunResult> = Promise.resolve(none)
  return {
    run(io: PhoneRunIo): Promise<PhoneRunResult> {
      const mine = before.then(left => (io.stopped() ? left : runOnce(io, left)))
      before = mine.then(out => (io.stopped() ? { ...out, error: null } : none))
      return mine
    },
  }
}
