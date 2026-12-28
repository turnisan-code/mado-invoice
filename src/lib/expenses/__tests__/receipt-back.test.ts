import './owner'
// Job 2: „Beleg entfernen“ puts a Beleg by hand back into the inbox (lib/expenses/receipt-back.ts),
// and „Belege ablegen“ takes it from there (receipt-drop.ts) — against a stand-in Supabase
// (set_line_receipt as its SQL says) and one bucket both use: the file is always somewhere, a
// second tab never takes another's file with it, what was read travels with it, and it never goes
// back to the line it was removed from by itself, but is always offered there first. Made-up orders,
// IBANs, amounts and „Muster …“.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase, hasFilter, type Op } from '@/lib/__tests__/fake-supabase'
import type { BankLineHandRead, BankLineReceiptSearch, BankLineReview, BookingRule, PhotoRead } from '@/types'
import { removeLineReceipt } from '../receipt-back'
import { bucketInbox, dropReceipt, type DropDeps, type DropRequest } from '../receipt-drop'
import { claimHandReceipt, ReceiptError, readHandReceipt, type AccountGate } from '../receipts'
import { dropPathOk } from '../drop-match'
import { PDF_MAX_BYTES } from '../limits'
import { lineRow, receiptKept, type StoredLine } from '../lines'
import { vendorsOf } from '../rules'
import type { PdfInvoiceData } from '../pdf-reader'
import type { SupabaseClient } from '@supabase/supabase-js'

const IBAN = 'AT611904300234573201'
const AMZ_ID = '11111111-1111-4111-8111-111111111111'
const TEL_ID = '22222222-2222-4222-8222-222222222222'
const OLD_ID = '33333333-3333-4333-8333-333333333333'
const CREDIT_ID = '44444444-4444-4444-8444-444444444444'
const AMZ_TEXT = '303-1111111-2222222 AMZN Mktp DE 1ABCDE2FGHIJ3KLM|OG/000000685|AMAZON PAYMENTS EUROPE S.C.A'
const TEL_TEXT = 'Abbuchung SEPA-Lastschrift OG/900002030|BKAUATWWXXX AT000000000000000020 Muster Telekom GmbH|Rechnung 910000000123 vom 10.07.2026'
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
  stored(AMZ_ID, AMZ_TEXT, -44, '2026-07-16'),
  stored(TEL_ID, TEL_TEXT, -23.45, '2026-07-16'),
  stored(OLD_ID, 'Bezahlung Karte MC/900002046|MUSTER SHOP\\\\WIEN', -12.34, '2026-05-02'),
  stored(CREDIT_ID, 'Gutschrift OG/900002050|Muster Verlag GmbH|Honorar', 100, '2026-07-20'),
]
const pdf = (label: string) => new Uint8Array(Buffer.from(`%PDF-1.4 ${label}`))
const HEIC = new Uint8Array(Buffer.from('\u0000\u0000\u0000\u0018ftypheic made-up'))
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const shaOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const labelOf = (base64: string) => Buffer.from(base64, 'base64').toString().replace('%PDF-1.4 ', '')
const NOTHING: PdfInvoiceData = { date: null, invoice_number: null, amount: null, currency: null, vatin: null, amount_due: null, foreign_total: null, document_type: null }
const DOCS: Record<string, { text: string; read: Partial<PdfInvoiceData> }> = {
  // the order's number and its amount: attached by itself, were it never removed
  fits: { text: 'Muster Händler GmbH Rechnung Bestellnummer 303-1111111-2222222 Gesamt 44,00 €', read: { amount: 44, currency: 'EUR', date: '2026-07-15' } },
  // names no line, another total
  bill: { text: 'Muster Wirt Rechnung Gesamt 40,00 €', read: { amount: 40, currency: 'EUR', date: '2026-07-15' } },
  telekom: { text: 'Muster Telekom GmbH Rechnung 910000000123 Gesamt 23,45 €', read: { amount: 23.45, currency: 'EUR', date: '2026-07-10', invoice_number: '910000000123' } },
}

