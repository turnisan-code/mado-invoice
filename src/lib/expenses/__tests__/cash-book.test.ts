import './owner'
// „bar buchen“ on the server, guard by guard (cash-book.ts): what is booked at all, what is asked first, how
// each end is told, and what the list, a save, a look and the debit's own line make of it. The same as the
// owner has it on the phone, day by day: cash-joint.test.ts.
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { ReceiptEntry } from '@/types'
import { bookLines } from '../book'
import type { CashEnd } from '../cash-book'
import { itemForPage } from '../receipt-inbox'
import { saveReceiptEntry } from '../receipt-entry'
import { inboxPhotoView } from '../receipt-view'
import { claimHandReceipt } from '../receipts'
import { world } from './cash-world'

before(() => { process.env.VERCEL_ENV = 'production'; console.error = () => {} })

type W = ReturnType<typeof world>
type P = ReturnType<W['photo']>
const why = (e: CashEnd) => (e.status === 'not' ? e.code : e.status === 'ask' ? e.ask.kind : e.status)
const TITLE = 'Besprechungskosten - Anna Muster – Dezember 2026'
// „Nein, bar buchen“ to everything: what was asked, and how it ended
async function through(w: W, p: P, now?: number): Promise<string[]> {
  const anyway: string[] = [], said: string[] = []
  for (;;) {
    const end = await w.book(p, { anyway }, now)
    said.push(why(end))
    if (end.status !== 'ask') return said
    assert.ok(!anyway.includes(end.ask.key), 'asked twice')
    anyway.push(end.ask.key)
  }
}
// Something done in the moment a step begins
function at(w: W, step: string, go: () => void) {
  const push = w.log.push.bind(w.log)
  let once = false
  w.log.push = x => { if (!once && x === step) { once = true; go() } return push(x) }
}
const clear = (w: W) => { for (const f of [...w.files.keys()]) if (f.startsWith('inbox/')) w.files.delete(f) }
// The row of a request that ended before anything was sent, `ago` ms old
const leftRow = (w: W, p: P, ago: number) => w.mem.t.cash_receipts.push({
  id: randomUUID(), sha256: p.sha256, path: p.path, paid_on: '2026-12-20', total: 44, status: 'open', read: null, data: JSON.parse(Buffer.from(w.files.get(`${p.path}.data.json`)!.bytes).toString()),
  bookamat_claim: null, bookamat_pending: null, created_at: new Date(Date.now() - ago).toISOString(),
} as never)
const byHand = (id: number) => ({ id, title: TITLE, date: '2026-12-20', files: 0, amounts: [{ group: '2', amount: '44.00', tax_percent: '20.00', bankaccount: { id: 44, name: 'Barzahlung' } }] })
const CARD = (stamp: string, who = 'MUSTERWIRT') => `Bezahlung Karte MC/900002086|POS          44,00 040 D002 ${stamp} 13:05|${who}\\WIEN\\1020`

