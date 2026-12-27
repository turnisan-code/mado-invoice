import './owner'
// „bar buchen“ on the phone (components/receipts/cash.ts) with the real outbox: one tap asks Mado to book
// once at most, only for the entry that is there, and nothing is asked later by itself. Made-up receipts.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { cashView, createCash, isAnswer, TAP_MS } from '@/components/receipts/cash'
import { pageItems } from '@/components/receipts/page-items'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSaves, type Saved, type SaveRequest } from '@/components/receipts/saves'
import type { CashAnswer, CashRequest } from '../cash-receipt'
import type { EntryBody } from '../receipt-form'
import type { Failed } from '../receipt-queue'
import type { CashState, InboxPhoto } from '../receipt-data'
import { BODY, entry, SHA } from './card-inbox'

const P = 'inbox/00000000000000aa-foto-karte.jpg'
const A1 = '2026-12-03T14:00:01.000Z', A2 = '2026-12-03T14:00:02.000Z'
const mine = (o: Partial<EntryBody> = {}): EntryBody => ({ ...BODY, cash: true, ...o })
const tick = () => new Promise(r => setTimeout(r, 0))
const later = <T>() => { let go!: (v: T) => void; const p = new Promise<T>(r => { go = r }); return { p, go } }
const BOOKED = { status: 'booked', item: null, notes: [] } satisfies CashAnswer

function phone(o: { send?: (Saved | Promise<Saved>)[]; book?: (CashAnswer | Failed | Promise<CashAnswer | Failed>)[] } = {}) {
  const sent: SaveRequest[] = [], booked: CashRequest[] = []
  const clock = { t: 1_800_000_000_000 }
  const timers: { at: number; go: () => void }[] = []
  const saves = createSaves({
    prepare: async () => new Blob([new Uint8Array(4)]), hash: async () => SHA, upload: async () => 'ok', discard: async () => 'ok', uploaded: () => {}, changed: () => {},
    send: async req => { sent.push(req); return await (o.send?.shift() ?? { at: A1 }) },
  })
  const cash = createCash({
    save: (path, x) => saves.save(path, x.entry, { base: x.base, sha256: SHA }), changed: () => {},
    ask: async req => { booked.push(req); return await (o.book?.shift() ?? BOOKED) },
    wait: ms => new Promise(go => { timers.push({ at: clock.t + ms, go }) }), now: () => clock.t,
  })
  const pass = async (ms: number, timersToo = true) => { clock.t += ms; if (timersToo) for (const x of timers) if (x.at <= clock.t) x.go(); await tick() }
  return { saves, cash, sent, booked, pass }
}
const tap = (e = mine(), base: string | null = null) => ({ entry: e, base })

describe('one tap', () => {
  test('the entry first, then exactly that one is booked', async () => {
    const d = phone()
    assert.equal((await d.cash.book(P, tap())).status, 'booked')
    assert.deepEqual([d.sent.map(s => [s.entry.cash, s.entry.confirmed]), d.booked], [[[true, true]], [{ path: P, at: A1, anyway: [] }]])
  })
  test('two quick taps are one', async () => {
    const answer = later<CashAnswer>()
    const d = phone({ book: [answer.p] })
    const a = d.cash.book(P, tap()), b = d.cash.book(P, tap())
    await tick()
    assert.equal(d.cash.running(P), true)
    answer.go(BOOKED)
    assert.deepEqual([(await a).status, (await b).status, d.booked.length, d.sent.length], ['booked', 'booked', 1, 1])
    assert.equal(d.cash.running(P), false)
  })
  test('the photo goes by another name by now: booked under that', async () => {
    const d = phone({ send: [{ at: A1, path: 'inbox/00000000000000bb-foto-karte.jpg' }] })
    await d.cash.book(P, tap())
    assert.equal(d.booked[0].path, 'inbox/00000000000000bb-foto-karte.jpg')
  })
})

