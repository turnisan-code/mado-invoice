// What a photo of a Beleg asks before its debit is booked (Job 2): a bill with several VAT rates, a
// tip or a rate Mado could not read is not booked as a whole at a Buchungsregel's one rate.
//
// Pure and client-safe: imports only ./money and types.
import type { PhotoRead } from '@/types'
import { cents } from './money'

// Two amounts within 2 cents are the same, as everywhere in the expenses
const same = (a: number, b: number) => Math.abs(cents(a) - cents(b)) <= 2

/**
 * A tip only the debit shows: a restaurant's bill read, no tip and no paid total on it, and the debit
 * up to 25 % above it. More is no tip Mado works out, nor is anything above a card slip, which prints
 * what was charged.
 */
export function possibleTip(photo: PhotoRead, debit: number): boolean {
  if (!photo.is_restaurant || photo.card_slip_only || photo.bill == null || photo.tip != null || photo.paid_total != null) return false
  const over = cents(debit) - cents(photo.bill)
  return over > 2 && over * 4 <= cents(photo.bill)
}

/**
 * Whether the owner must look at the photo before its debit is booked: several rates, a tip, a rate
 * not read, only a card slip, or a bill other than the debit (a tip, or something else in between).
 * Of a restaurant also a bill whose rates or total were not read: neither says there is one rate and
 * no tip.
 */
export function photoAsks(photo: PhotoRead, debit: number): boolean {
  if (photo.card_slip_only || photo.vat_unread || photo.tip != null) return true
  if (new Set(photo.vat_lines.map(l => l.vat_percent)).size > 1) return true
  if (photo.is_restaurant && (photo.bill == null || !photo.vat_lines.length)) return true
  return photo.bill != null && !same(photo.bill, debit)
}
