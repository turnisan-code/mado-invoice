// The „Kontoauszug“ page's Ausgaben list as its source says it (the redesign; where each line
// stands is lib/expenses/line-place.ts, tested in line-place.test.ts): the lines placed by placeOf
// with the last booking's results, a tick still gated by what can be booked, „alle“ for the „Bereit“
// group only, the tab's badge given and taken back, pinning kept in state, „Alle überspringen…“ as
// one save, one PATCH per line and one reload, and the switch-over date for both lists. The open
// row (3/5); the book bar and the Ergebnis card (4/5); the file card, the „Belege ablegen“ strip,
// „Wie funktioniert das?“ and the texts no page shows any more (5/5).
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { de } from '@/lib/i18n/de'
import { en } from '@/lib/i18n/en'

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
    assert.match(book, /setResults\(\{ items, labels, reloaded: false, seen: null, closed: false \}\)/)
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

describe('the book bar and the Ergebnis card (redesign 4/5)', () => {
  const page = read('ExpenseLines.tsx')
  const statement = read('StatementPage.tsx')
  const card = read('BookResult.tsx')
  const book = page.slice(page.indexOf('async function book('), page.indexOf('async function forgetBooking('))

  test('„Buchen…“ only while book() runs', () => {
    assert.match(page, /\{booking \? t\('expenses\.booking'\) : plural\(chosen\.length, 'expenses\.bookOne', 'expenses\.bookOther'\)\}/)
    assert.doesNotMatch(page, /\{busy \? t\('expenses\.booking'\)/)
  })

  test('book() clears booking on every way out', () => {
    assert.equal(count(book, 'setBooking(true)'), 1)
    assert.ok(count(book, 'setBusy(false)') >= 2)
    assert.equal(count(book, 'setBooking(false)'), count(book, 'setBusy(false)'))
    assert.match(book, /\{ setBusy\(false\); setBooking\(false\); return \}/)
  })

  test('the bar sticks: both sections clip, none hides', () => {
    assert.equal(count(statement, 'overflow-clip'), 2)
    assert.doesNotMatch(statement, /overflow-hidden/)
    // above a phone's tab bar, at the bottom from md up; while a line is ticked or a booking runs
    assert.match(page, /\{\(chosen\.length > 0 \|\| booking\) && \(\n\s+<div className="sticky bottom-\[calc\(3\.5rem_\+_env\(safe-area-inset-bottom\)\)\] md:bottom-0 /)
  })

  test('the bar says the re-check to a screen reader as well', () => {
    assert.match(page, /aria-describedby=\{`book-hint-\$\{kind\}`\}/)
    assert.match(page, /<span id=\{`book-hint-\$\{kind\}`\} className="sr-only">\{t\('expenses\.bookHint'\)\}<\/span>/)
  })

  test('the Ergebnis card words errors with ExpenseLines\' resultError', () => {
    assert.match(page, /worded=\{resultError\}/)
    assert.doesNotMatch(card, /RESULT_TEXT|resultReceipt/)
  })

  test('book() keeps date, amount and title per line', () => {
    assert.match(book, /\[p\.v\.line\.id, \{ date: p\.v\.line\.booked_on, amount: Number\(p\.v\.line\.amount\), title:/)
  })

  test('a new booking hides the last card; its rows keep their place until the new results are there', () => {
    assert.match(book, /setResults\(r => r && \{ \.\.\.r, closed: true \}\)/)
    assert.doesNotMatch(book, /setResults\(null\)/)
    assert.match(page, /const resultCard = results && results\.items\.length > 0 && !results\.closed && \(/)
  })

  test('the outcome is said to a screen reader, the card is no live region, its head takes the focus', () => {
    assert.match(book, /setAnnouncement\(resultHead\(items\)\.parts\.map\(x => say\(t, x\)\)\.join\(' · '\)\)/)
    assert.doesNotMatch(card, /role="status"/)
    assert.match(card, /<section id=\{id\} aria-labelledby=\{`\$\{id\}-head`\}/)
    assert.match(card, /<h3 id=\{`\$\{id\}-head`\} tabIndex=\{-1\}/)
    assert.match(book, /document\.getElementById\(`book-result-\$\{kind\}-head`\)\?\.focus\(\{ preventScroll: true \}\)/)
  })

  test('✕ hides the card only and gives the focus to „Braucht dich“', () => {
    const at = page.indexOf('onClose={() => {')
    assert.ok(at > 0)
    const close = page.slice(at, page.indexOf('}} />', at))
    assert.match(close, /setResults\(r => r && \{ \.\.\.r, closed: true \}\)/)
    assert.match(close, /requestAnimationFrame\(\(\) => \(document\.getElementById\(`group-needs-\$\{kind\}`\) \?\? [^\n]*\)\?\.focus\(\)\)/)
    // the rows still read the last results (a closed card included)
    assert.match(page, /const lastResults = useMemo\(\(\) => results \? new Map\(results\.items\.map/)
  })

  test('a line in the card opens its row as toggleOpen does (G32)', () => {
    assert.match(page, /const openLine = \(id: string\) => \{\n\s+openRef\.current = id\n\s+setOpen\(id\)\n\s+\}/)
    assert.match(page, /onOpen=\{id => \{\n\s+openLine\(id\)/)
    assert.match(card, /onClick=\{\(\) => onOpen\(lineId\)\}/)
  })

  test('„Die n wieder ankreuzen“ ticks what groupFailures offers; „Trotzdem buchen“ as before', () => {
    assert.match(card, /groupFailures\(items, worded, now, kindOf\)/)
    assert.match(card, /onClick=\{\(\) => onRetick\(g\.retick\)\}/)
    assert.match(page, /onRetick=\{ids => \{\n\s+tickLines\(true, lines\.filter\(l => ids\.includes\(l\.line\.id\)\)\)/)
    assert.match(card, /\{present\(r\.id\) && \(/)
    assert.match(card, /disabled=\{busy \|\| lineBusy\(r\.id\)\} onClick=\{\(\) => onBookAnyway\(r\.id, r\.existing\.id\)\}/)
    assert.match(page, /onBookAnyway=\{ackDuplicate\}/)
  })
})

describe('file card, strip and help (redesign 5/5)', () => {
  const page = read('ExpenseLines.tsx')
  const drop = read('ReceiptDrop.tsx')
  const file = read('StatementFile.tsx')
  const route = readFileSync(join(BANK, '..', '..', 'app', '(app)', 'bank', 'page.tsx'), 'utf8')

  test('the strip keeps the tested markup and adds compact', () => {
    assert.match(drop, /compact\?: boolean/)
    assert.match(drop, /compact = false \}: Props\)/)
    // one line: 📎, the title, „— PDFs hierher ziehen oder“ on a pointer device, „PDFs auswählen“
    assert.match(drop, /<span className="hidden pointer-fine:inline /)
    assert.match(drop, /t\('expenses\.drop\.stripPointer'\)/)
    assert.match(drop, /title=\{compact \? t\('expenses\.drop\.hint'\) : undefined\}/)
    // the Amazon line short, its long text as the title
    assert.match(drop, /title=\{n\(amazonWaiting, t\('expenses\.drop\.amazonWaitsOne'\), t\('expenses\.drop\.amazonWaits', \{ count: amazonWaiting \}\)\)\}>/)
    assert.match(drop, /n\(amazonWaiting, t\('expenses\.drop\.waitingOne'\), t\('expenses\.drop\.waitingOther', \{ count: amazonWaiting \}\)\)/)
    // the box without compact as before (pinned in ai-page.test.ts and receipt-drop.test.ts too)
    assert.match(drop, /className="hidden pointer-fine:block /)
    assert.match(drop, /className="pointer-fine:hidden /)
    assert.match(drop, /className="whitespace-normal h-auto min-h-9 text-left"/)
    assert.match(drop, /const DROPS_AT_ONCE = 2\n/)
    assert.match(drop, /const OWN_CODES = new Set\(\[[^\]]*'receipt_load_failed'[^\]]*\]\)/)
    assert.match(drop, /import \{ FileUp, Loader2, Paperclip, RotateCcw, Trash2 \} from 'lucide-react'/)
    // ExpenseLines asks for the strip, after the pinned props
    assert.match(page, /amazonWaiting\(p\.v, p\.row, switchFrom\)\)\.length : 0\} compact \/>/)
    assert.match(page, /const drop = kind === 'expense' && \(\n\s+<div className="px-4 sm:px-6 empty:hidden">\n\s+<ReceiptDrop reader=\{!!gmail\?\.reader\} switchFrom=\{switchFrom\}/)
  })

  test('one privacy sentence before the upload, the full text behind „Datenschutz“', () => {
    assert.match(file, /t\('bankImport\.privacyShort'\)/)
    assert.match(file, /aria-expanded=\{privacyOpen\} onClick=\{\(\) => setPrivacyOpen\(o => !o\)\}/)
    // the full text, unchanged, only once „Datenschutz“ is open
    assert.match(file, /\{privacyOpen && <p[^>]*>\{t\('bankImport\.privacy'\)\}<\/p>\}/)
    assert.equal(count(file, "t('bankImport.privacy')"), 1)
    for (const dict of [de, en]) {
      assert.ok(dict.bankImport.privacyShort.length > 0)
      assert.ok(dict.bankImport.privacyToggle.length > 0)
    }
    // the parser's notes: one line that opens to the list, closed again for the next file
    assert.match(file, /aria-expanded=\{warningsFoldOpen\} onClick=\{\(\) => setWarningsFoldOpen\(o => !o\)\}/)
    assert.match(file, /\{warningsFoldOpen && \(\n\s+<ul /)
    const load = file.slice(file.indexOf('async function loadFile('), file.indexOf('onStatement({ parsed: next'))
    assert.match(load, /setWarningsOpen\(false\)\n\s+setWarningsFoldOpen\(false\)/)
    // the harness and the owner choose the file through this input, as before
    assert.match(file, /accept="\.xml,\.csv,\.txt,text\/csv,text\/xml,application\/xml,text\/plain"/)
  })

  test('the help panel is server-rendered', () => {
    assert.match(route, /<details/)
    assert.match(route, /<summary className="absolute right-0 top-1 /)
    assert.match(route, /t\('statement\.howLink'\)/)
    assert.doesNotMatch(route, /'use client'/)
    // the page's explanations, the intro no longer under the title
    for (const key of ['statement.intro', 'statement.how.groups', 'expenses.bookHint', 'expenses.drop.hint']) assert.equal(count(route, `t('${key}')`), 1, key)
    assert.match(route, /gmail\.switchFrom \? t\('statement\.switchFrom', \{ date: formatDate\(gmail\.switchFrom, lang\) \}\) : t\('expenses\.gmailAutoHint'\)/)
    assert.ok(route.indexOf('<details') < route.indexOf("t('statement.intro')"))
  })

  test('texts no page shows are gone', () => {
    const GONE = ['statement.expensesHint', 'statement.expensesOpenHint', 'expenses.selectAllHint', 'expenses.ai.label',
      'expenses.resultTitle', 'bankImport.warningsTitle', 'expenses.choiceOther']
    const at = (dict: unknown, key: string): unknown =>
      key.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), dict)
    const SRC = join(BANK, '..', '..')
    // every component and module, the dictionaries and the tests (this one names them) left out
    const sources = (readdirSync(SRC, { recursive: true }) as string[])
      .filter(f => /\.tsx?$/.test(f) && !/(^|\/)(__tests__|i18n)\//.test(f)).map(f => readFileSync(join(SRC, f), 'utf8'))
    assert.ok(sources.length > 100)
    for (const key of GONE) {
      assert.equal(at(de, key), undefined, `de ${key}`)
      assert.equal(at(en, key), undefined, `en ${key}`)
      assert.ok(!sources.some(text => text.includes(`'${key}'`)), key)
    }
    // kept: the help panel, the ⓘ and the strip's titles read them
    for (const key of ['statement.intro', 'statement.switchFrom', 'expenses.gmailAutoHint', 'expenses.bookHint', 'expenses.drop.hint', 'expenses.drop.amazonWaits', 'expenses.choiceOtherLink']) {
      assert.equal(typeof at(de, key), 'string', key)
      assert.equal(typeof at(en, key), 'string', key)
    }
  })
})
