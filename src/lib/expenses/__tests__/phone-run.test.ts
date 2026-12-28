// The „Kontoauszug“ page's run over the phone's card receipts (Job 2, lib/expenses/phone-run.ts):
// read, matched and attached one after the other, whatever fails; Gmail and Claude wait for its end
// (ExpenseLines). Made-up paths and ids only.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { phoneRuns, PhoneRequestError, PHONE_READS_MAX, PHONE_READS_MS, type PhoneRunIo } from '../phone-run'
import { splitOnLine } from '../photo-split'
import { parseReview } from '../review'
import type { InboxPhoto } from '../receipt-data'
import type { OpenWhy } from '../photo-match'
import type { BankLineReview } from '@/types'

const inbox = (path: string, o: Partial<InboxPhoto> = {}): InboxPhoto => ({ path, name: `${path}.jpg`, read: { amount: 44 }, photo: null, unread: null, line: null, ...o } as unknown as InboxPhoto)
const fresh = (path: string) => inbox(path, { read: null })
const onLine = (path: string, id: string) => inbox(path, { line: { id } as InboxPhoto['line'] })

// The page's requests as stand-ins, with what was asked in order; `now` moves by `took` per read
function world(photos: InboxPhoto[], pairs: [string, string][], o: Partial<PhoneRunIo> & { took?: number; open?: [string, OpenWhy, string[]][] } = {}) {
  const log: string[] = []
  let now = 0
  const { took = 0, open = [], ...io } = o
  return {
    log,
    io: {
      list: async () => { log.push('list'); return photos },
      read: async (path: string) => { log.push(`read ${path}`); now += took; return inbox(path) },
      match: async () => { log.push('match'); return { pairs: pairs.map(([path, lineId]) => ({ path, lineId })), open: open.map(([path, why, lineIds]) => ({ path, why, lineIds })) } as Awaited<ReturnType<PhoneRunIo['match']>> },
      attach: async (path: string, lineId: string) => { log.push(`attach ${path} ${lineId}`); return true },
      idle: async () => { log.push('idle') },
      skip: () => false,
      step: (step: string) => { log.push(`[${step}]`) },
      stopped: () => false,
      now: () => now,
      ...io,
    } satisfies PhoneRunIo,
  }
}
const run = (w: ReturnType<typeof world>) => phoneRuns().run(w.io)
const failing = (status: number | null, text = 'geht nicht') => async (): Promise<never> => { throw new PhoneRequestError(text, status) }