describe('what is booked', () => {
  test('one tap: posted, recorded, the photo attached and kept, the inbox empty', async () => {
    const w = world(), p = w.photo()
    assert.deepEqual(await w.book(p), { status: 'booked', notes: [] })
    const [b] = w.bookings, [row] = w.rows()
    assert.deepEqual([w.bookings.length, b.title, b.date, b.files, b.amounts.map(a => [a.bankaccount.id, a.amount, a.tax_percent])], [1, TITLE, '2026-12-20', 1, [[44, '27.50', '10.00'], [44, '12.50', '20.00'], [44, '4.00', '0.00']]])
    assert.deepEqual([row.status, row.pending, row.booking, w.where(p.sha256), [...w.files.keys()]], ['booked', false, String(b.id), ['cash/'], [`cash/${row.id}.jpg`]])
  })
  test('only an entry confirmed as paid in cash, complete, and the one the owner sees', async () => {
    const cases: [Partial<ReceiptEntry>, string][] = [
      [{ cash: undefined }, 'cash_incomplete'], [{ confirmed: false }, 'cash_incomplete'], [{ amounts_seen: false }, 'cash_incomplete'], [{ with: '' }, 'cash_incomplete'], [{ account: '' }, 'cash_incomplete'],
      [{ bill: null, tip: null, paid: null, rates: null }, 'cash_incomplete'], [{ rates: null }, 'cash_incomplete'], [{ with: '', title: 'Kaffee mit Anna' }, 'booked'],
    ]
    for (const [e, end] of cases) {
      const w = world()
      assert.deepEqual([why(await w.book(w.photo(e))), w.bookings.length, w.rows().length], [end, ...(end === 'booked' ? [1, 1] : [0, 0])], JSON.stringify(e))
    }
    const w = world(), p = w.photo()
    const other = await w.book({ ...p, at: '2026-12-26T09:00:00.000Z' })
    assert.ok(other.status === 'not' && other.code === 'entry_changed')
    assert.deepEqual(w.rows(), [])
  })
  test('only a day Mado books: from the switch-over date on, and not tomorrow', async () => {
    const on = async (from: string | null, date: string) => { const w = world({ settings: { expenses_from: from } as never }); return [why(await w.book(w.photo({ date }))), w.bookings.length] }
    assert.deepEqual(await on('2026-12-21', '2026-12-20'), ['before_switch', 0])
    assert.deepEqual(await on(null, '2026-12-20'), ['not_switched', 0])
    assert.deepEqual(await on('2026-12-20', '2026-12-20'), ['booked', 1])
    assert.deepEqual(await on('2025-01-01', '2026-12-27'), ['future', 0])
  })
  test('a January receipt read with last year’s date: the refusal names the day and where to mend it', async () => {
    const w = world({ settings: { expenses_from: '2026-11-10' } as never })
    const r = await w.book(w.photo({ date: '2026-01-02' }), {}, Date.parse('2027-01-02T10:00:00Z'))
    assert.deepEqual([r, w.bookings.length], [{ status: 'not', code: 'before_switch', error: 'Bezahlt am 02.01.2026? Wenn nicht, unter „Ändern“ richtigstellen. Belege vor dem 10.11.2026 bitte von Hand in Bookamat buchen' }, 0])
  })
  test('the entry is read again once the photo has its row: one saved meanwhile is not booked over', async () => {
    for (const [step, end] of [['db cash_receipts insert', 'entry_changed'], ['db bank_lines select', 'booked'], ['http POST 2026 bookings/', 'booked']]) {
      const w = world(), p = w.photo(), [it] = await w.list()
      let other: Promise<string> | null = null
      at(w, step, () => { other = saveReceiptEntry(w.db.client, { path: p.path, sha256: p.sha256, base_at: p.at, entry: { ...it.data!.entry!, tip: 6, paid: 46 } }, w.deps).then(() => 'saved', e => e.code) })
      assert.equal(why(await w.book(p)), end, step)
      // Told that it was not taken, whoever came first
      assert.deepEqual([await other, w.bookings.length], ['line_busy', end === 'booked' ? 1 : 0], step)
    }
  })
  test('the same photo a second time, or twice at once: one booking', async () => {
    const w = world(), a = w.photo({}, {}, 'one'), b = w.photo({}, {}, 'one')
    assert.deepEqual((await Promise.all([w.book(a), w.book(b)])).map(why).sort(), ['booked', 'unclear'])
    assert.deepEqual([why(await w.book(b)), w.bookings.length, w.rows().length], ['booked', 1, 1])
  })
  test('a photo a statement line has: refused, with the line', async () => {
    const w = world(), p = w.photo()
    w.mem.t.receipt_claims.push({ key: `sha:${p.sha256}`, bank_line_id: w.debit(9, -12, '2026-12-21', 'x'), label: 'Musterwirt · 12,00 €' } as never)
    const end = await w.book(p)
    assert.deepEqual([why(end), 'error' in end && end.error, w.rows(), w.bookings.length], ['on_line', 'Das Foto hängt schon an Musterwirt · 12,00 €', [], 0])
  })
  test('on the Kassa of the settings, else on „Barzahlung“; in another year by its title; never on another account', async () => {
    const kassa = async (set: number | null, date = '2026-12-20', now?: number) => {
      const w = world({ settings: { bookamat_cash_account_id: set } as never }), p = w.photo({ date })
      const end = (await through(w, p, now)).at(-1)
      return [end, w.bookings[0]?.amounts[0].bankaccount.id ?? null, w.mem.t.settings[0].bookamat_cash_account_id]
    }
    const JANUARY = Date.parse('2027-01-04T10:00:00Z')
    assert.deepEqual(await kassa(44), ['booked', 44, 44])
    // None set: nothing is asked and nothing saved, as Mado's own invoices paid in cash would then be booked too
    assert.deepEqual(await kassa(null), ['booked', 44, null])
    assert.deepEqual(await kassa(44, '2027-01-02', JANUARY), ['booked', 144, 44])
    assert.deepEqual(await kassa(null, '2027-01-02', JANUARY), ['booked', 144, null])
    assert.deepEqual(await kassa(99), ['no_kassa', null, 99])
  })
  for (const code of ['PGRST205', 'PGRST200', '42P01']) test(`before the owner has run the SQL (${code}): said, and everything else as before`, async () => {
    const w = world({ noTable: code }), p = w.photo()
    assert.deepEqual([why(await w.book(p)), w.where(p.sha256), w.bookings.length], ['no_table', ['inbox'], 0])
    const [it] = await w.list()
    assert.equal(it.cash, undefined)
    assert.deepEqual(Object.keys(await saveReceiptEntry(w.db.client, { path: p.path, sha256: p.sha256, base_at: p.at, entry: { ...it.data!.entry!, tip: 5, paid: 45 } }, w.deps)), ['at'])
  })
})

