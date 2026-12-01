import './owner'
// „KI fragen“ for one statement line (PR 9c, lib/expenses/classify.ts classifyLine) against a
// stand-in Supabase, a stand-in Bookamat (GET only) and a stand-in classifier: what is read once
// and given to Claude, what is kept and where, the refusals, `auto` before the switch-over and
// once only, a dry run that writes nothing, a failure that never replaces a usable answer, a
// credit, and Bookmatic's getRecentBookings. Made-up accounts, names, IBANs, stamps and
// credentials only.
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import { classifyLine, readRecentBookings, ClassifyError, CLASSIFY_TEXT, type ClassifyDeps, type ClassifyLineResult, type ClassifySettings } from '../classify'
import { aiInputsHash, lineAiInputs } from '../ai-answer'
import { pastYearWindow } from '../duplicates'
import { credentialsOf } from '@/lib/bookamat'
import type { ExpenseClassifierInput } from '../classifier'
import type { IncomeClassifierInput } from '../income-classifier'
import type { AiCallOptions } from '../ai-call'
import type { MatchedIncomeTransaction, MatchedTransaction } from '../types'
import type { BankLine, BankLineAiAnswer, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const LINE_ID = '33333333-3333-4333-8333-333333333333'
const NOW = '2026-11-20T08:00:00Z'
const HINTS = [{ prefix: 'PAYPAL *MUSTER', name: 'Muster Verlag GmbH', country: 'DE' }]
const SETTINGS = {
  id: 's1', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at',
  owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: ['AT990000000000000777'], expenses_from: '2026-01-01',
  vendor_hints: HINTS,
} as unknown as ClassifySettings

const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Miete und Pacht', tax_account: 'Vorsteuer Inland',
  bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true, created_at: NOW, updated_at: NOW, ...o,
})
const RULES = [
  rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['HAUSMANN PETER'] }),
  rule({ id: 'r-tel-a', name: 'Telefon Büro', match_strings: ['MUSTER TELEKOM'] }),
  rule({ id: 'r-tel-b', name: 'Telefon Studio', match_strings: ['MUSTER TELEKOM'] }),
]

