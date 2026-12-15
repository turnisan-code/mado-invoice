// What the connector's parts are built against: the tools (tools/read.ts, drafts.ts,
// irreversible.ts), the context the server builds for each request, and the irreversible action
// kinds (actions/) that both approval channels run. Tools answer data and throw on failure;
// server.ts turns both into MCP results and errors.ts words the failure.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import type { TFn } from '@/lib/i18n'
import type { McpActionKind, McpApproval, McpClientKind, McpConfirmPolicy, McpPolicyKind, Settings } from '@/types'
import type { McpScope } from './config'

export type { McpScope }

// The fixed order the irreversible kinds are listed in (Account → Connected apps, the policy editor):
// the owner's policy, and what confirm_action takes. A batch of statement lines is not among them
// (APP_ONLY_KINDS).
export const ACTION_KINDS: readonly McpPolicyKind[] = [
  'issue', 'issue_and_send', 'send_email', 'send_reminder', 'storno', 'cancel', 'delete', 'bookamat_sync',
]

export function isActionKind(value: unknown): value is McpPolicyKind {
  return typeof value === 'string' && (ACTION_KINDS as readonly string[]).includes(value)
}

// Kinds always approved in Mado, with a fresh authenticator code even while the owner has the code
// switched off for other approvals: a batch of statement lines (9d, the owner's answer to Q4 (a)).
// The database holds to this whatever the app sends (20261215_mcp_expenses.sql); the approval page
// asks for the code (approveAction).
export const APP_ONLY_KINDS: readonly McpActionKind[] = ['book_expenses']

export const codeAlways = (kind: McpActionKind): boolean => APP_ONLY_KINDS.includes(kind)

// Whether approving `kind` in Mado asks for the authenticator code: the owner's setting
// (mcp_approval_totp, `ownerCode`), and always for a batch of statement lines. What approveAction
// checks, the approval page asks for and get_context tells Claude (9d review).
export const approvalCode = (kind: McpActionKind, ownerCode: boolean): boolean => ownerCode || codeAlways(kind)

// How each kind is approved, as get_context tells Claude: the owner's policy for the kinds it sets,
// and 'app' for the rest.
export function approvalChannels(policy: McpConfirmPolicy): Record<McpActionKind, McpApproval> {
  return {
    ...Object.fromEntries(ACTION_KINDS.map(kind => [kind, policy[kind] === 'chat' ? 'chat' : 'app'])),
    ...Object.fromEntries(APP_ONLY_KINDS.map(kind => [kind, 'app'])),
  } as Record<McpActionKind, McpApproval>
}

// Per kind, whether approving it in Mado asks for the authenticator code (approvalCode)
export function approvalCodes(ownerCode: boolean): Record<McpActionKind, boolean> {
  return Object.fromEntries([...ACTION_KINDS, ...APP_ONLY_KINDS].map(kind => [kind, approvalCode(kind, ownerCode)])) as Record<McpActionKind, boolean>
}

// The connection a request came in on, as mcp_authenticate returned it. Never carries a token.
export interface McpGrantInfo {
  id: string
  userId: string
  clientId: string
  clientName: string
  clientKind: McpClientKind
  scopes: readonly McpScope[]
}

// What a service call needs. `supabase` acts as the owner under RLS (the grant's aal2 session in a
// tool, the cookie session on the approval page); never the service role. `t` is always English
// (makeT('en')), on the approval page too: what it words is stored for Claude. Services never read
// cookies for a language.
export interface ServiceContext {
  supabase: SupabaseClient
  // The settings row, read once per request.
  settings(): Promise<Settings>
  t: TFn
  // Epoch ms by which the answer has to be on its way; null where no client is waiting on a timer
  // (an action approved and run in Mado).
  deadline: number | null
}

export interface ToolContext extends ServiceContext {
  grant: McpGrantInfo
  deadline: number
}

// All four hints are stated for every tool (claude.ai prompts for destructive tools).
export interface ToolHints {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

// A tool's answer: one line for the owner, the data for the model. The server sends the summary
// with compact JSON of `data` as text and `data` as structuredContent, capped at MAX_RESULT_CHARS
// (lists page with offset/next_offset).
export interface ToolResult {
  summary: string
  data: Record<string, unknown>
}

// The input schema is a plain z.object (no top-level refine/transform/pipe: the SDK would list it
// without properties). Arguments arrive parsed by it. A failure is thrown: McpToolError, a lifecycle
// or database error, IssueCheckError, EInvoiceError, BookamatError (see errors.ts).
export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string
  title: string
  description: string
  // Registered only for grants that hold it.
  scope: McpScope
  inputSchema: S
  hints: ToolHints
  // E.g. { 'anthropic/requiresUserInteraction': true } on confirm_action.
  meta?: Record<string, unknown>
  run(args: z.output<S>, ctx: ToolContext): Promise<ToolResult>
}

