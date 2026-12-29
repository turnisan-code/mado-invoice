import { combineChunks, createBrowserClient, parseCookieHeader, stringFromBase64URL } from '@supabase/ssr'
import { signInUnchecked } from '@/app/auth/unchecked'

const RENEW_MS = 25_000
const LEAVE_MS = 5_000
// The last renewal of the session got no clear answer: it may well be fine
let unsure = false
// „Abmelden“ is under way on this page
let leaving = false
// The session is a cookie (a long one is cut into .0, .1 …), which every open tab sees: signed out in one, or in again,
// counts in all of them
const signedIn = () => /(^|; )sb-[^=]+-auth-token(\.0)?=[^;]/.test(document.cookie)
async function sessionInCookie(): Promise<{ refresh_token: string } | null> {
  const cookies = parseCookieHeader(document.cookie), key = `sb-${new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]}-auth-token`
  const text = await combineChunks(key, name => cookies.find(cookie => cookie.name === name)?.value)
  return text && JSON.parse(stringFromBase64URL(text.slice('base64-'.length)))
}

// Renewing the session has no limit of its own, and every request waits for the one under way: one that
// iOS cut off would hold up everything until Mado is loaded anew. auth-js then asks once more by itself,
// if less than 30 s went by: just under them, and a slow network gets as long as it can have
async function renew(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  unsure = true
  const res = signedIn() ? await fetch(input, { ...init, signal: AbortSignal.timeout(RENEW_MS) }) : null
  // One that broke off, or a page of something in between, says nothing about the session: it throws, and is asked for again
  if (res && !signInUnchecked(res)) await res.clone().json()
  unsure = signInUnchecked(res)
  const now = await sessionInCookie()
  // Signed out meanwhile: what the renewal brings is not kept
  if (!res || !now) return new Response(null, { status: 400 })
  // Signed in again meanwhile: the answer is about the session before. auth-js would put that one back or delete the new one,
  // for every tab, so it gets the new one to go on with
  if (now.refresh_token !== JSON.parse(String(init?.body)).refresh_token) return Response.json(now)
  // auth-js keeps the session after a 503 and deletes it after a 500 or 429, though nothing is wrong with it
  return unsure ? new Response(null, { status: 503 }) : res
}

const asked: typeof fetch = async (input, init) => {
  const address = String(input)
  if (address.includes('/auth/v1/token?grant_type=refresh_token')) return renew(input, init)
  if (address.includes('/auth/v1/logout?scope=local')) {
    const res = leaving ? await fetch(input, { ...init, signal: AbortSignal.timeout(LEAVE_MS) }) : null
    // Signing out waits for a renewal under way. Once „Abmelden“ is over without it, what the library would end here is
    // the session signed in since: after an error it leaves that one alone
    if (!res || !leaving) throw new Error('„Abmelden“ is over')
    return res
  }
  // Without a session the library asks the database with the public key. That one sees no row, so a change
  // touches none and is no error either: the page would say it was saved
  const nobody = !address.includes('/auth/v1/') && new Headers(init?.headers).get('Authorization') === `Bearer ${process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY}`
  if (nobody) return Response.json({ code: unsure && signedIn() ? 'sign_in_unchecked' : 'unauthorized', message: 'No session: nothing was asked for or saved' }, { status: 401 })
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
  leaving = true
  await Promise.race([createClient().auth.signOut({ scope: 'local' }).catch(() => {}), new Promise(done => setTimeout(done, LEAVE_MS))])
  leaving = false
  for (const cookie of document.cookie.split('; ')) {
    const name = cookie.split('=')[0]
    if (/^sb-.+-auth-token/.test(name)) document.cookie = `${name}=; path=/; max-age=0`
  }
}
