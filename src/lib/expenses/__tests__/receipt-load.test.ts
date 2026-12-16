// D24 (3/3): a stored Beleg that does not load is tried once more, and its error said
// (lib/expenses/receipt-load.ts) — against a local stand-in of Supabase Storage on 127.0.0.1 read
// with the real supabase-js, as on 16 Dec 2026: answers the storage gives (200, 400 „Object not
// found“, 404, 503), a connection reset before an answer, an empty body, a body cut off mid-way,
// one too slow for the deadline. Made-up paths and bytes only; nothing leaves this machine.
import { after, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { bucketReceipt, downloadReceipt, RETRY_NEEDS_MS, RETRY_PAUSE_MS } from '../receipt-load'
import { bucketFile, HAND_TEXT, ReceiptError } from '../receipts'
import { bucketInbox } from '../receipt-drop'

const LINE = '11111111-1111-4111-8111-111111111111'
const FILE = 'drop-aaaaaaaa-bbbbbbbb-Rechnung_Muster_4711.pdf'
const PATH = `${LINE}/${FILE}`
const PDF = Buffer.from('%PDF-1.7\n% synthetic Beleg\n')

// What the stand-in answers, one per request, in order ('ok' once they are spent)
type Answer = 'ok' | 'not_found' | 'not_found_404' | '503' | '503_named' | 'reset' | 'empty' | 'cut' | 'slow'
let answers: Answer[] = []
let seen: { path: string; at: number }[] = []
const server = http.createServer((req, res) => {
  seen.push({ path: decodeURIComponent(req.url ?? ''), at: Date.now() })
  const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  switch (answers.shift() ?? 'ok') {
    case 'ok': res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(PDF); return
    // As Supabase Storage answers an object it does not have (or the policy hides)
    case 'not_found': return json(400, { statusCode: '404', error: 'not_found', message: 'Object not found' })
    case 'not_found_404': return json(404, { statusCode: '404', code: 'NoSuchKey', error: 'not_found', message: 'Object not found' })
    case '503': res.writeHead(503, { 'content-type': 'text/html' }); res.end('<html>upstream busy</html>'); return
    // A storage message that names the object: never in a log
    case '503_named': return json(503, { statusCode: '503', error: 'unavailable', message: `Backend for ${PATH} unavailable` })
    case 'reset': req.socket.destroy(); return
    case 'empty': res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '0' }); res.end(); return
    case 'cut': res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '50000' }); res.write(Buffer.alloc(1000, 1)); setTimeout(() => req.socket.destroy(), 20); return
    case 'slow': setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(PDF) } }, 1_500); return
  }
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
after(() => { server.closeAllConnections(); server.close() })
const { port } = server.address() as { port: number }
// The real client, with the fetch of this file (a test elsewhere may stand in for the global one)
const realFetch = globalThis.fetch
const supabase: SupabaseClient = createClient(`http://127.0.0.1:${port}`, 'anon-key-not-real', {
  auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (...args) => realFetch(...args) },
})

// What is logged
let logged: string[] = []
const realError = console.error
beforeEach(() => {
  answers = []
  seen = []
  logged = []
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
})
after(() => { console.error = realError })

const load = (o: Parameters<typeof downloadReceipt>[2] = {}) => downloadReceipt(supabase, PATH, o)

describe('D24: one retry, after a short pause', () => {
  test('a failure is tried once more and the second try is the answer', async () => {
    answers = ['503', 'ok']
    const got = await load()
    assert.deepEqual(got, { ok: true, bytes: new Uint8Array(PDF) })
    assert.deepEqual(seen.map(s => s.path), [`/storage/v1/object/receipts/${PATH}`, `/storage/v1/object/receipts/${PATH}`])
    assert.ok(seen[1].at - seen[0].at >= RETRY_PAUSE_MS - 5, `paused ${seen[1].at - seen[0].at} ms`)
    assert.ok(RETRY_PAUSE_MS >= 400 && RETRY_PAUSE_MS <= 800)
  })

  test('each kind of failure is tried again and loads on the second try: no answer, an empty body, a body cut off, „Object not found“', async () => {
    for (const first of ['reset', 'empty', 'cut', 'not_found', 'not_found_404'] as const) {
      answers = [first, 'ok']
      seen = []
      const got = await load()
      assert.equal(got.ok, true, first)
      assert.equal(seen.length, 2, first)
    }
  })

  test('never more than once: two failures are the answer, the third request is never made', async () => {
    answers = ['503', '503', 'ok']
    const got = await load()
    assert.equal(got.ok, false)
    assert.equal(seen.length, 2)
  })
})

