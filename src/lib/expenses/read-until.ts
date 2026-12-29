// How far the bank statement was read: the day of the newest line stored, where the next export starts
// („Kontoauszug bis …“ on the dashboard, „Zuletzt gelesen bis …“ at the upload box). The lines of every easybank file
// are stored, also of an account Mado does not book: one read further must not move the day of the owner's own.
import type { SupabaseClient } from '@supabase/supabase-js'
import { expenseOwnerOf, type OwnerSettings } from './owner'
import { normIban } from './own-transfer'

export type ReadUntil = { booked_on: string; statement_iban: string }

/** Of these lines the one that counts: the newest of the first business account that has any (the one on the invoices
    comes first), and without such an account the newest there is. */
export function lastRead(lines: readonly ReadUntil[], businessIbans: readonly string[]): ReadUntil | null {
  const own = businessIbans.map(normIban)
  const place = (l: ReadUntil) => (own.includes(l.statement_iban) ? own.indexOf(l.statement_iban) : own.length)
  return [...lines].sort((a, b) => place(a) - place(b) || b.booked_on.localeCompare(a.booked_on))[0] ?? null
}

export async function readUntil(supabase: SupabaseClient, settings: OwnerSettings | null): Promise<ReadUntil | null> {
  const { businessIbans } = expenseOwnerOf(settings ?? {})
  const newest = await Promise.all([...businessIbans, null].map(async iban => {
    const lines = supabase.from('bank_lines').select('booked_on, statement_iban')
    const { data } = await (iban ? lines.eq('statement_iban', normIban(iban)) : lines).order('booked_on', { ascending: false }).order('id').limit(1).throwOnError()
    return data as ReadUntil[]
  }))
  return lastRead(newest.flat(), businessIbans)
}
