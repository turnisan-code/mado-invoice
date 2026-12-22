import './owner'
// „KI fragen“ for one statement line (PR 9c, lib/expenses/classify.ts classifyLine) against a
// stand-in Supabase, a stand-in Bookamat (GET only) and a stand-in classifier: what is read once
// and given to Claude, what is kept and where, the refusals, `auto` before the switch-over and
// once only (a failure at most twice again), a dry run that writes nothing and says which examples
// Claude was given, a failure that never replaces a usable answer, one ask at a time (the claim), a
// late ask that never overwrites a newer answer, no ask without the owner's UID, a credit,
// Bookamat's lists and examples reused between asks, and readRecentBookings (read as Bookmatic's
// getRecentBookings reads, but each year's newest first). Made-up accounts, names, IBANs, stamps
// and credentials only.
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import { classifyLine, forgetKeptReads, readRecentBookings, ClassifyError, CLASSIFY_TEXT, READS_REUSE_MS, type ClassifyDeps, type ClassifyLineResult, type ClassifySettings } from '../classify'
import { aiInputsHash, lineAiInputs } from '../ai-answer'
import { DEFAULT_VENDOR_HINTS } from '../vendor-hints'
import { pastYearWindow } from '../duplicates'
import { credentialsOf } from '@/lib/bookamat'
import { setGateClock } from '@/lib/bookamat-gate'
import { expensePromptOf, type ExpenseClassifierInput } from '../classifier'
import { classifyIncome, incomeExamplesBlock, INCOME_LISTS_MISSING, type IncomeClassifierInput } from '../income-classifier'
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
  rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['TESTVERMIETER MAX'] }),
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
    { id: 26, name: 'Steuerkonto Sonderfall', group: '1' },
  ],
  'preferences/bankaccounts/': [{ id: 40, name: 'Geschäftskonto - Musterbank' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}
// Booking k of a year's made-up books, one a day from 2 January (its title says its date): every
// third an income booking
const dayOf = (year: number, k: number) => new Date(Date.UTC(year, 0, 2 + k)).toISOString().slice(0, 10)
const idOf = (year: number, k: number) => 9100 + (year - 2026) * 1000 + k
// Bookings 116 (an expense) and 117 (an income) name a Steuerkonto by another year's id. Only the
// year's list, matched by name, says it is sales side (Bookamat's group; by its name alone it
// would be a Vorsteuerkonto): a debit's prompt leaves 116 out, a credit's teaches 117.
const LISTED_SIDE = { id: 126, name: 'Steuerkonto Sonderfall' }
const pastBooking = (k: number, group = '2', year = 2026) => ({
  id: idOf(year, k), title: `Vergangen ${dayOf(year, k)}`, date: dayOf(year, k),
  amounts: [group === '1'
    ? { group, costaccount: { id: 32, name: 'Einnahmen' }, purchasetaxaccount: k === 117 ? LISTED_SIDE : { id: 25, name: 'Umsatzsteuer Inland' }, tax_percent: '20.00' }
    : { group, costaccount: { id: 11, name: 'Lizenzgebühren' }, purchasetaxaccount: k === 116 ? LISTED_SIDE : { id: 21, name: 'Vorsteuer Inland' }, tax_percent: '20.00' }],
})
// A year's bookings, unless the world says otherwise: more than either kind reads
const BOOKINGS_A_YEAR = 120

type World = {
  line: BankLine
  documents?: { type: string; number: string }[]
  payments?: { import_ref: string }[]
  // the answer's write finds the line no longer open, with a booking attempt, or a newer answer
  changed?: boolean
  // another ask holds the line's claim
  claimHeld?: boolean
  // Bookamat: its lists fail; its bookings fail; how many bookings each year has (BOOKINGS_A_YEAR);
  // the year has no Ertragskonten; the newest booking has a line the prompt cannot read
  accountsFail?: boolean
  bookingsFail?: boolean
  perYear?: Record<number, number>
  noRevenue?: boolean
  unreadable?: boolean
}

const realFetch = globalThis.fetch
let http: { method: string; year: number; path: string }[] = []
beforeEach(() => { http = [] })
afterEach(() => { globalThis.fetch = realFetch })

// A day for the asks whose reads depend on it (Bookamat's bookings of the 12 months up to it): the
// day Bookamat's order was read, or a 3 January. Mado's clock, the ask's start and the Bookamat
// gate's clock (the reads' deadline is measured with it) all say it.
const DEC_14 = Date.parse('2026-12-14T08:00:00Z')
const JAN_3 = Date.parse('2026-01-03T08:00:00Z')
const onDay = (at: number, o: Parameters<typeof classifyLine>[4] = {}) => {
  setGateClock({ now: () => at })
  return { now: () => at, startedAt: at, ...o }
}
afterEach(() => setGateClock(null))

function setup(world: World) {
  // A new stand-in Bookamat: nothing an earlier test read is reused
  forgetKeptReads()
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'select') return { data: hasFilter(op, 'eq', 'id', world.line.id) ? world.line : null }
    if (op.table === 'booking_rules') return { data: RULES }
    if (op.table === 'documents') return { data: world.documents ?? [] }
    if (op.table === 'payments') return { data: (world.payments ?? []).filter(p => hasFilter(op, 'eq', 'import_ref', p.import_ref)) }
    if (op.table === 'bank_lines' && op.action === 'update') {
      const values = op.values as Record<string, unknown>
      // the claim, its release, the answer's write
      if ('ai_claim' in values) return values.ai_claim ? { data: world.claimHeld ? [] : [{ id: world.line.id }] } : {}
      return { data: world.changed ? [] : [{ id: world.line.id }] }
    }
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
      if (!path.startsWith(prefix)) continue
      if (world.accountsFail) return json({ detail: 'Wartung' }, 503)
      return json({ results: world.noRevenue && prefix === 'preferences/costaccounts/?group=1' ? [] : list, next: null })
    }
    if (path.startsWith('bookings/?date_from=')) {
      if (world.bookingsFail) return json({ detail: 'Wartung' }, 500)
      const q = new URLSearchParams(path.slice(path.indexOf('?') + 1))
      const limit = Number(q.get('limit'))
      const [from, until] = [q.get('date_from')!, q.get('date_until')!]
      // As Bookamat: the bookings of the dates asked, the oldest first by date unless asked
      // otherwise (read on 14 Dec 2026)
      const all: unknown[] = Array.from({ length: world.perYear?.[year] ?? BOOKINGS_A_YEAR }, (_, k) => pastBooking(k, k % 3 ? '2' : '1', year))
        .filter(b => b.date >= from && b.date <= until)
      if (world.unreadable) all.push({ id: 9099, title: 'Vergangen kaputt', date: until, amounts: [null] })
      if (q.get('ordering') === '-date,-id') all.reverse()
      else if (q.has('ordering')) throw new Error(`unexpected ordering ${q.get('ordering')}`)
      return json({ results: all.slice(0, limit), next: all.length > limit ? `${url}&page=2` : null })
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
      return o.income ?? { answer: INCOME as never, model: 'claude-opus-5-5', suggestion: null as never, status: 'unknown', note: null }
    },
  }
  return { deps, calls }
}

