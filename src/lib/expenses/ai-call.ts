import type Anthropic from '@anthropic-ai/sdk'

// What a caller with a deadline gives one AI call (PR „Job 1 fixes“ § 3.2): how long one
// request may take, how often the SDK may send it again, and the signal that aborts it.
// The SDK sends a request that timed out again, so one call can take timeoutMs ×
// (maxRetries + 1), plus the pauses between; an aborted call is never sent again.
export type AiCallOptions = {
  timeoutMs?: number
  maxRetries?: number
  signal?: AbortSignal
  // D25 review: the time the whole call has from its start by the caller's deadline, when that
  // is less than timeoutMs × (maxRetries + 1) — a second try after a schema miss (withSchemaRetry)
  // stays within it; and the least time such a try may get (never under SCHEMA_RETRY_MIN_MS).
  // Neither goes to the SDK.
  withinMs?: number
  tryMinMs?: number
}

// The SDK's request options for them, only those given: the SDK refuses `timeout:
// undefined` („timeout must be an integer“), and with a negative or fractional maxRetries
// it would send a failing request again without end. The timeout in whole milliseconds, at
// least 1; anything that is no finite number counts as not given. None given: none, so the
// call is the one made before (the client's 10 minutes and 2 retries).
export function aiRequestOptions(opts: AiCallOptions = {}): Anthropic.RequestOptions | undefined {
  const options: Anthropic.RequestOptions = {}
  if (opts.timeoutMs != null && Number.isFinite(opts.timeoutMs)) options.timeout = Math.max(1, Math.round(opts.timeoutMs))
  if (opts.maxRetries != null && Number.isFinite(opts.maxRetries)) options.maxRetries = Math.max(0, Math.floor(opts.maxRetries))
  if (opts.signal) options.signal = opts.signal
  return Object.keys(options).length ? options : undefined
}

