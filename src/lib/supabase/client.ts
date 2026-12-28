import { createBrowserClient } from '@supabase/ssr'
import { signInUnchecked } from '@/app/auth/unchecked'

const RENEW_MS = 25_000
const LEAVE_MS = 5_000
// The last renewal of the session got no clear answer: it may well be fine
let unsure = false
// Signed out on this device: nothing is renewed any more, and what a renewal still under way brings is not kept
let left = false

// Renewing the session has no limit of its own, and every request waits for the one under way: one that
// iOS cut off would hold up everything until Mado is loaded anew. auth-js then asks once more by itself,
// if less than 30 s went by: just under them, and a slow network gets as long as it can have
async function renew(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  unsure = true
  const res = left ? null : await fetch(input, { ...init, signal: AbortSignal.timeout(RENEW_MS) })
  unsure = !left && signInUnchecked(res)
  // auth-js keeps the session after a 503 and deletes it after a 500 or 429, though nothing is wrong with it
  return !res || left ? new Response(null, { status: 400 }) : unsure ? new Response(null, { status: 503 }) : res
}

const asked: typeof fetch = async (input, init) => {
  const address = String(input)
  if (address.includes('/auth/v1/token?grant_type=refresh_token')) return renew(input, init)
  // Signed in again on the same page: a new session, to be renewed as any other
  if (address.includes('/auth/v1/token?grant_type=password')) left = false
  if (address.includes('/auth/v1/logout?scope=local')) return fetch(input, { ...init, signal: AbortSignal.timeout(LEAVE_MS) })
  // Without a session the library asks the database with the public key. That one sees no row, so a change
  // touches none and is no error either: the page would say it was saved
  const nobody = !address.includes('/auth/v1/') && new Headers(init?.headers).get('Authorization') === `Bearer ${process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY}`
  if (nobody) return Response.json({ code: unsure ? 'sign_in_unchecked' : 'unauthorized', message: 'No session: nothing was asked for or saved' }, { status: 401 })
  return fetch(input, init)
}

// `renew: false`: the session is renewed when something needs it, not at once. The sign-in page replaces the old one,
// and would wait for it as long as the Auth server fails
export function createClient({ renew = true } = {}) {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { fetch: asked }, auth: renew ? {} : { autoRefreshToken: false } }
  )
}

// Signs out this device only: Claude's connections and other devices keep their own sessions. While the Auth server
// fails or stays silent the library keeps this one; whoever signed out must not come back in without a password
export async function signOutHere() {
  await Promise.race([createClient().auth.signOut({ scope: 'local' }).catch(() => {}), new Promise(done => setTimeout(done, LEAVE_MS))])
  left = true
  for (const cookie of document.cookie.split('; ')) {
    const name = cookie.split('=')[0]
    if (/^sb-.+-auth-token/.test(name)) document.cookie = `${name}=; path=/; max-age=0`
  }
}
