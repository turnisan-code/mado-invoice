import './owner'
// The expense classifier's prompt, answer and parse (lib/expenses/classifier.ts), and what a
// receipt shows (lib/expenses/receipt-facts.ts). Ported from Bookmatic main's
// lib/__tests__/classifier-prompt.test.ts (PR 9c) on made-up data, adapted to what changed: the
// owner as a parameter, the system blocks and the row, the payee's name and the unreadable
// purpose (D15), the per-part `uncertain` in place of „certainty“, the structured output's
// schema. Left out: the income classifier's examples (Bookmatic's formatPastIncomeExamples).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  ANSWER_FIELD_NOTES,
  EXPENSE_ANSWER,
  UNCERTAIN_NOTES,
  UNCERTAIN_PARTS,
  buildExpensePrompt,
  classifierRequest,
  expenseTaxAccounts,
  formatPastExpenseExamples,
  formatVendorExamples,
  formatVendorHintsBlock,
  modelId,
  modelNumber,
  parseExpenseSuggestion,
  type ExpensePrompt,
  type PastBooking,
  type PromptOwner,
} from '../classifier'
import { receiptShowsVat, receiptVatRates } from '../receipt-facts'
import { OWN_BUSINESS_IBANS } from '../own-transfer'
import { TEST_OWNER } from './owner'
import type { EasybankTransaction, Vendor } from '../types'

// The account the statements come from: Einstellungen' IBAN, the first business account
// (lib/expenses/owner.ts expenseOwnerOf), on every line as the CSV's column 0
const STATEMENT_IBAN = 'AT611904300234573201'
// The test owner as Einstellungen give it, in the real setup: the statement's own account first,
// then the other business accounts (./owner.ts)
const OWNER: PromptOwner = { name: TEST_OWNER.name, businessIbans: [STATEMENT_IBAN, ...OWN_BUSINESS_IBANS], vatin: TEST_OWNER.vatin }
// The whole prompt as the model reads it: the system blocks, then the row
const all = (p: ExpensePrompt) => [...p.system, p.user].join('\n\n')

// The 2026 books' Umsatzsteuer/Vorsteuer accounts: group "1" sales, "2" purchase
const ptAccounts = [
  { id: 6588, name: 'Umsatzsteuer Inland', group: '1' },
  { id: 6589, name: 'Vorsteuer Inland', group: '2' },
  { id: 6590, name: 'Umsatzsteuerfrei Inland', group: '1' },
  { id: 6591, name: 'IG Lieferungen', group: '1' },
  { id: 6592, name: 'IG Leistungen', group: '1' },
  { id: 6593, name: 'IG Erwerb von Lieferungen', group: '2' },
  { id: 6594, name: 'IG Erwerb von Leistungen', group: '2' },
  { id: 6595, name: 'Drittland Lieferungen', group: '1' },
  { id: 6596, name: 'Drittland Leistungen', group: '1' },
  { id: 6597, name: 'Drittland Erwerb von Leistungen', group: '2' },
  { id: 6600, name: 'Keine Umsatzsteuer', group: '1' },
  { id: 6601, name: 'Keine Vorsteuer', group: '2' },
  { id: 6602, name: 'Eigenverbrauch/Privatanteile', group: '1' },
  { id: 6603, name: 'Vorsteuer Rückforderung EU', group: '2' },
  { id: 6604, name: 'Vorsteuer Rückforderung Drittland', group: '2' },
  { id: 6605, name: 'Umsätze §19', group: '1' },
]
const SALES = [6588, 6590, 6591, 6592, 6595, 6596, 6600, 6602, 6605]
const PURCHASE = [6589, 6593, 6594, 6597, 6601, 6603, 6604]

const tx: EasybankTransaction = {
  date: '2026-07-14', counterparty: 'HERTZ UK\\HEATHROW', amount: 296.94, type: 'expense',
  currency: 'EUR', reference: 'HERTZ UK 296,94', raw: { col0: STATEMENT_IBAN },
}

const built = (over: Partial<Parameters<typeof buildExpensePrompt>[0]> = {}) => buildExpensePrompt({
  transaction: tx,
  invoiceText: null,
  costAccounts: [{ id: 701, name: 'Lizenzgebühren' }],
  purchaseTaxAccounts: expenseTaxAccounts(ptAccounts),
  vendorExamples: '',
  pastExamples: '(keine Vergangenheitsbuchungen verfügbar)',
  vendorHintsBlock: '(keine hinterlegt)',
  owner: OWNER,
  ...over,
})
const prompt = () => all(built())

// The text between two headings of the prompt
const section = (p: string, from: string, to: string) => {
  const start = p.indexOf(from)
  assert.ok(start >= 0, `no „${from}“ in the prompt`)
  const end = p.indexOf(to, start + from.length)
  assert.ok(end > start, `no „${to}“ after „${from}“`)
  return p.slice(start, end)
}

describe('expense prompt — Vorsteuerkonten', () => {
  test('only purchase-side accounts are offered', () => {
    const list = section(prompt(), 'VORSTEUERKONTEN', 'BEISPIELE AUS BESTEHENDEN BUCHUNGSREGELN')
    for (const id of PURCHASE) assert.match(list, new RegExp(`\\b${id}:`), `purchase account ${id} missing`)
    for (const id of SALES) assert.doesNotMatch(list, new RegExp(`\\b${id}:`), `sales account ${id} offered`)
  })
  test('without bookamat’s group the side is read from the name', () => {
    const ids = expenseTaxAccounts(ptAccounts.map(({ id, name }) => ({ id, name }))).map(a => a.id)
    assert.deepEqual(ids, PURCHASE)
  })
})

