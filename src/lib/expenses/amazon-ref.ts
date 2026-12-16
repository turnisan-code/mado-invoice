// Amazon's order number and Zahlungsreferenz in a bank text (D23): „303-1234567-1234567 AMZN Mktp DE
// 1ABCDE2FGHIJ3KLM|OG/…|AMAZON PAYMENTS EUROPE S.C.A“, „… AMZNBusiness …“, a card row's
// „AMAZON.DE*AB12CD34 303-…“. The refund check reads it (lib/refunds.ts); Gmail's reference search
// and the drop match a debit's invoice by it.
//
// A leaf module: pure and client-safe, no repo imports, no env variable.

// Amazon's order number: 3 digits (D + 2 digits for digital orders), 7, 7; no letter or digit before, no digit after
export const AMAZON_ORDER = /(?<![0-9A-Za-z])((?:\d{3}|D\d{2})-\d{7}-\d{7})(?![0-9])/gi
// Amazon named: AMZN… or AMAZON at a word start („AMZNBusiness“, „AMAZON.DE*…“)
const AMAZON_MARK = /(?<![A-Za-z])(?:AMZN|AMAZON)/i
// Amazon Web Services sells its own services: never an Amazon order
const AWS = /amazon\s*web\s*services|(?<![A-Za-z])AWS(?![A-Za-z])/i
// The Zahlungsreferenz after the marker: 10–20 letters and digits, at least one of each
const AMAZON_PAYREF = /(?<![A-Za-z])AMZN\s*(?:Mktp|Business|Digital|Prime|Marketplace)?(?:\s+[A-Z]{2})?\s+(?=[A-Z]*\d)(?=\d*[A-Z])([A-Z0-9]{10,20})(?![A-Z0-9])/i
// easybank breaks column 1 into lines of 57 characters („|“, own-transfer.ts)
export const LINE_BREAK_AT = 57

// `orders` as the text names them, upper case; `order` the first; `keys` normalised as receipts compare
// numbers; `payRef` the Zahlungsreferenz, null when none or cut at a line break
export type AmazonRef = { orders: string[]; order: string; keys: string[]; payRef: string | null }

// = receipt-match.ts normInvoiceNo for an order (a test asserts it)
export const orderKey = (o: string): string => o.replace(/[^A-Za-z0-9]/g, '').toUpperCase().replace(/^0+/, '')

// The payRef of the first segment that has one; null when it ends a full (cut) line
function payRefIn(text: string): string | null {
  for (const seg of text.split('|')) {
    const m = AMAZON_PAYREF.exec(seg)
    if (!m) continue
    if (m.index + m[0].length === seg.length && seg.length >= LINE_BREAK_AT) return null
    return m[1].toUpperCase()
  }
  return null
}

// The Amazon order a bank text names: Amazon named somewhere (not Amazon Web Services) and an order
// number. null otherwise („Weiterverrechnung 303-…“ from a client who never names Amazon)
export function amazonRef(texts: readonly (string | null | undefined)[]): AmazonRef | null {
  const all = texts.filter((t): t is string => !!t).join('|')
  if (!AMAZON_MARK.test(all) || AWS.test(all)) return null
  // Orders as written, else with the line breaks removed (an order cut at a break); the payRef never from the joined text
  for (const t of [all, all.replace(/\|/g, '')]) {
    const orders = [...new Set([...t.matchAll(AMAZON_ORDER)].map(m => m[1].toUpperCase()))]
    if (orders.length) return { orders, order: orders[0], keys: orders.map(orderKey), payRef: payRefIn(all) }
  }
  return null
}

// A bank line's: column 1 of the CSV, else the reference, and the counterparty
export const amazonRefOf = (tx: { reference?: string | null; counterparty?: string | null; raw?: { col1?: unknown } | null }): AmazonRef | null =>
  amazonRef([typeof tx.raw?.col1 === 'string' ? tx.raw.col1 : tx.reference, tx.counterparty])