const run = (db: ReturnType<typeof setup>, deps: ClassifyDeps, opts: Parameters<typeof classifyLine>[4] = {}, settings = SETTINGS) =>
  classifyLine(db.client, LINE_ID, settings, deps, opts)
const writes = (db: ReturnType<typeof setup>) => db.ops.filter(o => o.action !== 'select')
// The writes of the answer (not of the claim)
const answerWrites = (db: ReturnType<typeof setup>) => writes(db).filter(o => 'ai_answer' in (o.values as object))
const keptOf = (db: ReturnType<typeof setup>) => (answerWrites(db)[0].values as { ai_answer: BankLineAiAnswer }).ai_answer
type Classified = Extract<ClassifyLineResult, { status: 'classified' | 'failed' }>
const classified = (r: ClassifyLineResult): Classified => {
  assert.notEqual(r.status, 'not_classified')
  return r as Classified
}
const stored = (line: BankLine, answer: Record<string, unknown> | null, o: Partial<BankLineAiAnswer> = {}): BankLineAiAnswer => ({
  kind: line.amount < 0 ? 'expense' : 'income', model: 'claude-opus-5-5', at: NOW, answer, error: null,
  inputs: aiInputsHash(lineAiInputs(line, line.amount < 0 ? 'expense' : 'income', 2026)), ...o,
})

