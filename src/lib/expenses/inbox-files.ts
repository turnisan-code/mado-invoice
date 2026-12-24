// The inbox of the private 'receipts' bucket: the PDFs and photos no statement line has yet
// (`inbox/<16 hex>-<name>`, drop-match.ts inboxPath), each with up to two files beside it — what was
// read of it (`<path>.read.json`) and what travels with it (`<path>.data.json`: the lines it was
// removed from, what the owner entered on the phone; types/index.ts ReceiptData). „Belege ablegen“
// (receipt-drop.ts), „Beleg entfernen“ (receipt-back.ts) and „Belege“ (receipt-inbox.ts,
// receipt-entry.ts) all work on it.
//
// Server only: the routes pass the bucket; tests pass a stand-in.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReceiptData } from '@/types'
import { inboxPdfs, INBOX_PAGE } from './drop-match'
import { downloadReceipt, notFound } from './receipt-load'
import { photoNotTried } from './receipt-state'
import { bucketStorage, HAND_TEXT, ReceiptError, type HandPdf, type SaveFile } from './receipts'

const BUCKET = 'receipts'

// `loadText`: null for none kept yet — D24: or the storage failed it twice (logged; read again),
// which `strict` throws (503): what cannot be read again must not pass as not there.
// `remove`: a failure is only logged, or with `strict` thrown (503).
// `stat`: whether the file is there, and since when. `list`: every file, the oldest first
export type InboxStorage = {
  loadText: (path: string, opts?: { strict?: boolean }) => Promise<string | null>
  saveJson: (path: string, value: unknown) => Promise<void>
  saveFile: SaveFile
  remove: (paths: string[], opts?: { strict?: boolean }) => Promise<void>
  stat: (path: string) => Promise<{ added: string | null } | null>
  list: () => Promise<{ path: string; added: string | null }[]>
}

export const bucketInbox = (supabase: SupabaseClient): InboxStorage => ({
  loadText: async (path, { strict = false } = {}) => {
    const got = await downloadReceipt(supabase, path, { missingOk: true, fresh: true })
    if (!got.ok && strict && got.reason !== 'missing') throw new ReceiptError('receipt_load_failed', HAND_TEXT.loadFailed(got.detail), 503)
    return got.ok ? new TextDecoder().decode(got.bytes) : null
  },
  // Written again with every save: never the storage's default of an hour in a cache
  saveJson: async (path, value) => {
    const { error } = await supabase.storage.from(BUCKET)
      .upload(path, Buffer.from(JSON.stringify(value)), { upsert: true, contentType: 'application/json', cacheControl: '0' })
    if (error) throw new Error(error.message)
  },
  saveFile: bucketStorage(supabase).upload,
  remove: async (paths, { strict = false } = {}) => {
    const { error } = await supabase.storage.from(BUCKET).remove(paths)
    if (error && strict) throw new ReceiptError('receipt_load_failed', HAND_TEXT.notRemoved(error.message), 503)
    if (error) console.error('[drop] inbox file not removed:', error.message)
  },
  stat: async path => {
    const { data, error } = await supabase.storage.from(BUCKET).info(path)
    if (!error) return { added: data?.createdAt ?? null }
    if (notFound(error as { status?: unknown; statusCode?: unknown })) return null
    throw new ReceiptError('receipt_load_failed', HAND_TEXT.loadFailed(error.message), 503)
  },
  list: async () => {
    const added = new Map<string, string | null>()
    let failure = ''
    const paths = await inboxPdfs(async offset => {
      const { data, error } = await supabase.storage.from(BUCKET).list('inbox', { limit: INBOX_PAGE, offset, sortBy: { column: 'created_at', order: 'asc' } })
      if (error) { failure = error.message; return null }
      for (const f of data ?? []) added.set(`inbox/${f.name}`, f.created_at ?? null)
      return data ?? []
    })
    if (!paths) throw new ReceiptError('receipt_load_failed', HAND_TEXT.loadFailed(failure), 503)
    return paths.map(path => ({ path, added: added.get(path) ?? null }))
  },
})

// What was read of a file, beside it in the inbox: its name as dropped too. Without `read` and
// `unread` nothing read it yet: a Beleg removed from its line before its read (receipt-back.ts)
export type Sidecar = Pick<HandPdf, 'sha256'> & Partial<HandPdf> & { v: 1; name: string; at: string }

export function sidecarOf(json: string | null): Partial<Sidecar> & Pick<Sidecar, 'sha256'> | null {
  let s: Partial<Sidecar> | null = null
  try { s = json ? JSON.parse(json) as Partial<Sidecar> : null } catch { s = null }
  return s && s.v === 1 && typeof s.sha256 === 'string' ? { ...s, sha256: s.sha256 } : null
}

export function keptRead(json: string | null, sha256: string): { hand: HandPdf | null; name: string | null } {
  const s = sidecarOf(json)
  if (!s || s.sha256 !== sha256) return { hand: null, name: null }
  const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : null
  // Read again only when it failed or is a photo from before Mado read them (as „Beleg lesen“ does)
  if (s.unread === 'failed' || (!s.read && !s.unread) || photoNotTried({ unread: s.unread ?? null, photo: s.photo })) return { hand: null, name }
  return {
    hand: {
      sha256, pages: s.pages ?? null, text: s.text ?? null, read: s.read ?? null, unread: s.unread ?? null,
      ...(s.photo !== undefined ? { photo: s.photo } : {}),
    },
    name,
  }
}

// What travels with the file (its other sidecar), every field kept: one Mado does not know yet is
// not its to drop. `sha256`: the file's; null, not known: the one it names. Another file's, or none:
// null
export function keptData(json: string | null, sha256: string | null): ReceiptData | null {
  let d: Partial<ReceiptData> | null = null
  try { d = json ? JSON.parse(json) as Partial<ReceiptData> : null } catch { d = null }
  if (!d || d.v !== 1 || typeof d.sha256 !== 'string' || (sha256 && d.sha256 !== sha256)) return null
  return { ...d, v: 1, sha256: d.sha256, not_lines: Array.isArray(d.not_lines) ? d.not_lines.filter(id => typeof id === 'string') : [] }
}

// Six at a time: a photo is two files beside it, and the storage answers each on its own
const AT_ONCE = 6
export async function sixAtATime<A, B>(items: readonly A[], fn: (item: A) => Promise<B>): Promise<B[]> {
  const out = new Array<B>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) {
      const k = next++
      out[k] = await fn(items[k])
    }
  }))
  return out
}
