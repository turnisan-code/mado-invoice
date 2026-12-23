import './owner'
// D23: PDFs dropped on „Kontoauszug“ (lib/expenses/drop-match.ts): which debit a dropped PDF
// belongs to — attached only by an Amazon order number or the bank text's invoice number on it
// AND the debit's amount, never by the amount alone, never past a sibling that has a Beleg —,
// several invoices of one debit, the files the page takes and the inbox's paths. Made-up orders
// (303-1111111-2222222 …), invoice numbers 910000000xxx, „Muster …“ names and IBANs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { transactionOfCells } from '../csv-parser'
import { rowLabel, type ReceiptRead } from '../receipt-match'
import { dropFiles, inboxName, inboxPath, inboxPdfs, isCardPhoto, matchDrop, partsOf, storedName, CARD_PHOTO_NAME, INBOX_PAGE, type DropCandidate, type DropLineState, type DropResponse } from '../drop-match'
import { de } from '@/lib/i18n/de'
import { en } from '@/lib/i18n/en'
import { DROP_MAX_FILES, PDF_MAX_BYTES } from '../limits'
import type { EasybankTransaction } from '../types'

const OWN = 'AT611904300234573201'
const ORDER_A = '303-1111111-2222222'
const ORDER_B = '303-3333333-4444444'
const tx = (text: string, amount: number, date = '16.07.2026'): EasybankTransaction => {
  const t = transactionOfCells([OWN, text, date, date, (-amount).toFixed(2).replace('.', ','), 'EUR'])
  assert.ok(t, text)
  return t
}
const amazon = (order: string, amount: number, date?: string) => tx(`${order} AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685|AMAZON PAYMENTS EUROPE S.C.A`, amount, date)
const TELEKOM = tx('Abbuchung SEPA-Lastschrift OG/900002030|BKAUATWWXXX AT000000000000000020 Muster Telekom GmbH|Rechnung 910000000123 vom 10.07.2026', 23.45)
const SOFTWARE = tx('Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Software GmbH|Abo Juli 2026', 49.9)

let n = 0
const line = (t: EasybankTransaction, state: DropLineState = 'free'): DropCandidate =>
  ({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, tx: t, label: rowLabel(t), state })
