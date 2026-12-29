// What the owner reads when something fails is worded by Mado, not by the server behind it, and a short message names
// what it is about. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { uploadErrorMessage } from '@/lib/api-errors'
import { bookamatMessage } from '@/lib/bookamat'
import { makeT } from '@/lib/i18n'

const src = join(import.meta.dirname, '..', '..')
const pages = ['app', 'components'].flatMap(dir => readdirSync(join(src, dir), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx')).map(f => join(dir, f)))

test('Bookamat is down and answers with a web page: its title, never its HTML', () => {
  assert.equal(bookamatMessage('<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><center><h1>502 Bad Gateway</h1></center></body></html>'), '502 Bad Gateway')
  for (const page of ['<!DOCTYPE html><html><body>down</body></html>', '<title> </title>', '']) assert.equal(bookamatMessage(page), 'Bookamat request failed')
  // What it says about a booking stays word for word
  assert.equal(bookamatMessage('{"non_field_errors":["Betrag < 0 ist nicht erlaubt.","Datum fehlt."]}'), 'Betrag < 0 ist nicht erlaubt. Datum fehlt.')
  assert.equal(bookamatMessage(' Betrag <b> fehlt '), 'Betrag <b> fehlt')
})

test('an upload that got no answer is told as no connection, a storage that is down as that, a refusal in its own words', () => {
  const t = makeT('de')
  assert.equal(uploadErrorMessage(t, { name: 'StorageUnknownError', message: 'Failed to fetch' }), t('messages.network'))
  for (const status of [500, 502, 504]) assert.equal(uploadErrorMessage(t, { name: 'StorageApiError', message: 'Bad Gateway', status }), t('messages.api.server_error'))
  // The storage's own failures come as a 400, with the real status in the body only
  const readOnly = { name: 'StorageApiError', message: 'The database is currently in read-only mode. Please try again later.', status: 400, statusCode: '503' }
  assert.equal(uploadErrorMessage(t, readOnly), t('messages.api.server_error'))
  assert.equal(uploadErrorMessage(t, { name: 'StorageApiError', message: 'The object exceeded the maximum allowed size', status: 413 }), 'The object exceeded the maximum allowed size')
  for (const file of ['ExpenseLines', 'ReceiptDrop']) {
    const source = readFileSync(join(src, 'components/bank', `${file}.tsx`), 'utf8')
    assert.match(source, /expenses\.receiptFailed', \{ error: uploadErrorMessage\(t, error\) \}/, file)
    assert.doesNotMatch(source, /receiptFailed', \{ error: error\.message/, file)
  }
})

test('no page shows the database’s own text', () => {
  assert.ok(pages.length > 150)
  for (const file of pages) assert.doesNotMatch(readFileSync(join(src, file), 'utf8'), /toast\.error\((error|\w+Error)\.message\)/, file)
})

test('a save that failed is told with its reason where Mado knows it: without a session „Neu anmelden“, not only that it failed', () => {
  // `if (error) toast.error(t('…'))` had the reason and kept it to itself
  const silent: string[] = []
  for (const file of pages) {
    const text = readFileSync(join(src, file), 'utf8')
    // What the Auth server answers has words of its own
    if (text.includes('.auth.')) continue
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node) && /^((copy\.)?error|\w+Error)\b|^!result\.ok$/.test(node.expression.getText())) {
        const then = ts.isBlock(node.thenStatement) ? [...node.thenStatement.statements] : [node.thenStatement]
        if (then.some(line => /^toast\.error\((?![^]*rror(Message)?\(t, )/.test(line.getText()))) silent.push(`${file}: ${node.getText()}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX))
  }
  assert.deepEqual(silent, [])
})

test('without a connection every button that sends something becomes usable again', () => {
  // A request that is neither caught on the spot nor sent from within a try leaves its button „Wird erstellt …“ for good
  const open: string[] = []
  for (const file of pages) {
    const source = ts.createSourceFile(file, readFileSync(join(src, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText() === 'fetch' && !answered(node)) open.push(file)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  // postJson: its callers catch
  assert.deepEqual(open, ['components/forms/DocumentBuilder.tsx'])
})

function answered(request: ts.Node): boolean {
  for (let node = request; node.parent; node = node.parent) {
    const { parent } = node
    if (ts.isTryStatement(parent) && parent.tryBlock === node && parent.catchClause) return true
    if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'catch') return true
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'then' && parent.arguments.length > 1) return true
  }
  return false
}

test('a settings card says what was saved by its own name, and the link to a file in Drive is „öffnen“', () => {
  for (const lang of ['de', 'en'] as const) {
    const t = makeT(lang)
    assert.ok(t('settings.company.saved').startsWith(t('settings.company.title')))
    assert.ok(t('settings.address.saved').startsWith(t('settings.address.title')))
  }
  assert.deepEqual([makeT('de')('common.open'), makeT('en')('common.open')], ['öffnen', 'open'])
})

// „mit einer Storno-Gutschrift stornieren“ stood on issued quotes and credit notes too, and on what was cancelled already
test('an issued document says how it is corrected: an invoice by a Storno, a quote by a new one, a credit note and a cancelled one not at all', () => {
  const builder = readFileSync(join(src, 'components/forms/DocumentBuilder.tsx'), 'utf8')
  assert.match(builder, /\{type !== 'credit_note' && doc\.status !== 'cancelled' && <> \{t\(`builder\.issuedCorrect\.\$\{type\}`\)\}<\/>\}/)
  for (const lang of ['de', 'en'] as const) {
    const t = makeT(lang)
    assert.doesNotMatch(t('builder.issuedWarningBody'), /[Ss]torn|cancel/)
    assert.match(t('builder.issuedCorrect.invoice'), /Storno/)
    assert.doesNotMatch(t('builder.issuedCorrect.quote'), /[Ss]torn|cancel/)
  }
})
