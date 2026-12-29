import type { SupabaseClient } from '@supabase/supabase-js'

// The browser stores money itself, and the answer can get lost on its way back: the page reads „Load failed“, though the
// row is there. So what was typed gets its ids here and keeps them from try to try until the page knows it is stored: a
// second try meets the first one's rows and stores no others (insertPayments, recordRefund in lib/services/payments.ts).
export function tryIds() {
  let ids: Record<string, string[]> = {}
  return {
    // `shown`: what the page lists. Once it lists a try's row, the same typed again is another payment.
    give: <T extends object>(rows: T[], shown: readonly { id: string }[]): (T & { id: string })[] => {
      const typed = JSON.stringify(rows)
      if (shown.some(row => ids[typed]?.includes(row.id))) delete ids[typed]
      const own = (ids[typed] ??= rows.map(() => crypto.randomUUID()))
      return rows.map((row, i) => ({ ...row, id: own[i] }))
    },
    stored: () => { ids = {} },
  }
}

// What each new row was sent as so far, by the id its page made for it
const sent = new Map<string, Record<string, unknown>[]>()

// A new row under the id its page made for it (`newId`). When an earlier try was stored and only its answer got lost,
// this one stores no second row. It changes that one, and only in what was typed differently since: another device may
// have changed the rest meanwhile. A page loaded anew knows of no earlier try and writes all of it. `unbilled`: an entry
// billed by now stays as it was billed, and no row comes back.
export async function insertOnce(supabase: SupabaseClient, table: string, row: object, newId?: string, unbilled = false) {
  const before = (newId && sent.get(newId)) || []
  if (newId) sent.set(newId, [...before, row as Record<string, unknown>])
  const first = await supabase.from(table).insert(newId ? { id: newId, ...row } : row).select('*')
  if (!newId || first.error?.code !== '23505') return first
  const typed = Object.entries(row).filter(([column, value]) => !before.length || before.some(was => JSON.stringify(was[column]) !== JSON.stringify(value)))
  const change = supabase.from(table).update(Object.fromEntries(typed)).eq('id', newId)
  const again = typed.length
    ? await (unbilled ? change.is('invoiced_document_id', null) : change).select('*')
    : await supabase.from(table).select('*').eq('id', newId)
  // Nothing under this id: another unique column refused the row
  return unbilled || again.error || again.data.length ? again : first
}
