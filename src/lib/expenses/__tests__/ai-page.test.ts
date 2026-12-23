import './owner'
// Claude's suggestions as the „Kontoauszug“ page shows and asks for them (PR 9c,
// lib/expenses/ai-page.ts): which lines „KI fragen“ can ask about (as the classify route takes
// them), which the page asks about by itself after an upload (decision D14: debits from the
// switch-over date on, never asked or failed; D23: asked again once a Beleg read on this visit
// outdates the answer; an Amazon debit only once its Beleg is there; „Belege ablegen“ holding
// „N buchen“), the safety net of D15 (1) as the line's editor shows it („ohne Beleg“), the
// notes the page words itself, and the page's modules staying client-safe.
// Made-up accounts, names, IBANs and UIDs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { aiAskable, aiSuggestionOf, amazonWaiting, askCapped, autoAskDue, noteKind, noteLines, noteParts, ownerDecided, receiptAttached, receiptNet, rereadDue, type AiLine } from '../ai-page'
import { autoAskAllowed, AI_AUTO_RETRIES, AI_LISTS_MISSING_NOTE, AI_OUTDATED_NOTE, AI_SKIPPED_NOTE, AI_UNREADABLE_NOTE, BELEG_NET_NOTE, HAND_RECEIPT_AI_NOTE } from '../ai-answer'
import { RECEIPT_NO_TEXT_NOTE } from '../receipt-match'
import { PRIVATE_DEPOSIT_RULE_NOTE } from '../analyse'
import { ruleFactNotes } from '../rule-facts'
import { classifierFacts } from '../classifier-guards'
import { transactionOfCells } from '../csv-parser'
import { vendorOf } from '../rules'
import { TEST_OWNER } from './owner'
import type { AiSuggestion, BookamatAccounts, EasybankTransaction, MatchedIncomeTransaction, MatchedTransaction } from '../types'
import type { BookingRule } from '@/types'