const DEBIT_TEXT = 'Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Verlag GmbH|Abo Juni'
const CREDIT_TEXT = 'Gutschrift Überweisung FE/900002044|BKAUATWWXXX AT000000000000000044 Muster Studio GmbH|Projekt Juni'
const bankLine = (o: Partial<BankLine> = {}, text = DEBIT_TEXT, amount = -49.9, iban = OWN): BankLine => ({
  id: LINE_ID, line_key: 'key-c1', cells: [iban, text, '15.06.2026', '15.06.2026', amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: iban, booked_on: '2026-06-15', value_on: null, amount, currency: 'EUR', counterparty: '', bank_text: text, fee: null,
  status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null, ai_answer: null,
  bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
})
const RECEIPT_TEXT = 'Muster Verlag GmbH, Wien\nRechnung 910000000777\nNetto 41,58 EUR\nUSt 20 % 8,32 EUR\nGesamt 49,90 EUR'
const WITH_RECEIPT: Partial<BankLine> = {
  receipt_path: `${LINE_ID}/gmail-0000aaaa-sha-v1-Rechnung.pdf`, receipt_name: 'Rechnung.pdf',
  receipt_search: {
    at: NOW, chosen: { message_id: 'msg-v1', part_id: '1', file_name: 'Rechnung.pdf', subject: 'Rechnung', from: 'rechnung@muster.example', date: null, sha256: 'sha-v1', via: { kind: 'keyword', name: 'Muster Verlag' } },
    check: 'amount', read: { amount: 49.9, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: '910000000777', date: '2026-06-10', vatin: 'ATU99999999', document_type: 'invoice' },
    text: RECEIPT_TEXT, note: null, plain_note: null, candidates: [], failed: [],
  },
}

const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const ANSWER = {
  cost_account_id: 11, purchasetax_account_id: 21, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1, country: '',
  supplier_region: 'AT', vatin: '', foreign_vat: false, title: 'Muster Verlag – Juni 2026', category: 'Software', reasoning: 'Abo.',
  requires_invoice: true, uncertain: SURE, skip: false,
}
const INCOME = {
  revenue_account_id: 32, vat_account_id: 25, vat_percent: 20, country: '', vatin: '', title: 'Muster Studio – Projekt Juni',
  category: 'Dienstleistung', reasoning: 'Kundenzahlung.', certainty: 'hoch', uncertain: { account: false, vat: false }, skip: false,
}

// Bookamat's lists for every year asked (made-up ids), and its bookings of the 12 months
const ACCOUNTS: Record<string, unknown[]> = {
  'preferences/costaccounts/?group=2': [
    { id: 11, name: 'Lizenzgebühren', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 23, name: 'Keine Vorsteuer' }] },
    { id: 12, name: 'Miete und Pacht', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
  ],
  'preferences/costaccounts/?group=1': [{ id: 32, name: 'Einnahmen', group: '1', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }, { id: 24, name: 'Keine Umsatzsteuer' }] }],
  'preferences/purchasetaxaccounts/': [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00'] }, { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
    { id: 24, name: 'Keine Umsatzsteuer', group: '1' }, { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] },
  ],
  'preferences/bankaccounts/': [{ id: 40, name: 'Geschäftskonto - Musterbank' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}
const pastBooking = (k: number, group = '2') => ({ id: 9100 + k, title: `Vergangen ${k}`, date: '2026-05-02', amounts: [{ group, costaccount: { id: 11, name: 'Lizenzgebühren' }, purchasetaxaccount: { id: 21, name: 'Vorsteuer Inland' }, tax_percent: '20.00' }] })

type World = {
  line: BankLine
  documents?: { type: string; number: string }[]
  payments?: { import_ref: string }[]
  // the update finds the line no longer open, or with a booking attempt
  changed?: boolean
  // Bookamat: its lists fail; its bookings fail; how many bookings each year has
  accountsFail?: boolean
  bookingsFail?: boolean
  perYear?: Record<number, number>
}

const realFetch = globalThis.fetch
let http: { method: string; year: number; path: string }[] = []
beforeEach(() => { http = [] })
afterEach(() => { globalThis.fetch = realFetch })

function setup(world: World) {
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'select') return { data: hasFilter(op, 'eq', 'id', world.line.id) ? world.line : null }
    if (op.table === 'booking_rules') return { data: RULES }
    if (op.table === 'documents') return { data: world.documents ?? [] }
    if (op.table === 'payments') return { data: (world.payments ?? []).filter(p => hasFilter(op, 'eq', 'import_ref', p.import_ref)) }
    if (op.table === 'bank_lines' && op.action === 'update') return { data: world.changed ? [] : [{ id: world.line.id }] }
    return {}
  })
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const m = /^https:\/\/www\.bookamat\.com\/api\/v1\/at\/(\d{4})\/(.*)$/.exec(url)
    if (!m) throw new Error(`unexpected request ${url}`)
    const method = init?.method ?? 'GET'
    const year = Number(m[1])
    const path = m[2]
    http.push({ method, year, path })
    if (method !== 'GET') throw new Error(`Bookamat written: ${method} ${path}`)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    for (const [prefix, list] of Object.entries(ACCOUNTS)) {
      if (path.startsWith(prefix)) return world.accountsFail ? json({ detail: 'Wartung' }, 503) : json({ results: list, next: null })
    }
    if (path.startsWith('bookings/?date_from=')) {
      if (world.bookingsFail) return json({ detail: 'Wartung' }, 500)
      const limit = Number(/limit=(\d+)/.exec(path)![1])
      const n = Math.min(limit, world.perYear?.[year] ?? limit)
      return json({ results: Array.from({ length: n }, (_, k) => pastBooking(k, k % 3 ? '2' : '1')), next: null })
    }
    throw new Error(`unexpected request ${method} ${url}`)
  }) as typeof fetch
  return db
}