type StepArgs = {
  p_line: string; p_expected_path: string | null; p_expected_search_at: string | null; p_expected_gmail: boolean
  p_keys: string[] | null; p_label: string; p_path: string | null; p_name: string | null; p_search: BankLineReceiptSearch | null; p_gmail: unknown
}
const value = (op: Op, name: string, column: string) => op.filters.find(f => f[0] === name && f[1] === column)?.[2]
// One bucket: the lines' copies and the inbox, by path
function setup(lines: StoredLine[] = LINES()) {
  const world = { lines, files: new Map<string, Uint8Array>(), types: new Map<string, string>(), claims: [] as { key: string; bank_line_id: string; label: string }[] }
  const fail: { save?: 'file' | 'json'; clear?: 'before' | 'after'; hold?: Promise<void>; dataLoad?: boolean; review?: boolean } = {}
  const log = { reads: 0, steps: [] as StepArgs[] }
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'select') {
      if (hasFilter(op, 'in', 'id')) return { data: world.lines.filter(l => (value(op, 'in', 'id') as string[]).includes(l.id)) }
      if (hasFilter(op, 'eq', 'id')) return { data: world.lines.find(l => l.id === value(op, 'eq', 'id')) ?? null }
      const from = value(op, 'gte', 'booked_on') as string | undefined
      return { data: world.lines.filter(l => (!hasFilter(op, 'lt', 'amount', 0) || l.amount < 0) && (!from || l.booked_on >= from)) }
    }
    if (op.table === 'bank_lines' && op.action === 'update') {
      if (fail.review) return { error: { message: 'connection reset' } }
      // as the database keeps it: a key without a value is none
      const { review } = JSON.parse(JSON.stringify(op.values)) as Pick<StoredLine, 'review'>
      world.lines = world.lines.map(l => (l.id === value(op, 'eq', 'id') && (!hasFilter(op, 'is', 'receipt_path', null) || l.receipt_path === null)
        && (!hasFilter(op, 'eq', 'review->>split_from') || l.review.split_from === value(op, 'eq', 'review->>split_from'))
        && (!hasFilter(op, 'is', 'review->>split_edited', null) || !l.review.split_edited) ? { ...l, review } : l))
      return { data: null }
    }
    if (op.table === 'receipt_claims') return { data: world.claims.filter(c => ((value(op, 'in', 'key') ?? []) as string[]).includes(c.key)) }
    if (op.table === 'documents') return { data: [] }
    return {}
  })
  ;(db.client as unknown as { rpc: (name: string, args: StepArgs) => Promise<{ data: unknown; error: { message: string } | null }> }).rpc = async (_name, args) => {
    log.steps.push(args)
    if (fail.clear === 'before') return { data: null, error: { message: 'connection reset' } }
    const i = world.lines.findIndex(l => l.id === args.p_line)
    const l = world.lines[i]
    const same = l.receipt_path === args.p_expected_path && (l.receipt_search?.at ?? null) === args.p_expected_search_at && !!l.receipt_gmail === args.p_expected_gmail
    if (l.status !== 'open' || l.bookamat_pending || !same) return { data: { status: 'changed' }, error: null }
    if (args.p_keys) {
      const other = world.claims.find(c => args.p_keys!.includes(c.key) && c.bank_line_id !== l.id)
      if (other) return { data: { status: 'held', label: other.label }, error: null }
      world.claims = [...world.claims.filter(c => c.bank_line_id !== l.id), ...args.p_keys.map(key => ({ key, bank_line_id: l.id, label: args.p_label }))]
    }
    world.lines[i] = { ...l, receipt_path: args.p_path, receipt_name: args.p_name, receipt_search: args.p_search, receipt_gmail: args.p_gmail as StoredLine['receipt_gmail'] }
    if (fail.clear === 'after') return { data: null, error: { message: 'connection reset' } }
    return { data: { status: 'ok' }, error: null }
  }
  const save = async (path: string, bytes: Uint8Array, contentType: string) => { world.files.set(path, new Uint8Array(bytes)); world.types.set(path, contentType) }
  const remove = async (paths: string[]) => { for (const p of paths) world.files.delete(p) }
  const deps: DropDeps = {
    load: async path => world.files.get(path) ?? null,
    pdfText: async base64 => ({ text: DOCS[labelOf(base64)]?.text ?? '', pages: 1 }),
    readPdf: async base64 => { log.reads++; return { ...NOTHING, document_type: 'invoice', ...DOCS[labelOf(base64)]?.read } },
    readPhoto: async () => { throw new Error('no photo is read here') },
    inbox: {
      loadText: async (path, opts) => {
        if (fail.dataLoad && path.endsWith('.data.json')) {
          if (opts?.strict) throw new ReceiptError('receipt_load_failed', 'Speicher', 503)
          return null
        }
        const b = world.files.get(path)
        return b ? Buffer.from(b).toString() : null
      },
      saveJson: async (path, v) => {
        if (fail.save === 'json') throw new Error('storage down')
        world.files.set(path, new Uint8Array(Buffer.from(JSON.stringify(v))))
      },
      saveFile: async (path, bytes, contentType) => {
        if (fail.hold) await fail.hold
        if (fail.save === 'file') throw new Error('storage down')
        await save(path, bytes, contentType)
      },
      remove,
      stat: async path => (world.files.has(path) ? { added: null } : null),
      list: async () => [...world.files.keys()].filter(dropPathOk).map(path => ({ path, added: null })),
    },
    storage: { upload: save, remove },
  }
  const lineOf = (id: string) => world.lines.find(l => l.id === id)!
  const json = (path: string) => JSON.parse(Buffer.from(world.files.get(path)!).toString()) as Record<string, unknown>
  // A Beleg uploaded at the line (`seen`: in place of the one there), and read as the page does after it
  const upload = async (id: string, bytes: Uint8Array, name: string, read = false, seen?: string) => {
    const path = `${id}/hand-aaaa1111-${name}`
    await save(path, bytes, 'application/pdf')
    await claimHandReceipt(db.client, id, { path, name }, deps, seen ? { path: seen, storage: deps.storage } : undefined)
    if (read) await readHandReceipt(db.client, id, deps, { now: () => NOW })
    return path
  }
  const back = (id: string, seen: string) => removeLineReceipt(db.client, id, seen, deps, { now: () => NOW })
  const drop = (path: string, req: Partial<DropRequest> = {}, accountGate?: AccountGate) =>
    dropReceipt(db.client, { path, ...req }, deps, { expensesFrom: FROM, now: () => NOW, accountGate })
  const inbox = () => [...world.files.keys()].filter(p => p.startsWith('inbox/')).sort()
  return { world, fail, log, db, deps, lineOf, json, upload, back, drop, inbox, save }
}
const refusal = (code: string, status: number) => (err: unknown) => err instanceof ReceiptError && err.code === code && err.status === status
const open = (r: Awaited<ReturnType<typeof dropReceipt>>) => (r.status === 'open' ? [r.reason, r.suggestions.map(s => [s.lineId, s.why])] : r.status)

