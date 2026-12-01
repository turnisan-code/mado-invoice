import './owner'
// Claude's stored answer on a statement line's row (PR 9c, lib/expenses/lines.ts lineRow →
// lib/expenses/analyse.ts withStoredAnswer, analyseCredit, withRuleFactNotes): an AI row is never
// „Bereit“, „Beleg fehlt“ when it needs a Beleg, the safety net of D15 (a business Steuerkonto
// without a Buchungsregel needs a Beleg or „ohne Beleg“), an answer the line has outgrown, a
// failure, a skip, a credit's answer, the fact guards' notes on a Buchungsregel's row (D20); the
// inputs hash, the line's receipt facts, „ohne Beleg“ in the review, the vendor hints' parser, and
// the row engine's modules staying SDK-free. Made-up accounts, names, IBANs, UIDs and stamps only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lineRow } from '../lines'
import { vendorsOf } from '../rules'
import {
  aiInputsHash, belegRequired, bookedOnBusinessAccount, lineAiInputs, lineReceiptOf, receiptIdentity,
  AI_LISTS_MISSING_NOTE, AI_OUTDATED_NOTE, AI_SKIPPED_NOTE, BELEG_NET_NOTE, HAND_RECEIPT_AI_NOTE, type AiContext,
} from '../ai-answer'
import { ruleFactNotes } from '../rule-facts'
import { incomeOutcomeOf } from '../income-guards'
import { OWN_TRANSFER_RULE_NOTE } from '../analyse'
import { RECEIPT_NO_TEXT_NOTE } from '../receipt-match'
import { parseReview } from '../review'
import { parseVendorHints, vendorHintsOf, MAX_VENDOR_HINTS } from '../input'
import * as answerModule from '../classifier-answer'
import * as classifierModule from '../classifier'
import { TEST_OWNER } from './owner'
import type { BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction } from '../types'
import type { BankLine, BankLineAiAnswer, BankLineReceiptSearch, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-11-20T08:00:00Z'
const LINE_ID = '11111111-1111-4111-8111-111111111111'
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [
    { id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 22, name: 'IG Erwerb von Leistungen' }, { id: 26, name: 'Drittland Erwerb von Leistungen' }, { id: 23, name: 'Keine Vorsteuer' }] },
    { id: 12, name: 'Miete und Pacht', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 13, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 14, name: 'Ungeklärte Ausgaben', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 23, name: 'Keine Vorsteuer' }] },
  ],
  revenue_accounts: [
    { id: 31, name: 'Privateinlagen (allgemein)', deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 32, name: 'Einnahmen', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }, { id: 24, name: 'Keine Umsatzsteuer' }] },
  ],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00', '4.90'] },
    { id: 22, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00', '10.00', '13.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
    { id: 24, name: 'Keine Umsatzsteuer', group: '1', tax_values: ['0.00'] },
    { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00', '10.00', '13.00'] },
    { id: 26, name: 'Drittland Erwerb von Leistungen', group: '2', tax_values: ['20.00'] },
  ],
  bank_accounts: [{ id: 40, name: 'Geschäftskonto - Musterbank' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}

const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Miete und Pacht', tax_account: 'Vorsteuer Inland',
  bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true,
  created_at: NOW, updated_at: NOW, ...o,
})
const RENT = rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['HAUSMANN PETER'] })
const RULES = [RENT]
const CTX: AiContext = { rules: RULES, hints: [] }