describe('expense prompt — reverse charge (audit P1-3)', () => {
  test('foreign VAT and services consumed abroad are ruled out before reverse charge', () => {
    const p = prompt()
    const rule = section(p, 'REGEL 0c', 'REVERSE CHARGE (Leistungsempfänger')
    assert.match(rule, /ausländische/i)
    assert.match(rule, /Mietwagen/)
    assert.match(rule, /Restaurant/)
    assert.match(rule, /Hotel/)
    assert.match(rule, /tax_percent = 0/)
    assert.match(rule, /"Keine\s+Vorsteuer"/)
    assert.match(rule, /Großbritannien ist Drittland/)
    assert.ok(p.indexOf('REGEL 0c') < p.indexOf('REVERSE CHARGE (Leistungsempfänger'))
  })
  test('review: only the place-of-supply exceptions count as consumed abroad; an invoice stating reverse charge wins', () => {
    const rule = section(prompt(), 'REGEL 0c', 'REVERSE CHARGE (Leistungsempfänger')
    assert.doesNotMatch(rule, /oder eine andere Leistung vor Ort im Ausland/)
    assert.match(rule, /NICHT \(b\): andere Leistungen an mein Unternehmen/)
    assert.match(rule, /Steuerschuldnerschaft des\s+Leistungsempfängers/)
  })
  test('the lines that sent every foreign supplier into reverse charge are gone', () => {
    const p = prompt()
    assert.doesNotMatch(p, /beeinflusst diese Entscheidung NICHT/)
    assert.doesNotMatch(p, /hängt NUR davon ab/)
    assert.doesNotMatch(p, /nächstpassende Drittland-Vorsteuerkonto/)
    assert.doesNotMatch(p, /Lieferantenregel wie oben/)
  })
  test('the SONDERFALL no longer orders reverse charge when a third-country supplier shows VAT', () => {
    const special = section(prompt(), 'SONDERFALL', '7. Bewirtung')
    assert.doesNotMatch(special, /tax_percent 20/)
    assert.doesNotMatch(special, /Reverse-Charge-Konto/)
    assert.match(special, /KEIN Reverse Charge/)
    assert.match(special, /"Keine Vorsteuer"/)
  })
  test('a restaurant abroad is never reverse charge', () => {
    assert.match(section(prompt(), '7. Bewirtung', 'ANTWORT —'), /Restaurant im Ausland → REGEL 0c/)
  })
  test('0 % uses „Keine Vorsteuer“, not purchasetax_account_id 0 (the VDT case)', () => {
    const p = prompt()
    assert.match(section(p, 'REGEL 0b', 'REGEL 0c'), /ID des Kontos "Keine Vorsteuer" \(NICHT 0/)
    assert.doesNotMatch(p, /purchasetax_account_id = 0 \(kein Vorsteuerkonto\)/)
    assert.doesNotMatch(p, /wähle KEINES/)
    assert.match(p, /"purchasetax_account_id": <[^>]*"Keine Vorsteuer" — nie 0/)
  })
  test('the model reports foreign VAT, and GB is asked for, not UK', () => {
    const p = prompt()
    assert.match(p, /"foreign_vat":/)
    assert.match(p, /"GB" \(Großbritannien, nie "UK"\)/)
  })
})

describe('expense prompt — private only by purpose (audit P1-12)', () => {
  // A debit as the CSV gives it: column 0 is the account's own IBAN, on every row — Einstellungen'
  // IBAN, among the owner's business accounts
  const OWN_IBAN = STATEMENT_IBAN
  const col1 = 'Abbuchung Echtzeitüberweisung FE/900001019|BKAUATWWXXX DE89370400440532013000 Beispiel GmbH|Rechnung 4711'
  const bankTx: EasybankTransaction = {
    date: '2026-09-01', counterparty: 'Rechnung 4711', amount: 480, type: 'expense', currency: 'EUR', reference: col1,
    raw: { col0: OWN_IBAN, col1, col2: '01.09.2026', col3: '01.09.2026', col4: '-480,00', col5: 'EUR' },
  }
  const row = () => built({ transaction: bankTx })
  const p = () => all(row())

  test('the CSV’s own IBAN is not in the prompt — neither among the CSV fields nor among the business accounts, though it is one; the other fields are', () => {
    const fields = row().user.slice(row().user.indexOf('ALLE CSV-FELDER'))
    assert.ok(fields.startsWith('ALLE CSV-FELDER'))
    assert.ok(OWNER.businessIbans.includes(OWN_IBAN))
    assert.doesNotMatch(p(), new RegExp(OWN_IBAN))
    assert.ok(row().system.every(b => !b.includes(OWN_IBAN)))
    assert.doesNotMatch(fields, /col0:/)
    assert.match(fields, /col1: Abbuchung Echtzeitüberweisung/)
    assert.match(fields, /col4: -480,00/)
  })
  test('the IBAN rule is gone: an IBAN or BIC says nothing', () => {
    const out = p()
    assert.doesNotMatch(out, /IBAN IM BUCHUNGSTEXT/i)
    assert.doesNotMatch(out, /WICHTIGSTE REGEL/)
    assert.doesNotMatch(out, /IMMER[^.\n]*privat/)
    assert.doesNotMatch(out, /IBAN im Gegenseitentext/)
    assert.match(section(out, '1. PRIVATE', '2. SOZIALVERSICHERUNG'), /IBAN oder ein BIC im Buchungstext sagt NICHTS/)
  })
  test('private by purpose: personal insurance, donations, private purchases; unsure → „niedrig“', () => {
    const rule = section(p(), '1. PRIVATE', '2. SOZIALVERSICHERUNG')
    assert.match(rule, /ZWECK privat/)
    assert.match(rule, /Kranken-, Zusatz-, Brillen-\/Nulltarif-, Unfall-, Lebens-, Haushalts-, private Rechtsschutzversicherung/)
    assert.match(rule, /Spenden/)
    assert.match(rule, /"Privatentnahmen \(allgemein\)"/)
    assert.match(rule, /"Keine Vorsteuer"/)
    assert.match(rule, /Bist du nicht sicher, ob der Zweck privat ist: uncertain\.private = true\./)
    // an own transfer that reaches the model anyway; the owner named as the holder
    assert.match(rule, /bucht die App selbst[^\n]*"Privatentnahme"[^\n]*uncertain\.private = true/)
    assert.match(rule, /Inhaber des Gegenkontos: Konrad Testmann/)
    // the owner's other business account is the exception: an Umbuchung, neither private nor an
    // expense — the statement's own account is not „the other“ one
    assert.ok(OWN_BUSINESS_IBANS.length > 0 && !OWN_BUSINESS_IBANS.includes(OWN_IBAN))
    assert.ok(rule.includes(`uncertain.private = true. Ausnahme: eine Überweisung auf das andere Geschäftskonto des Nutzers (IBAN ${OWN_BUSINESS_IBANS.join(', ')}) ist eine Umbuchung zwischen seinen Konten — keine Privatentnahme und keine Ausgabe: dann title = "Umbuchung", uncertain.accounts = true, "skip": false.`))
    // a supplier who is a person is no hint, nor „privat“ inside a name
    assert.match(rule, /Überweisung an eine ANDERE Person ist kein Hinweis auf privat/)
    assert.match(rule, /"…Privatuniversität", "Privatklinik" oder "Privatbank" zählt nicht/)
  })
  test('no sentence makes a number or a company „business“', () => {
    const out = p()
    assert.doesNotMatch(out, /(?:nummer|firma|firmenname|unternehmen|gmbh)[^.\n]*(?:=|→|bedeutet|heißt|\bist(?:\s+immer)?)\s*(?:eine?\s+)?(?:betrieb|geschäft)/i)
    assert.match(section(out, '1. PRIVATE', '2. SOZIALVERSICHERUNG'), /Vertragsnummer zeigt nur, dass es keine Überweisung auf ein eigenes Konto ist; ob die Zahlung privat oder betrieblich ist, entscheidet allein ihr Zweck/)
  })
  test('no title example says „Privatentnahme“', () => {
    assert.match(p(), /"title": <Buchungstitel max 50 Zeichen, z\.B\. "iZotope – Juni 2026">/)
  })
  test('„Umsatzsteuer …“ is wrong only as a Vorsteuerkonto: the U payment books on the Aufwandskonto of that name', () => {
    assert.match(p(), /Vorsteuerkonten namens "Umsatzsteuer …" sind Ausgangskonten für\s+eigene Verkäufe und als purchasetax_account_id einer Ausgabe IMMER falsch/)
  })
  test('the direction is stated: the Betrag is printed without its sign', () => {
    const block = section(row().user, 'TRANSAKTION:', 'ALLE CSV-FELDER')
    assert.match(block, /- Betrag: €480\.00/)
    assert.match(block, /- Richtung: Abbuchung \(Ausgabe\)/)
  })
  test('the Finanzamt by its account name and its reference: E = Einkommensteuer, U = Umsatzsteuer', () => {
    const rule = section(p(), '3. FINANZAMT', '4. MIETE')
    assert.match(rule, /"Finanzamt", "Abgabenkonto", "2601\/03\+", "0601\/", "USt-Voranmeldung"/)
    assert.match(rule, /"Wien 3\/6\/7\/11\/15 Schwechat Gerasd"/)
    assert.match(rule, /"2601\/03\+10000E", "2510\/12\+25000U"/)
    assert.match(rule, /E = Einkommensteuer-Vorauszahlung → cost_account_id = Aufwandskonto "Einkommensteuer" \(NIE eine Betriebsausgabe\)/)
    assert.match(rule, /U = Umsatzsteuer → cost_account_id = Aufwandskonto "Umsatzsteuer laufendes Jahr" \(ein Aufwandskonto, kein Vorsteuerkonto\)/)
    assert.match(rule, /in beiden Fällen purchasetax_account_id = "Keine Vorsteuer", tax_percent 0/)
  })
  test('D22: rule 4 is rent and Pacht only — by card it needs a Beleg, and so does any other recurring payment (the Wirtschaftskammer)', () => {
    const rule = section(p(), '4. MIETE', '5. PAYMENT')
    assert.match(rule, /^4\. MIETE \/ PACHT \(requires_invoice: false\):/)
    assert.match(rule, /per Überweisung, Dauerauftrag oder Lastschrift/)
    assert.match(rule, /Miete per Karte \(z\.B\. Geräte in einem Geschäft gemietet\) braucht einen Beleg: requires_invoice = true\./)
    assert.match(rule, /Nur Miete\/Pacht, Sozialversicherung \(Regel 2\) und Finanzamt \(Regel 3\) brauchen keinen Beleg; jede andere laufende Betriebsausgabe \(z\.B\. Wirtschaftskammer, Abos, Telefon\) schon: requires_invoice = true\./)
    assert.doesNotMatch(p(), /DAUERLEISTUNG/)
  })
  test('a private guess without a clearly private purpose is uncertain', () => {
    assert.match(section(p(), '"uncertain": {', '"skip":'), /"private": <true, wenn unsicher ist, ob die Zahlung privat oder betrieblich ist: du stufst sie als privat ein, ohne dass ihr Zweck eindeutig privat ist/)
  })
  test('the tax rule keeps its name: REGEL 0, 0b and 0c', () => {
    const out = p()
    assert.match(out, /REGEL 0 — WIRD ECHTE ÖSTERREICHISCHE UMSATZSTEUER AUSGEWIESEN\?/)
    assert.ok(out.indexOf('REGEL 0b — ') > 0 && out.indexOf('REGEL 0c — ') > out.indexOf('REGEL 0b — '))
  })
})

describe('few-shot examples', () => {
  const booking = (title: string, groups: (string | number | undefined)[], pt = { id: 6589, name: 'Vorsteuer Inland' }): PastBooking => ({
    id: 1, title, date: '2026-05-01',
    amounts: groups.map(group => ({
      group, costaccount: { id: 701, name: 'Lizenzgebühren' }, purchasetaxaccount: pt,
      amount: '10.00', tax_percent: '20.00', deductibility_amount_percent: '100.00',
    })),
  })
  const bookings = [
    booking('Adobe – Mai 2026', ['2']),
    booking('RN_202605943 - Testkunde Nord GmbH', ['1'], { id: 6588, name: 'Umsatzsteuer Inland' }),
    booking('Anthropic + Spesen', ['2', 2]),
    booking('Gemischt', ['2', '1']),
    booking('Ohne Gruppe', [undefined]),
    booking('Falsches Konto', ['2'], { id: 6596, name: 'Drittland Leistungen' }),
  ]

  test('expense examples are expense bookings on purchase-side accounts only', () => {
    const out = formatPastExpenseExamples(bookings, ptAccounts)
    assert.match(out, /Adobe/)
    assert.match(out, /Anthropic/)
    assert.doesNotMatch(out, /Testkunde Nord/)
    assert.doesNotMatch(out, /Gemischt/)
    assert.doesNotMatch(out, /Ohne Gruppe/)
    assert.doesNotMatch(out, /Falsches Konto/)
  })
  test('nothing left says so', () => {
    assert.equal(formatPastExpenseExamples([bookings[1]], ptAccounts), '(keine Vergangenheitsbuchungen verfügbar)')
  })
  test('a Buchungsregel on a sales-side account is not taught', () => {
    const rule = (name: string, pt: number) => ({
      name, active: true, cost_account_id: 701, purchasetax_account_id: pt, match_strings: [name],
      tax_percent: 20, deductibility_amount_percent: 100, country: '', vatin: '',
    }) as unknown as Vendor
    const out = formatVendorExamples([rule('Adobe', 6594), rule('Kaputt', 6596)],
      { cost_accounts: [{ id: 701, name: 'Lizenzgebühren' }], purchasetax_accounts: ptAccounts })
    assert.match(out, /Adobe/)
    assert.doesNotMatch(out, /Kaputt/)
  })
})

// PR 4b: in January the examples come from two years' books. With the lists of the year
// set, each account is printed by its id there, found by name when last year's id is
// another account (lib/rule-accounts.ts resolveExampleAccount); without them, as before.
// The 2027 ids are made up (+100000).
describe('few-shot examples across years', () => {
  const booking = (title: string, group: '1' | '2', cost: { id: number; name: string }, pt?: { id: number; name: string }, country?: string): PastBooking => ({
    id: 1, title, date: '2026-12-15', country,
    amounts: [{ group, costaccount: cost, purchasetaxaccount: pt, amount: '10.00', tax_percent: '20.00', deductibility_amount_percent: '100.00' }],
  })
  const LIZENZ = { id: 701, name: 'Lizenzgebühren' }
  const adobe = booking('Adobe – Dezember 2026', '2', LIZENZ, { id: 6589, name: 'Vorsteuer Inland' })
  const svs = booking('SVS Beiträge Q4', '2', { id: 28184, name: 'Sozialversicherung' })
  const client = booking('RN_202612960 - Example Client GmbH', '1', { id: 702, name: 'Einnahmen' }, { id: 6588, name: 'Umsatzsteuer Inland' }, 'DE')
  // 2027: Lizenzgebühren renumbered, 701 reused for another account, the tax accounts renumbered
  const COST27 = [{ id: 100701, name: 'Lizenzgebühren' }, { id: 701, name: 'Werbung' }, { id: 28184, name: 'Sozialversicherung' }]
  const TAX27 = ptAccounts.map(a => ({ ...a, id: a.id + 100000 }))

  test('expense: without the lists, the lines are as before', () => {
    assert.equal(formatPastExpenseExamples([adobe, svs], ptAccounts),
      '- "Adobe – Dezember 2026" → Konto: 701 (Lizenzgebühren), USt-Konto: 6589 (Vorsteuer Inland), 20.00% Steuer, 100.00% abzugsfähig\n' +
      '- "SVS Beiträge Q4" → Konto: 28184 (Sozialversicherung), USt-Konto: — (keins), 20.00% Steuer, 100.00% abzugsfähig')
    // An income booking (a client's payment) is never an expense example, with the lists or without
    assert.equal(formatPastExpenseExamples([client], ptAccounts), '(keine Vergangenheitsbuchungen verfügbar)')
    assert.equal(formatPastExpenseExamples([client], TAX27, { cost: COST27, tax: TAX27 }), '(keine Vergangenheitsbuchungen verfügbar)')
  })
  test('expense: with the lists, each account by its id in the year set; the same accounts stay', () => {
    assert.equal(formatPastExpenseExamples([adobe, svs], TAX27, { cost: COST27, tax: TAX27 }),
      '- "Adobe – Dezember 2026" → Konto: 100701 (Lizenzgebühren), USt-Konto: 106589 (Vorsteuer Inland), 20.00% Steuer, 100.00% abzugsfähig\n' +
      '- "SVS Beiträge Q4" → Konto: 28184 (Sozialversicherung), USt-Konto: — (keins), 20.00% Steuer, 100.00% abzugsfähig')
    // this year's lists: the same lines as without them
    assert.equal(formatPastExpenseExamples([adobe, svs], ptAccounts, { cost: [LIZENZ, { id: 28184, name: 'Sozialversicherung' }], tax: ptAccounts }),
      formatPastExpenseExamples([adobe, svs], ptAccounts))
  })
  test('expense: an account the year set has no id for is printed by name with `?` — never last year’s id', () => {
    const out = formatPastExpenseExamples([adobe], TAX27, { cost: [{ id: 701, name: 'Werbung' }], tax: [] })
    assert.equal(out, '- "Adobe – Dezember 2026" → Konto: ? (Lizenzgebühren), USt-Konto: 6589 (Vorsteuer Inland), 20.00% Steuer, 100.00% abzugsfähig')
    assert.equal(formatPastExpenseExamples([adobe], TAX27, { cost: COST27, tax: [{ id: 6589, name: 'Umsatzsteuer Inland' }] }),
      '- "Adobe – Dezember 2026" → Konto: 100701 (Lizenzgebühren), USt-Konto: ? (Vorsteuer Inland), 20.00% Steuer, 100.00% abzugsfähig')
  })
  test('expense: a booking on a sales-side account stays out, by the account the line would name', () => {
    const wrong = booking('Falsches Konto', '2', LIZENZ, { id: 6596, name: 'Drittland Leistungen' })
    assert.equal(formatPastExpenseExamples([wrong], TAX27, { cost: COST27, tax: TAX27 }), '(keine Vergangenheitsbuchungen verfügbar)')
  })
  test('a Buchungsregel whose Steuerkonto the year set lacks is not taught', () => {
    const rule = (name: string, cost: number) => ({
      name, active: true, cost_account_id: cost, purchasetax_account_id: 6589, match_strings: [name],
      tax_percent: 20, deductibility_amount_percent: 100, country: '', vatin: '',
    }) as unknown as Vendor
    const out = formatVendorExamples([rule('Adobe', 100701), rule('Alt', 28213)],
      { cost_accounts: COST27, purchasetax_accounts: ptAccounts })
    assert.match(out, /^- "Adobe" \(Keywords: Adobe\): Lizenzgebühren, 20% USt \(Vorsteuer Inland\), 100% abzugsfähig$/)
    assert.doesNotMatch(out, /Alt/)
  })
})

describe('receiptShowsVat', () => {
  test('a positive VAT line counts', () => {
    assert.ok(receiptShowsVat('Rental charges £244.71\nVAT @ 20% £48.94\nTotal £293.65'))
    assert.ok(receiptShowsVat('Rental charges\nVAT\n20.00%\n48.94'))
    assert.ok(receiptShowsVat('Summe 47,60 €\ninkl. 19 % MwSt. 7,60 €'))
    assert.ok(receiptShowsVat('Netto 40,00\nMwSt. 7,60 €'))
    assert.ok(receiptShowsVat('Subtotal $20.00\nSales Tax (8.875%) $1.77'))
    assert.ok(receiptShowsVat('TVA 20,00 % 12,00 €'))
  })
  test('0 %, zero amounts, totals and reverse charge do not', () => {
    assert.ok(!receiptShowsVat('VAT 0% 0.00'))
    assert.ok(!receiptShowsVat('MwSt 19 %: 0,00 €'))
    assert.ok(!receiptShowsVat('Total excl. VAT £244.71'))
    assert.ok(!receiptShowsVat('Total incl. VAT €20.00'))
    assert.ok(!receiptShowsVat('Reverse charge: VAT 20% to be accounted for by the recipient'))
    assert.ok(!receiptShowsVat('Steuerschuldnerschaft des Leistungsempfängers, 19 % USt'))
    assert.ok(!receiptShowsVat('USt-IdNr.: ATU12345675\nRabatt 10%'))
    assert.ok(!receiptShowsVat('USt-IdNr.: ATU12345675 · 20% Rabatt'))
    assert.ok(!receiptShowsVat('VAT Reg No: GB 123 4567 89'))
    assert.ok(!receiptShowsVat('VAT No. GB123456789 · 10% Rabatt'))
    assert.ok(!receiptShowsVat('MwSt.-Nr. DE123456789'))
    assert.ok(!receiptShowsVat(''))
    assert.ok(!receiptShowsVat(null))
  })
  test('the receipt reader’s VAT lines count', () => {
    assert.ok(receiptShowsVat(null, [{ vat_percent: 19 }]))
    assert.ok(receiptShowsVat('', [{ vat_percent: 0 }, { vat_percent: '20' }]))
    assert.ok(!receiptShowsVat(null, [{ vat_percent: 0 }]))
    assert.ok(!receiptShowsVat(null, []))
  })
  test('review: net totals, taxable bases and boilerplate are no VAT charged', () => {
    for (const t of [
      'Subtotal (ex VAT) £100.00\nVAT 0% £0.00\nTotal £100.00',
      'Total hors TVA : 120,00 €',
      'Totaal exclusief BTW € 100,00',
      'Total sin IVA 100,00 €',
      'Total ex GST $100.00',
      'Summe zzgl. MwSt. 100,00 €',
      'Amount payable (no VAT) £100.00',
      'Outside the scope of UK VAT £100.00',
      'VAT (20% on €90.00) €0.00',
      '21% BTW verlegd',
      'Alle Preise zzgl. 19% MwSt.\nSteuerschuldnerschaft des Leistungsempfängers',
    ]) assert.ok(!receiptShowsVat(t), t)
  })
  test('review: a reverse-charge invoice’s printed rate is no VAT charged', () => {
    assert.ok(!receiptShowsVat('Netto 100,00 €\nUmsatzsteuer 19 %: 0,00 €\nSteuerschuldnerschaft des Leistungsempfängers', [{ vat_percent: 19 }]))
    assert.ok(!receiptShowsVat('Reverse charge: VAT 20% to be accounted for by the recipient', [{ vat_percent: 20 }]))
  })
})

describe('parseExpenseSuggestion', () => {
  test('string ids still match accounts', () => {
    const out = parseExpenseSuggestion({ cost_account_id: '701', purchasetax_account_id: ' 6597 ', tax_percent: '20' }, 'X', 3)
    assert.equal(out.cost_account_id, 701)
    assert.equal(out.purchasetax_account_id, 6597)
    assert.equal(out.tax_percent, 20)
    assert.equal(out.bank_account_id, 3)
  })
  test('missing or junk ids are 0, a missing rate is 20 as before', () => {
    const out = parseExpenseSuggestion({ cost_account_id: 'abc', purchasetax_account_id: null }, 'X', 3)
    assert.equal(out.cost_account_id, 0)
    assert.equal(out.purchasetax_account_id, 0)
    assert.equal(out.tax_percent, 20)
    assert.equal(parseExpenseSuggestion({ tax_percent: 0 }, 'X', 3).tax_percent, 0)
    assert.equal(parseExpenseSuggestion({ tax_percent: '0' }, 'X', 3).tax_percent, 0)
  })
  test('the country is normalised as bookamat does: UK → GB (Drittland), EL → GR (EU)', () => {
    const uk = parseExpenseSuggestion({ country: 'UK' }, 'X', 3)
    assert.equal(uk.country, 'GB')
    assert.equal(uk.supplier_region, 'third_country')
    const el = parseExpenseSuggestion({ country: 'el' }, 'X', 3)
    assert.equal(el.country, 'GR')
    assert.equal(el.supplier_region, 'EU')
    assert.equal(parseExpenseSuggestion({ country: '' }, 'X', 3).supplier_region, 'AT')
  })
  test('the model’s region wins when it gave a valid one', () => {
    assert.equal(parseExpenseSuggestion({ country: 'DE', supplier_region: 'AT' }, 'X', 3).supplier_region, 'AT')
  })
  test('deductibility as a string still counts', () => {
    const out = parseExpenseSuggestion({ deductibility_amount_percent: '50' }, 'X', 3)
    assert.equal(out.deductibility_amount_percent, 50)
    assert.equal(out.deductible_share, 0.5)
  })
})

describe('modelId / modelNumber (both classifiers)', () => {
  test('ids', () => {
    assert.equal(modelId(6589), 6589)
    assert.equal(modelId('6589'), 6589)
    assert.equal(modelId(' 6589 '), 6589)
    for (const junk of [undefined, null, '', 'abc', 0, -3, 1.5, true, {}]) assert.equal(modelId(junk), 0, String(junk))
  })
  test('percentages', () => {
    assert.equal(modelNumber(20), 20)
    assert.equal(modelNumber('20 %'), 20)
    assert.equal(modelNumber('0,5'), 0.5)
    assert.equal(modelNumber(0), 0)
    for (const none of [undefined, null, '', ' ', 'abc', true]) assert.equal(modelNumber(none), undefined, String(none))
  })
})

// PR „Vorsteuer“ (job1 § 6 with decisions H1, H2, M5): the Austrian rates, the ATU rule,
// car costs, the UID's country, processor purchases, a restaurant without a receipt,
// asset accounts. The guards decide (lib/expense-guards.ts); these lines make them fire less.
describe('expense prompt — PR „Vorsteuer“', () => {
  const regel0 = () => section(prompt(), 'REGEL 0 — ', 'REGEL 0b — ')
  const regel0d = () => section(prompt(), 'REGEL 0d — ', 'Nur wenn weder')

  test('the Austrian rates are 20, 13, 10 and 4,9 % (H1): REGEL 0, the vendor hint’s seat and the JSON format', () => {
    const p = prompt()
    assert.match(regel0(), /tax_percent =\s+ausgewiesener Satz \(20\/13\/10\/4,9 %\)/)
    assert.match(section(p, '5. PAYMENT-PROCESSOR', '6. STEUER-ENTSCHEIDUNG'), /bei ausgewiesener österreichischer USt \(20\/13\/10\/4,9 %\) ein normaler\s+INLANDSUMSATZ/)
    // A number in the JSON: 4,9 % is 4.9
    assert.match(p, /"tax_percent": <20, 13, 10, 4\.9 oder 0 — als Zahl, 4,9 % ist 4\.9>/)
    assert.doesNotMatch(p, /\(20 oder 10\)|<20, 10 oder 0>|20%\/10%/)
    // 20, 13 and 10 % are charged abroad too: the rate alone says nothing
    assert.match(regel0(), /Eine ausgewiesene 20\/13\/10-%-Zeile ALLEIN beweist NICHT[\s\S]*Italien\s+10 %, Kroatien 13 %/)
  })
  test('an ATU UID with Austrian VAT is a domestic supply, also for a company seated abroad (Amazon EU S.à r.l.); REGEL 0 points to the car rule', () => {
    assert.match(regel0(), /Eine ATU-UID des Lieferanten mit ausgewiesener österreichischer USt ist IMMER ein\s+Inlandsumsatz, auch wenn die Firma im Ausland sitzt \(z\.B\. Amazon EU S\.à r\.l\., Luxemburg,\s+mit ATU-Nummer\) — NIE "IG Erwerb" oder "Drittland"; country = ""\./)
    assert.match(regel0(), /→ INLANDSUMSATZ \(außer Kfz-Kosten, REGEL 0d\)\./)
  })
  test('REGEL 0d (H2): the own car runs on Kilometergeld — its running costs are a Privatentnahme, at home and abroad, Austrian VAT or not', () => {
    const rule = regel0d()
    assert.match(rule, /keine Vorsteuer, § 12 Abs 2 Z 2 lit b UStG; geht REGEL 0, 0b und 0c vor/)
    assert.match(rule, /sein eigenes, privates Auto und rechnet dafür Kilometergeld ab/)
    for (const cost of ['Tanken oder Laden', 'Parken/Garage', 'Vignette', 'Maut (ASFINAG)', 'Autowäsche', 'Werkstatt/Service', 'Reifen', 'Pickerl (§ 57a)', 'ÖAMTC/ARBÖ']) {
      assert.ok(rule.includes(cost), cost)
    }
    assert.match(rule, /mit dem Kilometergeld abgegolten und KEINE Betriebsausgabe, im Inland wie im Ausland und\s+auch mit österreichischer USt auf dem Beleg/)
    assert.match(rule, /title = "Privatentnahme – <Lieferant>", category = "Privatentnahme", cost_account_id =\s+das Konto "Privatentnahmen \(allgemein\)"/)
    assert.match(rule, /ID von "Keine\s+Vorsteuer", tax_percent = 0, requires_invoice = false, uncertain\.private = true/)
  })
  test('REGEL 0d: car rental and car sharing are a business expense without Vorsteuer; rides are no car cost', () => {
    const rule = regel0d()
    assert.match(rule, /Mietwagen ohne Fahrer \(Autovermietung: Sixt, Hertz, Avis, Europcar, Buchbinder …\) und\s+Carsharing \(SHARE NOW, Free2Move, Getaround …\) sind eine Betriebsausgabe OHNE Vorsteuer/)
    assert.match(rule, /"Reisekosten \(Fahrtkosten\)"\), purchasetax_account_id\s+= ID von "Keine Vorsteuer", tax_percent = 0, category = "Reise", uncertain\.private = true,\s+uncertain\.vat_rate = true\./)
    const rides = rule.slice(rule.indexOf('KEINE Kfz-Kosten'))
    for (const ride of ['Taxi', 'Uber', 'Bolt', 'Mietwagen mit Fahrer', 'Bahn', 'Bus', 'Straßenbahn', 'Flug', 'E-Scooter', 'Bike-Sharing']) {
      assert.ok(rides.includes(ride), ride)
    }
    assert.match(rides, /Vorsteuer mit Beleg abziehbar[\s\S]*→\s+REGEL 0 bzw\. 0c/)
  })
  test('REGEL 0d sits after 0c and before reverse charge; reverse charge only when none of 0, 0b, 0c and 0d applies', () => {
    const p = prompt()
    assert.ok(p.indexOf('REGEL 0c — ') < p.indexOf('REGEL 0d — '))
    assert.ok(p.indexOf('REGEL 0d — ') < p.indexOf('REVERSE CHARGE (Leistungsempfänger'))
    assert.match(p, /Nur wenn weder REGEL 0, 0b, 0c noch 0d zutrifft, weiter mit REVERSE CHARGE/)
    assert.doesNotMatch(p, /weder REGEL 0, 0b noch 0c/)
  })
  test('the country of an EU supplier is its UID’s, not the marketplace’s', () => {
    assert.match(section(prompt(), 'REVERSE CHARGE (Leistungsempfänger', 'SONDERFALL'),
      /Hat der Lieferant eine EU-UID, ist country das Land dieser UID \(PL… → "PL", IT… → "IT",\s+EL… → "GR"\) — nicht das Land des Marktplatzes \("AMZN Mktp DE"\) und nicht eine Anschrift\s+außerhalb der EU\./)
  })
  test('a purchase through a payment processor is never its fee; the SPESEN are the bank’s; Paddle is the seller itself (M5)', () => {
    const rule = section(prompt(), '5. PAYMENT-PROCESSOR', '6. STEUER-ENTSCHEIDUNG')
    const purchase = rule.slice(rule.indexOf('Ein Kauf über einen Zahlungsdienst'), rule.indexOf('Ausnahme — PADDLE'))
    assert.match(purchase, /\(PAYPAL \*X, KLARNA\*X, MOL\*X, SQ \*X, SUMUP \*X\) ist ein KAUF\s+bei X, NIE eine Gebühr des Zahlungsdienstes: Steuerkonto und USt nach der gekauften Sache und\s+der Rechnung von X\./)
    assert.match(purchase, /"SPESEN: …" im Buchungstext sind die Bankspesen für die Fremdwährung \(die\s+App bucht sie als eigene 0-%-Zeile\), kein Hinweis auf eine Gebühr\./)
    // Paddle is not among the processors with the vendor behind the asterisk
    assert.doesNotMatch(purchase, /PADDLE/i)
    assert.ok(rule.includes('PADDLE.NET*: Paddle (UK) ist selbst der Verkäufer — Rechnung und Land von Paddle'))
    // … and a purchase from Paddle is never a fee either (TAX-04)
    assert.ok(rule.includes('Ausnahme — PADDLE.NET*: Paddle (UK) ist selbst der Verkäufer — Rechnung und Land von Paddle — ein Kauf, nie eine Gebühr.'))
  })
  test('the reverse-charge rate names the reduced rates as JSON numbers: 13, 10 or 4.9 — Bücher 10, Grundnahrungsmittel 4.9 (H1, TAX-06)', () => {
    const p = prompt()
    const rc = section(p, 'Bei Reverse Charge:', '→ vatin = UID des Lieferanten')
    assert.ok(rc.includes('→ tax_percent = 20 (bzw. 13, 10 oder 4.9 bei ermäßigten Waren, z. B. Bücher 10, Grundnahrungsmittel 4.9)'), rc)
    assert.ok(rc.includes('IG-Erwerb ist tax_percent IMMER 20 (oder der ermäßigte Satz 13, 10 bzw. 4.9), NIE 0'), rc)
    assert.doesNotMatch(p, /Büchern\/Lebensmitteln|IMMER 20 \(oder 10\)/)
  })
  test('a restaurant without receipt text: no rates guessed', () => {
    assert.match(section(prompt(), '7. Bewirtung', '8. ANLAGEN'),
      /Ohne RECHNUNGSTEXT \(kein Beleg\) keine Steuersätze raten: tax_percent = 0, "Keine Vorsteuer", uncertain\.vat_rate = true — die Sätze \(Speisen 10 %, Getränke 20 %, Trinkgeld 0 %\) kommen vom Beleg\./)
  })
  test('asset accounts only over 1.000 € Anschaffungskosten, GWG up to it; an Abo is no asset', () => {
    const rule = section(prompt(), '8. ANLAGEN', 'ANTWORT —')
    assert.match(rule, /"Betriebs- und Geschäftsausstattung" oder "… \(Abschreibung\)" nur für einen\s+Gegenstand mit Anschaffungskosten über 1\.000 € \(netto; brutto, wenn die Vorsteuer nicht\s+abziehbar ist\), dann uncertain\.accounts = true/)
    assert.match(rule, /Bis 1\.000 € \(geringwertiges Wirtschaftsgut\) das\s+Konto "Geringwertige WG \(Betriebsausgabe\)", sofern vorhanden/)
    assert.match(rule, /Ein Abo oder eine laufende\s+Lizenz ist keine Anlage/)
  })
  test('uncertain for car costs, a restaurant without receipt text and an asset account; no „KFZ“ category — the guard reads it as a running car cost', () => {
    const p = prompt()
    const uncertain = section(p, '"uncertain": {', '"skip":')
    assert.match(uncertain, /"accounts": <[^>]*ein Anlagenkonto \(Regel 8\)/)
    assert.match(uncertain, /"vat_rate": <[^>]*ein Restaurant ohne RECHNUNGSTEXT \(Regel 7\), ein Mietwagen oder Carsharing \(REGEL 0d b: Elektroauto\?\)/)
    assert.match(uncertain, /"private": <[^>]*Kfz-Kosten fürs eigene Auto \(REGEL 0d a\), ein Mietwagen oder Carsharing \(REGEL 0d b: privat genutzt\?\)/)
    const category = section(p, '"category": <', '"reasoning":')
    assert.match(category, /"Reise"/)
    assert.match(category, /"Privatentnahme"/)
    assert.doesNotMatch(category, /KFZ/i)
  })
})

