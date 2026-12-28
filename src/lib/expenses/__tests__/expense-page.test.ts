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

  test('„Einnahmen“: only a payment the statement import recorded counts as imported, one Claude recorded as one by hand', () => {
    assert.match(readFileSync(join(BANK, '..', '..', 'app', '(app)', 'bank', 'page.tsx'), 'utf8'), /imported: isImportedPayment\(p\)/)
  })

  test('a re-read of the lines that failed is said to the editor', () => {
    assert.match(statement, /for \(const resolve of done\) resolve\(!\('error' in r\)\)/)
  })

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

  test('„alle“ ticks and unticks the „Bereit“ group\'s lines that can be booked only', () => {
    assert.match(page, /tickLines\(e\.target\.checked, readyLines\.map\(p => p\.v\)\)/)
    assert.doesNotMatch(page, /e\.target\.checked \? bulk : prepared/)
    // today's bulk within the group: bookable and „Bereit“ — never a row only held there (booked,
    // edited past booking), so „alle“ never waits on a box that cannot be ticked
    assert.match(page, /const readyLines = readyRows\.flatMap\(pl => byId\.get\(pl\.id\) \?\? \[\]\)\.filter\(p => p\.bookable && p\.pill === 'ready'\)\n/)
    assert.match(page, /const allChecked = readyLines\.length > 0 && readyLines\.every\(isChecked\)/)
  })

  test('a row that leaves its group while worked on keeps the focus on the page', () => {
    const pins = page.slice(page.indexOf('if (!samePins(hold.pins, pinned))'), page.indexOf('const shown = useMemo('))
    // the row open or holding the focus: its own toggle, else (gone into „Erledigt“) the next row of
    // its old group, else „Erledigt“ — only once the rows are drawn and only if the focus was lost
    assert.match(pins, /const m = hold\.moved\.find\(x => open === x\.id \|\| /)
    assert.match(pins, /nextInGroup\(sortPlaces\(hold\.shown\), \{ id: m\.id, date: at\.date, group: m\.from\.group, rank: m\.from\.rank \}\)/)
    assert.match(pins, /const to = m\.group !== 'done' \? `line-\$\{m\.id\}-toggle` : after \? `line-\$\{after\}-toggle` : `done-\$\{kind\}`/)
    assert.match(pins, /if \(!active \|\| active === document\.body\) document\.getElementById\(moveFocus\.to\)\?\.focus\(\)/)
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
    assert.match(book, /const read = await onChanged\(\)\n\s+setResults\(r => r && \{ \.\.\.r, reloaded: true, unread: !read \}\)/)
  })

  test('the result keeps each line\'s review as read again: an edit here since drops it', () => {
    // without it last.review is null and lastResultOf keeps a result the owner has edited past
    // („Trotzdem buchen“ would stay „Nicht gebucht“; line-place.test.ts tests lastResultOf itself)
    assert.match(page, /if \(results\?\.reloaded && !results\.seen\) \{\n\s+setResults\(\{ \.\.\.results, seen: Object\.fromEntries\(lines\.map\(l => \[l\.line\.id, l\.line\.updated_at\]\)\), reviewed: Object\.fromEntries\(lines\.map\(l => \[l\.line\.id, reviewKey\(reviewOf\(l\)\)\]\)\) \}\)/)
    assert.match(page, /seen: results\.seen\?\.\[r\.id\] \?\? null, review: results\.reviewed\?\.\[r\.id\] \?\? null, unread: results\.unread \}\]\)\) : null, \[results\]\)/)
  })

  test('skip-all: one save, one PATCH per line, one reload', () => {
    const at = page.indexOf('async function skipAll(')
    assert.ok(at > 0)
    const skip = page.slice(at)
    const body = skip.slice(0, skip.indexOf('async function ', 1))
    // each line saved first; one that cannot be saved is left and named with why, the rest skipped
    assert.equal(count(body, 'saved('), 0)
    assert.equal(count(body, 'autosave.flush('), 1)
    assert.match(body, /const invalid = new Set\(prepared\.filter\(p => todo\.includes\(p\.v\.line\.id\) && p\.invalid\)/)
    assert.match(body, /`\$\{nameOf\(id\)\} \(\$\{t\('expenses\.skipAllUnsaved'\)\}\)`/)
    assert.match(body, /if \(unsavedIds\.has\(id\)\) continue/)
    // the server's reason with the name
    assert.match(body, /if \(!res\?\.ok\) failed\.push\(`\$\{nameOf\(id\)\} \(\$\{await failText\(t, res\)\}\)`\)/)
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
    // the button and the dialog count what is skipped (not a line Gmail, Claude or a read works on),
    // one line in the singular
    assert.match(page, /const skipIds = beforeSwitchIds\(shown\)\.filter\(id => !lineBusy\(id\)\)\n/)
    assert.match(page, /\{plural\(skipIds\.length, 'expenses\.skipAllOne', 'expenses\.skipAll'\)\}/)
    assert.match(page, /title=\{skipAllIds \? plural\(skipAllIds\.filter\(id => !lineBusy\(id\)\)\.length, 'expenses\.skipAllTitleOne', 'expenses\.skipAllTitle'\) : ''\}/)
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
    assert.match(row, /\{zone === 'needs' && <span className=\{`lg:hidden /)
    assert.match(row, /<span aria-live="polite"/)
    // a tick only where the line can be booked
    assert.match(row, /\{box && \(/)
  })

  test('below 1024 px the chip, the ⚠ count and the date leave the title its room: all of them move at one width', () => {
    // At 768 px they left a shop's name 92 px, and 19 of 24 were cut. One of them on its own at another width would
    // show twice or not at all.
    const row = read('ExpenseRow.tsx').replace(/^\s*\/\/.*$/gm, '')
    const wide = [...row.matchAll(/\b(sm|md|lg|max-sm|max-lg):(hidden|inline-flex|block|flex|grid-cols-\S+|truncate|line-clamp-2)/g)].map(m => `${m[1]}:${m[2]}`)
    assert.deepEqual([...new Set(wide.filter(c => !c.includes('lg:')))], ['sm:flex'], 'only the spacer where a tick would be')
    assert.equal(count(row, 'lg:hidden'), 3)
    assert.equal(count(row, 'hidden lg:'), 2)
  })

  test('names a screen reader reads apart; counts legible in light mode', () => {
    const row = read('ExpenseRow.tsx')
    // the hint's parts: the „ · “ is hidden, a comma said instead
    assert.match(row, /<span aria-hidden className="text-neutral-400"> · <\/span><span className="sr-only">, <\/span>/)
    // a sub-group's head: a space before its count
    assert.match(page, /: t\(DONE_HEAD\[k\]\)\}\{' '\}\n\s+<span className=\{`ml-1\.5 font-normal tabular-nums \$\{COUNT_CLS\}`\}>\{rows\.length\}<\/span>/)
    // the counts by a group's name: neutral-500 in light (neutral-400 on white is too faint)
    assert.match(page, /const COUNT_CLS = 'text-neutral-500 dark:text-neutral-400'\n/)
    assert.equal(count(page, '${COUNT_CLS}'), 3)
    assert.doesNotMatch(page, /"font-normal text-neutral-400 tabular-nums"|"text-neutral-400 tabular-nums"|ml-2 font-normal text-neutral-400/)
    assert.match(page, /px-1\.5 text-xs tabular-nums text-neutral-600 dark:text-neutral-400">\{noteList\.length\}/)
    // a phone shows a whole title (two lines), in „Erledigt“ too
    assert.doesNotMatch(row, /max-sm:line-clamp-1/)
  })

  test('„Erledigt“ opens and closes without React state', () => {
    assert.match(page, /<details className="group\/done">/)
    assert.match(page, /<span className="group-open\/done:hidden">\{t\('expenses\.group\.show'\)\}<\/span>/)
    assert.match(page, /<span className="hidden group-open\/done:inline">\{t\('expenses\.group\.hide'\)\}<\/span>/)
    assert.match(page, /<summary id=\{`done-\$\{kind\}`\}/)
    // a heading in the summary, so the sub-groups' h4s stand under „Erledigt“
    assert.match(page, /<h3 id=\{`group-done-\$\{kind\}`\} className="flex items-center gap-2 text-sm font-normal">/)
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
    // a booking found is said with why Mado asks: in the row, in „Hinweise“ and in the Ergebnis
    assert.match(page, /say\(t, foundText\('expenses\.todo\.dup', item\.dup, placeCtx\.day\)\)/)
    assert.match(page, /say\(t, foundText\(dup\.certain \? 'expenses\.duplicateCertain' : 'expenses\.duplicatePossible', dup, placeCtx\.day\)\)/)
    assert.match(read('BookResult.tsx'), /say\(t, foundText\(r\.existing\.certain \? 'expenses\.duplicateCertain' : 'expenses\.duplicatePossible', r\.existing, /)
    // the field labels muted, never the value in a Select or Input under them
    assert.doesNotMatch(page, /<label className="block text-xs text-neutral-500 dark:text-neutral-400/)
    assert.match(page, /<span className=\{`flex flex-wrap items-center gap-1\.5 font-medium \$\{LABEL_CLS\}`\}>/)
    // a phone gives an account's select the whole row
    assert.match(page, /const ACCOUNT_CELL = 'max-sm:col-span-2'\n/)
    assert.equal(count(page, 'cls: ACCOUNT_CELL'), 4)
    // the inline ⓘ: a short name, its hint in the panel it opens
    assert.match(page, /<button type="button" aria-label=\{t\('expenses\.noReceiptHintToggle'\)\} aria-expanded=\{shown\} aria-controls=\{hintId\}/)
    assert.doesNotMatch(page, /title=\{hint\} aria-expanded/)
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

  test('a fold\'s head: the toggle as wide as its title, buttons that do not fit go below it, never over it', () => {
    // a basis of 0 (flex-1) let the buttons share its line and cover „Vorschlag von Claude“ and
    // „Unsicher“ (one button: every Einnahmen row; English with both from about 360 px; 640–700 px)
    const head = page.slice(page.indexOf('const FOLD_HEAD_CLS = '), page.indexOf('\n', page.indexOf('const FOLD_HEAD_CLS = ')))
    assert.match(head, /^const FOLD_HEAD_CLS = 'flex min-w-0 flex-auto items-center /)
    assert.doesNotMatch(head, /\bflex-1\b|\bbasis-0\b/)
    // its title and „Unsicher“ wrap under each other where even they do not fit; the peek takes the
    // room left and adds none
    assert.match(page, /const FOLD_TITLE_CLS = 'flex flex-wrap items-center gap-x-2 gap-y-1'\n/)
    assert.match(page, /const FOLD_PEEK_CLS = 'hidden sm:block min-w-0 flex-1 truncate contain-inline-size /)
    const fold = slice('function claudeFold(', 'function noReceiptBox(')
    assert.match(fold, /onClick=\{\(\) => fold\(id, 'ai', !open\)\} className=\{FOLD_HEAD_CLS\}>/)
    assert.match(fold, /<span className=\{FOLD_TITLE_CLS\}>\n\s+<span className="font-semibold">\{t\('expenses\.ai\.title'\)\}<\/span>\n\s+\{unsure && \(/)
    assert.match(fold, /<span className=\{FOLD_PEEK_CLS\}>\{s \? t\('expenses\.details\.aiPeek'\) : lead\?\.text\}<\/span>\n\s+<\/button>\n\s+\{buttons\}/)
    assert.equal(count(page, 'className={FOLD_PEEK_CLS}'), 3)
    // no fold title that cannot wrap („Hinweise“, „Beschreibung, Aufteilung“)
    assert.match(page, /<span className=\{FOLD_TITLE_CLS\}>\n\s+<span className="font-semibold">\{t\('expenses\.details\.notes'\)\}<\/span>/)
    assert.match(page, /\{chevron\(moreOpen\)\}\n\s+<span className="font-semibold">\{v\.kind === 'expense' \? t\('expenses\.details\.more'\)/)
  })

  test('a phone wraps the words of a small button in the open row, and the split\'s head', () => {
    // small ones only: a default button („Passt — ankreuzen“) keeps its 40 px touch height
    const sm = '\\[&_\\[data-slot=button\\]\\[data-size=sm\\]\\]'
    assert.match(page, new RegExp(`const PHONE_BUTTONS_CLS = 'max-sm:${sm}:h-auto max-sm:${sm}:min-h-7 max-sm:${sm}:py-1 max-sm:${sm}:shrink max-sm:${sm}:whitespace-normal'\\n`))
    assert.doesNotMatch(page, /\[&_\[data-slot=button\]\]:/)
    assert.match(read('../ui/button.tsx'), /data-slot="button"\n\s+data-size=\{size\}\n/)
    assert.match(page, /const editorCls = `space-y-4 [^`\n]* \$\{PHONE_BUTTONS_CLS\}`/)
    assert.match(page, /<div className="flex flex-wrap items-center justify-between gap-2">\n\s+<p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">\{t\('expenses\.splitTitle'\)\}<\/p>/)
  })

  test('the title and the dates: four columns from 1024 px only', () => {
    // four from 640 px cut the Lieferdatum off up to 1023 px
    assert.match(page, /<div className="grid grid-cols-2 lg:grid-cols-\[2fr_1fr_1fr_1fr\] gap-3">\n\s+\{field\('title', [^\n]*\{ cls: 'col-span-2 lg:col-span-1' \}\)\}/)
    assert.doesNotMatch(page, /sm:grid-cols-\[2fr_1fr_1fr_1fr\]/)
  })

  test('„Beleg hochladen“ looks like the buttons beside it, in both themes', () => {
    // merged by cn, as Button merges its classes
    assert.match(page, /import \{ cn \} from '@\/lib\/utils'/)
    assert.match(page, /<label data-slot="button" data-size="sm" className=\{cn\(buttonVariants\(\{ variant: 'outline', size: 'sm' \}\), 'cursor-pointer focus-within:border-ring /)
    assert.doesNotMatch(page, /\$\{buttonVariants\(/)
    assert.equal(count(page, 'buttonVariants('), 1)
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
    assert.match(page, /const barShown = chosen\.length > 0 \|\| booking\n/)
    assert.match(page, /\{barShown && \(\n\s+<div className="sticky bottom-\[calc\(3\.5rem_\+_env\(safe-area-inset-bottom\)\)\] md:bottom-0 /)
    // at the list's end it covers the list's bottom border (one rule, not two); on a phone one line:
    // the ⓘ (its text is the button's description) and the empty status take no room
    assert.match(page, /md:bottom-0 z-10 -mx-px -mt-\[calc\(0\.75rem\+1px\)\] /)
    assert.match(page, /<span title=\{t\('expenses\.bookHint'\)\} aria-hidden className="max-sm:hidden /)
    assert.match(page, /<p role="status" className="empty:sr-only /)
  })

  test('while the bar shows, what the keyboard focuses stays above it', () => {
    assert.match(page, /const BAR_PADDING = \['scroll-pb-\[calc\(8rem\+env\(safe-area-inset-bottom\)\)\]', 'md:scroll-pb-20'\]\n/)
    const effect = page.slice(page.indexOf('const barShown = '), page.indexOf('}, [barShown])'))
    assert.match(effect, /if \(!barShown\) return/)
    assert.match(effect, /if \(barsShown\+\+ === 0\) root\.classList\.add\(\.\.\.BAR_PADDING\)/)
    assert.match(effect, /return \(\) => \{ if \(--barsShown === 0\) root\.classList\.remove\(\.\.\.BAR_PADDING\) \}/)
  })

  test('the bar says the re-check to a screen reader as well', () => {
    assert.match(page, /aria-describedby=\{`book-hint-\$\{kind\}`\}/)
    assert.match(page, /<span id=\{`book-hint-\$\{kind\}`\} className="sr-only">\{t\('expenses\.bookHint'\)\}<\/span>/)
  })

  test('the Ergebnis card words errors with ExpenseLines\' resultError', () => {
    assert.match(page, /worded=\{resultError\}/)
    assert.doesNotMatch(card, /RESULT_TEXT|resultReceipt/)
  })

  test('book() keeps the bank’s date, the Buchungsdatum, amount and title per line', () => {
    assert.match(book, /\[p\.v\.line\.id, \{ date: p\.v\.line\.booked_on, booked: p\.payload\.date, amount: Number\(p\.v\.line\.amount\), title:/)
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
    // a row in „Erledigt“ (a line left out): „Erledigt“ opened first; the row's head at the top
    // (its editor may be taller than the screen), below a phone's header
    const open = page.slice(page.indexOf('onOpen={id => {'), page.indexOf('onRetick={'))
    assert.match(open, /const fold = toggle\?\.closest\('details'\)\n\s+if \(fold && !fold\.open\) fold\.open = true/)
    assert.match(open, /toggle\?\.scrollIntoView\(\{ block: 'start' \}\)/)
    assert.doesNotMatch(open, /block: 'center'/)
    const row = read('ExpenseRow.tsx')
    assert.match(row, /id=\{`line-\$\{id\}-toggle`\} aria-expanded=\{expanded\} onClick=\{onToggle\}\n\s+className="[^"]* scroll-mt-20 md:scroll-mt-4 /)
    // the card itself, scrolled to after a booking, below a phone's header too
    assert.match(card, /className=\{`mx-4 sm:mx-6 scroll-mt-20 md:scroll-mt-4 /)
    // a phone shows a line's whole title (two lines)
    assert.match(card, /max-sm:line-clamp-2 sm:truncate/)
  })

  test('„Die n wieder ankreuzen“ ticks what groupFailures offers; „Trotzdem buchen“ as before', () => {
    assert.match(card, /groupFailures\(items, worded, now, kindOf\)/)
    assert.match(card, /onClick=\{\(\) => onRetick\(g\.retick\)\}/)
    // never a line Gmail, Claude or a read works on (its tick is off meanwhile): not offered, not ticked
    assert.match(page, /now=\{id => \{ const p = byId\.get\(id\); return p \? \{ bookable: p\.bookable && !lineBusy\(id\), checked: isChecked\(p\) \} : null \}\}/)
    assert.match(page, /onRetick=\{ids => \{\n\s+tickLines\(true, lines\.filter\(l => ids\.includes\(l\.line\.id\) && !lineBusy\(l\.line\.id\)\)\)/)
    assert.match(card, /\{present\(r\.id\) && \(/)
    assert.match(card, /disabled=\{busy \|\| lineBusy\(r\.id\)\} onClick=\{\(\) => onBookAnyway\(r\.id, r\.existing\.id\)\}/)
    assert.match(page, /onBookAnyway=\{ackDuplicate\}/)
    // in the editor's footer only where the booking takes it (book.test.ts)
    assert.match(page, /\{!inRow\.has\('bookAnyway'\) && bookAnywayDue\(p\) && <Button /)
  })

  test('an amount in the card is never broken', () => {
    // the bookings' fold: „-€ 1.234,56“ in one piece (a line may break after the minus sign)
    assert.match(card, /\{l \? <>\{day\(l\.booked\)\} · \{l\.title\} · <span className="whitespace-nowrap">\{money\(l\.amount\)\}<\/span><\/> : r\.title\}/)
    // a line's amount: a span of its own that never shrinks
    assert.match(card, /<span className="shrink-0 tabular-nums font-medium"><span className="sr-only"> · <\/span>\{money\(l\.amount\)\}<\/span>/)
    // and no other amount in the card
    assert.equal(count(card, 'money('), 2)
  })
})

describe('file card, strip and help (redesign 5/5)', () => {
  const page = read('ExpenseLines.tsx')
  const drop = read('ReceiptDrop.tsx')
  const file = read('StatementFile.tsx')
  const route = readFileSync(join(BANK, '..', '..', 'app', '(app)', 'bank', 'page.tsx'), 'utf8')

  test('the strip keeps the tested markup and adds compact', () => {
    assert.match(drop, /compact\?: boolean/)
    assert.match(drop, /compact = false, level = 3 \}: Props\)/)
    // one line: 📎, the title, „— PDFs oder Fotos hierher ziehen oder“ on a pointer device, „Belege auswählen“
    assert.match(drop, /<span className="hidden pointer-fine:inline /)
    assert.match(drop, /t\('expenses\.drop\.stripPointer'\)/)
    // the long hint as the line's tooltip — not over the PDFs' results under it
    assert.match(drop, /<div className="flex flex-wrap items-center gap-x-2 gap-y-1" title=\{t\('expenses\.drop\.hint'\)\}>/)
    assert.doesNotMatch(drop, /title=\{compact \? t\('expenses\.drop\.hint'\) : undefined\}/)
    // its title an h4 under „Braucht dich“ (an h3); „Belege auswählen“ ringed when the keyboard is on it
    assert.match(drop, /const Title = level === 4 \? 'h4' : 'h3'/)
    assert.match(drop, /focus-within:ring-3 focus-within:ring-ring\/50 focus-within:border-ring/)
    assert.match(page, /compact level=\{lines\.length \? 4 : 3\} \/>/)
    // the Amazon line short, its long text as the title
    assert.match(drop, /title=\{n\(amazonWaiting, t\('expenses\.drop\.amazonWaitsOne'\), t\('expenses\.drop\.amazonWaits', \{ count: amazonWaiting \}\)\)\}>/)
    assert.match(drop, /n\(amazonWaiting, t\('expenses\.drop\.waitingOne'\), t\('expenses\.drop\.waitingOther', \{ count: amazonWaiting \}\)\)/)
    // the box without compact as before (pinned in ai-page.test.ts and receipt-drop.test.ts too)
    assert.match(drop, /className="hidden pointer-fine:block /)
    assert.match(drop, /className="pointer-fine:hidden /)
    assert.match(drop, /className="whitespace-normal h-auto min-h-9 text-left"/)
    assert.match(drop, /const DROPS_AT_ONCE = 2\n/)
    assert.match(read('drop-text.ts'), /const OWN_CODES = new Set\(\[[^\]]*'receipt_load_failed'[^\]]*\]\)/)
    assert.match(drop, /import \{ FileUp, Loader2, Paperclip, RotateCcw, Trash2 \} from 'lucide-react'/)
    // ExpenseLines asks for the strip, after the pinned props
    assert.match(page, /amazonWaiting\(p\.v, p\.row, switchFrom\)\)\.length : 0\} compact level=/)
    assert.match(page, /const drop = kind === 'expense' && \(\n\s+<div className="px-4 sm:px-6 empty:hidden">\n\s+<ReceiptDrop reader=\{!!gmail\?\.reader\} switchFrom=\{switchFrom\}/)
  })

  test('one privacy sentence before the upload, the full text behind „Datenschutz“', () => {
    assert.match(file, /t\('bankImport\.privacyShort'\)/)
    assert.match(file, /aria-expanded=\{privacyOpen\} onClick=\{\(\) => setPrivacyOpen\(o => !o\)\}/)
    // the card's parts a gap apart, none after the last (the hidden input takes none); a phone
    // shows the whole file name
    assert.match(file, /p-4 flex flex-col gap-3">/)
    assert.doesNotMatch(file, /space-y-3/)
    assert.match(file, /<p className="text-sm font-medium truncate max-sm:whitespace-normal max-sm:break-words">\{statement\?\.fileName\}<\/p>/)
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
    for (const key of ['statement.intro', 'statement.how.groups', 'expenses.bookHint', 'statement.how.drop', 'statement.how.dropTouch']) assert.equal(count(route, `t('${key}')`), 1, key)
    // the switch-over: its date, else „only on In Gmail suchen“ with Gmail to read, else nothing
    assert.match(route, /const switchNote = gmail\.switchFrom \? t\('statement\.switchFrom', \{ date: formatDate\(gmail\.switchFrom, lang\) \}\) : gmail\.read \? t\('expenses\.gmailAutoHint'\) : null\n/)
    assert.match(route, /\{switchNote && <li>\{switchNote\}<\/li>\}/)
    // „Belege ablegen“ only where the strip reads PDFs; a mouse drags, a phone chooses
    assert.equal(count(route, "t('expenses.drop.hint')"), 0)
    assert.match(route, /\{claude && gmail\.switchFrom && \(\n\s+<li>\n\s+<span className="hidden pointer-fine:inline">\{t\('statement\.how\.drop'\)\}<\/span>\n\s+<span className="pointer-fine:hidden">\{t\('statement\.how\.dropTouch'\)\}<\/span>/)
    for (const dict of [de, en]) {
      assert.ok(dict.statement.how.drop.includes(dict.expenses.drop.title), 'the strip named')
      assert.ok(dict.statement.how.dropTouch.includes(dict.expenses.drop.title), 'the strip named')
    }
    // „Erledigt“ holds the skipped lines as well
    assert.match(de.statement.how.groups, /übersprungen/)
    assert.match(en.statement.how.groups, /skipped/)
    assert.ok(route.indexOf('<details') < route.indexOf("t('statement.intro')"))
  })

  test('the English hints fit where they stand', () => {
    // a reason follows „Not booked:“, in lower case as its siblings
    for (const [key, text] of Object.entries(en.expenses.hint.reason)) assert.match(text, /^[a-z]/, key)
    // the control it names, by its label
    assert.ok(en.expenses.hint.receiptNet.includes(`“${en.expenses.noReceipt}”`), en.expenses.hint.receiptNet)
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
