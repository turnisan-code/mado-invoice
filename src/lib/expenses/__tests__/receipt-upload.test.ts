// Job 2: a photo from the phone on its way into the bucket (lib/expenses/receipt-upload.ts), with
// stand-ins for Supabase: nothing is sent.
import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { AuthRetryableFetchError, AuthSessionMissingError } from '@supabase/supabase-js'
import { asUser, sha256Hex, uploadPhoto } from '../receipt-upload'

const PATH = 'inbox/0000aaaa0000aaaa-foto-karte.jpg'
const JPEG = new Blob([new Uint8Array(10)], { type: 'image/jpeg' })
type Client = Parameters<typeof uploadPhoto>[0]

function client(o: { session?: boolean; signIn?: unknown; upload?: unknown; throws?: boolean } = {}) {
  const sent: unknown[] = []
  const c = {
    auth: { getSession: async () => ({ data: { session: o.session === false ? null : {} }, error: o.signIn ?? null }) },
    storage: { from: (bucket: string) => ({
      upload: async (path: string, blob: Blob, options: unknown) => {
        sent.push([bucket, path, blob.size, options])
        if (o.throws) throw new Error('kaputt')
        return { data: null, error: o.upload ?? null }
      },
    }) },
  }
  return { c: c as unknown as Client, sent }
}
// The browser's word on the network
const online = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
const network = (onLine: boolean) => Object.defineProperty(globalThis, 'navigator', { value: { onLine }, configurable: true })
afterEach(() => { if (online) Object.defineProperty(globalThis, 'navigator', online) })

describe('uploadPhoto', () => {
  test('there: ok, under the path given, never over another file', async () => {
    const { c, sent } = client()
    assert.equal(await uploadPhoto(c, PATH, JPEG), 'ok')
    assert.deepEqual(sent, [['receipts', PATH, 10, { upsert: false, contentType: 'image/jpeg' }]])
  })
  test('already there from a try whose answer was lost: ok', async () => {
    for (const upload of [{ message: 'The resource already exists', statusCode: '409', status: 400 }, { message: 'Duplicate', statusCode: '409' }, { message: 'The resource already exists' }]) {
      assert.equal(await uploadPhoto(client({ upload }).c, PATH, JPEG), 'ok')
    }
  })
  test('signed out: auth, and nothing is sent with the public key', async () => {
    for (const signIn of [null, new AuthSessionMissingError()]) {
      const { c, sent } = client({ session: false, signIn })
      assert.deepEqual([await uploadPhoto(c, PATH, JPEG), sent], ['auth', []])
    }
    assert.equal(await uploadPhoto(client({ upload: { message: 'jwt expired', statusCode: '400' } }).c, PATH, JPEG), 'auth')
    assert.equal(await uploadPhoto(client({ upload: { message: 'no', statusCode: '401' } }).c, PATH, JPEG), 'auth')
  })
  test('no network: offline, whether the browser knows it, the session can’t be renewed or the connection breaks', async () => {
    const renew = client({ session: false, signIn: new AuthRetryableFetchError('Failed to fetch', 0) })
    assert.deepEqual([await uploadPhoto(renew.c, PATH, JPEG), renew.sent], ['offline', []])
    assert.equal(await uploadPhoto(client({ upload: { name: 'StorageUnknownError', message: 'Failed to fetch' } }).c, PATH, JPEG), 'offline')
    network(false)
    const known = client()
    assert.deepEqual([await uploadPhoto(known.c, PATH, JPEG), known.sent], ['offline', []])
    network(true)
    assert.equal(await uploadPhoto(client().c, PATH, JPEG), 'ok')
  })
  test('anything else is said, never thrown', async () => {
    assert.deepEqual(await uploadPhoto(client({ upload: { name: 'StorageApiError', message: 'zu groß', statusCode: '413' } }).c, PATH, JPEG), { error: 'zu groß' })
    // … a storage that is down without its „Bad Gateway“: the page then says that it did not work, and to try again
    assert.deepEqual(await uploadPhoto(client({ upload: { name: 'StorageApiError', message: 'Bad Gateway', status: 502, statusCode: '502' } }).c, PATH, JPEG), { error: '' })
    // … also when only the body says so
    assert.deepEqual(await uploadPhoto(client({ upload: { name: 'StorageApiError', message: 'acquiring lock timeout', status: 400, statusCode: '503' } }).c, PATH, JPEG), { error: '' })
    assert.deepEqual(await uploadPhoto(client({ throws: true }).c, PATH, JPEG), { error: 'kaputt' })
  })
})

describe('asUser', () => {
  const auth = (user: string | null, error: unknown = null) => ({ auth: { getSession: async () => ({ data: { session: user && { user: { id: user } } }, error }) } }) as unknown as Client
  const run = async (session: Client, user: string | null) => { let went = false; const out = await asUser(session, user, async () => { went = true; return 'ok' }); return [out, went] }
  test('another account is signed in by now: auth, and nothing goes', async () => {
    assert.deepEqual(await run(auth('a'), 'a'), ['ok', true])
    assert.deepEqual(await run(auth('b'), 'a'), ['auth', false])
  })
  test('whose it is was not known yet: it was taken in this session, and goes', async () => {
    assert.deepEqual(await run(auth('a'), null), ['ok', true])
  })
  test('signed out, or no network to renew the session: said as that, and nothing goes', async () => {
    assert.deepEqual(await run(auth(null), 'a'), ['auth', false])
    assert.deepEqual(await run(auth(null, new AuthRetryableFetchError('Failed to fetch', 0)), 'a'), ['offline', false])
  })
})

test('sha256Hex: as the server names a file', async () => {
  const bytes = new TextEncoder().encode('Musterwirt')
  assert.equal(await sha256Hex(bytes.buffer), createHash('sha256').update(bytes).digest('hex'))
})
