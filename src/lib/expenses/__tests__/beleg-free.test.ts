import './owner'
// Decision D22 (16 Dec 2026): the Finanzamt, the Sozialversicherung and rent need no Beleg
// (lib/expenses/ai-answer.ts belegFree). Who is paid decides for the authorities
// (lib/expenses/refunds.ts authorityDebit), never a purpose line; rent by its Steuerkonto and a
// payment not by card (lib/expenses/card-settlement.ts cardPayment). Neither the safety net of D15
// nor Claude's requires_invoice asks then: the row is no „Beleg fehlt“, the page shows no „ohne
// Beleg“ box. Rent by card, a „Mietwagen“ account, a split with a business line, a Steuerberater
// naming the Finanzamt, the Wirtschaftskammer, a Buchungsregel's own receipt setting and a fixed
// rule's row still ask. Made-up accounts, names, IBANs and references only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { lineRow } from '../lines'
import { vendorsOf } from '../rules'
import { lineOnPage } from '../line-state'
import { aiInputsHash, belegFree, isRentAccountName, lineAiInputs, BELEG_NET_NOTE } from '../ai-answer'
import { authorityDebit, FINANZAMT_REFERENCE } from '../refunds'
import { cardPayment } from '../card-settlement'
import { transactionOfCells } from '../csv-parser'
import { TEST_OWNER } from './owner'
import type { BookamatAccounts, EasybankTransaction, MatchedTransaction } from '../types'
import type { BankLine, BankLineAiAnswer, BankLineReview, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-11-20T08:00:00Z'
const LINE_ID = '22222222-2222-4222-8222-222222222222'
const VST = { id: 21, name: 'Vorsteuer Inland' }
const KEINE = { id: 23, name: 'Keine Vorsteuer' }
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [
    { id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [VST, KEINE] },
    { id: 12, name: 'Miete und Pacht', purchasetaxaccounts: [VST, KEINE] },
    { id: 13, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [KEINE], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
    { id: 15, name: 'Sozialversicherung', purchasetaxaccounts: [KEINE] },
    { id: 16, name: 'Umsatzsteuer laufendes Jahr', purchasetaxaccounts: [KEINE] },
    { id: 17, name: 'Einkommensteuer', purchasetaxaccounts: [KEINE] },
    { id: 18, name: 'Mietwagen', purchasetaxaccounts: [VST, KEINE] },
    { id: 19, name: 'Rechts- und Beratungskosten', purchasetaxaccounts: [VST] },
    { id: 20, name: 'Beiträge und Gebühren', purchasetaxaccounts: [VST, KEINE] },
  ],
  revenue_accounts: [],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
  ],
  bank_accounts: [{ id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}

// easybank's shapes, made up: the SVS's quarter by Lastschrift (its purpose first, its account,
// its name on the last line); the Finanzamt's own account („IBAN Wien 3/6/7/11/15 Schwechat
// Gerasd“) with its reference as the last line, which the parser takes as the counterparty
const SVS_TEXT = 'Abbuchung SEPA-Lastschrift OG/900003001|Vorschreib. 4. Quartal 2026 KV PV|BKAUATWWXXX AT000000000000000031|Sozialvers.Anstalt d. Selbstaendige'
const FA_U_TEXT = 'Abbuchung Onlinebanking BG/900003002|AT000000000000000041 Wien 3/6/7/11/15 Schwechat Gerasd|2607/09+48210U'
const FA_E_TEXT = 'Abbuchung Onlinebanking BG/900003003|AT000000000000000041 Wien 3/6/7/11/15 Schwechat Gerasd|2610/12+25000E'
// No holder readable after the account: only the Abgabenkonto names the Finanzamt
const ABGABENKONTO_TEXT = 'Abbuchung Onlinebanking BG/900003004|BKAUATWWXXX AT000000000000000042|Abgabenkonto 03 000/0000|Vorauszahlung 4/2026'
const ADVISER_TEXT = 'Abbuchung Onlinebanking BG/900003005|BKAUATWWXXX AT000000000000000043 Muster Steuerberatung GmbH|Vertretung Finanzamt 2026'
const FREELANCER_TEXT = 'Abbuchung Onlinebanking BG/900003008|BKAUATWWXXX AT000000000000000046 Muster Grafik OG|Honorar 11/2026 abzgl. Sozialversicherung'
const WK_TEXT = 'Abbuchung SEPA-Lastschrift OG/900003006|Grundumlage 2026|BKAUATWWXXX AT000000000000000044|Wirtschaftskammer Wien'
const RENT_TEXT = 'Abbuchung Dauerauftrag BG/000000123|BKAUATWWXXX AT000000000000000045 Muster Vermieter|Miete für Büro'
const RENT_TRANSFER_TEXT = 'Abbuchung Onlinebanking BG/900003009|BKAUATWWXXX AT000000000000000045 Muster Vermieter|Miete Dezember 2026'
const RENT_DEBIT_TEXT = 'Abbuchung SEPA-Lastschrift OG/900003010|Pacht Proberaum 12/2026|BKAUATWWXXX AT000000000000000047|Muster Hausverwaltung GmbH'
const CARD_RENT_TEXT = 'Bezahlung Karte MC/900003007|POS 120,00 0001 K002 12.11. 10:15|MUSTER VERLEIH WIEN'

const bankLine = (text: string, o: Partial<BankLine> = {}, amount = -480, date = '17.11.2026'): BankLine => ({
  id: LINE_ID, line_key: 'key-d22', cells: [OWN, text, date, date, amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: OWN, booked_on: `${date.slice(6)}-${date.slice(3, 5)}-${date.slice(0, 2)}`, value_on: null, amount, currency: 'EUR',
  counterparty: '', bank_text: text, fee: null, status: 'open', review: {}, receipt_path: null, receipt_name: null,
  receipt_search: null, receipt_gmail: null, ai_answer: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
})

const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const answer = (o: Record<string, unknown>) => ({
  cost_account_id: 15, purchasetax_account_id: 23, tax_percent: 0, deductibility_amount_percent: 100, deductible_share: 1, country: '',
  supplier_region: 'AT', vatin: '', foreign_vat: false, title: 'Sozialversicherung 4. Quartal 2026', category: 'SVS',
  reasoning: 'Sozialversicherung, keine Vorsteuer.', requires_invoice: false, uncertain: SURE, skip: false, ...o,
})
// Claude on „Sozialversicherung“, „Keine Vorsteuer“, 0 % (the switch-over's SVS line)
const SVS = answer({})
const FA_U = answer({ cost_account_id: 16, title: 'Umsatzsteuer 07–09/2026', category: 'Finanzamt', reasoning: 'USt-Zahlung ans Finanzamt.' })
const FA_E = answer({ cost_account_id: 17, title: 'Einkommensteuer 10–12/2026', category: 'Finanzamt', reasoning: 'ESt-Vorauszahlung.' })
const RENT = answer({ cost_account_id: 12, purchasetax_account_id: 21, tax_percent: 20, title: 'Miete Büro 12/2026', category: 'Miete', reasoning: 'Laufende Büromiete.' })
const ADVISER = answer({ cost_account_id: 19, purchasetax_account_id: 21, tax_percent: 20, title: 'Muster Steuerberatung', category: 'Sonstiges', reasoning: 'Steuerberatung.', requires_invoice: true })
// Claude takes the Wirtschaftskammer's Grundumlage for a levy without a Beleg: D22 says it needs one
const WK = answer({ cost_account_id: 20, title: 'Grundumlage 2026', category: 'Sonstiges', reasoning: 'Kammerbeitrag.' })

function withAnswer(line: BankLine, a: Record<string, unknown>): BankLine {
  const stored: BankLineAiAnswer = { kind: 'expense', model: 'claude-opus-5-5', at: NOW, inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)), answer: a, error: null }
  return { ...line, ai_answer: stored }
}

const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Sozialversicherung', tax_account: 'Keine Vorsteuer',
  bank_account: '', tax_percent: 0, ba_amount: 100, ba_tax: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true,
  created_at: NOW, updated_at: NOW, ...o,
})

