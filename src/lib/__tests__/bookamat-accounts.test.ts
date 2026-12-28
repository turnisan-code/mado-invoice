// The accounts chosen in Settings and the year (Bookamat gives every account a new id each year): loaded
// again in January, each is the one of the same name, and what is saved is what the pickers show. A
// stand-in Bookamat with made-up accounts only.
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NextRequest } from 'next/server'
import { AccountResolver, fetchBookamatAccounts, sameAccounts, type BookamatAccounts } from '@/lib/bookamat'
import { accountIn, bookamatErrorMessage } from '@/lib/bookamat-client'
import { resetGate } from '@/lib/bookamat-gate'
import { POST as loadAccounts } from '@/app/api/bookamat/accounts/route'
import { POST as testConnection } from '@/app/api/bookamat/test/route'
import { seat } from '@/lib/expenses/__tests__/cash-client'
import { makeT } from '@/lib/i18n'

const CREDS = { username: 'synthetic', apiKey: 'not-a-key', country: 'at' }
// 2027 has another id for each, one renamed and one new account; „10“ is a bank and a revenue account in 2026
const BOOKS: Record<string, Record<string, { id: number; name: string }[]>> = {
  2026: {
    bankaccounts: [{ id: 10, name: 'Geschäftskonto' }, { id: 11, name: 'Barzahlung' }],
    costaccounts: [{ id: 10, name: 'Erlöse' }],
    purchasetaxaccounts: [{ id: 20, name: 'Umsatzsteuer Inland' }, { id: 21, name: 'Leistung EU' }, { id: 22, name: 'Alter Name' }],
  },
  2027: {
    bankaccounts: [{ id: 110, name: 'Geschäftskonto' }, { id: 111, name: ' barzahlung ' }],
    costaccounts: [{ id: 115, name: 'Erlöse' }],
    purchasetaxaccounts: [{ id: 120, name: 'Umsatzsteuer Inland' }, { id: 121, name: 'Leistung EU' }, { id: 122, name: 'Neuer Name' }],
  },
}
const realFetch = globalThis.fetch
beforeEach(() => {
  resetGate()
  globalThis.fetch = (async (input: string | URL) => {
    const [, year, list] = /\/at\/(\d{4})\/preferences\/(\w+)\//.exec(String(input))!
    return new Response(JSON.stringify({ results: BOOKS[year][list], next: null }))
  }) as typeof fetch
})
afterEach(() => { globalThis.fetch = realFetch; resetGate() })
const lists = (year: number) => fetchBookamatAccounts(CREDS, year)

// Loaded in January: what each picker holds then, as SettingsForm sets it
const loaded = async (from: BookamatAccounts | null) => {
  const now = await lists(2027), same = from ? sameAccounts(from, now) : undefined
  return {
    bank: accountIn(10, now.bankAccounts, same?.bankAccounts), cash: accountIn(11, now.bankAccounts, same?.bankAccounts), income: accountIn(10, now.costAccounts, same?.costAccounts),
    vat: ([20, 21, 22, ''] as const).map(id => accountIn(id, now.vatAccounts, same?.vatAccounts)),
  }
}

test('loaded in another year: each account is the one of the same name there; a renamed one is to be chosen, never a stale id', async () => {
  assert.deepEqual(await loaded(await lists(2026)), { bank: 110, cash: 111, income: 115, vat: [120, 121, '', ''] })
  // Without last year’s names: all are to be chosen, as the pickers show
  assert.deepEqual(await loaded(null), { bank: '', cash: '', income: '', vat: ['', '', '', ''] })
})

test('loaded in the same year, nothing changes', async () => {
  const { vatAccounts } = await lists(2026)
  assert.deepEqual([20, 21, 22].map(id => accountIn(id, vatAccounts)), [20, 21, 22])
})

test('saved so, a payment of either year is booked on that year’s accounts; saved with the old ids, none of 2027 was', async () => {
  const { bank } = await loaded(await lists(2026))
  const now = new AccountResolver(CREDS, 2027)
  assert.deepEqual([await now.resolve(2027, 'bankAccounts', Number(bank)), await now.resolve(2026, 'bankAccounts', Number(bank))], [110, 10])
  await assert.rejects(new AccountResolver(CREDS, 2027).resolve(2027, 'bankAccounts', 10), { code: 'account_missing' })
})

