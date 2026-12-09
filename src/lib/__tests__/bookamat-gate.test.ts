// One Bookamat request at a time per Bookamat user, and what a 429 does (Bookamat's rules since
// 30 Nov 2026, lib/bookamat-gate.ts behind bookamatFetch). A stand-in Bookamat refuses a request
// while another one of the same user runs, as the real one does, and answers with Bookamat's
// documented 429 bodies; where a test waits, the gate's clock is a stand-in too. Synthetic data only.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { BookamatError, bookamatFetch, fetchBookamatAccounts } from '@/lib/bookamat'
import { RETRY_AFTER_CAP_MS, resetGate, retryAfterMs, setGateClock, viennaTime } from '@/lib/bookamat-gate'

const CREDS = { username: 'synthetic', apiKey: 'not-a-key', country: 'at' }
const BASE = 'https://www.bookamat.com/api/v1/at/2026/'
// Bookamat's documented bodies: a parallel request of the user, of the application, a limit.
const PARALLEL = '{"detail": "Parallel requests are not allowed. Please wait for the response of your previous request."}'
const APP_PARALLEL = '{"detail": "Too many parallel requests of this application. Please send background requests one after another."}'
const LIMIT = '{"detail": "Request was throttled."}'
// 14:20 in Vienna
const NOW = Date.parse('2026-12-01T13:20:00Z')

const realFetch = globalThis.fetch
const realWarn = console.warn
const savedEnv = process.env.VERCEL_ENV
let now = NOW
// The waits the gate took on its stand-in clock, in ms.
let waits: number[] = []
let warnings: string[] = []

// The stand-in clock: a wait passes at once and moves the time on.
const fakeClock = () => setGateClock({ now: () => now, sleep: async ms => { waits.push(ms); now += ms }, random: () => 0 })

beforeEach(() => {
  resetGate()
  now = NOW
  waits = []
  warnings = []
  fakeClock()
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')) }
  process.env.VERCEL_ENV = 'production'
})
afterEach(() => {
  globalThis.fetch = realFetch
  console.warn = realWarn
  resetGate()
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
})

type Reply = { status: number; body?: string; retryAfter?: string; headers?: Record<string, string> }
const answer = (r: Reply) => new Response(r.body ?? '{}', { status: r.status, headers: { ...(r.retryAfter != null ? { 'Retry-After': r.retryAfter } : {}), ...r.headers } })

// Bookamat answering with `replies` in order; every request is logged.
function scripted(replies: Reply[]) {
  const sent: string[] = []
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    sent.push(`${init?.method ?? 'GET'} ${String(input).replace(BASE, '')}`)
    const next = replies.shift()
    if (!next) throw new Error(`unexpected request ${String(input)}`)
    return answer(next)
  }) as typeof fetch
  return sent
}

// Bookamat as it is since 30 Nov: one request of the user at a time, any other refused with a
// parallel 429. `hold`: each answer waits until the test lets it go (`go()`), else for a tick.
function oneAtATime({ hold = false } = {}) {
  const log: string[] = []
  const waiting: (() => void)[] = []
  let running = 0
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const what = `${init?.method ?? 'GET'} ${String(input).replace(BASE, '').split('?')[0]}`
    if (running > 0) {
      log.push(`refused ${what}`)
      return answer({ status: 429, body: PARALLEL, retryAfter: '1' })
    }
    running++
    log.push(`start ${what}`)
    await new Promise<void>(resolve => (hold ? waiting.push(resolve) : setImmediate(resolve)))
    running--
    log.push(`end ${what}`)
    return new Response(JSON.stringify({ results: [{ id: 801, title: `Testkonto ${what}` }], next: null, id: 9001 }), { status: 200 })
  }) as typeof fetch
  // Lets the oldest held answer go, once it is there.
  const go = async () => {
    while (!waiting.length) await new Promise(resolve => setImmediate(resolve))
    waiting.shift()!()
  }
  return { log, go }
}

const rejection = async (p: Promise<unknown>): Promise<BookamatError> => {
  try {
    await p
  } catch (err) {
    assert.ok(err instanceof BookamatError, String(err))
    return err
  }
  throw new Error('expected a refusal')
}

