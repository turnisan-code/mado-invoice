import './owner'
// Booking statement lines (PR 9a) against a stand-in Supabase and a stand-in Bookamat: what is
// posted, what holds a line (a booking Bookamat has, a check that cannot run, a problem, an open
// rule choice, the switch-over, an account that is no business account), the self-heal of a
// refused booking, the journal, the lost answer, and what the page showed being what is booked.
// Made-up accounts, names, IBANs, amounts and credentials only.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import {
  attachLineReceipt, bookLines, CHECK_FAILED, discardLinePending, EntryError, forgetLineBooking, INVOICE_PAYMENT_TEXT, LINE_TEXT, MIN_ATTACH_MS, MIN_POST_MS,
  type LineResult, type LineSettings, type LoadReceipt,
} from '../book'
import { bucketReceipt } from '../receipt-load'
import { analyseStored } from '../statement'
import { lineOnPage } from '../line-state'
import { bookAnywayDue } from '../line-place'
import { OUT_OF_TIME_CODES } from '../statement-page'
import { mcpPaymentRef } from '@/lib/services/payments'
import { BookamatError } from '@/lib/bookamat'
import type { SupabaseClient } from '@supabase/supabase-js'
import { MAX_BOOK } from '../limits'
import { payloadFingerprint } from '../fingerprint'
import { photoFields } from '../photo-reader'
import { SVS_CREDIT_NOTE } from '../refunds'
import { aiInputsHash, lineAiInputs, BELEG_REQUIRED_TEXT } from '../ai-answer'
import type { BankLine, BankLineAiAnswer, BankLinePending, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const SETTINGS = {
  id: 's1', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at',
  bookamat_bank_account_id: 41, bookamat_cash_account_id: null, bookamat_cost_account_id: 12, bookamat_vat_account_0: null,
  bookamat_vat_account_rc: null, bookamat_vat_account_non_eu: null, bookamat_vat_account_10: null, bookamat_vat_account_13: null,
  bookamat_vat_account_20: null, bookamat_accounts_year: 2026, bookamat_auto_sync: false,
  owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: ['AT990000000000000777'], expenses_from: '2026-01-01',
} as unknown as LineSettings

const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Miete und Pacht', tax_account: 'Vorsteuer Inland',
  bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true,
  created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-17T00:00:00Z', ...o,
})
const RULES = [
  rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['TESTVERMIETER MAX'] }),
  rule({ id: 'r-tel-a', name: 'Telefon Büro', match_strings: ['MUSTER TELEKOM'], cost_account: 'Internet' }),
  rule({ id: 'r-tel-b', name: 'Telefon Studio', match_strings: ['MUSTER TELEKOM'], cost_account: 'Internet' }),
  rule({ id: 'r-soft', name: 'Software Abo', match_strings: ['MUSTER SOFTWARE'], cost_account: 'Lizenzgebühren', skip_receipt: false }),
  // A rule that stores the owner's own UID (D20 says so on its row)
  rule({ id: 'r-buero', name: 'Büro Wien', match_strings: ['MUSTER BUERO'], vatin: 'ATU12345675' }),
]

const bankLine = (id: string, text: string, amount: number, o: Partial<BankLine> = {}, iban = OWN, currency = 'EUR'): BankLine => ({
  id, line_key: `key-${id}`, cells: [iban, text, '15.06.2026', '15.06.2026', amount.toFixed(2).replace('.', ','), currency],
  statement_iban: iban, booked_on: '2026-06-15', value_on: '2026-06-15', amount, currency, counterparty: '', bank_text: text, fee: null,
  status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null, bookamat_claim: null, bookamat_pending: null,
  created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-17T00:00:00Z', ...o,
})
const RENT_TEXT = 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juni'
const RENT = bankLine('l-rent', RENT_TEXT, -700)
const booking = (id: number, title: string, amount: string, group = '2', date = '2026-06-15') => ({ id, title, date, amounts: [{ group, amount, tax_percent: '20.00' }] })
const OLD = '2026-06-20T10:00:00Z' // long enough ago: an answer lost then is taken as never arrived
const pendingOf = (o: Partial<BankLinePending> = {}): BankLinePending =>
  ({ year: 2026, kind: 'expense', booking_id: null, amount: -700, date: '2026-06-15', title: 'Studio Miete 06/2026', at: OLD, ...o })

type World = {
  lines: BankLine[]
  // Bookamat's bookings in the window, 'fail' (a 500), or 'garbage' (an answer that is no list)
  window?: unknown[] | 'fail' | 'garbage'
  // The lines of this status cannot be read
  unread?: BankLine['status']
  // What Bookamat answers a search by title and date with
  titled?: unknown[]
  // What each post answers, in order: 'ok', 'timeout', '502', or a 400's body
  posts?: ('ok' | 'timeout' | '502' | { conflict: object } | object)[]
  invoicePaid?: string[]
  // The check's own look at which open credits are recorded on an invoice fails
  recordedUnread?: true
  claimTaken?: boolean
  // The line as it is when read again by its id (its receipt changed meanwhile)
  now?: Partial<BankLine>
  pending?: BankLinePending | null
  // The ledger: bookings Mado recorded, on documents or lines
  recorded?: { year: number; booking_id: string; bank_line_id: string | null; document_id?: string | null; payment_id?: string | null; pdf_attached_at?: string | null }[]
  // Invoice payments by id, with the statement line the import recorded them from
  payments?: { id: string; import_ref: string | null }[]
  live?: 'deleted' | 'missing' | 'live'
  documents?: { type: 'invoice' | 'credit_note'; number: string }[]
  reopened?: boolean
}

const savedEnv = process.env.VERCEL_ENV
const realFetch = globalThis.fetch
let log: string[] = []
let posted: { title: string; date: string; country: string; amounts: { costaccount: number; purchasetaxaccount?: number; bankaccount: number; amount: string; deductibility_amount_percent?: string }[] }[] = []
beforeEach(() => { process.env.VERCEL_ENV = 'production'; log = []; posted = [] })
afterEach(() => {
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
  globalThis.fetch = realFetch
})

const ACCOUNTS: Record<string, unknown[]> = {
  'preferences/costaccounts/?group=2': [
    { id: 11, name: 'Lizenzgebühren', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 22, name: 'IG Erwerb von Leistungen' }] },
    { id: 12, name: 'Miete und Pacht', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 14, name: 'Internet', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 13, name: 'Privatentnahmen (allgemein)', group: '2', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 15, name: 'Sozialversicherung', group: '2', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }] },
    { id: 16, name: 'Umsatzsteuer laufendes Jahr', group: '2', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }] },
  ],
  'preferences/costaccounts/?group=1': [
    { id: 31, name: 'Privateinlagen (allgemein)', group: '1', deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 32, name: 'Erlöse 20 %', group: '1', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }] },
  ],
  'preferences/purchasetaxaccounts/': [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00'] }, { id: 22, name: 'IG Erwerb von Leistungen', group: '2' },
    { id: 23, name: 'Keine Vorsteuer', group: '2' }, { id: 24, name: 'Keine Umsatzsteuer', group: '1' }, { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] },
  ],
  'preferences/bankaccounts/': [{ id: 40, name: 'Geschäftskonto - Musterbank', iban: 'AT120000000000000888' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}

function setup(world: World) {
  const db = fakeSupabase((op: Op) => {
    log.push(`db ${op.table} ${op.action}${op.action === 'update' ? ` ${Object.keys(op.values as object).join(',')}` : ''}`)
    if (op.table === 'bank_lines' && op.action === 'select') {
      const status = op.filters.find(f => f[0] === 'eq' && f[1] === 'status')?.[2]
      if (status && status === world.unread) return { error: { message: 'timeout' } }
      const day = (f: string) => op.filters.find(x => x[0] === f && x[1] === 'booked_on')?.[2] as string | undefined
      if (status) return { data: world.lines.filter(l => l.status === status && l.booked_on >= (day('gte') ?? '') && l.booked_on <= (day('lte') ?? '9')) }
      // One line by its id, as it is now
      if (op.single === 'maybe' && hasFilter(op, 'eq', 'id')) {
        const line = world.lines.find(l => l.id === op.filters.find(f => f[0] === 'eq' && f[1] === 'id')![2])
        return { data: line ? { ...line, ...world.now } : null }
      }
      const asked = op.filters.find(f => f[0] === 'in' && f[1] === 'id')?.[2] as string[] | undefined
      return { data: asked ? world.lines.filter(l => asked.includes(l.id)) : world.lines }
    }
    if (op.table === 'booking_rules') return { data: RULES }
    if (op.table === 'documents') return { data: world.documents ?? [] }
    if (op.table === 'payments' && hasFilter(op, 'in', 'id')) {
      const ids = op.filters.find(f => f[0] === 'in' && f[1] === 'id')![2] as string[]
      return { data: (world.payments ?? []).filter(p => ids.includes(p.id)) }
    }
    if (op.table === 'payments') {
      // The request asks about its own lines, the check about every open credit near them
      const refs = op.filters.find(f => f[0] === 'in' && f[1] === 'import_ref')![2] as string[]
      if (world.recordedUnread && refs.length > 1) return { error: { message: 'timeout' } }
      return { data: (world.invoicePaid ?? []).filter(k => refs.includes(k)).map(import_ref => ({ import_ref })) }
    }
    if (op.table === 'bank_lines' && op.action === 'update' && op.returning) {
      const values = op.values as Record<string, unknown>
      if (values.bookamat_claim) {
        const own = world.lines.find(l => l.id === op.filters.find(f => f[0] === 'eq' && f[1] === 'id')![2])?.bookamat_pending
        return { data: world.claimTaken ? [] : [{ bookamat_pending: world.pending ?? own ?? null }] }
      }
      if (values.status === 'open') return { data: world.reopened === false ? [] : [{ id: 'x' }] }
      return { data: [{ id: 'x' }] }
    }
    if (op.table === 'bookamat_bookings' && op.action === 'select') {
      const recorded = world.recorded ?? []
      if (hasFilter(op, 'eq', 'bank_line_id')) {
        const id = op.filters.find(f => f[0] === 'eq' && f[1] === 'bank_line_id')![2]
        return { data: recorded.filter(r => r.bank_line_id === id).map(r => ({ year: r.year, booking_id: r.booking_id, booked_on: '2026-06-15', amount: -700, pdf_attached_at: r.pdf_attached_at ?? null })) }
      }
      if (hasFilter(op, 'in', 'year')) {
        // Page by page, as Supabase answers a range
        const range = op.filters.find(f => f[0] === 'range') as [string, number, number] | undefined
        return { data: range ? recorded.slice(range[1], range[2] + 1) : recorded }
      }
      if (op.columns === 'booking_id') return { data: recorded.map(r => ({ booking_id: r.booking_id })) }
      return { data: recorded }
    }
    // One number, one line or document (the ledger's unique index)
    if (op.table === 'bookamat_bookings' && op.action === 'insert') {
      const taken = (world.recorded ?? []).some(r => r.booking_id === (op.values as { booking_id: string }).booking_id)
      return { error: taken ? { code: '23505', message: 'duplicate key' } : null }
    }
    return { error: null }
  })
  const posts = [...(world.posts ?? ['ok'])]
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const path = url.replace('https://www.bookamat.com/api/v1/at/2026/', '')
    log.push(`http ${method} ${path.split('?')[0]}`)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    // The window may reach into the next year: nothing booked there
    if (method === 'GET' && url.includes('/at/2027/bookings/?date_from=')) return json({ results: [], next: null })
    for (const [prefix, list] of Object.entries(ACCOUNTS)) if (path.startsWith(prefix)) return json({ results: list, next: null })
    if (method === 'GET' && path.startsWith('bookings/?date_from=')) {
      if (world.window === 'fail') return new Response('{"detail":"Server error"}', { status: 500 })
      if (world.window === 'garbage') return new Response('<html>Wartung</html>', { status: 200 })
      const q = new URL(url).searchParams, day = (b: unknown) => String((b as { date?: string }).date)
      return json({ results: (world.window ?? []).filter(b => day(b) >= q.get('date_from')! && day(b) <= q.get('date_until')!), next: null })
    }
    if (method === 'GET' && path.startsWith('bookings/?title=')) return json({ count: (world.titled ?? []).length, next: null, results: world.titled ?? [] })
    if (method === 'GET' && /^bookings\/\d+\/\?/.test(path)) {
      if (world.live === 'missing') return new Response('{"detail":"Nicht gefunden."}', { status: 404 })
      return json({ id: 7001, status: world.live === 'deleted' ? '3' : '1' })
    }
    if (method === 'POST' && path === 'bookings/') {
      const next = posts.shift() ?? 'ok'
      if (next === 'timeout') throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })
      if (next === '502') return new Response('{"detail":"Bad gateway"}', { status: 502 })
      if (typeof next === 'object' && 'conflict' in next) return json(next.conflict, 409)
      if (next !== 'ok') return json(next, 400)
      posted.push(JSON.parse(String(init?.body)))
      return json({ id: 9000 + posted.length }, 201)
    }
    if (method === 'POST' && path === 'bookings/attachments/') return json({ id: 1 }, 201)
    throw new Error(`unexpected request ${method} ${url}`)
  }) as typeof fetch
  return db
}

const book = (db: ReturnType<typeof setup>, ids: string[], settings: LineSettings = SETTINGS, opts: Parameters<typeof bookLines>[3] = {}) =>
  bookLines(db.client, settings, ids.map(id => ({ id })), opts)
const journalWrites = (db: ReturnType<typeof setup>) =>
  db.ops.filter(o => o.table === 'bank_lines' && o.action === 'update' && 'bookamat_pending' in (o.values as object)).map(o => (o.values as { bookamat_pending: unknown }).bookamat_pending)
const isError = (r: LineResult, code: string) => r.status === 'error' && r.code === code

