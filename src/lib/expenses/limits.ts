// How much the „Kontoauszug“ takes at once (PR 9a): one answer of the page stays well under the
// platform's response size. Client-safe.
export const MAX_LINES = 1500
// Lines per booking request („N buchen“ sends them in turns) and per batch Claude prepares (9d,
// the owner's answer to Q8)
export const MAX_BOOK = 25
// D23: a PDF Mado reads at most (a Gmail part, a Beleg uploaded by hand); client-safe, so the page
// never imports gmail.ts
export const PDF_MAX_BYTES = 10 * 1024 * 1024
// D23: PDFs dropped on „Kontoauszug“ at once („Belege ablegen“)
export const DROP_MAX_FILES = 30
