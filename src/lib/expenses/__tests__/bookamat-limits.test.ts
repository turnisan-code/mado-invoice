import './owner'
// Statement lines under Bookamat's rules since 30 Nov 2026: a post Bookamat refuses for now (429)
// or for its country books nothing and leaves no journal behind; the year's four lists go one at a
// time.
// A stand-in Supabase and a stand-in Bookamat that refuses a request while another one of the
// user runs, as the real one does. Made-up accounts, names, IBANs, amounts and credentials only.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import { BookamatError } from '@/lib/bookamat'
import { resetGate, setGateClock } from '@/lib/bookamat-gate'
import { readExpenseAccounts } from '../accounts'
import { bookLines, type LineSettings } from '../book'
import type { BankLine, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const CREDS = { username: 'synthetic', apiKey: 'not-a-key', country: 'at' }
const SETTINGS = {
  id: 's1', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at',
  bookamat_bank_account_id: 41, bookamat_cash_account_id: null, bookamat_cost_account_id: 12, bookamat_vat_account_0: null,
  bookamat_vat_account_rc: null, bookamat_vat_account_non_eu: null, bookamat_vat_account_10: null, bookamat_vat_account_13: null,
  bookamat_vat_account_20: null, bookamat_accounts_year: 2026, bookamat_auto_sync: false,
  owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: ['AT990000000000000777'], expenses_from: '2026-01-01',
} as unknown as LineSettings

const RULE: BookingRule = {
  id: 'r-cafe', name: 'Testcafé Nord', match_strings: ['TESTCAFE NORD'], active: true, category: '', email_sender: '', email_body_keywords: [],
  cost_account: 'Miete und Pacht', tax_account: 'Vorsteuer Inland', bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '',
  vatin: '', title_template: 'Testcafé Nord {month_short}', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '',
  skip_receipt: true, created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-17T00:00:00Z',
}
const LINE: BankLine = {
  id: 'l-cafe', line_key: 'key-l-cafe', cells: [OWN, 'Abbuchung Testcafe Nord|Miete Juni', '15.06.2026', '15.06.2026', '-700,00', 'EUR'],
  statement_iban: OWN, booked_on: '2026-06-15', value_on: '2026-06-15', amount: -700, currency: 'EUR', counterparty: '',
  bank_text: 'Abbuchung Testcafe Nord|Miete Juni', fee: null, status: 'open', review: {}, receipt_path: null, receipt_name: null,
  receipt_search: null, receipt_gmail: null, bookamat_claim: null, bookamat_pending: null,
  created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-17T00:00:00Z',
}

const LISTS: Record<string, unknown[]> = {
  'preferences/costaccounts/?group=2': [{ id: 12, name: 'Miete und Pacht', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] }],
  'preferences/costaccounts/?group=1': [{ id: 32, name: 'Erlöse 20 %', group: '1', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }] }],
  'preferences/purchasetaxaccounts/': [{ id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00'] }, { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] }],
  'preferences/bankaccounts/': [{ id: 41, name: 'Geschäftskonto - Testbank', iban: OWN }],
}
const PARALLEL = '{"detail": "Parallel requests are not allowed. Please wait for the response of your previous request."}'

const savedEnv = process.env.VERCEL_ENV
const realFetch = globalThis.fetch
let log: string[] = []
// The country of every booking posted, in order
let countries: unknown[] = []
beforeEach(() => {
  process.env.VERCEL_ENV = 'production'
  log = []
  countries = []
  resetGate()
  // The gate's waits before sending again pass at once; a wait for the turn takes real time.
  setGateClock({
    sleep: (ms, signal) => (signal ? new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms)
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    }) : Promise.resolve()),
    random: () => 0,
  })
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
  globalThis.fetch = realFetch
  resetGate()
})

// Bookamat serving one request of the user at a time; a booking answers `post` ('country': a 400
// naming the country field, in the words Bookamat refused a country with before 30 Nov; its
// wording for the new rule is not documented).
function bookamat(post: 'parallel' | 'limit' | 'country' | 'ok' = 'ok') {
  let running = 0
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(input).replace('https://www.bookamat.com/api/v1/at/2026/', '')
    if (running > 0) {
      log.push(`refused ${method} ${path.split('?')[0]}`)
      return new Response(PARALLEL, { status: 429, headers: { 'Retry-After': '1' } })
    }
    running++
    log.push(`http ${method} ${path.split('?')[0]}${path.includes('group=') ? `?${path.match(/group=\d/)![0]}` : ''}`)
    await new Promise(resolve => setImmediate(resolve))
    running--
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    for (const [prefix, list] of Object.entries(LISTS)) if (path.startsWith(prefix)) return json({ results: list, next: null })
    if (method === 'GET' && path.startsWith('bookings/?')) return json({ results: [], next: null })
    if (method === 'POST' && path === 'bookings/') {
      countries.push((JSON.parse(String(init?.body)) as { country?: unknown }).country)
      if (post === 'country') return json({ country: ['"DE" is not a valid choice.'] }, 400)
      if (post === 'parallel') return new Response(PARALLEL, { status: 429 })
      if (post === 'limit') return new Response('{"detail": "Request was throttled."}', { status: 429, headers: { 'Retry-After': '600' } })
      return json({ id: 9001 }, 201)
    }
    throw new Error(`unexpected request ${method} ${path}`)
  }) as typeof fetch
}

