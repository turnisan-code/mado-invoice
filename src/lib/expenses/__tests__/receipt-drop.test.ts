import './owner'
// D23: PDFs dropped on „Kontoauszug“ („Belege ablegen“, lib/expenses/receipt-drop.ts) against a
// stand-in Supabase (set_line_receipt as its SQL says), inbox, bucket and PDF reader: a PDF another
// line holds is never read, one attached gets a copy and its claim in one step and leaves the
// inbox, a line booked meanwhile keeps it in the inbox, the read is kept beside it, the switch-over
// date, the owner's „Zu …“ and „Verwerfen“. Made-up orders, invoice numbers, IBANs and „Muster …“.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import { bucketInbox, dropReceipt, DROP_TEXT, type DropDeps, type DropRequest, type InboxStorage } from '../receipt-drop'
import { bucketFile, ReceiptError, type AccountGate } from '../receipts'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StoredLine } from '../lines'
import type { PdfInvoiceData } from '../pdf-reader'
import { photoFields, photoText } from '../photo-reader'
import { PHOTO_MAX_BYTES } from '../limits'
import type { BankLineReceiptSearch } from '@/types'

const IBAN = 'AT611904300234573201'
const AMZ_ID = '11111111-1111-4111-8111-111111111111'
const TEL_ID = '22222222-2222-4222-8222-222222222222'
const OLD_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'
const AMZ_TEXT = '303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685|AMAZON PAYMENTS EUROPE S.C.A'
const TEL_TEXT = 'Abbuchung SEPA-Lastschrift OG/900002030|BKAUATWWXXX AT000000000000000020 Muster Telekom GmbH|Rechnung 910000000123 vom 10.07.2026'
const OLD_TEXT = '303-5555555-6666666 AMZN Mktp DE 9ZYXWV8UTSRQ7PON|OG/000000600|AMAZON PAYMENTS EUROPE S.C.A'
const NOW = Date.parse('2026-11-17T08:00:00Z')
const FROM = '2026-06-01'

const stored = (id: string, text: string, amount: number, date: string, o: Partial<StoredLine> = {}): StoredLine => {
  const de = date.split('-').reverse().join('.')
  return {
    id, line_key: `key-${id.slice(0, 4)}`, cells: [IBAN, text, de, de, amount.toFixed(2).replace('.', ','), 'EUR'], booked_on: date, amount, currency: 'EUR',
    statement_iban: IBAN, status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null,
    ai_answer: null, ai_claim: null, bookamat_claim: null, bookamat_pending: null, ...o,
  }
}
const LINES = () => [
  stored(AMZ_ID, AMZ_TEXT, -95.4, '2026-07-16'),
  stored(TEL_ID, TEL_TEXT, -23.45, '2026-07-16'),
  stored(OLD_ID, OLD_TEXT, -12.34, '2026-05-02'),
]

// A dropped PDF: its bytes name it, so the reader's stand-ins know which it is
const PATH = 'inbox/0123456789abcdef-Rechnung_Amazon.pdf'
const SIDE = `${PATH}.read.json`
const DATA = `${PATH}.data.json`
const bytesOf = (label: string) => new Uint8Array(Buffer.from(`%PDF-1.4 ${label}`))
const shaOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const labelOf = (base64: string) => Buffer.from(base64, 'base64').toString().replace('%PDF-1.4 ', '')
const NOTHING: PdfInvoiceData = { date: null, invoice_number: null, amount: null, currency: null, vatin: null, amount_due: null, foreign_total: null, document_type: null }
const DOCS: Record<string, { text: string; read: Partial<PdfInvoiceData> }> = {
  amazon: { text: 'Muster Händler GmbH Rechnung Bestellnummer 303-1111111-2222222 Gesamt 95,40 €', read: { amount: 95.4, currency: 'EUR', date: '2026-07-15', vatin: 'ATU73569248' } },
  amount: { text: 'Muster Händler GmbH Rechnung Gesamt 23,45 €', read: { amount: 23.45, currency: 'EUR', date: '2026-07-15' } },
  old: { text: 'Muster Händler GmbH Rechnung Bestellnummer 303-5555555-6666666 Gesamt 12,34 €', read: { amount: 12.34, currency: 'EUR', date: '2026-05-01' } },
}