test('the three account lists go one after another: Bookamat refuses none (today’s Promise.all got two refused)', async () => {
  setGateClock(null)
  const bookamat = oneAtATime()
  const accounts = await fetchBookamatAccounts(CREDS, 2026)
  assert.equal(bookamat.log.filter(l => l.startsWith('refused')).length, 0, bookamat.log.join('\n'))
  assert.deepEqual(bookamat.log, [
    'start GET preferences/bankaccounts/', 'end GET preferences/bankaccounts/',
    'start GET preferences/costaccounts/', 'end GET preferences/costaccounts/',
    'start GET preferences/purchasetaxaccounts/', 'end GET preferences/purchasetaxaccounts/',
  ])
  assert.deepEqual([accounts.bankAccounts.length, accounts.costAccounts.length, accounts.vatAccounts.length], [1, 1, 1])
})

test('a list Bookamat keeps refusing ends the read: the lists after it are not asked', async () => {
  // A wait before sending again passes at once; a wait for the turn takes real time, so a list
  // queued behind the refused one would be sent once that ends.
  setGateClock({
    now: () => now,
    sleep: (ms, signal) => {
      if (!signal) { waits.push(ms); return Promise.resolve() }
      return new Promise<void>(resolve => {
        const timer = setTimeout(resolve, ms)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    },
    random: () => 0,
  })
  const sent = scripted([{ status: 429, body: PARALLEL }, { status: 429, body: PARALLEL }, { status: 429, body: PARALLEL }])
  const err = await rejection(fetchBookamatAccounts(CREDS, 2026))
  assert.equal(err.code, 'busy')
  assert.deepEqual(sent, Array(3).fill('GET preferences/bankaccounts/?format=json'))
  assert.deepEqual(waits, [1000, 2000])
})

test('first come, first served: a request waits for the answer before it, a booking included', async () => {
  setGateClock(null)
  const bookamat = oneAtATime({ hold: true })
  const read = bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json')
  const post = bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: { title: 'Testcafé Nord' } })
  const second = bookamatFetch(CREDS, 2026, 'preferences/bankaccounts/?format=json')
  await bookamat.go()
  await bookamat.go()
  await bookamat.go()
  await Promise.all([read, post, second])
  assert.deepEqual(bookamat.log, [
    'start GET preferences/costaccounts/', 'end GET preferences/costaccounts/',
    'start POST bookings/', 'end POST bookings/',
    'start GET preferences/bankaccounts/', 'end GET preferences/bankaccounts/',
  ])
})

test('a request that fails gives the turn back: the next one goes out', async () => {
  setGateClock(null)
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    if (calls === 1) throw new TypeError('fetch failed')
    return new Response('{"results": [], "next": null}', { status: 200 })
  }) as typeof fetch
  const [first, second] = await Promise.allSettled([
    bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'),
    bookamatFetch(CREDS, 2026, 'preferences/bankaccounts/?format=json'),
  ])
  assert.equal(first.status === 'rejected' && (first.reason as BookamatError).code, 'network')
  assert.equal(second.status, 'fulfilled')
})

test('an answer cut off while its body is read is a timeout, and the turn is free again', async () => {
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    if (calls > 1) return new Response('{"id": 9001}', { status: 201 })
    const body = new ReadableStream({ start(c) { c.error(new DOMException('The operation timed out.', 'TimeoutError')) } })
    return new Response(body, { status: 201 })
  }) as typeof fetch
  const err = await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }))
  // A timeout: the booking may exist, so the callers look it up before booking again.
  assert.equal(err.code, 'timeout')
  assert.deepEqual(await bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }), { id: 9001 })
})

test('a parallel refusal is sent again after its Retry-After, and booked once', async () => {
  const sent = scripted([{ status: 429, body: PARALLEL, retryAfter: '2' }, { status: 201, body: '{"id": 9001}' }])
  assert.deepEqual(await bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: { title: 'Testcafé Nord' } }), { id: 9001 })
  assert.deepEqual(sent, ['POST bookings/', 'POST bookings/'])
  assert.deepEqual(waits, [2000])
  // Logged with method and path, never a query string or the key
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^\[bookamat\] 429 POST \/api\/v1\/at\/2026\/bookings\/ parallel Retry-After=2/)
  assert.doesNotMatch(warnings[0], /not-a-key|synthetic/)
})

test("the application's limit of parallel requests counts as a parallel refusal; each wait gets up to 0.5 s extra", async () => {
  setGateClock({ now: () => now, sleep: async ms => { waits.push(ms); now += ms }, random: () => 0.999 })
  scripted([{ status: 429, body: APP_PARALLEL, retryAfter: '1' }, { status: 200, body: '{"results": [], "next": null}' }])
  await bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json')
  assert.deepEqual(waits, [1499])
})

