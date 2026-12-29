// Every failure a tool can meet, as a stable code and an English sentence for Claude: the
// connector's own codes, lifecycle refusals (MI0xx), the API codes the routes use, issue problems,
// e-invoice and Bookamat errors. SQL text, stack traces and anything not recognised never reach
// Claude: unknown database failures are 'database', anything else 'internal' (both logged here).
// A tool, service or action kind reports a failure without adding a code here: McpToolError with
// one of the codes below (a `message` of its own where the dictionary text does not fit, the
// specifics in `details`), a { code, details } object with a code of src/lib/api-errors.ts
// (e.g. 'not_issued', 'no_email', 'expired'), an MI0xx database error, IssueCheckError,
// EInvoiceError or BookamatError.
import { ZodError } from 'zod'
import type { DictKey, TFn, TranslateVars } from '@/lib/i18n'
import { knownApiError } from '@/lib/api-errors'
import { BookamatError } from '@/lib/bookamat'
import { bookamatErrorMessage } from '@/lib/bookamat-client'
import { EInvoiceError } from '@/lib/einvoice/common'
import { lifecycleErrorMessage } from '@/lib/status'
import { IssueCheckError, issueProblemMessage } from '@/lib/utils/issue-checks'
import type { IssueProblem } from '@/types'
import { appUrl } from './config'

export type McpErrorCode =
  | 'invalid_input' | 'not_found' | 'draft_only' | 'scope' | 'deadline' | 'state_changed' | 'label_mismatch'
  | 'too_many_pending' | 'rate_limited' | 'result_too_large' | 'client_in_use' | 'internal'

const MCP_ERROR_KEYS: Record<Exclude<McpErrorCode, 'client_in_use'>, DictKey> = {
  invalid_input: 'mcp.errors.invalidInput',
  not_found: 'mcp.errors.notFound',
  draft_only: 'mcp.errors.draftOnly',
  scope: 'mcp.errors.scope',
  deadline: 'mcp.errors.deadline',
  state_changed: 'mcp.errors.stateChanged',
  label_mismatch: 'mcp.errors.labelMismatch',
  too_many_pending: 'mcp.errors.tooManyPending',
  rate_limited: 'mcp.errors.rateLimited',
  result_too_large: 'mcp.errors.resultTooLarge',
  internal: 'messages.api.server_error',
}

export interface ToolError {
  code: string
  message: string
  details?: Record<string, unknown>
}

// Thrown by tools and services for the connector's own refusals. Without a message the code is
// worded from the dictionary (mcp.errors.*); the specifics (the missing scope, the rate-limit
// window) go in `details`, which reach Claude with it.
export class McpToolError extends Error {
  readonly code: McpErrorCode
  readonly vars?: TranslateVars
  readonly details?: Record<string, unknown>

  constructor(code: McpErrorCode, options: { message?: string; vars?: TranslateVars; details?: Record<string, unknown> } = {}) {
    super(options.message ?? '')
    this.name = 'McpToolError'
    this.code = code
    this.vars = options.vars
    this.details = options.details
  }
}

// The dictionary texts have no placeholders a thrower could leave unfilled; a variant is chosen
// from `details` (client_in_use: in_use, rate_limited: window).
function mcpErrorText(code: McpErrorCode, t: TFn, vars?: TranslateVars, details?: Record<string, unknown>): string {
  if (code === 'client_in_use') return t(details?.in_use === 'projects' ? 'views.clientDelete.hasProjects' : 'clients.form.hasDocuments')
  if (code === 'rate_limited' && details?.window === 'day') return t('mcp.errors.rateLimitedDay')
  return t(MCP_ERROR_KEYS[code], vars)
}

const MCP_CODES = new Set<string>([...Object.keys(MCP_ERROR_KEYS), 'client_in_use'])
const LIFECYCLE_CODE = /^MI0\d\d$/

type CodedError = { code?: unknown; message?: unknown; details?: unknown; hint?: unknown; problems?: unknown }

function isProblemList(value: unknown): value is IssueProblem[] {
  return Array.isArray(value) && value.length > 0 && value.every(p => !!p && typeof p === 'object' && typeof (p as { code?: unknown }).code === 'string')
}

// `extra` says which document they belong to when several were checked.
function problemsError(problems: IssueProblem[], t: TFn, extra?: unknown): ToolError {
  const which = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra as Record<string, unknown> : {}
  return { code: 'incomplete', message: problems.map(p => issueProblemMessage(p, t)).join(' '), details: { ...which, problems } }
}

function zodIssues(err: ZodError): string {
  return err.issues.map(i => `${i.path.length ? i.path.join('.') : 'input'}: ${i.message}`).join('; ')
}

