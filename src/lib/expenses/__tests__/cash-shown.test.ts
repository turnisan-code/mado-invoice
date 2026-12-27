// What the form shows against what „bar buchen“ posts: random readings, random hands of the owner, and for
// every form whose button is not grey the payload the server builds of its entry. Anything the owner did not
// see and is not asked about is a finding.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PhotoRead } from '@/types'
import type { BookamatAccounts } from '../types'
import { cashBooking } from '../cash-booking'
import { cents } from '../money'
import type { AccountChip, InboxPhoto } from '../receipt-data'
import { isMealAccount, parseReceiptEntry } from '../receipt-data'
import { accountChoices, chargedIn, edit, formView, offeredChips, payBy, pickRate, RATE_CHOICES, startForm, takeChip, toEntry, withReading, type FormState } from '../receipt-form'
import { setExpenseOwner } from '../owner'
import { isPrivateAccountName } from '../ai-answer'
import { isForeignCurrency } from '../vat-origin'

const [SEED, N] = [Number(process.env.SEED ?? 1), Number(process.env.WALKS ?? 10_000)]
const rng = (seed: number) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const VST = { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '13.00', '10.00', '4.90'] }
const KEINE = { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] }
const acc = (id: number, name: string, more: object = {}) => ({ id, name, group: '2', purchasetaxaccounts: [VST, KEINE], deductibility_tax_percent: null, deductibility_amount_percent: null, inventory: false, ...more })
const lists = {
  year: 2026,
  cost_accounts: [
    acc(11, 'Besprechungskosten'), acc(14, 'Büromaterial'), acc(15, 'Geringwertige WG (Betriebsausgabe)'),
    acc(16, 'Betriebs- und Geschäftsausstattung', { inventory: true, deductibility_amount_percent: '0.00' }),
    acc(17, 'Sozialversicherung', { deductibility_tax_percent: '0.00', deductibility_amount_percent: '100.00', purchasetaxaccounts: [KEINE] }),
    acc(18, 'Fahrtkosten'), acc(19, 'Fachliteratur'), acc(20, 'Reisekosten Ausland', { purchasetaxaccounts: [KEINE] }),
    acc(22, 'Privatentnahmen', { deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00', purchasetaxaccounts: [KEINE] }),
    acc(24, 'Telefon'), acc(25, 'Telefon'),
  ],
  revenue_accounts: [], purchasetax_accounts: [VST, KEINE], vat_accounts: [], bank_accounts: [{ id: 41, name: 'Geschäftskonto' }, { id: 44, name: 'Barzahlung' }],
} as unknown as BookamatAccounts

setExpenseOwner({ ownName: 'Konrad Testmann', ownVatin: 'ATU12345675' } as never)
const found: Record<string, { n: number; first: string }> = {}
const note = (what: string, example: object | string) => { const f = (found[what] ??= { n: 0, first: typeof example === 'string' ? example : JSON.stringify(example) }); f.n++ }

test(`shown is booked: ${N} forms from seed ${SEED}`, () => {
  let taps = 0, booked = 0
  for (let k = 0; k < N; k++) {
    const r = rng(SEED * 1_000_003 + k)
    const pick = <T>(...a: T[]): T => a[Math.floor(r() * a.length)]
    const p = (chance: number) => r() < chance
    const money = (max = 200) => Math.round((0.5 + r() * max) * 100) / 100
    // ─── The reading
    const restaurant = p(0.45)
    const foreign = p(0.08)
    const bill = p(0.05) ? null : money()
    const rate = () => (p(0.06) ? pick(19, 7, 22, 5) : pick(20, 20, 10, 10, 13, 4.9, 0))
    const parts = p(0.1) ? 0 : pick(1, 1, 2, 3)
    let left = cents(bill ?? money())
    const vat_lines: PhotoRead['vat_lines'] = []
    for (let i = 0; i < parts; i++) {
      const amount = i === parts - 1 ? left : Math.round(left * r())
      left -= amount
      vat_lines.push({ label: pick('', 'Speisen', 'Getränke', 'Papier'), vat_percent: rate(), amount_gross: (amount + (p(0.08) ? pick(-300, 200, 1, 2, -1) : 0)) / 100 })
    }
    if (p(0.04)) vat_lines.push({ label: 'Rabatt', vat_percent: vat_lines[0]?.vat_percent ?? 20, amount_gross: -money(3) })
    const tip = p(0.15) ? money(12) : null
    const paid_total = p(0.2) && bill != null ? (p(0.6) ? (cents(bill) + cents(tip ?? money(8))) / 100 : bill) : null
    const none = p(0.06)
    const chips: AccountChip[] = []
    if (p(0.35)) { const a = pick(...lists.cost_accounts); chips.push({ account: p(0.1) ? 'Gibt es nicht' : a.name, ba_amount: pick(100, 100, 50, 80), ba_tax: pick(100, 100, 80), from: 'rule', title: pick('Schreibwaren 12/2026', 'Telefon Dezember 2026', undefined as never) }) }
    if (p(0.3)) chips.push({ account: pick('Büromaterial', 'Fachliteratur', 'Fahrtkosten'), ba_amount: 100, ba_tax: 100, from: 'earlier' })
    const sha256 = 'a'.repeat(64)
    const item: InboxPhoto = {
      path: 'inbox/0000000000000001-foto-karte.jpg', name: 'Foto', added: '2026-12-26T10:00:00Z', sha256, data: null, chips, unread: none ? 'failed' : null,
      read: none ? null : { amount: bill, amount_due: null, currency: foreign ? pick('USD', 'CHF', 'GBP') : pick('EUR', 'EUR', null as never), foreign_total: foreign ? money() : null, invoice_number: null,
        date: p(0.06) ? null as never : pick('2026-12-20', '2026-11-30', '2026-12-26', '2026-01-02'), vatin: pick(null, null, 'ATU12345678', 'DE123456789'), document_type: pick('receipt', 'invoice', 'other', 'credit_note') } as never,
      photo: none ? null : { merchant: p(0.08) ? null : pick('Musterwirt', 'Musterpapier', 'Café Beispiel am langen Platz der Republik und mehr'), country: pick('AT', 'AT', 'AT', null, null, 'DE', 'US'), is_restaurant: restaurant,
        car_cost: p(0.06) ? pick('running', 'rental') : null, bill: foreign ? null : bill, tip: foreign ? null : tip, paid_total: foreign ? null : paid_total, cash_given: null, change: null, payment_words: pick('Bar', null), card_slip_only: p(0.03), vat_lines, vat_unread: p(0.05) } as PhotoRead,
    }
    // ─── The owner
    let now = Date.parse('2026-12-26T12:00:00Z')
    let s: FormState = p(0.2) ? startForm({ ...item, read: null, photo: null, unread: null }, now) : startForm(item, now)
    if (p(0.3)) s = edit(s, 'with', pick('Anna Muster', 'Anna Muster und Berta Beispiel'))
    if (s.seenAt == null && !none) s = withReading(s, item, now)
    now += 5000
    s = payBy(s, true)
    const acts: ((f: FormState) => FormState)[] = [
      f => edit(f, 'bill', p(0.1) ? null : money()), f => edit(f, 'tip', p(0.2) ? null : money(15)), f => edit(f, 'paid', p(0.2) ? null : f.values.bill != null && p(0.8) ? (cents(f.values.bill) + Math.round(r() * 900)) / 100 : money()),
      f => pickRate(f, pick(...RATE_CHOICES)), f => (f.values.rates?.length ? edit(f, 'rates', f.values.rates.map((x, i) => (i === 0 ? { ...x, gross: p(0.2) ? 0 : money() } : x))) : f),
      f => edit(f, 'with', pick('', 'Anna Muster', 'Clara Beispiel')), f => edit(f, 'title', pick('', 'Eigener Titel', 'x'.repeat(50), '   ')), f => edit(f, 'merchant', pick(null, 'Neuer Händler')),
      f => edit(f, 'date', pick(null, '2026-12-01', '2026-10-31', '2026-12-26')), f => edit(f, 'ba_amount', pick(0, 50, 80, 100)), f => edit(f, 'ba_tax', pick(0, 50, 100)), f => (item.photo?.car_cost ? edit(f, 'rental', !f.values.rental) : f),
      f => { const o = offeredChips(f, item); return o.length ? takeChip(f, pick(...o).chip) : f }, f => { const a = pick(...accountChoices(lists)); return takeChip(f, { ...a, from: 'earlier' }) },
      f => payBy(payBy(f, false), true), f => (f.tipOffer != null ? edit(f, 'tip', f.tipOffer) : f),
    ]
    for (let n = Math.floor(r() * 4); n > 0; n--) s = pick(...acts)(s)
    // What the form asks for, given
    for (let n = 0; n < 8; n++) {
      const v = formView(s, item, false, now)
      if (v.canConfirm) break
      const why = v.problems[0]
      if (!why) break
      s = why === 'date' || why === 'future' ? edit(s, 'date', '2026-12-20') : why === 'total' ? edit(s, 'bill', money()) : why === 'rate' ? pickRate(s, pick(20, 10, 0))
        : why === 'sum' ? (p(0.5) ? edit(s, 'paid', null) : pickRate({ ...s, pick: null, values: { ...s.values, rates: [] } }, 20))
        : why === 'euros' ? edit(s, 'paid', money()) : why === 'account' ? takeChip(s, p(0.6) ? { account: 'Büromaterial', ba_amount: 100, ba_tax: 100, from: 'earlier' } : { ...pick(...accountChoices(lists)), from: 'earlier' })
        : why === 'with' ? edit(s, 'with', 'Anna Muster') : edit(s, 'merchant', 'Musterpapier')
    }
    const view = formView(s, item, false, now)
    if (!view.canConfirm) { note(`grey: ${view.mode} ${view.problems.join(',')}`, `seed ${SEED}+${k}`); continue }
    taps++
    // ─── The tap
    const entry = toEntry(s, true)
    const parsed = parseReceiptEntry(JSON.parse(JSON.stringify(entry)))
    if (!parsed) { note('the server does not take the entry (400)', { k, entry }); continue }
    const hand = { path: 'cash/x.jpg', via: 'upload' as const, at: '', sha256, pages: null, text: null, read: item.read, unread: item.unread, photo: item.photo }
    // Neither is shown for a rental car (0 %) nor for a bill in another currency (its euros only)
    const bare = s.values.rental || isForeignCurrency(s.values.currency)
    const shown = { total: chargedIn(s), title: view.title?.title ?? '', account: s.values.account, ba: [s.values.ba_amount, s.values.ba_tax], rates: bare ? null : s.values.rates, tip: bare ? null : s.values.tip, mode: view.mode }
    let out: ReturnType<typeof cashBooking>
    try { out = cashBooking({ ...parsed, at: '2026-12-26T10:00:00.000Z' }, hand as never, lists, 44) } catch (err) { note(`throws: ${String(err)}`, { k, entry }); continue }
    if ('refused' in out) { note(`refused: ${out.refused}`, { k, shown, photo: { ...item.photo, vat_lines }, entry }); continue }
    booked++
    for (const n of out.notes) note(`asked: ${n.replace(/\d[\d.,]*/g, 'N').replace(/„[^“]*“/g, '„X“')}`, { k, n })
    const { payload } = out
    const sum = payload.amounts.reduce((t, a) => t + cents(Number(a.amount)), 0)
    const ex = () => ({ k, shown, entry, payload, notes: (out as { notes: string[] }).notes })
    const told = `${isPrivateAccountName(shown.account) ? ' [private account]' : ''}${out.notes.length ? ' (something was asked)' : ''}`
    if (sum !== cents(shown.total ?? 0)) note(`TOTAL: other than on the button${told}`, ex())
    if (payload.amounts.some(a => a.bankaccount !== 44)) note('KASSA: other account', ex())
    if (payload.date !== s.values.date) note('DATE: other than shown', ex())
    if (payload.date_invoice !== s.values.date) note('DATE_INVOICE: other than shown', ex())
    if (payload.title !== shown.title) note(`TITLE: other than shown${told}`, ex())
    const id = lists.cost_accounts.find(a => a.name.toLowerCase() === shown.account.trim().toLowerCase())?.id
    if (payload.amounts.some(a => a.costaccount !== id)) note(`ACCOUNT: other than shown${told}`, ex())
    // One amount per rate, and the tip on a line of its own without Vorsteuer
    const by = (rows: { percent: number; amount: number }[]) => { const m = new Map<number, number>(); for (const x of rows) m.set(x.percent, (m.get(x.percent) ?? 0) + cents(x.amount)); return m }
    const charged = cents(shown.total ?? 0)
    const plain = view.mode === 'foreign' || view.mode === 'slip' || bare
    const wanted = by([...(plain && !shown.rates?.some(x => x.percent > 0) ? [{ percent: 0, amount: charged / 100 }] : [...(shown.rates ?? []).filter(x => cents(x.gross) !== 0).map(x => ({ percent: x.percent, amount: x.gross })), ...(charged - (shown.rates ?? []).reduce((t, x) => t + cents(x.gross), 0) > 2 ? [{ percent: 0, amount: (charged - (shown.rates ?? []).reduce((t, x) => t + cents(x.gross), 0)) / 100 }] : [])])])
    const got = by(payload.amounts.map(a => ({ percent: Number(a.tax_percent), amount: Number(a.amount) })))
    const off = [...new Set([...wanted.keys(), ...got.keys()])].filter(x => Math.abs((wanted.get(x) ?? 0) - (got.get(x) ?? 0)) > 3)
    if (off.length) note(`RATES: other than shown, ${view.mode}${told}`, ex())
    for (const a of payload.amounts) {
      const taxed = Number(a.tax_percent) > 0
      if (taxed !== (a.purchasetaxaccount === 21)) note(`TAX ACCOUNT: ${a.tax_percent} on ${a.purchasetaxaccount}`, ex())
      if (Number(a.deductibility_amount_percent) !== shown.ba[0]) note(`BA AMOUNT: ${isMealAccount(shown.account) ? 'meal' : 'other'}, other than in the form${told}`, ex())
      if (Number(a.deductibility_tax_percent) !== shown.ba[1]) note(`BA TAX: other than in the form${told}`, ex())
    }
    if (payload.amounts.some(a => !(Number(a.amount) > 0))) note('AMOUNT: a line of nothing or less', ex())
    if (payload.country && payload.country !== 'AT') note(`COUNTRY ${payload.country} sent, not in the form${told}`, ex())
    if (payload.country && payload.country !== 'AT' && payload.amounts.some(a => a.purchasetaxaccount === 21)) note(`COUNTRY ${payload.country} with „Vorsteuer Inland“${told}`, ex())
    if (payload.vatin) note(`UID sent, not in the form${told}`, ex())
    if (payload.description) note(`DESCRIPTION sent, not in the form${told}`, ex())
    if (shown.title.length > 50 || !shown.title) note('TITLE: none or too long', ex())
  }
  console.log(`${taps} taps, ${booked} bookable`)
  for (const [what, { n, first }] of Object.entries(found).sort((a, b) => a[0].localeCompare(b[0]))) console.log(`${String(n).padStart(6)}  ${what}\n        ${process.env.LOG ? first : first.slice(0, 260)}`)
  assert.ok(taps > N / 3)
  // What must never be: another sum, day, title, account or Kassa than on the screen; other rates without a
  // word, but on a private account; a country Bookamat does not take the Vorsteuer of
  const never = Object.keys(found).filter(k => /^(TOTAL|KASSA|DATE|TITLE|ACCOUNT|TAX ACCOUNT|AMOUNT|throws|the server does not)|with „Vorsteuer Inland“/.test(k)
    || (/^RATES/.test(k) && !/was asked|private account/.test(k)))
  assert.deepEqual(never, [])
})
