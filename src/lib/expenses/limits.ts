// How much the „Kontoauszug“ takes at once (PR 9a): one answer of the page stays well under the
// platform's response size. Client-safe.
export const MAX_LINES = 1500
// Lines per booking request („N buchen“ sends them in turns) and per batch Claude prepares (9d,
// the owner's answer to Q8)
export const MAX_BOOK = 25
