// The PDFs print in Noto Sans. A sign the font lacks came out as another letter („Wien → Graz“ as „Wien ’ Graz“) or not at
// all, on an invoice nobody can correct any more. So the font files decide what is printed as typed; every other sign is
// spelled, left out (a picture) or shown as �, and unprintableSigns() names it before issuing. Made-up data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ReactElement } from 'react'
import { Document, Font, Page, Text as RendererText, renderToBuffer } from '@react-pdf/renderer'
import { extractText, getDocumentProxy } from 'unpdf'
import { PDF_FONT_FAMILY, preparePdfFonts, registerPdfFonts } from '@/components/pdf/fonts'
import { Text } from '@/components/pdf/text'
import { FONT_SIGNS, printable, unprintableSigns } from '@/lib/pdf/printable'

registerPdfFonts(join(process.cwd(), 'public', 'fonts'))
await preparePdfFonts()
// What the renderer asks each face of the font
const faces = ([[400, 'normal'], [700, 'normal'], [400, 'italic']] as const)
  .map(([fontWeight, fontStyle]) => Font.getFont({ fontFamily: PDF_FONT_FAMILY, fontWeight, fontStyle }).data as unknown as { hasGlyphForCodePoint(code: number): boolean })
const inFont = (code: number) => faces.every(face => face.hasGlyphForCodePoint(code))

function check(cases: [typed: string, printed: string][]) {
  for (const [typed, printed] of cases) assert.equal(printable(typed), printed)
}

test('the list is what all three font files have, and each of these signs is printed as typed', () => {
  const ranges: [number, number][] = []
  for (let code = 0; code <= 0xffff; code++) {
    if (!inFont(code)) continue
    const last = ranges.at(-1)
    if (last?.[1] === code - 1) last[1] = code
    else ranges.push([code, code])
  }
  const hex = (code: number) => `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`
  // After a change of the font files the list to put into printable.ts is the expected one here.
  assert.equal(FONT_SIGNS, ranges.map(([from, to]) => from === to ? hex(from) : `${hex(from)}-${hex(to)}`).join(''))
  const all = ranges.map(([from, to]) => String.fromCharCode(...Array.from({ length: to - from + 1 }, (_, i) => from + i))).join('\n')
  assert.equal(printable(all), all)
})

test('whatever is typed, only signs of the font are printed', () => {
  for (let code = 0; code <= 0x1ffff; code++) {
    const printed = printable(`a ${String.fromCodePoint(code)} b`)
    for (const sign of printed) if (sign !== '\n' && !inFont(sign.codePointAt(0)!)) assert.fail(`U+${code.toString(16)}: ${JSON.stringify(printed)}`)
  }
})

test('a sign with a plain spelling is spelled', () => check([
  ['Wien → Graz', 'Wien -> Graz'],
  ['≤ 3 Stunden, ≥ 1, ≠ 2, ≈ 5 min', '<= 3 Stunden, >= 1, =/= 2, ~ 5 min'],
  ['← ↔ ⇒ ⇔ ↑ ↓ ▶ ★ ○', '<- <-> => <=> ꜛ ꜜ ‣ * o'],
  ['➕ ➖ ➗ ∕ ∙ ∑ ∏ ∆ ∅', '+ − ÷ / · Σ Π Δ Ø'],
  ['F♯ und B♭, stopp❗', 'F# und Bb, stopp!'],
  ['Mix ✓, Master ✔️, Video ✗', 'Mix [x], Master [x], Video ×'],
  ['✅ fertig ☐ offen ⬜ offen ➡️ weiter', '[x] fertig [ ] offen [ ] offen -> weiter'],
  ['🚫 Musikrechte, Preis fix ❓', '× Musikrechte, Preis fix ?'],
  ['●\tSchnitt\v▪ Mix\f\uf0b7 Master', '• Schnitt\n• Mix\n• Master'],
  ['1️⃣ Schnitt, ② Mix, 🔟 Abnahme', '1) Schnitt, (2) Mix, 10) Abnahme'],
  ['30 ㎡, Teil Ⅳ, 𝗙𝗲𝘁𝘁', '30 m2, Teil IV, Fett'],
  // Windows signs read in the wrong encoding were printed right before; a control character prints nothing.
  ['2025 \u0096 2026, \u0084so\u0093\u0007', '2025 – 2026, „so“'],
]))

test('a picture is left out together with its space, other spaces and line breaks stay', () => check([
  ['🎙️ Aufnahme 🎧', 'Aufnahme'],
  ['Schnitt 🎧 🎬 und Mix', 'Schnitt und Mix'],
  ['Mix 🎧Master, Ton🎧 (🎬 Dreh) 🎬 🎧', 'Mix Master, Ton (Dreh)'],
  ['Danke 🙏🏽, bis bald 👨‍👩‍👧!', 'Danke, bis bald!'],
  ['🇦🇹 Wien\n☎ 01 000\n', 'Wien\n01 000\n'],
  ['♪ Musik 🙋\u200d♀️', 'Musik'],
  // Two figures or words never become one.
  ['10🎧30, 5🎧🎬 7, Podcast🎧Studio', '10 30, 5 7, Podcast Studio'],
  ['  zwei  Leerzeichen \r\n\n am Rand ', '  zwei  Leerzeichen \r\n\n am Rand '],
]))

test('what has no spelling shows as �, one for neighbours, and does not vanish', () => check([
  ['Kunde ㈱東京 Wien', 'Kunde � Wien'],
  ['שלום עולם', '� �'],
  ['∞ Revisionen', '� Revisionen'],
  // Beside the words, but not a mere picture
  ['▲ 5 %, Wien ↗ Graz, ♾️ Revisionen, Stimme ♀', '� 5 %, Wien � Graz, � Revisionen, Stimme �'],
  // An emoji cut in half by a length limit
  ['Aufnahme \ud83c', 'Aufnahme �'],
]))

