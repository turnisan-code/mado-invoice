import { NextRequest, NextResponse } from 'next/server'
import { apiError, requireUser, settingsUnavailable } from '@/lib/auth'
import { BOOKAMAT_SETTINGS_COLUMNS, credentialsOf, orYearBefore, type BookamatSettings } from '@/lib/bookamat'
import { readCostAccounts, readExpenseAccounts } from '@/lib/expenses/accounts'
import { expenseError } from '@/lib/expenses/api'
import { today } from '@/lib/utils/document'

// The lists one after another, each page in Bookamat's turn: together within 25 s of the route's 30
export const maxDuration = 30
const READS_MS = 25_000

// A year's Bookamat accounts with their details (?year=, default this year): the Buchungsregel
// editor's choices and the row editor's. `list=cost`: the Steuerkonten alone, the other lists empty.
// `before=1`: while the year is `missing` in Bookamat, the lists of the one before (a rule names its accounts)
export async function GET(req: NextRequest) {
  const deadline = Date.now() + READS_MS
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const raw = req.nextUrl.searchParams.get('year')
  const year = raw ? Number(raw) : Number(today().slice(0, 4))
  if (!Number.isInteger(year) || year < 2000 || year > 2999) return apiError(400, 'invalid_request', 'Invalid year')
  const list = req.nextUrl.searchParams.get('list')
  if (list !== null && list !== 'cost') return apiError(400, 'invalid_request', 'Invalid list')
  const { data: settings, error } = await auth.supabase.from('settings').select(BOOKAMAT_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)
  const read = async (y: number) => await (list ? readCostAccounts : readExpenseAccounts)(credentialsOf(settings as unknown as BookamatSettings), y, deadline)
  try {
    if (req.nextUrl.searchParams.get('before') !== '1') return NextResponse.json(await read(year))
    const { lists, missing } = await orYearBefore(year, read)
    return NextResponse.json({ ...lists, missing })
  } catch (err) {
    return expenseError(err)
  }
}
