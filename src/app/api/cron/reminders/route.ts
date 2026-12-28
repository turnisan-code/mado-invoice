import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { authorizeCron } from '@/lib/utils/cron'
import {
  sendGmail, reminderFigures, reminderVariables, reminderTemplates, daysBetween, appOrigin, ensurePortalLink, type MailAttachment,
} from '@/lib/utils/reminder'
import { today, addDays, viennaDate } from '@/lib/utils/document'
import { markOverdueInvoices } from '@/lib/utils/overdue'
import { getIssuedPdf } from '@/lib/pdf/snapshot'
import type { PdfDocument } from '@/lib/pdf/render'
import { invoiceTotals } from '@/lib/pdf/reminder'
import { fillSubject, fillTemplate, templateLang, usesVariable } from '@/lib/templates'
import { logEvent } from '@/lib/events'
import { heldBackAddress, unattendedCopies } from '@/lib/services/email-compose'
import { reminderFiles } from '@/lib/services/reminders'
import type { Settings } from '@/types'
import { clearGoogleTokens, getAuthorizedGoogle, isGoogleAuthError } from '@/lib/google/client'
import { GOOGLE_REAUTH_CODE, GOOGLE_REAUTH_MESSAGE } from '@/lib/google/reauth'
import { isBookamatConfigured, isGoogleExpired } from '@/lib/public-settings'
import { autoSyncBookamat, type AutoSyncResult } from '@/lib/bookamat'
import { pruneActions } from '@/lib/mcp/oauth/store'

export const maxDuration = 60
// No reminder starts later than this in the run: cut off between sending one and recording it, the
// client would get the same one again the next day.
const START_UNTIL = 45_000

type Skipped = { number: string; reason: string }

const HELD_BACK = {
  written: 'address written by Claude: save the client in Mado to confirm it',
  unchecked: 'address not plain ASCII on a client with addresses written by Claude: save the client in Mado to confirm it',
  changed: 'client changed from a Claude connection: save the client in Mado to confirm it',
  payments: 'payments changed from a Claude connection: confirm them on the invoice in Mado',
} as const

// Settings → Bookamat → sync automatically: paid invoices and refunds not in Bookamat yet, each
// result in the log. Runs before the reminders, whatever their settings, and every Bookamat call
// ends by the step's deadline, so the reminders keep more than half of the function's time. A
// document of a client Claude changed, or one whose payments or refunds Claude changed, is held
// back until the owner confirms it in Mado (autoSyncBookamat), as its reminders are below.
async function bookamatStep(supabase: ReturnType<typeof createServiceClient>, settings: Settings): Promise<AutoSyncResult[] | { error: string }> {
  if (!isBookamatConfigured(settings)) {
    console.warn('[cron/bookamat] skipped: automatic sync is on, but Bookamat is not fully configured')
    return { error: 'not_configured' }
  }
  try {
    const results = await autoSyncBookamat(supabase, settings, async id => getIssuedPdf(supabase, id, 'on_demand'), { limit: 8, deadline: Date.now() + 25_000 })
    if (!results.length) console.log('[cron/bookamat] nothing to sync')
    for (const r of results) {
      if (r.held) console.log(`[cron/bookamat] ${r.number} held back: ${r.held}`)
      else if (r.ok) console.log(`[cron/bookamat] ${r.number}: ${r.bookings?.length ? `booked ${r.bookings.join(', ')}` : 'already in Bookamat'}`)
      else console.error(`[cron/bookamat] ${r.number} failed: ${r.error}`)
    }
    return results
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    console.error('[cron/bookamat] skipped:', error)
    return { error }
  }
}

