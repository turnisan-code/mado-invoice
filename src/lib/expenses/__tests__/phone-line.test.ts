import './owner'
// Job 2: a card receipt prepared on the phone, on its line: the page, the booking and Claude's batch
// build one and the same booking from what the owner prepared and what they set at the line; what the
// server's checks say of it (a car cost, an asset, a rule that does not fit) keeps the tick away; the
// phone's Steuerkonto wins over Claude's; and nothing is posted without the photo. Against a stand-in
// Supabase and a stand-in Bookamat. Made-up receipts, names, accounts, IBANs and amounts only.
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import { resetGate } from '@/lib/bookamat-gate'
import { bookLines, LINE_TEXT, type LineResult, type LineSettings, type LoadReceipt } from '../book'
import { prepareBatch } from '../batch'
import { analyseStored } from '../statement'
import { lineOnPage, openUnsure } from '../line-state'
import { needsOf, placeOf, say, type PlaceCtx } from '../line-place'
import { payloadFingerprint } from '../fingerprint'
import { receiptChecks } from '../receipt-checks'
import { rateStillOpen } from '../rule-from-row'
import { aiInputsHash, lineAiInputs, NO_RECEIPT } from '../ai-answer'
import { PHOTO_UNREAD_NOTE, SPLIT_OTHER_NOTE } from '../hand-receipt'
import { makeT } from '@/lib/i18n'
import type { MatchedTransaction } from '../types'
import type { BankLine, BankLineHandRead, BankLineReview, BookingRule, PhotoRead, ReceiptEntry } from '@/types'

const OWN = 'AT611904300234573201'
const SETTINGS = {
  id: 's1', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at', bookamat_bank_account_id: 41,
  bookamat_accounts_year: 2026, bookamat_auto_sync: false, owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: [], expenses_from: '2026-01-01',
} as unknown as LineSettings