const built = (line: BankLine, rules: BookingRule[] = []) => lineRow(line, vendorsOf(rules, LISTS), LISTS, { hints: [] })
const rowOf = (line: BankLine, rules: BookingRule[] = []) => built(line, rules).row as MatchedTransaction
// The line as the page shows it (lib/expenses/line-state.ts lineOnPage): its pill, the „ohne Beleg“ box
function page(line: BankLine, rules: BookingRule[] = []) {
  const r = built(line, rules)
  return lineOnPage({
    kind: 'expense', year: 2026, row: r.row, madoDocument: null, gate: null, accountGate: null, invoicePayment: false, receiptDropped: false,
    line: { status: 'open', bookamat_pending: null, receipt_path: line.receipt_path },
  }, line.review ?? {}, () => LISTS, year => `Konten ${year} fehlen`)
}
// Needs its Beleg: „Beleg fehlt“ on the row and the page, the box shown, the booking held
function needsBeleg(line: BankLine, rules: BookingRule[] = []): boolean {
  const row = rowOf(line, rules)
  const p = page(line, rules)
  const parts = [row.status === 'missing_invoice' || row.status === 'no_invoice', p.pill === 'receipt', p.net.required || row.status === 'no_invoice']
  assert.ok(parts.every(Boolean) || parts.every(x => !x), `${line.bank_text}: ${JSON.stringify([row.status, p.pill, p.net])}`)
  return parts[0]
}
const tx = (text: string): EasybankTransaction => {
  const t = transactionOfCells([OWN, text, '17.11.2026', '17.11.2026', '-480,00', 'EUR'])
  assert.ok(t, text)
  return t
}
const notes = (row: { match_note?: string | null }) => (row.match_note ?? '').split(' · ').filter(Boolean)

