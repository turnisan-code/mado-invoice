import { getTaxNote } from '@/lib/utils/document'
import type { Client, DocumentType, Settings } from '@/types'

// What the PDFs can print. Their font, Noto Sans (public/fonts), has Latin, Greek and Cyrillic letters, but no arrows,
// next to no mathematical signs or shapes, no emoji, no Hebrew, Arabic or Chinese. What it lacks the renderer takes from
// Helvetica, which prints another letter in its place (→ became ’, ≤ became d) or nothing, and an issued PDF is frozen.
// So every text of a PDF goes through printable() (components/pdf/text.ts); emails and e-invoices keep it as typed.
// Pure and without the renderer, so that a page or a Claude tool can ask unprintableSigns() before a number is taken.

// Every sign all three font files have: the files decide, printable.test.ts compares this list with them. Nothing above
// U+FFFF, where the renderer looks up each half of a sign on its own.
export const FONT_SIGNS = '\\u0000\\u000D\\u0020-\\u007E\\u00A0-\\u0377\\u037A-\\u037F\\u0384-\\u038A\\u038C\\u038E-\\u03A1'
  + '\\u03A3-\\u03E1\\u03F0-\\u052F\\u1AB0-\\u1AC0\\u1AC5\\u1AC7-\\u1ACE\\u1C80-\\u1C88\\u1D00-\\u1DF9\\u1DFB-\\u1F15'
  + '\\u1F18-\\u1F1D\\u1F20-\\u1F45\\u1F48-\\u1F4D\\u1F50-\\u1F57\\u1F59\\u1F5B\\u1F5D\\u1F5F-\\u1F7D\\u1F80-\\u1FB4'
  + '\\u1FB6-\\u1FC4\\u1FC6-\\u1FD3\\u1FD6-\\u1FDB\\u1FDD-\\u1FEF\\u1FF2-\\u1FF4\\u1FF6-\\u1FFE\\u2000-\\u2064'
  + '\\u2066-\\u2071\\u2074-\\u208E\\u2090-\\u209C\\u20A0-\\u20BF\\u20F0\\u2100-\\u215F\\u2184\\u2189\\u2212\\u25CC'
  + '\\u2C60-\\u2C7F\\u2DE0-\\u2E5D\\uA640-\\uA69F\\uA700-\\uA7CA\\uA7D0-\\uA7D1\\uA7D3\\uA7D5-\\uA7D9\\uA7F2-\\uA7FF'
  + '\\uA92E\\uAB30-\\uAB6B\\uFB00-\\uFB06\\uFE00\\uFE20-\\uFE2F\\uFEFF\\uFFFC-\\uFFFD'

// Signs that are typed or pasted (lists from Word and Google Docs, \uf… are Word's own) and have a plain spelling: sign
// for sign, no words put into the owner's mouth. A tick becomes a ticked box; the font's only arrows point up and down.
const SPELLED = new Map(Object.entries({
  '->': '→➔➜➡➝➞⟶\uf0e0', '<-': '←⬅', '<->': '↔', '=>': '⇒', '<=>': '⇔', 'ꜛ': '↑⬆', 'ꜜ': '↓⬇',
  '<=': '≤', '>=': '≥', '=/=': '≠', '~': '≈∼', '+': '➕', '−': '➖', '÷': '➗', '/': '∕', '·': '∙⋅', 'Σ': '∑', 'Π': '∏', 'Δ': '∆', 'Ø': '∅⌀',
  '[x]': '✓✔✅☑☒\uf0fc', '[ ]': '☐□⬜◻', '×': '✗✘✕✖❌❎🚫⛔', '#': '♯', 'b': '♭', '*': '★⭐∗',
  '•': '●■▪◆❖\uf0b7\uf0a7\uf076', '‣': '▶►▸➤➢\uf0d8', 'o': '○◦', '10)': '🔟', '?': '❓❔', '!': '❗❕',
  // Word's own line break; the frame of a digit's emoji
  ' ': '\t', '\n': '\v\f', ')': '\u20e3',
}).flatMap(([plain, signs]) => Array.from(signs, sign => [sign, plain] as const)))

