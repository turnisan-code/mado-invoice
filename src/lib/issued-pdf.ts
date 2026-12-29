// Browser helpers for the frozen PDF of a numbered document: every outgoing copy (download,
// email, Drive, Bookamat) is the stored one, never a fresh render of the editor.
import type { TFn } from '@/lib/i18n'
import type { ArchiveErrorCode } from '@/lib/pdf/snapshot'
import { knownApiError } from '@/lib/api-errors'
import { ANSWER_MS } from '@/lib/utils/button-lock'

const ARCHIVE_ERROR_CODES: readonly ArchiveErrorCode[] = ['not_issued', 'stored_unreadable', 'client_changed', 'payments_changed']

// The archive routes answer known failures with a code, worded here in the UI language; the
// server's own text is never shown.
export function archiveErrorMessage(t: TFn, payload: unknown, fallback: string): string {
  const p = (payload && typeof payload === 'object' ? payload : {}) as { error?: unknown; code?: unknown }
  const code = ARCHIVE_ERROR_CODES.find(c => c === p.code)
  if (code) return t(`archive.errors.${code}`)
  return knownApiError(t, p) ?? fallback
}

export async function fetchIssuedPdf(documentId: string, t: TFn, signal: AbortSignal): Promise<Blob> {
  const res = await fetch(`/api/documents/${documentId}/pdf`, { signal })
  if (!res.ok) throw new Error(archiveErrorMessage(t, await res.json().catch(() => ({})), t('messages.generic')))
  return res.blob()
}

export const FLUSH_EDITS_EVENT = 'document-builder:flush'
export type FlushEditsDetail = { documentId: string; waitUntil: (pending: Promise<unknown>) => void }

// The server renders the frozen PDF from the database, so an edit still waiting for the
// builder's autosave on the same page has to be written before anything issues the document.
// False when the builder could not write them (it rejects its waitUntil promise), or not in time, as
// the caller's buttons are locked meanwhile: the database copy is stale, so the caller must not act on it.
export async function flushPendingEdits(documentId: string): Promise<boolean> {
  const pending: Promise<unknown>[] = []
  const detail: FlushEditsDetail = { documentId, waitUntil: p => { pending.push(p) } }
  window.dispatchEvent(new CustomEvent<FlushEditsDetail>(FLUSH_EDITS_EVENT, { detail }))
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>(done => { timer = setTimeout(done, ANSWER_MS, false) })
  const written = Promise.allSettled(pending).then(results => results.every(r => r.status === 'fulfilled'))
  return Promise.race([written, late]).finally(() => clearTimeout(timer))
}