function database(rule: BookingRule = RULE) {
  return fakeSupabase((op: Op) => {
    log.push(`db ${op.table} ${op.action}${op.action === 'update' ? ` ${Object.keys(op.values as object).join(',')}` : ''}`)
    if (op.table === 'bank_lines' && op.action === 'select') {
      if (op.single === 'maybe' && hasFilter(op, 'eq', 'id')) return { data: LINE }
      return { data: [LINE] }
    }
    if (op.table === 'booking_rules') return { data: [rule] }
    if (op.table === 'documents') return { data: [] }
    if (op.table === 'payments') return { data: [] }
    if (op.table === 'bank_lines' && op.action === 'update' && op.returning) {
      return { data: (op.values as Record<string, unknown>).bookamat_claim ? [{ bookamat_pending: null }] : [{ id: 'x' }] }
    }
    if (op.table === 'bookamat_bookings' && op.action === 'select') return { data: [] }
    return { error: null }
  })
}

const journalWrites = (db: ReturnType<typeof database>) =>
  db.ops.filter(o => o.table === 'bank_lines' && o.action === 'update' && 'bookamat_pending' in (o.values as object))
    .map(o => (o.values as { bookamat_pending: unknown }).bookamat_pending)

test('the year’s four lists go one after another: Bookamat refuses none', async () => {
  bookamat()
  const lists = await readExpenseAccounts(CREDS, 2026)
  assert.deepEqual(log, [
    'http GET preferences/costaccounts/?group=2', 'http GET preferences/costaccounts/?group=1',
    'http GET preferences/purchasetaxaccounts/', 'http GET preferences/bankaccounts/',
  ])
  assert.deepEqual([lists.cost_accounts.length, lists.revenue_accounts?.length, lists.purchasetax_accounts.length, lists.bank_accounts.length], [1, 1, 2, 1])
})

test('a list Bookamat keeps refusing ends the read: the three after it are not asked', async () => {
  globalThis.fetch = (async (input: string | URL) => {
    log.push(`http GET ${String(input).replace('https://www.bookamat.com/api/v1/at/2026/', '').split('&')[0]}`)
    return new Response(PARALLEL, { status: 429 })
  }) as typeof fetch
  await assert.rejects(readExpenseAccounts(CREDS, 2026), (err: unknown) => err instanceof BookamatError && err.code === 'busy')
  assert.deepEqual(log, Array(3).fill('http GET preferences/costaccounts/?group=2'))
})

test('a line is booked while Bookamat takes one request at a time', async () => {
  bookamat()
  const db = database()
  const [r] = await bookLines(db.client, SETTINGS, [{ id: 'l-cafe' }])
  assert.equal(r.status, 'booked', JSON.stringify(r))
  assert.equal(log.some(l => l.startsWith('refused')), false, log.join('\n'))
})

for (const [post, code, text] of [
  ['limit', 'rate_limited', /^Anfragelimit von Bookamat erreicht \(pro Stunde oder Tag\) — wieder ab ca\. (\d\d\.\d\d\. )?\d\d:\d\d\.$/],
  ['parallel', 'busy', /^Bookamat war gerade mit einer anderen Anfrage deines Kontos beschäftigt/],
] as const) {
  test(`a booking Bookamat refuses (${post}) books nothing and leaves no journal: „Nicht gebucht“ says why`, async () => {
    bookamat(post)
    const db = database()
    const [r] = await bookLines(db.client, SETTINGS, [{ id: 'l-cafe' }])
    assert.equal(r.status, 'error')
    assert.equal(r.status === 'error' && r.code, code)
    assert.match(r.status === 'error' ? r.error : '', text)
    // Sent once for the limit, three times for a parallel refusal
    assert.equal(log.filter(l => l === 'http POST bookings/').length, post === 'limit' ? 1 : 3)
    // The journal written before the post is taken back: nothing stays „noch nicht bestätigt“
    const journal = journalWrites(db)
    assert.equal(journal.length, 2)
    assert.notEqual(journal[0], null)
    assert.equal(journal[1], null)
    assert.equal(db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'insert'), false)
  })
}

test('a country Bookamat refuses is sent once and named: nothing booked, no journal left (owner, 8 Dec 2026)', async () => {
  bookamat('country')
  const db = database({ ...RULE, country: 'DE' })
  const [r] = await bookLines(db.client, SETTINGS, [{ id: 'l-cafe' }])
  assert.equal(r.status, 'error', JSON.stringify(r))
  assert.equal(r.status === 'error' ? r.error : '', 'Land „DE“ nimmt Bookamat nicht an — Land oder Vorsteuer- bzw. Umsatzsteuerkonto prüfen (Bookamat: "DE" is not a valid choice.)')
  // Not changed, not dropped, not sent again
  assert.deepEqual(countries, ['DE'])
  const journal = journalWrites(db)
  assert.equal(journal.length, 2)
  assert.notEqual(journal[0], null)
  assert.equal(journal[1], null)
  assert.equal(db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'insert'), false)
})
