// The photo reader (Job 2): Claude reads a photo of a receipt (JPEG, PNG) for what a PDF
// read holds and for what only a receipt from the till shows — the VAT per rate, the tip, what was
// charged, whether it is a restaurant, a car cost or only a card slip. Ported from Bookmatic's
// lib/ai-extractor.ts (a493f5b: receiptPrompt, receiptFields).
//
// A request of its own beside the PDF reader's (pdf-reader.ts), so a PDF is read exactly as before.
// The answer is held to the schema below and checked the same way: one that can't be used is „nicht
// lesbar“ (ReceiptUnreadableError), an API error, a timeout or an abort is thrown as it comes. What
// the photo says is also written as plain lines (photoText): a Beleg counts as read by its text
// (lib/expenses/ai-answer.ts lineReceiptOf), and a new text outdates an older answer of Claude's.
// Server only: the key is ANTHROPIC_API_KEY.
import type Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import * as z from 'zod/v4'
import type { PhotoRead } from '@/types'
import { withSchemaRetry, type AiCallOptions } from './ai-call'
import { cents, eur, moneyOf } from './money'
import {
  documentTypeOf, isoDate, num, readerAnswer, readerClient, str,
  DOCUMENT_TYPE_ASK, DOCUMENT_TYPES, FALLBACK_BETA, PDF_READER_MAX_TOKENS, PDF_READER_MODEL, STRUCTURED_OUTPUTS_BETA, type ReaderAnswer,
} from './pdf-reader'
import type { ReceiptRead } from './receipt-match'
import { isForeignCurrency, isoCountry } from './vat-origin'
import { OWN_VATIN } from './vatin'

export type PhotoMediaType = 'image/jpeg' | 'image/png'
export type PhotoReading = { read: ReceiptRead; photo: PhotoRead }

// The answer's shape, as the API holds Claude to it. A text not shown is '' (the API takes only so
// many nullable fields); the kinds are plain strings, since the SDK sends an enum as a description
// only and „Running“ would make the whole read unreadable (photoFields keeps the known ones).
export const PHOTO_READER_ANSWER = z.object({
  merchant: z.string(),
  date: z.string(),
  invoice_number: z.string(),
  amount: z.number().nullable(),
  tip: z.number().nullable(),
  paid_total: z.number().nullable(),
  cash_given: z.number().nullable(),
  change: z.number().nullable(),
  currency: z.string(),
  payment_words: z.string(),
  vatin: z.string(),
  country: z.string(),
  is_restaurant: z.boolean(),
  car_cost: z.string().describe('One of: running, rental, none'),
  card_slip_only: z.boolean(),
  document_type: z.string().describe(`One of: ${DOCUMENT_TYPES.join(', ')}`),
  vat_lines: z.array(z.object({
    label: z.string(),
    vat_percent: z.number().nullable(),
    amount_gross: z.number().nullable(),
    amount_net: z.number().nullable(),
    amount_vat: z.number().nullable(),
  })),
})

