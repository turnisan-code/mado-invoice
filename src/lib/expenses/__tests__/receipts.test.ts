import './owner'
// One statement line's receipt from Gmail (PR 9b, lib/expenses/receipts.ts) against a stand-in
// Supabase, Gmail, PDF reader and storage: which lines are searched and on which paths, what a
// search keeps (the receipt's copy, its claims, what it found), a dry run that keeps nothing, a
// receipt another line holds, a line changed meanwhile, „Anhängen“, and the line's row built
// from what was kept. D23: a Beleg uploaded by hand, read (readHandReceipt). Made-up senders
// (muster.example), message ids msg-…, invoice numbers 910000000xxx / RE-2026-00123, amounts and
// IBANs only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import { BookamatError } from '@/lib/bookamat'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  attachGmailCandidate, bucketFile, claimHandReceipt, claimHolder, copyPath, ownReceipt, readHandFile, readHandReceipt, ReceiptError, searchLineReceipt, searchPaths, searchWithHand, storedName, withoutChosen,
  HAND_TEXT, READ_TEXT, READER_MISSING, RECEIPT_TEXT, RECEIPT_TEXT_MAX, SEARCH_MAX_DURATION_S, type AttachDeps, type HandReadDeps,
} from '../receipts'
import { removeLineReceipt } from '../receipt-back'
import { handPdfLike, handReadable, handReadOf, photoLike, photoNotTried, receiptSearchForPage } from '../receipt-state'
import { photoFields, photoText, type PhotoMediaType, type PhotoReading } from '../photo-reader'
import { PHOTO_MAX_BYTES } from '../limits'
import { lineRow, lineTransaction, receiptKept, storedFind } from '../lines'
import { gmailAttachedNote, receiptDoubt, rowLabel } from '../receipt-match'
import type { GmailReceiptDeps } from '../gmail-receipt'
import type { GmailMessage, GmailPdf } from '../gmail'
import type { PdfInvoiceData } from '../pdf-reader'
import { vendorsOf } from '../rules'
import type { EasybankTransaction, GmailCandidate, Vendor } from '@/lib/expenses/types'
import type { BankLine, BankLineHandRead, BankLineReceiptSearch, BookingRule } from '@/types'

const LINE_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'
const IBAN = 'AT611904300234573201'
const TEXT = 'Abbuchung SEPA-Lastschrift OG/900002030|BKAUATWWXXX AT000000000000000020 Muster Telekom GmbH|Rechnung 910000000123 vom 10.07.2026'
const NOW = '2026-11-17T08:00:00Z'

const bankLine = (o: Partial<BankLine> = {}, text = TEXT, amount = -23.45): BankLine => ({
  id: LINE_ID, line_key: 'key-1', cells: [IBAN, text, '16.07.2026', '16.07.2026', amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: IBAN, booked_on: '2026-07-16', value_on: '2026-07-16', amount, currency: 'EUR', counterparty: '', bank_text: text, fee: null,
  status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null,
  bookamat_claim: null, bookamat_pending: null, created_at: NOW, updated_at: NOW, ...o,
})
const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name'>): BookingRule => ({
  active: true, category: '', match_strings: ['MUSTER TELEKOM'], email_sender: 'rechnung@muster.example', email_body_keywords: [],
  cost_account: 'Internet', tax_account: 'Vorsteuer Inland', bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100,
  country: '', vatin: '', title_template: `${o.name} {month_short}`, notes_template: '', amount_min: null, amount_max: null,
  invoice_address_match: '', skip_receipt: false, created_at: NOW, updated_at: NOW, ...o,
})
const RULES = [rule({ id: 'r-tel', name: 'Telefon Büro' })]

// A PDF part as lib/expenses/gmail.ts gives it: its bytes name it, so the stand-ins know which it is
const bytesOf = (label: string) => Buffer.from(`%PDF-1.4 ${label}`).toString('base64')
const labelOf = (base64: string) => Buffer.from(base64, 'base64').toString().replace('%PDF-1.4 ', '')
const pdf = (partId: string, filename: string, label: string): GmailPdf => ({ partId, filename, base64: bytesOf(label), size: 2048, sha256: `sha${label}abcdef` })
const msg = (messageId: string, subject: string, pdfs: GmailPdf[]): GmailMessage =>
  ({ messageId, subject, from: 'Muster GmbH <rechnung@muster.example>', date: 'Wed, 15 Jul 2026 08:00:00 +0200', bodyText: 'Ihre Rechnung', pdfs })
const NOTHING: PdfInvoiceData = { date: null, invoice_number: null, amount: null, currency: null, vatin: null, amount_due: null, foreign_total: null, document_type: null }

type GmailWorld = { senders?: Record<string, GmailMessage[]>; keyword?: GmailMessage[]; reference?: GmailMessage[]; reads?: Record<string, Partial<PdfInvoiceData>> }
function gmail(world: GmailWorld) {
  const log = { searches: [] as string[], reads: [] as string[] }
  const deps: GmailReceiptDeps = {
    searchInvoices: async params => { log.searches.push(`from:${params.senderDomain}`); return world.senders?.[params.senderDomain] ?? [] },
    searchInvoicesByKeyword: async params => { log.searches.push(`name:${params.keyword}`); return world.keyword ?? [] },
    searchInvoicesByReference: async params => { log.searches.push(`ref:${params.references.join(',')}`); return world.reference ?? [] },
    pdfText: async base64 => ({ text: `Muster GmbH Rechnung ${labelOf(base64)} Gesamt 23,45 EUR`, pages: 1 }),
    readPdf: async base64 => { const label = labelOf(base64); log.reads.push(label); return { ...NOTHING, document_type: 'invoice', ...world.reads?.[label] } },
  }
  return { deps, log }
}
const PROVEN: GmailWorld = {
  senders: { 'rechnung@muster.example': [msg('msg-a1', 'Ihre Rechnung 910000000123', [pdf('1', 'Rechnung.pdf', 'a1')])] },
  reads: { a1: { amount: 23.45, invoice_number: '910000000123', date: '2026-07-10' } },
}

type DbWorld = {
  line: BankLine
  around?: BankLine[]
  rules?: BookingRule[]
  claims?: { key: string; bank_line_id: string; label: string }[]
  // set_line_receipt meets a key another line claimed just now
  insertConflict?: boolean
  // the line changed between the load and the step (booked, held, its receipt another)
  changed?: boolean
  // the step throws: before it saved anything (the database failing), or after (its answer lost)
  stepThrows?: 'before' | 'after'
  documents?: { type: string; number: string }[]
}
type StepArgs = {
  p_line: string; p_expected_path: string | null; p_expected_search_at: string | null; p_expected_gmail: boolean
  p_keys: string[] | null; p_label: string; p_path: string | null; p_name: string | null; p_search: BankLineReceiptSearch | null; p_gmail: unknown
}
const inValues = (op: Op, column: string) => (op.filters.find(f => f[0] === 'in' && f[1] === column)?.[2] ?? []) as string[]
function setup(world: DbWorld) {
  const writes: string[] = []
  const steps: StepArgs[] = []
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'select') {
      if (hasFilter(op, 'eq', 'id')) return { data: world.line }
      return { data: world.around ?? [] }
    }
    if (op.table === 'documents') return { data: world.documents ?? [] }
    if (op.table === 'booking_rules') return { data: world.rules ?? RULES }
    if (op.table === 'receipt_claims' && op.action === 'select') {
      const all = hasFilter(op, 'in', 'key') ? (world.claims ?? []).filter(c => inValues(op, 'key').includes(c.key)) : world.claims ?? []
      const range = op.filters.find(f => f[0] === 'range') as [string, number, number] | undefined
      return { data: range ? all.slice(range[1], range[2] + 1) : all }
    }
    writes.push(`${op.action} ${op.table}`)
    return {}
  })
  // set_line_receipt (20261118_receipts.sql), as its SQL says
  ;(db.client as unknown as { rpc: (name: string, args: StepArgs) => Promise<{ data: unknown; error: { message: string } | null }> }).rpc = async (name, args) => {
    assert.equal(name, 'set_line_receipt')
    steps.push(args)
    if (world.stepThrows === 'before') return { data: null, error: { message: 'connection reset' } }
    const l = world.line
    const same = (l.receipt_path ?? null) === args.p_expected_path && (l.receipt_search?.at ?? null) === args.p_expected_search_at && !!l.receipt_gmail === args.p_expected_gmail
    if (world.changed || l.status !== 'open' || l.bookamat_pending || !same) return { data: { status: 'changed' }, error: null }
    if (args.p_keys) {
      const other = (world.claims ?? []).find(c => args.p_keys!.includes(c.key) && c.bank_line_id !== l.id)
      if (other) return { data: { status: 'held', label: other.label }, error: null }
      if (world.insertConflict) return { data: { status: 'held', label: '' }, error: null }
      world.claims = [...(world.claims ?? []).filter(c => c.bank_line_id !== l.id), ...args.p_keys.map(key => ({ key, bank_line_id: l.id, label: args.p_label }))]
      writes.push(`claims ${args.p_keys.length}`)
    }
    world.line = { ...l, receipt_path: args.p_path, receipt_name: args.p_name, receipt_search: args.p_search, receipt_gmail: args.p_gmail as BankLine['receipt_gmail'] }
    writes.push('line receipt')
    if (world.stepThrows === 'after') return { data: null, error: { message: 'connection reset' } }
    return { data: { status: 'ok' }, error: null }
  }
  const storage = {
    uploads: [] as string[],
    removes: [] as string[][],
    upload: async (path: string) => { storage.uploads.push(path) },
    remove: async (paths: string[]) => { storage.removes.push(paths) },
  }
  return { db, storage, writes, steps, world }
}
const COPY = new RegExp(`^${LINE_ID}/gmail-[0-9a-f]{8}-shaa1abc-Rechnung\\.pdf$`)
const run = (s: ReturnType<typeof setup>, deps: GmailReceiptDeps, opts: Parameters<typeof searchLineReceipt>[3] = {}) =>
  searchLineReceipt(s.db.client, LINE_ID, deps, { storage: s.storage, ...opts })

const VENDORS: Vendor[] = vendorsOf(RULES, null)
const txOf = (text: string, counterparty: string): EasybankTransaction =>
  ({ date: '2026-07-16', counterparty, reference: text, amount: 23.45, type: 'expense', currency: 'EUR', raw: { col0: IBAN, col1: text } })

