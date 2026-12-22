import { NextRequest, NextResponse } from 'next/server'
import { apiError, invalidJson, isUuid, readJsonObject, requireUser, settingsUnavailable } from '@/lib/auth'
import { expenseError } from '@/lib/expenses/api'
import { LINE_SETTINGS_COLUMNS } from '@/lib/expenses/input'
import { classifyDeps, classifyLine, type ClassifySettings } from '@/lib/expenses/classify'

// One line's classification in its own request (lib/expenses/classify.ts CLASSIFY_MAX_DURATION_S):
// the year's lists and the examples within 20 s, Claude's answer within 50 s, then it is kept
export const maxDuration = 60

// „KI fragen“ / „Erneut fragen“ for one statement line (PR 9c): Claude Opus 5.6 classifies a debit
// no Buchungsregel and no fixed rule books, or a credit that pays no Mado invoice; its answer is
// kept on the line and the line's row is answered as the engine builds it. `auto`: the page's run
// after an upload — only from the switch-over date on, and only for a line not asked yet or whose
// last attempt failed (decision D14). `dryRun`: „Probelauf“, asked as above, nothing written; the
// answer says which past bookings Claude was given as examples (`examples`). Bookamat is only read.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startedAt = Date.now()
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { supabase } = auth
  const { id } = await params
  if (!isUuid(id)) return apiError(404, 'not_found', 'Statement line not found')
  const body = await readJsonObject(req)
  if (!body) return invalidJson()
  if (Object.keys(body).some(k => k !== 'dryRun' && k !== 'auto')) return apiError(400, 'invalid_request', 'Only dryRun and auto can be set')
  for (const key of ['dryRun', 'auto'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') return apiError(400, 'invalid_request', `Invalid ${key}`)
  }
  const { data: settings, error } = await supabase.from('settings').select(LINE_SETTINGS_COLUMNS).single()
  if (error || !settings) return settingsUnavailable(error)

  try {
    return NextResponse.json(await classifyLine(supabase, id, settings as unknown as ClassifySettings, classifyDeps(), {
      dryRun: body.dryRun === true, auto: body.auto === true, startedAt,
    }))
  } catch (err) {
    return expenseError(err)
  }
}