describe('removeLineReceipt — a Beleg by hand goes back into the inbox', () => {
  test('the file, what was read and the line it was on; the line is free, its claim and its copy gone', async () => {
    const s = setup()
    const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf', true)
    const { back } = await s.back(AMZ_ID, path)
    assert.ok(dropPathOk(back))
    assert.match(back, /^inbox\/[0-9a-f]{16}-Rechnung\.pdf$/)
    assert.ok(!back.includes(shaOf(pdf('fits')).slice(0, 8)))
    assert.deepEqual([...s.world.files.keys()].sort(), [back, `${back}.data.json`, `${back}.read.json`])
    assert.deepEqual([s.world.files.get(back), s.world.types.get(back)], [pdf('fits'), 'application/pdf'])
    const line = s.lineOf(AMZ_ID)
    assert.deepEqual([line.receipt_path, line.receipt_name, line.receipt_search, s.world.claims], [null, null, null, []])
    const read = s.json(`${back}.read.json`)
    assert.deepEqual([read.v, read.sha256, read.name, read.unread, (read.read as PdfInvoiceData).amount], [1, shaOf(pdf('fits')), 'Rechnung.pdf', null, 44])
    assert.deepEqual(s.json(`${back}.data.json`), { v: 1, sha256: shaOf(pdf('fits')), not_lines: [AMZ_ID] })
  })
  test('a tab that saw another Beleg: 409, nothing changed', async () => {
    const s = setup()
    const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
    const steps = s.log.steps.length
    await assert.rejects(s.back(AMZ_ID, `${AMZ_ID}/hand-0000aaaa-Alt.pdf`), refusal('line_changed', 409))
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_path, [...s.world.files.keys()], s.log.steps.length], [path, [path], steps])
  })
  test('the inbox not taking the file or what goes with it: the line and its copy stay, nothing left behind', async () => {
    for (const save of ['file', 'json'] as const) {
      const s = setup()
      const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
      s.fail.save = save
      await assert.rejects(s.back(AMZ_ID, path), /storage down/)
      assert.deepEqual([s.lineOf(AMZ_ID).receipt_path, [...s.world.files.keys()], s.world.claims.length], [path, [path], 1], save)
    }
  })
  test('the line not cleared (booked meanwhile): 409, its copy stays and no file of this attempt', async () => {
    const s = setup()
    const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
    s.world.lines[0] = { ...s.lineOf(AMZ_ID), status: 'booked' }
    await assert.rejects(s.back(AMZ_ID, path), refusal('line_changed', 409))
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_path, [...s.world.files.keys()]], [path, [path]])
  })
  test('the answer lost while it was cleared: the file stays in the inbox, whichever way it went', async () => {
    for (const clear of ['before', 'after'] as const) {
      const s = setup()
      const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
      s.fail.clear = clear
      await assert.rejects(s.back(AMZ_ID, path), /connection reset/)
      assert.deepEqual([s.inbox().length, s.world.files.has(path)], [3, true], clear)
    }
  })
  test('two tabs at once: one takes it out, the other gets 409 and removes only its own file', async () => {
    const s = setup()
    const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
    // both have the line loaded before either clears it
    let go = () => {}
    s.fail.hold = new Promise(resolve => { go = resolve })
    const both = Promise.allSettled([s.back(AMZ_ID, path), s.back(AMZ_ID, path)])
    await new Promise(resolve => setTimeout(resolve, 10))
    go()
    const results = await both
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected'])
    const won = results.find(r => r.status === 'fulfilled')!.value.back!
    assert.ok(results.some(r => r.status === 'rejected' && refusal('line_changed', 409)(r.reason)))
    assert.deepEqual(s.inbox(), [won, `${won}.data.json`, `${won}.read.json`])
  })
  test('a receipt from Gmail is only forgotten, and a copy already gone let go: nothing in the inbox; the storage failing is thrown', async () => {
    const chosen = { message_id: 'msg-a1', part_id: '1', file_name: 'R.pdf', subject: 's', from: 'f', date: null, sha256: 'x', via: { kind: 'keyword' as const, name: 'x' } }
    const search: BankLineReceiptSearch = { at: '2026-07-20T00:00:00Z', chosen, check: 'amount', read: null, text: 't', note: 'n', plain_note: 'p', candidates: [], failed: [] }
    const g = setup()
    const copy = `${AMZ_ID}/gmail-aaaa1111-R.pdf`
    await g.save(copy, pdf('fits'), 'application/pdf')
    g.world.lines[0] = { ...g.lineOf(AMZ_ID), receipt_path: copy, receipt_name: 'R.pdf', receipt_search: search }
    assert.deepEqual(await g.back(AMZ_ID, copy), { back: null })
    assert.deepEqual([g.lineOf(AMZ_ID).receipt_path, g.lineOf(AMZ_ID).receipt_search?.chosen, [...g.world.files.keys()]], [null, null, []])

    const gone = setup()
    const path = await gone.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
    gone.world.files.clear()
    assert.deepEqual(await gone.back(AMZ_ID, path), { back: null })
    assert.deepEqual([gone.lineOf(AMZ_ID).receipt_path, gone.inbox()], [null, []])

    const down = setup()
    const kept = await down.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
    down.deps.load = async () => { throw new ReceiptError('receipt_load_failed', 'Speicher', 503) }
    await assert.rejects(down.back(AMZ_ID, kept), refusal('receipt_load_failed', 503))
    assert.deepEqual([down.lineOf(AMZ_ID).receipt_path, down.inbox()], [kept, []])
  })
  test('one from Gmail the row dropped (another rule picked): only an upload that names it takes its place, in one step', async () => {
    const rules = ['buero', 'studio'].map(name => ({
      id: `r-${name}`, name: `Telefon ${name}`, match_strings: ['MUSTER TELEKOM'], active: true, skip_receipt: false, email_sender: `rechnung@${name}.example`, tax_percent: 20,
    }) as unknown as BookingRule)
    const rowOf = (line: StoredLine) => {
      const built = lineRow(line, vendorsOf(rules, null), null)
      return built.kind === 'expense' ? [built.row.status, receiptKept(line, built.row)] : null
    }
    const g = setup()
    const copy = `${TEL_ID}/gmail-aaaa1111-R.pdf`
    await g.save(copy, pdf('telekom'), 'application/pdf')
    const candidate = { message_id: 'msg-a1', part_id: '1', file_name: 'R.pdf', subject: 's', from: 'f', date: null, amount: 23.45, why: 'unchecked', found_by: { sender: 'rechnung@buero.example', rule_ids: ['r-buero'] } }
    g.world.lines[1] = {
      ...g.lineOf(TEL_ID), receipt_path: copy, receipt_name: 'R.pdf', review: { rule_id: 'r-studio' },
      receipt_gmail: { candidate, name: 'R.pdf', extracted: {}, unreadable: false, sha256: 'x', text: null } as unknown as StoredLine['receipt_gmail'],
    }
    g.world.claims.push({ key: 'gmail:msg-a1:1', bank_line_id: TEL_ID, label: '' })
    assert.deepEqual(rowOf(g.lineOf(TEL_ID)), ['no_invoice', false])
    const has = () => [g.lineOf(TEL_ID).receipt_path, g.world.files.has(copy), g.world.claims.filter(c => c.bank_line_id === TEL_ID).map(c => c.key)]
    const kept = has()
    for (const seen of [undefined, `${TEL_ID}/gmail-bbbb2222-R.pdf`]) await assert.rejects(g.upload(TEL_ID, pdf('bill'), 'Rechnung.pdf', false, seen), refusal('has_receipt', 409))
    // a photo another line has: refused, and nothing is lost
    await g.upload(AMZ_ID, JPEG, 'IMG_0001.jpg')
    await assert.rejects(g.upload(TEL_ID, JPEG, 'IMG_0001.jpg', false, copy), refusal('claimed', 409))
    assert.deepEqual(has(), kept)
    const path = await g.upload(TEL_ID, pdf('bill'), 'Rechnung.pdf', false, copy)
    assert.deepEqual([has(), rowOf(g.lineOf(TEL_ID))], [[path, false, [`sha:${shaOf(pdf('bill'))}`]], ['ready', true]])
    // … one by hand gives way to none
    await assert.rejects(g.upload(TEL_ID, pdf('fits'), 'Neu.pdf', false, path), refusal('has_receipt', 409))
    assert.deepEqual([g.lineOf(TEL_ID).receipt_path, g.world.files.has(path)], [path, true])
  })
  test('„not found“, or an empty answer, for a copy that is there: the line is free, its copy stays, and one log line says of which line', async () => {
    for (const answer of [null, new Uint8Array()]) {
      const s = setup()
      const path = await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf')
      s.deps.load = async () => answer
      const said: string[] = []
      const quiet = console.error
      console.error = (...args: unknown[]) => { said.push(args.join(' ')) }
      const out = await s.back(AMZ_ID, path).finally(() => { console.error = quiet })
      assert.deepEqual([out, s.lineOf(AMZ_ID).receipt_path, s.inbox(), s.world.files.has(path)], [{ back: null }, null, [], true])
      assert.deepEqual([said.length, said[0]?.includes(AMZ_ID), said[0]?.includes('Rechnung')], [1, true, false])
    }
  })
})