describe('nothing is booked', () => {
  test('without network, signed out, changed on another device, on a statement line, booked or gone', async () => {
    for (const how of ['offline', 'auth', 'busy', 'booked', 'skipped', 'gone', { error: 'kaputt' }, { current: entry({ with: 'Ben Muster', at: A2 }) }, { at: A1, lineId: 'l1' }] as Saved[]) {
      const d = phone({ send: [how] })
      assert.deepEqual(await d.cash.book(P, tap()), { status: 'unsaved', saved: how })
      assert.equal(d.booked.length, 0)
    }
  })
  test('nor later by itself: back online the entry goes, the booking waits for a tap', async () => {
    const d = phone({ send: ['offline'] })
    await d.cash.book(P, tap())
    d.saves.wake()
    await tick(); await tick()
    assert.deepEqual([d.sent.length, d.booked.length, d.saves.find(P)?.unsent], [2, 0, null])
    // … and this tap sends the entry again, which the server knows
    await d.cash.book(P, tap(mine(), A1))
    assert.equal(d.booked.length, 1)
  })
  test('nor when saving took too long, also if the phone slept and its timers with it', async () => {
    const slow = later<Saved>()
    const d = phone({ send: [slow.p] })
    const end = d.cash.book(P, tap())
    await tick()
    await d.pass(TAP_MS)
    assert.deepEqual(await end, { status: 'unsaved', saved: 'late' })
    slow.go({ at: A1 })
    await tick(); await tick()
    assert.deepEqual([d.booked.length, d.saves.find(P)?.saved?.at], [0, A1])

    const asleep = later<Saved>()
    const e = phone({ send: [asleep.p] })
    const woken = e.cash.book(P, tap())
    await tick()
    await e.pass(TAP_MS * 40, false)
    asleep.go({ at: A1 })
    assert.deepEqual(await woken, { status: 'unsaved', saved: 'late' })
    assert.equal(e.booked.length, 0)
  })
  test('refused: with its reason, not as if no answer had come', async () => {
    const no = { status: 'not', code: 'rate_limited', error: 'x', detail: { time: '15:00' }, item: null } satisfies CashAnswer
    assert.deepEqual(await phone({ book: [no] }).cash.book(P, tap()), no)
  })
  test('the answer is lost: said, and never asked again', async () => {
    for (const how of ['offline', 'auth', { error: 'kaputt' }] as Failed[]) {
      const d = phone({ book: [how] })
      // Signed out, the route did nothing at all
      assert.deepEqual(await d.cash.book(P, tap()), how === 'auth' ? { status: 'unsaved', saved: 'auth' } : { status: 'lost' })
      d.saves.wake()
      await tick()
      assert.equal(d.booked.length, 1)
    }
  })
})

describe('no answer', () => {
  test('is known of the receipt until a list asked for after it has come, or the next answer', async () => {
    const d = phone({ book: ['offline', 'offline', BOOKED] })
    const early = d.cash.asking()
    await d.cash.book(P, tap())
    early()
    assert.equal(d.cash.lost(P), true, 'a list asked for before knows nothing of it')
    d.cash.asking()()
    assert.equal(d.cash.lost(P), false)
    await d.cash.book(P, tap(mine(), A1))
    assert.equal(d.cash.lost(P), true)
    await d.cash.book(P, tap(mine(), A1))
    assert.equal(d.cash.lost(P), false)
    // „Unklar“ without its row is asked of the list, too
    const e = phone({ book: [{ status: 'unclear', item: null }] })
    await e.cash.book(P, tap())
    assert.equal(e.cash.lost(P), true)
    // Of a photo that goes by another name since, too: the list shown has the old one, and is asked for again
    const f = phone({ book: ['offline'], send: [{ at: A1, path: `${P}2` }] })
    await f.cash.book(P, tap())
    assert.deepEqual([f.cash.lost(P), f.cash.lost(`${P}2`)], [true, true])
    f.cash.asking()()
    assert.deepEqual([f.cash.lost(P), f.cash.lost(`${P}2`)], [false, false])
  })
  test('the list asked for right after can be ahead of the tap: it goes on until one asked for later has come', async () => {
    const d = phone({ book: ['offline', 'offline', BOOKED] })
    assert.equal(d.cash.unsure(), false)
    await d.cash.book(P, tap())
    const first = d.cash.asking()
    await d.pass(5_000)
    const second = d.cash.asking()
    first()
    assert.deepEqual([d.cash.lost(P), d.cash.unsure()], [false, true], 'the form is back, and the list is asked for again')
    second()
    assert.equal(d.cash.unsure(), true)
    await d.pass(5_000)
    const third = d.cash.asking()
    // Lost once more meanwhile: that one knows nothing of it
    await d.cash.book(P, tap(mine(), A1))
    third()
    assert.deepEqual([d.cash.lost(P), d.cash.unsure()], [true, true])
    await d.pass(10_000)
    d.cash.asking()()
    assert.deepEqual([d.cash.lost(P), d.cash.unsure()], [false, false])
    // The clock set back: no asking on until it is there again
    const e = phone({ book: ['offline'] })
    await e.cash.book(P, tap())
    await e.pass(-3_600_000)
    e.cash.asking()()
    assert.equal(e.cash.unsure(), false)
  })
})

