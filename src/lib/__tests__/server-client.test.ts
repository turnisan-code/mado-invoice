// The Supabase client of the pages and requests (src/lib/supabase/server.ts; the other tests get a stand-in for it). The
// proxy has let them through, and they ask the Auth server once more: what holds for the proxy has to hold for them.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import { CHECK_MS, signInUnchecked } from '@/app/auth/unchecked'
import { COOKIE, cookieOf, HOUR, session } from './fake-browser'

const real = { fetch: globalThis.fetch, error: console.error, timeout: AbortSignal.timeout }
// The request: the session it brought, and what its answer does with it
let brought = ''
const answered: string[] = []
let createClient: typeof import('../supabase/server').createClient
before(async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://auth.test'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon'
  Object.assign(globalThis, { requestCookies: { getAll: () => [{ name: COOKIE, value: brought }], set(name: string, value: string) { answered.push(`${name} ${value ? 'kept' : 'deleted'}`) } } })
  const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: object): void }
  registerHooks({ resolve: (specifier: string, context: unknown, next: (s: string, c: unknown) => unknown) => specifier === 'next/headers'
    ? { url: `data:text/javascript,${encodeURIComponent('export const cookies = async () => globalThis.requestCookies')}`, shortCircuit: true } : next(specifier, context) })
  ;({ createClient } = await import('../supabase/server'))
  // The library logs each failure itself
  console.error = () => {}
})
after(() => { globalThis.fetch = real.fetch; console.error = real.error; AbortSignal.timeout = real.timeout })

test('an Auth server that falls silent after the proxy asked holds up no page and no request', async () => {
  const given: number[] = []
  // The time jumps ahead: over after a moment
  AbortSignal.timeout = ms => { given.push(ms); const c = new AbortController(); setTimeout(() => c.abort(), 20); return c.signal }
  const unlimited: string[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url)), limit = init?.signal
    if (!limit) unlimited.push(pathname)
    return limit ? new Promise<never>((_, reject) => { limit.addEventListener('abort', () => reject(limit.reason)) }) : Response.json([])
  }) as typeof fetch
  brought = cookieOf(HOUR)
  const client = await createClient()
  assert.ok(signInUnchecked((await client.auth.getUser()).error))
  // Only this question has the limit: what is asked of the database may take as long as it needs
  assert.equal((await client.from('settings').select('id')).error, null)
  assert.deepEqual([given, unlimited], [[CHECK_MS], ['/rest/v1/settings']])
  AbortSignal.timeout = real.timeout
})

test('a request that renews the session itself saves the new one, and never deletes the one the proxy kept', async () => {
  let renewal = Response.json(session(HOUR, 'r2'))
  globalThis.fetch = (async (url: string | URL | Request) => (String(url).includes('grant_type=refresh_token') ? renewal : Response.json(session(HOUR).user))) as typeof fetch
  const ask = async () => {
    answered.length = 0
    brought = cookieOf(-HOUR)
    const { data: { user }, error } = await (await createClient()).auth.getUser()
    return [user ? 'signed in' : signInUnchecked(error) ? 'unchecked' : 'signed out', ...answered]
  }
  assert.deepEqual(await ask(), ['signed in', `${COOKIE} kept`])
  for (const status of [500, 429]) {
    renewal = new Response(null, { status })
    assert.deepEqual(await ask(), ['unchecked'], String(status))
  }
})