describe('the split „So buchen“ took from a photo goes with it', () => {
  const lines = [{ label: 'Speisen', amount_gross: 40, vat_percent: 10, purchasetax_account_id: 21 }, { label: 'Trinkgeld', amount_gross: 4, vat_percent: 0, purchasetax_account_id: 23 }]
  const RULE = 'aaaaaaaa-1111-4111-8111-111111111111'
  // A photo on the line, its split saved
  const split = async (review: Partial<BankLineReview> = {}) => {
    const s = setup()
    const path = await s.upload(AMZ_ID, JPEG, 'IMG_0001.jpg')
    s.world.lines[0] = { ...s.lineOf(AMZ_ID), review: { rule_id: RULE, lines, split_from: shaOf(JPEG), ...review } }
    return { s, path }
  }
  test('as it was read: gone, the rest of the review stays; changed by the owner, or of another photo: kept', async () => {
    const { s, path } = await split()
    await s.back(AMZ_ID, path)
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_path, s.lineOf(AMZ_ID).review], [null, { rule_id: RULE }])
    for (const ofOwner of [{ split_from: undefined }, { split_from: shaOf(HEIC) }, { split_edited: true }]) {
      const own = await split(ofOwner)
      await own.s.back(AMZ_ID, own.path)
      assert.deepEqual([own.s.lineOf(AMZ_ID).receipt_path, own.s.lineOf(AMZ_ID).review], [null, { rule_id: RULE, lines, split_from: shaOf(JPEG), ...ofOwner }])
      assert.equal(own.s.db.ops.some(o => o.action === 'update'), false)
    }
  })
  test('its copy gone already: by what was read of it', async () => {
    const { s, path } = await split()
    const hand: BankLineHandRead = { path, sha256: shaOf(JPEG), at: '2026-07-20T00:00:00.000Z', via: 'upload', pages: null, text: null, read: null, unread: null }
    s.world.lines[0] = { ...s.lineOf(AMZ_ID), receipt_search: { at: hand.at, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand } }
    s.world.files.clear()
    await s.back(AMZ_ID, path)
    assert.deepEqual(s.lineOf(AMZ_ID).review, { rule_id: RULE })
  })
  test('the line not cleared (a booking runs, or its answer lost): the split stays, or a second try books one rate', async () => {
    const refused = await split()
    refused.s.world.lines[0] = { ...refused.s.lineOf(AMZ_ID), status: 'booked' }
    await assert.rejects(refused.s.back(AMZ_ID, refused.path), refusal('line_changed', 409))
    assert.deepEqual(refused.s.lineOf(AMZ_ID).review.lines, lines)
    const lost = await split()
    lost.s.fail.clear = 'before'
    await assert.rejects(lost.s.back(AMZ_ID, lost.path), /connection reset/)
    assert.deepEqual(lost.s.lineOf(AMZ_ID).review.lines, lines)
  })
  test('what the owner saved since the line was loaded stays; another Beleg there by then keeps the split', async () => {
    const saved = await split()
    let go = () => {}
    saved.s.fail.hold = new Promise(resolve => { go = resolve })
    const removing = saved.s.back(AMZ_ID, saved.path)
    await new Promise(resolve => setTimeout(resolve, 10))
    saved.s.world.lines[0] = { ...saved.s.lineOf(AMZ_ID), review: { ...saved.s.lineOf(AMZ_ID).review, override: { title: 'Muster' } } }
    go()
    await removing
    assert.deepEqual(saved.s.lineOf(AMZ_ID).review, { rule_id: RULE, override: { title: 'Muster' } })
    const op = saved.s.db.ops.find(o => o.table === 'bank_lines' && o.action === 'update')!
    assert.deepEqual(op.filters, [['eq', 'id', AMZ_ID], ['is', 'receipt_path', null], ['eq', 'review->>split_from', shaOf(JPEG)], ['is', 'review->>split_edited', null]])
  })
  test('it can’t be taken off: the Beleg is removed all the same (the row says whose split it is, lines.ts)', async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      const { s, path } = await split()
      s.fail.review = true
      const { back } = await s.back(AMZ_ID, path)
      assert.deepEqual([s.inbox()[0], s.world.files.has(path), s.lineOf(AMZ_ID).review.split_from], [back, false, shaOf(JPEG)])
    } finally {
      console.error = quiet
    }
  })
})

