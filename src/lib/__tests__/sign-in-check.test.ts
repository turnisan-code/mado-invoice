// Is the owner signed in? The Auth server says so on every request. When it doesn't answer, Mado says that,
// and offers another try: the session is most likely fine. Until 12/2026 it showed the sign-in page.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { NextRequest } from 'next/server'
import { apiErrorMessage } from '@/lib/api-errors'
import { requireUser } from '@/lib/auth'
import { makeT } from '@/lib/i18n'
import { consentOwner } from '@/lib/mcp/oauth/owner'
import { proxy } from '@/proxy'
import { seat } from '../expenses/__tests__/cash-client'
import { world } from '../expenses/__tests__/cash-world'

const real = { fetch: globalThis.fetch, error: console.error, timeout: AbortSignal.timeout }
before(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://auth.test'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon'
  // The library logs each failure itself
  console.error = () => {}
})
after(() => { globalThis.fetch = real.fetch; console.error = real.error; AbortSignal.timeout = real.timeout })

const HOUR = 3600
const base64 = (text: string) => Buffer.from(text).toString('base64url')
function session(lasts: number, aal = 'aal2') {
  const exp = Math.floor(Date.now() / 1000) + lasts
  const token = [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ sub: 'u1', exp, aal, session_id: 's1' }), 'sig'].map(base64).join('.')
  return { access_token: token, refresh_token: 'r1', expires_at: exp, expires_in: lasts, token_type: 'bearer', user: { id: 'u1' } }
}
const cookieOf = (lasts: number, aal?: string) => `sb-auth-auth-token=base64-${base64(JSON.stringify(session(lasts, aal)))}`

const user = () => Response.json({ id: 'u1', aud: 'authenticated', factors: [] })
const DOWN: [string, () => Response][] = [
  ['no answer', () => { throw new TypeError('fetch failed') }],
  ['503', () => new Response('down', { status: 503 })],
  ['500', () => Response.json({ code: 500, msg: 'Database error' }, { status: 500 })],
  ['500 without JSON', () => new Response('<html>', { status: 500 })],
  ['429', () => Response.json({ code: 429, error_code: 'over_request_rate_limit', msg: 'too many' }, { status: 429 })],
  ['408', () => Response.json({ code: 408, error_code: 'request_timeout', msg: 'took too long' }, { status: 408 })],
  ['409', () => Response.json({ code: 409, error_code: 'conflict', msg: 'Too many concurrent token refresh requests' }, { status: 409 })],
]

// `answer`: what the Auth server says, by the path asked for
async function ask(path: string, cookie: string | null, answer: (asked: string, limit: AbortSignal) => Response | Promise<Response>, headers: Record<string, string> = {}) {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const limit = init?.signal ?? assert.fail('every question to the Auth server has a limit')
    limit.throwIfAborted()
    return answer(new URL(url instanceof Request ? url.url : url).pathname, limit)
  }) as typeof fetch
  const res = await proxy(new NextRequest(`http://localhost:3000${path}`, { headers: { ...headers, ...(cookie ? { cookie } : {}) } }))
  return { status: res.status, to: res.headers.get('location'), cookies: res.headers.getSetCookie(), passed: res.headers.get('x-middleware-next') === '1', res }
}