describe('a question', () => {
  const ask = (key: string): CashAnswer => ({ status: 'ask', ask: { key, kind: 'year', year: 2026 }, item: null })
  test('answered for this entry: the next tap says so, also after a second one', async () => {
    const d = phone({ book: [ask('year:2026'), ask('debit:l1')] })
    await d.cash.book(P, tap())
    d.cash.agree(P)
    await d.cash.book(P, tap(mine(), A1))
    d.cash.agree(P)
    await d.cash.book(P, tap(mine(), A1))
    assert.deepEqual(d.booked.map(b => b.anyway), [[], ['year:2026'], ['year:2026', 'debit:l1']])
  })
  test('that has just come can’t be answered for a second: a tap on its way was for what stood there before', async () => {
    const d = phone({ book: [ask('debit:l1'), ask('booked:7001')] })
    await d.cash.book(P, tap())
    assert.equal(d.cash.justAsked(P), true)
    await d.pass(1000)
    assert.equal(d.cash.justAsked(P), false)
    d.cash.agree(P)
    await d.cash.book(P, tap(mine(), A1))
    assert.equal(d.cash.justAsked(P), true)
  })
  test('… nor for longer where the phone’s clock was set back meanwhile', async () => {
    const d = phone({ book: [ask('debit:l1')] })
    await d.cash.book(P, tap())
    await d.pass(2000)
    await d.pass(-30_000)
    assert.equal(d.cash.justAsked(P), false)
  })
  test('of a photo that goes by another name by now: it is being booked, asked about and answered under that one', async () => {
    const Q = 'inbox/00000000000000bb-foto-karte.jpg', answer = later<CashAnswer>()
    const d = phone({ send: [{ at: A1, path: Q }], book: [answer.p] })
    const end = d.cash.book(P, tap())
    await tick()
    assert.equal(d.cash.running(Q), true)
    answer.go(ask('year:2026'))
    await end
    assert.deepEqual([d.cash.running(P), d.cash.running(Q), d.cash.justAsked(Q)], [false, false, true])
    d.cash.agree(Q)
    await d.cash.book(Q, tap(mine(), A1))
    assert.deepEqual(d.booked.map(b => b.anyway), [[], ['year:2026']])
  })
  test('the form still holds the entry it began with: the next tap goes on from the one just saved, no conflict', async () => {
    const d = phone({ send: [{ at: A1 }, { at: A2 }], book: [ask('debit:l1')] })
    await d.cash.book(P, tap())
    // „Ja, mit Karte“, and a change after „Zurück“
    assert.deepEqual(await d.saves.save(P, mine({ cash: undefined }), { base: null, sha256: SHA }), { at: A2 })
    assert.deepEqual(d.sent.map(s => s.base_at), [null, A1])
  })
  test('„Zurück“ answers nothing, and another entry is asked about anew', async () => {
    const d = phone({ send: [{ at: A1 }, { at: A1 }, { at: A2 }], book: [ask('year:2026'), ask('year:2026')] })
    await d.cash.book(P, tap())
    await d.cash.book(P, tap(mine(), A1))
    d.cash.agree(P)
    await d.cash.book(P, tap(mine({ paid: 46, tip: 6 }), A1))
    assert.deepEqual(d.booked.map(b => [b.at, b.anyway]), [[A1, []], [A1, []], [A2, []]])
  })
})