describe('searchPaths — where a line’s receipt is searched (Bookmatic’s Analyse)', () => {
  test('a Buchungsregel: its sender; rules that tie: each of theirs', () => {
    const r = searchPaths(txOf(TEXT, 'Muster Telekom GmbH'), VENDORS)
    assert.ok('paths' in r)
    assert.deepEqual(r.paths.map(p => [p.kind, p.kind === 'sender' ? p.rules.map(x => x.id) : null]), [['sender', ['r-tel']]])
    const tie = vendorsOf([...RULES, rule({ id: 'r-tel-b', name: 'Telefon Studio' })], null)
    const t = searchPaths(txOf(TEXT, 'Muster Telekom GmbH'), tie)
    assert.ok('paths' in t && t.paths[0].kind === 'sender')
    assert.deepEqual(t.paths[0].kind === 'sender' && t.paths[0].rules.map(x => x.id).sort(), ['r-tel', 'r-tel-b'])
  })
  test('no rule: the vendor’s name; a payment processor first, then the name', () => {
    const name = searchPaths(txOf('Bezahlung Karte MC/900002046|ACME SHOP\\\\WIEN', 'ACME SHOP\\\\WIEN'), VENDORS)
    assert.ok('paths' in name)
    assert.deepEqual(name.paths.map(p => p.kind), ['keyword'])
    const paddle = searchPaths(txOf('Bezahlung Karte MC/900002047|PADDLE.NET* ACME\\\\LISBOA', 'PADDLE.NET* ACME\\\\LISBOA'), VENDORS)
    assert.ok('paths' in paddle)
    assert.deepEqual(paddle.paths.map(p => [p.kind, p.kind === 'processor' ? p.domain : null]), [['processor', 'paddle.com'], ['keyword', null]])
  })
  // D23: made-up orders and Zahlungsreferenzen in easybank's shape
  test('D23: an Amazon debit by its order number and Zahlungsreferenz first; after a Buchungsregel’s senders; none for AWS; a cut reference left out', () => {
    const mktp = '303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685|AMAZON PAYMENTS EUROPE S.C.A'
    const kinds = (r: ReturnType<typeof searchPaths>) => ('paths' in r ? r.paths.map(p => (p.kind === 'reference' ? [p.kind, p.refs] : [p.kind])) : r)
    assert.deepEqual(kinds(searchPaths(txOf(mktp, 'AMAZON PAYMENTS EUROPE S.C.A'), VENDORS)),
      [['reference', ['303-1111111-2222222', '1ABCDE2FGHIJ3KLM']], ['keyword']])
    const amazonRule = vendorsOf([...RULES, rule({ id: 'r-amz', name: 'Amazon', match_strings: ['AMAZON PAYMENTS'], email_sender: 'bestellung@muster.example' })], null)
    const ruled = searchPaths(txOf(mktp, 'AMAZON PAYMENTS EUROPE S.C.A'), amazonRule)
    assert.deepEqual(kinds(ruled), [['sender'], ['reference', ['303-1111111-2222222', '1ABCDE2FGHIJ3KLM']]])
    assert.deepEqual('paths' in ruled && ruled.paths[0].kind === 'sender' && ruled.paths[0].rules.map(x => x.id), ['r-amz'])
    const aws = 'AMAZON WEB SERVICES EMEA SARL 303-1111111-2222222|OG/000000700'
    assert.deepEqual(kinds(searchPaths(txOf(aws, 'AMAZON WEB SERVICES EMEA SARL'), VENDORS)), [['keyword']])
    // the reference cut at easybank's 57-character line break: the order only
    const cut = 'SEPA 12345678 303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGH|IJ3KLM|OG/000000700|AMAZON PAYMENTS EUROPE S.C.A'
    assert.deepEqual(kinds(searchPaths(txOf(cut, 'AMAZON PAYMENTS EUROPE S.C.A'), VENDORS)), [['reference', ['303-1111111-2222222']], ['keyword']])
    // a processor's path after it
    const paddle = 'PADDLE.NET* AMAZON 303-1111111-2222222|MC/900002047'
    assert.deepEqual(kinds(searchPaths(txOf(paddle, 'PADDLE.NET* AMAZON'), VENDORS)), [['reference', ['303-1111111-2222222']], ['processor'], ['keyword']])
  })
  test('a transfer to the owner’s own account and a card issuer’s settlement: nothing to search', () => {
    const own = searchPaths(txOf('Abbuchung Echtzeitüberweisung FE/900001024|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann|Private Auszahlung', 'Konrad Testmann'), VENDORS)
    assert.deepEqual(own, { reason: RECEIPT_TEXT.ownTransfer })
    const card = searchPaths(txOf('PAYLIFE ABRECHNUNG VOM 18.10.2026 OG/900001022|BAWAATWWXXX AT000000000000000099 PayLife', 'PayLife'), VENDORS)
    assert.deepEqual(card, { reason: RECEIPT_TEXT.cardSettlement })
  })
})

describe('searchLineReceipt — which lines are searched', () => {
  const refused = async (line: BankLine, opts: Parameters<typeof searchLineReceipt>[3] = {}, world: Partial<DbWorld> = {}) => {
    const s = setup({ line, ...world })
    const g = gmail(PROVEN)
    const r = await run(s, g.deps, opts)
    assert.deepEqual([s.writes, g.log.searches, s.storage.uploads], [[], [], []])
    return r
  }
  test('a credit, a line booked or skipped, a booking attempt open: not searched, nothing written', async () => {
    assert.deepEqual(await refused(bankLine({}, TEXT, 23.45)), { status: 'not_searched', reason: RECEIPT_TEXT.notDebit })
    assert.deepEqual(await refused(bankLine({ status: 'booked' })), { status: 'not_searched', reason: RECEIPT_TEXT.notOpen })
    assert.deepEqual(await refused(bankLine({ status: 'skipped' })), { status: 'not_searched', reason: RECEIPT_TEXT.notOpen })
    const pending = { year: 2026, kind: 'expense' as const, booking_id: null, amount: -23.45, date: '2026-07-16', title: 'x', at: NOW }
    assert.deepEqual(await refused(bankLine({ bookamat_pending: pending })), { status: 'not_searched', reason: RECEIPT_TEXT.pending })
  })
  test('a line that names a Mado document: that document’s money, not searched', async () => {
    const r = await refused(bankLine({}, `${TEXT} AN-2026001`), {}, { documents: [{ type: 'credit_note', number: 'AN-2026001' }] })
    assert.equal(r.status, 'not_searched')
    assert.match(r.status === 'not_searched' ? r.reason : '', /^Nennt AN-2026001 aus Mado/)
  })
  test('a Beleg the owner attached (by hand or from the list): not searched until it is removed', async () => {
    assert.deepEqual(await refused(bankLine({ receipt_path: `${LINE_ID}/Rechnung.pdf`, receipt_name: 'Rechnung.pdf' })), { status: 'not_searched', reason: RECEIPT_TEXT.ownReceipt })
    assert.equal(ownReceipt({ receipt_path: `${LINE_ID}/x.pdf`, receipt_search: null, receipt_gmail: null }), true)
    assert.equal(ownReceipt({ receipt_path: null, receipt_search: null, receipt_gmail: { candidate: {} as never, name: 'x', extracted: {}, unreadable: false, sha256: null, text: null } }), true)
  })
  test('a line Mado never books (another account, another currency): not searched, the route’s gate says why', async () => {
    const gate = async () => 'Konto AT000000000000000099 ist keines deiner Geschäftskonten (Einstellungen → Buchungsregeln) — nicht gebucht'
    const r = await refused(bankLine(), { accountGate: gate })
    assert.deepEqual(r, { status: 'not_searched', reason: await gate() })
  })
  test('by itself only once: a line searched before is searched again on „Erneut“, or by itself when its search only failed', async () => {
    const searched: BankLineReceiptSearch = { at: NOW, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [] }
    assert.deepEqual(await refused(bankLine({ receipt_search: searched }), { auto: true, expensesFrom: '2026-07-01' }), { status: 'not_searched', reason: RECEIPT_TEXT.searchedBefore })
    const failed = setup({ line: bankLine({ receipt_search: { ...searched, failed: ['⚠ Gmail-Suche fehlgeschlagen'] } }) })
    assert.equal((await run(failed, gmail(PROVEN).deps, { auto: true, expensesFrom: '2026-07-01' })).status, 'searched')
    const again = setup({ line: bankLine({ receipt_search: searched }) })
    assert.equal((await run(again, gmail(PROVEN).deps)).status, 'searched')
  })
  test('the page’s search after an upload (auto): only from the switch-over date on (D11); „In Gmail suchen“ any time', async () => {
    assert.deepEqual(await refused(bankLine(), { auto: true, expensesFrom: null }), { status: 'not_searched', reason: RECEIPT_TEXT.beforeSwitch })
    assert.deepEqual(await refused(bankLine(), { auto: true, expensesFrom: '2026-08-01' }), { status: 'not_searched', reason: RECEIPT_TEXT.beforeSwitch })
    const s = setup({ line: bankLine() })
    const r = await run(s, gmail(PROVEN).deps, { auto: true, expensesFrom: '2026-07-01' })
    assert.equal(r.status, 'searched')
  })
})

