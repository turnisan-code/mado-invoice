// Signing in while the session from before has expired and the Auth server fails to renew it (the login page,
// src/app/(auth)/login/LoginForm.tsx): until 12/2026 that held the password up, or deleted the new session.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '@/lib/supabase/client'
import { COOKIE, cookieOf, held, HOUR, inBrowser, jar, session } from './fake-browser'

inBrowser('http://localhost:3000/login')

test('the old session is not in the way of signing in, however the Auth server fails', async () => {
  let renewals = 0
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).includes('grant_type=password')) return Response.json(session(HOUR, 'new'))
    renewals++
    return new Response('down', { status: 503 })
  }) as typeof fetch
  jar.set(COOKIE, cookieOf(-HOUR))
  const from = Date.now()
  const { auth } = createClient({ renew: false })
  await auth.signInWithPassword({ email: 'owner@example.test', password: 'made-up' })
  // What the form asks next: whether the authenticator's code is needed
  assert.equal((await auth.getSession()).data.session?.refresh_token, 'new')
  assert.deepEqual([held(), renewals], ['new', 0])
  assert.ok(Date.now() - from < 2_000, `held up for ${Date.now() - from} ms`)
  // One that something needs is renewed all the same: the code typed after an hour
  jar.set(COOKIE, cookieOf(-HOUR))
  await auth.getSession()
  assert.ok(renewals > 0)
  assert.equal(held(), 'r1')
})

test('the login page signs in that way at every step', () => {
  const form = readFileSync(join(import.meta.dirname, '../../app/(auth)/login/LoginForm.tsx'), 'utf8')
  assert.equal(form.match(/createClient\(\{ renew: false \}\)/g)?.length, 3)
  assert.doesNotMatch(form, /createClient\(\)/)
})
