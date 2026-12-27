// Job 2: what the page „Belege“ is made of, as its source says it (the browser's part has no tests of
// its own; what the form fills in and allows is receipt-form.test.ts).
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MOBILE_MORE, MOBILE_TABS, NAV_ITEMS } from '@/components/layout/nav'
import { isCardPhoto } from '../drop-match'
import { CANT_TAKE } from '../photo-match'
import { de } from '../../i18n/de'
import { en } from '../../i18n/en'

const read = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'receipts', file), 'utf8')
const count = (text: string, part: string) => text.split(part).length - 1

describe('ReceiptForm', () => {
  const form = read('ReceiptForm.tsx')
  const code = form.replace(/^\s*\/\/.*$/gm, '')
  test('it knows no route and no storage: a cash receipt can have the same form', () => {
    assert.doesNotMatch(code, /fetch\(|createClient|\/api\/|localStorage|indexedDB|supabase/i)
    assert.match(code, /kind: 'card' \| 'cash'/)
  })
  test('every field 44 px high, „Passt“ 48 px and as wide as the form, „Fertig“ under „Mit wem?“', () => {
    assert.match(code, /const FIELD = 'h-11'/)
    const inputs = [...code.matchAll(/<(?:Input|MoneyInput)\b[\s\S]*?\/>/g)].map(m => m[0])
    assert.equal(inputs.length, 7)
    for (const input of inputs) assert.match(input, /className=\{(?:FIELD|`\$\{FIELD\} )/, input)
    assert.match(code, /className="h-12 w-full text-base" disabled=\{busy \|\| !view\.canConfirm\}/)
    assert.match(inputs.find(i => i.includes('values.with'))!, /enterKeyHint="done"/)
  })
  test('chips, rates and the tip offered wait the same second as „Passt“', () => {
    assert.match(code, /const locked = busy \|\| !view\.settled/)
    for (const act of ["set('tip', state.tipOffer)", 'onChange(pickRate(state, r))', 'choose(chip)', "set('rental', !values.rental)"]) {
      const at = code.indexOf(`onClick={() => ${act}}`)
      assert.match(code.slice(code.lastIndexOf('<Button', at), at), /disabled=\{locked\}/, act)
    }
  })
  test('„Welcher Satz?“ is there while it is due, once it was answered, and under „Ändern“ for one rate — not over rates that fit', () => {
    assert.match(code, /\{view\.rate && \(view\.rate === 'ask' \|\| state\.pick != null \|\| \(fields && rates\.length <= 1\)\) && \(/)
    assert.doesNotMatch(code, /setAsked/)
  })
  test('„Trinkgeld“ and „Bezahlt“ in cash: with the other fields for every bill in euros, as no debit shows a taxi’s tip later', () => {
    assert.match(code, /const tips = view\.tips \|\| \(kind === 'cash' && fields && !foreign\)/)
    for (const f of ['tip', 'paid']) assert.ok(code.includes(`{tips && amount('${f}'`), f)
  })
  test('a day to come opens the date', () => {
    assert.match(code, /problems\.includes\('date'\) \|\| problems\.includes\('future'\) \|\|[^\n]+ setEditing\(true\)/)
  })
  test('what changes is said to a screen reader in one place, and that place is always there', () => {
    assert.equal(count(code, 'aria-live="polite"'), 1)
    assert.match(code, /<div className=\{status \|\| mode === 'reading' \? '[^']+' : 'sr-only'\}>\s*<p aria-live="polite"/)
  })
  test('until the photo is up its line is empty, but there: the one above says it, and nothing moves once Mado reads', () => {
    assert.match(code, /mode === 'reading' \? \(uploaded \? t\('receipts\.state\.reading'\) : ''\)/)
    assert.match(code, /status \|\| mode === 'reading' \? 'flex min-h-5 /)
    assert.match(code, /\{mode === 'reading' && uploaded && <Loader2 /)
    const sheet = read('ReceiptSheet.tsx')
    assert.match(sheet, /uploaded=\{saved\}/)
    assert.match(sheet, /\{local\?\.upload === 'running' && <Loader2 /)
    assert.equal(count(sheet, "t('receipts.state.uploading')"), 0)
  })
  test('„Passt“ is drawn by its timer itself: React’s own draws nothing any more once iOS ended Safari’s network process', () => {
    assert.match(code, /setTimeout\(\(\) => flushSync\(\(\) => setNow\(Math\.max\(Date\.now\(\), seenAt \+ SETTLE_MS\)\)\), /)
  })
  test('amber and grey text has its dark colour', () => {
    for (const cls of code.match(/'[^']*text-(?:neutral|amber)-\d00[^']*'/g) ?? []) assert.match(cls, /dark:text-/, cls)
  })
})

describe('„Belege ablegen“ and a card receipt', () => {
  const bank = (file: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', 'components', 'bank', file), 'utf8')
  const drop = bank('ReceiptDrop.tsx')
  test('it is no leftover to assign there: one link leads to „Belege“; any other photo stays one', () => {
    assert.deepEqual(['inbox/0123456789abcdef-IMG_1.jpg', 'inbox/0123456789abcdef-foto-karte.jpg'].map(isCardPhoto), [false, true])
    assert.match(drop, /const leftovers = inbox\.filter\(p => !shown\.has\(p\) && !isCardPhoto\(p\)\)/)
    assert.match(drop, /const photos = inbox\.filter\(isCardPhoto\)\.length/)
  })
  test('the link is there without leftovers, without a reader and without a switch-over date', () => {
    const list = drop.slice(drop.indexOf('const leftoverList = '), drop.indexOf('const discardDialog = '))
    assert.match(list, /^const leftoverList = \(leftovers\.length > 0 \|\| photos > 0\) && \(/)
    assert.match(list, /\{photos > 0 && <Link href="\/receipts" [^>]*>\{t\('expenses\.drop\.photos', \{ count: photos \}\)\}<\/Link>\}/)
    assert.equal(count(drop, '{leftoverList}'), 3)
  })
  test('„Beleg entfernen“ says where such a photo is', () => {
    assert.match(bank('ExpenseLines.tsx'), /isCardPhoto\(back\) \? t\('expenses\.receiptBackPhoto'\) : t\('expenses\.receiptBack', \{ file: inboxName\(back\) \}\)/)
  })
})

test('the same texts in both languages, each with its placeholders', () => {
  const leaves = (o: object, at = ''): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' ? [`${at}${k} ${v.match(/\{\w+\}/g) ?? ''}`] : leaves(v, `${at}${k}.`)))
  assert.deepEqual(leaves(de.receipts), leaves(en.receipts))
})

test('the statement page says that Claude reads the photos under „Belege“ too, and names the form’s own field', () => {
  assert.match(de.bankImport.privacy, new RegExp(`oder unter „${de.nav.receipts}“ fotografierst, liest Claude`))
  assert.match(en.bankImport.privacy, new RegExp(`or photograph under “${en.nav.receipts}”`))
  assert.ok(de.bankImport.privacy.includes(`„${de.receipts.form.with}“`))
  assert.ok(en.bankImport.privacy.includes(`“${en.receipts.form.with}”`))
})

test('„Belege“ is in the menu, not one of the phone’s tabs', () => {
  assert.equal(NAV_ITEMS.filter(i => i.href === '/receipts').length, 1)
  assert.ok(MOBILE_MORE.some(i => i.href === '/receipts'))
  assert.ok(!MOBILE_TABS.some(i => i.href === '/receipts'))
})

describe('ReceiptsPage', () => {
  const page = read('ReceiptsPage.tsx').replace(/^\s*\/\/.*$/gm, '')
  const hook = read('useReceipts.tsx').replace(/^\s*\/\/.*$/gm, '')
  test('nothing is matched or attached while a form is open, nor while a photo or an entry is under way', () => {
    assert.match(hook, /const matching = !!data\?\.switch_from && !sheet && !still && /)
    assert.match(page, /if \(!matching \|\| !data\) return/)
    const loop = page.slice(page.indexOf('of answer.pairs'), page.indexOf('attach(path, lineId, true)'))
    assert.match(loop, /if \(!live \|\| openPath\.current \|\| !data\.reader\) break/)
    assert.match(loop, /photos\.dropped\(path\) \|\| photos\.find\(path\)\?\.unsent\) continue/)
  })
  test('leaving by any way saves what was entered: closed, put away, the page left', () => {
    assert.match(hook, /onClose: \(\) => \{ away\(\); close\(\) \}/)
    assert.match(hook, /const onHide = \(\) => leave\.current\(true\)/)
    assert.match(hook, /window\.addEventListener\('pagehide', onHide\)/)
    assert.match(hook, /if \(document\.visibilityState === 'hidden'\) onHide\(\)/)
    assert.match(hook, /window\.removeEventListener\('pagehide', onHide\)\s*onHide\(\)/)
  })
  test('one photo being saved or attached holds its own form only, and closes no other’s', () => {
    assert.match(hook, /const \[busy, setBusy\] = useState<ReadonlySet<string>>\(new Set\(\)\)/)
    assert.match(hook, /busy: busy\.has\(sheet\.path\)/)
    assert.equal(count(hook, 'works(path, true)'), 4)
    assert.equal(count(hook, 'works(path, false)'), 5)
    assert.match(hook, /if \(openPath\.current !== path\) return heard\(out\)/)
    const pick = hook.slice(hook.indexOf('async function pick('), hook.indexOf('function take('))
    assert.equal(count(pick, 'close()'), 1)
    assert.match(pick, /if \(openPath\.current === path\) close\(\)/)
    // A change typed back leaves nothing behind that reads as lost
    assert.match(pick, /if \(!send\) photos\.keep\(now, null\)\s+const out = await attach\(/)
  })
  test('no network, signed out or the server failing is no „Nicht lesbar“, and a session that is over offers to sign in', () => {
    assert.match(hook, /const notRead = \(path: string\) => \{ const r = reads\.state\(path\); return isFailed\(r\) \? words\(r\) : null \}/)
    assert.match(page, /\(r\.state === 'unread' \? notRead\(r\.path\) : null\) \?\? t\(`receipts\.state\.\$\{r\.state\}`/)
    assert.match(hook, /notRead: notRead\(now\)/)
    assert.match(read('ReceiptSheet.tsx'), /notRead=\{notRead \?\? undefined\}/)
    assert.match(read('ReceiptForm.tsx'), /mode === 'unread' \? notRead \?\? t\('receipts\.state\.unread'\)/)
    assert.match(hook, /const expired = local\.some\(l => l\.upload === 'auth' \|\| l\.failed === 'auth'\) \|\| rows\.some\(r => reads\.state\(r\.path\) === 'auth'\)\n[\s\S]{0,140}if \(expired\) setSignedOut\(true\)/)
    // … and where „bar buchen“ had no answer and the list, asked for in its place, is refused
    assert.match(hook, /const list = await listInbox\(\)[\s\S]{0,120}if \(list === 'auth'\) setSignedOut\(true\)\n    if \(isFailed\(list\)\) \{/)
    // Also where the server only refused the list: the session on this device can look good still
    assert.match(hook, /const signedOut = over \|\| failed === 'auth'/)
    // What was typed is stored at the tap: Safari drops a write that begins as the page goes
    assert.match(hook, /<a href=\{`\/login\?next=\$\{page\}`\} onClick=\{\(\) => typed\.current\(\)\} /)
  })
  test('„Nochmals lesen“ of a photo listed as not readable is seen in its form', () => {
    assert.match(hook, /reading: !!openRow && \(!openRow\.item \|\| openRow\.local === 'reading' \|\| /)
  })
  test('… and once asking for it failed, its form no longer says „Mado liest …“', () => {
    assert.match(hook, /neverRead\(openRow\.item\) && openRow\.local !== 'failed' && !isFailed\(reads\.state\(now\)\) && /)
  })
  test('a row says that its entry waits on the phone before what the match says of it, not before what stops it', () => {
    assert.match(page, /const here = l && r\.hint !== 'load_failed' && r\.hint !== 'changed' && [^\n]*\? stored\(l\) : null\s+const hint = here \? null : r\.hint\n/)
    assert.equal(count(page.slice(page.indexOf('const hint = '), page.indexOf('const text = ')), 'r.hint'), 1)
  })
  test('only the page itself matches and attaches; its list and form (useReceipts.tsx) can’t', () => {
    assert.doesNotMatch(hook, /\bmatchReceipts\b|import \{[^}]*\battach\b/)
    assert.match(page, /useReceipts\(\{ owner, page: '\/receipts', readAll: true, attach: choose \}\)/)
  })
  test('an entry on its way, or not sent yet, counts as saved: put away over a „Passt“ that waits, a change is only kept', () => {
    assert.match(hook, /const onWay = openLocal\?\.sending\?\.entry \?\? null\s+const left = sheet \? putAway\(sheet\.form, onWay \?\? saved\)/)
  })
  test('„Zurücksetzen“ and a change typed back leave what goes by itself alone', () => {
    assert.match(hook, /onUndo: left\.keep \|\| \(openLocal && isKept\(openLocal\)\) \? \(\) => \{ photos\.undo\(now\); /)
    assert.match(hook, /else if \(form\.dirty\) photos\.undo\(now\)/)
  })
  test('the browser asks before a tab is closed that has what is safe nowhere else', () => {
    assert.match(hook, /const holds = local\.some\(l => !l\.safe\)/)
  })
  test('„Erneut versuchen“ of a photo no longer there sends the entry that waits, never a change; not once it is booked', () => {
    assert.match(page, /\{l\.failed && l\.failed !== 'booked' && !isKept\(l\) && <Button/)
    const row = page.slice(page.indexOf('const goneRow'))
    assert.match(row, /photos\.retry\(l\.path\)/)
    assert.doesNotMatch(row, /photos\.save\(/)
  })
  test('an upload or a photo being drawn that never ends does not hold up the next one', () => {
    const requests = read('requests.ts')
    assert.match(requests, /prepare: file => within\([\s\S]*?, DRAW_MS, file\)/)
    assert.match(requests, /upload: \(path, blob\) => asOwner\(\(\) => within\([\s\S]*?, UPLOAD_MS, 'offline' as const\)/)
    assert.match(requests, /list: \(\) => within\(\(relist\.current \?\? listInbox\)\(\), DRAW_MS, null\)/)
  })
  test('typed text is stored a moment after the last key, as it is by then: „Passt“ may have come in between', () => {
    assert.match(hook, /setTimeout\(\(\) => typed\.current\(\), TYPED_MS\)/)
    assert.match(hook, /typed\.current = jot/)
  })
  test('putting the form away stores it first: a page that ends may get no further', () => {
    const away = hook.slice(hook.indexOf('function away('), hook.indexOf('const jot = '))
    const [jot, save, keep] = ['photos.jot(', 'photos.save(', 'photos.keep('].map(c => away.indexOf(c))
    assert.ok(jot > 0 && jot < save && jot < keep)
  })
  test('„Passt“ waits for the server, then for the phone’s word, and never says more than is true', () => {
    assert.match(hook, /photos\.stored\(now\)\.then\(ok => \{ if \(ok\) done\('stored'\) \}\), PATIENCE_MS\)/)
    assert.match(hook, /\(\(out === 'offline' \|\| out === 'auth'\) && l\?\.safe\)/)
    // What comes later is still said
    assert.match(hook, /if \(out === 'stored'\) void saving\.then\(heard\)/)
    assert.match(hook, /toast\(t\(`receipts\.\$\{\(l && stored\(l\)\) \?\? 'storedUp'\}`\)/)
    // Typed meanwhile: that waits for „Passt“ again, whichever of the two came
    const same = String.raw`\(?!form \|\| sameEntry\(toEntry\(form, true\), entry\)\)`
    assert.match(hook, new RegExp(String.raw`if \(openPath\.current === path && ${same}\) \{\s+close\(\)`))
    assert.match(hook, new RegExp(String.raw`if ${same} close\(\)\n`))
    assert.match(hook, /if \(typeof out === 'object' && 'current' in out\) toast\.error\(t\('receipts\.conflict\.title'\)/)
    const sheet = read('ReceiptSheet.tsx')
    assert.match(sheet, /there && !here \? 'font-medium text-green-700/)
    assert.match(sheet, /: here \? t\(`receipts\.\$\{here\}`\) : saved \? t\('receipts\.form\.saved'\)/)
  })
  test('the list does not wait for the session, as renewing it can take its time', () => {
    const effect = hook.slice(hook.indexOf('const wake = '), hook.indexOf('const expired = '))
    assert.match(effect, /void wake\(\)\.then\([\s\S]*?\}\)\s+void load\(true\)\s+\}\s+start\(\)/)
    assert.match(effect, /onReturn\(\(\) => \{ void wake\(\); if \(Date\.now\(\) - asked\.current >= every\) void load\(\) \}\)/)
  })
  test('an entry of an earlier visit: the list is asked for once more, so „Foto nicht mehr da“ is there at the start', () => {
    assert.match(hook, /photos\.view\(\)\.some\(l => l\.upload === 'ok' && l\.unsent\)\) void load\(true\)/)
  })
  test('the same photo again: no form with something typed in it gives way', () => {
    assert.match(hook, /if \(mine && shown\.current\?\.form\.dirty\) return false/)
    assert.match(hook, /twin\.current = twice; return \(\) => \{ twin\.current = null \}/)
  })
  test('… and the list asked for before it is said to be there is the page’s own: a photo another device discarded is not shown beside the new one', () => {
    assert.match(hook, /relist\.current = load; return \(\) => \{ relist\.current = null \}/)
  })
  test('a list that came is shown, though one asked for since is slow or fails; it never takes that one’s place', () => {
    const load = hook.slice(hook.indexOf('const load = '), hook.indexOf('if (!out.reader'))
    assert.match(load, /const mine = \+\+loads\.current\n/)
    assert.match(load, /const out = await listInbox\(\)\s+if \(mine < newest\.current \|\| !alive\.current\) return\s+if \(isFailed\(out\)\) \{\s+if \(mine !== loads\.current\) return\n/)
    assert.match(load, /newest\.current = mine\s+setFailed\(null\)\s+setData\(out\)/)
  })
  test('„Am Handy gesichert“ in place of an error or a „Gespeichert ✓“ still shown: neither red nor green', () => {
    assert.match(hook, /const PLAIN = \{ id: 'receipts', type: undefined \}/)
    assert.match(hook, /toast\(t\(`receipts\.\$\{\(l && stored\(l\)\) \?\? 'storedUp'\}`\), PLAIN\)/)
    // Without a type, any toast under that name would do the same
    assert.doesNotMatch(hook, /[^.]toast\((?:[^\n]*)\{ id: 'receipts' \}/)
  })
  test('an open form never knows less of its photo than it did: a „Passt“ it once had is none a draft goes over', () => {
    assert.match(hook, /const item = inForm\(openRow\?\.item \?\? null, sheet\?\.item \?\? null\)\s+const saved = item \? entryOf\(item\) : null/)
  })
  test('„Beleg behalten“ stands there only where the phone can’t store', () => {
    assert.match(page, /\{photos\.storage\(\) === 'none' && <p [^>]*>\{t\('receipts\.keep'\)\}<\/p>\}/)
    assert.match(page, /t\('receipts\.privacy'\)\} \{t\('receipts\.privacyPhone'\)/)
  })
  test('nothing goes up in another account’s session; waking is asked for once at a time, and again after a failure', () => {
    const requests = read('requests.ts')
    assert.match(requests, /const send = [^\n]*\(keepalive \? put\(req, true\) : asOwner\(\(\) => put\(req, false\)\)\)/)
    assert.match(requests, /discard: path => asOwner\(/)
    assert.match(requests, /if \(owner && owner !== s\.user\) return 'auth'/)
    assert.match(requests, /return waking \?\?= [\s\S]*?\.finally\(\(\) => \{ waking = null \}\)/)
  })
  test('the photo missing on the phone is said in words, never as a code, and without „Erneut versuchen“: it can’t help', () => {
    assert.match(hook, /return isLost\(l\) \? t\('receipts\.lostOne'\)/)
    assert.match(hook, /onRetry: isLost\(openLocal\) \? undefined : /)
    assert.match(read('ReceiptSheet.tsx'), /signIn \?\? \(onRetry && <Button /)
    assert.match(page, /\{error && !signedOut && !isLost\(l\) && <Button /)
    // The arrow is there instead: its form has „Verwerfen“
    assert.match(page, /\{\(!error \|\| isLost\(l\)\) && more\}/)
    // On the dashboard it has a line of its own (dashboard-line.ts `lostOne`), the button is another's
    assert.match(read('DashboardReceipts.tsx'), /\{here\?\.say === 'failed' && <Button /)
    assert.match(read('DashboardReceipts.tsx'), /here\.say === 'failed' \|\| here\.say === 'lostOne' \? ERROR : WARN/)
  })
  test('one that can’t be read right now is not opened: an entry could be overwritten unseen', () => {
    const at = page.indexOf('if (r.item?.load_failed) return')
    assert.ok(at > 0 && at < page.indexOf('onClick={() => open(r.path, r.item)}'))
  })
})

describe('ReceiptSheet', () => {
  const sheet = read('ReceiptSheet.tsx').replace(/^\s*\/\/.*$/gm, '')
  test('„Verwerfen“ is asked in the form itself: no second dialog over the first, and Escape closes the question first', () => {
    assert.doesNotMatch(sheet, /<ConfirmDialog|useConfirm/)
    assert.equal(count(sheet, '<Dialog'), 1)
    assert.match(sheet, /const back = \(\) => \(asking \? setAsking\(false\) : onClose\(\)\)/)
    assert.match(sheet, /onDiscard=\{\(\) => setAsking\(true\)\}/)
  })
  test('its debit has a Beleg, is skipped or booked: the line is named with the way there, and to choose is only what may be meant instead', () => {
    assert.match(sheet, /const FULL: readonly RowHint\[\] = \[\.\.\.CANT_TAKE, 'maybe_booked'\]/)
    assert.deepEqual(CANT_TAKE, ['booked', 'has_beleg', 'skipped'])
    assert.match(sheet, /const full = FULL\.includes\(hint\) \? known\(lineIds\) : null\n\s+const choices = known\(full \? near : lineIds\)/)
    assert.match(sheet, /\{full\?\.map\(id => <p [^>]*>\{lines\[id\]\.label\}<\/p>\)\}\s+\{full && <Link href="\/bank"/)
  })
  test('no line is chosen while a change is only on this device', () => {
    assert.equal(count(sheet, 'disabled={busy || changed}'), 2)
  })
})

describe('what waits on the phone', () => {
  const store = readFileSync(join(import.meta.dirname, '..', 'photo-store.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  test('stored means on the disk: a step is done when its transaction is, and that one is strict', () => {
    assert.match(store, /\{ durability: 'strict' \}/)
    assert.match(store, /tx\.oncomplete = \(\) => ok\(out\)/)
    assert.equal(count(store, 'ok(out)'), 1)
  })
  test('an open form’s words are written without waiting for an answer: the page may be ending', () => {
    assert.match(store, /jots\.put\(jot\); jots\.transaction\.commit\?\.\(\)/)
  })
  test('a store that stays silent holds up nothing for good', () => {
    assert.match(store, /await limit\(open\(\), OPEN_MS\)/)
    assert.match(store, /\}\), STEP_MS\)/)
  })
  test('it goes up on every page of Mado; its code comes only when something waits, never for a desktop’s dashboard', () => {
    const waiting = read('PhotosWaiting.tsx').replace(/^\s*\/\/.*$/gm, '')
    assert.match(waiting, /if \(path === '\/dashboard' && window\.matchMedia\('\(min-width: 48rem\)'\)\.matches\) return/)
    assert.match(waiting, /if \(!waits\(\)\) return\s+import\('\.\/requests'\)\.then\(m => \{ m\.speak\(t\); return m\.wakePhotos\(\) \}\)/)
    assert.doesNotMatch(waiting, /from '\.\/(?:requests|saves|useReceipts)'/)
    // At the start, and again whenever the owner is back
    assert.match(waiting, /\n\s+wake\(\)\n\s+return onReturn\(wake\)\n/)
    assert.match(readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', '(app)', 'layout.tsx'), 'utf8'), /<PhotosWaiting \/>/)
  })
  test('renewing the session has a limit, and no other request gets it', () => {
    const client = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'client.ts'), 'utf8')
    assert.match(client, /String\(input\)\.includes\('\/auth\/v1\/token\?grant_type=refresh_token'\) \? \{ \.\.\.init, signal: AbortSignal\.timeout\(RENEW_MS\) \} : init\)/)
    assert.match(client, /global: \{ fetch: limited \}/)
    // auth-js asks once more only if less than 30 s went by
    const ms = Number(client.match(/const RENEW_MS = ([\d_]+)\n/)![1].replaceAll('_', ''))
    assert.ok(ms >= 20_000 && ms < 30_000, `${ms}`)
  })
})
