// How every action kind words a refusal and a notice. Apart from common.ts, so a kind that needs
// nothing else of it loads without the email and PDF services (book-expenses.ts, whose tests run
// under node).
import type { DictKey, TranslateVars } from '@/lib/i18n'
import { McpToolError, type McpErrorCode } from '../errors'
import type { ServiceContext } from '../types'
import type { Worded } from './words'

// The refusal keeps its dictionary key (`worded`), so a failure stored with an action reads in the
// owner's language on the approval page; Claude gets the English message.
export function refuse(ctx: ServiceContext, key: DictKey, vars?: TranslateVars, code: McpErrorCode = 'invalid_input', details?: Record<string, unknown>): McpToolError {
  return Object.assign(new McpToolError(code, { message: ctx.t(key, vars), ...(details ? { details } : {}) }), { worded: notice(key, vars) })
}

export const notice = (key: DictKey, vars?: Worded['vars']): Worded => ({ key, ...(vars ? { vars } : {}) })