const VST = { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '13.00', '10.00'] }
const KEINE = { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] }
const cost = (id: number, name: string, o: object = {}) => ({ id, name, group: '2', purchasetaxaccounts: [VST, KEINE], ...o })
const ACCOUNTS: Record<string, unknown[]> = {
  'preferences/costaccounts/?group=2': [
    cost(11, 'Besprechungskosten'), cost(14, 'Büromaterial'), cost(15, 'Lizenzgebühren'), cost(17, 'Reisekosten (Fahrtkosten)'),
    cost(18, 'Betriebs- und Geschäftsausstattung', { inventory: true }),
    cost(16, 'Privatentnahmen (allgemein)', { purchasetaxaccounts: [KEINE], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' }),
  ],
  'preferences/costaccounts/?group=1': [],
  'preferences/purchasetaxaccounts/': [VST, KEINE],
  'preferences/bankaccounts/': [{ id: 41, name: 'Geschäftskonto', iban: OWN }],
}
const rule = (o: Partial<BookingRule> = {}): BookingRule => ({
  id: 'r-wirt', name: 'Wirtshaus', match_strings: ['MUSTERWIRT'], active: true, category: '', email_sender: '', email_body_keywords: [],
  cost_account: 'Besprechungskosten', tax_account: 'Vorsteuer Inland', bank_account: '', tax_percent: 20, ba_amount: 50, ba_tax: 100, country: '', vatin: '',
  title_template: '{vendor} {month_short}', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: false,
  created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-17T00:00:00Z', ...o,
})
const TIED = [rule({ id: 'r-a', name: 'Wirtshaus A' }), rule({ id: 'r-b', name: 'Wirtshaus B', cost_account: 'Büromaterial' })]

// ─── The receipts ────────────────────────────────────────────────────────────────

const FOOD = { percent: 10, gross: 27.5, label: 'Speisen' }
const DRINKS = { percent: 20, gross: 12.5, label: 'Getränke' }
const SHA = 'a'.repeat(64)
const PATH = 'l-1/hand-0000aaaa-foto-karte.jpg'
const photo = (o: Partial<PhotoRead> = {}): PhotoRead => ({
  merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: 4, paid_total: 44, cash_given: null, change: null, payment_words: 'Visa',
  card_slip_only: false, vat_lines: [FOOD, DRINKS].map(r => ({ label: r.label, vat_percent: r.percent, amount_gross: r.gross })), vat_unread: false, ...o,
})
const entry = (o: Partial<ReceiptEntry> = {}): ReceiptEntry => ({
  at: '2026-12-03T21:00:00Z', confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-12-03', currency: 'EUR', bill: 40, tip: 4, paid: 44,
  rates: [FOOD, DRINKS], with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false, ...o,
})
// A shop's receipt at one rate, with its photo
const shop = (gross: number, o: Partial<ReceiptEntry> = {}, p: Partial<PhotoRead> = {}) => ({
  entry: entry({ merchant: 'Musterpapier', bill: gross, tip: null, paid: null, rates: [{ percent: 20, gross, label: '' }], with: '', account: 'Büromaterial', ba_amount: 100, ...o }),
  hand: { photo: photo({ merchant: 'Musterpapier', is_restaurant: false, bill: gross, tip: null, paid_total: null, vat_lines: [{ label: '', vat_percent: 20, amount_gross: gross }], ...p }) },
})

type Made = { entry?: ReceiptEntry | null; hand?: Partial<BankLineHandRead>; at?: string; stamp?: string } & Partial<BankLine>
function lineOf(debit: number, { entry: e = entry(), hand: h = {}, at = 'MUSTERWIRT\\\\WIEN\\1020', stamp = 'POS 2900 D002 03.12. 20:15', ...o }: Made = {}): BankLine {
  const text = `Bezahlung Karte MC/000000700|${stamp}|${at}`
  const amount = -debit
  const hand: BankLineHandRead = {
    path: PATH, sha256: SHA, at: '2026-12-05T08:00:00Z', via: 'drop', pages: null, text: null, unread: null, photo: photo(),
    read: { amount: 44, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-03', vatin: null, document_type: 'receipt' },
    ...(e ? { data: { v: 1, sha256: SHA, not_lines: [], entry: e } } : {}), ...h,
  }
  return {
    id: 'l-1', line_key: 'key-l-1', cells: [OWN, text, '04.12.2026', '04.12.2026', amount.toFixed(2).replace('.', ','), 'EUR'], statement_iban: OWN,
    booked_on: '2026-12-04', value_on: '2026-12-04', amount, currency: 'EUR', counterparty: '', bank_text: text, fee: null, status: 'open', review: {},
    receipt_path: PATH, receipt_name: 'foto-karte.jpg', receipt_gmail: null, bookamat_claim: null, bookamat_pending: null,
    receipt_search: { at: '2026-12-05T08:00:00Z', chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand },
    created_at: '2026-12-05T08:00:00Z', updated_at: '2026-12-05T08:00:00Z', ...o,
  }
}
// Claude's stored answer on the line, as it was asked before the photo's values were known
const answered = (line: BankLine, o: object = {}): BankLine => ({
  ...line, ai_answer: {
    kind: 'expense', model: 'test-model', at: '2026-12-05T09:00:00Z', error: null, inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)),
    answer: {
      cost_account_id: 15, purchasetax_account_id: 21, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1, country: '', supplier_region: 'AT',
      vatin: '', foreign_vat: false, title: 'Software 12/2026', category: 'Software', reasoning: 'Abo.', requires_invoice: true,
      uncertain: { accounts: true, vat_rate: false, ba: false, receipt_needed: false, private: false }, skip: false, ...o,
    },
  },
})

// ─── The page, the booking and the batch ─────────────────────────────────────────

type World = { rules?: BookingRule[]; window?: unknown[]; others?: BankLine[] }
let posted: { title: string; amounts: { costaccount: number; purchasetaxaccount?: number; amount: string; tax_percent: string }[] }[] = []
const realFetch = globalThis.fetch
const savedEnv = process.env.VERCEL_ENV
beforeEach(() => { resetGate(); posted = []; process.env.VERCEL_ENV = 'production' })
afterEach(() => {
  globalThis.fetch = realFetch
  resetGate()
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
})

function setup(line: BankLine, world: World = {}) {
  const lines = [line, ...world.others ?? []]
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'update' && op.returning) return { data: [{ id: line.id, bookamat_pending: null }] }
    if (op.action !== 'select') return { error: null }
    if (op.table === 'bank_lines') {
      if (op.single === 'maybe') return { data: line }
      const ids = op.filters.find(f => f[0] === 'in' && f[1] === 'id')?.[2] as string[] | undefined
      return { data: ids ? lines.filter(l => ids.includes(l.id)) : hasFilter(op, 'eq', 'status', 'open') ? lines : [] }
    }
    return { data: op.table === 'booking_rules' ? world.rules ?? [] : [] }
  })
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const path = String(input).replace(/^https:\/\/www\.bookamat\.com\/api\/v1\/at\/\d{4}\//, '')
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if ((init?.method ?? 'GET') === 'POST') {
      if (path === 'bookings/') posted.push(JSON.parse(String(init?.body)))
      return json({ id: 9000 + posted.length }, 201)
    }
    for (const [prefix, list] of Object.entries(ACCOUNTS)) if (path.startsWith(prefix)) return json({ results: list, next: null })
    if (path.startsWith('bookings/?')) return json({ results: world.window ?? [], count: 0, next: null })
    throw new Error(`unexpected request ${path}`)
  }) as typeof fetch
  return db.client
}

