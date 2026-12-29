// What an open page asks Supabase for by itself (src/lib/supabase/client.ts). It renews its session before the proxy sees
// anything: until 12/2026 a hiccup of the Auth server deleted it there, and a save without a session said „Gespeichert“.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '@/lib/i18n'
import { dbErrorMessage, uploadErrorMessage } from '@/lib/api-errors'
import { createClient, signOutHere } from '@/lib/supabase/client'
import { COOKIE, cookieOf, held, HOUR, inBrowser, jar, session } from './fake-browser'

inBrowser('http://localhost:3000/settings')

let sent: string[] = []
let renewals = 0
let wrong: string[] = []
const offline = () => { throw new TypeError('fetch failed') }
type Answer = (limit: AbortSignal) => Response | Promise<Response>
let renewal: Answer = offline
let leaving: Answer = offline
beforeEach(() => {
  sent = []; wrong = []; jar.clear()
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/token?grant_type=password')) return Response.json(session(HOUR, 'new'))
    // Signing out and renewing have a limit, no other request gets one
    const limit = init?.signal, left = url.endsWith('/logout?scope=local'), renewed = url.includes('/token?')
    if (!!limit !== (left || renewed)) wrong.push(url)
    if (left) return leaving(limit!)
    if (renewed) { renewals++; return renewal(limit!) }
    sent.push(`${init?.method} ${new URL(url).pathname} ${new Headers(init?.headers).get('authorization') === 'Bearer anon' ? 'as the public' : 'as the owner'}`)
    // What the database says to a change, also to one that touched no row
    return new Response(null, { status: 204 })
  }) as typeof fetch
})
afterEach(() => assert.deepEqual(wrong, []))
const save = async () => (await createClient().from('settings').update({ company_name: 'Neu' }).eq('id', 's1')).error

const DOWN: [string, () => Response][] = [
  ['500', () => Response.json({ code: 500, error_code: 'unexpected_failure', msg: 'Database error' }, { status: 500 })],
  ['429', () => Response.json({ code: 429, error_code: 'over_request_rate_limit', msg: 'too many' }, { status: 429 })],
  ['503', () => new Response('down', { status: 503 })],
  ['an answer that breaks off', () => new Response(new ReadableStream({ start(rest) { rest.enqueue(new TextEncoder().encode('{"access_')); rest.error(new TypeError('terminated')) } }))],
  ['a page of something in between', () => new Response('<h1>Forbidden</h1>', { status: 403 })],
]

test('a hiccup of the Auth server while an open page renews its session: the session stays, and the save says it failed', async () => {
  for (const [what, answer] of DOWN) {
    jar.set(COOKIE, cookieOf(-HOUR))
    renewal = answer
    const failed = await save()
    assert.deepEqual([failed?.code, sent, jar.has(COOKIE)], ['sign_in_unchecked', [], true], what)
    // The next try, the server fine again
    renewal = () => Response.json(session(HOUR, 'r2'))
    assert.equal(await save(), null, what)
    assert.deepEqual(sent, ['PATCH /rest/v1/settings as the owner'], what)
    sent = []
  }
})

