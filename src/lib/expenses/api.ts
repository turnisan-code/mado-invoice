// The expense routes' error answers (PR 9a). What they accept: lib/expenses/input.ts.
import { NextResponse } from 'next/server'
import { BookamatError } from '@/lib/bookamat'
import { ReceiptError } from './receipts'
import { ClassifyError } from './classify'
import { EntryChanged } from './receipt-entry'

// A BookamatError (or any error) as the routes answer it: what the owner can fix is a 400,
// a booking whose fate is open a 409, Bookamat failing a 502, the database a 500. A receipt's
// or a classification's refusal with its own code and status (the page shows its words).
export function expenseError(err: unknown): NextResponse {
  // Job 2: with the entry another device saved, to choose from
  if (err instanceof EntryChanged) return NextResponse.json({ error: err.message, code: err.code, current: err.current }, { status: err.status })
  if (err instanceof ReceiptError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
  if (err instanceof ClassifyError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
  if (err instanceof BookamatError) {
    const status = err.code === 'database' || err.code === 'db_write' ? 500
      : err.code === 'forget_not_found' || err.code === 'not_found' || err.code === 'receipt_gone' ? 404
      : err.code === 'in_progress' || err.code === 'unknown_outcome' || err.code === 'forget_still_booked' || err.code === 'unconfirmed' || err.code === 'held' ? 409
      : err.code === 'preview' ? 403
      : err.code === 'timeout' || err.code === 'network' || (err.code === 'bookamat' && err.status >= 500) ? 502
      // Bookamat busy or at its limit: nothing was booked, it takes requests again later; D24: the
      // storage failed to give a Beleg („Beleg anhängen“), it may give it later
      : err.code === 'busy' || err.code === 'rate_limited' || err.code === 'receipt_load_failed' ? 503
      : 400
    return NextResponse.json({ error: err.message, code: err.code, detail: err.detail, details: err.detail }, { status })
  }
  console.error('[expenses]', err)
  return NextResponse.json({ error: err instanceof Error ? err.message : String(err), code: 'server_error' }, { status: 500 })
}