// The line as the page shows it: as the statement answers it, serialised as the route sends it
async function shown(line: BankLine, world: World = {}, typed?: BankLineReview) {
  const view = await analyseStored(setup(line, world), SETTINGS, [line])
  const v = (JSON.parse(JSON.stringify(view.lines)) as typeof view.lines)[0]
  return lineOnPage(v, typed ?? v.line.review ?? {}, year => view.accounts[year] ?? null, year => `Konten ${year} fehlen`)
}
const dry = async (line: BankLine, world: World = {}, fingerprint?: string) =>
  (await bookLines(setup(line, world), SETTINGS, [{ id: line.id, fingerprint }], { dryRun: true }))[0]
const batch = async (line: BankLine, world: World = {}) =>
  (await prepareBatch(setup(line, world), SETTINGS, [line.id], { now: Date.parse('2026-12-10T10:00:00Z') })).lines[0]
const codeOf = (r: LineResult) => (r.status === 'error' ? r.code : r.status)
const amountsOf = (p: Awaited<ReturnType<typeof shown>>) => p.payload.amounts.map(a => `${a.amount} ${Number(a.tax_percent)}% ${a.costaccount}/${a.purchasetaxaccount ?? '-'}`)
const whyOf = (p: Awaited<ReturnType<typeof shown>>) => p.prepared?.holds.map(h => h.why) ?? null

const MEAL = ['27.50 10% 11/21', '12.50 20% 11/21', '4.00 0% 11/23']

describe('one booking from the page, the booking and the batch', () => {
  // The debit, what is prepared, what it books, what holds it; the first is the only kind that is ticked
  const NO_TIP = { entry: entry({ tip: null, paid: null }) }
  const CASES: [string, BankLine, string[], string[]][] = [
    ['the debit as confirmed', lineOf(44), MEAL, []],
    ['a cent off', lineOf(44.01), ['27.51 10% 11/21', ...MEAL.slice(1)], ['cents']],
    ['another tip', lineOf(45), ['45.00 0% 11/23'], ['tip']],
    ['25 % tip', lineOf(50), ['50.00 0% 11/23'], ['tip']],
    ['no tip after all', lineOf(40), MEAL.slice(0, 2), ['tip']],
    ['more than a tip', lineOf(50.01), ['50.01 0% 11/23'], ['amount']],
    ['less than the bill', lineOf(39), ['39.00 0% 11/23'], ['amount']],
    ['no tip entered', lineOf(40, NO_TIP), MEAL.slice(0, 2), []],
    ['no tip entered, one debited', lineOf(45, NO_TIP), ['45.00 0% 11/23'], ['tip']],
    ['a shop', lineOf(18.9, { ...shop(18.9), at: 'MUSTERPAPIER\\\\WIEN\\1070' }), ['18.90 20% 14/21'], []],
    ['a shop, another sum', lineOf(19.9, { ...shop(18.9), at: 'MUSTERPAPIER\\\\WIEN\\1070' }), ['19.90 0% 14/23'], ['amount']],
  ]
  for (const [name, line, amounts, why] of CASES) {
    test(name, async () => {
      const p = await shown(line)
      assert.deepEqual([amountsOf(p), whyOf(p)], [amounts, why])
      assert.deepEqual([p.pill, p.ticked], [why.length ? 'review' : 'ready', !why.length])
      const print = payloadFingerprint(p.payload)
      const booked = await dry(line)
      assert.equal(booked.status === 'dry_run' && payloadFingerprint(booked.payload), print)
      // What the page shows is taken — but not as one line while „So buchen“ is offered
      assert.equal(codeOf(await dry(line, {}, print)), p.photoSplit?.kind === 'offer' ? 'changed' : 'dry_run')
      const b = await batch(line)
      assert.equal(b.ok, !why.length)
      if (b.ok) assert.equal(b.fingerprint, print)
    })
  }
  test('with a Buchungsregel, with rules to choose among, and with an edit at the line: still one', async () => {
    for (const [world, review] of [[{ rules: [rule()] }, {}], [{ rules: TIED }, {}], [{}, { override: { title: 'Mittagessen' } }], [{ rules: TIED }, { rule_id: 'r-b' }]] as [World, BankLineReview][]) {
      const line = lineOf(44, { review })
      const p = await shown(line, world)
      const booked = await dry(line, world, payloadFingerprint(p.payload))
      assert.equal(codeOf(booked), 'dry_run', JSON.stringify([world.rules?.length, review]))
      assert.deepEqual([p.choice, p.ticked], [false, !Object.keys(review).length])
    }
  })
  test('what is stored stays apart from what is shown: no phone value ever reaches the saved review', async () => {
    const line = lineOf(44, { review: { override: { title: 'Mittagessen' } } })
    const p = await shown(line)
    assert.deepEqual([p.typed, p.stored], [line.review, line.review])
    assert.deepEqual([p.review.override?.title, p.review.override?.cost_account_id, p.review.lines?.length], ['Mittagessen', '11', 3])
    assert.deepEqual(whyOf(p), ['edited'])
  })
})

