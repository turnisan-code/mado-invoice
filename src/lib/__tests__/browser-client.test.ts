// What an open page asks Supabase for by itself (src/lib/supabase/client.ts). It renews its session before the proxy sees
// anything: until 12/2026 a hiccup of the Auth server deleted it there, and a save without a session said „Gespeichert“.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeT } from '@/lib/i18n'
import { dbErrorMessage, uploadErrorMessage } from '@/lib/api-errors'
import { createClient } from '@/lib/supabase/client'

// A browser, as far as the library looks: cookies and a page in front
const jar = new Map<string, string>()
const document = {
  visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
  get cookie() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
  set cookie(line: string) {
    const [pair, ...attributes] = line.split('; '), i = pair.indexOf('=')
    if (attributes.some(a => /^max-age=0$/i.test(a))) jar.delete(pair.slice(0, i))
    else jar.set(pair.slice(0, i), pair.slice(i + 1))
  },
}
const page = { document, location: { href: 'http://localhost:3000/settings', protocol: 'http:' }, addEventListener() {}, removeEventListener() {} }

const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, BroadcastChannel: globalThis.BroadcastChannel }
const error = console.error, now = Date.now
let skew = 0
before(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://auth.test'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon'
  // A channel to the browser's other tabs would keep this test running
  Object.assign(globalThis, { window: page, document, BroadcastChannel: undefined })
  console.error = () => {}
  // The library waits 25 s in all between its tries: the clock jumps ahead instead
  Date.now = () => now() + skew
  globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms < 200 || ms >= 20_000) return real.setTimeout(run, ms, ...rest)
    skew += ms
    return real.setTimeout(run, 0, ...rest)
  }) as typeof setTimeout
})
after(() => {
  Object.assign(globalThis, { window: undefined, document: undefined, ...real })
  Date.now = now; console.error = error
})

const HOUR = 3600
const base64 = (text: string) => Buffer.from(text).toString('base64url')
function session(lasts: number) {
  const exp = Math.floor(Date.now() / 1000) + lasts
  const token = [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ sub: 'u1', exp, aal: 'aal2', session_id: 's1' }), 'sig'].map(base64).join('.')
  return { access_token: token, refresh_token: 'r1', expires_at: exp, expires_in: lasts, token_type: 'bearer', user: { id: 'u1' } }
}

let sent: string[] = []
let renewal: () => Response = () => { throw new TypeError('fetch failed') }
const COOKIE = 'sb-auth-auth-token'
beforeEach(() => {
  sent = []; jar.clear()
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/token?')) { assert.ok(init?.signal, 'a renewal has a limit'); return renewal() }
    assert.equal(init?.signal, undefined, 'no other request gets it')
    sent.push(`${init?.method} ${new URL(url).pathname} ${new Headers(init?.headers).get('authorization') === 'Bearer anon' ? 'as the public' : 'as the owner'}`)
    // What the database says to a change, also to one that touched no row
    return new Response(null, { status: 204 })
  }) as typeof fetch
})
const save = async () => (await createClient().from('settings').update({ company_name: 'Neu' }).eq('id', 's1')).error

const DOWN: [string, () => Response][] = [
  ['500', () => Response.json({ code: 500, error_code: 'unexpected_failure', msg: 'Database error' }, { status: 500 })],
  ['429', () => Response.json({ code: 429, error_code: 'over_request_rate_limit', msg: 'too many' }, { status: 429 })],
  ['503', () => new Response('down', { status: 503 })],
]

test('a hiccup of the Auth server while an open page renews its session: the session stays, and the save says it failed', async () => {
  for (const [what, answer] of DOWN) {
    jar.set(COOKIE, `base64-${base64(JSON.stringify(session(-HOUR)))}`)
    renewal = answer
    const failed = await save()
    assert.deepEqual([failed?.code, sent, jar.has(COOKIE)], ['sign_in_unchecked', [], true], what)
    // The next try, the server fine again
    renewal = () => Response.json({ ...session(HOUR), refresh_token: 'r2' })
    assert.equal(await save(), null, what)
    assert.deepEqual(sent, ['PATCH /rest/v1/settings as the owner'], what)
    sent = []
  }
})

test('without a session nothing is asked of the database as the public, where a save would look done', async () => {
  jar.set(COOKIE, `base64-${base64(JSON.stringify(session(-HOUR)))}`)
  renewal = () => Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'gone' }, { status: 400 })
  for (let i = 0; i < 2; i++) {
    assert.equal((await save())?.code, 'unauthorized')
    assert.deepEqual([sent, jar.has(COOKIE)], [[], false])
  }
  const { error: upload } = await createClient().storage.from('receipts').upload('a.pdf', new Blob(['x']))
  assert.equal(uploadErrorMessage(makeT('de'), upload!), makeT('de')('messages.api.unauthorized'))
  assert.deepEqual(sent, [])
})

test('the page says which of the two it was', () => {
  for (const lang of ['de', 'en'] as const) for (const code of ['sign_in_unchecked', 'unauthorized'] as const) {
    assert.equal(dbErrorMessage(makeT(lang), { code, message: '' }), makeT(lang)(`messages.api.${code}`))
  }
})
