// A card receipt photographed on the phone on its way into the private bucket (Job 2). It says how
// that ended, so the page keeps the photo until it is there: signed out (sign in, then again), no
// network (again later), or why. A second try goes to the same path, and a file already there is this
// photo: the first try's answer was lost.
import { isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js'
import type { Failed } from './receipt-queue'

const BUCKET = 'receipts'

export type Sent = 'ok' | Failed

// The storage's answer for a file that is there already, and for a session it no longer takes
type StorageFailure = { message: string; name?: string; statusCode?: string; status?: number }
const isThere = (e: StorageFailure) => e.statusCode === '409' || e.status === 409 || /already exists/i.test(e.message)
const signedOut = (e: StorageFailure) => e.statusCode === '401' || e.status === 401 || /\bjwt\b/i.test(e.message)

/**
 * The session is asked first: without one supabase-js uploads with the public key, which the bucket
 * refuses as a missing right. A session that could not be renewed for lack of network is 'offline', not
 * 'auth'. Never throws.
 */
export async function uploadPhoto(client: Pick<SupabaseClient, 'auth' | 'storage'>, path: string, blob: Blob): Promise<Sent> {
  try {
    if (navigator.onLine === false) return 'offline'
    const { data, error: signIn } = await client.auth.getSession()
    if (!data.session) return isAuthRetryableFetchError(signIn) ? 'offline' : 'auth'
    const { error } = await client.storage.from(BUCKET).upload(path, blob, { upsert: false, contentType: blob.type || 'image/jpeg' })
    if (!error || isThere(error)) return 'ok'
    if (signedOut(error)) return 'auth'
    // No answer at all: the connection broke
    return error.name === 'StorageUnknownError' ? 'offline' : { error: error.message }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** The file's sha256 in hex, as the server names a Beleg's. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')
}