test('a Buchungsregel\'s line is booked on the rule\'s accounts, by their titles, on the statement\'s own bank account', async () => {
  const db = setup({ lines: [RENT] })
  const [r] = await book(db, ['l-rent'])
  assert.equal(r.status, 'booked')
  assert.deepEqual(posted.map(p => p.amounts.map(a => [a.costaccount, a.purchasetaxaccount, a.bankaccount, a.amount])), [[[12, 21, 41, '700.00']]])
  assert.match(posted[0].title, /^Studio Miete /)
  // The journal is written before the post, the booking recorded on the line, the line marked
  const order = log.filter(l => /bank_lines update|POST bookings\/$|bookamat_bookings insert/.test(l))
  assert.deepEqual(order, [
    'db bank_lines update bookamat_claim', 'db bank_lines update bookamat_pending', 'http POST bookings/',
    'db bank_lines update bookamat_pending', 'db bookamat_bookings insert', 'db bank_lines update status,bookamat_pending,bookamat_claim',
    'db bank_lines update bookamat_claim',
  ])
  const insert = db.ops.find(o => o.table === 'bookamat_bookings' && o.action === 'insert')!
  assert.deepEqual(insert.values, { bank_line_id: 'l-rent', year: 2026, booking_id: '9001', amount: -700, kind: 'expense', booked_on: '2026-06-15' })
})

test('only as the page showed it: the fingerprint of the booking must be the server\'s own', async () => {
  const db = setup({ lines: [RENT] })
  const [dry] = await book(db, ['l-rent'], SETTINGS, { dryRun: true })
  assert.equal(dry.status, 'dry_run')
  const fingerprint = dry.status === 'dry_run' ? payloadFingerprint(dry.payload) : ''
  const stale = setup({ lines: [RENT] })
  const [changed] = await bookLines(stale.client, SETTINGS, [{ id: 'l-rent', fingerprint: '00000000' }])
  assert.ok(isError(changed, 'changed'))
  assert.equal(posted.length, 0)
  const fresh = setup({ lines: [RENT] })
  assert.equal((await bookLines(fresh.client, SETTINGS, [{ id: 'l-rent', fingerprint }]))[0].status, 'booked')
})

test('Job 2: a page opened before the photo was read, whose payload is still the same: „changed“, not the whole debit at one rate; its split books', async () => {
  // Two rates and no date readable: nothing of the photo is in the booking
  const vat = (label: string, vat_percent: number, amount_gross: number) => ({ label, vat_percent, amount_gross, amount_net: null, amount_vat: null })
  const r = photoFields({
    merchant: 'Muster Software', date: '', invoice_number: '', amount: 40, tip: null, paid_total: null, cash_given: null, change: null, currency: 'EUR', payment_words: '',
    vatin: '', country: 'AT', is_restaurant: false, car_cost: 'none', card_slip_only: false, document_type: 'receipt', vat_lines: [vat('Handbuch', 10, 27.5), vat('Lizenz', 20, 12.5)],
  })
  const path = 'l-soft/hand-0000aaaa-IMG_0001.jpg'
  const before = bankLine('l-soft', 'Bezahlung Karte MC/900002046|MUSTER SOFTWARE\\\\WIEN', -40, { receipt_path: path, receipt_name: 'IMG_0001.jpg' })
  const hand = { path, sha256: 'a'.repeat(64), at: OLD, via: 'upload' as const, pages: null, text: null, read: r.read, unread: null, photo: r.photo }
  const read: BankLine = { ...before, receipt_search: { at: OLD, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand } }
  const dry = async (line: BankLine, fingerprint?: string) => (await bookLines(setup({ lines: [line] }).client, SETTINGS, [{ id: 'l-soft', fingerprint }], { dryRun: true }))[0]
  const printOf = (a: LineResult) => (a.status === 'dry_run' ? payloadFingerprint(a.payload) : JSON.stringify(a))
  const stale = printOf(await dry(before))
  // without a page's fingerprint (a batch Claude prepares) it is the caller that asks: the same booking
  assert.equal(printOf(await dry(read)), stale)
  assert.ok(isError(await dry(read, stale), 'changed'))
  const lines = [{ label: 'Handbuch', amount_gross: 27.5, vat_percent: 10, purchasetax_account_id: 21 }, { label: 'Lizenz', amount_gross: 12.5, vat_percent: 20, purchasetax_account_id: 21 }]
  const split = { ...read, review: { lines, split_from: 'a'.repeat(64) } }
  assert.equal((await dry(split, printOf(await dry(split)))).status, 'dry_run')
})

test('a booking Bookamat has of the payment holds the line; a check that cannot run books nothing', async () => {
  const booked = booking(7001, 'Studio Miete 06/2026', '700.00')
  let db = setup({ lines: [RENT], window: [booked] })
  const [held] = await book(db, ['l-rent'])
  assert.equal(held.status, 'duplicate')
  assert.equal(posted.length, 0)
  // Said not to be this payment („trotzdem buchen“): booked
  db = setup({ lines: [{ ...RENT, review: { ack_duplicate_ids: [7001] } }], window: [booked] })
  assert.equal((await book(db, ['l-rent']))[0].status, 'booked')
  for (const window of ['fail', 'garbage'] as const) {
    posted = []
    db = setup({ lines: [RENT], window })
    const [failed] = await book(db, ['l-rent'])
    assert.ok(failed.status === 'error' && failed.error.startsWith(CHECK_FAILED), window)
    assert.equal(posted.length, 0)
  }
  // Without the lines beside it, the skipped ones too, nobody knows whose a booking is
  for (const unread of ['open', 'skipped'] as const) assert.ok(isError((await book(setup({ lines: [RENT], window: [], unread }), ['l-rent']))[0], 'duplicate_check_failed'), unread)
  assert.equal(posted.length, 0)
  // A booking without its lines cannot be compared: the check fails rather than book
  db = setup({ lines: [RENT], window: [{ id: 7002, title: 'x', date: '2026-06-15' }] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'duplicate_check_failed'))
})

test('the page\'s check and the booking\'s agree: each booking to one line; a booking Mado recorded on another line is none of this one\'s', async () => {
  const twin = (id: string) => bankLine(id, RENT_TEXT, -700)
  const booked = booking(7001, 'Studio Miete 06/2026', '700.00')
  // Two open twins, one booking: it goes to the first (by date, then id); the second is booked
  let db = setup({ lines: [twin('l-a'), twin('l-b')], window: [booked] })
  const [b] = await book(db, ['l-b'])
  assert.equal(b.status, 'booked')
  db = setup({ lines: [twin('l-a'), twin('l-b')], window: [booked] })
  assert.equal((await book(db, ['l-a']))[0].status, 'duplicate')
  // The twin Mado booked itself: its booking is not the other's
  db = setup({ lines: [{ ...twin('l-a'), status: 'booked' }, twin('l-b')], window: [booked], recorded: [{ year: 2026, booking_id: '7001', bank_line_id: 'l-a' }] })
  assert.equal((await book(db, ['l-b']))[0].status, 'booked')
})