test('without a session nothing is asked of the database as the public, where a save would look done', async () => {
  jar.set(COOKIE, cookieOf(-HOUR))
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

test('„Abmelden“ takes the session off this device, whatever the Auth server says, and what comes later stays out', async () => {
  const silent = (limit: AbortSignal) => new Promise<never>((_, reject) => { limit.addEventListener('abort', () => reject(limit.reason)) })
  const done = () => new Response(null, { status: 204 })
  const signIn = () => createClient().auth.signInWithPassword({ email: 'owner@example.test', password: 'made-up' })
  for (const [what, lasts, answer] of [
    ['told', HOUR, done], ...DOWN.map(([code, down]) => [code, HOUR, down] as const), ['offline', HOUR, offline], ['silent', HOUR, silent],
    ...DOWN.map(([code, down]) => [`expired, ${code}`, -HOUR, down] as const), ['expired, offline', -HOUR, offline], ['expired, silent', -HOUR, silent],
  ] as const) {
    await signIn()
    jar.set(COOKIE, cookieOf(lasts)); jar.set(`${COOKIE}.1`, 'the rest of a long one'); jar.set('ui-lang', 'de')
    renewal = leaving = answer
    const from = Date.now()
    await signOutHere()
    assert.deepEqual([...jar.keys()], ['ui-lang'], what)
    assert.ok(Date.now() - from < 10_000, `${what}: ${Date.now() - from} ms`)
    // And no renewal is tried again behind the owner's back
    const asked = renewals
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(renewals, asked, what)
  }
  // A renewal under way when the owner left: its answer comes in while the page is still there
  await signIn()
  jar.set(COOKIE, cookieOf(-HOUR))
  let answer: (res: Response) => void = () => {}
  const under = new Promise<void>(way => { renewal = () => new Promise<Response>(resolve => { answer = resolve; way() }) })
  const saving = save()
  await under
  await signOutHere()
  answer(Response.json(session(HOUR, 'r2')))
  assert.equal((await saving)?.code, 'unauthorized')
  assert.equal(held(), null)
  // Signed in again on the same page: that session is renewed as any other
  await signIn()
  assert.equal(held(), 'new')
  jar.set(COOKIE, cookieOf(-HOUR))
  renewal = () => Response.json(session(HOUR, 'r2'))
  assert.deepEqual([await save(), held()], [null, 'r2'])
})

test('all open tabs go by the one cookie: signed out in another, this one keeps no session; signed in again there, it renews that one', async () => {
  // Signed out in another tab while this one renews
  jar.set(COOKIE, cookieOf(-HOUR))
  let answer: (res: Response) => void = () => {}
  const under = new Promise<void>(way => { renewal = () => new Promise<Response>(resolve => { answer = resolve; way() }) })
  const saving = save()
  await under
  jar.delete(COOKIE)
  answer(Response.json(session(HOUR, 'r2')))
  assert.deepEqual([(await saving)?.code, held(), sent], ['unauthorized', null, []])
  // The last renewal here got no clear answer, then signed out in another tab: it is over, trying again won't help
  jar.set(COOKIE, cookieOf(-HOUR))
  renewal = DOWN[0][1]
  assert.equal((await save())?.code, 'sign_in_unchecked')
  jar.delete(COOKIE)
  assert.equal((await save())?.code, 'unauthorized')
  // „Abmelden“ here, but the page stayed, as the browser asked about unsaved text. Then signed in again in another tab: a
  // real session is long, and its cookie comes in pieces
  jar.set(COOKIE, cookieOf(HOUR))
  leaving = () => new Response(null, { status: 204 })
  await signOutHere()
  const long = cookieOf(-HOUR)
  jar.set(`${COOKIE}.0`, long.slice(0, 99)); jar.set(`${COOKIE}.1`, long.slice(99))
  renewal = () => Response.json(session(HOUR, 'r2'))
  assert.deepEqual([await save(), held()], [null, 'r2'])
})

test('signed out and in again in another tab while this one renews the session before: whatever comes for it, the new one stays', async () => {
  const refused = () => Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'gone' }, { status: 400 })
  for (const [what, late] of [['refused', refused], ['renewed after all', () => Response.json(session(HOUR, 'r2'))], ...DOWN] as const) {
    jar.clear(); sent = []
    jar.set(COOKIE, cookieOf(-HOUR))
    let answer: (res: Response) => void = () => {}
    const under = new Promise<void>(way => { renewal = () => new Promise<Response>(resolve => { answer = resolve; way() }) })
    const saving = save()
    await under
    renewal = refused
    const next = cookieOf(HOUR, 'next')
    jar.delete(COOKIE); jar.set(`${COOKIE}.0`, next.slice(0, 99)); jar.set(`${COOKIE}.1`, next.slice(99))
    answer(late())
    assert.deepEqual([await saving, held(), sent], [null, 'next', ['PATCH /rest/v1/settings as the owner']], what)
  }
  // The renewal hung on a dead connection until its limit, and auth-js asks once more with the old token
  jar.set(COOKIE, cookieOf(-HOUR))
  let tries = 0
  renewal = limit => tries++ ? refused() : new Promise<never>((_, reject) => {
    jar.set(COOKIE, cookieOf(HOUR, 'next'))
    limit.addEventListener('abort', () => reject(limit.reason))
  })
  assert.deepEqual([await save(), tries, held()], [null, 2, 'next'])
})

test('„Abmelden“ on a page that stays, while its renewal hangs: what comes late of it does not end the session signed in since', async () => {
  const gone = () => Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'gone' }, { status: 400 })
  let told = 0
  leaving = () => { told++; return new Response(null, { status: 204 }) }
  for (const [where, signIn, next] of [
    ['here', () => createClient().auth.signInWithPassword({ email: 'owner@example.test', password: 'made-up' }), 'new'],
    ['in another tab', async () => { jar.set(COOKIE, cookieOf(HOUR, 'next')) }, 'next'],
  ] as const) {
    jar.set(COOKIE, cookieOf(-HOUR))
    let answer: (res: Response) => void = () => {}
    const under = new Promise<void>(way => { renewal = () => new Promise<Response>(resolve => { answer = resolve; way() }) })
    const saving = save()
    await under
    await signOutHere()
    assert.equal(held(), null, where)
    await signIn()
    answer(gone())
    await saving
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual([held(), told], [next, 0], where)
  }
  // The next „Abmelden“ does end it, for the server too
  await signOutHere()
  assert.deepEqual([held(), told], [null, 1])
})

test('every „Abmelden“ of this device goes that way, and the two that reach other devices say so when they failed', () => {
  const src = join(import.meta.dirname, '../..')
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f) && !f.includes('__tests__'))
  const text = (f: string) => readFileSync(join(src, f), 'utf8')
  assert.deepEqual(files.filter(f => /signOut\(\{ scope: 'local' \}\)/.test(text(f))), ['lib/supabase/client.ts'])
  assert.deepEqual(files.filter(f => /await signOutHere\(\)/.test(text(f))).sort(), ['app/(auth)/login/LoginForm.tsx', 'components/layout/MobileHeader.tsx', 'components/layout/Sidebar.tsx'])
  assert.match(text('app/(app)/account/ConnectedApps.tsx'), /const \{ error \} = await createClient\(\)\.auth\.signOut\(\{ scope: 'global' \}\)[^\n]+\n\s+if \(error\) \{\n\s+setBusy\(false\)\n\s+toast\.error\(t\('mcp\.connectedApps\.signOutEverywhereIncomplete'\)\)\n\s+return/)
  assert.match(text('app/(auth)/_components/NewPasswordForm.tsx'), /const \{ error: othersError \} = await supabase\.auth\.signOut\(\{ scope: 'others' \}\)[\s\S]+if \(othersError\) toast\.error\([^\n]+\n\s+else toast\.success\(t\('account\.passwordSaved'\)\)/)
})