describe('the run over the phone’s card receipts', () => {
  test('what nobody read is read, then matched, then attached once no booking runs', async () => {
    const w = world([fresh('a'), inbox('b')], [['a', 'l-1'], ['b', 'l-2']])
    assert.deepEqual(await run(w), { attached: ['l-1', 'l-2'], count: 2, waiting: [], changed: true, error: null })
    assert.deepEqual(w.log, ['list', '[reading]', 'read a', 'match', 'idle', '[attaching]', 'attach a l-1', 'attach b l-2'])
  })
  test('no photo there: nothing is said and nothing else asked', async () => {
    const w = world([], [])
    assert.deepEqual(await run(w), { attached: [], count: 0, waiting: [], changed: false, error: null })
    assert.deepEqual(w.log, ['list'])
  })
  test('no more reads than its limit, and none begun after 30 s: the others wait, the match goes on', async () => {
    const many = Array.from({ length: PHONE_READS_MAX + 3 }, (_, i) => fresh(`p${i}`))
    const reads = (w: ReturnType<typeof world>) => w.log.filter(x => x.startsWith('read ')).length
    const quick = world(many, [])
    await run(quick)
    assert.equal(reads(quick), PHONE_READS_MAX)
    const slow = world(many, [], { took: PHONE_READS_MS / 2 })
    await run(slow)
    assert.equal(reads(slow), 2)
    for (const w of [quick, slow]) assert.equal(w.log.at(-1), 'match')
  })
  test('one request at a time', async () => {
    let open = 0, most = 0
    const slowly = async <T>(value: T) => { most = Math.max(most, ++open); await new Promise(r => setTimeout(r, 2)); open--; return value }
    const w = world([fresh('a'), fresh('b')], [['a', 'l-1'], ['b', 'l-2']], { read: path => slowly(inbox(path)), attach: () => slowly(true) })
    assert.equal((await run(w)).count, 2)
    assert.equal(most, 1)
  })
  test('a photo already read, not readable or on a line is not read again', async () => {
    const w = world([inbox('a'), inbox('b', { read: null, unread: 'failed' }), inbox('c', { read: null, load_failed: true }), onLine('d', 'l-9')], [])
    await run(w)
    assert.deepEqual(w.log.filter(x => x.startsWith('read ')), [])
  })
  test('one booked as paid in cash is neither read nor matched, and takes no reading from the others', async () => {
    const cash = (path: string) => inbox(path, { read: null, cash: { state: 'booked' } as InboxPhoto['cash'] })
    const only = world([cash('a')], [])
    assert.deepEqual(await run(only), { attached: [], count: 0, waiting: [], changed: false, error: null })
    assert.deepEqual(only.log, ['list', '[reading]'])
    const w = world([...Array.from({ length: PHONE_READS_MAX }, (_, i) => cash(`c${i}`)), fresh('b')], [['b', 'l-1']])
    assert.equal((await run(w)).count, 1)
    assert.deepEqual(w.log.filter(x => x.startsWith('read ')), ['read b'])
  })
  test('what is left of a photo its line has is cleared first, and not counted; with nothing else no match is asked', async () => {
    const both = world([onLine('d', 'l-9'), inbox('a')], [['a', 'l-1']])
    assert.deepEqual(await run(both), { attached: ['l-9', 'l-1'], count: 1, waiting: [], changed: true, error: null })
    const only = world([onLine('d', 'l-9')], [])
    assert.equal((await run(only)).count, 0)
    assert.ok(!only.log.includes('match'))
  })
  test('a line the owner has open or not saved is left, asked as its turn comes', async () => {
    const open = new Set<string>()
    const w = world([inbox('a'), inbox('b')], [['a', 'l-1'], ['b', 'l-2']], {
      skip: id => open.has(id),
      attach: async () => { open.add('l-2'); return true },
    })
    assert.deepEqual((await run(w)).attached, ['l-1'])
  })

  test('the lines a photo still waits for: offered to the owner, or left open; not one that has it, nor what it can’t be', async () => {
    const two = [inbox('a'), inbox('b')]
    // Two debits it may be, one of them another photo's by now
    assert.deepEqual((await run(world(two, [['b', 'l-2']], { open: [['a', 'several', ['l-1', 'l-2']]] }))).waiting, ['l-1'])
    for (const why of ['no_stamp', 'none'] as const) assert.deepEqual((await run(world(two, [], { open: [['a', why, ['l-1']]] }))).waiting, ['l-1'])
    for (const why of ['booked', 'has_beleg', 'skipped', 'cash', 'removed'] as const) assert.deepEqual((await run(world(two, [], { open: [['a', why, ['l-1']]] }))).waiting, [])
    // Its own debit, but the owner has the line open, it changed meanwhile, or the server failed; or
    // another tab discarded the photo
    assert.deepEqual((await run(world(two, [['a', 'l-1'], ['b', 'l-2']], { skip: id => id === 'l-1' }))).waiting, ['l-1'])
    for (const attach of [failing(409), failing(500), failing(null), async () => false]) assert.deepEqual((await run(world([inbox('a')], [['a', 'l-1']], { attach }))).waiting, ['l-1'])
    assert.deepEqual((await run(world([inbox('a')], [['a', 'l-1']], { attach: failing(404) }))).waiting, [])
    // No answer ends the run: the ones after it wait as well
    assert.deepEqual((await run(world(two, [['a', 'l-1'], ['b', 'l-2']], { attach: failing(null) }))).waiting, ['l-1', 'l-2'])
  })

  describe('whatever fails, it ends and says so', () => {
    for (const step of ['list', 'match'] as const) {
      test(step, async () => {
        for (const status of [500, null]) {
          const out = await run(world([inbox('a')], [['a', 'l-1']], { [step]: failing(status) }))
          assert.deepEqual(out, { attached: [], count: 0, waiting: [], changed: false, error: 'geht nicht' })
        }
      })
    }
    test('one read: the others go on', async () => {
      const w = world([fresh('a'), fresh('b')], [['b', 'l-2']], { read: path => (path === 'a' ? failing(503)() : Promise.resolve(inbox(path))) })
      assert.deepEqual(await run(w), { attached: ['l-2'], count: 1, waiting: [], changed: true, error: 'geht nicht' })
    })
    test('one attach: the others go on, and the lines are read again (it may be on the line); no answer at all ends it', async () => {
      const at = (status: number | null) => {
        const w = world([inbox('a'), inbox('b')], [['a', 'l-1'], ['b', 'l-2']])
        const attach = w.io.attach
        return run({ ...w, io: { ...w.io, attach: (path: string, id: string) => (path === 'a' ? failing(status)() : attach(path, id)) } })
      }
      assert.deepEqual(await at(500), { attached: ['l-2'], count: 1, waiting: ['l-1'], changed: true, error: 'geht nicht' })
      assert.deepEqual(await at(null), { attached: [], count: 0, waiting: ['l-1', 'l-2'], changed: true, error: 'geht nicht' })
    })
    test('taken, gone or no longer sure meanwhile: no error, nothing changed', async () => {
      for (const [attach, waiting] of [[failing(404), []], [failing(409), ['l-1']], [async () => false, ['l-1']]] as const) {
        assert.deepEqual(await run(world([inbox('a')], [['a', 'l-1']], { attach })), { attached: [], count: 0, waiting: [...waiting], changed: false, error: null })
      }
    })
  })

  test('the list left the page: nothing more is begun', async () => {
    let left = false
    const w = world([fresh('a'), fresh('b')], [['a', 'l-1']], { stopped: () => left, read: async path => { w.log.push(`read ${path}`); left = true; return inbox(path) } })
    await run(w)
    assert.deepEqual(w.log, ['list', '[reading]', 'read a'])
  })
  test('a list drawn again waits for the request the one before still has open, and takes over the lines it attached to', async () => {
    const runs = phoneRuns()
    let left = false, answer = () => {}
    const first = world([inbox('a')], [['a', 'l-1']], { stopped: () => left, attach: () => new Promise(r => { answer = () => r(true) }) })
    const one = runs.run(first.io)
    await new Promise(r => setTimeout(r, 2))
    left = true
    const second = world([], [])
    const two = runs.run(second.io)
    await new Promise(r => setTimeout(r, 2))
    assert.deepEqual(second.log, [])
    answer()
    await one
    assert.deepEqual(await two, { attached: ['l-1'], count: 1, waiting: [], changed: true, error: null })
    // … once only
    assert.deepEqual((await runs.run(world([], []).io)).attached, [])
  })
})