const LACKED = `[^\\n${FONT_SIGNS}]`
// An emoji or ♪: a picture beside the words. Not an arrow, ♀, ♾ or a shape such as ▲: they say something themselves.
const PICTURE = `(?=${LACKED})(?![←-⇿⤀-⥿♀♂♾])[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\p{Regional_Indicator}♩-♬]`
// One after the other, also joined to one emoji, as ♀ is to a person
const several = (sign: string) => `${sign}(?:\\u200d?${sign}|\\u200d[♀♂])*`

const EACH_LACKED = new RegExp(LACKED, 'gu')
const LACKED_SIGNS = new RegExp(several(LACKED), 'gu')
// „10🎧30“ must not become 1030.
const PICTURE_BETWEEN = new RegExp(`([\\p{L}\\p{N}])${several(PICTURE)}(?=[\\p{L}\\p{N}])`, 'gu')
// With the space that would stay behind: the one before it, or at the start of a line the one after it. The last way is
// „Mix 🎧Master“, which keeps its space.
const PICTURES = new RegExp([
  `(?: ${several(PICTURE)})+(?=[\\s,.;:!?…)\\]}“”’»]|$)`,
  `(^|[\\n\\p{Ps}])(?:${several(PICTURE)} )+`,
  several(PICTURE),
].join('|'), 'gu')

// A sign the font lacks in signs it has, nothing for an invisible one, or the sign itself if there is no spelling.
function spelled(sign: string): string {
  const plain = SPELLED.get(sign)
    // A Windows sign read in the wrong encoding, as browsers read it: Helvetica printed these right
    ?? (/[\x80-\x9f]/.test(sign) ? new TextDecoder('windows-1252').decode(Uint8Array.of(sign.charCodeAt(0)))
      // Unicode's own plain form: ㎡ is m2, Ⅳ is IV, 𝗙𝗲𝘁𝘁 is Fett. But „① Schnitt“ must not become one Schnitt.
      : /[①-⑳]/.test(sign) ? `(${sign.normalize('NFKC')})` : sign.normalize('NFKC'))
  if (plain.search(EACH_LACKED) < 0) return plain
  return /[\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(sign) ? '' : sign
}

// The text as a PDF prints it. A picture without a spelling is left out; anything else (a Hebrew name, ∞) shows as �,
// so that the preview shows the gap and nothing else vanishes from an invoice.
export function printable(text: string): string {
  return text.replace(EACH_LACKED, spelled).replace(PICTURE_BETWEEN, '$1 ').replace(PICTURES, '$1').replace(LACKED_SIGNS, '\ufffd')
}

const CLIENT_TEXTS = ['company', 'name', 'address_line1', 'address_line2', 'zip', 'city', 'country', 'uid_number'] as const satisfies readonly (keyof Client)[]
const ISSUER_TEXTS = [
  'company_name', 'owner_name', 'address_line1', 'address_line2', 'zip', 'city', 'country', 'phone', 'email', 'website', 'uid_number',
  'bank_account_holder', 'bank_name', 'iban', 'bic',
] as const satisfies readonly (keyof Settings)[]
type Texts<K extends string> = { readonly [key in K]?: string | null } | null | undefined

// What of a document its PDF cannot print, neighbours together and each once: from its own texts, its client, the
// issuer and the footer. Rows as stored, but the reference as printed (fetchBuyerReference: often the client's); a
// column that was not read counts as empty.
export function unprintableSigns(
  doc: {
    type: DocumentType
    language?: string | null
    tax_treatment?: string | null
    notes?: string | null
    buyer_reference?: string | null
    items: readonly { description?: string | null }[]
  },
  client: Texts<(typeof CLIENT_TEXTS)[number]>,
  settings: Texts<(typeof ISSUER_TEXTS)[number] | `${DocumentType}_footer_${'de' | 'en'}` | `tax_note_${'reverse_charge' | 'non_eu'}_${'de' | 'en'}`>,
): string[] {
  const lang = doc.language === 'en' ? 'en' : 'de'
  const texts = [
    ...doc.items.map(item => item.description), doc.notes, doc.buyer_reference,
    ...CLIENT_TEXTS.map(key => client?.[key]), ...ISSUER_TEXTS.map(key => settings?.[key]),
    getTaxNote(doc.tax_treatment ?? '', lang, settings), settings?.[`${doc.type}_footer_${lang}`],
  ]
  return [...new Set(texts.flatMap(text => text?.replace(EACH_LACKED, spelled).match(LACKED_SIGNS) ?? []))]
}
