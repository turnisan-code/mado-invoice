import './owner'
// Where each line of the „Kontoauszug“ stands (lib/expenses/line-place.ts, the redesign): its
// group („Braucht dich“, „Bereit zum Buchen“, „Erledigt“), chip and collapsed hint for each row of
// the spec's table (§3.1), the open row's „Zu tun“ items, the „Erledigt“ okay lines, the ⚠ marker
// of a „Bereit“ row, the summary, the order and pinning of the rows and the groups of the
// Ergebnis card — over real lines through the real lineOnPage. Made-up accounts, names, IBANs,
// Bookamat ids and dates only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { lineRow } from '../lines'
import { vendorsOf } from '../rules'
import { heldForPhoto, lineOnPage } from '../line-state'
import { aiInputsHash, lineAiInputs, AI_UNREADABLE_NOTE, HAND_RECEIPT_AI_NOTE } from '../ai-answer'
import { RECEIPT_NO_TEXT_NOTE } from '../receipt-match'
import { LINE_TEXT, type LineResult } from '../book'
import {
  bookedRange, booksHere, currencyGate, doneGroupOf, foundText, groupCorrections, groupFailures, holdPlaces, lineCurrency, needsOf, nextInGroup, okayOf, placeOf, problemField,
  resultHead, reviewKey, rowReason, samePins, say, shortProblem, sortPlaces, summaryOf, UNSETTLED_CODES, warnNotes,
  type Pin, type Place, type PlaceCtx, type PlaceLine, type ProblemCode, type Text, type TodoItem,
} from '../line-place'
import { UNSETTLED_CODES as MCP_UNSETTLED } from '@/lib/mcp/actions/book-expenses'
import { getDict, makeT, type DictKey, type UiLang } from '@/lib/i18n'
import type { LineView } from '../statement'
import type { BookingProblem } from '../booking-validation'
import type { BookamatAccounts, DuplicateInfo, MatchedIncomeTransaction, MatchedTransaction } from '../types'
import type { BankLine, BankLineAiAnswer, BankLinePending, BankLineReceiptSearch, BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-12-09T08:00:00Z'
const LATER = '2026-12-09T09:00:00Z'
const SWITCH = '2026-11-10'
const VST = { id: 21, name: 'Vorsteuer Inland' }
const KEINE = { id: 23, name: 'Keine Vorsteuer' }
const IGL = { id: 24, name: 'IG Erwerb von Leistungen' }
const UST = { id: 25, name: 'Umsatzsteuer Inland' }
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [{ id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [VST, IGL, KEINE] }, { id: 20, name: 'Büromaterial', purchasetaxaccounts: [VST, KEINE] }],
  revenue_accounts: [{ id: 31, name: 'Erlöse', purchasetaxaccounts: [UST] }],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
    { id: 24, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00', '13.00', '10.00'] },
    { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00', '10.00', '13.00'] },
  ],
  bank_accounts: [{ id: 41, name: 'Geschäftskonto', iban: OWN }],
}
const HAND_BELEG = '11111111-1111-4111-8111-111111111111/hand-0000aaaa-Beleg.pdf'
const BELEG = '11111111-1111-4111-8111-111111111111/beleg-0000bbbb.pdf'

let n = 0
const bankLine = (text: string, o: Partial<BankLine> = {}, amount = -12.5, date = '03.12.2026'): BankLine => ({
  id: `l-${++n}`, line_key: `k-${n}`, cells: [OWN, text, date, date, amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: OWN, booked_on: `${date.slice(6)}-${date.slice(3, 5)}-${date.slice(0, 2)}`, value_on: null, amount, currency: 'EUR',
  counterparty: '', bank_text: text, fee: null, status: 'open', review: {}, receipt_path: null, receipt_name: null,
  receipt_search: null, receipt_gmail: null, ai_answer: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
})
const card = (i: number, who: string) => `Bezahlung Karte MC/${i}|${who}`
const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const withAnswer = (line: BankLine, a: Record<string, unknown>): BankLine => ({
  ...line, ai_answer: { kind: 'expense', model: 'claude-test', at: NOW, inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)), answer: a, error: null },
})
const failedAnswer = (line: BankLine, error: string, attempts: number): BankLine => ({
  ...line, ai_answer: { kind: 'expense', model: 'claude-test', at: NOW, inputs: aiInputsHash(lineAiInputs(line, 'expense', 2026)), answer: null, error, attempts } as BankLineAiAnswer,
})
const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Lizenzgebühren', tax_account: 'Vorsteuer Inland',
  bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: false, created_at: NOW, updated_at: NOW, ...o,
} as BookingRule)
const CLOUD = rule({ id: 'r1', name: 'Cloudspeicher Muster', match_strings: ['CLOUDSPEICHER MUSTER'] })
const CLOUD_TEAM = rule({ id: 'r2', name: 'Cloudspeicher Muster Team', match_strings: ['CLOUDSPEICHER MUSTER'], cost_account: 'Büromaterial' })