// A photo of the Amazon debit's bill, its order's number on it, and what the reader made of it
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF = new Uint8Array(Buffer.from('GIF89a'))
const READING = photoFields({
  merchant: 'Muster Händler GmbH', date: '2026-07-15', invoice_number: '303-1111111-2222222', amount: 95.4, currency: 'EUR', payment_words: '', country: 'AT',
  is_restaurant: false, car_cost: 'none', card_slip_only: false, document_type: 'invoice', vat_lines: [{ label: 'Waren', vat_percent: 20, amount_gross: 95.4 }],
})

type World = {
  lines: StoredLine[]
  files: Record<string, Uint8Array>
  claims?: { key: string; bank_line_id: string; label: string }[]
  // a booking claimed between the load and the step (lib/expenses/book.ts)
  bookingMeanwhile?: boolean
}
type StepArgs = {
  p_line: string; p_expected_path: string | null; p_expected_search_at: string | null; p_expected_gmail: boolean
  p_keys: string[] | null; p_label: string; p_path: string | null; p_name: string | null; p_search: BankLineReceiptSearch | null; p_gmail: unknown
}
const value = (op: Op, name: string, column: string) => op.filters.find(f => f[0] === name && f[1] === column)?.[2]
function setup(w: Partial<World> = {}) {
  const world: World = { lines: LINES(), files: { [PATH]: bytesOf('amazon') }, ...w }
  const steps: StepArgs[] = []
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'select') {
      if (hasFilter(op, 'in', 'id')) return { data: world.lines.filter(l => (value(op, 'in', 'id') as string[]).includes(l.id)) }
      if (hasFilter(op, 'eq', 'id')) return { data: world.lines.find(l => l.id === value(op, 'eq', 'id')) ?? null }
      const from = value(op, 'gte', 'booked_on') as string | undefined
      return { data: world.lines.filter(l => (!hasFilter(op, 'lt', 'amount', 0) || l.amount < 0) && (!from || l.booked_on >= from)) }
    }
    if (op.table === 'receipt_claims' && op.action === 'select') {
      const keys = (value(op, 'in', 'key') ?? []) as string[]
      return { data: (world.claims ?? []).filter(c => keys.includes(c.key)) }
    }
    if (op.table === 'documents') return { data: [] }
    return {}
  })
  // set_line_receipt (20261118_receipts.sql), as its SQL says
  ;(db.client as unknown as { rpc: (name: string, args: StepArgs) => Promise<{ data: unknown; error: null }> }).rpc = async (name, args) => {
    assert.equal(name, 'set_line_receipt')
    steps.push(args)
    const i = world.lines.findIndex(l => l.id === args.p_line)
    if (world.bookingMeanwhile) world.lines[i] = { ...world.lines[i], bookamat_claim: new Date(NOW - 60_000).toISOString() }
    const l = world.lines[i]
    const fresh = !!l.bookamat_claim && Date.parse(l.bookamat_claim) > NOW - 3 * 60_000
    const same = l.receipt_path === args.p_expected_path && (l.receipt_search?.at ?? null) === args.p_expected_search_at && !!l.receipt_gmail === args.p_expected_gmail
    if (l.status !== 'open' || l.bookamat_pending || fresh || !same) return { data: { status: 'changed' }, error: null }
    const other = (world.claims ?? []).find(c => args.p_keys?.includes(c.key) && c.bank_line_id !== l.id)
    if (other) return { data: { status: 'held', label: other.label }, error: null }
    world.claims = [...(world.claims ?? []), ...(args.p_keys ?? []).map(key => ({ key, bank_line_id: l.id, label: args.p_label }))]
    world.lines[i] = { ...l, receipt_path: args.p_path, receipt_name: args.p_name, receipt_search: args.p_search }
    return { data: { status: 'ok' }, error: null }
  }
  const log = { loads: [] as string[], texts: 0, reads: 0, photos: [] as string[], saved: [] as string[], inboxRemoves: [] as string[][], uploads: [] as string[], types: [] as string[], removes: [] as string[][] }
  const kept = new Map<string, string>()
  const inbox: InboxStorage = {
    loadText: async path => kept.get(path) ?? null,
    saveJson: async (path, v) => { log.saved.push(path); kept.set(path, JSON.stringify(v)) },
    saveFile: async (path, bytes) => { world.files[path] = new Uint8Array(bytes) },
    remove: async paths => { log.inboxRemoves.push(paths); for (const p of paths) { kept.delete(p); delete world.files[p] } },
    stat: async path => (world.files[path] ? { added: null } : null),
    list: async () => Object.keys(world.files).map(path => ({ path, added: null })),
  }
  const deps: DropDeps = {
    load: async path => { log.loads.push(path); return world.files[path] ?? null },
    pdfText: async base64 => { log.texts++; return { text: DOCS[labelOf(base64)]?.text ?? '', pages: 1 } },
    readPdf: async base64 => { log.reads++; return { ...NOTHING, document_type: 'invoice', ...DOCS[labelOf(base64)]?.read } },
    readPhoto: async (_base64, mediaType) => { log.photos.push(mediaType); return READING },
    inbox,
    storage: { upload: async (path, _bytes, contentType) => { log.uploads.push(path); log.types.push(contentType) }, remove: async paths => { log.removes.push(paths) } },
  }
  const drop = (req: Partial<DropRequest> = {}, opts: { expensesFrom?: string | null; accountGate?: AccountGate } = {}) =>
    dropReceipt(db.client, { path: PATH, name: 'Rechnung Amazon.pdf', ...req }, deps, { expensesFrom: FROM, now: () => NOW, ...opts })
  return { world, steps, log, kept, drop, db, deps }
}
const refusal = (code: string, status: number) => (err: unknown) => err instanceof ReceiptError && err.code === code && err.status === status