// A stand-in classifier: what each call was given, and its answer
function claude(o: { expense?: Awaited<ReturnType<ClassifyDeps['expense']>>; income?: Awaited<ReturnType<ClassifyDeps['income']>>; configured?: boolean } = {}) {
  const calls: { kind: 'expense' | 'income'; input: ExpenseClassifierInput | IncomeClassifierInput; opts: AiCallOptions }[] = []
  const deps: ClassifyDeps = {
    configured: () => o.configured ?? true,
    expense: async (input, opts) => { calls.push({ kind: 'expense', input, opts }); return o.expense === undefined ? { suggestion: null, answer: ANSWER as never, model: 'claude-opus-5-5' } : o.expense },
    income: async (input, opts) => {
      calls.push({ kind: 'income', input, opts })
      return o.income ?? { answer: INCOME as never, suggestion: null as never, status: 'unknown', note: null }
    },
  }
  return { deps, calls }
}

const run = (db: ReturnType<typeof setup>, deps: ClassifyDeps, opts: Parameters<typeof classifyLine>[4] = {}, settings = SETTINGS) =>
  classifyLine(db.client, LINE_ID, settings, deps, opts)
const writes = (db: ReturnType<typeof setup>) => db.ops.filter(o => o.action !== 'select')
type Classified = Extract<ClassifyLineResult, { status: 'classified' | 'failed' }>
const classified = (r: ClassifyLineResult): Classified => {
  assert.notEqual(r.status, 'not_classified')
  return r as Classified
}
const stored = (line: BankLine, answer: Record<string, unknown> | null, o: Partial<BankLineAiAnswer> = {}): BankLineAiAnswer => ({
  kind: line.amount < 0 ? 'expense' : 'income', model: 'claude-opus-5-5', at: NOW, answer, error: null,
  inputs: aiInputsHash(lineAiInputs(line, line.amount < 0 ? 'expense' : 'income', 2026, { rules: RULES, hints: HINTS })), ...o,
})