test('the Auth server is down: a page offers another try, and nobody is sent to sign in', async () => {
  for (const [what, answer] of DOWN) {
    const { status, to, cookies, passed, res } = await ask('/invoices/1?tab="><b>', cookieOf(HOUR), answer, { 'accept-language': 'de-AT,de;q=0.9' })
    assert.deepEqual([status, to, cookies, passed], [503, null, [], false], what)
    const page = await res.text()
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8')
    // „Zurück“ later must not bring it again
    assert.equal(res.headers.get('cache-control'), 'no-store')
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
  for (const lang of ['de', 'en'] as const) {
    const t = makeT(lang), said = apiErrorMessage(t, { code: 'sign_in_unchecked' })
    assert.equal(said, t('messages.api.sign_in_unchecked'))
    assert.notEqual(said, apiErrorMessage(t, { code: 'unauthorized' }))
  }
})

test('… and back from Google the browser goes on to Settings, not to a line of code', async () => {
  process.env.NEXT_PUBLIC_APP_URL = 'https://mado.example'
  const { GET } = await import('@/app/api/gmail/callback/route')
  for (const authError of [{ status: 500 }, null]) {
    Object.assign(seat, { w: world(), signedIn: false, authError })
    const res = await GET(new NextRequest('https://mado.example/api/gmail/callback?code=1&state=2'))
    assert.deepEqual([res.status, res.headers.get('location')], [307, 'https://mado.example/settings?gmail=error'])
  }
  Object.assign(seat, { w: null, signedIn: true, authError: null })
})

test('a session it could not renew stays for the next try; one it renewed travels', async () => {
  const down = () => Response.json({ code: 500, msg: 'Database error' }, { status: 500 })
  for (const path of ['/invoices', '/api/receipts/data', '/login', '/portal/5a1f0f6e-0000-4000-8000-000000000001']) {
    assert.deepEqual((await ask(path, cookieOf(-HOUR), down)).cookies, [], path)
  }
  for (const path of ['/invoices', '/api/receipts/data']) {
    const renewed = await ask(path, cookieOf(-HOUR), asked => asked.endsWith('/token') ? Response.json({ ...session(HOUR), refresh_token: 'r2' }) : down())
    assert.equal(renewed.status, 503)
    assert.match(renewed.cookies.join(), /^sb-auth-auth-token=base64-/, path)
  }
})

test('one that never answers, and one that is down while a session is renewed, are given up on after a few seconds', async () => {
  let given = 0
  // The time jumps ahead: over after a moment
  AbortSignal.timeout = ms => { given = ms; const c = new AbortController(); setTimeout(() => c.abort(), 30); return c.signal }
  try {
    const silent = (_: string, limit: AbortSignal) => new Promise<never>((_, reject) => { limit.addEventListener('abort', () => reject(limit.reason)) })
    for (const lasts of [HOUR, -HOUR]) {
      for (const [what, answer] of [['silent', silent], ['503', () => new Response('down', { status: 503 })]] as const) {
        const from = Date.now()
        const { status, cookies } = await ask('/invoices', cookieOf(lasts), answer)
        assert.deepEqual([status, cookies], [503, []], what)
        // Not the library's own 25 s of asking again and again
        assert.ok(Date.now() - from < 2_000, `${what}: ${Date.now() - from} ms`)
      }
    }
  } finally {
    AbortSignal.timeout = real.timeout
  }
  // The Auth server gives a request ten seconds itself, Vercel waits 25 for the proxy
  assert.ok(given >= 10_000 && given < 20_000, `${given}`)
})

test('with an authenticator, the password alone signs nobody in', async () => {
  const withApp = () => Response.json({ id: 'u1', aud: 'authenticated', factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] })
  const page = await ask('/invoices?x=1', cookieOf(HOUR, 'aal1'), withApp)
  assert.deepEqual([page.status, page.to], [307, 'http://localhost:3000/login?mfa=1&next=%2Finvoices%3Fx%3D1'])
  assert.equal((await ask('/api/receipts/data', cookieOf(HOUR, 'aal1'), withApp)).status, 401)
  assert.equal((await ask('/invoices', cookieOf(HOUR), withApp)).status, 200)
  // The routes ask for it themselves
  for (const [over, code] of [[{ nextLevel: 'aal2' }, 'mfa_required'], [{ factors: [{ status: 'verified' }] }, 'mfa_required'], [{ nextLevel: 'aal2', currentLevel: 'aal2' }, null]] as const) {
    Object.assign(seat, { w: world(), aal: over })
    const auth = await requireUser()
    assert.equal(auth.ok ? null : (await auth.response.json() as { code: string }).code, code)
  }
  Object.assign(seat, { w: null, aal: undefined })
})

