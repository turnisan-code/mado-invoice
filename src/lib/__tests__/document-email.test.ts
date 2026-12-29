// A document sent by email from its page: through Gmail the PDF goes with it, through the mail program it is only
// downloaded, as a mail link carries no attachment. Nothing said so, and an invoice could go out without its PDF.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeT } from '../i18n'

const code = (file: string) => readFileSync(join(import.meta.dirname, '../../components/forms', file), 'utf8')

test('the mail program opens with the word that the PDF must be attached by hand', () => {
  const send = /function openInEmail\(\) \{([^]*?)\n {2}\}\n/.exec(code('DocumentBuilder.tsx'))?.[1] ?? ''
  const at = [/if \(!content \|\| !blob\) \{[^}]*return \}/, /triggerDownload\(blob, filename\)/, /toast\.info\(t\('builder\.attachByHand', \{ filename \}\)/, /mailto:/].map(step => send.search(step))
  assert.ok(at[0] > 0, 'nothing of it without the PDF')
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'the file, the word with its name, then the mail program')
  // In the words of the reminder dialog
  for (const [lang, words] of [['de', /im E-Mail-Programm anhängen/], ['en', /attach .* in your email app/]] as const) {
    const t = makeT(lang)
    assert.match(t('dunning.noGmail'), words)
    assert.match(t('builder.attachByHand', { filename: 'RE-2026-0007.pdf' }), words)
    assert.match(t('builder.attachByHand', { filename: 'RE-2026-0007.pdf' }), /^RE-2026-0007\.pdf /)
  }
})

test('the PDF named in the Gmail dialog opens for a last look: the one that is sent', () => {
  const dialog = code('builder/GmailDialog.tsx')
  assert.match(dialog, /\{t\('builder\.pdfAttached'\)\}\{' '\}\s*<a href=\{`\/api\/documents\/\$\{preview\.documentId\}\/pdf`\} target="_blank" rel="noopener"[^>]*>\{preview\.filename\}<\/a>/)
  assert.match(dialog, /documentId: preview\.documentId,/, 'the document the server is given')
  for (const lang of ['de', 'en'] as const) assert.match(makeT(lang)('builder.pdfAttached'), /^PDF .+:$/)
  // A draft is issued first, so the dialog never names a PDF that does not exist yet
  const [before, ...opens] = code('DocumentBuilder.tsx').split('setGmailPreview({')
  assert.equal(opens.length, 1)
  assert.match(before.slice(before.lastIndexOf('function ')), /^function sendViaGmail\(\) \{[^]*withIssued\('email', async \(issued, signal\) => \{[^]*$/)
})
