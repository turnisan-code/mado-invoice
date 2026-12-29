// The browser half of the API error contract (apiError in src/lib/auth.ts): a route's `error` is
// English for logs, its `code` is worded here in the UI language. Pure, so node can check it.
import type { DictKey, TFn, TranslateVars } from '@/lib/i18n'
import type { ApiErrorCode, IssueProblem } from '@/types'
import { lifecycleErrorMessage } from '@/lib/status'
import { issueProblemMessage } from '@/lib/utils/issue-checks'
import { GOOGLE_REAUTH_CODE, googleErrorText } from '@/lib/google/reauth'

const API_ERROR_CODES: readonly ApiErrorCode[] = [
  'unauthorized', 'invalid_json', 'invalid_request', 'not_found', 'settings_missing', 'database',
  'incomplete', 'issue_failed', 'not_issued', 'archive_failed', 'pdf_failed',
  'google_reauth', 'google_failed', 'drive_not_configured', 'folder_not_found', 'not_a_folder', 'invalid_state',
  'invalid_address', 'no_email', 'nothing_outstanding', 'not_remindable', 'no_share_link',
  'invalid_status', 'payment_date_invalid', 'too_many_rows', 'nothing_to_apply', 'apply_failed',
  'inactive', 'template_cancelled', 'generate_failed', 'link_expired', 'expired', 'answered',
  'too_many_files', 'nothing_to_export', 'server_error', 'mfa_required', 'sign_in_unchecked',
  'deposit_bad_amount', 'empty_quote', 'quote_converted', 'exceeds_quote',
]

type Payload = { error?: unknown; code?: unknown; details?: unknown; problems?: unknown }

function isProblemList(value: unknown): value is IssueProblem[] {
  return Array.isArray(value) && value.length > 0 && value.every(p => !!p && typeof p === 'object' && typeof (p as { code?: unknown }).code === 'string')
}

// An object `details` carries the values its sentence names (exceeds_quote's amounts, formatted
// by the route in the UI language).
function detailVars(details: unknown): TranslateVars | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined
  return Object.fromEntries(Object.entries(details).filter(([, v]) => typeof v === 'string' || typeof v === 'number'))
}

// The answer's wording, or null when it carries no code this module knows.
export function knownApiError(t: TFn, payload: unknown): string | null {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Payload
  if (isProblemList(p.problems)) return p.problems.map(problem => issueProblemMessage(problem, t)).join(' ')
  const code = typeof p.code === 'string' ? p.code : null
  if (!code) return null
  if (/^MI0\d\d$/.test(code)) {
    return lifecycleErrorMessage({ code, message: '', details: typeof p.details === 'string' ? p.details : null }, t)
  }
  if (code === GOOGLE_REAUTH_CODE) {
    // Expired, missing the Drive permission or never connected: the message tells them apart.
    const raw = typeof p.error === 'string' ? p.error : ''
    const worded = googleErrorText(t, raw)
    return worded !== raw ? worded : t('messages.api.google_reauth')
  }
  if (code === 'stored_unreadable') return t('archive.errors.stored_unreadable')
  if (code === 'client_changed') return t('archive.errors.client_changed')
  if (code === 'payments_changed') return t('archive.errors.payments_changed')
  const known = API_ERROR_CODES.find(c => c === code)
  return known ? t(`messages.api.${known}` as DictKey, detailVars(p.details)) : null
}

// Never the raw server text: an unknown answer gets the caller's fallback (or the generic one).
export function apiErrorMessage(t: TFn, payload: unknown, fallback?: string): string {
  return knownApiError(t, payload) ?? fallback ?? t('messages.generic')
}

// A thrown fetch (offline, DNS, CORS, ended for want of an answer: some browsers say AbortError whatever the reason)
// or a body that is not JSON.
export function requestErrorMessage(t: TFn, err: unknown): string {
  return err instanceof TypeError || (err instanceof DOMException && /^(Timeout|Abort)Error$/.test(err.name)) ? t('messages.network') : t('messages.generic')
}

// The storage failed itself: its answer is a 5xx, or a 400 that names the 5xx only in its body
export const storageDown = (error: { status?: number; statusCode?: string }) => (error.status ?? 0) >= 500 || Number(error.statusCode) >= 500

// A failed upload: no answer at all is no connection, a 5xx the storage itself; without a session it is not even
// asked (supabase/client.ts, which names a code); a refusal is its own text
export function uploadErrorMessage(t: TFn, error: { name?: string; message: string; status?: number; statusCode?: string }): string {
  if (error.name === 'StorageUnknownError') return t('messages.network')
  if (storageDown(error)) return t('messages.api.server_error')
  return knownApiError(t, { code: error.statusCode }) ?? error.message
}

// A Supabase call from the browser. Offline it does not throw: it answers with an error without a
// code whose text is the failed fetch's ("TypeError: Failed to fetch"), worded as no connection.
export function dbErrorMessage(t: TFn, error: { code?: string | null; message: string; details?: string | null }): string {
  if (!error.code && /^(TypeError|FetchError|AbortError|TimeoutError):/.test(error.message)) return t('messages.network')
  return knownApiError(t, error) ?? lifecycleErrorMessage(error, t)
}
