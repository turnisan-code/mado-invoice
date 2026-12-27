// „44,00 € bar buchen“: what one tap does. The entry goes first, as every „Passt“ does, and it books
// nothing by itself; only when it is there soon after the tap is Mado asked to book exactly that entry.
// The request to book is never stored and never sent again: whatever happens to it, the next one is the
// owner's next tap. So the outbox (saves.ts) knows nothing of booking, and nothing books by itself.
import type { CashAnswer, CashAsk, CashRequest } from '@/lib/expenses/cash-receipt'
import type { CashState, InboxPhoto } from '@/lib/expenses/receipt-data'
import { SETTLE_MS, type EntryBody } from '@/lib/expenses/receipt-form'
import type { Failed } from '@/lib/expenses/receipt-queue'
import { isDone, type Saved } from './saves'

// How long after the tap it still counts. Later the owner may be elsewhere, or have paid by card after all
export const TAP_MS = 15_000
// The answer lost, a list can be ahead of the tap: Mado loads the photo first, and only then writes down that it
// books. One asked for this long after the loss is the last word
const SURE_MS = 9_000

export type CashEnd =
  | CashAnswer
  /** Bookamat was not asked: how the entry was saved, or `late`. */
  | { status: 'unsaved'; saved: Saved | 'late' }
  /** Asked, and no answer came: only the list can say what became of it. */
  | { status: 'lost' }

/** Not `isFailed` (saves.ts): „not booked“ has an `error` too, and is an answer. */
export const isAnswer = (out: CashAnswer | Failed): out is CashAnswer => typeof out === 'object' && 'status' in out

export interface CashDeps {
  save(path: string, tap: Tap): Promise<Saved>
  ask(req: CashRequest): Promise<CashAnswer | Failed>
  /** One began or ended: the page shown may be another one by then. */
  changed(): void
  wait(ms: number): Promise<void>
  now(): number
}

export interface Tap { entry: EntryBody; base: string | null; sha256?: string | null; is?: string }

export function createCash(d: CashDeps) {
  const running = new Map<string, Promise<CashEnd>>()
  const asked = new Map<string, { at: string; key: string; since: number } | null>()
  // What the owner answered for the entry of this `at`; another entry is asked about anew
  const answered = new Map<string, { at: string; keys: string[] }>()
  // Asked, and no answer came: not „noch nicht gebucht“, also with the form closed and opened again, until a
  // list asked for after that has come (`told`). Kept until the last word
  const lost = new Map<string, { since: number; told: boolean }>()

  async function go(path: string, tap: Tap): Promise<CashEnd> {
    const tapped = d.now()
    const saved = await Promise.race([d.save(path, tap), d.wait(TAP_MS).then(() => 'late' as const)])
    // A phone that slept lets a timer sleep with it: the clock counts too
    if (saved === 'late' || !isDone(saved)) return { status: 'unsaved', saved }
    if (d.now() - tapped > TAP_MS) return { status: 'unsaved', saved: 'late' }
    // A statement line has the photo
    if (saved.lineId) return { status: 'unsaved', saved }
    // The photo has another name by now, and the page calls it that: what is known of it goes along
    const name = saved.path ?? path
    if (name !== path) {
      for (const m of [running, answered] as Map<string, unknown>[]) if (m.has(path)) m.set(name, m.get(path))
      d.changed()
    }
    const before = answered.get(name)
    const out = await d.ask({
      path: name, at: saved.at, anyway: before?.at === saved.at ? before.keys : [],
      ...(tap.is ? { is: tap.is } : {}),
    })
    // Used up, unless Mado asks on or says it is not booked: a booking deleted in Bookamat and forgotten here
    // is asked about anew
    if (!isAnswer(out) || (out.status !== 'ask' && out.status !== 'not')) answered.delete(name)
    // The route asks for the session before anything else
    if (out === 'auth') return { status: 'unsaved', saved: 'auth' }
    // „Unklar“ without its row: the list knows it, too. Under both names: the one shown can have the old one yet
    const open = !isAnswer(out) || (out.status === 'unclear' && !out.item)
    for (const n of [path, name]) { if (open) lost.set(n, { since: d.now(), told: false }); else lost.delete(n) }
    if (!isAnswer(out)) return { status: 'lost' }
    asked.set(name, out.status === 'ask' ? { at: saved.at, key: out.ask.key, since: d.now() } : null)
    return out
  }

  return {
    book(path: string, tap: Tap): Promise<CashEnd> {
      const now = running.get(path)
      if (now) return now
      const p = go(path, tap).finally(() => { for (const [name, of] of running) if (of === p) running.delete(name); d.changed() })
      running.set(path, p)
      d.changed()
      return p
    },
    running: (path: string) => running.has(path),
    lost: (path: string) => lost.get(path)?.told === false,
    /** The last word is still to come: the list is asked for again. */
    unsure: () => lost.size > 0,
    /** Called as the list is asked for; what it returns, once that list is shown: it knows them all. */
    asking: () => {
      const at = d.now(), before = [...lost]
      // The clock can have been set back meanwhile
      return () => { for (const [p, l] of before) if (lost.get(p) === l) { if (Math.abs(at - l.since) >= SURE_MS) lost.delete(p); else l.told = true } }
    },
    /** Its question came less than a second ago: a tap on its way was for what stood there before, as in the form. */
    justAsked(path: string) {
      const ago = d.now() - (asked.get(path)?.since ?? 0)
      // The phone's clock can be set back meanwhile: the answers counted no more until it was there again
      return ago >= 0 && ago < SETTLE_MS
    },
    /** „Nein, bar buchen“: the question just asked is answered, for that entry only. */
    agree(path: string) {
      const q = asked.get(path)
      if (!q) return
      const before = answered.get(path)
      answered.set(path, { at: q.at, keys: [...(before?.at === q.at ? before.keys : []), q.key] })
    },
  }
}

/** What the page knows of the open receipt beyond the list: gone with its form. `free`: said of one not booked. */
export interface CashNote { ask?: CashAsk; lost?: boolean; said?: string | null; free?: boolean; notes?: readonly string[] }

export type CashView =
  | { is: 'running' }
  | { is: 'ask'; ask: CashAsk; date: string }   // `date`: the receipt's, as the form has it
  | { is: 'unclear'; lookIn: number }
  | { is: 'booked'; booking: NonNullable<CashState['booking']>; photo: boolean; notes: readonly string[] }
  // The request to book brought no answer, nor did the list
  | { is: 'no_answer' }

/**
 * What stands in the form's place; null: the form. What is booked, or may be, comes before any question:
 * the other device can have been quicker.
 */
export function cashView(running: boolean, item: InboxPhoto | null, note: CashNote | null, date: string | null): CashView | null {
  const c = item?.cash
  if (running) return { is: 'running' }
  if (c?.state === 'booked' && c.booking) return { is: 'booked', booking: c.booking, photo: c.photo !== false, notes: note?.notes ?? [] }
  if (c) return { is: 'unclear', lookIn: c.look_in ?? 0 }
  if (note?.ask) return { is: 'ask', ask: note.ask, date: date ?? '' }
  return note?.lost ? { is: 'no_answer' } : null
}