test('„Konten laden“ in January: last year’s lists not readable, nothing is loaded and what is chosen stays; without books of last year all are to be chosen; this year’s are read once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-04T09:00:00Z') })
  seat.w = { db: { client: { from: () => ({}) } } } as never
  const books = globalThis.fetch
  let reads = 0
  const load = async (year2026: number, from = 2026) => {
    reads = 0
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => { reads++; return year2026 !== 200 && /\/2026\//.test(String(input)) ? new Response('{"detail":"synthetic"}', { status: year2026 }) : books(input, init) }) as typeof fetch
    const res = await loadAccounts(new NextRequest('http://localhost/api/bookamat/accounts', { method: 'POST', body: JSON.stringify({ ...CREDS, from }) }))
    const body = await res.json() as { year?: number; same?: { bankAccounts: Record<number, number> } }
    return [res.status, body.year, body.same?.bankAccounts]
  }
  assert.deepEqual(await load(200), [200, 2027, { 10: 110, 11: 111 }])
  assert.deepEqual(await load(500), [400, undefined, undefined])
  assert.deepEqual(await load(404), [200, 2027, undefined])
  assert.deepEqual([await load(200, 2027), reads], [[200, 2027, undefined], 3])
})

test('„Konten laden“: an answer that holds no list isn’t „no accounts“, and both years together end in time: nothing is loaded', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-04T09:00:00Z') })
  seat.w = { db: { client: { from: () => ({}) } } } as never
  const books = globalThis.fetch
  const load = async () => {
    const res = await loadAccounts(new NextRequest('http://localhost/api/bookamat/accounts', { method: 'POST', body: JSON.stringify({ ...CREDS, from: 2026 }) }))
    return res.ok ? 'loaded' : bookamatErrorMessage(makeT('de'), await res.json())
  }
  for (const [year, list] of [['2026', 'bankaccounts'], ['2027', 'purchasetaxaccounts']]) for (const no of ['<html></html>', '{"count":0,"results":null}', '{}']) {
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => (String(input).includes(`/${year}/preferences/${list}/`) ? new Response(no) : books(input, init))) as typeof fetch
    assert.match(await load(), new RegExp(`Bookamat ${year} hat keine Liste von Konten geliefert`), `${year} ${no}`)
  }
  // An empty list is one
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => (String(input).includes('/2026/') ? new Response('{"results":[],"next":null}') : books(input, init))) as typeof fetch
  assert.equal(await load(), 'loaded')
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => { t.mock.timers.setTime(Date.now() + 5000); return books(input, init) }) as typeof fetch
  assert.equal(await load(), bookamatErrorMessage(makeT('de'), { code: 'timeout' }))
})