describe('what is asked first', () => {
  test('a card named on it, another year, a debit that fits, the same bill, a note, one like it in Bookamat', async () => {
    const asks = async (kind: string, w: W, p: P, now?: number) => {
      const before = w.bookings.length
      assert.equal(why(await w.book(p, {}, now)), kind)
      // Nothing booked, no row left, the photo where it was
      assert.deepEqual([w.bookings.length, w.rows().filter(r => r.status === 'open'), w.where(p.sha256)], [before, [], ['inbox']], kind)
      assert.deepEqual(await through(w, p, now), [kind, 'booked'])
    }
    let w = world()
    await asks('card_words', w, w.photo({}, { payment_words: 'Visa Debit' }))
    w = world()
    await asks('year', w, w.photo({ date: '2026-12-31' }), Date.parse('2027-01-04T10:00:00Z'))
    for (const status of ['open', 'booked', 'skipped']) { w = world(); w.debit(1, -44, '2026-12-22', CARD('20.12.'), { status }); await asks('card_debit', w, w.photo()) }
    w = world(); assert.equal(why(await w.book(w.photo({ tip: null, paid: null }))), 'booked')
    await asks('same_receipt', w, w.photo())
    w = world()
    await asks('notes', w, w.photo({}, { country: 'DE' }))
    w = world(); w.bookings.push(byHand(7001) as never)
    await asks('in_bookamat', w, w.photo())
  })
  test('one like it of December, booked by hand, is asked about though a booking Mado recorded in January has its number', async () => {
    for (const on of ['bank_line_id', 'document_id', 'cash_receipt_id']) for (const [year, ends] of [[2027, ['year', 'in_bookamat', 'booked']], [2026, ['year', 'booked']]] as const) {
      const w = world()
      w.bookings.push({ ...byHand(7001), date: '2026-12-31' } as never)
      w.mem.t.bookamat_bookings.push({ id: 'b-1', year, booking_id: '7001', bank_line_id: null, document_id: null, payment_id: null, cash_receipt_id: null, [on]: 'another' } as never)
      assert.deepEqual(await through(w, w.photo({ date: '2026-12-31' }), Date.parse('2027-01-04T10:00:00Z')), ends, `${on}, ${year}`)
    }
  })
  test('one more found meanwhile is asked about, not the ones answered', async () => {
    const w = world(), p = w.photo()
    w.debit(1, -44, '2026-12-22', CARD('20.12.'))
    const first = await w.book(p)
    assert.ok(first.status === 'ask' && first.ask.kind === 'card_debit')
    w.debit(2, -44, '2026-12-23', CARD('20.12.'))
    const next = await w.book(p, { anyway: [first.ask.key] })
    assert.deepEqual(next.status === 'ask' && next.ask.kind === 'card_debit' && next.ask.lines.map(l => l.label), ['23.12.2026 MUSTERWIRT 44,00 €'])
  })
  test('two photos of one bill tapped at once are never both booked unasked; a row that booked nothing is no twin', async () => {
    for (const k of [0, 3, 6, 9, 12]) {
      const w = world(), a = w.photo(), b = w.photo()
      let two: Promise<CashEnd> | null = null, n = 0
      const push = w.log.push.bind(w.log)
      w.log.push = x => { if (n++ === k && !two) two = w.book(b); return push(x) }
      const said = [await w.book(a), await two!].map(why)
      assert.ok(said.includes('same_receipt') && said.every(x => x === 'same_receipt' || x === 'booked'), `${k}: ${said}`)
      assert.ok(w.bookings.length <= 1)
    }
    const w = world(), a = w.photo(), b = w.photo()
    leftRow(w, a, 600_000)
    assert.equal(why(await w.book(b, {}, Date.now())), 'booked')
  })
  test('a booking Mado itself has recorded is not asked about as one made by hand', async () => {
    const w = world()
    assert.equal(why(await w.book(w.photo({ tip: null, paid: null }))), 'booked')
    assert.deepEqual(await through(w, w.photo()), ['same_receipt', 'booked'])
  })
  test('what Bookamat takes only with another value: how, first; then booked so', async () => {
    const w = world(), p = w.photo()
    const locked = { status: 400, body: { amounts: { 0: { non_field_errors: ['Deductibility tax percent is blocked for this cost account.'] } } } }
    w.posts.push(locked)
    const end = await w.book(p)
    assert.ok(end.status === 'ask' && end.ask.key === 'heal' && end.ask.kind === 'notes' && end.ask.texts.length === 1, JSON.stringify(end))
    assert.deepEqual([w.bookings.length, w.rows(), w.where(p.sha256)], [0, [], ['inbox']])
    w.posts.push(locked)
    const then = await w.book(p, { anyway: ['heal'] })
    assert.deepEqual([then.status, then.status === 'booked' && then.notes, w.bookings.length], ['booked', end.ask.texts, 1])
  })
  test('„that one“: recorded with its photo, nothing posted; gone by now, it books nothing either', async () => {
    let w = world(), p = w.photo()
    w.bookings.push(byHand(7001) as never)
    assert.equal(why(await w.book(p, { is: '7001' })), 'booked')
    assert.deepEqual([w.bookings.map(b => [b.id, b.files]), w.rows()[0].booking, w.where(p.sha256), w.log.filter(x => x === 'http POST 2026 bookings/').length], [[[7001, 1]], '7001', ['cash/'], 0])
    w = world(); p = w.photo()
    w.bookings.push({ ...byHand(7001), status: '3' } as never)
    assert.deepEqual([why(await w.book(p, { is: '7001' })), w.bookings.length, w.where(p.sha256)], ['is_gone', 1, ['inbox']])
  })
})

