// What a receipt shows, read for the classifier's Vorsteuer guards (lib/expenses/expense-guards.ts):
// whether it shows VAT that was charged and at which rates, from the receipt reader's VAT lines or
// the receipt's text, and what the reader found (ReceiptFacts). Ported from Bookmatic main's
// lib/receipt-facts.ts (PR 9c) without its receipts attached by hand on the import page
// (UploadedReceipt, receiptFactsFromUpload): Mado reads those with Job 2's receipt reader (item 10).
//
// Pure and client-safe: no env variable, no server module.
import type { CarCost, ReceiptState } from './expense-guards'

// Does the receipt show VAT that was charged: a tax line with a positive rate or amount
// („VAT @ 20% £48.94“, „inkl. 19 % MwSt“, „MwSt. 7,60 €“, „Sales Tax (8.875%) $1.77“)?
// A 0 % line, a zero amount, a net or gross total („excl. VAT £244.71“) and reverse-
// charge or tax-free wording don't count. The receipt reader's VAT lines, when the
// caller has them, count the same way. Whose tax it is, Austrian or foreign, is not
// decided here: the supplier's region says that (lib/expenses/classifier-guards.ts applyGuards).
const VAT_WORD = /\b(?:VAT|MwSt|Mehrwertsteuer|USt|Umsatzsteuer|TVA|IVA|BTW|Moms|MVA|GST|Sales\s+tax|Tax)\b/gi
const RATE = /(?<![\d.,])[1-9]\d?(?:[.,]\d{1,3})?\s*%/
const RATE_ALL = new RegExp(RATE.source, 'g')
const RATE_AT_END = new RegExp(`${RATE.source}\\s*$`)
const AMOUNT_ALL = /\d+(?:[.,'\s]\d{3})*[.,]\d{2}(?!\d)/g
const AMOUNT_NEXT = /^[\s:=()@.]*(?:EUR|GBP|USD|CHF|€|£|\$)?\s*\d+(?:[.,'\s]\d{3})*[.,]\d{2}(?!\d)/i
const NOT_CHARGED = /reverse|steuerschuldner|steuerfrei|befreit|exempt|innergemeinschaftliche\s+lieferung|nicht\s+steuerbar|outside\s+(?:the\s+)?scope|zero[\s-]?rated|verlegd|autoliquidation|inversione\s+contabile|sujeto\s+pasivo|art\.?\s*196|§\s*13b|not\s+subject/i
// The document itself says the recipient owes the tax: then a printed rate (a line of
// the reader's, „Alle Preise zzgl. 19 % MwSt.“) is no VAT charged
const RC_DOCUMENT = /reverse[\s-]?charge|steuerschuldnerschaft|verlegd|autoliquidation|inversione\s+contabile|sujeto\s+pasivo|art\.?\s*196|§\s*13b/i
const NET_OR_GROSS = /\b(?:excl|exkl|excluding|exclusive(?:\s+of)?|exclusief|ex|exc|incl|inkl|including|ohne|net(?:\s+of)?|netto|before|vor|without|zzgl|hors|sin|senza|no)\b\W*$/i
// „20 % on 90,00“, „auf 90,00“: the taxable base, not the tax
const BASE_AMOUNT = /\b(?:on|auf|of|von)\s*(?:EUR|GBP|USD|CHF|€|£|\$)?\s*\d+(?:[.,'\s]\d{3})*[.,]\d{2}(?!\d)/gi
// „USt-IdNr.“, „VAT No.“, „VAT Reg“, „Tax ID“: an identifier, not a tax line
const ID_LABEL = /^[\s.:-]*(?:id|nr|no\b|num|reg|identif)/i

// The tax lines of a receipt's text that show VAT charged, each with its rate when the
// line prints one („VAT @ 20% £48.94“ → 20, „inkl. 19 % MwSt. 7,60 €“ → 19) and null for
// an amount without a rate („MwSt. 7,60 €“)
function chargedVatLines(t: string): (number | null)[] {
  const lines: (number | null)[] = []
  for (const m of Array.from(t.matchAll(VAT_WORD))) {
    const start = m.index ?? 0
    const end = start + m[0].length
    const lineStart = t.lastIndexOf('\n', start - 1) + 1
    const before = t.slice(Math.max(lineStart, start - 15), start)
    const rest = t.slice(end).split('\n')
    if (ID_LABEL.test(rest[0])) continue
    // A table puts rate and amount on the next lines: „VAT\n20.00%\n48.94“
    const after = (rest[0].trim() ? rest[0] : rest.slice(1, 3).join(' ')).slice(0, 40)
    if (NOT_CHARGED.test(t.slice(lineStart, end) + after)) continue
    const amounts = after.replace(BASE_AMOUNT, ' ').replace(RATE_ALL, ' ').match(AMOUNT_ALL) ?? []
    const positive = amounts.some(a => /[1-9]/.test(a))
    const rate = after.match(RATE)?.[0] ?? before.match(RATE_AT_END)?.[0]
    if (rate) {
      // A rate counts with a tax amount only: „Alle Preise zzgl. 19 % MwSt.“ is
      // boilerplate, on a reverse-charge invoice too
      if (positive) lines.push(Number(rate.replace(/[%\s]/g, '').replace(',', '.')))
    } else if (positive && AMOUNT_NEXT.test(rest[0]) && !NET_OR_GROSS.test(before)) {
      lines.push(null)
    }
  }
  return lines
}

export function receiptShowsVat(
  text: string | null | undefined,
  vatLines?: { vat_percent: number | string }[] | null
): boolean {
  const t = text || ''
  // The reader's lines carry the rate as printed, not whether tax was charged: they
  // count unless the document says reverse charge
  if (!RC_DOCUMENT.test(t) && vatLines?.some(l => Number(l?.vat_percent) > 0)) return true
  return chargedVatLines(t).length > 0
}

// The rates of the VAT a receipt shows (above 0, distinct, ascending), read as
// receiptShowsVat reads the VAT itself: the reader's lines when it has any (unless the
// document says reverse charge), else every tax line of the text that counts as charged
// and prints a rate („4,9 %“ → 4.9). None for reverse charge, 0 %, a net or gross total.
// The supplier and foreign-VAT checks read them (lib/expense-guards.ts): Austrian rates
// with an ATU number are a domestic supply, under an EU UID they are OSS.
export function receiptVatRates(
  text: string | null | undefined,
  vatLines?: { vat_percent: number | string }[] | null
): number[] {
  const t = text || ''
  const distinct = (rates: number[]) =>
    Array.from(new Set(rates.filter(r => Number.isFinite(r) && r > 0))).sort((a, b) => a - b)
  const read = RC_DOCUMENT.test(t) ? [] : distinct((vatLines ?? []).map(l => Number(l?.vat_percent)))
  return read.length ? read : distinct(chargedVatLines(t).filter((r): r is number => r !== null))
}

// What the receipt reader found, when the caller has it: Analyse knows the PDF its Gmail search
// attached (lib/expenses/pdf-reader.ts read it); Bookmatic's reclassify route also knows a receipt
// attached by hand.
export type ReceiptFacts = {
  // The reader's VAT lines: they say whether VAT was charged, and at which rates, more
  // reliably than the raw text
  vatLines?: { vat_percent: number | string }[] | null
  // The seller's UID as the reader found it (the owner's own is dropped by the guards)
  vatin?: string | null
  // The seller's country as the reader read it (its address; Bookmatic's receipt-photo
  // reader asks it): null = none shown; undefined = not asked (Analyse's Gmail PDFs are read
  // without it, lib/expenses/pdf-reader.ts)
  country?: string | null
  isRestaurant?: boolean
  // The reader's answer on a car cost: null = none, which beats a keyword; undefined = not
  // asked (a Gmail PDF, a receipt read before the field existed) — the keywords decide
  carCost?: CarCost | null
  // 'read': its text or fields came back; 'unread': there is one, but it could not be
  // read; 'none': there is none. Unset: 'read' with receipt text, else 'none'.
  state?: ReceiptState
}
