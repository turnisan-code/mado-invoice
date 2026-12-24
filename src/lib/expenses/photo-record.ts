// What the phone keeps of a card receipt until the server has it: the photo's bytes and what the owner
// entered. One record per photo, under the path it was taken with. The state around it is
// components/receipts/saves.ts.
//
// Pure.
import type { ReceiptEntry } from '@/types'
import type { EntryBody } from './receipt-form'

/** Something typed: which one (`id`), when, and the entry it was based on. */
export interface Note { id: string; entry: EntryBody; base: string | null; at: string }

export interface PhotoRecord {
  v: 1
  key: string                 // the first path; never changes
  path: string                // the path it has now
  user: string                // the account it was made under: no other one's session ever gets it
  taken_at: string | null     // null: not taken on this device, only typed for
  // Its bytes here, as the camera gave them (`raw`) or upright (`made`, with sha256); none here because
  // the server has it (`sent`); none here because this device could not store them (`lost`)
  photo: 'raw' | 'made' | 'sent' | 'lost'
  type: string                // of the bytes here
  sha256: string | null
  tries: number               // how often making it upright was begun: one that ends the page each time is sent as it is
  send: Note | null           // goes by itself: a draft or „Passt“
  kept: Note | null           // a change to a confirmed entry: only „Passt“ sends it
  asked: EntryBody[]          // sent before `send`, without an answer: the server may have one of them
  saved: ReceiptEntry | null  // what the server last confirmed from here: finding it there is no other device's change
  past: string[]              // notes replaced, sent or taken back: a tab that still has one is behind
  discarded: boolean          // „Verwerfen“, until the server confirmed it
  done: string | null         // nothing is left to bring: a mark for other tabs, deleted a day later
}

/**
 * What stands in an open form, stored while it is typed and as the page is put away: one write that
 * reads nothing first, as a page that ends has no time for an answer. One per tab and photo.
 */
export interface Jot {
  key: string                 // the photo's and the tab's
  photo: string               // its record's key
  path: string
  user: string
  note: Note
  way: 'send' | 'kept'        // what it is once the form is put away
  taken_at: string | null
  up: boolean                 // the server had the photo by then
}

export interface Stored { record: PhotoRecord; bytes: ArrayBuffer | null }
/** What a write makes of the record there is. bytes undefined: as they are; null: deleted. */
export type Change = (now: PhotoRecord | null) => { record: PhotoRecord | null; bytes?: ArrayBuffer | null }

/** Every call ends, and rejects when it did nothing or gave no answer in time. */
export interface PhotoStore {
  /** Without the bytes. */
  all(): Promise<{ records: PhotoRecord[]; jots: Jot[] }>
  get(key: string): Promise<Stored | null>
  /** Read, changed and written in one step no other tab can come between. */
  update(key: string, change: Change): Promise<PhotoRecord | null>
  jot(jot: Jot): Promise<void>
  /** Deleted; with an id only if it is still that one: its own tab may have gone on. */
  unjot(key: string, id: string | null): Promise<void>
}

export const DONE_MS = 86_400_000
/** In localStorage while something may wait: only then does a page without receipts load the code for it. */
export const WAITS = 'mado-photos'
export const isDue = (r: PhotoRecord, user: string): boolean => r.v === 1 && r.user === user

// Of two entries for one photo, whether the first goes: never a draft before a „Passt“, else the later one
const counts = (a: Note, b: Note): boolean => (a.entry.confirmed !== b.entry.confirmed ? a.entry.confirmed : a.at >= b.at)

/**
 * This tab's two notes and those the record has from another tab (`foreign`: never seen here). The
 * one that does not go stays as a change, unless a later one says it all.
 */
export function joined(mine: { send: Note | null; kept: Note | null }, foreign: { send: Note | null; kept: Note | null }): { send: Note | null; kept: Note | null } {
  let { send, kept } = mine
  const later = (n: Note) => { if (!kept || n.at > kept.at) kept = n }
  if (foreign.send) {
    if (!send) send = foreign.send
    else {
      const [first, second] = counts(send, foreign.send) ? [send, foreign.send] : [foreign.send, send]
      send = first
      if (second.entry.confirmed || second.at > first.at) later(second)
    }
  }
  if (foreign.kept) later(foreign.kept)
  return { send, kept }
}
