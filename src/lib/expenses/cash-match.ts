// Whether a receipt the owner paid in cash and a debit of the statement may be one purchase: „Bar“
// tapped for what the card paid. Asked both ways — of a cash receipt before it is booked, and of a
// debit once one is (lines.ts) — and always asked: never put away, never booked over it.
//
// Pure and client-safe.
import type { PhotoRead, ReceiptEntry } from '@/types'
import type { EasybankTransaction } from './types'
import { cardDay, cardForeignAmount, payDay } from './booking-dates'
import { cents } from './money'
import { isMealAccount } from './receipt-data'
import type { ReceiptRead } from './receipt-match'

type Foreign = { amount: number; currency: string } | null
export type CashSide = { paidOn: string; total: number; bill: number | null; tips: boolean; foreign: Foreign }

const near = (a: number, b: number) => Math.abs(cents(a) - cents(b)) <= 2
const dayNo = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000

export function cashSide(r: { paid_on: string; total: number; entry: ReceiptEntry | null; read: ReceiptRead | null; photo: PhotoRead | null }): CashSide {
  return {
    paidOn: r.paid_on, total: Number(r.total), bill: r.entry?.bill ?? null, tips: !!r.photo?.is_restaurant || isMealAccount(r.entry?.account),
    foreign: r.read?.foreign_total != null && r.read.currency ? { amount: r.read.foreign_total, currency: r.read.currency.trim().toUpperCase() } : null,
  }
}

/**
 * The debit is what was paid (2 cents off at most), with or without the bank's fee, or the printed amount
 * in another currency; of a restaurant's card payment anything from the bill to a quarter more, as the
 * tip entered may be wrong. Paid by card on the receipt's day or the next, or, where the bank names no
 * card day, posted up to a week later.
 */
export function cashHit(c: CashSide, tx: EasybankTransaction): boolean {
  const day = cardDay(tx)
  const gap = dayNo(day ?? tx.date) - dayNo(c.paidOn)
  if (!(gap >= 0 && gap <= (day ? 1 : 7))) return false
  const debits = [tx.amount, tx.net_amount ?? tx.amount]
  if (debits.some(d => near(d, c.total))) return true
  const stamp = cardForeignAmount(tx)
  if (stamp && c.foreign && stamp.currency === c.foreign.currency && near(stamp.amount, c.foreign.amount)) return true
  const { bill } = c
  return c.tips && payDay(tx).card && bill != null && debits.some(d => cents(d) >= cents(bill) - 2 && (cents(d) - cents(bill)) * 4 <= cents(bill))
}

// Two receipts of one bill: the same day, and the same total or bill (the tip only on one of them)
export const sameBill = (a: CashSide, b: CashSide): boolean =>
  a.paidOn === b.paidOn && (near(a.total, b.total) || (a.bill != null && b.bill != null && near(a.bill, b.bill)))
