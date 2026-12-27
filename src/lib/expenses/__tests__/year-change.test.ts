import './owner'
// New Year on the „Kontoauszug“: the month in the title of what is booked in the month before its posting, and the
// day it is booked on. Whole lines, from the bank’s text to the payload, with the accounts of both years (every id
// is new each year). Made-up payees, amounts, ids and dates only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lineRow, lineTransaction } from '../lines'
import { bookingDateOf } from '../booking-dates'
import { vendorsOf } from '../rules'
import { lineOnPage } from '../line-state'
import { placeOf, say, type PlaceCtx } from '../line-place'
import { annotateDuplicates, duplicateWindow } from '../analyse'
import { aiInputsHash, lineAiInputs } from '../ai-answer'
import { generateTitle, titleForMonth } from '../rule-match'
import { reviewWithField } from '../photo-split'
import { toBookingLite } from '../duplicates'
import { buildIncomeBookingPayload } from '../booking-payload'
import { transactionOfCells } from '../csv-parser'
import { bookLines } from '../book'
import { statementLine } from '@/lib/mcp/tools/expenses'
import { analyseStored } from '../statement'
import { world } from './cash-world'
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
const day = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`
const ctx: PlaceCtx = { switchFrom: '2026-11-10', claudeReady: true, lastResults: null, day, pageHints: null }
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
  })
  test('the server gives the booking’s day with a booked line, and Claude’s list the day of an open one', async () => {
    const w = world(), env = process.env.VERCEL_ENV
    process.env.VERCEL_ENV = 'production'
    try {
      w.mem.t.booking_rules.push({ ...CLOUD, cost_account: 'Büromaterial', tax_account: 'Keine Vorsteuer', tax_percent: 0, country: '', vatin: '' } as never)
      const id = w.debit(1, -12.5, '2027-01-04', debit('WOLKE MUSTER', '04.01.2027', '30.12.').bank_text)
      const view = async () => (await analyseStored(w.db.client, w.settings, w.mem.t.bank_lines.filter(l => l.id === id) as never)).lines[0]
      const open = statementLine(lineOnPage(await view(), {}, y => LISTS[y], String), null)
      assert.deepEqual([open.date, open.books_on], ['2027-01-04', '2026-12-30'])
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

describe('the month in a title is the one it is booked in', () => {
  test('titleForMonth: „Januar 2027“, „01/2027“ and „Jänner 2027“; nothing else, and nothing within a month', () => {
    assert.equal(titleForMonth('Wolke – Januar 2027', '2027-01-04', '2026-12-30'), 'Wolke – Dezember 2026')
    assert.equal(titleForMonth('Wolke 01/2027', '2027-01-04', '2026-12-30'), 'Wolke 12/2026')
    assert.equal(titleForMonth('Wolke Jänner 2027', '2027-01-04', '2026-12-30'), 'Wolke Dezember 2026')
    assert.equal(titleForMonth('Wolke – Februar 2027', '2027-02-02', '2027-01-31'), 'Wolke – Januar 2027')
    for (const same of ['Wolke – März 2027', 'Wolke 2027', 'Rechnung 401/2027', 'Wolke 01/20271', 'Januar', '']) assert.equal(titleForMonth(same, '2027-01-04', '2026-12-30'), same)
    assert.equal(titleForMonth('Wolke – Januar 2027', '2027-01-04', '2027-01-31'), 'Wolke – Januar 2027')
    for (const none of ['', '2027-13-01', '30.12.2026', 'morgen']) assert.equal(titleForMonth('Wolke – Januar 2027', '2027-01-04', none), 'Wolke – Januar 2027')
  })
  test('a rule’s, for every template: as if its row had been made for that day', () => {
    for (const title_template of ['{vendor} – {month}', '{vendor} {month_short}', '{month_short} {vendor} ({month})', '{vendor}']) {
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
  test('a credit’s: a Privateinlage valued on 31.12. and posted in January is December’s', () => {
    const cells = [OWN, 'Privateinlage', '04.01.2027', '31.12.2026', '500,00', 'EUR']
    const credit = (o: Record<string, string> = {}) => buildIncomeBookingPayload(
      { transaction: transactionOfCells(cells)!, title: 'Privateinlage Januar 2027', ai_suggested: null } as unknown as MatchedIncomeTransaction, o, {})
    assert.deepEqual([credit().title, credit().date], ['Privateinlage Dezember 2026', '2026-12-31'])
    assert.deepEqual([credit({ date: '2027-01-04' }).title, credit({ title: 'Einlage Januar 2027' }).title], ['Privateinlage Januar 2027', 'Einlage Januar 2027'])
  })
})
