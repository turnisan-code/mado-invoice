import './owner'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_AMOUNTS, blockingProblems, bookingYearProblem, ruleBlockText, ruleProblems, validatePayload, type ProblemCode, type ValidationLists } from '../booking-validation'
import type { PayDay } from '../booking-dates'
import { buildExpenseBookingPayload, buildIncomeBookingPayload, payloadContext } from '../booking-payload'
import { lineDefaults, resolveExpenseDefaults, resolveIncomeDefaults } from '../row-defaults'
import { amountsOf } from '../batch'
import { locksOf } from '../account-locks'
import { isSalesTaxAccount, taxAccountSide } from '../tax-accounts'
import { OWN_VATIN } from '../vatin'
import type { AiIncomeSuggestion, AiSuggestion, BookamatAccount, BookamatAccounts, BookingLine, BookingPayload, MatchedIncomeTransaction, MatchedTransaction } from '@/lib/expenses/types'

// bookamat's lists as the 2026 books have them (GET /preferences/…, checked live)
const pt = (id: number, name: string, group: '1' | '2'): BookamatAccount => ({ id, name, group })
const TAX = {
  ustInland: pt(6588, 'Umsatzsteuer Inland', '1'),
  vstInland: pt(6589, 'Vorsteuer Inland', '2'),
  igLeistungen: pt(6592, 'IG Leistungen', '1'),
  igErwerbLeist: pt(6594, 'IG Erwerb von Leistungen', '2'),
  drittlandLeist: pt(6596, 'Drittland Leistungen', '1'),
  drittlandErwerb: pt(6597, 'Drittland Erwerb von Leistungen', '2'),
  einfuhr: pt(6598, 'Einfuhr-UST (Zollbehörde)', '2'),
  keineUst: pt(6600, 'Keine Umsatzsteuer', '1'),
  keineVst: pt(6601, 'Keine Vorsteuer', '2'),
}
const links = (...a: BookamatAccount[]) => a.map(({ id, name }) => ({ id, name }))
const cost = (id: number, name: string, tax: string | null, amount: string | null, linked: BookamatAccount[]): BookamatAccount =>
  ({ id, name, deductibility_tax_percent: tax, deductibility_amount_percent: amount, purchasetaxaccounts: links(...linked) })
const COST = {
  lizenz: cost(28213, 'Lizenzgebühren', null, null, [TAX.vstInland, TAX.igErwerbLeist, TAX.drittlandErwerb, TAX.keineVst]),
  internet: cost(28209, 'Internet', null, null, [TAX.vstInland, TAX.keineVst]),
  bewirtung: cost(28215, 'Bewirtungskosten', null, null, [TAX.vstInland, TAX.keineVst]),
  svs: cost(28184, 'Sozialversicherung', '0.00', '100.00', [TAX.keineVst]),
  eust: cost(28188, 'Einfuhrumsatzsteuer', null, '0.00', [TAX.einfuhr]),
  gwg: cost(28230, 'GWG (Abschreibung)', null, '0.00', [TAX.vstInland, TAX.keineVst]),
  privat: cost(28234, 'Privatentnahmen', '0.00', '0.00', [TAX.keineVst]),
  bankspesen: cost(28194, 'Bankspesen', null, null, [TAX.keineVst]),
}
const REV = {
  einnahmen: cost(28180, 'Einnahmen', '100.00', '100.00', [TAX.ustInland, TAX.igLeistungen, TAX.drittlandLeist, TAX.keineUst]),
  privateinlagen: cost(28235, 'Privateinlagen', '0.00', '0.00', [TAX.keineUst]),
  sonstige: cost(28183, 'Sonstige Einnahmen', null, null, [TAX.ustInland, TAX.keineUst]),
}
const LISTS: ValidationLists = {
  cost_accounts: Object.values(COST),
  revenue_accounts: Object.values(REV),
  purchasetax_accounts: Object.values(TAX),
  bank_accounts: [{ id: 3219, name: 'Geschäftskonto - Musterbank' }, { id: 3224, name: 'Geschäftskonto - Easybank' }],
}
const ctx = payloadContext(LISTS)

const line = (patch: Partial<BookingPayload['amounts'][number]> = {}): BookingPayload['amounts'][number] => ({
  bankaccount: 3224, costaccount: 28213, purchasetaxaccount: 6589, amount: '21.60', tax_percent: '20.00',
  deductibility_tax_percent: '100.00', deductibility_amount_percent: '100.00', country_dep: '', country_rec: '', ...patch,
})
const payload = (patch: Partial<BookingPayload> = {}, amounts = [line()]): BookingPayload => ({
  title: 'Anthropic – Juli 2026', date: '2026-07-03', date_invoice: '2026-07-01', amounts, vatin: '', country: '', description: '', ...patch,
})
const messages = (p: BookingPayload, kind: 'expense' | 'income' = 'expense', opts = {}) =>
  validatePayload(p, kind, LISTS, opts).map(x => x.message)

describe('tax account sides (bookamat’s group)', () => {
  test('group 1 is the sales side, 2 the purchase side; the name decides only without a group', () => {
    assert.equal(taxAccountSide(TAX.drittlandLeist), 'sales')
    assert.equal(taxAccountSide(TAX.keineVst), 'purchase')
    assert.ok(isSalesTaxAccount({ id: 1, name: 'Drittland Leistungen' }))
    assert.ok(isSalesTaxAccount({ id: 1, name: 'Umsatzsteuer Inland' }))
    assert.ok(!isSalesTaxAccount({ id: 1, name: 'Drittland Erwerb von Leistungen' }))
    assert.ok(!isSalesTaxAccount({ id: 1, name: 'Keine Vorsteuer' }))
  })
  test('a free account is not locked at 0 (Number(null) is 0)', () => {
    assert.deepEqual(locksOf(COST.lizenz), { tax: null, amount: null })
    assert.deepEqual(locksOf(COST.svs), { tax: 0, amount: 100 })
    assert.deepEqual(locksOf(COST.eust), { tax: null, amount: 0 })
  })
})