type RowPatch = Partial<MatchedTransaction> & Partial<MatchedIncomeTransaction>
// A line as the page shows it: the row the server builds (lineRow), what the statement says of it
// (`o`: gates, booking, Mado document), a row field the Analyse sets (`rowPatch`), through lineOnPage
function shown(line: BankLine, rules: BookingRule[] = [], o: Partial<LineView> = {}, rowPatch: RowPatch = {}): PlaceLine {
  const r = lineRow(line, vendorsOf(rules, LISTS), LISTS, { hints: [] })
  const { cells: _c, bank_text: _b, ai_answer: _a, ...stored } = line
  void _c; void _b; void _a
  const v: LineView = {
    line: stored, kind: r.kind, year: 2026, row: { ...r.row, ...rowPatch } as LineView['row'], madoDocument: null, gate: null, accountGate: null,
    invoicePayment: false, receiptDropped: false, booking: null, ai: r.ai ?? null, ...o,
  }
  return lineOnPage(v, line.review ?? {}, () => LISTS, y => `Konten ${y} fehlen`)
}
const day = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`
const ctx: PlaceCtx = { switchFrom: SWITCH, claudeReady: true, lastResults: null, day, pageHints: null }
const de = makeT('de')
const en = makeT('en')
const booking = (id: string, attached: string | null) => ({ year: 2026, booking_id: id, pdf_attached_at: attached })
const dupOf = (id: number, certain: boolean, title = 'Cloudspeicher Muster 12/2026'): DuplicateInfo => ({ id, title, date: '2026-12-08', total: 12.5, certain })
const PENDING: BankLinePending = { year: 2026, kind: 'expense', booking_id: null, amount: -12.5, date: '2026-12-03', title: 'Cloudspeicher Muster 12/2026', at: NOW }
const search = (o: Partial<BankLineReceiptSearch> = {}): BankLineReceiptSearch =>
  ({ at: NOW, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], ...o })
const last = (line: BankLine | PlaceLine, result: LineResult, seen: string | null = null) =>
  new Map([['v' in line ? line.v.line.id : line.id, { result, seen }]])
const err = (id: string, code: string, error = 'Fehler', o: Partial<Extract<LineResult, { status: 'error' }>> = {}): Extract<LineResult, { status: 'error' }> =>
  ({ id, status: 'error', error, code, ...o })
const hintOf = (pl: Place) => pl.hint.map(h => [h.tone, 'raw' in h.text ? h.text.raw : h.text.key])

const IG_ANSWER = {
  cost_account_id: 11, purchasetax_account_id: 24, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1, country: 'DK',
  supplier_region: 'EU', vatin: '', foreign_vat: false, title: 'Tonstudio-Abo Muster 12/2026', category: 'Software', reasoning: 'Abo.',
  requires_invoice: true, uncertain: SURE, skip: false,
}
const OFFICE_ANSWER = { ...IG_ANSWER, cost_account_id: 20, purchasetax_account_id: 21, country: 'AT', supplier_region: 'AT', title: 'Muster Kabel GmbH 12/2026' }
const GMAIL_NOTE = '⚠ 2 Belege in Gmail gefunden, keiner mit 12,50 €'

// Of a Buchungsregel that needs no Beleg
const noBeleg = (o: Partial<BankLine> = {}) => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), o), [{ ...CLOUD, skip_receipt: true }])

// Every row of §3.1 as a real line (one place per name)
const F = {
  attachLater: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { status: 'booked', receipt_path: BELEG, receipt_name: 'Beleg.pdf' }), [CLOUD], { booking: booking('900001', null) }),
  booked: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { status: 'booked', receipt_path: BELEG, receipt_name: 'Beleg.pdf' }), [CLOUD], { booking: booking('900001', NOW) }),
  skipped: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { status: 'skipped' }), [CLOUD]),
  pending: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { bookamat_pending: PENDING, review: { override: { tax_percent: '19' } } }), [CLOUD]),
  ready: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: HAND_BELEG, receipt_name: 'Beleg.pdf' }), [CLOUD]),
  beforeSwitch: (dup: DuplicateInfo | null = null) =>
    shown(bankLine(card(4, 'CLOUDSPEICHER MUSTER'), {}, -9, '06.10.2026'), [CLOUD], { gate: LINE_TEXT.beforeSwitch(SWITCH) }, dup ? { duplicate_of: dup } : {}),
  currency: (currency = 'USD', gate = LINE_TEXT.currency(currency)) => {
    const line = bankLine(card(5, 'CLOUDSPEICHER MUSTER'), { currency })
    line.cells[5] = currency
    return shown(line, [CLOUD], { gate, accountGate: gate })
  },
  madoDocument: () => shown(bankLine('Gutschrift|MUSTER KUNDE RECHNUNG 2026-0099', {}, 240), [], { madoDocument: 'Zahlung zu Rechnung 2026-0099' }),
  refund: () => shown(bankLine('Gutschrift|MUSTER KABEL GMBH RUECKERSTATTUNG', {}, 12.5), [], {}, { refund: 'Muster Kabel GmbH', match_note: 'Rückerstattung von Muster Kabel GmbH — nicht hier buchen' }),
  noSwitch: () => shown(bankLine(card(6, 'CLOUDSPEICHER MUSTER')), [CLOUD], { gate: LINE_TEXT.notSwitched }),
  checkFailed: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: HAND_BELEG }), [CLOUD], {}, { duplicate_check_failed: 'Bookamat nicht erreichbar' }),
  duplicate: () => shown(bankLine(card(9, 'MUSTER IMBISS'), {}, -18.4, '19.11.2026'), [], {}, { duplicate_of: dupOf(900103, true, 'Muster Imbiss') }),
  possible: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: HAND_BELEG }), [CLOUD], {}, { duplicate_of: dupOf(900104, false) }),
  invalid: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { review: { override: { title: 'x'.repeat(600) } } }), [CLOUD]),
  choice: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER')), [CLOUD, CLOUD_TEAM]),
  blocking: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: HAND_BELEG, review: { override: { tax_percent: '19' } } }), [CLOUD]),
  split: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), {
    receipt_path: HAND_BELEG, review: { lines: [{ label: 'Speicher', amount_gross: 10, vat_percent: 20 }, { label: 'Zusatz', amount_gross: 2.5, vat_percent: 19 }] },
  }), [CLOUD]),
  receiptTick: (o: Partial<BankLine> = {}, rowPatch: RowPatch = {}) => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), o), [CLOUD], {}, rowPatch),
  receiptRate: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { review: { override: { tax_percent: '19' } } }), [CLOUD]),
  d15: (o: Partial<BankLine> = {}) => shown(withAnswer(bankLine(card(2, 'TONSTUDIO ABO MUSTER'), o, -12.5, '05.12.2026'), IG_ANSWER)),
  amazon: (o: Partial<BankLine> = {}) => shown(bankLine(card(3, 'AMAZON EU S.A R.L. 303-1234567-1234567'), o, -30)),
  unknown: () => shown(bankLine(card(9, 'MUSTER IMBISS'))),
  unknownSet: () => shown(bankLine(card(9, 'MUSTER IMBISS'), { review: { no_receipt: true, override: { cost_account_id: '20', purchasetax_account_id: '21', tax_percent: '20' } } })),
  aiFailed: () => shown(failedAnswer(bankLine(card(9, 'MUSTER IMBISS')), 'Claude nicht erreichbar (529)', 3)),
  outdated: () => {
    const line = withAnswer(bankLine(card(9, 'MUSTER IMBISS')), OFFICE_ANSWER)
    return shown({ ...line, ai_answer: { ...line.ai_answer!, inputs: 'veraltet' } })
  },
  credit: () => shown(bankLine('Gutschrift|MUSTER KUNDE', {}, 120)),
  claude: (uncertain = SURE, o: Partial<BankLine> = {}) =>
    shown(withAnswer(bankLine(card(8, 'MUSTER KABEL GMBH'), { receipt_path: HAND_BELEG, receipt_name: 'Beleg.pdf', ...o }, -12.5, '09.12.2026'), { ...OFFICE_ANSWER, uncertain })),
  doubt: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: BELEG }), [CLOUD], {},
    { status: 'needs_review', gmail_message_id: 'm-1', receipt_check: 'number', match_note: '⚠ Beleg passt nur nach Rechnungsnummer — Betrag prüfen' }),
  ruleFact: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: BELEG }), [CLOUD], {},
    { status: 'needs_review', match_note: 'Regel: Cloudspeicher Muster · ⚠ Buchungsregel „Cloudspeicher Muster“: 20 % laut Regel, Beleg sagt 0 %' }),
  review: () => shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: BELEG }), [CLOUD], {}, { status: 'needs_review' }),
  photoWaits: (o: Partial<BankLine> = {}) => { const p = noBeleg(o); return heldForPhoto(p, new Set([p.v.line.id])) },
}

// Every row above with the context it is placed in
function catalogue(): { name: string; p: PlaceLine; c: PlaceCtx }[] {
  const out: { name: string; p: PlaceLine; c: PlaceCtx }[] = []
  for (const [name, make] of Object.entries(F)) out.push({ name, p: (make as () => PlaceLine)(), c: name === 'noSwitch' ? { ...ctx, switchFrom: null } : ctx })
  const ready = F.ready()
  out.push({ name: 'failedBooking (ticked)', p: ready, c: { ...ctx, lastResults: last(ready, err(ready.v.line.id, 'timeout', LINE_TEXT.noTime)) } })
  const d15 = F.d15()
  out.push({ name: 'failedBooking (problems)', p: d15, c: { ...ctx, lastResults: last(d15, err(d15.v.line.id, 'problems', 'x', { problems: d15.problems })) } })
  const possible = F.possible()
  out.push({ name: 'failedBooking (duplicate)', p: possible, c: { ...ctx, lastResults: last(possible, { id: possible.v.line.id, status: 'duplicate', existing: { ...dupOf(900104, false), certain: true } }) } })
  out.push({ name: 'beforeSwitch certain', p: F.beforeSwitch(dupOf(900101, true)), c: ctx })
  out.push({ name: 'beforeSwitch possible', p: F.beforeSwitch(dupOf(900102, false)), c: ctx })
  out.push({ name: 'notBusiness USD', p: F.currency('USD', LINE_TEXT.notBusiness(OWN)), c: ctx })
  out.push({ name: 'amazon set', p: F.amazon({ review: { override: { cost_account_id: '20', purchasetax_account_id: '21', tax_percent: '20' } } }), c: ctx })
  out.push({ name: 'no Claude', p: F.unknown(), c: { ...ctx, claudeReady: false } })
  const hinted = F.receiptTick()
  out.push({ name: 'page hint', p: hinted, c: { ...ctx, pageHints: { [hinted.v.line.line_key]: 'Evtl. Zahlung zu Rechnung 2026-0099' } } })
  return out
}

describe('placeOf: one case per §3.1 row', () => {
  test('row 1: booked, Beleg here but not in Bookamat → needs › attachLater', () => {
    const p = F.attachLater()
    const pl = placeOf(p, ctx)
    assert.deepEqual([pl.group, pl.kind, pl.rank, pl.chip.tone, say(de, pl.chip.text)], ['needs', 'attachLater', 1, 'booked', 'Gebucht #900001'])
    assert.deepEqual(hintOf(pl), [['warn', 'expenses.hint.attachLater']])
    assert.deepEqual(needsOf(p, pl, ctx), [{ kind: 'attachLater', bookingId: '900001' }])
    // the Beleg the row dropped is never attached: plain „Gebucht“
    assert.deepEqual([placeOf({ ...p, v: { ...p.v, receiptDropped: true } }, ctx).group, placeOf({ ...p, v: { ...p.v, receiptDropped: true } }, ctx).kind], ['done', 'booked'])
  })

  test('rows 2–3: booked → Erledigt › Gebucht #id; skipped → Erledigt › Übersprungen', () => {
    const booked = placeOf(F.booked(), ctx)
    assert.deepEqual([booked.group, booked.kind, booked.chip.tone, say(de, booked.chip.text), booked.hint], ['done', 'booked', 'doneBooked', 'Gebucht #900001', []])
    const skipped = placeOf(F.skipped(), ctx)
    assert.deepEqual([skipped.group, skipped.kind, skipped.chip.tone, say(de, skipped.chip.text), skipped.hint], ['done', 'skipped', 'done', 'Übersprungen', []])
    assert.ok(booked.rank < skipped.rank)
  })

  test('row 4: an open attempt → needs › pending, a coded blocking problem as red second part', () => {
    const p = F.pending()
    const pl = placeOf(p, ctx)
    assert.deepEqual([p.pill, p.bookable, pl.group, pl.kind, pl.rank], ['pending', true, 'needs', 'pending', 0])
    assert.deepEqual(hintOf(pl), [['warn', 'expenses.hint.pending'], ['error', 'expenses.problem.rate']])
    assert.equal(say(de, pl.chip.text), 'Versuch offen')
  })

  test('row 5: the last booking ran out of time → needs › failedBooking until the line is edited (seen)', () => {
    const line = bankLine(card(7, 'CLOUDSPEICHER MUSTER'), { receipt_path: HAND_BELEG, receipt_name: 'Beleg.pdf' })
    const p = shown(line, [CLOUD])
    assert.deepEqual([p.pill, p.ticked], ['ready', true])
    const result = err(line.id, 'timeout', LINE_TEXT.noTime)
    for (const seen of [null, NOW]) {
      const pl = placeOf(p, { ...ctx, lastResults: last(line, result, seen) })
      assert.deepEqual([pl.group, pl.kind, pl.rank, pl.chip.tone], ['needs', 'failedBooking', 0, 'ready'], String(seen))
      assert.deepEqual(pl.hint, [{ text: { key: 'expenses.hint.notBooked', params: { reason: { key: 'expenses.hint.reason.noTime' } } }, tone: 'error' }])
      assert.equal(say(de, pl.hint[0].text), 'Nicht gebucht: keine Zeit mehr — erneut buchen')
    }
    // edited since the page read it after the booking: its own place again
    const edited = shown({ ...line, updated_at: LATER }, [CLOUD])
    assert.deepEqual([placeOf(edited, { ...ctx, lastResults: last(line, result, NOW) }).group, placeOf(edited, { ...ctx, lastResults: last(line, result, NOW) }).kind], ['ready', 'ready'])
    // not read again yet: still the result's
    assert.equal(placeOf(edited, { ...ctx, lastResults: last(line, result, null) }).kind, 'failedBooking')
    // edited here since, saved or not (its updated_at as read then): its own place again — the
    // review as set then kept by its content, not its keys' order
    const set = { override: { title: 'Cloudspeicher Muster 12/2026', tax_percent: '20' } }
    const seenAs = (review: unknown) => ({ ...ctx, lastResults: new Map([[line.id, { result, seen: NOW, review: reviewKey(review) }]]) })
    const typed = shown({ ...line, review: set }, [CLOUD])
    assert.equal(placeOf(typed, seenAs({ override: { tax_percent: '20', title: 'Cloudspeicher Muster 12/2026' } })).kind, 'failedBooking')
    assert.equal(placeOf(typed, seenAs({})).kind, 'ready')
    assert.equal(placeOf(p, seenAs(set)).kind, 'ready')
    // booked meanwhile, or a booked result: not a failure
    assert.equal(placeOf(F.booked(), { ...ctx, lastResults: last(F.booked(), result) }).kind, 'booked')
    const bookedResult: LineResult = { id: line.id, status: 'booked', bookingId: '900001', year: 2026, date: '2026-12-09', title: 't', corrections: [], receiptError: null }
    assert.equal(placeOf(p, { ...ctx, lastResults: last(line, bookedResult) }).kind, 'ready')
  })

  test('row 5: a booking found by the last „N buchen“ is said as the check since then knows it', () => {
    const at = (p: PlaceLine, seen: string | null, id = 900104, unread = false) => {
      const refused: LineResult = { id: p.v.line.id, status: 'duplicate', existing: { ...dupOf(id, false), skipped: true } }
      const c = { ...ctx, lastResults: new Map([[p.v.line.id, { result: refused, seen, unread }]]) }, pl = placeOf(p, c)
      return [pl.kind, needsOf(p, pl, c).flatMap(i => (i.kind === 'dup' ? [i.dup.id, !!i.dup.skipped] : []))]
    }
    // not read again yet: as the booking said it
    assert.deepEqual(at(F.possible(), null), ['failedBooking', [900104, true]])
    // read again, and the skipped line is open again: the same booking, no line skipped for it
    assert.deepEqual(at(F.possible(), NOW), ['failedBooking', [900104, false]])
    // read again, and it is asked about another booking, or no booking may be its own any more: its own place
    assert.deepEqual(at(F.possible(), NOW, 900199), ['possible', [900104, false]])
    assert.deepEqual(at(F.ready(), NOW), ['ready', []])
    // the check failed at that re-read, or the lines could not be read again: nobody knows more, as the booking said it
    assert.deepEqual(at(F.checkFailed(), NOW), ['failedBooking', [900104, true]])
    assert.deepEqual(at(F.ready(), NOW, 900104, true), ['failedBooking', [900104, true]])
  })

  test('row 5: receipt_unavailable, receipt_load_failed, duplicate, problems and other reasons, short', () => {
    const r = (x: LineResult) => rowReason(x as Extract<LineResult, { status: 'error' | 'duplicate' }>, 'expense', 2026)
    assert.deepEqual(r(err('a', 'receipt_no_time', LINE_TEXT.receiptNoTime)), { key: 'expenses.hint.reason.noTime' })
    assert.deepEqual(r(err('a', 'receipt_unavailable', LINE_TEXT.receiptUnavailable('nicht gefunden'), { reason: 'nicht gefunden' })), { key: 'expenses.hint.reason.receipt' })
    assert.deepEqual(r(err('a', 'receipt_load_failed', LINE_TEXT.receiptLoadFailed('Zeitüberschreitung'), { reason: 'Zeitüberschreitung' })), { key: 'expenses.hint.reason.receiptLoad' })
    assert.deepEqual(r({ id: 'a', status: 'duplicate', existing: { ...dupOf(900105, true) } }), { key: 'expenses.hint.reason.duplicate', params: { id: 900105 } })
    // Only possible, as its chip and „Zu tun“ say: never „schon in Bookamat“
    assert.equal(say(de, r({ id: 'a', status: 'duplicate', existing: { ...dupOf(900105, false) } })), 'evtl. schon in Bookamat #900105 — überspringen oder trotzdem buchen')
    const problems: BookingProblem[] = [
      { message: 'Rechnungsdatum fehlt — x', blocking: false, code: 'invoice_date_missing' },
      { message: '„IG Erwerb von Leistungen“ braucht die UID des Lieferanten — UID eintragen', blocking: true, code: 'vatin_missing' },
    ]
    assert.deepEqual(r(err('a', 'problems', 'Probleme', { problems })), { key: 'expenses.problem.vatin_missing' })
    assert.deepEqual(r(err('a', 'problems', 'Titel fehlt — bitte eintragen', { problems: [{ message: 'Titel fehlt', blocking: true }] })), { raw: 'Titel fehlt' })
    assert.deepEqual(r(err('a', 'refused', 'Bookamat lehnt ab — Grund: Konto gesperrt')), { raw: 'Bookamat lehnt ab' })
    // through placeOf, a split line's problem names its line
    const split = F.split()
    const pl = placeOf(split, { ...ctx, lastResults: last(split, err(split.v.line.id, 'problems', 'x', { problems: split.problems })) })
    assert.equal(say(de, pl.hint[0].text), 'Nicht gebucht: Zeile 2: USt-Satz prüfen')
  })

  test('row 6: before the switch-over → Erledigt › bucht Bookmatic, ✓ only for a certain booking', () => {
    const plain = placeOf(F.beforeSwitch(), ctx)
    assert.deepEqual([plain.group, plain.kind, plain.chip.tone, say(de, plain.chip.text), plain.hint], ['done', 'beforeSwitch', 'done', 'Bookmatic', []])
    assert.deepEqual(plain.chip.title, { raw: LINE_TEXT.beforeSwitch(SWITCH) })
    const certain = placeOf(F.beforeSwitch(dupOf(900101, true)), ctx)
    assert.equal(say(de, certain.chip.text), 'Bookmatic ✓')
    assert.equal(say(de, certain.chip.title!), 'Bereits gebucht: „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900101)')
    const possible = placeOf(F.beforeSwitch(dupOf(900102, false)), ctx)
    assert.deepEqual([possible.group, possible.kind, say(de, possible.chip.text)], ['done', 'beforeSwitch', 'Bookmatic'])
    // on or after the switch-over date, or without one: not Bookmatic's
    assert.notEqual(placeOf(F.beforeSwitch(), { ...ctx, switchFrom: '2026-10-06' }).kind, 'beforeSwitch')
    assert.notEqual(placeOf(F.beforeSwitch(), { ...ctx, switchFrom: null }).kind, 'beforeSwitch')
  })

  test('row 7: another currency → needs › currency; notBusiness in USD → Erledigt › Nicht hier', () => {
    const p = F.currency('USD')
    assert.equal(lineCurrency(p), 'USD')
    const pl = placeOf(p, ctx)
    assert.deepEqual([pl.group, pl.kind, pl.rank, pl.chip.tone, say(de, pl.chip.text)], ['needs', 'currency', 6, 'blocked', 'Nicht hier'])
    assert.equal(say(de, pl.hint[0].text), 'In USD — selbst in Bookamat buchen, dann überspringen')
    assert.deepEqual(needsOf(p, pl, ctx), [{ kind: 'currency', currency: 'USD' }])
    // a line Mado does not book asks for no field: a USD debit without a rule (no accounts), a CHF
    // rule line with 19 %, an open attempt before the switch-over — and its hint names no problem
    const usd = bankLine(card(5, 'MUSTER IMBISS'), { currency: 'USD' })
    usd.cells[5] = 'USD'
    const bare = shown(usd, [], { gate: LINE_TEXT.currency('USD'), accountGate: LINE_TEXT.currency('USD') })
    assert.ok(bare.problems.some(pr => pr.blocking))
    assert.deepEqual(needsOf(bare, placeOf(bare, ctx), ctx), [{ kind: 'currency', currency: 'USD' }])
    const chfLine = bankLine(card(5, 'CLOUDSPEICHER MUSTER'), { currency: 'CHF', review: { override: { tax_percent: '19' } } })
    chfLine.cells[5] = 'CHF'
    const chf19 = shown(chfLine, [CLOUD], { gate: LINE_TEXT.currency('CHF'), accountGate: LINE_TEXT.currency('CHF') })
    assert.ok(chf19.problems.some(pr => pr.blocking && pr.code === 'rate'))
    assert.deepEqual(needsOf(chf19, placeOf(chf19, ctx), ctx), [{ kind: 'currency', currency: 'CHF' }])
    const early = shown(bankLine(card(4, 'MUSTER IMBISS'), { bookamat_pending: PENDING }, -9, '06.10.2026'), [], { gate: LINE_TEXT.beforeSwitch(SWITCH) })
    assert.ok(early.problems.some(pr => pr.blocking))
    const earlyPl = placeOf(early, ctx)
    assert.deepEqual([earlyPl.group, earlyPl.kind, hintOf(earlyPl)], ['needs', 'pending', [['warn', 'expenses.hint.pending']]])
    assert.deepEqual(needsOf(early, earlyPl, ctx), [{ kind: 'pending' }])
    const chf = placeOf(F.currency('CHF'), ctx)
    assert.deepEqual([chf.kind, say(en, chf.hint[0].text)], ['currency', 'In CHF — book it in Bookamat yourself, then skip it'])
    // the account is not a business account: that gate wins, the currency aside
    const notBusiness = placeOf(F.currency('USD', LINE_TEXT.notBusiness(OWN)), ctx)
    assert.deepEqual([notBusiness.group, notBusiness.kind, say(de, notBusiness.chip.text)], ['done', 'notHere', 'Nicht hier'])
    assert.deepEqual(notBusiness.chip.title, { raw: LINE_TEXT.notBusiness(OWN) })
  })

  test('row 8: Mado document, refund, no switch-over date → Erledigt › Nicht hier zu buchen', () => {
    const mado = placeOf(F.madoDocument(), ctx)
    assert.deepEqual([mado.group, mado.kind, say(de, mado.chip.text), mado.chip.title], ['done', 'notHere', 'Über Mado', { raw: 'Zahlung zu Rechnung 2026-0099' }])
    const refund = placeOf(F.refund(), ctx)
    assert.deepEqual([refund.group, refund.kind, say(de, refund.chip.text), refund.chip.title],
      ['done', 'notHere', 'Rückerstattung', { raw: 'Rückerstattung von Muster Kabel GmbH — nicht hier buchen' }])
    const none = placeOf(F.noSwitch(), { ...ctx, switchFrom: null })
    assert.deepEqual([none.group, none.kind, say(de, none.chip.text), none.chip.title], ['done', 'notHere', 'Nicht hier', { raw: LINE_TEXT.notSwitched }])
    for (const pl of [mado, refund, none]) assert.deepEqual([pl.hint, pl.chip.tone], [[], 'done'])
  })

  test('rows 9–11: check failed → needs; certain duplicate → Erledigt › Schon in Bookamat; possible → needs', () => {
    const failed = placeOf(F.checkFailed(), ctx)
    assert.deepEqual([failed.group, failed.kind, failed.rank, failed.chip.tone, say(de, failed.chip.text)], ['needs', 'checkFailed', 2, 'failed', 'Nicht prüfbar'])
    assert.deepEqual(hintOf(failed), [['error', 'expenses.hint.checkFailed']])
    const dup = placeOf(F.duplicate(), ctx)
    assert.deepEqual([dup.group, dup.kind, say(de, dup.chip.text), dup.hint], ['done', 'inBookamat', 'In Bookamat #900103', []])
    assert.equal(say(de, dup.chip.title!), 'Bereits gebucht: „Muster Imbiss“ am 08.12.2026 (#900103)')
    const possible = placeOf(F.possible(), ctx)
    assert.deepEqual([possible.group, possible.kind, possible.rank, say(de, possible.chip.text)], ['needs', 'possible', 3, 'Evtl. gebucht'])
    assert.equal(say(de, possible.hint[0].text), 'Evtl. schon #900104 — überspringen oder trotzdem buchen')
    assert.equal(say(de, possible.chip.title!), 'Möglicherweise bereits gebucht: „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104)')
  })

  test('rows 12–13: invalid; a choice of two rules', () => {
    const invalid = placeOf(F.invalid(), ctx)
    assert.deepEqual([invalid.group, invalid.kind, invalid.rank], ['needs', 'invalid', 2])
    assert.deepEqual(hintOf(invalid), [['error', 'expenses.hint.invalid']])
    const choice = placeOf(F.choice(), ctx)
    assert.deepEqual([choice.group, choice.kind, choice.rank, say(de, choice.chip.text)], ['needs', 'choice', 4, 'Regel wählen'])
    assert.equal(say(de, choice.hint[0].text), 'Eine der 2 passenden Regeln wählen')
    assert.ok(choice.hint.length <= 2)
  })

  test('rows 14–15: ready and bookable → Bereit; ready not bookable → the blocking problem, or receiptNet', () => {
    const p = F.ready()
    const ready = placeOf(p, ctx)
    assert.deepEqual([ready.group, ready.kind, ready.chip.tone, say(de, ready.chip.text), ready.hint, ready.ticked], ['ready', 'ready', 'ready', 'Bereit', [], true])
    const blocking = placeOf(F.blocking(), ctx)
    assert.deepEqual([blocking.group, blocking.kind, blocking.rank], ['needs', 'blocking', 5])
    assert.deepEqual(hintOf(blocking), [['error', 'expenses.problem.rate']])
    // ready, held only by D15 (no problem): the Beleg's hint
    const held = placeOf({ ...p, bookable: false, ticked: false, net: { applies: true, required: true } }, ctx)
    assert.deepEqual([held.kind, hintOf(held)], ['blocking', [['warn', 'expenses.hint.receiptNet']]])
  })

  test('row 16: Beleg fehlt — tickable rule row, D15 + UID (amber + red), not bookable without D15, Amazon', () => {
    const tick = F.receiptTick()
    const pl = placeOf(tick, ctx)
    assert.deepEqual([tick.bookable, pl.group, pl.kind, pl.rank, pl.chip.tone, say(de, pl.chip.text)], [true, 'needs', 'receipt', 5, 'receipt', 'Beleg fehlt'])
    assert.deepEqual(hintOf(pl), [['warn', 'expenses.hint.receiptTick']])
    const d15 = F.d15()
    assert.deepEqual([d15.bookable, d15.net.required], [false, true])
    assert.deepEqual(hintOf(placeOf(d15, ctx)), [['warn', 'expenses.hint.receiptNet'], ['error', 'expenses.problem.vatin_missing']])
    assert.equal(say(de, placeOf(d15, ctx).hint[1].text), 'UID des Lieferanten fehlt')
    const rate = F.receiptRate()
    assert.deepEqual([rate.bookable, rate.net.required], [false, false])
    assert.deepEqual(hintOf(placeOf(rate, ctx)), [['warn', 'expenses.hint.receipt'], ['error', 'expenses.problem.rate']])
    const amazon = F.amazon({ review: { override: { cost_account_id: '20', purchasetax_account_id: '21', tax_percent: '20' } } })
    assert.deepEqual([amazon.pill, amazon.net.required], ['receipt', true])
    assert.deepEqual(hintOf(placeOf(amazon, ctx)), [['warn', 'expenses.hint.amazon']])
    assert.deepEqual(hintOf(placeOf(amazon, { ...ctx, claudeReady: false })), [['warn', 'expenses.hint.receiptNet']])
  })

  test('row 17: Nicht erkannt — Amazon without account problems, no Claude, outdated, ai_error, accounts chosen (unknownSet)', () => {
    const amazon = F.amazon()
    assert.deepEqual(amazon.problems.map(pr => pr.code), ['cost_account_missing', 'tax_account_missing'])
    const pl = placeOf(amazon, ctx)
    assert.deepEqual([pl.group, pl.kind, pl.rank, say(de, pl.chip.text)], ['needs', 'unknown', 6, 'Nicht erkannt'])
    assert.deepEqual(hintOf(pl), [['warn', 'expenses.hint.amazon']])
    assert.deepEqual(hintOf(placeOf(amazon, { ...ctx, claudeReady: false })), [['warn', 'expenses.hint.unknownNoAi']])
    assert.deepEqual(hintOf(placeOf(F.unknown(), ctx)), [['warn', 'expenses.hint.unknown']])
    assert.deepEqual(hintOf(placeOf(F.unknown(), { ...ctx, claudeReady: false })), [['warn', 'expenses.hint.unknownNoAi']])
    assert.deepEqual(hintOf(placeOf(F.outdated(), ctx)), [['warn', 'expenses.ai.note.outdated']])
    const failed = F.aiFailed()
    assert.equal(failed.row.ai_error, 'Claude nicht erreichbar (529)')
    assert.deepEqual(hintOf(placeOf(failed, ctx)), [['warn', 'expenses.hint.aiFailed']])
    const creditSet = shown(bankLine('Gutschrift|MUSTER KUNDE', { review: { override: { revenue_account_id: '31', vat_account_id: '25', vat_percent: '20' } } }, 120))
    for (const set of [F.unknownSet(), creditSet]) {
      assert.deepEqual([set.pill, set.bookable], ['unknown', true])
      assert.deepEqual(hintOf(placeOf(set, ctx)), [['warn', 'expenses.hint.unknownSet']])
    }
  })

  test('row 18: Prüfen — Claude, Claude unsure (parts), receipt doubt, rule fact, other', () => {
    const claude = placeOf(F.claude(), ctx)
    assert.deepEqual([claude.group, claude.kind, claude.rank, say(de, claude.chip.text)], ['needs', 'review', 7, 'Prüfen'])
    assert.deepEqual(hintOf(claude), [['warn', 'expenses.hint.reviewAi']])
    const unsure = placeOf(F.claude({ ...SURE, vat_rate: true, ba: true }), ctx)
    assert.equal(say(de, unsure.hint[0].text), 'Claudes Konten prüfen — unsicher: USt-Satz, BA Betrag')
    // a part the owner has set is no longer Claude's doubt
    const setRate = placeOf(F.claude({ ...SURE, vat_rate: true, ba: true }, { review: { override: { tax_percent: '20' } } }), ctx)
    assert.equal(say(de, setRate.hint[0].text), 'Claudes Konten prüfen — unsicher: BA Betrag')
    assert.deepEqual(hintOf(placeOf(F.doubt(), ctx)), [['warn', 'expenses.hint.reviewReceipt']])
    assert.deepEqual(hintOf(placeOf(F.ruleFact(), ctx)), [['warn', 'expenses.hint.reviewRule']])
    assert.deepEqual(hintOf(placeOf(F.review(), ctx)), [['warn', 'expenses.hint.review']])
  })

  test('a „Bereit“ line a photo under „Belege“ may belong to: not ticked by itself and says so, but the owner may', () => {
    const p = noBeleg()
    assert.deepEqual([p.pill, p.bookable, p.ticked, placeOf(p, ctx).group], ['ready', true, true, 'ready'])
    const held = F.photoWaits(), pl = placeOf(held, ctx)
    assert.deepEqual([held.pill, held.bookable, held.ticked], ['review', true, false])
    assert.deepEqual([pl.group, pl.kind, hintOf(pl)], ['needs', 'review', [['warn', 'expenses.hint.photoWaits']]])
    assert.deepEqual(needsOf(held, pl, ctx), [{ kind: 'photoWaits' }])
    for (const t of [de, en]) assert.ok(say(t, pl.hint[0].text).includes(t('nav.receipts')) && t('expenses.todo.photoWaits').includes(t('nav.receipts')))
    // Another line, one with its Beleg, one the page wouldn't tick anyway: as they were
    assert.equal(heldForPhoto(p, new Set(['l-0'])), p)
    for (const other of [F.ready(), F.receiptTick(), F.choice(), F.booked(), F.claude()]) assert.equal(heldForPhoto(other, new Set([other.v.line.id])), other)
  })
  test('a page hint (a credit suggested for an invoice) is the last hint part in needs and ready, never in done', () => {
    const HINT = 'Evtl. Zahlung zu Rechnung 2026-0099'
    const at = (p: PlaceLine) => placeOf(p, { ...ctx, pageHints: { [p.v.line.line_key]: HINT } })
    assert.deepEqual(hintOf(at(F.receiptTick())), [['warn', 'expenses.hint.receiptTick'], ['warn', HINT]])
    assert.deepEqual(hintOf(at(F.d15())), [['warn', 'expenses.hint.receiptNet'], ['error', 'expenses.problem.vatin_missing'], ['warn', HINT]])
    assert.deepEqual(hintOf(at(F.ready())), [['warn', HINT]])
    for (const p of [F.booked(), F.duplicate(), F.beforeSwitch()]) assert.deepEqual(at(p).hint, [])
    // another line's hint is not this one's
    assert.deepEqual(hintOf(placeOf(F.ready(), { ...ctx, pageHints: { 'k-other': HINT } })), [])
  })
})

describe('needsOf, okayOf, warnNotes, problemField, shortProblem', () => {
  test('D15 line: Beleg with the box, then the UID problem on its field', () => {
    const p = F.d15()
    const items = needsOf(p, placeOf(p, ctx), ctx)
    assert.deepEqual(items.map(i => i.kind), ['receipt', 'problem'])
    assert.deepEqual(items[0], { kind: 'receipt', box: true, tickWithout: false, amazon: false, unsure: false, gmail: null, none: false })
    const problem = items[1] as Extract<TodoItem, { kind: 'problem' }>
    assert.deepEqual([problem.problem.code, problem.field, problem.short], ['vatin_missing', 'vatin', { key: 'expenses.problem.vatin_missing' }])
    // nothing outside „Braucht dich“
    assert.deepEqual(needsOf(F.ready(), placeOf(F.ready(), ctx), ctx), [])
    assert.deepEqual(needsOf(F.booked(), placeOf(F.booked(), ctx), ctx), [])
  })

  test('„Zu tun“ from the line\'s own place, not the one it is held in', () => {
    // held in „Bereit“, then edited past booking (19 %): its problem is listed
    const edited = F.blocking()
    assert.equal(edited.bookable, false)
    assert.deepEqual(needsOf(edited, { group: 'ready' }, ctx).map(i => i.kind), ['problem'])
    // held in „Braucht dich“ once booked or skipped: nothing; in „Erledigt“'s layout: nothing
    assert.deepEqual(needsOf(F.booked(), { group: 'needs' }, ctx), [])
    assert.deepEqual(needsOf(F.skipped(), { group: 'needs' }, ctx), [])
    assert.deepEqual(needsOf(F.receiptRate(), { group: 'done' }, ctx), [])
    // held in „Braucht dich“ while it is „Bereit“ now: nothing left to do
    assert.deepEqual(needsOf(F.ready(), { group: 'needs' }, ctx), [])
  })

  test('booksHere: an open line with no gate and no Mado document — never one booked or skipped', () => {
    // placeOf puts a booked or skipped line in „Erledigt“ before a hint or „Zu tun“ names a problem,
    // so the status is asked of booksHere itself: a line Mado does not book asks for no field
    const blocking = F.blocking()
    assert.ok(blocking.problems.some(pr => pr.blocking))
    assert.equal(booksHere(blocking), true)
    const as = (status: BankLine['status']): PlaceLine => ({ ...blocking, v: { ...blocking.v, line: { ...blocking.v.line, status } } })
    assert.equal(booksHere(as('booked')), false)
    assert.equal(booksHere(as('skipped')), false)
    assert.equal(booksHere(F.booked()), false)
    assert.equal(booksHere(F.skipped()), false)
    assert.equal(booksHere(F.currency()), false)
    assert.equal(booksHere(F.beforeSwitch()), false)
    assert.equal(booksHere(F.madoDocument()), false)
  })

  test('Claude line with its Beleg: reviewAi only', () => {
    const p = F.claude()
    const pl = placeOf(p, ctx)
    assert.deepEqual([p.pill, p.bookable, p.ticked], ['review', true, false])
    assert.deepEqual(needsOf(p, pl, ctx), [{ kind: 'reviewAi', parts: [] }])
    const unsure = F.claude({ ...SURE, accounts: true })
    assert.deepEqual(needsOf(unsure, placeOf(unsure, ctx), ctx), [{ kind: 'reviewAi', parts: ['accounts'] }])
  })

  test('rule line without Beleg: Beleg with „ankreuzen und ohne Beleg buchen“, gmail none when the search found nothing', () => {
    const item = (p: PlaceLine) => needsOf(p, placeOf(p, ctx), ctx).find(i => i.kind === 'receipt')
    assert.deepEqual(item(F.receiptTick()), { kind: 'receipt', box: false, tickWithout: true, amazon: false, unsure: false, gmail: null, none: false })
    assert.deepEqual(item(F.receiptTick({ receipt_search: search() })), { kind: 'receipt', box: false, tickWithout: true, amazon: false, unsure: false, gmail: null, none: true })
    // found something, could not search all, or the Beleg came by hand: not „nothing“
    const candidate = { message_id: 'm-1', part_id: '1', subject: 'Rechnung', from: 'rechnung@cloudspeicher.example', date: NOW, filename: 'R.pdf' }
    for (const o of [{ candidates: [candidate] }, { failed: ['m-2'] }, { origin: 'hand' as const }]) {
      assert.equal((item(F.receiptTick({ receipt_search: search(o as Partial<BankLineReceiptSearch>) })) as { none: boolean }).none, false, JSON.stringify(o))
    }
    assert.equal((item(F.receiptTick({ receipt_search: search() }, { gmail_candidates: [candidate] as unknown as MatchedTransaction['gmail_candidates'] })) as { none: boolean }).none, false)
    // not bookable without its Beleg: no „ankreuzen“
    assert.equal((item(F.receiptRate()) as { tickWithout: boolean }).tickWithout, false)
    // the Amazon debit waits for its Beleg
    assert.equal((item(F.amazon()) as { amazon: boolean }).amazon, true)
  })

  test('Beleg item says the Gmail search result (the ⚠ part) and stays while „ohne Beleg“ is ticked', () => {
    const item = (p: PlaceLine) => needsOf(p, placeOf(p, ctx), ctx).find(i => i.kind === 'receipt') as Extract<TodoItem, { kind: 'receipt' }> | undefined
    const gmail = item(F.receiptTick({ receipt_search: search() }, { match_note: `Regel: Cloudspeicher Muster · ${GMAIL_NOTE}` }))
    assert.deepEqual([gmail?.gmail, gmail?.none], [GMAIL_NOTE, false])
    // a ⚠ part that is not the Gmail search's is not it
    assert.equal(item(F.receiptTick({}, { match_note: '⚠ Betrag ungewöhnlich hoch' }))?.gmail, null)
    // D15 with „ohne Beleg“ ticked: the line is Prüfen now, its Beleg item (and box) stays
    const ticked = F.d15({ review: { no_receipt: true } })
    assert.deepEqual([ticked.pill, ticked.net.required], ['review', false])
    assert.deepEqual(item(ticked), { kind: 'receipt', box: true, tickWithout: false, amazon: false, unsure: false, gmail: null, none: false })
    const office = shown(withAnswer(bankLine(card(8, 'MUSTER KABEL GMBH'), { review: { no_receipt: true } }), OFFICE_ANSWER), [], {}, { match_note: GMAIL_NOTE })
    assert.deepEqual([office.pill, office.bookable], ['review', true])
    assert.deepEqual([item(office)?.box, item(office)?.gmail], [true, GMAIL_NOTE])
    // with its Beleg there is nothing to say of it
    assert.equal(item(F.claude()), undefined)
  })

  test('unknown: lead as today with the capped count; ai_error as its own item on any needs row', () => {
    const items = (p: PlaceLine, c = ctx) => needsOf(p, placeOf(p, c), c)
    assert.deepEqual(items(F.unknown()), [{ kind: 'unknown', lead: { key: 'expenses.ai.none' }, ask: true, capped: null }])
    assert.deepEqual(items(F.unknown(), { ...ctx, claudeReady: false }), [{ kind: 'unknown', lead: { key: 'expenses.ai.none' }, ask: false, capped: null }])
    assert.deepEqual(items(F.credit()), [{ kind: 'unknown', lead: { key: 'expenses.ai.noneCredit' }, ask: true, capped: null }])
    assert.deepEqual(items(F.outdated()), [{ kind: 'unknown', lead: { key: 'expenses.ai.note.outdated' }, ask: true, capped: null }])
    assert.deepEqual(items(F.aiFailed()), [
      { kind: 'unknown', lead: { key: 'expenses.ai.noAnswer' }, ask: true, capped: 3 },
      { kind: 'aiError', text: { raw: 'Claude nicht erreichbar (529)' } },
    ])
    // two failures: Mado still asks by itself, no count
    const twice = shown(failedAnswer(bankLine(card(9, 'MUSTER IMBISS')), 'Claude nicht erreichbar (529)', 2))
    assert.equal((items(twice)[0] as { capped: number | null }).capped, null)
    // a note the page words itself, on a row that is not „Nicht erkannt“
    const receipt = F.receiptTick({}, { ai_error: AI_UNREADABLE_NOTE })
    assert.deepEqual(items(receipt).map(i => i.kind), ['receipt', 'aiError'])
    assert.deepEqual(items(receipt)[1], { kind: 'aiError', text: { key: 'expenses.ai.note.unreadable' } })
  })

  test('a split line\'s problem jumps to the split fold', () => {
    const p = F.split()
    const pl = placeOf(p, ctx)
    assert.deepEqual([pl.kind, say(de, pl.hint[0].text)], ['blocking', 'Zeile 2: USt-Satz prüfen'])
    const [item] = needsOf(p, pl, ctx) as Extract<TodoItem, { kind: 'problem' }>[]
    assert.deepEqual([item.kind, item.problem.code, item.problem.line, item.field], ['problem', 'rate', 1, 'split'])
    assert.equal(say(en, item.short), 'Line 2: Check the VAT rate')
    // the same code on the line itself: its own field
    const own = needsOf(F.blocking(), placeOf(F.blocking(), ctx), ctx)[0] as Extract<TodoItem, { kind: 'problem' }>
    assert.deepEqual([own.problem.code, own.field], ['rate', 'tax_percent'])
  })

  test('receipt_load_failed: „Nicht gebucht“ item, no Beleg item', () => {
    const p = F.ready()
    const id = p.v.line.id
    const failed = err(id, 'receipt_load_failed', LINE_TEXT.receiptLoadFailed('Zeitüberschreitung'), { reason: 'Zeitüberschreitung' })
    const c = { ...ctx, lastResults: last(p, failed) }
    assert.deepEqual(needsOf(p, placeOf(p, c), c), [{ kind: 'notBooked', result: failed }])
    // receipt_unavailable: the Beleg is to be attached again
    const gone = err(id, 'receipt_unavailable', LINE_TEXT.receiptUnavailable('nicht gefunden'), { reason: 'nicht gefunden' })
    const c2 = { ...ctx, lastResults: last(p, gone) }
    assert.deepEqual(needsOf(p, placeOf(p, c2), c2).map(i => i.kind), ['notBooked', 'receipt'])
    // a duplicate found by the booking: said with the booking
    const dup = { ...dupOf(900105, true) }
    const c3 = { ...ctx, lastResults: last(p, { id, status: 'duplicate', existing: dup }) }
    assert.deepEqual(needsOf(p, placeOf(p, c3), c3), [{ kind: 'dup', dup }])
    // Found before: with the Zahlungsmittelkonto it is on, when that is another
    const cash = { ...dupOf(900104, false), bank: 'Barzahlung', elsewhere: true as const }
    const q = shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER'), { receipt_path: HAND_BELEG }), [CLOUD], {}, { duplicate_of: cash })
    assert.deepEqual(needsOf(q, placeOf(q, ctx), ctx), [{ kind: 'dup', dup: cash }])
    // Why Mado asks is said with the booking, wherever it is named, and only where the booking does not show it
    const skipped = { ...dupOf(900104, false), skipped: true as const }
    const found = (d: DuplicateInfo, t = de) => say(t, foundText('expenses.todo.dup', d, day))
    assert.equal(found(dupOf(900104, false)), 'Bookamat hat „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104)')
    assert.equal(found(cash), 'Bookamat hat „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104), aber auf dem Konto „Barzahlung“')
    assert.equal(found(skipped), 'Bookamat hat „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104) — für diese Zeile oder für eine ähnliche, die du übersprungen hast?')
    assert.equal(found({ ...cash, ...skipped }), 'Bookamat hat „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104), aber auf dem Konto „Barzahlung“ — für diese Zeile oder für eine ähnliche, die du übersprungen hast?')
    assert.equal(found({ ...cash, ...skipped }, en), 'Bookamat has “Cloudspeicher Muster 12/2026” on 08.12.2026 (#900104), but on the account “Barzahlung” — for this line, or for a similar one you skipped?')
    assert.equal(found(skipped, en), 'Bookamat has “Cloudspeicher Muster 12/2026” on 08.12.2026 (#900104) — for this line, or for a similar one you skipped?')
    // Booked as paid in cash from the phone: that and what to do, also where it is on another account
    const paidCash = { ...cash, ...skipped, cash: true as const }
    assert.equal(found(paidCash), 'Bookamat hat „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104), 12,50 € als bar bezahlt — dieselbe Zahlung? Dann überspringen und in Bookamat das Zahlungsmittelkonto ändern, und den Betrag, falls er abweicht')
    assert.equal(found(paidCash, en), 'Bookamat has “Cloudspeicher Muster 12/2026” on 08.12.2026 (#900104), 12,50 € as paid in cash — the same payment? Then skip this line and change the Zahlungsmittelkonto in Bookamat, and the amount if it differs')
    assert.equal(say(de, placeOf(shown(bankLine(card(1, 'CLOUDSPEICHER MUSTER')), [CLOUD], {}, { duplicate_of: skipped }), ctx).chip.title!), 'Möglicherweise bereits gebucht: „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900104) — für diese Zeile oder für eine ähnliche, die du übersprungen hast?')
  })

  test('okayOf for each Erledigt sub-group', () => {
    const okay = (p: PlaceLine, c = ctx) => okayOf(p, placeOf(p, c), c).map(x => say(de, x))
    assert.deepEqual(okay(F.booked()), ['In Bookamat gebucht: #900001.'])
    assert.deepEqual(okay(F.duplicate()), ['Schon in Bookamat: „Muster Imbiss“ am 08.12.2026 (#900103). Mado bucht die Zeile nicht noch einmal.'])
    assert.deepEqual(okay(F.beforeSwitch()), ['Vor der Umstellung am 10.11.2026 — bucht Bookmatic.'])
    assert.deepEqual(okay(F.beforeSwitch(dupOf(900101, true))), [
      'Vor der Umstellung am 10.11.2026 — bucht Bookmatic.', 'In Bookamat gefunden: „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900101).',
    ])
    assert.deepEqual(okay(F.beforeSwitch(dupOf(900102, false))), [
      'Vor der Umstellung am 10.11.2026 — bucht Bookmatic.', 'Ähnliche Buchung in Bookamat: „Cloudspeicher Muster 12/2026“ am 08.12.2026 (#900102).',
    ])
    assert.deepEqual(okay(F.madoDocument()), ['Zahlung zu Rechnung 2026-0099'])
    assert.deepEqual(okay(F.refund()), ['Rückerstattung von Muster Kabel GmbH — nicht hier buchen'])
    assert.deepEqual(okay(F.noSwitch(), { ...ctx, switchFrom: null }), [LINE_TEXT.notSwitched])
    assert.deepEqual(okay(F.skipped()), ['Übersprungen.'])
    assert.deepEqual(okay(F.receiptTick()), [])
  })

  test('warnNotes: ⚠ parts, rule fact, hand receipt, no text, non-blocking problems but the Rechnungsdatum; the page hint first', () => {
    const p = F.ready()
    const note = [
      'Regel: Cloudspeicher Muster', '⚠ Beleg mit 7,77 € gefunden — nicht angehängt', '⚠ Buchungsregel „Cloudspeicher Muster“: 20 % laut Regel, Beleg sagt 0 %',
      HAND_RECEIPT_AI_NOTE, RECEIPT_NO_TEXT_NOTE, AI_UNREADABLE_NOTE,
    ].join(' · ')
    const problems: BookingProblem[] = [
      { message: 'Rechnungsdatum fehlt — bookamat verlangt es', blocking: false, code: 'invoice_date_missing' },
      { message: 'Lieferdatum nach dem Zahlungsdatum — prüfen', blocking: false },
      { message: 'Titel fehlt', blocking: true },
    ]
    assert.deepEqual(warnNotes({ row: { ...p.row, match_note: note }, problems }, 'Evtl. Zahlung zu Rechnung 2026-0099'), [
      { raw: 'Evtl. Zahlung zu Rechnung 2026-0099' },
      { raw: '⚠ Beleg mit 7,77 € gefunden — nicht angehängt' },
      { raw: '⚠ Buchungsregel „Cloudspeicher Muster“: 20 % laut Regel, Beleg sagt 0 %' },
      { key: 'expenses.ai.note.handReceipt' },
      { key: 'expenses.ai.note.noText' },
      { raw: 'Lieferdatum nach dem Zahlungsdatum — prüfen' },
    ])
    assert.deepEqual(warnNotes({ row: { ...p.row, match_note: 'Regel: Cloudspeicher Muster' }, problems: [] }), [])
  })

  test('problemField: every code, both kinds', () => {
    const codes: ProblemCode[] = ['vatin_missing', 'cost_account_missing', 'tax_account_missing', 'account_gone', 'rate', 'ba', 'ba_tax', 'split_sum', 'year', 'invoice_date_missing', 'invoice_year']
    assert.deepEqual(codes.map(c => problemField(c, 'expense')), [
      'vatin', 'cost_account_id', 'purchasetax_account_id', null, 'tax_percent', 'deductibility_amount_percent', 'deductibility_tax_percent', 'split', 'date', 'date_invoice', 'date_invoice',
    ])
    assert.deepEqual(codes.map(c => problemField(c, 'bank_income')), [null, 'revenue_account_id', 'vat_account_id', null, 'vat_percent', null, null, null, 'date', null, 'date_invoice'])
    assert.equal(problemField(undefined, 'expense'), null)
  })

  test('shortProblem: split line, credit fallback, account_gone with its year', () => {
    assert.deepEqual(shortProblem({ message: 'Zeile 1: 19 % … — x', blocking: true, code: 'rate', line: 0 }, 'expense', 2026),
      { key: 'expenses.problem.inLine', params: { n: 1, text: { key: 'expenses.problem.rate' } } })
    // a credit's account problems say the server's words (Ertragskonto, Umsatzsteuerkonto)
    assert.deepEqual(shortProblem({ message: 'Ertragskonto fehlt', blocking: true, code: 'cost_account_missing' }, 'bank_income', 2026), { raw: 'Ertragskonto fehlt' })
    assert.deepEqual(shortProblem({ message: 'Umsatzsteuerkonto fehlt', blocking: true, code: 'tax_account_missing' }, 'bank_income', 2026), { raw: 'Umsatzsteuerkonto fehlt' })
    assert.deepEqual(shortProblem({ message: 'USt-Satz ungültig', blocking: true, code: 'rate' }, 'bank_income', 2026), { key: 'expenses.problem.rate' })
    const gone = shortProblem({ message: 'Steuerkonto #11 gibt es in 2027 nicht — anderes wählen', blocking: true, code: 'account_gone' }, 'expense', 2027)
    assert.deepEqual([say(de, gone), say(en, gone)], ['Konto fehlt in 2027', 'Account missing in 2027'])
    // no code: the server's words up to „ — “
    assert.deepEqual(shortProblem({ message: 'Titel zu lang — kürzen', blocking: true }, 'expense', 2026), { raw: 'Titel zu lang' })
  })
})

describe('a statement of 36 made-up debits', () => {
  function statement(): PlaceLine[] {
    const lines: PlaceLine[] = [
      F.receiptTick(),
      F.d15(),
      shown(bankLine(card(10, 'MUSTER KABEL GMBH'), {}, -49.9, '01.12.2026')),
    ]
    for (let i = 0; i < 13; i++) {
      const date = `${[11, 14, 15, 19, 21, 22, 24, 26, 27, 29][i % 10]}.11.2026`
      lines.push(shown(bankLine(card(20 + i, 'CLOUDSPEICHER MUSTER'), { status: 'booked', receipt_path: BELEG }, -12.5, date), [CLOUD],
        { booking: booking(String(900001 + i), NOW) }))
    }
    const before = { gate: LINE_TEXT.beforeSwitch(SWITCH) }
    lines.push(shown(bankLine(card(40, 'MUSTER KARTENABRECHNUNG'), {}, -3.2, '15.10.2026'), [], before, { duplicate_of: dupOf(900101, true, 'Muster Kartenabrechnung') }))
    lines.push(shown(bankLine(card(41, 'MUSTER OFFICE-PAKET'), {}, -9.99, '16.10.2026'), [], before, { duplicate_of: dupOf(900102, false, 'Muster Office-Paket') }))
    for (let i = 0; i < 17; i++) {
      lines.push(shown(bankLine(card(50 + i, 'CLOUDSPEICHER MUSTER'), {}, -12.5, `${String(1 + i).padStart(2, '0')}.10.2026`), [CLOUD], before))
    }
    lines.push(shown(bankLine(card(70, 'MUSTER IMBISS'), {}, -18.4, '19.11.2026'), [], {}, { duplicate_of: dupOf(900103, true, 'Muster Imbiss') }))
    return lines
  }

  test('3 / 0 / 33: headline, sub-line, Erledigt parts', () => {
    const lines = statement()
    assert.equal(lines.length, 36)
    const places = lines.map(p => placeOf(p, ctx))
    const s = summaryOf(places, { file: true })
    assert.deepEqual([s.needs, s.ready, s.done, s.booked, s.total], [3, 0, 33, 13, 36])
    assert.deepEqual(s.doneBy, { inBookamat: 1, booked: 13, skipped: 0, notHere: 0, beforeSwitch: 19 })
    assert.equal(say(de, s.headline), 'Noch 3 Zeilen brauchen dich')
    assert.equal(say(de, s.sub), '33 von 36 Abbuchungen dieses Auszugs erledigt')
    assert.deepEqual(s.doneLine.map(x => say(de, x)), ['13 gebucht', '19 bucht Bookmatic', '1 schon in Bookamat'])
    assert.equal(say(de, s.aria), '13 gebucht, 20 sonst erledigt, 0 bereit, 3 brauchen dich')
    assert.equal(say(de, summaryOf(places.slice(2), { file: true }).aria), '13 gebucht, 20 sonst erledigt, 0 bereit, 1 braucht dich')
    assert.equal(say(en, summaryOf(places.slice(2), { file: true }).aria), '13 booked, 20 otherwise done, 0 ready, 1 needs you')
    assert.equal(say(en, s.headline), '3 lines still need you')
    // the open lines of earlier statements only
    assert.deepEqual(summaryOf(places, { file: false }).sub, { key: 'expenses.sum.openOnly' })
    // the order: the three open lines by rank then date, „Erledigt“ by sub-group then date
    const sorted = sortPlaces(places)
    assert.deepEqual(sorted.slice(0, 3).map(pl => [pl.kind, pl.date]), [['receipt', '2026-12-03'], ['receipt', '2026-12-05'], ['unknown', '2026-12-01']])
    assert.deepEqual([...new Set(sorted.slice(3).map(pl => pl.kind))], ['inBookamat', 'booked', 'beforeSwitch'])
    // one open line left, then none: „Noch 1 Zeile“, then „Alles erledigt“
    assert.equal(say(de, summaryOf(places.slice(2), { file: true }).headline), 'Noch 1 Zeile braucht dich')
    assert.equal(say(de, summaryOf(places.slice(3), { file: true }).headline), '✓ Alles erledigt')
    const withReady = [placeOf(F.ready(), ctx), ...places.slice(3)]
    assert.equal(say(de, summaryOf(withReady, { file: true }).headline), '1 Zeile bereit zum Buchen')
  })

  test('no switch-over date: noSwitch headline, never „Alles erledigt“', () => {
    const c = { ...ctx, switchFrom: null }
    const places = [F.noSwitch(), F.noSwitch(), F.booked()].map(p => placeOf(p, c))
    assert.deepEqual(places.map(pl => pl.group), ['done', 'done', 'done'])
    const s = summaryOf(places, { file: true, noSwitch: true })
    assert.deepEqual(s.headline, { key: 'expenses.sum.noSwitch' })
    assert.equal(say(de, s.headline), 'Noch kein Umstellungsdatum — Mado bucht hier nichts')
    assert.deepEqual(summaryOf(places, { file: true }).headline, { key: 'expenses.sum.allDone' })
    // a line that needs the owner still says so first
    assert.deepEqual(summaryOf([...places, placeOf(F.attachLater(), c)], { file: true, noSwitch: true }).headline, { key: 'expenses.sum.needsOne', params: { count: 1 } })
  })
})

describe('invariants', () => {
  test('bookable ⇒ not done; ticked ⇒ ready or failedBooking; done ⇒ not bookable; ready ⇔ ticked', () => {
    const all = catalogue()
    assert.ok(all.length >= 35)
    const groups = new Set<string>()
    for (const { name, p, c } of all) {
      const pl = placeOf(p, c)
      groups.add(`${pl.group}/${pl.kind}`)
      if (p.bookable) assert.notEqual(pl.group, 'done', name)
      if (pl.group === 'done') assert.equal(p.bookable, false, name)
      if (p.ticked) assert.ok(pl.group === 'ready' || pl.kind === 'failedBooking', name)
      if (pl.group === 'ready') assert.equal(p.ticked, true, name)
      if (pl.kind !== 'failedBooking') assert.equal(pl.group === 'ready', p.ticked, name)
      assert.deepEqual([pl.bookable, pl.ticked, pl.id], [p.bookable, p.ticked, p.v.line.id], name)
    }
    // every kind of §3.1 is reached by a real line
    assert.deepEqual([...groups].sort(), [
      'done/beforeSwitch', 'done/booked', 'done/inBookamat', 'done/notHere', 'done/skipped',
      'needs/attachLater', 'needs/blocking', 'needs/checkFailed', 'needs/choice', 'needs/currency', 'needs/failedBooking', 'needs/invalid',
      'needs/pending', 'needs/possible', 'needs/receipt', 'needs/review', 'needs/unknown', 'ready/ready',
    ])
  })

  test('hint: 1–2 parts in needs (3 with a page hint), none in done', () => {
    for (const { name, p, c } of catalogue()) {
      const pl = placeOf(p, c)
      const own = c.pageHints?.[p.v.line.line_key] ? 1 : 0
      if (pl.group === 'needs') assert.ok(pl.hint.length >= 1 + own && pl.hint.length <= 2 + own, `${name}: ${pl.hint.length}`)
      if (pl.group === 'ready') assert.equal(pl.hint.length, own, name)
      if (pl.group === 'done') assert.deepEqual(pl.hint, [], name)
      // a second part is red: the first blocking problem
      if (pl.hint.length - own === 2) assert.equal(pl.hint[1].tone, 'error', name)
    }
    const hinted = F.d15()
    const pl = placeOf(hinted, { ...ctx, pageHints: { [hinted.v.line.line_key]: 'Evtl. Zahlung zu Rechnung 2026-0099' } })
    assert.equal(pl.hint.length, 3)
  })

  test('every Text renders in de and en without a bare key or a {placeholder}', () => {
    const keys = (x: Text): DictKey[] => 'raw' in x ? [] : [x.key, ...Object.values(x.params ?? {}).flatMap(v =>
      typeof v === 'string' || typeof v === 'number' ? [] : Array.isArray(v) ? (v as Text[]).flatMap(keys) : keys(v as Text))]
    const has = (lang: UiLang, key: string) => typeof key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], getDict(lang)) === 'string'
    const texts: [string, Text][] = []
    for (const { name, p, c } of catalogue()) {
      const pl = placeOf(p, c)
      texts.push([`${name} chip`, pl.chip.text], ...pl.hint.map((h, i) => [`${name} hint ${i}`, h.text] as [string, Text]))
      if (pl.chip.title) texts.push([`${name} title`, pl.chip.title])
      for (const item of needsOf(p, pl, c)) {
        if (item.kind === 'problem') texts.push([`${name} problem`, item.short])
        if (item.kind === 'unknown') texts.push([`${name} lead`, item.lead])
        if (item.kind === 'aiError') texts.push([`${name} aiError`, item.text])
      }
      for (const x of okayOf(p, pl, c)) texts.push([`${name} okay`, x])
      for (const x of warnNotes(p)) texts.push([`${name} warn`, x])
    }
    const s = summaryOf(catalogue().map(({ p, c }) => placeOf(p, c)), { file: true })
    texts.push(['headline', s.headline], ['sub', s.sub], ['aria', s.aria], ...s.doneLine.map(x => ['doneLine', x] as [string, Text]))
    for (const [k, ready] of [[0, 0], [0, 2], [1, 0]]) {
      const places = [...Array(k).fill({ group: 'needs', kind: 'receipt', rank: 5 }), ...Array(ready).fill({ group: 'ready', kind: 'ready', rank: 0 })]
      for (const o of [{ file: false }, { file: true, noSwitch: true }]) texts.push(['summary', summaryOf(places, o).headline], ['summary', summaryOf(places, o).sub])
    }
    texts.push(['allDone', summaryOf([], { file: true }).headline])
    const results: LineResult[] = [
      { id: 'a', status: 'booked', bookingId: '900001', year: 2026, date: '2026-12-09', title: 't', corrections: [], receiptError: null },
      err('b', 'timeout'), err('c', 'db_write'), { id: 'd', status: 'duplicate', existing: { ...dupOf(900105, true) } },
    ]
    for (const items of [results, results.slice(0, 1), results.slice(1), [results[0], results[2]]]) for (const x of resultHead(items).parts) texts.push(['result', x])
    for (const g of groupFailures([err('b', 'timeout'), err('e', 'problems', 'x', { problems: [{ message: 'x', blocking: true, code: 'ba' }] })], r => r.error, () => null, () => null)) {
      texts.push(['failure', g.reason])
    }
    for (const code of ['receipt_unavailable', 'receipt_load_failed', 'timeout']) texts.push(['reason', rowReason(err('a', code), 'expense', 2026)])
    for (const certain of [true, false]) texts.push(['reason', rowReason({ id: 'a', status: 'duplicate', existing: { ...dupOf(900105, certain) } }, 'expense', 2026)])
    const codes: ProblemCode[] = ['vatin_missing', 'cost_account_missing', 'tax_account_missing', 'account_gone', 'rate', 'ba', 'ba_tax', 'split_sum', 'year', 'invoice_date_missing', 'invoice_year']
    for (const code of codes) texts.push(['problem', shortProblem({ message: 'x', blocking: true, code }, 'expense', 2026)], ['problem', shortProblem({ message: 'x', blocking: true, code, line: 2 }, 'expense', 2026)])
    const seen = new Set<string>()
    for (const [name, x] of texts) {
      for (const key of keys(x)) {
        seen.add(key)
        for (const lang of ['de', 'en'] as const) assert.ok(has(lang, key), `${name}: ${lang} ${key}`)
      }
      for (const t of [de, en]) {
        const out = say(t, x)
        assert.ok(out.length > 0, name)
        assert.ok(!/\{\w+\}/.test(out), `${name}: ${out}`)
      }
    }
    // the new keys of this module, each said at least once
    for (const key of ['expenses.hint.unknownSet', 'expenses.hint.reason.receiptLoad', 'expenses.problem.ba_tax', 'expenses.problem.inLine', 'expenses.sum.noSwitch', 'expenses.result.openPart']) {
      assert.ok(seen.has(key), key)
    }
  })
})

describe('order and pinning', () => {
  const at = (id: string, group: Place['group'], rank: number, date: string) => ({ id, group, rank, date })

  test('sort: needs by rank then date, ready by date, done by sub-group then date; stable', () => {
    const places = [
      at('d1', 'done', 4, '2026-10-01'), at('d2', 'done', 1, '2026-12-09'), at('d3', 'done', 1, '2026-11-11'), at('d4', 'done', 0, '2026-12-11'),
      at('r1', 'ready', 0, '2026-12-08'), at('r2', 'ready', 0, '2026-12-06'),
      at('n1', 'needs', 7, '2026-11-19'), at('n2', 'needs', 5, '2026-12-11'), at('n3', 'needs', 5, '2026-12-07'), at('n4', 'needs', 0, '2026-12-12'),
      at('n6', 'needs', 5, '2026-12-07'), at('n5', 'needs', 5, '2026-12-07'),
    ]
    const want = ['n4', 'n3', 'n5', 'n6', 'n2', 'n1', 'r2', 'r1', 'd4', 'd3', 'd2', 'd1']
    assert.deepEqual(sortPlaces(places).map(p => p.id), want)
    assert.deepEqual(sortPlaces([...places].reverse()).map(p => p.id), want)
    // the input is left as it was
    assert.equal(places[0].id, 'd1')
  })

  test('the open row keeps its group while held, moves on release with an announcement', () => {
    const p = F.receiptTick()
    const pl = placeOf(p, ctx)
    const first = holdPlaces([pl], new Set([pl.id]), {})
    assert.deepEqual(first.pins, { [pl.id]: { group: 'needs', rank: 5, status: 'open' } })
    assert.deepEqual([first.shown[0], first.moved], [pl, []])
    // its Beleg came: „Bereit“ now, but it stays where it was while open
    const nowReady: Place = { ...pl, group: 'ready', kind: 'ready', rank: 0, hint: [] }
    const second = holdPlaces([nowReady], new Set([pl.id]), first.pins)
    assert.deepEqual([second.shown[0].group, second.shown[0].rank, second.shown[0].kind, second.moved], ['needs', 5, 'ready', []])
    assert.deepEqual(second.pins, first.pins)
    // closed: it moves, said once
    const third = holdPlaces([nowReady], new Set(), second.pins)
    assert.deepEqual([third.shown[0], third.moved, third.pins], [nowReady, [{ id: pl.id, group: 'ready', from: first.pins[pl.id] }], {}])
    assert.deepEqual(holdPlaces([nowReady], new Set(), third.pins).moved, [])
  })

  test('a held done row that becomes bookable leaves done at once', () => {
    const pl = placeOf(F.skipped(), ctx)
    const first = holdPlaces([pl], new Set([pl.id]), {})
    assert.deepEqual(first.pins[pl.id], { group: 'done', rank: 2, status: 'skipped' })
    // „Wieder öffnen“: open and bookable now — still held, it is pinned where it stands now
    const reopened = placeOf(F.receiptTick(), ctx)
    const moved = { ...reopened, id: pl.id }
    const second = holdPlaces([moved], new Set([pl.id]), first.pins)
    assert.deepEqual([second.shown[0].group, second.shown[0].kind, second.pins, second.moved],
      ['needs', 'receipt', { [pl.id]: { group: 'needs', rank: 5, status: 'open' } }, [{ id: pl.id, group: 'needs', from: first.pins[pl.id] }]])
    assert.deepEqual(holdPlaces([moved], new Set([pl.id]), second.pins).moved, [])
    // not bookable: opened again all the same, it leaves „Erledigt“ at once (its status changed)
    const reopenedRate = holdPlaces([{ ...placeOf(F.receiptRate(), ctx), id: pl.id }], new Set([pl.id]), first.pins)
    assert.deepEqual([reopenedRate.shown[0].group, reopenedRate.moved.map(m => m.group)], ['needs', ['needs']])
  })

  test('a held row that is booked or skipped leaves its pin at once, counted where it stands', () => {
    // the open row in „Bereit“, booked: in „Erledigt › Gebucht“ at once, the counts with it
    const ready = placeOf(F.ready(), ctx)
    const held = new Set([ready.id])
    const first = holdPlaces([ready], held, {})
    assert.deepEqual(first.pins[ready.id], { group: 'ready', rank: 0, status: 'open' })
    const bookedNow = { ...placeOf(F.booked(), ctx), id: ready.id }
    const second = holdPlaces([bookedNow], held, first.pins)
    assert.deepEqual([second.shown[0].group, second.shown[0].kind, second.moved], ['done', 'booked', [{ id: ready.id, group: 'done', from: first.pins[ready.id] }]])
    const sum = summaryOf(second.shown, { file: true })
    assert.deepEqual([sum.ready, sum.booked, sum.done], [0, 1, 1])
    assert.equal(say(de, sum.headline), '✓ Alles erledigt')
    // the open row in „Braucht dich“, skipped: in „Erledigt › Übersprungen“ at once
    const needs = placeOf(F.receiptRate(), ctx)
    const pinned = holdPlaces([needs], new Set([needs.id]), {}).pins
    const skippedNow = holdPlaces([{ ...placeOf(F.skipped(), ctx), id: needs.id }], new Set([needs.id]), pinned)
    assert.deepEqual([skippedNow.shown[0].group, skippedNow.shown[0].kind, summaryOf(skippedNow.shown, { file: true }).needs], ['done', 'skipped', 0])
    assert.equal(say(de, summaryOf(skippedNow.shown, { file: true }).sub), '1 von 1 Abbuchungen dieses Auszugs erledigt')
    // another change while held (its Beleg came): it keeps its place
    const nowReady = { ...placeOf(F.ready(), ctx), id: needs.id }
    assert.deepEqual(holdPlaces([nowReady], new Set([needs.id]), pinned).shown[0].group, 'needs')
  })

  test('nextInGroup: the row after a place in its group as shown, where it stood when it left', () => {
    const at = (id: string, group: Place['group'], rank: number, date: string) => ({ id, group, rank, date })
    const shownNow = sortPlaces([
      at('n1', 'needs', 5, '2026-12-01'), at('n3', 'needs', 5, '2026-12-05'), at('n4', 'needs', 7, '2026-12-02'),
      at('r1', 'ready', 0, '2026-12-03'), at('n2', 'done', 2, '2026-12-03'),
    ])
    // n2 stood in „Braucht dich“ (rank 5, 03.12.) and was skipped: the next is n3
    assert.equal(nextInGroup(shownNow, at('n2', 'needs', 5, '2026-12-03')), 'n3')
    assert.equal(nextInGroup(shownNow, at('n3', 'needs', 5, '2026-12-05')), 'n4')
    // the last of its group: none
    assert.equal(nextInGroup(shownNow, at('n4', 'needs', 7, '2026-12-02')), null)
    assert.equal(nextInGroup(shownNow, at('x', 'ready', 0, '2026-12-09')), null)
  })

  test('samePins and doneGroupOf', () => {
    const x: Pin = { group: 'needs', rank: 5, status: 'open' }
    const y: Pin = { group: 'done', rank: 1, status: 'booked' }
    const a: Record<string, Pin> = { x, y }
    assert.equal(samePins(a, { y: { ...y }, x: { ...x } }), true)
    assert.equal(samePins({}, {}), true)
    assert.equal(samePins(a, { x }), false)
    assert.equal(samePins(a, { x, z: y }), false)
    assert.equal(samePins(a, { x: { ...x, rank: 4 }, y }), false)
    assert.equal(samePins(a, { x: { ...x, group: 'ready' }, y }), false)
    assert.equal(samePins(a, { x: { ...x, status: 'skipped' }, y }), false)
    // an inherited key is not the pin's own
    const inherited = Object.assign(Object.create({ y }), { x, z: 1 })
    assert.equal(samePins(a, inherited), false)
    assert.equal(doneGroupOf({ group: 'needs', kind: 'receipt', rank: 5 }), null)
    assert.equal(doneGroupOf({ group: 'done', kind: 'booked', rank: 1 }), 'booked')
    // held in „Erledigt“ with another kind: the pinned rank's sub-group
    assert.equal(doneGroupOf({ group: 'done', kind: 'receipt', rank: 2 }), 'skipped')
    assert.equal(doneGroupOf({ group: 'done', kind: 'receipt', rank: 9 }), 'notHere')
    // and the summary counts it there
    assert.deepEqual(summaryOf([{ group: 'done', kind: 'receipt', rank: 1 }], { file: true }).doneBy.booked, 1)
  })

  test('holdPlaces is idempotent (pins in = pins out)', () => {
    const places = [F.receiptTick(), F.booked(), F.ready(), F.d15()].map(p => placeOf(p, ctx))
    const held = new Set([places[0].id, places[1].id])
    const first = holdPlaces(places, held, {})
    const second = holdPlaces(places, held, first.pins)
    assert.ok(samePins(first.pins, second.pins))
    assert.deepEqual([second.shown, second.moved], [first.shown, []])
    assert.deepEqual(Object.keys(first.pins).sort(), [places[0].id, places[1].id].sort())
    // unchanged places come back as they were
    assert.ok(second.shown.every((pl, i) => pl === places[i]))
  })
})

describe('Ergebnis', () => {
  const booked = (id: string, o: Partial<Extract<LineResult, { status: 'booked' }>> = {}): LineResult =>
    ({ id, status: 'booked', bookingId: id, year: 2026, date: '2026-12-07', title: 't', corrections: [], receiptError: null, ...o })
  const now = (state: Record<string, { bookable: boolean; checked: boolean }>) => (id: string) => state[id] ?? null
  const expense = () => ({ kind: 'expense' as const, year: 2026 })

  test('one correction group of 4 (dates removed); two receiptError groups', () => {
    const items = ['900011', '900012', '900013', '900014'].map((id, i) => booked(id, {
      corrections: [`Rechnungsdatum fehlte — Zahlungsdatum 2026-12-0${i + 6} eingesetzt, bitte prüfen`],
      receiptError: i < 2 ? LINE_TEXT.receiptNotFound : i === 2 ? LINE_TEXT.receiptAttachNoTime : null,
    }))
    const { corrections, receiptErrors } = groupCorrections(items)
    assert.deepEqual(corrections, [{ text: 'Rechnungsdatum fehlte — Zahlungsdatum eingesetzt, bitte prüfen', ids: ['900011', '900012', '900013', '900014'] }])
    assert.deepEqual(receiptErrors, [
      { text: LINE_TEXT.receiptNotFound, ids: ['900011', '900012'] },
      { text: LINE_TEXT.receiptAttachNoTime, ids: ['900013'] },
    ])
    // the errors have none
    assert.deepEqual(groupCorrections([err('a', 'timeout', LINE_TEXT.noTime, { corrections: ['x'] })]), { corrections: [], receiptErrors: [] })
  })

  test('one failure group of 3 timeouts, retick only bookable and unticked; receipt_no_time joins it', () => {
    const items = [
      err('a', 'timeout', LINE_TEXT.noTime), err('b', 'timeout', LINE_TEXT.noTime), err('c', 'timeout', LINE_TEXT.noTime),
      err('d', 'receipt_no_time', LINE_TEXT.receiptNoTime), booked('900015'),
    ]
    const groups = groupFailures(items, r => r.error, now({
      a: { bookable: true, checked: false }, b: { bookable: true, checked: true }, c: { bookable: false, checked: false }, d: { bookable: true, checked: false },
    }), expense)
    assert.deepEqual(groups.map(g => [g.key, g.reason, g.ids, g.retick]), [['noTime', { key: 'expenses.result.noTime' }, ['a', 'b', 'c', 'd'], ['a', 'd']]])
  })

  test('receipt_unavailable by its worded reason; receipt_load_failed never reticked', () => {
    const worded = (r: Extract<LineResult, { status: 'error' }>) => r.reason ? `Beleg: ${r.reason}` : r.error
    const items = [
      err('a', 'receipt_unavailable', LINE_TEXT.receiptUnavailable('nicht gefunden'), { reason: 'nicht gefunden' }),
      err('b', 'receipt_unavailable', LINE_TEXT.receiptUnavailable('nicht gefunden'), { reason: 'nicht gefunden' }),
      err('c', 'receipt_unavailable', LINE_TEXT.receiptUnavailable('kein PDF'), { reason: 'kein PDF' }),
      err('d', 'receipt_load_failed', LINE_TEXT.receiptLoadFailed('Zeitüberschreitung'), { reason: 'Zeitüberschreitung' }),
    ]
    const groups = groupFailures(items, worded, () => ({ bookable: true, checked: false }), expense)
    assert.deepEqual(groups.map(g => [g.reason, g.ids, g.retick]), [
      [{ raw: 'Beleg: nicht gefunden' }, ['a', 'b'], []],
      [{ raw: 'Beleg: kein PDF' }, ['c'], []],
      [{ raw: 'Beleg: Zeitüberschreitung' }, ['d'], []],
    ])
  })

  test('problems grouped by their short text', () => {
    const rate = (m: string): BookingProblem[] => [{ message: m, blocking: true, code: 'rate' }]
    const items = [
      err('a', 'problems', 'x', { problems: rate('19 % ist kein österreichischer Steuersatz — x') }),
      err('b', 'problems', 'x', { problems: rate('USt-Satz ungültig') }),
      err('c', 'problems', 'x', { problems: [{ message: 'nur ein Hinweis', blocking: false }, { message: '„IG Erwerb“ braucht die UID — x', blocking: true, code: 'vatin_missing' }] }),
      err('d', 'problems', 'Titel fehlt — eintragen', { problems: [{ message: 'nur ein Hinweis', blocking: false }] }),
      err('e', 'problems', 'x', { problems: [{ message: 'Ertragskonto fehlt', blocking: true, code: 'cost_account_missing' }] }),
    ]
    const kinds: Record<string, 'expense' | 'bank_income'> = { e: 'bank_income' }
    const groups = groupFailures(items, r => r.error, () => null, id => ({ kind: kinds[id] ?? 'expense', year: 2026 }))
    assert.deepEqual(groups.map(g => [g.reason, g.ids]), [
      [{ key: 'expenses.problem.rate' }, ['a', 'b']],
      [{ key: 'expenses.problem.vatin_missing' }, ['c']],
      [{ raw: 'Titel fehlt — eintragen' }, ['d']],
      [{ raw: 'Ertragskonto fehlt' }, ['e']],
    ])
  })

  test('db_write is open, not failed: resultHead mixed + openPart', () => {
    const items = [booked('900016'), booked('900017'), err('c', 'db_write', 'In Bookamat gebucht (#900018), in Mado aber nicht vermerkt — erneut buchen vermerkt sie')]
    const head = resultHead(items)
    assert.deepEqual(head, { tone: 'mixed', parts: [{ key: 'expenses.result.all', params: { count: 2 } }, { key: 'expenses.result.openPart', params: { count: 1 } }] })
    assert.equal(head.parts.map(x => say(de, x)).join(' · '), '2 gebucht · 1 offen')
    assert.deepEqual(groupFailures(items, r => r.error, () => null, expense), [])
    // nothing booked, nothing failed: „Nichts gebucht · 1 offen“ (not „· 1 Zeilen“)
    const unsettledOnly = resultHead([err('c', 'unconfirmed', LINE_TEXT.unconfirmed)])
    assert.deepEqual(unsettledOnly, { tone: 'none', parts: [{ key: 'expenses.result.noneBare' }, { key: 'expenses.result.openPart', params: { count: 1 } }] })
    assert.equal(unsettledOnly.parts.map(x => say(de, x)).join(' · '), 'Nichts gebucht · 1 offen')
    assert.equal(say(de, resultHead([err('c', 'db_write', 'x')]).parts[0]), 'Nichts gebucht')
  })

  test('resultHead ok / none / mixed', () => {
    assert.deepEqual(resultHead([booked('900016'), booked('900017')]), { tone: 'ok', parts: [{ key: 'expenses.result.all', params: { count: 2 } }] })
    assert.deepEqual(resultHead([err('a', 'timeout'), err('b', 'refused')]), { tone: 'none', parts: [{ key: 'expenses.result.none', params: { count: 2 } }] })
    // „{n} Zeilen“ counts the lines not booked — not those left out (skipped) — and has a singular
    const one = resultHead([err('a', 'timeout'), { id: 'b', status: 'skipped', reason: 'Bereits gebucht' } as LineResult])
    assert.deepEqual(one, { tone: 'none', parts: [{ key: 'expenses.result.noneOne', params: { count: 1 } }] })
    assert.deepEqual([say(de, one.parts[0]), say(en, one.parts[0])], ['Nichts gebucht · 1 Zeile', 'Nothing booked · 1 line'])
    assert.deepEqual(resultHead([{ id: 'b', status: 'skipped', reason: 'Bereits gebucht' } as LineResult]), { tone: 'none', parts: [{ key: 'expenses.result.noneBare' }] })
    const mixed = resultHead([booked('900016'), err('a', 'timeout'), { id: 'b', status: 'duplicate', existing: { ...dupOf(900105, true) } }])
    assert.deepEqual(mixed, { tone: 'mixed', parts: [{ key: 'expenses.result.mixed', params: { booked: 1, failed: 2 } }] })
    assert.equal(say(de, mixed.parts[0]), '1 gebucht · 2 nicht gebucht')
  })

  test('bookedRange consecutive or not', () => {
    assert.deepEqual(bookedRange(['900003', '900001', '900002'].map(id => booked(id))), { count: 3, first: '900001', last: '900003', consecutive: true })
    assert.deepEqual(bookedRange(['900001', '900005'].map(id => booked(id))), { count: 2, first: '900001', last: '900005', consecutive: false })
    assert.deepEqual(bookedRange([booked('900009'), err('a', 'timeout')]), { count: 1, first: '900009', last: '900009', consecutive: true })
    assert.equal(bookedRange([err('a', 'timeout')]), null)
  })
})

describe('pinned to the server\'s words', () => {
  test('currencyGate === LINE_TEXT.currency (USD, CHF)', () => {
    for (const c of ['USD', 'CHF']) assert.equal(currencyGate(c), LINE_TEXT.currency(c))
  })

  test('UNSETTLED_CODES === mcp/actions/book-expenses.ts UNSETTLED_CODES', () => {
    assert.deepEqual([...UNSETTLED_CODES].sort(), [...MCP_UNSETTLED].sort())
  })
})