describe('classifyLine — one line asked of Claude, its answer kept', () => {
  test('Claude is given what was read once — the year’s lists, the rules, the hints, the receipt, the examples — and its answer is kept on an open line with no booking attempt', async () => {
    const line = bankLine(WITH_RECEIPT)
    const db = setup({ line })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps, onDay(DEC_14)))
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
    const w = pastYearWindow('2026-12-14')
    assert.deepEqual(examples.map(h => [h.year, h.path]), [[w.years[0], `bookings/?date_from=${w.from > `${w.years[0]}-01-01` ? w.from : `${w.years[0]}-01-01`}&date_until=${w.until}&limit=50&ordering=-date,-id&format=json`]])
    // … the year's newest 50 (Bookamat's own order is the oldest first)
    assert.deepEqual(input.pastBookings?.map(b => b.id), Array.from({ length: 50 }, (_, i) => idOf(w.years[0], BOOKINGS_A_YEAR - 1 - i)))
    // Only a dry run says which examples Claude was given
    assert.ok(!('examples' in r))
    assert.equal(http.filter(h => h.path.startsWith('preferences/')).length, 4)
    assert.ok(http.filter(h => h.path.startsWith('preferences/')).every(h => h.year === 2026))
    // Kept: the answer as it came, with the hash of what it was given, only on an open line with no
    // attempt, under the ask's claim, over no answer (the line had none) — claimed first, released last
    const updates = writes(db)
    assert.deepEqual(updates.map(o => Object.keys(o.values as object)), [['ai_claim'], ['ai_answer'], ['ai_claim']])
    const [claim, u, release] = updates
    const claimedAt = (claim.values as { ai_claim: string }).ai_claim
    assert.ok(hasFilter(claim, 'eq', 'id', LINE_ID) && hasFilter(claim, 'eq', 'status', 'open') && hasFilter(claim, 'is', 'bookamat_pending', null))
    assert.ok(claim.filters.some(f => f[0] === 'or' && /^ai_claim\.is\.null,ai_claim\.lt\."/.test(String(f[1]))))
    // … only while the line still has the answer the ask loaded (none): a second tab asks Claude for nothing
    assert.ok(hasFilter(claim, 'is', 'ai_answer', null))
    assert.deepEqual([u.table, u.action, Object.keys(u.values as object)], ['bank_lines', 'update', ['ai_answer']])
    assert.ok(hasFilter(u, 'eq', 'id', LINE_ID) && hasFilter(u, 'eq', 'status', 'open') && hasFilter(u, 'is', 'bookamat_pending', null))
    assert.ok(hasFilter(u, 'eq', 'ai_claim', claimedAt) && hasFilter(u, 'is', 'ai_answer', null))
    assert.deepEqual([(release.values as { ai_claim: unknown }).ai_claim, hasFilter(release, 'eq', 'ai_claim', claimedAt)], [null, true])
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
    assert.deepEqual(answerWrites(db), [])
    assert.equal((r.row as MatchedTransaction).ai_suggested?.cost_account_id, 11)
    db = setup({ line: bankLine() })
    r = classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps))
    assert.deepEqual([r.status, r.saved], ['failed', true])
    const kept = keptOf(db)
    // the first failure of the line
    assert.deepEqual([kept.answer, kept.error, kept.attempts], [null, 'KI-Vorschlag fehlgeschlagen — 529 overloaded', 1])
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
    const kept = keptOf(db)
    assert.deepEqual([kept.kind, kept.answer], ['income', INCOME])
    // D25 review: the model that answered (here a refusal fallback's), as for an expense
    assert.equal(kept.model, 'claude-opus-5-5')
    assert.equal(kept.inputs, aiInputsHash(lineAiInputs(line, 'income', 2026)))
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

describe('classifyLine — a „Probelauf“ says which examples Claude was given', () => {
  const dry = (at: number) => onDay(at, { dryRun: true })
  // The past bookings a prompt teaches, by the dates in their made-up titles
  const taughtIn = (prompt: string) => {
    const dates = [...prompt.matchAll(/^- "Vergangen (\d{4}-\d{2}-\d{2})" →/gm)].map(m => m[1]).sort()
    return { taught: dates.length, from: dates[0] ?? null, until: dates.at(-1) ?? null }
  }
  const expenseTaught = (input: unknown) => {
    const prompt = expensePromptOf(input as ExpenseClassifierInput)
    return taughtIn([...prompt.system, prompt.user].join('\n'))
  }
  const examplesRead = () => http.filter(h => h.path.startsWith('bookings/')).map(h => [h.year, h.path])

  test('a debit: the year’s newest 50 read, the expense bookings among them taught — as many and as dated as the prompt teaches them', async () => {
    const db = setup({ line: bankLine() })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps, dry(DEC_14)))
    assert.deepEqual(examplesRead(), [[2026, 'bookings/?date_from=2026-01-01&date_until=2026-12-14&limit=50&ordering=-date,-id&format=json']])
    // The newest 50 are k 119 … 70. Every third is an income booking and is not taught; nor is
    // 116, whose Steuerkonto is sales side by the year's list
    assert.deepEqual(expenseTaught(calls[0].input), { taught: 33, from: dayOf(2026, 70), until: dayOf(2026, 119) })
    assert.deepEqual(r.examples, { read: 50, ...expenseTaught(calls[0].input) })
    assert.deepEqual(writes(db), [])
  })

  test('3 January: the new year’s few bookings, then the old year’s newest — both years taught as the prompt teaches them', async () => {
    const db = setup({ line: bankLine() })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps, dry(JAN_3)))
    assert.deepEqual(examplesRead(), [
      [2026, 'bookings/?date_from=2026-01-01&date_until=2026-01-03&limit=50&ordering=-date,-id&format=json'],
      [2025, 'bookings/?date_from=2025-01-03&date_until=2025-12-31&limit=48&ordering=-date,-id&format=json'],
    ])
    // 2026's 2 (k 1 taught, k 0 an income booking), then 2025's newest 48: k 119 … 72, 31 of them
    // taught (16 are income bookings, 116 is on a sales-side Steuerkonto)
    assert.deepEqual(expenseTaught(calls[0].input), { taught: 32, from: dayOf(2025, 73), until: dayOf(2026, 1) })
    assert.deepEqual(r.examples, { read: 50, ...expenseTaught(calls[0].input) })
  })

  test('a credit: 100 read, the first 10 income bookings among them taught — as the prompt teaches them', async () => {
    const db = setup({ line: bankLine({}, CREDIT_TEXT, 480) })
    const { deps, calls } = claude()
    const r = classified(await run(db, deps, dry(DEC_14)))
    const input = calls[0].input as IncomeClassifierInput
    const taught = taughtIn(incomeExamplesBlock({ lists: input.lists, examples: input.examples }))
    // The newest income bookings: k 117, 114, … 90. 117 among them: its Steuerkonto is sales side
    // by the year's list
    assert.deepEqual(taught, { taught: 10, from: dayOf(2026, 90), until: dayOf(2026, 117) })
    assert.deepEqual(r.examples, { read: 100, ...taught })
  })

  test('a failed answer still says which examples Claude was given', async () => {
    const db = setup({ line: bankLine() })
    const r = classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps, dry(DEC_14)))
    assert.deepEqual([r.status, r.examples], ['failed', { read: 50, taught: 33, from: dayOf(2026, 70), until: dayOf(2026, 119) }])
    assert.deepEqual(writes(db), [])
  })

  test('none given: none taught has no dates; a credit without Ertragskonten is not asked, so none taught', async () => {
    let db = setup({ line: bankLine(), perYear: { 2026: 0, 2025: 0 } })
    let r = classified(await run(db, claude().deps, dry(DEC_14)))
    assert.deepEqual(r.examples, { read: 0, taught: 0, from: null, until: null })
    // The real income classifier, which stops before it asks
    db = setup({ line: bankLine({}, CREDIT_TEXT, 480), noRevenue: true })
    const notAsked = { create: () => { throw new Error('Claude asked') } } as unknown as Parameters<typeof classifyIncome>[2]
    const deps: ClassifyDeps = { ...claude().deps, income: (input, opts) => classifyIncome(input, opts, notAsked) }
    r = classified(await run(db, deps, dry(DEC_14)))
    assert.deepEqual([r.status, r.error, r.examples], ['failed', INCOME_LISTS_MISSING, { read: 100, taught: 0, from: null, until: null }])
    assert.deepEqual(writes(db), [])
  })

  test('examples Bookamat cannot give, or the prompt cannot read: null, and the dry run still answers', async () => {
    let db = setup({ line: bankLine(), bookingsFail: true })
    let r = classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps, dry(DEC_14)))
    assert.deepEqual([r.status, r.examples], ['failed', null])
    db = setup({ line: bankLine(), unreadable: true })
    const { deps, calls } = claude()
    r = classified(await run(db, deps, dry(DEC_14)))
    assert.equal(r.examples, null)
    // The real prompt cannot read them either: the classifier's ask fails on them
    assert.throws(() => expensePromptOf(calls[0].input as ExpenseClassifierInput), TypeError)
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
    await refused({ line: bankLine({}, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juni', -700) }, 'rule_row')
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

describe('classifyLine — one ask at a time, never over a newer answer (review)', () => {
  test('another ask holds the line: 409 ai_in_progress, nothing asked, nothing kept', async () => {
    const db = setup({ line: bankLine(), claimHeld: true })
    const { deps, calls } = claude()
    await assert.rejects(run(db, deps), (e: unknown) => e instanceof ClassifyError && e.code === 'ai_in_progress' && e.status === 409 && e.message === CLASSIFY_TEXT.inProgress)
    assert.equal(calls.length, 0)
    assert.deepEqual(answerWrites(db), [])
    // the claim was tried on an open line with no booking attempt, nothing released
    assert.deepEqual(writes(db).map(o => (o.values as { ai_claim?: unknown }).ai_claim !== null), [true])
    assert.ok(!http.some(h => h.path.startsWith('bookings/')))
  })
  test('the claim not taken because the line changed meanwhile (booked, or another ask answered it): line_changed, Claude not asked', async () => {
    const line = bankLine()
    const answered = { kind: 'expense', model: 'claude-opus-5-5', at: NOW, inputs: 'v3-0', answer: {}, error: null }
    for (const meanwhile of [{ status: 'booked', bookamat_pending: null, ai_answer: null }, { status: 'open', bookamat_pending: null, ai_answer: answered }]) {
      const db = fakeSupabase((op: Op) => {
        if (op.table === 'bank_lines' && op.action === 'select') return { data: op.columns === 'status, bookamat_pending, ai_answer' ? meanwhile : line }
        if (op.table === 'booking_rules') return { data: RULES }
        if (op.table === 'bank_lines' && op.action === 'update') return { data: [] }
        return {}
      })
      setup({ line })
      const c = claude()
      await assert.rejects(classifyLine(db.client, LINE_ID, SETTINGS, c.deps), (e: unknown) => e instanceof ClassifyError && e.code === 'line_changed', meanwhile.status)
      assert.equal(c.calls.length, 0)
      // The claim asked for the answer the ask loaded (none)
      const claim = db.ops.find(o => o.table === 'bank_lines' && o.action === 'update' && (o.values as { ai_claim?: unknown }).ai_claim)
      assert.ok(claim && hasFilter(claim, 'is', 'ai_answer', null))
    }
  })
  test('the claim is released however the ask ends: an answer, a failure, Claude throwing', async () => {
    const released = (db: ReturnType<typeof setup>) => writes(db).filter(o => (o.values as { ai_claim?: unknown }).ai_claim === null)
    let db = setup({ line: bankLine() })
    classified(await run(db, claude().deps))
    assert.equal(released(db).length, 1)
    db = setup({ line: bankLine() })
    classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps))
    assert.equal(released(db).length, 1)
    db = setup({ line: bankLine() })
    const throwing: ClassifyDeps = { ...claude().deps, expense: async () => { throw new Error('stand-in failed') } }
    await assert.rejects(run(db, throwing), /stand-in failed/)
    assert.deepEqual([answerWrites(db).length, released(db).length], [0, 1])
    const claimedAt = (writes(db)[0].values as { ai_claim: string }).ai_claim
    assert.ok(hasFilter(released(db)[0], 'eq', 'ai_claim', claimedAt))
  })
  test('the answer is written only over the answer the ask loaded: a newer one meanwhile — line_changed, nothing overwritten', async () => {
    const failedLine = { ...bankLine(), ai_answer: stored(bankLine(), null, { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', at: '2026-11-19T07:00:00Z' }) }
    let db = setup({ line: failedLine })
    classified(await run(db, claude().deps))
    const [write] = answerWrites(db)
    assert.ok(hasFilter(write, 'eq', 'ai_answer->>at', '2026-11-19T07:00:00Z'))
    assert.ok(!hasFilter(write, 'is', 'ai_answer'))
    db = setup({ line: failedLine, changed: true })
    await assert.rejects(run(db, claude().deps), (e: unknown) => e instanceof ClassifyError && e.code === 'line_changed' && e.status === 409)
  })
})

describe('classifyLine — failures in a row, and `auto` at most twice again (review)', () => {
  const failed = (attempts?: number) => ({ ...bankLine(), ai_answer: stored(bankLine(), null, { error: 'KI-Vorschlag fehlgeschlagen — Zeitüberschreitung', ...(attempts ? { attempts } : {}) }) })
  test('a failure counts the failures before it: none — 1, a failure kept without a count — 2, two — 3', async () => {
    for (const [line, attempts] of [[bankLine(), 1], [failed(), 2], [failed(2), 3]] as const) {
      const db = setup({ line })
      classified(await run(db, claude({ expense: { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' } }).deps))
      assert.equal(keptOf(db).attempts, attempts)
    }
    // an answer that can be used carries no count
    const db = setup({ line: failed(2) })
    classified(await run(db, claude().deps))
    assert.equal(keptOf(db).attempts, undefined)
  })
  test('`auto` asks a line whose asks failed once or twice; after three only „Erneut fragen“ asks it', async () => {
    for (const line of [failed(), failed(2)]) {
      const db = setup({ line })
      const { deps, calls } = claude()
      classified(await run(db, deps, { auto: true }))
      assert.equal(calls.length, 1)
    }
    http = []
    let db = setup({ line: failed(3) })
    let c = claude()
    assert.deepEqual(await run(db, c.deps, { auto: true }), { status: 'not_classified', reason: CLASSIFY_TEXT.failedTooOften })
    assert.deepEqual([c.calls.length, writes(db), http], [0, [], []])
    db = setup({ line: failed(3) })
    c = claude()
    classified(await run(db, c.deps))
    assert.equal(c.calls.length, 1)
  })
})

describe('classifyLine — the owner’s UID, the vendor hints in effect (review)', () => {
  test('without the owner’s UID nothing is asked, by a click or by `auto`: 409 uid_missing, pointing to Einstellungen', async () => {
    for (const uid_number of ['', '  ', null]) {
      for (const auto of [false, true]) {
        const db = setup({ line: bankLine() })
        const { deps, calls } = claude()
        await assert.rejects(run(db, deps, { auto }, { ...SETTINGS, uid_number } as ClassifySettings),
          (e: unknown) => e instanceof ClassifyError && e.code === 'uid_missing' && e.status === 409 && e.message === CLASSIFY_TEXT.uidMissing)
        assert.deepEqual([calls.length, writes(db), http], [0, [], []])
      }
    }
    assert.match(CLASSIFY_TEXT.uidMissing, /UID-Nummer fehlt in den Einstellungen/)
  })
  test('without hints of the owner’s, Claude and the guards get Bookmatic’s built-in list', async () => {
    const db = setup({ line: bankLine() })
    const { deps, calls } = claude()
    classified(await run(db, deps, {}, { ...SETTINGS, vendor_hints: [] } as ClassifySettings))
    assert.equal((calls[0].input as ExpenseClassifierInput).vendorHints, DEFAULT_VENDOR_HINTS)
  })
})

describe('classifyLine — Bookamat’s lists and examples reused between asks (the owner’s „go easy“)', () => {
  // The stand-in classifier freezes what it was given, all the way down: an ask that changed the
  // shared lists or examples in place would throw
  const deepFreeze = (v: unknown): void => {
    if (!v || typeof v !== 'object' || Object.isFrozen(v)) return
    Object.freeze(v)
    for (const x of Object.values(v)) deepFreeze(x)
  }
  const freezing = () => {
    const c = claude()
    const { expense, income } = c.deps
    c.deps.expense = (input, opts) => { deepFreeze(input.accounts); deepFreeze(input.pastBookings); return expense(input, opts) }
    c.deps.income = (input, opts) => { deepFreeze(input.lists); deepFreeze(input.examples); return income(input, opts) }
    return c
  }
  const listsOf = (c: ReturnType<typeof claude>) =>
    c.calls.map(x => (x.kind === 'expense' ? (x.input as ExpenseClassifierInput).accounts : (x.input as IncomeClassifierInput).lists))
  // Bookamat's reads so far: the lists' years, the examples' limits
  const reads = () => ({
    lists: http.filter(h => h.path.startsWith('preferences/')).map(h => h.year),
    examples: http.filter(h => h.path.startsWith('bookings/')).map(h => Number(/limit=(\d+)/.exec(h.path)![1])),
  })
  const LINES_2026 = [2026, 2026, 2026, 2026]
  const CREDIT_2026 = (): BankLine => bankLine({}, CREDIT_TEXT, 480)
  const DEBIT_2025 = (): BankLine => bankLine({ cells: [OWN, DEBIT_TEXT, '15.06.2025', '15.06.2025', '-49,90', 'EUR'], booked_on: '2025-06-15' })

  test('a run of asks — by itself, a click, a dry run, a credit — reads the year’s four lists once and the examples once per kind, all GET; none changes them', async () => {
    const world: World = { line: bankLine() }
    const db = setup(world)
    const c = freezing()
    classified(await run(db, c.deps, onDay(DEC_14, { auto: true })))
    classified(await run(db, c.deps, onDay(DEC_14)))
    classified(await run(db, c.deps, onDay(DEC_14, { dryRun: true })))
    world.line = CREDIT_2026()
    classified(await run(db, c.deps, onDay(DEC_14)))
    assert.deepEqual(c.calls.map(x => x.kind), ['expense', 'expense', 'expense', 'income'])
    assert.deepEqual(reads(), { lists: LINES_2026, examples: [50, 100] })
    assert.ok(http.every(h => h.method === 'GET'))
    // The very lists of the first ask, every time; the debits' examples too
    const lists = listsOf(c)
    assert.ok(lists.every(l => l === lists[0]))
    const past = c.calls.filter(x => x.kind === 'expense').map(x => (x.input as ExpenseClassifierInput).pastBookings)
    assert.ok(past[0]?.length === 50 && past.every(p => p === past[0]))
    assert.equal((c.calls[3].input as IncomeClassifierInput).examples?.length, 100)
  })

  test('asks at the same moment share one read', async () => {
    const db = setup({ line: bankLine() })
    const c = claude()
    await Promise.all([run(db, c.deps, onDay(DEC_14)), run(db, c.deps, onDay(DEC_14))])
    assert.equal(c.calls.length, 2)
    assert.deepEqual(reads(), { lists: LINES_2026, examples: [50] })
  })

  test('a read that failed is not kept: the next ask reads again', async () => {
    const world: World = { line: bankLine(), accountsFail: true, bookingsFail: true }
    const db = setup(world)
    const c = claude()
    await assert.rejects(run(db, c.deps, onDay(DEC_14)), (e: unknown) => e instanceof ClassifyError && e.code === 'accounts' && e.status === 502)
    assert.equal(c.calls.length, 0)
    // The lists read again; the examples fail: Claude is asked without them
    world.accountsFail = false
    let before = reads()
    classified(await run(db, c.deps, onDay(DEC_14)))
    assert.deepEqual(reads().lists.slice(before.lists.length), LINES_2026)
    assert.equal((c.calls[0].input as ExpenseClassifierInput).pastBookings, null)
    // The lists kept, the examples read again
    world.bookingsFail = false
    before = reads()
    classified(await run(db, c.deps, onDay(DEC_14)))
    assert.deepEqual([reads().lists.length, reads().examples.slice(before.examples.length)], [before.lists.length, [50]])
    assert.equal((c.calls[1].input as ExpenseClassifierInput).pastBookings?.length, 50)
  })

  test('after 10 minutes they are read again, and a line of another year reads that year’s lists', async () => {
    const world: World = { line: bankLine() }
    const db = setup(world)
    const c = claude()
    const t0 = Date.now()
    classified(await run(db, c.deps, { now: () => t0 }))
    classified(await run(db, c.deps, { now: () => t0 + READS_REUSE_MS - 1 }))
    assert.deepEqual(reads().lists, LINES_2026)
    classified(await run(db, c.deps, { now: () => t0 + READS_REUSE_MS }))
    assert.deepEqual(reads().lists, [...LINES_2026, ...LINES_2026])
    world.line = DEBIT_2025()
    classified(await run(db, c.deps, { now: () => t0 + READS_REUSE_MS }))
    assert.deepEqual(reads().lists, [...LINES_2026, ...LINES_2026, 2025, 2025, 2025, 2025])
    const lists = listsOf(c)
    assert.ok(lists[0] === lists[1] && lists[1] !== lists[2] && lists[2] !== lists[3])
  })
})

describe('readRecentBookings — read as Bookmatic’s getRecentBookings reads, but each year’s newest first', () => {
  test('the 12 months up to today, newest year first, until there are enough; a year Bookamat lacks has none; deleted ones left out; GET only', async () => {
    setup({ line: bankLine(), perYear: { 2026: 100 } })
    const out = await readRecentBookings(credentialsOf(SETTINGS), 50, '2027-01-05')
    assert.equal(out.length, 50)
    assert.deepEqual(http.map(h => [h.method, h.year, h.path]), [
      ['GET', 2027, 'bookings/?date_from=2027-01-01&date_until=2027-01-05&limit=50&ordering=-date,-id&format=json'],
      ['GET', 2026, 'bookings/?date_from=2026-01-05&date_until=2026-12-31&limit=46&ordering=-date,-id&format=json'],
    ])
    // Each year's newest first: 2027's 4 so far (2 to 5 January), then 2026's newest 46 — not the
    // year's first ones, which Bookamat lists first unless asked (read on 14 Dec 2026)
    assert.deepEqual(out.map(b => b.id), [
      ...Array.from({ length: 4 }, (_, i) => idOf(2027, 3 - i)),
      ...Array.from({ length: 46 }, (_, i) => idOf(2026, 99 - i)),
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
