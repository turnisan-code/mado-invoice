import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { CHECK_MS } from '@/app/auth/unchecked'

export async function createClient() {
  const cookieStore = await cookies()
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll() },
        setAll(cookiesToSet) {
          // The library clears the session when the Auth server fails to renew it. Only the proxy takes one away: it knows
          // which are over, and keeps the others
          if (!cookiesToSet.some(({ value }) => value)) return
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {}
        },
      },
      // The page and the request ask again who is signed in, after the proxy: an Auth server that falls silent in between
      // must not hold them up either
      global: { fetch: (input, init) => fetch(input, String(input).includes('/auth/v1/') ? { ...init, signal: AbortSignal.timeout(CHECK_MS) } : init) },
    }
  )
}
