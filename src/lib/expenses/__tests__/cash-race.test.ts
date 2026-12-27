// Two requests at once, every way one can stop for the other: the first waits before each of its steps in
// turn, the second runs from beginning to end, then the first goes on. In two processes: neither knows of
// the other. Afterwards ten minutes pass, the list is opened, and what is unclear is looked up.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { POST as dropRoute } from '@/app/api/bank-lines/drop/route'
import { POST as dataRoute } from '@/app/api/receipts/data/route'
import { bookLines } from '../book'
import { actOnCash, bookCash } from '../cash-book'
import { inboxForPage } from '../receipt-inbox'
import { TODAY, who } from './cash-world'
import { DEBIT, entryOf, production, world, type World } from './cash-phone'
// A download is tried twice, half a second apart
const real = globalThis.setTimeout
before(() => { production(); globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => (ms === 500 ? setImmediate(fn) : real(fn, ms, ...a as []))) as never })

const post = (route: (r: NextRequest) => Promise<Response>, body: object) => route(new NextRequest('http://mado.test/api', { method: 'POST', body: JSON.stringify(body) }))
type On = { w: World; path: string; sha: string; line: string }
const live = (w: World) => w.bookings.filter(b => b.status !== '3')
// Each process has its own Bookamat gate: a user name of its own
const own = (w: World, name: string) => ({ ...w.settings, bookamat_username: `${name}${Math.random()}` }) as typeof w.settings
const DO: Record<string, (o: On, as: string) => Promise<unknown>> = {
  list: ({ w }, as) => inboxForPage(w.db.client, w.deps as never, { switchFrom: '2025-01-01', reader: true, creds: { username: `${as}${Math.random()}`, apiKey: 'y', country: 'at' } }),
  book: ({ w, path }, as) => bookCash(w.db.client, own(w, as), { path, at: entryOf(w, path)?.at ?? '2026-12-26T10:00:00.000Z', anyway: [] }, w.deps, { now: () => TODAY }),
  // „Ja, das ist dieser Beleg“, and „Keine davon“, of the one made by hand
  'that one': ({ w, path }, as) => bookCash(w.db.client, own(w, as), { path, at: entryOf(w, path)?.at ?? '2026-12-26T10:00:00.000Z', anyway: [], is: '7001' }, w.deps, { now: () => TODAY }),
  'none of them': ({ w, path }, as) => bookCash(w.db.client, own(w, as), { path, at: entryOf(w, path)?.at ?? '2026-12-26T10:00:00.000Z', anyway: ['in_bookamat:7001'] }, w.deps, { now: () => TODAY }),
  look: ({ w, path }, as) => actOnCash(w.db.client, own(w, as), 'look', path, w.deps, w.loadReceipt),
  photo: ({ w, path }, as) => actOnCash(w.db.client, own(w, as), 'photo', path, w.deps, w.loadReceipt),
  forget: ({ w, path }, as) => actOnCash(w.db.client, own(w, as), 'forget', path, w.deps, w.loadReceipt),
  card: ({ w, path }) => post(dataRoute, { path, entry: { ...entryOf(w, path), cash: undefined, at: undefined }, base_at: entryOf(w, path)?.at ?? null }),
  discard: ({ path }) => post(dropRoute, { path, discard: true }),
  attach: ({ path, line }) => post(dropRoute, { path, line_id: line, card: true }),
  // Its debit comes with a statement loaded just now, and is booked from the statement page
  line: (o, as) => { debitOf(o); return bookLines(o.w.db.client, own(o.w, as), [{ id: o.line }], { loadReceipt: o.w.loadReceipt }) },
}
const byHand = (w: World) => w.bookings.push({ id: 7001, title: 'Musterwirt', date: '2026-12-20', files: 0, amounts: [{ group: '2', amount: '44.00', tax_percent: '10.00', bankaccount: { id: 44, name: 'Barzahlung' } }] })
// With everything the owner chose for it
function debitOf(o: On) {
  if (o.line) return
  o.line = o.w.debit(1, -44, '2026-12-22', DEBIT)
  o.w.mem.t.bank_lines[0].review = { no_receipt: true, override: { title: 'Mittagessen', cost_account_id: '11', purchasetax_account_id: '21', vat_percent: '20', deductibility_amount_percent: '50', deductibility_tax_percent: '100' } }
}
const deleted = (w: World) => { for (const b of w.bookings) b.status = '3' }
// Booked, or perhaps, before the two begin
const START_BOOKED = new Set(['booked', 'booked, its photo still in the inbox', 'booked, without its photo', 'the answer lost'])
const START: Record<string, (o: On) => Promise<void>> = {
  'not booked': async () => {},
  booked: async o => { await DO.book(o, 's'); assert.equal(live(o.w).length, 1) },
  'booked, deleted in Bookamat': async o => { await DO.book(o, 's'); deleted(o.w) },
  'booked, its photo still in the inbox, deleted in Bookamat': async o => {
    const kept = [...o.w.files].filter(([p]) => p.startsWith(o.path)); await DO.book(o, 's'); for (const [p, f] of kept) o.w.files.set(p, f); deleted(o.w)
  },
  'booked, its photo still in the inbox': async o => { const kept = [...o.w.files].filter(([p]) => p.startsWith(o.path)); await DO.book(o, 's'); for (const [p, f] of kept) o.w.files.set(p, f) },
  'the answer lost': async o => { o.w.posts.push('lost'); await DO.book(o, 's'); o.w.age() },
  'never arrived': async o => { o.w.posts.push('never'); await DO.book(o, 's'); o.w.age() },
  'left behind': async o => {
    let n = 0
    o.w.gate.turn = async (_, id) => { if (id === 'dead' && ++n > 9) throw new Error('Mado ended') }
    await who.run('dead', () => DO.book(o, 's')).catch(() => {}); o.w.gate.turn = null; o.w.age(); assert.equal(o.w.rows().length, 1)
  },
  'booked by hand': async o => { byHand(o.w) },
  'booked, without its photo': async o => { o.w.posts.push('no_file'); await DO.book(o, 's') },
}
async function setup(start: string, debit: boolean): Promise<On> {
  const w = world(), { path, sha256 } = w.photo()
  const o = { w, path, sha: sha256, line: '' }
  await START[start](o)
  if (debit) debitOf(o)
  return o
}
// In the inbox; or where its row or its line says it is
const there = (w: World, sha: string) => [...w.files].some(([p, f]) => !p.endsWith('.json') && createHash('sha256').update(f.bytes).digest('hex') === sha
  && (p.startsWith('inbox/') || w.rows().some(r => p === `cash/${r.id}.jpg`) || w.mem.t.bank_lines.some(l => l.receipt_path === p)))

