import './owner'
// What a receipt paid in cash becomes in Bookamat (cash-booking.ts): every line of the payload, what the owner
// has to see first, and what is not booked at all. Whether that is what the form showed: cash-shown.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BankLineHandRead, PhotoRead, ReceiptEntry } from '@/types'
import { cashBooking } from '../cash-booking'
import type { BookamatAccounts } from '../types'

const VST = { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '13.00', '10.00'] }
const KEINE = { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] }
const cost = (id: number, name: string, o: object = {}) => ({ id, name, group: '2', purchasetaxaccounts: [VST, KEINE], ...o })
const LISTS = {
  year: 2026,
  cost_accounts: [
    cost(11, 'Besprechungskosten'), cost(14, 'Büromaterial'), cost(17, 'Reisekosten (Fahrtkosten)'),
    cost(18, 'Betriebs- und Geschäftsausstattung', { inventory: true, deductibility_amount_percent: '0.00' }),
    cost(16, 'Privatentnahmen (allgemein)', { purchasetaxaccounts: [KEINE], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' }),
  ],
  revenue_accounts: [], purchasetax_accounts: [VST, KEINE], bank_accounts: [{ id: 41, name: 'Geschäftskonto', iban: 'AT611904300234573201' }, { id: 44, name: 'Barzahlung', iban: null }],
} as unknown as BookamatAccounts
const FOOD = { percent: 10, gross: 27.5, label: 'Speisen' }, DRINKS = { percent: 20, gross: 12.5, label: 'Getränke' }
const all = (percent: number, gross = 60) => [{ percent, gross, label: '' }]

// A lunch at an inn, its tip given in cash
const lunch = (o: Partial<ReceiptEntry> = {}): ReceiptEntry => ({
  at: '2026-12-03T21:00:00Z', confirmed: true, amounts_seen: true, merchant: 'Musterwirt', date: '2026-12-03', currency: 'EUR', bill: 40, tip: 4, paid: 44,
  rates: [FOOD, DRINKS], with: 'Anna Muster', title: '', account: 'Besprechungskosten', ba_amount: 50, ba_tax: 100, rental: false, cash: true, ...o,
})
const lunchPhoto = (p: Partial<PhotoRead> | null = {}, o: Partial<BankLineHandRead> = {}): BankLineHandRead => ({
  path: 'cash/1.jpg', sha256: 'a'.repeat(64), at: '2026-12-03T20:59:00Z', via: 'upload', pages: null, text: null, unread: null,
  photo: p && {
    merchant: 'Musterwirt', country: 'AT', is_restaurant: true, car_cost: null, bill: 40, tip: null, paid_total: null, cash_given: null, change: null, payment_words: 'Bar',
    card_slip_only: false, vat_lines: [FOOD, DRINKS].map(r => ({ label: r.label, vat_percent: r.percent, amount_gross: r.gross })), vat_unread: false, ...p,
  },
  read: { amount: 40, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-12-03', vatin: null, document_type: 'receipt' }, ...o,
})
// Paper for 60 €, one rate
const shop = (o: Partial<ReceiptEntry> = {}) => lunch({ merchant: 'Musterpapier', bill: 60, tip: null, paid: null, rates: all(20), with: '', account: 'Büromaterial', ba_amount: 100, ...o })
const shopPhoto = (p: Partial<PhotoRead> = {}, o: Partial<BankLineHandRead> = {}) => lunchPhoto({ merchant: 'Musterpapier', is_restaurant: false, bill: 60, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 60 }], ...p }, o)
const read = lunchPhoto().read!

const said = (e: ReceiptEntry, photo: BankLineHandRead, kassa = 44, lists = LISTS): string[] => {
  const r = cashBooking(e, photo, lists, kassa)
  if ('refused' in r) return [`not booked: ${r.refused}`]
  const p = r.payload
  assert.deepEqual([p.date, p.date_invoice, p.date_delivery ?? null, r.year], ['2026-12-03', '2026-12-03', null, 2026])
  assert.ok(p.amounts.every(a => a.bankaccount === 44))
  return [
    `${p.title} · ${p.country || 'no country'} · ${r.total}${p.description ? ` · ${p.description}` : ''}`,
    ...p.amounts.map(a => `${a.costaccount}/${a.purchasetaxaccount} ${a.amount} at ${a.tax_percent}, BA ${a.deductibility_amount_percent}/${a.deductibility_tax_percent}`),
    ...r.notes.map(n => `asked: ${n}`),
  ]
}
const PAPER = 'Musterpapier – Dezember 2026 · AT · 60', FULL = '14/21 60.00 at 20.00, BA 100.00/100.00', NONE = '14/23 60.00 at 0.00, BA 100.00/100.00'
const MEAL = ['11/21 27.50 at 10.00, BA 50.00/100.00', '11/21 12.50 at 20.00, BA 50.00/100.00', '11/23 4.00 at 0.00, BA 50.00/100.00']
const UNREAD = 'asked: ⚠ Foto nicht gelesen — Steuersätze und Trinkgeld selbst prüfen'
const MISSING = ['not booked: Am Beleg fehlt noch etwas — bitte nochmals prüfen']

const CASES: [name: string, entry: ReceiptEntry, photo: BankLineHandRead, booked: string[]][] = [
  ['a meal: half of it, a line a rate, the tip at 0 %', lunch(), lunchPhoto(), ['Besprechungskosten - Anna Muster – Dezember 2026 · AT · 44', ...MEAL]],
  ['… with a long guest: the name shortened, never the month, and in full in the note', lunch({ with: 'Anna Muster-Beispielhuber und Ben Mustermann' }), lunchPhoto(),
    ['Besprechungskosten - A. Muster-Bei – Dezember 2026 · AT · 44 · Anna Muster-Beispielhuber und Ben Mustermann', ...MEAL]],
  ['… without a guest', lunch({ with: '' }), lunchPhoto(), MISSING],
  ['… or with a title of the owner’s own instead', lunch({ with: '', title: 'Kaffee mit Anna' }), lunchPhoto(), ['Kaffee mit Anna · AT · 44', ...MEAL]],
  ['… with a quarter as tip, as if „Bezahlt“ were the banknote handed over: asked', lunch({ tip: 10, paid: 50 }), lunchPhoto(),
    ['Besprechungskosten - Anna Muster – Dezember 2026 · AT · 50', ...MEAL.slice(0, 2), '11/23 10.00 at 0.00, BA 50.00/100.00', 'asked: 10,00 € Trinkgeld bei 40,00 € Rechnung? „Bezahlt“ heißt: Rückgeld schon abgezogen']],
  ['… with a fifth: not', lunch({ tip: 8, paid: 48 }), lunchPhoto(), ['Besprechungskosten - Anna Muster – Dezember 2026 · AT · 48', ...MEAL.slice(0, 2), '11/23 8.00 at 0.00, BA 50.00/100.00']],
  ['… nor for a coffee rounded up', lunch({ bill: 3.2, tip: 0.8, paid: 4, rates: all(20, 3.2) }), lunchPhoto({ bill: 3.2, vat_lines: [{ label: '', vat_percent: 20, amount_gross: 3.2 }] }),
    ['Besprechungskosten - Anna Muster – Dezember 2026 · AT · 4', '11/21 3.20 at 20.00, BA 50.00/100.00', '11/23 0.80 at 0.00, BA 50.00/100.00']],
  ['a shop', shop(), shopPhoto(), [PAPER, FULL]],
  ['… at two rates', shop({ bill: 30, rates: [...all(20, 20), ...all(10, 10)] }), shopPhoto({ bill: 30 }), ['Musterpapier – Dezember 2026 · AT · 30', '14/21 20.00 at 20.00, BA 100.00/100.00', '14/21 10.00 at 10.00, BA 100.00/100.00']],
  ['… without a rate', shop({ rates: null }), shopPhoto(), MISSING],
  ['… with a title of its own', shop({ title: 'Druckerpapier' }), shopPhoto(), ['Druckerpapier · AT · 60', FULL]],
  ['… at a rate the books lack', shop({ rates: all(4.9) }), shopPhoto(), ['not booked: „Vorsteuer Inland“ wird mit 20, 13 oder 10 % gebucht, nicht mit 4,9 % — USt-Satz ändern oder ein anderes Vorsteuerkonto wählen']],
  ['… on a Steuerkonto Bookamat doesn’t have', shop({ account: 'Bürobedarf' }), shopPhoto(), ['not booked: Steuerkonto „Bürobedarf“ gibt es in Bookamat 2026 nicht — bitte wählen']],
  ['another currency: the euros it cost, at 0 %', lunch({ currency: 'CZK', bill: null, tip: null, paid: 20.5, rates: null }), lunchPhoto({ country: 'CZ', bill: 500, vat_lines: [] }, { read: { ...read, currency: 'CZK', foreign_total: 500 } }),
    ['Besprechungskosten - Anna Muster – Dezember 2026 · CZ · 20.5', '11/23 20.50 at 0.00, BA 50.00/100.00']],
  ['from abroad in euros', shop({ rates: all(0) }), shopPhoto({ country: 'DE', vat_lines: [{ label: '', vat_percent: 19, amount_gross: 60 }] }), ['Musterpapier – Dezember 2026 · DE · 60', NONE]],
  ['… where the owner entered a rate: asked', shop(), shopPhoto({ country: 'DE' }), ['Musterpapier – Dezember 2026 · DE · 60', NONE, 'asked: Laut Foto aus dem Ausland — gebucht wird ohne Vorsteuer']],
  ['… by its UID alone', shop({ rates: all(0) }), shopPhoto({ country: null }, { read: { ...read, vatin: 'DE123456789' } }), ['Musterpapier – Dezember 2026 · no country · 60', NONE]],
  // Bookamat takes „Vorsteuer Inland“ from Austria only, and the phone has no field for the country
  ['an address abroad and an Austrian UID', shop(), shopPhoto({ country: 'DE' }, { read: { ...read, vatin: 'ATU87654321' } }), [PAPER, FULL]],
  ['private: nothing deducted', shop({ account: 'Privatentnahmen (allgemein)' }), shopPhoto(), [PAPER, '16/23 60.00 at 0.00, BA 0.00/0.00']],
  ['a rental car: no Vorsteuer', shop({ rental: true, rates: null, account: 'Reisekosten (Fahrtkosten)' }), shopPhoto({ car_cost: 'rental' }), [PAPER, '17/23 60.00 at 0.00, BA 100.00/100.00']],
  ['petrol for the own car', shop({ account: 'Reisekosten (Fahrtkosten)' }), shopPhoto({ car_cost: 'running' }), ['not booked: Kosten des eigenen Autos deckt das Kilometergeld']],
  ['a photo nobody read', shop(), lunchPhoto(null, { read: null }), ['Musterpapier – Dezember 2026 · no country · 60', FULL, UNREAD]],
  ['… as reading it failed', shop(), lunchPhoto(null, { read: null, unread: 'failed' }), ['Musterpapier – Dezember 2026 · no country · 60', FULL, UNREAD]],
  ['a card slip alone', shop({ rates: all(0) }), shopPhoto({ card_slip_only: true, vat_lines: [] }), [PAPER, NONE, 'asked: ⚠ Nur Kartenbeleg — bitte die Rechnung fotografieren']],
  ['a credit note', shop(), shopPhoto({}, { read: { ...read, document_type: 'credit_note' } }), [PAPER, FULL, 'asked: ⚠ Der hochgeladene Beleg ist eine Gutschrift — richtiger Beleg?']],
]
for (const [name, e, photo, booked] of CASES) test(name, () => assert.deepEqual(said(e, photo), booked))

test('something for the Anlagenverzeichnis: asked, with what is wrong about it', () => {
  const [head, line, ask] = said(shop({ bill: 1200, rates: all(20, 1200), account: 'Betriebs- und Geschäftsausstattung' }), shopPhoto({ bill: 1200 }))
  assert.deepEqual([head, line], ['Musterpapier – Dezember 2026 · AT · 1200', '18/21 1200.00 at 20.00, BA 0.00/100.00'])
  assert.match(ask, /^asked: ⚠ „Betriebs- und Geschäftsausstattung“ ist ein Anlagenkonto/)
})
test('a Steuerkonto the statement’s checks would change: the note asks for the other one, and it is booked on the one chosen', () => {
  const lists = { ...LISTS, cost_accounts: [...LISTS.cost_accounts, cost(19, 'Geringwertige WG (Betriebsausgabe)'), cost(20, 'Kilometergelder', { purchasetaxaccounts: [KEINE] })] } as BookamatAccounts
  assert.deepEqual(said(shop({ bill: 240, rates: all(20, 240), account: 'Betriebs- und Geschäftsausstattung' }), shopPhoto({ bill: 240 }), 44, lists), [
    'Musterpapier – Dezember 2026 · AT · 240', '18/21 240.00 at 20.00, BA 0.00/100.00',
    'asked: ⚠ „Betriebs- und Geschäftsausstattung“ ist ein Anlagenkonto (bookamat setzt dort nichts sofort ab) — Anschaffungskosten 200,00 €, bis 1.000 € sofort absetzbar: „Geringwertige WG (Betriebsausgabe)“ wählen. Verbrauchsmaterial oder Abo? Dann ein anderes Steuerkonto.',
  ])
  const [, line, ask] = said(shop({ rental: true, rates: null, account: 'Kilometergelder' }), shopPhoto({ car_cost: 'rental' }), 44, lists)
  assert.match(line, /^20\/23 60\.00 at 0\.00/)
  assert.match(ask, / Steuerkonto „Reisekosten \(Fahrtkosten\)“ wählen\.$/)
})
test('an account for the cash Bookamat doesn’t have: not booked', () => {
  assert.deepEqual([said(shop(), shopPhoto(), 99), said(shop(), shopPhoto(), 0)], [['not booked: Zahlungsmittelkonto #99 gibt es in 2026 nicht — neu wählen'], ['not booked: Zahlungsmittelkonto fehlt']])
})
