// What „bar buchen“ sends and what comes back: shared by the phone and the route.
import type { InboxPhoto } from './receipt-data'

/**
 * `at`: the entry the owner sees; another one stored meanwhile is not booked. `anyway`: the questions
 * answered so far, by their key. `is`: the booking in Bookamat the owner tapped as this receipt's.
 */
export interface CashRequest { path: string; at: string; anyway: string[]; is?: string }

export type CashAsk = { key: string } & (
  | { kind: 'year'; year: number }
  // What speaks against it at a statement line too (a photo not read, something for the Anlagenverzeichnis;
  // from abroad only if a rate was entered), a large tip, or what Bookamat takes only otherwise
  | { kind: 'notes'; texts: string[] }
  | { kind: 'card_words' }
  | { kind: 'card_debit'; lines: { id: string; label: string }[] }
  | { kind: 'same_receipt'; path: string; label: string }
  | { kind: 'in_bookamat'; bookings: { id: string; label: string }[] }
)

/**
 * Every end the server knows for certain comes as one of these, with HTTP 200; no answer at all is the
 * phone's to look up. `item`: the receipt as the list would show it now, so that the page needs no other
 * request to be right; null once it is not there any more, or could not be read.
 */
export type CashAnswer = { item: InboxPhoto | null } & (
  | { status: 'booked'; notes: string[] }
  | { status: 'ask'; ask: CashAsk }
  | { status: 'not'; code: string; error: string; detail?: Record<string, unknown> }
  // `item.cash` says whether it is still running or nobody knows
  | { status: 'unclear' }
  // Looked up, or deleted in Bookamat and forgotten: it is not booked, and free again
  | { status: 'free' }
)
