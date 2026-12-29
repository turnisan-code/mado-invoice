// The payment „Bezahlt“ records for what is open on an invoice.
import { createHash } from 'node:crypto'

// Its id follows from the invoice and the payments the balance was counted from: the first of the
// invoice's numbered ids that none of them has. Counted twice at the same moment (a second tap,
// another device) it is the same, and the database takes it once. It goes by the whole id of the
// invoice, as a payment under another invoice's id would be left out without a word. And by how many
// lines about payments its history has: a page that still shows a removed one would otherwise remove the
// one recorded anew in its place. The line about recording counts too, as the one about removing is
// missing when the answer to „Entfernen“ got lost.
export function closingPaymentId(invoiceId: string, payments: { id: string }[], lines: number): string {
  for (let n = 0; ; n++) {
    const hex = createHash('sha256').update(`paid:${invoiceId}:${lines}:${n}`).digest('hex')
    const id = [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join('-')
    if (!payments.some(p => p.id === id)) return id
  }
}
