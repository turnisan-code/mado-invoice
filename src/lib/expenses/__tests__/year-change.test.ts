import './owner'
// New Year on the „Kontoauszug“: a debit of the first days of January that may still belong to December
// (the 15-day question: asked, answered by a tap, never ticked before), and the month in the title of
// what is booked in the month before its posting. Whole lines, from the bank's text to the payload, with
// the accounts of both years (every id is new each year). Made-up payees, amounts, ids and dates only.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lineRow, lineTransaction } from '../lines'
import { bookingDateOf } from '../booking-dates'
import { vendorsOf } from '../rules'
import { accountsErrorText, dateBack, heldForPhoto, lineOnPage, YEAR_MISSING } from '../line-state'
import { needsOf, placeOf, say, warnNotes, type PlaceCtx } from '../line-place'
import { pageHold } from '../batch'
import { analyseCredit, annotateDuplicates, duplicateWindow } from '../analyse'
import { aiInputsHash, lineAiInputs } from '../ai-answer'
import { generateTitle, titleForMonth } from '../rule-match'
import { reviewWithField } from '../photo-split'
import { toBookingLite } from '../duplicates'
import { buildIncomeBookingPayload } from '../booking-payload'
import { transactionOfCells } from '../csv-parser'
import { bookLines } from '../book'
import { CLASSIFY_TEXT } from '../classify'
import { statementLine } from '@/lib/mcp/tools/expenses'
import { analyseStored } from '../statement'
import { world } from './cash-world'
import { BookamatError } from '@/lib/bookamat'
import { bookamatErrorMessage } from '@/lib/bookamat-client'
import { makeT } from '@/lib/i18n'
import type { LineView } from '../statement'
import type { BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction } from '../types'
import type { BankLine, BankLineReview, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2027-01-05T08:00:00Z'
const lists = (year: number): BookamatAccounts => {
  const n = (year - 2026) * 100
  const [VST, KEINE, IGL] = [{ id: 21 + n, name: 'Vorsteuer Inland' }, { id: 23 + n, name: 'Keine Vorsteuer' }, { id: 24 + n, name: 'IG Erwerb von Leistungen' }]
  return {
    year,
    cost_accounts: [
      { id: 11 + n, name: 'Lizenzgebühren', purchasetaxaccounts: [VST, IGL, KEINE] }, { id: 12 + n, name: 'Besprechungskosten', purchasetaxaccounts: [VST, KEINE] },
      { id: 13 + n, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [KEINE] },
    ],
    revenue_accounts: [],
    purchasetax_accounts: [
      { ...VST, group: '2', tax_values: ['20.00', '10.00', '13.00'] }, { ...KEINE, group: '2', tax_values: ['0.00'] },
      { ...IGL, group: '2', tax_values: ['20.00', '13.00', '10.00'] }, { id: 25 + n, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] },
    ],
    bank_accounts: [{ id: 41 + n, name: 'Geschäftskonto', iban: OWN }],
  }
}
const LISTS: Record<number, BookamatAccounts> = { 2026: lists(2026), 2027: lists(2027) }

const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Lizenzgebühren', tax_account: 'IG Erwerb von Leistungen',
  bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: 'IE', vatin: 'IE1234567T', title_template: `${o.name} – {month}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true, created_at: NOW, updated_at: NOW, ...o,
})
// Reverse charge; with Austrian Vorsteuer; private; a restaurant
const CLOUD = rule({ id: 'r-cloud', name: 'Wolke Muster', match_strings: ['WOLKE MUSTER'] })
const HOME = rule({ id: 'r-home', name: 'Netz Muster', match_strings: ['NETZ MUSTER'], tax_account: 'Vorsteuer Inland', country: '', vatin: '' })
const OWNER = rule({ id: 'r-own', name: 'Privat Muster', match_strings: ['PRIVAT MUSTER'], cost_account: 'Privatentnahmen (allgemein)', tax_account: 'Keine Vorsteuer', tax_percent: 0, ba_amount: 0, ba_tax: 0, country: '', vatin: '' })
const MEAL = rule({ id: 'r-meal', name: 'Gasthaus Muster', match_strings: ['GASTHAUS MUSTER'], cost_account: 'Besprechungskosten', tax_account: 'Vorsteuer Inland', ba_amount: 50, country: '', vatin: '' })
const RULES = [CLOUD, HOME, OWNER, MEAL]

let n = 0
const at = (de: string) => `${de.slice(6)}-${de.slice(3, 5)}-${de.slice(0, 2)}`
// A card payment used on `used` („03.01.“), posted on `posted`; without `used` a direct debit
const debit = (who: string, posted: string, used: string | null = null, o: Partial<BankLine> = {}): BankLine => {
  const text = used ? `Bezahlung Karte                              MC/900002086|E-COMM        12,50 372 D002 ${used} 13:05|${who}|SPESEN: 0,00` : `Lastschrift|${who}`
  return {
    id: `l-${++n}`, line_key: `k-${n}`, cells: [OWN, text, posted, posted, '-12,50', 'EUR'], statement_iban: OWN, booked_on: at(posted), value_on: at(posted),
    amount: -12.5, currency: 'EUR', counterparty: '', bank_text: text, fee: null, status: 'open', review: {}, receipt_path: null, receipt_name: null,
    receipt_search: null, receipt_gmail: null, ai_answer: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
  }
}
// The line as the server sends it for its year, and as the page shows it then. `invoice`: the Rechnungsdatum read from its Beleg
function shown(line: BankLine, o: { invoice?: string | null; view?: Partial<LineView>; row?: Partial<MatchedTransaction>; rules?: BookingRule[] } = {}) {
  const review: BankLineReview = line.review ?? {}
  const year = Number(bookingDateOf(lineTransaction(line), review.override).slice(0, 4))
  const r = lineRow(line, vendorsOf(o.rules ?? RULES, LISTS[year]), LISTS[year], { hints: [] })
  const v: LineView = {
    line, kind: r.kind, year, row: { ...r.row, ...(o.invoice ? { extracted_invoice_date: o.invoice } : {}), ...o.row } as LineView['row'], madoDocument: null, gate: null,
    accountGate: null, invoicePayment: false, receiptDropped: false, booking: null, ai: r.ai ?? null, ...o.view,
  }
  return lineOnPage(v, review, y => LISTS[y] ?? null, y => `Konten ${y} fehlen`)
}
type P = ReturnType<typeof shown>
const de = makeT('de')
const day = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`
const ctx: PlaceCtx = { switchFrom: '2026-11-10', claudeReady: true, lastResults: null, day, pageHints: null }
const hintsOf = (p: P) => placeOf(p, ctx).hint.map(h => say(de, h.text))
const asked = (p: P) => needsOf(p, placeOf(p, ctx), ctx).flatMap(x => (x.kind === 'fifteen' ? [{ text: say(de, x.text), moveTo: x.moveTo }] : []))
const answered = (line: BankLine, date: string | null): BankLine => ({ ...line, review: reviewWithField(line.review ?? {}, 'date', date) })
const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const answer = (year: number) => ({
  cost_account_id: LISTS[year].cost_accounts[0].id, purchasetax_account_id: LISTS[year].purchasetax_accounts[2].id, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1, country: 'IE', supplier_region: 'EU',
  vatin: 'IE1234567T', foreign_vat: false, title: 'Klangwerk Muster – Januar 2027', category: 'Software', reasoning: 'Abo.', requires_invoice: true, uncertain: SURE, skip: false,
})
// Claude's suggestion for a debit no rule books, its Beleg attached: „Prüfen“
const withAnswer = (of: BankLine, year: number): BankLine => {
  const line = { ...of, receipt_path: `${of.id}/hand-0000aaaa-Beleg.pdf`, receipt_name: 'Beleg.pdf' }
  return { ...line, ai_answer: { kind: 'expense', model: 'claude-test', at: NOW, inputs: aiInputsHash(lineAiInputs(line, 'expense', year)), answer: answer(year), error: null } }
}