describe('D22: the Finanzamt and the Sozialversicherung — who is paid decides', () => {
  test('the SVS quarter without a Buchungsregel, Claude on „Sozialversicherung“: no „Beleg fehlt“, no safety net, no „ohne Beleg“ box', () => {
    const line = withAnswer(bankLine(SVS_TEXT), SVS)
    assert.equal(tx(SVS_TEXT).counterparty, 'Sozialvers.Anstalt d. Selbstaendige')
    const row = rowOf(line)
    assert.deepEqual([row.status, row.ai_suggested?.cost_account_id, row.ai_suggested?.requires_invoice], ['needs_review', 15, false])
    assert.ok(!notes(row).includes(BELEG_NET_NOTE))
    const p = page(line)
    assert.deepEqual([p.pill, p.net], ['review', { applies: false, required: false }])
    assert.equal(needsBeleg(line), false)
    // The owner's own entry on the same line, never asked: none either
    assert.equal(needsBeleg(bankLine(SVS_TEXT, { review: { override: { cost_account_id: '15', purchasetax_account_id: '23', tax_percent: '0' } } })), false)
    // Paid by transfer to the SVS's account („AT… Name“): the purpose is the counterparty, the holder decides
    const transfer = 'Abbuchung Onlinebanking BG/900003017|AT000000000000000031 Sozialvers.Anstalt d. Selbstaendige|Vorschreib. 4. Quartal 2026'
    assert.equal(tx(transfer).counterparty, 'Vorschreib. 4. Quartal 2026')
    assert.equal(authorityDebit(tx(transfer)), 'Sozialversicherung')
    assert.equal(needsBeleg(withAnswer(bankLine(transfer), SVS)), false)
  })

  test('Claude saying requires_invoice true on the SVS line: still none', () => {
    const line = withAnswer(bankLine(SVS_TEXT), { ...SVS, requires_invoice: true })
    const row = rowOf(line)
    assert.deepEqual([row.ai_suggested?.requires_invoice, row.status], [true, 'needs_review'])
    assert.equal(needsBeleg(line), false)
    // The Gmail search's warning about a receipt found and not attached is said plainly: none is asked for
    const warned = '⚠ Beleg mit 480,00 € gefunden — nicht angehängt: Beleg prüfen und anhängen'
    const plain = 'Beleg mit 480,00 € gefunden — kein Beleg nötig'
    const searched = withAnswer(bankLine(SVS_TEXT, {
      receipt_search: { at: NOW, chosen: null, check: null, read: null, text: null, note: warned, plain_note: plain, candidates: [], failed: [] },
    }), { ...SVS, requires_invoice: true })
    assert.deepEqual(notes(rowOf(searched)), [plain])
  })

  test('the Finanzamt’s USt payment: the counterparty is its reference, the account holder „Wien 3/6/7/11/15 Schwechat Gerasd“ — none', () => {
    assert.equal(tx(FA_U_TEXT).counterparty, '2607/09+48210U')
    assert.equal(authorityDebit(tx(FA_U_TEXT)), 'Finanzamt')
    const line = withAnswer(bankLine(FA_U_TEXT), FA_U)
    assert.deepEqual([rowOf(line).status, needsBeleg(line)], ['needs_review', false])
    // The holder alone decides when the purpose is no reference of its form
    assert.equal(authorityDebit(tx('Abbuchung Onlinebanking BG/900003018|AT000000000000000041 Wien 3/6/7/11/15 Schwechat Gerasd|UVA 3. Quartal 2026')), 'Finanzamt')
  })

  test('… and its ESt (E) payment: none', () => {
    assert.equal(authorityDebit(tx(FA_E_TEXT)), 'Finanzamt')
    const line = withAnswer(bankLine(FA_E_TEXT), FA_E)
    assert.deepEqual([rowOf(line).status, needsBeleg(line)], ['needs_review', false])
  })

  test('„Abgabenkonto“ in the bank text, no holder readable: the Finanzamt — none', () => {
    assert.equal(authorityDebit(tx(ABGABENKONTO_TEXT)), 'Finanzamt')
    assert.equal(needsBeleg(withAnswer(bankLine(ABGABENKONTO_TEXT), FA_E)), false)
  })

  test('the Finanzamt’s reference alone (another bank’s export, no account printed): its counterparty or the reference’s leading token, U or E — no other slash-number text', () => {
    assert.equal(authorityDebit({ counterparty: '2601/03+10000E', reference: '2601/03+10000E', raw: null }), 'Finanzamt')
    assert.equal(authorityDebit({ counterparty: 'Unknown', reference: '2510/12+25000U UVA 4. Quartal', raw: null }), 'Finanzamt')
    // Read as the holder of an account line without one („…|BIC IBAN|2607/09+48210U“): no one's name
    assert.equal(authorityDebit(tx('Abbuchung Onlinebanking BG/900003011|BKAUATWWXXX AT000000000000000041|2607/09+48210U')), 'Finanzamt')
    for (const text of ['2607/09', '2607/09+48210', '2607/09+48210X', '2613/09+48210U', '12/2026+5U', 'Re 2607/09+48210U', '2607/09+48210U Rest']) {
      assert.ok(!FINANZAMT_REFERENCE.test(text), text)
    }
    assert.equal(authorityDebit({ counterparty: 'Projekt 2607/09', reference: 'Projekt 2607/09+48210U', raw: null }), null)
    // Paid to someone else, whatever the reference says
    assert.equal(authorityDebit(tx('Abbuchung Onlinebanking BG/900003012|BKAUATWWXXX AT000000000000000043 Muster Steuerberatung GmbH|2607/09+48210U')), null)
  })

  test('a Steuerberater whose purpose says „Finanzamt“, a freelancer’s „abzgl. Sozialversicherung“: paid to someone else — still needs a Beleg', () => {
    assert.equal(authorityDebit(tx(ADVISER_TEXT)), null)
    assert.equal(authorityDebit(tx(FREELANCER_TEXT)), null)
    const line = withAnswer(bankLine(ADVISER_TEXT), ADVISER)
    const row = rowOf(line)
    assert.deepEqual([row.status, notes(row)[0]], ['missing_invoice', BELEG_NET_NOTE])
    assert.equal(needsBeleg(line), true)
    assert.equal(needsBeleg(withAnswer(bankLine(FREELANCER_TEXT), ADVISER)), true)
  })

  test('the Wirtschaftskammer is none of the three: its payment still needs a Beleg, whatever Claude says', () => {
    assert.equal(authorityDebit(tx(WK_TEXT)), null)
    const line = withAnswer(bankLine(WK_TEXT), WK)
    assert.deepEqual([rowOf(line).status, rowOf(line).ai_suggested?.requires_invoice], ['missing_invoice', false])
    assert.equal(needsBeleg(line), true)
    assert.equal(needsBeleg(bankLine(WK_TEXT, { review: { override: { cost_account_id: '20' } } })), true)
  })
})

