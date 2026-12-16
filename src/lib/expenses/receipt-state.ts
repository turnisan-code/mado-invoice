// What a statement line's receipt is (PR 9b), for the server and the page alike: pure.
import type { BankLine, BankLineHandRead, BankLineReceiptSearch } from '@/types'

// A search that found nothing because Gmail failed (not one that found nothing): searched again
// by itself
export const onlyFailed = (s: BankLineReceiptSearch | null | undefined): boolean =>
  !!s && !s.chosen && !s.candidates?.length && (s.failed?.length ?? 0) > 0

type ReceiptLine = Pick<BankLine, 'receipt_path'> & Partial<Pick<BankLine, 'receipt_search' | 'receipt_gmail'>>

// The receipt is one the owner uploaded by hand (one from Gmail, the search's or the list's, can
// be replaced from the list)
export const handReceipt = (line: ReceiptLine): boolean =>
  !!line.receipt_path && !line.receipt_search?.chosen && !line.receipt_gmail

// D23: what Mado read of the line's Beleg by hand — only while it is still that Beleg
export const handReadOf = (line: ReceiptLine): BankLineHandRead | null =>
  handReceipt(line) && line.receipt_search?.hand?.path === line.receipt_path ? line.receipt_search?.hand ?? null : null

// D23 review: whether a Beleg by hand may be a PDF — Mado read it as one, or (not read yet) its
// name is no image's: a PDF saved without „.pdf“ is one too (the read route sniffs its bytes)
const PHOTO_NAME = /\.(?:jpe?g|png|gif|heic|heif|webp|avif|bmp|tiff?)$/i
export const handPdfLike = (line: ReceiptLine & Partial<Pick<BankLine, 'receipt_name'>>): boolean => {
  const read = handReadOf(line)
  return read ? read.unread !== 'not_pdf' : !PHOTO_NAME.test(line.receipt_name ?? '')
}

// D23 review: whether „Beleg lesen“ can read the line's Beleg as the read route takes it
// (receipts.ts readHandReceipt): one by hand, not read or its read failed, a PDF as far as the page
// can tell — not on an account Mado never books, nor a Mado document's money
export const handReadable = (v: {
  line: ReceiptLine & Partial<Pick<BankLine, 'receipt_name'>>; accountGate: string | null; madoDocument: string | null
}): boolean => {
  const read = handReadOf(v.line)
  return handReceipt(v.line) && (!read || read.unread === 'failed') && handPdfLike(v.line) && !v.accountGate && !v.madoDocument
}

// A search as the page gets it: the receipt's text and its e-mail's stay on the server (D23: a
// hand read's text too)
export function receiptSearchForPage(s: BankLineReceiptSearch | null): BankLineReceiptSearch | null {
  return s ? {
    ...s, text: null, chosen: s.chosen ? { ...s.chosen, body_text: null } : null,
    ...(s.hand ? { hand: { ...s.hand, text: null } } : {}),
  } : null
}