describe('the 15-day question on a line', () => {
  test('December’s bill, charged on 3 January: not ticked by itself, asked, and Claude leaves it to the owner', () => {
    const p = shown(debit('WOLKE MUSTER', '04.01.2027', '03.01.'), { invoice: '2026-12-31' })
    assert.deepEqual([p.pill, p.ready, p.bookable, p.ticked], ['review', true, true, false])
    assert.deepEqual([placeOf(p, ctx).group, hintsOf(p)], ['needs', ['Noch für 2026?']])
    assert.deepEqual(asked(p), [{ text: 'Rechnung vom 31.12.2026, bezahlt am 03.01.2027. Eine regelmäßige Zahlung für Dezember gehört noch ins Jahr 2026 (15-Tage-Regel).', moveTo: '2026-12-31' }])
    assert.deepEqual(needsOf(p, placeOf(p, ctx), ctx).map(x => x.kind), ['fifteen'])
    assert.deepEqual(pageHold(p), { code: 'not_ready', reason: 'Gehört vielleicht noch ins Jahr 2026 (15-Tage-Regel) — auf „Kontoauszug“ beantworten', pill: 'review' })
  })
  test('„Auf 31.12.2026 setzen“: read again with 2026’s accounts, it is ready — on 31.12., as December’s', () => {
    const line = debit('WOLKE MUSTER', '04.01.2027', '03.01.')
    const before = shown(line, { invoice: '2026-12-31' })
    const p = shown(answered(line, asked(before)[0].moveTo), { invoice: '2026-12-31' })
    assert.deepEqual([p.pill, p.ticked, p.fifteen, asked(p), pageHold(p), p.year], ['ready', true, null, [], null, 2026])
    const { title, date, date_invoice, date_delivery, amounts: [a] } = p.payload
    assert.deepEqual([title, date, date_invoice, date_delivery, a.costaccount, a.purchasetaxaccount, a.bankaccount],
      ['Wolke Muster – Dezember 2026', '2026-12-31', '2026-12-31', '2026-12-31', 11, 24, 41])
  })
  test('„Beim 04.01.2027 lassen“: ready as it stood, asked no more — also when the page is opened again; an emptied date asks again', () => {
    const line = debit('WOLKE MUSTER', '04.01.2027', '03.01.')
    const before = shown(line, { invoice: '2026-12-31' })
    const p = shown(answered(line, before.payload.date), { invoice: '2026-12-31' })
    assert.deepEqual([p.pill, p.ticked, p.fifteen, pageHold(p)], ['ready', true, null, null])
    assert.deepEqual(p.payload, before.payload)
    assert.deepEqual([p.payload.title, p.payload.date, p.payload.amounts[0].costaccount], ['Wolke Muster – Januar 2027', '2027-01-04', 111])
    for (const none of ['', null]) assert.ok(shown(answered(line, none), { invoice: '2026-12-31' }).fifteen, String(none))
  })
  test('no Rechnungsdatum: asked of a Buchungsregel’s payment, in other words; not of a purchase no rule books', () => {
    const p = shown(debit('WOLKE MUSTER', '05.01.2027'))
    assert.deepEqual([p.ticked, asked(p)], [false, [{ text: 'Bezahlt am 05.01.2027. Rechnet sie den Dezember ab (z. B. Google), gehört sie noch ins Jahr 2026 (15-Tage-Regel). Gilt sie für Jänner, bleibt sie dort.', moveTo: '2026-12-31' }]])
    const once = shown(withAnswer(debit('KLANGWERK MUSTER', '05.01.2027', '04.01.'), 2027))
    assert.deepEqual([once.pill, once.fifteen, asked(once)], ['review', null, []])
  })
  test('with Austrian Vorsteuer: asked for a December bill, but nothing moves — only „lassen“', () => {
    const p = shown(debit('NETZ MUSTER', '08.01.2027'), { invoice: '2026-12-28' })
    assert.deepEqual([p.ticked, p.bookable, hintsOf(p)], [false, true, ['Noch für 2026?']])
    assert.deepEqual(asked(p).map(x => x.moveTo), [null])
    assert.match(asked(p)[0].text, /^Rechnung vom 28\.12\.2026, bezahlt am 08\.01\.2027\. .* die Vorsteuer aber zum Jänner\. Hier bleibt sie im Jänner — für den Steuerberater notieren\.$/)
    // Without a December bill it is an ordinary payment of January
    assert.deepEqual([shown(debit('NETZ MUSTER', '08.01.2027')).ticked, shown(debit('NETZ MUSTER', '08.01.2027'), { invoice: '2027-01-05' }).ticked], [true, true])
  })
  test('not where it can’t matter: private, a restaurant’s bill, a later day, December itself', () => {
    for (const [who, posted, used] of [['PRIVAT MUSTER', '05.01.2027', null], ['GASTHAUS MUSTER', '05.01.2027', '04.01.'], ['WOLKE MUSTER', '16.01.2027', null], ['WOLKE MUSTER', '30.12.2026', null], ['WOLKE MUSTER', '04.01.2027', '30.12.']] as const) {
      const p = shown(debit(who, posted, used), { invoice: '2026-12-30' })
      assert.deepEqual([p.fifteen, p.pill, p.ticked], [null, 'ready', true], `${who} ${posted}`)
    }
    // Paid on Friday the 15th, posted on Monday the 18th: the day of payment counts
    assert.equal(shown(debit('WOLKE MUSTER', '18.01.2027', '15.01.'), { invoice: '2026-12-31' }).fifteen?.paid, '2027-01-15')
  })
  test('nor on a line that isn’t booked here, or is already', () => {
    const dup = { id: 900001, title: 'Wolke Muster – Januar 2027', date: '2027-01-04', total: 12.5 }
    const cases: [string, Partial<BankLine>, Parameters<typeof shown>[1]][] = [
      ['booked', { status: 'booked' }, {}], ['skipped', { status: 'skipped' }, {}], ['before the switch-over', {}, { view: { gate: 'Vor dem Umstellungsdatum' } }],
      ['certainly booked', {}, { row: { duplicate_of: { ...dup, certain: true }, status: 'duplicate', own_status: 'ready' } }],
      ['the check failed', {}, { row: { duplicate_check_failed: 'Bookamat nicht erreichbar' } }],
      ['an open attempt', { bookamat_pending: { year: 2027, kind: 'expense', booking_id: null, amount: -12.5, date: '2027-01-04', title: 'Wolke Muster – Januar 2027', at: NOW } }, {}],
    ]
    for (const [name, o, more] of cases) {
      const p = shown(debit('WOLKE MUSTER', '04.01.2027', '03.01.', o), { invoice: '2026-12-31', ...more })
      assert.deepEqual([p.fifteen, asked(p)], [null, []], name)
    }
    // Perhaps booked: both are asked, and the closed row says the first
    const maybe = shown(debit('WOLKE MUSTER', '04.01.2027', '03.01.'), { invoice: '2026-12-31', row: { duplicate_of: { ...dup, certain: false } } })
    assert.deepEqual([maybe.pill, maybe.bookable, needsOf(maybe, placeOf(maybe, ctx), ctx).map(x => x.kind).sort()], ['possible', false, ['dup', 'fifteen']])
    assert.ok(!hintsOf(maybe).includes('Noch für 2026?'), hintsOf(maybe).join())
  })
  test('two Buchungsregeln fit alike: first the rule is chosen — also where Claude answered before there were two —, then the year is asked', () => {
    const rules = [CLOUD, { ...CLOUD, id: 'r-studio', name: 'Wolke Studio', title_template: 'Wolke Studio – {month}' }]
    const line = debit('WOLKE MUSTER', '04.01.2027', '03.01.')
    for (const l of [line, withAnswer(line, 2027)]) {
      const open = shown(l, { invoice: '2026-12-31', rules })
      assert.deepEqual([open.pill, open.fifteen, asked(open)], ['choice', null, []])
    }
    const picked = shown({ ...line, review: { rule_id: 'r-studio' } }, { invoice: '2026-12-31', rules })
    assert.deepEqual([picked.pill, picked.ready, asked(picked).map(x => x.moveTo)], ['review', true, ['2026-12-31']])
  })
  test('beside what else a line asks: said first where a tick would book it, and the rest stays', () => {
    const needsBeleg = shown(debit('WOLKE MUSTER', '04.01.2027', '03.01.'), { invoice: '2026-12-31', rules: [{ ...CLOUD, skip_receipt: false }] })
    assert.deepEqual([needsBeleg.pill, needsBeleg.bookable], ['receipt', true])
    assert.deepEqual([hintsOf(needsBeleg)[0], hintsOf(needsBeleg).length], ['Noch für 2026?', 2])
    const ai = shown(withAnswer(debit('KLANGWERK MUSTER', '05.01.2027', '04.01.'), 2027), { invoice: '2026-12-31' })
    assert.deepEqual([ai.pill, ai.ready, hintsOf(ai)[0], hintsOf(ai).length, pageHold(ai)?.code], ['review', false, 'Noch für 2026?', 2, 'ai_suggestion'])
    // A photo under „Belege“ that may be its Beleg
    const p = shown(debit('WOLKE MUSTER', '04.01.2027', '03.01.'), { invoice: '2026-12-31' }), held = heldForPhoto(p, new Set([p.v.line.id]))
    assert.deepEqual([held.ticked, held.photoWaits, hintsOf(held), needsOf(held, placeOf(held, ctx), ctx).map(x => x.kind)],
      [false, true, ['Noch für 2026?', 'Foto wartet unter „Belege“'], ['photoWaits', 'fifteen']])
  })
  test('Claude’s suggestion set to 31.12.: its accounts were 2027’s, so Claude is to be asked again, and nothing is booked on them', () => {
    const line = withAnswer(debit('KLANGWERK MUSTER', '05.01.2027', '04.01.'), 2027)
    const p = shown(answered(line, '2026-12-31'), { invoice: '2026-12-31' })
    assert.deepEqual([p.year, p.pill, p.bookable, hintsOf(p), needsOf(p, placeOf(p, ctx), ctx).map(x => x.kind)],
      [2026, 'unknown', false, ['KI-Vorschlag veraltet — erneut fragen'], ['unknown']])
    // Asked again it is one of 2026
    const again = shown(withAnswer(answered(line, '2026-12-31'), 2026), { invoice: '2026-12-31' })
    assert.deepEqual([again.pill, again.bookable, again.fifteen, again.payload.title, again.payload.date, again.payload.amounts[0].costaccount],
      ['review', true, null, 'Klangwerk Muster – Dezember 2026', '2026-12-31', 11])
  })
  test('not a receipt from the phone: bought that day. A bill of New Year’s Eve charged after midnight is held for its year already', () => {
    const text = 'Bezahlung Karte MC/000000700|POS 2900 K001 01.01. 00:20|MUSTERLADEN\\\\WIEN\\1020'
    const line = debit('MUSTERLADEN', '04.01.2027', '01.01.', { cells: [OWN, text, '04.01.2027', '04.01.2027', '-12,50', 'EUR'], bank_text: text })
    const path = `${line.id}/hand-0000aaaa-foto-karte.jpg`, sha256 = 'a'.repeat(64)
    const entry = {
      at: NOW, confirmed: true, amounts_seen: true, merchant: 'Musterladen', date: '2026-12-31', currency: 'EUR', bill: 12.5, tip: null, paid: null,
      rates: [{ percent: 20, gross: 12.5, label: '' }], with: '', title: '', account: 'Lizenzgebühren', ba_amount: 100, ba_tax: 100, rental: false,
    }
    const photo = {
      merchant: 'Musterladen', country: 'AT', is_restaurant: false, car_cost: null, bill: 12.5, tip: null, paid_total: null, cash_given: null, change: null, payment_words: 'Visa',
      card_slip_only: false, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 12.5 }], vat_unread: false,
    }
    const read = { amount: 12.5, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-31', vatin: null, document_type: 'receipt' }
    const p = shown({
      ...line, receipt_path: path, receipt_name: 'foto-karte.jpg',
      receipt_search: { hand: { path, sha256, at: NOW, via: 'drop', pages: null, text: null, read, unread: null, photo, data: { v: 1, sha256, not_lines: [], entry } } } as never,
    })
    assert.deepEqual([p.prepared?.holds.map(h => h.text), p.fifteen, asked(p), p.payload.date_invoice], [['Beleg von 2026, gebucht wird 2027'], null, [], '2026-12-31'])
  })
})

