import { NextRequest, NextResponse } from 'next/server'
import { apiError, invalidJson, readJsonObject, requireUser, settingsUnavailable } from '@/lib/auth'
import { BookamatError, fetchBookamatAccounts, orYearBefore, refusedForNow, sameAccounts } from '@/lib/bookamat'
import { today } from '@/lib/utils/document'

// Lists the current year's Bookamat accounts for the Settings pickers, the year before's while it is
// `missing` in Bookamat. Their year goes back with them: Settings stores it, because Bookamat account ids
// differ per fiscal year. `from`: the year the accounts chosen there are of; when it is another, `same`
// says which they are in this one.
// The lists one after another, each page in Bookamat's turn: together within 25 s of the route's 30
export const maxDuration = 30
const READS_MS = 25_000

export async function POST(req: NextRequest) {
  const deadline = Date.now() + READS_MS
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth

  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  const { username, country } = body
  if (typeof username !== 'string' || !username.trim() || typeof country !== 'string' || !/^[a-z]{2}$/.test(country)) {
    return apiError(400, 'invalid_request', 'username and a two-letter country are required')
  }
  if (body.apiKey !== undefined && typeof body.apiKey !== 'string') {
    return apiError(400, 'invalid_request', 'Invalid apiKey')
  }

  let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  if (!apiKey) {
    const { data: settings, error } = await supabase.from('settings').select('bookamat_api_key').single()
    if (error) return settingsUnavailable(error)
    apiKey = settings?.bookamat_api_key ?? ''
  }
  if (!apiKey) return NextResponse.json({ error: 'apiKey is required', code: 'not_configured' }, { status: 400 })

  try {
    const creds = { username: username.trim(), apiKey, country }
    const { lists: accounts, year, missing } = await orYearBefore(Number(today().slice(0, 4)), y => fetchBookamatAccounts(creds, y, deadline))
    const from = Number(body.from)
    // Not readable: nothing is loaded, and what is chosen stays. Only a year Bookamat doesn't have names nothing
    const before = Number.isInteger(from) && from > 2000 && from !== year
      ? await fetchBookamatAccounts(creds, from, deadline).catch(err => { if (err instanceof BookamatError && err.code === 'year_missing') return null; throw err })
      : null
    return NextResponse.json({ ...accounts, year, missing, ...(before ? { same: sameAccounts(before, accounts) } : {}) })
  } catch (err) {
    const e = err instanceof BookamatError ? err : null
    // Busy or at its limit: nothing wrong with the settings, Bookamat takes requests again later
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Bookamat request failed', code: e?.code, detail: e?.detail }, { status: refusedForNow(e?.code) ? 503 : 400 })
  }
}
