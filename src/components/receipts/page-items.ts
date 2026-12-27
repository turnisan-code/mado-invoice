// What „Belege“ lists (Job 2): the server's photos with what this device knows better — a photo on its
// way up, a reading that just came, an entry just saved or not saved yet —, and what it still holds of
// a photo that is no longer there. The lists they stand in are lib/expenses/receipt-list.ts.
//
// Pure.
import { inboxName } from '@/lib/expenses/drop-match'
import { entryOf, type InboxPhoto } from '@/lib/expenses/receipt-data'
import type { ReadQueue } from '@/lib/expenses/receipt-queue'
import type { ListItem } from '@/lib/expenses/receipt-list'
import type { LocalPhoto } from './saves'

export type Reading = ReturnType<ReadQueue['state']>

export const neverRead = (p: InboxPhoto): boolean => !p.read && !p.photo && !p.unread && !p.load_failed && !p.line

/**
 * What this phone has stored and brings up by itself, by its text's key. null: nothing, or it is not
 * stored, or only the owner can settle it.
 */
export function stored(l: LocalPhoto): 'storedUp' | 'stored' | 'storedAuth' | null {
  if (!l.safe) return null
  const of = (s: unknown) => (s === 'offline' ? 'stored' : s === 'auth' ? 'storedAuth' : null)
  if (l.upload !== 'ok') return l.upload === 'running' ? 'storedUp' : of(l.upload)
  return !l.sending ? null : l.failed ? of(l.failed) : 'storedUp'
}
/** A change only „Passt“ sends, beside what goes by itself. */
export const isKept = (l: LocalPhoto): boolean => !!l.unsent && l.unsent.entry !== l.sending?.entry
/** An entry of the owner's that does not count, and won't by itself: „Änderung nicht übernommen“. */
export const isChanged = (l: LocalPhoto): boolean => !!l.unsent && (isKept(l) || (!l.saving && !stored(l)))

const inCash = (e: { cash?: true } | null | undefined): Pick<ListItem, 'cash'> => (e?.cash ? { cash: true } : {})

// The entry saved last: the list can have been asked for before it
function newest(p: InboxPhoto, l: LocalPhoto | undefined): InboxPhoto {
  const at = entryOf(p)?.at
  if (!l?.saved || (at && Date.parse(at) >= Date.parse(l.saved.at))) return p
  const sha256 = p.sha256 ?? l.sha256
  return sha256 ? { ...p, data: { v: 1, sha256, not_lines: p.data?.not_lines ?? [], entry: l.saved } } : p
}

function withLocal(p: InboxPhoto, l: LocalPhoto | undefined, reading: Reading): InboxPhoto {
  if (p.load_failed) return p
  const read = reading && typeof reading === 'object' && 'item' in reading ? reading.item : null
  // A failed reading that came with the list, too, is behind the one „Nochmals lesen“ brought. A reading knows
  // nothing of a booking: one that is booked, or may be, stays as the server lists it
  if (!read || p.read || p.photo || p.line || p.cash) return newest(p, l)
  const [mine, listed] = [entryOf(read), entryOf(p)]
  const data = listed && (!mine || Date.parse(listed.at) > Date.parse(mine.at)) ? p.data : read.data
  return newest({ ...read, path: p.path, added: p.added ?? read.added, data }, l)
}

/**
 * The photo of an open form: as listed, unless the form knows more of it. The list can be older than another
 * device's entry the owner just took, or come while what is kept beside the photo can't be read: a „Passt“
 * would be taken for none, and a draft sent over it.
 */
export function inForm(listed: InboxPhoto | null, had: InboxPhoto | null): InboxPhoto | null {
  if (!listed || !had) return listed ?? had
  if (listed.load_failed) return had
  const [now, before] = [entryOf(listed), entryOf(had)]
  return before && (!now || Date.parse(before.at) > Date.parse(now.at)) ? { ...listed, data: had.data } : listed
}

/** `gone`: photos no longer there, or booked by now, with an entry only this device has. */
export function pageItems(server: readonly InboxPhoto[], local: readonly LocalPhoto[], reading: (path: string) => Reading, dropped: (path: string) => boolean): { list: ListItem[]; gone: LocalPhoto[] } {
  const mine = new Map(local.map(l => [l.path, l]))
  const row = (p: InboxPhoto): ListItem => {
    const l = mine.get(p.path)
    const r = reading(p.path)
    const item = withLocal(p, l, r)
    const never = neverRead(item)
    return {
      path: p.path, item, takenAt: p.added,
      local: r === 'waiting' || r === 'reading' ? 'reading' : l && stored(l) ? 'stored' : never && r ? 'failed' : null,
      // One booked by now is no change to finish: `gone` says so
      changed: !!l && isChanged(l) && !p.load_failed && !p.cash,
      ...inCash(l?.unsent?.entry ?? entryOf(item)),
    }
  }
  // One that is booked, or may be, stays in sight whoever discarded its photo
  const list = server.filter(p => p.cash || !dropped(p.path)).map(row)
  const listed = new Set(server.map(p => p.path))
  for (const l of local) {
    if (l.gone || l.failed === 'booked' || !l.takenAt || listed.has(l.path)) continue
    if (l.upload === 'ok') list.push(row({ path: l.path, name: inboxName(l.path), added: l.takenAt, sha256: l.sha256, read: null, photo: null, unread: null, data: null, chips: [] }))
    else list.push({ path: l.path, item: null, takenAt: l.takenAt, local: l.upload === 'running' ? 'uploading' : stored(l) ? 'stored' : 'failed', changed: false, ...inCash(l.unsent?.entry) })
  }
  return { list, gone: local.filter(l => (l.gone || l.failed === 'booked') && !!l.unsent) }
}
