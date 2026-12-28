// Is the owner signed in? The Auth server says so on every request. When it doesn't answer, Mado says that,
// and offers another try: the session is most likely fine. Until 12/2026 it showed the sign-in page.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NextRequest } from 'next/server'
import { requireUser } from '@/lib/auth'
import { makeT } from '@/lib/i18n'
import { proxy } from '@/proxy'
import { seat } from '../expenses/__tests__/cash-client'
import { world } from '../expenses/__tests__/cash-world'

const real = { fetch: globalThis.fetch, error: console.error }
before(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://auth.test'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon'
  // The library logs each failure itself
  console.error = () => {}
})
after(() => { globalThis.fetch = real.fetch; console.error = real.error })

const HOUR = 3600
const base64 = (text: string) => Buffer.from(text).toString('base64url')
function session(lasts: number) {
  const exp = Math.floor(Date.now() / 1000) + lasts
  const token = [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ sub: 'u1', exp, aal: 'aal2', session_id: 's1' }), 'sig'].map(base64).join('.')
  return { access_token: token, refresh_token: 'r1', expires_at: exp, expires_in: lasts, token_type: 'bearer', user: { id: 'u1' } }
}
const cookieOf = (lasts: number) => `sb-auth-auth-token=base64-${base64(JSON.stringify(session(lasts)))}`

const user = () => Response.json({ id: 'u1', aud: 'authenticated', factors: [] })
const DOWN: [string, () => Response][] = [
  ['no answer', () => { throw new TypeError('fetch failed') }],
  ['503', () => new Response('down', { status: 503 })],
  ['500', () => Response.json({ code: 500, msg: 'Database error' }, { status: 500 })],
  ['500 without JSON', () => new Response('<html>', { status: 500 })],
  ['429', () => Response.json({ code: 429, error_code: 'over_request_rate_limit', msg: 'too many' }, { status: 429 })],
]

// `answer`: what the Auth server says, by the path asked for
async function ask(path: string, cookie: string | null, answer: (asked: string) => Response, headers: Record<string, string> = {}) {
  globalThis.fetch = (async (url: string | URL | Request) => answer(new URL(url instanceof Request ? url.url : url).pathname)) as typeof fetch
  const res = await proxy(new NextRequest(`http://localhost:3000${path}`, { headers: { ...headers, ...(cookie ? { cookie } : {}) } }))
  return { status: res.status, to: res.headers.get('location'), cookies: res.headers.getSetCookie(), passed: res.headers.get('x-middleware-next') === '1', res }
}

test('the Auth server is down: a page offers another try, and nobody is sent to sign in', async () => {
  for (const [what, answer] of DOWN) {
    const { status, to, cookies, passed, res } = await ask('/invoices/1?tab="><b>', cookieOf(HOUR), answer, { 'accept-language': 'de-AT,de;q=0.9' })
    assert.deepEqual([status, to, cookies, passed], [503, null, [], false], what)
    const page = await res.text()
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.ok(page.includes(makeT('de')('errors.signInUnchecked')), what)
    assert.ok(page.includes('<a class="main" href="">Erneut versuchen</a>'))
    assert.ok(page.includes('<a href="/login?next=%2Finvoices%2F1%3Ftab%3D%2522%253E%253Cb%253E">Anmelden</a>'), page.slice(-500))
  }
  const { res } = await ask('/invoices', `${cookieOf(HOUR)}; mado_ui_lang=en`, DOWN[1][1], { 'accept-language': 'de' })
  assert.ok((await res.text()).includes('<html lang="en">'))
})

test('… a request of the app gets its own code, which isn’t „signed out“', async () => {
  for (const [what, answer] of DOWN) {
    const { status, cookies, res } = await ask('/api/receipts/data', cookieOf(HOUR), answer)
    assert.deepEqual([status, (await res.json() as { code: string }).code, cookies], [503, 'sign_in_unchecked', []], what)
  }
  // Asked again by the route itself: the first answer may have come through
  seat.w = world()
  for (const [error, status, code] of [[{ status: 0 }, 503, 'sign_in_unchecked'], [{ status: 500 }, 503, 'sign_in_unchecked'], [{ status: 403 }, 401, 'unauthorized'], [null, 401, 'unauthorized']] as const) {
    Object.assign(seat, { signedIn: false, authError: error })
    const auth = await requireUser()
    assert.ok(!auth.ok)
    assert.deepEqual([auth.response.status, (await auth.response.json() as { code: string }).code], [status, code])
  }
  Object.assign(seat, { w: null, signedIn: true, authError: null })
  for (const lang of ['de', 'en'] as const) assert.notEqual(makeT(lang)('messages.api.sign_in_unchecked'), makeT(lang)('messages.api.unauthorized'))
})

test('a session it could not renew stays for the next try; one it renewed travels', async () => {
  const down = () => Response.json({ code: 500, msg: 'Database error' }, { status: 500 })
  for (const path of ['/invoices', '/api/receipts/data', '/login', '/portal/5a1f0f6e-0000-4000-8000-000000000001']) {
    assert.deepEqual((await ask(path, cookieOf(-HOUR), down)).cookies, [], path)
  }
  const renewed = await ask('/invoices', cookieOf(-HOUR), asked => asked.endsWith('/token') ? Response.json({ ...session(HOUR), refresh_token: 'r2' }) : down())
  assert.equal(renewed.status, 503)
  assert.match(renewed.cookies.join(), /^sb-auth-auth-token=base64-/)
})

test('nobody is let in unchecked, and who is signed out still signs in', async () => {
  const refused = () => Response.json({ code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' }, { status: 403 })
  const gone = () => Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'gone' }, { status: 400 })
  for (const [cookie, answer] of [[null, user], [cookieOf(HOUR), refused], [cookieOf(-HOUR), gone]] as const) {
    const page = await ask('/invoices?x=1', cookie, answer)
    assert.deepEqual([page.status, page.to], [307, 'http://localhost:3000/login?next=%2Finvoices%3Fx%3D1'])
    assert.equal((await ask('/api/receipts/data', cookie, answer)).status, 401)
  }
  const signedIn = await ask('/invoices', cookieOf(HOUR), user)
  assert.deepEqual([signedIn.status, signedIn.passed], [200, true])
})

test('the app’s frame shows the error page too, and a waiting photo waits on', () => {
  const src = join(import.meta.dirname, '../..')
  assert.match(readFileSync(join(src, 'app/(app)/layout.tsx'), 'utf8'), /if \(!user && signInUnchecked\(error\)\) throw error\n\s*if \(!user\) redirect\('\/login'\)/)
  assert.match(readFileSync(join(src, 'components/receipts/requests.ts'), 'utf8'), /code === 'sign_in_unchecked' \? 'offline'/)
  for (const file of ['components/bank/ExpenseLines.tsx', 'app/mcp/approve/AttachBeleg.tsx']) {
    assert.match(readFileSync(join(src, file), 'utf8'), /const GENERIC_CODES = new Set\(\[[^\]]*'sign_in_unchecked'/, file)
  }
})