describe('searchLineReceipt — what a search keeps', () => {
  test('a receipt proven by its amount: copied under a name of its own, claimed by all its keys and kept on the line in one step', async () => {
    const s = setup({ line: bankLine() })
    const g = gmail(PROVEN)
    const r = await run(s, g.deps)
    assert.equal(r.status, 'searched')
    if (r.status !== 'searched') return
    assert.deepEqual(g.log.searches, ['from:rechnung@muster.example'])
    assert.match(r.attached?.path ?? '', COPY)
    assert.deepEqual(s.storage.uploads, [r.attached!.path])
    // the step: the line as loaded, the three keys, the copy
    assert.deepEqual(s.writes, ['claims 3', 'line receipt'])
    assert.deepEqual([s.steps[0].p_expected_path, s.steps[0].p_expected_search_at, s.steps[0].p_expected_gmail], [null, null, false])
    const line = s.world.line
    assert.deepEqual([line.receipt_path, line.receipt_name, line.receipt_gmail], [r.attached!.path, 'Rechnung.pdf', null])
    const kept = line.receipt_search!
    assert.deepEqual([kept.chosen?.message_id, kept.chosen?.part_id, kept.chosen?.via.kind, kept.check], ['msg-a1', '1', 'sender', 'amount'])
    assert.deepEqual([kept.read?.amount, kept.read?.invoice_number, kept.read?.date], [23.45, '910000000123', '2026-07-10'])
    assert.match(kept.text ?? '', /Gesamt 23,45 EUR/)
    assert.equal(kept.chosen?.body_text, 'Ihre Rechnung')
    // Never the PDF's data; the page's answer without the receipt's text and its e-mail's
    assert.doesNotMatch(JSON.stringify(line), new RegExp(bytesOf('a1')))
    assert.deepEqual([r.search.text, r.search.chosen?.body_text], [null, null])
  })
  test('every copy has a name of its own (the same receipt found twice too)', () => {
    assert.notEqual(copyPath(LINE_ID, 'abcdef12', 'R.pdf'), copyPath(LINE_ID, 'abcdef12', 'R.pdf'))
  })
  test('a dry run („Probelauf“): searched and read as a search is, nothing written, nothing stored', async () => {
    const s = setup({ line: bankLine() })
    const g = gmail(PROVEN)
    const r = await run(s, g.deps, { dryRun: true })
    assert.ok(r.status === 'searched' && r.dryRun)
    assert.deepEqual(r.status === 'searched' && r.attached, { path: null, name: 'Rechnung.pdf' })
    assert.deepEqual([g.log.searches, g.log.reads], [['from:rechnung@muster.example'], ['a1']])
    assert.deepEqual([s.writes, s.steps, s.storage.uploads, s.storage.removes], [[], [], [], []])
    assert.equal(r.status === 'searched' && r.search.check, 'amount')
  })
  test('a receipt another line holds is not this line’s: listed as that line’s, nothing attached, the claims as they were', async () => {
    const s = setup({ line: bankLine(), claims: [{ key: 'gmail:msg-a1:1', bank_line_id: OTHER_ID, label: '02.07.2026 · Muster · 23,45 €' }] })
    const r = await run(s, gmail(PROVEN).deps)
    assert.ok(r.status === 'searched')
    if (r.status !== 'searched') return
    assert.deepEqual([r.attached, r.search.chosen, s.storage.uploads], [null, null, []])
    assert.deepEqual(r.search.candidates.map(c => [c.message_id, c.why, c.claimed_by]), [['msg-a1', 'claimed', '02.07.2026 · Muster · 23,45 €']])
    assert.equal(s.steps[0].p_keys, null)
  })
  test('the claims are read page by page: a receipt claimed after the first thousand is still another line’s', async () => {
    const many = Array.from({ length: 1000 }, (_, k) => ({ key: `gmail:msg-x${String(k).padStart(4, '0')}:1`, bank_line_id: OTHER_ID, label: 'x' }))
    const s = setup({ line: bankLine(), claims: [...many, { key: 'gmail:msg-a1:1', bank_line_id: OTHER_ID, label: 'die andere Zeile' }] })
    const r = await run(s, gmail(PROVEN).deps)
    assert.ok(r.status === 'searched' && !r.attached)
  })
  test('a receipt another line’s search claimed meanwhile: its copy goes, the line keeps the search without it, said', async () => {
    const s = setup({ line: bankLine(), insertConflict: true })
    const r = await run(s, gmail(PROVEN).deps)
    assert.ok(r.status === 'searched')
    if (r.status !== 'searched') return
    assert.equal(r.attached, null)
    assert.equal(s.storage.uploads.length, 1)
    assert.deepEqual(s.storage.removes, [[s.storage.uploads[0]]])
    assert.deepEqual([s.world.line.receipt_path, s.world.line.receipt_search?.chosen], [null, null])
    assert.equal(s.world.line.receipt_search?.note, RECEIPT_TEXT.claimedMeanwhile('einer anderen Zeile'))
  })
  test('a line booked, held or given a receipt meanwhile: only the search’s own copy goes; the line and its claims stay as they are', async () => {
    const before = bankLine({ receipt_path: `${LINE_ID}/gmail-0000-old-Rechnung.pdf`, receipt_name: 'Rechnung.pdf', receipt_search: { at: NOW, chosen: { message_id: 'msg-a1', part_id: '1', file_name: 'Rechnung.pdf', subject: 'x', from: 'y', date: null, sha256: 'shaa1abcdef', via: { kind: 'keyword', name: 'x' } }, check: 'amount', read: null, text: null, note: null, plain_note: null, candidates: [], failed: [] } })
    const s = setup({ line: before, changed: true, claims: [{ key: 'gmail:msg-a1:1', bank_line_id: LINE_ID, label: '' }] })
    await assert.rejects(run(s, gmail(PROVEN).deps), (e: unknown) => e instanceof ReceiptError && e.code === 'line_changed' && e.status === 409)
    // the same receipt found again: its new copy (a name of its own) goes, never the line's
    assert.equal(s.storage.removes.length, 1)
    assert.notEqual(s.storage.removes[0][0], before.receipt_path)
    assert.deepEqual([s.world.line, s.world.claims], [before, [{ key: 'gmail:msg-a1:1', bank_line_id: LINE_ID, label: '' }]])
  })
  test('a step that throws: its copy goes when the line, read again, does not hold it; kept when only the answer was lost (verifier finding, PR 9b)', async () => {
    const failed = setup({ line: bankLine(), stepThrows: 'before' })
    await assert.rejects(run(failed, gmail(PROVEN).deps), (e: unknown) => e instanceof BookamatError && e.code === 'database')
    assert.equal(failed.storage.uploads.length, 1)
    assert.deepEqual([failed.storage.removes, failed.world.line.receipt_path], [[failed.storage.uploads], null])
    const lost = setup({ line: bankLine(), stepThrows: 'after' })
    await assert.rejects(run(lost, gmail(PROVEN).deps), (e: unknown) => e instanceof BookamatError && e.code === 'database')
    assert.deepEqual([lost.storage.removes, lost.world.line.receipt_path], [[], lost.storage.uploads[0]])
  })
  test('what a line stores holds no NUL and no lone surrogate (jsonb refuses both); a „\\u0000“ written in the text stays as written', async () => {
    const s = setup({ line: bankLine() })
    const g = gmail({ ...PROVEN, senders: { 'rechnung@muster.example': [msg('msg-a1', 'Ihre Rechnung\u0000 910000000123 \ud800', [pdf('1', 'Rech\u0000nung.pdf', 'a1')])] } })
    g.deps.pdfText = async () => ({ text: 'Muster\u0000 GmbH Pfad C:\\u0000x Gesamt 23,45 EUR', pages: 1 })
    const r = await run(s, g.deps)
    assert.ok(r.status === 'searched' && r.attached)
    const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [])
    assert.ok(strings(s.steps[0]).every(x => !x.includes('\u0000') && x.isWellFormed()))
    const kept = s.world.line.receipt_search!
    assert.equal(kept.chosen?.subject, 'Ihre Rechnung 910000000123 \ufffd')
    assert.equal(kept.text, 'Muster GmbH Pfad C:\\u0000x Gesamt 23,45 EUR')
    assert.equal(s.world.line.receipt_name, 'Rechnung.pdf')
  })
  test('searched again: the earlier search’s receipt is replaced, its copy removed once the new one is kept', async () => {
    const earlier = bankLine({ receipt_path: `${LINE_ID}/gmail-old-Rechnung.pdf`, receipt_name: 'Rechnung.pdf', receipt_search: { at: NOW, chosen: { message_id: 'msg-old', part_id: '1', file_name: 'Rechnung.pdf', subject: 'x', from: 'y', date: null, sha256: 'old', via: { kind: 'keyword', name: 'x' } }, check: 'number', read: null, text: 'alt', note: 'Rechnungsnr. 910000000123', plain_note: null, candidates: [], failed: [] } })
    const s = setup({ line: earlier })
    await run(s, gmail(PROVEN).deps)
    assert.deepEqual(s.storage.removes, [[`${LINE_ID}/gmail-old-Rechnung.pdf`]])
    assert.match(s.world.line.receipt_path ?? '', COPY)
  })
  test('searched again and nothing picked (Gmail failing, time out, the e-mail gone): the earlier receipt stays, with what was said of it', async () => {
    const earlier = bankLine({ receipt_path: `${LINE_ID}/gmail-old-Rechnung.pdf`, receipt_name: 'Rechnung.pdf', receipt_search: { at: NOW, chosen: { message_id: 'msg-old', part_id: '1', file_name: 'Rechnung.pdf', subject: 'x', from: 'y', date: null, sha256: 'old', via: { kind: 'keyword', name: 'x' } }, check: 'amount', read: { amount: 23.45, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: null, date: '2026-07-10', vatin: null, document_type: 'invoice' }, text: 'alt', note: 'Gmail: muster · Betrag 23,45 € stimmt', plain_note: null, candidates: [], failed: [] } })
    const s = setup({ line: earlier, claims: [{ key: 'gmail:msg-old:1', bank_line_id: LINE_ID, label: '' }] })
    const r = await run(s, gmail({}).deps)
    assert.ok(r.status === 'searched' && !r.attached)
    const line = s.world.line
    assert.deepEqual([line.receipt_path, line.receipt_search?.chosen?.message_id, line.receipt_search?.check, line.receipt_search?.note],
      [`${LINE_ID}/gmail-old-Rechnung.pdf`, 'msg-old', 'amount', 'Gmail: muster · Betrag 23,45 € stimmt'])
    assert.notEqual(line.receipt_search?.at, NOW)
    assert.deepEqual([s.storage.removes, s.steps[0].p_keys, s.world.claims?.length], [[], null, 1])
  })
  test('the text kept is capped generously (the invoice address may stand far down); a file name is made safe for the path', () => {
    assert.equal(RECEIPT_TEXT_MAX, 50_000)
    assert.equal(storedName('Rechnung 05/2026 (Kopie).pdf'), 'Rechnung_05_2026_Kopie_.pdf')
    assert.equal(storedName('///'), '_')
  })
})