const OWN = 'AT611904300234573201'
const NOW = '2026-11-20T08:00:00Z'
const LISTS: BookamatAccounts = {
  year: 2026,
  cost_accounts: [
    { id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 13, name: 'Privatentnahmen (allgemein)', purchasetaxaccounts: [{ id: 23, name: 'Keine Vorsteuer' }], deductibility_tax_percent: '0.00', deductibility_amount_percent: '0.00' },
  ],
  purchasetax_accounts: [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00'] },
    { id: 22, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00'] },
    { id: 23, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] },
  ],
  bank_accounts: [{ id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}

const tx = (text: string, amount: number, date = '15.07.2026'): EasybankTransaction => {
  const t = transactionOfCells([OWN, text, date, date, amount.toFixed(2).replace('.', ','), 'EUR'])
  assert.ok(t, text)
  return t
}
const SOFT = tx('Abbuchung SEPA-Lastschrift OG/900002031|BKAUATWWXXX AT000000000000000021 Muster Software GmbH|Abo Juli 2026', -49.9)
const OWN_TRANSFER = tx(`Abbuchung Dauerauftrag BG/900001021|BKAUATWWXXX AT000000000000000001 ${TEST_OWNER.name}|Privat`, -500)
const CREDIT = tx('Gutschrift Überweisung FE/900002044|BKAUATWWXXX AT000000000000000044 Muster Studio GmbH|Projekt Juli', 480)
const DEPOSIT = tx(`Gutschrift Überweisung FE/900002060|BKAUATWWXXX AT000000000000000060 ${TEST_OWNER.name}|Private Einzahlung`, 500)

const SUGGESTION: AiSuggestion = {
  cost_account_id: 11, purchasetax_account_id: 21, bank_account_id: 41, tax_percent: 20, deductibility_amount_percent: 100,
  country: '', supplier_region: 'AT', vatin: '', title: 'Muster Software – Juli 2026', category: 'Software', reasoning: 'Abo.',
  requires_invoice: true, certainty: 'hoch', uncertain: [], source: 'ai',
}
const debitRow = (t = SOFT, o: Partial<MatchedTransaction> = {}): MatchedTransaction => ({
  transaction: t, vendor: null, confidence: 0, gmail_message_id: null, gmail_subject: null, gmail_date: null, pdf_attachment_name: null,
  pdf_base64: null, extracted_invoice_date: null, extracted_invoice_number: null, extracted_amount: null, title: t.counterparty,
  status: 'unknown_vendor', ...o,
})
const creditRow = (t = CREDIT, o: Partial<MatchedIncomeTransaction> = {}): MatchedIncomeTransaction => ({
  transaction: t, drive_file_id: null, drive_file_name: null, pdf_base64: null, extracted_invoice_number: null, extracted_invoice_date: null,
  extracted_amount: null, title: t.counterparty, status: 'unknown', ...o,
})
const view = (kind: AiLine['kind'], o: { line?: Partial<AiLine['line']> } & Partial<Omit<AiLine, 'line'>> = {}): AiLine => {
  const { line, ...rest } = o
  return {
    kind,
    line: {
      id: '11111111-1111-4111-8111-111111111111', line_key: 'key-1', statement_iban: OWN, booked_on: '2026-07-15', value_on: null,
      amount: kind === 'expense' ? -49.9 : 480, currency: 'EUR', counterparty: '', fee: null, status: 'open', review: {}, receipt_path: null,
      receipt_name: null, receipt_search: null, receipt_gmail: null, bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW,
      ...line,
    },
    madoDocument: null, accountGate: null, invoicePayment: false, ai: null, ...rest,
  }
}
const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name'>): BookingRule => ({
  active: true, category: '', match_strings: ['MUSTER SOFTWARE'], email_sender: '', email_body_keywords: [], cost_account: 'Lizenzgebühren',
  tax_account: 'Vorsteuer Inland', bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '',
  title_template: '{vendor} {month_short}', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '',
  skip_receipt: false, created_at: NOW, updated_at: NOW, ...o,
})
const PENDING = { year: 2026, kind: 'expense' as const, booking_id: null, amount: 49.9, date: '2026-07-15', title: 'x', at: NOW }

describe('„KI fragen“: the lines Claude can be asked about, as the classify route takes them', () => {
  test('a debit no Buchungsregel and no fixed rule books; not a rule’s row, rules to choose among, an own transfer', () => {
    assert.equal(aiAskable(view('expense'), debitRow()), true)
    const r = vendorOf(rule({ id: 'r-1', name: 'Muster Software' }), LISTS)
    assert.equal(aiAskable(view('expense'), debitRow(SOFT, { vendor: r })), false)
    assert.equal(aiAskable(view('expense'), debitRow(SOFT, { rule_choices: [r, { ...r, id: 'r-2' }] })), false)
    assert.equal(aiAskable(view('expense'), debitRow(OWN_TRANSFER)), false)
  })
  test('only an open line with no booking attempt, not a Mado document’s money, on a business account in euro — the switch-over date aside', () => {
    for (const [what, v] of [
      ['booked', view('expense', { line: { status: 'booked' } })],
      ['skipped', view('expense', { line: { status: 'skipped' } })],
      ['attempt open', view('expense', { line: { bookamat_pending: PENDING } })],
      ['Mado document', view('expense', { madoDocument: 'Zahlung zu Rechnung RE-2026-001' })],
      ['not a business account', view('expense', { accountGate: 'Kein Geschäftskonto' })],
    ] as const) assert.equal(aiAskable(v, debitRow()), false, what)
    // Before the switch-over date: asked on a click all the same (the route answers it)
    assert.equal(aiAskable(view('expense', { gate: 'Vor dem Umstellungsdatum' } as Partial<AiLine>), debitRow()), true)
  })
  test('a credit that pays no invoice; not a refund, not a Privateinlage', () => {
    assert.equal(aiAskable(view('bank_income'), creditRow()), true)
    assert.equal(aiAskable(view('bank_income', { invoicePayment: true }), creditRow()), false)
    assert.equal(aiAskable(view('bank_income'), creditRow(CREDIT, { refund: 'SVS' })), false)
    assert.equal(aiAskable(view('bank_income'), creditRow(DEPOSIT)), false)
  })
})

