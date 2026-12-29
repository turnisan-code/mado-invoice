// A browser, as far as the Supabase library looks: cookies and a page in front. The library's waits between its tries
// (25 s in all) pass at once, and the clock goes on with them; the limit of a request is over after a moment.
import { after, before } from 'node:test'

export const jar = new Map<string, string>()
const document = {
  visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
  get cookie() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
  set cookie(line: string) {
    const [pair, ...attributes] = line.split('; '), i = pair.indexOf('=')
    if (attributes.some(a => /^max-age=0$/i.test(a))) jar.delete(pair.slice(0, i))
    else jar.set(pair.slice(0, i), pair.slice(i + 1))
  },
}

export function inBrowser(href: string) {
  const page = { document, location: { href, protocol: 'http:' }, addEventListener() {}, removeEventListener() {} }
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, BroadcastChannel: globalThis.BroadcastChannel }
  const error = console.error, now = Date.now, timeout = AbortSignal.timeout
  let skew = 0
  before(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://auth.test'
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon'
    // A channel to the browser's other tabs would keep this test running
    Object.assign(globalThis, { window: page, document, BroadcastChannel: undefined })
    console.error = () => {}
    Date.now = () => now() + skew
    AbortSignal.timeout = () => { const over = new AbortController(); real.setTimeout(() => over.abort(), 20); return over.signal }
    globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => {
      if (ms < 200 || ms >= 20_000) return real.setTimeout(run, ms, ...rest)
      skew += ms
      return real.setTimeout(run, 0, ...rest)
    }) as typeof setTimeout
  })
  after(() => {
    Object.assign(globalThis, { window: undefined, document: undefined, ...real })
    Date.now = now; console.error = error; AbortSignal.timeout = timeout
  })
}

export const COOKIE = 'sb-auth-auth-token'
export const HOUR = 3600
const base64 = (text: string) => Buffer.from(text).toString('base64url')
export function session(lasts: number, refresh = 'r1') {
  const exp = Math.floor(Date.now() / 1000) + lasts
  const token = [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ sub: 'u1', exp, aal: 'aal2', session_id: 's1' }), 'sig'].map(base64).join('.')
  return { access_token: token, refresh_token: refresh, expires_at: exp, expires_in: lasts, token_type: 'bearer', user: { id: 'u1' } }
}
export const cookieOf = (lasts: number, refresh?: string) => `base64-${base64(JSON.stringify(session(lasts, refresh)))}`
// Which session the browser holds, by its refresh token
export const held = () => {
  const value = jar.get(COOKIE)
  return value ? (JSON.parse(Buffer.from(value.slice('base64-'.length), 'base64url').toString()) as { refresh_token: string }).refresh_token : null
}
