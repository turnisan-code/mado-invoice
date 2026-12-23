// A statement line's Beleg as a booking attaches it (PR 9a): Mado's copy in the private
// 'receipts' bucket (one uploaded by hand, or the one the Gmail search attached, decision D12),
// read with the caller's client — the owner's session, under the bucket's select policy. „N
// buchen“, „Beleg anhängen“ and the approval of a batch Claude prepared (9d) load it the same way;
// so do a Beleg by hand read and a dropped PDF (D23, lib/expenses/receipt-deps.ts handDeps) and the
// drop's read kept beside it (lib/expenses/receipt-drop.ts bucketInbox).
//
// D24: one download for all of them. On 16 Dec 2026 the storage failed both GETs of one booking
// („nicht gefunden“, nothing logged) while „Ansehen“ and the same booking minutes later found the
// copies. A failed try is logged and tried once more after a short pause; what is left says why:
// 'missing' only when both tries were told the object is not there, 'failed' with the storage's
// own words, 'no_time' when the caller's deadline left no time to try (again). D24 review: a try
// the storage leaves unanswered for TRY_MS is its failure (tried again, said); an empty body on
// both tries is the copy as stored (0 bytes), for the caller to say.
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { LoadReceipt, ReceiptLoadFailure } from './book'

const BUCKET = 'receipts'

// D24: one retry, after this pause — any failure, a „not found“ too (the storage said so on
// 16 Dec of copies it had): it costs half a second and one GET, on a path that fails anyway
export const RETRY_PAUSE_MS = 500
// The time a retry needs (the pause and a GET): with less left before the caller's deadline it is
// not made, and each try is cut off at the deadline
export const RETRY_NEEDS_MS = 3_000
// D24 review: a try the storage leaves unanswered this long is its failure, tried again — never all
// of the caller's time (two tries and the pause fit a booking's load)
export const TRY_MS = 10_000
const TRIES = 2

export type StoredFile = { ok: true; bytes: Uint8Array } | ReceiptLoadFailure

type Try = { ok: true; bytes: Uint8Array } | { ok: false; missing: boolean; empty?: true; aborted: boolean; detail: string }

// An object not there: the storage answers 400 with statusCode '404' („Object not found“), newer
// versions 404 (as lib/expenses/receipt-view.ts reads it)
export const notFound = (error: { status?: unknown; statusCode?: unknown }) =>
  error.status === 404 || String(error.statusCode) === '404' || String(error.statusCode) === 'NoSuchKey'

// The words of a failure: a StorageApiError's status and message; else (StorageUnknownError: no
// answer; a body cut off, thrown as TypeError „terminated“) the message and its cause's code
function wordsOf(err: unknown): string {
  const e = (err ?? {}) as { status?: unknown; message?: unknown; originalError?: unknown; cause?: unknown }
  const message = typeof e.message === 'string' && e.message ? e.message : String(err)
  if (typeof e.status === 'number') return `${e.status} ${message}`
  const cause = ((e.originalError as { cause?: unknown } | undefined)?.cause ?? e.cause) as { code?: unknown } | undefined
  return typeof cause?.code === 'string' ? `${message} (${cause.code})` : message
}

// Never the file's name in a text or a log: the line's folder (or 'inbox') only
const cut = (text: string, path: string) => {
  const name = path.slice(path.indexOf('/') + 1)
  return (name ? text.split(name).join('…') : text).slice(0, 200)
}

// One GET, cut off at the caller's deadline ('aborted': no time) or after tryMs (the storage's
// failure: no answer in time)
async function once(supabase: SupabaseClient, path: string, deadline: number | undefined, tryMs: number, fresh: boolean): Promise<Try> {
  const left = deadline === undefined ? Infinity : deadline - Date.now()
  const signal = AbortSignal.timeout(Math.max(1, Math.min(tryMs, left)))
  const failed = (err: unknown, missing = false): Try => {
    const aborted = signal.aborted && left <= tryMs
    return { ok: false, missing, aborted, detail: signal.aborted && !aborted ? `keine Antwort in ${tryMs / 1000} s` : wordsOf(err) }
  }
  try {
    const { data, error } = await supabase.storage.from(BUCKET).download(path, fresh ? { cacheNonce: randomUUID() } : undefined, { signal })
    if (error) return failed(error, notFound(error as { status?: unknown; statusCode?: unknown }))
    const bytes = data ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array()
    if (!bytes.length) return { ok: false, missing: false, empty: true, aborted: false, detail: 'leere Antwort' }
    return { ok: true, bytes }
  } catch (err) {
    return failed(err)
  }
}

/**
 * D24: a file of the private bucket. A failed try is logged ('[receipts]', the folder only) and
 * tried once more after RETRY_PAUSE_MS. `deadline`: the load is done by then — each try cut off
 * there, and no retry with less than RETRY_NEEDS_MS left ('no_time'); each try cut off after
 * `tryMs` (TRY_MS; tests shorten it) too, a failure. `missingOk`: an object not there is an
 * answer (a read not kept yet), neither tried again nor logged. `fresh`: a file written again and
 * again is read past the storage's CDN, which may still have the version before. Never throws.
 */
export async function downloadReceipt(
  supabase: SupabaseClient, path: string, opts: { deadline?: number; missingOk?: boolean; tryMs?: number; fresh?: boolean } = {},
): Promise<StoredFile> {
  const where = path.includes('/') ? `${path.slice(0, path.indexOf('/'))}/…` : '…'
  let first: Extract<Try, { ok: false }> | null = null
  for (let n = 1; ; n++) {
    if (opts.deadline !== undefined && opts.deadline <= Date.now()) {
      return { ok: false, reason: 'no_time', detail: first ? cut(first.detail, path) : 'keine Zeit' }
    }
    const got = await once(supabase, path, opts.deadline, opts.tryMs ?? TRY_MS, !!opts.fresh)
    if (got.ok) return got
    if (got.missing && opts.missingOk) return { ok: false, reason: 'missing', detail: cut(got.detail, path) }
    const detail = cut(first && first.detail !== got.detail ? `${first.detail}; ${got.detail}` : got.detail, path)
    const last = n === TRIES || got.aborted
    const noRetry = !last && opts.deadline !== undefined && opts.deadline - Date.now() < RETRY_NEEDS_MS
    console.error(`[receipts] not loaded (try ${n} of ${TRIES}${got.aborted || noRetry ? ', no time left' : ''}):`, where, cut(got.detail, path))
    if (got.aborted || noRetry) return { ok: false, reason: 'no_time', detail }
    // D24 review: empty both times is the copy as stored (a 0-byte file), given as it is: the
    // booking says „Beleg neu anhängen“, the hand read and the drop „kein PDF“ — never „später“
    if (last && first?.empty && got.empty) return { ok: true, bytes: new Uint8Array() }
    if (last) return { ok: false, reason: first?.missing && got.missing ? 'missing' : 'failed', detail }
    first = got
    await new Promise(resolve => setTimeout(resolve, RETRY_PAUSE_MS))
  }
}

export const bucketReceipt = (supabase: SupabaseClient): LoadReceipt => async (line, opts = {}) => {
  if (!line.receipt_path) return { ok: false, reason: 'missing', detail: 'kein Beleg' }
  const got = await downloadReceipt(supabase, line.receipt_path, { deadline: opts.deadline })
  return got.ok ? { ok: true, bytes: got.bytes, name: line.receipt_name } : got
}