describe('attachGmailCandidate — „Anhängen“ of a PDF the search found', () => {
  const listedLine = (o: Partial<BankLine> = {}) => bankLine({
    receipt_search: {
      at: NOW, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, failed: [],
      candidates: [{ message_id: 'msg-c1', part_id: '2', file_name: 'Rechnung_Juli.pdf', subject: 'Ihre Rechnung', from: 'Muster GmbH <rechnung@muster.example>', date: 'Wed, 15 Jul 2026 08:00:00 +0200', size: 2048, amount: 25, currency: null, foreign_total: null, invoice_number: null, why: 'amount', found_by: { sender: 'rechnung@muster.example', rule_ids: ['r-tel'] } }],
    },
    ...o,
  })
  const deps = (over: Partial<AttachDeps> = {}): AttachDeps => ({
    fetchPdf: async () => ({ base64: bytesOf('c1'), filename: 'Rechnung_Juli.pdf' }),
    pdfText: async () => ({ text: 'Muster GmbH Rechnung', pages: 1 }),
    readPdf: async () => ({ ...NOTHING, amount: 25, invoice_number: '910000000999', date: '2026-07-14', document_type: 'invoice' }),
    ...over,
  })
  test('fetched, read, copied, claimed and kept as the owner’s in one step; the search’s own receipt replaced, its list kept', async () => {
    const s = setup({ line: listedLine() })
    const out = await attachGmailCandidate(s.db.client, LINE_ID, 'msg-c1', '2', deps(), { storage: s.storage })
    assert.match(out.path, new RegExp(`^${LINE_ID}/gmail-[0-9a-f]{8}-[0-9a-f]{8}-Rechnung_Juli\\.pdf$`))
    assert.deepEqual(s.storage.uploads, [out.path])
    assert.deepEqual(s.writes, ['claims 3', 'line receipt'])
    const line = s.world.line
    assert.equal(line.receipt_gmail?.candidate.message_id, 'msg-c1')
    assert.deepEqual(line.receipt_gmail?.extracted, { invoice_number: '910000000999', date: '2026-07-14', amount: 25 })
    assert.equal(line.receipt_gmail?.unreadable, false)
    assert.deepEqual([line.receipt_search?.chosen, line.receipt_search?.note], [null, null])
    assert.equal(line.receipt_search?.candidates.length, 1)
  })
  test('an e-mail that is only a PDF (its part \'\'): attached as any other', async () => {
    const line = listedLine()
    line.receipt_search!.candidates[0] = { ...line.receipt_search!.candidates[0], part_id: '' }
    const s = setup({ line })
    await attachGmailCandidate(s.db.client, LINE_ID, 'msg-c1', '', deps(), { storage: s.storage })
    assert.equal(s.world.line.receipt_gmail?.candidate.part_id, '')
  })
  test('not in the line’s list, no PDF, another line’s: refused, its copy gone, nothing kept', async () => {
    const s = setup({ line: listedLine() })
    await assert.rejects(attachGmailCandidate(s.db.client, LINE_ID, 'msg-zz', '1', deps(), { storage: s.storage }), (e: unknown) => e instanceof ReceiptError && e.code === 'not_listed' && e.status === 404)
    await assert.rejects(attachGmailCandidate(s.db.client, LINE_ID, 'msg-c1', '2', deps({ fetchPdf: async () => ({ base64: Buffer.from('GIF89a').toString('base64'), filename: 'x.pdf' }) }), { storage: s.storage }),
      (e: unknown) => e instanceof ReceiptError && e.code === 'not_attachable' && e.status === 400)
    const held = setup({ line: listedLine(), claims: [{ key: 'gmail:msg-c1:2', bank_line_id: OTHER_ID, label: '02.07.2026 · Muster · 25,00 €' }] })
    await assert.rejects(attachGmailCandidate(held.db.client, LINE_ID, 'msg-c1', '2', deps(), { storage: held.storage }),
      (e: unknown) => e instanceof ReceiptError && e.code === 'claimed' && e.message === RECEIPT_TEXT.claimed('02.07.2026 · Muster · 25,00 €'))
    assert.deepEqual([s.storage.uploads, held.storage.removes, held.world.line.receipt_gmail], [[], [held.storage.uploads], null])
  })
  test('over a Beleg uploaded by hand: refused (remove it first); over one from Gmail: replaced and its copy removed', async () => {
    const hand = setup({ line: listedLine({ receipt_path: `${LINE_ID}/Beleg.pdf`, receipt_name: 'Beleg.pdf' }) })
    await assert.rejects(attachGmailCandidate(hand.db.client, LINE_ID, 'msg-c1', '2', deps(), { storage: hand.storage }),
      (e: unknown) => e instanceof ReceiptError && e.code === 'not_attachable' && e.status === 409 && e.message === RECEIPT_TEXT.handReceipt)
    assert.deepEqual([hand.storage.uploads, hand.steps], [[], []])
    const fromSearch = listedLine({ receipt_path: `${LINE_ID}/gmail-old-R.pdf`, receipt_name: 'R.pdf' })
    fromSearch.receipt_search!.chosen = { message_id: 'msg-old', part_id: '1', file_name: 'R.pdf', subject: 's', from: 'f', date: null, sha256: 'x', via: { kind: 'keyword', name: 'x' } }
    const g = setup({ line: fromSearch })
    await attachGmailCandidate(g.db.client, LINE_ID, 'msg-c1', '2', deps(), { storage: g.storage })
    assert.deepEqual(g.storage.removes, [[`${LINE_ID}/gmail-old-R.pdf`]])
  })
  test('a step that throws: its copy goes unless the line holds it (verifier finding, PR 9b)', async () => {
    const failed = setup({ line: listedLine(), stepThrows: 'before' })
    await assert.rejects(attachGmailCandidate(failed.db.client, LINE_ID, 'msg-c1', '2', deps(), { storage: failed.storage }), (e: unknown) => e instanceof BookamatError && e.code === 'database')
    assert.deepEqual(failed.storage.removes, [failed.storage.uploads])
    const lost = setup({ line: listedLine(), stepThrows: 'after' })
    await assert.rejects(attachGmailCandidate(lost.db.client, LINE_ID, 'msg-c1', '2', deps(), { storage: lost.storage }))
    assert.deepEqual([lost.storage.removes, lost.world.line.receipt_path], [[], lost.storage.uploads[0]])
  })
  test('the reader failing (or no key): attached all the same, its data not read', async () => {
    const s = setup({ line: listedLine() })
    await attachGmailCandidate(s.db.client, LINE_ID, 'msg-c1', '2', deps({ readPdf: async () => null }), { storage: s.storage })
    assert.equal(s.world.line.receipt_gmail?.unreadable, true)
  })
})

describe('claimHandReceipt — a Beleg uploaded at a line (Job 2)', () => {
  const PDF_BYTES = new Uint8Array(Buffer.from('%PDF-1.4 upload-a1'))
  const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const keyOf = (b: Uint8Array) => `sha:${createHash('sha256').update(b).digest('hex')}`
  const NEW = { path: `${LINE_ID}/hand-aaaa1111-Beleg.pdf`, name: 'Beleg.pdf' }
  const claim = (s: ReturnType<typeof setup>, bytes: Uint8Array | null, receipt = NEW) => {
    const loads: string[] = []
    return claimHandReceipt(s.db.client, LINE_ID, receipt, { load: async path => { loads.push(path); return bytes } }).then(() => loads)
  }
  const refused = (code: string, status: number, message?: string) => (e: unknown) =>
    e instanceof ReceiptError && e.code === code && e.status === status && (!message || e.message === message)

  test('in one step, its bytes claimed before anything reads it, under the line’s label; what Gmail found stays listed', async () => {
    const search: BankLineReceiptSearch = { at: NOW, chosen: null, check: null, read: null, text: 't', note: 'n', plain_note: 'p', candidates: [GMAIL_LIST], failed: [] }
    const s = setup({ line: bankLine({ receipt_search: search }) })
    assert.deepEqual(await claim(s, PDF_BYTES), [NEW.path])
    assert.deepEqual([s.steps.length, s.steps[0].p_keys, s.steps[0].p_expected_path], [1, [keyOf(PDF_BYTES)], null])
    assert.deepEqual(s.world.claims, [{ key: keyOf(PDF_BYTES), bank_line_id: LINE_ID, label: rowLabel(lineTransaction(bankLine())) }])
    const line = s.world.line
    assert.deepEqual([line.receipt_path, line.receipt_name, line.receipt_gmail], [NEW.path, 'Beleg.pdf', null])
    assert.deepEqual([line.receipt_search?.note, line.receipt_search?.hand, line.receipt_search?.candidates.map(c => c.message_id)], [null, null, ['msg-b']])
  })
  test('a credit takes one too', async () => {
    const s = setup({ line: bankLine({}, TEXT, 23.45) })
    await claim(s, JPEG_BYTES)
    assert.deepEqual([s.world.line.receipt_path, s.steps[0].p_keys], [NEW.path, [keyOf(JPEG_BYTES)]])
  })
  test('a photo another line holds: 409 „claimed“ with that line, the line as it was; a PDF is attached all the same, unclaimed (one invoice, two debits)', async () => {
    const held = (b: Uint8Array) => [{ key: keyOf(b), bank_line_id: OTHER_ID, label: 'Muster Shop 12.07.2026' }]
    const photo = setup({ line: bankLine(), claims: held(JPEG_BYTES) })
    await assert.rejects(claim(photo, JPEG_BYTES), refused('claimed', 409, RECEIPT_TEXT.claimed('Muster Shop 12.07.2026')))
    assert.deepEqual([photo.world.line.receipt_path, photo.steps.length, photo.world.claims], [null, 1, held(JPEG_BYTES)])
    const pdf = setup({ line: bankLine(), claims: held(PDF_BYTES) })
    await claim(pdf, PDF_BYTES)
    assert.deepEqual([pdf.world.line.receipt_path, pdf.steps.map(x => x.p_keys), pdf.world.claims], [NEW.path, [[keyOf(PDF_BYTES)], []], held(PDF_BYTES)])
    // and its read names the line that holds it
    const read = await readHandReceipt(pdf.db.client, LINE_ID, { load: async () => PDF_BYTES, pdfText: async () => ({ text: 'Rechnung', pages: 1 }), readPdf: async () => HAND_DATA, readPhoto: async () => null })
    assert.equal(read.alsoOn, 'Muster Shop 12.07.2026')
  })
  test('a line that has a Beleg (a tab opened before): 409 „has_receipt“, nothing loaded or changed; the same path again is done already', async () => {
    const s = setup({ line: bankLine({ receipt_path: `${LINE_ID}/hand-0000aaaa-Alt.pdf`, receipt_name: 'Alt.pdf' }) })
    await assert.rejects(claim(s, PDF_BYTES), refused('has_receipt', 409, RECEIPT_TEXT.hasNow))
    assert.deepEqual([s.steps, s.world.line.receipt_path], [[], `${LINE_ID}/hand-0000aaaa-Alt.pdf`])
    const again = setup({ line: bankLine({ receipt_path: NEW.path }) })
    assert.deepEqual([await claim(again, PDF_BYTES), again.steps], [[], []])
  })
  test('the file gone from the bucket: 404; the line changed meanwhile or booked: 409 „line_changed“', async () => {
    const gone = setup({ line: bankLine() })
    await assert.rejects(claim(gone, null), refused('receipt_gone', 404))
    assert.deepEqual(gone.steps, [])
    for (const world of [{ line: bankLine(), changed: true }, { line: bankLine({ status: 'booked' }) }]) {
      const s = setup(world)
      await assert.rejects(claim(s, PDF_BYTES), refused('line_changed', 409, RECEIPT_TEXT.changed))
      assert.equal(s.world.line.receipt_path, null)
    }
  })
})

