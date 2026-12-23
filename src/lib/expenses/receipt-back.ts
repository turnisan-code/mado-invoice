// „Beleg entfernen“ (Job 2): a Beleg by hand is never deleted with it — it goes back into the inbox
// of „Belege ablegen“ (lib/expenses/receipt-drop.ts), with what was read of it and the lines it was
// removed from, and only „Verwerfen“ there deletes it. The line's copy is often the only one: a drop
// takes the file out of the inbox once it is attached. So the inbox has it first, the line is
// cleared then, and its copy goes last; at every step in between the file is somewhere. A copy the
// storage does not give stays where it is: it has said „not found“ of files it had (receipt-load.ts).
// A split „So buchen“ took from it goes too, once the line is cleared.
//
// A receipt from Gmail is only forgotten: Gmail has it, and the line's list still offers it.
// Server only: the route passes the bucket (deps); tests pass stand-ins.
import { createHash, randomBytes } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReceiptData } from '@/types'
import { BookamatError } from '@/lib/bookamat'
import { contentTypeOf } from './attachment'
import { inboxPath, withSidecars } from './drop-match'
import { handReadOf, handReceipt } from './receipt-state'
import type { InboxStorage, Sidecar } from './receipt-drop'
import { loadLine, setLineReceipt, withoutChosen, ReceiptError, RECEIPT_TEXT, type HandReadDeps, type ReceiptStorage } from './receipts'

export type BackDeps = Pick<HandReadDeps, 'load'> & { inbox: InboxStorage; storage: ReceiptStorage }

const logged = (what: string) => (err: unknown) => console.error(`[receipts] ${what}:`, err instanceof Error ? err.message : String(err))

// The split „So buchen“ took from this Beleg (review.split_from), gone with it: the line would be
// booked at the rates of a Beleg it has no more. One the owner changed since stays, and the row says
// whose it is (lines.ts). The line is read again: its review may have been saved since
async function dropSplitOf(supabase: SupabaseClient, lineId: string, sha256: string): Promise<void> {
  const { review } = await loadLine(supabase, lineId)
  if (review?.split_from !== sha256 || review.split_edited) return
  const { error } = await supabase.from('bank_lines').update({ review: { ...review, lines: undefined, split_from: undefined } })
    .eq('id', lineId).is('receipt_path', null).eq('review->>split_from', sha256).is('review->>split_edited', null)
  if (error) throw new Error(error.message)
}

/**
 * The line's Beleg removed: `seen` is the path the page showed, so a tab opened before never removes
 * another one. `back`: where it lies in the inbox now; null for a receipt from Gmail, or a copy
 * the storage does not have, or gives empty: then nothing is deleted. 409 'line_changed' when the line is not as it was seen, booked or being
 * booked — then everything is as before. A failure before the line is cleared leaves the line and
 * its copy; one while it is cleared (the answer lost) leaves the file in both places. The split
 * read from it is taken only from a line that was cleared: a booking that runs may be sent again, and
 * without its split it would book the whole debit at one rate.
 */
export async function removeLineReceipt(
  supabase: SupabaseClient, lineId: string, seen: string, deps: BackDeps, opts: { now?: () => number } = {},
): Promise<{ back: string | null }> {
  const line = await loadLine(supabase, lineId)
  if (line.receipt_path !== seen) throw new ReceiptError('line_changed', RECEIPT_TEXT.changed, 409)
  // The storage failing to give the copy is thrown (deps.load); one it does not have is let go
  const byHand = handReceipt(line)
  const loaded = byHand ? await deps.load(seen) : null
  const bytes = loaded?.length ? loaded : null
  // A name of its own per attempt, never one from the bytes: two removals at once (two tabs) would
  // share it, and the refused one would take the other's file with it
  const back = bytes ? inboxPath(line.receipt_name || 'Beleg.pdf', randomBytes(8).toString('hex')) : null
  const hand = handReadOf(line)
  let splitOf = hand?.sha256 ?? null
  if (bytes && back) {
    const buf = Buffer.from(bytes)
    const sha256 = createHash('sha256').update(buf).digest('hex')
    splitOf = sha256
    const read = hand?.sha256 === sha256 ? hand : null
    const [, readPath, dataPath] = withSidecars(back)
    // Not read yet: neither `read` nor `unread`, so „Belege ablegen“ reads it (receipt-drop.ts)
    const sidecar: Sidecar = {
      v: 1, sha256, name: line.receipt_name || 'Beleg.pdf', at: new Date((opts.now ?? Date.now)()).toISOString(),
      ...(read ? { pages: read.pages, text: read.text, read: read.read, unread: read.unread, ...(read.photo !== undefined ? { photo: read.photo } : {}) } : {}),
    }
    const before = read?.data?.sha256 === sha256 ? read.data : null
    const data: ReceiptData = { ...before, v: 1, sha256, not_lines: [...(before?.not_lines ?? []).filter(id => id !== lineId), lineId] }
    try {
      await deps.inbox.saveFile(back, buf, contentTypeOf(buf))
      await deps.inbox.saveJson(readPath, sidecar)
      await deps.inbox.saveJson(dataPath, data)
    } catch (err) {
      await deps.inbox.remove(withSidecars(back)).catch(logged('inbox file not removed'))
      throw err
    }
  }

  // The claims go with it: the file is free for any line. Thrown, the line may be cleared or not:
  // the inbox keeps the file
  const step = await setLineReceipt(supabase, line, { keys: [], label: '', path: null, name: null, search: withoutChosen(line.receipt_search), gmail: null })
  if (step.status !== 'ok') {
    if (back) await deps.inbox.remove(withSidecars(back)).catch(logged('inbox file not removed'))
    if (step.status === 'not_found') throw new BookamatError('not_found', 'Kontozeile nicht gefunden', 404)
    throw new ReceiptError('line_changed', RECEIPT_TEXT.changed, 409)
  }
  // Not taken: the row says that its split is another Beleg's (lines.ts)
  if (splitOf) await dropSplitOf(supabase, lineId, splitOf).catch(logged('split not removed'))
  if (back || !byHand) await deps.storage.remove([seen]).catch(logged('copy not removed'))
  else console.error(`[receipts] Beleg removed from line ${lineId}, its copy not given by the storage: left in the line's folder`)
  return { back }
}
