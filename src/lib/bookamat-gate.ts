// One Bookamat request at a time per Bookamat user, and what a 429 does (Bookamat since 30 Nov
// 2026: a request while another one of the same user runs is refused with 429 + Retry-After,
// „Parallel requests are not allowed“; an hourly and a daily limit answer 429 + Retry-After too).
// Server side only; bookamatFetch (lib/bookamat.ts) is the one caller, and every request to
// bookamat.com goes through it:
// - it waits here for its turn, first come first served, and keeps the turn until Bookamat's
//   answer is read and through any wait before sending again, and gives it back on every path;
// - the queue holds within one server instance (two copies of this module share it through
//   globalThis). Another instance, Bookmatic or a Bookamat tab on the same user can still overlap:
//   Bookamat refuses that with a 429, which is sent again after a short wait;
// - a 429 means Bookamat refused the request without processing it, so sending a booking or an
//   attachment again never books it twice.
// No Supabase, no lib/bookamat: bookamatFetch turns a GateRefusal into its BookamatError.

export type GateClock = {
  now: () => number
  // Resolves after `ms`, or at once when `signal` aborts.
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  random: () => number
}

// One request as the gate sees it: whose turn, a booking or attachment (`write`) or a read, the
// caller's deadline, and what goes to the log (never a query string or credentials).
export type GateRequest = { user: string; write: boolean; deadline?: number; method: string; url: string }

// Bookamat's answer, read in full inside the turn.
export type GateAnswer = { status: number; text: string; headers: Headers }

// Why nothing was booked: 'busy', the turn did not come in time or Bookamat kept refusing a
// parallel request; 'rate_limited', Bookamat's hourly or daily limit, until `retryAt` if it said.
export class GateRefusal extends Error {
  constructor(readonly reason: 'busy' | 'rate_limited', readonly retryAt: number | null) {
    super(reason === 'busy' ? 'Bookamat is busy with another request of this user' : 'Bookamat request limit reached')
  }
}

export const MAX_SENDS = 3
// A booking or an attachment needs this much of its deadline left when its turn comes and after
// a wait (what its callers keep for a post today); a read needs a second.
export const WRITE_MARGIN_MS = 8_000
export const READ_MARGIN_MS = 1_000
// A call without a deadline waits this long at most for its turn (bookamatFetch gives every call
// one: its own timeout).
export const QUEUE_CAP_MS = 20_000
// A Retry-After longer than this counts as this: Bookamat's daily limit ends within a day, and a
// time past the calendar's end would break the owner's message.
export const RETRY_AFTER_CAP_MS = 2 * 24 * 60 * 60_000
// Without a Retry-After Bookamat can be read, a parallel refusal is sent again after 1 s, then 2 s.
const PARALLEL_WAITS_MS = [1_000, 2_000]
// A Retry-After up to this is waited out; a longer one is not.
const SHORT_WAIT_MS = 5_000
const MIN_WAIT_MS = 500
// Each wait gets up to this much extra, so Mado's and Bookmatic's resends do not meet again.
const JITTER_MS = 500
// How long this instance answers for Bookamat's limit itself, at most.
const LIMIT_MEMORY_MS = 60 * 60_000

const PARALLEL = /parallel requests/i

const realClock: GateClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, Math.max(0, ms))
    signal?.addEventListener('abort', done, { once: true })
  }),
  random: () => Math.random(),
}

// Per Bookamat user: the end of the queue and how many hold or wait for the turn.
type Lane = { tail: Promise<void>; count: number }
type GateState = { lanes: Map<string, Lane>; limits: Map<string, { until: number; retryAt: number }>; clock: GateClock }

const KEY = Symbol.for('mado.bookamat-gate')
const shared = globalThis as unknown as Record<symbol, GateState | undefined>
const state: GateState = (shared[KEY] ??= { lanes: new Map(), limits: new Map(), clock: realClock })

// Tests only: a clock of their own (null: the real one), and an empty queue and limit memory.
export function setGateClock(clock: Partial<GateClock> | null) {
  state.clock = clock ? { ...realClock, ...clock } : realClock
}
export function resetGate() {
  state.lanes.clear()
  state.limits.clear()
  state.clock = realClock
}

// The gate's time: deadlines and Retry-After are measured with it.
export const gateNow = () => state.clock.now()

// Retry-After as seconds or as an HTTP date, in ms from `now` (at most RETRY_AFTER_CAP_MS); null
// when missing or unreadable.
export function retryAfterMs(value: string | null, now: number): number | null {
  const v = value?.trim()
  if (!v) return null
  if (/^\d+$/.test(v)) return Math.min(Number(v) * 1000, RETRY_AFTER_CAP_MS)
  if (!/[a-z]/i.test(v)) return null
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.min(Math.max(0, at - now), RETRY_AFTER_CAP_MS)
}

