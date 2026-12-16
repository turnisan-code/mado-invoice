// The „Kontoauszug“ page's Ausgaben list as its source says it (the redesign; where each line
// stands is lib/expenses/line-place.ts, tested in line-place.test.ts): the lines placed by placeOf
// with the last booking's results, a tick still gated by what can be booked, „alle“ for the „Bereit“
// group only, the tab's badge given and taken back, pinning kept in state, „Alle überspringen…“ as
// one save, one PATCH per line and one reload, and the switch-over date for both lists.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BANK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'components', 'bank')
const read = (file: string) => readFileSync(join(BANK, file), 'utf8')
const count = (text: string, part: string) => text.split(part).length - 1

describe('the Ausgaben list (redesign 2/5)', () => {
  const page = read('ExpenseLines.tsx')
  const statement = read('StatementPage.tsx')

  test('every line is placed by placeOf with the last booking\'s results', () => {
    assert.match(page, /placeOf\(p, placeCtx\)/)
    assert.match(page, /lastResults, pageHints: hints/)
    // the rows come from the places as shown (pinned and sorted), never from the lines as read
    assert.match(page, /const shown = useMemo\(\(\) => sortPlaces\(hold\.shown\), \[hold\]\)/)
    assert.match(page, /const needsRows = shown\.filter\(pl => pl\.group === 'needs'\)/)
    assert.doesNotMatch(page, /\{prepared\.map\(p => \{/)
  })

  test('a tick stays bookable-gated', () => {
    assert.match(page, /const isChecked = \(p: Prepared\) => p\.bookable && !lineBusy\(p\.v\.line\.id\) && \(tickOf\(/)
    // a row's box only where the line can be booked
    assert.match(page, /box=\{p\.bookable \? \{ checked: isChecked\(p\)/)
  })

  test('„alle“ ticks and unticks the „Bereit“ group only', () => {
    assert.match(page, /tickLines\(e\.target\.checked, readyLines\.map\(p => p\.v\)\)/)
    assert.doesNotMatch(page, /e\.target\.checked \? bulk : prepared/)
  })

  test('the badge\'s counts are given and taken back', () => {
    assert.match(page, /useEffect\(\(\) => \{ onCounts\?\.\(\{ needs, ready, done, booked \}\) \}, \[onCounts, needs, ready, done, booked\]\)/)
    assert.match(page, /useEffect\(\(\) => \(\) => onCounts\?\.\(null\), \[onCounts\]\)/)
    assert.match(statement, /onCounts=\{setCounts\}/)
    assert.match(statement, /counts\.needs \+ counts\.ready/)
    // only while the list is shown (a new file loading: no badge of the old one)
    assert.match(statement, /const badge = view && !state\(\) && counts && counts\.needs \+ counts\.ready > 0/)
  })

  test('pinning is state compared in render, never a ref', () => {
    assert.match(page, /useState<Record<string, Pin>>/)
    assert.match(page, /if \(!samePins\(hold\.pins, pinned\)\)/)
    assert.doesNotMatch(page, /pin\w*Ref/)
    // held: the open row and the lines Gmail, Claude or a Beleg read works on — from state
    assert.match(page, /const held = useMemo\(\(\) => new Set\(\[\.\.\.\(open \? \[open\] : \[\]\), \.\.\.idsOn\(searching\), \.\.\.idsOn\(asking\), \.\.\.idsOn\(reading\)\]\), \[open, searching, asking, reading\]\)/)
  })

  test('the result is seen once the lines are read again', () => {
    assert.match(page, /if \(results\?\.reloaded && !results\.seen\)/)
    const book = page.slice(page.indexOf('async function book('), page.indexOf('async function forgetBooking('))
    assert.match(book, /setResults\(\{ items, labels, reloaded: false, seen: null \}\)/)
    assert.match(book, /await onChanged\(\)\n\s+setResults\(r => r && \{ \.\.\.r, reloaded: true \}\)/)
  })

  test('skip-all: one save, one PATCH per line, one reload', () => {
    const at = page.indexOf('async function skipAll(')
    assert.ok(at > 0)
    const skip = page.slice(at)
    const body = skip.slice(0, skip.indexOf('async function ', 1))
    assert.equal(count(body, 'saved('), 1)
    assert.equal(count(body, 'onChanged()'), 1)
    assert.match(body, /status: 'skipped'/)
    assert.match(body, /const todo = ids\.filter\(id => !lineBusy\(id\)\)/)
    const loop = body.slice(body.indexOf('for (const id of todo) {'), body.indexOf('if (failed.length)'))
    assert.ok(loop.length > 0)
    assert.doesNotMatch(loop, /toast\./)
    assert.equal(count(body, 'toast.error('), 1)
    // never inside the pinned book() … forgetBooking() slice
    assert.ok(at > page.indexOf('async function forgetBooking(') || at < page.indexOf('async function book('))
    // its dialog, and the focus once its button is gone
    assert.match(page, /onConfirm=\{\(\) => \{ if \(skipAllIds\) void skipAll\(skipAllIds\) \}\}/)
    assert.match(body, /requestAnimationFrame\(\(\) => \(document\.getElementById\(`done-\$\{kind\}`\) \?\? document\.getElementById\(`group-needs-\$\{kind\}`\)\)\?\.focus\(\)\)/)
  })

  test('both lists know the switch-over date', () => {
    assert.equal(count(statement, 'switchOver={view.switchFrom}'), 2)
    assert.match(page, /const switchDate = switchOver \?\? gmail\?\.switchFrom \?\? null/)
  })

  test('the switch-over const of „Belege ablegen“ is untouched', () => {
    assert.match(page, /const switchFrom = gmail\?\.switchFrom \?\? null\n/)
  })

  test('a row: the title in its own span, one toggle, the phone chip in „Braucht dich“ only', () => {
    const row = read('ExpenseRow.tsx')
    // the title alone in its span (✦ and 📎 are their own elements): matched by its exact text
    assert.match(row, /<span title=\{titleAttr\} className=\{`[^`]*`\}>\{title\}<\/span>/)
    assert.match(row, /<button type="button" id=\{`line-\$\{id\}-toggle`\} aria-expanded=\{expanded\} onClick=\{onToggle\}/)
    assert.equal(count(row, '<button'), 1)
    assert.match(row, /\{zone === 'needs' && <span className=\{`sm:hidden /)
    assert.match(row, /<span aria-live="polite"/)
    // a tick only where the line can be booked
    assert.match(row, /\{box && \(/)
  })

  test('„Erledigt“ opens and closes without React state', () => {
    assert.match(page, /<details className="group\/done">/)
    assert.match(page, /<span className="group-open\/done:hidden">\{t\('expenses\.group\.show'\)\}<\/span>/)
    assert.match(page, /<span className="hidden group-open\/done:inline">\{t\('expenses\.group\.hide'\)\}<\/span>/)
    assert.match(page, /<summary id=\{`done-\$\{kind\}`\}/)
    // „weitere anzeigen“ goes: the first row it shows takes the focus
    assert.match(page, /requestAnimationFrame\(\(\) => document\.getElementById\(`line-\$\{next\.id\}-toggle`\)\?\.focus\(\)\)/)
  })
})

describe('the open row (redesign 3/5)', () => {
  const page = read('ExpenseLines.tsx')
  const slice = (from: string, to: string) => {
    const start = page.indexOf(from)
    assert.ok(start >= 0, `${from} not found`)
    const end = page.indexOf(to, start + from.length)
    assert.ok(end > start, `${to} not found after ${from}`)
    return page.slice(start, end)
  }

  test('„Zu tun“ lists what needsOf says is missing', () => {
    assert.match(page, /const todo = needsOf\(p, pl, placeCtx\)/)
    assert.match(page, /\{todo\.map\(\(item, i\) => \(/)
  })

  test('„Passt — ankreuzen“ ticks the line and closes the row; disabled until „Zu tun“ is done', () => {
    const looksRight = slice('const looksRight = ', 'const jumpTo = ')
    assert.match(looksRight, /tickLines\(true, \[p\.v\]\)/)
    assert.match(looksRight, /openRef\.current = null/)
    assert.match(looksRight, /setOpen\(null\)/)
    const editor = slice('function editor(p: Prepared, pl: Place)', 'function askButton(')
    assert.match(editor, /title=\{t\('expenses\.looksRightFirst'\)\}/)
    assert.match(editor, /onClick=\{\(\) => looksRight\(p\)\}/)
  })

  test('a fix in „Zu tun“ goes to its field: each field has its id, centred and focused', () => {
    assert.match(page, /id=\{`field-\$\{v\.line\.id\}-\$\{/)
    const jumpTo = slice('const jumpTo = ', '\n  }\n')
    assert.match(jumpTo, /scrollIntoView\(\{ block: 'center' \}\)/)
    assert.match(jumpTo, /focus\(\{ preventScroll: true \}\)/)
    assert.match(page, /onClick=\{\(\) => jumpTo\(v\.line\.id, target\)\}/)
  })

  test('Claude\'s values stay in the open row (G11)', () => {
    assert.match(page, /t\('expenses\.ai\.rateOf'/)
    assert.match(page, /t\('expenses\.ai\.baOf'/)
    // in the Claude fold, once
    assert.equal(count(page, '{aiValues(p)}'), 1)
  })

  test('„Ohne Beleg buchen“ once per row: in „Zu tun › Beleg“ or below the Beleg (G2)', () => {
    assert.match(page, /\{hasReceiptItem \? null : noReceiptBox\(p, locked\)\}/)
    assert.equal(count(page, 'noReceiptBox(p, locked)'), 1)
    assert.equal(count(page, "noReceiptBox(p, locked, 'inline')"), 1)
  })

  test('every attach / discard / skip button keeps today\'s disabled', () => {
    const pairs: [string, string][] = [
      ['onClick={() => void attachLater(v)}', 'disabled={busy}'],
      ['onClick={() => void discardAttempt(v)}', 'disabled={busy}'],
      ['onClick={() => void setStatus(p, \'skipped\')}', 'disabled={locked}'],
      ['onClick={() => void setStatus(p, \'open\')}', 'disabled={busy}'],
      ['onClick={() => ackDuplicate(v.line.id, ', 'disabled={locked}'],
    ]
    for (const [click, disabled] of pairs) {
      const all = count(page, click)
      assert.ok(all >= 1, `${click} not found`)
      assert.equal(count(page, `${disabled} ${click}`), all, `${click} without ${disabled}`)
    }
  })

  test('the fields\' problems are said under them, not again in „Hinweise“', () => {
    const notes = slice('function notes(p: Prepared, { todo }', '\n  }\n')
    assert.match(notes, /pr\.line == null && problemField\(pr\.code, v\.kind\)/)
    assert.match(notes, /inTodo\.has\(pr\)/)
  })
})