describe('D14: the lines the page asks Claude about by itself', () => {
  const FROM = '2026-07-01'
  test('a debit Claude can be asked about, from the switch-over date on, never asked or whose last attempt failed', () => {
    assert.equal(autoAskDue(view('expense'), debitRow(), FROM), true)
    assert.equal(autoAskDue(view('expense', { line: { booked_on: '2026-07-01' } }), debitRow(), FROM), true)
    assert.equal(autoAskDue(view('expense', { ai: { kind: 'expense', model: 'claude-opus-5-5', at: NOW, error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', outdated: false } }), debitRow(), FROM), true)
  })
  test('none before the switch-over date or without one; none asked already (outdated or not); never a credit; never one „KI fragen“ would not ask', () => {
    assert.equal(autoAskDue(view('expense', { line: { booked_on: '2026-06-30' } }), debitRow(), FROM), false)
    assert.equal(autoAskDue(view('expense'), debitRow(), null), false)
    for (const outdated of [false, true]) {
      assert.equal(autoAskDue(view('expense', { ai: { kind: 'expense', model: 'claude-opus-5-5', at: NOW, error: null, outdated } }), debitRow(), FROM), false)
    }
    assert.equal(autoAskDue(view('bank_income'), creditRow(), FROM), false)
    assert.equal(autoAskDue(view('expense'), debitRow(OWN_TRANSFER), FROM), false)
    assert.equal(autoAskDue(view('expense', { line: { status: 'skipped' } }), debitRow(), FROM), false)
  })
  test('a line whose asks failed too often is asked again only on „Erneut fragen“, as the server says (ai.autoAsk)', () => {
    const failed = { kind: 'expense' as const, model: 'claude-opus-5-5', at: NOW, error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', outdated: false }
    assert.equal(autoAskDue(view('expense', { ai: { ...failed, attempts: 3, autoAsk: false } }), debitRow(), FROM), false)
    assert.equal(autoAskDue(view('expense', { ai: { ...failed, attempts: 2, autoAsk: true } }), debitRow(), FROM), true)
    // An answer that is no failure: never by itself, whatever it says
    assert.equal(autoAskDue(view('expense', { ai: { ...failed, error: null, autoAsk: true } }), debitRow(), FROM), false)
    // „KI fragen“ always may
    assert.equal(aiAskable(view('expense', { ai: { ...failed, attempts: 3, autoAsk: false } }), debitRow()), true)
  })
})

describe('D23: an Amazon debit is asked about by itself only once its Beleg is there', () => {
  const FROM = '2026-07-01'
  const AMAZON = tx('303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685|AMAZON PAYMENTS EUROPE S.C.A', -95.4)
  const BELEG = { receipt_path: '11111111-1111-4111-8111-111111111111/drop-0000aaaa-1234abcd-Rechnung.pdf', receipt_name: 'Rechnung.pdf' }
  test('none without its Beleg (counted as waiting); with one, and any other debit, as before', () => {
    assert.equal(autoAskDue(view('expense', { line: { amount: -95.4 } }), debitRow(AMAZON), FROM), false)
    assert.equal(amazonWaiting(view('expense', { line: { amount: -95.4 } }), debitRow(AMAZON), FROM), true)
    assert.equal(autoAskDue(view('expense', { line: { amount: -95.4, ...BELEG } }), debitRow(AMAZON), FROM), true)
    assert.equal(amazonWaiting(view('expense', { line: { amount: -95.4, ...BELEG } }), debitRow(AMAZON), FROM), false)
    assert.equal(autoAskDue(view('expense'), debitRow(), FROM), true)
    assert.equal(amazonWaiting(view('expense'), debitRow(), FROM), false)
    // not waiting where D14 would not ask anyway: before the switch-over date, answered, „KI fragen“ always may
    assert.equal(amazonWaiting(view('expense', { line: { amount: -95.4, booked_on: '2026-06-30' } }), debitRow(AMAZON), FROM), false)
    assert.equal(amazonWaiting(view('expense', { line: { amount: -95.4 }, ai: { kind: 'expense', model: 'claude-opus-5-5', at: NOW, error: null, outdated: false } }), debitRow(AMAZON), FROM), false)
    assert.equal(aiAskable(view('expense', { line: { amount: -95.4 } }), debitRow(AMAZON)), true)
  })
  test('the page: „Belege ablegen“ holds „N buchen“ while PDFs are assigned; the lines a drop attached to count as read on this visit', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank')
    const page = readFileSync(join(dir, 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /disabled=\{!chosen\.length \|\| busy \|\| dropping \|\| phoneRun === 'attaching'\}/)
    assert.match(page, /onRunning=\{setDropping\} onDone=\{dropDone\}/)
    assert.match(page, /for \(const id of attached\) readThisVisit\.current\.add\(id\)\n\s+if \(!alive\.current\.signal\.aborted\) await onChanged\(\)/)
    assert.match(page, /prepared\.filter\(p => amazonWaiting\(p\.v, p\.row, switchFrom\)\)\.length/)
    const drop = readFileSync(join(dir, 'ReceiptDrop.tsx'), 'utf8')
    // two at a time; a line changed meanwhile asked once more; „N buchen“ held until the run is over
    assert.match(drop, /const DROPS_AT_ONCE = 2\n/)
    assert.match(drop, /first\.result\.status === 'open' && first\.result\.reason === 'changed' \? once\(\) : first/)
    assert.match(drop, /onRunning\(true\)[\s\S]*\} finally \{\n\s+runningRef\.current = false\n\s+setRunning\(false\)\n\s+onRunning\(false\)/)
    // a phone: no drag and drop, the button; long labels wrap
    assert.match(drop, /className="hidden pointer-fine:block /)
    assert.match(drop, /className="pointer-fine:hidden /)
    assert.match(drop, /className="whitespace-normal h-auto min-h-9 text-left"/)
    assert.match(drop, /upload\(path, file, \{ upsert: false, contentType: file\.type \|\| 'application\/pdf' \}\)/)
    // Job 2: photos too, never another image
    assert.match(drop, /accept="\.pdf,\.jpg,\.jpeg,\.png,application\/pdf,image\/jpeg,image\/png"/)
  })
  test('D23 review: the inbox is listed page by page, and also without the reader or the switch-over date, to discard', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank')
    const page = readFileSync(join(dir, 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /const drop = kind === 'expense' && \(\n\s+<div className="px-4 sm:px-6 empty:hidden">\n\s+<ReceiptDrop reader=\{!!gmail\?\.reader\} switchFrom=\{switchFrom\}/)
    const drop = readFileSync(join(dir, 'ReceiptDrop.tsx'), 'utf8')
    assert.match(drop, /list\('inbox', \{ limit: INBOX_PAGE, offset, sortBy: \{ column: 'created_at', order: 'asc' \} \}\)/)
    assert.match(drop, /useEffect\(\(\) => \{\n\s+let live = true\n\s+void inboxPaths\(\)\.then\(paths => \{\n[^\n]+\n\s+if \(live && paths\) setInbox\(paths\)\n\s+\}\)\n\s+return \(\) => \{ live = false \}\n\s+\}, \[inboxChanges\]\)/)
    assert.match(drop, /if \(!reader\) \{\n\s+return leftoverList \? \(/)
    assert.match(drop, /\{t\('statement\.rulesLink'\)\}<\/Link>\n\s+<\/p>\n\s+\{leftoverList\}/)
    // „Erneut zuordnen“ only where it can assign
    assert.match(drop, /\{reader && switchFrom && \(\n\s+<Button [^\n]+onClick=\{\(\) => retryInbox\(leftovers\)\}>/)
  })
  test('D23 review: a PDF whose line is taken („taken“) can be assigned again once the line’s Beleg is removed or its booking is over', () => {
    const drop = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank', 'ReceiptDrop.tsx'), 'utf8')
    assert.match(drop, /const RETRY = new Set<DropOpen\['reason'\]>\(\['changed', 'booking', 'unreadable', 'taken'\]\)/)
    assert.match(drop, /\(item\.error \|\| \(r\?\.status === 'open' && RETRY\.has\(r\.reason\)\)\) && \(/)
  })
})

describe('D23: a line whose Beleg Mado read on this visit is asked again', () => {
  const HAND = { receipt_path: '11111111-1111-4111-8111-111111111111/hand-0000aaaa-Beleg.pdf', receipt_name: 'Beleg.pdf' }
  const FROM = '2026-07-01'
  const answer = (o: Partial<NonNullable<AiLine['ai']>> = {}): AiLine['ai'] => ({ kind: 'expense', model: 'claude-opus-5-5', at: NOW, error: null, outdated: false, ...o })
  test('with a Beleg: never asked, answered before the read (outdated), or its last ask failed and may be asked again by itself', () => {
    assert.equal(rereadDue(view('expense', { line: HAND }), debitRow(), FROM), true)
    assert.equal(rereadDue(view('expense', { line: HAND, ai: answer({ outdated: true }) }), debitRow(), FROM), true)
    assert.equal(rereadDue(view('expense', { line: HAND, ai: answer({ error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', autoAsk: true }) }), debitRow(), FROM), true)
    assert.equal(rereadDue(view('expense', { line: { ...HAND, booked_on: FROM } }), debitRow(), FROM), true)
  })
  test('not an answer that stands, one failed too often, a line without a Beleg, a Buchungsregel’s row or a line not open', () => {
    assert.equal(rereadDue(view('expense', { line: HAND, ai: answer() }), debitRow(), FROM), false)
    assert.equal(rereadDue(view('expense', { line: HAND, ai: answer({ error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', attempts: 3, autoAsk: false }) }), debitRow(), FROM), false)
    assert.equal(rereadDue(view('expense'), debitRow(), FROM), false)
    assert.equal(rereadDue(view('expense', { line: HAND }), debitRow(SOFT, { vendor: vendorOf(rule({ id: 'r-1', name: 'Muster Software' }), LISTS) }), FROM), false)
    assert.equal(rereadDue(view('expense', { line: { ...HAND, status: 'booked' } }), debitRow(), FROM), false)
  })
  test('D23 review: not before the switch-over date, nor without one — Claude is asked there only on „KI fragen“', () => {
    assert.equal(rereadDue(view('expense', { line: { ...HAND, booked_on: '2026-06-30' } }), debitRow(), FROM), false)
    assert.equal(rereadDue(view('expense', { line: HAND }), debitRow(), null), false)
    // „KI fragen“ may ask it all the same
    assert.equal(aiAskable(view('expense', { line: { ...HAND, booked_on: '2026-06-30' } }), debitRow()), true)
  })
  test('the page: D14 leaves a line whose Beleg is being read; the re-ask runs as a normal ask, once per read', () => {
    const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank', 'ExpenseLines.tsx'), 'utf8')
    assert.match(page, /const due = prepared\.filter\(p => autoAskDue\(p\.v, p\.row, switchFrom\) && !AUTO_ASKED\.has\(p\.v\.line\.id\)\n\s+&& !searching\[p\.v\.line\.id\] && !asking\[p\.v\.line\.id\] && !reading\[p\.v\.line\.id\] &&/)
    assert.match(page, /if \(ownersLine\(id\) \|\| readingRef\.current\.has\(id\)\) \{/)
    assert.match(page, /const lineBusy = \(id: string\) => !!searching\[id\] \|\| !!asking\[id\] \|\| !!reading\[id\]/)
    assert.match(page, /readThisVisit\.current\.has\(p\.v\.line\.id\) && rereadDue\(p\.v, p\.row, switchFrom\) && !REREAD_ASKED\.has\(rereadKey\(p\.v\)\)/)
    assert.match(page, /const res = await askLine\(id, !again\)/)
    assert.match(page, /fetch\(`\/api\/bank-lines\/\$\{id\}\/receipt\/read`, \{ method: 'POST' \}\)/)
    // D23 review: the button and the chip ask receipt-state (a PDF named without „.pdf“, the account and Mado gates), not the name
    assert.match(page, /const readDue = handReadable\(v\) && !!gmail\?\.reader && v\.line\.status === 'open' && !p\.pendingLine\n/)
    assert.match(page, /const canRead = readDue && \(!!reading\[v\.line\.id\] \|\| !locked\)\n/)
    // a photo from before Mado read them is one not read yet, not „weder PDF noch JPEG/PNG“
    assert.match(page, /: handRead && !\(handRead\.unread === 'not_pdf' && handReadable\(v\)\) \? /)
    // „noch nicht gelesen“ only where Mado reads it: not on a credit, a HEIC, a booked line
    assert.match(page, /: !handPdfLike\(v\.line\) \? t\(readDue \? 'expenses\.receiptPhoto' : 'expenses\.receiptPhotoUnread'\) : null\n/)
    assert.doesNotMatch(page, /\\\.pdf\$\/i\.test\(v\.line\.receipt_name/)
    // the read after an upload: never a line booked on a Privatentnahme only
    // a photo as a PDF (Job 2)
    assert.match(page, /if \(attached && \(isPdfFile\(file\) \|\| isPhotoFile\(file\)\) && gmail\?\.reader/)
    assert.match(page, /&& !bookedPrivately\(p\.row as MatchedTransaction, p\.typed, p\.lists\)\) void readReceipt\(id, \{ auto: true \}\)/)
  })
})

describe('D14 asks Claude by itself only where the owner has not decided yet', () => {
  test('not a line the owner ticked, set a field of by hand, split, or said „ohne Beleg“ for', () => {
    assert.equal(ownerDecided({}, false), false)
    assert.equal(ownerDecided(null, false), false)
    assert.equal(ownerDecided({}, true), true)
    assert.equal(ownerDecided({ override: { cost_account_id: '11' } }, false), true)
    // A field cleared on purpose is set by hand too
    assert.equal(ownerDecided({ override: { vatin: '' } }, false), true)
    assert.equal(ownerDecided({ override: { description: 'Abo' } }, false), true)
    assert.equal(ownerDecided({ no_receipt: true }, false), true)
    assert.equal(ownerDecided({ lines: [{ label: 'a', amount_gross: 20, vat_percent: 20 }, { label: 'b', amount_gross: 29.9, vat_percent: 10 }] }, false), true)
    assert.equal(ownerDecided({ override: {}, lines: [] }, false), false)
  })
  test('the cap: only once failed asks in a row are more than the automatic run makes — never for an answer that could not be read', () => {
    const failed = (attempts: number) => ({ error: 'KI-Vorschlag fehlgeschlagen — 529 overloaded', attempts })
    for (let attempts = 1; attempts <= AI_AUTO_RETRIES + 2; attempts++) {
      // The page says „capped“ exactly when the server's run no longer asks by itself
      assert.equal(askCapped({ attempts }), !autoAskAllowed(failed(attempts)), String(attempts))
    }
    // An unreadable stored answer: attempts 0, not asked by itself — and not capped
    assert.equal(askCapped({ attempts: 0 }), false)
    assert.equal(askCapped({}), false)
    assert.equal(askCapped(null), false)
  })
})

describe('D15 (1) in the line’s editor: the „ohne Beleg“ box', () => {
  const ai = debitRow(SOFT, { ai_suggested: SUGGESTION, status: 'missing_invoice' })
  test('a business Steuerkonto without a Buchungsregel and without a Beleg: the box is shown; unticked it keeps the line from being booked', () => {
    assert.deepEqual(receiptNet(ai, {}, LISTS, false), { applies: true, required: true })
    // Ticked: shown still, the line bookable
    assert.deepEqual(receiptNet(ai, { no_receipt: true }, LISTS, false), { applies: true, required: false })
  })
  test('none with a Beleg attached, on a private Steuerkonto, on a Buchungsregel’s row, without any Steuerkonto', () => {
    assert.deepEqual(receiptNet(ai, {}, LISTS, true), { applies: false, required: false })
    assert.deepEqual(receiptNet(ai, { override: { cost_account_id: '13' } }, LISTS, false), { applies: false, required: false })
    const r = vendorOf(rule({ id: 'r-1', name: 'Muster Software' }), LISTS)
    assert.deepEqual(receiptNet({ ...ai, vendor: r }, {}, LISTS, false), { applies: false, required: false })
    assert.deepEqual(receiptNet(debitRow(), {}, LISTS, false), { applies: false, required: false })
    // The owner's business Steuerkonto on a row Claude never saw: it applies
    assert.deepEqual(receiptNet(debitRow(), { override: { cost_account_id: '11' } }, LISTS, false), { applies: true, required: true })
  })
  test('a fixed rule’s row: none on the Steuerkonto the rule set; once the owner moves it to a business one, the box as for any other', () => {
    const own = debitRow(OWN_TRANSFER, { ai_suggested: { ...SUGGESTION, cost_account_id: 13, purchasetax_account_id: 23, tax_percent: 0, source: 'rule' } })
    assert.deepEqual(receiptNet(own, {}, LISTS, false), { applies: false, required: false })
    assert.deepEqual(receiptNet(own, { override: { cost_account_id: '11' } }, LISTS, false), { applies: true, required: true })
    assert.deepEqual(receiptNet(own, { override: { cost_account_id: '11' }, no_receipt: true }, LISTS, false), { applies: true, required: false })
    assert.deepEqual(receiptNet(own, { override: { cost_account_id: '11' } }, LISTS, true), { applies: false, required: false })
  })
  test('the Beleg the booking attaches: one the line has and its row did not drop', () => {
    assert.equal(receiptAttached({ line: view('expense', { line: { receipt_path: 'x/beleg.pdf' } }).line, receiptDropped: false }), true)
    assert.equal(receiptAttached({ line: view('expense', { line: { receipt_path: 'x/beleg.pdf' } }).line, receiptDropped: true }), false)
    assert.equal(receiptAttached({ line: view('expense').line, receiptDropped: false }), false)
  })
})

describe('what the page shows of a row', () => {
  test('Claude’s suggestion, never a fixed rule’s', () => {
    assert.equal(aiSuggestionOf(debitRow(SOFT, { ai_suggested: SUGGESTION }))?.cost_account_id, 11)
    assert.equal(aiSuggestionOf(debitRow(SOFT, { ai_suggested: { ...SUGGESTION, source: 'rule' } })), null)
    assert.equal(aiSuggestionOf(debitRow()), null)
    assert.equal(aiSuggestionOf(creditRow(CREDIT, { ai_suggested: { revenue_account_id: 32, vat_account_id: 25, bank_account_id: 41, vat_percent: 20, country: '', vatin: '', title: 'x', category: 'x', reasoning: 'x', source: 'ai', uncertain: ['vat_rate'] } }))?.uncertain?.[0], 'vat_rate')
  })
  test('the notes the page words itself, a Buchungsregel’s fact check, other warnings, the rest', () => {
    const kinds = [AI_OUTDATED_NOTE, AI_UNREADABLE_NOTE, BELEG_NET_NOTE, AI_SKIPPED_NOTE, HAND_RECEIPT_AI_NOTE, RECEIPT_NO_TEXT_NOTE, AI_LISTS_MISSING_NOTE].map(noteKind)
    assert.deepEqual(kinds, ['outdated', 'unreadable', 'belegNet', 'skipped', 'handReceipt', 'noText', 'listsMissing'])
    const cloud = vendorOf(rule({ id: 'r-cloud', name: 'Cloud Dienst', tax_account: 'IG Erwerb von Leistungen' }), LISTS)
    const facts = ruleFactNotes(cloud, LISTS, classifierFacts({ transaction: SOFT, invoiceText: null, receipt: { state: 'none' } }))
    assert.ok(facts.length > 0)
    for (const n of facts) assert.equal(noteKind(n), 'ruleFact', n)
    assert.equal(noteKind('⚠ Mehrere Buchungsregeln passen: „A“, „B“ — Regel wählen'), 'warn')
    assert.equal(noteKind('Regel „A“ gewählt (mehrere passten)'), 'info')
  })
  test('a note’s parts as the engine joins them', () => {
    assert.deepEqual(noteParts(`${AI_OUTDATED_NOTE} · ${BELEG_NET_NOTE} ·  Beleg aus Gmail `), [AI_OUTDATED_NOTE, BELEG_NET_NOTE, 'Beleg aus Gmail'])
    assert.deepEqual(noteParts(null), [])
    assert.deepEqual(noteParts(''), [])
  })
  test('the note line by line: the notes the page words itself and a rule’s fact check each on its own, any other run joined again as it came', () => {
    // A note that holds „ · “ itself stays one line, as before
    assert.deepEqual(noteLines(PRIVATE_DEPOSIT_RULE_NOTE), [{ kind: 'info', text: PRIVATE_DEPOSIT_RULE_NOTE }])
    const fact = '⚠ Buchungsregel „Cloud Dienst“: UID-Nummer fehlt — in der Regel eintragen.'
    const note = [AI_OUTDATED_NOTE, BELEG_NET_NOTE, '⚠ 2 Belege in Gmail gefunden, keiner sicher', 'Suche fehlgeschlagen', fact, 'Regel „A“ gewählt (mehrere passten)', 'Zuordnung über Rechnungsadresse („A“)', HAND_RECEIPT_AI_NOTE].join(' · ')
    assert.deepEqual(noteLines(note), [
      { kind: 'outdated', text: AI_OUTDATED_NOTE },
      { kind: 'belegNet', text: BELEG_NET_NOTE },
      { kind: 'warn', text: '⚠ 2 Belege in Gmail gefunden, keiner sicher · Suche fehlgeschlagen' },
      { kind: 'ruleFact', text: fact },
      { kind: 'info', text: 'Regel „A“ gewählt (mehrere passten) · Zuordnung über Rechnungsadresse („A“)' },
      { kind: 'handReceipt', text: HAND_RECEIPT_AI_NOTE },
    ])
    assert.deepEqual(noteLines(null), [])
    // Every part is shown, in its order
    assert.equal(noteLines(note).map(l => l.text).join(' · '), note)
  })
})

describe('the page’s modules stay client-safe', () => {
  test('ai-page.ts, rule-from-row.ts, statement-page.ts, vendor-hints.ts, drop-match.ts, line-place.ts and everything they load import no package, no node module and no server module', () => {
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
        else outside.push(`${spec} (${file.slice(src.length)})`)
      }
    }
    // D23: drop-match.ts, „Belege ablegen“'s; the redesign: line-place.ts, where each line stands
    for (const f of ['ai-page.ts', 'rule-from-row.ts', 'statement-page.ts', 'vendor-hints.ts', 'drop-match.ts', 'line-place.ts']) walk(join(src, 'lib/expenses', f))
    assert.deepEqual(outside, [])
    for (const f of ['classifier.ts', 'classify.ts', 'lines.ts', 'statement.ts', 'input.ts', 'book.ts', 'receipts.ts', 'receipt-drop.ts']) {
      assert.ok(!seen.has(join(src, 'lib/expenses', f)), f)
    }
  })
})
