import './owner'
// Claude's stored answer on a statement line's row (PR 9c, lib/expenses/lines.ts lineRow →
// lib/expenses/analyse.ts withStoredAnswer, analyseCredit, withRuleFactNotes): an AI row is never
// „Bereit“, „Beleg fehlt“ when it needs a Beleg, the safety net of D15 (a business Steuerkonto
// without a Buchungsregel needs a Beleg or „ohne Beleg“), an answer the line has outgrown, a
// failure, a skip, a credit's answer, the fact guards' notes on a Buchungsregel's row (D20); the
// inputs hash, the line's receipt facts (D23: a Beleg by hand Mado read), „ohne Beleg“ in the
// review, the vendor hints' parser, and the row engine's modules staying SDK-free. PR 9c review: the net on a fixed rule's row moved off
// its Steuerkonto and private accounts by name only, a stored answer that cannot be read, how often
// a failure is asked again by itself, the built-in vendor hints, a credit's invoice number and
// questions, a Mado document's credit. Made-up accounts, names, IBANs, UIDs and stamps only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lineRow } from '../lines'
import { vendorsOf } from '../rules'
import {
  aiInputsHash, autoAskAllowed, belegNetCovers, belegRequired, bookedOnBusinessAccount, bookedPrivately, failedAttempts, fixedRuleAccountOf, isPrivateAccountName,
  lineAiInputs, lineReceiptOf, receiptIdentity,
  AI_AUTO_RETRIES, AI_LISTS_MISSING_NOTE, AI_OUTDATED_NOTE, AI_SKIPPED_NOTE, AI_UNREADABLE_NOTE, BELEG_NET_NOTE, HAND_RECEIPT_AI_NOTE, type AiContext,
} from '../ai-answer'
import { ruleFactNotes } from '../rule-facts'
import { incomeOutcomeOf, unsuggestedIncomeNote, withoutMadoQuestion, NO_NUMBER_MADO_NOTE } from '../income-guards'
import { incomeInvoiceNumbers } from '../invoice-parsing'
import { ownCreditNote, refundQuestion } from '../refunds'
import { buildIncomeBookingPayload } from '../booking-payload'
import { madoCreditRow } from '../statement'
import { DEFAULT_VENDOR_HINTS, vendorHintsInEffect } from '../vendor-hints'
import { OWN_TRANSFER_RULE_NOTE } from '../analyse'
import { RECEIPT_NO_TEXT_NOTE } from '../receipt-match'
import { parseReview } from '../review'
import { parseVendorHints, vendorHintsOf, MAX_VENDOR_HINTS } from '../input'
import * as answerModule from '../classifier-answer'
import * as classifierModule from '../classifier'
import { TEST_OWNER } from './owner'
import type { BookamatAccounts, MatchedIncomeTransaction, MatchedTransaction } from '../types'
import type { BankLine, BankLineAiAnswer, BankLineHandRead, BankLineReceiptSearch, BookingRule } from '@/types'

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
const RENT = rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['TESTVERMIETER MAX'] })
const RULES = [RENT]
const CTX: AiContext = { hints: [] }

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