describe('the split of a prepared line in the editor', () => {
  const PHOTO = { sha256: 'a'.repeat(64) }
  const lines = [{ label: 'Speisen', amount_gross: 27.5, vat_percent: 10 }, { label: 'Trinkgeld', amount_gross: 3, vat_percent: 0 }] as NonNullable<BankLineReview['lines']>
  test('changed: the owner’s lines, of that photo, and nothing else of the phone’s', () => {
    const next = splitOnLine({ override: { title: 'Projekt' } }, PHOTO, '0', lines)
    assert.deepEqual(next, { override: { title: 'Projekt' }, lines, split_from: PHOTO.sha256, split_edited: true })
  })
  test('emptied: the rate the row shows is saved with it, so the phone’s lines don’t come back', () => {
    for (const typed of [{}, { lines, split_from: PHOTO.sha256, split_edited: true }] as BankLineReview[]) {
      const next = parseReview(splitOnLine(typed, PHOTO, '20', []))!
      assert.deepEqual([next.lines?.length ?? 0, next.override], [0, { tax_percent: '20' }])
    }
    assert.equal(splitOnLine({}, PHOTO, undefined, []).override?.tax_percent, '0')
    assert.equal(splitOnLine({ override: { tax_percent: '10' } }, PHOTO, '20', []).override?.tax_percent, '10')
  })
  test('a line nothing was prepared for: as before', () => {
    assert.equal(splitOnLine({ lines }, null, '20', []).override, undefined)
  })
})