describe('„So buchen“ of a prepared line', () => {
  test('its rates as confirmed and the tip as debited, on Vorsteuerkonten found by their exact titles; tapped, it books', async () => {
    // The entry's food, where the photo was read wrong: what the owner confirmed counts
    const misread = photo({ bill: 41, vat_lines: [{ label: 'Speisen', vat_percent: 10, amount_gross: 28.5 }, { label: 'Getränke', vat_percent: 20, amount_gross: 12.5 }] })
    const line = lineOf(45, { hand: { photo: misread } })
    const p = await shown(line)
    assert.ok(p.photoSplit?.kind === 'offer')
    assert.deepEqual(p.photoSplit.lines.map(l => [l.label, l.vat_percent, l.amount_gross, l.purchasetax_account_id]), [['Speisen', 10, 27.5, 21], ['Getränke', 20, 12.5, 21], ['Trinkgeld', 0, 5, 23]])
    assert.deepEqual([p.bookable, p.ticked], [false, false])
    const tapped = lineOf(45, { hand: { photo: misread }, review: { lines: p.photoSplit.lines, split_from: p.photoSplit.sha256 } })
    const q = await shown(tapped)
    assert.deepEqual([q.photoSplit, q.bookable, q.ticked, amountsOf(q)], [null, true, true, ['27.50 10% 11/21', '12.50 20% 11/21', '5.00 0% 11/23']])
    assert.equal(codeOf(await dry(tapped, {}, payloadFingerprint(q.payload))), 'dry_run')
    // The tap settled the tip: nothing left to say, for Claude's batch neither
    assert.deepEqual([q.pill, whyOf(q), (await batch(tapped)).ok], ['ready', [], true])
  })
  test('taken but changed since, of another debit, or with something else open: still the owner’s to tick', async () => {
    const taken = (await shown(lineOf(45))).photoSplit
    assert.ok(taken?.kind === 'offer')
    const { lines, sha256: split_from } = taken
    const why = async (debit: number, review: BankLineReview, e = entry()) => { const p = await shown(lineOf(debit, { entry: e, review })); return [p.ticked, whyOf(p)] }
    assert.deepEqual(await why(45, { lines, split_from }), [true, []])
    assert.deepEqual(await why(45, { lines, split_from, split_edited: true }), [false, ['tip', 'edited']])
    assert.deepEqual(await why(45, { lines, split_from: 'b'.repeat(64) }), [false, ['tip', 'edited']])
    assert.deepEqual(await why(45, { lines: lines.map((l, i) => (i ? l : { ...l, vat_percent: 20 })), split_from }), [false, ['tip', 'edited']])
    assert.deepEqual(await why(45, { lines: [{ ...lines[0], amount_gross: 26.5 }, { ...lines[1], amount_gross: 13.5 }, lines[2]], split_from }), [false, ['tip', 'edited']])
    assert.deepEqual(await why(45, { lines, split_from, override: { description: 'Notiz' } }), [false, ['edited']])
    assert.deepEqual(await why(45, { lines, split_from }, entry({ with: '' })), [false, ['name']])
  })
  test('no Steuerkonto: said, not offered — its tap would tick a line that can’t be booked', async () => {
    const p = await shown(lineOf(45, { entry: entry({ account: 'Bewirtung Sonstiges' }) }))
    assert.deepEqual([p.photoSplit?.kind === 'refused' && p.photoSplit.why, p.bookable, whyOf(p)], ['no_account', false, ['account', 'tip']])
  })
  test('not in place of the owner’s own rate or Vorsteuerkonto; a prepared line without another tip gets no button of the photo’s', async () => {
    for (const override of [{ tax_percent: '10' }, { purchasetax_account_id: '23' }] as Record<string, string>[]) assert.equal((await shown(lineOf(45, { review: { override } }))).photoSplit, null)
    assert.equal((await shown(lineOf(44))).photoSplit, null)
    // As before without an entry: the photo's
    assert.equal((await shown(lineOf(44, { entry: null }), { rules: [rule()] })).photoSplit?.kind, 'offer')
  })
})