// The answer as the classify route keeps it: the hash of the line as it is now
const yearOf = (line: BankLine) => Number((line.review?.override?.date || line.booked_on).slice(0, 4))
function stored(answer: Record<string, unknown> | null, line: BankLine, o: Partial<BankLineAiAnswer> = {}): BankLineAiAnswer {
  const kind = line.amount < 0 ? 'expense' : 'income'
  return { kind, model: 'claude-opus-5-5', at: NOW, inputs: aiInputsHash(lineAiInputs(line, kind, yearOf(line))), answer, error: null, ...o }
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

  test('an answer the line has outgrown — the receipt text Claude read or its year changed — is not used: no suggestion, no title of Claude’s, the outdated note; the row is the owner’s', () => {
    const line = withAnswer(bankLine())
    const fresh = build(line)
    assert.deepEqual(fresh.ai, { kind: 'expense', model: 'claude-opus-5-5', at: NOW, error: null, outdated: false, autoAsk: false })
    assert.ok(!notes(fresh.row).includes(AI_OUTDATED_NOTE))
    // A receipt from Gmail with its text attached since: not used, said; the row needs no Beleg now (it has one)
    const receipt = build({ ...line, ...withSearch() })
    const r = receipt.row as MatchedTransaction
    assert.equal(receipt.ai?.outdated, true)
    assert.deepEqual([r.ai_suggested, r.title, r.status, notes(r)], [undefined, expenseRow(bankLine(withSearch())).title, 'unknown_vendor', [AI_OUTDATED_NOTE]])
    // The Beleg the safety net asks for, uploaded by hand since (Claude reads no hand upload), or a
    // scan from Gmail without text: the answer stands — „Prüfen“, the receipt's note, no outdated note
    for (const [since, note] of [
      [{ receipt_path: `${LINE_ID}/beleg.pdf`, receipt_name: 'beleg.pdf' }, HAND_RECEIPT_AI_NOTE],
      [withSearch({ text: null }), RECEIPT_NO_TEXT_NOTE],
    ] as const) {
      const kept = build({ ...line, ...since })
      const k = kept.row as MatchedTransaction
      assert.equal(kept.ai?.outdated, false)
      assert.deepEqual([k.ai_suggested?.cost_account_id, k.title, k.status, notes(k)], [11, 'Muster Software – Juli 2026', 'needs_review', [note]])
    }
    // Booked in another year (the owner moved the Buchungsdatum): another year's accounts — not used;
    // the safety net as for a row never asked (no Steuerkonto set: none)
    const moved = build({ ...line, review: { override: { date: '2027-01-04' } } })
    const m = moved.row as MatchedTransaction
    assert.equal(moved.ai?.outdated, true)
    assert.deepEqual([m.ai_suggested, m.title, m.status, notes(m)], [undefined, expenseRow(bankLine()).title, 'unknown_vendor', [AI_OUTDATED_NOTE]])
    // … the owner then sets a business Steuerkonto, no Beleg: the net applies after the note
    const set = expenseRow({ ...line, review: { override: { date: '2027-01-04', cost_account_id: '14' } } })
    assert.deepEqual([set.status, notes(set)], ['missing_invoice', [AI_OUTDATED_NOTE, BELEG_NET_NOTE]])
    // An outgrown failure: the note only, not its error
    const failedLine = { ...bankLine(), ai_answer: stored(null, bankLine(), { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' }) }
    const failed = build({ ...failedLine, ...withSearch() })
    assert.deepEqual([(failed.row as MatchedTransaction).ai_error, notes(failed.row), failed.ai?.outdated, failed.ai?.error], [undefined, [AI_OUTDATED_NOTE], true, 'KI-Vorschlag fehlgeschlagen — 529 overloaded'])
  })

  test('the rules and the vendor hints never outdate an answer: a rule changed or added, a hint added — the answer is used as it is', () => {
    const line = withAnswer(bankLine())
    const second = rule({ id: 'r-other', name: 'Anderes', match_strings: ['NICHTS PASST'] })
    for (const [rules, hints] of [
      [[{ ...RENT, updated_at: '2026-11-21T09:00:00Z' }], []],
      [[...RULES, second], []],
      [RULES, [{ prefix: 'MUSTER', name: 'Muster Software GmbH', country: '' }]],
    ] as const) {
      const built = lineRow(line, vendorsOf([...rules], LISTS), LISTS, { hints: [...hints] })
      assert.equal(built.ai?.outdated, false)
      assert.equal((built.row as MatchedTransaction).ai_suggested?.cost_account_id, 11)
      assert.ok(!notes(built.row).includes(AI_OUTDATED_NOTE))
    }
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
    const rent = bankLine({}, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juli', -700)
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
    assert.deepEqual(built.ai, { kind: 'income', model: 'claude-opus-5-5', at: NOW, error: null, outdated: false, autoAsk: false })
    // Its hash: the cells and the year only — a hint added since does not outdate it
    assert.equal(build(line, LISTS, { hints: [{ prefix: 'X', name: 'Y', country: 'DE' }] }).ai?.outdated, false)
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
  const rowOf = (rules: BookingRule[], line: BankLine) => lineRow(line, vendorsOf(rules, LISTS), LISTS, { hints: [] }).row as MatchedTransaction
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
    const rent = rowOf(RULES, debit('Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juli', {}, -700))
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
  test('the same inputs give the same hash; the kind, the cells, the year and the receipt text a debit’s Claude reads change it; a hand upload and a re-search of the same PDF under a new copy do not', () => {
    const base = lineAiInputs(line, 'expense', 2026)
    const h = aiInputsHash(base)
    assert.match(h, /^v3-[0-9a-f]{28}$/)
    assert.equal(aiInputsHash(lineAiInputs({ ...line }, 'expense', 2026)), h)
    // Only what the answer rests on: no rule, no hint among the inputs
    assert.deepEqual(Object.keys(base), ['kind', 'cells', 'year', 'receipt'])
    assert.deepEqual(Object.keys(lineAiInputs(line, 'income', 2026)), ['kind', 'cells', 'year'])
    for (const other of [
      lineAiInputs({ ...line, cells: [...line.cells.slice(0, 4), '-49,91', 'EUR'] }, 'expense', 2026),
      lineAiInputs(line, 'expense', 2027),
      lineAiInputs(line, 'income', 2026),
      lineAiInputs({ ...line, ...withSearch() }, 'expense', 2026),
    ]) assert.notEqual(aiInputsHash(other), h)
    // Receipts Claude reads no text of: the inputs of no receipt
    assert.equal(aiInputsHash(lineAiInputs({ ...line, receipt_path: `${LINE_ID}/beleg.pdf` }, 'expense', 2026)), h)
    assert.equal(aiInputsHash(lineAiInputs({ ...line, ...withSearch({ text: null }) }, 'expense', 2026)), h)
    const a = { ...line, ...withSearch({}, `${LINE_ID}/gmail-0000aaaa-sha-a1-Rechnung.pdf`) }
    const b = { ...line, ...withSearch({}, `${LINE_ID}/gmail-1111bbbb-sha-a1-Rechnung.pdf`) }
    assert.equal(receiptIdentity(a), receiptIdentity(b))
    assert.equal(aiInputsHash(lineAiInputs(a, 'expense', 2026)), aiInputsHash(lineAiInputs(b, 'expense', 2026)))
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
    const rent = build(bankLine({}, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juli', -700)).row as MatchedTransaction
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

describe('D15 (review): a fixed rule’s row is exempt only on the rule’s Steuerkonto; private only a „Privatentnahmen …“ account', () => {
  const GELDVERKEHR = { id: 15, name: 'Geschäftskonto & Geldverkehr', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }] }
  const UNI = { id: 16, name: 'Weiterbildung Privatuniversität', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] }
  const SACH = { id: 17, name: 'Privatentnahmen (Sachentnahmen)', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }] }
  const FIXED: BookamatAccounts = { ...LISTS, cost_accounts: [...LISTS.cost_accounts, GELDVERKEHR, UNI, SACH] }
  const OWN_TEXT = `Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 ${TEST_OWNER.name}|Privat`
  const CARD_TEXT = 'Abbuchung SEPA-Lastschrift OG/900001026|BKAUATWWXXX AT000000000000000003 card complete Service Bank AG|Monatsrechnung 10/2026'
  const fixedBuilt = (text: string, o: Partial<BankLine> = {}, lists: BookamatAccounts | null = FIXED) =>
    lineRow(bankLine(o, text, -500), vendorsOf(RULES, lists), lists, CTX)
  const fixedRow = (text: string, o: Partial<BankLine> = {}, lists: BookamatAccounts | null = FIXED) => fixedBuilt(text, o, lists).row as MatchedTransaction
  const split = (...accounts: (number | undefined)[]) => accounts.map((id, k) => ({ label: `Zeile ${k + 1}`, amount_gross: 250, vat_percent: 0, ...(id ? { cost_account_id: id } : {}) }))

  test('an own transfer on the rule’s „Privatentnahmen (allgemein)“: exempt; moved onto a business Steuerkonto: „Beleg fehlt“ with the net’s note, until a Beleg or „ohne Beleg“', () => {
    const asRuled = fixedRow(OWN_TEXT)
    assert.deepEqual([asRuled.status, asRuled.match_note, fixedRuleAccountOf(asRuled)], ['needs_review', OWN_TRANSFER_RULE_NOTE, 13])
    assert.equal(belegRequired(asRuled, {}, FIXED, false), false)
    const review = { override: { cost_account_id: '11' } }
    const moved = fixedRow(OWN_TEXT, { review })
    assert.deepEqual([moved.status, notes(moved)], ['missing_invoice', [BELEG_NET_NOTE, OWN_TRANSFER_RULE_NOTE]])
    assert.equal(belegRequired(moved, review, FIXED, false), true)
    assert.equal(belegNetCovers(moved, review, FIXED), true)
    // Its Beleg, or „ohne Beleg“: as the rule's row again
    assert.equal(fixedRow(OWN_TEXT, { review, receipt_path: `${LINE_ID}/beleg.pdf` }).status, 'needs_review')
    assert.equal(fixedRow(OWN_TEXT, { review: { ...review, no_receipt: true } }).status, 'needs_review')
    // Another „Privatentnahmen …“ account: private, exempt
    assert.equal(fixedRow(OWN_TEXT, { review: { override: { cost_account_id: '17' } } }).status, 'needs_review')
    // Without the year's lists there is no rule's account: any business Steuerkonto the owner sets needs its Beleg
    const noLists = fixedRow(OWN_TEXT, { review }, null)
    assert.equal(fixedRuleAccountOf(noLists), null)
    assert.equal(noLists.status, 'missing_invoice')
    // Never an AI row
    assert.equal(fixedBuilt(OWN_TEXT, { review }).ai, null)
  })

  test('a card settlement on its „Geschäftskonto & Geldverkehr“: exempt (the rule’s own „Beleg fehlt“); purchases split onto a business Steuerkonto need the Beleg', () => {
    const asRuled = fixedRow(CARD_TEXT)
    assert.equal(fixedRuleAccountOf(asRuled), 15)
    assert.equal(belegRequired(asRuled, {}, FIXED, false), false)
    assert.ok(!notes(asRuled).includes(BELEG_NET_NOTE))
    // The fee on its account and a private purchase: still exempt
    const feeAndPrivate = { lines: split(undefined, 13) }
    assert.equal(belegRequired(asRuled, feeAndPrivate, FIXED, false), false)
    assert.ok(!notes(fixedRow(CARD_TEXT, { review: feeAndPrivate })).includes(BELEG_NET_NOTE))
    // A purchase on „Lizenzgebühren“: the net applies, its note first
    const withPurchase = { lines: split(undefined, 11) }
    assert.equal(belegRequired(asRuled, withPurchase, FIXED, false), true)
    const row = fixedRow(CARD_TEXT, { review: withPurchase })
    assert.deepEqual([row.status, notes(row)[0]], ['missing_invoice', BELEG_NET_NOTE])
    // The whole settlement moved onto another business Steuerkonto: the same
    assert.equal(belegRequired(asRuled, { override: { cost_account_id: '11' } }, FIXED, false), true)
  })

  test('private only by a „Privatentnahmen …“ title: a business Steuerkonto that merely holds „privat“ needs its Beleg', () => {
    assert.deepEqual(['Privatentnahmen (allgemein)', ' privatentnahmen (Sachentnahmen)', 'Privatentnahme'].map(isPrivateAccountName), [true, true, true])
    assert.deepEqual(['Weiterbildung Privatuniversität', 'Versicherung (privat)', 'Privat', 'Privateinlagen (allgemein)', '', null].map(isPrivateAccountName), [false, false, false, false, false, false])
    assert.equal(bookedOnBusinessAccount({ vendor: null, ai_suggested: undefined }, { override: { cost_account_id: '16' } }, FIXED), true)
    const row = expenseRow(bankLine({ review: { override: { cost_account_id: '16' } } }), FIXED)
    assert.deepEqual([row.status, notes(row)], ['missing_invoice', [BELEG_NET_NOTE]])
    assert.equal(expenseRow(bankLine({ review: { override: { cost_account_id: '17' } } }), FIXED).status, 'unknown_vendor')
  })
})

describe('a stored answer that cannot be read never takes the row down', () => {
  const throwing = <T extends object>(o: T): T => Object.defineProperty({ ...o }, 'skip', { enumerable: true, get() { throw new Error('unreadable answer') } })
  const quiet = <T>(f: () => T): { out: T; logged: unknown[][] } => {
    const logged: unknown[][] = []
    const real = console.error
    console.error = (...args: unknown[]) => { logged.push(args) }
    try { return { out: f(), logged } } finally { console.error = real }
  }
  test('a debit: the row as never asked, with ai_error „KI-Vorschlag nicht lesbar — erneut fragen“, logged; the safety net still applies', () => {
    const line = { ...bankLine(), ai_answer: stored(throwing(ANSWER), bankLine()) }
    const { out: built, logged } = quiet(() => build(line))
    const row = built.row as MatchedTransaction
    assert.deepEqual([row.status, row.ai_suggested, row.ai_error, row.title], ['unknown_vendor', undefined, AI_UNREADABLE_NOTE, expenseRow(bankLine()).title])
    assert.equal(built.ai?.error, AI_UNREADABLE_NOTE)
    assert.equal(logged.length, 1)
    assert.match(String(logged[0][0]), /stored AI answer not readable/)
    const set = quiet(() => expenseRow({ ...line, review: { override: { cost_account_id: '14' } } })).out
    assert.deepEqual([set.status, notes(set), set.ai_error], ['missing_invoice', [BELEG_NET_NOTE], AI_UNREADABLE_NOTE])
  })
  test('a credit: the row as never asked, with the same ai_error', () => {
    const CREDIT = 'Gutschrift Überweisung FE/900002044|BKAUATWWXXX AT000000000000000044 Muster Studio GmbH|Projekt Juli'
    const credit = bankLine({}, CREDIT, 480)
    const income = { revenue_account_id: 32, vat_account_id: 25, vat_percent: 20, country: '', vatin: '', title: 'X', category: 'Dienstleistung', reasoning: 'r', certainty: 'hoch', uncertain: { account: false, vat: false } }
    const { out, logged } = quiet(() => build({ ...credit, ai_answer: stored(throwing(income), credit) }))
    const row = out.row as MatchedIncomeTransaction
    assert.deepEqual([row.status, row.ai_suggested, row.ai_error], ['unknown', undefined, AI_UNREADABLE_NOTE])
    assert.equal(logged.length, 1)
  })
})

describe('asked again by itself: a failure at most twice more, then only „Erneut fragen“', () => {
  test('failures in a row, a failure stored without its count as one; the page sees the count and whether its run may ask', () => {
    assert.equal(AI_AUTO_RETRIES, 2)
    const fail = (attempts?: unknown) => ({ error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', ...(attempts !== undefined ? { attempts: attempts as number } : {}) })
    assert.deepEqual([null, { error: null }, fail(), fail(2), fail(3), fail('drei'), fail(0)].map(failedAttempts), [0, 0, 1, 2, 3, 1, 1])
    assert.deepEqual([null, fail(), fail(2), fail(3), fail(4), { error: null }].map(autoAskAllowed), [true, true, true, false, false, false])
    const view = (o: Partial<BankLineAiAnswer>) => build({ ...bankLine(), ai_answer: stored(null, bankLine(), o) }).ai
    assert.deepEqual([view({ error: 'x' })?.attempts, view({ error: 'x' })?.autoAsk], [1, true])
    assert.deepEqual([view({ error: 'x', attempts: 3 })?.attempts, view({ error: 'x', attempts: 3 })?.autoAsk], [3, false])
    const usable = build(withAnswer(bankLine())).ai
    assert.deepEqual([usable?.attempts, usable?.autoAsk], [undefined, false])
  })
})

describe('the vendor hints in effect: the owner’s, else Bookmatic’s built-in list', () => {
  test('none saved, an empty list or one the parser does not take: the built-in list, word for word; the owner’s list as saved otherwise; the editor’s list stays the saved one', () => {
    assert.deepEqual(DEFAULT_VENDOR_HINTS.map(h => [h.prefix, h.name, h.country, h.note]), [
      ['KLARNA*THOMANN', 'Thomann', 'DE', 'Musikinstrumente'],
      ['PADDLE.NET* KLANGIO', 'Klangio', 'PT', 'Software'],
      ['PADDLE.NET* IZOTOPE', 'iZotope', 'US', 'Audio-Software'],
      ['MOL*ASP GALERIEBEDARF', 'ASP-Galeriebedarf GmbH', 'DE', 'Künstlerbedarf, Sitz Hamburg'],
      ['MOL*NUKI', 'Nuki', 'AT', 'Smart Home'],
      ['SP IZOTOPE', 'iZotope', 'US', 'Audio-Software'],
      ['HOFA GMBH', 'HOFA-Plugins', 'DE', 'Audio-Plugins'],
    ])
    for (const none of [undefined, null, [], 'NUKI', [{ prefix: '' }]]) assert.equal(vendorHintsInEffect(none), DEFAULT_VENDOR_HINTS, JSON.stringify(none))
    const own = [{ prefix: 'PAYPAL *MUSTER', name: 'Muster Verlag', country: 'DE' }]
    assert.deepEqual(vendorHintsInEffect(own), own)
    assert.deepEqual(vendorHintsOf([]), [])
    assert.deepEqual(vendorHintsOf(undefined), [])
    // The built-in list passes the parser as it is: the settings page can save it unchanged
    assert.deepEqual(parseVendorHints(DEFAULT_VENDOR_HINTS.map(h => ({ ...h }))), DEFAULT_VENDOR_HINTS.map(h => ({ ...h })))
    assert.ok(Object.isFrozen(DEFAULT_VENDOR_HINTS) && DEFAULT_VENDOR_HINTS.every(h => Object.isFrozen(h)))
  })
})

describe('a credit Claude answered (review): its invoice number, its questions, a Mado document’s credit', () => {
  const INCOME = {
    revenue_account_id: 32, vat_account_id: 25, vat_percent: 20, country: '', vatin: '', title: 'Muster Studio – Projekt',
    category: 'Dienstleistung', reasoning: 'Kundenzahlung.', certainty: 'hoch', uncertain: { account: false, vat: false }, skip: false,
  }
  const credit = (text: string) => bankLine({}, text, 480)
  const NUMBERED = 'Gutschrift Überweisung FE/900002045|BKAUATWWXXX AT000000000000000045 Muster Studio GmbH|RN 202501901'
  const UNNUMBERED = 'Gutschrift Überweisung FE/900002044|BKAUATWWXXX AT000000000000000044 Muster Studio GmbH|Projekt Juli'
  const rowOf = (line: BankLine, lists: BookamatAccounts | null = LISTS) => build(line, lists).row as MatchedIncomeTransaction

  test('a row Claude answered names the bank text’s first invoice number — a suggestion, a skip, a failure — and the booking says it; never asked or no lists: none', () => {
    const line = credit(NUMBERED)
    const number = incomeInvoiceNumbers(rowOf(line).transaction)[0]
    assert.ok(number)
    const suggested = rowOf(withAnswer(line, INCOME))
    assert.equal(suggested.extracted_invoice_number, number)
    assert.match(buildIncomeBookingPayload(suggested, {}).description, new RegExp(`^Rechnung ${number} \\| `))
    assert.equal(rowOf(withAnswer(line, { ...INCOME, skip: true })).extracted_invoice_number, number)
    assert.equal(rowOf({ ...line, ai_answer: stored(null, line, { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' }) }).extracted_invoice_number, number)
    assert.equal(rowOf(line).extracted_invoice_number, null)
    assert.equal(rowOf(withAnswer(line, INCOME), null).extracted_invoice_number, null)
    // No number in the bank text: none
    assert.equal(rowOf(withAnswer(credit(UNNUMBERED), INCOME)).extracted_invoice_number, null)
  })

  test('without a suggestion — a failure, the lists missing — the row asks what Bookmatic’s row asks: the invoice-number question, a credit from an account of the owner’s', () => {
    const line = credit(UNNUMBERED)
    const failed = rowOf({ ...line, ai_answer: stored(null, line, { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' }) })
    assert.deepEqual([failed.ai_error, notes(failed)], ['KI-Vorschlag fehlgeschlagen — 529 overloaded', [NO_NUMBER_MADO_NOTE]])
    const noLists = rowOf(withAnswer(line, INCOME), null)
    assert.deepEqual([noLists.ai_error, notes(noLists)], [AI_LISTS_MISSING_NOTE, [NO_NUMBER_MADO_NOTE]])
    // From the owner's other business account, with an invoice number: the own-account note
    const own = credit(`Gutschrift Überweisung FE/900002046|BKAUATWWXXX ${TEST_OWNER.businessIbans[0]} ${TEST_OWNER.name}|RN 202501902`)
    const ownFailed = rowOf({ ...own, ai_answer: stored(null, own, { error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded' }) })
    const tx = ownFailed.transaction
    assert.ok(ownCreditNote(tx))
    assert.equal(ownFailed.match_note, unsuggestedIncomeNote(tx, vendorsOf(RULES, LISTS)))
    assert.ok(notes(ownFailed).includes(ownCreditNote(tx)!))
  })

  test('a Mado document’s credit asks neither whether it is a Mado invoice nor whether it is a refund — not in its note, not in front of Claude’s reasoning', () => {
    // Paid by the rent's payee (a Buchungsregel's), no invoice number: both questions
    const line = credit('Gutschrift Überweisung FE/900002047|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Guthaben Betriebskosten')
    const row = rowOf(withAnswer(line, INCOME))
    const vendors = vendorsOf(RULES, LISTS)
    const question = refundQuestion(row.transaction, vendors)
    assert.ok(question)
    assert.ok(notes(row).includes(NO_NUMBER_MADO_NOTE) && notes(row).includes(question!))
    assert.ok(row.ai_suggested?.reasoning.startsWith(question!))
    const shown = madoCreditRow(row, vendors)
    assert.ok(!notes(shown).includes(NO_NUMBER_MADO_NOTE) && !notes(shown).includes(question!))
    assert.ok(!shown.ai_suggested?.reasoning.includes(question!))
    assert.equal(shown.ai_suggested?.reasoning.trim().endsWith('Kundenzahlung.'), true)
    assert.equal(withoutMadoQuestion(`a · ${NO_NUMBER_MADO_NOTE} · b`), 'a · b')
    assert.equal(withoutMadoQuestion(NO_NUMBER_MADO_NOTE), null)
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

// ─── D23: a Beleg uploaded by hand, read by Mado ─────────────────────────────

const HAND_PATH = `${LINE_ID}/hand-0000aaaa-Beleg.pdf`
const HAND_SHA = 'a'.repeat(64)
const HAND_TEXT = 'Muster Software GmbH, Wien\nUID ATU99999999\nRechnung RE-2026-00123 vom 14.07.2026\nNetto 41,58 EUR\nUSt 20 % 8,32 EUR\nGesamt 49,90 EUR'
const handRead = (o: Partial<BankLineHandRead> = {}): BankLineHandRead => ({
  path: HAND_PATH, sha256: HAND_SHA, at: NOW, via: 'upload', pages: 1, text: HAND_TEXT,
  read: { amount: 49.9, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: 'RE-2026-00123', date: '2026-07-14', vatin: 'ATU99999999', document_type: 'invoice' },
  unread: null, ...o,
})
const withHand = (o: Partial<BankLineHandRead> = {}, path = HAND_PATH): Partial<BankLine> => ({
  receipt_path: path, receipt_name: 'Beleg.pdf',
  receipt_search: { at: NOW, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand: handRead(o) },
})
// The hash of the software debit with a Beleg by hand Mado did not read, as it was before D23: no
// stored answer changes until a read gives text
const UNREAD_HAND_HASH = 'v3-021093a99acca50a03311e0c78ba'

describe('D23: a Beleg by hand Mado read — what Claude and the guards read of it', () => {
  test('lineReceiptOf: its text and the reader’s UID; one not read (or a read of an earlier Beleg) exactly as before', () => {
    assert.deepEqual(lineReceiptOf(bankLine(withHand())), {
      kind: 'hand', attached: true, text: HAND_TEXT, facts: { state: 'read', vatin: 'ATU99999999' }, note: null, plainNote: null, hand: { unread: null, scan: false },
    })
    const unread = { kind: 'hand', attached: true, text: null, facts: { state: 'unread' }, note: null, plainNote: null }
    assert.deepEqual(lineReceiptOf(bankLine({ receipt_path: HAND_PATH })), unread)
    // the read of the Beleg it replaced: not this one's
    assert.deepEqual(lineReceiptOf(bankLine({ ...withHand(), receipt_path: `${LINE_ID}/hand-1111bbbb-Neu.pdf` })), unread)
    // read, no text layer (a scan); too large to read
    assert.deepEqual(lineReceiptOf(bankLine(withHand({ text: null }))).hand, { unread: null, scan: true })
    assert.deepEqual(lineReceiptOf(bankLine(withHand({ text: null }))).facts, { state: 'unread', vatin: 'ATU99999999' })
    assert.deepEqual(lineReceiptOf(bankLine(withHand({ text: null, read: null, pages: null, unread: 'too_large' }))).hand, { unread: 'too_large', scan: false })
  })
  test('which Beleg it is: its path and bytes once read; the inputs hash of one not read pinned as before, one read with text changes it', () => {
    assert.equal(receiptIdentity(bankLine(withHand())), `hand:${HAND_PATH}:${HAND_SHA}`)
    assert.equal(receiptIdentity(bankLine({ receipt_path: HAND_PATH })), `hand:${HAND_PATH}`)
    const hash = (o: Partial<BankLine>) => aiInputsHash(lineAiInputs(bankLine(o), 'expense', 2026))
    assert.equal(hash({ receipt_path: HAND_PATH }), UNREAD_HAND_HASH)
    assert.equal(hash({ ...withHand(), receipt_path: `${LINE_ID}/hand-1111bbbb-Neu.pdf` }), UNREAD_HAND_HASH)
    assert.equal(hash(withHand({ text: null })), UNREAD_HAND_HASH)
    assert.equal(hash(withHand({ text: null, read: null, unread: 'too_large' })), UNREAD_HAND_HASH)
    assert.notEqual(hash(withHand()), UNREAD_HAND_HASH)
    // the same bytes read again: the same answer
    assert.equal(hash(withHand({ at: '2026-11-21T08:00:00Z' })), hash(withHand()))
  })
  test('the row: the read’s number, date and total; Claude’s answer given with the read is „Prüfen“ without the hand note; one given before is outdated', () => {
    const row = expenseRow(bankLine(withHand()))
    assert.deepEqual([row.extracted_invoice_number, row.extracted_invoice_date, row.extracted_amount], ['RE-2026-00123', '2026-07-14', 49.9])
    const answered = expenseRow(withAnswer(bankLine(withHand())))
    assert.deepEqual([answered.status, answered.ai_suggested?.cost_account_id, notes(answered)], ['needs_review', 11, []])
    // a scan read: „Text nicht lesbar“; too large, not a PDF: not read by the KI
    assert.deepEqual(notes(expenseRow(withAnswer(bankLine(withHand({ text: null }))))), [RECEIPT_NO_TEXT_NOTE])
    for (const unread of ['too_large', 'not_pdf'] as const) {
      assert.deepEqual(notes(expenseRow(withAnswer(bankLine(withHand({ text: null, read: null, pages: null, unread }))))), [HAND_RECEIPT_AI_NOTE], unread)
    }
    // the answer given while the Beleg was not read yet: outdated by the read
    const before = withAnswer(bankLine({ receipt_path: HAND_PATH, receipt_name: 'Beleg.pdf' }))
    const after = build({ ...before, ...withHand() })
    assert.deepEqual([after.ai?.outdated, (after.row as MatchedTransaction).ai_suggested, notes(after.row).includes(AI_OUTDATED_NOTE)], [true, undefined, true])
  })
  test('D20: a Buchungsregel’s row reads the facts of its Beleg by hand once read — foreign VAT said; not read, nothing from it', () => {
    const shop = rule({ id: 'r-shop', name: 'Muster Shop DE', match_strings: ['MUSTER SHOP'], cost_account: 'Lizenzgebühren', country: 'DE', vatin: 'DE123456789', skip_receipt: false })
    const text = 'Abbuchung SEPA-Lastschrift OG/900002036|BKAUATWWXXX DE00000000000000000036 Muster Shop GmbH|Bestellung 4711'
    const rowOf = (o: Partial<BankLine>) => lineRow(bankLine(o, text, -59.38), vendorsOf([shop], LISTS), LISTS, { hints: [] }).row as MatchedTransaction
    const read = rowOf(withHand({
      text: 'Muster Shop GmbH, Berlin\nUSt-IdNr. DE123456789\nRechnung 2026-0815\nNetto 49,90 EUR\nMwSt. 19 % 9,48 EUR\nGesamt 59,38 EUR',
      read: { amount: 59.38, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: '2026-0815', date: '2026-07-14', vatin: 'DE123456789', document_type: 'invoice' },
    }))
    const said = notes(read).filter(n => n.startsWith('⚠ Buchungsregel'))
    assert.match(said[0], /^⚠ Buchungsregel „Muster Shop DE“ bucht „Vorsteuer Inland“ mit 20 %: Ausländischer Beleg \(DE\)/)
    assert.deepEqual([read.status, read.extracted_invoice_number, read.extracted_amount], ['needs_review', '2026-0815', 59.38])
    const unread = rowOf({ receipt_path: HAND_PATH, receipt_name: 'Beleg.pdf' })
    assert.equal(notes(unread).filter(n => n.startsWith('⚠ Buchungsregel')).length, 1)
  })
  test('bookedPrivately: only a debit that books „Privatentnahmen …“ Steuerkonten alone; none set is not', () => {
    const ai = expenseRow(withAnswer(bankLine())).ai_suggested!
    const row = (cost: number | null) => ({ vendor: null, ai_suggested: cost == null ? undefined : { ...ai, cost_account_id: cost } })
    assert.equal(bookedPrivately(row(13), {}, LISTS), true)
    assert.equal(bookedPrivately(row(11), {}, LISTS), false)
    assert.equal(bookedPrivately(row(null), {}, LISTS), false)
    assert.equal(bookedPrivately(row(11), { override: { cost_account_id: '13' } }, LISTS), true)
    assert.equal(bookedPrivately(row(13), { override: { cost_account_id: '14' } }, LISTS), false)
    // split: every line private, or not
    const split = (a: number, b: number) => ({ lines: [{ cost_account_id: a, amount: 20 }, { cost_account_id: b, amount: 29.9 }] }) as never
    assert.equal(bookedPrivately(row(11), split(13, 13), LISTS), true)
    assert.equal(bookedPrivately(row(13), split(13, 11), LISTS), false)
  })
})
