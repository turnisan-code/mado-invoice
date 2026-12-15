// Preparing an irreversible action: the first step of the confirmation core (confirm.ts), moved
// here in 9d so a tool that prepares one kind loads without every other kind — confirm.ts reaches
// them all through actions/index.ts, the PDF renderer among them — and its tests run under node
// (tools/expenses.ts). What is stored: the arguments preparing settled (preparedArgs), the server's
// label and preview and the fingerprint of the state the action depends on; what Claude gets: the
// handle, the label, the approval channel with the approve_url, and the preview in English, or the
// kind's own copy of it for Claude (ActionPreparation.answer: a batch of statement lines).
import { makeT, type TFn } from '@/lib/i18n'
import { isWorded, word } from './actions/words'
import { ACTION_HANDLE_PREFIX, approveUrl } from './config'
import { randomToken, sha256Hex } from './crypto'
import { McpToolError } from './errors'
import { canonicalJson } from './fingerprint'
import { preparedArgs, type AnyActionKind, type ToolContext, type ToolResult } from './types'

// 128 bits; only the SHA-256 is stored, so the handle in the chat is the only way to name it.
export function newActionHandle(): { handle: string; hash: string } {
  const handle = randomToken(ACTION_HANDLE_PREFIX, 16)
  return { handle, hash: sha256Hex(handle) }
}

export function argsHash(args: unknown): string {
  return sha256Hex(canonicalJson(args))
}

// The longest label an action can have (an email to 30 addresses of 254 characters): confirm_action
// must accept every label exactly.
export const MAX_LABEL_CHARS = 10_000

// Worded parts of a stored preview, in English for Claude. A stored error's dictionary key
// (`worded`) only serves the approval page; its message is the English text.
export function englishPreview(value: unknown, t: TFn = makeT('en')): unknown {
  if (isWorded(value)) return word(t, 'en', value)
  if (Array.isArray(value)) return value.map(v => englishPreview(v, t))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'worded').map(([k, v]) => [k, englishPreview(v, t)]))
  return value
}

// What is stored and hashed are the arguments preparing settled (preparedArgs: a batch of statement
// lines stores each line with its pinned fingerprint). confirm.ts prepareAction finds the kind by
// its name; a tool of one kind passes it.
export async function prepareWith(ctx: ToolContext, def: AnyActionKind, rawArgs: Record<string, unknown>): Promise<ToolResult> {
  const kind = def.kind
  const { prep, args } = await preparedArgs(def, ctx, rawArgs)
  if (prep.label.length > MAX_LABEL_CHARS) throw new McpToolError('internal')
  const { handle, hash } = newActionHandle()
  const { data, error } = await ctx.supabase.rpc('mcp_create_action', {
    p_handle_hash: hash,
    p_kind: kind,
    p_args: JSON.parse(canonicalJson(args)),
    p_args_hash: argsHash(args),
    p_fingerprint: prep.fingerprint,
    p_label: prep.label,
    p_preview: prep.preview,
    p_force_app: prep.forceApp,
  })
  if (error) throw error
  const created = (Array.isArray(data) ? data[0] : data) as { id: string; approval: 'app' | 'chat'; expires_at: string } | undefined
  if (!created) throw new McpToolError('internal')
  const url = approveUrl(created.id)
  return {
    summary: created.approval === 'app'
      ? ctx.t('mcp.approve.prepared.app', { label: prep.label, url })
      : ctx.t('mcp.approve.prepared.chat', { label: prep.label }),
    data: {
      confirmation_id: handle,
      action: kind,
      label: prep.label,
      approval: created.approval,
      ...(created.approval === 'app' ? { approve_url: url } : {}),
      expires_at: created.expires_at,
      preview: englishPreview(prep.answer ?? prep.preview, ctx.t),
      warnings: prep.warnings,
    },
  }
}