test('before issuing, the signs a document cannot print are named, each once', () => {
  const doc = {
    type: 'invoice', language: 'de', tax_treatment: 'at_vat', notes: 'Danke 🙏', buyer_reference: 'PO 7 → 8',
    items: [{ description: 'Titel 東京 ✓' }, { description: '東京, 🎧🎬' }, { description: null }],
  } as const
  const settings = {
    company_name: 'Studio ∞', invoice_footer_de: 'Fuß 甲', invoice_footer_en: 'Foot 乙', quote_footer_de: 'Fuß 丙',
    tax_note_reverse_charge_de: 'Hinweis 丁', tax_note_reverse_charge_en: 'Note 戊',
  }
  const client = { company: 'Łódź & Παπάς', name: 'דנה', city: null }
  assert.deepEqual(unprintableSigns(doc, client, settings), ['東京', '🎧🎬', '🙏', 'דנה', '∞', '甲'])
  const bare = { type: 'invoice', items: [], tax_treatment: 'eu_reverse_charge' } as const
  assert.deepEqual(unprintableSigns(bare, null, settings), ['∞', '丁', '甲'], 'German is the default')
  assert.deepEqual(unprintableSigns({ ...bare, language: 'en' }, null, settings), ['∞', '戊', '乙'])
  assert.deepEqual(unprintableSigns({ ...doc, type: 'quote', notes: null, items: [] }, null, settings), ['∞', '丙'])
  assert.deepEqual(unprintableSigns({ ...doc, notes: null, items: [{ description: 'Wien → Graz ≤ 3 h ✓' }] }, null, null), [], 'spelled is printed')
  // Every text of the client and the issuer that is printed, each with a sign of its own
  const each = (keys: string, from: number) => Object.fromEntries(keys.split(' ').map((key, i) => [key, String.fromCharCode(from + i)]))
  const all = [
    each('company name address_line1 address_line2 zip city country uid_number', 0x4e00),
    each('company_name owner_name address_line1 address_line2 zip city country phone email website uid_number bank_account_holder bank_name iban bic', 0x5e00),
  ] as const
  assert.deepEqual(unprintableSigns({ type: 'invoice', buyer_reference: '己', items: [] }, ...all), ['己', ...all.flatMap(texts => Object.values(texts))])
  // The editor asks for them as its dialog opens, with the reference the PDF would print
  const editor = readFileSync(join(process.cwd(), 'src/components/forms/DocumentBuilder.tsx'), 'utf8')
  assert.match(editor, /unprintableSigns\(\{ type, language, tax_treatment: taxTreatment, notes, buyer_reference: form\.buyerReference \?\? defaultReference, items: lines \}, client, settings\)/)
  // … and names them there
  assert.match(editor, /\{unprintable\.length > 0 && \(\s*<p role="alert"[^>]*>\{t\('issueChecks\.unprintable', \{ signs: unprintable\.join\(' '\) \}\)\}/)
})

test('a PDF prints the spelled text, also one the renderer asks for page by page', async () => {
  const page = createElement(Page, { style: { fontFamily: PDF_FONT_FAMILY } },
    createElement(Text, null, 'Fahrt ', 'Wien → Graz', ', ', 2, ' × ✓'),
    createElement(Text, { render: ({ pageNumber }) => `Seite ${pageNumber} → Ende` }))
  const pdf = await getDocumentProxy(new Uint8Array(await renderToBuffer(createElement(Document, null, page))))
  assert.match((await extractText(pdf, { mergePages: true })).text, /Fahrt Wien -> Graz, 2 × \[x\]\s+Seite 1 -> Ende/)
})

test('a text without such signs reaches the renderer as it did, with nothing added', () => {
  const props = { style: { fontSize: 9 }, fixed: true, children: ['Rechnung ', 7, null, ' – „Übergabe“'] }
  const element = Text(props) as ReactElement
  assert.equal(element.type, RendererText)
  assert.deepEqual(element.props, props)
})

test('every PDF prints through this Text, and nothing else is respelled: emails and e-invoices keep the text as typed', () => {
  const src = join(process.cwd(), 'src')
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file) && !file.includes('__tests__'))
  const having = (pattern: RegExp) => files.filter(file => pattern.test(readFileSync(join(src, file), 'utf8'))).sort()
  assert.deepEqual(having(/import \{[^}]*\bText\b[^}]*\} from '@react-pdf\/renderer'/), ['components/pdf/text.ts'])
  // The invoice asks how many lines a row prints, so that a long one goes on over the page and is not cut off.
  assert.deepEqual(having(/\bprintable\(/), ['components/pdf/InvoiceDocument.tsx', 'components/pdf/text.ts', 'lib/pdf/printable.ts'])
  // Without it a PDF after the first one lost letters („wner“ for „Owner“): whatever renders one waits for the fonts
  const renders = having(/\b(?:renderToBuffer|pdf)\(\s*(?:createElement\(|<)/)
  assert.deepEqual(renders, ['app/api/clients/[id]/statement/route.ts', 'components/forms/DocumentBuilder.tsx', 'lib/pdf/reminder.ts', 'lib/pdf/render.ts'])
  for (const file of renders) assert.match(readFileSync(join(src, file), 'utf8'), /await preparePdfFonts\(\)\s+(?:const \w+ = await|return) (?:renderToBuffer|pdf)\(/, file)
})