test('a booking on another Zahlungsmittelkonto holds the line as a question, a document\'s too; on the statement\'s own it is certain, also under another year\'s id', async () => {
  const on = (b: ReturnType<typeof booking>, id: number, name: string) => ({ ...b, amounts: b.amounts.map(a => ({ ...a, bankaccount: { id, name } })) })
  const rent = booking(7001, 'Studio Miete 06/2026', '700.00')
  // The account goes with the answer, only where it is another: the page names it
  const held = async (world: World) => { const [r] = await book(setup(world), [world.lines[0].id]); return r.status === 'duplicate' ? [r.existing.id, r.existing.certain, ...(r.existing.elsewhere ? [r.existing.bank] : [])] : r.status === 'error' ? r.code : r.status }
  assert.deepEqual(await held({ lines: [RENT], window: [on(rent, 43, 'Barzahlung')] }), [7001, false, 'Barzahlung'])
  assert.deepEqual(await held({ lines: [RENT], window: [on(rent, 941, 'Geschäftskonto - Easybank')] }), [7001, true])
  assert.equal(posted.length, 0)
  assert.equal(await held({ lines: [{ ...RENT, review: { ack_duplicate_ids: [7001] } }], window: [on(rent, 43, 'Barzahlung')] }), 'booked')
  // An invoice paid in cash, and a credit of its amount: perhaps the cash paid in, perhaps another payment
  const credit = bankLine('l-in', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar', 840, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
  const invoice = booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1')
  const recorded = [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1' }]
  posted = []
  assert.deepEqual(await held({ lines: [credit], window: [on(invoice, 43, 'Barzahlung')], recorded }), [8001, false, 'Barzahlung'])
  assert.equal(await held({ lines: [credit], window: [on(invoice, 41, 'Geschäftskonto - Easybank')], recorded }), 'mado_booking')
  assert.equal(posted.length, 0)
})

test('a line of the next year is on its account though a booking of December reads only December\'s lists: it says what the page says', async () => {
  const on = (id: number, name: string) => { const b = booking(id, 'Musterladen', '18.00', '2', '2026-12-30'); return { ...b, amounts: b.amounts.map(a => ({ ...a, bankaccount: { id: 41, name } })) } }
  const shop = (id: string, day: string, valuta: string) => { const l = bankLine(id, 'Abbuchung Lastschrift|Musterladen Wien', -18); return { ...l, booked_on: day.split('.').reverse().join('-'), cells: [l.cells[0], l.cells[1], day, valuta, ...l.cells.slice(4)] } }
  // January's was paid on 30 December: the booking on its account is its own, December's is asked about the cash one
  const db = setup({ lines: [shop('l-dec', '31.12.2026', '31.12.2026'), shop('l-jan', '02.01.2027', '30.12.2026')], window: [on(7001, 'Barzahlung'), on(7002, 'Geschäftskonto - Easybank')] })
  const [r] = await book(db, ['l-dec'])
  assert.deepEqual(r.status === 'duplicate' && [r.existing.id, r.existing.certain], [7001, false])
})

test('two equal debits, one booking, „Trotzdem buchen“ on the first: one is booked, the other held as its duplicate', async () => {
  const twin = (id: string, ack?: number[]) => bankLine(id, RENT_TEXT, -700, ack ? { review: { ack_duplicate_ids: ack } } : {})
  const db = setup({ lines: [twin('l-a', [7001]), twin('l-b')], window: [booking(7001, 'Studio Miete 06/2026', '700.00')] })
  assert.deepEqual((await book(db, ['l-a', 'l-b'])).map(r => r.status), ['booked', 'duplicate'])
  assert.equal(posted.length, 1)
})

test('„Trotzdem buchen“ is offered where the booking then takes it, and nowhere else: not for a Mado document\'s money, a refund or a line Mado does not book', async () => {
  const credit = (id: string, text: string, amount: number) =>
    bankLine(id, `Gutschrift Überweisung|BKAUATWWXXX AT0000000000000000${text}`, amount, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
  const refunded = bankLine('l-back', 'Abbuchung Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Rückzahlung', -120,
    { review: { override: { cost_account_id: '12', purchasetax_account_id: '21', tax_percent: '20' }, no_receipt: true } })
  const its = booking(7001, 'Studio Miete 06/2026', '700.00')
  const document = (id: string) => [{ year: 2026, booking_id: id, bank_line_id: null, document_id: 'd1' }]
  const rows: [what: string, line: BankLine, window: ReturnType<typeof booking>, offered: boolean, then: string, world?: Partial<World>, settings?: Partial<LineSettings>][] = [
    ['booked already', RENT, its, true, 'booked'],
    ['perhaps booked', RENT, booking(7001, 'Lager', '700.00', '2', '2026-06-13'), true, 'booked'],
    ['a Mado invoice\'s payment', credit('l-in', '03 Agentur Beispiel GmbH|Honorar', 840), booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1'), false, 'mado_booking', { recorded: document('8001') }],
    ['a Mado credit note\'s refund', refunded, booking(8002, 'GS-209906002 – Agentur Beispiel GmbH', '120.00'), false, 'mado_booking', { recorded: document('8002') }],
    ['a refund of the Sozialversicherung', credit('l-ref', '10 Sozialversicherungsansta|Beitragsgutschrift 2/2026', 412), booking(8003, 'Gutschrift', '412.00', '1'), false, 'skipped'],
    ['before the switch-over', RENT, its, false, 'before_switch', {}, { expenses_from: '2026-07-01' }],
    ['another account', bankLine('l-priv', RENT_TEXT, -700, {}, 'DE89370400440532013000'), its, false, 'not_business_account'],
    ['another currency', bankLine('l-usd', RENT_TEXT, -700, {}, OWN, 'USD'), its, false, 'currency'],
  ]
  for (const [what, line, window, offered, then, world, own] of rows) {
    const settings = { ...SETTINGS, ...own }
    const page = await analyseStored(setup({ lines: [line], window: [window], ...world }).client, settings, [line])
    const p = lineOnPage(page.lines[0], line.review, year => page.accounts[year] ?? null, String)
    assert.deepEqual([p.dup?.id, bookAnywayDue(p)], [window.id, offered], what)
    const said = { ...line, review: { ...line.review, ack_duplicate_ids: [window.id] } }
    const [r] = await book(setup({ lines: [said], window: [window], ...world }), [line.id], settings)
    assert.equal(r.status === 'error' ? r.code : r.status, then, what)
  }
})

test('a line skipped as booked already leaves its booking a question for its twin, never „bereits gebucht“', async () => {
  const twin = (id: string, o: Partial<BankLine> = {}) => bankLine(id, RENT_TEXT, -700, o)
  const window = [booking(7001, 'Studio Miete 06/2026', '700.00')]
  const held = async (lines: BankLine[]) => { const [r] = await book(setup({ lines, window }), ['l-b']); return r.status === 'duplicate' ? [r.existing.id, r.existing.certain, ...(r.existing.skipped ? ['skipped'] : [])] : r.status }
  assert.deepEqual(await held([twin('l-a'), twin('l-b')]), 'booked')
  assert.deepEqual(await held([twin('l-a', { status: 'skipped' }), twin('l-b')]), [7001, false, 'skipped'])
  assert.deepEqual(await held([twin('l-c', { status: 'skipped' }), twin('l-b')]), [7001, false, 'skipped'])
  // Skipped, but not for that booking: certain as without it
  assert.deepEqual(await held([twin('l-a', { status: 'skipped', review: { ack_duplicate_ids: [7001] } }), twin('l-b')]), [7001, true])
  assert.deepEqual(await held([bankLine('l-a', RENT_TEXT, -650, { status: 'skipped' }), twin('l-b')]), [7001, true])
  // Debited a day later for a booking of this one's day: perhaps the skipped line's all the same
  const on = (day: string): Partial<BankLine> => ({ status: 'skipped', booked_on: `2026-06-${day}`, value_on: `2026-06-${day}`, cells: [OWN, RENT_TEXT, `${day}.06.2026`, `${day}.06.2026`, '-700,00', 'EUR'] })
  assert.deepEqual(await held([twin('l-a', on('16')), twin('l-b')]), [7001, false, 'skipped'])
  // Skipped for it after „Trotzdem buchen“ of an earlier one, which another line was skipped for
  window.push(booking(7000, 'Studio Miete 06/2026', '700.00', '2', '2026-06-12'))
  assert.deepEqual(await held([twin('l-0', on('12')), twin('l-a', { status: 'skipped', review: { ack_duplicate_ids: [7000] } }), twin('l-b')]), [7001, false, 'skipped'])
  window.pop()
  // One with its own booking on a later day than any open line's stands for that one
  window.push(booking(7003, 'Studio Miete 06/2026', '700.00', '2', '2026-06-18'))
  assert.deepEqual(await held([twin('l-a', on('18')), twin('l-b')]), [7001, true])
  window.pop()
  // The one left beside it is only possible: asked all the same, for the nearer one, and told why
  window.push(booking(7004, 'Studio Miete 06/2026', '700.00', '2', '2026-06-13'))
  assert.deepEqual(await held([twin('l-a', { status: 'skipped' }), twin('l-b')]), [7001, false, 'skipped'])
  // Asked about one that is not a skipped line's: nothing to tell
  assert.deepEqual(await held([twin('l-a', { status: 'skipped' }), twin('l-b', { review: { ack_duplicate_ids: [7001] } })]), [7004, false])
  window.pop()
  // Both are booked: one is the skipped line's, the other this one's
  window.push(booking(7002, 'Studio Miete 06/2026', '700.00'))
  assert.deepEqual(await held([twin('l-a', { status: 'skipped' }), twin('l-b')]), [7001, true])
  // Of three, two are: the third is asked
  const three = [twin('l-0', { status: 'skipped' }), twin('l-a'), twin('l-b')]
  assert.deepEqual(await held(three), [7002, false, 'skipped'])
  assert.deepEqual((await book(setup({ lines: three, window }), ['l-a'])).map(r => r.status === 'duplicate' && [r.existing.id, r.existing.certain, r.existing.skipped]), [[7001, true, undefined]])
  // Only possible for either: the reason is said all the same
  window.splice(0, 2, booking(7005, 'Studio Miete 06/2026', '700.00', '2', '2026-06-12'))
  assert.deepEqual(await held([twin('l-a', { status: 'skipped' }), twin('l-b')]), [7005, false, 'skipped'])
})

test('a cash booking of the amount near by is not a skipped line\'s: its twin is asked about the one on their account', async () => {
  const on = (id: number, title: string, day: string, name: string) => { const b = booking(id, title, '700.00', '2', `2026-06-${day}`); return { ...b, amounts: b.amounts.map(a => ({ ...a, bankaccount: { id: 41, name } })) } }
  // The rent, booked by hand under another title than its rule's, and another payee's debit of that day
  const lines = [bankLine('l-a', RENT_TEXT, -700, { status: 'skipped' }), bankLine('l-b', 'Abbuchung Lastschrift|Musterladen Wien', -700)]
  const own = on(7001, 'Miete Juni', '15', 'Geschäftskonto - Easybank'), cash = on(7002, 'Studio Miete 06/2026', '13', 'Barzahlung')
  for (const window of [[own], [own, cash]]) {
    const [r] = await book(setup({ lines, window }), ['l-b'])
    assert.deepEqual(r.status === 'duplicate' && [r.existing.id, r.existing.certain, r.existing.skipped], [7001, false, true], `${window.length} booking(s)`)
  }
  assert.equal(posted.length, 0)
})

test('a line said not to be one booking, then skipped as another: a line of that amount is asked about it, never „bereits gebucht“', async () => {
  const shop = (id: string, day: string, o: Partial<BankLine> = {}) => { const l = bankLine(id, 'Abbuchung Lastschrift|Musterladen Wien', -18, o); return { ...l, booked_on: `2026-06-${day}`, cells: [...l.cells.slice(0, 2), `${day}.06.2026`, `${day}.06.2026`, ...l.cells.slice(4)] } }
  const window = [booking(7001, 'Musterladen', '18.00'), booking(7002, 'Anders', '18.00', '2', '2026-06-14')]
  const held = async (a: Partial<BankLine>) => {
    const got = await book(setup({ lines: [shop('l-b', '15'), shop('l-a', '16', a)], window }), a.status ? ['l-b'] : ['l-b', 'l-a'])
    return got.map(r => (r.status === 'duplicate' ? [r.existing.id, r.existing.certain, ...(r.existing.skipped ? ['skipped'] : [])] : r.status))
  }
  assert.deepEqual(await held({}), [[7001, true], [7002, false]])
  // Its own is the one the other line is put away for: asked, never booked a second time
  assert.deepEqual(await held({ review: { ack_duplicate_ids: [7002] } }), [[7001, true], [7001, false]])
  assert.deepEqual(await held({ review: { ack_duplicate_ids: [7002] }, status: 'skipped' }), [[7001, false, 'skipped']])
  // Two of them skipped stand for both bookings, whichever of the two the owner said it of: the third is asked
  window.splice(0, 2, booking(7001, 'Anders', '18.00'), booking(7002, 'Anders', '18.00'))
  for (const told of ['l-a', 'l-d']) {
    const skipped = (id: string, day: string) => shop(id, day, { status: 'skipped', ...(id === told ? { review: { ack_duplicate_ids: [7002] } } : {}) })
    const [r] = await book(setup({ lines: [shop('l-b', '15'), skipped('l-a', '16'), skipped('l-d', '17')], window }), ['l-b'])
    assert.deepEqual(r.status === 'duplicate' && [r.existing.id, r.existing.certain, r.existing.skipped], [7001, false, true], told)
  }
  assert.equal(posted.length, 0)
})

test('two equal credits, one booking of a document: „Trotzdem buchen“ on the line it holds never puts the other away for it', async () => {
  const text = 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar'
  const credit = (id: string, ack?: number[]) => bankLine(id, text, 840, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' }, ...(ack ? { ack_duplicate_ids: ack } : {}) } })
  const world = (...lines: BankLine[]): World => ({
    lines, window: [booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1')],
    recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1' }],
  })
  const [a, b] = await book(setup(world(credit('l-a', [8001]), credit('l-b'))), ['l-a', 'l-b'])
  assert.ok(isError(a, 'mado_booking'))
  // Asked without a reason: no line of this amount was skipped
  assert.deepEqual(b.status === 'duplicate' && [b.existing.id, b.existing.certain, b.existing.skipped], [8001, false, undefined])
  assert.equal(posted.length, 0)
  // On the document's own line it is certain, alone and beside its equal
  const shown = async (...lines: BankLine[]) => (await analyseStored(setup(world(...lines)).client, SETTINGS, lines)).lines.map(v => [!!v.madoDocument, v.row.duplicate_of?.certain ?? null])
  assert.deepEqual(await shown(credit('l-a')), [[true, true]])
  assert.deepEqual(await shown(credit('l-a'), credit('l-b')), [[true, true], [false, null]])
})

test('a booking Mado made of another line is not the skipped one\'s: the one booked by hand may be, so it is asked about', async () => {
  const twin = (id: string, o: Partial<BankLine> = {}) => bankLine(id, RENT_TEXT, -700, o)
  const window = [booking(7001, 'Studio Miete 06/2026', '700.00'), booking(7002, 'Studio Miete 06/2026', '700.00')]
  const recorded = [{ year: 2026, booking_id: '7001', bank_line_id: 'l-old', document_id: null }]
  const [r] = await book(setup({ lines: [twin('l-a', { status: 'skipped' }), twin('l-b')], window, recorded }), ['l-b'])
  assert.deepEqual(r.status === 'duplicate' && [r.existing.id, r.existing.certain, r.existing.skipped], [7002, false, true])
})

test('money Mado booked for a document is that document\'s, whatever the owner said', async () => {
  const credit = bankLine('l-in', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar', 840,
    { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' }, ack_duplicate_ids: [8001] } })
  const db = setup({
    lines: [credit], window: [booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1')],
    recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1' }],
  })
  const [r] = await book(db, ['l-in'])
  assert.ok(isError(r, 'mado_booking'))
  assert.equal(posted.length, 0)
})

test('of equal credits of a day, the one that names an invoice has the booking that names it, the other is still to book', async () => {
  const course = (id: string) => bankLine(id, 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000004 Kursinstitut Beispiel|Kurshonorar', 840, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
  const client = (id: string, purpose: string) => bankLine(id, `Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|${purpose}`, 840, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
  // The invoice's payment, recorded by hand and booked by Mado
  const world = (lines: BankLine[], more: unknown[] = []): World => ({
    lines, window: [booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1'), ...more], documents: [{ type: 'invoice', number: 'RN-209906001' }],
    recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1', payment_id: 'p1' }], payments: [{ id: 'p1', import_ref: null }],
  })
  const said = async (w: World, id: string) => { const [r] = await book(setup(w), [id]); return r.status === 'duplicate' ? [r.existing.id, r.existing.certain] : r.status === 'error' ? r.code : r.status }
  // Whichever line comes first
  for (const [mine, theirs] of [['l-a', 'l-b'], ['l-b', 'l-a']]) assert.equal(await said(world([course(mine), client(theirs, 'Rechnung RN-209906001')]), mine), 'booked', mine)
  assert.equal(posted.length, 2)
  posted = []
  // In Bookamat by hand as well: put away for its own booking
  assert.deepEqual(await said(world([course('l-a'), client('l-b', 'RN 209906001')], [booking(8002, 'Kurshonorar', '840.00', '1')]), 'l-a'), [8002, true])
  // A client who names no invoice: which of the two it paid nobody knows, so the first is held, as before
  assert.equal(await said(world([course('l-a'), client('l-b', 'Danke')]), 'l-a'), 'mado_booking')
  // One transfer for two invoices is one booking, under either number or a mistyped one: never booked again for that
  const two = client('l-b', 'RN 209904001, 209906002'), under = (n: string) => booking(8003, `RN_${n} - Agentur Beispiel GmbH`, '840.00', '1')
  for (const n of ['209904001', '209906002', '209907003']) assert.deepEqual(await said({ lines: [two], window: [under(n)] }, 'l-b'), [8003, true], n)
  for (const n of ['209904001', '209906002']) assert.deepEqual(await said({ lines: [course('l-a'), two], window: [under(n)] }, 'l-b'), [8003, true], n)
  // A debit's number says nothing: under another title than its rule's it is asked about, as before
  assert.deepEqual(await said({ lines: [bankLine('l-c', `${RENT_TEXT} RN 209906001`, -700)], window: [booking(7001, 'RN_209906001 - Testvermieter Max', '700.00')] }, 'l-c'), [7001, false])
  assert.equal(posted.length, 0)
})

test('the invoice\'s own credit skipped: an equal one is asked about its booking, never „Über Mado“ for good', async () => {
  const credit = (id: string, payer: string, purpose: string, o: Partial<BankLine> = {}) => bankLine(id, `Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 ${payer}|${purpose}`, 840,
    { ...o, review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' }, ...o.review } })
  const course = (id: string, o: Partial<BankLine> = {}) => credit(id, 'Kursinstitut Beispiel', 'Kurshonorar', o)
  const client = (id: string, purpose: string, o: Partial<BankLine> = {}) => credit(id, 'Agentur Beispiel GmbH', purpose, o)
  // The invoice's payment, recorded by hand and booked by Mado; `l-z` is another invoice's, recorded by the statement import
  const world = (lines: BankLine[]) => setup({
    lines: [...lines, client('l-z', 'Danke')], window: [booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1')], documents: [{ type: 'invoice', number: 'RN-209906001' }], invoicePaid: ['key-l-z'],
    recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1', payment_id: 'p1' }], payments: [{ id: 'p1', import_ref: null }, { id: 'p2', import_ref: 'key-l-z' }],
  })
  const said = async (...lines: BankLine[]) => {
    const [r] = await book(world(lines), [lines[0].id])
    return r.status === 'duplicate' ? [r.existing.id, r.existing.certain, r.existing.skipped] : r.status === 'error' ? r.code : r.status
  }
  const ofMado = async (...lines: BankLine[]) => !!(await analyseStored(world(lines).client, SETTINGS, [lines[0]])).lines[0].madoDocument
  const ack = { review: { ack_duplicate_ids: [8001] } }
  // Whichever line comes first, and whatever was said of the skipped one
  for (const purpose of ['Rechnung RN-209906001', 'Danke']) for (const [mine, theirs] of [['l-a', 'l-b'], ['l-b', 'l-a']]) {
    const name = `${purpose}: ${mine}`
    assert.deepEqual(await said(course(mine), client(theirs, purpose, { status: 'skipped' })), [8001, false, true], name)
    assert.deepEqual(await said(course(mine), client(theirs, purpose, { status: 'skipped', ...ack })), [8001, false, undefined], name)
    assert.equal(posted.length, 0, name)
    assert.equal(await said(course(mine, ack), client(theirs, purpose, { status: 'skipped' })), 'booked', name)
    posted = []
    // The invoice's own, open: „Über Mado“. Beside a skipped equal one only when it names the invoice, else it is asked about too
    assert.equal(await ofMado(client(theirs, purpose)), true, name)
    assert.equal(await ofMado(client(theirs, purpose), course(mine, { status: 'skipped' })), purpose !== 'Danke', name)
  }
})

test('the refund\'s own debit skipped, and an equal purchase paid in cash: a third debit is asked about, never „Über Mado“ for good', async () => {
  const debit = (id: string, text: string, o: Partial<BankLine> = {}) => bankLine(id, text, -120, o)
  const refund = (o: Partial<BankLine> = {}) => debit('l-a', 'Abbuchung Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Rückzahlung', o)
  const rent = (...ack: number[]) => debit('l-b', RENT_TEXT, { review: { ack_duplicate_ids: ack } })
  const on = (id: number, title: string, day: string, name: string) => { const b = booking(id, title, '120.00', '2', `2026-06-${day}`); return { ...b, amounts: b.amounts.map(a => ({ ...a, bankaccount: { id: 41, name } })) } }
  // Recorded for the day before its debit, so that the purchase of the debits' own day is nearer to that one
  const window = [on(8002, 'GS-209906002 – Agentur Beispiel GmbH', '14', 'Geschäftskonto - Easybank'), on(7002, 'Einkauf bar', '15', 'Barzahlung')]
  const recorded = [{ year: 2026, booking_id: '8002', bank_line_id: null, document_id: 'd1' }]
  const said = async (...lines: BankLine[]) => { const [r] = await book(setup({ lines, window, recorded }), ['l-b']); return r.status === 'duplicate' ? [r.existing.id, r.existing.certain] : r.status === 'error' ? r.code : r.status }
  assert.deepEqual(await said(refund({ status: 'skipped' }), rent()), [7002, false])
  assert.deepEqual(await said(refund({ status: 'skipped' }), rent(7002)), [8002, false])
  assert.equal(posted.length, 0)
  assert.equal(await said(refund({ status: 'skipped' }), rent(7002, 8002)), 'booked')
})

test('the ledger is read page by page: a booking recorded on a line after the first thousand is still that line\'s', async () => {
  const twin = (id: string) => bankLine(id, RENT_TEXT, -700)
  const many = Array.from({ length: 1000 }, (_, i) => ({ year: 2026, booking_id: String(50000 + i), bank_line_id: null, document_id: `d${i}` }))
  const db = setup({
    lines: [{ ...twin('l-a'), status: 'booked' }, twin('l-b')], window: [booking(7001, 'Studio Miete 06/2026', '700.00')],
    recorded: [...many, { year: 2026, booking_id: '7001', bank_line_id: 'l-a' }],
  })
  assert.equal((await book(db, ['l-b']))[0].status, 'booked')
  assert.ok(db.ops.filter(o => o.table === 'bookamat_bookings' && hasFilter(o, 'in', 'year')).length >= 2)
})

test('a booking of a payment the statement import recorded is that line\'s money, never another line\'s', async () => {
  const text = 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar'
  const other = bankLine('l-b', text, 840, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
  // The twin the import recorded as an invoice's payment (its line sorts after the other)
  const paid = bankLine('l-z', text, 840)
  const world = (importRef: string | null): World => ({
    lines: [other, paid], window: [booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1')], invoicePaid: ['key-l-z'],
    recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1', payment_id: 'p1' }],
    payments: [{ id: 'p1', import_ref: importRef }],
  })
  assert.equal((await book(setup(world('key-l-z')), ['l-b']))[0].status, 'booked')
  // A payment recorded by hand or by Claude, with its key: its booking may be this line's money, so the line is held
  posted = []
  for (const ref of [null, mcpPaymentRef('d1', 'zahlung-0001')]) assert.ok(isError((await book(setup(world(ref)), ['l-b']))[0], 'mado_booking'), String(ref))
  assert.equal(posted.length, 0)
})

test('a credit the statement import recorded as an invoice\'s payment takes no equal credit\'s booking', async () => {
  const text = 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar'
  const other = bankLine('l-b', text, 840, { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
  const own = booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '840.00', '1'), byHand = booking(8002, 'Honorar Beispiel', '840.00', '1'), second = booking(8003, 'Honorar Beispiel', '840.00', '1')
  // The recorded credit sorts first. `ofPaid`: the booking of its payment Mado knows
  const world = (ofPaid: number | null, window: unknown[], more: Partial<World> = {}): World => ({
    lines: [bankLine('l-a', text, 840), other], window, invoicePaid: ['key-l-a'], payments: [{ id: 'p1', import_ref: 'key-l-a' }],
    recorded: ofPaid ? [{ year: 2026, booking_id: String(ofPaid), bank_line_id: null, document_id: 'd1', payment_id: 'p1' }] : [], ...more,
  })
  const said = async (w: World, ids = ['l-b']) => {
    const r = (await book(setup(w), ids)).find(x => x.id === 'l-b')!
    return r.status === 'duplicate' ? [r.existing.id, r.existing.certain, r.existing.skipped] : r.status === 'error' ? r.code : r.status
  }
  assert.deepEqual(await said(world(8001, [own, byHand])), [8002, true, undefined])
  // While Mado knows no booking of it, the one made by hand may be either's: asked about, never put away
  assert.deepEqual(await said(world(null, [byHand])), [8002, false, undefined])
  // Ticked beside it on a page opened before it was recorded
  assert.deepEqual(await said(world(null, [byHand]), ['l-a', 'l-b']), [8002, false, undefined])
  // One for each of the two: put away. A third credit is asked about the second one, and a skipped one's is not the
  // recorded credit's
  const each = world(null, [byHand, second])
  const third = (o: Partial<BankLine>) => ({ ...each, lines: [...each.lines, { ...other, id: 'l-aa', line_key: 'key-l-aa', ...o }] })
  assert.deepEqual(await said(each), [8002, true, undefined])
  assert.deepEqual(await said(third({})), [8003, false, undefined])
  assert.deepEqual(await said(third({ status: 'skipped' })), [8002, false, undefined])
  // On the other one's account, which is not the recorded credit's: put away
  const there = { ...byHand, amounts: byHand.amounts.map(a => ({ ...a, bankaccount: { id: 40, name: 'Geschäftskonto - Musterbank' } })) }
  assert.deepEqual(await said({ ...world(null, [there]), lines: [each.lines[0], bankLine('l-b', text, 840, { review: other.review }, 'AT120000000000000888')] }), [8002, true, undefined])
  // Also behind more credits than one read asks for; a debit meets no credit, and nothing is read for it
  const crowd = world(8001, [own, byHand])
  assert.deepEqual(await said({ ...crowd, lines: [...Array.from({ length: 200 }, (_, i) => bankLine(`l-0${i}`, text, 100 + i)), ...crowd.lines] }), [8002, true, undefined])
  log = []
  await book(setup({ ...crowd, lines: [RENT, ...crowd.lines] }), ['l-rent'])
  assert.equal(log.filter(l => l === 'db payments select').length, 2, 'the request\'s own and the ledger\'s')
  posted = []
  // Which credits are recorded cannot be read: nothing is booked
  assert.equal(await said(world(8001, [own, byHand], { recordedUnread: true })), 'duplicate_check_failed')
  // Another invoice's booking is not the recorded credit's: „Über Mado“, and certainly
  const { client } = setup(world(null, [own], { recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd2', payment_id: 'p2' }], payments: [{ id: 'p2', import_ref: null }] }))
  assert.deepEqual((await analyseStored(client, SETTINGS, [other])).lines.map(v => [!!v.madoDocument, v.row.duplicate_of?.certain]), [[true, true]])
  assert.equal(posted.length, 0)
  // Nothing of the other one in Bookamat, or the transfer took over the one made by hand: booked
  assert.equal(await said(world(8001, [own])), 'booked')
  assert.equal(await said(world(8002, [byHand])), 'booked')
})

test('the journal keeps the amount posted: a split a cent or two off the bank\'s amount is looked up by its own total', async () => {
  const split = { ...RENT, review: { lines: [{ label: 'Studio', amount_gross: 400.02, vat_percent: 20 }, { label: 'Lager', amount_gross: 300, vat_percent: 20 }] } }
  const db = setup({ lines: [split] })
  const [r] = await book(db, ['l-rent'])
  assert.equal(r.status, 'booked')
  assert.equal((journalWrites(db)[0] as BankLinePending).amount, -700.02)
})

test('what the engine refuses is not posted: an open rule choice, a line without accounts, one split line', async () => {
  const tel = bankLine('l-tel', 'Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 0626', -49.9)
  const unknown = bankLine('l-shop', 'Bezahlung Karte MC/900002087|Musterladen Wien', -12.4)
  const split = { ...RENT, id: 'l-split', review: { lines: [{ label: 'Miete', amount_gross: 70, vat_percent: 20 }] } }
  const db = setup({ lines: [tel, unknown, split] })
  const [choice, empty, one] = await book(db, ['l-tel', 'l-shop', 'l-split'])
  assert.ok(isError(choice, 'rule_choice'))
  assert.ok(empty.status === 'error' && empty.error.startsWith('Nicht gebucht — '))
  assert.ok(isError(one, 'split'))
  assert.equal(posted.length, 0)
  // Picked by the owner: booked on that rule
  const picked = setup({ lines: [{ ...tel, review: { rule_id: 'r-tel-b' } }] })
  assert.equal((await book(picked, ['l-tel']))[0].status, 'booked')
  assert.deepEqual(posted[0].amounts.map(a => a.costaccount), [14])
  assert.match(posted[0].title, /^Telefon Studio /)
})

test('Mado books from the switch-over on, from a business account, in euros', async () => {
  let db = setup({ lines: [RENT] })
  assert.ok(isError((await book(db, ['l-rent'], { ...SETTINGS, expenses_from: null }))[0], 'not_switched'))
  db = setup({ lines: [RENT] })
  assert.ok(isError((await book(db, ['l-rent'], { ...SETTINGS, expenses_from: '2026-07-01' }))[0], 'before_switch'))
  db = setup({ lines: [bankLine('l-priv', RENT_TEXT, -700, {}, 'AT880000000000000123')] })
  assert.ok(isError((await book(db, ['l-priv']))[0], 'not_business_account'))
  db = setup({ lines: [bankLine('l-usd', RENT_TEXT, -700, {}, OWN, 'USD')] })
  assert.ok(isError((await book(db, ['l-usd']))[0], 'currency'))
  assert.equal(posted.length, 0)
  // His other business account counts
  db = setup({ lines: [bankLine('l-other', RENT_TEXT, -700, {}, 'AT990000000000000777')] })
  assert.equal((await book(db, ['l-other']))[0].status, 'booked')
})

test('a refused booking is healed where Bookamat names the cause, every correction said; a refused country is named, never changed', async () => {
  const refusals = [
    { amounts: [{ non_field_errors: ['Deductibility amount percent is blocked for this account.'] }] },
    // Bookamat's per-line form since 30 Nov 2026: an object keyed by the line's index from 0
    { amounts: { 0: { non_field_errors: ['Deductibility tax percent is blocked for this account.'] } } },
    { non_field_errors: ['Date invoice is required because of the selected purchasetax account.'] },
  ]
  const db = setup({ lines: [RENT], posts: [...refusals, 'ok'] })
  const [r] = await book(db, ['l-rent'])
  assert.equal(r.status, 'booked')
  assert.equal(r.status === 'booked' && r.corrections.length, 3)
  const [healed] = posted[0].amounts as { deductibility_amount_percent?: string; deductibility_tax_percent?: string }[]
  assert.deepEqual([healed.deductibility_amount_percent, healed.deductibility_tax_percent], ['0.00', '0.00'])
  // A country Bookamat refuses is named and not sent again, the journal goes (the owner's
  // decision of 8 Dec 2026: Bookamat wants it to match the tax accounts since 30 Nov)
  log = []
  const xx = setup({ lines: [{ ...RENT, review: { override: { country: 'XX' } } }], posts: [{ country: ['"XX" is not a valid choice.'] }] })
  const [refused] = await book(xx, ['l-rent'])
  assert.equal(refused.status === 'error' && refused.error, 'Land „XX“ nimmt Bookamat nicht an — Land oder Vorsteuer- bzw. Umsatzsteuerkonto prüfen (Bookamat: "XX" is not a valid choice.)')
  assert.equal(log.filter(l => l === 'http POST bookings/').length, 1)
  assert.equal(journalWrites(xx).at(-1), null)
  // A country alias is corrected before the first post, and said
  const uk = setup({ lines: [{ ...RENT, review: { override: { country: 'uk' } } }] })
  const [first] = await book(uk, ['l-rent'])
  assert.ok(first.status === 'booked' && first.corrections[0] === 'Land „uk“ → „GB“')
  assert.equal(posted.at(-1)!.country, 'GB')
  // Refused without a cure: the refusal is the answer, the journal goes
  const other = setup({ lines: [RENT], posts: [{ non_field_errors: ['Something else entirely.'] }] })
  assert.equal((await book(other, ['l-rent']))[0].status, 'error')
  assert.equal(journalWrites(other).at(-1), null)
})

test('9d, Q9 (a): `heal: false` posts a refused booking once — not booked, Bookamat\'s reason and the correction Mado would have made said; the default still heals', async () => {
  const blocked = { amounts: [{ non_field_errors: ['Deductibility amount percent is blocked for this account.'] }] }
  log = []
  const db = setup({ lines: [RENT], posts: [blocked, 'ok'] })
  const [r] = await book(db, ['l-rent'], SETTINGS, { heal: false })
  assert.ok(isError(r, 'refused'), JSON.stringify(r))
  assert.ok(r.status === 'error' && r.reason?.includes('Deductibility amount percent is blocked for this account.'), r.status === 'error' ? r.reason : '')
  assert.ok(r.status === 'error' && (r.corrections ?? []).length === 1 && r.corrections![0].length > 0)
  assert.ok(r.status === 'error' && r.error === LINE_TEXT.notHealed(r.reason!, r.corrections!))
  assert.match(r.status === 'error' ? r.error : '', /^Bookamat lehnt die Buchung ab: .* — nicht gebucht\. Mado hätte korrigiert: /)
  // One post, nothing booked or recorded, the journal gone
  assert.equal(log.filter(l => l === 'http POST bookings/').length, 1)
  assert.equal(posted.length, 0)
  assert.ok(!db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'insert'))
  assert.equal(journalWrites(db).at(-1), null)
  // A refusal without a cure is said as without `heal: false`
  const other = setup({ lines: [RENT], posts: [{ non_field_errors: ['Something else entirely.'] }] })
  const [plain] = await book(other, ['l-rent'], SETTINGS, { heal: false })
  assert.ok(plain.status === 'error' && plain.code !== 'refused' && !plain.corrections)
  // Accepted at once: booked as with the default
  assert.equal((await book(setup({ lines: [RENT] }), ['l-rent'], SETTINGS, { heal: false }))[0].status, 'booked')
  // The default („N buchen“): corrected and posted again
  posted = []
  const healing = setup({ lines: [RENT], posts: [blocked, 'ok'] })
  const [healed] = await book(healing, ['l-rent'])
  assert.ok(healed.status === 'booked' && healed.corrections.length === 1)
  assert.equal(posted.length, 1)
})

test('9d: a pinned booking takes each line once, with its fingerprint, at most MAX_BOOK — else nothing is read, claimed or posted', async () => {
  const db = setup({ lines: [RENT] })
  const [dry] = await book(db, ['l-rent'], SETTINGS, { dryRun: true })
  const fingerprint = dry.status === 'dry_run' ? payloadFingerprint(dry.payload) : ''
  const refusedWith = (code: string) => (err: unknown) => err instanceof EntryError && err.code === code
  const cases: [Parameters<typeof bookLines>[2], string][] = [
    [[{ id: 'l-rent' }], 'fingerprint_missing'],
    [[{ id: 'l-rent', fingerprint: '' }], 'fingerprint_missing'],
    [[{ id: 'l-rent', fingerprint: 'not-hex!' }], 'fingerprint_missing'],
    [[{ id: 'l-rent', fingerprint }, { id: 'l-rent', fingerprint }], 'repeated'],
    [[], 'too_many'],
    [Array.from({ length: MAX_BOOK + 1 }, (_, i) => ({ id: `l-${i}`, fingerprint })), 'too_many'],
  ]
  for (const [entries, code] of cases) {
    log = []
    const none = setup({ lines: [RENT] })
    await assert.rejects(bookLines(none.client, SETTINGS, entries, { pinned: true, heal: false }), refusedWith(code), code)
    assert.deepEqual([none.ops.length, log.length], [0, 0], code)
  }
  // Said in German, naming the line
  await assert.rejects(bookLines(setup({ lines: [RENT] }).client, SETTINGS, [{ id: 'l-rent' }], { pinned: true }), /Kontozeile l-rent kommt ohne den Fingerabdruck/)
  // Even a dry run
  await assert.rejects(bookLines(setup({ lines: [RENT] }).client, SETTINGS, [{ id: 'l-rent' }, { id: 'l-rent' }], { pinned: true, dryRun: true }), refusedWith('repeated'))
  // A fingerprint of another booking: „changed“, nothing posted
  const [changed] = await bookLines(setup({ lines: [RENT] }).client, SETTINGS, [{ id: 'l-rent', fingerprint: '0000abcd' }], { pinned: true, heal: false })
  assert.ok(isError(changed, 'changed'))
  assert.equal(posted.length, 0)
  // As approved: booked
  const [ok] = await bookLines(setup({ lines: [RENT] }).client, SETTINGS, [{ id: 'l-rent', fingerprint }], { pinned: true, heal: false })
  assert.equal(ok.status, 'booked')
  // Without `pinned` a line sent twice is still booked once („N buchen“)
  assert.equal((await bookLines(setup({ lines: [RENT] }).client, SETTINGS, [{ id: 'l-rent' }, { id: 'l-rent' }], { dryRun: true })).length, 1)
})

test('a lost answer keeps the journal — a 502 too; the next attempt records what Bookamat has, never within two minutes as never arrived', async () => {
  for (const post of ['timeout', '502'] as const) {
    const db = setup({ lines: [RENT], posts: [post] })
    const [lost] = await book(db, ['l-rent'])
    assert.ok(isError(lost, 'unconfirmed'), post)
    // What Bookamat said is kept for the owner
    if (post === '502') assert.ok(lost.status === 'error' && lost.error.includes('Bookamat 502') && lost.error.includes('Bad gateway'), lost.status === 'error' ? lost.error : '')
    assert.ok(!db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'insert'))
    assert.notEqual(journalWrites(db).at(-1), null, post)
  }
  // Bookamat has it (same title, date and amount): recorded, nothing posted again
  const pending = pendingOf()
  let db = setup({ lines: [{ ...RENT, bookamat_pending: pending }], pending, titled: [booking(9101, pending.title, '700.00')] })
  const [recovered] = await book(db, ['l-rent'])
  assert.deepEqual([recovered.status, recovered.status === 'booked' && recovered.bookingId, recovered.status === 'booked' && recovered.recovered], ['booked', '9101', true])
  assert.equal(recovered.status === 'booked' && recovered.receiptError, null)
  assert.equal(posted.length, 0)
  // … with a Beleg on the line: the attempt that posted it never attached it, and the result says so
  db = setup({ lines: [{ ...RENT, receipt_path: 'l-rent/beleg.pdf', receipt_name: 'beleg.pdf', bookamat_pending: pending }], pending, titled: [booking(9101, pending.title, '700.00')] })
  const [withBeleg] = await book(db, ['l-rent'])
  assert.ok(withBeleg.status === 'booked' && withBeleg.recovered)
  assert.equal(withBeleg.status === 'booked' && withBeleg.receiptError, LINE_TEXT.receiptNotAttached)
  assert.equal(posted.length, 0)
  // A booking of another amount under the same title and date is another payment's
  db = setup({ lines: [{ ...RENT, bookamat_pending: pending }], pending, titled: [booking(9102, pending.title, '6.00')] })
  const [again] = await book(db, ['l-rent'])
  assert.ok(again.status === 'booked' && again.bookingId !== '9102')
  assert.equal(posted.length, 1)
  // Sent a moment ago and not in Bookamat yet: not posted again
  posted = []
  const fresh = pendingOf({ at: new Date().toISOString() })
  db = setup({ lines: [{ ...RENT, bookamat_pending: fresh }], pending: fresh, titled: [] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'unconfirmed'))
  assert.equal(posted.length, 0)
})

test('a booking that was there before the post is never taken as the lost attempt\'s: one set aside with „Trotzdem buchen“, or an equal debit\'s', async () => {
  const old = booking(7001, 'Studio Miete 06/2026', '700.00')
  const aside = { ...RENT, review: { ack_duplicate_ids: [7001] } }
  // The journal keeps them: the ones the owner set aside, and those of this title and day the check saw
  let db = setup({ lines: [aside], window: [old], posts: ['timeout'] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'unconfirmed'))
  assert.deepEqual((journalWrites(db).at(-1) as BankLinePending).before, [7001])
  const twin = (id: string) => bankLine(id, RENT_TEXT, -700)
  db = setup({ lines: [twin('l-a'), twin('l-b')], window: [old, booking(7002, 'Studio Miete 06/2026', '6.00'), booking(7003, 'Anderes', '12.00')], posts: ['timeout'] })
  assert.ok(isError((await book(db, ['l-b']))[0], 'unconfirmed'))
  assert.deepEqual((journalWrites(db).at(-1) as BankLinePending).before, [7001, 7002])
  // By the day it is posted on, also one the owner set
  db = setup({ lines: [{ ...twin('l-a'), review: { override: { date: '2026-06-13' } } }], window: [booking(7002, 'Studio Miete 06/2026', '6.00'), booking(7004, 'Studio Miete 06/2026', '6.00', '2', '2026-06-13')], posts: ['timeout'] })
  await book(db, ['l-a'])
  assert.deepEqual((journalWrites(db).at(-1) as BankLinePending).before, [7004])
  // Whatever the line's review says by now: a tab from before the attempt may save it meanwhile
  for (const review of [aside.review, {}, { ack_duplicate_ids: [7001, 9101] }]) {
    const next = async (pending: BankLinePending, titled: unknown[]) => {
      posted = []
      return (await book(setup({ lines: [{ ...RENT, review, bookamat_pending: pending }], pending, titled }), ['l-rent']))[0]
    }
    const both = await next(pendingOf({ before: [7001] }), [old, booking(9101, 'Studio Miete 06/2026', '700.00')])
    assert.ok(both.status === 'booked' && both.recovered && both.bookingId === '9101')
    assert.equal(posted.length, 0)
    // Only the old one: open for two minutes, then never arrived
    assert.ok(isError(await next(pendingOf({ before: [7001], at: new Date().toISOString() }), [old]), 'unconfirmed'))
    assert.equal(posted.length, 0)
    const again = await next(pendingOf({ before: [7001] }), [old])
    assert.ok(again.status === 'booked' && !again.recovered && again.bookingId === '9001')
    assert.equal(posted.length, 1)
  }
})

test('a conflict naming a booking that was there before books nothing on it: the attempt stays open; one naming a new booking is the line\'s', async () => {
  const aside = { ...RENT, review: { ack_duplicate_ids: [7001] } }
  const window = [booking(7001, 'Studio Miete 06/2026', '700.00')]
  let db = setup({ lines: [aside], window, posts: [{ conflict: { id: 7001, detail: 'Gibt es schon' } }] })
  const [open] = await book(db, ['l-rent'])
  assert.ok(isError(open, 'unconfirmed') && open.status === 'error' && open.error.includes('Gibt es schon'))
  assert.ok(!db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'insert'))
  assert.equal((journalWrites(db).at(-1) as BankLinePending).booking_id, null)
  // … one of another title too: the owner said it is not this payment
  db = setup({ lines: [aside], window: [booking(7001, 'Anderes', '700.00')], posts: [{ conflict: { id: 7001 } }] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'unconfirmed'))
  // … and one of another amount, that nobody asked about
  db = setup({ lines: [RENT], window: [booking(7005, 'Anderes', '12.00')], posts: [{ conflict: { id: 7005 } }] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'unconfirmed'))
  assert.ok(!db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'insert'))
  // … one set aside that the window no longer has (its date was changed in Bookamat)
  db = setup({ lines: [aside], window: [], posts: [{ conflict: { id: 7001 } }] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'unconfirmed'))
  // … and one Mado recorded on another line
  db = setup({ lines: [RENT], window, recorded: [{ year: 2026, booking_id: '7001', bank_line_id: 'l-old', document_id: null }], posts: [{ conflict: { id: 7001 } }] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'unconfirmed'))
  db = setup({ lines: [aside], window, posts: [{ conflict: { id: 9101 } }] })
  const [own] = await book(db, ['l-rent'])
  assert.ok(own.status === 'booked' && own.bookingId === '9101')
})

test('a booking recorded on another line holds no attempt to it: said once, then the line is booked anew or the attempt discarded', async () => {
  const recorded = [{ year: 2026, booking_id: '9103', bank_line_id: 'l-other' }]
  const kept = (db: ReturnType<typeof setup>) => { const j = journalWrites(db).at(-1) as BankLinePending; return [j.booking_id, j.before] }
  // Bookamat accepted it, Mado could not record it, and an equal line's lost answer took it meanwhile
  let db = setup({ lines: [RENT], pending: pendingOf({ booking_id: '9103', before: [7001] }), recorded })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'db_write'))
  assert.deepEqual(kept(db), [null, [7001, 9103]])
  // A conflict names the booking made for an equal line since the check was read
  db = setup({ lines: [RENT], recorded, posts: [{ conflict: { id: 9103 } }] })
  assert.ok(isError((await book(db, ['l-rent']))[0], 'db_write'))
  assert.deepEqual(kept(db), [null, [9103]])
  // … so the next attempt posts, and it can be discarded
  db = setup({ lines: [RENT], pending: pendingOf({ before: [9103] }), recorded, titled: [booking(9103, 'Studio Miete 06/2026', '700.00')] })
  assert.equal((await book(db, ['l-rent']))[0].status, 'booked')
  assert.equal(posted.length, 1)
})

test('a line asked about the booking this run has just recorded on another is not told so: looked at anew', async () => {
  const its = booking(9101, 'Studio Miete 06/2026', '700.00')
  const lost = bankLine('l-a', RENT_TEXT, -700, { bookamat_pending: pendingOf() })
  const other = bankLine('l-b', RENT_TEXT, -700, { review: { ack_duplicate_ids: [7001] } })
  for (const ids of [['l-a', 'l-b'], ['l-b', 'l-a']]) {
    const results = await book(setup({ lines: [lost, other], window: [its], titled: [its] }), ids)
    const [a, b] = ['l-a', 'l-b'].map(id => results.find(r => r.id === id)!)
    assert.ok(a.status === 'booked' && a.bookingId === '9101' && a.recovered)
    assert.ok(isError(b, 'changed'), JSON.stringify(b))
    assert.equal(posted.length, 0)
  }
})

test('nothing is claimed or posted in a run\'s last seconds; a line sent twice is booked once', async () => {
  let db = setup({ lines: [RENT] })
  const [late] = await book(db, ['l-rent'], SETTINGS, { deadline: Date.now() + 2000 })
  assert.ok(isError(late, 'timeout'))
  assert.ok(!db.ops.some(o => o.action === 'update'))
  db = setup({ lines: [RENT] })
  const results = await bookLines(db.client, SETTINGS, [{ id: 'l-rent' }, { id: 'l-rent' }])
  assert.deepEqual([results.length, posted.length], [1, 1])
})

test('a booking recorded on the line whose line was not marked: marked, nothing posted; a Beleg on the line not attached then is said', async () => {
  const db = setup({ lines: [RENT], recorded: [{ year: 2026, booking_id: '7001', bank_line_id: 'l-rent' }] })
  const [r] = await book(db, ['l-rent'])
  assert.ok(r.status === 'booked' && r.recovered && r.bookingId === '7001')
  assert.equal(r.status === 'booked' && r.receiptError, null)
  assert.equal(posted.length, 0)
  const withBeleg = { ...RENT, receipt_path: 'l-rent/beleg.pdf', receipt_name: 'beleg.pdf' }
  for (const [pdf, said] of [[null, LINE_TEXT.receiptNotAttached], ['2026-11-20T10:00:00Z', null]] as const) {
    const db2 = setup({ lines: [withBeleg], recorded: [{ year: 2026, booking_id: '7001', bank_line_id: 'l-rent', pdf_attached_at: pdf }] })
    const [again] = await book(db2, ['l-rent'])
    assert.ok(again.status === 'booked' && again.recovered)
    assert.equal(again.status === 'booked' && again.receiptError, said)
  }
  assert.equal(posted.length, 0)
})

test('a credit recorded on an invoice, a refund, a booked or skipped line: not booked here', async () => {
  const credit = bankLine('l-in', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|RN-209906001', 840)
  // The Sozialversicherung paying back contributions: its refund, by the paying account's holder
  const refund = bankLine('l-ref', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000010 Sozialversicherungsansta|Beitragsgutschrift 2/2026', 412)
  // A credit a Buchungsregel names is no refund any more (PR „Payer names“): asked, the owner's to book
  const ruled = bankLine('l-rule', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000004 Muster Software Ltd|Rückerstattung Abo', 29.99)
  const db = setup({ lines: [credit, refund, { ...RENT, status: 'booked' }, { ...RENT, id: 'l-skip', status: 'skipped' }, ruled], invoicePaid: ['key-l-in'] })
  const results = await book(db, ['l-in', 'l-ref', 'l-rent', 'l-skip', 'l-rule'])
  assert.deepEqual(results.map(r => r.status), ['skipped', 'skipped', 'skipped', 'skipped', 'error'])
  assert.ok(results[0].status === 'skipped' && results[0].reason === INVOICE_PAYMENT_TEXT)
  assert.ok(results[1].status === 'skipped' && results[1].reason === SVS_CREDIT_NOTE)
  assert.ok(isError(results[4], 'no_revenue_account'))
  assert.equal(posted.length, 0)
})

test('a line naming a Mado invoice or credit note is that document\'s money: never booked here', async () => {
  const credit = bankLine('l-pay', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Zahlung RN-2099|06001', 840)
  const refund = bankLine('l-back', 'Abbuchung Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|GS-209906002', -120)
  const longer = bankLine('l-other', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|RN-2099060011', 50)
  const db = setup({ lines: [credit, refund, longer], documents: [{ type: 'invoice', number: 'RN-209906001' }, { type: 'credit_note', number: 'GS-209906002' }] })
  const [pay, back, other] = await book(db, ['l-pay', 'l-back', 'l-other'])
  assert.ok(pay.status === 'skipped' && pay.reason.startsWith('Nennt RN-209906001 aus Mado — als Zahlung im Tab „Einnahmen“'))
  assert.ok(back.status === 'skipped' && back.reason.includes('Rückzahlung an der Gutschrift'))
  // A longer number is another one: this credit is the owner's to book (no Ertragskonto yet)
  assert.ok(isError(other, 'no_revenue_account'))
  assert.equal(posted.length, 0)
})

test('a preview writes nothing: no claim, no journal, no booking, no forget or discard; a dry run still reads', async () => {
  process.env.VERCEL_ENV = 'preview'
  const pending = pendingOf()
  const db = setup({ lines: [RENT, { ...RENT, id: 'l-held', bookamat_pending: pending }], pending })
  const refused = (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'preview'
  await assert.rejects(book(db, ['l-rent']), refused)
  await assert.rejects(forgetLineBooking(db.client, SETTINGS, 'l-rent'), refused)
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-held'), refused)
  assert.deepEqual(db.ops.filter(o => o.action !== 'select'), [])
  assert.ok(!log.some(l => l.startsWith('http POST')))
  assert.equal((await book(db, ['l-rent'], SETTINGS, { dryRun: true }))[0].status, 'dry_run')
  assert.deepEqual(db.ops.filter(o => o.action !== 'select'), [])
})

test('a dry run posts and claims nothing; a line another attempt holds is not booked twice', async () => {
  const db = setup({ lines: [RENT] })
  const [dry] = await book(db, ['l-rent'], SETTINGS, { dryRun: true })
  assert.equal(dry.status, 'dry_run')
  assert.ok(!db.ops.some(o => o.action === 'update'))
  const held = setup({ lines: [RENT], claimTaken: true })
  const [busy] = await book(held, ['l-rent'])
  assert.ok(isError(busy, 'in_progress'))
  assert.equal(posted.length, 0)
})

test('the claim holds the line only with the receipt it was loaded with: one put there meanwhile is „changed“, nothing booked', async () => {
  const claimOf = (db: ReturnType<typeof setup>) => db.ops.find(o => o.table === 'bank_lines' && o.action === 'update' && 'bookamat_claim' in (o.values as object))!
  const receiptFilters = (db: ReturnType<typeof setup>) => claimOf(db).filters.filter(f => String(f[1]).startsWith('receipt_'))
  const plain = setup({ lines: [RENT], claimTaken: true })
  const [busy] = await book(plain, ['l-rent'])
  assert.ok(isError(busy, 'in_progress'))
  assert.deepEqual(receiptFilters(plain), [['is', 'receipt_path', null], ['is', 'receipt_gmail', null], ['is', 'receipt_search', null]])
  const search = { at: '2026-11-17T08:00:00.000Z', chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [] }
  const loaded = { ...RENT, receipt_path: 'l-rent/Beleg.pdf', receipt_name: 'Beleg.pdf', receipt_search: search }
  const meanwhile = setup({ lines: [loaded], claimTaken: true, now: { receipt_path: 'l-rent/gmail-0000bbbb-33334444-R.pdf', receipt_search: { ...search, at: '2026-11-17T09:00:00.000Z' } } })
  const [changed] = await book(meanwhile, ['l-rent'])
  assert.ok(isError(changed, 'changed'), JSON.stringify(changed))
  assert.deepEqual(receiptFilters(meanwhile), [['eq', 'receipt_path', 'l-rent/Beleg.pdf'], ['is', 'receipt_gmail', null], ['eq', 'receipt_search->>at', search.at]])
  assert.equal(posted.length, 0)
})

test('„Buchung vergessen“ only once Bookamat no longer has the booking; a booked line without one is opened again', async () => {
  const recorded = [{ year: 2026, booking_id: '7001', bank_line_id: 'l-rent' }]
  let db = setup({ lines: [], recorded, live: 'live' })
  await assert.rejects(forgetLineBooking(db.client, SETTINGS, 'l-rent'), /zuerst dort löschen/)
  db = setup({ lines: [], recorded, live: 'deleted' })
  assert.deepEqual(await forgetLineBooking(db.client, SETTINGS, 'l-rent'), { forgotten: '7001' })
  assert.ok(db.ops.some(o => o.table === 'bookamat_bookings' && o.action === 'delete'))
  db = setup({ lines: [], recorded, live: 'missing' })
  assert.deepEqual(await forgetLineBooking(db.client, SETTINGS, 'l-rent'), { forgotten: '7001' })
  // An earlier forget that did not finish: the line is opened again; a line with nothing booked: not found
  db = setup({ lines: [], recorded: [] })
  assert.deepEqual(await forgetLineBooking(db.client, SETTINGS, 'l-rent'), { forgotten: null })
  db = setup({ lines: [], recorded: [], reopened: false })
  await assert.rejects(forgetLineBooking(db.client, SETTINGS, 'l-rent'), /keine Buchung zum Vergessen/)
})

test('an open attempt is discarded under the line\'s claim: never within two minutes, never while Bookamat has it — unless the owner checked', async () => {
  const pending = pendingOf()
  let db = setup({ lines: [], pending: pendingOf({ at: new Date().toISOString() }) })
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-rent'), /noch nicht bestätigt/)
  db = setup({ lines: [], pending, titled: [booking(9101, pending.title, '700.00')] })
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-rent'), /erneut buchen erfasst sie/)
  db = setup({ lines: [], pending, titled: [] })
  assert.deepEqual(await discardLinePending(db.client, SETTINGS, 'l-rent'), { discarded: true })
  // Only the one that was there before the post: no booking of this attempt, so it can go
  db = setup({ lines: [], pending: pendingOf({ before: [9101] }), titled: [booking(9101, pending.title, '700.00')] })
  assert.deepEqual(await discardLinePending(db.client, SETTINGS, 'l-rent'), { discarded: true })
  db = setup({ lines: [], pending: pendingOf({ before: [9101] }), titled: [booking(9101, pending.title, '700.00'), booking(9102, pending.title, '700.00')] })
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-rent'), /#9102 dieser Zeile — erneut buchen erfasst sie/)
  // Two bookings Mado cannot tell apart: only the owner can, after looking in Bookamat
  db = setup({ lines: [], pending, titled: [booking(9101, pending.title, '700.00'), booking(9102, pending.title, '700.00')] })
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-rent'), /nicht eindeutig zu finden/)
  db = setup({ lines: [], pending, titled: [booking(9101, pending.title, '700.00'), booking(9102, pending.title, '700.00')] })
  assert.deepEqual(await discardLinePending(db.client, SETTINGS, 'l-rent', { force: true }), { discarded: true })
  // Accepted by Bookamat: never discarded, booked again it is recorded
  db = setup({ lines: [], pending: pendingOf({ booking_id: '9103' }) })
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-rent', { force: true }), /erneut buchen erfasst sie/)
  // Another tab holds the line
  db = setup({ lines: [], pending, claimTaken: true })
  await assert.rejects(discardLinePending(db.client, SETTINGS, 'l-rent'), /gerade gebucht/)
})

// PR 9c, decision D15 (1): Claude's stored answer on a debit no Buchungsregel books (its inputs as
// the booking reads them)
const AI_TEXT = 'Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Verlag GmbH|Abo Juni'
const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const BUSINESS = {
  cost_account_id: 11, purchasetax_account_id: 21, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1, country: '',
  supplier_region: 'AT', vatin: '', foreign_vat: false, title: 'Muster Verlag – Juni 2026', category: 'Software', reasoning: 'Abo.',
  requires_invoice: true, uncertain: SURE, skip: false,
}
const PRIVATE = { ...BUSINESS, cost_account_id: 13, purchasetax_account_id: 23, tax_percent: 0, title: 'Privatentnahme', category: 'Privatentnahme', requires_invoice: false, uncertain: { ...SURE, private: true } }
function aiLine(id: string, answer: Record<string, unknown> | null, o: Partial<BankLine> = {}): BankLine {
  const line = bankLine(id, AI_TEXT, -49.9, o)
  const stored: BankLineAiAnswer | null = answer && {
    kind: 'expense', model: 'claude-opus-5-5', at: '2026-11-20T08:00:00Z', answer, error: null,
    inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)),
  }
  return { ...line, ai_answer: stored }
}

test('D15: a debit no Buchungsregel books, on a business Steuerkonto, is booked only with its Beleg or the owner’s „ohne Beleg“ — whatever the page showed', async () => {
  assert.equal(LINE_TEXT.receiptRequired, BELEG_REQUIRED_TEXT)
  // Claude's business suggestion, no Beleg: refused, a dry run too; no journal, nothing posted
  let db = setup({ lines: [aiLine('l-ai', BUSINESS)] })
  let [r] = await book(db, ['l-ai'])
  assert.ok(isError(r, 'receipt_required'))
  assert.equal(r.status === 'error' && r.error, BELEG_REQUIRED_TEXT)
  assert.deepEqual(journalWrites(db), [])
  db = setup({ lines: [aiLine('l-ai', BUSINESS)] })
  ;[r] = await book(db, ['l-ai'], SETTINGS, { dryRun: true })
  assert.ok(isError(r, 'receipt_required'))
  assert.equal(posted.length, 0)
  // „ohne Beleg“: booked on Claude's accounts
  db = setup({ lines: [aiLine('l-ai', BUSINESS, { review: { no_receipt: true } })] })
  assert.equal((await book(db, ['l-ai']))[0].status, 'booked')
  assert.deepEqual(posted.map(p => [p.title, p.amounts.map(a => [a.costaccount, a.purchasetaxaccount, a.bankaccount])]), [['Muster Verlag – Juni 2026', [[11, 21, 41]]]])
  // A Beleg uploaded by hand: booked, and attached — loaded before the post, once
  db = setup({ lines: [aiLine('l-ai', BUSINESS, { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' })] })
  const loads: string[] = []
  ;[r] = await book(db, ['l-ai'], SETTINGS, { loadReceipt: async l => { loads.push(String(l.receipt_path)); return PDF } })
  assert.ok(r.status === 'booked' && r.receiptError === null)
  assert.deepEqual(loads, ['l-ai/beleg.pdf'])
  assert.ok(log.indexOf('http POST bookings/attachments/') > log.indexOf('http POST bookings/'))
})

// A Beleg as the store gives it: a PDF's first bytes; D24: one not there (both tries), or the
// storage failing it (both tries), as lib/expenses/receipt-load.ts says it
const PDF = { ok: true as const, bytes: new TextEncoder().encode('%PDF-1.7\n% synthetic'), name: 'beleg.pdf' }
const GONE = { ok: false as const, reason: 'missing' as const, detail: '400 Object not found' }
const DOWN = { ok: false as const, reason: 'failed' as const, detail: '503 Service Unavailable' }
const attachments = () => log.filter(l => l === 'http POST bookings/attachments/').length

test('a line that needs its Beleg is posted only once the Beleg is loaded: not found, not loadable or a file bookamat cannot keep — nothing posted, its own code', async () => {
  const withBeleg = { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' }
  for (const [loadReceipt, why] of [
    [async () => GONE, /nicht gefunden/],
    [async () => ({ ok: true as const, bytes: new TextEncoder().encode('ftypheic synthetic'), name: 'foto.heic' }), /HEIC-Datei kann bookamat nicht speichern/],
    [undefined, /nicht ladbar/],
  ] as const) {
    const db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
    const [r] = await book(db, ['l-ai'], SETTINGS, loadReceipt ? { loadReceipt } : {})
    assert.ok(isError(r, 'receipt_unavailable'), String(why))
    assert.match(r.status === 'error' ? r.error : '', why)
    assert.ok(r.status === 'error' && r.error.startsWith('Der Beleg lässt sich nicht anhängen ('))
    // The reason on its own, for the page to word the rest
    assert.match(r.status === 'error' ? r.reason ?? '' : '', why)
    // A copy not there: attach it again
    assert.match(r.status === 'error' ? r.error : '', /— nichts gebucht: Beleg neu anhängen, dann buchen$/)
    assert.deepEqual([posted.length, attachments(), journalWrites(db)], [0, 0, []])
  }
  // A Buchungsregel that asks for a Beleg, with one uploaded by hand: as in 9b — posted, its
  // receipt attached after the post as far as it can be, said in the result
  const soft = bankLine('l-soft', 'Abbuchung Lastschrift|MUSTER SOFTWARE Abo Juni', -49.9, withBeleg)
  const db = setup({ lines: [soft] })
  const [r] = await book(db, ['l-soft'], SETTINGS, { loadReceipt: async () => GONE })
  assert.ok(r.status === 'booked')
  assert.equal(r.status === 'booked' && r.receiptError, 'Beleg nicht gefunden — nicht angehängt')
  assert.equal(LINE_TEXT.receiptNotFound, 'Beleg nicht gefunden — nicht angehängt')
  assert.equal(posted.length, 1)
})

test('D24: a Beleg the storage failed to give, both tries, is said with the storage\'s words and „später erneut buchen“ — not „nicht gefunden“; nothing posted, its own code, never sent again by itself', async () => {
  const withBeleg = { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' }
  for (const [loadReceipt, reason] of [
    [async () => DOWN, '503 Service Unavailable'],
    [async () => ({ ok: false as const, reason: 'failed' as const, detail: 'fetch failed (UND_ERR_SOCKET)' }), 'fetch failed (UND_ERR_SOCKET)'],
    [async () => ({ ok: false as const, reason: 'failed' as const, detail: 'leere Antwort' }), 'leere Antwort'],
    [async () => ({ ok: false as const, reason: 'failed' as const, detail: 'terminated (UND_ERR_SOCKET)' }), 'terminated (UND_ERR_SOCKET)'],
    // A loader that throws: not proven gone either
    [async () => { throw new Error('storage down') }, 'storage down'],
  ] as [LoadReceipt, string][]) {
    const db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
    const [r] = await book(db, ['l-ai'], SETTINGS, { loadReceipt })
    assert.ok(isError(r, 'receipt_load_failed'), JSON.stringify(r))
    assert.equal(r.status === 'error' && r.error, LINE_TEXT.receiptLoadFailed(reason))
    assert.equal(r.status === 'error' && r.error, `Der Beleg lässt sich nicht anhängen (Speicher nicht erreichbar: ${reason}) — nichts gebucht: später erneut buchen`)
    assert.equal(r.status === 'error' && r.reason, reason)
    assert.doesNotMatch(r.status === 'error' ? r.error : '', /nicht gefunden|neu anhängen/)
    assert.deepEqual([posted.length, attachments(), journalWrites(db)], [0, 0, []])
  }
  // „N buchen“ goes on by itself only for want of time: the storage's failure is the line's answer
  assert.equal(OUT_OF_TIME_CODES.has('receipt_load_failed'), false)
  assert.equal(OUT_OF_TIME_CODES.has('receipt_unavailable'), false)
  // A Buchungsregel's Beleg after the post: booked, the storage's words said, „Beleg anhängen“ later
  const soft = bankLine('l-soft', 'Abbuchung Lastschrift|MUSTER SOFTWARE Abo Juni', -49.9, withBeleg)
  const db = setup({ lines: [soft] })
  const [r] = await book(db, ['l-soft'], SETTINGS, { loadReceipt: async () => DOWN })
  assert.ok(r.status === 'booked')
  assert.equal(r.status === 'booked' && r.receiptError, 'Beleg nicht angehängt (Speicher nicht erreichbar: 503 Service Unavailable) — später „Beleg anhängen“ an der Zeile')
  assert.deepEqual([posted.length, attachments()], [1, 0])
})

test('D24: the load keeps the time of the post and the attach — its deadline is theirs; one it could not finish in time is „Keine Zeit mehr …“ and goes on by itself', async () => {
  const withBeleg = { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' }
  const deadline = Date.now() + 40_000
  const asked: (number | undefined)[] = []
  let db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
  let [r] = await book(db, ['l-ai'], SETTINGS, { deadline, loadReceipt: async (_l, o) => { asked.push(o?.deadline); return PDF } })
  assert.ok(r.status === 'booked')
  assert.deepEqual(asked, [deadline - MIN_POST_MS - MIN_ATTACH_MS])
  // Not loaded by then (no time to try again): nothing sent, as a line without the time to post
  db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
  posted = []
  ;[r] = await book(db, ['l-ai'], SETTINGS, { deadline, loadReceipt: async () => ({ ok: false, reason: 'no_time', detail: '503 Service Unavailable' }) })
  assert.ok(isError(r, 'receipt_no_time'))
  assert.equal(r.status === 'error' && r.error, LINE_TEXT.receiptNoTime)
  assert.ok(OUT_OF_TIME_CODES.has('receipt_no_time'))
  assert.deepEqual([posted.length, journalWrites(db)], [0, []])
  // A Buchungsregel's Beleg after the post: loaded with MIN_POST_MS kept for the attachment's post
  const afterPost: (number | undefined)[] = []
  const soft = bankLine('l-soft', 'Abbuchung Lastschrift|MUSTER SOFTWARE Abo Juni', -49.9, withBeleg)
  db = setup({ lines: [soft] })
  ;[r] = await book(db, ['l-soft'], SETTINGS, { deadline, loadReceipt: async (_l, o) => { afterPost.push(o?.deadline); return PDF } })
  assert.ok(r.status === 'booked' && r.receiptError === null)
  assert.deepEqual(afterPost, [deadline - MIN_POST_MS])
  db = setup({ lines: [soft] })
  ;[r] = await book(db, ['l-soft'], SETTINGS, { deadline, loadReceipt: async () => ({ ok: false, reason: 'no_time', detail: 'x' }) })
  assert.equal(r.status === 'booked' && r.receiptError, LINE_TEXT.receiptAttachNoTime)
})

// D24: the booking with the bucket's own loader (lib/expenses/receipt-load.ts) on a stand-in of
// supabase-js's storage: what download answers, in order
function withStorage(db: ReturnType<typeof setup>, answers: ('ok' | '503' | 'not_found' | 'empty')[]) {
  const downloads: string[] = []
  const storage = {
    from: (bucket: string) => ({
      download: async (path: string) => {
        downloads.push(`${bucket}/${path}`)
        const next = answers.shift() ?? 'ok'
        if (next === 'ok') return { data: new Blob([PDF.bytes]), error: null }
        if (next === 'empty') return { data: new Blob([]), error: null }
        const error = next === '503'
          ? Object.assign(new Error('Service Unavailable'), { name: 'StorageApiError', status: 503, statusCode: '503' })
          : Object.assign(new Error('Object not found'), { name: 'StorageApiError', status: 400, statusCode: '404' })
        return { data: null, error }
      },
    }),
  }
  return { client: { ...db.client, storage } as unknown as SupabaseClient, downloads }
}

test('D24: with the bucket\'s loader — the storage failing once is tried again and the line booked with its Beleg; failing twice is said with its words; not there twice is „nicht gefunden“', async () => {
  const quiet = console.error
  console.error = () => {}
  try {
    const line = aiLine('l-ai', BUSINESS, { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' })
    let s = withStorage(setup({ lines: [line] }), ['503', 'ok'])
    let [r] = await bookLines(s.client, SETTINGS, [{ id: 'l-ai' }], { loadReceipt: bucketReceipt(s.client) })
    assert.ok(r.status === 'booked' && r.receiptError === null, JSON.stringify(r))
    assert.deepEqual(s.downloads, ['receipts/l-ai/beleg.pdf', 'receipts/l-ai/beleg.pdf'])
    assert.deepEqual([posted.length, attachments()], [1, 1])
    posted = []
    log = []
    s = withStorage(setup({ lines: [line] }), ['503', '503'])
    ;[r] = await bookLines(s.client, SETTINGS, [{ id: 'l-ai' }], { loadReceipt: bucketReceipt(s.client) })
    assert.ok(isError(r, 'receipt_load_failed'))
    assert.equal(r.status === 'error' && r.error, 'Der Beleg lässt sich nicht anhängen (Speicher nicht erreichbar: 503 Service Unavailable) — nichts gebucht: später erneut buchen')
    s = withStorage(setup({ lines: [line] }), ['not_found', 'not_found'])
    ;[r] = await bookLines(s.client, SETTINGS, [{ id: 'l-ai' }], { loadReceipt: bucketReceipt(s.client) })
    assert.ok(isError(r, 'receipt_unavailable'))
    assert.equal(r.status === 'error' && r.error, 'Der Beleg lässt sich nicht anhängen (nicht gefunden) — nichts gebucht: Beleg neu anhängen, dann buchen')
    assert.deepEqual([posted.length, attachments()], [0, 0])
  } finally {
    console.error = quiet
  }
})

test('D24 review: a 0-byte copy (empty on both tries) is broken — „leere Datei — Beleg neu anhängen“, never „Speicher nicht erreichbar … später“; never posted as an attachment', async () => {
  const quiet = console.error
  console.error = () => {}
  try {
    const withBeleg = { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' }
    const EMPTY = { ok: true as const, bytes: new Uint8Array(), name: 'beleg.pdf' }
    // A loader answering 0 bytes: nothing posted, „neu anhängen“
    let db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
    let [r] = await book(db, ['l-ai'], SETTINGS, { loadReceipt: async () => EMPTY })
    assert.ok(isError(r, 'receipt_unavailable'), JSON.stringify(r))
    assert.equal(r.status === 'error' && r.error, LINE_TEXT.receiptUnavailable('leere Datei'))
    assert.equal(r.status === 'error' && r.error, 'Der Beleg lässt sich nicht anhängen (leere Datei) — nichts gebucht: Beleg neu anhängen, dann buchen')
    assert.equal(r.status === 'error' && r.reason, 'leere Datei')
    assert.deepEqual([posted.length, attachments(), journalWrites(db)], [0, 0, []])
    // With the bucket's loader: the storage gives an empty body twice
    const s = withStorage(setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] }), ['empty', 'empty'])
    ;[r] = await bookLines(s.client, SETTINGS, [{ id: 'l-ai' }], { loadReceipt: bucketReceipt(s.client) })
    assert.ok(isError(r, 'receipt_unavailable'), JSON.stringify(r))
    assert.equal(r.status === 'error' && r.error, LINE_TEXT.receiptUnavailable('leere Datei'))
    assert.equal(s.downloads.length, 2)
    // A Buchungsregel's Beleg after the post: booked, the empty copy said, nothing attached
    const soft = bankLine('l-soft', 'Abbuchung Lastschrift|MUSTER SOFTWARE Abo Juni', -49.9, withBeleg)
    db = setup({ lines: [soft] })
    ;[r] = await book(db, ['l-soft'], SETTINGS, { loadReceipt: async () => EMPTY })
    assert.equal(r.status === 'booked' && r.receiptError, LINE_TEXT.receiptEmpty)
    assert.deepEqual([posted.length, attachments()], [1, 0])
    // „Beleg anhängen“: 404 'receipt_gone' with its words, nothing posted
    const booked = { ...RENT, status: 'booked' as const, ...withBeleg }
    const before = attachments()
    await assert.rejects(attachLineReceipt(setup({ lines: [booked], recorded: [{ year: 2026, booking_id: '9001', bank_line_id: 'l-rent' }] }).client, SETTINGS, 'l-rent', async () => EMPTY),
      (err: unknown) => err instanceof BookamatError && err.code === 'receipt_gone' && err.status === 404 && err.message === 'Der Beleg ist eine leere Datei — nicht angehängt')
    assert.equal(attachments(), before)
  } finally {
    console.error = quiet
  }
})

test('D24: „Beleg anhängen“ says a Beleg not loaded as such: not there (404 \'receipt_gone\'), the storage failing (503 \'receipt_load_failed\', its words) — not as Bookamat failing; Bookamat refusing the file stays \'bookamat\'', async () => {
  const booked = { ...RENT, status: 'booked' as const, receipt_path: 'l-rent/beleg.pdf', receipt_name: 'beleg.pdf' }
  const world = () => setup({ lines: [booked], recorded: [{ year: 2026, booking_id: '9001', bank_line_id: 'l-rent' }] })
  const thrown = async (loadReceipt: LoadReceipt) => {
    try {
      await attachLineReceipt(world().client, SETTINGS, 'l-rent', loadReceipt)
    } catch (err) {
      assert.ok(err instanceof BookamatError)
      return [err.code, err.status, err.message]
    }
    return null
  }
  assert.deepEqual(await thrown(async () => DOWN), ['receipt_load_failed', 503, 'Beleg nicht angehängt (Speicher nicht erreichbar: 503 Service Unavailable) — später „Beleg anhängen“ an der Zeile'])
  assert.deepEqual(await thrown(async () => GONE), ['receipt_gone', 404, LINE_TEXT.receiptNotFound])
  assert.deepEqual(await thrown(async () => { throw new Error('storage down') }), ['receipt_load_failed', 503, 'Beleg nicht angehängt (storage down)'])
  // Loaded: attached
  assert.equal(await thrown(async () => PDF), null)
  assert.equal(attachments(), 1)
  // D24 review: within the route's deadline — the load (its retry too) keeps MIN_POST_MS for the
  // attachment's post; not loaded by then is said, nothing posted
  const deadline = Date.now() + 50_000
  const asked: (number | undefined)[] = []
  await attachLineReceipt(world().client, SETTINGS, 'l-rent', async (_l, o) => { asked.push(o?.deadline); return PDF }, { deadline })
  assert.deepEqual(asked, [deadline - MIN_POST_MS])
  assert.equal(attachments(), 2)
  try {
    await attachLineReceipt(world().client, SETTINGS, 'l-rent', async () => ({ ok: false, reason: 'no_time', detail: 'x' }), { deadline })
    assert.fail('not thrown')
  } catch (err) {
    assert.ok(err instanceof BookamatError)
    assert.deepEqual([err.code, err.message], ['timeout', LINE_TEXT.receiptAttachNoTime])
  }
  assert.equal(attachments(), 2)
  // The route answers each with its status, the page shows its words (lib/expenses/api.ts)
  const api = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8')
  assert.match(api, /err\.code === 'forget_not_found' \|\| err\.code === 'not_found' \|\| err\.code === 'receipt_gone' \? 404/)
  assert.match(api, /err\.code === 'busy' \|\| err\.code === 'rate_limited' \|\| err\.code === 'receipt_load_failed' \? 503/)
  const route = readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', 'bank-lines', '[id]', 'attach', 'route.ts'), 'utf8')
  assert.match(route, /const loadReceipt = bucketReceipt\(supabase\)\n\s+try \{\n\s+return NextResponse\.json\(await attachLineReceipt\(supabase, settings as unknown as BookamatSettings, id, loadReceipt, \{ deadline \}\)\)\n\s+\} catch \(err\) \{\n\s+return expenseError\(err\)/)
  // the deadline set first, 50 s of the route's 60
  assert.match(route, /export const maxDuration = 60\n/)
  assert.match(route, /export async function POST\([^)]*\) \{\n(?:\s*\/\/.*\n)*\s+const deadline = Date\.now\(\) \+ 50_000\n\s+const auth = await requireUser\(\)/)
})

test('a line that needs its Beleg is posted only with time left for the post and the attach; a line that needs none as before', async () => {
  const withBeleg = { receipt_path: 'l-ai/beleg.pdf', receipt_name: 'beleg.pdf' }
  // 12 s left: enough to post (8 s), not to post and attach (18 s)
  let db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
  let loaded = 0
  let [r] = await book(db, ['l-ai'], SETTINGS, { deadline: Date.now() + 12_000, loadReceipt: async () => { loaded++; return PDF } })
  assert.ok(isError(r, 'receipt_no_time'))
  assert.equal(r.status === 'error' && r.error, LINE_TEXT.receiptNoTime)
  assert.deepEqual([posted.length, attachments(), journalWrites(db), loaded], [0, 0, [], 0])
  // With the time for both: posted, then attached
  db = setup({ lines: [aiLine('l-ai', BUSINESS, withBeleg)] })
  ;[r] = await book(db, ['l-ai'], SETTINGS, { deadline: Date.now() + 40_000, loadReceipt: async () => { loaded++; return PDF } })
  assert.ok(r.status === 'booked' && r.receiptError === null)
  assert.deepEqual([posted.length, attachments(), loaded], [1, 1, 1])
  // The rent needs no Beleg: posted with 12 s left, its hand upload attached as time allows, not
  // found said after the booking
  posted = []
  const rent = { ...RENT, receipt_path: 'l-rent/beleg.pdf', receipt_name: 'beleg.pdf' }
  db = setup({ lines: [rent] })
  ;[r] = await book(db, ['l-rent'], SETTINGS, { deadline: Date.now() + 12_000, loadReceipt: async () => GONE })
  assert.ok(r.status === 'booked')
  assert.equal(r.status === 'booked' && r.receiptError, 'Beleg nicht gefunden — nicht angehängt')
  assert.equal(posted.length, 1)
})

test('D15: a private guess needs no Beleg; moved by the owner to a business Steuerkonto it does (an unreadable purpose guessed private); so does a row the owner filled in', async () => {
  let db = setup({ lines: [aiLine('l-priv', PRIVATE)] })
  assert.equal((await book(db, ['l-priv']))[0].status, 'booked')
  assert.deepEqual(posted[0].amounts.map(a => [a.costaccount, a.purchasetaxaccount, a.deductibility_amount_percent]), [[13, 23, '0.00']])
  posted = []
  db = setup({ lines: [aiLine('l-priv', PRIVATE, { review: { override: { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20' } } })] })
  assert.ok(isError((await book(db, ['l-priv']))[0], 'receipt_required'))
  // Never asked: the owner's own accounts on a business Steuerkonto, no Beleg
  const hand = { override: { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20', title: 'Muster Verlag Juni' } }
  db = setup({ lines: [aiLine('l-hand', null, { review: hand })] })
  assert.ok(isError((await book(db, ['l-hand']))[0], 'receipt_required'))
  db = setup({ lines: [aiLine('l-hand', null, { review: { ...hand, no_receipt: true } })] })
  assert.equal((await book(db, ['l-hand']))[0].status, 'booked')
  assert.equal(posted.length, 1)
})

test('D15: a fixed rule’s row is exempt only on the Steuerkonto the rule set — an own transfer moved onto a business Steuerkonto needs its Beleg', async () => {
  const OWN_TEXT = 'Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 Konrad Testmann|Privat'
  let db = setup({ lines: [bankLine('l-own', OWN_TEXT, -500)] })
  let [r] = await book(db, ['l-own'])
  assert.equal(r.status, 'booked')
  assert.deepEqual(posted.map(p => p.amounts.map(a => a.costaccount)), [[13]])
  posted = []
  const moved = { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20', title: 'Muster Verlag Juni' }
  db = setup({ lines: [bankLine('l-own', OWN_TEXT, -500, { review: { override: moved } })] })
  ;[r] = await book(db, ['l-own'])
  assert.ok(isError(r, 'receipt_required'), JSON.stringify(r))
  assert.equal(posted.length, 0)
  // „ohne Beleg“ books it
  db = setup({ lines: [bankLine('l-own', OWN_TEXT, -500, { review: { override: moved, no_receipt: true } })] })
  assert.equal((await book(db, ['l-own']))[0].status, 'booked')
  assert.deepEqual(posted.map(p => p.amounts.map(a => a.costaccount)), [[11]])
})

test('a stored answer that cannot be read: the line is booked as one never asked, and the safety net still holds it', async () => {
  const unreadable = Object.defineProperty({ ...BUSINESS }, 'skip', { enumerable: true, get() { throw new Error('unreadable answer') } })
  const errors: unknown[] = []
  const realError = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    // The owner's business Steuerkonto, no Beleg: refused by the net, not by the answer
    let db = setup({ lines: [aiLine('l-bad', unreadable, { review: { override: { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20', title: 'Muster Verlag Juni' } } })] })
    let [r] = await book(db, ['l-bad'])
    assert.ok(isError(r, 'receipt_required'))
    // With „ohne Beleg“: booked on the owner's accounts, never on the answer's
    db = setup({ lines: [aiLine('l-bad', unreadable, { review: { override: { cost_account_id: '14', purchasetax_account_id: '21', tax_percent: '20', title: 'Muster Verlag Juni' }, no_receipt: true } })] })
    ;[r] = await book(db, ['l-bad'])
    assert.equal(r.status, 'booked')
    assert.deepEqual(posted.map(p => [p.title, p.amounts.map(a => a.costaccount)]), [['Muster Verlag Juni', [14]]])
    assert.ok(errors.length > 0)
  } finally {
    console.error = realError
  }
})

test('D20: a Buchungsregel’s row with a fact note is booked as the rule says — notes only, never a refusal', async () => {
  const db = setup({ lines: [bankLine('l-buero', 'Abbuchung Lastschrift|MUSTER BUERO Miete Juni', -300)] })
  const [r] = await book(db, ['l-buero'])
  assert.equal(r.status, 'booked')
  // The owner's own UID is never booked as the supplier's (lib/expenses/row-defaults.ts)
  assert.deepEqual(posted.map(p => [p.amounts.map(a => [a.costaccount, a.purchasetaxaccount]), (p as { vatin?: string }).vatin]), [[[[12, 21]], '']])
})

// Decision D22: the Finanzamt, the Sozialversicherung and rent need no Beleg (lib/expenses/ai-answer.ts
// belegFree) — the booking asks the same, whatever the page showed. Made-up texts in easybank's shapes.
test('D22: the booking takes the SVS, the Finanzamt and rent not paid by card without a Beleg — and still refuses a purchase without one', async () => {
  const svsAnswer = { ...BUSINESS, cost_account_id: 15, purchasetax_account_id: 23, tax_percent: 0, title: 'Sozialversicherung 2/2026', category: 'SVS', requires_invoice: false }
  const aiOn = (id: string, text: string, answer: Record<string, unknown>, o: Partial<BankLine> = {}): BankLine => {
    const line = bankLine(id, text, -480, o)
    return { ...line, ai_answer: { kind: 'expense', model: 'claude-opus-5-5', at: '2026-11-20T08:00:00Z', answer, error: null, inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)) } }
  }
  const svs = aiOn('l-svs', 'Abbuchung SEPA-Lastschrift OG/900003001|Vorschreib. 2. Quartal 2026 KV PV|BKAUATWWXXX AT000000000000000031|Sozialvers.Anstalt d. Selbstaendige', svsAnswer)
  // Claude saying a Beleg is needed changes nothing: the payee decides
  const svsAsks = aiOn('l-svs2', 'Abbuchung SEPA-Lastschrift OG/900003016|Vorschreib. 2. Quartal 2026 UV|BKAUATWWXXX AT000000000000000031|Sozialvers.Anstalt d. Selbstaendige', { ...svsAnswer, requires_invoice: true })
  const fa = aiOn('l-fa', 'Abbuchung Onlinebanking BG/900003002|AT000000000000000041 Wien 3/6/7/11/15 Schwechat Gerasd|2604/06+48210U', { ...svsAnswer, cost_account_id: 16, title: 'Umsatzsteuer 04–06/2026', category: 'Finanzamt' })
  // Rent without a Buchungsregel, the owner's own entry, by Dauerauftrag
  const rent = bankLine('l-rent2', 'Abbuchung Dauerauftrag BG/000000123|BKAUATWWXXX AT000000000000000045 Muster Vermieter|Miete für Büro', -480, {
    review: { override: { cost_account_id: '12', purchasetax_account_id: '21', tax_percent: '20', title: 'Miete Büro 06/2026' } },
  })
  for (const line of [svs, svsAsks, fa, rent]) {
    posted = []
    const db = setup({ lines: [line] })
    const [r] = await book(db, [line.id])
    assert.equal(r.status, 'booked', `${line.id}: ${JSON.stringify(r)}`)
    assert.equal(posted.length, 1)
  }
  assert.deepEqual(posted[0].amounts.map(a => [a.costaccount, a.purchasetaxaccount, a.bankaccount, a.amount]), [[12, 21, 41, '480.00']])
  // A Beleg the owner attached anyway is still attached, after the post as a Buchungsregel's
  posted = []
  const withBeleg = { ...svs, receipt_path: 'l-svs/beleg.pdf', receipt_name: 'beleg.pdf' }
  let db = setup({ lines: [withBeleg] })
  const [attached] = await book(db, ['l-svs'], SETTINGS, { loadReceipt: async () => PDF })
  assert.ok(attached.status === 'booked' && attached.receiptError === null, JSON.stringify(attached))
  assert.deepEqual([posted.length, attachments()], [1, 1])
  // Rent by card on „Miete und Pacht“ (gear hired in a shop): refused without its Beleg
  posted = []
  const card = bankLine('l-card', 'Bezahlung Karte MC/900003007|POS 120,00 0001 K002 12.06. 10:15|MUSTER VERLEIH WIEN', -120, {
    review: { override: { cost_account_id: '12', purchasetax_account_id: '21', tax_percent: '20', title: 'Verleih Juni' } },
  })
  db = setup({ lines: [card] })
  assert.ok(isError((await book(db, ['l-card']))[0], 'receipt_required'))
  // A purchase without a Beleg: refused as before
  db = setup({ lines: [aiLine('l-ai', BUSINESS)] })
  assert.ok(isError((await book(db, ['l-ai']))[0], 'receipt_required'))
  assert.equal(posted.length, 0)
})

// D24: an IG Erwerb the owner filled in (made-up supplier UID), its Beleg uploaded by hand and read
const IG_REVIEW = { override: { cost_account_id: '11', purchasetax_account_id: '22', tax_percent: '20', vatin: 'IE0000000W', country: 'IE' } }
const handRead = (path: string, date: string | null) => ({
  at: '2026-06-20T08:00:00Z', chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand' as const,
  hand: {
    path, sha256: 'e'.repeat(64), at: '2026-06-20T08:00:00Z', via: 'upload' as const, pages: 1, text: 'Invoice INV-0042',
    read: { amount: 49.9, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: 'INV-0042', date, vatin: 'IE0000000W', document_type: 'invoice' },
    unread: null,
  },
})
const igLine = (date: string | null) => aiLine('l-ig', null, {
  review: IG_REVIEW, receipt_path: 'l-ig/hand-0001-beleg.pdf', receipt_name: 'beleg.pdf', receipt_search: handRead('l-ig/hand-0001-beleg.pdf', date) as unknown as BankLine['receipt_search'],
})

test('D24: an IG Erwerb is posted once, with its Lieferdatum — the invoice date read from its Beleg by hand, else the Buchungsdatum; nothing healed', async () => {
  let db = setup({ lines: [igLine('2026-06-02')] })
  let [r] = await book(db, ['l-ig'], SETTINGS, { loadReceipt: async () => PDF })
  assert.ok(r.status === 'booked')
  assert.deepEqual(r.status === 'booked' && r.corrections, [])
  assert.equal(log.filter(l => l === 'http POST bookings/').length, 1)
  assert.deepEqual([posted[0].amounts[0].purchasetaxaccount, (posted[0] as { date_invoice?: string }).date_invoice, (posted[0] as { date_delivery?: string }).date_delivery], [22, '2026-06-02', '2026-06-02'])
  assert.equal(attachments(), 1)
  // Without an invoice date: the Buchungsdatum
  posted = []
  log = []
  db = setup({ lines: [igLine(null)] })
  ;[r] = await book(db, ['l-ig'], SETTINGS, { loadReceipt: async () => PDF })
  assert.ok(r.status === 'booked')
  assert.equal((posted[0] as { date_delivery?: string }).date_delivery, '2026-06-15')
})

test('D24: the heal stays for any other account Bookamat asks for a Lieferdatum', async () => {
  const db = setup({ lines: [RENT], posts: [{ non_field_errors: ['Date delivery is required because of the selected purchasetax account.'] }, 'ok'] })
  const [r] = await book(db, ['l-rent'])
  assert.ok(r.status === 'booked')
  assert.deepEqual(r.status === 'booked' && r.corrections, ['Lieferdatum fehlte — Zahlungsdatum 2026-06-15 eingesetzt, bitte prüfen'])
  assert.equal((posted[0] as { date_delivery?: string }).date_delivery, '2026-06-15')
})

test('D24: a booking approved with the fingerprint of before (no Lieferdatum) is refused as changed, never booked otherwise', async () => {
  const db = setup({ lines: [igLine('2026-06-02')] })
  const [dry] = await book(db, ['l-ig'], SETTINGS, { dryRun: true, loadReceipt: async () => PDF })
  assert.ok(dry.status === 'dry_run')
  const payload = dry.status === 'dry_run' ? dry.payload : null
  assert.equal(payload?.date_delivery, '2026-06-02')
  const before = payloadFingerprint({ ...payload!, date_delivery: null })
  const [r] = await bookLines(setup({ lines: [igLine('2026-06-02')] }).client, SETTINGS, [{ id: 'l-ig', fingerprint: before }], { pinned: true, heal: false, loadReceipt: async () => PDF })
  assert.ok(isError(r, 'changed'))
  assert.equal(posted.length, 0)
})

test('D24 review: a refused post healed, then no time for the second: nothing sent, the journal cleared — sent again (D24), the line is booked, not left „unconfirmed“', async () => {
  const refusal = { non_field_errors: ['Date delivery is required because of the selected purchasetax account.'] }
  const db = setup({ lines: [RENT], posts: [refusal, 'ok'] })
  // The refused post takes the run's time: 5 s go by while Bookamat answers it
  const standIn = globalThis.fetch
  const realNow = Date.now
  let spent = 0
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const res = await standIn(input, init)
    if (init?.method === 'POST' && String(input).endsWith('/bookings/')) spent = 5_000
    return res
  }) as typeof fetch
  Date.now = () => realNow() + spent
  try {
    const [r] = await book(db, ['l-rent'], SETTINGS, { deadline: Date.now() + 10_000 })
    assert.ok(isError(r, 'timeout'))
    assert.equal(posted.length, 0)
    assert.equal(log.filter(l => l === 'http POST bookings/').length, 1)
    // The journal written before the post is cleared: the line has no open attempt
    const writes = journalWrites(db)
    assert.equal(writes.length, 2)
    assert.ok(writes[0] && (writes[0] as BankLinePending).booking_id === null)
    assert.equal(writes[1], null)
  } finally {
    Date.now = realNow
  }
})
