import './owner'
// Random days: two phones and the statement page work on the same receipts at once, each request step by step
// in a random order, and Mado can end in the middle of any. The owner may mistap „Bar“, but answers every
// question truthfully. Whatever happens, no payment is in Bookamat twice, and no photo is lost.
//   WALKS=<n> SEED=<first>   LOG=1 prints one walk
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { isDone } from '@/components/receipts/saves'
import { POST as dropRoute } from '@/app/api/bank-lines/drop/route'
import { POST as matchRoute } from '@/app/api/receipts/match/route'
import { bookLines } from '../book'
import { bucketFile, bucketStorage } from '../receipts'
import { bucketInbox } from '../inbox-files'
import { removeLineReceipt } from '../receipt-back'
import { chargedIn, edit, formView, payBy, startForm, toEntry, type FormState } from '../receipt-form'
import { TODAY, who } from './cash-world'
import { ended, phone, production, world, type World } from './cash-phone'
import { createClient } from './cash-client'

before(() => {
  production()
  // The pause before a file is asked for a second time (receipt-load.ts)
  const real = globalThis.setTimeout
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => (ms === 500 ? setImmediate(fn) : real(fn, ms, ...a as []))) as never
})

const rng = (a: number) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
type Pay = { name: string; cash: boolean; bill: number; tip: number; day: string; debit: { id: string; there: boolean } | null }
type Rec = { path: string; sha: string; pay: Pay; gone: boolean }
const sum = (b: World['bookings'][number]) => Math.round(b.amounts.reduce((s, a) => s + Number(a.amount), 0) * 100) / 100
const shaOf = new WeakMap<object, string>()
const sha = (bytes: Uint8Array) => { let s = shaOf.get(bytes); if (!s) { s = createHash('sha256').update(bytes).digest('hex'); shaOf.set(bytes, s) } return s }
const counts: Record<string, number> = {}
const count = (what: string) => { counts[what] = (counts[what] ?? 0) + 1 }