// What the reader asks: every figure only as printed (or written by hand), never computed. The
// number is asked whole, letters included: photoText passes it on as what the receipt prints.
export function photoPrompt(ownVatin: string = OWN_VATIN): string {
  return `Extract the fields of the receipt or invoice in this photo. A text that is not shown is "", an amount that is not shown or not readable is null:
  "merchant": the seller's name as printed
  "date": the receipt's date as YYYY-MM-DD
  "invoice_number": the invoice or receipt number exactly and completely as printed, letters and signs included; "" if none is shown or part of it is not readable
  "amount": the total gross amount before any tip, as a number; if only one with the tip is printed, that one
  "tip": the tip as printed or written by hand on the receipt or its card slip (Trinkgeld, Tip, Gratuity) as a number; null if none is shown. Never compute it, and a suggested tip (e.g. a table "10 % = 2,37 · 15 % = 3,56") is not a tip
  "paid_total": the amount actually charged as printed on a card slip or terminal receipt (Betrag, Summe, Total, Gesamt — after the tip when one is shown) or written by hand as paid, or the bill's own printed total when it already includes the tip, as a number; null if not shown. Never the cash handed over ("Gegeben", "Bar") and never the change ("Rückgeld", "Retour", "Zurück"); never compute it
  "cash_given": the cash handed over as printed on a cash receipt (Gegeben, Bar, Erhalten) as a number; null if not shown
  "change": the change given back as printed (Rückgeld, Retour, Zurück) as a number; null if not shown
  "currency": the ISO 4217 code of that total, e.g. EUR, USD, GBP, CHF
  "payment_words": the words that say how it was paid, as printed (e.g. "Bar", "Bankomat", "Visa")
  "vatin": the SELLER's VAT ID exactly as printed (e.g. ATU12345678, DE123456789); if the seller prints several, its Austrian one (ATU…); never the buyer's
  "country": the ISO 3166-1 alpha-2 code of the seller's country: from the seller's address; without an address, from its VAT ID prefix or its phone prefix (+43 = AT, +49 = DE); GB for the United Kingdom (never UK), GR for Greece
  "is_restaurant": true if this is a restaurant, cafe or bar receipt, else false
  "car_cost": "running" for a running cost of a car or motorbike (not a van or truck) that the buyer drives himself: fuel or charging, parking or a garage, motorway vignette or toll, car wash, repair, service, tyres or parts, the yearly inspection (Pickerl, § 57a), an automobile club (ÖAMTC, ARBÖ); "rental" for a self-drive car or motorbike rental or car sharing (e.g. Sixt, Hertz, Avis, Europcar, Buchbinder, SHARE NOW, Free2Move, Getaround); "none" for everything else — always "none" for a taxi or any ride with a driver (Uber, Bolt, "Mietwagen mit Fahrer"), train, bus, tram, metro, flight, ferry, e-scooter or bike sharing
  "card_slip_only": true if only a card terminal slip is shown, no items or tax table, else false
  ${DOCUMENT_TYPE_ASK}
  "vat_lines": the bill's tax breakdown, one entry per VAT rate:
    "label": a short description (e.g. "Speisen", "Getränke", "Software")
    "vat_percent": the rate as a number, exactly as printed
    "amount_gross": the gross amount for this rate
    "amount_net": the net amount for this rate as printed (Netto) — never compute it
    "amount_vat": the VAT amount for this rate as printed (MwSt, USt, VAT) — never compute it
${ownVatin ? `The buyer's own VAT ID ${ownVatin} is printed on many invoices (next to "Rechnung an", "Kunde", "Leistungsempfänger", "Ihre UID"): it is never the seller's "vatin", and the buyer's address never decides "country".\n` : ''}Look for the tax breakdown table showing Netto/MWST/Brutto per rate, and take every rate as printed.
A tip is never a vat_lines entry: it carries no VAT. A service charge printed as part of the bill (e.g. "Service 12,5 %") belongs to the bill, not to the tip.
On a cash receipt "amount" is the bill's total (Summe, Gesamt), never the cash handed over or the change.
Never turn a foreign rate into an Austrian one: a German receipt keeps 19 and 7, a Swiss one 8.1.
On Austrian restaurant receipts food is typically 10% USt and drinks 20% USt.`
}

// The request one read sends: the PDF reader's (pdf-reader.ts readerRequest) with the photo in the
// PDF's place, this prompt and this schema
export function photoRequest(base64: string, mediaType: PhotoMediaType, ownVatin: string = OWN_VATIN) {
  return {
    model: PDF_READER_MODEL,
    max_tokens: PDF_READER_MAX_TOKENS,
    betas: [FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA],
    fallbacks: 'default' as const,
    output_config: { effort: 'low' as const, format: betaZodOutputFormat(PHOTO_READER_ANSWER) },
    messages: [{
      role: 'user' as const,
      content: [
        { type: 'image' as const, source: { type: 'base64' as const, media_type: mediaType, data: base64 } },
        { type: 'text' as const, text: photoPrompt(ownVatin) },
      ],
    }],
  }
}
export type PhotoReaderRequest = ReturnType<typeof photoRequest>
// The SDK's beta messages API as the reader calls it; tests pass a stand-in
export type PhotoReaderMessages = {
  create(body: PhotoReaderRequest, options?: Anthropic.RequestOptions): PromiseLike<ReaderAnswer>
}
const sdkMessages = (): PhotoReaderMessages => ({
  create: (body, options) => readerClient().beta.messages.create(body, options) as PromiseLike<ReaderAnswer>,
})

// ─── From the answer to the fields ───────────────────────────────────────────

// Two printed amounts within 2 cents are the same, as everywhere in the expenses
const same = (a: number | null, b: number | null) => a != null && b != null && Math.abs(cents(a) - cents(b)) <= 2

// A cash receipt (Bookmatic, seen there: „Gegeben 30,00“ read as the total and as the amount
// charged). With change given back nothing was charged by card: no paid total. One equal to the
// cash handed over is none either. A total read as the cash handed over, with change given back, is
// the cash less the change, both printed.
function cashCorrected(
  amount: number | null, paid: number | null, cash: number | null, change: number | null,
): { amount: number | null; paid: number | null } {
  const gaveChange = change != null && cents(change) > 2
  const bill = cash != null && change != null ? cents(cash) - cents(change) : 0
  return {
    amount: gaveChange && same(amount, cash) && bill > 0 ? bill / 100 : amount,
    paid: gaveChange || same(paid, cash) ? null : paid,
  }
}

// 'running' or 'rental' as asked (any case); anything else is no car cost: which kind it would be
// is not ours to guess
const carCostOf = (v: unknown): PhotoRead['car_cost'] => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return s === 'running' || s === 'rental' ? s : null
}

// „Trinkgeld“, „Tip“, „Tips“ or „Gratuity“, optionally followed by „0 %“ (Bookmatic's
// receipt-totals.ts isTipLabel): „Tip-Top Reinigung“, „Pfand“ and „Service“ belong to the bill
const TIP_LABEL = /^(?:trinkgeld|tips?|gratuity)(?:\s*(?:\(\s*0\s*%\s*\)|0\s*%))?$/i

type VatLines = Pick<PhotoRead, 'vat_lines' | 'vat_unread'> & { tip: number | null }

// The lines with a rate and a gross amount (one printed without its gross: net and VAT together);
// one that lacks either is left out and said (`vat_unread`), so nobody takes the rest for the whole
// bill. The first line called a tip, without a rate or at 0 %, is the tip. A rate printed with nothing
// on it (many tills list every rate: „10 % 0,00“) is none of the bill's.
function vatLinesOf(v: unknown): VatLines {
  const out: VatLines = { vat_lines: [], vat_unread: false, tip: null }
  let tipSeen = false
  for (const l of Array.isArray(v) ? v as Record<string, unknown>[] : []) {
    const printed = [num(l.amount_gross), num(l.amount_net), num(l.amount_vat)]
    if ((printed[0] === 0 || printed[1] === 0) && printed.every(x => !x)) continue
    const label = str(l.label) ?? ''
    const percent = num(l.vat_percent)
    const net = moneyOf(l.amount_net)
    const vat = moneyOf(l.amount_vat, { zero: true })
    const gross = num(l.amount_gross) ?? (net != null && vat != null ? (cents(net) + cents(vat)) / 100 : null)
    if (!tipSeen && !percent && TIP_LABEL.test(label)) {
      tipSeen = true
      out.tip = moneyOf(gross)
    } else if (percent == null || gross == null) out.vat_unread = true
    else out.vat_lines.push({ label, vat_percent: percent, amount_gross: gross })
  }
  return out
}

/**
 * The reader's answer as Mado keeps it. `read.amount` is what was charged — the paid total printed,
 * else the bill with its tip, else the bill —, since the debit is compared with it; `photo.bill` is
 * the bill alone, also when the only total printed held the tip (the rates' sum shows it). In
 * another currency no amount is one in euros: only `read.foreign_total` holds what was charged, and
 * the lines keep their rates. A card slip has no tax table, so none is taken from it.
 */
export function photoFields(json: Record<string, unknown>): PhotoReading {
  const currency = str(json.currency)
  const foreign = isForeignCurrency(currency)
  const cash_given = moneyOf(json.cash_given)
  const change = moneyOf(json.change)
  const { amount, paid } = cashCorrected(num(json.amount), moneyOf(json.paid_total), cash_given, change)
  const card_slip_only = json.card_slip_only === true
  const lines = vatLinesOf(json.vat_lines)
  const tip = moneyOf(json.tip) ?? lines.tip
  const vat_lines = card_slip_only ? [] : lines.vat_lines

  const sum = vat_lines.reduce((s, l) => s + cents(l.amount_gross), 0) / 100
  const withoutTip = amount != null && tip != null ? (cents(amount) - cents(tip)) / 100 : null
  const bill = vat_lines.length && same(sum, withoutTip) ? withoutTip : amount
  const charged = paid ?? (bill != null && tip != null ? (cents(bill) + cents(tip)) / 100 : bill)
  const euros = <T>(v: T): T | null => (foreign ? null : v)
  return {
    read: {
      amount: euros(charged), amount_due: null, currency, foreign_total: foreign ? charged : null,
      invoice_number: str(json.invoice_number), date: isoDate(json.date), vatin: str(json.vatin), document_type: documentTypeOf(json.document_type),
    },
    photo: {
      merchant: str(json.merchant), country: isoCountry(json.country) || null,
      is_restaurant: json.is_restaurant === true, car_cost: carCostOf(json.car_cost),
      bill: euros(bill), tip: euros(tip), paid_total: euros(paid), cash_given: euros(cash_given), change: euros(change),
      payment_words: str(json.payment_words), card_slip_only,
      vat_lines: foreign ? vat_lines.map(l => ({ ...l, amount_gross: 0 })) : vat_lines,
      vat_unread: !card_slip_only && lines.vat_unread,
    },
  }
}

/**
 * What the photo says, one fact per line, as the text layer of a PDF would give it to Claude and to
 * the drop. A rate stands as a tax line („10 % USt, brutto 27,50“), so lib/expenses/receipt-facts.ts
 * finds the VAT it shows; nothing else names a tax, so a card slip shows none. How it was paid stays
 * out: it says nothing about the purchase.
 */
export function photoText({ read, photo }: PhotoReading): string {
  const amount = (n: number) => eur(n).replace(/ €$/, '')
  const fact = (name: string, v: string | null) => (v ? [`${name}: ${v.replace(/\s+/g, ' ')}`] : [])
  const total = photo.bill != null ? amount(photo.bill) : read.foreign_total != null ? `${amount(read.foreign_total)} ${read.currency ?? ''}`.trim() : null
  return [
    'Foto eines Belegs',
    ...fact('Händler', photo.merchant),
    ...fact('Land', photo.country),
    ...fact('Datum', read.date && read.date.split('-').reverse().join('.')),
    ...fact('UID', read.vatin),
    ...fact('Rechnungsnummer', read.invoice_number),
    ...photo.vat_lines.flatMap(l => fact(l.label.replace(/\s+/g, ' ') || 'Umsatz',
      `${String(l.vat_percent).replace('.', ',')} % USt${read.foreign_total == null ? `, brutto ${amount(l.amount_gross)}` : ''}`)),
    ...fact('Rechnungsbetrag', total),
    ...fact('Trinkgeld', photo.tip != null ? amount(photo.tip) : null),
    ...(photo.card_slip_only ? ['Nur Kartenbeleg'] : []),
  ].join('\n')
}

/**
 * One read of a photo (standard base64). `opts` as the PDF reader takes them (pdf-reader.ts
 * readPdfInvoice). Throws when the answer can't be used or the API fails.
 */
export async function readPhoto(
  base64: string,
  mediaType: PhotoMediaType,
  opts: AiCallOptions & { ownVatin?: string } = {},
  messages: PhotoReaderMessages = sdkMessages(),
): Promise<PhotoReading> {
  const { ownVatin, ...call } = opts
  const request = photoRequest(base64, mediaType, ownVatin ?? OWN_VATIN)
  const msg = await withSchemaRetry(options => messages.create(request, options), call)
  return photoFields(readerAnswer(msg, PHOTO_READER_ANSWER))
}
