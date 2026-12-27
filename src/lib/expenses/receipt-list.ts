// The page „Belege“ (Job 2): its receipts in three lists, „Zu prüfen“ (only the owner can go on: a photo
// Mado can't read, no debit found for it, several, one it may not take by itself, one paid in cash until
// it is booked with its photo), „Warten auf den Kontoauszug“ (every other card receipt, also one whose
// details are still missing: „Später“ must not nag) and „Bar gebucht“. The dashboard counts the first two
// the same way.
//
// Pure and client-safe.
import { CANT_TAKE, type MatchAnswer, type OpenWhy } from './photo-match'
import { type CashState, entryOf, noDebitYet, photoState, type InboxPhoto, type PhotoState } from './receipt-data'

export interface ListItem {
  path: string
  item: InboxPhoto | null         // null: only on this device so far
  takenAt: string | null
  // What this device is doing with it. stored: it is kept here until there is network or a session; failed:
  // the upload or the reading
  local: 'uploading' | 'reading' | 'stored' | 'failed' | null
  changed: boolean                // a change to a confirmed entry that is only on this device
  cash?: true                     // „Bar“, also where only this device knows it yet
}
// What the row says besides its state: OpenWhy as the match gives it, but `several` of two photos for
// one debit is `double`, and `none` or `several` with one line that may be it is `no_stamp` („Diese
// Abbuchung?“): „Mehrere …“ is said only of more than one. `booked` where the bank names another
// merchant is `maybe_booked`, a question: its own debit may still come
export type RowHint = 'load_failed' | 'changed' | 'double' | 'no_debit' | 'maybe_booked' | Exclude<OpenWhy, 'none'> | null
// Where a receipt paid in cash stands. Only `booked` needs nothing from the owner any more
export type CashPlace = 'open' | 'running' | 'unclear' | 'no_photo' | 'booked'
export const placeOf = (c: CashState): CashPlace => (c.state === 'booked' && c.photo === false ? 'no_photo' : c.state)
export interface ListRow extends Omit<ListItem, 'cash'> {
  cash: CashPlace | null          // null: a card receipt
  state: PhotoState
  hint: RowHint
  lineIds: string[]               // the lines „Zeile wählen“ offers, or the ones that can't take it
  near: string[]                  // … and then what it offers beside them
}

/**
 * The photos as the page lists them, in the order given. `match`: null when it could not be asked;
 * `newest`: the statement's newest day; `reader`: Mado can read photos. A photo never read is waiting to
 * be read then, not „Nicht lesbar“.
 */
export function groupReceipts(list: readonly ListItem[], match: MatchAnswer | null, newest: string | null, reader: boolean): Record<'check' | 'waiting' | 'booked', ListRow[]> {
  const open = new Map(match?.open.map(o => [o.path, o]))
  // The debits two photos are meant for: the same receipt twice, or two equal ones of which one is missing
  const meant = new Map<string, number>()
  for (const o of open.values()) if (o.why === 'several' && o.lineIds.length === 1) meant.set(o.lineIds[0], (meant.get(o.lineIds[0]) ?? 0) + 1)

  const row = (l: ListItem): ListRow => {
    const { item, local } = l
    const never = !!item && !item.read && !item.photo && !item.unread && !item.load_failed
    const state = photoState(item, local === 'uploading' ? 'uploading' : local === 'reading' || (never && reader && local !== 'failed') ? 'reading' : undefined)
    const cash: CashPlace | null = item?.cash ? placeOf(item.cash) : l.cash ? 'open' : null
    // What was said of it as a card receipt no longer counts
    const o = cash ? undefined : open.get(l.path)
    const none = o?.why === 'none' && !o.lineIds.length
    const busy = state === 'uploading' || state === 'reading' || state === 'attached'
    const hint: RowHint = item?.load_failed ? 'load_failed'
      : l.changed ? 'changed'
      : busy || !o ? null
      : none ? (state !== 'unread' && noDebitYet((item && entryOf(item)?.date) ?? item?.read?.date ?? null, newest) ? 'no_debit' : null)
      : o.why === 'none' ? 'no_stamp'
      : o.why === 'several' && o.lineIds.length === 1 ? ((meant.get(o.lineIds[0]) ?? 0) > 1 ? 'double' : 'no_stamp')
      // (`near`: the lines to choose beside it, perhaps none: receipt-inbox.ts)
      : o.why === 'booked' && match?.near[l.path] ? 'maybe_booked'
      : o.why
    const near = busy || !o ? [] : match?.near[l.path] ?? []
    // A line that can't take it is named only where the row says why: under another hint it is none to choose
    const unsaid = !!o && hint !== o.why && hint !== 'maybe_booked' && (CANT_TAKE as readonly OpenWhy[]).includes(o.why)
    return { ...l, cash, state, hint, ...(busy || unsaid || !o?.lineIds.length ? { lineIds: near, near: [] } : { lineIds: o.lineIds, near }) }
  }
  // One paid in cash waits for no statement: until it is booked nobody but the owner goes on with it
  const check = (r: ListRow) => r.hint != null || (r.cash ? r.cash !== 'booked' : r.state === 'unread' || (r.local === 'failed' && !r.item))
  const rows = list.map(row)
  return { check: rows.filter(check), waiting: rows.filter(r => !check(r) && !r.cash), booked: rows.filter(r => !check(r) && !!r.cash) }
}
