import { NextResponse } from 'next/server'
import { requireUser, settingsUnavailable } from '@/lib/auth'
import {
  BOOKAMAT_SETTINGS_COLUMNS, BookamatError, credentialsOf, fetchBookamatAccounts, recordBookamatError as storeBookamatError, refusedForNow, sameAccounts, settingsT,
  type AccountKind, type BookamatSettings,
} from '@/lib/bookamat'
import { bookamatErrorMessage } from '@/lib/bookamat-client'
import { bookamatWritesAllowed } from '@/lib/deployment'
import { isBookamatConfigured } from '@/lib/public-settings'
import { today } from '@/lib/utils/document'

// Settings → Bookamat → Test connection: the stored credentials reach Bookamat and every
// configured account still exists in the year it was chosen in and, once that year is over, has one of
// its name in this one (`year`: the year checked last). Success clears the last error.
// On a preview the test only reads: the result is shown, never stored.
// The lists one after another, each page in Bookamat's turn: together within 25 s of the route's 30
export const maxDuration = 30
const READS_MS = 25_000

export async function POST() {
  const deadline = Date.now() + READS_MS
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const recordBookamatError: typeof storeBookamatError = async (...args) => {
    if (bookamatWritesAllowed()) await storeBookamatError(...args)
  }

  const { data, error } = await supabase.from('settings').select(BOOKAMAT_SETTINGS_COLUMNS).single()
  if (error || !data) return settingsUnavailable(error)
  const settings = data as unknown as BookamatSettings
  if (!settings.bookamat_username || !settings.bookamat_api_key) {
    return NextResponse.json({ error: 'Bookamat is not configured', code: 'not_configured' }, { status: 400 })
  }

  const t = settingsT(settings)
  const now = Number(today().slice(0, 4))
  const year = settings.bookamat_accounts_year ?? now
  try {
    const accounts = await fetchBookamatAccounts(credentialsOf(settings), year, deadline)
    // The key is right, but without a bank and an income account no invoice is booked
    if (!isBookamatConfigured(settings)) {
      const payload = { error: 'Bookamat is not fully configured', code: 'not_configured' as const }
      await recordBookamatError(supabase, settings.id, null, bookamatErrorMessage(t, payload))
      return NextResponse.json(payload, { status: 400 })
    }
    const checks: [string, number | null, AccountKind][] = [
      ['bank', settings.bookamat_bank_account_id, 'bankAccounts'],
      ['cash', settings.bookamat_cash_account_id, 'bankAccounts'],
      ['income', settings.bookamat_cost_account_id, 'costAccounts'],
      ['vat0', settings.bookamat_vat_account_0, 'vatAccounts'],
      ['vatRc', settings.bookamat_vat_account_rc, 'vatAccounts'],
      ['vatNonEu', settings.bookamat_vat_account_non_eu, 'vatAccounts'],
      ['vat10', settings.bookamat_vat_account_10, 'vatAccounts'],
      ['vat13', settings.bookamat_vat_account_13, 'vatAccounts'],
      ['vat20', settings.bookamat_vat_account_20, 'vatAccounts'],
    ]
    const missing = checks.filter(([, id, kind]) => id != null && !accounts[kind].some(a => a.id === id)).map(([key]) => key)
    if (missing.length) {
      // Saved before the year was stored, the ids may be from another year: choose them again.
      const payload = settings.bookamat_accounts_year == null
        ? { error: `Configured Bookamat accounts not found in ${year}: ${missing.join(', ')}`, code: 'accounts_stale' as const, detail: {} }
        : { error: `Configured Bookamat accounts missing in ${year}: ${missing.join(', ')}`, code: 'account_missing' as const, detail: { year, account: missing.join(', ') } }
      await recordBookamatError(supabase, settings.id, null, bookamatErrorMessage(t, payload))
      return NextResponse.json(payload, { status: 400 })
    }
    if (year < now) {
      const same = sameAccounts(accounts, await fetchBookamatAccounts(credentialsOf(settings), now, deadline))
      const gone = new Set(checks.flatMap(([, id, kind]) => (id != null && same[kind][id] == null ? [accounts[kind].find(a => a.id === id)!.title] : [])))
      if (gone.size) {
        const account = [...gone].join(', ')
        const payload = { error: `Configured Bookamat accounts missing in ${now}: ${account}`, code: 'account_missing' as const, detail: { year: now, account } }
        await recordBookamatError(supabase, settings.id, null, bookamatErrorMessage(t, payload))
        return NextResponse.json(payload, { status: 400 })
      }
    }
    await recordBookamatError(supabase, settings.id, null, null)
    return NextResponse.json({ ok: true, year: Math.max(year, now) })
  } catch (err) {
    const e = err instanceof BookamatError ? err : null
    const payload = { error: err instanceof Error ? err.message : 'Bookamat request failed', code: e?.code, detail: e?.detail }
    await recordBookamatError(supabase, settings.id, null, bookamatErrorMessage(t, payload))
    return NextResponse.json(payload, { status: refusedForNow(e?.code) ? 503 : 502 })
  }
}