export async function GET(req: NextRequest) {
  const denied = authorizeCron(req)
  if (denied) return denied

  const started = Date.now()
  const supabase = createServiceClient()

  // Flip past-due invoices to 'overdue' first; reminders below only see that status.
  await markOverdueInvoices(supabase)

  // What Claude prepared, kept 90 days at most for every connection (lib/mcp/oauth/store.ts)
  await pruneActions(supabase).catch(err => console.error('[cron/reminders] pruning Claude\'s actions failed:', err?.code, err?.message))

  const { data: settingsRow } = await supabase.from('settings').select('*').single()
  const settings = settingsRow as Settings | null
  if (!settings) {
    console.error('[cron/reminders] skipped: settings row missing')
    return NextResponse.json({ skipped: 'settings_missing', overdueMarked: true })
  }
  const bookamat = settings.bookamat_auto_sync ? { bookamat: await bookamatStep(supabase, settings) } : {}

  if (!settings.reminders_enabled) {
    console.log('[cron/reminders] skipped: automatic reminders are turned off in Settings')
    return NextResponse.json({ skipped: 'reminders_disabled', overdueMarked: true, ...bookamat })
  }

  const maxLevel = Math.max(1, settings.reminder_max_level ?? 3)
  const graceDays = settings.reminder_grace_days ?? 7
  const intervalDays = settings.reminder_interval_days ?? 14
  const now = today()

  // Overdue invoices that have not reached the last dunning level yet, with their client.
  const { data: invoices, error } = await supabase
    .from('documents')
    .select('*, document_items(*), payments(*), clients(*)')
    .eq('type', 'invoice')
    .eq('status', 'overdue')
    .lt('reminder_level', maxLevel)

  if (error) return NextResponse.json({ error: error.message, ...bookamat }, { status: 500 })

  const skipped: Skipped[] = []
  const due: { invoice: PdfDocument; level: number }[] = []
  for (const invoice of (invoices ?? []) as PdfDocument[]) {
    if (!invoice.number || !invoice.due_date) continue

    // First reminder only once the grace period after the due date has passed; every further
    // level only once the interval since the previous reminder has passed.
    const level = (invoice.reminder_level ?? 0) + 1
    if (level === 1) {
      if (now < addDays(invoice.due_date, graceDays)) continue
    } else if (invoice.reminder_sent_at && daysBetween(viennaDate(new Date(invoice.reminder_sent_at)), now) < intervalDays) {
      continue
    }

    const client = invoice.clients
    if (!client) { skipped.push({ number: invoice.number, reason: 'no client' }); continue }
    if (client.reminders_opt_out) { skipped.push({ number: invoice.number, reason: 'client is excluded from automatic reminders' }); continue }
    if (!client.email) { skipped.push({ number: invoice.number, reason: 'client has no email address' }); continue }
    // An address a Claude session wrote onto the client gets no unattended mail until the owner
    // saves the client in Mado (clients.mcp_recipients), nor does one on such a client the app
    // cannot compare with the marks for certain (not printable ASCII); CC entries are left out below.
    const held = heldBackAddress(client)(client.email)
    if (held) {
      skipped.push({ number: invoice.number, reason: HELD_BACK[held] })
      continue
    }
    // Nor does a client a Claude session changed (clients.mcp_written_at, until the owner saves it
    // in Mado): its name, company and address go into the greeting and the Mahnung's address block,
    // unattended, to the client's real address. A client read without the column (that migration
    // not applied) has not been changed by Claude.
    if (client.mcp_written_at) {
      skipped.push({ number: invoice.number, reason: HELD_BACK.changed })
      continue
    }
    // Nor does an invoice whose payments a Claude session recorded, changed or removed
    // (documents.mcp_payments_at, until the owner confirms them on the invoice page): removing one
    // reopens a paid invoice or raises what is open, so the Mahnung would ask the client for money
    // it paid. An invoice read without the column (that migration not applied) has none.
    if (invoice.mcp_payments_at) {
      skipped.push({ number: invoice.number, reason: HELD_BACK.payments })
      continue
    }
    if (invoiceTotals(invoice).balance_due <= 0.005) { skipped.push({ number: invoice.number, reason: 'nothing outstanding' }); continue }
    due.push({ invoice, level })
  }

  for (const s of skipped) console.log(`[cron/reminders] ${s.number} skipped: ${s.reason}`)

  if (!due.length) {
    console.log(`[cron/reminders] no reminder due (${skipped.length} skipped)`)
    return NextResponse.json({ sent: 0, skipped, ...bookamat })
  }

  // Without Gmail nothing can go out; say so in the log, with what is waiting, instead of
  // returning quietly. The owner sends these from the invoice page (PDF + own email app).
  if (!settings.gmail_refresh_token || !settings.gmail_email) {
    const waiting = due.map(d => `${d.invoice.number} (level ${d.level})`)
    const expired = isGoogleExpired(settings)
    const reason = expired
      ? `the Google connection for ${settings.gmail_email} expired or was revoked (invalid_grant) — reconnect in Settings`
      : 'Gmail is not connected'
    console.warn(`[cron/reminders] skipped: ${reason}; ${due.length} reminder(s) due and not sent: ${waiting.join(', ')}`)
    return NextResponse.json({
      sent: 0, skipped: expired ? 'gmail_expired' : 'gmail_not_connected', due: waiting, skippedInvoices: skipped,
      ...(expired ? { code: GOOGLE_REAUTH_CODE } : {}), ...bookamat,
    })
  }

  const auth = getAuthorizedGoogle(settings, supabase)
  const origin = appOrigin(req.nextUrl.origin)
  let sent = 0
  let reauth = false
  const errors: string[] = []

  for (const [i, { invoice, level }] of due.entries()) {
    if (Date.now() - started > START_UNTIL) {
      errors.push(`left for the next run, the time was up: ${due.slice(i).map(d => d.invoice.number).join(', ')}`)
      break
    }
    const client = invoice.clients!
    const number = invoice.number!
    const lang = templateLang(invoice.language)
    const tpl = reminderTemplates(settings, lang, level)

    let portalLink = ''
    if (usesVariable(tpl.subject, 'portal_link') || usesVariable(tpl.body, 'portal_link')) {
      try {
        portalLink = await ensurePortalLink(supabase, invoice, origin)
      } catch (linkErr) {
        console.warn(`[cron/reminders] portal link unavailable for ${number}:`, linkErr)
      }
    }

    // Without its PDFs the reminder waits for the next run, at the level it has.
    const totals = invoiceTotals(invoice)
    let attachments: MailAttachment[]
    try {
      attachments = await reminderFiles(supabase, invoice, settings, level)
    } catch (err) {
      errors.push(`${number}: not sent, a PDF could not be made (${err instanceof Error ? err.message : String(err)})`)
      continue
    }

    const figures = reminderFigures({ dueDate: invoice.due_date, balance: totals.balance_due, issuer: settings, level, lang })
    const vars = reminderVariables({ doc: invoice, client, issuer: settings, totals, figures, portalLink })
    const subject = fillSubject(tpl.subject, vars)
    const { cc, heldBack } = unattendedCopies(client)
    if (heldBack) {
      console.log(`[cron/reminders] ${number}: ${heldBack} CC address(es) written by Claude (or not plain ASCII on a client with such addresses) left out; save the client in Mado to confirm them`)
    }

    try {
      await sendGmail(auth, {
        from: settings.gmail_email,
        to: client.email,
        cc,
        subject,
        body: fillTemplate(tpl.body, vars),
        attachments,
      })

      const sentAt = new Date().toISOString()
      const record = () => supabase.from('documents').update({ reminder_sent_at: sentAt, reminder_level: level }).eq('id', invoice.id)
      const [{ error: markErr }, { error: logErr }] = await Promise.all([
        record().then(first => (first.error ? record() : first)),
        supabase.from('reminder_log').insert({ document_id: invoice.id, level, sent_at: sentAt, to_email: client.email, subject }),
      ])
      if (markErr) errors.push(`${number}: sent but reminder level not recorded (${markErr.message})`)
      if (logErr) errors.push(`${number}: sent but reminder_log not written (${logErr.message})`)
      await logEvent(supabase, invoice.id, 'reminder_sent', {
        level, to: client.email, ...(cc.length ? { cc } : {}), subject, automatic: true,
        attachments: attachments.map(a => a.filename),
      })

      sent++
    } catch (err) {
      if (isGoogleAuthError(err)) {
        // Every further send would fail the same way; stop and leave Settings showing the expired state.
        console.error(`[cron/reminders] stopped: the Google connection for ${settings.gmail_email} expired or was revoked (invalid_grant)`)
        await clearGoogleTokens(supabase, settings.id)
        errors.push(`${number}: ${GOOGLE_REAUTH_MESSAGE}`)
        reauth = true
        break
      }
      errors.push(`${number}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (errors.length) console.error(`[cron/reminders] sent=${sent} errors=${errors.length}`, errors)
  else console.log(`[cron/reminders] sent=${sent}`)
  return NextResponse.json({ sent, errors, skipped, ...(reauth ? { code: GOOGLE_REAUTH_CODE } : {}), ...bookamat })
}
