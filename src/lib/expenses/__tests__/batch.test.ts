import './owner'
// Claude's batches of statement lines (9d, lib/expenses/batch.ts) against a stand-in Supabase and a
// stand-in Bookamat: a line is prepared only when the page ticks it by itself (the owner's answer to
// Q2: „Bereit“ only) and the booking's dry run takes it — each refusal said, nothing claimed,
// written or posted —; what the approval card shows; and the page's rules, moved from
// src/components/bank/ExpenseLines.tsx to lib/expenses/line-state.ts, unchanged and the same for
// the page and the batch. Made-up accounts, names, IBANs, amounts and credentials only.
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeSupabase, selected, type Op } from '@/lib/__tests__/fake-supabase'
import { resetGate } from '@/lib/bookamat-gate'
import { bookLines, EntryError, LINE_TEXT, type LineSettings } from '../book'
import { cutIbans, lineHold, pageHold, prepareBatch, purposeOf, readBatchState, type BatchLine } from '../batch'
import { analyseStored, type LineView } from '../statement'
import { fieldUnsure, lineOnPage, openUnsure, receiptUnsure, UNSURE_FIELDS, wholeUnsure, type UnsureField } from '../line-state'
import { payloadFingerprint } from '../fingerprint'
import { aiInputsHash, lineAiInputs } from '../ai-answer'
import { MAX_BOOK } from '../limits'
import { parseReview } from '../review'
import { isOpenRuleChoice, ownerSetRuleFields, pickRule } from '../rule-match'
import { bookingDateOf, payDay } from '../booking-dates'
import { statementBankAccountId } from '../bank-account'
import { buildExpenseBookingPayload, buildIncomeBookingPayload, payloadContext } from '../booking-payload'
import { blockingProblems, validatePayload, type BookingProblem } from '../booking-validation'
import { aiAskable, aiSuggestionOf, receiptAttached, receiptNet } from '../ai-page'
import type { BankLine, BankLineAiAnswer, BankLineReview, BookingRule } from '@/types'
import type { BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction, UncertainPart } from '../types'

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
const TEL_A = '00000000-0000-4000-8000-00000000000a'
const TEL_B = '00000000-0000-4000-8000-00000000000b'
const RULES = [
  rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['TESTVERMIETER MAX'] }),
  // Two rules that fit alike: the owner picks one (a review keeps a rule by its UUID)
  rule({ id: TEL_A, name: 'Telefon Büro', match_strings: ['MUSTER TELEKOM'], cost_account: 'Internet' }),
  rule({ id: TEL_B, name: 'Telefon Studio', match_strings: ['MUSTER TELEKOM'], cost_account: 'Internet' }),
  rule({ id: 'r-soft', name: 'Software Abo', match_strings: ['MUSTER SOFTWARE'], cost_account: 'Lizenzgebühren', skip_receipt: false, updated_at: '2026-11-18T00:00:00Z' }),
  // A rule that stores the owner's own UID (D20 says so on its row: „Prüfen“)
  rule({ id: 'r-buero', name: 'Büro Wien', match_strings: ['MUSTER BUERO'], vatin: 'ATU12345675' }),
]

const bankLine = (id: string, text: string, amount: number, o: Partial<BankLine> = {}, iban = OWN): BankLine => ({
  id, line_key: `key-${id}`, cells: [iban, text, '15.06.2026', '15.06.2026', amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: iban, booked_on: '2026-06-15', value_on: '2026-06-15', amount, currency: 'EUR', counterparty: '', bank_text: text, fee: null,
  status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null, bookamat_claim: null, bookamat_pending: null,
  created_at: '2026-11-17T00:00:00Z', updated_at: `2026-11-20T08:00:00.${id.length.toString().padStart(3, '0')}Z`, ...o,
})
const withBeleg = (l: BankLine): BankLine => ({ ...l, receipt_path: `${l.id}/Rechnung.pdf`, receipt_name: 'Rechnung.pdf' })

const RENT = bankLine('l-rent', 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juni', -700)
const SOFT = bankLine('l-soft', 'Bezahlung Karte MC/900002086|MUSTER SOFTWARE DUBLIN', -29.99)
const TEL = bankLine('l-tel', 'Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 0626', -49.9)
const SHOP = bankLine('l-shop', 'Bezahlung Karte MC/900002087|Musterladen Wien', -12.4)
const OWN_TRANSFER = bankLine('l-own', 'Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 Konrad Testmann|Privat', -500)
const BUERO = bankLine('l-buero', 'Abbuchung Lastschrift|MUSTER BUERO Miete Juni', -300)
const CREDIT = bankLine('l-in', 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar', 840,
  { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } })
const booking = (id: number, title: string, amount: string, group = '2', date = '2026-06-15') => ({ id, title, date, amounts: [{ group, amount, tax_percent: '20.00' }] })

// Claude's stored answer on a debit no Buchungsregel books (PR 9c), its inputs as the line has them
const AI_TEXT = 'Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Verlag GmbH|Abo Juni'
const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const BUSINESS = {
  cost_account_id: 11, purchasetax_account_id: 21, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1, country: '',
  supplier_region: 'AT', vatin: '', foreign_vat: false, title: 'Muster Verlag – Juni 2026', category: 'Software', reasoning: 'Abo.',
  requires_invoice: true, uncertain: SURE, skip: false,
}
const PRIVATE = { ...BUSINESS, cost_account_id: 13, purchasetax_account_id: 23, tax_percent: 0, title: 'Privatentnahme', category: 'Privatentnahme', requires_invoice: false, uncertain: { ...SURE, private: true, ba: true } }
function aiLine(id: string, answer: Record<string, unknown>, o: Partial<BankLine> = {}): BankLine {
  const line = bankLine(id, AI_TEXT, -49.9, o)
  const stored: BankLineAiAnswer = { kind: 'expense', model: 'test-model', at: '2026-11-20T08:00:00Z', answer, error: null, inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)) }
  return { ...line, ai_answer: stored }
}