const read = (o: Partial<ReceiptRead> = {}): ReceiptRead =>
  ({ amount: null, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-07-14', vatin: null, document_type: 'invoice', ...o })
const doc = (text: string | null, r: ReceiptRead | null, fileName = 'Rechnung.pdf') => ({ fileName, text, read: r })

describe('matchDrop — the debit a dropped PDF belongs to (D23)', () => {
  test('the order on it and the debit’s amount: attached by its order; „Invoice # DE-<order>-…“ counts as the order', () => {
    const a = line(amazon(ORDER_A, 95.4))
    const b = line(amazon(ORDER_B, 95.4))
    const lines = [line(SOFTWARE), b, a]
    assert.deepEqual(matchDrop(doc(`Bestellnummer ${ORDER_A} Gesamt 95,40 €`, read({ amount: 95.4 })), lines), { kind: 'attach', lineId: a.id, on: 'order' })
    assert.deepEqual(matchDrop(doc('Invoice # DE-30311111112222222-2026-1234 Total 95,40 €', read({ amount: 95.4, invoice_number: 'DE-30311111112222222-2026-1234' })), lines),
      { kind: 'attach', lineId: a.id, on: 'order' })
    // in the file name only (a scan whose text says nothing)
    assert.deepEqual(matchDrop(doc(null, read({ amount: 95.4 }), `Rechnung_${ORDER_B}.pdf`), lines), { kind: 'attach', lineId: b.id, on: 'order' })
  })
  test('the bank text’s invoice number and the amount: attached by the invoice number', () => {
    const t = line(TELEKOM)
    assert.deepEqual(matchDrop(doc('Muster Telekom Rechnung 910000000123 Gesamt 23,45', read({ amount: 23.45 })), [line(SOFTWARE), t]), { kind: 'attach', lineId: t.id, on: 'invoice' })
    assert.deepEqual(matchDrop(doc(null, read({ amount: 23.45, invoice_number: 'RE-910000000123' })), [t]), { kind: 'attach', lineId: t.id, on: 'invoice' })
  })
  test('the order, not the amount: „amount“ with that debit; never another debit of that amount', () => {
    const a = line(amazon(ORDER_A, 95.4))
    const other = line(amazon(ORDER_B, 30))
    const out = matchDrop(doc(`Bestellnummer ${ORDER_A}`, read({ amount: 30 })), [a, other])
    assert.equal(out.kind, 'open')
    assert.deepEqual(out.kind === 'open' && [out.reason, out.suggestions.map(s => [s.lineId, s.why, s.amount])], ['amount', [[a.id, 'order', 95.4]]])
  })
  test('another line’s order with this line’s amount: never this line', () => {
    const a = line(amazon(ORDER_A, 95.4))
    const b = line(amazon(ORDER_B, 30))
    const out = matchDrop(doc(`Bestellnummer ${ORDER_B}`, read({ amount: 95.4 })), [a, b])
    assert.ok(out.kind === 'open' && out.suggestions.every(s => s.lineId !== a.id), JSON.stringify(out))
  })
  test('two debits with the order and the amount: „ambiguous“ — also when the sibling has a Beleg already (never attached past it)', () => {
    const a1 = line(amazon(ORDER_A, 40, '16.07.2026'))
    const a2 = line(amazon(ORDER_A, 40, '18.07.2026'))
    const both = matchDrop(doc(`Order ${ORDER_A}`, read({ amount: 40, date: '2026-07-18' })), [a1, a2])
    assert.deepEqual(both.kind === 'open' && [both.reason, both.suggestions.map(s => s.lineId)], ['ambiguous', [a2.id, a1.id]])
    const withBeleg = line(amazon(ORDER_A, 40), 'has_receipt')
    const free = line(amazon(ORDER_A, 40))
    const out = matchDrop(doc(`Order ${ORDER_A}`, read({ amount: 40 })), [withBeleg, free])
    assert.equal(out.kind, 'open')
    assert.deepEqual(out.kind === 'open' && [out.reason, out.suggestions.map(s => s.lineId)], ['ambiguous', [free.id]])
    // a sibling with a Beleg and another amount: no doubt, attached
    const other = line(amazon(ORDER_A, 12), 'has_receipt')
    assert.deepEqual(matchDrop(doc(`Order ${ORDER_A}`, read({ amount: 40 })), [other, free]), { kind: 'attach', lineId: free.id, on: 'order' })
  })
  test('the only debit it names has its Beleg, or is booked: „taken“, said — never „no_match“, never another debit', () => {
    const has = line(amazon(ORDER_A, 95.4), 'has_receipt')
    const spare = line(SOFTWARE)
    spare.tx = { ...spare.tx, amount: 95.4 }
    const out = matchDrop(doc(`Bestellnummer ${ORDER_A}`, read({ amount: 95.4 })), [has, spare])
    assert.deepEqual(out, { kind: 'open', reason: 'taken', suggestions: [], taken: { label: has.label, state: 'has_receipt' } })
    const booked = line(amazon(ORDER_A, 95.4), 'booked')
    const b = matchDrop(doc(`Bestellnummer ${ORDER_A}`, read({ amount: 95.4 })), [booked, spare])
    assert.deepEqual(b.kind === 'open' && [b.reason, b.taken], ['taken', { label: booked.label, state: 'booked' }])
    // its amount not the debit's either: still the line it names
    const c = matchDrop(doc(`Bestellnummer ${ORDER_A}`, read({ amount: 3 })), [booked])
    assert.deepEqual(c.kind === 'open' && [c.reason, c.taken?.state], ['taken', 'booked'])
  })
  test('the amount alone: offered („only_amount“, „ambiguous“), never attached; none: „no_match“', () => {
    const s = line(SOFTWARE)
    const one = matchDrop(doc('Muster Software Rechnung Gesamt 49,90', read({ amount: 49.9 })), [s, line(TELEKOM)])
    assert.deepEqual(one, { kind: 'open', reason: 'only_amount', suggestions: [{ lineId: s.id, label: s.label, why: 'amount', amount: 49.9 }] })
    const s2 = line(tx('Abbuchung SEPA-Lastschrift OG/900002032|BKAUATWWXXX AT000000000000000022 Muster Cloud GmbH|Abo Juli 2026', 49.9))
    const two = matchDrop(doc(null, read({ amount: 49.9 })), [s, s2])
    assert.deepEqual(two.kind === 'open' && [two.reason, two.suggestions.length], ['ambiguous', 2])
    // a debit with a Beleg is never offered by its amount
    assert.deepEqual(matchDrop(doc(null, read({ amount: 49.9 })), [line(SOFTWARE, 'has_receipt')]), { kind: 'open', reason: 'no_match', suggestions: [] })
    assert.deepEqual(matchDrop(doc(null, read({ amount: 1.23 })), [s]), { kind: 'open', reason: 'no_match', suggestions: [] })
  })
  test('a credit note, an order confirmation, nothing read: never attached, said', () => {
    const a = line(amazon(ORDER_A, 95.4))
    const text = `Bestellnummer ${ORDER_A} Gesamt 95,40 €`
    assert.deepEqual(matchDrop(doc(text, read({ amount: 95.4, document_type: 'credit_note' })), [a]), { kind: 'open', reason: 'credit_note', suggestions: [] })
    assert.deepEqual(matchDrop(doc(text, read({ amount: -95.4 })), [a]), { kind: 'open', reason: 'credit_note', suggestions: [] })
    const conf = matchDrop(doc(text, read({ amount: 95.4, document_type: 'order_confirmation' })), [a])
    assert.deepEqual(conf.kind === 'open' && [conf.reason, conf.suggestions.map(s => s.lineId)], ['not_invoice', [a.id]])
    const unread = matchDrop(doc(text, null), [a])
    assert.deepEqual(unread.kind === 'open' && [unread.reason, unread.suggestions.map(s => s.lineId)], ['unreadable', [a.id]])
  })
  test('Job 2: number and amount of a debit it was removed from: „removed“, offered, not attached; any other debit as before', () => {
    const a = line(amazon(ORDER_A, 95.4))
    const b = line(amazon(ORDER_B, 30))
    const removed = (text: string, amount: number, notLines: string[]) => matchDrop({ ...doc(text, read({ amount })), notLines }, [a, b])
    assert.deepEqual(removed(`Bestellnummer ${ORDER_A}`, 95.4, [b.id, a.id]), { kind: 'open', reason: 'removed', suggestions: [{ lineId: a.id, label: a.label, why: 'order', amount: 95.4 }] })
    assert.deepEqual(removed(`Bestellnummer ${ORDER_A}`, 95.4, [b.id]), { kind: 'attach', lineId: a.id, on: 'order' })
    // it has another Beleg by now: said as for any PDF
    const has = line(amazon(ORDER_A, 95.4), 'has_receipt')
    const out = matchDrop({ ...doc(`Bestellnummer ${ORDER_A}`, read({ amount: 95.4 })), notLines: [has.id] }, [has])
    assert.equal(out.kind === 'open' && out.reason, 'taken')
  })
  test('suggestions: nearest the date read first, at most 5', () => {
    const days = ['01', '05', '10', '15', '20', '25', '28'].map(d => line(tx(`Abbuchung SEPA-Lastschrift OG/9000020${d}|BKAUATWWXXX AT0000000000000000${d} Muster Shop ${d} GmbH|Kauf`, 10, `${d}.07.2026`)))
    const out = matchDrop(doc(null, read({ amount: 10, date: '2026-07-14' })), days)
    assert.deepEqual(out.kind === 'open' && out.suggestions.map(s => s.label.slice(0, 2)), ['15', '10', '20', '05', '25'])
  })
})

describe('partsOf — several invoices for one debit (D23)', () => {
  const debit = line(amazon(ORDER_A, 95.4))
  const part = (amount: number, currency = 'EUR'): DropResponse => ({
    status: 'open', reason: 'amount', read: { amount, currency, date: '2026-07-14', invoice_number: null },
    suggestions: [{ lineId: debit.id, label: debit.label, why: 'order', amount: 95.4 }],
  })
  test('2 + 1 invoices whose euro totals add up to the debit (within 2 cents): each a part of it', () => {
    const results: (DropResponse | null)[] = [part(50), { status: 'attached', line_id: 'x', label: 'x', on: 'order' }, part(30.4), null, part(15.01)]
    assert.deepEqual([...partsOf(results).entries()], [[0, { label: debit.label, count: 3 }], [2, { label: debit.label, count: 3 }], [4, { label: debit.label, count: 3 }]])
  })
  test('none when they do not add up, when one is in another currency, or when only one is left', () => {
    assert.equal(partsOf([part(50), part(30)]).size, 0)
    assert.equal(partsOf([part(50), part(45.4, 'USD')]).size, 0)
    assert.equal(partsOf([part(95.4)]).size, 0)
  })
})

describe('the files the page takes, and the inbox (D23)', () => {
  const f = (name: string, type: string, size = 1000) => ({ name, type, size })
  test('PDFs by type or name up to 10 MB, a larger one refused; photos (JPEG, PNG) of any size, no other image; more than 30: none taken', () => {
    const out = dropFiles([
      f('a.pdf', ''), f('b', 'application/pdf'), f('big.pdf', 'application/pdf', PDF_MAX_BYTES + 1), f('max.PDF', '', PDF_MAX_BYTES),
      f('Foto', 'image/jpeg'), f('IMG_1.JPG', ''), f('c.jpeg', ''), f('d', 'image/png'), f('e.png', '', PDF_MAX_BYTES + 1), f('g.gif', 'image/gif'), f('h.heic', 'image/heic'), f('i.txt', 'text/plain'),
    ])
    assert.deepEqual([out.take.map(x => x.name), out.refused, out.tooMany], [
      ['a.pdf', 'b', 'max.PDF', 'Foto', 'IMG_1.JPG', 'c.jpeg', 'd', 'e.png'],
      [{ name: 'big.pdf', reason: 'too_large' }, ...['g.gif', 'h.heic', 'i.txt'].map(name => ({ name, reason: 'not_pdf' }))], false,
    ])
    const many = Array.from({ length: DROP_MAX_FILES }, (_, i) => f(`${i}.pdf`, 'application/pdf'))
    assert.equal(dropFiles(many).take.length, DROP_MAX_FILES)
    assert.deepEqual(dropFiles([...many, f('one-more.pdf', 'application/pdf')]), { take: [], refused: [], tooMany: true })
  })
  test('a place of its own in the inbox, its name as stored; never a name of dots or a sidecar’s', () => {
    assert.equal(inboxPath('Rechnung 05/2026.pdf', '0123456789abcdef'), 'inbox/0123456789abcdef-Rechnung_05_2026.pdf')
    assert.equal(inboxName('inbox/0123456789abcdef-Rechnung_05_2026.pdf'), 'Rechnung_05_2026.pdf')
    assert.equal(inboxPath('..', '0123456789abcdef'), 'inbox/0123456789abcdef-beleg.pdf')
    assert.equal(inboxPath('x.read.json', '0123456789abcdef'), 'inbox/0123456789abcdef-beleg.pdf')
    assert.equal(inboxPath('x.DATA.json', '0123456789abcdef'), 'inbox/0123456789abcdef-beleg.pdf')
    assert.equal(storedName('Rechnung 05/2026 (Kopie).pdf'), 'Rechnung_05_2026_Kopie_.pdf')
  })
})

describe('D23 review: the inbox listed page by page — its reads take a place each', () => {
  const pdf = (k: number) => `${k.toString(16).padStart(16, '0')}-Rechnung-${k}.pdf`
  test('60 PDFs left with their 60 reads, and what travels with some: two pages, all 60 listed, no sidecar', async () => {
    const objects = Array.from({ length: 60 }, (_, k) => [{ name: pdf(k) }, ...(k < 9 ? [{ name: `${pdf(k)}.data.json` }] : []), { name: `${pdf(k)}.read.json` }]).flat()
    const offsets: number[] = []
    const paths = await inboxPdfs(async offset => { offsets.push(offset); return objects.slice(offset, offset + INBOX_PAGE) })
    assert.deepEqual(offsets, [0, INBOX_PAGE])
    assert.deepEqual(paths, Array.from({ length: 60 }, (_, k) => `inbox/${pdf(k)}`))
  })
  test('a page that cannot be read: null; at most the pages asked for', async () => {
    assert.equal(await inboxPdfs(async offset => (offset ? null : Array.from({ length: INBOX_PAGE }, (_, k) => ({ name: pdf(k) })))), null)
    let calls = 0
    const full = await inboxPdfs(async () => { calls++; return Array.from({ length: INBOX_PAGE }, (_, k) => ({ name: pdf(k) })) }, 3)
    assert.deepEqual([calls, full?.length], [3, 3 * INBOX_PAGE])
  })
})

describe('D23 review: a debit named by its bank text’s invoice number is said so — no „Bestellnr.“', () => {
  test('the invoice number without the amount, or on a booked line: the texts name no order number', () => {
    const t = line(TELEKOM)
    const out = matchDrop(doc('Muster Telekom Rechnung 910000000123 Gesamt 30,00', read({ amount: 30 })), [t])
    assert.deepEqual(out.kind === 'open' && [out.reason, out.suggestions.map(x => x.why)], ['amount', ['invoice']])
    const booked = matchDrop(doc('Muster Telekom Rechnung 910000000123 Gesamt 23,45', read({ amount: 23.45 })), [line(TELEKOM, 'booked')])
    assert.deepEqual(booked.kind === 'open' && [booked.reason, booked.taken?.state], ['taken', 'booked'])
    for (const [lang, r] of [['de', de.expenses.drop.reason], ['en', en.expenses.drop.reason]] as const) {
      assert.match(r.amount, lang === 'de' ? /Rechnungsnr\./ : /invoice number/, lang)
      for (const text of [r.taken.hasReceipt, r.taken.booked, r.taken.skipped]) assert.doesNotMatch(text, /Bestellnr\.|order number/, `${lang}: ${text}`)
    }
  })
  test('„taken“ with a Beleg on the line: the text points to „Erneut zuordnen“, the button the row shows', () => {
    assert.match(de.expenses.drop.reason.taken.hasReceipt, /dann „Erneut zuordnen“\)$/)
    assert.match(en.expenses.drop.reason.taken.hasReceipt, /then “Assign again”\)$/)
    assert.equal(de.expenses.drop.retryAll, 'Erneut zuordnen')
    assert.equal(en.expenses.drop.retryAll, 'Assign again')
  })
})

test('a card receipt photographed under „Belege“ is known by its name in the inbox and on the line', () => {
  const p = inboxPath(CARD_PHOTO_NAME, '0123456789abcdef')
  assert.ok(isCardPhoto(p), p)
  assert.ok(isCardPhoto('11111111-1111-4111-8111-111111111111/hand-0000aaaa-foto-karte.jpg'))
  for (const other of ['inbox/0123456789abcdef-Rechnung.pdf', 'inbox/0123456789abcdef-foto.jpg', 'inbox/0123456789abcdef-foto-karte.jpg.data.json', 'inbox/0123456789abcdef-foto-karte.pdf']) assert.ok(!isCardPhoto(other), other)
})