export type AnyToolDef = ToolDef<z.ZodObject>

// Keeps the schema's own argument type inside `run` while the registries hold mixed tools.
export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): AnyToolDef {
  return def as unknown as AnyToolDef
}

// ─── Irreversible actions ────────────────────────────────────────────────────

// What prepare() found, before anything changes: the server stores it in mcp_actions with the
// arguments. `label` and `preview` are the server's own words, shown verbatim to the owner.
export interface ActionPreparation {
  // The arguments to store and hash in place of the tool's, when prepare() settles them: a batch
  // of statement lines stores each line with the fingerprint of the booking its dry run built, so
  // the dry run runs once (book-expenses.ts). They must pass the kind's argsSchema.
  args?: Record<string, unknown>
  label: string
  preview: Record<string, unknown>
  // What Claude gets of the preview in prepare's answer, where the stored one is too long for it
  // (MAX_RESULT_CHARS): a batch of statement lines answers a compact row per line, the approval
  // card keeps the whole booking (book-expenses.ts). Default: the preview, in English.
  answer?: Record<string, unknown>
  warnings: string[]
  // Approve in Mado whatever the policy says: a recipient not on the client record, or an action
  // that may outlast the client's deadline.
  forceApp: boolean
  // sha256 of the canonical state the action depends on; compared again before it runs.
  fingerprint: string
}

// What execute() did, stored in mcp_actions.result and read by Claude (confirm_action,
// get_action_status). `summary` is English for the model; the approval page words its own result
// in the owner's language from `data`. A step that fails after an irreversible one succeeded does
// not fail the action: issue_and_send that issued but could not send returns normally (status
// 'done') with the number in data and the send error in data.email_error and `warnings`.
export interface ActionOutcome {
  summary: string
  data: Record<string, unknown>
  warnings?: string[]
}

// One kind of irreversible action. prepare() reads and checks only (blocking problems throw and
// nothing is created); execute() runs after the owner approved, in Mado (cookie client, no
// deadline) or in Claude's prompt (the grant's client, the tool deadline), always behind a fresh
// fingerprint() that matches the stored one.
export interface ActionKind<A extends Record<string, unknown> = Record<string, unknown>, S = unknown, I extends Record<string, unknown> = A> {
  kind: McpActionKind
  // Validates the stored arguments again before they are used.
  argsSchema: z.ZodType<A>
  // What prepare() takes, where it differs from what is stored (prepare's `args`): a batch of
  // statement lines takes the lines' ids and stores them with their fingerprints. Default: argsSchema.
  inputSchema?: z.ZodType<I>
  prepare(ctx: ToolContext, args: I): Promise<ActionPreparation>
  fingerprint(ctx: ServiceContext, args: A): Promise<string>
  // Optional: the fingerprint together with the state it was computed from. Before a run it takes
  // the place of fingerprint(), and execute() gets the state, to compare each document with it
  // again just before the step that numbers or sends it: a run takes seconds per document, and
  // what changed meanwhile stops it (actions/issue.ts; a Bookamat sync compares the payments' mark,
  // actions/bookamat-sync.ts; a reminder compares the read its Mahnung is rendered from,
  // actions/send-reminder.ts).
  approvedState?(ctx: ServiceContext, args: A): Promise<{ fingerprint: string; state: S }>
  execute(ctx: ServiceContext, args: A, approved?: S): Promise<ActionOutcome>
}

export type AnyActionKind = ActionKind<Record<string, unknown>, unknown, Record<string, unknown>>

export function defineAction<A extends Record<string, unknown>, S = unknown, I extends Record<string, unknown> = A>(def: ActionKind<A, S, I>): AnyActionKind {
  return def as unknown as AnyActionKind
}

/**
 * Prepares an action from a tool's arguments: what prepare() found, and the arguments to store and
 * hash — the tool's as the kind parses them, or the ones prepare() settled (ActionPreparation.args),
 * parsed by the kind's argsSchema as a run parses them again. A batch of statement lines' dry run
 * thus runs once.
 */
export async function preparedArgs(def: AnyActionKind, ctx: ToolContext, rawArgs: Record<string, unknown>): Promise<{ prep: ActionPreparation; args: Record<string, unknown> }> {
  const input = (def.inputSchema ?? def.argsSchema).parse(rawArgs)
  const prep = await def.prepare(ctx, input)
  return { prep, args: prep.args ? def.argsSchema.parse(prep.args) : input }
}