describe('dropReceipt — a PDF dropped on „Kontoauszug“ (D23)', () => {
  test('the PDF on an order’s debit with its amount: a copy of its own on the line, claimed by its bytes in the one step, then the inbox file and its read go', async () => {
    const s = setup()
    const sha = shaOf(bytesOf('amazon'))
    const out = await s.drop()
    assert.deepEqual(out, { status: 'attached', line_id: AMZ_ID, label: out.status === 'attached' ? out.label : '', on: 'order' })
    assert.match(out.status === 'attached' ? out.label : '', /Bestellnr\. 303-1111111-2222222/)
    assert.equal(s.log.uploads.length, 1)
    const copy = s.log.uploads[0]
    assert.match(copy, new RegExp(`^${AMZ_ID}/drop-[0-9a-f]{8}-${sha.slice(0, 8)}-Rechnung_Amazon\\.pdf$`))
    assert.equal(s.steps.length, 1)
    const step = s.steps[0]
    assert.deepEqual([step.p_line, step.p_keys, step.p_path, step.p_name, step.p_gmail], [AMZ_ID, [`sha:${sha}`], copy, 'Rechnung Amazon.pdf', null])
    assert.deepEqual([step.p_search?.hand?.via, step.p_search?.hand?.path, step.p_search?.hand?.sha256, step.p_search?.hand?.read?.amount], ['drop', copy, sha, 95.4])
    assert.deepEqual([s.log.inboxRemoves, s.log.removes, s.log.reads], [[[PATH, SIDE, DATA]], [], 1])
    assert.deepEqual(s.world.claims?.map(c => [c.key, c.bank_line_id]), [[`sha:${sha}`, AMZ_ID]])
  })
  test('a PDF another line holds: „duplicate“, never read, nothing kept', async () => {
    const sha = shaOf(bytesOf('amazon'))
    const s = setup({ claims: [{ key: `sha:${sha}`, bank_line_id: OTHER_ID, label: '02.07.2026 Muster Shop GmbH 95,40 €' }] })
    const out = await s.drop()
    assert.deepEqual(out, { status: 'open', reason: 'duplicate', line: '02.07.2026 Muster Shop GmbH 95,40 €', read: null, suggestions: [] })
    assert.deepEqual([s.log.texts, s.log.reads, s.log.saved, s.log.uploads, s.steps.length, s.log.inboxRemoves], [0, 0, [], [], 0, []])
  })
  test('a booking claimed meanwhile: „booking“ — the copy goes, the PDF stays in the inbox', async () => {
    const s = setup({ bookingMeanwhile: true })
    const out = await s.drop()
    assert.equal(out.status, 'open')
    assert.deepEqual(out.status === 'open' && [out.reason, out.line?.startsWith('16.07.2026 AMAZON')], ['booking', true])
    assert.equal(s.steps.length, 1)
    assert.deepEqual([s.log.removes, s.log.inboxRemoves], [[[s.log.uploads[0]]], []])
    assert.ok(s.world.files[PATH])
  })
  test('the read is kept beside it: „Zu …“ (and a retry) read nothing again, and its name as dropped', async () => {
    const s = setup({ files: { [PATH]: bytesOf('amount') } })
    const first = await s.drop()
    assert.deepEqual(first.status === 'open' && [first.reason, first.suggestions.map(x => [x.lineId, x.why])], ['only_amount', [[TEL_ID, 'amount']]])
    assert.deepEqual([s.log.reads, s.log.saved, s.log.inboxRemoves], [1, [SIDE], []])
    const again = await s.drop({ name: undefined })
    assert.deepEqual([again.status === 'open' && again.reason, s.log.reads, s.log.texts], ['only_amount', 1, 1])
    const owner = await s.drop({ name: undefined, lineId: TEL_ID })
    assert.deepEqual(owner.status === 'attached' && [owner.line_id, owner.on], [TEL_ID, 'owner'])
    assert.deepEqual([s.log.reads, s.log.texts, s.steps[0].p_name], [1, 1, 'Rechnung Amazon.pdf'])
    assert.deepEqual(s.log.inboxRemoves, [[PATH, SIDE, DATA]])
  })
  test('the owner’s „Zu …“ on the amount alone: attached; on a line with a Beleg: 409 „has_receipt“; a booked one: 409 „not_candidate“', async () => {
    const s = setup({ files: { [PATH]: bytesOf('amount') } })
    const out = await s.drop({ lineId: AMZ_ID })
    assert.deepEqual(out.status === 'attached' && [out.line_id, out.on], [AMZ_ID, 'owner'])
    const withBeleg = setup({ lines: [stored(AMZ_ID, AMZ_TEXT, -95.4, '2026-07-16', { receipt_path: `${AMZ_ID}/hand-0000aaaa-Beleg.pdf` })] })
    await assert.rejects(withBeleg.drop({ lineId: AMZ_ID }), refusal('has_receipt', 409))
    const booked = setup({ lines: [stored(AMZ_ID, AMZ_TEXT, -95.4, '2026-07-16', { status: 'booked' })] })
    await assert.rejects(booked.drop({ lineId: AMZ_ID }), refusal('not_candidate', 409))
    assert.deepEqual([withBeleg.log.reads, booked.log.reads, withBeleg.log.uploads, booked.log.uploads], [0, 0, [], []])
  })
  test('the switch-over date: a debit before it is no candidate; none set: 409 „no_switch“, nothing read', async () => {
    const s = setup({ files: { [PATH]: bytesOf('old') } })
    const out = await s.drop()
    assert.deepEqual(out.status === 'open' && [out.reason, out.suggestions], ['no_match', []])
    assert.deepEqual(s.db.ops.filter(op => op.table === 'bank_lines' && !hasFilter(op, 'eq', 'id')).map(op => value(op, 'gte', 'booked_on')), [FROM])
    await assert.rejects(s.drop({ lineId: OLD_ID }), refusal('not_candidate', 409))
    const none = setup()
    await assert.rejects(none.drop({}, { expensesFrom: null }), (err: unknown) => refusal('no_switch', 409)(err) && (err as Error).message === DROP_TEXT.noSwitch)
    assert.deepEqual([none.log.loads, none.log.reads], [[], 0])
  })
  test('„Verwerfen“: the PDF and its read go, nothing read', async () => {
    const s = setup()
    assert.deepEqual(await s.drop({ discard: true }, { expensesFrom: null }), { status: 'discarded' })
    assert.deepEqual([s.log.inboxRemoves, s.log.loads, s.log.reads, s.steps.length], [[[PATH, SIDE, DATA]], [], 0, 0])
  })
  test('„Verwerfen“ the storage failed: said, never „discarded“: the phone would forget it for good', async () => {
    const s = setup()
    const bucket = (error: { message: string } | null) => bucketInbox({ storage: { from: () => ({ remove: async () => ({ data: null, error }) }) } } as never)
    const discard = (error: { message: string } | null) => dropReceipt({} as never, { path: PATH, discard: true }, { ...s.deps, inbox: bucket(error) }, { expensesFrom: null })
    await assert.rejects(discard({ message: 'Bad Gateway' }), (err: unknown) => refusal('receipt_load_failed', 503)(err) && /^Nicht gelöscht .*Bad Gateway/.test((err as Error).message))
    assert.deepEqual(await discard(null), { status: 'discarded' })
  })
  test('D23 review: a debit Mado never books (no business account): „not_bookable“, nothing attached; the owner’s „Zu …“ on it: 409 „not_attachable“', async () => {
    const gate: AccountGate = async () => 'Kein Geschäftskonto'
    const s = setup()
    const out = await s.drop({}, { accountGate: gate })
    assert.deepEqual(out.status === 'open' && [out.reason, out.text], ['not_bookable', 'Kein Geschäftskonto'])
    assert.deepEqual([s.steps.length, s.log.uploads, s.log.inboxRemoves], [0, [], []])
    const owner = setup({ files: { [PATH]: bytesOf('amount') } })
    await assert.rejects(owner.drop({ lineId: TEL_ID }, { accountGate: gate }), (err: unknown) => refusal('not_attachable', 409)(err) && (err as Error).message === 'Kein Geschäftskonto')
    assert.deepEqual([owner.steps.length, owner.log.uploads], [0, []])
  })
  test('D23 review: an own transfer or a card issuer’s settlement is no candidate — not offered by its amount, refused on „Zu …“', async () => {
    const OWN_ID = '55555555-5555-4555-8555-555555555555'
    const CARD_ID = '66666666-6666-4666-8666-666666666666'
    const lines = [
      ...LINES(),
      stored(OWN_ID, 'Abbuchung Echtzeitüberweisung FE/900001033|NTSBDEB1XXX DE89370400440532013000 Konrad Testmann|Private Auszahlung', -23.45, '2026-07-16'),
      stored(CARD_ID, 'PAYLIFE ABRECHNUNG VOM 18.10.2026            OG/900001022|BAWAATWWXXX AT121100000123456789 PayLife', -23.45, '2026-07-16'),
    ]
    const s = setup({ lines, files: { [PATH]: bytesOf('amount') } })
    const out = await s.drop()
    assert.deepEqual(out.status === 'open' && [out.reason, out.suggestions.map(x => x.lineId)], ['only_amount', [TEL_ID]])
    for (const id of [OWN_ID, CARD_ID]) await assert.rejects(s.drop({ lineId: id }), refusal('not_candidate', 409), id)
    assert.equal(s.steps.length, 0)
  })
  test('neither PDF nor photo (a GIF): said, never read', async () => {
    const s = setup({ files: { [PATH]: GIF } })
    const out = await s.drop()
    assert.deepEqual(out, { status: 'open', reason: 'not_pdf', read: null, suggestions: [] })
    assert.deepEqual([s.log.texts, s.log.reads, s.log.photos], [0, 0, []])
  })
  test('Job 2: a photo with the order’s number and the debit’s amount: attached as a PDF is, stored as the JPEG it is, what it showed kept on the line', async () => {
    const s = setup({ files: { [PATH]: JPEG } })
    const out = await s.drop({ name: 'IMG_0001.jpg' })
    assert.deepEqual([out.status === 'attached' && [out.line_id, out.on], s.log.photos, s.log.types, s.log.reads], [[AMZ_ID, 'order'], ['image/jpeg'], ['image/jpeg'], 0])
    const hand = s.steps[0].p_search?.hand
    assert.deepEqual([hand?.unread, hand?.text, hand?.read, hand?.photo], [null, photoText(READING), READING.read, READING.photo])
    assert.deepEqual([s.steps[0].p_keys, s.log.inboxRemoves], [[`sha:${shaOf(JPEG)}`], [[PATH, SIDE, DATA]]])
  })
  test('Job 2: what a photo showed is kept beside it: „Zu …“ reads nothing again and takes it to the line', async () => {
    const s = setup({ files: { [PATH]: JPEG }, lines: [stored(TEL_ID, TEL_TEXT, -23.45, '2026-07-16')] })
    assert.deepEqual((await s.drop()).status, 'open')
    assert.deepEqual((JSON.parse(s.kept.get(SIDE)!) as { photo: unknown }).photo, READING.photo)
    await s.drop({ lineId: TEL_ID })
    assert.deepEqual([s.log.photos.length, s.steps[0].p_search?.hand?.photo], [1, READING.photo])
  })
  test('Job 2: a photo removed from a line before Mado read them is read from the inbox, once; a photo too large for the reader is said, and „Zu …“ attaches it unread', async () => {
    const s = setup({ files: { [PATH]: JPEG }, lines: [stored(TEL_ID, TEL_TEXT, -23.45, '2026-07-16')] })
    s.kept.set(SIDE, JSON.stringify({ v: 1, sha256: shaOf(JPEG), name: 'IMG_0001.jpg', at: '2026-07-20T00:00:00Z', pages: null, text: null, read: null, unread: 'not_pdf' }))
    await s.drop()
    await s.drop()
    assert.equal(s.log.photos.length, 1)
    const large = new Uint8Array(PHOTO_MAX_BYTES + 1)
    large.set(JPEG)
    const big = setup({ files: { [PATH]: large } })
    assert.deepEqual(await big.drop(), { status: 'open', reason: 'image_too_large', read: null, suggestions: [] })
    assert.equal((await big.drop({ lineId: AMZ_ID })).status, 'attached')
    assert.deepEqual([big.steps[0].p_search?.hand?.unread, big.log.photos], ['image_too_large', []])
  })
})

