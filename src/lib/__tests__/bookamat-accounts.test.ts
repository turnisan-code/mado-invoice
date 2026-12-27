// The accounts chosen in Settings and the year (Bookamat gives every account a new id each year): loaded
// again in January, each is the one of the same name, and what is saved is what the pickers show. A
// stand-in Bookamat with made-up accounts only.
import { afterEach, beforeEach, test } from 'node:test'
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

test('the settings page sends the year of its accounts and takes the answer’s', () => {
  const src = (...path: string[]) => readFileSync(join(import.meta.dirname, '..', '..', ...path), 'utf8')
  const page = src('components', 'forms', 'SettingsForm.tsx')
  assert.match(page, /body: JSON\.stringify\(\{ username: bookamatUsername, apiKey: bookamatApiKey, country: bookamatCountry, from: bookamatAccountsYear \}\)/)
  assert.match(page, /const bookamatIdSetters = \[setBookamatBankId, setBookamatCashId, setBookamatCostId, setBookamatVat0,/)
  assert.match(page, /const kind = i < 2 \? 'bankAccounts' : i === 2 \? 'costAccounts' : 'vatAccounts'\s+set\(id => accountIn\(id, data\[kind\], data\.same\?\.\[kind\]\)\)/)
})

test('„Verbindung testen“ in January: the accounts chosen in 2026 are there, and each has one of its name in 2027', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-04T09:00:00Z') })
  const settings: Record<string, unknown> = {
    id: 's', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at', bookamat_accounts_year: 2026,
    bookamat_bank_account_id: 10, bookamat_cash_account_id: 11, bookamat_cost_account_id: 10, bookamat_vat_account_20: 20, bookamat_vat_account_rc: 21,
  }
  const from = () => ({ select: () => ({ single: async () => ({ data: settings, error: null }) }), update: () => ({ eq: async () => ({ error: null }) }) })
  seat.w = { db: { client: { from } } } as never
  const asked = async () => { const res = await testConnection(), body = await res.json() as { year?: number }; return res.ok ? body.year : bookamatErrorMessage(makeT('de'), body) }
  assert.equal(await asked(), 2027)
  settings.bookamat_vat_account_0 = 22
  assert.equal(await asked(), 'Bookamat 2027 hat kein Konto „Alter Name“ — die Konten dieses Jahres in Bookamat prüfen.')
  settings.bookamat_vat_account_0 = null
  const books = globalThis.fetch
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => (/\/2027\//.test(String(input)) ? new Response('{"detail":"Nicht gefunden."}', { status: 404 }) : books(input, init))) as typeof fetch
  assert.equal(await asked(), 'In Bookamat gibt es das Wirtschaftsjahr 2027 noch nicht — zuerst dort anlegen.')
  // In the year they were chosen in, and with accounts of 2027 chosen, one year is read
  t.mock.timers.setTime(new Date('2026-12-30T09:00:00Z').getTime())
  assert.equal(await asked(), 2026)
})