describe('what stands in the form’s place', () => {
  const booking = { id: '900001', date: '2026-12-03', amount: 44, title: 'Besprechungskosten - Anna Muster – Dezember 2026' }
  const item = (cash?: CashState) => ({ path: P, cash }) as InboxPhoto
  const ask = { key: 'year:2026', kind: 'year', year: 2026 } as const
  test('booked, or perhaps booked, comes before any question and before „keine Verbindung“; nothing known: the form', () => {
    const is = (running: boolean, cash?: CashState, note: Parameters<typeof cashView>[2] = null) => cashView(running, item(cash), note, '2026-12-03')?.is ?? 'form'
    assert.deepEqual([is(false), is(false, undefined, { said: 'x' }), is(true, { state: 'booked', booking }), is(false, undefined, { ask }), is(false, undefined, { lost: true })], ['form', 'form', 'running', 'ask', 'no_answer'])
    assert.deepEqual([is(false, { state: 'booked', booking }, { ask }), is(false, { state: 'unclear' }, { ask }), is(false, { state: 'running' }, { lost: true })], ['booked', 'unclear', 'unclear'])
  })
  test('„not booked“ has an error in it, and is an answer all the same', () => {
    assert.deepEqual([isAnswer({ status: 'not', code: 'busy', error: 'x', item: null }), isAnswer({ error: 'x' }), isAnswer('offline'), isAnswer('auth')], [true, false, false, false])
  })
  test('booked on another device while this one still had a change to it: listed once as booked, and the change apart', () => {
    const l = { path: P, upload: 'ok', takenAt: '2026-12-03T14:00:00Z', safe: true, sha256: SHA, unsent: { entry: mine(), base: null }, sending: null, failed: 'booked', saving: false, saved: null, gone: false }
    const r = pageItems([{ ...item({ state: 'booked', booking }), name: 'foto-karte.jpg', added: null, sha256: SHA, read: null, photo: null, unread: 'failed', data: null, chips: [] } as unknown as InboxPhoto], [l as never], () => undefined as never, () => false)
    assert.deepEqual([r.list.map(x => x.changed), r.gone.length], [[false], 1])
  })
  test('entered by hand as its reading had failed on this very visit: booked, it is listed as booked, and an unclear one as unclear', () => {
    const at = (cash?: object) => ({ ...item(cash as never), name: 'foto-karte.jpg', added: null, sha256: SHA, read: null, photo: null, unread: 'failed', data: null, chips: [] }) as unknown as InboxPhoto
    for (const cash of [{ state: 'booked', booking }, { state: 'unclear' }]) {
      const r = pageItems([at(cash)], [], () => ({ item: at() }), () => false)
      assert.deepEqual(r.list.map(x => x.item?.cash), [cash])
    }
  })
  test('discarded on this device while the other one booked it: still listed; one that is not booked is gone', () => {
    const at = (path: string, cash?: object) => ({ ...item(cash as never), path, name: 'foto-karte.jpg', added: null, sha256: SHA, read: null, photo: null, unread: 'failed', data: null, chips: [] }) as unknown as InboxPhoto
    const other = P.replace(/[0-9a-f]{16}/, 'f'.repeat(16))
    const r = pageItems([at(P, { state: 'unclear' }), at(other)], [], () => undefined as never, () => true)
    assert.deepEqual(r.list.map(x => x.path), [P])
  })
})