describe('validatePayload — what bookamat would refuse (P1-2, P1-3)', () => {
  test('a clean expense has no problem', () => {
    assert.deepEqual(validatePayload(payload(), 'expense', LISTS), [])
  })
  test('Anthropic on „Drittland Leistungen“ (an outbound account) is blocked and says what to choose', () => {
    const out = validatePayload(payload({ country: 'US' }, [line({ purchasetaxaccount: 6596 })]), 'expense', LISTS)
    assert.equal(blockingProblems(out).length, 1)
    assert.match(out[0].message, /„Drittland Leistungen“ ist ein Konto für eigene Verkäufe/)
    assert.match(out[0].message, /„Drittland Erwerb von Leistungen“/)
    assert.match(out[0].message, /„Keine Vorsteuer“/)
  })
  test('„Umsatzsteuer Inland“ on an expense points to „Vorsteuer Inland“', () => {
    assert.match(messages(payload({}, [line({ purchasetaxaccount: 6588 })]))[0], /„Vorsteuer Inland“ wählen/)
  })
  test('VDT (DE, 0 %, no Vorsteuerkonto): blocked, with the two possible answers', () => {
    const m = messages(payload({ country: 'DE' }, [line({ purchasetaxaccount: undefined, tax_percent: '0.00' })]))
    assert.equal(m.length, 1)
    assert.match(m[0], /^Vorsteuerkonto fehlt — Reverse Charge/)
  })
  test('a domestic 0 % line without one is told to use „Keine Vorsteuer“', () => {
    assert.match(messages(payload({}, [line({ purchasetaxaccount: undefined, tax_percent: '0.00' })]))[0], /„Keine Vorsteuer“$/)
  })
  test('a Vorsteuerkonto the Steuerkonto does not allow is blocked, naming the allowed ones', () => {
    const m = messages(payload({ vatin: 'IE6388047V' }, [line({ costaccount: 28209, purchasetaxaccount: 6594 })]))
    assert.deepEqual(m, ['„IG Erwerb von Leistungen“ ist mit dem Steuerkonto „Internet“ nicht erlaubt — erlaubt: Vorsteuer Inland, Keine Vorsteuer'])
  })
  test('IG Erwerb needs the supplier’s UID; Drittland Erwerb does not', () => {
    assert.match(messages(payload({ country: 'IE' }, [line({ purchasetaxaccount: 6594 })]))[0], /braucht die UID des Lieferanten/)
    assert.deepEqual(messages(payload({ country: 'US' }, [line({ purchasetaxaccount: 6597 })])), [])
  })
  test('a BA value other than the account’s lock is reported', () => {
    const m = messages(payload({}, [line({ costaccount: 28184, purchasetaxaccount: 6601, tax_percent: '0.00' })]))
    assert.deepEqual(m, ['BA USt: „Sozialversicherung“ gibt 0 % vor (gesendet 100 %)'])
  })
  test('an Ertragskonto on an expense, an unknown account, missing fields', () => {
    assert.match(messages(payload({}, [line({ costaccount: 28180 })]))[0], /„Einnahmen“ ist ein Ertragskonto/)
    assert.match(messages(payload({}, [line({ costaccount: 99999 })]))[0], /Steuerkonto #99999 gibt es in bookamat nicht/)
    assert.deepEqual(messages(payload({ title: ' ' }, [line({ bankaccount: 0, costaccount: 0 })])),
      ['Buchungstitel fehlt', 'Zahlungsmittelkonto fehlt', 'Steuerkonto fehlt'])
  })
  test('a split that does not add up to the debit is blocked', () => {
    const p = payload({}, [line({ amount: '289.00' }), line({ amount: '50.00' })])
    assert.match(messages(p, 'expense', { expectedTotal: 346.8 }).join('\n'), /ergeben 339,00 €, abgebucht wurden 346,80 €/)
    assert.deepEqual(messages(p, 'expense', { expectedTotal: 339.01 }), [])
  })
  test('the same problem on every line is said once; one line’s is numbered', () => {
    const none = [line({ purchasetaxaccount: undefined }), line({ purchasetaxaccount: undefined })]
    assert.deepEqual(messages(payload({}, none)), ['Vorsteuerkonto fehlt'])
    const one = [line(), line({ costaccount: 28194, purchasetaxaccount: 6589, tax_percent: '0.00' })]
    assert.deepEqual(messages(payload({}, one)), ['Zeile 2: „Vorsteuer Inland“ ist mit dem Steuerkonto „Bankspesen“ nicht erlaubt — erlaubt: Keine Vorsteuer'])
  })
  test('more than 10 lines: blocked, Bookamat takes at most 10 per booking (since 30 Nov 2026)', () => {
    assert.equal(MAX_AMOUNTS, 10)
    const split = (n: number) => payload({}, Array.from({ length: n }, () => line({ amount: '2.16' })))
    assert.deepEqual(validatePayload(split(10), 'expense', LISTS, { expectedTotal: 21.6 }), [])
    const out = validatePayload(split(11), 'expense', LISTS, { expectedTotal: 23.76 })
    assert.deepEqual(out, [{ line: undefined, message: 'Bookamat nimmt höchstens 10 Zeilen je Buchung — die Aufteilung auf 10 Zeilen kürzen', blocking: true }])
    // Without the account lists too
    assert.deepEqual(validatePayload(split(11), 'income', null).map(x => [x.message, x.blocking]), [['Bookamat nimmt höchstens 10 Zeilen je Buchung — die Aufteilung auf 10 Zeilen kürzen', true]])
  })
  test('a Buchungsdatum outside the books’ year is blocked', () => {
    assert.match(messages(payload({ date: '2027-01-02' }), 'expense', { year: 2026 })[0], /02\.01\.2027 liegt nicht im Buchungsjahr 2026/)
  })
  test('a missing Rechnungsdatum on a reverse-charge account is shown but does not block', () => {
    const out = validatePayload(payload({ date_invoice: null, country: 'US' }, [line({ purchasetaxaccount: 6597 })]), 'expense', LISTS)
    assert.equal(out.length, 1)
    assert.equal(out[0].blocking, false)
  })
  test('without account lists only the required fields are checked', () => {
    assert.deepEqual(validatePayload(payload({}, [line({ costaccount: 99999, purchasetaxaccount: 6596 })]), 'expense', null), [])
    assert.deepEqual(validatePayload(payload({}, [line({ costaccount: 0 })]), 'expense', {}).map(x => x.message), ['Steuerkonto fehlt'])
  })
  test('income: a Vorsteuerkonto, a missing UID on IG Leistungen, the lock', () => {
    const inc = (patch: Partial<BookingPayload['amounts'][number]>, p: Partial<BookingPayload> = {}) =>
      payload(p, [line({ costaccount: 28180, purchasetaxaccount: 6588, ...patch })])
    assert.deepEqual(messages(inc({}), 'income'), [])
    assert.match(messages(inc({ purchasetaxaccount: 6589 }), 'income')[0], /ist ein Vorsteuerkonto, nicht für eine Einnahme — „Umsatzsteuer Inland“ wählen/)
    assert.match(messages(inc({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { country: 'DE' }), 'income')[0], /braucht die UID des Kunden/)
    assert.match(messages(inc({ costaccount: 28235, purchasetaxaccount: 6600, tax_percent: '0.00' }), 'income').join('\n'), /„Privateinlagen“ gibt 0 % vor/)
    assert.match(messages(inc({ costaccount: 28213 }), 'income')[0], /„Lizenzgebühren“ ist ein Aufwandskonto/)
  })
})

describe('validatePayload — the USt-Satz must fit the tax account', () => {
  test('a Munich dinner: 19 % on „Vorsteuer Inland“ is foreign VAT, not deductible', () => {
    assert.match(messages(payload({ country: 'DE' }, [line({ costaccount: 28215, tax_percent: '19.00' })]))[0], /^19 % ist kein österreichischer Steuersatz — .*„Keine Vorsteuer“ buchen$/)
  })
  test('„Keine Vorsteuer“ is 0 %, „Vorsteuer Inland“ is never 0 %', () => {
    assert.match(messages(payload({}, [line({ purchasetaxaccount: 6601, tax_percent: '20.00' })]))[0], /„Keine Vorsteuer“ wird mit 0 % gebucht/)
    assert.match(messages(payload({}, [line({ tax_percent: '0.00' })]))[0], /„Vorsteuer Inland“ mit 0 % — bei 0 % USt „Keine Vorsteuer“/)
  })
  test('Austrian rates pass: 20, 13, 10; reverse charge at 20; income abroad at 0', () => {
    for (const r of ['20.00', '13.00', '10.00']) assert.deepEqual(messages(payload({}, [line({ tax_percent: r })])), [], r)
    assert.deepEqual(messages(payload({ country: 'US' }, [line({ purchasetaxaccount: 6597 })])), [])
    assert.match(messages(payload({ country: 'US' }, [line({ purchasetaxaccount: 6597, tax_percent: '0.00' })]))[0], /Reverse Charge wird mit dem österreichischen Satz gebucht/)
    const inc = (pt: number, rate: string) => messages(payload({ country: 'US' }, [line({ costaccount: 28180, purchasetaxaccount: pt, tax_percent: rate })]), 'income')
    assert.deepEqual(inc(6596, '0.00'), [])
    assert.match(inc(6596, '20.00')[0], /„Drittland Leistungen“ wird mit 0 % gebucht/)
  })
  test('a foreign 0 % credit without a USt-Konto is pointed to IG/Drittland Leistungen, not „Keine Umsatzsteuer“', () => {
    const m = messages(payload({ country: 'DE', vatin: 'DE123456789' }, [line({ costaccount: 28180, purchasetaxaccount: undefined, tax_percent: '0.00' })]), 'income')
    assert.match(m[0], /„IG Leistungen“ .*„Drittland Leistungen“$/)
  })
  test('the out-of-year message never suggests moving the date', () => {
    assert.match(messages(payload({ date: '2026-12-30' }), 'expense', { year: 2027 })[0], /— direkt in bookamat im Jahr 2026 buchen$/)
  })
})

describe('the year by direction and by the day of payment (PR 4b)', () => {
  // A card payment of 30.12.2026 / a transfer valued 31.12.2026, posted on 04.01.2027
  const card = (payDate = '2026-12-30', bankDate = '2027-01-04'): PayDay => ({ bankDate, payDate, source: 'card', card: true, stampUnreadable: false })
  const valuta = (payDate = '2026-12-31', bankDate = '2027-01-04'): PayDay => ({ bankDate, payDate, source: 'valuta', card: false, stampUnreadable: false })
  const LATER = /erst nach der Umstellung auf 2027 hier buchen \(Einstellungen → Buchungsjahr\)$/

  test('an earlier year, generic: as before', () => {
    assert.deepEqual(bookingYearProblem('2026-12-30', { year: 2027 }),
      { blocking: true, message: 'Buchungsdatum 30.12.2026 liegt nicht im Buchungsjahr 2027 — direkt in bookamat im Jahr 2026 buchen' })
  })
  test('an earlier year names the card payment or the Valutadatum, and never the switch', () => {
    const c = bookingYearProblem('2026-12-30', { year: 2027, pay: card() })!
    assert.equal(c.message, 'Kartenzahlung vom 30.12.2026 (Bank 04.01.2027) liegt nicht im Buchungsjahr 2027 — direkt in bookamat im Jahr 2026 buchen')
    assert.doesNotMatch(c.message, /Umstellung|umstellen/)
    assert.equal(bookingYearProblem('2026-12-31', { year: 2027, pay: valuta() })?.message,
      'Zahlung vom 31.12.2026 (Valuta, Bank 04.01.2027) liegt nicht im Buchungsjahr 2027 — direkt in bookamat im Jahr 2026 buchen')
  })
  test('a later year waits for the switch, never „direkt in bookamat“', () => {
    const generic = bookingYearProblem('2027-01-05', { year: 2026 })!
    assert.equal(generic.message, 'Buchungsdatum 05.01.2027 liegt nicht im Buchungsjahr 2026 — erst nach der Umstellung auf 2027 hier buchen (Einstellungen → Buchungsjahr)')
    // A card payment of 01.01.2027 posted 04.01.: booked on the bank date (same month)
    const c = bookingYearProblem('2027-01-04', { year: 2026, pay: card('2027-01-01') })!
    assert.equal(c.message, 'Kartenzahlung vom 01.01.2027 (Bank 04.01.2027) liegt nicht im Buchungsjahr 2026 — erst nach der Umstellung auf 2027 hier buchen (Einstellungen → Buchungsjahr)')
    for (const m of [generic.message, c.message]) {
      assert.match(m, LATER)
      assert.doesNotMatch(m, /direkt in bookamat/)
    }
  })
  test('A2: a December payment typed onto its January bank date is refused, whatever year is set', () => {
    for (const year of [2026, 2027, undefined]) {
      assert.deepEqual(bookingYearProblem('2027-01-04', { year, pay: card() }), {
        blocking: true,
        message: 'Kartenzahlung vom 30.12.2026 gehört ins Jahr 2026 — Buchungsdatum 04.01.2027 liegt in 2027: Buchungsdatum auf 30.12.2026 setzen',
      }, String(year))
    }
    assert.equal(bookingYearProblem('2027-01-04', { year: 2026, pay: valuta() })?.message,
      'Zahlung vom 31.12.2026 (Valuta) gehört ins Jahr 2026 — Buchungsdatum 04.01.2027 liegt in 2027: Buchungsdatum auf 31.12.2026 setzen')
  })
  test('the other way is allowed: a January card payment moved to 31.12. (15 days)', () => {
    assert.equal(bookingYearProblem('2026-12-31', { year: 2026, pay: card('2027-01-01') }), null)
    assert.equal(bookingYearProblem('2026-12-31', { year: 2027, pay: card('2027-01-01') })?.message,
      'Buchungsdatum 31.12.2026 liegt nicht im Buchungsjahr 2027 — direkt in bookamat im Jahr 2026 buchen')
  })
  test('almost a year from the bank date: its year is mistyped, whatever year is set; a card payment of December named first', () => {
    const plain: PayDay = { bankDate: '2027-01-08', payDate: null, source: null, card: false, stampUnreadable: false }
    for (const year of [2026, 2027, undefined]) for (const [date, said] of [['2027-12-31', '31.12.2027'], ['2026-01-08', '08.01.2026']]) {
      assert.deepEqual(bookingYearProblem(date, { year, pay: plain }), { blocking: true, message: `Buchungsdatum ${said} liegt weit weg vom Bankdatum 08.01.2027` }, `${year} ${date}`)
    }
    assert.equal(bookingYearProblem('2027-12-31', { pay: card() })?.message, 'Kartenzahlung vom 30.12.2026 gehört ins Jahr 2026 — Buchungsdatum 31.12.2027 liegt in 2027: Buchungsdatum auf 30.12.2026 setzen')
    assert.equal(bookingYearProblem('2027-10-30', { pay: plain }), null)
  })
  test('in the year: none; no year set: no year problem', () => {
    assert.equal(bookingYearProblem('2026-12-30', { year: 2026, pay: card() }), null)
    assert.equal(bookingYearProblem('2027-01-04', {}), null)
    assert.equal(bookingYearProblem('2026-12-31', { pay: valuta() }), null)
  })
  test('validatePayload checks the year by the day of payment', () => {
    const out = validatePayload(payload({ date: '2027-01-04' }), 'expense', LISTS, { year: 2026, pay: card() })
    assert.deepEqual(out, [{ line: undefined, blocking: true, message: 'Kartenzahlung vom 30.12.2026 gehört ins Jahr 2026 — Buchungsdatum 04.01.2027 liegt in 2027: Buchungsdatum auf 30.12.2026 setzen', code: 'year' }])
    assert.deepEqual(validatePayload(payload({ date: '2026-12-30' }), 'expense', LISTS, { year: 2026, pay: card() }), [])
  })
  test('an MC row with an unreadable stamp: exactly one line, not blocking (expenses only)', () => {
    const unreadable: PayDay = { bankDate: '2026-12-28', payDate: null, source: null, card: true, stampUnreadable: true }
    const out = validatePayload(payload({ date: '2026-12-28' }), 'expense', LISTS, { year: 2026, pay: unreadable })
    assert.equal(out.length, 1)
    assert.equal(out[0].blocking, false)
    assert.equal(out[0].message, 'Kartenzahlung ohne lesbares Kartendatum — Buchungsdatum prüfen: bezahlt ist am Tag der Kartenzahlung, nicht am Bankdatum')
    const credit = payload({ date: '2026-12-28' }, [line({ costaccount: 28180, purchasetaxaccount: 6588 })])
    assert.deepEqual(validatePayload(credit, 'income', LISTS, { year: 2026, pay: unreadable }), [])
  })
})

describe('an account id of another year (YEAR-2)', () => {
  // The 2027 books: the same names, every id another (here +100000)
  const shift = (a: BookamatAccount): BookamatAccount =>
    ({ ...a, id: a.id + 100000, ...(a.purchasetaxaccounts ? { purchasetaxaccounts: a.purchasetaxaccounts.map(shift) } : {}) })
  const LISTS_2027: ValidationLists = {
    cost_accounts: Object.values(COST).map(shift),
    revenue_accounts: Object.values(REV).map(shift),
    purchasetax_accounts: Object.values(TAX).map(shift),
    bank_accounts: LISTS.bank_accounts!.map(shift),
  }
  const jan = (amounts = [line()]) => payload({ date: '2027-01-05' }, amounts)
  const texts = (p: BookingPayload, kind: 'expense' | 'income', year?: number) =>
    validatePayload(p, kind, LISTS_2027, year ? { year } : {}).map(x => x.message)

  test('the ids of 2026 against the lists of 2027: each text names the year', () => {
    const out = validatePayload(jan(), 'expense', LISTS_2027, { year: 2027 })
    assert.deepEqual(out.map(x => x.message), [
      'Zahlungsmittelkonto #3224 gibt es in 2027 nicht — neu wählen',
      'Steuerkonto #28213 gibt es in 2027 nicht — neu wählen',
      'Vorsteuerkonto #6589 gibt es in 2027 nicht — neu wählen',
    ])
    assert.ok(out.every(x => x.blocking))
  })
  test('income: the Ertragskonto and the Umsatzsteuerkonto the same way', () => {
    assert.deepEqual(texts(jan([line({ bankaccount: 103224, costaccount: 28180, purchasetaxaccount: 6588 })]), 'income', 2027), [
      'Ertragskonto #28180 gibt es in 2027 nicht — neu wählen',
      'Umsatzsteuerkonto #6588 gibt es in 2027 nicht — neu wählen',
    ])
  })
  test('no year known: „in bookamat“, as before', () => {
    assert.deepEqual(texts(jan(), 'expense'), [
      'Zahlungsmittelkonto #3224 gibt es in bookamat nicht — neu wählen',
      'Steuerkonto #28213 gibt es in bookamat nicht — neu wählen',
      'Vorsteuerkonto #6589 gibt es in bookamat nicht — neu wählen',
    ])
  })
  test('ruleBlockText: a Buchungsregel’s row names the rule; any other block stays as it is', () => {
    const block = blockingProblems(validatePayload(jan([line({ bankaccount: 103224 })]), 'expense', LISTS_2027, { year: 2027 }))[0].message
    assert.equal(ruleBlockText(block, 'Google Cloud'),
      'Steuerkonto #28213 gibt es in 2027 nicht — neu wählen — Buchungsregel „Google Cloud“ unter Buchungsregeln neu wählen')
    assert.equal(ruleBlockText('Zahlungsmittelkonto #3224 gibt es in 2027 nicht — neu wählen', 'Magenta'),
      'Zahlungsmittelkonto #3224 gibt es in 2027 nicht — neu wählen — Buchungsregel „Magenta“ unter Buchungsregeln neu wählen')
    // not a rule row, another block, no year in the text, nothing blocked
    assert.equal(ruleBlockText(block, undefined), block)
    assert.equal(ruleBlockText(block, null), block)
    assert.equal(ruleBlockText('Vorsteuerkonto fehlt', 'Google Cloud'), 'Vorsteuerkonto fehlt')
    assert.equal(ruleBlockText('Steuerkonto #28213 gibt es in bookamat nicht — neu wählen', 'Google Cloud'), 'Steuerkonto #28213 gibt es in bookamat nicht — neu wählen')
    assert.equal(ruleBlockText(null, 'Google Cloud'), null)
  })
  test('ruleBlockText: a rate that is no Austrian one, booked as the Buchungsregel sets it, says to check the rule’s rate — not to book the Vorsteuer away (review RULES-3)', () => {
    const block = '5 % ist kein österreichischer Steuersatz — ausländische USt ist hier nicht abziehbar: mit 0 % auf „Keine Vorsteuer“ buchen'
    const text = ruleBlockText(block, 'Muster Markt')
    assert.equal(text, '5 % ist kein österreichischer Steuersatz (20, 13, 10 oder 4,9 %) — USt-Satz der Buchungsregel „Muster Markt“ unter Buchungsregeln prüfen')
    assert.doesNotMatch(text ?? '', /Keine Vorsteuer/)
    // as the validation writes it for the rule's rate
    const real = blockingProblems(validatePayload(payload({}, [line({ tax_percent: '5.00' })]), 'expense', LISTS))[0].message
    assert.equal(real, block)
    // not a rule row, or the row books a rate of its own (typed, a split's lines): as it is
    assert.equal(ruleBlockText(block, null), block)
    assert.equal(ruleBlockText(block, 'Muster Markt', false), block)
    // an account of another year: the rule named whatever rate the row books
    assert.equal(ruleBlockText('Zahlungsmittelkonto #3224 gibt es in 2027 nicht — neu wählen', 'Magenta', false),
      'Zahlungsmittelkonto #3224 gibt es in 2027 nicht — neu wählen — Buchungsregel „Magenta“ unter Buchungsregeln neu wählen')
  })
  test('ruleProblems: the problems a Buchungsregel’s row lists say what its block says — never to book the Vorsteuer away at the rule’s rate (review check RULES-3)', () => {
    const problems = validatePayload(payload({}, [line({ tax_percent: '5.00' })]), 'expense', LISTS)
    const listed = ruleProblems(problems, 'Muster Markt')
    assert.equal(listed.length, problems.length)
    assert.equal(blockingProblems(listed)[0].message, ruleBlockText(blockingProblems(problems)[0].message, 'Muster Markt'))
    assert.ok(listed.every(p => !p.blocking || !/Keine Vorsteuer/.test(p.message)), JSON.stringify(listed))
    // the warnings, a row of no rule, a rate of the row's own: as they are
    assert.deepEqual(listed.filter(p => !p.blocking), problems.filter(p => !p.blocking))
    assert.equal(ruleProblems(problems, null), problems)
    assert.deepEqual(ruleProblems(problems, 'Muster Markt', false), problems)
  })
})

describe('locks applied up front (the row shows what bookamat books)', () => {
  const ai = (patch: Partial<AiSuggestion> = {}) => ({
    cost_account_id: 28184, purchasetax_account_id: 6601, bank_account_id: 3224, tax_percent: 0,
    deductibility_amount_percent: 100, vatin: '', country: '', category: 'Versicherung', ...patch,
  }) as AiSuggestion
  test('SVS books 0 / 100 whatever the AI or the owner says', () => {
    const d = resolveExpenseDefaults({ vendor: null, ai_suggested: ai() }, { deductibility_tax_percent: '100' }, ctx.costAccountName, 3224, ctx.costAccount)
    assert.deepEqual([d.deductTaxPercent, d.deductAmountPercent, d.locks], [0, 100, { tax: 0, amount: 100 }])
  })
  test('an asset account locks BA Betrag at 0, and the Vorsteuer stays deductible', () => {
    const d = resolveExpenseDefaults({ vendor: null, ai_suggested: ai({ cost_account_id: 28230, tax_percent: 20, purchasetax_account_id: 6589 }) }, {}, ctx.costAccountName, 3224, ctx.costAccount)
    assert.deepEqual([d.deductAmountPercent, d.deductTaxPercent], [0, 100])
  })
  test('a free account keeps the decided values', () => {
    const d = resolveExpenseDefaults({ vendor: null, ai_suggested: ai({ cost_account_id: 28209, deductibility_amount_percent: 60 }) }, {}, ctx.costAccountName, 3224, ctx.costAccount)
    assert.deepEqual([d.deductAmountPercent, d.deductTaxPercent, d.locks], [60, 60, { tax: null, amount: null }])
  })
  test('a split line on a locked account books the lock over its own values', () => {
    const ld = lineDefaults({ cost_account_id: 28234, deductibility_amount_percent: 100, deductibility_tax_percent: 100 },
      { costAccountId: 28209, deductAmountPercent: 100, deductTaxPercent: 100 }, ctx.costAccountName, ctx.costAccount)
    assert.deepEqual([ld.deductAmountPercent, ld.deductTaxPercent], [0, 0])
  })
  test('income: Privateinlagen books 0 / 0, Einnahmen 100 / 100, a free account 100 / 100', () => {
    const s = (revenue_account_id: number) => ({ ai_suggested: { revenue_account_id, vat_account_id: 6600, vat_percent: 0 } as AiIncomeSuggestion })
    const d = (id: number) => resolveIncomeDefaults(s(id), {}, 3224, ctx.revenueAccount)
    assert.deepEqual([d(28235).deductTaxPercent, d(28235).deductAmountPercent], [0, 0])
    assert.deepEqual([d(28180).deductTaxPercent, d(28183).deductAmountPercent], [100, 100])
  })
})

describe('one payload builder (the route and the page send the same)', () => {
  const tx = { date: '2026-07-02', counterparty: 'RESTAURANT X', amount: 346.8, type: 'expense', currency: 'EUR', reference: '', raw: {} }
  const row = (patch: Partial<MatchedTransaction> = {}) => ({
    transaction: tx, vendor: null, title: 'Restaurant X', status: 'needs_review',
    ai_suggested: { cost_account_id: 28215, purchasetax_account_id: 6589, bank_account_id: 3219, tax_percent: 20,
      deductibility_amount_percent: 50, vatin: '', country: '', category: 'Bewirtung' } as AiSuggestion,
    ...patch,
  }) as MatchedTransaction

  test('context from the lists: CSV bank, zero-rate accounts, lookups', () => {
    assert.deepEqual([ctx.csvBankId, ctx.keineVorsteuerId, ctx.keineUmsatzsteuerId, ctx.costAccountName?.(28215)], [3224, 6601, 6600, 'Bewirtungskosten'])
  })
  test('the expense Buchungsdatum the owner set is booked (P2-1)', () => {
    assert.equal(buildExpenseBookingPayload(row(), { date: '2026-06-30' }, ctx).date, '2026-06-30')
    assert.equal(buildExpenseBookingPayload(row(), {}, ctx).date, '2026-07-02')
  })
  test('a restaurant split: one line per rate, Trinkgeld on „Keine Vorsteuer“, Bewirtung 50 / 100', () => {
    const p = buildExpenseBookingPayload(row({ booking_lines: [
      { label: 'Speisen', amount_gross: 220, vat_percent: 10, deductibility_amount_percent: 50, deductibility_tax_percent: 100 },
      { label: 'Getränke', amount_gross: 110, vat_percent: 20, deductibility_amount_percent: 50, deductibility_tax_percent: 100 },
      { label: 'Trinkgeld', amount_gross: 16.8, vat_percent: 0, deductibility_amount_percent: 50, deductibility_tax_percent: 100 },
    ] }), {}, ctx)
    assert.deepEqual(p.amounts.map(a => [a.costaccount, a.purchasetaxaccount, a.amount, a.tax_percent, a.deductibility_amount_percent, a.deductibility_tax_percent, a.bankaccount]), [
      [28215, 6589, '220.00', '10.00', '50.00', '100.00', 3224],
      [28215, 6589, '110.00', '20.00', '50.00', '100.00', 3224],
      [28215, 6601, '16.80', '0.00', '50.00', '100.00', 3224],
    ])
    assert.deepEqual(validatePayload(p, 'expense', LISTS, { expectedTotal: tx.amount }), [])
  })
  test('a hand split whose lines all carry a Steuerkonto is a complete booking (item j)', () => {
    const p = buildExpenseBookingPayload(row({ ai_suggested: undefined, booking_lines: [
      { label: 'Lizenz', amount_gross: 300, vat_percent: 20, cost_account_id: 28213, purchasetax_account_id: 6589 },
      { label: 'Spesen', amount_gross: 46.8, vat_percent: 0, cost_account_id: 28194 },
    ] }), {}, ctx)
    assert.deepEqual(p.amounts.map(a => [a.costaccount, a.purchasetaxaccount]), [[28213, 6589], [28194, 6601]])
    assert.deepEqual(validatePayload(p, 'expense', LISTS, { expectedTotal: tx.amount }), [])
  })
  test('review: a 0 % split line on a reverse-charge row keeps the row’s account and is reported', () => {
    const tx2 = { ...tx, type: 'expense' as const, amount: 101.5, fee: 1.5, net_amount: 100 }
    const rc = row({ transaction: tx2, ai_suggested: { cost_account_id: 28213, purchasetax_account_id: 6597, tax_percent: 20, deductibility_amount_percent: 100, vatin: '', country: 'US' } as AiSuggestion,
      booking_lines: [
        { label: 'Ware / Leistung', amount_gross: 100, vat_percent: 0 },
        { label: 'Bankspesen', amount_gross: 1.5, vat_percent: 0, purchasetax_account_id: 6601 },
      ] })
    const p = buildExpenseBookingPayload(rc, {}, ctx)
    assert.deepEqual(p.amounts.map(a => a.purchasetaxaccount), [6597, 6601])
    assert.match(blockingProblems(validatePayload(p, 'expense', LISTS, { expectedTotal: 101.5 }))[0].message, /Reverse Charge wird mit dem österreichischen Satz gebucht/)
  })
  test('a single 0 % line gets „Keine Vorsteuer“ when domestic, none when foreign (then the row says so)', () => {
    const svs = row({ ai_suggested: { cost_account_id: 28184, purchasetax_account_id: 0, tax_percent: 0, deductibility_amount_percent: 100, vatin: '', country: '' } as AiSuggestion })
    const p = buildExpenseBookingPayload(svs, {}, ctx)
    assert.deepEqual([p.amounts[0].purchasetaxaccount, p.amounts[0].deductibility_tax_percent, p.amounts[0].deductibility_amount_percent], [6601, '0.00', '100.00'])
    const vdt = buildExpenseBookingPayload(row({ ai_suggested: { cost_account_id: 28213, purchasetax_account_id: 0, tax_percent: 0, deductibility_amount_percent: 100, vatin: '', country: 'DE' } as AiSuggestion }), {}, ctx)
    assert.equal(vdt.amounts[0].purchasetaxaccount, undefined)
    assert.match(blockingProblems(validatePayload(vdt, 'expense', LISTS))[0].message, /^Vorsteuerkonto fehlt/)
  })
  test('income: Privateinlage books 0 / 0 on „Keine Umsatzsteuer“', () => {
    const m = {
      transaction: { ...tx, type: 'income', amount: 500 }, title: 'Privateinlage 07/2026',
      ai_suggested: { revenue_account_id: 28235, vat_account_id: 0, bank_account_id: 3224, vat_percent: 0, vatin: '', country: '' },
    } as unknown as MatchedIncomeTransaction
    const p = buildIncomeBookingPayload(m, {}, ctx)
    assert.deepEqual([p.amounts[0].purchasetaxaccount, p.amounts[0].deductibility_tax_percent, p.amounts[0].deductibility_amount_percent], [6600, '0.00', '0.00'])
    assert.deepEqual(validatePayload(p, 'income', LISTS), [])
  })
})

// A split line the owner adds („Zeile hinzufügen“: label, amount, rate — no BA of its own) books
// the row's BA Betrag, as its BA USt follows the row (D21 review, 16 Dec 2026): a restaurant's
// Speisen, Getränke and Trinkgeld at 50 / 100, not 100 / 100 beside a row field showing 50
describe('a split line without its own BA Betrag books the row’s', () => {
  const tx = { date: '2026-07-02', counterparty: 'MUSTERWIRT\\WIEN', amount: 86.5, type: 'expense', currency: 'EUR', reference: '', raw: {} }
  const restaurant = (booking_lines: MatchedTransaction['booking_lines'], ai: Partial<AiSuggestion> = {}) => ({
    transaction: tx, vendor: null, title: 'Musterwirt', status: 'needs_review', booking_lines,
    ai_suggested: { cost_account_id: 28215, purchasetax_account_id: 6589, bank_account_id: 3224, tax_percent: 10,
      deductibility_amount_percent: 50, vatin: '', country: '', category: 'Bewirtung', ...ai } as AiSuggestion,
  }) as MatchedTransaction
  // As the editor makes them: the first line the row's amount and rate, then lines with only a rate
  const RATES: BookingLine[] = [
    { label: 'Speisen', amount_gross: 55, vat_percent: 10 },
    { label: 'Getränke', amount_gross: 24, vat_percent: 20 },
    { label: 'Trinkgeld', amount_gross: 7.5, vat_percent: 0 },
  ]
  const ba = (p: BookingPayload) => p.amounts.map(a => [a.costaccount, a.tax_percent, a.deductibility_amount_percent, a.deductibility_tax_percent])

  test('a restaurant row at BA Betrag 50 split into 10 %, 20 % and 0 % books 50 / 100 on every line; the row’s field and the approval card show the 50 booked', () => {
    const m = restaurant(RATES)
    const p = buildExpenseBookingPayload(m, {}, ctx)
    assert.deepEqual(ba(p), [[28215, '10.00', '50.00', '100.00'], [28215, '20.00', '50.00', '100.00'], [28215, '0.00', '50.00', '100.00']])
    assert.deepEqual(validatePayload(p, 'expense', LISTS, { expectedTotal: tx.amount }), [])
    // The card's BA Betrag field (ExpenseLines: the row's) is what each line books
    const d = resolveExpenseDefaults(m, {}, ctx.costAccountName, 3224, ctx.costAccount)
    assert.equal(d.deductAmountPercent, 50)
    assert.deepEqual(RATES.map(l => lineDefaults(l, d, ctx.costAccountName, ctx.costAccount).deductAmountPercent), [50, 50, 50])
    // The approval card (lib/expenses/batch.ts previewOf) shows each line's BA from the payload
    assert.deepEqual(amountsOf(p, LISTS as BookamatAccounts).map(a => [a.baAmount, a.baTax]), [['50.00', '100.00'], ['50.00', '100.00'], ['50.00', '100.00']])
    // The owner’s BA Betrag on the row: every line follows it
    assert.deepEqual(ba(buildExpenseBookingPayload(m, { deductibility_amount_percent: '75' }, ctx)).map(a => a[2]), ['75.00', '75.00', '75.00'])
  })
  test('a line with its own BA Betrag keeps it; a Steuerkonto that locks BA wins over the row’s and the line’s', () => {
    const p = buildExpenseBookingPayload(restaurant([RATES[0], { ...RATES[1], deductibility_amount_percent: 100 }, RATES[2]]), {}, ctx)
    assert.deepEqual(ba(p).map(a => a[2]), ['50.00', '100.00', '50.00'])
    const locked = buildExpenseBookingPayload(restaurant([RATES[0], RATES[1], { ...RATES[2], cost_account_id: 28234 }]), {}, ctx)
    assert.deepEqual(ba(locked)[2], [28234, '0.00', '0.00', '0.00'])
    const lockedOwn = buildExpenseBookingPayload(restaurant([RATES[0], RATES[1], { ...RATES[2], cost_account_id: 28234, deductibility_amount_percent: 100, deductibility_tax_percent: 100 }]), {}, ctx)
    assert.deepEqual(ba(lockedOwn)[2], [28234, '0.00', '0.00', '0.00'])
    // The row on a Steuerkonto that locks BA Betrag (an Anlage written off, 0): its lines too
    const gwg = buildExpenseBookingPayload(restaurant(RATES.slice(0, 2), { cost_account_id: 28230, category: 'Hardware', deductibility_amount_percent: 100 }), {}, ctx)
    assert.deepEqual(ba(gwg).map(a => a[2]), ['0.00', '0.00'])
  })
  test('a split of a row that is no Bewirtung at 100 stays 100 / 100; a partly private row’s share goes to each line, BA USt with it', () => {
    const internet = (share: number) => restaurant([{ label: 'Tarif', amount_gross: 60, vat_percent: 20 }, { label: 'Gebühr', amount_gross: 26.5, vat_percent: 0 }],
      { cost_account_id: 28209, tax_percent: 20, category: 'Telekommunikation', deductibility_amount_percent: share })
    assert.deepEqual(ba(buildExpenseBookingPayload(internet(100), {}, ctx)), [[28209, '20.00', '100.00', '100.00'], [28209, '0.00', '100.00', '100.00']])
    assert.deepEqual(ba(buildExpenseBookingPayload(internet(60), {}, ctx)), [[28209, '20.00', '60.00', '60.00'], [28209, '0.00', '60.00', '60.00']])
  })
  test('goods and the bank’s fee: a fee line on its own Steuerkonto („Bankspesen“) books that account’s 100 / 100, never the meal’s 50; a fee line left on the row’s Steuerkonto is part of it', () => {
    const p = buildExpenseBookingPayload(restaurant([
      { label: 'Ware / Leistung', amount_gross: 85, vat_percent: 10 },
      { label: 'Bankspesen', amount_gross: 1.5, vat_percent: 0, cost_account_id: 28194, purchasetax_account_id: 6601 },
    ]), {}, ctx)
    assert.deepEqual(ba(p), [[28215, '10.00', '50.00', '100.00'], [28194, '0.00', '100.00', '100.00']])
    assert.deepEqual(validatePayload(p, 'expense', LISTS, { expectedTotal: tx.amount }), [])
    const same = buildExpenseBookingPayload(restaurant([{ label: 'Ware / Leistung', amount_gross: 85, vat_percent: 10 }, { label: 'Bankspesen', amount_gross: 1.5, vat_percent: 0 }]), {}, ctx)
    assert.deepEqual(ba(same)[1], [28215, '0.00', '50.00', '100.00'])
  })
})

// The same books with each tax account's rates, as bookamat 2026 lists them (`tax_values`,
// GET /preferences/purchasetaxaccounts/, read 12.11.2026): „Vorsteuer Inland“ and „IG
// Erwerb von Lieferungen“ 20, 10, 13, 4,9 — „IG/Drittland Erwerb von Leistungen“ 20, 10,
// 13 — „Keine Vorsteuer“ 0 — „Vorsteuer Rückforderung EU“ "" (any rate). „Umsatzsteuer
// Inland“ / „Keine Umsatzsteuer“ are modelled on their purchase-side twins. „Büromaterial“
// (made-up id) links the goods side.
const withRates = (a: BookamatAccount, ...tax_values: string[]): BookamatAccount => ({ ...a, tax_values })
const AT_2026 = ['20.00', '10.00', '13.00', '4.90']
const IG_ERWERB_LIEF = pt(6593, 'IG Erwerb von Lieferungen', '2')
const RUECK_EU = pt(6603, 'Vorsteuer Rückforderung EU', '2')
const TAX_RATES = {
  ...TAX,
  ustInland: withRates(TAX.ustInland, ...AT_2026),
  vstInland: withRates(TAX.vstInland, ...AT_2026),
  igErwerbLief: withRates(IG_ERWERB_LIEF, ...AT_2026),
  igErwerbLeist: withRates(TAX.igErwerbLeist, '20.00', '10.00', '13.00'),
  drittlandErwerb: withRates(TAX.drittlandErwerb, '20.00', '10.00', '13.00'),
  keineUst: withRates(TAX.keineUst, '0.00'),
  keineVst: withRates(TAX.keineVst, '0.00'),
  rueckEu: withRates(RUECK_EU, ''),
}
const BUERO = cost(28290, 'Büromaterial', null, null, [TAX.vstInland, IG_ERWERB_LIEF, TAX.keineVst, RUECK_EU])
const LISTS_RATES: ValidationLists = {
  ...LISTS,
  cost_accounts: [...Object.values(COST), BUERO],
  purchasetax_accounts: Object.values(TAX_RATES),
}
const withLists = (lists: ValidationLists) => (p: BookingPayload, kind: 'expense' | 'income' = 'expense') =>
  validatePayload(p, kind, lists).map(x => x.message)
const ratesMessages = withLists(LISTS_RATES)
// Both ways: bookamat's list, and a list read without it (today's rules)
const BOTH: [string, (p: BookingPayload, kind?: 'expense' | 'income') => string[]][] = [['tax_values', ratesMessages], ['no tax_values', messages]]

describe('the USt-Satz by the rates bookamat lists for each tax account (H1)', () => {
  test('4,9 % is Austrian (since 1.7.2026): accepted on „Vorsteuer Inland“, with bookamat’s list and without one', () => {
    for (const [how, check] of BOTH) {
      for (const r of ['20.00', '13.00', '10.00', '4.90', '4.9']) assert.deepEqual(check(payload({}, [line({ tax_percent: r })])), [], `${how} ${r}`)
      // A supermarket receipt: basic foods at 4,9 %, the rest at 20 %
      assert.deepEqual(check(payload({}, [line({ amount: '10.49', tax_percent: '4.90' }), line({ amount: '6.00', tax_percent: '20.00' })])), [], how)
    }
  })
  test('income: 4,9 % on „Umsatzsteuer Inland“ passes; a foreign rate names Austria’s four rates', () => {
    for (const [how, check] of BOTH) {
      const inc = (rate: string) => check(payload({}, [line({ costaccount: 28180, purchasetaxaccount: 6588, tax_percent: rate })]), 'income')
      assert.deepEqual(inc('4.90'), [], how)
      assert.deepEqual(inc('19.00'), ['19 % ist kein österreichischer Steuersatz (20, 13, 10 oder 4,9 %)'], how)
    }
  })
  test('a rate the account does not take is refused, saying the ones it takes: 4,9 % on „IG Erwerb von Leistungen“', () => {
    const p = payload({ country: 'IE', vatin: 'IE6388047V' }, [line({ purchasetaxaccount: 6594, tax_percent: '4.90' })])
    const out = validatePayload(p, 'expense', LISTS_RATES)
    assert.deepEqual(out, [{ line: undefined, blocking: true,
      message: '„IG Erwerb von Leistungen“ wird mit 20, 13 oder 10 % gebucht, nicht mit 4,9 % — USt-Satz ändern oder ein anderes Vorsteuerkonto wählen', code: 'rate' }])
    // Goods may be 4,9 %: bookamat takes it on „IG Erwerb von Lieferungen“
    assert.deepEqual(ratesMessages(payload({ country: 'DE', vatin: 'DE123456789' }, [line({ costaccount: 28290, purchasetaxaccount: 6593, tax_percent: '4.90' })])), [])
    // Without the list (an older cached one): today's rule, which knows Austria's rates only
    assert.deepEqual(messages(p), [])
  })
  test('where the reason is known, today’s text says it — with bookamat’s list as without', () => {
    const cases: [BookingPayload, RegExp][] = [
      // A Munich dinner: foreign VAT is no Vorsteuer
      [payload({ country: 'DE' }, [line({ costaccount: 28215, tax_percent: '19.00' })]), /^19 % ist kein österreichischer Steuersatz — ausländische USt ist hier nicht abziehbar: mit 0 % auf „Keine Vorsteuer“ buchen$/],
      [payload({}, [line({ tax_percent: '0.00' })]), /^„Vorsteuer Inland“ mit 0 % — bei 0 % USt „Keine Vorsteuer“ wählen$/],
      [payload({}, [line({ purchasetaxaccount: 6601, tax_percent: '20.00' })]), /^„Keine Vorsteuer“ wird mit 0 % gebucht — USt-Satz auf 0 % setzen oder ein Vorsteuerkonto wählen$/],
      [payload({ country: 'US' }, [line({ purchasetaxaccount: 6597, tax_percent: '0.00' })]), /^Reverse Charge wird mit dem österreichischen Satz gebucht \(meist 20 %\), nicht mit 0 %$/],
      [payload({ country: 'US' }, [line({ purchasetaxaccount: 6597, tax_percent: '19.00' })]), /^Reverse Charge wird mit dem österreichischen Satz gebucht \(meist 20 %\), nicht mit 19 %$/],
    ]
    for (const [p, text] of cases) {
      const withList = validatePayload(p, 'expense', LISTS_RATES)
      assert.equal(withList.length, 1, p.amounts[0].tax_percent)
      assert.equal(withList[0].blocking, true)
      assert.match(withList[0].message, text)
      assert.deepEqual(withList.map(x => x.message), messages(p))
    }
  })
  test('„Vorsteuer Rückforderung EU“ takes any rate ([""]): German 19 % reclaimed in Germany passes', () => {
    assert.deepEqual(ratesMessages(payload({ country: 'DE', vatin: 'DE123456789' }, [line({ costaccount: 28290, purchasetaxaccount: 6603, tax_percent: '19.00' })])), [])
  })
  test('a list that says nothing ([""] or none) falls back to today’s rules', () => {
    const blank = withLists({ ...LISTS, purchasetax_accounts: Object.values({ ...TAX, vstInland: withRates(TAX.vstInland, '') }) })
    assert.deepEqual(blank(payload({}, [line({ tax_percent: '4.90' })])), [])
    assert.match(blank(payload({ country: 'DE' }, [line({ tax_percent: '19.00' })]))[0], /^19 % ist kein österreichischer Steuersatz — ausländische USt/)
  })
  test('outside the list where no rule explains it: the account’s own rates', () => {
    // „Einfuhr-UST (Zollbehörde)“ with a made-up list (its real one was not read): no
    // rule of its own, so only bookamat's list can refuse a rate
    const eust = withLists({ ...LISTS, purchasetax_accounts: Object.values({ ...TAX, einfuhr: withRates(TAX.einfuhr, '20.00', '10.00', '13.00') }) })
    const p = (rate: string) => payload({ country: 'CN' }, [line({ costaccount: 28188, purchasetaxaccount: 6598, tax_percent: rate, deductibility_amount_percent: '0.00' })])
    assert.deepEqual(eust(p('19.00')), ['„Einfuhr-UST (Zollbehörde)“ wird mit 20, 13 oder 10 % gebucht, nicht mit 19 % — USt-Satz ändern oder ein anderes Vorsteuerkonto wählen'])
    assert.deepEqual(eust(p('20.00')), [])
    assert.deepEqual(messages(p('19.00')), [])
  })
})

describe('V1 — a foreign Herkunftsland on „Vorsteuer Inland“ (shown, not blocking)', () => {
  const V1 = (c: string) =>
    `Herkunftsland ${c} mit „Vorsteuer Inland“ — ausländische USt ist hier nicht abziehbar: „Keine Vorsteuer“ mit 0 % wählen. Verrechnet der Lieferant österreichische USt, seine UID (ATU…) eintragen.`
  test('DE + 20 % on „Vorsteuer Inland“, no UID: exactly one problem, not blocking', () => {
    assert.deepEqual(validatePayload(payload({ country: 'DE' }), 'expense', LISTS), [{ line: undefined, message: V1('DE'), blocking: false }])
  })
  test('with bookamat’s list the same, and 4,9 % is an Austrian rate under a foreign country', () => {
    for (const [how, check] of BOTH) {
      assert.deepEqual(check(payload({ country: 'DE' })), [V1('DE')], how)
      assert.deepEqual(check(payload({ country: 'DE' }, [line({ tax_percent: '4.90' })])), [V1('DE')], how)
    }
  })
  test('not with the supplier’s ATU number (Amazon EU S.à r.l., LU), not for „“ or AT', () => {
    for (const vatin of ['ATU73569248', 'atu 735 692 48']) assert.deepEqual(messages(payload({ country: 'LU', vatin })), [], vatin)
    for (const country of ['', 'AT', 'at', ' AT ']) assert.deepEqual(messages(payload({ country })), [], country)
  })
  test('not on „Keine Vorsteuer“ at 0 %, not for income', () => {
    assert.deepEqual(messages(payload({ country: 'DE' }, [line({ purchasetaxaccount: 6601, tax_percent: '0.00' })])), [])
    assert.deepEqual(messages(payload({ country: 'DE' }, [line({ costaccount: 28180, purchasetaxaccount: 6588 })]), 'income'), [])
  })
  test('not twice beside the 19 % block: the foreign rate is said once, and blocks', () => {
    const out = validatePayload(payload({ country: 'DE' }, [line({ costaccount: 28215, tax_percent: '19.00' })]), 'expense', LISTS)
    assert.equal(out.length, 1)
    assert.equal(out[0].blocking, true)
    assert.match(out[0].message, /^19 % ist kein österreichischer Steuersatz/)
  })
  test('a split: said once, without a line number; a line’s own problem keeps its number', () => {
    const lines = [line({ costaccount: 28215, amount: '22.00', tax_percent: '10.00' }), line({ costaccount: 28215, amount: '12.00', tax_percent: '20.00' })]
    assert.deepEqual(validatePayload(payload({ country: 'FR' }, lines), 'expense', LISTS), [{ line: undefined, message: V1('FR'), blocking: false }])
    const mixed = validatePayload(payload({ country: 'FR' }, [line({ costaccount: 28215, amount: '22.00', tax_percent: '5.50' }), lines[1]]), 'expense', LISTS)
    assert.deepEqual(mixed.map(x => [x.message, x.blocking]), [
      ['Zeile 1: 5,5 % ist kein österreichischer Steuersatz — ausländische USt ist hier nicht abziehbar: mit 0 % auf „Keine Vorsteuer“ buchen', true],
      [V1('FR'), false],
    ])
  })
  test('a half-typed ATU number, a foreign UID or the owner’s own UID is no Austrian supplier', () => {
    assert.deepEqual(messages(payload({ country: 'DE', vatin: 'ATU7' })), [V1('DE')])
    // A marketplace seller charging Austrian VAT under OSS (decisions M1)
    assert.deepEqual(messages(payload({ country: 'PL', vatin: 'PL1234567890' })), [V1('PL')])
    assert.deepEqual(messages(payload({ country: 'DE', vatin: OWN_VATIN })), [V1('DE')])
  })
  test('the country as bookamat books it: EL is Greece, UK is GB', () => {
    assert.deepEqual(messages(payload({ country: 'el' })), [V1('GR')])
    assert.deepEqual(messages(payload({ country: 'UK' })), [V1('GB')])
  })
  test('the receipt route’s shape: V1 is no blocking problem — the route books it', () => {
    // One Bewirtung line on the form's accounts, BA Betrag 50, the country sent, no Rechnungsdatum
    const p = payload({ country: 'DE', date_invoice: null }, [line({ costaccount: 28215, amount: '36.00', deductibility_amount_percent: '50.00' })])
    const out = validatePayload(p, 'expense', LISTS_RATES, { year: 2026 })
    assert.deepEqual(blockingProblems(out), [])
    assert.deepEqual(out.map(x => x.message), [V1('DE')])
  })
})

describe('V2 — reverse charge with an Austrian UID (blocking)', () => {
  const V2 = (account: string, uid: string) =>
    `„${account}“ mit der österreichischen UID ${uid} — ein österreichischer Lieferant ist kein Reverse Charge: weist der Beleg österreichische USt aus, „Vorsteuer Inland“ mit dem Satz vom Beleg wählen; sonst die ausländische UID des Lieferanten eintragen.`
  const OWN_TEXT = `${OWN_VATIN} ist deine eigene UID — die UID des Lieferanten (steht auf der Rechnung) eintragen.`
  test('an Amazon row from an old tab: IG Erwerb with the supplier’s ATU number is refused, once', () => {
    const p = payload({ country: 'LU', vatin: 'ATU73569248' }, [line({ costaccount: 28290, purchasetaxaccount: 6593, amount: '39.99' })])
    assert.deepEqual(validatePayload(p, 'expense', LISTS_RATES), [{ line: undefined, message: V2('IG Erwerb von Lieferungen', 'ATU73569248'), blocking: true }])
  })
  test('IG Erwerb von Leistungen and Drittland Erwerb alike; the UID is shown as booked, without spaces', () => {
    for (const [how, check] of BOTH) {
      assert.deepEqual(check(payload({ vatin: 'atu 735 692 48' }, [line({ purchasetaxaccount: 6594 })])), [V2('IG Erwerb von Leistungen', 'ATU73569248')], how)
      assert.deepEqual(check(payload({ country: 'US', vatin: 'ATU73569248' }, [line({ purchasetaxaccount: 6597 })])), [V2('Drittland Erwerb von Leistungen', 'ATU73569248')], how)
    }
  })
  test('the owner’s own UID, however written: its own text, blocking, instead of „braucht die UID“', () => {
    const spaced = `${OWN_VATIN.slice(0, 3)} ${OWN_VATIN.slice(3, 6)} ${OWN_VATIN.slice(6)}`
    for (const vatin of [OWN_VATIN, spaced]) {
      const out = validatePayload(payload({ country: 'IE', vatin }, [line({ purchasetaxaccount: 6594 })]), 'expense', LISTS)
      assert.deepEqual(out, [{ line: undefined, message: OWN_TEXT, blocking: true }], vatin)
    }
  })
  test('a split on reverse charge: said once', () => {
    const out = validatePayload(payload({ vatin: 'ATU73569248' }, [line({ purchasetaxaccount: 6594 }), line({ purchasetaxaccount: 6594, amount: '5.00' })]), 'expense', LISTS)
    assert.deepEqual(out, [{ line: undefined, message: V2('IG Erwerb von Leistungen', 'ATU73569248'), blocking: true }])
  })
  test('not with a foreign UID, not without reverse charge, not for income', () => {
    assert.deepEqual(messages(payload({ country: 'DE', vatin: 'DE123456789' }, [line({ purchasetaxaccount: 6594 })])), [])
    assert.deepEqual(messages(payload({ vatin: 'ATU73569248' })), [])                                                         // „Vorsteuer Inland“
    assert.deepEqual(messages(payload({ vatin: 'ATU73569248' }, [line({ purchasetaxaccount: 6601, tax_percent: '0.00' })])), []) // „Keine Vorsteuer“
    assert.deepEqual(messages(payload({ vatin: 'ATU73569248' }, [line({ costaccount: 28180, purchasetaxaccount: 6588 })]), 'income'), [])
  })
})

// lane D note 5: a value in the UID field that is no whole UID passed the missing-UID check
// (the field is not empty) and V2 (no Austrian UID can be read from it)
describe('a UID without its whole number counts as none on IG Erwerb (blocking)', () => {
  const NEEDS = (account: string) =>
    `„${account}“ braucht die UID des Lieferanten (steht auf der Rechnung) — UID eintragen oder ein anderes Vorsteuerkonto wählen`
  const PARTIAL = ['ATU', 'ATU7', 'DE', 'atu 735 692 4', 'de 1234', 'IE123', 'RO1', 'N/A']
  test('a bare prefix or a half-typed number: „braucht die UID des Lieferanten“, once — with bookamat’s lists and without', () => {
    for (const vatin of PARTIAL) {
      for (const [how, check] of BOTH) {
        assert.deepEqual(check(payload({ country: 'IE', vatin }, [line({ purchasetaxaccount: 6594 })])), [NEEDS('IG Erwerb von Leistungen')], `${how}: ${vatin}`)
      }
      const goods = validatePayload(payload({ country: 'DE', vatin }, [line({ costaccount: 28290, purchasetaxaccount: 6593 })]), 'expense', LISTS_RATES)
      assert.deepEqual(goods, [{ line: undefined, message: NEEDS('IG Erwerb von Lieferungen'), blocking: true, code: 'vatin_missing' }], vatin)
    }
  })
  test('an Austrian UID is ATU and exactly 8 digits: without the U or with a ninth digit it is none either', () => {
    for (const vatin of ['AT73569248', 'ATU735692481']) {
      assert.deepEqual(messages(payload({ vatin }, [line({ purchasetaxaccount: 6594 })])), [NEEDS('IG Erwerb von Leistungen')], vatin)
    }
  })
  test('the same text as an empty UID field, so the row says one thing', () => {
    const empty = messages(payload({ country: 'IE', vatin: '' }, [line({ purchasetaxaccount: 6594 })]))
    assert.deepEqual(messages(payload({ country: 'IE', vatin: 'ATU7' }, [line({ purchasetaxaccount: 6594 })])), empty)
  })
  test('a whole number passes as before: the EU states’ shapes, Northern Ireland (XI), Romania’s short numbers', () => {
    for (const vatin of ['IE6388047V', 'IE1234567T', 'DE123456789', 'de 123 456 789', 'DE-123.456.789', 'PL1234567890', 'IT12345678901',
      'FR12345678901', 'NL123456789B01', 'EL123456789', 'XI123456789', 'RO1234567', 'RO12']) {
      assert.deepEqual(ratesMessages(payload({ country: 'DE', vatin }, [line({ costaccount: 28290, purchasetaxaccount: 6593 })])), [], vatin)
    }
  })
  test('an Austrian or the owner’s own whole UID still gets V2’s text, never „braucht die UID“', () => {
    assert.match(messages(payload({ vatin: 'atu 735 692 48' }, [line({ purchasetaxaccount: 6594 })]))[0], /mit der österreichischen UID ATU73569248 — /)
    assert.match(messages(payload({ vatin: OWN_VATIN }, [line({ purchasetaxaccount: 6594 })]))[0], /ist deine eigene UID/)
  })
  test('only where a UID is needed: Drittland Erwerb and „Vorsteuer Inland“ say nothing about it', () => {
    for (const vatin of ['ATU7', 'DE']) {
      assert.deepEqual(messages(payload({ country: 'US', vatin }, [line({ purchasetaxaccount: 6597 })])), [], vatin)
      assert.deepEqual(messages(payload({ vatin })), [], vatin)
    }
  })
})

// Follow-up of PR „Vorsteuer“: on income only an empty UID was refused, so „DE“, the AI's
// „DE1234“, the owner's own UID, an Austrian one or a customer's outside the EU was booked
// as an IG Leistung — which goes to the ZM under the customer's UID.
describe('income on „IG Leistungen/Lieferungen“ needs the customer’s whole UID of another EU state', () => {
  const NEEDS = '„IG Leistungen“ braucht die UID des Kunden — UID eintragen oder ein anderes Umsatzsteuerkonto wählen'
  const OWN_TEXT = `${OWN_VATIN} ist deine eigene UID — die UID des Kunden eintragen.`
  const AUSTRIAN = (account: string, uid: string, what: string) =>
    `„${account}“ mit der österreichischen UID ${uid} — ein Kunde in Österreich ist keine ${what}: „Umsatzsteuer Inland“ mit dem österreichischen Satz wählen.`
  const NO_CODE = (uid: string) =>
    `„IG Leistungen“: die UID ${uid} hat keinen Ländercode — die UID des Kunden mit Ländercode eintragen (z. B. DE123456789).`
  const NOT_EU = (account: string, uid: string, drittland: string) =>
    `„${account}“ mit der UID ${uid} — der Kunde sitzt nicht in einem anderen EU-Staat: „${drittland}“ wählen.`
  const LAND = (land: string, uid: string, state: string) =>
    `Kundenland ${land}, die UID ${uid} ist aus ${state} — Kundenland auf ${state} setzen.`
  const blocks = (message: string) => [{ line: undefined, message, blocking: true }]

  // A client's credit on „Einnahmen“ with „IG Leistungen“ at 0 %
  const ig = (vatin: string, country = 'DE') =>
    payload({ vatin, country }, [line({ costaccount: 28180, purchasetaxaccount: 6592, tax_percent: '0.00' })])
  const igCheck = (vatin: string, country = 'DE') => validatePayload(ig(vatin, country), 'income', LISTS)
  // The goods side: „IG Lieferungen“, linked by a made-up Ertragskonto (as „Büromaterial“ above)
  const IG_LIEF = pt(6591, 'IG Lieferungen', '1')
  const WAREN = cost(28291, 'Warenerlöse', '100.00', '100.00', [TAX.ustInland, IG_LIEF, TAX.keineUst])
  const LISTS_GOODS: ValidationLists = { ...LISTS, revenue_accounts: [...Object.values(REV), WAREN], purchasetax_accounts: [...Object.values(TAX), IG_LIEF] }
  const goods = (vatin: string, country = 'DE') =>
    validatePayload(payload({ vatin, country }, [line({ costaccount: 28291, purchasetaxaccount: 6591, tax_percent: '0.00' })]), 'income', LISTS_GOODS)

  test('a bare prefix or a half-typed number: exactly the text of an empty field, blocking — with bookamat’s lists and without', () => {
    assert.deepEqual(igCheck(''), blocks(NEEDS))
    for (const vatin of ['ATU', 'ATU7', 'DE', 'de 1234', 'IE123', 'RO1', 'N/A', 'AT12345678', 'ATU123456789']) {
      assert.deepEqual(igCheck(vatin), blocks(NEEDS), vatin)
      for (const [how, check] of BOTH) assert.deepEqual(check(ig(vatin), 'income'), [NEEDS], `${how}: ${vatin}`)
    }
    assert.deepEqual(goods('DE1234'), blocks('„IG Lieferungen“ braucht die UID des Kunden — UID eintragen oder ein anderes Umsatzsteuerkonto wählen'))
  })
  test('a whole UID of another EU state: nothing when the Kundenland is its state; else one hint, not blocking', () => {
    const whole: [string, string][] = [
      ['DE123456789', 'DE'], ['de 123 456 789', 'de'], ['DE-123.456.789', ' DE '], ['FR12345678901', 'FR'], ['IE1234567T', 'IE'],
      ['NL123456789B01', 'NL'], ['PL1234567890', 'PL'], ['EL123456789', 'GR'], ['EL123456789', 'EL'], ['RO1234567', 'RO'], ['RO12', 'RO'],
    ]
    for (const [vatin, country] of whole) {
      for (const [how, check] of BOTH) assert.deepEqual(check(ig(vatin, country), 'income'), [], `${how}: ${vatin} ${country}`)
    }
    for (const [country, land] of [['DE', 'DE'], ['', 'leer (Österreich)'], ['AT', 'AT']]) {
      assert.deepEqual(igCheck('FR12345678901', country), [{ line: undefined, message: LAND(land, 'FR12345678901', 'FR'), blocking: false }], country)
    }
    // The UID as booked, without spaces; Greece's EL is the Kundenland GR
    assert.deepEqual(igCheck('el 123.456.789', 'DE').map(x => x.message), [LAND('DE', 'EL123456789', 'GR')])
  })
  test('the owner’s own UID, however written: its own text, blocking', () => {
    const spaced = `${OWN_VATIN.slice(0, 3)} ${OWN_VATIN.slice(3, 6)} ${OWN_VATIN.slice(6)}`
    for (const vatin of [OWN_VATIN, spaced, OWN_VATIN.toLowerCase()]) {
      for (const country of ['DE', '', 'AT']) assert.deepEqual(igCheck(vatin, country), blocks(OWN_TEXT), `${vatin} ${country}`)
    }
  })
  test('an Austrian UID: a customer in Austria is no IG Leistung or Lieferung — blocking', () => {
    for (const country of ['AT', 'DE']) {
      assert.deepEqual(igCheck('atu 123 456 78', country), blocks(AUSTRIAN('IG Leistungen', 'ATU12345678', 'IG Leistung')), country)
    }
    assert.deepEqual(goods('ATU12345678'), blocks(AUSTRIAN('IG Lieferungen', 'ATU12345678', 'IG Lieferung')))
  })
  test('a number without a country code: blocking', () => {
    for (const [vatin, uid] of [['123 456 789', '123456789'], ['D-123456789', 'D123456789']]) {
      assert.deepEqual(igCheck(vatin), blocks(NO_CODE(uid)), vatin)
    }
  })
  test('a customer outside the EU: GB, CHE, NO, US and Northern Ireland are Drittland on „IG Leistungen“; for goods XI counts as EU', () => {
    const outside: [string, string, string][] = [
      ['GB123456789', 'GB', 'GB123456789'], ['CHE-123.456.789 MWST', 'CH', 'CHE123456789MWST'], ['NO 123 456 789 MVA', 'NO', 'NO123456789MVA'],
      ['XI123456789', 'GB', 'XI123456789'], ['US123456789', 'US', 'US123456789'],
    ]
    for (const [vatin, country, uid] of outside) {
      assert.deepEqual(igCheck(vatin, country), blocks(NOT_EU('IG Leistungen', uid, 'Drittland Leistungen')), vatin)
    }
    assert.deepEqual(goods('GB123456789', 'GB'), blocks(NOT_EU('IG Lieferungen', 'GB123456789', 'Drittland Lieferungen')))
    // Northern Ireland: no Kundenland is asked of it
    for (const country of ['GB', '', 'DE']) assert.deepEqual(goods('XI123456789', country), [], country)
    // A whole EU UID on the goods side as on services
    assert.deepEqual(goods('DE123456789', 'DE'), [])
    assert.deepEqual(goods('DE123456789', 'FR').map(x => [x.message, x.blocking]), [[LAND('FR', 'DE123456789', 'DE'), false]])
  })
  test('only „IG Leistungen/Lieferungen“ are judged: on „Umsatzsteuer Inland“ and „Drittland Leistungen“ the same UIDs say nothing', () => {
    for (const vatin of ['DE', 'ATU7', '123456789', OWN_VATIN, 'ATU12345678', 'GB123456789', 'FR12345678901']) {
      assert.notDeepEqual(igCheck(vatin, 'DE'), [], `IG Leistungen: ${vatin}`)
      for (const [how, check] of BOTH) {
        assert.deepEqual(check(payload({ vatin, country: 'DE' }, [line({ costaccount: 28180, purchasetaxaccount: 6588 })]), 'income'), [], `${how}: Umsatzsteuer Inland ${vatin}`)
        assert.deepEqual(check(payload({ vatin, country: 'GB' }, [line({ costaccount: 28180, purchasetaxaccount: 6596, tax_percent: '0.00' })]), 'income'), [], `${how}: Drittland Leistungen ${vatin}`)
      }
    }
  })
  test('through the payload the page and the route book: a half-typed UID, typed on the row or proposed by the AI, is refused', () => {
    const credit = (ai: Partial<AiIncomeSuggestion> = {}) => ({
      transaction: { date: '2026-07-02', counterparty: 'MUSTER GMBH', amount: 1200, type: 'income', currency: 'EUR', reference: 'RN 202501901', raw: {} },
      title: 'RN_202501901 - Muster GmbH',
      ai_suggested: { revenue_account_id: 28180, vat_account_id: 6592, bank_account_id: 3224, vat_percent: 0, vatin: 'DE123456789', country: 'DE', ...ai },
    }) as unknown as MatchedIncomeTransaction
    const check = (m: MatchedIncomeTransaction, ov: Record<string, string> = {}) =>
      validatePayload(buildIncomeBookingPayload(m, ov, ctx), 'income', LISTS, { year: 2026 })
    assert.deepEqual(check(credit()), [])
    // The owner's fields as the row sends them — a tab from before the update too
    const inland = credit({ vat_account_id: 6588, vat_percent: 20, vatin: '', country: '' })
    assert.deepEqual(check(inland, { vatin: 'DE', vat_account_id: '6592', vat_percent: '0', country: 'DE' }), blocks(NEEDS))
    assert.deepEqual(check(credit(), { vatin: OWN_VATIN }), blocks(OWN_TEXT))
    // The AI's „DE1234“ survives counterpartyVatin (it has a digit); its own UID does not
    assert.deepEqual(check(credit({ vatin: 'DE1234' })), blocks(NEEDS))
    assert.deepEqual(check(credit({ vatin: OWN_VATIN })), blocks(NEEDS))
  })
})

describe('the 2026 bookings that are right stay without a problem (V1, V2, rates)', () => {
  test('IE on IG Erwerb, US on Drittland Erwerb, GB and DE on „Keine Vorsteuer“, AT and Amazon EU on „Vorsteuer Inland“', () => {
    const right: BookingPayload[] = [
      payload({ country: 'IE', vatin: 'IE6388047V' }, [line({ purchasetaxaccount: 6594 })]),
      payload({ country: 'US' }, [line({ purchasetaxaccount: 6597 })]),
      payload({ country: 'GB' }, [line({ purchasetaxaccount: 6601, tax_percent: '0.00' })]),
      payload({ country: 'DE', vatin: 'DE123456789' }, [line({ purchasetaxaccount: 6601, tax_percent: '0.00' })]),
      payload({ country: 'AT', vatin: 'ATU73569248' }),
      payload({ country: '', vatin: 'ATU73569248' }),
    ]
    for (const [how, check] of BOTH) for (const p of right) assert.deepEqual(check(p), [], `${how}: ${p.country} ${p.vatin}`)
  })
})

describe('amounts in the texts as the app writes them (lib/money.ts)', () => {
  test('a split that does not add up: thousands with „.“', () => {
    const p = payload({}, [line({ amount: '1000.00' }), line({ amount: '250.00' })])
    assert.deepEqual(messages(p, 'expense', { expectedTotal: 1346.8 }), ['Die Zeilen ergeben 1.250,00 €, abgebucht wurden 1.346,80 € — Aufteilung anpassen'])
  })
})

describe('client-safe (the import page and the Belege form run it in the browser)', () => {
  test('lib/booking-validation.ts imports only pure modules at run time', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'booking-validation.ts'), 'utf8')
    const runtime = Array.from(src.matchAll(/^import\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm)).map(m => m[1]).sort()
    assert.deepEqual(runtime, ['./account-locks', './money', './tax-accounts', './vat-origin', './vatin'])
  })
})