test('without a Retry-After: 1 s, then 2 s; refused three times it is busy: status 429, nothing booked', async () => {
  const sent = scripted([{ status: 429, body: PARALLEL }, { status: 429, body: PARALLEL }, { status: 429, body: PARALLEL }])
  const err = await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }))
  assert.equal(err.code, 'busy')
  assert.equal(err.status, 429)
  assert.match(err.message, /^Bookamat war gerade mit einer anderen Anfrage deines Kontos beschäftigt .* Nichts gesendet/)
  assert.equal(sent.length, 3)
  assert.deepEqual(waits, [1000, 2000])
})

test('a parallel refusal with a long Retry-After is not waited out', async () => {
  const sent = scripted([{ status: 429, body: PARALLEL, retryAfter: '30' }])
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))).code, 'busy')
  assert.equal(sent.length, 1)
  assert.deepEqual(waits, [])
})

test('Retry-After as an HTTP date', async () => {
  scripted([{ status: 429, body: PARALLEL, retryAfter: 'Tue, 01 Dec 2026 13:20:03 GMT' }, { status: 200, body: '{}' }])
  await bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json')
  assert.deepEqual(waits, [3000])
})

test("Bookamat's hourly limit: not sent again, the time in Vienna; this instance answers for it until then", async () => {
  // Its rate-limit headers go to the log, in either spelling
  const headers = { 'X-RateLimit-Remaining': '0', 'X-Rate-Limit-Reset': '600' }
  const sent = scripted([{ status: 429, body: LIMIT, retryAfter: '600', headers }, { status: 200, body: '{"results": [], "next": null}' }])
  const err = await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))
  assert.equal(err.code, 'rate_limited')
  assert.equal(err.status, 429)
  assert.deepEqual(err.detail, { time: '14:30' })
  assert.equal(err.message, 'Anfragelimit von Bookamat erreicht (pro Stunde oder Tag) — wieder ab ca. 14:30.')
  assert.deepEqual(waits, [])
  assert.match(warnings[0], /limit Retry-After=600 .*x-ratelimit-remaining=0/)
  assert.match(warnings[0], /x-rate-limit-reset=600/)
  // Within the 10 minutes: answered here, nothing sent
  now += 300_000
  const again = await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }))
  assert.equal(again.code, 'rate_limited')
  assert.deepEqual(again.detail, { time: '14:30' })
  assert.equal(sent.length, 1)
  // Past it: sent again
  now += 301_000
  await bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json')
  assert.equal(sent.length, 2)
})

test('the daily limit names the day; this instance asks Bookamat again after an hour at most', async () => {
  const sent = scripted([{ status: 429, body: LIMIT, retryAfter: String(20 * 3600) }, { status: 429, body: LIMIT, retryAfter: String(19 * 3600) }])
  const err = await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))
  assert.deepEqual(err.detail, { time: '02.12. 10:20' })
  now += 3_600_000 - 1
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))).code, 'rate_limited')
  assert.equal(sent.length, 1)
  now += 2
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))).code, 'rate_limited')
  assert.equal(sent.length, 2)
})

test('a limit with a short Retry-After is waited out; still limited after three sends, it says when', async () => {
  const sent = scripted([1, 2, 3].map(() => ({ status: 429, body: LIMIT, retryAfter: '3' })))
  const err = await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))
  assert.equal(err.code, 'rate_limited')
  assert.equal(sent.length, 3)
  assert.deepEqual(waits, [3000, 3000])
  // 13:20:06 + 3 s, rounded up to the minute
  assert.deepEqual(err.detail, { time: '14:21' })
})

test('a limit without a readable Retry-After: not sent again, „später“', async () => {
  for (const retryAfter of [undefined, 'soon']) {
    resetGate()
    fakeClock()
    const sent = scripted([{ status: 429, body: LIMIT, retryAfter }])
    const err = await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))
    assert.equal(err.code, 'rate_limited')
    assert.deepEqual(err.detail, {})
    assert.equal(err.message, 'Anfragelimit von Bookamat erreicht (pro Stunde oder Tag) — später nochmal versuchen.')
    assert.equal(sent.length, 1)
  }
})