describe('nothing books by itself', () => {
  const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'receipts', file), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  test('what waits on the phone knows nothing of booking', () => {
    for (const f of ['saves.ts', 'photo-record.ts', 'photo-store.ts']) {
      let code = ''
      try { code = read(f) } catch { code = readFileSync(join(import.meta.dirname, '..', f), 'utf8') }
      assert.doesNotMatch(code, /receipts\/cash|\bcash\b|createCash/i, f)
    }
  })
  test('asked for in one place, and only by the owner’s tap: the button, or „Ja“ to a question', () => {
    const [hook, requests] = [read('useReceipts.tsx'), read('requests.ts')]
    assert.equal(requests.split("do: 'book', ").length, 2)
    assert.equal(hook.split('till.book(').length, 2)
    assert.deepEqual(hook.match(/^.*(?<![\w.])book\(.*$/gm)?.map(l => l.trim().slice(0, 24)), ['async function book(is?:', 'const answer = (is?: str', 'onSubmit: () => void (sh'])
  })
  test('neither „Nein, bar buchen“ nor „Ja, mit Karte“ nor a booking pointed at counts where the question has just come', () => {
    const hook = read('useReceipts.tsx')
    assert.match(hook, /const answer = \(is\?: string\) => \{ if \(!now \|\| till\.justAsked\(now\)\) return/)
    assert.match(hook, /function paidByCard\(\) \{\s+if \(!sheet \|\| !now \|\| till\.justAsked\(now\)\) return/)
  })
  test('while another request books one, the list is asked for again after every answer, also when it did not come', () => {
    const hook = read('useReceipts.tsx')
    assert.match(hook, /const elsewhere = !!data\?\.items\.some\(i => i\.cash\?\.state === 'running' && !till\.running\(i\.path\)\) \|\| till\.unsure\(\)\n/)
    assert.match(hook, /if \(!elsewhere \|\| signedOut\) return\s+const timer = setTimeout\(\(\) => void load\(\), RUNNING_MS\)\s+return \(\) => clearTimeout\(timer\)\s+\}, \[elsewhere, signedOut, drawn, load\]\)/)
    // Counted where it failed as well as where it came
    assert.equal(hook.split('const load = useCallback')[1].split('}, [readAll, draw])')[0].split('draw()').length - 1, 2)
  })
  test('with VoiceOver the end of a tap is read out: a question by itself, „Unklar, ob gebucht“ and „Gebucht ✓“ by the line above', () => {
    assert.match(read('ReceiptCash.tsx'), /top\.current\?\.focus\(\) \}, \[view\.is\]\)/)
    assert.match(read('ReceiptSheet.tsx'), /const ended = view && view\.is !== 'running' && view\.is !== 'ask' \? view\.is : null\s+useEffect\(\(\) => \{ if \(ended\) heading\.current\?\.focus\(\) \}, \[ended\]\)/)
  })
  test('„Gespeichert ✓“ does not stand above an entry saved nowhere yet, also with the form opened again', () => {
    assert.match(read('ReceiptSheet.tsx'), /const at = !view \? \(cash && there && local && !local\.safe \? 'open' : null\)/)
  })
  test('a booking pointed at in Bookamat is no „book it anyway“; „nicht gebucht“ is not said of one another request has', () => {
    const hook = read('useReceipts.tsx')
    assert.match(hook, /if \(!is\) till\.agree\(now\)/)
    assert.match(hook, /said\(end\.item\?\.cash \? reason : t\(end\.code === 'bookamat' \? 'receipts\.cash\.notThere' : 'receipts\.cash\.not', \{ reason \}\)\)/)
    assert.equal(hook.split("'receipts.cash.not'").length, 2)
  })
  test('no answer came: list and form say so, with the form opened again too, until a list asked for after it is there', () => {
    const hook = read('useReceipts.tsx')
    assert.match(read('ReceiptsPage.tsx'), /r\.cash === 'open' && till\.lost\(r\.path\) \? 'unclear' : r\.cash/)
    assert.match(read('ReceiptSheet.tsx'), /view\.is === 'no_answer' \? 'unclear' : /)
    // By whichever list: the open form kept saying „Keine Antwort“ until „Erneut versuchen“
    assert.match(hook, /cash: cashView\(till\.running\(now\), item, till\.lost\(now\) \? \{ \.\.\.note, lost: true \} : note\?\.lost \? null : note, /)
    assert.match(hook, /note\?\.lost && !till\.lost\(now\) && !item\?\.cash \? t\('receipts\.cash\.noReply'\)/)
    assert.equal(hook.match(/const known = till\.asking\(\)\s+const \w+ = await listInbox\(\)/g)?.length, 2)
    assert.match(hook, /setData\(out\)\s+known\(\)/)
    // Its own list goes by the order they were asked for: one that came late made „noch nicht gebucht“ of
    // „Gebucht ✓“, for good. Whole: the page has none yet where its first one failed. Where the page was left
    // meanwhile, the one shown now asks for its own, and goes on asking
    assert.match(hook, /const mine = \+\+loads\.current\s+const known = till\.asking\(\)\s+const list = await listInbox\(\)\s+works\(path, false\)\s+if \(mine < newest\.current\) return\n/)
    assert.match(hook, /if \(alive\.current\) \{\s+newest\.current = mine\s+setFailed\(null\)\s+setData\(list\)\s+known\(\)\s+\} else void relist\.current\?\.\(\)/)
  })
  test('not booked: said with the form closed too, „gesichert“ only where it is, and no more once the other device has booked it', () => {
    const hook = read('useReceipts.tsx')
    assert.match(hook, /photos\.find\(path\)\?\.safe \? 'receipts\.cash\.notNet' : 'receipts\.cash\.notKept'/)
    assert.match(hook, /else if \(here\(\)\) ended\(path, entry, end\.saved\)\s+else \{\s+said\(t\(end\.saved === 'booked' \|\| end\.saved === 'busy' \? `receipts\.notSaved\.\$\{end\.saved\}` : 'receipts\.cash\.state\.open'\)\)/)
    assert.match(hook, /said: note\?\.free && item\?\.cash \? null : /)
    // Only in the form of the receipt it is about, „Erneut versuchen“ too: it stood in whichever was open by then
    assert.match(hook, /const saidOf = \(path: string, free: boolean\) => \(text: string\) => \{ if \(alive\.current && openPath\.current === path\) setNote\(\{ said: text, free \}\); else toast\.error\(/)
    assert.match(hook, /const said = saidOf\(path, !\('item' in end && end\.item\?\.cash\)\)/)
    assert.match(hook, /onAgain: \(\) => void again\(sheet\.path, saidOf\(sheet\.path, true\)\)\.then\(draw\)/)
  })
  test('each button does what it says: „Ja, mit Karte“, „Derselbe“ and „Zurück“ book nothing, and a booking tapped goes with its number', () => {
    const view = read('ReceiptCash.tsx')
    assert.match(view, /yes\(t\('receipts\.cash\.yes\.card'\), onCard\)\}\{no\(t\('receipts\.cash\.no\.card'\), \(\) => onAnswer\(\)\)\}/)
    assert.match(view, /yes\(t\('receipts\.cash\.yes\.same'\), onDiscard\)\}\{no\(t\('receipts\.cash\.no\.same'\), \(\) => onAnswer\(\)\)\}/)
    assert.match(view, /onClick=\{\(\) => onAnswer\(b\.id\)\}>\{b\.label\}/)
    assert.match(view, /onClick=\{onBack\}>\{t\('common\.back'\)\}/)
    // „Ja, ins Jahr … buchen“, „Trotzdem bar buchen“ and „Keine davon“ answer, and book
    for (const say of [/yes\(t\('receipts\.cash\.yes\.year', \{ year: ask\.year \}\), \(\) => onAnswer\(\)\)\}/, /yes\(t\('receipts\.cash\.yes\.notes'\), \(\) => onAnswer\(\)\)\}/, /no\(t\('receipts\.cash\.no\.booked'\), \(\) => onAnswer\(\)\)\}/]) assert.match(view, say)
    assert.match(read('useReceipts.tsx'), /onAnswer: answer, onCard: paidByCard, onBack: \(\) => setNote\(null\),/)
  })
  test('„Ja, mit Karte“ takes „Bar“ away before it saves, „Meine nehmen“ sends nothing, and what Bookamat changed is shown', () => {
    const hook = read('useReceipts.tsx')
    assert.match(hook, /const form = payBy\(sheet\.form, false\)[^}]+\}\)\s+void save\(toEntry\(form, true\), form\.baseAt\)/)
    assert.match(hook, /if \(mine && conflict\.mine\.cash\) return setSheet\(/)
    assert.match(hook, /if \(end\.item\?\.cash\?\.photo === false \|\| end\.notes\.length\) setNote\(\{ notes: end\.notes \}\)\s+else close\(\)/)
  })
})
