import './owner'
// „Als Buchungsregel speichern“ (PR 9c, lib/expenses/rule-from-row.ts): a Buchungsregel drafted
// from a debit no rule books — Claude's suggestion or the owner's fields, as the page shows the
// row —, never with a rate or BA values of its own (Bookmatic's „save as vendor“ wrote 20 % and
// BA 100/100). The draft is what POST /api/booking-rules takes, the rule fits the line it came
// from, and it books what the row booked. Made-up accounts, names, IBANs and UIDs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  keywordMatches, ruleDraftProblems, ruleFromRow, ruleFromRowFits, senderAddress, shortKeywords, MAX_KEYWORDS, RULE_TITLE_TEMPLATE, SHORT_KEYWORD, TEXT_MAX,
  type RuleDraft,
} from '../rule-from-row'
import { transactionOfCells } from '../csv-parser'
import { parseRule } from '../input'
import { vendorOf } from '../rules'
import { matchRules, generateTitle } from '../rule-match'
import { resolveExpenseDefaults, type AccountLookup } from '../row-defaults'
import { statementBankAccountId } from '../bank-account'
import { buildExpenseBookingPayload, payloadContext } from '../booking-payload'
import { TEST_OWNER } from './owner'
import type { AiSuggestion, BookamatAccounts, EasybankTransaction, MatchedTransaction, Vendor } from '../types'
import type { BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-11-20T08:00:00Z'
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [
    { id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 22, name: 'IG Erwerb von Leistungen' }] },
    { id: 12, name: 'Bewirtung', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 13, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 14, name: 'Fachliteratur', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    // The same title twice: a rule cannot name either
    { id: 15, name: 'Büromaterial', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 16, name: 'Büromaterial ', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
  ],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '13.00', '10.00', '4.90'] },
    { id: 22, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00', '13.00', '10.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
  ],
  bank_accounts: [{ id: 40, name: 'Geschäftskonto - Musterbank', iban: 'AT000000000000000040' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}
const costNames = new Map(LISTS.cost_accounts.map(a => [a.id, a.name]))
const costLookup: AccountLookup = id => LISTS.cost_accounts.find(a => a.id === id)
const CSV_BANK = statementBankAccountId(LISTS.bank_accounts, OWN)

const tx = (text: string, amount = -49.9, date = '15.07.2026'): EasybankTransaction => {
  const t = transactionOfCells([OWN, text, date, date, amount.toFixed(2).replace('.', ','), 'EUR'])
  assert.ok(t, text)
  return t
}
const SOFT = tx('Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Software GmbH|Abo Juli 2026')
// A card payment through a payment service, the merchant after its „*“, the city after „\“
const CARD = tx('Bezahlung Karte                              MC/900001027|E-COMM 23,80 0,00 01.07. 21:14|ZAHLDIENST *MUSTERSHOP\\WIEN', -23.8)

const suggestion = (o: Partial<AiSuggestion> = {}): AiSuggestion => ({
  cost_account_id: 11, purchasetax_account_id: 22, bank_account_id: 41, tax_percent: 13, deductibility_amount_percent: 60,
  country: 'DE', supplier_region: 'EU', vatin: 'DE123456789', title: 'Muster Software – Juli 2026', category: 'Software',
  reasoning: 'Software-Abo eines deutschen Anbieters.', requires_invoice: true, certainty: 'niedrig', uncertain: ['vat_rate'], source: 'ai', ...o,
})
const row = (t: EasybankTransaction, ai?: AiSuggestion, o: Partial<MatchedTransaction> = {}): MatchedTransaction => ({
  transaction: t, vendor: null, confidence: 0, gmail_message_id: null, gmail_subject: null, gmail_date: null, pdf_attachment_name: null,
  pdf_base64: null, extracted_invoice_date: null, extracted_invoice_number: null, extracted_amount: null, title: ai?.title ?? t.counterparty,
  status: ai ? 'needs_review' : 'unknown_vendor', ...(ai ? { ai_suggested: ai } : {}), ...o,
})
const defaultsOf = (r: Pick<MatchedTransaction, 'vendor' | 'ai_suggested'>, override: Record<string, string> = {}) =>
  resolveExpenseDefaults(r, override, id => costNames.get(id), CSV_BANK, costLookup)
const saved = (draft: ReturnType<typeof ruleFromRow>, id = 'r-new'): BookingRule => ({ ...draft, id, created_at: NOW, updated_at: NOW })

describe('a Buchungsregel from Claude’s suggestion: what the row books, never a default of its own', () => {
  test('the accounts by their title, the rate, BA Betrag and BA USt, the country, the UID — 13 % and BA 60, not 20 % and 100/100', () => {
    const draft = ruleFromRow({ row: row(SOFT, suggestion()), lists: LISTS })
    assert.deepEqual(
      [draft.cost_account, draft.tax_account, draft.tax_percent, draft.ba_amount, draft.ba_tax, draft.country, draft.vatin],
      ['Lizenzgebühren', 'IG Erwerb von Leistungen', 13, 60, 60, 'DE', 'DE123456789'],
    )
    // Bewirtung keeps its full Vorsteuer at half the amount, as the row books it
    const meal = ruleFromRow({ row: row(SOFT, suggestion({ cost_account_id: 12, purchasetax_account_id: 21, tax_percent: 10, deductibility_amount_percent: 50, category: 'Bewirtung', country: '', supplier_region: 'AT', vatin: '' })), lists: LISTS })
    assert.deepEqual([meal.cost_account, meal.tax_account, meal.tax_percent, meal.ba_amount, meal.ba_tax, meal.country, meal.vatin], ['Bewirtung', 'Vorsteuer Inland', 10, 50, 100, '', ''])
  })

  test('the owner’s fields win over Claude’s; a field cleared on purpose stays cleared', () => {
    const override = { cost_account_id: '14', purchasetax_account_id: '21', tax_percent: '10', deductibility_amount_percent: '80', deductibility_tax_percent: '70', country: 'at', vatin: '' }
    const draft = ruleFromRow({ row: row(SOFT, suggestion()), override, lists: LISTS })
    assert.deepEqual(
      [draft.cost_account, draft.tax_account, draft.tax_percent, draft.ba_amount, draft.ba_tax, draft.country, draft.vatin],
      ['Fachliteratur', 'Vorsteuer Inland', 10, 80, 70, 'AT', ''],
    )
  })

  test('a row the owner filled in by hand, no answer: the owner’s fields', () => {
    const override = { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20', deductibility_amount_percent: '40' }
    const draft = ruleFromRow({ row: row(SOFT), override, lists: LISTS })
    assert.deepEqual([draft.cost_account, draft.tax_account, draft.tax_percent, draft.ba_amount, draft.ba_tax, draft.category], ['Lizenzgebühren', 'Vorsteuer Inland', 20, 40, 40, ''])
  })

  test('what the Steuerkonto locks is what the rule books (Privatentnahmen 0 / 0)', () => {
    const draft = ruleFromRow({ row: row(SOFT, suggestion({ cost_account_id: 13, purchasetax_account_id: 23, tax_percent: 0, deductibility_amount_percent: 100 })), lists: LISTS })
    assert.deepEqual([draft.cost_account, draft.tax_account, draft.tax_percent, draft.ba_amount, draft.ba_tax], ['Privatentnahmen (allgemein)', 'Keine Vorsteuer', 0, 0, 0])
  })

  test('a title the year’s books have twice, an id they lack, no account at all: none — a rule could not name it', () => {
    assert.equal(ruleFromRow({ row: row(SOFT, suggestion({ cost_account_id: 15, purchasetax_account_id: 21 })), lists: LISTS }).cost_account, '')
    assert.equal(ruleFromRow({ row: row(SOFT, suggestion({ cost_account_id: 99 })), lists: LISTS }).cost_account, '')
    const none = ruleFromRow({ row: row(SOFT), lists: LISTS })
    assert.deepEqual([none.cost_account, none.tax_account], ['', ''])
    const noLists = ruleFromRow({ row: row(SOFT, suggestion()), lists: null })
    assert.deepEqual([noLists.cost_account, noLists.tax_account, noLists.bank_account, noLists.tax_percent], ['', '', '', 13])
  })

  test('the statement’s own Zahlungsmittelkonto is the rule’s „— das des Kontoauszugs —“; another the owner set is named', () => {
    assert.equal(ruleFromRow({ row: row(SOFT, suggestion()), lists: LISTS }).bank_account, '')
    assert.equal(ruleFromRow({ row: row(SOFT, suggestion()), override: { bank_account_id: '40' }, lists: LISTS }).bank_account, 'Geschäftskonto - Musterbank')
  })

  test('name and keyword: the payee the bank text prints, else the counterparty’s clean name; Claude’s category; the title „{vendor} {month_short}“; a Beleg needed; the receipt’s sender', () => {
    // A direct debit's counterparty is its purpose line: no keyword for next month's
    assert.equal(SOFT.counterparty, 'Abo Juli 2026')
    const draft = ruleFromRow({ row: row(SOFT, suggestion()), lists: LISTS, sender: 'Muster Software <Rechnung@Muster.example>' })
    assert.deepEqual(
      [draft.name, draft.match_strings, draft.category, draft.title_template, draft.skip_receipt, draft.active, draft.email_sender],
      ['Muster Software GmbH', ['Muster Software GmbH'], 'Software', RULE_TITLE_TEMPLATE, false, true, 'rechnung@muster.example'],
    )
    assert.equal(generateTitle({ name: draft.name, title_template: draft.title_template }, SOFT.date), 'Muster Software GmbH 07/2026')
    // A card payment (no account line): the merchant after the payment service's „*“, without the city
    const card = ruleFromRow({ row: row(CARD, suggestion()), lists: LISTS })
    assert.deepEqual([card.name, card.match_strings, card.email_sender], ['MUSTERSHOP', ['MUSTERSHOP'], ''])
    // A transfer the owner made: its payee
    const paid = tx(`${'Abbuchung Onlinebanking'.padEnd(45)}BG/900002099|BKAUATWWXXX AT264829100076203519 Muster Druckerei OG|Rechnung 2026-0815`, -120)
    assert.equal(ruleFromRow({ row: row(paid), lists: LISTS }).name, 'Muster Druckerei OG')
    // Nothing else is set: no amount range, no address, no e-mail terms, no description
    assert.deepEqual([card.amount_min, card.amount_max, card.invoice_address_match, card.email_body_keywords, card.notes_template], [null, null, '', [], ''])
    // A fixed rule's suggestion gives no category
    assert.equal(ruleFromRow({ row: row(SOFT, suggestion({ source: 'rule' })), lists: LISTS }).category, '')
  })

  test('the round trip: the route takes the draft as it is, the rule fits the line, and books what the row booked', () => {
    const cases: { name: string; r: MatchedTransaction; override?: Record<string, string> }[] = [
      { name: 'Claude', r: row(SOFT, suggestion()) },
      { name: 'Bewirtung', r: row(SOFT, suggestion({ cost_account_id: 12, purchasetax_account_id: 21, tax_percent: 10, deductibility_amount_percent: 50, category: 'Bewirtung', country: '', supplier_region: 'AT', vatin: '' })) },
      { name: 'the owner', r: row(CARD), override: { cost_account_id: '14', purchasetax_account_id: '21', tax_percent: '10', deductibility_amount_percent: '70', deductibility_tax_percent: '90', country: 'DE', vatin: 'DE987654321' } },
      { name: 'locked', r: row(SOFT, suggestion({ cost_account_id: 13, purchasetax_account_id: 23, tax_percent: 0 })) },
    ]
    const ctx = { ...payloadContext(LISTS), csvBankId: CSV_BANK }
    for (const c of cases) {
      const draft = ruleFromRow({ row: c.r, override: c.override, lists: LISTS })
      assert.deepEqual(parseRule(draft), draft, c.name)
      const rule: Vendor = vendorOf(saved(draft), LISTS)
      const m = matchRules(c.r.transaction, [rule])
      assert.equal(m.rule?.id, 'r-new', c.name)
      const asRule = { vendor: rule, ai_suggested: undefined }
      const { locks: _a, ...fromRule } = defaultsOf(asRule)
      const { locks: _b, ...fromRow } = defaultsOf(c.r, c.override)
      void _a; void _b
      assert.deepEqual(fromRule, fromRow, c.name)
      // The booking's lines the same, the rule's row with nothing the owner set
      const before = buildExpenseBookingPayload(c.r, c.override ?? {}, ctx)
      const after = buildExpenseBookingPayload(row(c.r.transaction, undefined, { vendor: rule, title: generateTitle(rule, c.r.transaction.date), status: 'ready' }), {}, ctx)
      assert.deepEqual([after.amounts, after.country, after.vatin], [before.amounts, before.country, before.vatin], c.name)
    }
  })

  test('only a debit no rule books, not split: a Buchungsregel’s row, rules to choose among, a fixed rule, a split are none', () => {
    const plain = row(SOFT, suggestion())
    assert.equal(ruleFromRowFits(plain, {}), true)
    assert.equal(ruleFromRowFits(plain, null), true)
    const rule = vendorOf(saved(ruleFromRow({ row: plain, lists: LISTS })), LISTS)
    assert.equal(ruleFromRowFits({ ...plain, vendor: rule }, {}), false)
    assert.equal(ruleFromRowFits({ ...plain, rule_choices: [rule, { ...rule, id: 'r-other' }] }, {}), false)
    assert.equal(ruleFromRowFits(plain, { lines: [{ label: 'a', amount_gross: 20, vat_percent: 20 }, { label: 'b', amount_gross: 29.9, vat_percent: 10 }] }), false)
    const own = tx(`Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 ${TEST_OWNER.name}|Privat`, -500)
    assert.equal(ruleFromRowFits(row(own), {}), false)
  })
})

describe('senderAddress: a From header as a rule’s „E-Mail-Absender“', () => {
  test('the address in angle brackets, a bare one, lower case; none without one', () => {
    assert.equal(senderAddress('Muster Software <Rechnung@Muster.example>'), 'rechnung@muster.example')
    assert.equal(senderAddress('"Muster, Software" < billing@muster.example >'), 'billing@muster.example')
    assert.equal(senderAddress('billing@muster.example'), 'billing@muster.example')
    assert.equal(senderAddress('Muster Software billing@muster.example (Rechnungen)'), 'billing@muster.example')
    for (const none of ['Muster Software', '', null, undefined, '<>']) assert.equal(senderAddress(none), '', String(none))
    assert.equal(senderAddress(`${'x'.repeat(200)}@muster.example`), '')
  })
})

describe('the panel’s checks as the owner changes the draft', () => {
  const draft = ruleFromRow({ row: row(SOFT, suggestion()), lists: LISTS, sender: 'Muster Software <rechnung@muster.example>' })
  const long = 'x'.repeat(TEXT_MAX + 1)
  const variants: { name: string; d: RuleDraft; problems: string[] }[] = [
    { name: 'as drafted', d: draft, problems: [] },
    { name: 'no name', d: { ...draft, name: '  ' }, problems: ['name:missing'] },
    { name: 'a name too long', d: { ...draft, name: long }, problems: ['name:tooLong'] },
    { name: 'a category too long', d: { ...draft, category: long }, problems: ['category:tooLong'] },
    { name: 'no keyword', d: { ...draft, match_strings: [] }, problems: ['match_strings:missing'] },
    { name: 'too many keywords', d: { ...draft, match_strings: Array.from({ length: MAX_KEYWORDS + 1 }, (_, i) => `Muster ${i}`) }, problems: ['match_strings:tooMany'] },
    { name: 'as many keywords as taken', d: { ...draft, match_strings: Array.from({ length: MAX_KEYWORDS }, (_, i) => `Muster ${i}`) }, problems: [] },
    { name: 'a keyword too long', d: { ...draft, match_strings: ['Muster', long] }, problems: ['match_strings:tooLong'] },
    { name: 'no Steuerkonto', d: { ...draft, cost_account: '' }, problems: ['cost_account:missing'] },
    { name: 'BA Betrag empty', d: { ...draft, ba_amount: NaN }, problems: ['ba_amount:range'] },
    { name: 'BA Betrag over 100', d: { ...draft, ba_amount: 150 }, problems: ['ba_amount:range'] },
    { name: 'BA USt below 0', d: { ...draft, ba_tax: -1 }, problems: ['ba_tax:range'] },
    { name: 'BA USt 0 and 100 taken', d: { ...draft, ba_amount: 0, ba_tax: 100 }, problems: [] },
    { name: 'a rate over 100', d: { ...draft, tax_percent: 101 }, problems: ['tax_percent:range'] },
    { name: 'a UID too long', d: { ...draft, vatin: long }, problems: ['vatin:tooLong'] },
    { name: 'a sender too long', d: { ...draft, email_sender: long }, problems: ['email_sender:tooLong'] },
    { name: 'several at once, in the panel’s order', d: { ...draft, name: '', ba_tax: 200, ba_amount: NaN, cost_account: '' }, problems: ['name:missing', 'cost_account:missing', 'ba_amount:range', 'ba_tax:range'] },
  ]

  test('what keeps a draft from being saved, field by field', () => {
    for (const v of variants) assert.deepEqual(ruleDraftProblems(v.d).map(p => `${p.field}:${p.problem}`), v.problems, v.name)
  })

  test('none exactly when the route takes the draft and it has a keyword and a Steuerkonto', () => {
    for (const v of variants) {
      const taken = parseRule(v.d) !== null && v.d.match_strings.some(k => k.trim()) && !!v.d.cost_account.trim()
      assert.equal(ruleDraftProblems(v.d).length === 0, taken, v.name)
    }
  })

  test('keywords shorter than four characters, trimmed, each once', () => {
    assert.equal(SHORT_KEYWORD, 4)
    assert.deepEqual(shortKeywords(['AWS', ' aws ', 'AWS', 'Muster Software', 'ÖBB', 'Post', '  ', '']), ['AWS', 'aws', 'ÖBB'])
    assert.deepEqual(shortKeywords(['Muster Software GmbH']), [])
  })

  test('the other lines the keywords fit, exactly as a Buchungsregel’s keywords fit them', () => {
    const others = [
      tx('Abbuchung SEPA-Lastschrift OG/900002032|BKAUATWWXXX AT000000000000000021 Muster Software GmbH|Abo August 2026', -49.9, '15.08.2026'),
      CARD,
      tx('Abbuchung Onlinebanking BG/900002099|BKAUATWWXXX AT264829100076203519 Muster Druckerei OG|Rechnung 2026-0815', -120),
      tx('Abbuchung Einzugsermächtigung OG/900002050|BKAUATWWXXX AT000000000000000050 Beispiel Telekom AG|Rechnung muster-software-123', -30),
    ]
    const asRule = (keywords: string[]) => vendorOf(saved({ ...ruleFromRow({ row: row(SOFT), lists: LISTS }), match_strings: keywords }), LISTS)
    for (const keywords of [['Muster Software GmbH'], ['muster software'], ['MUSTER'], ['Druckerei', 'mustershop'], ['software-123'], ['Nirgendwo'], [], ['  ']]) {
      const fits = others.filter(o => matchRules(o, [asRule(keywords)]).rule !== null).length
      assert.equal(keywordMatches(keywords, others), fits, keywords.join(' | '))
    }
    assert.equal(keywordMatches(['Muster Software GmbH'], others), 1)
    // Any case, anywhere in the counterparty or the bank text
    assert.equal(keywordMatches(['MUSTER'], others), 4)
    assert.equal(keywordMatches(['software-123'], others), 1)
    assert.equal(keywordMatches([], others), 0)
  })
})
