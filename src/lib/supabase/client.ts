import { createBrowserClient } from '@supabase/ssr'

const RENEW_MS = 25_000
// Renewing the session has no limit of its own, and every request waits for the one under way: one that
// iOS cut off would hold up everything until Mado is loaded anew. auth-js then asks once more by itself,
// if less than 30 s went by: just under them, and a slow network gets as long as it can have
const limited: typeof fetch = (input, init) =>
  fetch(input, String(input).includes('/auth/v1/token?grant_type=refresh_token') ? { ...init, signal: AbortSignal.timeout(RENEW_MS) } : init)

export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { fetch: limited } }
  )
}