// `b`: null: nobody else, and Mado ends there
async function pair(start: string, a: string, b: string | null, k: number, debit: boolean): Promise<{ over: boolean; wrong: string[]; told: string }> {
  const o = await setup(start, debit)
  let n = 0, reached = false, go = () => {}, at = ''
  const held = new Promise<void>(res => { go = res })
  let arrived = () => {}
  const waits = new Promise<void>(res => { arrived = res })
  o.w.gate.turn = async (what, id) => {
    if (id !== 'A') return
    const now = n++
    if (now === k) { reached = true; at = what; arrived(); if (b) await held }
    if (!b && now >= k) throw new Error('Mado ended')
  }
  const first = who.run('A', () => DO[a](o, 'a')).then(x => x, (e: Error) => e).finally(arrived)
  await waits
  const second = b ? await who.run('B', () => DO[b](o, 'b')).then(x => x, (e: Error) => e) : null
  go()
  await first
  o.w.gate.turn = null
  const thrown = await Promise.all([first, second].map(async x => { const r = await x; return r instanceof Response ? `${r.status} ${JSON.stringify(await r.clone().json()).slice(0, 90)}` : r instanceof Error ? `threw ${r.message}` : JSON.stringify(r)?.slice(0, 120) }))
  // … and then
  const wrong: string[] = []
  const gone = [a, b].includes('discard') && (!b || thrown[[a, b].indexOf('discard')]?.startsWith('200'))
  if (!there(o.w, o.sha) && !gone) wrong.push('the photo is gone')
  o.w.age()
  await DO.list(o, 'q')
  if (o.w.rows().some(r => r.pending)) await DO.look(o, 'q')
  o.w.age()
  await DO.list(o, 'q')
  const rows = o.w.rows(), sums = live(o.w)
  if (!there(o.w, o.sha) && !gone) wrong.push('the photo is gone, later')
  // Of its own; and one made by hand, unless the owner said it is another
  const mado = sums.filter(b => b.id !== 7001), hand = sums.length - mado.length
  if (mado.length > (hand && ![a, b].includes('none of them') ? 0 : 1)) wrong.push(`booked ${sums.length} times`)
  // „Karte“ saved, and booked all the same
  const asCard = [a, b].includes('card') && thrown[[a, b].indexOf('card')]?.startsWith('200')
  if (asCard && rows.some(r => r.booking) && !START_BOOKED.has(start)) wrong.push('saved as „Karte“, and booked as cash')
  if (rows.length > 1) wrong.push('two rows')
  if (rows.some(r => r.status !== 'booked' || !r.booking || r.pending)) wrong.push(`stuck: ${JSON.stringify(rows)}`)
  const recorded = new Set(o.w.mem.t.bookamat_bookings.map(x => String(x.booking_id)))
  // A line's own attempt is settled with its next booking, as ever
  if (mado.some(x => !recorded.has(String(x.id))) && !o.w.mem.t.bank_lines.some(l => l.bookamat_pending)) wrong.push('a booking recorded nowhere')
  return { over: !reached, wrong, told: `${start} · ${a} waits at ${k} (${at}) for ${b} · ${thrown[0]} · ${thrown[1]}` }
}

const only = (list: string[], v?: string) => (v ? list.filter(x => v.split(';').includes(x)) : list)
test('Mado ends before any one step', async () => {
  let runs = 0
  const bad: string[] = []
  for (const start of only(Object.keys(START), process.env.START)) for (const a of only(Object.keys(DO), process.env.A)) {
    for (let k = 0; k < 120; k++) {
      const r = await pair(start, a, null, k, a === 'attach')
      if (r.over) break
      runs++
      if (r.wrong.length) bad.push(`${r.wrong.join(', ')} · ${r.told}`)
    }
  }
  console.log(`${runs} ends, ${bad.length} wrong`)
  for (const x of bad.slice(0, Number(process.env.SHOW ?? 6))) console.log('   ', x)
  assert.equal(bad.length, 0)
})
for (const start of only(Object.keys(START), process.env.START)) test(start, async () => {
  let runs = 0
  const bad: string[] = []
  const all = Object.keys(DO).filter(x => start === 'booked by hand' || !['that one', 'none of them'].includes(x))
  for (const a of only(all, process.env.A)) for (const b of only(all, process.env.B)) {
    const debit = [a, b].includes('attach')
    for (let k = 0; k < 120; k++) {
      const r = await pair(start, a, b, k, debit)
      if (r.over) break
      runs++
      if (r.wrong.length) bad.push(`${r.wrong.join(', ')} · ${r.told}`)
    }
  }
  console.log(`${start}: ${runs} runs, ${bad.length} wrong`)
  for (const x of bad.slice(0, Number(process.env.SHOW ?? 6))) console.log('   ', x)
  assert.equal(bad.length, 0)
})