test('no wait the deadline cannot afford: a booking keeps 8 s after it, a read 1 s', async () => {
  const sent = scripted([{ status: 429, body: PARALLEL, retryAfter: '2' }])
  const err = await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {}, deadline: NOW + 9_000 }))
  assert.equal(err.code, 'busy')
  assert.equal(sent.length, 1)
  assert.deepEqual(waits, [])
  const read = scripted([{ status: 429, body: PARALLEL, retryAfter: '2' }, { status: 200, body: '{}' }])
  await bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json', { deadline: NOW + 9_000 })
  assert.equal(read.length, 2)
})

test('a booking whose deadline comes while it waits for its turn is never sent', async () => {
  setGateClock(null)
  const bookamat = oneAtATime({ hold: true })
  const read = bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json')
  // 8 s are kept for the post itself: 50 ms to wait for the turn
  const err = await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {}, deadline: Date.now() + 8_050 }))
  assert.equal(err.code, 'busy')
  assert.equal(err.status, 429)
  await bookamat.go()
  await read
  assert.deepEqual(bookamat.log, ['start GET preferences/costaccounts/', 'end GET preferences/costaccounts/'])
})

test('without a deadline a call’s own timeout is its deadline: it waits for its turn while its margin is left, then it is busy and sends nothing', async () => {
  const bookamat = oneAtATime({ hold: true })
  const read = bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json')
  // A read: 20 s timeout, a second kept for the request
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'preferences/bankaccounts/?format=json'))).code, 'busy')
  // A booking: 20 s, 8 s kept; an attachment: its 30 s, 8 s kept
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }))).code, 'busy')
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'bookings/attachments/', { method: 'POST', body: {}, timeoutMs: 30_000 }))).code, 'busy')
  assert.deepEqual(waits, [19_000, 12_000, 22_000])
  await bookamat.go()
  await read
  assert.deepEqual(bookamat.log, ['start GET preferences/costaccounts/', 'end GET preferences/costaccounts/'])
})

test('a preview still refuses a booking before it queues', async () => {
  process.env.VERCEL_ENV = 'preview'
  const sent = scripted([])
  assert.equal((await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }))).code, 'preview')
  assert.deepEqual(sent, [])
})

test('Retry-After: seconds or an HTTP date; anything else is unreadable', () => {
  assert.equal(retryAfterMs('3', NOW), 3000)
  assert.equal(retryAfterMs(' 0 ', NOW), 0)
  assert.equal(retryAfterMs('Tue, 01 Dec 2026 13:35:00 GMT', NOW), 900_000)
  assert.equal(retryAfterMs('Mon, 30 Nov 2026 13:35:00 GMT', NOW), 0)
  for (const v of [null, '', 'abc', '-1', '1.5']) assert.equal(retryAfterMs(v, NOW), null, String(v))
  // Past two days it counts as two days: a time beyond the calendar would break the message
  assert.equal(retryAfterMs('172800', NOW), RETRY_AFTER_CAP_MS)
  for (const v of ['172801', '99999999999999', '9'.repeat(400), 'Fri, 31 Dec 9999 23:59:59 GMT']) assert.equal(retryAfterMs(v, NOW), RETRY_AFTER_CAP_MS, v.slice(0, 20))
})

test('a limit with an absurd Retry-After is said as two days ahead, and remembered for an hour', async () => {
  const sent = scripted([{ status: 429, body: LIMIT, retryAfter: '99999999999999' }])
  const err = await rejection(bookamatFetch(CREDS, 2026, 'preferences/costaccounts/?format=json'))
  assert.equal(err.code, 'rate_limited')
  assert.deepEqual(err.detail, { time: '03.12. 14:20' })
  // Answered here, nothing sent, no broken time
  const again = await rejection(bookamatFetch(CREDS, 2026, 'bookings/', { method: 'POST', body: {} }))
  assert.equal(again.code, 'rate_limited')
  assert.deepEqual(again.detail, { time: '03.12. 14:20' })
  assert.equal(sent.length, 1)
})

test('the time a limit ends, in Vienna: rounded up to the minute, with the day when it is not today', () => {
  assert.equal(viennaTime(Date.parse('2026-12-01T13:34:10Z'), NOW), '14:35')
  assert.equal(viennaTime(Date.parse('2026-12-01T13:34:00Z'), NOW), '14:34')
  assert.equal(viennaTime(Date.parse('2026-12-02T06:00:00Z'), NOW), '02.12. 07:00')
  // Summer time: 22:30 UTC is half past midnight the next day
  assert.equal(viennaTime(Date.parse('2026-07-01T22:30:00Z'), Date.parse('2026-07-01T12:00:00Z')), '02.07. 00:30')
})