describe('„Belege ablegen“ takes a removed Beleg from there', () => {
  test('one never read is read then, once', async () => {
    const s = setup()
    const { back } = await s.back(AMZ_ID, await s.upload(AMZ_ID, pdf('telekom'), 'Rechnung.pdf'))
    assert.equal(s.log.reads, 0)
    const out = await s.drop(back!)
    assert.deepEqual([out.status === 'attached' && [out.line_id, out.on], s.log.reads], [[TEL_ID, 'invoice'], 1])
    assert.equal(s.lineOf(TEL_ID).receipt_name, 'Rechnung.pdf')
    // the line it was removed from goes with it; the one it is on now is none of them
    assert.deepEqual([s.lineOf(TEL_ID).receipt_search?.hand?.data?.not_lines, s.inbox()], [[AMZ_ID], []])
  })
  test('number and amount of the line it was removed from: „removed“, not attached — „Zu …“ does; what was read is not read again', async () => {
    const s = setup()
    const { back } = await s.back(AMZ_ID, await s.upload(AMZ_ID, pdf('fits'), 'Rechnung.pdf', true))
    assert.deepEqual(open(await s.drop(back!)), ['removed', [[AMZ_ID, 'order']]])
    assert.equal(s.lineOf(AMZ_ID).receipt_path, null)
    const out = await s.drop(back!, { lineId: AMZ_ID })
    assert.deepEqual([out.status === 'attached' && [out.line_id, out.on], s.log.reads], [[AMZ_ID, 'owner'], 1])
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_search?.hand?.data?.not_lines, s.inbox()], [[], []])
  })
  test('a bill of 40 removed from a debit of 44, a HEIC, a debit before the switch-over date, a credit: the line is offered first, and „Zu …“ attaches it', async () => {
    const cases: [string, Uint8Array, string, string][] = [
      [AMZ_ID, pdf('bill'), 'Rechnung.pdf', 'no_match'],
      [AMZ_ID, HEIC, 'IMG_0001.heic', 'not_pdf'],
      [OLD_ID, pdf('bill'), 'Rechnung.pdf', 'no_match'],
      [CREDIT_ID, pdf('bill'), 'Rechnung.pdf', 'no_match'],
    ]
    for (const [id, bytes, name, reason] of cases) {
      const s = setup()
      const { back } = await s.back(id, await s.upload(id, bytes, name))
      assert.deepEqual(open(await s.drop(back!)), [reason, [[id, 'removed']]], `${id} ${name}`)
      // also on an account Mado never books: it was there before
      const out = await s.drop(back!, { lineId: id }, async () => 'Kein Geschäftskonto')
      assert.deepEqual(out.status === 'attached' && out.line_id, id, `${id} ${name}`)
      const line = s.lineOf(id)
      assert.deepEqual([line.receipt_name, line.receipt_search?.hand?.unread, s.world.claims.map(c => c.bank_line_id), s.inbox()], [name, bytes === HEIC ? 'not_pdf' : null, [id], []])
      assert.deepEqual([s.world.files.get(line.receipt_path!), s.world.types.get(line.receipt_path!)], [bytes, bytes === HEIC ? 'application/octet-stream' : 'application/pdf'])
    }
  })
  test('a PDF over 10 MB: „too_large“, not read — and back on its line by „Zu …“ all the same', async () => {
    const s = setup()
    const large = new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.4 fits'), Buffer.alloc(PDF_MAX_BYTES)]))
    const { back } = await s.back(AMZ_ID, await s.upload(AMZ_ID, large, 'Rechnung.pdf'))
    assert.deepEqual(open(await s.drop(back!)), ['too_large', [[AMZ_ID, 'removed']]])
    assert.equal(s.world.files.has(`${back}.read.json`) && 'unread' in s.json(`${back}.read.json`), false)
    assert.equal((await s.drop(back!, { lineId: AMZ_ID })).status, 'attached')
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_search?.hand?.unread, s.log.reads], ['too_large', 0])
  })
  test('the line has another Beleg by now: not offered', async () => {
    const s = setup()
    const { back } = await s.back(AMZ_ID, await s.upload(AMZ_ID, pdf('bill'), 'Rechnung.pdf'))
    await s.upload(AMZ_ID, pdf('other'), 'Neu.pdf')
    assert.deepEqual(open(await s.drop(back!)), ['no_match', []])
    await assert.rejects(s.drop(back!, { lineId: AMZ_ID }), refusal('has_receipt', 409))
  })
  test('removed from one line, then from another: both are remembered, the last one offered first', async () => {
    const s = setup()
    const first = await s.back(AMZ_ID, await s.upload(AMZ_ID, pdf('bill'), 'Rechnung.pdf'))
    await s.drop(first.back!, { lineId: TEL_ID })
    const second = await s.back(TEL_ID, s.lineOf(TEL_ID).receipt_path!)
    assert.deepEqual(s.json(`${second.back}.data.json`).not_lines, [AMZ_ID, TEL_ID])
    assert.deepEqual(open(await s.drop(second.back!)), ['no_match', [[TEL_ID, 'removed'], [AMZ_ID, 'removed']]])
  })
  test('one invoice on two debits, removed from the second: „duplicate“, and „Zu …“ puts it back there, unclaimed; a photo another line has since is offered to none', async () => {
    const s = setup()
    await s.upload(TEL_ID, pdf('bill'), 'Rechnung.pdf')
    const { back } = await s.back(AMZ_ID, await s.upload(AMZ_ID, pdf('bill'), 'Rechnung.pdf'))
    assert.deepEqual(open(await s.drop(back!)), ['duplicate', [[AMZ_ID, 'removed']]])
    assert.equal((await s.drop(back!, { lineId: AMZ_ID })).status, 'attached')
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_name, s.world.claims.map(c => c.bank_line_id)], ['Rechnung.pdf', [TEL_ID]])

    const photo = setup()
    const p = await photo.back(AMZ_ID, await photo.upload(AMZ_ID, JPEG, 'IMG_0001.jpg'))
    await photo.upload(TEL_ID, JPEG, 'IMG_0001.jpg')
    for (const req of [{}, { lineId: AMZ_ID }]) assert.deepEqual(open(await photo.drop(p.back!, req)), ['duplicate', []])
    assert.equal(photo.lineOf(AMZ_ID).receipt_path, null)
  })
  test('what a photo showed travels both ways', async () => {
    const s = setup()
    const path = await s.upload(AMZ_ID, JPEG, 'IMG_0001.jpg')
    const photo = { merchant: 'Testwirt', bill: 40, tip: 4 } as PhotoRead
    const hand: BankLineHandRead = { path, sha256: shaOf(JPEG), at: '2026-07-20T00:00:00.000Z', via: 'upload', pages: null, text: 'Foto eines Belegs', read: { ...NOTHING, amount: 44 }, unread: null, photo }
    s.world.lines[0] = { ...s.lineOf(AMZ_ID), receipt_search: { at: hand.at, chosen: null, check: null, read: null, text: null, note: null, plain_note: null, candidates: [], failed: [], origin: 'hand', hand } }
    const { back } = await s.back(AMZ_ID, path)
    assert.deepEqual([s.json(`${back}.read.json`).photo, s.world.types.get(back!)], [photo, 'image/jpeg'])
    await s.drop(back!, { lineId: AMZ_ID })
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_search?.hand?.photo, s.lineOf(AMZ_ID).receipt_search?.hand?.text], [photo, 'Foto eines Belegs'])
  })
})