describe('receiptVatRates — the rates of the VAT a receipt shows', () => {
  test('the reader’s lines: above 0, distinct, ascending — not on a reverse-charge document', () => {
    assert.deepEqual(receiptVatRates(null, [{ vat_percent: 20 }, { vat_percent: '10' }, { vat_percent: 0 }, { vat_percent: 20 }]), [10, 20])
    assert.deepEqual(receiptVatRates('', [{ vat_percent: 4.9 }]), [4.9])
    assert.deepEqual(receiptVatRates('Steuerschuldnerschaft des Leistungsempfängers', [{ vat_percent: 19 }]), [])
    // The reader's lines first, when there are any
    assert.deepEqual(receiptVatRates('USt 20 % 2,00 €', [{ vat_percent: 10 }]), [10])
  })
  test('else the text’s tax lines that count as charged, by their printed rate', () => {
    assert.deepEqual(receiptVatRates('Rental charges £244.71\nVAT @ 20% £48.94\nTotal £293.65'), [20])
    assert.deepEqual(receiptVatRates('Summe 47,60 €\ninkl. 19 % MwSt. 7,60 €'), [19])
    assert.deepEqual(receiptVatRates('Rental charges\nVAT\n20.00%\n48.94'), [20])
    assert.deepEqual(receiptVatRates('Subtotal $20.00\nSales Tax (8.875%) $1.77'), [8.875])
    assert.deepEqual(receiptVatRates('Wein 12,00 €\nUSt 20 % 2,00 €\nBrot 2,10 €\nUSt 4,9 % 0,10 €'), [4.9, 20])
  })
  test('none for reverse charge, 0 %, a net or gross total, boilerplate, an amount without a rate, nothing', () => {
    for (const t of [
      'Reverse charge: VAT 20% to be accounted for by the recipient',
      'Netto 100,00 €\nUmsatzsteuer 19 %: 0,00 €\nSteuerschuldnerschaft des Leistungsempfängers',
      'VAT 0% 0.00', 'Total excl. VAT £244.71', 'Total incl. VAT €20.00', 'Alle Preise zzgl. 19% MwSt.',
      'USt-IdNr.: ATU12345675 · 20% Rabatt', 'Netto 40,00\nMwSt. 7,60 €', '',
    ]) assert.deepEqual(receiptVatRates(t), [], t)
    assert.deepEqual(receiptVatRates(null), [])
    assert.deepEqual(receiptVatRates(null, [{ vat_percent: 0 }]), [])
  })
  test('a rate it reads is VAT that receiptShowsVat counts', () => {
    for (const t of ['VAT @ 20% £48.94', 'inkl. 19 % MwSt. 7,60 €', 'USt 4,9 % 0,10 €', 'VAT 0% 0.00', 'Alle Preise zzgl. 19% MwSt.', 'Netto 40,00\nMwSt. 7,60 €']) {
      if (receiptVatRates(t).length) assert.ok(receiptShowsVat(t), t)
    }
  })
})