describe('D24: a dropped PDF the storage fails to give', () => {
  test('tried again; failing twice is said with the storage\'s words (503), never „nicht mehr da — Seite neu laden“, nothing read or kept; the page shows those words', async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      const failing = (times: number) => {
        let n = 0
        const error = Object.assign(new Error('Service Unavailable'), { name: 'StorageApiError', status: 503, statusCode: '503' })
        return { storage: { from: () => ({ download: async () => (n++ < times ? { data: null, error } : { data: new Blob([bytesOf('amazon')]), error: null }) }) } } as unknown as SupabaseClient
      }
      let s = setup()
      s.deps.load = bucketFile(failing(2))
      await assert.rejects(s.drop(), (err: unknown) => refusal('receipt_load_failed', 503)(err)
        && (err as Error).message === 'Der Beleg lässt sich gerade nicht laden (Speicher nicht erreichbar: 503 Service Unavailable) — später erneut versuchen')
      assert.deepEqual([s.log.texts, s.log.reads, s.log.saved, s.log.uploads, s.steps.length, s.log.inboxRemoves], [0, 0, [], [], 0, []])
      // Once: the second try gives it, the PDF is attached as ever
      s = setup()
      s.deps.load = bucketFile(failing(1))
      assert.equal((await s.drop()).status, 'attached')
      // D24 review: a 0-byte file (empty twice) is „kein PDF“ as before, never a 503 „später“
      let asked = 0
      s = setup()
      s.deps.load = bucketFile({ storage: { from: () => ({ download: async () => { asked++; return { data: new Blob([]), error: null } } }) } } as unknown as SupabaseClient)
      assert.deepEqual(await s.drop(), { status: 'open', reason: 'not_pdf', read: null, suggestions: [] })
      assert.deepEqual([asked, s.log.texts, s.log.reads], [2, 0, 0])
    } finally {
      console.error = quiet
    }
    const page = readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', 'drop-text.ts'), 'utf8')
    assert.match(page, /const OWN_CODES = new Set\(\[[^\]]*'receipt_load_failed'[^\]]*\]\)/)
  })
})

describe('the drop route (D23)', () => {
  test('only an inbox file; the switch-over date and the account gate passed; the reader needed only to read', () => {
    const src = readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', 'bank-lines', 'drop', 'route.ts'), 'utf8')
    assert.match(src, /if \(!dropPathOk\(body\.path\)\) return apiError\(400/)
    assert.match(src, /if \(body\.line_id !== undefined && !isUuid\(body\.line_id\)\)/)
    assert.match(src, /if \(!body\.discard && !pdfReaderConfigured\(\)\)/)
    assert.match(src, /expensesFrom: s\.expenses_from \?\? null, accountGate: receiptAccountGate\(s\)/)
    assert.match(src, /\{ \.\.\.handDeps\(s, supabase, signal\), inbox: bucketInbox\(supabase\), storage: bucketStorage\(supabase\) \}/)
    assert.match(src, /export const maxDuration = 60/)
  })
})