describe('how it ends', () => {
  test('refused: its words, no row, the photo waits; no answer: unclear', async () => {
    let w = world(), p = w.photo()
    w.posts.push({ status: 400, body: { amounts: ['Betrag ungültig'] } })
    const end = await w.book(p)
    assert.deepEqual([end.status === 'not' && [end.code, end.error], w.rows(), w.where(p.sha256)], [['bookamat', 'Betrag ungültig'], [], ['inbox']])
    w = world(); p = w.photo()
    w.posts.push({ status: 502, body: { detail: 'Bad gateway' } })
    assert.deepEqual([why(await w.book(p)), w.rows().map(r => r.pending), (await w.list())[0].cash], ['unclear', [true], { state: 'unclear', look_in: 120 }])
    w = world({ years: [2025, 2026] }); p = w.photo({ date: '2027-01-02' })
    assert.deepEqual([why(await w.book(p, {}, Date.parse('2027-01-04T10:00:00Z'))), w.rows(), w.where(p.sha256)], ['year_missing', [], ['inbox']])
  })
  test('Bookamat is down: said so, not with its page; what it refuses keeps its words', async () => {
    for (const down of [() => new Response('<html>502 Bad Gateway</html>', { status: 502 }), () => Response.json({ detail: 'Unavailable.' }, { status: 503 })]) {
      const w = world(), p = w.photo()
      globalThis.fetch = async () => down()
      assert.deepEqual([why(await w.book(p)), w.rows(), w.where(p.sha256)], ['network', [], ['inbox']])
    }
    const w = world(), p = w.photo()
    w.posts.push('no_file'); await w.book(p)
    const real = globalThis.fetch
    globalThis.fetch = async (u, i) => (String(u).endsWith('attachments/') ? Response.json({ detail: 'Datei abgelehnt' }, { status: 400 }) : real(u, i))
    assert.equal(why(await w.act('photo', p.path)), 'bookamat')
  })
  test('Bookamat refuses the photo: booked, and said until „Foto anhängen“', async () => {
    const w = world(), p = w.photo()
    w.posts.push('no_file')
    const end = await w.book(p)
    assert.ok(end.status === 'booked' && end.notes.length === 1)
    assert.equal((await w.list())[0].cash?.photo, false)
    assert.deepEqual([await w.act('photo', p.path), w.bookings[0].files, (await w.list())[0].cash?.photo], [{ status: 'booked', notes: [] }, 1, undefined])
  })
  test('a lost answer: looked up at once if Bookamat has it, else two minutes later; one set aside is never taken for it', async () => {
    let w = world(), p = w.photo()
    w.bookings.push(byHand(7001) as never)
    w.posts.push('lost')
    assert.deepEqual(await through(w, p), ['in_bookamat', 'unclear'])
    assert.equal((await w.act('look', p.path)).status, 'booked')
    assert.equal(w.rows()[0].booking, '9001')
    w = world(); p = w.photo()
    w.posts.push('never'); await w.book(p)
    assert.deepEqual([await w.act('look', p.path), w.rows().length], [{ status: 'unclear' }, 1])
    w.age()
    assert.deepEqual([await w.act('look', p.path), w.rows(), w.where(p.sha256)], [{ status: 'free' }, [], ['inbox']])
  })
  test('two in Bookamat that fit: said in words for a receipt, and still unclear', async () => {
    const w = world(), p = w.photo()
    w.posts.push('lost'); await w.book(p)
    w.bookings.push(byHand(7002) as never)
    w.age()
    const end = await w.act('look', p.path)
    assert.ok(end.status === 'not' && end.code === 'cash_unknown_outcome' && /nicht eindeutig.*dann hier nochmals nachsehen$/.test(end.error), JSON.stringify(end))
    assert.equal((await w.list())[0].cash?.state, 'unclear')
    w.bookings.find(b => b.id === 7002)!.status = '3'
    assert.deepEqual([(await w.act('look', p.path)).status, w.rows()[0].booking], ['booked', '9001'])
  })
  test('Mado ends at any step: booked once at most, in sight straight after and later, the photo kept', async () => {
    for (const how of ['ok', 'lost', 'never'] as const) {
      let ends = 0
      for (let n = 0; n < 60; n++) {
        const w = world(), p = w.photo(), name = `${how} ${n}`
        w.posts.push(how)
        w.die(n)
        await w.book(p).catch(() => null)
        const died = w.dead()
        w.live()
        const mine = async () => { const all = (await w.list()).filter(x => x.sha256 === p.sha256); assert.equal(all.length, 1, `${name}: listed`); return all[0] }
        await mine()
        w.age()
        if ((await mine()).cash?.state === 'unclear') await w.act('look', p.path)
        const it = await mine()
        if (w.bookings.length) {
          assert.deepEqual([w.rows().map(r => [r.status, r.pending, r.booking]), w.where(p.sha256).includes('cash/')], [[['booked', false, String(w.bookings[0].id)]], true], name)
          if (it.cash?.photo === false) assert.equal((await w.act('photo', p.path)).status, 'booked', name)
        } else {
          assert.deepEqual([w.rows(), w.where(p.sha256), it.cash, it.data?.entry?.at], [[], ['inbox'], undefined, p.at], name)
          w.posts.length = 0
          assert.equal((await w.book(p)).status, 'booked', name)
        }
        assert.deepEqual([w.bookings.length, w.bookings[0].files > 0], [1, true], name)
        ends++
        if (!died) break
      }
      assert.ok(ends > 20, `${how}: ${ends}`)
    }
  })
})