// ── Mado: what changed on the way ──────────────────────────────────────────────

describe('the owner as a parameter (Einstellungen), never a constant', () => {
  const rule1 = (p: ExpensePrompt) => section(all(p), '1. PRIVATE', '2. SOZIALVERSICHERUNG')
  test('the owner given: the holder’s name, the other business accounts (not the statement’s own), the own UID in REGEL 0 and in the answer’s vatin', () => {
    const other: PromptOwner = { name: 'Erika Beispiel', businessIbans: ['DE89370400440532013000', STATEMENT_IBAN.toLowerCase(), 'GB29NWBK60161331926819'], vatin: 'ATU99999999' }
    const p = all(built({ owner: other }))
    assert.match(rule1(built({ owner: other })), /eigene Konten des Nutzers \(Inhaber des Gegenkontos: Erika Beispiel\) bucht die App selbst/)
    assert.ok(p.includes('Geschäftskonto des Nutzers (IBAN DE89370400440532013000, GB29NWBK60161331926819) ist eine Umbuchung'))
    assert.ok(!p.toUpperCase().includes(STATEMENT_IBAN))
    // the statement's account alone: no other business account, the clause left out
    assert.doesNotMatch(all(built({ owner: { ...other, businessIbans: [STATEMENT_IBAN] } })), /Geschäftskonto des Nutzers|\(IBAN /)
    assert.ok(p.includes('"Ihre UID"/"Rechnung an"/ATU99999999 ist die eigene UID des Nutzers, niemals'))
    assert.ok(p.includes('"vatin": <UID-Nummer des Lieferanten falls bekannt, sonst "" — niemals ATU99999999 (eigene UID)>,'))
    // nothing of the test owner set in the modules
    for (const v of [TEST_OWNER.name, TEST_OWNER.vatin, ...OWN_BUSINESS_IBANS]) assert.ok(!p.includes(v), v)
  })
  test('nothing set: each clause left out, never „(IBAN )“ or „niemals  (eigene UID)“', () => {
    const none = built({ owner: { name: '', businessIbans: [], vatin: '' } })
    const p = all(none)
    assert.match(rule1(none), /- Überweisungen auf eigene Konten des Nutzers bucht die App selbst, bevor du gefragt wirst\. Erreicht dich trotzdem eine: title = "Privatentnahme" und uncertain\.private = true\. Eine Überweisung an eine ANDERE Person/)
    assert.doesNotMatch(p, /Inhaber des Gegenkontos|Geschäftskonto des Nutzers|\(IBAN \)|niemals\s+\(eigene UID\)/)
    assert.ok(p.includes('"Ihre UID"/"Rechnung an" ist die eigene UID des Nutzers, niemals'))
    assert.ok(p.includes('"vatin": <UID-Nummer des Lieferanten falls bekannt, sonst "" — niemals die eigene UID des Nutzers>,'))
  })
})

describe('D15: the payee’s name, and a purpose that cannot be read is no private guess', () => {
  const OWN_IBAN = 'AT611904300234573201'
  const debit = (col1: string, counterparty: string): EasybankTransaction => ({
    date: '2026-09-01', counterparty, amount: 480, type: 'expense', currency: 'EUR', reference: col1,
    raw: { col0: OWN_IBAN, col1, col2: '01.09.2026', col3: '01.09.2026', col4: '-480,00', col5: 'EUR' },
  })
  const line = (p: ExpensePrompt) => p.user.split('\n').find(l => l.startsWith('- Empfänger (Name):'))
  test('TRANSAKTION names the payee the bank text names, after the counterparty; empty when it names none (a card payment)', () => {
    const sepa = built({ transaction: debit('Abbuchung SEPA-Zahlung (EU-Raum) VB/900002044|NTSBDEB1XXX DE89370400440532013000 Muster Handels GmbH|RF18539007547034', 'RF18539007547034') })
    assert.equal(line(sepa), '- Empfänger (Name): Muster Handels GmbH')
    const lines = sepa.user.split('\n')
    assert.deepEqual(lines.slice(1, 5).map(l => l.split(':')[0]), ['- Datum', '- Gegenseite (bereinigt)', '- Gegenseite (original)', '- Empfänger (Name)'])
    const card = built({ transaction: debit('Bezahlung Karte MC/900001027|E-COMM 9,57 USD 0,00 01.11. 23:26|MUSTER SOFTWARE\\SAN FRANCISCO', 'MUSTER SOFTWARE\\SAN FRANCISCO') })
    assert.equal(line(card), '- Empfänger (Name):')
    // the statement's own account is never the payee
    assert.doesNotMatch(card.user, new RegExp(OWN_IBAN))
  })
  test('the rule: no words in the purpose and nothing else saying what was bought → a business expense to the payee, Beleg needed, accounts uncertain; private only when the purpose says so', () => {
    assert.ok(section(prompt(), '1. PRIVATE', '2. SOZIALVERSICHERUNG').includes(
      '   - Ist der Zweck nicht lesbar (im Verwendungszweck steht nur ein Code oder eine Referenz, keine Wörter) und sagt auch sonst nichts, was gekauft wurde (keine Regel hier, kein Beispiel, kein RECHNUNGSTEXT): NICHT "privat" raten. Dann ist es eine Betriebsausgabe an den Empfänger der Zahlung (TRANSAKTION "Empfänger (Name)", ist das leer, die Gegenseite): requires_invoice = true, uncertain.accounts = true. In diesem Fall macht nur ein Verwendungszweck, der es deutlich sagt, eine Zahlung privat; private Versicherungen (Regel 1) und REGEL 0d gelten weiter.\n'))
    // never a rule for every payment: private insurance and car costs stay private by what they are
    assert.doesNotMatch(prompt(), /(?:^|\. )Nur ein Verwendungszweck, der es deutlich sagt, macht eine Zahlung privat/m)
    assert.match(UNCERTAIN_NOTES.accounts, /der Zweck ist nicht lesbar \(Regel 1\)/)
    // the cases are examples: any other doubt about the accounts counts too
    assert.match(UNCERTAIN_NOTES.accounts, /, sonst jeder andere Zweifel an einem der beiden Konten; sonst false$/)
  })
})

describe('D21 (16 Dec 2026): a restaurant paid from the business account is a business meal, never private', () => {
  const rule7 = () => section(prompt(), '7. Bewirtung', '8. ANLAGEN')
  const meal = () => rule7().slice(rule7().indexOf('GESCHÄFTSESSEN:'))
  test('rule 7: a restaurant, café, bar, Beisl/Gasthaus or Imbiss → „Bewirtung“ on „Besprechungskosten“ at 50 %, Beleg needed; not a supermarket or a delivery', () => {
    assert.ok(rule7().indexOf('GESCHÄFTSESSEN:') > 0)
    assert.ok(meal().includes('Jede Zahlung hier geht vom Geschäftskonto ab (mit der Geschäftskarte oder per Überweisung).'))
    assert.ok(meal().includes('Eine Zahlung in einem Restaurant, Café, einer Bar, einem Beisl/Gasthaus oder Imbiss (Essen oder Trinken vor Ort — kein Supermarkt; kein Lieferdienst und keine Essenszustellung, auch wenn der Text das Restaurant nennt) ist ein Geschäftsessen (Besprechung):'))
    // A delivery platform's text names the restaurant it came from: no exception that lets it back in
    assert.doesNotMatch(meal(), /außer der Text nennt/)
    assert.ok(meal().includes('category = "Bewirtung", cost_account_id = das Konto namens "Besprechungskosten" aus der Kontenliste (gibt es keines, ein Bewirtungskonto wie "Bewirtungskosten"), deductibility_amount_percent = 50, requires_invoice = true.'))
  })
  test('never „Privatentnahme“, a single weekday lunch neither; not unsure of private or BA for that — the owner sets „Privatentnahme“ by hand', () => {
    assert.ok(meal().includes('NIE "Privatentnahme", auch nicht für ein einzelnes Mittagessen an einem Wochentag; deshalb uncertain.private = false und uncertain.ba = false (war es privat, wählt der Nutzer selbst "Privatentnahmen (allgemein)").'))
  })
  test('a restaurant by the payee, the bank text and what Claude knows of the name; unsure whether it is one at all → the other rules as before', () => {
    for (const word of ['"Restaurant"', '"Gasthaus"', '"Beisl"', '"Café"', '"Bar"', '"Pizzeria"', '"Sushi"', '"Asian"']) assert.ok(meal().includes(word), word)
    assert.ok(meal().includes('Ein Restaurant erkennst du am Empfänger und am Buchungstext'))
    assert.ok(meal().includes('und an deinem Wissen über den Namen. Bist du nicht sicher, ob der Empfänger überhaupt ein Restaurant ist, gelten die übrigen Regeln wie bisher (Zweifel am Konto: uncertain.accounts = true).'))
  })
  test('rule 7’s tax stays Bookmatic’s, before the business meal: Austria REGEL 0, abroad REGEL 0c, no rates guessed without a Beleg', () => {
    const tax = rule7().slice(0, rule7().indexOf('GESCHÄFTSESSEN:'))
    assert.ok(tax.startsWith('7. Bewirtung (Restaurants): 50% abzugsfähig, deductibility_amount_percent = 50. Steuer: Restaurant in Österreich → REGEL 0; Restaurant im Ausland → REGEL 0c (0 %, "Keine Vorsteuer"), nie Reverse Charge. Ohne RECHNUNGSTEXT (kein Beleg) keine Steuersätze raten: tax_percent = 0, "Keine Vorsteuer", uncertain.vat_rate = true — die Sätze (Speisen 10 %, Getränke 20 %, Trinkgeld 0 %) kommen vom Beleg.\n'), tax)
    assert.ok(meal().includes('Die Steuer wie oben.'))
  })
  test('rule 1’s private cases leave out a meal or a drink at a restaurant', () => {
    const rule = section(prompt(), '1. PRIVATE', '2. SOZIALVERSICHERUNG')
    const privat = rule.slice(rule.indexOf('Privat ist eine Zahlung, wenn ihr ZWECK privat ist'), rule.indexOf('- Dann: title'))
    assert.ok(privat.includes('Essen oder Trinken in einem Restaurant, Café, einer Bar, einem Beisl/Gasthaus oder Imbiss ist NIE privat, auch nicht ein einzelnes Mittagessen an einem Wochentag: das ist ein Geschäftsessen (Regel 7).'), privat)
  })
  test('the answer’s `uncertain`: BA no longer asks whether a meal was a business meal; neither BA nor private for a restaurant', () => {
    assert.doesNotMatch(UNCERTAIN_NOTES.ba, /ob eine Bewirtung ein Geschäftsessen war/)
    assert.match(UNCERTAIN_NOTES.ba, /; nicht bei einem Restaurant \(Regel 7: ein Geschäftsessen, 50 %\); sonst false$/)
    assert.match(UNCERTAIN_NOTES.private, /; nicht bei einem Restaurant \(Regel 7: ein Geschäftsessen\); sonst false$/)
    const answer = section(prompt(), '"uncertain": {', '"skip":')
    assert.ok(answer.includes(`"ba": <${UNCERTAIN_NOTES.ba}>`) && answer.includes(`"private": <${UNCERTAIN_NOTES.private}>`))
  })
})

describe('the system blocks and the row: the stable part cached, the row on its own', () => {
  const OTHER: EasybankTransaction = {
    date: '2026-08-03', counterparty: 'MUSTER VERLAG GMBH\\WIEN', amount: 49.9, type: 'expense', currency: 'EUR',
    reference: 'Abo 08/2026', raw: { col0: 'AT611904300234573201', col1: 'Bezahlung Karte MC/900001031|POS 49,90 0001 K002 03.08. 09:15|MUSTER VERLAG GMBH\\WIEN' },
  }
  test('four blocks, the most stable first: the rules with the vendor hints, the accounts, the Buchungsregeln’s examples, the past bookings', () => {
    const p = built({ vendorExamples: '- "Muster Software" (Keywords: MUSTER): Lizenzgebühren, 20% USt (Vorsteuer Inland), 100% abzugsfähig', vendorHintsBlock: formatVendorHintsBlock([{ prefix: 'MOL*NUKI', name: 'Nuki', country: 'AT', note: 'Smart Home' }]) })
    assert.equal(p.system.length, 4)
    assert.ok(p.system[0].startsWith('Du bist ein österreichischer Steuerberater-Assistent für einen Einzelunternehmer (Regelbesteuerung).'))
    assert.ok(p.system[0].includes('KLASSIFIZIERUNGSREGELN:') && p.system[0].includes('REGEL 0d — ') && p.system[0].includes('ANTWORT —'))
    assert.ok(p.system[0].includes('5. PAYMENT-PROCESSOR-PRÄFIXE (echter Lieferant steht nach dem *):\n   - "MOL*NUKI" → Nuki (Smart Home, AT)\n'))
    assert.ok(p.system[1].startsWith('VERFÜGBARE AUFWANDSKONTEN:\n  701: Lizenzgebühren\n\nVORSTEUERKONTEN (nur diese sind für eine Ausgabe zulässig):\n'))
    assert.ok(p.system[2].startsWith('BEISPIELE AUS BESTEHENDEN BUCHUNGSREGELN:\n- "Muster Software"'))
    assert.equal(p.system[3], 'MEINE VERGANGENEN BUCHUNGEN IN BOOKAMAT (lerne daraus welche Konten ich verwende):\n(keine Vergangenheitsbuchungen verfügbar)')
    assert.equal(built().system[2], 'BEISPIELE AUS BESTEHENDEN BUCHUNGSREGELN:\n(keine vorhanden)')
  })
  test('the row is the user message alone: TRANSAKTION, the CSV fields, the RECHNUNGSTEXT; none of it in the system blocks', () => {
    const p = built({ transaction: OTHER, invoiceText: 'Muster Verlag GmbH\nUSt-IdNr. ATU87654321\nAbo 41,58 €\nUSt 20 % 8,32 €' })
    assert.ok(p.user.startsWith('TRANSAKTION:\n- Datum: 2026-08-03\n'))
    assert.match(p.user, /\nALLE CSV-FELDER \(vollständige Bankdaten\):\n {2}col1: Bezahlung Karte/)
    assert.match(p.user, /\nRECHNUNGSTEXT \(aus Beleg — für die Steuer maßgeblich, sorgfältig lesen inkl\. UID und MwSt-Ausweis am Ende\):\nMuster Verlag GmbH\n/)
    for (const s of ['2026-08-03', 'MUSTER VERLAG', '49.90', 'ATU87654321', 'TRANSAKTION:', 'RECHNUNGSTEXT (aus Beleg']) {
      assert.ok(p.system.every(b => !b.includes(s)), s)
    }
  })
  test('two rows, byte for byte the same system blocks — the cache serves every row of a run', () => {
    const a = built()
    const b = built({ transaction: OTHER, invoiceText: 'Muster Verlag GmbH\nSumme 49,90 €' })
    assert.deepEqual(b.system, a.system)
    assert.notEqual(b.user, a.user)
  })
  test('the request: each block a text block, cache_control (ephemeral) after the Buchungsregeln’s examples and after the past bookings; the row as the one user message', () => {
    const p = built()
    const body = classifierRequest(p)
    assert.deepEqual(body.system.map(b => b.type), ['text', 'text', 'text', 'text'])
    assert.deepEqual(body.system.map(b => b.text), p.system)
    assert.deepEqual(body.system.map(b => 'cache_control' in b ? b.cache_control : null), [null, null, { type: 'ephemeral' }, { type: 'ephemeral' }])
    assert.deepEqual(body.messages, [{ role: 'user', content: p.user }])
  })
  test('a new booking changes only the last block: the rules, the vendor hints, the accounts and the Buchungsregeln’s examples before the first breakpoint stay byte for byte the same', () => {
    const hints = formatVendorHintsBlock([{ prefix: 'MOL*NUKI', name: 'Nuki', country: 'AT', note: 'Smart Home' }])
    const before = classifierRequest(built({ vendorHintsBlock: hints, vendorExamples: '- "Muster Software" (Keywords: MUSTER): Lizenzgebühren, 20% USt (Vorsteuer Inland), 100% abzugsfähig' }))
    const after = classifierRequest(built({ vendorHintsBlock: hints, vendorExamples: '- "Muster Software" (Keywords: MUSTER): Lizenzgebühren, 20% USt (Vorsteuer Inland), 100% abzugsfähig', pastExamples: '- "Muster Software – Juli 2026" → Konto: 701 (Lizenzgebühren), USt-Konto: 6589 (Vorsteuer Inland), 20.00% Steuer, 100.00% abzugsfähig' }))
    assert.deepEqual(after.system.slice(0, 3), before.system.slice(0, 3))
    assert.notDeepEqual(after.system[3], before.system[3])
    // the vendor hints are in the first block, before the first breakpoint
    assert.ok(before.system[0].text.includes('"MOL*NUKI" → Nuki'))
    assert.ok(!('cache_control' in before.system[0]) && 'cache_control' in before.system[2])
  })
  test('no „certainty“ left anywhere: every former „niedrig“ is a part of `uncertain`', () => {
    assert.doesNotMatch(prompt(), /certainty|"niedrig"|"hoch"/)
    // Bookmatic's 12, and D21's (rule 7: a payee that may not be a restaurant at all → the
    // accounts uncertain)
    assert.equal((prompt().match(/uncertain\.(?:accounts|vat_rate|ba|receipt_needed|private) = true/g) ?? []).length, 13)
  })
})

describe('the structured output: Bookmatic’s fields, `uncertain` in place of „certainty“', () => {
  type Prop = { type?: string; description?: string; anyOf?: { type: string; description?: string }[]; properties?: Record<string, Prop>; required?: string[]; additionalProperties?: boolean }
  const schema = classifierRequest(built()).output_config.format.schema as Prop & { required: string[]; properties: Record<string, Prop> }
  const FIELDS = ['cost_account_id', 'purchasetax_account_id', 'tax_percent', 'deductibility_amount_percent', 'deductible_share', 'country',
    'supplier_region', 'vatin', 'foreign_vat', 'title', 'category', 'reasoning', 'requires_invoice', 'uncertain', 'skip']

  test('every field required, in Bookmatic’s order, nothing else; `uncertain`’s five parts required too', () => {
    assert.deepEqual(schema.required, FIELDS)
    assert.deepEqual(Object.keys(schema.properties), FIELDS)
    assert.equal(schema.additionalProperties, false)
    const u = schema.properties.uncertain
    assert.equal(u.type, 'object')
    assert.deepEqual(u.required, [...UNCERTAIN_PARTS])
    assert.deepEqual(UNCERTAIN_PARTS, ['accounts', 'vat_rate', 'ba', 'receipt_needed', 'private'])
    assert.equal(u.additionalProperties, false)
    for (const part of UNCERTAIN_PARTS) assert.deepEqual(u.properties![part], { type: 'boolean', description: UNCERTAIN_NOTES[part] }, part)
  })
  test('null only for the two account ids (a skipped answer has none); every other field a plain type', () => {
    for (const id of ['cost_account_id', 'purchasetax_account_id'] as const) {
      assert.deepEqual(schema.properties[id], { anyOf: [{ type: 'number', description: ANSWER_FIELD_NOTES[id] }, { type: 'null' }] }, id)
    }
    const types: Record<string, string> = {
      tax_percent: 'number', deductibility_amount_percent: 'number', deductible_share: 'number', country: 'string', supplier_region: 'string',
      vatin: 'string', foreign_vat: 'boolean', title: 'string', category: 'string', reasoning: 'string', requires_invoice: 'boolean', skip: 'boolean',
    }
    for (const [field, type] of Object.entries(types)) {
      assert.deepEqual(schema.properties[field], { type, description: ANSWER_FIELD_NOTES[field as keyof typeof ANSWER_FIELD_NOTES] }, field)
    }
  })
  test('the supplier’s region is a described string, not an enum: a wrong word must not fail the read', () => {
    assert.equal(schema.properties.supplier_region.type, 'string')
    assert.match(schema.properties.supplier_region.description!, /^"AT" wenn der Lieferant österreichisch ist; "EU" wenn in der EU aber nicht AT; "third_country" wenn außerhalb der EU/)
    assert.doesNotMatch(JSON.stringify(schema), /"enum"|"\$ref"|"\$defs"|minimum|maximum|maxLength/)
    assert.equal(EXPENSE_ANSWER.safeParse({ ...ANSWER, supplier_region: 'third country', category: 'Reisen' }).success, true)
  })
  test('the prompt’s ANTWORT names every field with the schema’s own words', () => {
    const answer = section(prompt(), 'ANTWORT —', 'VERFÜGBARE AUFWANDSKONTEN')
    for (const [field, note] of Object.entries(ANSWER_FIELD_NOTES)) {
      const said = field === 'vatin' ? note.replace('niemals die eigene UID des Nutzers', `niemals ${OWNER.vatin} (eigene UID)`) : note
      assert.ok(answer.includes(`"${field}": <${said}>`), field)
    }
    for (const part of UNCERTAIN_PARTS) assert.ok(answer.includes(`"${part}": <${UNCERTAIN_NOTES[part]}>`), part)
  })
  test('the schema holds an answer as the model gives it, and refuses one without a field', () => {
    assert.equal(EXPENSE_ANSWER.safeParse(ANSWER).success, true)
    assert.equal(EXPENSE_ANSWER.safeParse({ ...ANSWER, cost_account_id: null, purchasetax_account_id: null, skip: true }).success, true)
    const { uncertain: _, ...noUncertain } = ANSWER
    void _
    assert.equal(EXPENSE_ANSWER.safeParse(noUncertain).success, false)
    assert.equal(EXPENSE_ANSWER.safeParse({ ...ANSWER, certainty: 'hoch' }).success, true)   // an extra key is dropped, not refused
    assert.equal(EXPENSE_ANSWER.safeParse({ ...ANSWER, uncertain: { ...ANSWER.uncertain, ba: 'ja' } }).success, false)
  })
})

// An answer as the schema holds it: a domestic software subscription
const ANSWER = {
  cost_account_id: 701, purchasetax_account_id: 6589, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1,
  country: '', supplier_region: 'AT', vatin: 'ATU87654321', foreign_vat: false, title: 'Muster Software – Juli 2026', category: 'Software',
  reasoning: 'Abo eines österreichischen Anbieters mit 20 % USt.', requires_invoice: true,
  uncertain: { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }, skip: false,
}

describe('parseExpenseSuggestion — the per-part certainty (Bookmatic audit P0-5)', () => {
  test('a whole answer: every field as the suggestion keeps it; sure of every part → [] and „hoch“', () => {
    assert.deepEqual(parseExpenseSuggestion(ANSWER, 'Muster', 3), {
      cost_account_id: 701, purchasetax_account_id: 6589, bank_account_id: 3, tax_percent: 20,
      deductibility_amount_percent: 100, deductible_share: 1, country: '', supplier_region: 'AT', vatin: 'ATU87654321',
      title: 'Muster Software – Juli 2026', category: 'Software', reasoning: 'Abo eines österreichischen Anbieters mit 20 % USt.',
      requires_invoice: true, certainty: 'hoch', uncertain: [],
    })
  })
  test('each part the model was not sure of is listed, in the parts’ order; any of them makes it „niedrig“', () => {
    for (const part of UNCERTAIN_PARTS) {
      const out = parseExpenseSuggestion({ ...ANSWER, uncertain: { ...ANSWER.uncertain, [part]: true } }, 'X', 3)
      assert.deepEqual([out.uncertain, out.certainty], [[part], 'niedrig'], part)
    }
    const many = parseExpenseSuggestion({ ...ANSWER, uncertain: { private: true, accounts: 'true', ba: false, vat_rate: 'ja' } }, 'X', 3)
    assert.deepEqual([many.uncertain, many.certainty], [['accounts', 'private'], 'niedrig'])
  })
  test('no `uncertain`, or not an object: sure of nothing said — [] and „hoch“; a former „certainty“ is not read', () => {
    for (const uncertain of [undefined, null, true, 'accounts', ['accounts'], 1]) {
      const out = parseExpenseSuggestion({ ...ANSWER, uncertain }, 'X', 3)
      assert.deepEqual([out.uncertain, out.certainty], [[], 'hoch'], String(uncertain))
    }
    assert.equal(parseExpenseSuggestion({ ...ANSWER, certainty: 'niedrig' }, 'X', 3).certainty, 'hoch')
  })
  test('skip and foreign_vat are no part of the suggestion; the title falls back and is cut at 50; the category defaults', () => {
    const out = parseExpenseSuggestion({ ...ANSWER, title: '', category: '', skip: true, foreign_vat: true }, 'MUSTER SOFTWARE', 3)
    assert.equal(out.title, 'MUSTER SOFTWARE')
    assert.equal(out.category, 'Sonstiges')
    assert.ok(!('skip' in out) && !('foreign_vat' in out))
    assert.equal(parseExpenseSuggestion({ ...ANSWER, title: 'x'.repeat(60) }, 'X', 3).title, 'x'.repeat(50))
    assert.equal(parseExpenseSuggestion({ ...ANSWER, requires_invoice: 'false' }, 'X', 3).requires_invoice, false)
  })
  test('null account ids (a skipped answer) are 0, „none“', () => {
    const out = parseExpenseSuggestion({ ...ANSWER, cost_account_id: null, purchasetax_account_id: null }, 'X', 3)
    assert.deepEqual([out.cost_account_id, out.purchasetax_account_id], [0, 0])
  })
})

describe('formatVendorHintsBlock and the examples of the Buchungsregeln', () => {
  test('the owner’s vendor hints as rule 5 lists them: prefix, vendor, note and seat (AT when none); none hinted', () => {
    assert.equal(formatVendorHintsBlock([]), '(keine hinterlegt)')
    assert.equal(formatVendorHintsBlock([
      { prefix: 'MOL*NUKI', name: 'Nuki', country: 'AT', note: 'Smart Home' },
      { prefix: 'PADDLE.NET* MUSTER', name: 'Muster App', country: '' },
    ]), '   - "MOL*NUKI" → Nuki (Smart Home, AT)\n   - "PADDLE.NET* MUSTER" → Muster App (AT)')
  })
  test('only active rules on an account of the year set, at most 12', () => {
    const rule = (name: string, over: Partial<Vendor> = {}) => ({
      name, active: true, cost_account_id: 701, purchasetax_account_id: 6589, match_strings: [name.toUpperCase()],
      tax_percent: 20, deductibility_amount_percent: 100, country: '', vatin: '', ...over,
    }) as unknown as Vendor
    const lists = { cost_accounts: [{ id: 701, name: 'Lizenzgebühren' }], purchasetax_accounts: ptAccounts }
    const out = formatVendorExamples([rule('Aktiv'), rule('Aus', { active: false }), ...Array.from({ length: 13 }, (_, i) => rule(`Regel ${i + 1}`))], lists)
    assert.equal(out.split('\n').length, 12)
    assert.doesNotMatch(out, /"Aus"|"Regel 12"/)
    assert.match(out, /^- "Aktiv" \(Keywords: AKTIV\): Lizenzgebühren, 20% USt \(Vorsteuer Inland\), 100% abzugsfähig$/m)
  })
})