// 'rate_limited' from mcp_authenticate: detail 'minute' or 'day', hint = seconds until the window resets.
function rateLimitDetails(detail: string | null, hint: unknown): Record<string, unknown> {
  const seconds = Number(hint)
  return { window: detail === 'day' ? 'day' : 'minute', ...(Number.isFinite(seconds) && seconds > 0 ? { retry_after_seconds: Math.ceil(seconds) } : {}) }
}

// A database, RPC or route-style error ({ code, message, details }).
function codedError(e: CodedError, t: TFn): ToolError {
  const code = typeof e.code === 'string' ? e.code : ''
  const message = typeof e.message === 'string' ? e.message : ''
  const details = typeof e.details === 'string' ? e.details : null

  // 'rate_limited' and 'too_many_pending' are plain exceptions of 20261105_mcp.sql, told apart by
  // their message.
  if (code === 'rate_limited' || message === 'rate_limited') {
    const limit = rateLimitDetails(details, e.hint)
    return { code: 'rate_limited', message: mcpErrorText('rate_limited', t, undefined, limit), details: limit }
  }
  if (MCP_CODES.has(code)) return { code, message: mcpErrorText(code as McpErrorCode, t, undefined, { in_use: details }) }
  if (LIFECYCLE_CODE.test(code)) {
    switch (code) {
      case 'MI030': return { code, message: t('mcp.errors.notFound') }
      case 'MI031': return { code, message: t('projects.invoice.nothing') }
      case 'MI032': return { code, message: t('projects.invoice.changed') }
      case 'MI033': return { code, message: t('projects.form.deleteBilled') }
      // The template of a recurring schedule (the tools name the schedule).
      case 'MI045': return { code, message: lifecycleErrorMessage({ code, message, details }, t), details: { ...(details ? { schedule_id: details } : {}), recurring_url: appUrl('/recurring') } }
      // A booked payment: only the owner can delete the booking in Bookamat and forget it in Mado.
      case 'MI048': return { code, message: t('mcp.errors.paymentBooked', { booking: details ? `#${details}` : '' }), ...(details ? { details: { booking_id: details } } : {}) }
      case 'MI049': return { code, message: t('mcp.errors.paymentPending') }
      default: return { code, message: lifecycleErrorMessage({ code, message, details }, t), ...(details ? { details: { detail: details } } : {}) }
    }
  }
  if (message === 'too_many_pending') return { code: message, message: mcpErrorText(message, t) }
  if (code === 'PGRST116') return { code: 'not_found', message: t('mcp.errors.notFound') }
  const known = knownApiError(t, { code, error: message, details: e.details })
  if (known) return { code, message: known }
  console.error('[mcp] database error:', code, message)
  return { code: 'database', message: t('messages.api.database') }
}

export function toToolError(err: unknown, t: TFn): ToolError {
  if (err instanceof McpToolError) {
    return {
      code: err.code,
      message: err.message || mcpErrorText(err.code, t, err.vars, err.details),
      ...(err.details ? { details: err.details } : {}),
    }
  }
  if (err instanceof IssueCheckError) return problemsError(err.problems, t)
  if (err instanceof EInvoiceError) return { code: `einvoice_${err.code}`, message: t(`einvoice.errors.${err.code}`) }
  if (err instanceof BookamatError) {
    return { code: `bookamat_${err.code}`, message: bookamatErrorMessage(t, { code: err.code, error: err.message, detail: err.detail }) }
  }
  if (err instanceof ZodError) return { code: 'invalid_input', message: `${t('mcp.errors.invalidInput')} ${zodIssues(err)}` }
  if (err && typeof err === 'object') {
    const e = err as CodedError
    if (isProblemList(e.problems)) return problemsError(e.problems, t, e.details)
    if (typeof e.code === 'string' && e.code) return codedError(e, t)
    // DocumentNotFoundError (src/lib/pdf/render.ts), told apart without importing the PDF renderer.
    if (err instanceof Error && err.message === 'Document not found') return { code: 'not_found', message: t('mcp.errors.notFound') }
  }
  // Name and message only: a third-party error can carry request config or response bodies.
  console.error('[mcp] tool failed:', err instanceof Error ? `${err.name}: ${err.message}` : typeof err)
  return { code: 'internal', message: t('messages.api.server_error') }
}

// Comparing a prepared action with the books failed: refused now (issued, billed, gone since) means
// that it changed, a failed read says nothing about it.
export function readFailed(err: unknown, t: TFn): boolean {
  return ['database', 'bookamat_database', 'internal'].includes(toToolError(err, t).code)
}