describe('what „Belege“ lists', () => {
  test('each receipt once, under the path the phone knows, with what became of it', async () => {
    const w = world(), p = w.photo()
    const shown = async () => { const all = await w.list(); assert.equal(all.length, 1); assert.deepEqual(await itemForPage(w.db.client, p.path, w.deps as never, Date.now()), all[0]); return all[0] }
    assert.equal((await shown()).cash, undefined)
    w.posts.push('lost'); await w.book(p)
    let it = await shown()
    assert.deepEqual([it.path, it.cash?.state, it.cash!.look_in! > 100], [p.path, 'unclear', true])
    await w.act('look', p.path)
    it = await shown()
    assert.deepEqual([it.path, it.name, it.cash], [p.path, 'Foto', { state: 'booked', booking: { id: '9001', date: '2026-12-20', amount: 44, title: TITLE }, photo: false }])
    // A second copy of it in the inbox is the same receipt
    w.photo({}, {}, 'other')
    assert.equal((await w.list()).length, 2)
  })
  test('60 days, and longer without its photo in Bookamat; a copy still in the inbox is booked, however old', async () => {
    const w = world(), one = (bill: number) => w.photo({ bill, tip: null, paid: null, rates: [{ percent: 10, gross: bill, label: '' }] })
    const [old, noPhoto, recent, leftover] = [one(9), one(10), one(11), one(12)]
    await w.book(old); w.posts.push('no_file'); await w.book(noPhoto); await w.book(recent)
    const copy = [...w.files].filter(([k]) => k.startsWith(leftover.path))
    await w.book(leftover); for (const [k, v] of copy) w.files.set(k, v)
    const days = (p: P, n: number) => { w.mem.t.cash_receipts.find(r => r.sha256 === p.sha256)!.created_at = new Date(Date.now() - n * 86_400_000).toISOString() }
    days(old, 61); days(noPhoto, 61); days(recent, 59); days(leftover, 61)
    assert.deepEqual((await w.list()).map(x => [x.path, x.cash?.state]).sort(), [noPhoto, recent, leftover].map(p => [p.path, 'booked']).sort())
  })
  test('asks Bookamat nothing; one that runs, or that nobody can tell, stays as it is', async () => {
    const asked = (w: W) => w.log.filter(x => x.startsWith('http')).length
    let w = world(), p = w.photo()
    w.posts.push('never'); await w.book(p); w.age()
    const n = asked(w)
    await w.list()
    assert.deepEqual([asked(w), w.rows().map(r => [r.status, r.pending])], [n, [['open', true]]])
    // Made a moment ago, and not claimed yet; then left behind
    w = world(); p = w.photo(); leftRow(w, p, 0)
    assert.deepEqual([(await w.list()).map(x => x.cash?.state), w.rows().length], [['running'], 1])
    w = world(); p = w.photo(); leftRow(w, p, 600_000)
    assert.deepEqual([(await w.list()).map(x => x.cash), w.rows(), w.where(p.sha256)], [[undefined], [], ['inbox']])
    // The photo is copied, nothing is sent yet
    w = world(); p = w.photo()
    let seen: unknown = null
    const save = w.deps.inbox.saveFile
    w.deps.inbox.saveFile = async (path, bytes, type) => { await save(path, bytes, type); if (path.startsWith('cash/')) { const l = await w.list(); seen = [l[0].cash?.state, w.rows().length, w.files.has(path)] } }
    assert.deepEqual([why(await w.book(p)), seen], ['booked', ['running', 1, true]])
  })
  test('several at once: a copy the storage does not answer for holds up no other', async () => {
    const w = world()
    await w.book(w.photo()); await through(w, w.photo()); w.age()
    // Forgotten, their photos not put back
    w.mem.t.bookamat_bookings.length = 0
    for (const r of w.mem.t.cash_receipts as { status: string }[]) r.status = 'open'
    let asked = 0
    const first: number[] = []
    w.gate.turn = async what => { if (what === 'load cash/') { asked++; await new Promise(r => setTimeout(r, 50)); first.push(asked) } }
    assert.deepEqual([(await w.list()).map(x => x.cash), first, w.rows()], [[undefined, undefined], [2, 2], []])
  })
  test('a photo goes back with what lies beside it first, and never over one that is there', async () => {
    let w = world(), p = w.photo()
    w.posts.push('never'); await w.book(p); w.age(); clear(w)
    const from = w.log.length
    assert.deepEqual((await w.list()).map(x => [x.path, x.cash?.state]), [[p.path, 'unclear']])
    assert.equal((await w.act('look', p.path)).status, 'free')
    assert.deepEqual(w.log.slice(from).filter(x => x.startsWith('save')).map(x => x.slice(5)), ['read.json', 'data.json', 'inbox'])
    w = world(); p = w.photo()
    w.posts.push('never'); await w.book(p); w.age()
    w.files.set(`${p.path}.data.json`, { bytes: Buffer.from('{"newer":true}'), added: '' })
    await w.act('look', p.path)
    assert.equal(Buffer.from(w.files.get(`${p.path}.data.json`)!.bytes).toString(), '{"newer":true}')
  })
})