const ACCOUNTS: Record<string, unknown[]> = {
  'preferences/costaccounts/?group=2': [
    { id: 11, name: 'Lizenzgebühren', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 22, name: 'IG Erwerb von Leistungen' }] },
    { id: 12, name: 'Miete und Pacht', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 14, name: 'Internet', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 13, name: 'Privatentnahmen (allgemein)', group: '2', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
  ],
  'preferences/costaccounts/?group=1': [
    { id: 31, name: 'Privateinlagen (allgemein)', group: '1', deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 32, name: 'Erlöse 20 %', group: '1', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }] },
  ],
  'preferences/purchasetaxaccounts/': [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00'] }, { id: 22, name: 'IG Erwerb von Leistungen', group: '2' },
    { id: 23, name: 'Keine Vorsteuer', group: '2' }, { id: 24, name: 'Keine Umsatzsteuer', group: '1' }, { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] },
  ],
  'preferences/bankaccounts/': [{ id: 40, name: 'Geschäftskonto - Musterbank' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}

type World = {
  lines: BankLine[]
  // Bookamat's bookings in the window, or 'fail' (a 500)
  window?: unknown[] | 'fail'
  documents?: { type: 'invoice' | 'credit_note'; number: string }[]
  // The ledger: bookings Mado recorded, on documents or lines
  recorded?: { year: number; booking_id: string; bank_line_id: string | null; document_id?: string | null; payment_id?: string | null }[]
  // Bookamat at its limit (a 429 „throttled“ with ten minutes to wait) for the year's lists
  limited?: boolean
}

const NOW = Date.parse('2026-12-01T10:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const realFetch = globalThis.fetch
const realWarn = console.warn
const savedEnv = process.env.VERCEL_ENV
let sent: string[] = []
beforeEach(() => { resetGate(); sent = []; process.env.VERCEL_ENV = 'production' })
afterEach(() => {
  globalThis.fetch = realFetch
  console.warn = realWarn
  resetGate()
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
})

const inFilter = (op: Op, column: string) => op.filters.find(f => f[0] === 'in' && f[1] === column)?.[2] as string[] | undefined

function setup(world: World) {
  const db = fakeSupabase((op: Op) => {
    if (op.action !== 'select') return { error: null }
    if (op.table === 'bank_lines') {
      // Only the columns selected: the batch's stamp is what the code reads (updated_at)
      const ids = inFilter(op, 'id')
      if (ids) return { data: selected(op, world.lines.filter(l => ids.includes(l.id))) }
      const status = op.filters.find(f => f[0] === 'eq' && f[1] === 'status')?.[2]
      if (status) return { data: selected(op, world.lines.filter(l => l.status === status)) }
      return { data: selected(op, world.lines) }
    }
    if (op.table === 'booking_rules') return { data: selected(op, RULES) }
    if (op.table === 'documents') return { data: world.documents ?? [] }
    if (op.table === 'payments') return { data: [] }
    if (op.table === 'bookamat_bookings') {
      const recorded = world.recorded ?? []
      const lineIds = inFilter(op, 'bank_line_id')
      if (lineIds) return { data: recorded.filter(r => r.bank_line_id && lineIds.includes(r.bank_line_id)).map(r => ({ ...r, pdf_attached_at: null })) }
      const range = op.filters.find(f => f[0] === 'range') as [string, number, number] | undefined
      return { data: range ? recorded.slice(range[1], range[2] + 1) : recorded }
    }
    return { data: [] }
  })
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(input).replace(/^https:\/\/www\.bookamat\.com\/api\/v1\/at\/\d{4}\//, '')
    sent.push(`${method} ${path.split('?')[0]}`)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (method === 'GET' && path.startsWith('preferences/') && world.limited) {
      return new Response('{"detail": "Request was throttled."}', { status: 429, headers: { 'Retry-After': '600' } })
    }
    for (const [prefix, list] of Object.entries(ACCOUNTS)) if (path.startsWith(prefix)) return json({ results: list, next: null })
    if (method === 'GET' && path.startsWith('bookings/?date_from=')) {
      if (world.window === 'fail') return new Response('{"detail":"Server error"}', { status: 500 })
      return json({ results: world.window ?? [], next: null })
    }
    throw new Error(`unexpected request ${method} ${String(input)}`)
  }) as typeof fetch
  return db
}

const prepare = (world: World, ids: string[], opts: Parameters<typeof prepareBatch>[3] = {}, settings: LineSettings = SETTINGS) => {
  const db = setup(world)
  return { db, run: prepareBatch(db.client, settings, ids, { now: NOW, ...opts }) }
}
const nothingWritten = (db: ReturnType<typeof setup>) => {
  assert.deepEqual(db.ops.filter(o => o.action !== 'select').map(o => `${o.table} ${o.action}`), [])
  assert.deepEqual(sent.filter(s => !s.startsWith('GET ')), [])
}
const refused = (l: BatchLine | undefined) => (l && !l.ok ? l : null)
const codeOf = (l: BatchLine | undefined) => refused(l)?.code ?? (l?.ok ? 'ok' : 'missing')

// The page as it reads the statement (lib/expenses/statement.ts analyseStored), each line as it
// shows it with nothing typed and not saved
async function pageOf(lines: BankLine[], world: Omit<World, 'lines'> = {}) {
  const db = setup({ ...world, lines })
  const view = await analyseStored(db.client, SETTINGS, lines)
  const shown = view.lines.map(v => lineOnPage(v, v.line.review ?? {}, year => view.accounts[year] ?? null, year => `Konten ${year} fehlen`))
  return { view, shown, byId: new Map(shown.map(p => [p.v.line.id, p])) }
}

const PENDING = { year: 2026, kind: 'expense' as const, booking_id: null, amount: -700, date: '2026-06-15', title: 'Studio Miete 06/2026', at: '2026-06-20T10:00:00Z' }
// RENT under another id (and line key), as a second line of the same payee
const rentAs = (id: string, o: Partial<BankLine> = {}) => ({ ...RENT, id, line_key: `key-${id}`, ...o })
const soft2 = withBeleg({ ...SOFT, id: 'l-soft2', line_key: 'key-l-soft2' })
const shopFilled = { ...SHOP, id: 'l-shop2', line_key: 'key-l-shop2', review: { override: { cost_account_id: '14', purchasetax_account_id: '21', tax_percent: '20', title: 'Musterladen' }, no_receipt: true } }
// The lines the page shows in all its states
const VARIED: BankLine[] = [
  RENT, SOFT, soft2, TEL, withBeleg({ ...TEL, id: 'l-tel2', line_key: 'key-l-tel2', review: { rule_id: TEL_B } }), SHOP, shopFilled,
  OWN_TRANSFER, BUERO, aiLine('l-ai', BUSINESS), withBeleg(aiLine('l-ai2', BUSINESS)), aiLine('l-priv', PRIVATE),
  aiLine('l-ai3', BUSINESS, { review: { no_receipt: true } }),
  rentAs('l-booked', { status: 'booked' }), rentAs('l-skip', { status: 'skipped' }), rentAs('l-pending', { bookamat_pending: PENDING }),
  rentAs('l-country', { review: { override: { country: 'uk' } } }),
  // A review as the server would no longer store it: the page books nothing from it
  rentAs('l-invalid', { review: { note: 'alt' } as BankLineReview }),
  bankLine('l-gs', 'Abbuchung Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|GS-209906002', -120),
  bankLine('l-old', 'Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 1225', -49.9, { booked_on: '2025-12-20', cells: [OWN, 'Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 1225', '20.12.2025', '20.12.2025', '-49,90', 'EUR'] }),
  bankLine('l-usd', 'Bezahlung Karte MC/900002088|MUSTER SOFTWARE USA', -19.99, { currency: 'USD', cells: [OWN, 'Bezahlung Karte MC/900002088|MUSTER SOFTWARE USA', '15.06.2026', '15.06.2026', '-19,99', 'USD'] }),
  CREDIT,
]
const VARIED_WORLD: Omit<World, 'lines'> = { documents: [{ type: 'credit_note', number: 'GS-209906002' }] }

describe('9d: a batch takes only what the page ticks by itself and the booking takes', () => {
  test('a Buchungsregel\'s line „Bereit“: the booking „N buchen“ would post, as the approval card shows it; nothing claimed, written or posted', async () => {
    const { db, run } = prepare({ lines: [RENT] }, ['l-rent'])
    const batch = await run
    assert.deepEqual([batch.ready, batch.refusedForNow], [true, null])
    const [line] = batch.lines
    assert.ok(line.ok)
    nothingWritten(db)
    // The booking's dry run and the page build the same booking: the fingerprint „N buchen“ sends
    const [dry] = await bookLines(setup({ lines: [RENT] }).client, SETTINGS, [{ id: 'l-rent' }], { dryRun: true })
    assert.equal(dry.status === 'dry_run' && payloadFingerprint(dry.payload), line.fingerprint)
    const page = await pageOf([RENT])
    assert.equal(payloadFingerprint(page.byId.get('l-rent')!.payload), line.fingerprint)
    assert.equal(page.byId.get('l-rent')!.ticked, true)
    // Each amount line by its accounts' names and ids; the bank's text without its IBANs
    assert.deepEqual(line.preview, {
      date: '2026-06-15', payee: page.byId.get('l-rent')!.row.transaction.counterparty, amount: -700,
      purpose: 'Abbuchung Dauerauftrag BG/900002045 | Testvermieter Max | Miete Juni',
      title: 'Studio Miete 06/2026', bookingDate: '2026-06-15', invoiceDate: null, deliveryDate: null,
      description: dry.status === 'dry_run' ? dry.payload.description : '',
      amounts: [{
        amount: '700.00', costAccount: { id: 12, name: 'Miete und Pacht' }, taxAccount: { id: 21, name: 'Vorsteuer Inland' },
        bankAccount: { id: 41, name: 'Geschäftskonto - Easybank' }, rate: '20.00', baAmount: '100.00', baTax: '100.00',
      }],
      country: '', vatin: '', source: { kind: 'rule', id: 'r-rent', name: 'Studio Miete' }, beleg: { state: 'not_needed' }, acknowledged: [], notes: [],
    })
    assert.ok(!line.preview.purpose.includes('AT000000000000000002'))
  })

  test('each line the page does not tick by itself is refused with its state; so is what the dry run refuses, Claude\'s suggestion, and a credit', async () => {
    const { db, run } = prepare({ lines: VARIED, ...VARIED_WORLD }, VARIED.map(l => l.id))
    const batch = await run
    const got = Object.fromEntries(batch.lines.map(l => [l.id, l.ok ? ['ok'] : [l.code, l.pill ?? null]]))
    assert.deepEqual(got, {
      'l-rent': ['ok'],
      // A Buchungsregel's line without its Beleg: „Beleg fehlt“ — the owner may book it, Claude does not prepare it
      'l-soft': ['not_ready', 'receipt'],
      'l-soft2': ['ok'],
      'l-tel': ['rule_choice', null],
      'l-tel2': ['ok'],
      'l-shop': ['problems', null],
      // Filled in by the owner: „Nicht erkannt“, only the owner ticks it
      'l-shop2': ['not_ready', 'unknown'],
      // A fixed rule's line, and a Buchungsregel's with a fact note (D20): „Prüfen“
      'l-own': ['not_ready', 'review'],
      'l-buero': ['not_ready', 'review'],
      'l-ai': ['receipt_required', null],
      'l-ai2': ['ai_suggestion', 'review'],
      'l-priv': ['ai_suggestion', 'review'],
      'l-ai3': ['ai_suggestion', 'review'],
      'l-booked': ['booked', 'booked'],
      'l-skip': ['skipped', 'skipped'],
      'l-pending': ['pending', 'pending'],
      'l-country': ['ok'],
      'l-invalid': ['invalid_review', 'ready'],
      'l-gs': ['mado_document', 'blocked'],
      'l-old': ['before_switch', null],
      'l-usd': ['currency', null],
      'l-in': ['not_debit', null],
    })
    assert.equal(batch.ready, false)
    nothingWritten(db)
    // In the owner's words
    const reason = (id: string) => refused(batch.lines.find(l => l.id === id))?.reason
    assert.equal(reason('l-soft'), '„Beleg fehlt“ — Claude bereitet nur „Bereit“-Zeilen vor: diese Zeile auf „Kontoauszug“ bearbeiten')
    assert.equal(reason('l-own'), '„Prüfen“ — Claude bereitet nur „Bereit“-Zeilen vor: diese Zeile auf „Kontoauszug“ bearbeiten')
    assert.equal(reason('l-shop2'), '„Nicht erkannt“ — Claude bereitet nur „Bereit“-Zeilen vor: diese Zeile auf „Kontoauszug“ bearbeiten')
    assert.equal(reason('l-ai2'), 'KI-Vorschlag — nur du hakst ihn ab, auf „Kontoauszug“')
    assert.equal(reason('l-ai'), LINE_TEXT.receiptRequired)
    assert.equal(reason('l-old'), LINE_TEXT.beforeSwitch('2026-01-01'))
    assert.match(reason('l-tel') ?? '', /^Mehrere Buchungsregeln passen/)
    assert.match(reason('l-shop') ?? '', /^Nicht gebucht — /)
    assert.match(reason('l-gs') ?? '', /^Nennt GS-209906002 aus Mado/)
    assert.match(reason('l-in') ?? '', /^Eine Gutschrift — Claude bereitet nur Abbuchungen vor/)
    assert.match(reason('l-pending') ?? '', /^Versuch offen/)
  })

  test('what holds a line whatever it shows: another batch, a booking claim younger than three minutes, an ask to Claude in progress, a line not found', async () => {
    const lines = [
      rentAs('l-claimed', { bookamat_claim: ago(60_000) }), rentAs('l-claim-old', { bookamat_claim: ago(4 * 60_000) }),
      rentAs('l-asking', { ai_claim: ago(30_000) }), rentAs('l-ask-old', { ai_claim: ago(2 * 60_000) }), rentAs('l-other'),
    ]
    const { db, run } = prepare({ lines }, [...lines.map(l => l.id), 'l-gone'], { inOtherBatch: new Set(['l-other']) })
    const batch = await run
    assert.deepEqual(batch.lines.map(l => [l.id, codeOf(l)]), [
      ['l-claimed', 'claimed'], ['l-claim-old', 'ok'], ['l-asking', 'asking'], ['l-ask-old', 'ok'], ['l-other', 'in_batch'], ['l-gone', 'not_found'],
    ])
    assert.match(refused(batch.lines[0])?.reason ?? '', /gerade gebucht/)
    assert.match(refused(batch.lines[2])?.reason ?? '', /Claude wird gerade zu dieser Zeile gefragt/)
    assert.match(refused(batch.lines[4])?.reason ?? '', /anderen Stapel/)
    nothingWritten(db)
    // The same rule, line by line
    assert.equal(lineHold({ ...RENT, bookamat_claim: ago(3 * 60_000 - 1) }, NOW)?.code, 'claimed')
    assert.equal(lineHold({ ...RENT, bookamat_claim: ago(3 * 60_000) }, NOW), null)
    assert.equal(lineHold({ ...RENT, ai_claim: ago(90_000 - 1) }, NOW)?.code, 'asking')
    assert.equal(lineHold({ ...RENT, ai_claim: ago(90_000) }, NOW), null)
    assert.equal(lineHold({ ...RENT, bookamat_claim: 'kaputt' }, NOW), null)
    assert.equal(lineHold(CREDIT, NOW)?.code, 'not_debit')
  })

  test('a booking Bookamat has of the payment, certain or possible, is refused with what Bookamat has; set aside with „Trotzdem buchen“ it is prepared and shown', async () => {
    const certain = booking(7001, 'Studio Miete 06/2026', '700.00')
    // The same day and amount under another title: possibly this payment
    const possible = booking(7002, 'Sonstiges', '700.00')
    let batch = await prepare({ lines: [RENT], window: [certain] }, ['l-rent']).run
    assert.deepEqual([codeOf(batch.lines[0]), refused(batch.lines[0])?.pill], ['duplicate', 'duplicate'])
    const said = refused(batch.lines[0])?.reason ?? ''
    assert.ok(said.startsWith('Bereits gebucht: Bookamat hat „Studio Miete 06/2026“ vom 15.06.2026 über ') && said.includes('(#7001)'), said)
    batch = await prepare({ lines: [RENT], window: [possible] }, ['l-rent']).run
    assert.deepEqual([codeOf(batch.lines[0]), refused(batch.lines[0])?.pill], ['possible_duplicate', 'possible'])
    assert.match(refused(batch.lines[0])?.reason ?? '', /^Möglicherweise gebucht: Bookamat hat „Sonstiges“ vom 15\.06\.2026 .*\(#7002\)/)
    // The page shows them so
    assert.equal((await pageOf([RENT], { window: [certain] })).byId.get('l-rent')!.pill, 'duplicate')
    assert.equal((await pageOf([RENT], { window: [possible] })).byId.get('l-rent')!.pill, 'possible')
    // … and so is the certain one, when it is on another Zahlungsmittelkonto
    const cash = { ...certain, amounts: certain.amounts.map(a => ({ ...a, bankaccount: { id: 43, name: 'Barzahlung' } })) }
    batch = await prepare({ lines: [RENT], window: [cash] }, ['l-rent']).run
    assert.equal(codeOf(batch.lines[0]), 'possible_duplicate')
    assert.equal((await pageOf([RENT], { window: [cash] })).byId.get('l-rent')!.pill, 'possible')
    // … or a line just like it was skipped, perhaps because it is booked
    const twin = rentAs('l-twin', { status: 'skipped' })
    batch = await prepare({ lines: [RENT, twin], window: [certain] }, ['l-rent']).run
    assert.equal(codeOf(batch.lines[0]), 'possible_duplicate')
    assert.equal((await pageOf([RENT, twin], { window: [certain] })).byId.get('l-rent')!.pill, 'possible')
    // Set aside: prepared, the booking set aside shown as Bookamat has it, or by its id alone
    const acked = rentAs('l-acked', { review: { ack_duplicate_ids: [7001, 7099] } })
    const { db, run } = prepare({ lines: [acked], window: [certain] }, ['l-acked'])
    const [line] = (await run).lines
    assert.ok(line.ok)
    assert.deepEqual(line.preview.acknowledged, [
      { id: 7001, title: 'Studio Miete 06/2026', date: '2026-06-15', amount: 700 },
      { id: 7099, title: null, date: null, amount: null },
    ])
    nothingWritten(db)
  })

  test('Mado\'s money, the switch-over, a check that cannot run, Bookamat at its limit: refused, nothing written', async () => {
    // Bookamat's booking of the payment recorded on a Mado document
    let batch = await prepare({ lines: [RENT], window: [booking(8001, 'RN-209906001 – Agentur Beispiel GmbH', '700.00')], recorded: [{ year: 2026, booking_id: '8001', bank_line_id: null, document_id: 'd1' }] }, ['l-rent']).run
    assert.equal(codeOf(batch.lines[0]), 'mado_booking')
    batch = await prepare({ lines: [RENT] }, ['l-rent'], {}, { ...SETTINGS, expenses_from: null }).run
    assert.deepEqual([codeOf(batch.lines[0]), refused(batch.lines[0])?.reason], ['not_switched', LINE_TEXT.notSwitched])
    batch = await prepare({ lines: [RENT] }, ['l-rent'], {}, { ...SETTINGS, expenses_from: '2026-07-01' }).run
    assert.equal(codeOf(batch.lines[0]), 'before_switch')
    batch = await prepare({ lines: [RENT], window: 'fail' }, ['l-rent']).run
    assert.equal(codeOf(batch.lines[0]), 'duplicate_check_failed')
    assert.equal(batch.refusedForNow, null)
    // At its limit: said in Bookamat's words, to try again later
    console.warn = () => {}
    const { db, run } = prepare({ lines: [RENT], limited: true }, ['l-rent'])
    batch = await run
    assert.equal(codeOf(batch.lines[0]), 'rate_limited')
    assert.equal(batch.refusedForNow, 'rate_limited')
    assert.match(refused(batch.lines[0])?.reason ?? '', /^Konten von Bookamat 2026 nicht ladbar — nichts gebucht — /)
    nothingWritten(db)
  })

  test('1 to MAX_BOOK different lines: too many, none, or one twice is refused before anything is read', async () => {
    for (const [ids, code] of [[[], 'too_many'], [Array.from({ length: MAX_BOOK + 1 }, (_, i) => `l-${i}`), 'too_many'], [['l-rent', 'l-soft', 'l-rent'], 'repeated']] as const) {
      const { db, run } = prepare({ lines: [RENT, SOFT] }, [...ids])
      await assert.rejects(run, (err: unknown) => err instanceof EntryError && err.code === code, code)
      assert.deepEqual([db.ops.length, sent.length], [0, 0])
    }
    await assert.rejects(prepare({ lines: [RENT] }, ['l-rent', 'l-rent']).run, /Kontozeile l-rent ist doppelt angegeben/)
    // MAX_BOOK is taken
    const batch = await prepare({ lines: [RENT] }, Array.from({ length: MAX_BOOK }, (_, i) => `l-${i}`)).run
    assert.equal(batch.lines.length, MAX_BOOK)
  })

  test('the approval card: the Beleg the booking attaches, a rule the owner picked, the country as posted, „ohne Beleg“', async () => {
    const tel = withBeleg({ ...TEL, review: { rule_id: TEL_B } })
    const noBeleg = rentAs('l-none', { review: { no_receipt: true } })
    const country = rentAs('l-country', { review: { override: { country: 'uk' } } })
    const batch = await prepare({ lines: [soft2, tel, noBeleg, country] }, ['l-soft2', 'l-tel', 'l-none', 'l-country']).run
    const preview = (id: string) => {
      const l = batch.lines.find(x => x.id === id)
      assert.ok(l?.ok, `${id}: ${codeOf(l)}`)
      return l.preview
    }
    assert.deepEqual(preview('l-soft2').beleg, { state: 'attached', name: 'Rechnung.pdf', from: 'hand', required: false })
    assert.deepEqual(preview('l-soft2').source, { kind: 'rule', id: 'r-soft', name: 'Software Abo' })
    assert.deepEqual(preview('l-soft2').amounts.map(a => [a.costAccount, a.taxAccount]), [[{ id: 11, name: 'Lizenzgebühren' }, { id: 21, name: 'Vorsteuer Inland' }]])
    assert.deepEqual(preview('l-tel').source, { kind: 'rule', id: TEL_B, name: 'Telefon Studio', pick: 'owner' })
    assert.equal(preview('l-tel').title.startsWith('Telefon Studio'), true)
    assert.deepEqual(preview('l-none').beleg, { state: 'owner_none' })
    // As Bookamat is sent it (lib/expenses/post-booking.ts corrects the alias before the first post)
    assert.equal(preview('l-country').country, 'GB')
  })

  test('readBatchState reads what prepareBatch kept, from the database alone; a line gone is null', async () => {
    const lines = [RENT, soft2, rentAs('l-booked', { status: 'booked' }), rentAs('l-pending', { bookamat_pending: PENDING })]
    const ids = [...lines.map(l => l.id), 'l-gone']
    const batch = await prepare({ lines }, ids).run
    sent = []
    const db = setup({ lines })
    const state = await readBatchState(db.client, ids)
    assert.deepEqual(state, batch.state)
    assert.deepEqual(sent, [])
    assert.equal(state.lines['l-gone'], null)
    assert.deepEqual(state.lines['l-pending'], { updated_at: lines[3].updated_at, status: 'open', bookamat_pending: PENDING })
    assert.deepEqual(state.rules.find(r => r.id === 'r-soft'), { id: 'r-soft', updated_at: '2026-11-18T00:00:00Z' })
    // A change of the line moves its stamp
    const later = await readBatchState(setup({ lines: [{ ...RENT, updated_at: '2026-11-21T09:00:00Z' }] }).client, ['l-rent'])
    assert.notDeepEqual(later.lines['l-rent'], batch.state.lines['l-rent'])
  })

  test('the bank\'s text on the card: its lines, the account line\'s holder without BIC and IBAN, any other IBAN cut to its last four', () => {
    assert.equal(purposeOf({ reference: 'Abbuchung Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Ref AT611904300234573201 danke' }),
      'Abbuchung Überweisung | Agentur Beispiel GmbH | Ref …3201 danke')
    assert.equal(purposeOf({ reference: 'Bezahlung Karte MC/900002086|MUSTER SOFTWARE DUBLIN' }), 'Bezahlung Karte MC/900002086 | MUSTER SOFTWARE DUBLIN')
    assert.equal(purposeOf({ reference: '' }), '')
    // An IBAN the bank's 57-character lines split is cut whole; one that ends a line keeps the break
    assert.equal(purposeOf({ reference: 'Abbuchung Konto AT6119043002|34573201 Rechnung 12' }), 'Abbuchung Konto …3201 Rechnung 12')
    assert.equal(purposeOf({ reference: 'Abbuchung Konto AT611904300234573201|Miete Juni' }), 'Abbuchung Konto …3201 | Miete Juni')
  })

  test('an IBAN is cut however it is written: in groups of four, in lower case, as one word; ordinary words and references stay (9d review)', () => {
    for (const [text, cut] of [
      ['Umbuchung auf das andere Geschäftskonto AT99 0000 0000 0000 0777.', 'Umbuchung auf das andere Geschäftskonto …0777.'],
      ['Lastschrift von at611904300234573201 laut Text', 'Lastschrift von …3201 laut Text'],
      ['Konto AT000000000000000002 Testvermieter Max', 'Konto …0002 Testvermieter Max'],
      ['GB29 NWBK 6016 1331 9268 19 London', '…6819 London'],
      ['NL91 ABNA 0417 1643 00', '…4300'],
      // As long as the country's IBAN, not the words after it
      ['AT61 1904 3002 3457 3201 Bank Austria', '…3201 Bank Austria'],
      ['KW12 Rechnung 2026 Miete Juni', 'KW12 Rechnung 2026 Miete Juni'],
      ['Rechnung RE12 3456 7890 vom 15.06.', 'Rechnung RE12 3456 7890 vom 15.06.'],
      ['Bezahlung Karte MC/900002086', 'Bezahlung Karte MC/900002086'],
    ]) assert.equal(cutIbans(text), cut, text)
  })
})

describe('9d: the page and the batch read the same rules (lib/expenses/line-state.ts)', () => {
  test('every debit the page ticks by itself is prepared with the page\'s fingerprint; every other is refused, with the state the page shows', async () => {
    const window = [booking(7002, 'Sonstiges', '49.90', '2', '2026-06-16')]
    const { shown } = await pageOf(VARIED, { ...VARIED_WORLD, window })
    const batch = await prepare({ lines: VARIED, ...VARIED_WORLD, window }, VARIED.map(l => l.id)).run
    let ticked = 0
    for (const p of shown) {
      const line = batch.lines.find(l => l.id === p.v.line.id)!
      if (p.v.kind !== 'expense') {
        assert.equal(codeOf(line), 'not_debit')
        continue
      }
      assert.equal(line.ok, p.ticked, `${line.id}: ${codeOf(line)} / ${p.pill}`)
      if (line.ok) {
        ticked++
        assert.equal(line.fingerprint, payloadFingerprint(p.payload), line.id)
      } else if (line.pill) {
        assert.equal(line.pill, p.pill, line.id)
      }
      assert.equal(pageHold(p) === null, p.ticked, line.id)
    }
    assert.ok(ticked >= 4)
  })

  test('the page\'s line, its state and its tick are what the page computed before 9d — for every line, review typed and year\'s lists', async () => {
    const window = [booking(7001, 'Studio Miete 06/2026', '700.00')]
    const { view } = await pageOf(VARIED, { ...VARIED_WORLD, window })
    const typedOf = (v: LineView): BankLineReview[] => [
      v.line.review ?? {}, {}, { no_receipt: true }, { rule_id: TEL_B }, { rule_id: 'r-tel-b' }, { ack_duplicate_ids: [7001] },
      { override: { title: 'Eigener Titel', country: 'uk' } },
      { override: { cost_account_id: '14', purchasetax_account_id: '21', tax_percent: '20' } },
      { override: { cost_account_id: '13', purchasetax_account_id: '23', tax_percent: '0' } },
      { override: { date: '2025-12-31' } },
      { override: { deductibility_amount_percent: '150' } },
      { lines: [{ label: 'A', amount_gross: 400, vat_percent: 20 }, { label: 'B', amount_gross: 300, vat_percent: 10 }] },
      { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } },
    ]
    const t = (key: string, vars: Record<string, unknown> = {}) => `${key} ${JSON.stringify(vars)}`
    const yearsOf = [
      { accounts: view.accounts, accountsErrors: view.accountsErrors },
      { accounts: {}, accountsErrors: { 2026: 'Bookamat 500' } },
      { accounts: {}, accountsErrors: {} },
    ]
    let compared = 0
    for (const { accounts, accountsErrors } of yearsOf) {
      for (const v of view.lines) {
        for (const typed of typedOf(v)) {
          const now = lineOnPage(v, typed, year => (accounts as Record<number, BookamatAccounts>)[year] ?? null,
            year => (accountsErrors as Record<number, string>)[year] ? t('expenses.accountsMissing', { year, error: (accountsErrors as Record<number, string>)[year] }) : t('expenses.yearLoading', { year }))
          // New since (Job 2): none of these lines has a photo, so there is nothing to split and
          // nothing prepared on the phone — the review is the one stored; what waits for one is the page's.
          // None was paid in the first days of a January: nothing to ask about the year before. One set to
          // another year waits to be read again
          const before = pageBefore9d(v, typed, accounts, accountsErrors, t)
          assert.deepEqual(now, {
            ...before, photoSplit: null, photoWaits: false, stored: now.review, prepared: null, fifteen: null, ready: before.pill === 'ready', rereads: before.year !== v.year,
          }, `${v.line.id} ${JSON.stringify(typed)}`)
          compared++
        }
      }
    }
    assert.equal(compared, 3 * VARIED.length * 13)
  })

  test('„Unsicher“ on a field is the editor\'s rule before 9d: while it shows Claude\'s value of a part Claude doubted', () => {
    // The parts each field showed, as the editor passed them before 9d
    const before = {
      expense: { cost_account_id: ['accounts', 'private'], purchasetax_account_id: ['accounts'], tax_percent: ['vat_rate'], deductibility_amount_percent: ['ba'] },
      bank_income: { revenue_account_id: ['accounts'], vat_account_id: ['vat_rate'], vat_percent: ['vat_rate'] },
    }
    assert.deepEqual(UNSURE_FIELDS, before)
    const parts: UncertainPart[][] = [[], ['accounts'], ['private'], ['vat_rate'], ['ba'], ['receipt_needed'], ['accounts', 'vat_rate', 'ba', 'private', 'receipt_needed']]
    const values = [undefined, '', '14', '0']
    let compared = 0
    for (const kind of ['expense', 'bank_income'] as const) {
      for (const [key, shows] of Object.entries(before[kind]) as [string, UncertainPart[]][]) {
        for (const uncertain of parts) {
          for (const ai of [null, { uncertain, certainty: 'hoch' as const }]) {
            for (const value of values) {
              const ov: Record<string, string> = value === undefined ? {} : { [key]: value }
              const p = { ai, unsure: ai?.uncertain ?? [] }
              // ExpenseLines.tsx before 9d
              const claudes = (k: string, emptyIsClaudes = false) => !!p.ai && (ov[k] === undefined || (emptyIsClaudes && ov[k] === ''))
              const unsure = (k: string, ...xs: UncertainPart[]) => claudes(k, !k.endsWith('_account_id')) && xs.some(x => p.unsure.includes(x))
              assert.equal(fieldUnsure(ai, ov, kind, key as UnsureField<typeof kind>), unsure(key, ...shows), `${kind} ${key} ${JSON.stringify(uncertain)} ${value}`)
              compared++
            }
          }
          const ai = { uncertain, certainty: 'hoch' as const }
          assert.equal(receiptUnsure(ai), ai.uncertain.includes('receipt_needed'))
        }
      }
    }
    assert.equal(compared, 7 * 7 * 2 * 4)
    // The whole suggestion: Claude's evidence thin, or a guard doubted it
    assert.equal(wholeUnsure({ uncertain: [], certainty: 'niedrig' }), true)
    assert.equal(wholeUnsure({ uncertain: ['accounts'], certainty: 'hoch' }), false)
    assert.equal(wholeUnsure(null), false)
    assert.equal(receiptUnsure(null), false)
  })

  test('every „Unsicher“ still open on a line: fields showing Claude\'s value (a BA Betrag the account locks aside), the Beleg while its box is shown, none once the owner set them', async () => {
    const doubt = { ...BUSINESS, uncertain: { accounts: true, vat_rate: true, ba: true, receipt_needed: true, private: false } }
    const privDoubt = { ...PRIVATE, uncertain: { ...SURE, ba: true, private: true } }
    const lines = [aiLine('l-doubt', doubt), withBeleg(aiLine('l-doubt2', doubt)), aiLine('l-priv', privDoubt), RENT]
    const { byId } = await pageOf(lines)
    const open = (id: string, typed?: BankLineReview) => {
      const p = byId.get(id)!
      return openUnsure(typed ? { ...p, typed, review: typed } : p)
    }
    // The answer's doubts on the row
    assert.deepEqual([...(byId.get('l-doubt')!.ai?.uncertain ?? [])].sort(), ['accounts', 'ba', 'receipt_needed', 'vat_rate'])
    // A suggestion with any doubt is „Unsicher“ as a whole too (lib/expenses/classifier-answer.ts)
    assert.deepEqual(open('l-doubt'), { fields: ['cost_account_id', 'purchasetax_account_id', 'tax_percent', 'deductibility_amount_percent'], receipt: true, whole: true, any: true })
    // With its Beleg the „ohne Beleg“ box is gone, and its doubt with it
    assert.deepEqual(open('l-doubt2').receipt, false)
    // Set by the owner: not Claude's any more — an account cleared on purpose neither; a rate left empty still is
    assert.deepEqual(open('l-doubt', { override: { cost_account_id: '14', purchasetax_account_id: '', tax_percent: '' } }).fields, ['tax_percent', 'deductibility_amount_percent'])
    // On a private Steuerkonto the BA Betrag is the account's: no doubt shown
    assert.deepEqual(open('l-priv').fields, ['cost_account_id'])
    // None on a Buchungsregel's line
    assert.deepEqual(open('l-rent'), { fields: [], receipt: false, whole: false, any: false })
  })
})

// ─── The page's code before 9d (src/components/bank/ExpenseLines.tsx), kept as it was ───────────

type Row = MatchedTransaction | MatchedIncomeTransaction
function withReview(v: LineView, review: BankLineReview): Row {
  const base = v.row as Row
  if (v.kind !== 'expense') return { ...base, override: review.override ?? {} }
  const row = base as MatchedTransaction
  const picked = review.rule_id && row.rule_choices?.some(r => r.id === review.rule_id) && row.vendor?.id !== review.rule_id
    ? pickRule(row, review.rule_id, 'owner') : row
  return { ...picked, override: review.override ?? {}, booking_lines: review.lines?.length ? review.lines : undefined }
}
function pageBefore9d(v: LineView, typed: BankLineReview, accounts: Record<number, BookamatAccounts>, accountsErrors: Record<number, string>, t: (key: string, vars?: Record<string, unknown>) => string) {
  // What the server will store of it: the preview (and its fingerprint) is built from that; an
  // edit it would refuse is said on the line and keeps the line from being booked
  const stored = parseReview(typed)
  const invalid = !stored
  const review = stored ?? typed
  const row = withReview(v, review)
  const tx = row.transaction
  const engineKind = v.kind === 'expense' ? 'expense' : 'income'
  const ov = (review.override ?? {}) as Record<string, string>
  // The year of the Buchungsdatum as the owner set it. Unlike before 9d the line keeps the accounts it was
  // read with, also where the page has the other year's: its own accounts aren't among those
  const year = Number(bookingDateOf(tx, ov, engineKind).slice(0, 4)) || v.year
  const lists = accounts[v.year] ?? null
  const ctx = { ...payloadContext(lists), csvBankId: statementBankAccountId(lists?.bank_accounts, tx.raw?.col0) }
  const payload = v.kind === 'expense'
    ? buildExpenseBookingPayload(row as MatchedTransaction, ov, ctx)
    : buildIncomeBookingPayload(row as MatchedIncomeTransaction, ov, ctx)
  const problems: BookingProblem[] = lists && year === v.year
    ? validatePayload(payload, engineKind, lists, { ...(v.kind === 'expense' ? { expectedTotal: tx.amount } : {}), year, pay: payDay(tx, engineKind) })
    : [{ message: accountsErrors[year] ? t('expenses.accountsMissing', { year, error: accountsErrors[year] }) : t('expenses.yearLoading', { year }), blocking: true }]
  const acked = new Set(review.ack_duplicate_ids ?? [])
  const dup = row.duplicate_of && !acked.has(row.duplicate_of.id) ? row.duplicate_of : null
  const refund = v.kind === 'bank_income' ? (row as MatchedIncomeTransaction).refund ?? null : null
  const choice = v.kind === 'expense' && isOpenRuleChoice(row as MatchedTransaction) && !ownerSetRuleFields(ov)
  // PR 9c: Claude's suggestion on the row; whether Claude can be asked about the line; D15 (1) as
  // the owner set the line now — the „ohne Beleg“ box shown, the line held without a Beleg
  const ai = aiSuggestionOf(row)
  const askable = aiAskable(v, row)
  const net = v.kind === 'expense' ? receiptNet(row as MatchedTransaction, review, lists, receiptAttached(v)) : { applies: false, required: false }
  const status = (row.duplicate_of ? (row as { own_status?: string }).own_status : row.status) ?? row.status
  const pendingLine = !!v.line.bookamat_pending
  let pill: string
  if (v.line.status === 'booked') pill = 'booked'
  else if (v.line.status === 'skipped') pill = 'skipped'
  else if (pendingLine) pill = 'pending'
  else if (v.madoDocument || refund || v.gate) pill = 'blocked'
  else if (row.duplicate_check_failed) pill = 'failed'
  else if (dup) pill = dup.certain ? 'duplicate' : 'possible'
  else if (choice) pill = 'choice'
  else if (status === 'ready') pill = 'ready'
  else if (status === 'no_invoice' || status === 'missing_invoice' || net.required) pill = 'receipt'
  else if (status === 'needs_review') pill = 'review'
  else pill = 'unknown'
  const blocking = blockingProblems(problems).length > 0
  // A line with an open attempt can be booked again whatever it shows now: the server settles
  // the attempt before anything else
  const bookable = v.line.status === 'open'
    && (pendingLine || (!v.madoDocument && !refund && !v.gate && !invalid && !row.duplicate_check_failed && !dup && !choice && !blocking && !net.required))
  const unsure: readonly UncertainPart[] = ai?.uncertain ?? []
  return { v, typed, review, row, year, lists, payload, problems, dup, refund, choice, pill, bookable, pendingLine, invalid, ai, unsure, askable, net, ticked: pill === 'ready' && bookable }
}

describe('D24: the Lieferdatum up front — the page and the booking build the same', () => {
  test('an IG Erwerb the owner filled in, its Beleg by hand read: the page shows the invoice date as Lieferdatum, and the booking\'s fingerprint is the page\'s', async () => {
    const path = 'l-ig/hand-0001-beleg.pdf'
    const ig = bankLine('l-ig', AI_TEXT, -49.9, {
      review: { override: { cost_account_id: '11', purchasetax_account_id: '22', tax_percent: '20', vatin: 'IE0000000W', country: 'IE' } },
      receipt_path: path, receipt_name: 'beleg.pdf',
      receipt_search: {
        at: '2026-06-20T08:00:00Z', chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand',
        hand: {
          path, sha256: 'e'.repeat(64), at: '2026-06-20T08:00:00Z', via: 'upload', pages: 1, text: 'Invoice INV-0042',
          read: { amount: 49.9, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: 'INV-0042', date: '2026-06-02', vatin: 'IE0000000W', document_type: 'invoice' },
          unread: null,
        },
      } as unknown as BankLine['receipt_search'],
    })
    const page = await pageOf([ig])
    const shown = page.byId.get('l-ig')!
    assert.deepEqual([shown.payload.date_invoice, shown.payload.date_delivery], ['2026-06-02', '2026-06-02'])
    const fingerprint = payloadFingerprint(shown.payload)
    const [dry] = await bookLines(setup({ lines: [ig] }).client, SETTINGS, [{ id: 'l-ig', fingerprint }], { dryRun: true })
    assert.equal(dry.status, 'dry_run')
    assert.equal(dry.status === 'dry_run' && payloadFingerprint(dry.payload), fingerprint)
    assert.equal(dry.status === 'dry_run' && dry.payload.date_delivery, '2026-06-02')
  })
})