describe('D22: rent — a rent Steuerkonto, not paid by card', () => {
  test('which Steuerkonto is rent: „Miete“ as a word or ending a compound, or „Pacht“ — not „Mietwagen“, „Mietkauf“ or „Leasing“', () => {
    for (const name of ['Miete und Pacht', 'Büromiete', 'Raummiete', 'Miete Studio', 'Pachtzins', 'Miet- und Pachtaufwand', 'MIETE']) assert.ok(isRentAccountName(name), name)
    for (const name of ['Mietwagen', 'Mietkauf', 'Leasing', 'Mieterlöse', 'Spachtelmasse', 'Privatentnahmen (allgemein)', '', null]) assert.ok(!isRentAccountName(name), String(name))
  })

  test('rent by Dauerauftrag, transfer or Lastschrift on „Miete und Pacht“ without a Buchungsregel: none — Claude’s suggestion or the owner’s own entry', () => {
    for (const text of [RENT_TEXT, RENT_TRANSFER_TEXT, RENT_DEBIT_TEXT]) {
      const line = withAnswer(bankLine(text), RENT)
      assert.deepEqual([rowOf(line).status, needsBeleg(line)], ['needs_review', false], text)
      assert.equal(needsBeleg(bankLine(text, { review: { override: { cost_account_id: '12', purchasetax_account_id: '21', tax_percent: '20' } } })), false, text)
    }
    // Claude saying requires_invoice true on it: still none
    assert.equal(needsBeleg(withAnswer(bankLine(RENT_TEXT), { ...RENT, requires_invoice: true })), false)
  })

  test('rent by card on „Miete und Pacht“ (gear hired in a shop): still needs a Beleg', () => {
    assert.ok(cardPayment(tx(CARD_RENT_TEXT)))
    assert.equal(needsBeleg(withAnswer(bankLine(CARD_RENT_TEXT), RENT)), true)
    assert.equal(needsBeleg(bankLine(CARD_RENT_TEXT, { review: { override: { cost_account_id: '12' } } })), true)
    // E-COMM, a processor's purchase: by card too; a Dauerauftrag or a Lastschrift is not
    assert.ok(cardPayment(tx('Bezahlung Karte MC/900003013|E-COMM 45,00 X7Y2Z9 K002|MUSTER RENTAL')))
    assert.ok(cardPayment(tx('Abbuchung SEPA-Lastschrift OG/900003014|PAYPAL *MUSTERVERLEIH|BKAUATWWXXX AT000000000000000048|PayPal Europe S.a r.l. et Cie S.C.A')))
    for (const text of [RENT_TEXT, RENT_TRANSFER_TEXT, RENT_DEBIT_TEXT]) assert.ok(!cardPayment(tx(text)), text)
  })

  test('a „Mietwagen“ Steuerkonto is no rent: still needs a Beleg', () => {
    assert.equal(needsBeleg(withAnswer(bankLine(RENT_TRANSFER_TEXT), { ...RENT, cost_account_id: 18 })), true)
    assert.equal(needsBeleg(bankLine(RENT_TRANSFER_TEXT, { review: { override: { cost_account_id: '18' } } })), true)
  })

  test('a split: rent and a private share needs none; rent and any business line still needs its Beleg', () => {
    const split = (cost: number) => ({ lines: [
      { label: 'Miete', amount_gross: 400, vat_percent: 20, cost_account_id: 12 },
      { label: 'Anteil', amount_gross: 80, vat_percent: cost === 13 ? 0 : 20, cost_account_id: cost },
    ] }) as BankLineReview
    assert.equal(needsBeleg(withAnswer(bankLine(RENT_TEXT, { review: split(13) }), RENT)), false)
    assert.equal(needsBeleg(withAnswer(bankLine(RENT_TEXT, { review: split(11) }), RENT)), true)
    assert.equal(needsBeleg(bankLine(RENT_TEXT, { review: split(11) })), true)
  })
})