async function walk(seed: number, o: { die: number; rounds: number; log?: boolean }) {
  const r = rng(seed), chance = (p: number) => r() < p, pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
  const story: string[] = []
  ended.clear()
  const say = (s: string) => { story.push(s); if (o.log) console.log(s) }
  const w = world({ settings: { bookamat_username: `synthetic-${seed}` } })
  const madeFor = new Map<number, string>()
  const push = w.bookings.push.bind(w.bookings)
  const pays: Pay[] = []
  const recs: Rec[] = []
  // Whose a booking is: the receipt's or line's it is recorded with (two equal lunches can be told apart by
  // nothing else), else the one it was made for
  const whose = (id: number): string | undefined => {
    const y = w.mem.t.bookamat_bookings.find(k => String(k.booking_id) === String(id))
    const row = y?.cash_receipt_id ? w.mem.t.cash_receipts.find(k => k.id === y.cash_receipt_id) : undefined
    return row ? recs.find(x => x.sha === row.sha256)?.pay.name : y?.bank_line_id ? 'dinner' : madeFor.get(id)
  }
  const doubled = () => pays.flatMap(p => { const n = w.bookings.filter(b => b.status !== '3' && whose(b.id) === p.name); return n.length > 1 ? [`${p.name}: ${n.map(b => b.id)}`] : [] })
  w.bookings.push = (...bs) => {
    for (const b of bs) { madeFor.set(b.id, (who.getStore() ?? '|?').split('|')[1]); say(`    Bookamat #${b.id} ${b.title} ${sum(b)} for ${madeFor.get(b.id)} by ${who.getStore()}`) }
    const n = push(...bs)
    assert.deepEqual(doubled(), [], 'one payment twice in Bookamat')
    return n
  }
  w.posts.shift = (() => { const x = r(); const how = x < 0.7 ? 'ok' : x < 0.82 ? 'lost' : x < 0.9 ? 'never' : x < 0.95 ? 'no_file' : { status: 400, body: { title: ['Zu lang'] } }; say(`    a post: ${typeof how === 'string' ? how : 'refused'}`); return how }) as never

  // ── The payments: lunch with two photos of one bill, a second equal lunch, a dinner by card
  const lunch: Pay = { name: 'lunch', cash: true, bill: 40, tip: 4, day: '2026-12-20', debit: null }
  const second: Pay = { name: 'second', cash: true, bill: 40, tip: 4, day: '2026-12-20', debit: null }
  const dinner: Pay = { name: 'dinner', cash: false, bill: 40, tip: 4, day: '2026-12-20', debit: { id: '', there: false } }
  pays.push(lunch, second, dinner)
  const photo = (pay: Pay, bytes: string, words: string | null) => {
    const { path, sha256 } = w.photo({}, { payment_words: words }, bytes)
    w.files.delete(`${path}.data.json`)
    recs.push({ path, sha: sha256, pay, gone: false })
  }
  photo(lunch, 'lunch, one', 'Bar'); photo(second, 'second', null); photo(dinner, 'dinner', chance(0.75) ? null : 'Bankomat')
  if (chance(0.4)) photo(lunch, 'lunch, once more', null)
  if (chance(0.2)) photo(lunch, 'lunch, one', 'Bar')     // the same file under another name
  const stamped = chance(0.7)
  const debit = () => { dinner.debit = { id: stamped ? w.debit(1, -44, '2026-12-22', 'Bezahlung Karte                              MC/000004500|POS 1234 K002 20.12. 19:58|MUSTERWIRT\\\\WIEN\\1010') : w.debit(1, -44, '2026-12-26', 'Bezahlung Karte                              MC/000004500|MUSTERWIRT\\\\WIEN\\1010'), there: true }; (w.mem.t.bank_lines[0] as { review: object }).review = { no_receipt: true, override: { title: 'Besprechungskosten - Anna Muster – Dezember 2026', cost_account_id: '11', purchasetax_account_id: '21', vat_percent: '20', deductibility_amount_percent: '50', deductibility_tax_percent: '100' } }; say('the statement brings the debit') }
  if (chance(0.35)) debit()
  if (chance(0.15)) { madeFor.set(7001, 'lunch'); push({ id: 7001, title: 'Musterwirt', date: '2026-12-20', files: 0, amounts: [{ group: '2', amount: '44.00', tax_percent: '10.00', bankaccount: { id: 44, name: 'Barzahlung' } }] }); say('lunch was booked by hand') }

  // ── Who goes on next, and whether Mado ends there
  const waiting: { id: string; what: string; go: () => void; end: (e: Error) => void }[] = []
  const turn = (what: string, id: string) => new Promise<void>((go, end) => { if (ended.has(id)) end(new Error('Mado ended')); else waiting.push({ id, what, go, end }) })
  const calm = () => new Promise(res => setImmediate(res))
  async function together(actors: (() => Promise<void>)[]) {
    let open = actors.length, idle = 0
    const errors: unknown[] = []
    w.gate.turn = turn
    for (const a of actors) void a().catch(e => { errors.push(e) }).finally(() => { open-- })
    while (open) {
      await calm(); await calm()
      if (!waiting.length) { if (!open) break; if (++idle > 400) throw new Error(`nobody goes on: ${story.slice(-8).join(' · ')}`); await new Promise(res => setTimeout(res, idle > 20 ? 5 : 0)); continue }
      idle = 0
      const [s] = waiting.splice(Math.floor(r() * waiting.length), 1)
      if (s.id && chance(o.die)) { ended.add(s.id); count('ended'); say(`    Mado ends in ${s.id} at ${s.what}`); s.end(new Error('Mado ended')) } else s.go()
      for (let k = waiting.length - 1; k >= 0; k--) if (ended.has(waiting[k].id)) waiting.splice(k, 1)[0].end(new Error('Mado ended'))
      lost()
    }
    w.gate.turn = null
    if (errors.length) throw errors[0]
  }
  // Every photo is somewhere, at any moment, unless the owner threw it away
  function lost() {
    for (const x of recs) if (!x.gone && ![...w.files].some(([p, f]) => !p.endsWith('.json') && sha(f.bytes) === x.sha)) assert.fail(`the photo of ${x.pay.name} is gone`)
  }

  // ── The phones
  const about = { a: '', b: '' }
  const make = (n: 'a' | 'b') => phone(w, { name: n, about: () => about[n] })
  const phones = { a: make('a'), b: make('b') }
  // What the owner types as paid for dinner: right, a tip too high, or without it
  const typed = pick([44, 44, 45, 40])
  const fill = (x: Rec) => (s: FormState) => {
    let t = s
    if (!t.values.with) t = edit(t, 'with', 'Anna Muster')
    const paid = x.pay === dinner ? typed : x.pay.bill + x.pay.tip
    if (t.values.paid !== paid) t = edit(t, 'paid', paid)
    return t
  }
  async function visit(n: 'a' | 'b', x: Rec) {
    const p = phones[n]
    about[n] = x.pay.name
    p.saves.wake()
    await p.list()
    const item = p.item(x.path)
    if (!item || item.load_failed || item.line) return
    const c = item.cash
    if (c) {
      if (c.state === 'unclear') { say(`${n} looks for ${x.pay.name}`); const e = await p.settle('look', x.path); count(`look: ${typeof e === 'object' && 'status' in e ? e.status : 'no answer'}`) }
      else if (c.state === 'booked' && c.photo === false) { say(`${n} attaches the photo of ${x.pay.name}`); await p.settle('photo', x.path); count('photo') }
      else if (c.state === 'booked' && !x.pay.cash) {
        // Booked as cash, but the card paid: deleted in Bookamat, then forgotten here
        const b = w.bookings.find(y => String(y.id) === c.booking!.id)
        if (b && b.status !== '3' && whose(b.id) === x.pay.name) { b.status = '3'; say(`the owner deletes #${b.id}`) }
        const e = await p.settle('forget', x.path); say(`${n} forgets ${x.pay.name}: ${JSON.stringify((e as { status?: string }).status ?? e)}`); count('forget')
      } else if (chance(0.15)) { await p.settle('forget', x.path); say(`${n} taps forget on ${x.pay.name}`) }
      return
    }
    const card = async () => {
      const s = payBy(fill(x)(startForm(p.item(x.path), TODAY)), false)
      const done = await p.saves.save(x.path, toEntry(s, true), { base: s.baseAt, sha256: x.sha })
      say(`${n} saves ${x.pay.name} as card: ${isDone(done) ? 'saved' : JSON.stringify(done).slice(0, 60)}`); count('card')
    }
    if (!chance(x.pay.cash ? 0.9 : x.pay.debit?.there ? 0.35 : 0.85)) return card()
    let more: { is?: string } = {}
    for (let k = 0; k < 7; k++) {
      if (!p.item(x.path) || p.item(x.path)!.cash) return
      const s = p.form(x.path, fill(x))
      if (!formView(s, p.item(x.path), false, TODAY + 5000).canConfirm) return
      const end = await p.tap(x.path, s, more)
      more = {}
      say(`${n} taps „bar buchen“ for ${x.pay.name} (${x.path.slice(15, 22)}): ${end.status}${end.status === 'ask' ? ` ${end.ask.kind}` : end.status === 'not' ? ` ${end.code} ${end.error}` : end.status === 'unsaved' ? ` ${JSON.stringify(end.saved).slice(0, 80)}` : ''}`)
      count(`tap: ${end.status}${end.status === 'ask' ? ` ${end.ask.kind}` : end.status === 'not' ? ` ${end.code}` : ''}`)
      if (end.status === 'booked') {
        const b = w.bookings.find(y => String(y.id) === end.item?.cash?.booking?.id)
        if (end.item?.cash && b && b.id > 9000) assert.equal(sum(b), chargedIn(s), 'what was on the screen')
      }
      if (end.status !== 'ask') return
      const a = end.ask
      if (a.kind === 'card_words' ? !x.pay.cash : a.kind === 'card_debit' && a.lines.some(l => l.id === x.pay.debit?.id)) return card()
      if (a.kind === 'same_receipt' && recs.find(y => y.path === a.path)?.pay === x.pay) {
        if (!chance(0.5)) return
        // The owner keeps one of the two
        x.gone = true
        const out = await p.saves.drop(x.path); say(`${n} discards a photo of ${x.pay.name}: ${JSON.stringify(out)}`); count('discard')
        return
      }
      const own = a.kind === 'in_bookamat' && a.bookings.find(b => whose(Number(b.id)) === x.pay.name)
      if (own) more = { is: own.id }
      if (!own) p.till.agree(x.path)
    }
  }
  // ── The statement page
  let calls = 0
  const ask = async <T>(what: string, pay: string, go: () => Promise<T>): Promise<T | null> => { const id = `page:${what}:${++calls}|${pay}`; const out = await who.run(id, go).catch(e => { if (ended.has(id)) return null; throw e }); return ended.has(id) ? null : out }
  const post = (route: (q: NextRequest) => Promise<Response>, body: unknown) => async () => { const res = await route(new NextRequest('http://mado.test/api', { method: 'POST', body: JSON.stringify(body) })); return await res.json() }
  async function pageBooks() {
    const id = dinner.debit?.there && dinner.debit.id
    if (!id) return
    const out = await ask('book', dinner.name, () => bookLines(w.db.client, w.settings, [{ id }], { loadReceipt: w.loadReceipt }))
    const res = out?.[0]
    say(`page books the debit: ${res?.status ?? 'no answer'}${res && 'error' in res ? ` ${String((res as { code?: string }).code)} ${String((res as { error?: string }).error)}` : ''}${res?.status === 'duplicate' ? ` #${res.existing.id} for ${whose(res.existing.id)}` : ''}`)
    count(`line: ${res?.status ?? 'no answer'}${res && 'error' in res ? ` ${String((res as { code?: string }).code)}` : ''}`)
    if (res?.status !== 'duplicate') return
    const of = whose(res.existing.id)
    count(`line: duplicate of ${of ?? 'nobody'}${(res.existing as { cash?: boolean }).cash ? ', cash' : ''}`)
    if (of === dinner.name) { const b = w.bookings.find(y => y.id === res.existing.id); if (b && b.status !== '3') { b.status = '3'; say(`the owner deletes #${b.id}`) } }
    else if (res.existing.id) { const l = w.mem.t.bank_lines[0] as { review: { ack_duplicate_ids?: number[] } | null }; l.review = { ...l.review, ack_duplicate_ids: [...l.review?.ack_duplicate_ids ?? [], res.existing.id] } }
  }
  async function pageAttaches() {
    const m = await ask('match', dinner.name, post(matchRoute as never, {})) as { pairs?: { path: string; lineId: string }[] } | null
    for (const pair of m?.pairs ?? []) { const out = await ask('attach', dinner.name, post(dropRoute, { path: pair.path, line_id: pair.lineId, card: true })) as { status?: string } | null; say(`page attaches ${recs.find(x => x.path === pair.path)?.pay.name}: ${out?.status ?? 'no answer'}`); count(`attach: ${out?.status ?? 'no answer'}`) }
  }
  async function pageRemoves() {
    const l = w.mem.t.bank_lines[0] as { id: string; receipt_path: string | null; receipt_search: { hand?: { sha256?: string } } | null } | undefined
    if (!l?.receipt_path) return
    const of = l.receipt_search?.hand?.sha256
    const out = await ask('remove', dinner.name, async () => { const s = await createClient() as never; return removeLineReceipt(s, l.id, l.receipt_path!, { load: bucketFile(s), inbox: bucketInbox(s), storage: bucketStorage(s) }).catch(e => ({ back: null, said: String(e.message) })) })
    say(`page takes the photo off: ${JSON.stringify(out)}`); count('take off')
    // It lies in the inbox under a new name
    if (out?.back) { const x = recs.find(y => y.sha === of); if (x) x.path = out.back }
  }

  for (let round = 0; round < o.rounds; round++) {
    if (dinner.debit && !dinner.debit.there && round > 2 && chance(0.25)) debit()
    const n = 1 + Math.floor(r() * 4)
    const x = pick(recs)
    const acts = Array.from({ length: n }, (_, k) => {
      const y = chance(0.7) ? x : pick(recs), v = r()
      if (y.gone) return async () => {}
      return v < 0.65 ? () => visit(k % 2 ? 'b' : 'a', y) : v < 0.78 ? pageBooks : v < 0.92 ? pageAttaches : pageRemoves
    })
    // One hand per phone
    const per = { a: [] as (() => Promise<void>)[], b: [] as (() => Promise<void>)[] }
    acts.forEach((a, k) => per[k % 2 ? 'b' : 'a'].push(a))
    say(`— round ${round}`)
    await together([per.a, per.b].map(list => async () => { for (const a of list) await a() }))
    if (chance(0.2)) phones.a = make('a')
    if (chance(0.2)) phones.b = make('b')
    const ms = pick([0, 0, 30_000, 130_000, 200_000, 600_000])
    if (ms) { w.age(ms); say(`  ${ms / 60_000} minutes later`) }
  }

  // ── Later, one phone, nothing goes wrong any more: everything can be settled
  w.posts.shift = (() => 'ok') as never
  const p = phone(w, { name: 'z', about: () => '?' })
  for (let k = 0; k < 5; k++) {
    w.age(600_000)
    for (const i of await p.list()) {
      if (i.cash?.state === 'unclear') await p.settle('look', i.path)
      else if (i.cash?.state === 'booked' && i.cash.photo === false) await p.settle('photo', i.path)
    }
  }
  const l = w.mem.t.bank_lines[0] as { id: string; status: string; bookamat_pending: unknown; receipt_search: { hand?: { sha256?: string } } | null } | undefined
  if (l?.bookamat_pending) { w.age(600_000); await who.run('z|dinner', () => bookLines(w.db.client, w.settings, [{ id: l.id }], { loadReceipt: w.loadReceipt })) }
  const items = await p.list()
  assert.deepEqual(doubled(), [])
  const ledger = w.mem.t.bookamat_bookings
  for (const b of w.bookings) if (b.id > 9000 && b.status !== '3') assert.ok(ledger.some(y => String(y.booking_id) === String(b.id)), `#${b.id} is in no ledger`)
  for (const row of w.mem.t.cash_receipts) {
    const b = ledger.find(y => y.cash_receipt_id === row.id)
    assert.ok(row.status === 'booked' && b && !row.bookamat_pending, `a row is stuck: ${JSON.stringify([row.status, row.bookamat_pending, b?.booking_id])}`)
    assert.ok(w.files.has(`cash/${row.id}.jpg`), 'a booked receipt without its photo')
    const real = w.bookings.find(y => String(y.id) === String(b.booking_id))!
    if (real.id > 9000) { assert.equal(sum(real), Number(row.total)); if (real.status !== '3') { count(`photo in Bookamat ${real.files}x`); assert.ok(real.files >= 1, 'its photo is not in Bookamat') } }
  }
  const orphans = [...w.files.keys()].filter(f => f.startsWith('cash/') && !w.mem.t.cash_receipts.some(row => f === `cash/${row.id}.jpg`))
  if (orphans.length) count('a copy without its row')
  const alone = [...w.files.keys()].filter(f => f.startsWith('inbox/') && f.endsWith('.json') && !w.files.has(f.replace(/\.(read|data)\.json$/, '')))
  if (alone.length) count('a sidecar without its photo')
  for (const x of recs) {
    const onLine = l?.receipt_search?.hand?.sha256 === x.sha
    const shown = items.filter(i => i.sha256 === x.sha)
    if (!x.gone) assert.ok(onLine || shown.length >= 1, `${x.pay.name} (${x.path}) is listed nowhere`)
  }
  count(`end: ${w.bookings.filter(b => b.status !== '3').length} booked`)
  return story
}

test('random days', async () => {
  const first = Number(process.env.SEED ?? 1), n = Number(process.env.WALKS ?? 60), die = Number(process.env.DIE ?? 0.008), rounds = Number(process.env.ROUNDS ?? 12)
  const failures: string[] = []
  const from = Date.now()
  let k = first
  for (; k < first + n && Date.now() - from < 140_000; k++) {
    let story: string[] = []
    try { story = await walk(k, { die, rounds, log: !!process.env.LOG }) } catch (e) { failures.push(`${k}: ${(e as Error).message.split('\n')[0]}`); if (failures.length > 12) break }
    void story
  }
  console.log(`${k - first} walks from ${first}, ${Date.now() - from} ms`)
  console.log(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([a, b]) => `${a} ${b}`).join(' | '))
  assert.deepEqual(failures, [])
})
