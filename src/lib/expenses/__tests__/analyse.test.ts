import './owner'
// Mado's Analyse of a statement line without Gmail, AI or Drive (PR 9a): the fixed rules, the
// Buchungsregeln, refunds, Privateinlagen, and the bookings Bookamat already has. Made-up
// accounts, names, IBANs and amounts only; the owner is the test owner (Konrad Testmann).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyseCredit, analyseExpense, annotateDuplicates, askedAbout, duplicateWindow, lineBankName, OWN_BUSINESS_DEBIT_NOTE, OWN_TRANSFER_RULE_NOTE, PRIVATE_DEPOSIT_RULE_NOTE } from '../analyse'
import { transactionOfCells } from '../csv-parser'
import { payerRuleQuestionNote, textRuleQuestionNote, SVS_CREDIT_NOTE } from '../refunds'
import type { BookamatAccounts, EasybankTransaction, Vendor } from '../types'
import type { BookingLite } from '../duplicates'

const OWN = 'AT611904300234573201'
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [
    { id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }, { id: 22, name: 'IG Erwerb von Leistungen' }] },
    { id: 12, name: 'Miete und Pacht', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 13, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
  ],
  revenue_accounts: [{ id: 31, name: 'Privateinlagen (allgemein)', deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' }, { id: 32, name: 'Erlöse 20 %' }],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00'] }, { id: 22, name: 'IG Erwerb von Leistungen', group: '2' },
    { id: 23, name: 'Keine Vorsteuer', group: '2' }, { id: 24, name: 'Keine Umsatzsteuer', group: '1' }, { id: 25, name: 'Umsatzsteuer Inland', group: '1' },
  ],
  bank_accounts: [{ id: 40, name: 'Geschäftskonto - Musterbank' }, { id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}

const line = (text: string, amount: string, date = '15.06.2026'): EasybankTransaction =>
  transactionOfCells([OWN, text, date, date, amount, 'EUR'])!

const rule = (o: Partial<Vendor> & Pick<Vendor, 'id' | 'name' | 'match_strings'>): Vendor => ({
  email_sender: '', cost_account_id: 11, purchasetax_account_id: 21, bank_account_id: 0, tax_percent: 20,
  deductibility_tax_percent: 100, deductibility_amount_percent: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  category: '', active: true, amount_min: null, amount_max: null, invoice_address_match: '', email_body_keywords: [], notes_template: '',
  skip_invoice_search: false, ...o,
})
const RENT = rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['TESTVERMIETER MAX'], cost_account_id: 12, skip_invoice_search: true })
const SOFTWARE = rule({ id: 'r-soft', name: 'Software Abo', match_strings: ['MUSTER SOFTWARE'] })
const TEL_A = rule({ id: 'r-tel-a', name: 'Telefon Büro', match_strings: ['MUSTER TELEKOM'] })
const TEL_B = rule({ id: 'r-tel-b', name: 'Telefon Studio', match_strings: ['MUSTER TELEKOM'] })
const RULES = [RENT, SOFTWARE, TEL_A, TEL_B]

const rentDebit = line('Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juni', '-700,00')

test('a transfer to the owner\'s own account: Privatentnahme by the fixed rule, on the statement\'s own bank account', () => {
  const row = analyseExpense(line('Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 Konrad Testmann|Privat', '-500,00'), RULES, LISTS)
  assert.deepEqual([row.title, row.status, row.match_note], ['Privatentnahme', 'needs_review', OWN_TRANSFER_RULE_NOTE])
  assert.deepEqual([row.ai_suggested?.cost_account_id, row.ai_suggested?.purchasetax_account_id, row.ai_suggested?.bank_account_id], [13, 23, 41])
  // Without the year's accounts it is the owner's to set
  assert.equal(analyseExpense(line('Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 Konrad Testmann|Privat', '-500,00'), RULES, null).status, 'unknown_vendor')
})

test('a Buchungsregel\'s debit: ready when the rule needs no Beleg, else „Beleg fehlt“ until one is uploaded', () => {
  const rent = analyseExpense(rentDebit, RULES, LISTS)
  assert.deepEqual([rent.vendor?.id, rent.status], ['r-rent', 'ready'])
  assert.match(rent.title, /^Studio Miete /)
  const soft = line('Bezahlung Karte MC/900002086|MUSTER SOFTWARE DUBLIN', '-29,99')
  assert.deepEqual([analyseExpense(soft, RULES, LISTS).status, analyseExpense(soft, RULES, LISTS, { receipt: true }).status], ['no_invoice', 'ready'])
})

