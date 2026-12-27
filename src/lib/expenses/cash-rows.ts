// The receipts paid in cash that are booked or being booked (cash_receipts), as other steps read them:
// the statement's duplicate check, „Belege“, and a save of the owner's entry. One waiting to be booked is
// no row: its photo lies in the inbox like any other.
//
// Server only.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankLinePending, PhotoRead, ReceiptData, ReceiptEntry } from '@/types'
import { BookamatError } from '@/lib/bookamat'
import { CLAIM_TTL_MS } from './post-booking'
import { isMealAccount, receiptTitle } from './receipt-data'
import type { ReceiptRead } from './receipt-match'

// The Mado of today runs on a database without the table until its SQL has run. PGRST200: it is asked for
// with its bookings, and an older PostgREST, or one that finds only the table, misses the link between them
const NO_TABLE = new Set(['PGRST205', 'PGRST200', '42P01'])
export const noCashTable = (error: { code?: string } | null | undefined): boolean => NO_TABLE.has(error?.code ?? '')

type Booking = { booking_id: string; year: number; amount: number; booked_on: string | null; pdf_attached_at: string | null }
export type CashRow = {
  id: string; sha256: string; path: string; paid_on: string; total: number; status: 'open' | 'booked'
  read: { read?: ReceiptRead | null; photo?: PhotoRead | null; unread?: string | null; name?: string; at?: string } | null
  data: ReceiptData; bookamat_claim: string | null; bookamat_pending: BankLinePending | null; created_at: string
  bookamat_bookings: Booking[]
}
export const CASH_COLUMNS = 'id, sha256, path, paid_on, total, status, read, data, bookamat_claim, bookamat_pending, created_at, bookamat_bookings(booking_id, year, amount, booked_on, pdf_attached_at)'

// As Mado names its booking; one made by hand and chosen here has another title there
export function cashTitle(r: Pick<CashRow, 'data' | 'paid_on'>): string {
  const e = entryOfCash(r)
  return e?.title.trim() || receiptTitle({ meal: isMealAccount(e?.account), merchant: e?.merchant ?? '', with: e?.with ?? '', date: r.paid_on }).title || 'Barbeleg'
}
export const entryOfCash = (r: Pick<CashRow, 'data'>): ReceiptEntry | null => r.data?.entry ?? null

/** Those paid from `from` to `until`; none where the table is not there yet. */
export async function cashPaidIn(supabase: SupabaseClient, from: string, until: string): Promise<CashRow[]> {
  const { data, error } = await supabase.from('cash_receipts').select(CASH_COLUMNS).gte('paid_on', from).lte('paid_on', until).order('created_at').order('id').limit(1000)
  if (error && !noCashTable(error)) throw new BookamatError('database', error.message)
  return error ? [] : ((data ?? []) as unknown as CashRow[])
}

/** The one with these bytes, or whose photo lay at `path` in the inbox. */
export async function cashWith(supabase: SupabaseClient, by: 'sha256' | 'path', value: string): Promise<CashRow | null> {
  return (await cashOfAll(supabase, by, [value]))[0] ?? null
}
export async function cashOfAll(supabase: SupabaseClient, by: 'sha256' | 'path' | 'id', values: readonly string[]): Promise<CashRow[]> {
  if (!values.length) return []
  const { data, error } = await supabase.from('cash_receipts').select(CASH_COLUMNS).in(by, values)
  if (error && !noCashTable(error)) throw new BookamatError('database', error.message)
  return error ? [] : ((data ?? []) as unknown as CashRow[])
}

// 'left': a request that ended before it sent anything; the next list or tap clears it away
export function cashStateOf(r: Pick<CashRow, 'status' | 'bookamat_pending' | 'bookamat_claim' | 'created_at'>, now: number): 'booked' | 'running' | 'unclear' | 'left' {
  if (r.status === 'booked') return 'booked'
  const young = (at: string | null) => !!at && Date.parse(at) > now - CLAIM_TTL_MS
  if (young(r.bookamat_claim)) return 'running'
  if (r.bookamat_pending) return 'unclear'
  return young(r.created_at) ? 'running' : 'left'
}

/** The booking of a row; PostgREST answers one or a list. */
export const bookingOf = (r: Pick<CashRow, 'bookamat_bookings'>): Booking | null => [r.bookamat_bookings ?? []].flat()[0] ?? null
export const cashPhoto = (id: string): string => `cash/${id}.jpg`

// A card payment booked as cash may only show once the next monthly statement is loaded: „Buchung vergessen“
// must still be there then
const SHOWN_MS = 60 * 86_400_000
/** What „Belege“ lists: every one that is not settled or whose booking lacks its photo, and the booked of 60 days. */
export async function cashListed(supabase: SupabaseClient, now: number): Promise<CashRow[]> {
  const [shown, bare] = await Promise.all([
    supabase.from('cash_receipts').select(CASH_COLUMNS).or(`status.eq.open,created_at.gt."${new Date(now - SHOWN_MS).toISOString()}"`).order('created_at', { ascending: false }).order('id').limit(500),
    supabase.from('bookamat_bookings').select('cash_receipt_id').not('cash_receipt_id', 'is', null).is('pdf_attached_at', null).limit(100),
  ])
  if (shown.error && noCashTable(shown.error)) return []
  const error = shown.error ?? bare.error
  if (error) throw new BookamatError('database', error.message)
  const rows = (shown.data ?? []) as unknown as CashRow[]
  const older = ((bare.data ?? []) as { cash_receipt_id: string }[]).map(b => b.cash_receipt_id).filter(id => !rows.some(r => r.id === id))
  return [...rows, ...await cashOfAll(supabase, 'id', older)]
}