describe('what travels with a Beleg (`<path>.data.json`)', () => {
  const dropped = async (data: Record<string, unknown>) => {
    const s = setup()
    const path = 'inbox/0123456789abcdef-Rechnung.pdf'
    await s.save(path, pdf('fits'), 'application/pdf')
    s.world.files.set(`${path}.data.json`, new Uint8Array(Buffer.from(JSON.stringify(data))))
    return { s, path }
  }
  test('a field Mado does not know is kept: onto the line, and back into the inbox', async () => {
    const { s, path } = await dropped({ v: 1, sha256: shaOf(pdf('fits')), not_lines: [TEL_ID], later: { title: 'Muster' } })
    assert.equal((await s.drop(path)).status, 'attached')
    assert.deepEqual(s.lineOf(AMZ_ID).receipt_search?.hand?.data, { v: 1, sha256: shaOf(pdf('fits')), not_lines: [TEL_ID], later: { title: 'Muster' } })
    const { back } = await s.back(AMZ_ID, s.lineOf(AMZ_ID).receipt_path!)
    assert.deepEqual(s.json(`${back}.data.json`), { v: 1, sha256: shaOf(pdf('fits')), not_lines: [TEL_ID, AMZ_ID], later: { title: 'Muster' } })
  })
  test('another file’s, or none that can be used: ignored', async () => {
    for (const data of [{ v: 1, sha256: shaOf(pdf('bill')), not_lines: [AMZ_ID] }, { v: 2, sha256: shaOf(pdf('fits')), not_lines: [AMZ_ID] }]) {
      const { s, path } = await dropped(data)
      const out = await s.drop(path)
      assert.deepEqual([out.status === 'attached' && out.line_id, s.lineOf(AMZ_ID).receipt_search?.hand?.data], [AMZ_ID, undefined])
    }
  })
  test('the storage failing to give it is no „none“: 503, the file stays and nothing is attached', async () => {
    const { s, path } = await dropped({ v: 1, sha256: shaOf(pdf('fits')), not_lines: [AMZ_ID] })
    s.fail.dataLoad = true
    await assert.rejects(s.drop(path), refusal('receipt_load_failed', 503))
    assert.deepEqual([s.lineOf(AMZ_ID).receipt_path, s.world.files.has(path)], [null, true])
  })
  test('the bucket: a failure is thrown only where asked (`strict`), one not there is null either way', async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      const failing = (status: number, statusCode: string) => bucketInbox({ storage: { from: () => ({
        download: async () => ({ data: null, error: Object.assign(new Error('x'), { status, statusCode }) }),
      }) } } as unknown as SupabaseClient)
      await assert.rejects(failing(503, '503').loadText('inbox/x', { strict: true }), refusal('receipt_load_failed', 503))
      assert.equal(await failing(503, '503').loadText('inbox/x'), null)
      assert.equal(await failing(400, '404').loadText('inbox/x', { strict: true }), null)
    } finally {
      console.error = quiet
    }
  })
  test('what is written again is never taken from a cache; whether a photo is there: a failure is no „gone“', async () => {
    const calls: unknown[][] = []
    const call = (name: string, r: unknown) => async (...args: unknown[]) => { calls.push([name, ...args]); return r }
    const bucket = (o: Record<string, unknown>) => bucketInbox({ storage: { from: () => o } } as unknown as SupabaseClient)
    const kept = bucket({ download: call('download', { data: new Blob(['{}']), error: null }), upload: call('upload', { error: null }) })
    await kept.loadText('inbox/x.data.json')
    await kept.loadText('inbox/x.data.json')
    await kept.saveJson('inbox/x.data.json', {})
    const [one, two] = calls.map(c => (c[2] as { cacheNonce?: string }).cacheNonce)
    assert.ok(one && two && one !== two)
    assert.equal((calls[2][3] as { cacheControl: string }).cacheControl, '0')

    const info = (r: unknown) => bucket({ info: async () => r }).stat('inbox/x')
    assert.deepEqual(await info({ data: { createdAt: '2026-11-19T13:30:00Z' }, error: null }), { added: '2026-11-19T13:30:00Z' })
    assert.equal(await info({ data: null, error: Object.assign(new Error('Object not found'), { status: 400, statusCode: '404' }) }), null)
    await assert.rejects(info({ data: null, error: Object.assign(new Error('x'), { status: 503, statusCode: '503' }) }), refusal('receipt_load_failed', 503))

    const list = (r: unknown) => bucket({ list: async () => r }).list()
    assert.deepEqual(await list({ data: [{ name: '0123456789abcdef-foto-karte.jpg', created_at: 'a' }, { name: '0123456789abcdef-foto-karte.jpg.data.json', created_at: 'b' }], error: null }),
      [{ path: 'inbox/0123456789abcdef-foto-karte.jpg', added: 'a' }])
    await assert.rejects(list({ data: null, error: { message: 'down' } }), refusal('receipt_load_failed', 503))
  })
})