// An AI call as long as `signal` lets it run: it settles with the call, or rejects at once
// with an AbortError when the signal aborts. The SDK waits out a rate limit's retry-after
// (uncapped) before it looks at the signal again, so an aborted call could outlast Analyse's
// deadline by the server's wait. The listener goes once the call settles. No signal: the call.
export function untilAborted<T>(call: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(call)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error('Request was aborted.'), { name: 'AbortError' }))
    Promise.resolve(call).then(
      value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Why Claude gave no answer, as the row says it: what happens now and then in words, anything else
 * as the API wrote it. The SDK's own message is the status and the answer's whole JSON („529
 * {"type":"error","error":{…}}“), which is for the server log.
 */
export function aiFailureText(e: unknown): string {
  const { status, error } = (e && typeof e === 'object' ? e : {}) as { status?: unknown; error?: { error?: { message?: unknown } | null } | null }
  const message = e instanceof Error ? e.message : String(e)
  const said = typeof error?.error?.message === 'string' ? error.error.message : null
  if (/^Request (timed out|was aborted)\.$/.test(message)) return 'Zeitüberschreitung'
  // „terminated“ is fetch's own, for an answer that broke off half way: the SDK passes it on as it is
  if (message === 'Connection error.' || message === 'terminated') return 'keine Verbindung zu Claude, später erneut fragen'
  if (status === 529 || /overloaded/i.test(message)) return 'Claude ist gerade überlastet, später erneut fragen'
  if (status === 429) return 'zu viele Anfragen in kurzer Zeit, gleich erneut fragen'
  if (status === 401) return 'Anthropic nimmt den Schlüssel nicht an (ANTHROPIC_API_KEY)'
  if (/credit balance is too low/i.test(message)) return 'das Guthaben bei Anthropic ist aufgebraucht'
  if (typeof status === 'number' && status >= 500) return 'Claude antwortet gerade nicht, später erneut fragen'
  return (said ? `${status} ${said}` : message).slice(0, 300)
}

// D25 (Opus 5.6): an answer held to a schema (`output_config.format`) that never matched it
// ends as „schema_enforcement_failed“ (HTTP 200, no answer to use). Sent again, it can succeed.
export const SCHEMA_FAILED = 'schema_enforcement_failed'
// The row's word for it, when the second try missed the schema too (or was not sent)
export const SCHEMA_FAILED_TEXT = 'Antwort der KI passte nicht zum Format'
// The least time a second try gets; with less left, the first answer stands
export const SCHEMA_RETRY_MIN_MS = 5_000

/**
 * D25: the options of a second try after an answer missed its schema, within the time the
 * caller gave the call — or null when that allows none. The options allow timeoutMs ×
 * (maxRetries + 1) in all (the SDK's 2 retries when none are given), or withinMs when that is
 * less, so the second try gets what the first left of that, at most one request's timeout, and
 * no retries of its own. None when the caller allows no retry (maxRetries 0) or that try would
 * get less than SCHEMA_RETRY_MIN_MS (or the caller's tryMinMs). Neither a timeout nor withinMs given:
 * the second try is sent as the first, with one retry less when retries were given.
 */
export function schemaRetryOptions(opts: AiCallOptions, spentMs: number): AiCallOptions | null {
  const retries = given(opts.maxRetries) ? Math.max(0, Math.floor(opts.maxRetries)) : null
  if (retries === 0) return null
  const timeout = given(opts.timeoutMs) ? Math.max(1, Math.round(opts.timeoutMs)) : null
  // A clock that read nothing usable: no time is known to be left
  const spent = Number.isFinite(spentMs) ? Math.max(0, spentMs) : Infinity
  const left = Math.min(
    timeout === null ? Infinity : timeout * ((retries ?? 2) + 1) - spent,
    given(opts.withinMs) ? opts.withinMs - spent : Infinity,
  )
  if (left === Infinity) return retries === null ? { ...opts } : { ...opts, maxRetries: retries - 1 }
  // The try's own time, at least the least a try gets (no number — a timeout past any clock — none)
  const tryMs = Math.min(timeout ?? left, left)
  if (!(tryMs >= Math.max(SCHEMA_RETRY_MIN_MS, given(opts.tryMinMs) ? opts.tryMinMs : 0))) return null
  return { ...opts, timeoutMs: tryMs, maxRetries: 0 }
}
const given = (n: number | undefined): n is number => n != null && Number.isFinite(n)

/**
 * D25: one AI call as `send` makes it (with the request options it is given), sent once more
 * when its answer missed the schema and the caller's time allows (schemaRetryOptions) — never
 * once the signal aborted. A second try that fails leaves the first answer, whose row message
 * says why; once the signal aborted, its error is the caller's, as for the first try.
 */
export async function withSchemaRetry<R extends { stop_reason: string | null }>(
  send: (options: Anthropic.RequestOptions | undefined) => PromiseLike<R>,
  opts: AiCallOptions = {},
  now: () => number = Date.now,
): Promise<R> {
  const started = now()
  const first = await untilAborted(send(aiRequestOptions(opts)), opts.signal)
  if (first.stop_reason !== SCHEMA_FAILED || opts.signal?.aborted) return first
  const again = schemaRetryOptions(opts, now() - started)
  if (!again) return first
  try {
    return await untilAborted(send(aiRequestOptions(again)), opts.signal)
  } catch (e) {
    if (opts.signal?.aborted) throw e
    return first
  }
}

// D25 review: the text of an answer held to a schema — its last text block, where the JSON is
// (the reference for structured outputs on Opus 5.6); none: ''
export function answerText(content: readonly { type: string; text?: string }[] | null | undefined): string {
  const blocks = (content ?? []).filter(b => b.type === 'text')
  return blocks.length ? blocks[blocks.length - 1].text ?? '' : ''
}

// The SDK call the readers and the classifiers make: their client's `messages`. Tests pass
// a stand-in, so nothing reaches the network. What they read of the answer: how it ended
// and its content.
export type AiMessages = {
  create(
    body: Anthropic.MessageCreateParamsNonStreaming,
    options?: Anthropic.RequestOptions,
  ): PromiseLike<Pick<Anthropic.Message, 'stop_reason' | 'content'>>
}
