// The buttons under a document that prepare a file (PDF, Drive, email, preview). Nothing showed that one was on its
// way, so a second tap downloaded, stored or opened it twice. Now the first one runs alone, and its button shows it.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ANSWER_MS, buttonLock } from '../utils/button-lock'
import { requestErrorMessage } from '../api-errors'
import { fetchIssuedPdf } from '../issued-pdf'
import type { TFn } from '../i18n'

// A lock, what its buttons show, and work that ends when told to
function world() {
  const shown: (string | null)[] = []
  const lock = buttonLock<string>(what => { shown.push(what) })
  const ends: { ok: () => void; no: (e: Error) => void }[] = []
  const work = () => new Promise<void>((ok, no) => { ends.push({ ok, no }) })
  return { shown, lock, ends, work }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('a second tap while the file is prepared does nothing, the next one does', async () => {
  const { shown, lock, ends, work } = world()
  const first = lock('pdf', work)
  assert.deepEqual(shown, ['pdf'], 'shown at once, before anything is awaited')
  await lock('pdf', work)
  await lock('drive', work)
  assert.deepEqual([ends.length, shown], [1, ['pdf']])
  ends[0].ok()
  await first
  assert.deepEqual(shown, ['pdf', null])
  void lock('drive', work)
  assert.deepEqual([ends.length, shown], [2, ['pdf', null, 'drive']])
  ends[1].ok()
  await settle()
})

test('work that fails gives the buttons back too, and its error on', async () => {
  const { shown, lock, ends, work } = world()
  const first = lock('email', work)
  ends[0].no(new Error('no'))
  await assert.rejects(first, /^Error: no$/)
  assert.deepEqual(shown, ['email', null])
})

test('a request that is never answered gives them back after a while, said once', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { shown, lock, ends, work } = world()
  let late = 0
  const first = lock('preview', work, () => { late++ })
  t.mock.timers.tick(ANSWER_MS - 1)
  await settle()
  assert.deepEqual([shown, late], [['preview'], 0])
  t.mock.timers.tick(1)
  await first
  assert.deepEqual([shown, late], [['preview', null], 1])
  // The first ends after all while the next one runs: that one stays alone
  void lock('preview', work, () => { late++ })
  ends[0].ok()
  await settle()
  await lock('preview', work)
  assert.deepEqual([ends.length, shown], [2, ['preview', null, 'preview']])
  ends[1].ok()
  await settle()
  t.mock.timers.tick(ANSWER_MS)
  assert.deepEqual([shown.at(-1), late], [null, 1], 'one that ended in time says nothing later')
})

// An email without Gmail waits for the client's link and then for the PDF: each in time, both together too late. What
// went on unseen handed over its file beside the one of the next tap.
test('the limit is one for the whole tap: what it started ends with it', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { lock } = world()
  const signals: AbortSignal[] = []
  const files: number[] = []
  const answer = (signal: AbortSignal) => new Promise<void>((ok, no) => { setTimeout(ok, 40_000); signal.addEventListener('abort', () => no(signal.reason)) })
  const tap = () => lock('email', async signal => {
    const n = signals.push(signal)
    try { for (const wait of [answer, answer]) await wait(signal) } catch { return }
    files.push(n)
  })
  const first = tap()
  for (const ms of [40_000, 30_000]) { t.mock.timers.tick(ms); await settle() }
  await first
  assert.deepEqual([signals[0].aborted, (signals[0].reason as DOMException).name], [true, 'TimeoutError'])
  const second = tap()
  for (const ms of [40_000, 20_000]) { t.mock.timers.tick(ms); await settle() }
  assert.deepEqual([signals.length, signals[1].aborted, files], [2, false, []], 'the second tap has its own')
  t.mock.timers.tick(ANSWER_MS)
  await second
  assert.deepEqual(files, [])
})

