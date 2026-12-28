import { createBrowserClient } from '@supabase/ssr'
import { signInUnchecked } from '@/app/auth/unchecked'

const RENEW_MS = 25_000
// The last renewal of the session got no clear answer: it may well be fine
let unsure = false

// Renewing the session has no limit of its own, and every request waits for the one under way: one that
// iOS cut off would hold up everything until Mado is loaded anew. auth-js then asks once more by itself,
// if less than 30 s went by: just under them, and a slow network gets as long as it can have
async function renew(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  unsure = true
  const res = await fetch(input, { ...init, signal: AbortSignal.timeout(RENEW_MS) })
  unsure = signInUnchecked(res)
  // auth-js keeps the session after a 503 and deletes it after a 500 or 429, though nothing is wrong with it
  return unsure ? new Response(null, { status: 503 }) : res
}

const asked: typeof fetch = async (input, init) => {
  const address = String(input)
  if (address.includes('/auth/v1/token?grant_type=refresh_token')) return renew(input, init)
  // Without a session the library asks the database with the public key. That one sees no row, so a change
  // touches none and is no error either: the page would say it was saved
  const nobody = !address.includes('/auth/v1/') && new Headers(init?.headers).get('Authorization') === `Bearer ${process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY}`
  if (nobody) return Response.json({ code: unsure ? 'sign_in_unchecked' : 'unauthorized', message: 'No session: nothing was asked for or saved' }, { status: 401 })
  return fetch(input, init)
}

export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { fetch: asked } }
  )
}