describe('the day it is booked on, where the bank’s is in another month', () => {
  const said = (p: P, lang: 'de' | 'en' = 'de') => { const { group, hint } = placeOf(p, ctx); return [group, hint.map(h => [say(makeT(lang), h.text), h.tone])] }
  test('„Bereit“ and booked say it, in grey; nothing where the month is the same', () => {
    const december = debit('WOLKE MUSTER', '04.01.2027', '30.12.')
    assert.deepEqual(said(shown(december)), ['ready', [['Buchungsdatum 30.12.2026', 'info']]])
    assert.deepEqual(said(shown(december), 'en'), ['ready', [['Booking date 30.12.2026', 'info']]])
    assert.deepEqual(said(shown(answered(debit('WOLKE MUSTER', '08.01.2027'), '2026-12-31'))), ['ready', [['Buchungsdatum 31.12.2026', 'info']]])
    const booked = (booked_on: string | null) => shown({ ...december, status: 'booked' }, { view: { booking: { year: 2026, booking_id: '900001', booked_on, pdf_attached_at: null } } })
    assert.deepEqual(said(booked('2026-12-30')), ['done', [['Buchungsdatum 30.12.2026', 'info']]])
    for (const p of [booked(null), booked('2027-01-02'), shown(debit('WOLKE MUSTER', '20.01.2027', '18.01.'))]) assert.deepEqual(said(p)[1], [])
    // A credit too: valued on 31.12., posted in January
    const credit = { ...debit('PRIVATEINLAGE', '04.01.2027'), cells: [OWN, 'Privateinlage', '04.01.2027', '31.12.2026', '500,00', 'EUR'], amount: 500, status: 'booked' as const }
    const p = shown(credit, { view: { booking: { year: 2026, booking_id: '900002', booked_on: '2026-12-31', pdf_attached_at: null } } })
    assert.deepEqual([p.v.kind, said(p)], ['bank_income', ['done', [['Buchungsdatum 31.12.2026', 'info']]]])
  })
  test('the server gives the booking’s day with a booked line, and Claude’s list the day of an open one', async () => {
    const w = world(), env = process.env.VERCEL_ENV
    process.env.VERCEL_ENV = 'production'
    try {
      w.mem.t.booking_rules.push({ ...CLOUD, cost_account: 'Büromaterial', tax_account: 'Keine Vorsteuer', tax_percent: 0, country: '', vatin: '' } as never)
      const id = w.debit(1, -12.5, '2027-01-04', debit('WOLKE MUSTER', '04.01.2027', '30.12.').bank_text)
      const view = async () => (await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines.filter(l => l.id === id) as never)).lines[0]
      const open = async () => { const s = statementLine(lineOnPage(await view(), {}, y => LISTS[y], String), null); return [s.date, s.books_on, s.state] }
      assert.deepEqual(await open(), ['2027-01-04', '2026-12-30', 'ready'])
      // Booked by hand on the bank's day: that is its day, not the card's
      w.bookings.push({ id: 9100, title: 'Wolke Muster – Januar 2027', date: '2027-01-04', files: 0, amounts: [{ group: '2', amount: '12.50', tax_percent: '0.00', bankaccount: { id: 141, name: 'Geschäftskonto - Easybank' } }] })
      assert.deepEqual(await open(), ['2027-01-04', undefined, 'duplicate'])
      // Only asked about it: the day it would be booked on
      w.bookings[0].title = 'Von Hand'
      assert.deepEqual(await open(), ['2027-01-04', '2026-12-30', 'possible'])
      w.bookings.length = 0
      assert.equal((await bookLines(w.db.client, w.settings, [{ id }]))[0].status, 'booked')
      const v = await view()
      assert.deepEqual([v.line.status, v.booking?.booked_on], ['booked', '2026-12-30'])
      const same = shown(debit('WOLKE MUSTER', '20.01.2027'))
      assert.equal('books_on' in statementLine(same, null), false)
    } finally { if (env === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = env }
  })
  test('the result card counts both days for whether it writes the year', () => {
    const card = readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', 'BookResult.tsx'), 'utf8')
    assert.match(card, /const twoYears = new Set\(Object\.values\(labels\)\.flatMap\(l => \[l\.date, l\.booked\]/)
  })
})

describe('the question’s two buttons', () => {
  test('„setzen“ takes the 31.12. it names, „lassen“ the date booked now: each sets the Buchungsdatum, with the focus left in the row', () => {
    const page = readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /\{moveTo && <Button [^>]*disabled=\{locked\} onClick=\{\(\) => answerYear\(p, moveTo\)\}>\{t\('expenses\.fifteen\.move', \{ date: placeCtx\.day\(moveTo\) \}\)\}<\/Button>\}/)
    assert.match(page, /<Button [^>]*disabled=\{locked\} onClick=\{\(\) => answerYear\(p, payload\.date\)\}>\{t\('expenses\.fifteen\.stay', \{ date: placeCtx\.day\(payload\.date\) \}\)\}<\/Button>/)
    assert.match(page, /function answerYear\(p: Prepared, date: string\) \{\s+if \(lineBusy\(p\.v\.line\.id\)\) return\s+setOverride\(p, 'date', date\)\s+requestAnimationFrame\(\(\) => editorBox\.current\?\.focus/)
    assert.match(page, /case 'fifteen': \{\s+const \{ moveTo \} = item\s/)
  })
  test('until then no other button ticks the line: „Passt“ is off, „Trotzdem buchen“ and „So buchen“ leave the tick to the answer', () => {
    const page = readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /const primary = !done && v\.line\.status === 'open' && \(\s+!p\.bookable \|\| \(p\.fifteen && !isChecked\(p\)\) \? \(\s+<span title=\{t\('expenses\.looksRightFirst'\)\}/)
    assert.match(page, /if \(!lineOnPage\(v, review, year => accounts\[year\] \?\? null, String\)\.fifteen\) tickLines\(true, \[v\]\)/)
    assert.match(page, /saveAndTick\(v, \{ \.\.\.review, ack_duplicate_ids: /)
    assert.match(page, /saveAndTick\(p\.v, \{ \.\.\.p\.typed, lines: p\.photoSplit\.lines, /)
    // Beside those only „Passt“ itself, „wieder ankreuzen“ of what was ticked, and the row's own box
    assert.deepEqual(page.match(/tickLines\((?!on\b|e\.target).*/g)?.map(x => x.slice(0, 28)), ['tickLines(true, [v])', 'tickLines(true, [p.v])', 'tickLines(true, lines.filter'])
    // A booking of the same day and title, said to be another payment: only then the year is asked, and the line stays unticked for it
    const line = debit('WOLKE MUSTER', '05.01.2027'), found = { row: { duplicate_of: { id: 7, title: 'Wolke', date: '2027-01-05', total: 12.5, certain: true }, status: 'duplicate', own_status: 'ready' } as never }
    const not7 = { ...line, review: { ack_duplicate_ids: [7] } }
    assert.deepEqual([shown(line, found), shown(not7, found)].map(p => [p.pill, !!p.fifteen, p.ticked]), [['duplicate', false, false], ['review', true, false]])
  })
  // `line` with what the owner made of it on the page, not read again yet; `lists`: the years the page has the accounts of
  const edit = (line: BankLine, review: BankLineReview, has = [2026, 2027]) => lineOnPage(shown(line).v, review, y => (has.includes(y) ? LISTS[y] : null), y => `Konten ${y} fehlen`)
  test('the line waits to be read again for each change of its year: set to 31.12., cleared, and set to January after that', () => {
    const DEC = '2026-12-31', JAN = '2027-01-08', line = debit('WOLKE MUSTER', '08.01.2027')
    for (const [name, read, to, again] of [
      ['moved', null, DEC, true], ['cleared: January’s again', DEC, '', true], ['a day picked while the line has December’s accounts', DEC, JAN, true],
      ['another day of the year it was read for', null, '2027-01-11', false], ['another of December', DEC, '2026-12-30', false],
      ['taken back before it was read again', null, JAN, false], ['a year half typed', DEC, '0202-12-31', false], ['the same date', DEC, DEC, false],
    ] as const) assert.equal(edit(answered(line, read), reviewWithField({ override: { title: 'Neu' } }, 'date', to)).rereads, again, name)
    // Set while another field holds something the server refuses: read again once that is put right. Until then only that is said
    const refused = edit(line, { override: { cost_account_id: 'x', date: DEC } })
    assert.deepEqual([refused.invalid, refused.rereads, needsOf(refused, placeOf(refused, ctx), ctx).map(x => x.kind)], [true, false, ['invalid']])
    // Never for the date it was read with, whatever year the server has it in: it would be read for ever, ten requests to Bookamat each time
    const p = shown(answered(line, DEC)), other = lineOnPage({ ...p.v, year: 2027 }, p.typed, y => LISTS[y], String)
    assert.deepEqual([other.rereads, other.bookable], [false, false])
  })
  test('until it is read again it shows what it had, says only that it waits, and can’t be booked — whether or not the page has 2026’s accounts already', () => {
    for (const has of [[2026, 2027], [2027]]) {
      const line = debit('WOLKE MUSTER', '08.01.2027'), was = shown(line), p = edit(line, { override: { date: '2026-12-31' } }, has)
      assert.deepEqual([p.rereads, p.year, p.lists?.year, p.bookable, p.ticked, p.fifteen], [true, 2026, 2027, false, false, null], String(has))
      assert.deepEqual([p.payload.amounts, p.payload.date], [was.payload.amounts, '2026-12-31'])
      // Nothing to do about the account ids of 2027; the row says „Konten von Bookamat 2026 werden geladen …“ in place of its hint
      assert.deepEqual([p.problems, needsOf(p, placeOf(p, ctx), ctx)], [[{ message: 'Konten 2026 fehlen', blocking: true }], []])
    }
    // Not a line read for the year it is in, nor one with a mistyped year: that is said, and is to be put right
    assert.equal(shown(answered(debit('WOLKE MUSTER', '08.01.2027'), '2026-12-31')).rereads, false)
    for (const date of ['0026-12-31', '2028-12-31', '2027-12-31']) {
      const p = edit(debit('WOLKE MUSTER', '08.01.2027'), { override: { date } })
      assert.deepEqual([p.rereads, p.bookable, needsOf(p, placeOf(p, ctx), ctx).map(x => (x.kind === 'problem' ? x.problem.code : x.kind))], [false, false, ['year']], date)
    }
  })
  test('not saved, or not read again: the date is again the one the line was read with, and with it the question — unless another was set since', () => {
    const DEC = '2026-12-31', set = (date?: string, title?: string): BankLineReview => ({ override: { ...(title ? { title } : {}), ...(date ? { date } : {}) } })
    assert.deepEqual(dateBack(set(DEC), set(DEC), {}), set())
    assert.deepEqual(dateBack(set(DEC, 'Neu'), set(DEC), null), set(undefined, 'Neu'))
    // Cleared, or moved back to January: the date it had
    assert.deepEqual(dateBack({}, {}, set(DEC)), set(DEC))
    assert.deepEqual(dateBack(set('2027-01-08'), set('2027-01-08'), set(DEC)), set(DEC))
    // Read with it after all, by the reading before: nothing goes back
    assert.equal(dateBack(set(DEC, 'Neu'), set(DEC), set(DEC)), null)
    // Another set meanwhile stands; nothing is done once the list is gone
    assert.equal(dateBack(set('2026-12-30'), set(DEC), {}), null)
    assert.equal(dateBack(null, set(DEC), {}), null)
    const line = debit('WOLKE MUSTER', '08.01.2027')
    assert.equal(asked(edit(line, dateBack(set(DEC), set(DEC), line.review)!)).length, 1)
  })
  test('the page does it so: whatever waits is read, one reading for all that are answered meanwhile, a calm line in the row, the accounts out of reach', () => {
    const page = readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    // A line waits only while something reads it: looked at whenever a line or its date changed, and each time one is done
    assert.match(page, /for \(const p of prepared\) \{\s+if \(!p\.rereads \|\| inYear\.current\.has\(p\.v\.line\.id\)\) continue\s+inYear\.current\.add\(p\.v\.line\.id\)\s+void readInYear\(p\.v\.line\.id, p\.stored\)\s+\}\s+\}, \[prepared, yearsRead, readInYear\]\)/)
    assert.match(page, /\n {4}inYear\.current\.delete\(id\)\s+setYearsRead\(x => x \+ 1\)\s+\}, \[/)
    assert.match(page, /const readAgain = useMemo\(\(\) => oneByOne\(onChanged\), \[onChanged\]\)/)
    // Back to the date the line has on the page by then, not the one it had when it was set
    assert.match(page, /useEffect\(\(\) => \{ linesNow\.current = lines \}, \[lines\]\)/)
    assert.match(page, /const saved = await saveNow\(id\)\s+const v = saved && await readAgain\(\) \? undefined : linesNow\.current\.find\(x => x\.line\.id === id\)\s+const back = v && dateBack\(latestOf\(id\), stored, v\.line\.review\)\s+if \(back\) \{\s+setReview\(id, back\)\s+/)
    // Gone back, it is not ticked: a tick of the owner's goes, and the page gives none until a date is set again
    assert.match(page, /setReview\(id, back\)\s+setSelection\(s => \(s\[id\]\?\.on \? without\(s, \[id\]\) : s\)\)\s+setWentBack\(s => \(\{ \.\.\.s, \[id\]: true \}\)\)\s+if \(saved\) toast\.error\(t\('expenses\.dateNotSet'\)\)/)
    assert.match(page, /\n {4}if \(key === 'date'\) setWentBack\(s => without\(s, \[p\.v\.line\.id\]\)\)\n/)
    // Nor by a tick given before the question was there again
    assert.equal(page.match(/tickOf\(selection\[p\.v\.line\.id\], p\.v\.ai\?\.at, photoKey\(p\.v\.line\), !!p\.fifteen\)/g)?.length, 2)
    assert.match(page, /asked: prepared\.some\(p => p\.v\.line\.id === v\.line\.id && !!p\.fifteen\) \}/)
    // Whether the date was saved, not whether nothing was typed since: that would take it back
    assert.match(page, /const saveNow = useCallback\(\(id: string\): Promise<boolean> => \{\s+clearTimeout\(timers\.current\[id\]\)\s+delete timers\.current\[id\]\s+return run\(id\)\s+\}, \[run\]\)/)
    assert.match(page, /const latestOf = useCallback\(\(id: string\): BankLineReview \| null => \(gone\.current \? null : typed\.current\[id\] \?\? null\), \[\]\)/)
    // … with what is refused in another field, which stays on the page
    assert.match(page, /latest\.current\[id\] = typed\.current\[id\] = review\n/)
    assert.match(page, /const hold = useCallback\(\(id: string, review: BankLineReview\) => \{\s+typed\.current\[id\] = review\s+invalid\.current\.add\(id\)/)
    assert.match(page, /if \(stored\) queueSave\(id, stored\)\s+else holdSave\(id, review\)/)
    assert.match(page, /live=\{[^\n]* : p\.rereads \? t\('expenses\.yearLoading', \{ year: p\.year \}\) : null\}/)
    assert.match(page, /if \(v\.line\.status === 'open' && !v\.gate && !v\.madoDocument && !p\.rereads\) \{\s+for \(const pr of problems\)/)
    // The Steuer-, Vorsteuer-, Ertrags- and USt-Konto, their rates, the rate of a split line, and „So buchen“: its
    // lines have the Vorsteuerkonten of the year before
    assert.match(page, /const accountsLocked = locked \|\| p\.rereads/)
    assert.equal(page.match(/\baccountsLocked\b/g)?.length, 9)
    assert.match(page, /disabled=\{accountsLocked\} [^\n]*onClick=\{\(\) => bookAsRead\(p\)\}/)
    assert.equal(page.match(/(?:accountSelect|rateSelect)\(.*\blocked\b/g), null)
  })
})

describe('a date whose year is mistyped', () => {
  const of = (date: string) => {
    const p = shown(answered(debit('WOLKE MUSTER', '15.01.2027'), date))
    return [p.bookable, p.ticked, placeOf(p, ctx).group, needsOf(p, placeOf(p, ctx), ctx).flatMap(i => ('problem' in i ? [i.problem.message] : []))]
  }
  test('31.12.2027 for 31.12.2026, or last year’s January: held, and named on the line', () => {
    for (const date of ['2027-12-31', '2026-01-11', '2026-01-31']) {
      assert.deepEqual(of(date), [false, false, 'needs', [`Buchungsdatum ${day(date)} liegt weit weg vom Bankdatum 15.01.2027`]], date)
    }
  })
  test('a year there are no accounts of, as 26 or 2028 for 2026: the same — none to wait for, nor a year to create in Bookamat', () => {
    for (const date of ['0026-12-31', '2028-12-31']) assert.deepEqual(of(date), [false, false, 'needs', [`Buchungsdatum ${day(date)} liegt weit weg vom Bankdatum 15.01.2027`]], date)
    const p = shown(answered(debit('WOLKE MUSTER', '15.01.2027'), '2028-12-31'))
    assert.deepEqual([p.problems.map(x => x.code), hintsOf(p)], [['year'], ['Jahr im Buchungsdatum prüfen']])
    // Nor in the notice above the list
    const page = readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /Object\.entries\(accountsErrors\)\.filter\(\(\[year\]\) => prepared\.some\(p => String\(p\.year\) === year && p\.problems\[0\]\?\.code !== 'year'\)\)\.map\(/)
  })
  test('what the 15-day rule moves is booked, and so is a day the owner chose months away', () => {
    for (const date of ['2026-12-31', '2027-06-30', '2026-11-30']) assert.deepEqual(of(date), [true, true, 'ready', []], date)
  })
  test('the Rechnungsdatum: 31.12. typed with the year left at 2027, or as 26, holds the line; one of a year ago is only noted; the Buchungsdatum’s mistake is said once', () => {
    const typed = (invoice: string, date?: string) => {
      const line = debit('WOLKE MUSTER', '07.01.2027'), review = reviewWithField(line.review ?? {}, 'date_invoice', invoice)
      const p = shown({ ...line, review: date ? reviewWithField(review, 'date', date) : review })
      return [p.ticked, hintsOf(p), p.problems.map(x => x.code), warnNotes(p).map(x => say(de, x))]
    }
    assert.deepEqual(typed('2027-12-31'), [false, ['Jahr im Rechnungsdatum prüfen'], ['invoice_year'], []])
    assert.deepEqual(typed('2026-01-04'), [true, [], ['invoice_year'], ['Rechnungsdatum 04.01.2026 liegt weit weg von der Zahlung am 07.01.2027 — Jahr prüfen']])
    // Typed „31.12.26“ the browser takes the year 26: held, and the year of the payment is asked once that is put right
    const claudes = (invoice: string) => {
      const line = withAnswer(debit('KLANGWERK MUSTER', '07.01.2027'), 2027), p = shown({ ...line, review: reviewWithField({}, 'date_invoice', invoice) })
      return [p.bookable, p.problems.map(x => x.code), asked(p).length]
    }
    assert.deepEqual([claudes('0026-12-31'), claudes('2026-12-31')], [[false, ['invoice_year'], 0], [true, [], 1]])
    assert.deepEqual(typed('2026-12-31', '2027-12-31'), [false, ['Jahr im Buchungsdatum prüfen'], ['year'], []])
  })
})

describe('the month in a title is the one it is booked in', () => {
  test('titleForMonth: „Januar 2027“, „01/2027“ and „Jänner 2027“; nothing else, and nothing within a month', () => {
    assert.equal(titleForMonth('Wolke – Januar 2027', '2027-01-04', '2026-12-30'), 'Wolke – Dezember 2026')
    assert.equal(titleForMonth('Wolke 01/2027', '2027-01-04', '2026-12-30'), 'Wolke 12/2026')
    assert.equal(titleForMonth('Wolke Jänner 2027', '2027-01-04', '2026-12-30'), 'Wolke Dezember 2026')
    assert.equal(titleForMonth('Wolke – Februar 2027', '2027-02-02', '2027-01-31'), 'Wolke – Januar 2027')
    // Named twice: both
    for (const free of [true, false]) assert.equal(titleForMonth('Miete Januar 2027, Strom Januar 2027', '2027-01-04', '2026-12-30', free), 'Miete Dezember 2026, Strom Dezember 2026')
    assert.equal(titleForMonth('Miete 01/2027, Strom 01/2027', '2027-01-04', '2026-12-30'), 'Miete 12/2026, Strom 12/2026')
    for (const same of ['Wolke – März 2027', 'Wolke 2027', 'Rechnung 401/2027', 'Wolke 01/20271', 'Januar', '']) assert.equal(titleForMonth(same, '2027-01-04', '2026-12-30'), same)
    assert.equal(titleForMonth('Wolke – Januar 2027', '2027-01-04', '2027-01-31'), 'Wolke – Januar 2027')
    for (const none of ['', '2027-13-01', '30.12.2026', 'morgen']) assert.equal(titleForMonth('Wolke – Januar 2027', '2027-01-04', none), 'Wolke – Januar 2027')
  })
  test('in Claude’s words only a month written out, and only where no day and no other month is named: „01/2027“ may be an invoice’s number, two months are a period', () => {
    const claude = (title: string) => titleForMonth(title, '2027-01-04', '2026-12-30', true)
    assert.deepEqual(['Muster – Januar 2027', 'Muster Jänner 2027', 'Muster Rechnung 01/2027 – Januar 2027'].map(claude), ['Muster – Dezember 2026', 'Muster Dezember 2026', 'Muster Rechnung 01/2027 – Dezember 2026'])
    for (const same of ['Muster – Rechnung 01/2027', 'Muster R-01/2027-7', 'Muster 01/2027', 'Muster Domain 01/2027–12/2027', 'Muster Dezember 2026 – Januar 2027', 'Muster Domain Januar 2027 – 12/2027', 'Muster']) assert.equal(claude(same), same)
    for (const same of ['Muster Dezember/Januar 2027', 'Muster Dez. 2026 – Januar 2027', 'Muster 2. Januar 2027', 'Muster 1.–31. Januar 2027']) assert.equal(claude(same), same)
    assert.equal(titleForMonth('Muster Jänner 2027 – Februar 2027', '2027-02-02', '2027-01-29', true), 'Muster Jänner 2027 – Februar 2027')
    assert.equal(claude('Maier – Januar 2027'), 'Maier – Dezember 2026')
    // On a line: Claude's words, and a Buchungsregel's title, whose month is one whatever stands beside it
    const titled = (title: string) => { const l = withAnswer(debit('KLANGWERK MUSTER', '04.01.2027', '30.12.'), 2026); return shown({ ...l, ai_answer: { ...l.ai_answer!, answer: { ...answer(2026), title } } }).payload.title }
    assert.deepEqual([titled('Klangwerk – Januar 2027'), titled('Klangwerk – Rechnung 01/2027')], ['Klangwerk – Dezember 2026', 'Klangwerk – Rechnung 01/2027'])
    const ruled = (title_template: string) => shown(debit('WOLKE MUSTER', '04.01.2027', '30.12.'), { rules: [{ ...CLOUD, title_template }] }).payload.title
    assert.deepEqual(['Rechnung {month_short}', '{vendor} RE {month_short}', '{vendor}-{month_short}'].map(ruled), ['Rechnung 12/2026', 'Wolke Muster RE 12/2026', 'Wolke Muster-12/2026'])
  })
  test('never past Bookamat’s 50 characters: a longer month’s name that doesn’t fit is written „02/2026“', () => {
    const name = 'Klangwerk Muster Studio Abo Professional' // 40
    const at = (n: number) => `${name.slice(0, n - 12)} – März 2026`
    assert.deepEqual([47, 48, 50].map(n => at(n).length), [47, 48, 50])
    assert.equal(titleForMonth(at(47), '2026-03-02', '2026-02-27'), `${name.slice(0, 35)} – Februar 2026`)
    for (const n of [48, 50]) assert.equal(titleForMonth(at(n), '2026-03-02', '2026-02-27'), `${name.slice(0, n - 12)} – 02/2026`)
    // A rule's name so long that its title is cut every month: written short where that fits
    assert.deepEqual([`${name} – Januar 2027`, `${name}s – Januar 2027`].map(t => titleForMonth(t, '2027-01-04', '2026-12-30')), [`${name} – 12/2026`, `${name}s – Dezember 2026`])
    // The row, the booking and the look for one already there have the same
    const p = shown(debit('LANG MUSTER', '04.01.2027', '30.12.'), { rules: [{ ...CLOUD, name: name.slice(0, 36), title_template: '{vendor} – {month}', match_strings: ['LANG MUSTER'] }] })
    const title = `${name.slice(0, 36)} – 12/2026`
    assert.equal(p.payload.title, title)
    const [found] = annotateDuplicates([{ kind: 'expense', row: p.row as MatchedTransaction }], [toBookingLite({ id: 7, title, date: '2026-12-30', amounts: [{ group: '2', amount: '12.50', tax_percent: '20.00' }] })])
    assert.equal(found.duplicate_of?.certain, true)
  })
  test('a rule’s, for every template: as if its row had been made for that day', () => {
    for (const title_template of ['{vendor} – {month}', '{vendor} {month_short}', '{month_short} {vendor} ({month})', 'Rechnung {month_short}', '{vendor}']) {
      const r = { name: 'Wolke Muster', title_template }
      assert.equal(titleForMonth(generateTitle(r, '2027-01-04'), '2027-01-04', '2026-12-30'), generateTitle(r, '2026-12-30'), title_template)
    }
  })
  test('a card payment of 30.12. posted on 04.01.: booked on 30.12. as December’s, a rule’s and Claude’s', () => {
    const byRule = shown(debit('WOLKE MUSTER', '04.01.2027', '30.12.'))
    assert.deepEqual([byRule.payload.title, byRule.payload.date, byRule.payload.amounts[0].costaccount, byRule.ticked], ['Wolke Muster – Dezember 2026', '2026-12-30', 11, true])
    const claude = shown(withAnswer(debit('KLANGWERK MUSTER', '04.01.2027', '30.12.'), 2026))
    assert.deepEqual([claude.payload.title, claude.payload.date], ['Klangwerk Muster – Dezember 2026', '2026-12-30'])
  })
  test('the owner’s own title stays, whatever the date', () => {
    const line = answered(debit('WOLKE MUSTER', '04.01.2027', '03.01.'), '2026-12-31')
    assert.equal(shown({ ...line, review: { override: { ...line.review.override, title: 'Wolke Januar 2027' } } }).payload.title, 'Wolke Januar 2027')
  })
  test('a booking of it is known by either month’s title; another title is not certainly it', () => {
    const p = shown(debit('WOLKE MUSTER', '04.01.2027', '30.12.'))
    const line = { kind: 'expense' as const, row: p.row as MatchedTransaction }
    const found = (title: string, date = '2026-12-30') => annotateDuplicates([line], [toBookingLite({ id: 7, title, date, amounts: [{ group: '2', amount: '12.50', tax_percent: '20.00' }] })])[0].duplicate_of
    assert.equal(found('Wolke Muster – Dezember 2026')?.certain, true)
    assert.equal(found('Wolke Muster – Januar 2027')?.certain, true)
    assert.equal(found('Netz Muster – Dezember 2026')?.certain, false)
    assert.deepEqual(duplicateWindow([line])?.from, '2026-12-30')
    // The same while the owner has yet to choose between two rules: a booking of either
    const tied = shown(debit('WOLKE MUSTER', '04.01.2027', '30.12.'), { rules: [CLOUD, { ...CLOUD, id: 'r-studio', name: 'Wolke Studio', title_template: 'Wolke Studio – {month}' }] })
    const either = { kind: 'expense' as const, row: tied.row as MatchedTransaction }
    const booked = (title: string) => annotateDuplicates([either], [toBookingLite({ id: 7, title, date: '2026-12-30', amounts: [{ group: '2', amount: '12.50', tax_percent: '20.00' }] })])[0].duplicate_of?.certain
    assert.deepEqual(['Wolke Studio – Dezember 2026', 'Wolke Studio – Januar 2027', 'Netz Muster – Dezember 2026'].map(booked), [true, true, false])
  })
  test('one another line is asked about: this one, set to its day, is asked too — not put away for it, though the title is its own', () => {
    const own = { kind: 'expense' as const, row: shown(debit('WOLKE MUSTER', '08.01.2027')).row as MatchedTransaction, override: { date: '2026-12-31' } }
    const other = { kind: 'expense' as const, row: shown(debit('KLANGWERK MUSTER', '04.01.2027', '31.12.')).row as MatchedTransaction, bank: 'Geschäftskonto' }
    const booked = toBookingLite({ id: 7, title: 'Wolke Muster – Dezember 2026', date: '2026-12-31', amounts: [{ group: '2', amount: '12.50', tax_percent: '20.00', bankaccount: { id: 42, name: 'Barzahlung' } }] })
    assert.deepEqual(annotateDuplicates([own, other], [booked]).map(r => [r.duplicate_of?.id, r.duplicate_of?.certain]), [[7, false], [7, false]])
    assert.deepEqual(annotateDuplicates([own], [booked]).map(r => [r.duplicate_of?.id, r.duplicate_of?.certain]), [[7, false]])
  })
  test('a credit’s: a Privateinlage valued on 31.12. and posted in January is December’s', () => {
    const cells = [OWN, 'Privateinlage', '04.01.2027', '31.12.2026', '500,00', 'EUR']
    const credit = (title: string, o: Record<string, string> = {}, source?: 'rule' | 'ai') => buildIncomeBookingPayload(
      { transaction: transactionOfCells(cells)!, title, ai_suggested: source ? { source } : null } as unknown as MatchedIncomeTransaction, o, {})
    const own = analyseCredit(transactionOfCells(cells)!, [], { ...LISTS[2027], revenue_accounts: [{ id: 131, name: 'Privateinlagen (allgemein)' }] })
    assert.deepEqual([own.title, buildIncomeBookingPayload(own, {}, {}).title, buildIncomeBookingPayload(own, {}, {}).date], ['Privateinlage 01/2027', 'Privateinlage 12/2026', '2026-12-31'])
    assert.deepEqual([credit('Privateinlage 01/2027', { date: '2027-01-04' }, 'rule').title, credit('', { title: 'Einlage Januar 2027' }, 'rule').title], ['Privateinlage 01/2027', 'Einlage Januar 2027'])
    // Claude's words, or the payer's name
    assert.deepEqual([credit('Miete Januar 2027', {}, 'ai').title, credit('Kunde Muster Rechnung 01/2027', {}, 'ai').title, credit('RN 01/2027').title], ['Miete Dezember 2026', 'Kunde Muster Rechnung 01/2027', 'RN 01/2027'])
  })
})

describe('through the server', () => {
  // Only production books
  const env = process.env.VERCEL_ENV
  before(() => { process.env.VERCEL_ENV = 'production' })
  after(() => { if (env === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = env })
  // The world's accounts (cash-world.ts) know no reverse charge: a payment without Vorsteuer is asked about in the same way
  const PLAIN = { ...CLOUD, cost_account: 'Büromaterial', tax_account: 'Keine Vorsteuer', tax_percent: 0, country: '', vatin: '' }
  const moved = { override: { date: '2026-12-31' } }
  const start = (review: BankLineReview | null) => {
    const w = world()
    w.mem.t.booking_rules.push(PLAIN as never)
    const id = w.debit(1, -12.5, '2027-01-04', 'Lastschrift|WOLKE MUSTER')
    const line = w.mem.t.bank_lines.find(l => l.id === id)!
    line.review = review
    const page = async () => (await analyseStored(w.db.client, w.settings, [line as never])).lines[0]
    return { w, id, page, book: async () => (await bookLines(w.db.client, w.settings, [{ id }]))[0] }
  }
  const inBookamat = (w: ReturnType<typeof world>, id: number, date: string, title: string) => {
    const n = (Number(date.slice(0, 4)) - 2026) * 100
    w.bookings.push({ id, title, date, files: 0, amounts: [{ group: '2', amount: '12.50', tax_percent: '0.00', bankaccount: { id: 41 + n, name: 'Geschäftskonto - Easybank' } }] })
  }
  test('moved to 31.12. it is booked in 2026, as December’s; left alone it is January’s', async () => {
    const a = start(moved)
    const r = await a.book()
    assert.deepEqual([r.status, a.w.bookings.map(b => [b.title, b.date, b.amounts[0].bankaccount.id]), a.w.mem.t.bookamat_bookings.map(b => [b.year, b.booked_on])],
      ['booked', [['Wolke Muster – Dezember 2026', '2026-12-31', 41]], [[2026, '2026-12-31']]])
    const b = start(null)
    assert.deepEqual([(await b.book()).status, b.w.bookings.map(x => [x.title, x.date, x.amounts[0].bankaccount.id])], ['booked', [['Wolke Muster – Januar 2027', '2027-01-04', 141]]])
  })
  test('what Bookamat has of it already is found on either day, moved or not: nothing is booked twice', async () => {
    for (const review of [moved, null]) for (const [date, title] of [['2026-12-31', 'Wolke Muster – Dezember 2026'], ['2027-01-04', 'Wolke Muster – Januar 2027']]) {
      const a = start(review), name = `${review ? 'moved' : 'as it is'}: ${date}`
      inBookamat(a.w, 9100, date, title)
      assert.equal((await a.page()).row.duplicate_of?.id, 9100, name)
      assert.notEqual((await a.book()).status, 'booked', name)
      assert.equal(a.w.bookings.length, 1, name)
    }
  })
  test('booked by hand on 31.12. in Bookamat, posted a week later: asked about, not booked again — also once „lassen“ is said', async () => {
    for (const review of [null, moved, { override: { date: '2027-01-08' } }]) {
      const w = world(), name = review?.override.date ?? 'as it is'
      w.mem.t.booking_rules.push(PLAIN as never)
      const id = w.debit(1, -12.5, '2027-01-08', 'Lastschrift|WOLKE MUSTER')
      const line = w.mem.t.bank_lines.find(l => l.id === id)!
      line.review = review
      inBookamat(w, 9100, '2026-12-31', 'Wolke, Rechnung Dezember')
      const v = (await analyseStored(w.db.client, w.settings, [line as never])).lines[0]
      const p = lineOnPage(v, review ?? {}, y => LISTS[y], String)
      assert.deepEqual([p.pill, p.bookable, p.dup?.id], ['possible', false, 9100], name)
      assert.equal((await bookLines(w.db.client, w.settings, [{ id }]))[0].status, 'duplicate', name)
      // „Trotzdem buchen“: another payment after all
      line.review = { ...review, ack_duplicate_ids: [9100] }
      assert.equal((await bookLines(w.db.client, w.settings, [{ id }]))[0].status, 'booked', name)
      assert.equal(w.bookings.length, 2, name)
    }
  })
  test('two equal debits of January, the bill of one booked by hand on 31.12.: set to that day, either is asked about it — each booked once', async () => {
    const OTHER = { ...PLAIN, id: 'r-other', name: 'Netz Muster', match_strings: ['NETZ MUSTER'] }
    for (const [a, b] of [['2027-01-03', '2027-01-01'], ['2027-01-11', '2027-01-08'], ['2027-01-08', '2027-01-08']]) for (const own of [0, 1]) {
      const w = world(), name = `${a}, ${b}, ${own}`
      w.mem.t.booking_rules.push(PLAIN as never, OTHER as never)
      const ids = [w.debit(1, -12.5, a, 'Lastschrift|WOLKE MUSTER'), w.debit(2, -12.5, b, 'Lastschrift|NETZ MUSTER')]
      const line = (k: number) => w.mem.t.bank_lines.find(l => l.id === ids[k])!
      const book = async (k: number) => (await bookLines(w.db.client, w.settings, [{ id: ids[k] }]))[0].status
      inBookamat(w, 9100, '2026-12-31', 'Rechnung Dezember, von Hand')
      for (const k of [0, 1]) {
        line(k).review = moved
        const { lines } = await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines as never)
        const { duplicate_of } = lines.find(v => v.line.id === ids[k])!.row
        assert.deepEqual([duplicate_of?.id, duplicate_of?.certain, await book(k)], [9100, false, 'duplicate'], `${name}: ${k}`)
      }
      // It is the one's: skipped. The other is another payment
      line(own).status = 'skipped'
      line(1 - own).review = { ...moved, ack_duplicate_ids: [9100] }
      assert.deepEqual([await book(1 - own), w.bookings.map(x => x.date)], ['booked', ['2026-12-31', '2026-12-31']], name)
    }
  })
  test('… and where that booking is another’s for certain — a card payment of 31.12. —, but not where one of another day is', async () => {
    const card = debit('WOLKE MUSTER', '04.01.2027', '31.12.').bank_text
    const start = () => {
      const w = world()
      w.mem.t.booking_rules.push(PLAIN as never)
      const ids = [w.debit(1, -12.5, '2027-01-04', card), w.debit(2, -12.5, '2027-01-02', 'Lastschrift|WOLKE MUSTER')]
      w.mem.t.bank_lines[1].review = moved
      const page = async () => (await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines as never)).lines.map(v => v.row.duplicate_of)
      const book = async (k: number) => (await bookLines(w.db.client, w.settings, [{ id: ids[k] }]))[0].status
      return { w, page, book }
    }
    // Both booked by hand, the card payment on the bank's day
    const a = start()
    inBookamat(a.w, 9100, '2026-12-31', 'Wolke Muster – Dezember 2026')
    inBookamat(a.w, 9200, '2027-01-04', 'Wolke Muster – Januar 2027')
    assert.deepEqual((await a.page()).map(d => [d?.id, d?.certain]), [[9100, true], [9100, false]])
    assert.equal(await a.book(1), 'duplicate')
    a.w.mem.t.bank_lines[1].status = 'skipped'
    assert.deepEqual([await a.book(0), a.w.bookings.length], ['duplicate', 2])
    // Only the card payment, on the day before: the bill is another payment
    const b = start()
    inBookamat(b.w, 9100, '2026-12-30', 'Wolke Muster – Dezember 2026')
    assert.deepEqual([(await b.page()).map(d => d?.id), await b.book(1)], [[9100, undefined], 'booked'])
  })
  test('a refund Mado booked on 31.12., and a debit of its amount: a week later, or set to that day beside the refund’s own line, it is asked about, not „Über Mado“ for good; the refund’s own line is', async () => {
    for (const [posted, review, own, first, then] of [
      ['2027-01-11', null, false, 'duplicate', 'booked'], ['2027-01-11', moved, true, 'duplicate', 'booked'], ['2027-01-04', null, false, 'error', 'error'],
    ] as const) {
      const w = world(), name = `${posted}, ${own}`
      w.mem.t.booking_rules.push(PLAIN as never)
      const id = w.debit(1, -12.5, posted, 'Lastschrift|WOLKE MUSTER')
      const line = w.mem.t.bank_lines[0]
      line.review = review
      if (own) w.debit(2, -12.5, '2027-01-04', 'Überweisung|KUNDE MUSTER')
      inBookamat(w, 9100, '2026-12-31', 'GU-2026012 – Kunde Muster')
      w.mem.t.bookamat_bookings.push({ id: 'b-1', year: 2026, booking_id: '9100', bank_line_id: null, cash_receipt_id: null, document_id: 'doc-1', payment_id: null, amount: -12.5, kind: 'refund', booked_on: '2026-12-31', pdf_attached_at: null } as never)
      const book = async () => (await bookLines(w.db.client, w.settings, [{ id }]))[0].status
      if (own) {
        const v = (await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines as never)).lines[1]
        assert.deepEqual([!!v.madoDocument, statementLine(lineOnPage(v, {}, y => LISTS[y], String), null).books_on], [true, '2026-12-31'])
      }
      assert.equal(await book(), first, name)
      line.review = { ...review, ack_duplicate_ids: [9100] }
      assert.equal(await book(), then, name)
    }
  })
  test('a booking’s number counts in its own year: one made by hand in January is found, though Mado recorded that number in the books of 2026', async () => {
    for (const on of ['bank_line_id', 'document_id', 'payment_id', 'cash_receipt_id']) for (const year of [2026, 2027]) {
      const a = start(null), name = `${on}, ${year}`
      inBookamat(a.w, 9100, '2027-01-04', 'Wolke Muster – Januar 2027')
      a.w.mem.t.payments.push({ id: 'another', import_ref: 'k-9' } as never)
      a.w.mem.t.bookamat_bookings.push({ id: 'b-1', year, booking_id: '9100', bank_line_id: null, document_id: on === 'payment_id' ? 'doc-1' : null, payment_id: null, cash_receipt_id: null, [on]: 'another', amount: -12.5, kind: 'expense', booked_on: `${year}-01-04`, pdf_attached_at: null } as never)
      const { duplicate_of: d } = (await a.page()).row, { status } = await a.book()
      if (year === 2026) assert.deepEqual([d?.id, d?.certain, d && 'cash' in d, status, a.w.bookings.length], [9100, true, false, 'duplicate', 1], name)
      // The same number in the same books is that booking: another line's (also as a payment the statement import recorded), a document's, or paid in cash
      else assert.deepEqual([d?.id, d?.certain, status], { bank_line_id: [undefined, undefined, 'booked'], payment_id: [undefined, undefined, 'booked'], document_id: [9100, true, 'error'], cash_receipt_id: [9100, false, 'duplicate'] }[on], name)
    }
  })
  test('… and two made by hand under one number, in the books of either year, are two bookings: each debit has its own, neither is booked again', async () => {
    for (const days of [['2026-12-31', '2027-01-04'], ['2027-01-04', '2026-12-31']]) {
      const w = world()
      w.mem.t.booking_rules.push(PLAIN as never)
      const ids = days.map((day, k) => w.debit(k + 1, -12.5, day, 'Lastschrift|WOLKE MUSTER'))
      inBookamat(w, 9100, '2026-12-31', 'Wolke Muster – Dezember 2026')
      inBookamat(w, 9100, '2027-01-04', 'Wolke Muster – Januar 2027')
      const { lines } = await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines as never)
      assert.deepEqual(ids.map(id => { const d = lines.find(v => v.line.id === id)!.row.duplicate_of; return [d?.id, d?.date, d?.certain] }), days.map(day => [9100, day, true]))
      const results = await bookLines(w.db.client, w.settings, ids.map(id => ({ id })))
      assert.deepEqual([results.map(r => r.status), w.bookings.length], [['duplicate', 'duplicate'], 2], days[0])
    }
  })
  test('2027 not created in Bookamat yet: January’s lines name the year, on the line and under „Zu tun“; December’s are booked', async () => {
    const w = world({ years: [2025, 2026] })
    w.mem.t.booking_rules.push(PLAIN as never)
    const card = (id: number, used: string) => w.debit(id, -12.5, '2027-01-04', debit('WOLKE MUSTER', '04.01.2027', used).bank_text)
    const [january, december] = [card(1, '03.01.'), card(2, '30.12.')]
    const view = await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines as never)
    assert.deepEqual([view.accountsErrors, Object.keys(view.accounts)], [{ 2027: YEAR_MISSING }, ['2026']])
    const line = (id: string, lang: 'de' | 'en' = 'de') => {
      const t = makeT(lang)
      const p = heldForPhoto(lineOnPage(view.lines.find(v => v.line.id === id)!, {}, y => view.accounts[y] ?? null, y => accountsErrorText(t, y, view.accountsErrors[y])), new Set())
      const place = placeOf(p, ctx)
      return [place.group, p.bookable, place.hint.map(h => say(t, h.text)), needsOf(p, place, ctx).map(i => ('problem' in i ? i.problem.message : i.kind))]
    }
    assert.deepEqual(line(january), ['needs', false, ['Jahr 2027 fehlt in Bookamat'], ['Jahr 2027 fehlt in Bookamat — dort anlegen, dann den Kontoauszug neu hochladen']])
    assert.deepEqual(line(january, 'en').slice(2), [['Year 2027 is missing in Bookamat'], ['Year 2027 is missing in Bookamat — create it there, then upload the statement again']])
    assert.deepEqual(line(december), ['ready', true, ['Buchungsdatum 30.12.2026'], []])
    const MISSING = 'Jahr 2027 fehlt in Bookamat — dort anlegen, dann den Kontoauszug neu hochladen'
    assert.deepEqual((await bookLines(w.db.client, w.settings, [{ id: january }, { id: december }])).map(r => [r.status, r.status === 'error' ? r.error : null]), [['error', MISSING], ['booked', null]])
    assert.deepEqual(w.bookings.map(b => [b.title, b.date]), [['Wolke Muster – Dezember 2026', '2026-12-30']])
  })
  test('any other failure keeps its words: only a year Bookamat doesn’t have is one to create', async () => {
    const w = world(), real = globalThis.fetch
    w.mem.t.booking_rules.push(PLAIN as never)
    w.debit(1, -12.5, '2027-01-04', 'Lastschrift|WOLKE MUSTER')
    globalThis.fetch = (async (input: string | URL) => (/\/2027\//.test(String(input)) ? new Response('{"detail":"Wartung"}', { status: 500 }) : real(input))) as typeof fetch
    const { accountsErrors } = await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines as never)
    assert.match(accountsErrors[2027], /Wartung/)
    assert.equal(accountsErrorText(makeT('de'), 2027, 'Wartung'), 'Konten von Bookamat 2027 nicht ladbar — nichts buchbar (Wartung)')
  })
})

describe('2027 not created in Bookamat yet, elsewhere', () => {
  test('„KI fragen“: the same words; another failure keeps its own', () => {
    assert.equal(CLASSIFY_TEXT.accounts(2027, new BookamatError('year_missing', 'Nicht gefunden.', 404, { year: 2027 })), 'Jahr 2027 fehlt in Bookamat — dort anlegen, dann den Kontoauszug neu hochladen')
    for (const err of [new BookamatError('bookamat', 'Wartung', 503), new Error('Wartung')]) assert.equal(CLASSIFY_TEXT.accounts(2027, err), 'Konten von Bookamat 2027 nicht ladbar — nichts gefragt (Wartung)')
  })
  const answer = { error: 'Nicht gefunden.', code: 'year_missing', detail: { year: 2027 } }
  const SAID = 'In Bookamat gibt es das Wirtschaftsjahr 2027 noch nicht — zuerst dort anlegen.'
  const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', file), 'utf8')
  test('the phone’s „Anderes …“: told apart from accounts that can’t be read right now, and asked for again', async () => {
    const real = globalThis.fetch
    const { loadAccounts, speak } = await import('@/components/receipts/requests')
    speak(makeT('de'))
    const now = async (body: object, status: number) => { globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch; return loadAccounts(2027) }
    try {
      assert.equal(await now(answer, 400), 'year_missing')
      assert.equal(await now({ error: 'Bookamat', code: 'network' }, 502), null)
      assert.deepEqual((await now(LISTS[2027], 200) as { account: string }[]).map(a => a.account).sort(), ['Besprechungskosten', 'Lizenzgebühren'])
    } finally { globalThis.fetch = real }
    assert.match(read('receipts/ReceiptForm.tsx'), /found\.list === 'year_missing' \? t\('books\.errors\.year_missing', \{ year \}\) : t\('receipts\.form\.accountsFailed'\)/)
  })
  test('„Kontoauszug“: in the notice above the lines, and on each', () => {
    const page = read('bank/ExpenseLines.tsx')
    assert.match(page, /accountsErrors\[year\] \? accountsErrorText\(t, year, accountsErrors\[year\]\) : t\('expenses\.yearLoading'/)
    assert.match(page, /Object\.entries\(accountsErrors\)\.filter\(.*\)\.map\(\(\[year, error\]\) => \([\s\S]{0,200}\{accountsErrorText\(t, year, error\)\}<\/p>/)
    assert.doesNotMatch(page, /expenses\.accountsMissing/)
  })
  test('„Buchungsregeln“: by its code, not „bitte noch einmal versuchen“', () => {
    assert.equal(bookamatErrorMessage(makeT('de'), answer), SAID)
    assert.match(read('bank/BookingRulesEditor.tsx'), /setListsError\(bookamatErrorMessage\(t, body\)\)/)
  })
})