// When a limit ends, for the owner: Vienna time, rounded up to the minute, with the day when it is
// not today („14:05“, „09.12. 07:00“).
export function viennaTime(at: number, now: number): string {
  const format = (ms: number, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('de-AT', { timeZone: 'Europe/Vienna', ...options }).format(ms)
  const minute = Math.ceil(at / 60_000) * 60_000
  const day = (ms: number) => format(ms, { year: 'numeric', month: '2-digit', day: '2-digit' })
  const time = format(minute, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return day(minute) === day(now) ? time : `${format(minute, { day: '2-digit', month: '2-digit' })} ${time}`
}

function limitedUntil(user: string): number | null {
  const limit = state.limits.get(user)
  if (!limit) return null
  if (limit.until > state.clock.now()) return limit.retryAt
  state.limits.delete(user)
  return null
}

// Joins the user's queue; `prev` settles when every call before this one has given the turn back.
function join(user: string): { prev: Promise<void> | null; release: () => void } {
  let lane = state.lanes.get(user)
  if (!lane) {
    lane = { tail: Promise.resolve(), count: 0 }
    state.lanes.set(user, lane)
  }
  const own = lane
  const prev = own.count > 0 ? own.tail : null
  let open!: () => void
  const mine = new Promise<void>(resolve => { open = resolve })
  own.tail = prev ? prev.then(() => mine) : mine
  own.count++
  let done = false
  const release = () => {
    if (done) return
    done = true
    open()
    own.count--
    if (own.count === 0 && state.lanes.get(user) === own) state.lanes.delete(user)
  }
  return { prev, release }
}

// The turn, or a refusal ('busy', nothing sent) when it does not come while the deadline still
// leaves the request its margin (without a deadline: QUEUE_CAP_MS).
async function takeTurn(req: GateRequest): Promise<() => void> {
  const { prev, release } = join(req.user)
  if (!prev) return release
  const margin = req.write ? WRITE_MARGIN_MS : READ_MARGIN_MS
  const limit = req.deadline != null ? req.deadline - state.clock.now() - margin : QUEUE_CAP_MS
  if (limit > 0) {
    const stop = new AbortController()
    const turn = await Promise.race([prev.then(() => true), state.clock.sleep(limit, stop.signal).then(() => false)])
    stop.abort()
    if (turn) return release
  }
  release()
  throw new GateRefusal('busy', null)
}

function log429(req: GateRequest, answer: GateAnswer, parallel: boolean) {
  let path = '?'
  try { path = new URL(req.url).pathname } catch { /* not a URL */ }
  const rate = [...answer.headers].filter(([name]) => /rate-?limit/i.test(name)).map(([name, value]) => `${name}=${value}`)
  console.warn('[bookamat] 429', req.method, path, parallel ? 'parallel' : 'limit', `Retry-After=${answer.headers.get('retry-after') ?? '-'}`, ...rate)
}

// Sends `exchange` (one request, its answer read in full) in the user's turn and answers what
// Bookamat answered, except a 429:
// - parallel requests: sent again after Retry-After (up to 5 s; a longer one is not waited out),
//   or after 1 s, then 2 s when there is none; still refused: 'busy';
// - a limit: sent again only after a Retry-After up to 5 s; a longer one is remembered (at most an
//   hour), so this instance answers further calls of the user at once and sends nothing; then
//   'rate_limited' with the time Bookamat named, if any.
// At most MAX_SENDS sends; a wait only while the deadline leaves the margin after it. What
// `exchange` throws (no answer, the time is up) goes to the caller as it is: never sent again.
export async function sendInTurn(req: GateRequest, exchange: () => Promise<GateAnswer>): Promise<GateAnswer> {
  const limited = limitedUntil(req.user)
  if (limited != null) throw new GateRefusal('rate_limited', limited)
  const release = await takeTurn(req)
  try {
    // A limit learned while this call waited for its turn.
    const learned = limitedUntil(req.user)
    if (learned != null) throw new GateRefusal('rate_limited', learned)
    for (let sends = 1; ; sends++) {
      const answer = await exchange()
      if (answer.status !== 429) return answer
      const now = state.clock.now()
      const parallel = PARALLEL.test(answer.text)
      const after = retryAfterMs(answer.headers.get('retry-after'), now)
      log429(req, answer, parallel)
      const retryAt = after == null ? null : now + after
      let wait: number | null
      if (parallel) wait = after == null ? PARALLEL_WAITS_MS[sends - 1] ?? null : after <= SHORT_WAIT_MS ? Math.max(MIN_WAIT_MS, after) : null
      else wait = after != null && after <= SHORT_WAIT_MS ? Math.max(MIN_WAIT_MS, after) : null
      if (!parallel && retryAt != null && wait == null) state.limits.set(req.user, { until: Math.min(retryAt, now + LIMIT_MEMORY_MS), retryAt })
      if (wait != null) wait += Math.floor(state.clock.random() * JITTER_MS)
      const margin = req.write ? WRITE_MARGIN_MS : READ_MARGIN_MS
      if (wait == null || sends >= MAX_SENDS || (req.deadline != null && req.deadline - now - wait < margin)) {
        throw new GateRefusal(parallel ? 'busy' : 'rate_limited', parallel ? null : retryAt)
      }
      await state.clock.sleep(wait)
    }
  } finally {
    release()
  }
}