describe('classifyLine — one line asked of Claude, its answer kept', () => {
  test('Claude is given what was read once — the year’s lists, the rules, the hints, the receipt, the examples — and its answer is kept on an open line with no booking attempt', async () => {
    const line = bankLine(WITH_RECEIPT)
    const db = setup({ line })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps, { startedAt: Date.now() }))
    assert.deepEqual([r.status, r.kind, r.dryRun, r.saved], ['classified', 'expense', false, true])
    // One call, with everything the request read
    assert.equal(calls.length, 1)
    const input = calls[0].input as ExpenseClassifierInput
    assert.equal(input.transaction.reference, DEBIT_TEXT)
    assert.deepEqual(input.accounts.cost_accounts.map(a => a.id), [11, 12])
    assert.equal(input.accounts.bank_accounts.find(a => a.id === 41)?.iban, OWN)
    assert.deepEqual(input.vendors?.map(v => v.id), ['r-rent', 'r-tel-a', 'r-tel-b'])
    assert.deepEqual(input.vendorHints, HINTS)
    assert.equal(input.invoiceText, RECEIPT_TEXT)
    assert.deepEqual(input.receipt, { state: 'read', vatin: 'ATU99999999' })
    assert.equal(input.pastBookings?.length, 50)
    assert.ok(calls[0].opts.signal instanceof AbortSignal)
    assert.ok(calls[0].opts.timeoutMs! > 0 && calls[0].opts.timeoutMs! <= 30_000)
    // Bookamat read once, GET only: the year's four lists, and the examples of the 12 months
    // (the newest year had them all)
    assert.ok(http.every(h => h.method === 'GET'))
    const examples = http.filter(h => h.path.startsWith('bookings/'))
    const w = pastYearWindow(new Date().toISOString().slice(0, 10))
    assert.deepEqual(examples.map(h => [h.year, h.path]), [[w.years[0], `bookings/?date_from=${w.from > `${w.years[0]}-01-01` ? w.from : `${w.years[0]}-01-01`}&date_until=${w.until}&limit=50&format=json`]])
    assert.equal(http.filter(h => h.path.startsWith('preferences/')).length, 4)
    assert.ok(http.filter(h => h.path.startsWith('preferences/')).every(h => h.year === 2026))
    // Kept: the answer as it came, with the hash of what it was given, only on an open line with no attempt
    const updates = writes(db)
    assert.equal(updates.length, 1)
    const u = updates[0]
    assert.deepEqual([u.table, u.action, Object.keys(u.values as object)], ['bank_lines', 'update', ['ai_answer']])
    assert.ok(hasFilter(u, 'eq', 'id', LINE_ID) && hasFilter(u, 'eq', 'status', 'open') && hasFilter(u, 'is', 'bookamat_pending', null))
    const kept = (u.values as { ai_answer: BankLineAiAnswer }).ai_answer
    assert.deepEqual(kept, r.answer)
    assert.deepEqual([kept.kind, kept.model, kept.answer, kept.error], ['expense', 'claude-opus-5-5', ANSWER, null])
    assert.equal(kept.inputs, stored(line, null).inputs)
    // The row as the engine builds it with that answer: not outdated, „Prüfen“ (its Beleg is there)
    const row = r.row as MatchedTransaction
    assert.deepEqual([row.status, row.ai_suggested?.source, row.ai_suggested?.cost_account_id, row.title], ['needs_review', 'ai', 11, 'Muster Verlag – Juni 2026'])
    assert.equal(r.ai?.outdated, false)
  })

  test('a dry run asks as above and writes nothing at all', async () => {
    const db = setup({ line: bankLine() })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps, { dryRun: true }))
    assert.deepEqual([r.status, r.dryRun, r.saved, calls.length], ['classified', true, false, 1])
    assert.deepEqual(writes(db), [])
    assert.ok(http.every(h => h.method === 'GET'))
    // Its row shows what Claude said: „Beleg fehlt“ (a business Steuerkonto, no Beleg)
    assert.equal((r.row as MatchedTransaction).status, 'missing_invoice')
    assert.equal((r.row as MatchedTransaction).ai_suggested?.cost_account_id, 11)
  })

  test('a failure never replaces an answer that can be used; with none, it is kept (so `auto` asks again)', async () => {
    const usable = bankLine()
    const withUsable = { ...usable, ai_answer: stored(usable, ANSWER) }
    let db = setup({ line: withUsable })
    let r = classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps))
    assert.deepEqual([r.status, r.saved, r.error], ['failed', false, 'KI-Vorschlag fehlgeschlagen — 529 overloaded'])
    assert.deepEqual(writes(db), [])
    assert.equal((r.row as MatchedTransaction).ai_suggested?.cost_account_id, 11)
    db = setup({ line: bankLine() })
    r = classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps))
    assert.deepEqual([r.status, r.saved], ['failed', true])
    const kept = (writes(db)[0].values as { ai_answer: BankLineAiAnswer }).ai_answer
    assert.deepEqual([kept.answer, kept.error], [null, 'KI-Vorschlag fehlgeschlagen — 529 overloaded'])
    assert.equal((r.row as MatchedTransaction).ai_error, 'KI-Vorschlag fehlgeschlagen — 529 overloaded')
  })

  test('the line changed meanwhile (booked, a booking attempt): nothing kept, a conflict', async () => {
    const db = setup({ line: bankLine(), changed: true })
    await assert.rejects(run(db, claude().deps), (e: unknown) => e instanceof ClassifyError && e.code === 'line_changed' && e.status === 409 && e.message === CLASSIFY_TEXT.changed)
  })

  test('a credit: the income classifier with the year’s lists and 100 past bookings; its answer kept as an income answer, its row „Prüfen“', async () => {
    const line = bankLine({}, CREDIT_TEXT, 480)
    const db = setup({ line })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps))
    assert.deepEqual([r.status, r.kind, calls.map(c => c.kind)], ['classified', 'bank_income', ['income']])
    const input = calls[0].input as IncomeClassifierInput
    assert.deepEqual([input.tx.reference, input.lists?.revenue_accounts?.map(a => a.id), input.examples?.length], [CREDIT_TEXT, [32], 100])
    assert.ok(http.some(h => /limit=100/.test(h.path)))
    const kept = (writes(db)[0].values as { ai_answer: BankLineAiAnswer }).ai_answer
    assert.deepEqual([kept.kind, kept.answer], ['income', INCOME])
    assert.equal(kept.inputs, aiInputsHash(lineAiInputs(line, 'income', 2026, { rules: [], hints: [] })))
    const row = r.row as MatchedIncomeTransaction
    assert.deepEqual([row.status, row.ai_suggested?.revenue_account_id, row.ai_suggested?.uncertain], ['needs_review', 32, []])
  })

  test('examples Bookamat cannot give: Claude is asked without them; its lists it cannot give: nothing is asked (502)', async () => {
    let db = setup({ line: bankLine(), bookingsFail: true })
    const a = claude()
    classified(await run(db, a.deps))
    assert.equal((a.calls[0].input as ExpenseClassifierInput).pastBookings, null)
    db = setup({ line: bankLine(), accountsFail: true })
    const b = claude()
    await assert.rejects(run(db, b.deps), (e: unknown) => e instanceof ClassifyError && e.code === 'accounts' && e.status === 502)
    assert.equal(b.calls.length, 0)
    assert.deepEqual(writes(db), [])
  })
})