test('the settings page sends the year of its accounts and takes the answer’s', () => {
  const src = (...path: string[]) => readFileSync(join(import.meta.dirname, '..', '..', ...path), 'utf8')
  const page = src('components', 'forms', 'SettingsForm.tsx')
  assert.match(page, /body: JSON\.stringify\(\{ username: bookamatUsername, apiKey: bookamatApiKey, country: bookamatCountry, from: bookamatAccountsYear \}\)/)
  assert.match(page, /const bookamatIdSetters = \[setBookamatBankId, setBookamatCashId, setBookamatCostId, setBookamatVat0,/)
  assert.match(page, /const kind = i < 2 \? 'bankAccounts' : i === 2 \? 'costAccounts' : 'vatAccounts'\s+return accountIn\(id, data\[kind\], data\.same\?\.\[kind\]\)/)
  assert.match(page, /bookamatIdSetters\.forEach\(\(set, i\) => set\(id => inYear\(id, i\)\)\)/)
  // One that isn't there is named at its picker, each of the nine
  assert.match(page, /lost: bookamatIds\.flatMap\(\(id, i\) => \(id !== '' && inYear\(id, i\) === '' \? \[i\] : \[\]\)\)/)
  assert.deepEqual(page.match(/\{lostAccount\([^}]+\)\}/g), ['{lostAccount(0)}', '{lostAccount(1)}', '{lostAccount(2)}', '{lostAccount(bookamatIdSetters.indexOf(setter))}'])
  // … and only while it is empty; the nine in their setters' order
  assert.match(page, /const lostAccount = \(i: number\) => bookamatAccounts\?\.lost\.includes\(i\) && bookamatIds\[i\] === '' && \(\s+<p [^>]+>\{t\('settings\.integrations\.bookamat\.notInYear', \{ year: bookamatAccountsYear \?\? '' \}\)\}<\/p>/)
  const names = (list: string) => page.match(new RegExp(`const ${list} = \\[([^\\]]+)\\]`))![1].split(', ')
  assert.deepEqual(names('bookamatIds').map(n => `set${n[0].toUpperCase()}${n.slice(1)}`), names('bookamatIdSetters'))
})

describe('„Verbindung testen“', () => {
  const env = process.env.VERCEL_ENV
  beforeEach(() => { process.env.VERCEL_ENV = 'production' })
  afterEach(() => { if (env === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = env })
  const JANUARY = new Date('2027-01-04T09:00:00Z')
  // The accounts of 2026, chosen then
  const CHOSEN = {
    id: 's', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at', bookamat_accounts_year: 2026,
    bookamat_bank_account_id: 10, bookamat_cash_account_id: 11, bookamat_cost_account_id: 10, bookamat_vat_account_20: 20, bookamat_vat_account_rc: 21,
  }
  // The year it names or what it says, the last error it leaves (none written: undefined), and the lists it read of each year
  const ask = async (change: Record<string, unknown> = {}) => {
    let kept: unknown
    const update = (row: { bookamat_last_error: unknown }) => ({ eq: async () => { kept = row.bookamat_last_error; return { error: null } } })
    seat.w = { db: { client: { from: () => ({ select: () => ({ single: async () => ({ data: { ...CHOSEN, ...change }, error: null }) }), update }) } } } as never
    const books = globalThis.fetch, years: string[] = []
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => { years.push(/\/at\/(\d{4})\//.exec(String(input))![1]); return books(input, init) }) as typeof fetch
    const res = await testConnection(), body = await res.json() as { year?: number }
    globalThis.fetch = books
    return [res.ok ? body.year : bookamatErrorMessage(makeT('de'), body), kept, [...new Set(years)].map(y => `${y}: ${years.filter(x => x === y).length}`).join(', ')]
  }
  const answer = (year: string, make: () => Response) => {
    const books = globalThis.fetch
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => (String(input).includes(`/${year}/`) ? make() : books(input, init))) as typeof fetch
  }

  test('in January: the accounts chosen in 2026 are there, and each has one of its name in 2027; success clears the last error', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: JANUARY })
    assert.deepEqual(await ask(), [2027, null, '2026: 3, 2027: 3'])
    const gone = 'Bookamat 2027 hat kein Konto „Alter Name“ — die Konten dieses Jahres in Bookamat prüfen.'
    assert.deepEqual(await ask({ bookamat_vat_account_0: 22 }), [gone, gone, '2026: 3, 2027: 3'])
    const never = 'Bookamat 2026 hat kein Konto „vat0“ — die Konten dieses Jahres in Bookamat prüfen.'
    assert.deepEqual(await ask({ bookamat_vat_account_0: 99 }), [never, never, '2026: 3'])
    // A preview only reads
    process.env.VERCEL_ENV = 'preview'
    assert.deepEqual(await ask(), [2027, undefined, '2026: 3, 2027: 3'])
  })
  test('in the year they were chosen in, and with accounts of 2027 chosen, one year is read', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: JANUARY })
    assert.deepEqual(await ask({ bookamat_accounts_year: 2027, bookamat_bank_account_id: 110, bookamat_cash_account_id: 111, bookamat_cost_account_id: 115, bookamat_vat_account_20: 120, bookamat_vat_account_rc: 121 }), [2027, null, '2027: 3'])
    t.mock.timers.setTime(new Date('2026-12-30T09:00:00Z').getTime())
    assert.deepEqual(await ask(), [2026, null, '2026: 3'])
  })
  test('without a bank or an income account no invoice is booked: it says so, not „alle Konten“; the Kassa may be left out', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: JANUARY })
    const half = 'Bookamat ist nicht vollständig eingerichtet — Bank- und Erlöskonto unter Einstellungen → Integrationen wählen.'
    for (const none of [{ bookamat_bank_account_id: null }, { bookamat_cost_account_id: null }]) assert.deepEqual(await ask(none), [half, half, '2026: 3'])
    assert.deepEqual((await ask({ bookamat_cash_account_id: null }))[0], 2027)
    // A wrong key is said first
    answer('2026', () => new Response('{"detail":"synthetic"}', { status: 401 }))
    assert.match(String((await ask({ bookamat_bank_account_id: null }))[0]), /Schlüssel|Key/)
  })
  test('2027 not there, no list, or both years too slow for one request: what it is', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: JANUARY })
    const books = globalThis.fetch
    answer('2027', () => new Response('{"detail":"Nicht gefunden."}', { status: 404 }))
    assert.equal((await ask())[0], 'In Bookamat gibt es das Wirtschaftsjahr 2027 noch nicht — zuerst dort anlegen.')
    globalThis.fetch = books
    answer('2027', () => new Response('<html></html>'))
    assert.match(String((await ask())[0]), /Bookamat 2027 hat keine Liste von Konten geliefert/)
    // 5 s for each of the six lists, 25 s for all
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => { t.mock.timers.setTime(Date.now() + 5000); return books(input, init) }) as typeof fetch
    assert.equal((await ask())[0], bookamatErrorMessage(makeT('de'), { code: 'timeout' }))
  })
})