describe('the page', () => {
  const src = (...p: string[]) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', ...p), 'utf8')
  const page = src('components', 'bank', 'ExpenseLines.tsx')
  const between = (from: string, to: string) => {
    const at = page.indexOf(from)
    assert.ok(at >= 0, from)
    return page.slice(at, page.indexOf(to, at))
  }
  const started = between('phoneRan.current = signal', '\n  }, [kind, gmail, t, isUnsaved, onReceiptBack, dropDone])')

  test('Gmail and Claude wait for the run’s end, which comes whatever happens', () => {
    assert.equal(page.match(/if \(phoneRun !== 'done' \|\| kind !== 'expense'/g)?.length, 3)
    assert.equal(page.match(/\}, \[phoneRun, kind, /g)?.length, 3)
    assert.match(started, /\} finally \{\n\s+if \(!signal\.aborted\) setPhoneRun\('done'\)\n/)
    // no request can hold them for good
    assert.match(started, /signal: AbortSignal\.timeout\(PHONE_REQUEST_MS\)/)
    // no run without the reader or the switch-over date, nor for the credits
    assert.match(page, /useState<PhoneRunStep>\(kind === 'expense' && gmail\?\.reader && gmail\.switchFrom \? 'waiting' : 'done'\)/)
  })
  test('Claude is not asked by itself about a line whose Steuerkonto was chosen on the phone', () => {
    assert.match(between('const decided = useMemo(', '\n  // '), /ownerDecided\([^\n]+\) \|\| p\.prepared\?\.accountFound\)\n/)
  })
  test('„N buchen“ waits for its end (a line booked before takes no photo any more), „Belege ablegen“ while it attaches; it waits for them', () => {
    assert.match(page, /disabled=\{!chosen\.length \|\| busy \|\| dropping \|\| phoneRun !== 'done'\}/)
    assert.match(page, /disabled=\{busy \|\| phoneRun === 'attaching'\} onRunning=\{setDropping\}/)
    assert.match(page, /runHeld\.current = busy \|\| dropping\n/)
  })
  test('it attaches as the phone does (`card`), never to a line that is open or not saved, and lists the inbox again', () => {
    assert.match(started, /request\('\/api\/bank-lines\/drop', \{ path, line_id, card: true \}\)/)
    assert.match(started, /skip: id => openRef\.current === id \|\| isUnsaved\(id\)/)
    assert.match(started, /if \(!changed\) return\n\s+onReceiptBack\(null\)\n\s+await dropDone\(attached, true\)/)
    assert.doesNotMatch(started, /tickLines|setSelection|\/book/)
    // a line the owner took out stays out
    assert.match(page, /if \(!byPhone\) setSelection\(s => without\(s, attached\)\)/)
  })
  test('a line a photo still waits for is not ticked by itself, known before „N buchen“ opens', () => {
    assert.match(page, /heldForPhoto\(lineOnPage\([\s\S]{0,300}?, photoWaits\)\),\n {2}\[lines, [^\]]*photoWaits, t\]\)/)
    const at = started.indexOf('setPhotoWaits(new Set(waiting))')
    assert.ok(at > 0 && at < started.indexOf("setPhoneRun('done')"))
    assert.ok(at < started.indexOf('if (!changed) return'))
    assert.match(page, /const isChecked = [^\n]+ \?\? \(p\.ticked && !wentBack\[p\.v\.line\.id\]\)\)\n/)
    assert.match(page, /case 'photoWaits': return \([\s\S]{0,160}?<Link href="\/receipts"/)
  })
  test('the fields show what was prepared, and save only the owner’s edits', () => {
    const editor = between('const own = (p.typed.override ?? {})', '\n    // 5. The footer')
    for (const key of ['vatin', 'country', 'title', 'date', 'date_invoice', 'description']) assert.match(editor, new RegExp(`shownText\\('${key}', `))
    assert.match(editor, /const shownText = \(key: string, value: string\) => own\[key\] \?\? ov\[key\] \?\? value\n/)
    assert.doesNotMatch(page, /setReview\([^\n]*p\.review/)
    assert.match(editor, /rateSelect\(d\.taxPercent, [^\n]+ accountsLocked \|\| phoneLines, /)
    assert.match(page, /setReview\([^\n]+\{ \.\.\.p\.typed, rule_id/)
  })
  test('„Als Buchungsregel speichern“ goes by what the line books: a meal split on the phone makes no rule, nor does a rate still open', () => {
    assert.match(between('const canRuleOf = ', '\n\n'), /ruleFromRowFits\(p\.row as MatchedTransaction, p\.review\) && !rateStillOpen\(p\.prepared, p\.typed\)/)
    assert.match(between('const draftOf = ', '\n  }\n'), /override: p\.review\.override/)
  })
})
