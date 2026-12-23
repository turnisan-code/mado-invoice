// What the drop route (/api/bank-lines/drop) answers, in words: for „Belege ablegen“ and for „Zeile
// wählen“ under „Belege“.
import type { DictKey, TFn } from '@/lib/i18n'
import { apiErrorMessage } from '@/lib/api-errors'
import type { DropOpen } from '@/lib/expenses/drop-match'

// The drop route's refusals shown in its words (D24: the storage failing the PDF too)
const OWN_CODES = new Set(['no_switch', 'receipt_gone', 'not_candidate', 'has_receipt', 'not_attachable', 'reader_missing', 'receipt_load_failed'])

// Why a PDF was not attached, as the result list says it
const REASON_KEY: Partial<Record<DropOpen['reason'], DictKey>> = {
  no_match: 'expenses.drop.reason.noMatch',
  ambiguous: 'expenses.drop.reason.ambiguous',
  amount: 'expenses.drop.reason.amount',
  only_amount: 'expenses.drop.reason.onlyAmount',
  credit_note: 'expenses.drop.reason.creditNote',
  not_invoice: 'expenses.drop.reason.notInvoice',
  unreadable: 'expenses.drop.reason.unreadable',
  not_pdf: 'expenses.drop.reason.notPdf',
  too_large: 'expenses.drop.reason.tooLarge',
  image_too_large: 'expenses.drop.reason.imageTooLarge',
  pages: 'expenses.drop.reason.pages',
  changed: 'expenses.drop.reason.changed',
  removed: 'expenses.drop.reason.removed',
}

export function reasonText(t: TFn, r: DropOpen): string {
  const key = REASON_KEY[r.reason]
  if (key) return t(key)
  if (r.reason === 'duplicate') return t('expenses.drop.reason.duplicate', { line: r.line ?? '' })
  if (r.reason === 'booking') return t('expenses.drop.reason.booking', { line: r.line ?? '' })
  if (r.reason === 'not_bookable') return t('expenses.drop.reason.notBookable', { reason: r.text ?? '' })
  const taken = r.taken
  if (!taken) return t('expenses.drop.reason.noMatch')
  if (taken.state === 'pending') return t('expenses.drop.reason.booking', { line: taken.label })
  return t(taken.state === 'has_receipt' ? 'expenses.drop.reason.taken.hasReceipt' : taken.state === 'booked' ? 'expenses.drop.reason.taken.booked' : 'expenses.drop.reason.taken.skipped', { line: taken.label })
}

export async function failText(t: TFn, res: Response | null): Promise<string> {
  if (!res) return t('messages.network')
  const body = await res.json().catch(() => ({})) as { error?: unknown; code?: unknown }
  if (typeof body.error === 'string' && body.error && typeof body.code === 'string' && OWN_CODES.has(body.code)) return body.error
  return apiErrorMessage(t, body)
}