describe('classifyLine — refused, nothing asked and nothing written', () => {
  const refused = async (world: World, code: string, status = 409, deps = claude()) => {
    const db = setup(world)
    await assert.rejects(run(db, deps.deps), (e: unknown) => e instanceof ClassifyError && e.code === code && e.status === status, code)
    assert.equal(deps.calls.length, 0, code)
    assert.deepEqual(writes(db), [], code)
  }
  test('booked, skipped, held by a booking attempt (its journal, or a claim still running)', async () => {
    await refused({ line: bankLine({ status: 'booked' }) }, 'line_booked')
    await refused({ line: bankLine({ status: 'skipped' }) }, 'line_skipped')
    await refused({ line: bankLine({ bookamat_pending: { year: 2026, kind: 'expense', booking_id: null, amount: -49.9, date: '2026-06-15', title: 'x', at: NOW } }) }, 'line_pending')
    await refused({ line: bankLine({ bookamat_claim: new Date().toISOString() }) }, 'line_pending')
    // A claim long gone holds nothing
    const db = setup({ line: bankLine({ bookamat_claim: '2026-01-01T00:00:00Z' }) })
    classified(await run(db, claude().deps))
  })
  test('a fixed rule’s line: an own transfer, a card settlement, a refund, a Privateinlage; an anonymous card payment', async () => {
    await refused({ line: bankLine({}, 'Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 Konrad Testmann|Privat', -500) }, 'fixed_rule')
    await refused({ line: bankLine({}, 'Gutschrift Überweisung FE/900002060|BKAUATWWXXX AT000000000000000060 Konrad Testmann|Private Einzahlung', 500) }, 'fixed_rule')
    await refused({ line: bankLine({}, 'Gutschrift Überweisung FE/900002061|BKAUATWWXXX AT000000000000000061 Sozialversicherungsanstalt der Selbständigen|Erstattung', 120) }, 'fixed_rule')
    await refused({ line: bankLine({}, 'Bezahlung Karte MC/900002088|POS 123 K001 12.06. 10:00', -12.4) }, 'anonymous_card')
  })
  test('a Buchungsregel’s line, or rules to choose among, as the row is built', async () => {
    await refused({ line: bankLine({}, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Hausmann Peter|Miete Juni', -700) }, 'rule_row')
    await refused({ line: bankLine({}, 'Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 0626', -49.9) }, 'rule_row')
  })
  test('what Mado never books here: a Mado document’s money, an invoice’s payment, another account, another currency; Claude not set up', async () => {
    await refused({ line: bankLine({}, 'Abbuchung Überweisung OG/900002037|BKAUATWWXXX AT000000000000000037 Muster Kunde GmbH|Gutschrift 202690001', -80), documents: [{ type: 'credit_note', number: '202690001' }] }, 'mado_document')
    await refused({ line: bankLine({}, CREDIT_TEXT, 480), payments: [{ import_ref: 'key-c1' }] }, 'invoice_payment')
    await refused({ line: bankLine({}, DEBIT_TEXT, -49.9, 'AT880000000000000123') }, 'not_bookable')
    await refused({ line: { ...bankLine(), cells: [OWN, DEBIT_TEXT, '15.06.2026', '15.06.2026', '-49,90', 'USD'], currency: 'USD' } }, 'not_bookable')
    await refused({ line: bankLine() }, 'ai_not_configured', 503, claude({ configured: false }))
  })
})

describe('classifyLine — `auto`: from the switch-over date on, once', () => {
  test('nothing before the switch-over date or without one, nor for a line asked before — and says why; a line whose last attempt failed is asked again', async () => {
    const cases: [ClassifySettings, BankLine, string][] = [
      [{ ...SETTINGS, expenses_from: null }, bankLine(), CLASSIFY_TEXT.notSwitched],
      [{ ...SETTINGS, expenses_from: '2026-07-01' }, bankLine(), CLASSIFY_TEXT.beforeSwitch],
      [SETTINGS, { ...bankLine(), ai_answer: stored(bankLine(), ANSWER) }, CLASSIFY_TEXT.askedBefore],
      // Outgrown since: still not by itself („Erneut fragen“ does)
      [SETTINGS, { ...bankLine(), ai_answer: stored(bankLine(), ANSWER, { inputs: 'v1-outgrown' }) }, CLASSIFY_TEXT.askedBefore],
    ]
    for (const [settings, line, reason] of cases) {
      const db = setup({ line })
      const { deps, calls } = claude()
      assert.deepEqual(await run(db, deps, { auto: true }, settings), { status: 'not_classified', reason })
      assert.deepEqual([calls.length, writes(db), http], [0, [], []])
    }
    const failedBefore = { ...bankLine(), ai_answer: stored(bankLine(), null, { error: 'KI-Vorschlag fehlgeschlagen — Zeitüberschreitung' }) }
    const db = setup({ line: failedBefore })
    const r = classified(await run(db, claude().deps, { auto: true }))
    assert.deepEqual([r.status, r.saved], ['classified', true])
    // Asked by the owner, the same lines are asked
    const asked = setup({ line: bankLine() })
    classified(await run(asked, claude().deps, {}, { ...SETTINGS, expenses_from: null }))
  })
})

describe('readRecentBookings — Bookmatic’s getRecentBookings on Mado’s reads', () => {
  test('the 12 months up to today, newest year first, until there are enough; a year Bookamat lacks has none; deleted ones left out; GET only', async () => {
    setup({ line: bankLine(), perYear: { 2027: 20, 2026: 100 } })
    const out = await readRecentBookings(credentialsOf(SETTINGS), 50, '2027-01-05')
    assert.equal(out.length, 50)
    assert.deepEqual(http.map(h => [h.method, h.year, h.path]), [
      ['GET', 2027, 'bookings/?date_from=2027-01-01&date_until=2027-01-05&limit=50&format=json'],
      ['GET', 2026, 'bookings/?date_from=2026-01-05&date_until=2026-12-31&limit=30&format=json'],
    ])
    // A year Bookamat does not have: none, the next is read
    http = []
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      http.push({ method: 'GET', year: Number(/\/at\/(\d{4})\//.exec(url)![1]), path: url })
      if (url.includes('/2027/')) return new Response('{"detail":"Nicht gefunden."}', { status: 404 })
      return new Response(JSON.stringify({ results: [pastBooking(1), { ...pastBooking(2), status: '3' }, { id: 3 }], next: null }), { status: 200 })
    }) as typeof fetch
    const some = await readRecentBookings(credentialsOf(SETTINGS), 50, '2027-01-05')
    assert.deepEqual(some.map(b => b.id), [9101])
    assert.deepEqual(http.map(h => h.year), [2027, 2026])
  })
})