test('the stored PDF is waited for no longer than the lock, and said as no connection', async (t: TestContext) => {
  const words = ((key: string) => key) as unknown as TFn
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => { init?.signal?.throwIfAborted(); return new Response('%PDF-1.4') })
  // By either name, as the browsers have it
  for (const name of ['TimeoutError', 'AbortError']) {
    const err = await fetchIssuedPdf('d1', words, AbortSignal.abort(new DOMException('', name))).then(() => null, (e: unknown) => e)
    assert.equal(requestErrorMessage(words, err), 'messages.network', name)
  }
  assert.equal((await fetchIssuedPdf('d1', words, new AbortController().signal)).size, 8)
  // As before: no connection at all, and an answer that is no JSON
  assert.deepEqual([requestErrorMessage(words, new TypeError('Failed to fetch')), requestErrorMessage(words, new SyntaxError('Unexpected token'))], ['messages.network', 'messages.generic'])
})

const code = (f: string) => readFileSync(join(import.meta.dirname, '../../components/forms', f), 'utf8')
const editor = code('DocumentBuilder.tsx')

test('every button that prepares a file goes through the lock', () => {
  assert.match(editor, /const issued = await issueDocument\(overrides\)\s+if \(!issued\) return[^]{0,250}await prepare\(what, signal => action\(issued, signal\)\)/)
  for (const what of ['pdf', 'drive', 'email']) assert.ok(editor.includes(`withIssued('${what}', async (issued, signal) =>`), what)
  assert.ok(editor.includes("withIssued('issue', async issued =>"))
  // The copy that follows an email, and the preview
  assert.match(editor, /void prepare\('drive', signal => saveIssuedToDrive\(gmailPreview\.documentId, signal\)\)/)
  assert.match(editor, /preview\(true, downloadPdf, /)
  assert.equal((editor.match(/\b(?:saveIssuedToDrive|downloadPdf)\(/g) ?? []).length, 4, 'where they are written, and the two uploads above')
  // Each tool shows its own, and none but the preview can be started meanwhile
  assert.match(editor, /<ActionBar\s+saving=\{locked\}\s+preparing=\{preparing\}/)
  assert.equal((editor.match(/disabled=\{locked\}/g) ?? []).length, 2)
  const bar = code('builder/ActionBar.tsx'), tools = bar.match(/<Tool\b[^]*?\/>/g) ?? []
  assert.deepEqual(tools.map(tool => /busy=\{([^}]+)\}/.exec(tool)?.[1]), ['previewing', "preparing === 'pdf'", "preparing === 'drive'", "preparing === 'email'"])
  assert.deepEqual(tools.map(tool => tool.includes('disabled={saving}')), [false, true, true, true])
  assert.match(bar, /const Icon = busy \? Loader2 : icon[^]*onClick=\{busy \? undefined : onClick\}\s+disabled=\{disabled && !busy\}/)
  // Both run on the tap, after the field of a missing client is marked
  assert.match(editor, /const needsClient = \(action: \(\) => void\) => \{ if \(!client\) setClientTried\(true\); action\(\) \}/)
  assert.match(editor, /onPreview=\{\(\) => needsClient\(\(\) => void preview\(true, downloadPdf,/)
  assert.match(editor, /onEmail=\{\(\) => needsClient\(settings\.gmail_connected \? sendViaGmail : openInEmail\)\}/)
  // Building the preview holds up the page: drawn first, or it never shows
  assert.match(editor, /await new Promise\(drawn => setTimeout\(drawn, 30\)\)\s+const result = await buildPdfBlob\(/)
})

test('each request of theirs ends with the limit, and a preview that comes later opens nothing', () => {
  assert.match(editor, /method: 'POST',\s+signal,/)
  assert.match(editor, /postJson<\{ token: string \}>\(`\/api\/documents\/\$\{issued\.id\}\/share`, signal\)/)
  assert.match(editor, /\/drive-pdf`, \{ method: 'POST', signal \}\)/)
  assert.match(editor, /fetchIssuedPdf\(issued\.id, t, signal\)/)
  assert.match(editor, /async function downloadPdf\(signal: AbortSignal\) \{[^]*?if \(signal\.aborted\) return\s+const url = URL\.createObjectURL/)
})

test('issuing, the archive copy and an e-invoice end with it as well: they lock the buttons, or their dialog, on their own', () => {
  assert.equal((editor.match(/\/(?:issue|snapshot)`, \{ method: 'POST', signal: AbortSignal\.timeout\(ANSWER_MS\) \}/g) ?? []).length, 2)
  assert.match(code('../layout/EInvoiceButton.tsx'), /\/einvoice\?format=\$\{format\}`, \{ signal: AbortSignal\.timeout\(ANSWER_MS\) \}/)
})

test('so does every request of the share dialog and of the status menu: it locks its dialog, the way out too', () => {
  for (const [file, requests] of [['ShareLinkButton', 3], ['DocumentStatusBar', 4]] as const) {
    const source = code(`../layout/${file}.tsx`)
    assert.equal(source.match(/\bfetch\(/g)?.length, requests, file)
    assert.equal(source.match(/signal: AbortSignal\.timeout\(ANSWER_MS\)/g)?.length, requests, file)
  }
})

// Until the refreshed page is there, the editor still holds the draft: a tap on „Drive“ after „PDF“ asked once more
// whether to issue the invoice, and confirming wrote today's date onto one issued with an earlier one.
test('what was issued here counts as issued at once, before the refreshed page says so', () => {
  assert.match(editor, /const before = doc\?\.number \? \{ number: doc\.number, id: doc\.id \} : issuedRef\.current\s+if \(before\) return \{ \.\.\.before, isNew: !doc, driveArchived: false, driveFailed: false \}/)
  assert.match(editor, /const result = data as IssueResponse[^]{0,80}issuedRef\.current = \{ number: result\.number, id \}/)
  assert.match(editor, /if \(doc\?\.number \|\| issuedRef\.current\) \{ void run\(null\); return \}/)
})

// An old draft was issued with its own date and only the answer got lost: the second dialog proposes today's again. The row,
// the email and the booking took it, the stored PDF kept the old one.
test('issued by a try whose answer got lost, a document keeps the date of its stored PDF', () => {
  assert.match(editor, /if \(overrides\) \{[^]{0,150}docIdRef\.current \? await supabase\.from\('documents'\)\.select\('number'\)[^\n]*\n\s+if \(stored\?\.error\) \{[^\n]*return null \}\s+if \(!stored\?\.data\?\.number\) editor\.applyOverrides\(overrides\)\s+\}\s+let id: string\s+try \{\s+id = await editor\.persist\(formRef\.current, 'issue'\)/)
  assert.equal(editor.match(/applyOverrides\(overrides\)/g)?.length, 1)
  const menu = code('../layout/DocumentStatusBar.tsx')
  assert.match(menu, /const stored = prep\.staleDate && useToday \? await supabase\.from\('documents'\)\.select\('number'\)[^\n]*\n\s+if \(stored\?\.error\) \{[^\n]*return \}\s+if \(stored && !stored\.data\?\.number\) \{[^]{0,250}applyIssueDateInEditor\(/)
  assert.equal(menu.match(/applyIssueDateInEditor\(/g)?.length, 1)
})

// Next answers a refresh that finds no connection with a full page load: the browser's error page took the place of the
// editor, and of the words that there is no connection. The page stays, still a draft to look at: it says that it is one no more.
test('the page does not load anew when the server was not reached, and says when the draft was issued', () => {
  const body = (name: string) => new RegExp(`function ${name}\\([^]*?\\n {2}\\}\\n`).exec(editor)?.[0] ?? ''
  assert.match(body('afterIssue'), /reached = true\) \{\s+if \(!reached\) \{ if \(!doc\?\.number\) toast\.success\(t\('builder\.issued', \{ number: issued\.number \}\)\) \}\s+else if \(issued\.isNew\) router\.replace\([^\n]*\n\s+else router\.refresh\(\)/)
  assert.match(body('issuedPdf'), /const unreached = e instanceof TypeError \|\| e instanceof DOMException[^]*return unreached \? undefined : null/)
  assert.match(body('saveIssuedToDrive'), /if \(!res\) \{[^\n]*return false \}[^]*\n {4}return true\n/)
  for (const [name, reached] of [['savePdf', 'blob !== undefined'], ['openInEmail', 'blob !== undefined'], ['saveToDrive', 'issued.driveArchived || issued.driveFailed || await saveIssuedToDrive(issued.id, signal)']]) {
    assert.ok(body(name).includes(`afterIssue(issued, ${reached})`), name)
  }
  // The Gmail dialog closes after a send without an answer too
  assert.match(body('closeGmailPreview'), /afterIssue\(\{ number: doc\?\.number \?\? issuedRef\.current\?\.number \?\? '', id, isNew: !!newDocId \}, navigator\.onLine\)/)
})