test('rules that fit equally: „Regel wählen“, until the owner picks one of them', () => {
  const tel = line('Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 0626', '-49,90')
  const open = analyseExpense(tel, RULES, LISTS)
  assert.deepEqual([open.vendor, open.rule_choices?.map(r => r.id), open.status], [null, ['r-tel-a', 'r-tel-b'], 'no_invoice'])
  const picked = analyseExpense(tel, RULES, LISTS, { ruleId: 'r-tel-b' })
  assert.deepEqual([picked.vendor?.id, picked.rule_pick, picked.status], ['r-tel-b', 'owner', 'no_invoice'])
  assert.equal(analyseExpense(tel, RULES, LISTS, { ruleId: 'r-tel-b', receipt: true }).status, 'ready')
  // An id that is none of the rules that fit changes nothing
  assert.equal(analyseExpense(tel, RULES, LISTS, { ruleId: 'r-soft' }).vendor, null)
})

test('any other debit is the owner\'s to fill in; to his other business account it says so', () => {
  const other = analyseExpense(line('Bezahlung Karte MC/900002087|Musterladen Wien', '-12,40'), RULES, LISTS)
  assert.deepEqual([other.vendor, other.status, other.ai_suggested], [null, 'unknown_vendor', undefined])
  const toBusiness = analyseExpense(line('Abbuchung Überweisung|BAWAATWWXXX AT990000000000000777 Konrad Testmann e.U.|Übertrag', '-1.000,00'), RULES, LISTS)
  assert.equal(toBusiness.status, 'unknown_vendor')
  assert.match(toBusiness.match_note ?? '', new RegExp(OWN_BUSINESS_DEBIT_NOTE.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('a credit that pays no invoice: a refund of an expense is said and not booked; a Privateinlage by its fixed rule; any other is the owner\'s', () => {
  // The Sozialversicherung paying back contributions: a refund by the paying account's holder,
  // named by that holder, not by the purpose line after it (PR „Payer names“)
  const refund = analyseCredit(line('Gutschrift Überweisung|BKAUATWWXXX AT000000000000000010 Sozialversicherungsansta|Beitragsgutschrift 2/2026', '412,00'), RULES, LISTS)
  assert.deepEqual([refund.refund, refund.status, refund.title, refund.match_note], ['Sozialversicherung', 'unknown', 'Erstattung Sozialversicherungsansta', SVS_CREDIT_NOTE])
  const deposit = analyseCredit(line('Gutschrift Überweisung|BKAUATWWXXX AT000000000000000001 Konrad Testmann|Einlage', '2.000,00'), RULES, LISTS)
  assert.deepEqual([deposit.status, deposit.match_note, deposit.ai_suggested?.revenue_account_id, deposit.ai_suggested?.vat_account_id, deposit.ai_suggested?.bank_account_id, deposit.ai_suggested?.vat_percent],
    ['needs_review', PRIVATE_DEPOSIT_RULE_NOTE, 31, 24, 41, 0])
  assert.match(deposit.title, /^Privateinlage 06\/2026$/)
  const other = analyseCredit(line('Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar', '840,00'), RULES, LISTS)
  assert.deepEqual([other.status, other.refund ?? null, other.ai_suggested, other.title, other.match_note], ['unknown', null, undefined, 'Agentur Beispiel GmbH', null])
})

test('a credit a Buchungsregel names is no refund any more (PR „Payer names“, D2): the owner\'s, the question on the row', () => {
  // The rule names who paid: refund or revenue?
  const asked = analyseCredit(line('Gutschrift Überweisung|BKAUATWWXXX AT000000000000000004 Muster Software Ltd|Rückerstattung Abo', '29,99'), RULES, LISTS)
  assert.deepEqual([asked.refund ?? null, asked.status, asked.title, asked.ai_suggested], [null, 'unknown', 'Muster Software Ltd', undefined])
  assert.equal(asked.match_note, payerRuleQuestionNote('Muster Software Ltd', 'Software Abo', ['Rückerstattung Abo']))
  // Its keyword only in a client's purpose: the vendor's refund or the client's payment?
  const client = analyseCredit(line('Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Jingle Muster Software', '840,00'), RULES, LISTS)
  assert.deepEqual([client.refund ?? null, client.match_note], [null, textRuleQuestionNote('MUSTER SOFTWARE', 'Software Abo', 'Agentur Beispiel GmbH')])
})

test('a booking Bookamat has of the payment: certain on its day with the rule\'s title, held until the owner books anyway', () => {
  const rent = analyseExpense(rentDebit, RULES, LISTS)
  const booked: BookingLite = { id: 7001, title: rent.title, date: '2026-06-15', total: 700, income: false, zeroTax: 0 }
  assert.deepEqual(duplicateWindow([{ kind: 'expense', row: rent }]), { from: '2026-06-10', until: '2026-06-15' })
  const [held] = annotateDuplicates([{ kind: 'expense', row: rent }], [booked])
  assert.deepEqual([held.status, held.own_status, held.duplicate_of?.id, held.duplicate_of?.certain], ['duplicate', 'ready', 7001, true])
  // Only asked about after all, the row is what it was: „Trotzdem buchen“ makes it „Bereit“ at once
  assert.deepEqual(askedAbout(held), { ...rent, duplicate_of: { ...held.duplicate_of, certain: false } })
  assert.deepEqual(askedAbout(held, true).duplicate_of, { ...held.duplicate_of, certain: false, skipped: true })
  assert.equal(askedAbout(rent, true), rent)
  // Said not to be this payment („trotzdem buchen“): not its duplicate any more
  const [acked] = annotateDuplicates([{ kind: 'expense', row: rent, ack: [7001] }], [booked])
  assert.deepEqual([acked.status, acked.duplicate_of ?? null], ['ready', null])
  // The check could not run: said on every line
  const [failed] = annotateDuplicates([{ kind: 'expense', row: rent }], null, 'Bookamat antwortet nicht')
  assert.equal(failed.duplicate_check_failed, 'Bookamat antwortet nicht')
})

test('a booking on another Zahlungsmittelkonto never puts the line away: it is asked about', () => {
  const rent = analyseExpense(rentDebit, RULES, LISTS)
  const booked = (bank?: string): BookingLite => ({ id: 7001, title: rent.title, date: '2026-06-15', total: 700, income: false, zeroTax: 0, ...(bank ? { bank } : {}) })
  const own = lineBankName(rentDebit, LISTS)
  assert.equal(own, 'Geschäftskonto - Easybank')
  assert.equal(lineBankName(rentDebit, null), null)
  const said = (bank: string | null, b: BookingLite) => {
    const [r] = annotateDuplicates([{ kind: 'expense', row: rent, bank }], [b])
    return [r.status, r.duplicate_of?.certain, r.duplicate_of?.elsewhere]
  }
  assert.deepEqual(said(own, booked('Barzahlung')), ['ready', false, true])
  // On its own account, or where either is not known: as ever
  for (const [bank, b] of [[own, booked('geschäftskonto - EASYBANK')], [own, booked()], [null, booked('Barzahlung')]] as const) assert.deepEqual(said(bank, b), ['duplicate', true, undefined])
})

test('two equal debits, one booking: said not to be the first\'s, it is asked of the second; said not to be either\'s, both are free', () => {
  const rent = analyseExpense(rentDebit, RULES, LISTS)
  const booked = (id: number): BookingLite => ({ id, title: rent.title, date: '2026-06-15', total: 700, income: false, zeroTax: 0 })
  const twins = (a?: number[], b?: number[]) => [{ kind: 'expense' as const, row: rent, ack: a }, { kind: 'expense' as const, row: rent, ack: b }]
  const said = (lines: ReturnType<typeof twins>, bookings: BookingLite[]) => annotateDuplicates(lines, bookings).map(r => [r.status, r.duplicate_of?.id ?? null])
  assert.deepEqual(said(twins(), [booked(7001)]), [['duplicate', 7001], ['ready', null]])
  assert.deepEqual(said(twins([7001]), [booked(7001)]), [['ready', null], ['duplicate', 7001]])
  assert.deepEqual(said(twins(undefined, [7001]), [booked(7001)]), [['duplicate', 7001], ['ready', null]])
  assert.deepEqual(said(twins([7001], [7001]), [booked(7001)]), [['ready', null], ['ready', null]])
  // Two bookings, one said not to be the first's: it is the second's, and the first is asked about the other
  assert.deepEqual(said(twins([7001]), [booked(7001), booked(7002)]), [['ready', 7002], ['duplicate', 7001]])
  // Three debits, two bookings: the other two have them, but 7002 may still be the first's
  assert.deepEqual(said([...twins([7001]), ...twins().slice(1)], [booked(7001), booked(7002)]), [['ready', 7002], ['duplicate', 7001], ['duplicate', 7002]])
  // Each said not to be the one it was given: it is the other's, both only asked
  assert.deepEqual(said(twins([7001], [7002]), [booked(7001), booked(7002)]), [['ready', 7002], ['ready', 7001]])
})

test('a Buchungsdatum the owner moved near the bank date is checked there too; rules that tie are checked by their titles', () => {
  const rent = analyseExpense(rentDebit, RULES, LISTS)
  const moved: BookingLite = { id: 7101, title: rent.title, date: '2026-06-12', total: 700, income: false, zeroTax: 0 }
  const [onMoved] = annotateDuplicates([{ kind: 'expense', row: rent, override: { date: '2026-06-12' } }], [moved])
  assert.equal(onMoved.duplicate_of?.id, 7101)
  // Not moved: a booking three days before the payment is no certain one of it
  const [plain] = annotateDuplicates([{ kind: 'expense', row: rent }], [moved])
  assert.notEqual(plain.duplicate_of?.certain, true)
  // A debit whose rules tie: a booking under either rule's title on its day is its booking
  const tel = analyseExpense(line('Abbuchung Lastschrift|MUSTER TELEKOM Rechnung 0626', '-49,90'), RULES, LISTS)
  const byTitle: BookingLite = { id: 7102, title: 'Telefon Studio 06/2026', date: '2026-06-15', total: 49.9, income: false, zeroTax: 0 }
  const [tied] = annotateDuplicates([{ kind: 'expense', row: tel }], [byTitle])
  assert.deepEqual([tied.duplicate_of?.id, tied.duplicate_of?.certain], [7102, true])
})

test('„Trotzdem buchen“ and a Buchungsdatum the owner moved: the booking on that day is asked about too', () => {
  const rent = analyseExpense(rentDebit, RULES, LISTS)
  const booked = (id: number, date: string): BookingLite => ({ id, title: rent.title, date, total: 700, income: false, zeroTax: 0 })
  const ids = (rows: ReturnType<typeof annotateDuplicates>) => rows.map(r => [r.duplicate_of?.id ?? null, r.duplicate_of?.certain ?? null])
  // The one on the bank date is another payment's; its own stands on the day the owner moved it to
  assert.deepEqual(ids(annotateDuplicates([{ kind: 'expense', row: rent, override: { date: '2026-06-08' }, ack: [7201] }], [booked(7201, '2026-06-15'), booked(7202, '2026-06-08')])), [[7202, false]])
  // Two moved to that day, one booking: one line's only
  const onDay = { kind: 'expense' as const, row: rent, override: { date: '2026-06-08' } }
  assert.deepEqual(ids(annotateDuplicates([onDay, onDay], [booked(7202, '2026-06-08')])), [[7202, true], [null, null]])
  // Said not to be the first's: it is asked of the debit a week later whose Buchungsdatum is that day
  const later = analyseExpense(line('Abbuchung Dauerauftrag BG/900002046|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juni', '-700,00', '22.06.2026'), RULES, LISTS)
  assert.deepEqual(ids(annotateDuplicates([{ kind: 'expense', row: rent, ack: [7201] }, { kind: 'expense', row: later, override: { date: '2026-06-15' } }], [booked(7201, '2026-06-15')])), [[null, null], [7201, true]])
})

test('two equal debits two days apart, both booked two days before: „Trotzdem buchen“ on the second asks it about its own, which the first has', () => {
  const debit = (date: string, ack?: number[]) => ({ kind: 'expense' as const, row: analyseExpense(line('Abbuchung Lastschrift|Musterladen Wien', '-18,00', date), RULES, LISTS), ack })
  const booked = (id: number, date: string): BookingLite => ({ id, title: 'Musterladen', date, total: 18, income: false, zeroTax: 0 })
  const bookings = [booked(7401, '2026-06-13'), booked(7402, '2026-06-15')]
  const ids = (...lines: ReturnType<typeof debit>[]) => annotateDuplicates(lines, bookings).map(r => r.duplicate_of?.id ?? null)
  assert.deepEqual(ids(debit('15.06.2026'), debit('17.06.2026')), [7402, 7401])
  // Free, the second would be booked again
  assert.deepEqual(ids(debit('15.06.2026'), debit('17.06.2026', [7401])), [7402, 7402])
})

test('„Trotzdem buchen“ leaves no line free that may be the booking another line has, and changes nothing about that other line', () => {
  const bank = 'Geschäftskonto - Easybank'
  const shop = (name: string, date: string, ack?: number[]) => ({ kind: 'expense' as const, row: analyseExpense(line(`Abbuchung Lastschrift|${name}`, '-18,00', date), RULES, LISTS), bank, ack })
  const booked = (id: number, title: string, date: string, on = bank): BookingLite => ({ id, title, date, total: 18, income: false, zeroTax: 0, bank: on })
  const said = (lines: ReturnType<typeof shop>[], bookings: BookingLite[]) => annotateDuplicates(lines, bookings).map(r => [r.duplicate_of?.id ?? null, r.duplicate_of?.certain ?? null])
  // 7501 is neither's, said of both: 7502 is one's, and the owner says whose
  assert.deepEqual(said([shop('Musterladen Wien', '15.06.2026', [7501]), shop('Beispielmarkt Graz', '15.06.2026', [7501])], [booked(7501, 'Anders', '2026-06-14'), booked(7502, 'Beispielmarkt', '2026-06-14')]), [[7502, false], [7502, false]])
  // Asked about a cash purchase first: its own, of the day before, is with the line of that day, which stays put away
  const cash = booked(7504, 'Anders', '2026-06-16', 'Barzahlung')
  assert.deepEqual(said([shop('Musterladen Wien', '15.06.2026'), shop('Beispielmarkt Graz', '16.06.2026', [7504])], [booked(7503, 'Beispielmarkt', '2026-06-15'), cash]), [[7503, true], [7503, false]])
  assert.deepEqual(said([shop('Musterladen Wien', '16.06.2026', [7504]), shop('Beispielmarkt Graz', '16.06.2026')], [booked(7503, 'Beispielmarkt', '2026-06-16'), cash]), [[7503, false], [7503, true]])
})

test('two shops, one amount and day, both booked, crossed: „Trotzdem buchen“ on one asks it about its own booking', () => {
  const shop = (name: string) => ({ kind: 'expense' as const, row: analyseExpense(line(`Abbuchung Lastschrift|${name}`, '-18,00'), RULES, LISTS) })
  const booked = (id: number, title: string): BookingLite => ({ id, title, date: '2026-06-15', total: 18, income: false, zeroTax: 0 })
  const bookings = [booked(7301, 'Beispielmarkt'), booked(7302, 'Musterladen')]
  const [a, b] = [shop('Musterladen Wien'), shop('Beispielmarkt Graz')]
  assert.deepEqual(annotateDuplicates([a, b], bookings).map(r => r.duplicate_of?.id), [7301, 7302])
  assert.deepEqual(annotateDuplicates([{ ...a, ack: [7301] }, b], bookings).map(r => [r.duplicate_of?.id, r.duplicate_of?.certain]), [[7302, false], [7301, true]])
})

test('after any answers: two lines share a booking only when one of them was answered and none is left for it; no line is asked about one it set aside; a line is free only when none is left for it, an answered one only when none may be its own; an answer frees no other line, nor makes its booking less certain', () => {
  let s = 7
  const rnd = (n: number) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n) }
  const rows = ['14.06.2026', '15.06.2026', '17.06.2026'].flatMap(d => ['Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete', 'Abbuchung Lastschrift|MUSTER TELEKOM Rechnung', 'Abbuchung Lastschrift|Musterladen Wien', 'Bezahlung Karte MC/000000700|POS 2900 D002 12.06. 14:09|MUSTERLADEN\\\\WIEN\\1020']
    .map(text => analyseExpense(line(text, '-20,00', d), RULES, LISTS)))
  for (let i = 0; i < 1500; i++) {
    const bookings: BookingLite[] = Array.from({ length: 1 + rnd(4) }, (_, b) => ({ id: b + 1, title: ['Studio Miete Jun', 'Telefon Studio Jun', 'Anders'][rnd(3)], date: `2026-06-${String(8 + rnd(10)).padStart(2, '0')}`, total: 20, income: false, zeroTax: 0, bank: rnd(4) ? 'Easybank' : 'Barzahlung' }))
    const lines = Array.from({ length: 1 + rnd(4) }, () => ({
      kind: 'expense' as const, row: rows[rnd(rows.length)], bank: 'Easybank', ack: bookings.filter(() => rnd(3) === 0).map(b => b.id),
      override: rnd(3) ? null : { date: `2026-06-${String(6 + rnd(14)).padStart(2, '0')}` },
    }))
    const said = JSON.stringify({ lines: lines.map(l => [l.row.transaction.counterparty, l.row.transaction.date, l.override, l.ack]), bookings })
    const found = annotateDuplicates(lines, bookings).map(r => r.duplicate_of), got = found.map(d => d?.id ?? null)
    // Alone, the line would be asked about these
    const may = lines.map(l => bookings.filter(b => annotateDuplicates([l], [b])[0].duplicate_of).map(b => b.id))
    const left = (k: number) => may[k].some(id => !got.includes(id))
    for (const b of bookings) assert.ok(lines.filter((l, k) => got[k] === b.id && !(l.ack.length && !left(k))).length <= 1, said)
    lines.forEach((l, k) => {
      assert.ok(got[k] === null || !l.ack.includes(got[k]!), said)
      if (got[k] === null) assert.ok(l.ack.length ? !may[k].length : !left(k), said)
    })
    const before = annotateDuplicates(lines.map(l => ({ ...l, ack: [] })), bookings).map(r => r.duplicate_of)
    lines.forEach((l, k) => { if (!l.ack.length && before[k]) assert.ok(found[k] && (found[k].certain || !before[k].certain), said) })
  }
})

test('„Trotzdem buchen“ on one line takes no booking away from another line that has set none aside', () => {
  const bank = 'Geschäftskonto - Easybank'
  const debit = (text: string, day: string, override?: Record<string, string>) => ({ kind: 'expense' as const, row: analyseExpense(line(text, '-18,00', day), RULES, LISTS), bank, override })
  const booked = (id: number, date: string, on = bank): BookingLite => ({ id, title: 'Anders', date, total: 18, income: false, zeroTax: 0, bank: on })
  const said = (first: ReturnType<typeof debit>, second: ReturnType<typeof debit>, bookings: BookingLite[], ack?: number[]) =>
    annotateDuplicates([{ ...first, ack }, second], bookings).map(r => [r.duplicate_of?.id ?? null, r.duplicate_of?.certain ?? null])
  // 7602 is the second's, and nearer to the first's card day
  const card = debit('Bezahlung Karte MC/000000700|POS 2900 D002 06.06. 14:09|MUSTERLADEN\\\\WIEN\\1020', '08.06.2026')
  const later = debit('Abbuchung Lastschrift|Beispielversand Rechnung', '12.06.2026')
  const near = [booked(7601, '2026-06-06', 'Barzahlung'), booked(7602, '2026-06-07')]
  assert.deepEqual(said(card, later, near), [[7601, false], [7602, false]])
  assert.deepEqual(said(card, later, near, [7601]), [[7602, false], [7602, false]])
  // 7603 is the second's by the Buchungsdatum the owner set: that one stays put away
  const other = debit('Abbuchung Lastschrift|Beispielmarkt Wien', '12.06.2026')
  const dated = debit('Bezahlung Karte MC/000000700|POS 2900 D002 11.06. 14:09|MUSTERLADEN\\\\WIEN\\1020', '15.06.2026', { date: '2026-06-07' })
  const set = [booked(7603, '2026-06-07'), booked(7604, '2026-06-09', 'Barzahlung')]
  assert.deepEqual(said(other, dated, set), [[7604, false], [7603, true]])
  assert.deepEqual(said(other, dated, set, [7604]), [[7603, false], [7603, true]])
})