describe('the server’s checks', () => {
  const holdsOf = async (line: BankLine, world: World = {}) => {
    const p = await shown(line, world)
    return { pill: p.pill, ticked: p.ticked, holds: p.prepared?.holds ?? [], amounts: amountsOf(p) }
  }
  test('fuel on „Büromaterial“: held — not on a Privatentnahme, nor where the fitting rule books that Steuerkonto', async () => {
    const fuel = (o: Partial<ReceiptEntry> = {}) => lineOf(60, shop(60, o, { car_cost: 'running' }))
    const p = await holdsOf(fuel())
    assert.deepEqual([p.pill, p.ticked, p.holds.map(h => h.why)], ['review', false, ['checks']])
    assert.match(p.holds[0].text, /^⚠ Kfz-Kosten fürs eigene Auto/)
    assert.equal((await holdsOf(fuel({ account: 'Privatentnahmen (allgemein)' }))).ticked, true)
    assert.equal((await holdsOf(fuel(), { rules: [rule({ cost_account: 'Büromaterial', ba_amount: 100 })] })).ticked, true)
    assert.equal((await holdsOf(fuel(), { rules: [rule()] })).ticked, false)
    // The account stays the owner's: the note asks for the Privatentnahme, it says of none that it is proposed
    assert.match(p.holds[0].text, /bitte als Privatentnahme buchen \(„Privatentnahmen \(allgemein\)“, „Keine Vorsteuer“, 0 %\)/)
    assert.deepEqual([p.amounts, /vorgeschlagen/.test(p.holds[0].text)], [['60.00 20% 14/21'], false])
  })
  test('a rule that books the same Steuerkonto without Vorsteuer says nothing of a car’s 20 % typed before the reading: held', async () => {
    const travel = rule({ cost_account: 'Reisekosten (Fahrtkosten)', tax_account: 'Keine Vorsteuer', tax_percent: 0, ba_amount: 100 })
    for (const [car_cost, text] of [['running', /^⚠ Kfz-Kosten/], ['rental', /^⚠ Mietwagen/]] as const) {
      const p = await holdsOf(lineOf(20, shop(20, { account: 'Reisekosten (Fahrtkosten)' }, { car_cost })), { rules: [travel] })
      assert.deepEqual([p.pill, p.ticked, p.amounts, p.holds.map(h => h.why)], ['review', false, ['20.00 20% 17/21'], ['checks']], car_cost)
      assert.match(p.holds[0].text, text)
    }
    // A taxi: the bill's 10 % beside the rule's 0 % is the phone's word
    assert.equal((await holdsOf(lineOf(20, shop(20, { account: 'Reisekosten (Fahrtkosten)' })), { rules: [travel] })).ticked, true)
    // An asset the rule books stays settled by it
    const laptop = { account: 'Betriebs- und Geschäftsausstattung' }
    assert.equal((await holdsOf(lineOf(300, shop(300, laptop)), { rules: [rule({ cost_account: laptop.account, tax_account: 'Keine Vorsteuer', tax_percent: 0, ba_amount: 100 })] })).ticked, true)
  })
  test('the year’s accounts not loaded: said once', () => {
    assert.deepEqual(receiptChecks({ row: {} as MatchedTransaction, override: {}, merchant: '', rental: false, hand: { photo: photo(), read: null }, receipt: NO_RECEIPT, lists: null }), [])
  })
  test('the photo’s answer decides, not a word in the bank’s text: read, no car cost', async () => {
    assert.equal((await holdsOf(lineOf(18.9, { ...shop(18.9), at: 'MUSTERSHOP TANKSTELLE\\\\WIEN\\1070' }))).ticked, true)
    // Not read, the words decide
    const unread = await holdsOf(lineOf(18.9, { ...shop(18.9), hand: { photo: null, read: null, unread: 'failed' }, at: 'MUSTERSHOP TANKSTELLE\\\\WIEN\\1070' }))
    assert.deepEqual(unread.holds.map(h => h.why), ['photo', 'checks'])
  })
  test('300 € on an asset account: held', async () => {
    const p = await holdsOf(lineOf(300, shop(300, { account: 'Betriebs- und Geschäftsausstattung' })))
    assert.deepEqual([p.pill, p.ticked, p.holds.map(h => h.why)], ['review', false, ['checks']])
    assert.match(p.holds[0].text, /Anlagenkonto/)
  })
  test('a guest called Tankstelle is no fuel', async () => {
    const p = await holdsOf(lineOf(44, { entry: entry({ with: 'Tanja Tankstelle' }), hand: { photo: null, read: null, unread: 'failed' } }))
    assert.deepEqual(p.holds.map(h => h.why), ['photo'])
  })
  test('a rental car the owner named: 0 % on „Keine Vorsteuer“ and ticked, though the photo shows 20 %; one only the photo shows is held', async () => {
    const rental = (o: Partial<ReceiptEntry>, car_cost: PhotoRead['car_cost']) => lineOf(90, shop(90, { account: 'Reisekosten (Fahrtkosten)', ...o }, { car_cost }))
    for (const read of ['rental', null, 'running'] as const) {
      const p = await holdsOf(rental({ rental: true }, read))
      assert.deepEqual([p.amounts, p.holds, p.ticked], [['90.00 0% 17/23'], [], true], String(read))
    }
    // On an account no rental is booked on, the note stays
    assert.deepEqual((await holdsOf(rental({ rental: true, account: 'Betriebs- und Geschäftsausstattung' }, 'rental'))).holds.map(h => h.why), ['checks', 'checks'])
    assert.deepEqual((await holdsOf(rental({}, 'rental'))).holds.map(h => h.why), ['checks'])
  })
  test('an Austrian bill on another merchant’s debit abroad, chosen by hand: held, its rate as it was', async () => {
    const DUBLIN = 'E-COMM 18,90 372 D002 03.12. 03:12'
    const p = await holdsOf(lineOf(18.9, { ...shop(18.9), stamp: DUBLIN, at: 'MUSTER STREAM\\\\DUBLIN|SPESEN: 0,00' }))
    assert.deepEqual([p.pill, p.ticked, p.amounts, p.holds], ['review', false, ['18.90 20% 14/21'],
      [{ why: 'checks', text: 'Beleg aus Österreich, Kartenzahlung bei einem anderen Händler im Ausland — richtige Abbuchung?' }]])
    // The bill's own merchant, settled abroad
    assert.equal((await holdsOf(lineOf(18.9, { ...shop(18.9), stamp: DUBLIN, at: 'MUSTERPAPIER\\\\DUBLIN' }))).ticked, true)
  })
  test('a Buchungsregel that doesn’t fit its own facts: held with the rule’s note', async () => {
    const p = await holdsOf(lineOf(44), { rules: [rule({ vatin: 'ATU12345675' })] })
    assert.deepEqual([p.ticked, p.holds.map(h => h.why)], [false, ['checks']])
    assert.match(p.holds[0].text, /deine eigene UID/)
  })
})

