// A receipt photographed on the phone on its way into the private bucket (Job 2). It says how
// that ended, so the page keeps the photo until it is there: signed out (sign in, then again), no
// network (again later), or why. A second try goes to the same path, and a file already there is this
// photo: the first try's answer was lost.
import { isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js'
import { storageDown } from '@/lib/api-errors'
import type { Failed } from './receipt-queue'

const BUCKET = 'receipts'

export type Sent = 'ok' | Failed

// The storage's answer for a file that is there already, and for a session it no longer takes
type StorageFailure = { message: string; name?: string; statusCode?: string; status?: number }
const isThere = (e: StorageFailure) => e.statusCode === '409' || e.status === 409 || /already exists/i.test(e.message)
const signedOut = (e: StorageFailure) => e.statusCode === '401' || e.status === 401 || /\bjwt\b/i.test(e.message)

/** Whether the owner is signed in on this device. One that could not be renewed for lack of network is 'offline', not 'auth'. */
async function signedIn(client: Pick<SupabaseClient, 'auth'>): Promise<'ok' | 'auth' | 'offline'> {
  if (navigator.onLine === false) return 'offline'
  const { data, error } = await client.auth.getSession()
  return data.session ? 'ok' : isAuthRetryableFetchError(error) ? 'offline' : 'auth'
}

/**
 * `go` only in the session of the account the photo was taken under: another one's never gets it. null:
 * not known yet, so it was taken in this very session.
 */
export async function asUser<T>(client: Pick<SupabaseClient, 'auth'>, user: string | null, go: () => Promise<T>): Promise<T | 'auth' | 'offline'> {
  const session = await sessionUser(client)
  return typeof session !== 'object' ? session : session.user === (user ?? session.user) ? go() : 'auth'
}

/** Whose session this device has: known without network too, as long as it need not be renewed. */
export async function sessionUser(client: Pick<SupabaseClient, 'auth'>): Promise<{ user: string } | 'auth' | 'offline'> {
  const { data, error } = await client.auth.getSession()
  return data.session ? { user: data.session.user.id } : isAuthRetryableFetchError(error) ? 'offline' : 'auth'
}

/**
 * The session is asked first: without one supabase-js uploads with the public key, which the bucket
 * refuses as a missing right. Never throws.
 */
export async function uploadPhoto(client: Pick<SupabaseClient, 'auth' | 'storage'>, path: string, blob: Blob): Promise<Sent> {
  try {
    const session = await signedIn(client)
    if (session !== 'ok') return session
    const { error } = await client.storage.from(BUCKET).upload(path, blob, { upsert: false, contentType: blob.type || 'image/jpeg' })
    if (!error || isThere(error)) return 'ok'
    if (signedOut(error)) return 'auth'
    // No answer at all: the connection broke
    if (error.name === 'StorageUnknownError') return 'offline'
    // A storage that is down says „Bad Gateway“: no words of its own, and the page has some
    return { error: storageDown(error as StorageFailure) ? '' : error.message }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** The file's sha256 in hex, as the server names a Beleg's. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')
}