describe('afterwards', () => {
  const booked = async () => { const w = world(), p = w.photo(); await w.book(p); w.bookings[0].status = '3'; return { w, p } }
  const free = async (w: W, p: P, name: string) => {
    if (w.rows().length) { w.age(); await w.list() }
    assert.deepEqual([w.where(p.sha256), w.rows(), w.files.has(p.path), JSON.parse(Buffer.from(w.files.get(`${p.path}.data.json`)!.bytes).toString()).entry.at], [['inbox'], [], true, p.at], name)
  }
  test('„Buchung vergessen“: not while Bookamat has it; then the photo is free, also asked twice', async () => {
    const w = world(), p = w.photo()
    await w.book(p)
    assert.deepEqual([await w.act('forget', p.path), w.rows()[0].status], [{ status: 'booked', notes: [] }, 'booked'])
    w.bookings[0].status = '3'
    assert.deepEqual(await w.act('forget', p.path), { status: 'free' })
    await free(w, p, 'forgotten')
    assert.deepEqual([await w.act('forget', p.path), await w.act('look', p.path)], [{ status: 'free' }, { status: 'free' }])
  })
  test('… and Mado ends at any step of it, or the list is asked for in between: the photo is never lost', async () => {
    for (let n = 0; n <= 30; n++) {
      const { w, p } = await booked()
      w.die(n); await w.act('forget', p.path).catch(() => null)
      const died = w.dead()
      w.live()
      assert.ok(w.where(p.sha256).length, `${n}: lost`)
      assert.equal((await w.list()).length, 1, `${n}`)
      w.age()
      const [it] = await w.list()
      if (it.cash?.state === 'booked') assert.equal((await w.act('forget', p.path)).status, 'free')
      await free(w, p, `${n}`)
      if (!died) break
    }
    for (let k = 0; k < 16; k++) {
      const { w, p } = await booked()
      let list: Promise<unknown> | null = null, n = 0
      const push = w.log.push.bind(w.log)
      w.log.push = x => { if (n++ === k && !list) list = w.list(); return push(x) }
      assert.equal((await w.act('forget', p.path)).status, 'free', `${k}`)
      await list
      w.log.push = push
      await free(w, p, `the list at ${k}`)
    }
  })
  test('… while the storage does not give the copy it has: nothing is deleted, and the next list has the photo again', async () => {
    const { w, p } = await booked(), load = w.deps.load
    w.deps.load = async path => (path.startsWith('cash/') ? null : load(path))
    const end = await w.act('forget', p.path)
    assert.deepEqual([end.status, why(end), w.where(p.sha256), w.rows().length], ['not', 'receipt_load_failed', ['cash/'], 1])
    // That nothing is booked is certain, and said
    const NOT_THERE = /^Steht nicht in Bookamat\. Der Speicher /
    assert.match('error' in end ? end.error : '', NOT_THERE)
    assert.equal((await w.list()).length, 1)
    w.deps.load = load
    await free(w, p, 'given again')
    assert.equal((await w.list()).length, 1)
    // Whatever else the storage fails at on the way: saving the photo, or removing the copy once it is back
    for (const part of ['saveJson', 'saveFile', 'remove'] as const) {
      const b = await booked(), inbox = b.w.deps.inbox as unknown as Record<string, unknown>, was = inbox[part]
      inbox[part] = async () => { throw new Error('storage: 503') }
      const said = await b.w.act('forget', b.p.path)
      assert.match('error' in said ? said.error : '', NOT_THERE, part)
      inbox[part] = was
      await free(b.w, b.p, part)
    }
  })
  test('the phone sends the photo up again, as its first try had no answer: listed once, as booked; forgotten, it has its entry', async () => {
    const { w, p } = await booked(), [copy] = [...w.files.values()]
    w.files.set(p.path, { ...copy })
    assert.deepEqual((await w.list()).map(x => [x.path, x.cash?.state, x.data?.entry?.at]), [[p.path, 'booked', p.at]])
    assert.equal((await itemForPage(w.db.client, p.path, w.deps as never, Date.now()))?.cash?.state, 'booked')
    assert.deepEqual(await w.act('forget', p.path), { status: 'free' })
    await free(w, p, 'forgotten')
  })
  test('the phone’s outbox sends the entry again: as it was booked it is taken, another one is not', async () => {
    const w = world(), p = w.photo(), entryOf = async (path: string) => { const e: Partial<ReceiptEntry> = { ...(await w.list()).find(x => x.path === path)!.data!.entry! }; delete e.at; return e }
    const send = (q: P, entry: object, base: string | null) => saveReceiptEntry(w.db.client, { path: q.path, sha256: q.sha256, base_at: base, entry: entry as never }, w.deps)
    const e = await entryOf(p.path)
    await w.book(p)
    assert.deepEqual(await send(p, e, null), { at: p.at })
    await assert.rejects(send(p, { ...e, tip: 5, paid: 45 }, null), { code: 'line_booked' })
    const q = w.photo(), f = await entryOf(q.path)
    w.posts.push('never'); await w.book(q, { anyway: [`same_receipt:${p.sha256}`] })
    assert.deepEqual(await send(q, f, q.at), { at: q.at })
    await assert.rejects(send(q, { ...f, tip: 5, paid: 45 }, q.at), { code: 'line_busy' })
  })
  test('the photo is shown, also once booked', async () => {
    const w = world(), p = w.photo()
    const storage = { from: () => ({ createSignedUrl: async (path: string) => (w.files.has(path) ? { data: { signedUrl: `https://x/${path}` }, error: null } : { data: null, error: { statusCode: '404', message: 'Object not found' } }) }) }
    const db = Object.assign(Object.create(w.db.client as object), { from: w.db.client.from.bind(w.db.client), storage })
    assert.deepEqual(await inboxPhotoView(db as never, p.path), { ok: true, url: `https://x/${p.path}` })
    await w.book(p)
    assert.deepEqual(await inboxPhotoView(db as never, p.path), { ok: true, url: `https://x/cash/${w.rows()[0].id}.jpg` })
    assert.equal((await inboxPhotoView(db as never, 'inbox/ffffffffffffffff-foto-karte.jpg')).ok, false)
  })
  test('its photo uploaded at a line as well: refused, with what has it', async () => {
    const w = world(), p = w.photo(), bytes = w.files.get(p.path)!.bytes
    await w.book(p)
    const id = w.debit(1, -12, '2026-12-28', 'x')
    const client = Object.assign(Object.create(w.db.client as object), { from: w.db.client.from.bind(w.db.client), rpc: w.rpc })
    await assert.rejects(claimHandReceipt(client as never, id, { path: `${id}/${randomUUID()}-foto.jpg`, name: 'foto.jpg' }, { load: async () => bytes }), { code: 'claimed', message: /^Dieser Beleg hängt schon an einem Barbeleg — / })
    assert.equal(w.mem.t.bank_lines.find(l => l.id === id)!.receipt_path, null)
  })
})