describe('the row of a prepared line', () => {
  test('the photo’s other sum is no note once the owner confirmed the figures; what kind of paper it is stays one', async () => {
    const wrong = { read: { amount: 14, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-01', vatin: null, document_type: 'receipt' as const }, photo: photo({ bill: 14, paid_total: null, tip: null }) }
    const p = await shown(lineOf(44, { hand: wrong }), { rules: [rule()] })
    assert.deepEqual([p.row.match_note, p.row.extracted_amount, p.row.extracted_invoice_date, p.ticked], [null, 44, '2026-12-03', true])
    const credit = await shown(lineOf(44, { hand: { ...wrong, read: { ...wrong.read, document_type: 'credit_note' } } }))
    assert.deepEqual([whyOf(credit), credit.prepared?.holds[0].text], [['photo'], credit.row.match_note])
    const unread = await shown(lineOf(44, { hand: { photo: null, read: null, unread: 'image_too_large' } }), { rules: [rule()] })
    assert.deepEqual([unread.row.match_note, whyOf(unread)], [PHOTO_UNREAD_NOTE, ['photo']])
  })
  test('the phone’s Steuerkonto, never Claude’s; Claude is not asked for one again, and marks nothing „Unsicher“', async () => {
    const p = await shown(answered(lineOf(44)))
    assert.deepEqual([amountsOf(p), p.payload.title, p.ai, p.v.ai, p.askable, p.ticked], [MEAL, 'Besprechungskosten - Anna Muster – Dezember 2026', null, null, false, true])
    assert.equal((await shown(lineOf(44))).askable, false)
    // One the year's books don't have: Claude's is shown, held; its doubts of what the phone fills in are gone
    const q = await shown(answered(lineOf(18.9, shop(18.9, { account: 'Papierwaren' })), { uncertain: { accounts: true, vat_rate: true, ba: true, receipt_needed: false, private: false } }))
    assert.deepEqual([amountsOf(q), whyOf(q), q.askable, q.ticked], [['18.90 20% 15/21'], ['account'], true, false])
    assert.deepEqual(openUnsure(q).fields, ['cost_account_id', 'deductibility_amount_percent'])
    // Its Vorsteuerkonto is found once Claude's Steuerkonto is known, by the page and the booking alike
    const other = answered(lineOf(19.9, shop(18.9, { account: 'Papierwaren' })))
    const o = await shown(other)
    assert.deepEqual([amountsOf(o), codeOf(await dry(other, {}, payloadFingerprint(o.payload)))], [['19.90 0% 15/23'], 'dry_run'])
  })
  test('rules that tie leave nothing to choose once the phone named the Steuerkonto', async () => {
    const CHOOSE = /^⚠ Mehrere Buchungsregeln passen: /
    const p = await shown(lineOf(44), { rules: TIED })
    assert.deepEqual([p.ticked, p.choice, p.row.match_note], [true, false, null])
    // Without the phone's, or with one the year's books don't have, the note stays
    assert.match((await shown(lineOf(44, { entry: null }), { rules: TIED })).row.match_note ?? '', CHOOSE)
    assert.match((await shown(lineOf(44, { entry: entry({ account: 'Bewirtung Sonstiges' }) }), { rules: TIED })).row.match_note ?? '', CHOOSE)
  })
  test('no Buchungsregel from a rate that is still open: the 0 % shown until the amounts are settled', async () => {
    const open = async (line: BankLine) => { const p = await shown(line); return rateStillOpen(p.prepared, p.typed) }
    assert.deepEqual([await open(lineOf(45)), await open(lineOf(23.9, shop(18.9)))], [true, true])
    // Exact, another day's or a debit without a tip: the rate is the bill's; and one the owner set
    assert.deepEqual([await open(lineOf(18.9, shop(18.9))), await open(lineOf(18.9, shop(18.9, { date: '2026-12-01' }))), await open(lineOf(40))], [false, false, false])
    assert.deepEqual([await open(lineOf(23.9, { ...shop(18.9), review: { override: { tax_percent: '20' } } })), await open(lineOf(23.9, { ...shop(18.9), entry: null }))], [false, false])
  })
  test('the duplicate check compares the title that is booked, the phone’s', async () => {
    // Another debit's booking of the same sum and day, and this one's by its title
    const at = (id: number, title: string) => ({ id, title, date: '2026-12-04', amounts: [{ group: '2', amount: '44.00', tax_percent: '10.00' }] })
    const p = await shown(lineOf(44), { rules: [rule()], window: [at(7001, 'Wirtshaus Dez.'), at(7002, 'Besprechungskosten - Anna Muster – Dezember 2026')] })
    assert.equal(p.dup?.id, 7002)
  })
  test('another photo’s split is asked about by what is stored: the phone’s own lines are of this one', async () => {
    const lines = [{ label: 'a', amount_gross: 40, vat_percent: 10 }, { label: 'b', amount_gross: 4, vat_percent: 0 }]
    assert.equal((await shown(lineOf(44, { review: { lines, split_from: 'b'.repeat(64) } }))).row.match_note, SPLIT_OTHER_NOTE)
    assert.equal((await shown(lineOf(44))).row.match_note, null)
  })
  test('its hint and „Zu tun“: „So buchen“ first, then all that keeps the tick away', async () => {
    const ctx: PlaceCtx = { switchFrom: '2026-01-01', claudeReady: true, lastResults: null, day: iso => iso, pageHints: null }
    const at = async (line: BankLine, world: World = {}) => {
      const p = await shown(line, world)
      const place = placeOf(p, ctx)
      return [place.kind, place.hint.map(h => say(makeT('de'), h.text)), needsOf(p, place, ctx)]
    }
    const tip = { why: 'tip', text: 'Trinkgeld am Handy 4,00 €, laut Abbuchung 5,00 €' }
    const [kind, hint, todo] = await at(lineOf(45)) as [string, string[], { kind: string }[]]
    assert.deepEqual([kind, hint, todo.map(x => x.kind), todo[1]], ['review', ['Mehrere Steuersätze oder Trinkgeld — „So buchen“'], ['photoSplit', 'phone'], { kind: 'phone', holds: [tip] }])
    assert.deepEqual(await at(lineOf(44.01)), ['review', ['Am Handy 44,00 €, abgebucht 44,01 €'], [{ kind: 'phone', holds: [{ why: 'cents', text: 'Am Handy 44,00 €, abgebucht 44,01 €' }] }]])
    // The rule's note is among the holds: said once
    const own = await at(lineOf(44), { rules: [rule({ vatin: 'ATU12345675' })] })
    assert.deepEqual((own[2] as { kind: string }[]).map(x => x.kind), ['phone'])
    assert.deepEqual(await at(lineOf(44)), ['ready', [], []])
  })
})

describe('Claude’s batch', () => {
  test('a line that is held is refused with what the phone’s receipt lacks, before Claude’s answer', async () => {
    const refused = async (line: BankLine, world: World = {}) => {
      const b = await batch(line, world)
      assert.ok(!b.ok)
      return [b.code, b.reason]
    }
    const said = (hold: string) => ['not_ready', `Am Handy vorbereitet, aber noch zu prüfen: ${hold} — auf „Kontoauszug“ ansehen`]
    assert.deepEqual(await refused(lineOf(45)), said('Trinkgeld am Handy 4,00 €, laut Abbuchung 5,00 €'))
    const other = answered(lineOf(18.9, shop(18.9, { account: 'Papierwaren' })))
    assert.deepEqual(await refused(other), said('Steuerkonto „Papierwaren“ gibt es in Bookamat 2026 nicht — bitte wählen'))
    // Without a prepared photo: as before
    assert.equal((await refused(answered(lineOf(18.9, { ...shop(18.9), entry: null }))))[0], 'ai_suggestion')
  })
  test('one that is ready names the phone as its source, on a rule’s line too', async () => {
    for (const world of [{}, { rules: [rule()] }, { rules: TIED }]) {
      const b = await batch(lineOf(44), world)
      assert.ok(b.ok)
      assert.deepEqual([b.preview.source, b.preview.beleg], [{ kind: 'phone' }, { state: 'attached', name: 'foto-karte.jpg', from: 'hand', required: !world.rules || world.rules === TIED }])
    }
  })
})

describe('the photo goes with its booking', () => {
  const DOWN: LoadReceipt = async () => ({ ok: false, reason: 'failed', detail: '503 Service Unavailable' })
  const JPEG: LoadReceipt = async () => ({ ok: true, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), name: 'foto-karte.jpg' })
  test('without a rule, or with rules that tie, nothing is posted while the storage doesn’t give it', async () => {
    for (const world of [{}, { rules: TIED }]) {
      const line = lineOf(44)
      const [r] = await bookLines(setup(line, world), SETTINGS, [{ id: line.id }], { loadReceipt: DOWN })
      assert.deepEqual([codeOf(r), posted.length], ['receipt_load_failed', 0], JSON.stringify(world).slice(0, 60))
      assert.equal(r.status === 'error' && r.error, LINE_TEXT.receiptLoadFailed('503 Service Unavailable'))
    }
  })
  test('loaded, it is booked in its three lines', async () => {
    const line = lineOf(44)
    const [r] = await bookLines(setup(line), SETTINGS, [{ id: line.id }], { loadReceipt: JPEG })
    assert.equal(r.status, 'booked', JSON.stringify(r))
    assert.deepEqual(posted.map(p => p.amounts.map(a => `${a.amount} ${Number(a.tax_percent)}% ${a.costaccount}/${a.purchasetaxaccount}`)), [MEAL])
  })
})
