// The photo iOS lost with the page, and what the two buttons for receipts are made of.
import { beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const store = new Map<string, string>()
let blocked = false
const events = new EventTarget()
Object.assign(globalThis, { window: Object.assign(events, { localStorage: {
  getItem: (k: string) => { if (blocked) throw new Error('SecurityError'); return store.get(k) ?? null },
  setItem: (k: string, v: string) => { if (blocked) throw new Error('QuotaExceededError'); store.set(k, v) },
  removeItem: (k: string) => { if (blocked) throw new Error('SecurityError'); store.delete(k) },
} }) })
const { MARK_MS, cameraMark, photoLost } = await import('@/components/receipts/camera-mark')
const other = (at = Date.now()) => store.set('mado-camera', JSON.stringify({ page: 'other', at, from: 'camera' }))
const mark = () => store.get('mado-camera') ?? null

describe('the mark of a photo on its way', () => {
  beforeEach(() => { store.clear(); blocked = false; cameraMark.closed() })
  test('this page’s own is no lost photo; the next page’s is', () => {
    cameraMark.set('library')
    assert.equal(cameraMark.lost(), null)
    assert.deepEqual(photoLost(mark(), 'the next page', Date.now())?.from, 'library')
  })
  test('a week old it says nothing, nor does one that can’t be read', () => {
    other(Date.now() - MARK_MS)
    assert.equal(cameraMark.lost(), null)
    for (const raw of ['', '{', 'null', '[]', '{"page":1,"at":2}']) assert.equal(photoLost(raw, 'x', 3), null, raw)
  })
  test('the camera closed: `cancel` takes it off, and so does the next tap', () => {
    cameraMark.set('camera')
    window.dispatchEvent(new Event('pointerdown'))
    assert.equal(mark(), null)
  })
  test('once a photo came, a tap no longer takes it off: only what makes the photo safe does', () => {
    cameraMark.set('camera')
    const visit = cameraMark.arrived()
    window.dispatchEvent(new Event('pointerdown'))
    assert.ok(mark())
    cameraMark.safe(visit)
    assert.equal(mark(), null)
  })
  test('two photos one after the other: each keeps its own mark until it is safe', () => {
    cameraMark.set('camera'); const one = cameraMark.arrived()
    cameraMark.set('camera'); cameraMark.safe(one)
    assert.ok(mark(), 'the camera is open for the second')
    const two = cameraMark.arrived()
    cameraMark.set('camera'); cameraMark.closed()
    assert.ok(mark(), 'the third was closed, the second is not safe yet')
    cameraMark.safe(two)
    assert.equal(mark(), null)
  })
  test('another page’s mark stays until ✕ or until the camera is opened again, even if it is closed without a photo', () => {
    other()
    cameraMark.closed()
    assert.ok(cameraMark.lost())
    cameraMark.dismiss()
    assert.equal(mark(), null)
    other()
    cameraMark.set('camera'); cameraMark.closed()
    assert.equal(mark(), null)
  })
  test('another tab’s mark taken off there is no longer said here', () => {
    let told = 0
    const off = cameraMark.subscribe(() => { told++ })
    window.dispatchEvent(new Event('storage'))
    assert.equal(told, 1)
    off()
    window.dispatchEvent(new Event('storage'))
    assert.equal(told, 1)
  })
  test('without storage nothing is said and nothing breaks', () => {
    blocked = true
    cameraMark.set('camera'); cameraMark.closed(); cameraMark.dismiss()
    assert.equal(cameraMark.lost(), null)
  })
})

const src = (...p: string[]) => readFileSync(join(import.meta.dirname, '..', '..', '..', ...p), 'utf8').replace(/^\s*\/\/.*$/gm, '')
describe('the two buttons', () => {
  const code = src('components', 'receipts', 'ReceiptCamera.tsx')
  test('the camera’s input opens the camera, the other takes several; both ask iOS for a JPEG', () => {
    assert.equal(code.split('type="file"').length - 1, 1)
    assert.match(code, /from === 'camera' \? \{ capture: 'environment' as const \} : \{ multiple: true \}/)
    assert.match(code, /accept="image\/jpeg,image\/png"/)
    assert.doesNotMatch(code, /heic|image\/\*/)
  })
  test('the inputs are never taken out of the page: hidden is a class of its own, not a reason not to render', () => {
    assert.match(code, /<div hidden=\{hidden\}/)
    assert.doesNotMatch(code, /if \(hidden|hidden &&|hidden \?/)
    assert.match(src('components', 'receipts', 'ReceiptsPage.tsx'), /\n\s+<ReceiptCamera onTake=\{\w+\} hidden=\{signedOut\} \/>/)
  })
  test('a wide screen shows one of them, „Foto hinzufügen“', () => {
    assert.match(code, /className: `\$\{BUTTON\} flex-auto md:hidden` \}\)\}>[^\n]*\{input\('camera'\)\}/)
    assert.match(code, /<span className="hidden md:inline">\{t\('receipts\.add'\)\}<\/span>\{input\('library'\)\}/)
    // Its colours below 48rem, hover and dark ones among them, stay below: they would win over the wide screen's
    const second = code.match(/const SECOND = '([^']+)'/)![1].split(' ')
    for (const cls of second) assert.match(cls, /^(?:dark:)?max-md:/, cls)
  })
  test('the mark goes only once the photo is safe', () => {
    assert.match(code, /void onTake\(files, from\)\.then\(\(\) => cameraMark\.safe\(visit\)\)/)
    assert.match(code, /addEventListener\('cancel', cameraMark\.closed\)/)
  })
  test('of more than 30 photos none is taken; a single one opens its form; they count as safe once stored', () => {
    const hook = src('components', 'receipts', 'useReceipts.tsx')
    const take = hook.slice(hook.indexOf('async function take('), hook.indexOf('const twice = '))
    assert.match(take, /^async function take\([^\n]*\n\s+if \(files\.length > DROP_MAX_FILES\) return void toast\.error\(t\('expenses\.drop\.tooMany', \{ max: DROP_MAX_FILES \}\)/)
    assert.match(take, /if \(paths\.length === 1\) open\(paths\[0\], null\)/)
    // One with nothing in it is made up for by one taken later, never by another of the same choice
    assert.match(take, /const since = new Date\(\)\.toISOString\(\)\s+await Promise\.all\(paths\.map\(async path => \{\s+if \(await held\(path, since\) /)
    assert.ok(take.indexOf('photos.add(') < take.indexOf('const since = '))
    assert.match(hook, /const held = [\s\S]{0,140}const missing = !!l && !l\.safe\s+if \(missing && !\(isLost\(l\) && photos\.view\(\)\.some\(o => o\.safe && o\.takenAt! > since\)\)\) return\n/)
    // … and then it is let go: „Foto fehlt — bitte nochmals hinzufügen“ is done. Not with something entered for it
    assert.match(hook, /off\(\)\s+done\(missing\)/)
    assert.match(take, /if \(await held\(path, since\) && !photos\.find\(path\)\?\.unsent\) void photos\.drop\(path\)\n/)
  })
  test('✕ is 44 px, the buttons 48; where both don’t fit in one row (320 px) there are two', () => {
    assert.match(code, /<div className="flex flex-wrap gap-2">\s+<label /)
    assert.match(code, /const BUTTON = 'h-12 /)
    assert.match(code, /aria-label=\{t\('common\.close'\)\} className="flex size-11 /)
  })
  test('what is said of a photo stands under the buttons: they stay where they are when it comes and goes', () => {
    assert.ok(code.indexOf("t('receipts.camera')") < code.indexOf('{lost && ('))
    assert.equal(code.split('{lost && (').length - 1, 1)
  })
  test('the dashboard’s placeholder has the same words in the same rows, so the camera does not move when the page comes', () => {
    const [grey, real] = [src('app', '(app)', 'dashboard', 'loading.tsx'), src('app', '(app)', 'dashboard', 'page.tsx')]
    for (const [text, there] of [["t('dashboard.title')", real], ["t('dashboard.newQuote')", real], ["t('dashboard.newInvoice')", real], ["t('receipts.camera')", code], ["t('receipts.library')", code]]) {
      assert.ok(grey.includes(`{${text}}`), text)
      assert.ok(there.includes(`{${text}}`), text)
    }
    for (const row of ['flex items-center justify-between gap-3 flex-wrap', 'text-2xl font-semibold']) for (const s of [grey, real]) assert.ok(s.includes(row), row)
    assert.ok(grey.includes('<div className="flex flex-wrap gap-2">'))
    assert.equal(grey.split('`h-12 flex-auto gap-2 px-4 text-base ${GREY}`').length - 1, 2)
    assert.match(code, /const BUTTON = 'h-12 cursor-pointer gap-2 px-4 text-base /)
  })
  test('a photo taken before the dashboard’s part has come: „Beleg behalten“, with a sign that something is under way', () => {
    assert.match(src('components', 'receipts', 'DashboardCamera.tsx'), /\{came > 0 && !Part && !failed && <p role="status" [^\n]*<Loader2 [^\n]*\{t\('receipts\.keep'\)\}<\/p>\}/)
  })
})