// D22 review: a purchase stays a purchase — the payee's name at its start decides, never a word
// further on or the acronym inside a firm's name; „Abgabenkonto“ only where no payee can be read;
// nothing paid by card is Beleg-free. Made-up firms only.
const PURCHASE = answer({ cost_account_id: 11, purchasetax_account_id: 21, tax_percent: 20, title: 'Muster Audio', category: 'Sonstiges', reasoning: 'Gerät.', requires_invoice: true })
const OWN_PURCHASE = { review: { override: { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20' } } }

describe('D22 review: the authorities by the payee’s name, never by card', () => {
  test('a card purchase at a merchant with „SVS“ or „Finanzamt“ in its name still needs its Beleg — even one named „SVS“ alone', () => {
    const cards = [
      'Bezahlung Karte MC/900003020|E-COMM 899,00 X7Y2Z9 K002 12.11. 10:15|SVS MUSTER AUDIO\\BERLIN',
      'Bezahlung Karte MC/900003021|POS 480,00 0001 K002 12.11. 10:15|SVS MUSTERTECH GMBH\\WIEN',
      'Bezahlung Karte MC/900003022|POS 12,00 0001 K002 12.11. 10:15|CAFE AM FINANZAMT\\WIEN',
    ]
    for (const text of cards) {
      assert.equal(authorityDebit(tx(text)), null, text)
      assert.equal(needsBeleg(withAnswer(bankLine(text), PURCHASE)), true, text)
      assert.equal(needsBeleg(bankLine(text, OWN_PURCHASE)), true, text)
    }
    // The acronym alone names the SVS, but the SVS is never paid by card: belegFree asks first
    const alone = 'Bezahlung Karte MC/900003023|E-COMM 899,00 X7Y2Z9 K002 12.11. 10:15|SVS'
    assert.deepEqual([authorityDebit(tx(alone)), cardPayment(tx(alone))], ['Sozialversicherung', true])
    assert.equal(belegFree(rowOf(withAnswer(bankLine(alone), PURCHASE)), {}, LISTS), false)
    assert.equal(needsBeleg(withAnswer(bankLine(alone), PURCHASE)), true)
  })

  test('a firm with the acronym in its name is none: „SVS Mustertech GmbH“, „SVS-Musterbau GmbH“ — the SVS by its name or its acronym alone', () => {
    for (const text of [
      'Abbuchung Onlinebanking BG/900003020|BKAUATWWXXX AT000000000000000050 SVS Mustertech GmbH|Rechnung 2026-117',
      'Abbuchung SEPA-Lastschrift OG/900003021|BKAUATWWXXX AT000000000000000050 SVS Mustertech GmbH|Kundennr 4711',
      'Abbuchung Onlinebanking BG/900003022|BKAUATWWXXX AT000000000000000060 SVS-Musterbau GmbH|Rechnung 117',
      'Abbuchung Onlinebanking BG/900003023|BKAUATWWXXX AT000000000000000061 OEGK Mustershop|Rechnung 118',
    ]) {
      assert.equal(authorityDebit(tx(text)), null, text)
      assert.equal(needsBeleg(withAnswer(bankLine(text), PURCHASE)), true, text)
      assert.equal(needsBeleg(bankLine(text, OWN_PURCHASE)), true, text)
    }
    for (const text of [
      'Abbuchung SEPA-Lastschrift OG/900003024|Vorschreib. 4. Quartal 2026 KV PV|BKAUATWWXXX AT000000000000000031|SVS',
      'Abbuchung SEPA-Lastschrift OG/900003025|Vorschreib. 4. Quartal 2026 KV PV|BKAUATWWXXX AT000000000000000031|ÖGK',
      'Abbuchung SEPA-Lastschrift OG/900003026|BKAUATWWXXX AT000000000000000031 SVS - Sozialversicherung der Selbstaendigen|Beitrag',
    ]) assert.equal(authorityDebit(tx(text)), 'Sozialversicherung', text)
  })

  test('a purpose that names an authority after a bare account line is no payee: „Honorar abzgl. Sozialversicherung“, „Beitrag Finanzamt Seminar“, „Re … Vertretung Finanzamt“', () => {
    for (const text of [
      'Abbuchung Onlinebanking BG/900003030|BKAUATWWXXX AT000000000000000043|Re 2026-123 Vertretung Finanzamt',
      'Abbuchung Onlinebanking BG/900003031|BKAUATWWXXX AT000000000000000043|Honorar abzgl. Sozialversicherung',
      'Abbuchung Onlinebanking BG/900003032|BKAUATWWXXX AT000000000000000043|Beitrag Finanzamt Seminar',
    ]) {
      assert.equal(authorityDebit(tx(text)), null, text)
      assert.equal(needsBeleg(withAnswer(bankLine(text), ADVISER)), true, text)
    }
    // A holder the name test rejects („12345 Muster Media GmbH“) still stands there: the purpose after it names no one
    const media = 'Abbuchung Onlinebanking BG/900003045|BKAUATWWXXX AT000000000000000062 12345 Muster Media GmbH|Sozialversicherungsbeitrag lt. Vereinbarung'
    assert.equal(authorityDebit(tx(media)), null)
    // The SVS's name standing on its own line after a bare account, a purpose after it: the SVS
    const own = 'Abbuchung Onlinebanking BG/900003033|BKAUATWWXXX AT000000000000000031|Sozialvers.Anstalt d. Selbstaendige|Vorschreib. 4. Quartal 2026'
    assert.equal(authorityDebit(tx(own)), 'Sozialversicherung')
    assert.equal(needsBeleg(withAnswer(bankLine(own), SVS)), false)
    // Someone else's name there: the Finanzamt's reference after it names no one
    const shop = 'Abbuchung Onlinebanking BG/900003034|BKAUATWWXXX AT000000000000000052|Muster Shop GmbH|2607/09+48210U'
    assert.equal(tx(shop).counterparty, '2607/09+48210U')
    assert.equal(authorityDebit(tx(shop)), null)
    assert.equal(needsBeleg(withAnswer(bankLine(shop), PURCHASE)), true)
  })

  test('„Abgabenkonto“ decides only where no payee can be read: a Steuerberater’s purpose naming it still needs a Beleg', () => {
    for (const text of [
      'Abbuchung Onlinebanking BG/900003035|BKAUATWWXXX AT000000000000000050 Muster Steuerberatung GmbH|Honorar Abgabenkonto 2026',
      'Abbuchung SEPA-Lastschrift OG/900003036|BKAUATWWXXX AT000000000000000043 Muster Steuerberatung GmbH|Honorarnote 2026/117 Abgabenkonto-Betreuung',
      'Abbuchung SEPA-Lastschrift OG/900003037|Honorarnote 2026-12 Abgabenkonto 03 000/0000|BKAUATWWXXX AT000000000000000043|Muster Steuerberatung GmbH',
    ]) {
      assert.equal(authorityDebit(tx(text)), null, text)
      assert.equal(needsBeleg(withAnswer(bankLine(text), ADVISER)), true, text)
    }
    assert.equal(authorityDebit({ counterparty: 'Muster Steuerberatung GmbH', reference: 'Honorar Abgabenkonto 2026', raw: null }), null)
    // Nothing after the account: the Abgabenkonto names the Finanzamt
    const last = 'Abbuchung SEPA-Lastschrift OG/900003038|Abgabenkonto 03 000/0000|BKAUATWWXXX AT000000000000000042'
    assert.equal(authorityDebit(tx(last)), 'Finanzamt')
    assert.equal(needsBeleg(withAnswer(bankLine(last), FA_E)), false)
  })

  test('no account printed: the counterparty by its name’s start; a payer read past easybank’s new „SEPA-Zahlung“ line decides nothing', () => {
    assert.equal(authorityDebit({ counterparty: 'Sozialversicherungsanstalt der Selbständigen', reference: 'Beitrag 4/2026', raw: null }), 'Sozialversicherung')
    assert.equal(authorityDebit({ counterparty: 'Finanzamt Österreich', reference: 'USt 3. Quartal 2026', raw: null }), 'Finanzamt')
    assert.equal(authorityDebit({ counterparty: 'SVS Mustertech GmbH', reference: 'Rechnung 2026-117', raw: null }), null)
    assert.equal(authorityDebit({ counterparty: 'Muster Verein', reference: 'Seminar Finanzamt', raw: null }), null)
    const past = 'Abbuchung Onlinebanking BG/900003039|BKAUATWWXXX AT000000000000000049|Abbuchung SEPA-Zahlung (EU-Raum)|BKAUATWWXXX AT000000000000000031 Sozialvers.Anstalt d. Selbstaendige'
    assert.equal(authorityDebit(tx(past)), null)
  })
})

describe('D22 review: what is paid by card, which Steuerkonto is rent', () => {
  test('each sign of a card payment counts alone: „Bezahlung Karte“, „MC/…|E-COMM“, a stamp line on a row without an account, a processor’s purchase', () => {
    const draft = (reference: string, counterparty = 'MUSTERSHOP') => ({ counterparty, reference, raw: null })
    const signs = [
      tx('Bezahlung Karte MC/900002086|MUSTER VERLEIH WIEN'),
      draft('MC/900003016|E-COMM MUSTERSHOP'),
      draft('POS 23,90 0001 K002 12.11. 10:15|MUSTER VERLEIH'),
      draft('Miete Dezember', 'PAYPAL *MUSTERVERLEIH'),
    ]
    for (const t of signs) assert.ok(cardPayment(t), t.reference)
    // On „Miete und Pacht“ the „Bezahlung Karte“ row alone still needs its Beleg
    assert.equal(needsBeleg(bankLine('Bezahlung Karte MC/900002086|MUSTER VERLEIH WIEN', { review: { override: { cost_account_id: '12' } } })), true)
  })

  test('a shop purchase PayPal or Klarna collect by Lastschrift is by card too: rent on it still needs its Beleg', () => {
    for (const text of [
      'Abbuchung SEPA-Lastschrift OG/900003040|DEUTDEFFXXX DE89370400440532013000 PayPal Europe S.a r.l. et Cie S.C.A|1040123456789 PP.1234.PP . MUSTERVERLEIH, Ihr Einkauf bei MUSTERVERLEIH',
      'Abbuchung SEPA-Lastschrift OG/900003041|PPLXLULLXXX LU280019400644750000 PayPal Europe|1040123456789 PP.1234.PP . MUSTERVERLEIH',
      'Abbuchung SEPA-Lastschrift OG/900003042|ESSESESSXXX DE89370400440532013000 Klarna Bank AB (publ)|Ihr Einkauf bei Muster Backline',
    ]) {
      assert.ok(cardPayment(tx(text)), text)
      assert.equal(needsBeleg(withAnswer(bankLine(text), { ...RENT, requires_invoice: true })), true, text)
      assert.equal(needsBeleg(bankLine(text, { review: { override: { cost_account_id: '12' } } })), true, text)
    }
  })

  test('a transfer’s purpose starting „POS 2“ or „E-COMM 2026“ is no card stamp: that rent needs none', () => {
    for (const text of [
      'Abbuchung Dauerauftrag BG/000000124|BKAUATWWXXX AT000000000000000045 Muster Vermieter|POS 2 Geschäftslokal Miete 12/2026',
      'Abbuchung SEPA-Lastschrift OG/900003043|BKAUATWWXXX AT000000000000000047 Muster Kassen GmbH|POS 1234 Terminalmiete 12/2026',
      'Abbuchung Onlinebanking BG/900003044|BKAUATWWXXX AT000000000000000045 Muster Vermieter|E-COMM 2026 Shopmiete',
    ]) {
      assert.ok(!cardPayment(tx(text)), text)
      assert.equal(needsBeleg(withAnswer(bankLine(text), RENT)), false, text)
    }
  })

  test('a vehicle’s or a lease’s account with „Miete“ in its name is no rent', () => {
    for (const name of ['Miete/Leasing', 'Miete und Leasing', 'Leasing und Miete', 'Kfz-Miete', 'Pkw-Miete', 'Miete Kfz', 'Wagenmiete', 'Miet-, Pacht- und Leasingaufwand']) {
      assert.ok(!isRentAccountName(name), name)
    }
    const lists: BookamatAccounts = { ...LISTS, cost_accounts: [...LISTS.cost_accounts, { id: 30, name: 'Kfz-Miete', purchasetaxaccounts: [VST, KEINE] }] }
    const row = rowOf(withAnswer(bankLine(RENT_DEBIT_TEXT), { ...RENT, cost_account_id: 12 }))
    assert.equal(belegFree(row, { override: { cost_account_id: '30' } } as BankLineReview, lists), false)
  })
})

describe('D22: what stays as it was', () => {
  test('a Buchungsregel that asks for a receipt keeps asking — on the SVS line too; one that does not, does not', () => {
    const asks = rule({ id: 'r-svs', name: 'SVS Beitrag', match_strings: ['SOZIALVERS.ANSTALT'], skip_receipt: false })
    const row = rowOf(bankLine(SVS_TEXT), [asks])
    assert.deepEqual([row.vendor?.id, row.status], ['r-svs', 'no_invoice'])
    assert.equal(page(bankLine(SVS_TEXT), [asks]).pill, 'receipt')
    assert.equal(needsBeleg(bankLine(SVS_TEXT), [asks]), true)
    assert.equal(page(bankLine(SVS_TEXT), [{ ...asks, skip_receipt: true }]).pill, 'ready')
  })

  test('a fixed rule’s row keeps its own handling: an own transfer moved onto „Miete und Pacht“ still needs its Beleg', () => {
    const own = bankLine(`Abbuchung Dauerauftrag BG/900003015|BKAUATWWXXX AT000000000000000001 ${TEST_OWNER.name}|Miete Dezember`, {
      review: { override: { cost_account_id: '12', purchasetax_account_id: '21', tax_percent: '20' } },
    })
    const row = rowOf(own)
    assert.deepEqual([row.ai_suggested?.source, row.status], ['rule', 'missing_invoice'])
    assert.equal(belegFree(row, own.review, LISTS), false)
    assert.equal(needsBeleg(own), true)
  })

  test('without the year’s lists no Steuerkonto is known to be rent: the rent still needs its Beleg; the payee alone needs no list', () => {
    const rent = rowOf(withAnswer(bankLine(RENT_TEXT), RENT))
    assert.equal(belegFree(rent, {}, null), false)
    assert.equal(belegFree(rowOf(withAnswer(bankLine(SVS_TEXT), SVS)), {}, null), true)
  })

  test('a Beleg attached stays attached: the row is „Prüfen“ with it, nothing dropped', () => {
    const line = withAnswer(bankLine(SVS_TEXT, { receipt_path: `${LINE_ID}/beleg.pdf`, receipt_name: 'beleg.pdf' }), SVS)
    const p = page(line)
    assert.deepEqual([rowOf(line).status, p.pill, p.net.applies], ['needs_review', 'review', false])
    assert.equal(p.v.line.receipt_path, `${LINE_ID}/beleg.pdf`)
  })
})