describe('D24: what is left says why', () => {
  test('„missing“ only when both tries were told the object is not there (400 „Object not found“, or 404)', async () => {
    for (const [a, b] of [['not_found', 'not_found'], ['not_found_404', 'not_found_404'], ['not_found', 'not_found_404']] as const) {
      answers = [a, b]
      const got = await load()
      assert.deepEqual(got.ok ? null : got.reason, 'missing', `${a}, ${b}`)
    }
    // A storage that failed once and said „not found“ once has not shown the copy is gone
    for (const [a, b] of [['503', 'not_found'], ['not_found', '503'], ['reset', 'not_found_404']] as const) {
      answers = [a, b]
      const got = await load()
      assert.deepEqual(got.ok ? null : got.reason, 'failed', `${a}, ${b}`)
    }
  })

  test('„failed“ with the storage\'s own words: a 503, no answer at all, an empty body, a body cut off', async () => {
    const cases: [Answer, RegExp][] = [
      ['503', /^503 Service Unavailable$/],
      ['reset', /^fetch failed( \(\w+\))?$/],
      ['empty', /^leere Antwort$/],
      ['cut', /^terminated( \(\w+\))?$/],
    ]
    for (const [answer, words] of cases) {
      answers = [answer, answer]
      const got = await load()
      assert.equal(got.ok, false, answer)
      assert.equal(!got.ok && got.reason, 'failed', answer)
      assert.match(!got.ok ? got.detail : '', words, answer)
    }
    // Two failures of their own: both said
    answers = ['503', 'not_found']
    const got = await load()
    assert.equal(!got.ok && got.detail, '503 Service Unavailable; 400 Object not found')
  })

  test('never throws', async () => {
    const broken = { storage: { from: () => ({ download: () => { throw new TypeError('boom') } }) } } as unknown as SupabaseClient
    const got = await downloadReceipt(broken, PATH)
    assert.deepEqual(got, { ok: false, reason: 'failed', detail: 'boom' })
  })
})

describe('D24: the deadline', () => {
  test('no retry with less than RETRY_NEEDS_MS left: „no_time“, one request', async () => {
    answers = ['503', 'ok']
    const got = await load({ deadline: Date.now() + RETRY_NEEDS_MS - 500 })
    assert.equal(!got.ok && got.reason, 'no_time')
    assert.equal(!got.ok && got.detail, '503 Service Unavailable')
    assert.equal(seen.length, 1)
    assert.match(logged.join('\n'), /try 1 of 2, no time left/)
  })

  test('with the time for it, the retry is made', async () => {
    answers = ['503', 'ok']
    const got = await load({ deadline: Date.now() + RETRY_NEEDS_MS + 1_000 })
    assert.equal(got.ok, true)
    assert.equal(seen.length, 2)
  })

  test('a try is cut off at the deadline: „no_time“, done by then', async () => {
    answers = ['slow']
    const start = Date.now()
    const got = await load({ deadline: start + 300 })
    assert.equal(!got.ok && got.reason, 'no_time')
    assert.ok(Date.now() - start < 1_000, `${Date.now() - start} ms`)
    assert.equal(seen.length, 1)
  })

  test('a deadline already past: nothing asked', async () => {
    const got = await load({ deadline: Date.now() - 1 })
    assert.equal(!got.ok && got.reason, 'no_time')
    assert.equal(seen.length, 0)
  })
})