describe('lineRow — the row built from what the line keeps', () => {
  const kept = (check: BankLineReceiptSearch['check'], over: Partial<BankLineReceiptSearch> = {}): BankLineReceiptSearch => ({
    at: NOW, check, read: { amount: 23.45, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: '910000000123', date: '2026-07-10', vatin: null, document_type: 'invoice' },
    chosen: { message_id: 'msg-a1', part_id: '1', file_name: 'Rechnung.pdf', subject: 'Ihre Rechnung', from: 'rechnung@muster.example', date: 'Wed, 15 Jul 2026 08:00:00 +0200', sha256: 'x', via: { kind: 'sender', sender: 'rechnung@muster.example', ruleIds: ['r-tel'] }, body_text: '' },
    text: 'Rechnung', note: 'Gmail: rechnung@muster.example · Betrag 23,45 € stimmt', plain_note: null, candidates: [], failed: [], ...over,
  })
  const rowOf = (line: BankLine) => {
    const built = lineRow(line, VENDORS, null)
    assert.equal(built.kind, 'expense')
    return built.kind === 'expense' ? built.row : (null as never)
  }
  test('a rule’s receipt proven by its amount: the rule’s row is ready, the receipt’s data on it, nothing listed', () => {
    const row = rowOf(bankLine({ receipt_path: `${LINE_ID}/gmail-x-Rechnung.pdf`, receipt_search: kept('amount', { candidates: [{ message_id: 'msg-b', part_id: '1', file_name: 'B.pdf', subject: 's', from: 'f', date: null, size: 1, amount: 9, currency: null, foreign_total: null, invoice_number: null, why: 'amount' }] }) }))
    assert.deepEqual([row.vendor?.id, row.status, row.gmail_message_id, row.gmail_part_id, row.receipt_check], ['r-tel', 'ready', 'msg-a1', '1', 'amount'])
    assert.deepEqual([row.extracted_invoice_date, row.extracted_invoice_number, row.extracted_amount], ['2026-07-10', '910000000123', 23.45])
    assert.equal(row.gmail_candidates, undefined)
    assert.equal(receiptDoubt(row), false)
    assert.match(row.match_note ?? '', /Betrag 23,45 € stimmt/)
  })
  test('one attached by its number only: doubtful, never ticked, the list shown', () => {
    const cand = { message_id: 'msg-b', part_id: '1', file_name: 'B.pdf', subject: 's', from: 'f', date: null, size: 1, amount: 9, currency: null, foreign_total: null, invoice_number: null, why: 'amount' as const }
    const row = rowOf(bankLine({ receipt_path: `${LINE_ID}/gmail-x-Rechnung.pdf`, receipt_search: kept('number', { candidates: [cand] }) }))
    assert.equal(row.receipt_check, 'number')
    assert.equal(receiptDoubt(row), true)
    assert.notEqual(row.status, 'ready')
    assert.deepEqual(row.gmail_candidates?.map(c => c.message_id), ['msg-b'])
  })
  test('a PDF of the list the owner attached: proven by the owner, said where it came from', () => {
    const fromList = { candidate: { message_id: 'msg-c1', part_id: '2', file_name: 'Rechnung_Juli.pdf', subject: 'Ihre Rechnung', from: 'rechnung@muster.example', date: null, size: 1, amount: 23.45, currency: null, foreign_total: null, invoice_number: null, why: 'unchecked' as const }, name: 'Rechnung_Juli.pdf', extracted: { date: '2026-07-14', amount: 23.45 }, unreadable: false, sha256: 'x', text: null }
    const row = rowOf(bankLine({ receipt_path: `${LINE_ID}/gmail-x-Rechnung_Juli.pdf`, receipt_gmail: fromList, receipt_search: kept(null, { chosen: null, read: null, text: null, note: null }) }))
    assert.deepEqual([row.gmail_message_id, row.receipt_check, row.extracted_invoice_date, row.status], ['msg-c1', 'owner', '2026-07-14', 'ready'])
    assert.ok((row.match_note ?? '').includes(gmailAttachedNote('Rechnung_Juli.pdf')))
  })
  // Two rules of one sender that fit equally, told apart by the invoice address on the receipt
  const TIE = [
    rule({ id: 'r-buero', name: 'Telefon Büro', invoice_address_match: 'Musterweg 1' }),
    rule({ id: 'r-studio', name: 'Telefon Studio', invoice_address_match: 'Beispielgasse 2' }),
  ]
  const tieRow = (line: BankLine) => {
    const built = lineRow(line, vendorsOf(TIE, null), null)
    return built.kind === 'expense' ? built.row : (null as never)
  }
  const fromList = (text: string | null, ruleIds: string[]) => ({
    candidate: { message_id: 'msg-c1', part_id: '2', file_name: 'Rechnung.pdf', subject: 'Ihre Rechnung', from: 'rechnung@muster.example', date: null, size: 1, amount: 23.45, currency: null, foreign_total: null, invoice_number: null, why: 'unchecked' as const, found_by: { sender: 'rechnung@muster.example', rule_ids: ruleIds } },
    name: 'Rechnung.pdf', extracted: { amount: 23.45 }, unreadable: false, sha256: 'x', text,
  })
  test('a PDF of the list attached: its invoice address decides between rules that tie, as Bookmatic’s „Anhängen“ did', () => {
    const open = tieRow(bankLine())
    assert.equal(open.vendor, null)
    const decided = tieRow(bankLine({ receipt_path: `${LINE_ID}/gmail-x-R.pdf`, receipt_gmail: fromList('Rechnung an Konrad Testmann, Beispielgasse 2, 1020 Wien', ['r-buero', 'r-studio']) }))
    assert.deepEqual([decided.vendor?.id, decided.rule_pick, decided.gmail_message_id], ['r-studio', 'address', 'msg-c1'])
    // a scan (no text): nothing decided by it
    assert.equal(tieRow(bankLine({ receipt_path: `${LINE_ID}/gmail-x-R.pdf`, receipt_gmail: fromList(null, ['r-buero', 'r-studio']) })).vendor, null)
  })
  test('the rule the owner picks comes after the receipt: a receipt the picked rule’s sender did not send drops out, and is not attached', () => {
    // the two rules with senders of their own (one sender's receipt counts for every rule it sends for)
    const OWN_SENDERS = [TIE[0], { ...TIE[1], email_sender: 'office@beispiel.example' }]
    const rowOwn = (line: BankLine) => {
      const built = lineRow(line, vendorsOf(OWN_SENDERS, null), null)
      return built.kind === 'expense' ? built.row : (null as never)
    }
    const line = bankLine({ receipt_path: `${LINE_ID}/gmail-x-R.pdf`, receipt_gmail: fromList(null, ['r-buero']), review: { rule_id: 'r-studio' } })
    const row = rowOwn(line)
    assert.deepEqual([row.vendor?.id, row.gmail_message_id], ['r-studio', null])
    assert.equal(receiptKept(line, row), false)
    // picked the rule whose sender sent it: kept
    const own = bankLine({ ...line, review: { rule_id: 'r-buero' } })
    assert.equal(receiptKept(own, rowOwn(own)), true)
  })
  test('a Beleg uploaded by hand: the rule’s row ready, as in 9a', () => {
    const row = rowOf(bankLine({ receipt_path: `${LINE_ID}/Beleg.pdf`, receipt_name: 'Beleg.pdf' }))
    assert.deepEqual([row.status, row.gmail_message_id], ['ready', null])
  })
  test('storedFind: nothing kept, nothing found; a search without a pick keeps its notes and list only', () => {
    assert.equal(storedFind(null), null)
    const f = storedFind(kept(null, { chosen: null, note: '⚠ 2 Belege mit Betrag 23,45 €' }))
    assert.deepEqual([f?.chosen, f?.check, f?.read, f?.text, f?.note], [null, null, null, null, '⚠ 2 Belege mit Betrag 23,45 €'])
  })
})

describe('receiptKept — what the booking attaches', () => {
  test('a Beleg by hand always; one from Gmail only while the row keeps it; none without a copy', () => {
    const search = { chosen: { message_id: 'm' } } as unknown as BankLineReceiptSearch
    assert.equal(receiptKept({ receipt_path: 'p', receipt_search: null, receipt_gmail: null }, { gmail_message_id: null }), true)
    assert.equal(receiptKept({ receipt_path: 'p', receipt_search: search, receipt_gmail: null }, { gmail_message_id: 'm' }), true)
    assert.equal(receiptKept({ receipt_path: 'p', receipt_search: search, receipt_gmail: null }, { gmail_message_id: null }), false)
    assert.equal(receiptKept({ receipt_path: null, receipt_search: search, receipt_gmail: null }, { gmail_message_id: 'm' }), false)
  })
})