describe('its debit after all', () => {
  const asked = async (w: W, id: string): Promise<number | string | null> => {
    const [r] = await bookLines(w.db.client, w.settings, [{ id }], { dryRun: true })
    const d = r.status === 'dry_run' ? r.wouldDuplicate as { id: number; certain: boolean; cash?: true } | null : null
    if (d) assert.deepEqual([d.certain, d.cash], [false, true])
    return d ? d.id : r.status === 'error' && r.code === 'duplicate_check_failed' ? r.error : null
  }
  test('the line asks: the same payment? Also 1 € beside it, or a week later without a card day', async () => {
    const w = world()
    await w.book(w.photo())
    assert.equal(await asked(w, w.debit(1, -44, '2026-12-22', CARD('20.12.'))), 9001)
    assert.equal(await asked(w, w.debit(2, -43, '2026-12-22', CARD('20.12.'))), 9001)
    assert.equal(await asked(w, w.debit(3, -44, '2026-12-27', 'Abbuchung Lastschrift|MUSTERWIRT WIEN')), 9001)
    assert.equal(await asked(w, w.debit(4, -44, '2026-12-28', 'Abbuchung Lastschrift|MUSTERWIRT WIEN')), null)
    assert.equal(await asked(w, w.debit(5, -60, '2026-12-22', CARD('20.12.'))), null)
  })
  test('not again once the owner said „not this one“, but about the next', async () => {
    const w = world()
    await w.book(w.photo()); await through(w, w.photo())
    const id = w.debit(1, -44, '2026-12-22', CARD('20.12.')), said: unknown[] = []
    for (const ack of [[], [9001], [9001, 9002]]) { w.mem.t.bank_lines.find(l => l.id === id)!.review = { ack_duplicate_ids: ack }; said.push(await asked(w, id)) }
    assert.deepEqual(said, [9001, 9002, null])
  })
  test('its account changed in Bookamat, as the line says: paid in cash no more, and an equal debit hears of the skipped one', async () => {
    const w = world()
    await w.book(w.photo())
    const ids = [w.debit(1, -44, '2026-12-22', CARD('20.12.')), w.debit(2, -44, '2026-12-22', CARD('21.12.', 'ANDERSWO'))], amounts = w.bookings[0].amounts
    const said = async (id: string) => { const [r] = await bookLines(w.db.client, w.settings, [{ id }], { dryRun: true }), d = r.status === 'dry_run' ? r.wouldDuplicate as { id: number; certain: boolean; cash?: true; skipped?: true } | null : null; return d && [d.id, d.certain, !!d.cash, !!d.skipped] }
    const change = (n: number) => amounts.slice(0, n).forEach(a => { a.bankaccount = { id: 41, name: 'Geschäftskonto - Easybank' } })
    // A meal is booked in several amounts, each on an account of its own: one changed is not all of it
    change(1); assert.deepEqual(await said(ids[0]), [9001, false, true, false])
    change(amounts.length); assert.deepEqual(await said(ids[0]), [9001, false, false, false])
    w.mem.t.bank_lines[0].status = 'skipped'
    assert.deepEqual(await said(ids[1]), [9001, false, false, true])
  })
  test('a booking not read with the statement’s: asked for by its number, only another day or deleted', async () => {
    let w = world()
    await w.book(w.photo()); w.age()
    const id = w.debit(1, -44, '2026-12-22', CARD('20.12.'))
    w.bookings[0].date = '2026-12-24'
    assert.equal(await asked(w, id), 9001)
    // A week after the receipt, without a card day: its day lies before what is read
    w = world()
    await w.book(w.photo()); w.age()
    const late = w.debit(1, -44, '2026-12-27', 'Abbuchung Lastschrift|MUSTERWIRT WIEN')
    assert.equal(await asked(w, late), 9001)
    // As Bookamat answers it: another title and amount, and on the line's account paid in cash no more
    const b = w.bookings[0]
    b.title = 'Arbeitsessen'; b.amounts[0].amount = '26.50'
    const said = async () => { const [r] = await bookLines(w.db.client, w.settings, [{ id: late }], { dryRun: true }), d = r.status === 'dry_run' ? r.wouldDuplicate as { title: string; total: number; cash?: true } | null : null; return d && [d.title, d.total, !!d.cash] }
    assert.deepEqual(await said(), ['Arbeitsessen', 43, true])
    b.amounts[0].amount = '27.50'
    for (const a of b.amounts) a.bankaccount = { id: 41, name: 'Geschäftskonto - Easybank' }
    assert.deepEqual(await said(), ['Arbeitsessen', 44, false])
    // An answer without what a question names: Mado's own words, as where none came
    const { amounts } = b
    for (const odd of [[], [null], ['/x/1/']] as unknown[]) { b.amounts = odd as typeof amounts; assert.deepEqual((await said())?.slice(1), [44, true], JSON.stringify(odd)) }
    b.amounts = amounts
    b.status = '3'
    assert.equal(await asked(w, late), null)
  })
  test('two debits beside one cash booking, in one „N buchen“: both ask', async () => {
    const w = world()
    await w.book(w.photo())
    const ids = [w.debit(1, -44, '2026-12-22', CARD('20.12.')), w.debit(2, -44, '2026-12-22', CARD('21.12.', 'ANDERSWO'))]
    const both = await bookLines(w.db.client, w.settings, ids.map(id => ({ id })), { dryRun: true })
    assert.deepEqual(both.map(r => r.status === 'dry_run' && (r.wouldDuplicate as { id: number } | null)?.id), [9001, 9001])
  })
  test('a debit of another amount: what Bookamat has by now, and paid in cash no more once a skipped line has it', async () => {
    const w = world()
    await w.book(w.photo())
    const ids = [w.debit(1, -43, '2026-12-22', CARD('20.12.')), w.debit(2, -44.5, '2026-12-22', CARD('21.12.', 'ANDERSWO'))], b = w.bookings[0]
    const said = async (id: string) => { const [r] = await bookLines(w.db.client, w.settings, [{ id }], { dryRun: true }), d = r.status === 'dry_run' ? r.wouldDuplicate as { id: number; total: number; cash?: true; skipped?: true } | null : null; return d && [d.id, d.total, !!d.cash, !!d.skipped] }
    assert.deepEqual([await said(ids[0]), await said(ids[1])], [[9001, 44, true, false], [9001, 44, true, false]])
    for (const a of b.amounts) a.bankaccount = { id: 41, name: 'Geschäftskonto - Easybank' }
    // Its amount is still to be put right
    assert.deepEqual(await said(ids[0]), [9001, 44, true, false])
    b.amounts[0].amount = (Number(b.amounts[0].amount) - 1).toFixed(2)
    w.mem.t.bank_lines[0].status = 'skipped'
    assert.deepEqual(await said(ids[1]), [9001, 43, false, true])
  })
  test('its booking deleted in Bookamat: the line asks about none, „Buchung vergessen“ tapped or not', async () => {
    const w = world()
    await w.book(w.photo())
    const ids = [w.debit(1, -44, '2026-12-22', CARD('20.12.')), w.debit(2, -43, '2026-12-22', CARD('20.12.'))], said = async () => [await asked(w, ids[0]), await asked(w, ids[1])]
    assert.deepEqual(await said(), [9001, 9001])
    w.bookings[0].status = '3'
    // A moment ago: Bookamat's answer may be from before it was booked
    assert.deepEqual(await said(), [9001, 9001])
    w.age()
    assert.deepEqual(await said(), [null, null])
  })
  test('while it is being booked, or nobody can tell: the line is not booked, and it says where to look', async () => {
    const UNCLEAR = /Barbeleg vom 20\.12\.2026 über 44,00 € unklar: unter „Belege“ nachsehen/
    let w = world(), p = w.photo()
    w.posts.push('never'); await w.book(p); w.age()
    assert.match(String(await asked(w, w.debit(1, -44, '2026-12-22', CARD('20.12.')))), UNCLEAR)
    // The statement comes in between the check and the booking
    w = world(); p = w.photo()
    let said: unknown = null
    const save = w.deps.inbox.saveFile
    w.deps.inbox.saveFile = async (path, bytes, type) => { said = await asked(w, w.debit(1, -44, '2026-12-22', CARD('20.12.'))); return save(path, bytes, type) }
    assert.equal(why(await w.book(p)), 'booked')
    assert.match(String(said), UNCLEAR)
  })
})