// Redesign („Kontoauszug“ → Ausgaben): the page says a problem short by its code
// (lib/expenses/line-place.ts); the server ignores it. Made-up bookings only.
describe('redesign: problem codes', () => {
  const mp = (patch: Partial<BookingPayload> = {}, amounts = [line()]) =>
    payload({ title: 'Cloudspeicher Muster 12/2026', date: '2026-12-08', date_invoice: '2026-12-07', ...patch }, amounts)
  const Y = { year: 2026 }
  const cardOf = (stampUnreadable: boolean, payDate: string | null = null): PayDay =>
    ({ bankDate: '2027-01-04', payDate, source: payDate ? 'card' : null, card: true, stampUnreadable })
  const income = (patch: Partial<BookingPayload['amounts'][number]>, p: Partial<BookingPayload> = {}) =>
    validatePayload(mp(p, [line({ costaccount: 28180, purchasetaxaccount: 6588, ...patch })]), 'income', LISTS, Y)
  const expense = (patch: Partial<BookingPayload['amounts'][number]>, p: Partial<BookingPayload> = {}, opts: Parameters<typeof validatePayload>[3] = Y) =>
    validatePayload(mp(p, [line(patch)]), 'expense', LISTS, opts)

  // Every call site of validatePayload: [name, the problems, the code of each]
  const CASES: [string, () => ReturnType<typeof validatePayload>, (ProblemCode | undefined)[]][] = [
    // uncoded
    ['title', () => expense({}, { title: ' ' }), [undefined]],
    ['date', () => expense({}, { date: '08.12.2026' }), [undefined]],
    ['card date unreadable', () => expense({}, {}, { year: 2026, pay: cardOf(true) }), [undefined]],
    ['no amounts', () => validatePayload(mp({}, []), 'expense', LISTS, Y), [undefined]],
    ['more than 10 lines', () => validatePayload(mp({}, Array.from({ length: 11 }, () => line({ amount: '1.00' }))), 'expense', LISTS, Y), [undefined]],
    ['bank account missing', () => expense({ bankaccount: 0 }), [undefined]],
    ['revenue account on an expense', () => expense({ costaccount: 28180 }), [undefined]],
    ['cost account on a credit', () => income({ costaccount: 28213 }), [undefined]],
    ['sales side: Drittland Leistungen on an expense', () => expense({ purchasetaxaccount: 6596 }, { country: 'US' }), [undefined]],
    ['sales side: Umsatzsteuer Inland on an expense', () => expense({ purchasetaxaccount: 6588 }), [undefined]],
    ['purchase side on a credit', () => income({ purchasetaxaccount: 6589 }), [undefined]],
    ['tax account not allowed with the cost account', () => expense({ costaccount: 28209, purchasetaxaccount: 6594 }, { vatin: 'DE123456789', country: 'DE' }), [undefined]],
    ['amount missing', () => expense({ amount: '0' }), [undefined]],
    ['IG sale: the own UID', () => income({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { vatin: 'ATU12345675', country: 'DE' }), [undefined]],
    ['IG sale: an Austrian UID', () => income({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { vatin: 'ATU99999990', country: 'DE' }), [undefined]],
    ['IG sale: no country code', () => income({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { vatin: '123456789', country: 'DE' }), [undefined]],
    ['IG sale: outside the EU', () => income({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { vatin: 'CHE123456789', country: 'CH' }), [undefined]],
    ['IG sale: another Kundenland', () => income({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { vatin: 'DE123456789', country: 'FR' }), [undefined]],
    ['V2: the own UID on reverse charge', () => expense({ purchasetaxaccount: 6594 }, { vatin: 'ATU12345675', country: 'IE' }), [undefined]],
    ['V2: an Austrian UID on reverse charge', () => expense({ purchasetaxaccount: 6594 }, { vatin: 'ATU99999990', country: 'IE' }), [undefined]],
    ['V1: a foreign country on Vorsteuer Inland', () => expense({}, { country: 'DE' }), [undefined]],
    ['credit: UID missing on IG Leistungen', () => income({ purchasetaxaccount: 6592, tax_percent: '0.00' }, { country: 'DE' }), [undefined]],
    // coded
    ['year', () => expense({}, { date: '2027-01-04', date_invoice: '2027-01-02' }), ['year']],
    ['year by the card payment', () => expense({}, { date: '2027-01-04', date_invoice: '2026-12-29' }, { year: 2026, pay: cardOf(false, '2026-12-30') }), ['year']],
    ['bank account of another year', () => expense({ bankaccount: 9999 }), ['account_gone']],
    ['cost account missing', () => expense({ costaccount: 0 }), ['cost_account_missing']],
    ['credit: revenue account missing', () => income({ costaccount: 0 }), ['cost_account_missing']],
    ['cost account of another year', () => expense({ costaccount: 99999 }), ['account_gone']],
    ['credit: tax account missing', () => income({ purchasetaxaccount: undefined }), ['tax_account_missing']],
    ['credit: tax account missing, 0 % abroad', () => income({ purchasetaxaccount: undefined, tax_percent: '0.00' }, { country: 'DE' }), ['tax_account_missing']],
    ['credit: tax account missing, 0 % at home', () => income({ purchasetaxaccount: undefined, tax_percent: '0.00' }), ['tax_account_missing']],
    ['tax account missing, 0 % abroad', () => expense({ purchasetaxaccount: undefined, tax_percent: '0.00' }, { country: 'DE' }), ['tax_account_missing']],
    ['tax account missing, 0 % at home', () => expense({ purchasetaxaccount: undefined, tax_percent: '0.00' }), ['tax_account_missing']],
    ['tax account missing', () => expense({ purchasetaxaccount: undefined }), ['tax_account_missing']],
    ['tax account of another year', () => expense({ purchasetaxaccount: 9999 }), ['account_gone']],
    ['rate the account does not take', () => expense({ tax_percent: '19.00' }), ['rate']],
    ['rate invalid', () => expense({ tax_percent: 'x' }), ['rate']],
    ['BA Betrag invalid', () => expense({ deductibility_amount_percent: '150' }), ['ba']],
    ['BA USt invalid', () => expense({ deductibility_tax_percent: '150' }), ['ba_tax']],
    ['BA Betrag other than the lock', () => expense({ costaccount: 28188, purchasetaxaccount: 6598 }), ['ba']],
    ['BA USt other than the lock', () => expense({ costaccount: 28184, purchasetaxaccount: 6601, tax_percent: '0.00' }), ['ba_tax']],
    ['UID missing on IG Erwerb', () => expense({ purchasetaxaccount: 6594 }, { country: 'IE' }), ['vatin_missing']],
    ['Rechnungsdatum missing on IG Erwerb', () => expense({ purchasetaxaccount: 6594 }, { vatin: 'DE123456789', country: 'DE', date_invoice: '' }), ['invoice_date_missing']],
    ['Rechnungsdatum a year ahead', () => expense({}, { date_invoice: '2027-12-07' }), ['invoice_year']],
    ['Rechnungsdatum a year back', () => expense({}, { date_invoice: '2025-12-07' }), ['invoice_year']],
    ['credit: Rechnungsdatum a year ahead', () => income({}, { date_invoice: '2027-12-07' }), ['invoice_year']],
    ['split does not add up', () => validatePayload(mp({}, [line({ amount: '10.00' }), line({ amount: '5.00' })]), 'expense', LISTS, { ...Y, expectedTotal: 20 }), ['split_sum']],
    ['split: the same problem on every line', () => validatePayload(mp({}, [line({ purchasetaxaccount: undefined }), line({ purchasetaxaccount: undefined, amount: '5.00' })]), 'expense', LISTS, Y), ['tax_account_missing']],
    ['split: one line’s problem', () => validatePayload(mp({}, [line(), line({ tax_percent: '19.00', amount: '5.00' })]), 'expense', LISTS, Y), ['rate']],
  ]

  // Recorded from validatePayload before the codes (keys but `code`, line, message, blocking)
  const MESSAGES: Record<string, [string, number | null, string, boolean][]> = {
    'title': [["blocking,line,message",null,"Buchungstitel fehlt",true]],
    'date': [["blocking,line,message",null,"Buchungsdatum fehlt oder ist ungültig",true]],
    'card date unreadable': [["blocking,line,message",null,"Kartenzahlung ohne lesbares Kartendatum — Buchungsdatum prüfen: bezahlt ist am Tag der Kartenzahlung, nicht am Bankdatum",false]],
    'no amounts': [["blocking,line,message",null,"Keine Buchungszeile",true]],
    'more than 10 lines': [["blocking,line,message",null,"Bookamat nimmt höchstens 10 Zeilen je Buchung — die Aufteilung auf 10 Zeilen kürzen",true]],
    'bank account missing': [["blocking,line,message",null,"Zahlungsmittelkonto fehlt",true]],
    'revenue account on an expense': [["blocking,line,message",null,"„Einnahmen“ ist ein Ertragskonto — für eine Ausgabe ein Steuerkonto wählen",true]],
    'cost account on a credit': [["blocking,line,message",null,"„Lizenzgebühren“ ist ein Aufwandskonto — für eine Einnahme ein Ertragskonto wählen",true]],
    'sales side: Drittland Leistungen on an expense': [["blocking,line,message",null,"„Drittland Leistungen“ ist ein Konto für eigene Verkäufe, nicht für eine Ausgabe — „Drittland Erwerb von Leistungen“ wählen (Reverse Charge, Rechnung ohne USt) oder „Keine Vorsteuer“ mit 0 % (ausländische USt verrechnet, Leistung im Ausland verbraucht)",true]],
    'sales side: Umsatzsteuer Inland on an expense': [["blocking,line,message",null,"„Umsatzsteuer Inland“ ist ein Konto für eigene Verkäufe, nicht für eine Ausgabe — „Vorsteuer Inland“ wählen",true]],
    'purchase side on a credit': [["blocking,line,message",null,"„Vorsteuer Inland“ ist ein Vorsteuerkonto, nicht für eine Einnahme — „Umsatzsteuer Inland“ wählen",true]],
    'tax account not allowed with the cost account': [["blocking,line,message",null,"„IG Erwerb von Leistungen“ ist mit dem Steuerkonto „Internet“ nicht erlaubt — erlaubt: Vorsteuer Inland, Keine Vorsteuer",true]],
    'amount missing': [["blocking,line,message",null,"Betrag fehlt",true]],
    'IG sale: the own UID': [["blocking,line,message",null,"ATU12345675 ist deine eigene UID — die UID des Kunden eintragen.",true]],
    'IG sale: an Austrian UID': [["blocking,line,message",null,"„IG Leistungen“ mit der österreichischen UID ATU99999990 — ein Kunde in Österreich ist keine IG Leistung: „Umsatzsteuer Inland“ mit dem österreichischen Satz wählen.",true]],
    'IG sale: no country code': [["blocking,line,message",null,"„IG Leistungen“: die UID 123456789 hat keinen Ländercode — die UID des Kunden mit Ländercode eintragen (z. B. DE123456789).",true]],
    'IG sale: outside the EU': [["blocking,line,message",null,"„IG Leistungen“ mit der UID CHE123456789 — der Kunde sitzt nicht in einem anderen EU-Staat: „Drittland Leistungen“ wählen.",true]],
    'IG sale: another Kundenland': [["blocking,line,message",null,"Kundenland FR, die UID DE123456789 ist aus DE — Kundenland auf DE setzen.",false]],
    'V2: the own UID on reverse charge': [["blocking,line,message",null,"ATU12345675 ist deine eigene UID — die UID des Lieferanten (steht auf der Rechnung) eintragen.",true]],
    'V2: an Austrian UID on reverse charge': [["blocking,line,message",null,"„IG Erwerb von Leistungen“ mit der österreichischen UID ATU99999990 — ein österreichischer Lieferant ist kein Reverse Charge: weist der Beleg österreichische USt aus, „Vorsteuer Inland“ mit dem Satz vom Beleg wählen; sonst die ausländische UID des Lieferanten eintragen.",true]],
    'V1: a foreign country on Vorsteuer Inland': [["blocking,line,message",null,"Herkunftsland DE mit „Vorsteuer Inland“ — ausländische USt ist hier nicht abziehbar: „Keine Vorsteuer“ mit 0 % wählen. Verrechnet der Lieferant österreichische USt, seine UID (ATU…) eintragen.",false]],
    'credit: UID missing on IG Leistungen': [["blocking,line,message",null,"„IG Leistungen“ braucht die UID des Kunden — UID eintragen oder ein anderes Umsatzsteuerkonto wählen",true]],
    'year': [["blocking,line,message",null,"Buchungsdatum 04.01.2027 liegt nicht im Buchungsjahr 2026 — erst nach der Umstellung auf 2027 hier buchen (Einstellungen → Buchungsjahr)",true]],
    'year by the card payment': [["blocking,line,message",null,"Kartenzahlung vom 30.12.2026 gehört ins Jahr 2026 — Buchungsdatum 04.01.2027 liegt in 2027: Buchungsdatum auf 30.12.2026 setzen",true]],
    'bank account of another year': [["blocking,line,message",null,"Zahlungsmittelkonto #9999 gibt es in 2026 nicht — neu wählen",true]],
    'cost account missing': [["blocking,line,message",null,"Steuerkonto fehlt",true]],
    'credit: revenue account missing': [["blocking,line,message",null,"Ertragskonto fehlt",true]],
    'cost account of another year': [["blocking,line,message",null,"Steuerkonto #99999 gibt es in 2026 nicht — neu wählen",true]],
    'credit: tax account missing': [["blocking,line,message",null,"Umsatzsteuerkonto fehlt",true]],
    'credit: tax account missing, 0 % abroad': [["blocking,line,message",null,"Umsatzsteuerkonto fehlt — Kunde in der EU mit UID: „IG Leistungen“ (UID eintragen); außerhalb der EU: „Drittland Leistungen“",true]],
    'credit: tax account missing, 0 % at home': [["blocking,line,message",null,"Umsatzsteuerkonto fehlt — bei 0 % USt „Keine Umsatzsteuer“",true]],
    'tax account missing, 0 % abroad': [["blocking,line,message",null,"Vorsteuerkonto fehlt — Reverse Charge (Rechnung ohne USt)? Dann „IG Erwerb …“ bzw. „Drittland Erwerb von Leistungen“ mit 20 %; ausländische USt verrechnet? Dann „Keine Vorsteuer“ mit 0 %",true]],
    'tax account missing, 0 % at home': [["blocking,line,message",null,"Vorsteuerkonto fehlt — bei 0 % USt „Keine Vorsteuer“",true]],
    'tax account missing': [["blocking,line,message",null,"Vorsteuerkonto fehlt",true]],
    'tax account of another year': [["blocking,line,message",null,"Vorsteuerkonto #9999 gibt es in 2026 nicht — neu wählen",true]],
    'rate the account does not take': [["blocking,line,message",null,"19 % ist kein österreichischer Steuersatz — ausländische USt ist hier nicht abziehbar: mit 0 % auf „Keine Vorsteuer“ buchen",true]],
    'rate invalid': [["blocking,line,message",null,"USt-Satz ungültig",true]],
    'BA Betrag invalid': [["blocking,line,message",null,"BA Betrag ungültig",true]],
    'BA USt invalid': [["blocking,line,message",null,"BA USt ungültig",true]],
    'BA Betrag other than the lock': [["blocking,line,message",null,"BA Betrag: „Einfuhrumsatzsteuer“ gibt 0 % vor (gesendet 100 %)",true]],
    'BA USt other than the lock': [["blocking,line,message",null,"BA USt: „Sozialversicherung“ gibt 0 % vor (gesendet 100 %)",true]],
    'UID missing on IG Erwerb': [["blocking,line,message",null,"„IG Erwerb von Leistungen“ braucht die UID des Lieferanten (steht auf der Rechnung) — UID eintragen oder ein anderes Vorsteuerkonto wählen",true]],
    'Rechnungsdatum missing on IG Erwerb': [["blocking,line,message",null,"Rechnungsdatum fehlt — bookamat verlangt es für „IG Erwerb von Leistungen“; sonst wird das Buchungsdatum eingesetzt",false]],
    'Rechnungsdatum a year ahead': [["blocking,line,message",null,"Rechnungsdatum 07.12.2027 liegt weit weg von der Zahlung am 08.12.2026 — Jahr prüfen",true]],
    'Rechnungsdatum a year back': [["blocking,line,message",null,"Rechnungsdatum 07.12.2025 liegt weit weg von der Zahlung am 08.12.2026 — Jahr prüfen",false]],
    'credit: Rechnungsdatum a year ahead': [["blocking,line,message",null,"Rechnungsdatum 07.12.2027 liegt weit weg von der Zahlung am 08.12.2026 — Jahr prüfen",true]],
    'split does not add up': [["blocking,line,message",null,"Die Zeilen ergeben 15,00 €, abgebucht wurden 20,00 € — Aufteilung anpassen",true]],
    'split: the same problem on every line': [["blocking,message",null,"Vorsteuerkonto fehlt",true]],
    'split: one line’s problem': [["blocking,line,message",1,"Zeile 2: 19 % ist kein österreichischer Steuersatz — ausländische USt ist hier nicht abziehbar: mit 0 % auf „Keine Vorsteuer“ buchen",true]],
  }
  const run = (name: string) => CASES.find(c => c[0] === name)![1]()

  test('snapshot: every message and blocking as before the codes', () => {
    assert.deepEqual(Object.keys(MESSAGES), CASES.map(c => c[0]))
    for (const [name, problems] of CASES) {
      assert.deepEqual(problems().map(pr => [Object.keys(pr).filter(k => k !== 'code').sort().join(','), pr.line ?? null, pr.message, pr.blocking]), MESSAGES[name], name)
    }
  })
  test('every coded call site carries its code, message and blocking unchanged', () => {
    const sites = new Set<ProblemCode>()
    for (const [name, problems, codes] of CASES) {
      const out = problems()
      assert.deepEqual(out.map(pr => ({ message: pr.message, blocking: pr.blocking, code: pr.code })),
        MESSAGES[name].map(([, , message, blocking], i) => ({ message, blocking, code: codes[i] })), name)
      // a problem without a code has no `code` key: its object is as before
      assert.deepEqual(out.map(pr => 'code' in pr), codes.map(c => c !== undefined), name)
      for (const c of codes) if (c) sites.add(c)
    }
    assert.deepEqual([...sites].sort(), ['account_gone', 'ba', 'ba_tax', 'cost_account_missing', 'invoice_date_missing', 'invoice_year', 'rate', 'split_sum', 'tax_account_missing', 'vatin_missing', 'year'])
  })
  test('the credit’s missing UID has no code key at all', () => {
    const [pr] = run('credit: UID missing on IG Leistungen')
    assert.equal('code' in pr, false)
    assert.deepEqual(pr, { line: undefined, message: '„IG Leistungen“ braucht die UID des Kunden — UID eintragen oder ein anderes Umsatzsteuerkonto wählen', blocking: true })
    // the debit's has one
    assert.equal(run('UID missing on IG Erwerb')[0].code, 'vatin_missing')
  })
  test('a problem on every split line is said once and keeps its code', () => {
    assert.deepEqual(run('split: the same problem on every line'), [{ message: 'Vorsteuerkonto fehlt', blocking: true, code: 'tax_account_missing' }])
    const gone = validatePayload(mp({}, [line({ bankaccount: 9999 }), line({ bankaccount: 9999, amount: '5.00' })]), 'expense', LISTS, Y)
    assert.deepEqual(gone, [{ message: 'Zahlungsmittelkonto #9999 gibt es in 2026 nicht — neu wählen', blocking: true, code: 'account_gone' }])
    // one line's is numbered and keeps its line and code
    assert.deepEqual(run('split: one line’s problem'), [{ line: 1, message: MESSAGES['split: one line’s problem'][0][2], blocking: true, code: 'rate' }])
    // a Buchungsregel's text keeps it too
    assert.equal(ruleProblems(run('cost account of another year'), 'Cloudspeicher Muster')[0].code, 'account_gone')
  })
})