describe('D24: logged, without the file\'s name', () => {
  test('every failed try: „[receipts]“, which try, the line\'s folder, the status and message', async () => {
    answers = ['503', 'reset']
    await load()
    assert.equal(logged.length, 2)
    assert.match(logged[0], new RegExp(`^\\[receipts\\] not loaded \\(try 1 of 2\\): ${LINE}/… 503 Service Unavailable$`))
    assert.match(logged[1], new RegExp(`^\\[receipts\\] not loaded \\(try 2 of 2\\): ${LINE}/… fetch failed`))
    // Loaded on the first try: nothing logged
    logged = []
    await load()
    assert.deepEqual(logged, [])
  })

  test('a storage message naming the object: its file name cut, in the log and in what is said', async () => {
    answers = ['503_named', '503_named']
    const got = await load()
    assert.ok(logged.length === 2 && logged.every(l => !l.includes(FILE) && !l.includes('Rechnung')), logged.join('\n'))
    assert.equal(!got.ok && got.detail, `503 Backend for ${LINE}/… unavailable`)
    // A path without a folder: none of it in the log
    logged = []
    answers = ['503', '503']
    await downloadReceipt(supabase, FILE)
    assert.ok(logged.length === 2 && logged.every(l => !l.includes(FILE) && !l.includes('Rechnung') && l.includes(': … 503')), logged.join('\n'))
  })
})

describe('D24: the callers', () => {
  test('the booking\'s loader: the line\'s copy with its name; a line without one is missing, nothing asked', async () => {
    const loadReceipt = bucketReceipt(supabase)
    assert.deepEqual(await loadReceipt({ id: LINE, receipt_path: PATH, receipt_name: 'Rechnung.pdf' }), { ok: true, bytes: new Uint8Array(PDF), name: 'Rechnung.pdf' })
    seen = []
    assert.deepEqual(await loadReceipt({ id: LINE, receipt_path: null, receipt_name: null }), { ok: false, reason: 'missing', detail: 'kein Beleg' })
    assert.equal(seen.length, 0)
    // Its deadline passed through: no retry without the time for it
    answers = ['503', 'ok']
    const got = await loadReceipt({ id: LINE, receipt_path: PATH, receipt_name: null }, { deadline: Date.now() + 100 })
    assert.equal(!got.ok && got.reason, 'no_time')
  })

  test('the hand read and the drop: the bytes after a retry; null for a copy not there; a storage failure thrown with its words, never „nicht mehr da“', async () => {
    const file = bucketFile(supabase)
    answers = ['reset', 'ok']
    assert.deepEqual(await file(PATH), new Uint8Array(PDF))
    answers = ['not_found', 'not_found']
    assert.equal(await file(PATH), null)
    answers = ['503', '503']
    await assert.rejects(file(PATH), (err: unknown) => {
      assert.ok(err instanceof ReceiptError)
      assert.deepEqual([err.code, err.status, err.message], ['receipt_load_failed', 503, HAND_TEXT.loadFailed('503 Service Unavailable')])
      assert.equal(err.message, 'Der Beleg lässt sich gerade nicht laden (Speicher nicht erreichbar: 503 Service Unavailable) — später erneut versuchen')
      return true
    })
  })

  test('the drop\'s read kept beside its PDF: none kept yet is an answer (no retry, nothing logged); a failure is tried again, then none', async () => {
    const inbox = bucketInbox(supabase)
    const sidecar = 'inbox/0123456789abcdef-Rechnung.pdf.read.json'
    answers = ['not_found']
    assert.equal(await inbox.loadText(sidecar), null)
    assert.deepEqual([seen.length, logged], [1, []])
    seen = []
    answers = ['503']
    // the second try answers the PDF's bytes as text
    assert.equal(await inbox.loadText(sidecar), PDF.toString())
    assert.equal(seen.length, 2)
    assert.match(logged[0], /^\[receipts\] not loaded \(try 1 of 2\): inbox\/… 503/)
    answers = ['503', '503']
    assert.equal(await inbox.loadText(sidecar), null)
  })
})