const SOFT_TEXT = 'Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Software GmbH|Abo Juli 2026'
const bankLine = (o: Partial<BankLine> = {}, text = SOFT_TEXT, amount = -49.9, date = '15.07.2026'): BankLine => ({
  id: LINE_ID, line_key: 'key-1', cells: [OWN, text, date, date, amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: OWN, booked_on: `${date.slice(6)}-${date.slice(3, 5)}-${date.slice(0, 2)}`, value_on: null, amount, currency: 'EUR',
  counterparty: '', bank_text: text, fee: null, status: 'open', review: {}, receipt_path: null, receipt_name: null,
  receipt_search: null, receipt_gmail: null, ai_answer: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
})

const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
// Claude's answer for the software debit: a domestic supplier's Abo on „Lizenzgebühren“
const ANSWER = {
  cost_account_id: 11, purchasetax_account_id: 21, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1,
  country: '', supplier_region: 'AT', vatin: '', foreign_vat: false, title: 'Muster Software – Juli 2026', category: 'Software',
  reasoning: 'Software-Abo eines österreichischen Anbieters.', requires_invoice: true, uncertain: SURE, skip: false,
}
// A private guess on a payment whose purpose Claude could not read (Bookmatic's audit case)
const PRIVATE = {
  ...ANSWER, cost_account_id: 13, purchasetax_account_id: 23, tax_percent: 0, title: 'Privatentnahme', category: 'Privatentnahme',
  reasoning: 'Zweck nicht lesbar.', requires_invoice: false, uncertain: { ...SURE, private: true },
}

// The answer as the classify route keeps it: the hash of the line as it is now, unless `stale`
const yearOf = (line: BankLine) => Number((line.review?.override?.date || line.booked_on).slice(0, 4))
function stored(answer: Record<string, unknown> | null, line: BankLine, o: Partial<BankLineAiAnswer> = {}, ctx: AiContext = CTX): BankLineAiAnswer {
  const kind = line.amount < 0 ? 'expense' : 'income'
  return { kind, model: 'claude-opus-5-5', at: NOW, inputs: aiInputsHash(lineAiInputs(line, kind, yearOf(line), ctx)), answer, error: null, ...o }
}
const withAnswer = (line: BankLine, answer: Record<string, unknown> | null = ANSWER, o: Partial<BankLineAiAnswer> = {}) =>
  ({ ...line, ai_answer: stored(answer, line, o) })
const build = (line: BankLine, lists: BookamatAccounts | null = LISTS, ctx: AiContext = CTX) =>
  lineRow(line, vendorsOf(RULES, lists), lists, ctx)
const expenseRow = (line: BankLine, lists: BookamatAccounts | null = LISTS, ctx: AiContext = CTX) => build(line, lists, ctx).row as MatchedTransaction
const notes = (row: { match_note?: string | null }) => (row.match_note ?? '').split(' · ').filter(Boolean)

// A receipt the line's Gmail search attached (9b), proven by its amount, with its text
const search = (o: Partial<BankLineReceiptSearch> = {}): BankLineReceiptSearch => ({
  at: NOW,
  chosen: { message_id: 'msg-a1', part_id: '1', file_name: 'Rechnung.pdf', subject: 'Ihre Rechnung', from: 'rechnung@muster.example', date: null, sha256: 'sha-a1', via: { kind: 'keyword', name: 'Muster Software' } },
  check: 'amount', read: null, text: 'Muster Software GmbH, Wien\nRechnung 910000000123\nNetto 41,58 EUR\nUSt 20 % 8,32 EUR\nGesamt 49,90 EUR',
  note: null, plain_note: null, candidates: [], failed: [], ...o,
})
const withSearch = (o: Partial<BankLineReceiptSearch> = {}, path = `${LINE_ID}/gmail-0000aaaa-sha-a1-Rechnung.pdf`) =>
  ({ receipt_path: path, receipt_name: 'Rechnung.pdf', receipt_search: search(o) })

describe('a debit Claude classified: its stored answer on the row, through the guards', () => {
  test('never „Bereit“: a sure answer that needs a Beleg is „Beleg fehlt“, the safety net naming every field, until one is attached — then „Prüfen“', () => {
    const row = expenseRow(withAnswer(bankLine()))
    assert.equal(row.status, 'missing_invoice')
    assert.deepEqual([row.ai_suggested?.source, row.ai_suggested?.certainty, row.ai_suggested?.cost_account_id, row.ai_suggested?.bank_account_id], ['ai', 'hoch', 11, 41])
    assert.equal(row.title, 'Muster Software – Juli 2026')
    assert.deepEqual(notes(row), [BELEG_NET_NOTE])
    for (const field of ['Steuerkonto', 'Vorsteuerkonto', 'USt-Satz', 'BA Betrag', 'Beleg', '„ohne Beleg“']) assert.ok(BELEG_NET_NOTE.includes(field), field)
    // A Beleg from Gmail with its text: „Prüfen“, never ready
    const proven = expenseRow(withAnswer(bankLine(withSearch())))
    assert.deepEqual([proven.status, proven.ai_suggested?.certainty, notes(proven)], ['needs_review', 'hoch', []])
    // One uploaded by hand: Claude did not read it, the row says so
    const hand = expenseRow(withAnswer(bankLine({ receipt_path: `${LINE_ID}/beleg.pdf`, receipt_name: 'beleg.pdf' })))
    assert.deepEqual([hand.status, notes(hand)], ['needs_review', [HAND_RECEIPT_AI_NOTE]])
    // A scan from Gmail (no text layer): the estimate rests on the bank data alone
    const scan = expenseRow(withAnswer(bankLine(withSearch({ text: null }))))
    assert.deepEqual([scan.status, notes(scan)], ['needs_review', [RECEIPT_NO_TEXT_NOTE]])
  })

  test('the statement’s own Zahlungsmittelkonto, found by its IBAN — never the one named after the bank', () => {
    const lists = { ...LISTS, bank_accounts: [{ id: 8, name: 'Geschäftskonto - Easybank', iban: 'DE89370400440532013000' }, { id: 9, name: 'Geschäftskonto - Musterbank', iban: OWN }] }
    assert.equal(expenseRow(withAnswer(bankLine()), lists).ai_suggested?.bank_account_id, 9)
  })

  test('D15: a business Steuerkonto without a Beleg is „Beleg fehlt“ even when Claude said none is needed; „ohne Beleg“ makes it „Prüfen“', () => {
    const unread = { ...ANSWER, cost_account_id: 14, title: 'Zahlung 9XQ27K41', category: 'Sonstiges', requires_invoice: false }
    const row = expenseRow(withAnswer(bankLine(), unread))
    assert.deepEqual([row.status, row.ai_suggested?.requires_invoice, notes(row)], ['missing_invoice', false, [BELEG_NET_NOTE]])
    const without = expenseRow(withAnswer(bankLine({ review: { no_receipt: true } }), unread))
    assert.deepEqual([without.status, notes(without)], ['needs_review', []])
    // „ohne Beleg“ also lets a row Claude said needs a Beleg be reviewed without one
    assert.equal(expenseRow(withAnswer(bankLine({ review: { no_receipt: true } }))).status, 'needs_review')
  })

  test('a private guess on an unreadable purpose needs no Beleg; the owner’s business Steuerkonto in its place does', () => {
    const guess = expenseRow(withAnswer(bankLine(), PRIVATE))
    assert.deepEqual([guess.status, guess.ai_suggested?.cost_account_id, guess.ai_suggested?.certainty, notes(guess)], ['needs_review', 13, 'niedrig', []])
    // The owner moves it to a business Steuerkonto, no Beleg: the net applies to what is booked
    const moved = expenseRow(withAnswer(bankLine({ review: { override: { cost_account_id: '14' } } }), PRIVATE))
    assert.deepEqual([moved.status, notes(moved)], ['missing_invoice', [BELEG_NET_NOTE]])
    // A split whose one line books a business Steuerkonto: the same
    const split = expenseRow(withAnswer(bankLine({ review: { lines: [{ label: 'a', amount_gross: 30, vat_percent: 0 }, { label: 'b', amount_gross: 19.9, vat_percent: 20, cost_account_id: 14 }] } }), PRIVATE))
    assert.equal(split.status, 'missing_invoice')
  })

  test('a row Claude was never asked about: the owner’s; „Beleg fehlt“ only once the owner set a business Steuerkonto for it without a Beleg', () => {
    const plain = expenseRow(bankLine())
    assert.deepEqual([plain.status, plain.ai_suggested, plain.ai_error, plain.match_note], ['unknown_vendor', undefined, undefined, null])
    const set = expenseRow(bankLine({ review: { override: { cost_account_id: '14' } } }))
    assert.deepEqual([set.status, notes(set)], ['missing_invoice', [BELEG_NET_NOTE]])
    assert.equal(expenseRow(bankLine({ review: { override: { cost_account_id: '13' } } })).status, 'unknown_vendor')
    assert.equal(expenseRow(bankLine({ review: { override: { cost_account_id: '14' }, no_receipt: true } })).status, 'unknown_vendor')
    assert.equal(build(bankLine()).ai, null)
  })

  test('an answer the line has outgrown is still shown, said to be outdated: the rules, its receipt, its year changed — not the same rules read in another order', () => {
    const line = withAnswer(bankLine())
    const fresh = build(line)
    assert.deepEqual(fresh.ai, { kind: 'expense', model: 'claude-opus-5-5', at: NOW, error: null, outdated: false })
    assert.ok(!notes(fresh.row).includes(AI_OUTDATED_NOTE))
    const second = rule({ id: 'r-other', name: 'Anderes', match_strings: ['NICHTS PASST'] })
    // Read in another order: the same
    const reordered = { rules: [second, ...RULES], hints: [] }
    const before = { ...bankLine(), ai_answer: stored(ANSWER, bankLine(), {}, { rules: [...RULES, second], hints: [] }) }
    assert.equal(build(before, LISTS, reordered).ai?.outdated, false)
    // A rule changed since: outdated, first note, the suggestion still there
    const changed = build(line, LISTS, { rules: [{ ...RENT, updated_at: '2026-11-21T09:00:00Z' }], hints: [] })
    assert.equal(changed.ai?.outdated, true)
    assert.equal(notes(changed.row)[0], AI_OUTDATED_NOTE)
    assert.equal((changed.row as MatchedTransaction).ai_suggested?.cost_account_id, 11)
    // A vendor hint added since
    assert.equal(build(line, LISTS, { rules: RULES, hints: [{ prefix: 'MUSTER', name: 'Muster Software GmbH', country: '' }] }).ai?.outdated, true)
    // A receipt attached since
    assert.equal(build({ ...line, ...withSearch() }).ai?.outdated, true)
    // Booked in another year (the owner moved the Buchungsdatum): that year's accounts
    assert.equal(build({ ...line, review: { override: { date: '2027-01-04' } } }).ai?.outdated, true)
  })

  test('a failed answer is the row’s ai_error; a skip leaves it the owner’s, with a note; without the year’s lists nothing unchecked is shown; an income answer is not a debit’s', () => {
    const failed = expenseRow({ ...bankLine(), ai_answer: stored(null, bankLine(), { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' }) })
    assert.deepEqual([failed.status, failed.ai_error, failed.ai_suggested], ['unknown_vendor', 'KI-Vorschlag fehlgeschlagen — 529 overloaded', undefined])
    const skipped = expenseRow(withAnswer(bankLine(), { ...ANSWER, cost_account_id: null, purchasetax_account_id: null, skip: true }))
    assert.deepEqual([skipped.status, skipped.ai_suggested, notes(skipped)], ['unknown_vendor', undefined, [AI_SKIPPED_NOTE]])
    const noLists = expenseRow(withAnswer(bankLine()), null)
    assert.deepEqual([noLists.ai_suggested, noLists.ai_error], [undefined, AI_LISTS_MISSING_NOTE])
    // Its title is Claude's all the same, lists or not (the duplicate check reads a „Privatentnahme“);
    // a skip keeps the counterparty either way
    const privNoLists = expenseRow(withAnswer(bankLine(), PRIVATE), null)
    assert.deepEqual([privNoLists.title, privNoLists.ai_suggested, privNoLists.status], ['Privatentnahme', undefined, 'unknown_vendor'])
    assert.equal(expenseRow(withAnswer(bankLine(), PRIVATE)).title, 'Privatentnahme')
    assert.equal(expenseRow(withAnswer(bankLine(), { ...ANSWER, skip: true }), null).title, expenseRow(bankLine()).title)
    const other = expenseRow({ ...bankLine(), ai_answer: { ...stored(ANSWER, bankLine()), kind: 'income' } })
    assert.deepEqual([other.status, other.ai_suggested, other.ai_error], ['unknown_vendor', undefined, undefined])
    assert.equal(build({ ...bankLine(), ai_answer: { ...stored(ANSWER, bankLine()), kind: 'income' } }).ai, null)
  })

  test('Bookmatic’s steps after the chain: a Gmail receipt attached without amount proof makes it „niedrig“; a receipt found and not attached is said plainly when no Beleg is needed', () => {
    const doubtful = expenseRow(withAnswer(bankLine(withSearch({ check: 'number' }))))
    assert.deepEqual([doubtful.status, doubtful.ai_suggested?.certainty], ['needs_review', 'niedrig'])
    const found = { chosen: null, check: null, text: null, note: '⚠ 2 Belege in Gmail gefunden, keiner sicher', plain_note: '2 Belege in Gmail gefunden, keiner sicher' }
    const plain = expenseRow(withAnswer(bankLine({ receipt_search: search(found), review: { no_receipt: true } }), { ...ANSWER, requires_invoice: false }))
    assert.deepEqual(notes(plain), ['2 Belege in Gmail gefunden, keiner sicher'])
    const needs = expenseRow(withAnswer(bankLine({ receipt_search: search(found) })))
    assert.deepEqual(notes(needs), [BELEG_NET_NOTE, '⚠ 2 Belege in Gmail gefunden, keiner sicher'])
  })

  test('no answer of Claude’s is a fixed rule’s or a Buchungsregel’s row', () => {
    const own = bankLine({}, `Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 ${TEST_OWNER.name}|Privat`, -500)
    const ownRow = build(withAnswer(own, ANSWER))
    assert.deepEqual([ownRow.row.title, ownRow.row.match_note, (ownRow.row as MatchedTransaction).ai_suggested?.source, ownRow.ai], ['Privatentnahme', OWN_TRANSFER_RULE_NOTE, 'rule', null])
    const rent = bankLine({}, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Hausmann Peter|Miete Juli', -700)
    const rentRow = build(withAnswer(rent, ANSWER))
    assert.deepEqual([(rentRow.row as MatchedTransaction).vendor?.id, rentRow.row.status, (rentRow.row as MatchedTransaction).ai_suggested, rentRow.ai], ['r-rent', 'ready', undefined, null])
  })
})

describe('a credit Claude classified: its stored answer, always „Prüfen“', () => {
  const CREDIT_TEXT = 'Gutschrift Überweisung FE/900002044|BKAUATWWXXX AT000000000000000044 Muster Studio GmbH|Projekt Juli'
  const credit = (o: Partial<BankLine> = {}, text = CREDIT_TEXT, amount = 480) => bankLine(o, text, amount)
  const INCOME = {
    revenue_account_id: 32, vat_account_id: 25, vat_percent: 20, country: '', vatin: '', title: 'Muster Studio – Projekt Juli',
    category: 'Dienstleistung', reasoning: 'Kundenzahlung.', certainty: 'hoch', uncertain: { account: false, vat: true }, skip: false,
  }
  test('checked again by the income guards; „Unsicher“ in the expense rows’ array shape; the AI’s title without an invoice number', () => {
    const line = withAnswer(credit(), INCOME)
    const built = build(line)
    const row = built.row as MatchedIncomeTransaction
    const tx = { ...row.transaction }
    const expected = incomeOutcomeOf(INCOME, { tx, lists: LISTS, vendors: vendorsOf(RULES, LISTS) })
    assert.equal(row.status, 'needs_review')
    assert.deepEqual(row.ai_suggested?.uncertain, ['vat_rate'])
    assert.deepEqual([row.ai_suggested?.revenue_account_id, row.ai_suggested?.vat_account_id, row.ai_suggested?.certainty, row.ai_suggested?.source], [32, 25, 'niedrig', 'ai'])
    assert.equal(row.title, 'Muster Studio – Projekt Juli')
    assert.equal(row.match_note, expected.note)
    assert.deepEqual(built.ai, { kind: 'income', model: 'claude-opus-5-5', at: NOW, error: null, outdated: false })
    // Its hash: the cells and the year only — a rule changed since does not outdate it
    assert.equal(build(line, LISTS, { rules: [{ ...RENT, updated_at: '2026-12-01T00:00:00Z' }], hints: [{ prefix: 'X', name: 'Y', country: 'DE' }] }).ai?.outdated, false)
  })
  test('with an invoice number in the bank text the title is „RN_<Nr> - <payer>“, as Bookmatic titled such a credit', () => {
    const numbered = credit({}, 'Gutschrift Überweisung FE/900002045|BKAUATWWXXX AT000000000000000045 Muster Studio GmbH|RN 202501901', 480)
    const row = build(withAnswer(numbered, INCOME)).row as MatchedIncomeTransaction
    assert.deepEqual([row.status, row.title], ['needs_review', 'RN_202501901 - Muster Studio GmbH'])
  })
  test('a skip: the owner’s, with a note; a failure: ai_error; a Privateinlage follows its fixed rule, whatever the answer', () => {
    const skipped = build(withAnswer(credit(), { ...INCOME, skip: true })).row as MatchedIncomeTransaction
    assert.deepEqual([skipped.status, skipped.ai_suggested], ['unknown', undefined])
    assert.ok(notes(skipped).includes(AI_SKIPPED_NOTE))
    const failed = build({ ...credit(), ai_answer: stored(null, credit(), { error: 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI' }) }).row as MatchedIncomeTransaction
    assert.deepEqual([failed.status, failed.ai_error], ['unknown', 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'])
    const deposit = credit({}, `Gutschrift Überweisung FE/900002060|BKAUATWWXXX AT000000000000000060 ${TEST_OWNER.name}|Private Einzahlung`, 500)
    const dep = build(withAnswer(deposit, INCOME))
    assert.deepEqual([(dep.row as MatchedIncomeTransaction).ai_suggested?.source, dep.ai], ['rule', null])
  })
})

describe('D20: a Buchungsregel’s row checked by the fact guards, as notes only', () => {
  const debit = (text: string, o: Partial<BankLine> = {}, amount = -59.38) => bankLine(o, text, amount)
  const rowOf = (rules: BookingRule[], line: BankLine) => lineRow(line, vendorsOf(rules, LISTS), LISTS, { rules, hints: [] }).row as MatchedTransaction
  const changes = /→|eingesetzt|gesetzt|entfernt/

  test('an IG Erwerb on a rule without a country and without a UID: region and UID said, the row „Prüfen“, the rule’s accounts as they are', () => {
    const cloud = rule({ id: 'r-cloud', name: 'Cloud Dienst', match_strings: ['MUSTER CLOUD'], cost_account: 'Lizenzgebühren', tax_account: 'IG Erwerb von Leistungen' })
    const row = rowOf([cloud], debit('Abbuchung SEPA-Lastschrift OG/900002033|BKAUATWWXXX AT000000000000000033 Muster Cloud Ltd|Juli'))
    assert.deepEqual([row.vendor?.id, row.vendor?.purchasetax_account_id, row.vendor?.tax_percent, row.status, row.ai_suggested], ['r-cloud', 22, 20, 'needs_review', undefined])
    const said = notes(row)
    assert.equal(said.length, 2)
    assert.match(said[0], /^⚠ Buchungsregel „Cloud Dienst“: Land „AT“ \(Inland\), aber Vorsteuerkonto „IG Erwerb von Leistungen“/)
    assert.match(said[1], /^⚠ Buchungsregel „Cloud Dienst“: UID-Nummer fehlt/)
    for (const n of said) assert.doesNotMatch(n, changes)
  })

  test('a reverse charge at 0 %, the owner’s own UID: said; a rule that fits its accounts says nothing and stays „Bereit“', () => {
    const rc0 = rule({ id: 'r-rc0', name: 'Hosting IE', match_strings: ['MUSTER HOSTING'], cost_account: 'Lizenzgebühren', tax_account: 'IG Erwerb von Leistungen', tax_percent: 0, country: 'IE', vatin: 'IE9876543WH' })
    const said = notes(rowOf([rc0], debit('Abbuchung SEPA-Lastschrift OG/900002034|BKAUATWWXXX AT000000000000000034 Muster Hosting Ltd|Juli')))
    assert.equal(said.length, 1)
    assert.match(said[0], /^⚠ Buchungsregel „Hosting IE“: Reverse Charge \(„IG Erwerb von Leistungen“\) mit 0 % USt/)
    const ownUid = rule({ id: 'r-own', name: 'Büro Wien', match_strings: ['MUSTER BUERO'], vatin: TEST_OWNER.vatin })
    const own = rowOf([ownUid], debit('Abbuchung SEPA-Lastschrift OG/900002035|BKAUATWWXXX AT000000000000000035 Muster Buero GmbH|Juli'))
    assert.deepEqual([own.status, notes(own).length], ['needs_review', 1])
    assert.match(notes(own)[0], new RegExp(`UID „${TEST_OWNER.vatin}“ ist deine eigene UID`))
    const rent = rowOf(RULES, debit('Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Hausmann Peter|Miete Juli', {}, -700))
    assert.deepEqual([rent.status, rent.match_note], ['ready', null])
  })

  test('foreign VAT on the receipt of a rule on „Vorsteuer Inland“: said with the region, the row „Prüfen“; „Kein Beleg“ stays as it is', () => {
    const shop = rule({ id: 'r-shop', name: 'Muster Shop DE', match_strings: ['MUSTER SHOP'], cost_account: 'Lizenzgebühren', country: 'DE', vatin: 'DE123456789', skip_receipt: false })
    const text = 'Abbuchung SEPA-Lastschrift OG/900002036|BKAUATWWXXX DE00000000000000000036 Muster Shop GmbH|Bestellung 4711'
    const receipt = withSearch({
      text: 'Muster Shop GmbH, Berlin\nUSt-IdNr. DE123456789\nRechnung 2026-0815\nNetto 49,90 EUR\nMwSt. 19 % 9,48 EUR\nGesamt 59,38 EUR',
      read: { amount: 59.38, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: '2026-0815', date: '2026-07-14', vatin: 'DE123456789', document_type: 'invoice' },
      chosen: { ...search().chosen!, via: { kind: 'keyword', name: 'Muster Shop' } },
    })
    const row = rowOf([shop], debit(text, receipt))
    assert.equal(row.status, 'needs_review')
    const said = notes(row).filter(n => n.startsWith('⚠ Buchungsregel'))
    assert.match(said[0], /^⚠ Buchungsregel „Muster Shop DE“ bucht „Vorsteuer Inland“ mit 20 %: Ausländischer Beleg \(DE\) — ausländische USt ist hier nicht abziehbar/)
    assert.match(said[1], /Land „DE“ \(EU\), aber Vorsteuerkonto „Vorsteuer Inland“/)
    // Without its receipt the rule's own data alone: the region, and „Kein Beleg“ stays
    const bare = rowOf([shop], debit(text))
    assert.equal(bare.status, 'no_invoice')
    assert.equal(notes(bare).filter(n => n.startsWith('⚠ Buchungsregel')).length, 1)
  })

  test('ruleFactNotes reads the facts it is given, never more: no receipt, no foreign VAT', () => {
    const shop = vendorsOf([rule({ id: 'r', name: 'R', match_strings: ['X'], cost_account: 'Lizenzgebühren' })], LISTS)[0]
    assert.deepEqual(ruleFactNotes(shop, LISTS, {}), [])
  })
})

describe('the inputs hash, the line’s receipt, the safety net', () => {
  const line = bankLine()
  test('the same inputs give the same hash; each input changes it; a re-search of the same PDF under a new copy does not', () => {
    const base = lineAiInputs(line, 'expense', 2026, CTX)
    const h = aiInputsHash(base)
    assert.match(h, /^v1-[0-9a-f]{28}$/)
    assert.equal(aiInputsHash(lineAiInputs(line, 'expense', 2026, { rules: [...RULES], hints: [] })), h)
    for (const other of [
      lineAiInputs({ ...line, cells: [...line.cells.slice(0, 4), '-49,91', 'EUR'] }, 'expense', 2026, CTX),
      lineAiInputs(line, 'expense', 2027, CTX),
      lineAiInputs(line, 'expense', 2026, { rules: [], hints: [] }),
      lineAiInputs(line, 'expense', 2026, { rules: RULES, hints: [{ prefix: 'PAYPAL *', name: 'Muster', country: 'DE' }] }),
      lineAiInputs({ ...line, receipt_path: `${LINE_ID}/beleg.pdf` }, 'expense', 2026, CTX),
    ]) assert.notEqual(aiInputsHash(other), h)
    const a = { ...line, ...withSearch({}, `${LINE_ID}/gmail-0000aaaa-sha-a1-Rechnung.pdf`) }
    const b = { ...line, ...withSearch({}, `${LINE_ID}/gmail-1111bbbb-sha-a1-Rechnung.pdf`) }
    assert.equal(receiptIdentity(a), receiptIdentity(b))
    assert.equal(aiInputsHash(lineAiInputs(a, 'expense', 2026, CTX)), aiInputsHash(lineAiInputs(b, 'expense', 2026, CTX)))
  })

  test('the line’s receipt as the guards read it: the search’s text and UID, a list PDF’s text, a hand upload unread, none', () => {
    assert.deepEqual(lineReceiptOf(bankLine(withSearch({ read: { amount: 49.9, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: null, vatin: 'ATU99999999', document_type: 'invoice' } }))).facts, { state: 'read', vatin: 'ATU99999999' })
    assert.deepEqual(lineReceiptOf(bankLine(withSearch({ text: '  ' }))).facts, { state: 'unread', vatin: null })
    const list = lineReceiptOf(bankLine({ receipt_path: `${LINE_ID}/gmail-x.pdf`, receipt_gmail: { candidate: { message_id: 'm', part_id: '2' } as never, name: 'R.pdf', extracted: {}, unreadable: false, sha256: 'abc', text: 'Rechnung' } }))
    assert.deepEqual([list.kind, list.attached, list.text, list.facts.state], ['list', true, 'Rechnung', 'read'])
    assert.deepEqual(lineReceiptOf(bankLine({ receipt_path: `${LINE_ID}/beleg.pdf` })), { kind: 'hand', attached: true, text: null, facts: { state: 'unread' }, note: null, plainNote: null })
    assert.deepEqual(lineReceiptOf(bankLine()).facts, { state: 'none' })
  })

  test('belegRequired: the Steuerkonto booked (the owner’s first, each split line’s), a Beleg attached, „ohne Beleg“, a rule', () => {
    const row = { ...expenseRow(withAnswer(bankLine())) }
    assert.equal(belegRequired(row, {}, LISTS, false), true)
    assert.equal(belegRequired(row, {}, LISTS, true), false)
    assert.equal(belegRequired(row, { no_receipt: true }, LISTS, false), false)
    assert.equal(belegRequired(row, { override: { cost_account_id: '13' } }, LISTS, false), false)
    // An id no list knows counts as business; none at all books nothing (the validation refuses it)
    assert.equal(bookedOnBusinessAccount({ vendor: null, ai_suggested: undefined }, { override: { cost_account_id: '999' } }, LISTS), true)
    assert.equal(bookedOnBusinessAccount({ vendor: null, ai_suggested: undefined }, {}, LISTS), false)
    const rent = build(bankLine({}, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Hausmann Peter|Miete Juli', -700)).row as MatchedTransaction
    assert.equal(belegRequired(rent, {}, LISTS, false), false)
  })
})

describe('what the routes accept: „ohne Beleg“, the vendor hints', () => {
  test('parseReview keeps „ohne Beleg“ when true, drops it when false, refuses anything else', () => {
    assert.deepEqual(parseReview({ no_receipt: true, override: { cost_account_id: '14' } }), { override: { cost_account_id: '14' }, no_receipt: true })
    assert.deepEqual(parseReview({ no_receipt: false }), {})
    assert.equal(parseReview({ no_receipt: 'ja' }), null)
  })
  test('parseVendorHints: trimmed, the country as bookamat writes it, a note left empty none; anything else refused; none stored is none', () => {
    assert.deepEqual(parseVendorHints([{ prefix: ' PAYPAL *MUSTER ', name: ' Muster Verlag ', country: 'de', note: ' Bücher ' }, { prefix: 'PADDLE.NET', name: 'Paddle', country: 'uk', note: '' }]), [
      { prefix: 'PAYPAL *MUSTER', name: 'Muster Verlag', country: 'DE', note: 'Bücher' },
      { prefix: 'PADDLE.NET', name: 'Paddle', country: 'GB' },
    ])
    assert.deepEqual(parseVendorHints([{ prefix: 'NUKI', name: 'Nuki Home Solutions GmbH', country: '' }]), [{ prefix: 'NUKI', name: 'Nuki Home Solutions GmbH', country: '' }])
    assert.deepEqual(parseVendorHints(null), [])
    for (const bad of [
      'NUKI', {}, [null], [{ prefix: '', name: 'x', country: '' }], [{ prefix: 'x', name: '  ', country: '' }], [{ prefix: 'x', name: 'y', country: 'Austria' }],
      [{ prefix: 'x', name: 'y', country: '', extra: 1 }], [{ prefix: 'x'.repeat(61), name: 'y', country: '' }], [{ prefix: 'x', name: 'y', country: '', note: 'n'.repeat(301) }],
      [{ prefix: 1, name: 'y', country: '' }], Array.from({ length: MAX_VENDOR_HINTS + 1 }, (_, i) => ({ prefix: `P${i}`, name: 'y', country: '' })),
    ]) assert.equal(parseVendorHints(bad), null, JSON.stringify(bad).slice(0, 60))
    assert.deepEqual(vendorHintsOf([{ prefix: '' }]), [])
  })
})

describe('the row engine stays SDK-free', () => {
  test('classifier.ts re-exports the answer’s reading from classifier-answer.ts: one function each', () => {
    for (const name of ['guardedExpenseSuggestion', 'parseExpenseSuggestion', 'modelId', 'modelNumber', 'UNCERTAIN_PARTS'] as const) {
      assert.equal(classifierModule[name], answerModule[name], name)
    }
  })
  test('lib/expenses/analyse.ts and everything it loads import no package, no node module and no server module', () => {
    const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const find = (base: string) => ['', '.ts', '/index.ts'].map(s => base + s).find(f => existsSync(f) && statSync(f).isFile())
    const seen = new Set<string>()
    const outside: string[] = []
    const walk = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(/^\s*(?:import|export)\s+(?!type\b)([^;]*?)\sfrom\s+['"]([^'"]+)['"]/gm)) {
        const inner = /^\{([\s\S]*)\}$/.exec(m[1].trim())
        if (inner && inner[1].split(',').map(s => s.trim()).filter(Boolean).every(s => s.startsWith('type '))) continue
        const spec = m[2]
        const base = spec.startsWith('@/') ? join(src, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(file), spec) : null
        const next = base ? find(base) : undefined
        if (next) walk(next)
        else outside.push(spec)
      }
    }
    walk(join(src, 'lib/expenses/analyse.ts'))
    assert.deepEqual(outside, [])
    for (const f of ['classifier-answer.ts', 'ai-answer.ts', 'rule-facts.ts', 'income-guards.ts', 'classifier-guards.ts']) {
      assert.ok(seen.has(join(src, 'lib/expenses', f)), f)
    }
    for (const f of ['classifier.ts', 'income-classifier.ts', 'pdf-reader.ts', 'classify.ts', 'lines.ts']) {
      assert.ok(!seen.has(join(src, 'lib/expenses', f)), f)
    }
  })
})