describe('wiring: the receipt routes', () => {
  const route = (rel: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', 'bank-lines', '[id]', 'receipts', rel), 'utf8')
  test('each in its own request of 60 s; the search takes dryRun and auto; every route checks Gmail may be read first', () => {
    assert.equal(SEARCH_MAX_DURATION_S, 60)
    for (const rel of ['route.ts', 'attach/route.ts', 'preview/route.ts']) {
      const src = route(rel)
      assert.match(src, /export const maxDuration = 60\n/, rel)
      assert.match(src, /const refusal = gmailReadRefusal\(s\)\n\s+if \(refusal\) return/, rel)
    }
    const search = route('route.ts')
    assert.match(search, /searchDeps\(s, supabase, \{ dryRun \}\), \{\n\s+dryRun, auto: body\.auto === true, expensesFrom: s\.expenses_from \?\? null, accountGate: receiptAccountGate\(s\), startedAt,/)
    // A dry run writes nothing: no Google error recorded (its token is not written back either)
    assert.match(search, /if \(gmailError && !dryRun\) await recordGmailError\(gmailError, supabase, s\.id\)/)
    // „Anhängen“ checks the account as the search does, within its deadline
    assert.match(route('attach/route.ts'), /const signal = AbortSignal\.timeout\(ATTACH_DEADLINE_MS\)\n\s+return NextResponse\.json\(await attachGmailCandidate\(supabase, id, messageId, partId as string \| null, attachDeps\(s, supabase, signal\), \{ accountGate: receiptAccountGate\(s\) \}\)\)/)
    // An e-mail that is only a PDF: its part '' kept
    assert.match(route('attach/route.ts'), /\/\^\[\\w\.-\]\{0,40\}\$\//)
    assert.match(route('preview/route.ts'), /const partId = req\.nextUrl\.searchParams\.get\('part_id'\)\n/)
    // Only what the line's list names is shown or attached
    assert.match(route('preview/route.ts'), /const c = \(search\?\.candidates \?\? \[\]\)\.find\(/)
  })
})

// ─── D23: a Beleg uploaded by hand, read ─────────────────────────────────────

const HAND = `${LINE_ID}/hand-0000aaaa-Beleg.pdf`
const handLine = (o: Partial<BankLine> = {}) => bankLine({ receipt_path: HAND, receipt_name: 'Beleg.pdf', ...o })
const HAND_BYTES = new Uint8Array(Buffer.from('%PDF-1.4 hand-a1'))
const HAND_SHA = createHash('sha256').update(HAND_BYTES).digest('hex')
const HAND_TEXT_LAYER = 'Muster Telekom GmbH\nRechnung RE-2026-00123 vom 10.07.2026\nGesamt 23,45 EUR'
const HAND_DATA: PdfInvoiceData = { ...NOTHING, document_type: 'invoice', amount: 23.45, currency: 'EUR', invoice_number: 'RE-2026-00123', date: '2026-07-10', vatin: 'ATU73569248' }
const READ_AT = '2026-11-18T09:00:00.000Z'
// The readers' answers in turn ('throw': it fails; null: no reader set up)
type HandWorld = { bytes?: Uint8Array | null; text?: string; pages?: number | null; reads?: (PdfInvoiceData | null | 'throw')[]; photos?: (PhotoReading | null | 'throw')[] }
function handReader(w: HandWorld = {}) {
  const log = { loads: [] as string[], texts: 0, reads: 0, photos: [] as [PhotoMediaType, string][] }
  const deps: HandReadDeps = {
    load: async path => { log.loads.push(path); return w.bytes === undefined ? HAND_BYTES : w.bytes },
    pdfText: async () => { log.texts++; return { text: w.text ?? HAND_TEXT_LAYER, pages: w.pages === undefined ? 1 : w.pages } },
    readPdf: async () => {
      const r = w.reads ? w.reads[log.reads] : HAND_DATA
      log.reads++
      if (r === 'throw') throw new Error('529 overloaded')
      return r ?? null
    },
    readPhoto: async (base64, mediaType) => {
      const r = w.photos ? w.photos[log.photos.length] : PHOTO_READING
      log.photos.push([mediaType, base64])
      if (r === 'throw') throw new Error('529 overloaded')
      return r ?? null
    },
  }
  return { deps, log }
}
// A photo's bytes and what the reader made of it: a made-up lunch with its tip
const JPEG_PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG_PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
const GIF = new Uint8Array(Buffer.from('GIF89a'))
const PHOTO_READING = photoFields({
  merchant: 'Testwirt am Eck', date: '2026-07-15', invoice_number: 'A-0042/7', amount: 40, tip: 4, currency: 'EUR', payment_words: 'Bankomat', country: 'AT',
  is_restaurant: true, car_cost: 'none', card_slip_only: false, document_type: 'receipt', vat_lines: [{ label: 'Speisen', vat_percent: 10, amount_gross: 40 }],
})
const readHand = (s: ReturnType<typeof setup>, deps: HandReadDeps, opts: Parameters<typeof readHandReceipt>[3] = {}) =>
  readHandReceipt(s.db.client, LINE_ID, deps, { now: () => Date.parse(READ_AT), ...opts })
const handOf = (o: Partial<BankLineHandRead> = {}): BankLineHandRead => ({
  path: HAND, sha256: HAND_SHA, at: READ_AT, via: 'upload', pages: 1, text: HAND_TEXT_LAYER,
  read: { amount: 23.45, amount_due: null, currency: 'EUR', foreign_total: null, invoice_number: 'RE-2026-00123', date: '2026-07-10', vatin: 'ATU73569248', document_type: 'invoice' },
  unread: null, ...o,
})
const HAND_ONLY: BankLineReceiptSearch = { at: READ_AT, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand' }
const GMAIL_LIST: GmailCandidate = { message_id: 'msg-b', part_id: '1', file_name: 'B.pdf', subject: 's', from: 'f', date: null, size: 1, amount: 9, currency: null, foreign_total: null, invoice_number: null, why: 'amount' }

describe('D23: readHandReceipt — a Beleg uploaded by hand, read', () => {
  test('read and kept in one step: its path and name as they are, its bytes claimed, the read on the line’s search (origin hand, a new `at`)', async () => {
    const s = setup({ line: handLine() })
    const r = handReader()
    const out = await readHand(s, r.deps)
    assert.deepEqual([r.log.loads, r.log.reads, s.steps.length], [[HAND], 1, 1])
    const step = s.steps[0]
    assert.deepEqual([step.p_path, step.p_name, step.p_keys, step.p_gmail, step.p_expected_path, step.p_expected_search_at], [HAND, 'Beleg.pdf', [`sha:${HAND_SHA}`], null, HAND, null])
    assert.deepEqual(step.p_search, { ...HAND_ONLY, hand: handOf() })
    assert.deepEqual(out, { hand: handOf(), alsoOn: null })
    assert.deepEqual(s.world.claims?.map(c => [c.key, c.bank_line_id]), [[`sha:${HAND_SHA}`, LINE_ID]])
    assert.deepEqual(handReadOf(s.world.line), handOf())
    // Over a Gmail search's list (no receipt of its own): the list stays, the line is no hand-only search
    const listed = setup({ line: handLine({ receipt_search: { ...HAND_ONLY, origin: undefined, at: NOW, candidates: [GMAIL_LIST], failed: ['⚠ Gmail-Suche teilweise'] } }) })
    await readHand(listed, handReader().deps)
    const kept = listed.world.line.receipt_search
    assert.deepEqual([kept?.origin, kept?.at, kept?.candidates.map(c => c.message_id), kept?.failed, kept?.hand?.sha256], [undefined, READ_AT, ['msg-b'], ['⚠ Gmail-Suche teilweise'], HAND_SHA])
  })
  test('only a Beleg by hand on an open debit: a Gmail receipt, none, a line booked or a credit is refused, nothing read or written', async () => {
    const refusedWith = async (line: BankLine, code: string, message: string) => {
      const s = setup({ line })
      const r = handReader()
      await assert.rejects(readHand(s, r.deps), (e: unknown) => e instanceof ReceiptError && e.code === code && e.status === 409 && e.message === message)
      assert.deepEqual([s.steps, s.writes, r.log.loads, r.log.reads], [[], [], [], 0])
    }
    const chosen = { message_id: 'msg-a1', part_id: '1', file_name: 'R.pdf', subject: 's', from: 'f', date: null, sha256: 'x', via: { kind: 'keyword' as const, name: 'x' } }
    await refusedWith(handLine({ receipt_path: `${LINE_ID}/gmail-x-R.pdf`, receipt_search: { ...HAND_ONLY, origin: undefined, chosen, check: 'amount' } }), 'not_hand', HAND_TEXT.notHand)
    await refusedWith(handLine({ receipt_gmail: { candidate: GMAIL_LIST, name: 'B.pdf', extracted: {}, unreadable: false, sha256: null, text: null } }), 'not_hand', HAND_TEXT.notHand)
    await refusedWith(bankLine(), 'not_hand', HAND_TEXT.notHand)
    await refusedWith(handLine({ status: 'booked' }), 'not_readable', READ_TEXT.notOpen)
    await refusedWith(bankLine({ receipt_path: HAND, receipt_name: 'Beleg.pdf' }, TEXT, 23.45), 'not_readable', READ_TEXT.notDebit)
  })
  test('neither PDF nor photo (a GIF) or over 10 MB: kept as not read, no reader called; over 10 pages: the text only', async () => {
    const gif = setup({ line: handLine({ receipt_name: 'Beleg.pdf' }) })
    const g = handReader({ bytes: GIF })
    const gr = await readHand(gif, g.deps)
    assert.deepEqual([gr.hand.unread, gr.hand.read, gr.hand.text, gr.hand.photo, g.log.texts, g.log.reads, g.log.photos], ['not_pdf', null, null, null, 0, 0, []])
    const big = setup({ line: handLine() })
    const b = handReader({ bytes: new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(10 * 1024 * 1024)])) })
    const br = await readHand(big, b.deps)
    assert.deepEqual([br.hand.unread, br.hand.read, b.log.texts, b.log.reads], ['too_large', null, 0, 0])
    const long = setup({ line: handLine() })
    const l = handReader({ pages: 11 })
    const lr = await readHand(long, l.deps)
    assert.deepEqual([lr.hand.unread, lr.hand.read, lr.hand.text, lr.hand.pages, l.log.reads], ['pages', null, HAND_TEXT_LAYER, 11, 0])
    assert.equal(long.world.line.receipt_search?.hand?.unread, 'pages')
  })
  test('Job 2: a photo (JPEG, PNG) goes to the photo reader with its type by its bytes, whatever its name; its fields are the text too', async () => {
    for (const [bytes, type] of [[JPEG_PHOTO, 'image/jpeg'], [PNG_PHOTO, 'image/png']] as const) {
      const s = setup({ line: handLine({ receipt_name: 'Beleg.pdf' }) })
      const r = handReader({ bytes })
      const { hand } = await readHand(s, r.deps)
      assert.deepEqual([r.log.photos, r.log.texts, r.log.reads], [[[type, Buffer.from(bytes).toString('base64')]], 0, 0])
      assert.deepEqual(hand, {
        path: HAND, via: 'upload', at: READ_AT, sha256: createHash('sha256').update(bytes).digest('hex'), pages: null, unread: null,
        text: photoText(PHOTO_READING), read: PHOTO_READING.read, photo: PHOTO_READING.photo,
      })
      assert.deepEqual([handReadOf(s.world.line), hand.read?.amount], [hand, 44])
    }
  })
  test('Job 2: a photo of 3,7 MB is read, one byte more is not (the reader would refuse it); a failed read is tried again, no reader set up is 503', async () => {
    const sized = (n: number) => { const b = new Uint8Array(n); b.set(JPEG_PHOTO); return b }
    const at = handReader()
    assert.equal((await readHandFile(sized(PHOTO_MAX_BYTES), at.deps)).unread, null)
    assert.ok(at.log.photos[0][1].length <= 5_000_000, String(at.log.photos[0][1].length))
    const over = handReader()
    const large = await readHandFile(sized(PHOTO_MAX_BYTES + 1), over.deps)
    assert.deepEqual([large.unread, large.photo, large.read, over.log.photos], ['image_too_large', null, null, []])
    const s = setup({ line: handLine() })
    const r = handReader({ bytes: JPEG_PHOTO, photos: ['throw', PHOTO_READING] })
    const quiet = console.error
    console.error = () => {}
    const first = await readHand(s, r.deps).finally(() => { console.error = quiet })
    assert.deepEqual([first.hand.unread, first.hand.read], ['failed', null])
    assert.deepEqual([(await readHand(s, r.deps)).hand.read?.amount, r.log.photos.length], [44, 2])
    await assert.rejects(readHandFile(JPEG_PHOTO, handReader({ photos: [null] }).deps), (e: unknown) => e instanceof ReceiptError && e.code === 'reader_missing' && e.status === 503)
  })
  test('Job 2: a picture over 8000 px (a long screenshot) is too large, and not tried again; any other refusal is a failed read', async () => {
    const refused = (status: number, message: string) => ({ ...handReader({ bytes: JPEG_PHOTO }).deps, readPhoto: async () => { throw Object.assign(new Error(message), { status }) } })
    const long = '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.0.image.source.base64.data: At least one of the image dimensions exceed max allowed size: 8000 pixels"}}'
    const quiet = console.error
    console.error = () => {}
    try {
      const too = await readHandFile(JPEG_PHOTO, refused(400, long))
      assert.deepEqual([too.unread, too.photo, too.read], ['image_too_large', null, null])
      assert.equal(handReadable({ line: { receipt_path: HAND, receipt_name: 'IMG_0001.jpg', receipt_gmail: null, receipt_search: { ...HAND_ONLY, hand: handOf({ ...too }) } }, accountGate: null, madoDocument: null }), false)
      for (const deps of [refused(400, '400 Could not process image'), refused(529, long)]) assert.equal((await readHandFile(JPEG_PHOTO, deps)).unread, 'failed')
    } finally {
      console.error = quiet
    }
  })
  test('Job 2: a photo from before Mado read them is read once; a GIF from then is looked at once and stays unread', async () => {
    const old = (receipt_name: string) => setup({ line: handLine({ receipt_name, receipt_search: { ...HAND_ONLY, hand: handOf({ unread: 'not_pdf', read: null, text: null, pages: null }) } }) })
    const s = old('IMG_0001.jpg')
    const r = handReader({ bytes: JPEG_PHOTO })
    assert.deepEqual([(await readHand(s, r.deps)).hand.read?.amount, r.log.photos.length], [44, 1])
    await readHand(s, r.deps)
    assert.deepEqual([r.log.photos.length, r.log.loads.length], [1, 1])
    const g = old('Beleg.gif')
    const gif = handReader({ bytes: GIF })
    assert.deepEqual([(await readHand(g, gif.deps)).hand.photo, gif.log.loads.length], [null, 1])
    assert.equal((await readHand(g, gif.deps)).hand.unread, 'not_pdf')
    assert.deepEqual([gif.log.loads.length, gif.log.photos], [1, []])
    assert.deepEqual([photoNotTried({ unread: 'not_pdf' }), photoNotTried({ unread: 'not_pdf', photo: null }), photoNotTried({ unread: 'too_large' })], [true, false, false])
  })
  test('Job 2: what travels with the Beleg (the lines it was removed from) stays when it is read again', async () => {
    const data = { v: 1 as const, sha256: HAND_SHA, not_lines: [OTHER_ID], later: 'kept' }
    const s = setup({ line: handLine({ receipt_search: { ...HAND_ONLY, hand: handOf({ unread: 'failed', read: null, data }) } }) })
    const out = await readHand(s, handReader().deps)
    assert.deepEqual([out.hand.unread, out.hand.data, s.world.line.receipt_search?.hand?.data], [null, data, data])
  })
  test('the reader failing: kept as „failed“ with its text, read again on „Beleg lesen“; a read that worked is never read again', async () => {
    const s = setup({ line: handLine() })
    const r = handReader({ reads: ['throw', HAND_DATA] })
    // logged, not shown on the page
    const logged: unknown[][] = []
    const real = console.error
    console.error = (...args: unknown[]) => { logged.push(args) }
    const first = await readHand(s, r.deps).finally(() => { console.error = real })
    assert.deepEqual([first.hand.unread, first.hand.read, first.hand.text, r.log.reads], ['failed', null, HAND_TEXT_LAYER, 1])
    assert.deepEqual(logged, [['[receipts] hand read failed:', '529 overloaded']])
    assert.equal(handReadOf(s.world.line)?.unread, 'failed')
    const again = await readHand(s, r.deps, { now: () => Date.parse('2026-11-18T09:05:00Z') })
    assert.deepEqual([again.hand.unread, again.hand.read?.invoice_number, r.log.reads, s.steps.length], [null, 'RE-2026-00123', 2, 2])
    // read: returned as it is, nothing loaded, read or written
    const third = await readHand(s, r.deps)
    assert.deepEqual([third, r.log.loads.length, r.log.reads, s.steps.length], [{ hand: handReadOf(s.world.line), alsoOn: null }, 2, 2, 2])
  })
  test('no reader set up: 503 „reader_missing“, nothing written; the copy gone: 404', async () => {
    const s = setup({ line: handLine() })
    await assert.rejects(readHand(s, handReader({ reads: [null] }).deps), (e: unknown) => e instanceof ReceiptError && e.code === 'reader_missing' && e.status === 503 && e.message === READER_MISSING)
    assert.deepEqual(s.steps, [])
    const gone = setup({ line: handLine() })
    await assert.rejects(readHand(gone, handReader({ bytes: null }).deps), (e: unknown) => e instanceof ReceiptError && e.code === 'receipt_gone' && e.status === 404 && e.message === HAND_TEXT.gone)
    assert.deepEqual(gone.steps, [])
  })
  test('D24: with the bucket\'s loader — the storage failing once is tried again and the Beleg read; failing twice is said with its words (503), never „nicht mehr da“; not there twice is 404', async () => {
    // supabase-js's storage, as it answers: the copy, or a StorageApiError
    const bucket = (answers: ('ok' | '503' | 'not_found' | 'empty')[]) => {
      const asked: string[] = []
      const download = async (path: string) => {
        asked.push(path)
        const next = answers.shift() ?? 'ok'
        if (next === 'ok') return { data: new Blob([HAND_BYTES]), error: null }
        if (next === 'empty') return { data: new Blob([]), error: null }
        return { data: null, error: next === '503'
          ? Object.assign(new Error('Service Unavailable'), { name: 'StorageApiError', status: 503, statusCode: '503' })
          : Object.assign(new Error('Object not found'), { name: 'StorageApiError', status: 400, statusCode: '404' }) }
      }
      return { client: { storage: { from: () => ({ download }) } } as unknown as SupabaseClient, asked }
    }
    const quiet = console.error
    console.error = () => {}
    try {
      let b = bucket(['503', 'ok'])
      let s = setup({ line: handLine() })
      const out = await readHand(s, { ...handReader().deps, load: bucketFile(b.client) })
      assert.deepEqual([b.asked, out.hand.read?.invoice_number, s.steps.length], [[HAND, HAND], 'RE-2026-00123', 1])
      b = bucket(['503', '503'])
      s = setup({ line: handLine() })
      await assert.rejects(readHand(s, { ...handReader().deps, load: bucketFile(b.client) }), (e: unknown) =>
        e instanceof ReceiptError && e.code === 'receipt_load_failed' && e.status === 503
        && e.message === 'Der Beleg lässt sich gerade nicht laden (Speicher nicht erreichbar: 503 Service Unavailable) — später erneut versuchen')
      assert.deepEqual(s.steps, [])
      b = bucket(['not_found', 'not_found'])
      s = setup({ line: handLine() })
      await assert.rejects(readHand(s, { ...handReader().deps, load: bucketFile(b.client) }), (e: unknown) => e instanceof ReceiptError && e.code === 'receipt_gone' && e.status === 404)
      assert.deepEqual(s.steps, [])
      // D24 review: a 0-byte copy (empty twice) is „kein PDF“ as before, never a 503 „später“
      b = bucket(['empty', 'empty'])
      s = setup({ line: handLine() })
      const empty = await readHand(s, { ...handReader().deps, load: bucketFile(b.client) })
      assert.deepEqual([b.asked.length, empty.hand.unread, empty.hand.read], [2, 'not_pdf', null])
    } finally {
      console.error = quiet
    }
  })
  test('a scan: no text kept, the reader reads it; the text kept is capped', async () => {
    const s = setup({ line: handLine() })
    const r = handReader({ text: '  \n ' })
    const out = await readHand(s, r.deps)
    assert.deepEqual([out.hand.text, out.hand.unread, out.hand.read?.amount, r.log.reads], [null, null, 23.45, 1])
    const long = await readHandFile(HAND_BYTES, handReader({ text: 'x'.repeat(RECEIPT_TEXT_MAX + 10) }).deps)
    assert.equal(long.text?.length, RECEIPT_TEXT_MAX)
  })
  test('the same PDF on another line: read, kept unclaimed, that line named — also when it is claimed just now', async () => {
    const s = setup({ line: handLine(), claims: [{ key: `sha:${HAND_SHA}`, bank_line_id: OTHER_ID, label: 'Muster Shop 12.07.2026' }] })
    assert.deepEqual(await claimHolder(s.db.client, `sha:${HAND_SHA}`), { bank_line_id: OTHER_ID, label: 'Muster Shop 12.07.2026' })
    const out = await readHand(s, handReader().deps)
    assert.deepEqual([out.alsoOn, s.steps.map(x => x.p_keys), out.hand.read?.amount], ['Muster Shop 12.07.2026', [null], 23.45])
    assert.deepEqual(s.world.claims?.map(c => c.bank_line_id), [OTHER_ID])
    // its own claim (read before, read again after a failure): claimed as before
    const own = setup({ line: handLine(), claims: [{ key: `sha:${HAND_SHA}`, bank_line_id: LINE_ID, label: '' }] })
    assert.deepEqual([(await readHand(own, handReader().deps)).alsoOn, own.steps.map(x => x.p_keys)], [null, [[`sha:${HAND_SHA}`]]])
    // claimed between the look and the step: the step again, unclaimed
    const race = setup({ line: handLine(), insertConflict: true })
    const raced = await readHand(race, handReader().deps)
    assert.deepEqual([raced.alsoOn, race.steps.map(x => x.p_keys), race.world.line.receipt_search?.hand?.sha256], ['einer anderen Zeile', [[`sha:${HAND_SHA}`], null], HAND_SHA])
  })
  test('the line changed meanwhile: another read of the same Beleg (another tab) is the answer; anything else 409', async () => {
    const s = setup({ line: handLine() })
    const theirs = handOf({ at: '2026-11-18T08:59:00.000Z' })
    ;(s.db.client as unknown as { rpc: unknown }).rpc = async (_name: string, args: StepArgs) => {
      s.steps.push(args)
      s.world.line = { ...s.world.line, receipt_search: searchWithHand(null, theirs) }
      return { data: { status: 'changed' }, error: null }
    }
    assert.deepEqual(await readHand(s, handReader().deps), { hand: theirs, alsoOn: null })
    const late = setup({ line: handLine(), changed: true })
    await assert.rejects(readHand(late, handReader().deps), (e: unknown) => e instanceof ReceiptError && e.code === 'line_changed' && e.status === 409)
    // the Beleg replaced meanwhile: its read is no answer
    const replaced = setup({ line: handLine() })
    ;(replaced.db.client as unknown as { rpc: unknown }).rpc = async () => {
      replaced.world.line = { ...replaced.world.line, receipt_path: `${LINE_ID}/hand-1111bbbb-Beleg.pdf`, receipt_search: searchWithHand(null, handOf({ path: `${LINE_ID}/hand-1111bbbb-Beleg.pdf` })) }
      return { data: { status: 'changed' }, error: null }
    }
    await assert.rejects(readHand(replaced, handReader().deps), (e: unknown) => e instanceof ReceiptError && e.code === 'line_changed')
    const missing = setup({ line: handLine() })
    ;(missing.db.client as unknown as { rpc: unknown }).rpc = async () => ({ data: { status: 'not_found' }, error: null })
    await assert.rejects(readHand(missing, handReader().deps), (e: unknown) => e instanceof BookamatError && e.status === 404)
  })
  // „Beleg entfernen“ (lib/expenses/receipt-back.ts; its own test: receipt-back.test.ts)
  const remove = (s: ReturnType<typeof setup>) => removeLineReceipt(s.db.client, LINE_ID, HAND, {
    load: async () => HAND_BYTES, storage: s.storage,
    inbox: { loadText: async () => null, saveJson: async () => {}, saveFile: async () => {}, remove: async () => {}, stat: async () => null, list: async () => [] },
  })
  test('removed or replaced: a search kept only for the read goes whole, so the line is searched by itself again; a Gmail search keeps its list, not the read', async () => {
    const s = setup({ line: handLine({ receipt_search: { ...HAND_ONLY, hand: handOf() } }), claims: [{ key: `sha:${HAND_SHA}`, bank_line_id: LINE_ID, label: '' }] })
    await remove(s)
    assert.deepEqual([s.world.line.receipt_path, s.world.line.receipt_search, s.world.claims], [null, null, []])
    assert.equal((await run(s, gmail(PROVEN).deps, { auto: true, expensesFrom: '2026-07-01' })).status, 'searched')
    const searched = { ...HAND_ONLY, origin: undefined, at: NOW, candidates: [GMAIL_LIST], hand: handOf() }
    const g = setup({ line: handLine({ receipt_search: searched }) })
    await remove(g)
    const left = g.world.line.receipt_search
    assert.deepEqual([left?.hand, left?.candidates.map(c => c.message_id), left?.at], [null, ['msg-b'], NOW])
    // the same for a Beleg in its place
    assert.equal(withoutChosen({ ...HAND_ONLY, hand: handOf() }), null)
  })
})

describe('D23: receipt-state — a hand read is the line’s only while it is that Beleg', () => {
  test('handReadOf: the read of the line’s own Beleg by hand; none for another path, a Gmail receipt, a line without one', () => {
    const search = { ...HAND_ONLY, hand: handOf() }
    assert.deepEqual(handReadOf({ receipt_path: HAND, receipt_search: search }), handOf())
    assert.equal(handReadOf({ receipt_path: `${LINE_ID}/hand-1111bbbb-Neu.pdf`, receipt_search: search }), null)
    assert.equal(handReadOf({ receipt_path: HAND, receipt_search: search, receipt_gmail: { candidate: GMAIL_LIST, name: 'B.pdf', extracted: {}, unreadable: false, sha256: null, text: null } }), null)
    assert.equal(handReadOf({ receipt_path: null, receipt_search: search }), null)
    // only the path known (the page's partial line)
    assert.equal(handReadOf({ receipt_path: HAND }), null)
  })
  test('a search kept only for a hand read is no Gmail search for the row (storedFind)', () => {
    assert.equal(storedFind({ ...HAND_ONLY, hand: handOf() }), null)
    assert.notEqual(storedFind({ ...HAND_ONLY, origin: undefined, hand: handOf() }), null)
  })
  test('D23 review: a PDF without „.pdf“ in its name is one — read as one, or not read yet and named as no image is', () => {
    const named = (receipt_name: string, hand?: BankLineHandRead) => ({ receipt_path: HAND, receipt_name, receipt_search: hand ? { ...HAND_ONLY, hand } : null })
    assert.equal(handPdfLike(named('Beleg.pdf')), true)
    assert.equal(handPdfLike(named('Rechnung_Muster')), true)
    assert.equal(handPdfLike(named('IMG_0001.JPG')), false)
    assert.equal(handPdfLike(named('Foto.heic')), false)
    // read: its bytes say
    assert.equal(handPdfLike(named('Rechnung_Muster', handOf({ unread: 'failed', read: null }))), true)
    assert.equal(handPdfLike(named('Beleg.pdf', handOf({ unread: 'not_pdf', read: null, text: null }))), false)
  })
  test('D23 review: „Beleg lesen“ reads a PDF or photo not read yet or whose read failed — never on an account Mado never books, nor a Mado document’s money', () => {
    const v = (line: object, o: { accountGate?: string | null; madoDocument?: string | null } = {}) => ({
      line: { receipt_path: HAND, receipt_name: 'Rechnung_Muster', receipt_search: null, ...line }, accountGate: o.accountGate ?? null, madoDocument: o.madoDocument ?? null,
    })
    assert.equal(handReadable(v({})), true)
    assert.equal(handReadable(v({ receipt_search: { ...HAND_ONLY, hand: handOf({ unread: 'failed', read: null }) } })), true)
    assert.equal(handReadable(v({ receipt_search: { ...HAND_ONLY, hand: handOf() } })), false)
    // Job 2: a photo as Mado reads one, not another image; one tried and not read never again
    const tried = (o: Partial<BankLineHandRead>) => ({ receipt_search: { ...HAND_ONLY, hand: handOf({ read: null, text: null, ...o }) } })
    for (const [name, can] of [['IMG_0001.jpg', true], ['Scan.PNG', true], ['Foto.heic', false], ['Bild.gif', false]] as const) {
      assert.equal(handReadable(v({ receipt_name: name })), can, name)
      assert.equal(handReadable(v({ receipt_name: name, ...tried({ unread: 'not_pdf' }) })), can, `${name} from before`)
      assert.equal(handReadable(v({ receipt_name: name, ...tried({ unread: 'not_pdf', photo: null }) })), false, `${name} tried`)
    }
    assert.equal(handReadable(v({ receipt_name: 'IMG_0001.jpg', ...tried({ unread: 'image_too_large', photo: null }) })), false)
    assert.equal(handReadable(v({}, { accountGate: 'kein Geschäftskonto' })), false)
    assert.equal(handReadable(v({}, { madoDocument: 'Rechnung RE-2026-001' })), false)
    assert.equal(handReadable(v({ receipt_path: null })), false)
  })
  test('Job 2: photoLike — a photo Mado has not read: by its copy’s name before, by the try after; never a Gmail receipt', () => {
    const at = (path: string | null, hand?: Partial<BankLineHandRead>) => ({ receipt_path: path, receipt_search: hand ? { ...HAND_ONLY, hand: handOf({ path: path!, ...hand }) } : null })
    const jpg = `${LINE_ID}/hand-0000aaaa-IMG_0001.jpg`
    assert.deepEqual([at(jpg), at(`${LINE_ID}/hand-0000aaaa-Foto.HEIC`), at(HAND), at(null)].map(photoLike), [true, true, false, false])
    const read = (['not_pdf', 'image_too_large', 'too_large', 'pages', 'failed', null] as const).map(unread => photoLike(at(jpg, { unread })))
    assert.deepEqual(read, [true, true, false, false, false, false])
    const chosen = { message_id: 'msg-a1', part_id: '1', file_name: 'R.jpg', subject: 's', from: 'f', date: null, sha256: 'x', via: { kind: 'keyword' as const, name: 'x' } }
    assert.equal(photoLike({ receipt_path: jpg, receipt_search: { ...HAND_ONLY, origin: undefined, chosen } }), false)
  })
  test('receiptSearchForPage: the read’s text stays on the server, the rest goes to the page', () => {
    // Job 2: how a photo says it was paid stays there too
    const photo = receiptSearchForPage({ ...HAND_ONLY, hand: handOf({ photo: PHOTO_READING.photo }) })?.hand?.photo
    assert.deepEqual([PHOTO_READING.photo.payment_words, photo], ['Bankomat', { ...PHOTO_READING.photo, payment_words: null }])
    const page = receiptSearchForPage({ ...HAND_ONLY, hand: handOf() })
    assert.deepEqual(page?.hand, { ...handOf(), text: null })
    assert.equal(page?.origin, 'hand')
    assert.equal('hand' in (receiptSearchForPage({ ...HAND_ONLY, origin: undefined }) ?? {}), false)
  })
})

describe('wiring: „Beleg lesen“ (D23)', () => {
  test('its own request of 60 s, no Gmail needed, the reader checked first, the hand deps within the deadline', () => {
    const src = readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', 'bank-lines', '[id]', 'receipt', 'read', 'route.ts'), 'utf8')
    assert.match(src, /export const maxDuration = 60\n/)
    assert.match(src, /export async function POST\(_req: NextRequest, \{ params \}: \{ params: Promise<\{ id: string \}> \}\)/)
    assert.match(src, /if \(!pdfReaderConfigured\(\)\) return NextResponse\.json\(\{ error: READER_MISSING, code: 'reader_missing' \}, \{ status: 503 \}\)/)
    assert.match(src, /const signal = AbortSignal\.timeout\(ATTACH_DEADLINE_MS\)\n\s+const \{ hand, alsoOn \} = await readHandReceipt\(supabase, id, handDeps\(s, supabase, signal\), \{ accountGate: receiptAccountGate\(s\) \}\)/)
    assert.doesNotMatch(src, /gmailReadRefusal|gmail_email/)
    // the copy from the private bucket; Claude's read as „Anhängen“ reads, none without the key
    const deps = readFileSync(join(import.meta.dirname, '..', 'receipt-deps.ts'), 'utf8')
    // D24: the bucket's own loader (lib/expenses/receipts.ts bucketFile: tried twice, a failure said);
    // D24 review: done by its deadline, one read's time (ATTACH_READ) left of the route's 50 s
    assert.match(deps, /load: bucketFile\(supabase, \{ deadline: Date\.now\(\) \+ HAND_LOAD_MS \}\),/)
    assert.match(deps, /const HAND_LOAD_MS = ATTACH_DEADLINE_MS - ATTACH_READ\.timeoutMs\n/)
    assert.match(deps, /const ATTACH_READ = \{ timeoutMs: 20_000, maxRetries: 1 \}\n/)
    assert.match(deps, /export const ATTACH_DEADLINE_MS = 50_000\n/)
    assert.doesNotMatch(deps, /\.download\(/)
    assert.match(deps, /readPdf: base64 => \(pdfReaderConfigured\(\) \? readPdfInvoice\(base64, attachRead\(signal, until, settings\.uid_number \?\? ''\)\) : Promise\.resolve\(null\)\)/)
    // Job 2: a photo with the same key and the same time
    assert.match(deps, /readPhoto: \(base64, mediaType\) => \(pdfReaderConfigured\(\) \? readPhoto\(base64, mediaType, attachRead\(signal, until, settings\.uid_number \?\? ''\)\) : Promise\.resolve\(null\)\)/)
    // D25 review: a second try after a schema miss ends by the route's 50 s, counted from the deps' making
    assert.match(deps, /const attachRead = \(signal: AbortSignal, until: number, ownVatin: string\) =>\n\s+\(\{ \.\.\.ATTACH_READ, signal, withinMs: until - Date\.now\(\), ownVatin \}\)\n/)
    assert.equal(deps.match(/const until = Date\.now\(\) \+ ATTACH_DEADLINE_MS\n/g)?.length, 2)
  })
})