test('approving for Claude: a check that got no answer is told as that, not as signed out or a wrong code', async () => {
  // The request, and approving itself (lib/mcp/confirm.ts, which needs the PDFs), stand in: only the code is asked for
  const STAND_INS: Record<string, string> = {
    'next/headers': "export const headers = async () => new Headers({ origin: 'https://mado.example' })",
    '@/lib/mcp/confirm': `export const rejectAction = async () => true
      export const approveAction = async (_, id, { checkCode }) => { const code = await checkCode(); return code === 'ok' ? { ok: true } : { ok: false, reason: code } }`,
  }
  const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: object): void }
  registerHooks({ resolve: (specifier: string, context: unknown, next: (s: string, c: unknown) => unknown) => specifier in STAND_INS
    ? { url: `data:text/javascript,${encodeURIComponent(STAND_INS[specifier])}`, shortCircuit: true } : next(specifier, context) })
  process.env.NEXT_PUBLIC_APP_URL = 'https://mado.example'
  const { approve, reject } = await import('@/app/mcp/approve/[id]/actions')
  const id = '00000000-0000-4000-8000-000000000001'
  seat.w = world()
  for (const [authError, reason] of [[{ status: 500 }, 'unchecked'], [{ status: 409 }, 'unchecked'], [{ status: 403 }, 'unauthorized'], [null, 'unauthorized']] as const) {
    Object.assign(seat, { signedIn: false, authError })
    assert.deepEqual(await approve(id, '123456'), { ok: false, reason })
    assert.deepEqual(await reject(id), { ok: false, reason })
  }
  Object.assign(seat, { signedIn: true, authError: null, aal: { currentLevel: 'aal2', nextLevel: 'aal2', factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] } })
  for (const [codeError, result] of [[null, { ok: true }], [{ status: 422 }, { ok: false, reason: 'invalid' }], [{ status: 500 }, { ok: false, reason: 'error' }], [{}, { ok: false, reason: 'error' }]] as const) {
    seat.codeError = codeError
    assert.deepEqual(await approve(id, '123456'), result)
  }
  Object.assign(seat, { w: null, aal: undefined, codeError: null })
})

test('connecting Claude: „only the owner“ is said only to somebody else', async () => {
  const owner = { id: 'u1', email: 'owner@example.com', factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] }
  const asked = (user: object | null, error: object | null, isOwner: object) => consentOwner({
    auth: { getUser: async () => ({ data: { user }, error }), mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: 'aal2' } }) } }, rpc: async () => isOwner,
  } as unknown as SupabaseClient)
  assert.equal((await asked(null, { status: 503 }, { data: true })).status, 'unchecked')
  assert.equal((await asked(owner, null, { data: null, error: { message: 'down' } })).status, 'unchecked')
  assert.equal((await asked(null, { status: 403 }, { data: true })).status, 'denied')
  assert.equal((await asked(owner, null, { data: false, error: null })).status, 'denied')
  assert.equal((await asked(owner, null, { data: true, error: null })).status, 'ok')
  const src = join(import.meta.dirname, '../../app/oauth/consent')
  assert.match(readFileSync(join(src, 'page.tsx'), 'utf8'), /if \(owner\?\.status === 'unchecked'\) throw /)
  assert.match(readFileSync(join(src, 'actions.ts'), 'utf8'), /if \(owner\.status === 'unchecked'\) return \{ error: 'failed' \}/)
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
  assert.match(readFileSync(join(src, 'app/(auth)/reset-password/page.tsx'), 'utf8'), /if \(!user && signInUnchecked\(error\)\) throw error\n\s*if \(!user\?\.email\) redirect\('\/login\?error=link'\)/)
  assert.match(readFileSync(join(src, 'components/receipts/requests.ts'), 'utf8'), /code === 'sign_in_unchecked' \? 'offline'/)
  for (const file of ['components/bank/ExpenseLines.tsx', 'app/mcp/approve/AttachBeleg.tsx']) {
    assert.match(readFileSync(join(src, file), 'utf8'), /const GENERIC_CODES = new Set\(\[[^\]]*'sign_in_unchecked'/, file)
  }
})
