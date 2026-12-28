// What the owner reads when something fails is worded by Mado, not by the server behind it, and a short message names
// what it is about. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { uploadErrorMessage } from '@/lib/api-errors'
import { bookamatMessage } from '@/lib/bookamat'
import { makeT } from '@/lib/i18n'

const src = join(import.meta.dirname, '..', '..')

test('Bookamat is down and answers with a web page: its title, never its HTML', () => {
  assert.equal(bookamatMessage('<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><center><h1>502 Bad Gateway</h1></center></body></html>'), '502 Bad Gateway')
  for (const page of ['<!DOCTYPE html><html><body>down</body></html>', '<title> </title>', '']) assert.equal(bookamatMessage(page), 'Bookamat request failed')
  // What it says about a booking stays word for word
  assert.equal(bookamatMessage('{"non_field_errors":["Betrag < 0 ist nicht erlaubt.","Datum fehlt."]}'), 'Betrag < 0 ist nicht erlaubt. Datum fehlt.')
  assert.equal(bookamatMessage(' Betrag <b> fehlt '), 'Betrag <b> fehlt')
})

test('an upload that got no answer is told as no connection, a refusal in the words of the storage', () => {
  const t = makeT('de')
  assert.equal(uploadErrorMessage(t, { name: 'StorageUnknownError', message: 'Failed to fetch' }), t('messages.network'))
  assert.equal(uploadErrorMessage(t, { name: 'StorageApiError', message: 'The object exceeded the maximum allowed size' }), 'The object exceeded the maximum allowed size')
  for (const file of ['ExpenseLines', 'ReceiptDrop']) {
    const source = readFileSync(join(src, 'components/bank', `${file}.tsx`), 'utf8')
    assert.match(source, /expenses\.receiptFailed', \{ error: uploadErrorMessage\(t, error\) \}/, file)
    assert.doesNotMatch(source, /receiptFailed', \{ error: error\.message/, file)
  }
})

test('no page shows the database’s own text', () => {
  const pages = readdirSync(join(src, 'components'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.tsx'))
  assert.ok(pages.length > 100)
  for (const file of pages) assert.doesNotMatch(readFileSync(join(src, 'components', file), 'utf8'), /toast\.error\((error|\w+Error)\.message\)/, file)
})

test('a settings card says what was saved by its own name, and the link to a file in Drive is „öffnen“', () => {
  for (const lang of ['de', 'en'] as const) {
    const t = makeT(lang)
    assert.ok(t('settings.company.saved').startsWith(t('settings.company.title')))
    assert.ok(t('settings.address.saved').startsWith(t('settings.address.title')))
  }
  assert.deepEqual([makeT('de')('common.open'), makeT('en')('common.open')], ['öffnen', 'open'])
})