describe('the page and the route', () => {
  const src = (...path: string[]) => readFileSync(join(import.meta.dirname, '..', '..', '..', ...path), 'utf8')
  const between = (s: string, from: string, to: string) => s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from)))
  test('PATCH: no Beleg is removed without the path the page saw (a tab from before this), its answer says where it is', () => {
    const route = src('app', 'api', 'bank-lines', '[id]', 'route.ts')
    assert.match(route, /if \(typeof body\.receipt_seen !== 'string'\) throw new ReceiptError\('line_changed', RECEIPT_TEXT\.changed, 409\)\n\s+back = \(await removeLineReceipt\(supabase, id, body\.receipt_seen, /)
    assert.match(route, /const instead = typeof body\.receipt_seen === 'string' \? \{ path: body\.receipt_seen, storage: bucketStorage\(supabase\) \} : undefined\n\s+await claimHandReceipt\(supabase, id, receipt, \{ load: bucketFile\(supabase\) \}, instead\)/)
    assert.match(route, /\.\.\.\(back !== undefined \? \{ back \} : \{\}\)/)
    assert.match(route, /export const maxDuration = 60\n/)
  })
  test('„Beleg entfernen“ sends the path it shows and touches no storage; the inbox is listed again', () => {
    const page = src('components', 'bank', 'ExpenseLines.tsx')
    const remove = between(page, 'async function removeReceipt(', '\n  async function book(')
    assert.match(remove, /await saved\(\[id\]\) \? await patchRes\(id, \{ receipt: null, receipt_seen: seen \}\) : null/)
    assert.doesNotMatch(remove, /storage/)
    assert.match(remove, /onReceiptBack\(id\)/)
    const statement = src('components', 'bank', 'StatementPage.tsx')
    // both lists: a credit's Beleg goes back into the inbox the debits' list shows
    assert.equal(statement.split('onReceiptBack={receiptBack} inboxChanges={inboxChanges}').length - 1, 2)
    assert.match(statement, /const receiptBack = useCallback\(\(lineId: string \| null\) => setInboxChanges\(c => \(\{ n: c\.n \+ 1, lineId \}\)\), \[\]\)/)
    // … and no result there says any more that a file is attached to that line
    assert.match(src('components', 'bank', 'ReceiptDrop.tsx'),
      /void inboxPaths\(\)\.then\(paths => \{\n\s+setItems\(list => list\.filter\(i => !\(i\.result\?\.status === 'attached' && i\.result\.line_id === inboxChanges\.lineId\)\)\)\n[^}]+\}\)\n[^\n]+\n\s+\}, \[inboxChanges\]\)\n/)
  })
  test('a line whose Beleg from Gmail the row dropped has the upload too, which takes that one’s place', () => {
    const page = src('components', 'bank', 'ExpenseLines.tsx')
    assert.match(page, /const upload = !locked && !receiptAttached\(v\) && \(/)
    assert.match(between(page, 'async function uploadReceipt(', '\n  async function readReceipt('),
      /patchRes\(id, \{ receipt: \{ path, name: file\.name \}, \.\.\.\(p\.v\.receiptDropped \? \{ receipt_seen: p\.v\.line\.receipt_path \} : \{\}\) \}\)/)
  })
  test('a Beleg uploaded, read, dropped or removed takes a tick given before it', () => {
    const page = src('components', 'bank', 'ExpenseLines.tsx')
    assert.match(between(page, 'async function uploadReceipt(', '\n  async function readReceipt('), /if \(attached\) setSelection\(s => without\(s, \[id\]\)\)/)
    assert.match(between(page, 'async function readReceipt(', '\n  async function removeReceipt('), /readThisVisit\.current\.add\(id\)\n\s+setSelection\(s => without\(s, \[id\]\)\)/)
    assert.match(between(page, 'async function removeReceipt(', '\n  async function book('), /setSelection\(s => without\(s, \[id\]\)\)/)
    assert.match(between(page, 'const dropDone = useCallback(', '}, [onChanged])'), /setSelection\(s => without\(s, attached\)\)/)
  })
  test('„So buchen“ saves the photo’s lines with whose they are and ticks the line, not while it is worked on; an edit of the split makes it the owner’s, a rate and the row’s Vorsteuerkonto go with their lines', () => {
    const page = src('components', 'bank', 'ExpenseLines.tsx')
    const tap = between(page, 'function bookAsRead(', '\n  async function uploadReceipt(')
    assert.match(tap, /if \(p\.photoSplit\?\.kind !== 'offer' \|\| lineBusy\(id\)\) return\n/)
    assert.match(tap, /saveAndTick\(p\.v, \{ \.\.\.p\.typed, lines: p\.photoSplit\.lines, split_from: p\.photoSplit\.sha256, split_edited: undefined \}\)\n/)
    assert.match(page, /function saveAndTick\([^\n]+\n\s+setReview\(v\.line\.id, review\)\n[^\n]+ tickLines\(true, \[v\]\)\n/)
    assert.match(page, /onClick=\{\(\) => bookAsRead\(p\)\}/)
    // the one place the editor changes a split
    assert.match(page, /const setSplits = \(next: BankLineSplit\[\]\) => setReview\(v\.line\.id, splitOnLine\(p\.typed, p\.prepared, ov\.tax_percent, next\)\)/)
    assert.equal(page.match(/(?:setReview|saveAndTick)\([^\n]*\blines\b/g)?.length, 1)
    assert.match(page, /rateSelect\(s\.vat_percent, [^\n]+ \? lineAtRate\(x, Number\(value\), lists, Number\(payload\.amounts\[0\]\?\.costaccount\) \|\| 0\) : x\)/)
    assert.match(page, /const setOverride = \([^\n]+ => \{\n\s+setReview\(p\.v\.line\.id, reviewWithField\(p\.typed, key, value\)\)\n/)
  })
  test('both „Verwerfen“ ask first', () => {
    const drop = src('components', 'bank', 'ReceiptDrop.tsx')
    assert.equal(drop.split('onClick={() => setDiscarding({ path').length - 1, 2)
    // discard() runs from the dialog only, and the dialog is on every version of the box
    assert.equal(drop.match(/(?<!function )discard\(/g)?.length, 1)
    assert.match(drop, /onConfirm=\{\(\) => \{\n\s+if \(discarding\) void discard\(discarding\.path, discarding\.key\)/)
    assert.equal(drop.split('{discardDialog}').length - 1, 3)
  })
})
