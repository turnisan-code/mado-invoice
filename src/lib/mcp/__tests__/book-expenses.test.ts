import '@/lib/expenses/__tests__/owner'
// Claude's batches of statement lines as an action of the connector (9d, lib/mcp/actions/
// book-expenses.ts) against a stand-in Supabase and a stand-in Bookamat: what is taken and stored
// (1–25 distinct lines, each with its pinned fingerprint), what is refused before anything is stored,
// the fingerprint of the Mado state compared on view, approve and run, and the run's outcome per line
// — done whatever each line's outcome, failed only by a throw before any post. Always approved in
// Mado (Q4 (a)): never in the owner's policy or confirm_action, 'app' in get_context. Made-up
// accounts, names, IBANs, amounts and credentials only.
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fakeStorage, fakeSupabase, hasFilter, selected, type Op } from '@/lib/__tests__/fake-supabase'
import { resetGate } from '@/lib/bookamat-gate'
import { LINE_TEXT, type LineSettings } from '@/lib/expenses/book'
import { MAX_BOOK } from '@/lib/expenses/limits'
import { makeT } from '@/lib/i18n'
import { formatMoney } from '@/lib/utils/document'
import {
  batchFingerprint, batchNotices, batchOutcome, bookExpensesAction, lineOutcome, pendingBatchLines, runDeadline, RUN_MS, STATEMENT_PATH,
  type CardLine,
} from '@/lib/mcp/actions/book-expenses'
import { notice } from '@/lib/mcp/actions/refuse'
import { word, type Worded } from '@/lib/mcp/actions/words'
import { appUrl } from '@/lib/mcp/config'
import { McpToolError } from '@/lib/mcp/errors'
import { READ_TOOLS } from '@/lib/mcp/tools/read'
import {
  ACTION_KINDS, APP_ONLY_KINDS, approvalChannels, approvalCode, codeAlways, isActionKind, preparedArgs,
  type ActionOutcome, type ServiceContext, type ToolContext,
} from '@/lib/mcp/types'
import type { BatchState } from '@/lib/expenses/batch'
import type { BankLine, BankLinePending, BookingRule, Settings } from '@/types'

const OWN = 'AT611904300234573201'
const SETTINGS = {
  id: 's1', ui_language: 'de', bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at',
  bookamat_bank_account_id: 41, bookamat_cash_account_id: null, bookamat_cost_account_id: 12, bookamat_vat_account_0: null,
  bookamat_vat_account_rc: null, bookamat_vat_account_non_eu: null, bookamat_vat_account_10: null, bookamat_vat_account_13: null,
  bookamat_vat_account_20: null, bookamat_accounts_year: 2026, bookamat_auto_sync: false,
  owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: ['AT990000000000000777'], expenses_from: '2026-01-01',
  vendor_hints: '', company_name: 'Testmann Design',
} as unknown as LineSettings & Settings

const rule = (o: Partial<BookingRule> & Pick<BookingRule, 'id' | 'name' | 'match_strings'>): BookingRule => ({
  active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: 'Miete und Pacht', tax_account: 'Vorsteuer Inland',
  bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '', title_template: `${o.name} {month_short}`,
  notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true,
  created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-17T00:00:00Z', ...o,
})
const RULES = [
  rule({ id: 'r-rent', name: 'Studio Miete', match_strings: ['TESTVERMIETER MAX'] }),
  rule({ id: 'r-net', name: 'Internet Studio', match_strings: ['MUSTER NETZ'], cost_account: 'Internet' }),
  rule({ id: 'r-soft', name: 'Software Abo', match_strings: ['MUSTER SOFTWARE'], cost_account: 'Lizenzgebühren', skip_receipt: false }),
]

// Statement lines carry UUIDs, as the tool takes them
const L_RENT = '00000000-0000-4000-8000-0000000000e1'
const L_NET = '00000000-0000-4000-8000-0000000000e2'
const L_SOFT = '00000000-0000-4000-8000-0000000000e3'
const L_IN = '00000000-0000-4000-8000-0000000000e4'
const L_GONE = '00000000-0000-4000-8000-0000000000e9'

const bankLine = (id: string, text: string, amount: number, o: Partial<BankLine> = {}): BankLine => ({
  id, line_key: `key-${id}`, cells: [OWN, text, '15.06.2026', '15.06.2026', amount.toFixed(2).replace('.', ','), 'EUR'],
  statement_iban: OWN, booked_on: '2026-06-15', value_on: '2026-06-15', amount, currency: 'EUR', counterparty: '', bank_text: text, fee: null,
  status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null, receipt_gmail: null, bookamat_claim: null, bookamat_pending: null,
  created_at: '2026-11-17T00:00:00Z', updated_at: '2026-11-20T08:00:00Z', ...o,
})
const RENT = bankLine(L_RENT, 'Abbuchung Dauerauftrag BG/900002045|BKAUATWWXXX AT000000000000000002 Testvermieter Max|Miete Juni', -700)
const NET = bankLine(L_NET, 'Abbuchung Lastschrift|MUSTER NETZ Rechnung 0626', -49.9)
// A Buchungsregel that asks for a Beleg, without one: „Beleg fehlt“
const SOFT = bankLine(L_SOFT, 'Bezahlung Karte MC/900002086|MUSTER SOFTWARE DUBLIN', -29.99)
const CREDIT = bankLine(L_IN, 'Gutschrift Überweisung|BKAUATWWXXX AT000000000000000003 Agentur Beispiel GmbH|Honorar', 840)

const ACCOUNTS: Record<string, unknown[]> = {
  'preferences/costaccounts/?group=2': [
    { id: 11, name: 'Lizenzgebühren', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 12, name: 'Miete und Pacht', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 14, name: 'Internet', group: '2', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
  ],
  'preferences/costaccounts/?group=1': [
    { id: 32, name: 'Erlöse 20 %', group: '1', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }] },
  ],
  'preferences/purchasetaxaccounts/': [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00'] }, { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] },
  ],
  'preferences/bankaccounts/': [{ id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }],
}
// A refusal Bookamat names the cause of, which Mado would correct (Q9 (a): it does not here)
const BLOCKED = { amounts: [{ non_field_errors: ['Deductibility amount percent is blocked for this account.'] }] }

type World = {
  lines: BankLine[]
  rules?: BookingRule[]
  // What each post answers, in order: 'ok' or a 400's body
  posts?: ('ok' | object)[]
  // Bookamat at its limit for the year's lists
  limited?: boolean
  // Batches waiting for the owner, as mcp_actions stores their args
  pending?: unknown[]
  // The lines cannot be read
  linesFail?: boolean
  // Bookamat's lists of the year, where they differ from ACCOUNTS
  accounts?: Record<string, unknown[]>
  // A line whose marking as booked fails, after its post and its record (a transient database error)
  markFails?: string
}

let sent: string[] = []
let posted = 0
const realFetch = globalThis.fetch
const savedEnv = process.env.VERCEL_ENV
beforeEach(() => { resetGate(); sent = []; posted = 0; process.env.VERCEL_ENV = 'production' })
afterEach(() => {
  globalThis.fetch = realFetch
  resetGate()
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
})

const inFilter = (op: Op, column: string) => op.filters.find(f => f[0] === 'in' && f[1] === column)?.[2] as string[] | undefined

function setup(world: World) {
  const db = fakeSupabase((op: Op) => {
    if (op.table === 'bank_lines' && op.action === 'select') {
      if (world.linesFail) return { error: { message: 'connection lost' } }
      // Only the columns selected: the batch's stamp is what the code reads (updated_at)
      const ids = inFilter(op, 'id')
      if (ids) return { data: selected(op, world.lines.filter(l => ids.includes(l.id))) }
      if (op.single === 'maybe' && hasFilter(op, 'eq', 'id')) {
        return { data: selected(op, world.lines.filter(l => l.id === op.filters.find(f => f[0] === 'eq' && f[1] === 'id')![2]))[0] ?? null }
      }
      if (hasFilter(op, 'eq', 'status', 'open')) return { data: selected(op, world.lines.filter(l => l.status === 'open')) }
      return { data: selected(op, world.lines) }
    }
    if (op.table === 'bank_lines' && op.action === 'update' && !op.returning && (op.values as { status?: string }).status === 'booked'
      && world.markFails && hasFilter(op, 'eq', 'id', world.markFails)) return { error: { message: 'connection reset' } }
    if (op.table === 'bank_lines' && op.action === 'update' && op.returning) {
      const values = op.values as Record<string, unknown>
      if (values.bookamat_claim) return { data: [{ bookamat_pending: null }] }
      return { data: [{ id: 'x' }] }
    }
    if (op.table === 'booking_rules') return { data: selected(op, world.rules ?? RULES) }
    if (op.table === 'mcp_actions' && op.action === 'select') return { data: (world.pending ?? []).map(args => ({ args })) }
    if (op.table === 'bookamat_bookings' && op.action === 'select') return { data: [] }
    if (op.action === 'select') return { data: [] }
    return { error: null }
  })
  Object.assign(db.client, { storage: fakeStorage() })
  const posts = [...(world.posts ?? [])]
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(input).replace(/^https:\/\/www\.bookamat\.com\/api\/v1\/at\/\d{4}\//, '')
    sent.push(`${method} ${path.split('?')[0]}`)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (method === 'GET' && path.startsWith('preferences/') && world.limited) {
      return new Response('{"detail": "Request was throttled."}', { status: 429, headers: { 'Retry-After': '600' } })
    }
    for (const [prefix, list] of Object.entries(world.accounts ?? ACCOUNTS)) if (path.startsWith(prefix)) return json({ results: list, next: null })
    if (method === 'GET' && path.startsWith('bookings/?date_from=')) return json({ results: [], next: null })
    if (method === 'GET' && path.startsWith('bookings/?title=')) return json({ count: 0, next: null, results: [] })
    if (method === 'POST' && path === 'bookings/') {
      const next = posts.shift() ?? 'ok'
      if (next !== 'ok') return json(next, 400)
      posted++
      return json({ id: 9000 + posted }, 201)
    }
    throw new Error(`unexpected request ${method} ${String(input)}`)
  }) as typeof fetch
  return db
}

const t = makeT('en')
const service = (db: ReturnType<typeof setup>, deadline: number | null = null, settings: object = SETTINGS): ServiceContext =>
  ({ supabase: db.client, settings: async () => settings as Settings, t, deadline })
const tool = (db: ReturnType<typeof setup>, settings: object = SETTINGS): ToolContext => ({
  ...service(db, null, settings), deadline: Date.now() + 60_000,
  grant: { id: 'g1', userId: 'u1', clientId: 'c1', clientName: 'Claude', clientKind: 'claude_ai', scopes: ['mado:read', 'mado:irreversible'] },
})
const writes = (db: ReturnType<typeof setup>) => db.ops.filter(o => o.action !== 'select').map(o => `${o.table} ${o.action}`)
const posts = () => sent.filter(s => s === 'POST bookings/').length

async function prepared(world: World, ids: string[]) {
  const db = setup(world)
  const { prep, args } = await preparedArgs(bookExpensesAction, tool(db), { line_ids: ids })
  return { db, prep, args: args as { lines: { id: string; fingerprint: string }[] } }
}

async function refusal(world: World, ids: string[]): Promise<McpToolError & { worded?: Worded }> {
  const db = setup(world)
  try {
    await preparedArgs(bookExpensesAction, tool(db), { line_ids: ids })
  } catch (err) {
    assert.deepEqual(writes(db), [], 'nothing written')
    assert.equal(posts(), 0, 'nothing posted')
    assert.ok(err instanceof McpToolError, String(err))
    return err as McpToolError & { worded?: Worded }
  }
  throw new Error('prepared, not refused')
}

// ─── What the tool takes and what is stored ────────────────────────────────────

describe('9d: a batch takes 1 to 25 different lines; it stores each with its pinned fingerprint', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`)
  const input = bookExpensesAction.inputSchema!
  const stored = bookExpensesAction.argsSchema

  test('the tool\'s lines: UUIDs, at least one, at most MAX_BOOK (25, Q8 (a)), each once', () => {
    assert.equal(MAX_BOOK, 25)
    assert.ok(input.safeParse({ line_ids: ids(1) }).success)
    assert.ok(input.safeParse({ line_ids: ids(25) }).success)
    assert.ok(!input.safeParse({ line_ids: [] }).success)
    assert.ok(!input.safeParse({ line_ids: ids(26) }).success)
    assert.ok(!input.safeParse({ line_ids: [L_RENT, L_RENT] }).success)
    assert.ok(!input.safeParse({ line_ids: ['l-rent'] }).success)
    assert.ok(!input.safeParse({}).success)
  })

  test('what is stored: each line with an 8-hex fingerprint, each once, 1 to 25; nothing else is a stored batch', () => {
    const line = (id: string, fingerprint = '0a1b2c3d') => ({ id, fingerprint })
    assert.ok(stored.safeParse({ lines: [line(L_RENT)] }).success)
    assert.ok(stored.safeParse({ lines: ids(25).map(id => line(id)) }).success)
    assert.ok(!stored.safeParse({ lines: ids(26).map(id => line(id)) }).success)
    assert.ok(!stored.safeParse({ lines: [] }).success)
    assert.ok(!stored.safeParse({ lines: [line(L_RENT), line(L_RENT, 'ffffffff')] }).success)
    for (const fingerprint of ['0A1B2C3D', '0a1b2c3', '0a1b2c3d4', 'zzzzzzzz', '']) {
      assert.ok(!stored.safeParse({ lines: [line(L_RENT, fingerprint)] }).success, fingerprint)
    }
    assert.ok(!stored.safeParse({ lines: [{ id: L_RENT }] }).success)
    // The tool's own arguments are no stored batch
    assert.ok(!stored.safeParse({ line_ids: [L_RENT] }).success)
  })
})

// ─── Preparing ───────────────────────────────────────────────────────────────

describe('9d: preparing a batch', () => {
  test('„Bereit“ lines: stored with their fingerprints, always approved in Mado, the card and the label in the owner\'s words; nothing written or posted', async () => {
    const { db, prep, args } = await prepared({ lines: [RENT, NET] }, [L_RENT, L_NET])
    assert.deepEqual(writes(db), [])
    assert.equal(posts(), 0)
    assert.deepEqual(args.lines.map(l => l.id), [L_RENT, L_NET])
    assert.ok(args.lines.every(l => /^[0-9a-f]{8}$/.test(l.fingerprint)))
    assert.equal(prep.forceApp, true)
    assert.equal(prep.label, 'Book 2 statement lines in Bookamat (€749.90, 2026)')
    const preview = prep.preview as { summary: Worded; notices: Worded[]; lines: { id: string; payee: string; amount: number }[]; total: number; years: number[]; statement_url: string }
    assert.equal(word(t, 'en', preview.summary), prep.label)
    assert.equal(word(makeT('de'), 'de', preview.summary), `2 Kontozeilen in Bookamat buchen (${formatMoney(749.9, 'EUR', 'de')}, 2026)`)
    assert.deepEqual(preview.lines.map(l => [l.id, l.amount]), [[L_RENT, -700], [L_NET, -49.9]])
    assert.deepEqual([preview.total, preview.years, preview.statement_url], [749.9, [2026], appUrl(STATEMENT_PATH)])
    // Bookamat's refusals are not corrected (Q9 (a)): said before the owner approves
    assert.deepEqual(preview.notices.map(n => n.key), ['mcp.approve.notices.expensesNoHeal'])
    assert.deepEqual(prep.warnings, preview.notices.map(n => word(t, 'en', n)))
    // The fingerprint is the Mado state's, as the approval page and the run compute it
    assert.equal(prep.fingerprint, await bookExpensesAction.fingerprint(service(setup({ lines: [RENT, NET] })), args))
  })

  test('one line: its own label', async () => {
    const { prep } = await prepared({ lines: [RENT] }, [L_RENT])
    assert.equal(prep.label, 'Book one statement line in Bookamat (€700.00, 2026)')
  })

  test('a line it cannot take refuses the whole batch, each refused line with its id and the owner\'s reason; nothing stored', async () => {
    const err = await refusal({ lines: [RENT, SOFT, CREDIT] }, [L_RENT, L_SOFT, L_IN, L_GONE])
    assert.equal(err.code, 'invalid_input')
    assert.equal(err.worded?.key, 'mcp.approve.refusals.expenseLines')
    assert.match(err.message, /^Nothing is prepared: 3 of the 4 lines cannot be batched\./)
    const lines = err.details?.lines as { id: string; code: string; reason: string; state?: string }[]
    assert.deepEqual(lines.map(l => [l.id, l.code, l.state ?? null]), [
      [L_SOFT, 'not_ready', 'receipt'], [L_IN, 'not_debit', null], [L_GONE, 'not_found', null],
    ])
    assert.equal(lines[0].reason, '„Beleg fehlt“ — Claude bereitet nur „Bereit“-Zeilen vor: diese Zeile auf „Kontoauszug“ bearbeiten')
    assert.match(lines[1].reason, /^Eine Gutschrift — Claude bereitet nur Abbuchungen vor/)
    assert.equal(err.details?.statement_url, appUrl(STATEMENT_PATH))
    // One line: said so
    const one = await refusal({ lines: [RENT, SOFT] }, [L_RENT, L_SOFT])
    assert.equal(one.worded?.key, 'mcp.approve.refusals.expenseLineOne')
    assert.match(one.message, /^Nothing is prepared: one of the 2 lines cannot be batched\./)
  })

  test('a line in another batch waiting for the owner is refused; an unreadable stored batch holds nothing', async () => {
    const other = { lines: [{ id: L_RENT, fingerprint: '0a1b2c3d' }] }
    const err = await refusal({ lines: [RENT, NET], pending: [other, { junk: true }] }, [L_RENT, L_NET])
    const lines = err.details?.lines as { id: string; code: string; reason: string }[]
    assert.deepEqual(lines.map(l => [l.id, l.code]), [[L_RENT, 'in_batch']])
    assert.match(lines[0].reason, /anderen Stapel/)
    // Asked of the database: unexpired batches of this kind still waiting
    const db = setup({ lines: [], pending: [other, { lines: 'kaputt' }] })
    const now = Date.parse('2026-12-01T10:00:00Z')
    assert.deepEqual([...await pendingBatchLines(service(db), now)], [L_RENT])
    const op = db.ops.find(o => o.table === 'mcp_actions')!
    assert.ok(hasFilter(op, 'eq', 'kind', 'book_expenses') && hasFilter(op, 'eq', 'status', 'pending'))
    assert.ok(hasFilter(op, 'gt', 'expires_at', new Date(now).toISOString()))
  })

  test('a refusal goes to Claude with any IBAN in its reason cut, as Claude\'s list of the lines shows them', async () => {
    // A debit from an account that is not a business account: its refusal names that account
    const OTHER = 'AT480000000000000555'
    const elsewhere = { ...NET, cells: [OTHER, ...NET.cells.slice(1)], statement_iban: OTHER }
    const err = await refusal({ lines: [elsewhere] }, [L_NET])
    const [line] = err.details?.lines as { id: string; code: string; reason: string }[]
    assert.deepEqual([line.id, line.code], [L_NET, 'not_business_account'])
    assert.equal(line.reason, LINE_TEXT.notBusiness('…0555'))
    assert.ok(!JSON.stringify({ message: err.message, details: err.details }).includes(OTHER))
  })

  test('Bookamat at its limit: refused for now, said first, with each line', async () => {
    const err = await refusal({ lines: [RENT], limited: true }, [L_RENT])
    assert.equal(err.worded?.key, 'mcp.approve.refusals.expensesRateLimited')
    assert.equal(err.details?.bookamat, 'rate_limited')
    assert.match(err.message, /^Nothing is prepared: Bookamat’s request limit is reached/)
  })

  test('the tool\'s arguments are checked before anything is read', async () => {
    const db = setup({ lines: [RENT] })
    await assert.rejects(preparedArgs(bookExpensesAction, tool(db), { line_ids: [L_RENT, L_RENT] }))
    await assert.rejects(preparedArgs(bookExpensesAction, tool(db), { lines: [{ id: L_RENT, fingerprint: '0a1b2c3d' }] }))
    assert.deepEqual(db.ops, [])
  })

  test('every kind of Claude connection gets a batch approved in Mado (forceApp; the database stores it as \'app\' anyway)', async () => {
    for (const clientKind of ['claude_ai', 'claude_code', 'static'] as const) {
      const db = setup({ lines: [RENT] })
      const ctx = tool(db)
      const { prep } = await preparedArgs(bookExpensesAction, { ...ctx, grant: { ...ctx.grant, clientKind } }, { line_ids: [L_RENT] })
      assert.equal(prep.forceApp, true, clientKind)
    }
  })

  test('what the card says before approving: no correction of Bookamat\'s refusals (Q9 (a)); a Buchungsregel\'s Beleg attached after the post; bookings set aside with „Trotzdem buchen“', async () => {
    const NO_HEAL = 'mcp.approve.notices.expensesNoHeal'
    const card = (o: Partial<CardLine>) => ({ beleg: { state: 'not_needed' }, acknowledged: [], ...o }) as CardLine
    const attached = (required: boolean): CardLine['beleg'] => ({ state: 'attached', name: 'beleg.pdf', from: 'hand', required })
    const setAside = { id: 7001, title: 'Internet Studio 06/2026', date: '2026-06-15', amount: 49.9 }
    const keys = (lines: CardLine[]) => batchNotices(lines).map(n => n.key)
    assert.deepEqual(keys([card({}), card({ beleg: { state: 'owner_none' } })]), [NO_HEAL])
    // The Beleg D15 (1) asks for goes with the post, or nothing is posted: nothing to say
    assert.deepEqual(keys([card({ beleg: attached(true) })]), [NO_HEAL])
    assert.deepEqual(keys([card({ beleg: attached(false) }), card({ beleg: attached(true) })]), [NO_HEAL, 'mcp.approve.notices.expensesBelegAfter'])
    assert.deepEqual(keys([card({ acknowledged: [setAside] }), card({})]), [NO_HEAL, 'mcp.approve.notices.expensesAcknowledgedOne'])
    const two = batchNotices([card({ acknowledged: [setAside] }), card({ acknowledged: [setAside, { id: 7002, title: null, date: null, amount: null }] })])
    assert.deepEqual(two.map(n => n.key), [NO_HEAL, 'mcp.approve.notices.expensesAcknowledged'])
    assert.equal(word(makeT('de'), 'de', two[1]), 'Bei 2 Zeilen wurde „Trotzdem buchen“ gewählt, obwohl Bookamat eine ähnliche Buchung hat: Sie werden trotzdem gebucht.')
    // Prepared: a Buchungsregel's line with a Beleg uploaded by hand is booked without waiting for it
    const { prep } = await prepared({ lines: [{ ...RENT, receipt_path: 'receipts/beleg.pdf', receipt_name: 'beleg.pdf' }, NET] }, [L_RENT, L_NET])
    const preview = prep.preview as { notices: Worded[]; lines: CardLine[] }
    assert.deepEqual(preview.lines[0].beleg, attached(false))
    assert.deepEqual(preview.notices.map(n => n.key), [NO_HEAL, 'mcp.approve.notices.expensesBelegAfter'])
    assert.equal(prep.warnings[1], word(t, 'en', preview.notices[1]))
  })
})

// ─── The Mado state compared on view, approve and run ──────────────────────────

describe('9d: the batch\'s fingerprint is the Mado state its booking reads', () => {
  const STATE: BatchState = {
    lines: { [L_RENT]: { updated_at: '2026-11-20T08:00:00Z', status: 'open', bookamat_pending: null } },
    rules: [{ id: 'r-rent', updated_at: '2026-11-17T00:00:00Z' }],
  }
  const base = batchFingerprint(STATE, SETTINGS)
  const withLine = (o: object): BatchState => ({ ...STATE, lines: { [L_RENT]: { ...STATE.lines[L_RENT]!, ...o } } })
  const PENDING: BankLinePending = { year: 2026, kind: 'expense', booking_id: null, amount: -700, date: '2026-06-15', title: 'Studio Miete 06/2026', at: '2026-06-20T10:00:00Z' }

  test('a line changed (its updated_at), booked or skipped, an attempt left open, a line gone: another fingerprint', () => {
    assert.equal(batchFingerprint(STATE, { ...SETTINGS }), base)
    assert.notEqual(batchFingerprint(withLine({ updated_at: '2026-11-20T08:00:01Z' }), SETTINGS), base)
    assert.notEqual(batchFingerprint(withLine({ status: 'booked' }), SETTINGS), base)
    assert.notEqual(batchFingerprint(withLine({ bookamat_pending: PENDING }), SETTINGS), base)
    assert.notEqual(batchFingerprint({ ...STATE, lines: { [L_RENT]: null } }, SETTINGS), base)
  })

  test('a Buchungsregel changed, added or removed: another fingerprint', () => {
    assert.notEqual(batchFingerprint({ ...STATE, rules: [{ id: 'r-rent', updated_at: '2026-11-18T00:00:00Z' }] }, SETTINGS), base)
    assert.notEqual(batchFingerprint({ ...STATE, rules: [...STATE.rules, { id: 'r-net', updated_at: null }] }, SETTINGS), base)
    assert.notEqual(batchFingerprint({ ...STATE, rules: [] }, SETTINGS), base)
  })

  test('a setting the booking reads changed: another fingerprint; the API key or a setting it does not read: the same', () => {
    for (const change of [
      { expenses_from: '2026-02-01' }, { iban: 'AT000000000000000099' }, { own_ibans: [] }, { uid_number: 'ATU00000000' },
      { owner_name: 'K. Testmann' }, { vendor_hints: 'Muster Netz: Internet' }, { bookamat_bank_account_id: 40 }, { bookamat_country: 'de' },
    ]) {
      assert.notEqual(batchFingerprint(STATE, { ...SETTINGS, ...change }), base, JSON.stringify(change))
    }
    assert.equal(batchFingerprint(STATE, { ...SETTINGS, bookamat_api_key: 'another-not-a-key' }), base)
    assert.equal(batchFingerprint(STATE, { ...SETTINGS, company_name: 'Anders Design' }), base)
  })

  test('read again as the approval page and the run read it: the same until a line or a rule changes', async () => {
    const { prep, args } = await prepared({ lines: [RENT, NET] }, [L_RENT, L_NET])
    const again = (world: World) => bookExpensesAction.fingerprint(service(setup(world)), args)
    assert.equal(await again({ lines: [RENT, NET] }), prep.fingerprint)
    // The database moves updated_at on every change of a line (its review, Beleg, „ohne Beleg“)
    assert.notEqual(await again({ lines: [RENT, { ...NET, updated_at: '2026-12-01T09:00:00Z' }] }), prep.fingerprint)
    assert.notEqual(await again({ lines: [RENT, { ...NET, status: 'booked' }] }), prep.fingerprint)
    assert.notEqual(await again({ lines: [RENT, NET], rules: RULES.map(r => (r.id === 'r-net' ? { ...r, updated_at: '2026-12-01T09:00:00Z' } : r)) }), prep.fingerprint)
    // Without Bookamat
    sent = []
    await again({ lines: [RENT, NET] })
    assert.deepEqual(sent, [])
  })
})

// ─── The run ───────────────────────────────────────────────────────────────

describe('9d: the run books each line as pinned and reports each line', () => {
  const run = async (world: World, deadline: number | null = null) => {
    const { args } = await prepared(world, world.lines.map(l => l.id))
    sent = []
    const db = setup(world)
    return { db, outcome: await bookExpensesAction.execute(service(db, deadline), args) }
  }
  type Data = { booked: number; total: number; unsettled: number; lines: Record<string, unknown>[]; report: Worded[]; statement_url: string }
  const dataOf = (o: ActionOutcome) => o.data as Data

  test('every line booked: done, „2 von 2 gebucht“, each booking with its id and year', async () => {
    const { outcome } = await run({ lines: [RENT, NET] })
    const data = dataOf(outcome)
    assert.deepEqual([data.booked, data.total], [2, 2])
    assert.deepEqual(data.lines.map(l => [l.id, l.status, l.booking_id, l.year]), [[L_RENT, 'booked', '9001', 2026], [L_NET, 'booked', '9002', 2026]])
    assert.equal(outcome.summary, '2 of 2 booked.')
    assert.deepEqual(data.report.map(w => word(makeT('de'), 'de', w)), ['2 von 2 gebucht.'])
    assert.equal(data.statement_url, appUrl(STATEMENT_PATH))
    assert.equal(posts(), 2)
  })

  test('mixed: done with „1 von 2 gebucht“; the line Bookamat refused is not corrected and sent again (`heal: false`), its reason and the correction said', async () => {
    const { outcome } = await run({ lines: [RENT, NET], posts: ['ok', BLOCKED, 'ok'] })
    const data = dataOf(outcome)
    assert.deepEqual([data.booked, data.total], [1, 2])
    assert.equal(posts(), 2, 'the refused booking is posted once')
    const [rent, net] = data.lines as { status: string; code?: string; reason?: string; corrections?: string[] }[]
    assert.equal(rent.status, 'booked')
    assert.deepEqual([net.status, net.code], ['not_booked', 'refused'])
    assert.equal(net.corrections?.length, 1)
    assert.equal(net.reason, LINE_TEXT.notHealed('Deductibility amount percent is blocked for this account.', net.corrections!))
    assert.equal(outcome.summary, '1 of 2 booked. One line was not booked: its reason is given with the line.')
    assert.deepEqual(data.report.map(w => word(makeT('de'), 'de', w)), ['1 von 2 gebucht.', 'Eine Zeile wurde nicht gebucht: Der Grund steht bei der Zeile.'])
  })

  test('nothing booked is still done: „0 von 2 gebucht“, each line with its reason', async () => {
    const { outcome } = await run({ lines: [RENT, NET], posts: [BLOCKED, BLOCKED] })
    const data = dataOf(outcome)
    assert.deepEqual([data.booked, data.total], [0, 2])
    assert.ok(data.lines.every(l => l.status === 'not_booked' && l.code === 'refused'))
    assert.equal(outcome.summary, '0 of 2 booked. 2 lines were not booked: each reason is given with its line.')
    assert.equal(posts(), 2)
  })

  test('a throw before any post fails the action: a version that does not book, the lines not read', async () => {
    const { args } = await prepared({ lines: [RENT, NET] }, [L_RENT, L_NET])
    sent = []
    process.env.VERCEL_ENV = 'preview'
    const db = setup({ lines: [RENT, NET] })
    await assert.rejects(bookExpensesAction.execute(service(db), args))
    assert.equal(posts(), 0)
    assert.deepEqual(writes(db), [])
    process.env.VERCEL_ENV = 'production'
    const unread = setup({ lines: [RENT, NET], linesFail: true })
    await assert.rejects(bookExpensesAction.execute(service(unread), args))
    assert.equal(posts(), 0)
  })

  test('a line whose booking changed since it was prepared is not booked (pinned); the others are', async () => {
    const { args } = await prepared({ lines: [RENT, NET] }, [L_RENT, L_NET])
    sent = []
    // The rule now books the Internet line on another account: its booking is not the one approved
    const rules = RULES.map(r => (r.id === 'r-net' ? { ...r, cost_account: 'Lizenzgebühren' } : r))
    const db = setup({ lines: [RENT, NET], rules })
    const outcome = await bookExpensesAction.execute(service(db), args)
    const data = dataOf(outcome)
    assert.deepEqual(data.lines.map(l => [l.id, l.status]), [[L_RENT, 'booked'], [L_NET, 'not_booked']])
    assert.equal(posts(), 1)
  })

  test('an account changed in Bookamat since preparing stops that line only: the Mado state is the same, the booking pinned is not', async () => {
    const { prep, args } = await prepared({ lines: [RENT, NET] }, [L_RENT, L_NET])
    // Bookamat now lists „Internet“ under another id: the Internet line would go to another account
    const costs = ACCOUNTS['preferences/costaccounts/?group=2'] as { id: number; name: string }[]
    const accounts = { ...ACCOUNTS, 'preferences/costaccounts/?group=2': costs.map(a => (a.name === 'Internet' ? { ...a, id: 15 } : a)) }
    const db = setup({ lines: [RENT, NET], accounts })
    sent = []
    // Viewing and approving read no Bookamat: the batch can still be approved
    assert.equal(await bookExpensesAction.fingerprint(service(db), args), prep.fingerprint)
    assert.deepEqual(sent, [])
    const data = dataOf(await bookExpensesAction.execute(service(db), args))
    assert.deepEqual(data.lines.map(l => [l.id, l.status, l.code ?? null]), [[L_RENT, 'booked', null], [L_NET, 'not_booked', 'changed']])
    assert.equal(data.lines[1].reason, LINE_TEXT.changed)
    assert.equal(posts(), 1)
  })

  test('the run keeps its own deadline: at most RUN_MS from its start, or the caller\'s; a line without time left is not posted', async () => {
    const now = 1_000_000
    assert.equal(runDeadline(null, now), now + RUN_MS)
    assert.equal(runDeadline(now + 5_000, now), now + 5_000)
    assert.equal(runDeadline(now + RUN_MS + 60_000, now), now + RUN_MS)
    assert.ok(RUN_MS < 300_000, 'inside the approval page\'s maxDuration')
    const { outcome } = await run({ lines: [RENT] }, Date.now() + 2_000)
    const [line] = dataOf(outcome).lines
    assert.equal(line.status, 'not_booked')
    assert.equal(line.reason, LINE_TEXT.noTime)
    assert.equal(posts(), 0)
  })

  test('each kind of line result, as the result lists it; a Beleg not attached is warned of', () => {
    const ctx = service(setup({ lines: [] }))
    const outcome = batchOutcome(ctx, [
      { id: L_RENT, status: 'booked', bookingId: '9001', year: 2026, date: '2026-06-15', title: 'Studio Miete 06/2026', corrections: [], receiptError: LINE_TEXT.receiptNotAttached },
      { id: L_NET, status: 'skipped', reason: 'Übersprungen' },
      { id: L_SOFT, status: 'duplicate', existing: { certain: true, id: 7001, title: 'Software Abo 06/2026', date: '2026-06-15', total: 29.99 } } as never,
      { id: L_IN, status: 'error', error: 'Kaputt', code: 'unconfirmed' },
    ])
    const data = dataOf(outcome)
    // An answer lost after the post: Bookamat may have the booking, so not „nicht gebucht“ (9d review)
    assert.deepEqual(data.lines.map(l => [l.status, l.code ?? null]), [['booked', null], ['not_booked', 'skipped'], ['not_booked', 'duplicate'], ['unsettled', 'unconfirmed']])
    assert.deepEqual([data.booked, data.unsettled, data.total], [1, 1, 4])
    assert.equal(data.lines[0].receipt_error, LINE_TEXT.receiptNotAttached)
    assert.match(String(data.lines[2].reason), /^Bereits gebucht: Bookamat hat „Software Abo 06\/2026“/)
    const unsettled = 'One line’s booking is not settled: Bookamat may already have it. The line stays open on the bank statement page and is settled there as its reason says; do not book it by hand in Bookamat.'
    assert.deepEqual(outcome.warnings, [unsettled, word(t, 'en', { key: 'mcp.approve.result.expensesBelegOne', vars: { count: 1 } })])
    assert.equal(outcome.summary, `1 of 4 booked. 2 lines were not booked: each reason is given with its line. ${unsettled} ${outcome.warnings![1]}`)
    // A dry run's answer never comes back from a run; if it did, it is not booked
    assert.equal(lineOutcome({ id: L_RENT, status: 'dry_run' } as never).status, 'not_booked')
  })
})

describe('9d review: a line Bookamat booked is never reported as not booked; IBANs in a run\'s reasons are cut', () => {
  test('posted and recorded, but not marked as booked: „nicht abgeschlossen“ with its reason, not counted as booked nor as not booked', async () => {
    const { args } = await prepared({ lines: [RENT, NET] }, [L_RENT, L_NET])
    sent = []
    const db = setup({ lines: [RENT, NET], markFails: L_RENT })
    const outcome = await bookExpensesAction.execute(service(db), args)
    const data = outcome.data as { booked: number; unsettled: number; total: number; lines: Record<string, unknown>[]; report: Worded[] }
    assert.equal(posts(), 2)
    // Both bookings are in Bookamat and in Mado's ledger
    assert.equal(db.ops.filter(o => o.table === 'bookamat_bookings' && o.action === 'insert').length, 2)
    const [rent, net] = data.lines
    assert.deepEqual([rent.status, rent.code], ['unsettled', 'db_write'])
    assert.match(String(rent.reason), /^In Bookamat gebucht \(#9001\) und vermerkt, die Zeile aber nicht als gebucht markiert/)
    assert.equal(net.status, 'booked')
    assert.deepEqual([data.booked, data.unsettled, data.total], [1, 1, 2])
    assert.match(outcome.summary, /^1 of 2 booked\. One line’s booking is not settled: Bookamat may already have it\./)
    assert.doesNotMatch(outcome.summary, /not booked/)
    assert.deepEqual(data.report.map(w => word(makeT('de'), 'de', w)), [
      '1 von 2 gebucht.',
      'Bei einer Zeile ist die Buchung nicht abgeschlossen: Bookamat hat sie womöglich schon. Sie bleibt auf „Kontoauszug“ offen und wird dort geklärt, wie ihr Grund bei der Zeile sagt; nicht von Hand in Bookamat buchen.',
    ])
    // Two such lines: counted together
    const two = batchOutcome(service(setup({ lines: [] })), [
      { id: L_RENT, status: 'error', error: 'In Bookamat gebucht (#9001), in Mado aber nicht vermerkt (x) — erneut buchen vermerkt sie', code: 'db_write' },
      { id: L_NET, status: 'error', error: LINE_TEXT.recordedElsewhere('9002'), code: 'db_write' },
    ])
    assert.match(two.summary, /^0 of 2 booked\. 2 lines’ bookings are not settled/)
  })

  test('a line the run refuses names its account\'s IBAN cut, as preparing does: Bookamat\'s account changed after preparing', async () => {
    // A debit from an account that is a business account only as Bookamat's Zahlungsmittelkonto
    const OTHER = 'AT480000000000000555'
    const elsewhere = { ...NET, cells: [OTHER, ...NET.cells.slice(1)], statement_iban: OTHER }
    const bank = (iban: string) => ({ ...ACCOUNTS, 'preferences/bankaccounts/': [{ id: 41, name: 'Geschäftskonto - Easybank', iban: OWN }, { id: 42, name: 'Zweitkonto', iban }] })
    const { args } = await prepared({ lines: [elsewhere], accounts: bank(OTHER) }, [L_NET])
    sent = []
    // Bookamat's Zahlungsmittelkonto now has another IBAN: the Mado state, and so the batch's fingerprint, is the same
    const outcome = await bookExpensesAction.execute(service(setup({ lines: [elsewhere], accounts: bank('AT480000000000000556') })), args)
    const [line] = (outcome.data as { lines: Record<string, unknown>[] }).lines
    assert.deepEqual([line.status, line.code], ['not_booked', 'not_business_account'])
    assert.equal(line.reason, LINE_TEXT.notBusiness('…0555'))
    assert.ok(!JSON.stringify(outcome).includes(OTHER))
    assert.equal(posts(), 0)
  })
})

describe('9d review: a Beleg the run did not attach is attached on the approval card itself', () => {
  test('the card offers „Beleg anhängen“ at each booked line without its Beleg, as „Kontoauszug“ does, and the texts send the owner there: without the statement\'s file „Kontoauszug“ lists only open lines', () => {
    const keys = ['mcp.approve.result.expensesBelegOne', 'mcp.approve.result.expensesBeleg', 'mcp.approve.notices.expensesBelegAfter'] as const
    for (const key of keys) {
      assert.doesNotMatch(word(makeT('de'), 'de', notice(key, { count: 2 })), /Kontoauszug/, key)
      assert.doesNotMatch(word(t, 'en', notice(key, { count: 2 })), /bank statement/, key)
    }
    assert.ok(word(makeT('de'), 'de', notice(keys[0])).includes(`„${makeT('de')('expenses.attach')}“`))
    assert.ok(word(t, 'en', notice(keys[0])).includes(`“${t('expenses.attach')}”`))
    // The card (React, read here): the button at each booked line with a Beleg not attached, posting
    // to the route „Kontoauszug“'s own button posts to
    const view = readFileSync(new URL('../../../app/mcp/approve/ActionView.tsx', import.meta.url), 'utf8')
    assert.match(view, /\{o\.receipt_error \? <AttachBeleg lineId=\{text\(o\.id\)\} \/> : null\}/)
    const button = readFileSync(new URL('../../../app/mcp/approve/AttachBeleg.tsx', import.meta.url), 'utf8')
    assert.match(button, /fetch\(`\/api\/bank-lines\/\$\{lineId\}\/attach`, \{ method: 'POST' \}\)/)
    assert.match(button, /t\('expenses\.attach'\)/)
    const page = readFileSync(new URL('../../../components/bank/ExpenseLines.tsx', import.meta.url), 'utf8')
    assert.match(page, /post\(`\/api\/bank-lines\/\$\{v\.line\.id\}\/attach`\)/)
  })
})

// D24 (3/3): a Beleg the storage fails to give, as the run says it — the bucket's own loader
// (lib/expenses/receipt-load.ts) on a stand-in of supabase-js's storage that fails every download
const storageDown = (db: ReturnType<typeof setup>) => {
  const downloads: string[] = []
  const error = Object.assign(new Error('Service Unavailable'), { name: 'StorageApiError', status: 503, statusCode: '503' })
  ;(db.client as unknown as { storage: unknown }).storage = {
    from: (bucket: string) => ({ download: async (path: string) => { downloads.push(`${bucket}/${path}`); return { data: null, error } } }),
  }
  return downloads
}

describe('D24 (3/3): a Beleg the storage fails to give, as the run says it', () => {
  test('a line whose Beleg must go with the post: not booked, „receipt_load_failed“ with the storage\'s words and „später erneut buchen“; a copy not there „Beleg neu anhängen“', () => {
    const reason = LINE_TEXT.receiptLoadFailed('503 Service Unavailable')
    assert.deepEqual(lineOutcome({ id: L_RENT, status: 'error', error: reason, code: 'receipt_load_failed', reason: '503 Service Unavailable' }), {
      id: L_RENT, status: 'not_booked', code: 'receipt_load_failed', reason,
    })
    assert.equal(reason, 'Der Beleg lässt sich nicht anhängen (Speicher nicht erreichbar: 503 Service Unavailable) — nichts gebucht: später erneut buchen')
    // A copy not there: attach it again
    assert.deepEqual(lineOutcome({ id: L_RENT, status: 'error', error: LINE_TEXT.receiptUnavailable('nicht gefunden'), code: 'receipt_unavailable', reason: 'nicht gefunden' }), {
      id: L_RENT, status: 'not_booked', code: 'receipt_unavailable', reason: 'Der Beleg lässt sich nicht anhängen (nicht gefunden) — nichts gebucht: Beleg neu anhängen, dann buchen',
    })
  })

  test('a Buchungsregel\'s Beleg after the post: booked, its Beleg not attached with the storage\'s words, „Beleg anhängen“ on the card', async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      const rent = { ...RENT, receipt_path: `${L_RENT}/beleg.pdf`, receipt_name: 'beleg.pdf' }
      const { args } = await prepared({ lines: [rent] }, [L_RENT])
      sent = []
      const db = setup({ lines: [rent] })
      const downloads = storageDown(db)
      const outcome = await bookExpensesAction.execute(service(db), args)
      const [line] = (outcome.data as { lines: Record<string, unknown>[] }).lines
      assert.equal(line.status, 'booked')
      assert.equal(line.receipt_error, 'Beleg nicht angehängt (Speicher nicht erreichbar: 503 Service Unavailable) — später „Beleg anhängen“ an der Zeile')
      assert.equal(downloads.length, 2)
      assert.equal(posts(), 1)
      assert.deepEqual(outcome.warnings, [word(t, 'en', { key: 'mcp.approve.result.expensesBelegOne', vars: { count: 1 } })])
    } finally {
      console.error = quiet
    }
  })
})

describe('9d review: a batch whose run did not report back', () => {
  test('the page says where its lines stand — no document to check — and links „Kontoauszug“, where a line caught mid-post is „Versuch offen“', () => {
    const deT = makeT('de')
    assert.match(deT('mcp.approve.unknownInfoExpenses'), new RegExp(`„Kontoauszug“ als „${deT('expenses.pill.pending')}“`))
    assert.match(t('mcp.approve.unknownInfoExpenses'), new RegExp(`“${t('expenses.pill.pending')}” on the bank statement page`))
    assert.doesNotMatch(deT('mcp.approve.unknownInfoExpenses'), /Beleg prüfen/)
    // The page (React, read here)
    const page = readFileSync(new URL('../../../app/mcp/approve/[id]/page.tsx', import.meta.url), 'utf8')
    assert.match(page, /state === 'unknown' && \(row\.kind === 'book_expenses'\s*\?/)
    assert.match(page, /\{t\('mcp\.approve\.unknownInfoExpenses'\)\}\{' '\}\s*<Link href=\{STATEMENT_PATH\}/)
  })

  test('Claude is told the same: no document to check, a line caught mid-post is „Versuch offen“, never guessed', () => {
    const deT = makeT('de')
    assert.match(t('mcp.approve.status.unknownExpensesSummary', { label: 'L' }), new RegExp(`^Started but did not report back: L\\. .*“${t('expenses.pill.pending')}”`))
    assert.match(deT('mcp.approve.status.unknownExpensesSummary', { label: 'L' }), new RegExp(`„Kontoauszug“ als „${deT('expenses.pill.pending')}“`))
    assert.doesNotMatch(t('mcp.approve.status.unknownExpensesSummary', { label: 'L' }), /Check the document/)
    // describeAction (its module needs the PDF renderer, so it is read here)
    const source = readFileSync(new URL('../confirm.ts', import.meta.url), 'utf8')
    assert.match(source, /state === 'unknown' && row\.kind === 'book_expenses' \? t\('mcp\.approve\.status\.unknownExpensesSummary', \{ label: row\.label \}\)/)
  })
})

// ─── Always in Mado (Q4 (a)) ──────────────────────────────────────────────────

describe('9d: a batch is always approved in Mado, with a code', () => {
  test('not among the kinds the owner\'s policy sets or confirm_action takes; always a code', () => {
    assert.ok(!(ACTION_KINDS as readonly string[]).includes('book_expenses'))
    assert.equal(isActionKind('book_expenses'), false)
    assert.deepEqual(APP_ONLY_KINDS, ['book_expenses'])
    assert.equal(codeAlways('book_expenses'), true)
    assert.ok(ACTION_KINDS.every(kind => !codeAlways(kind)))
    // confirm_action's enum is ACTION_KINDS (its module needs the PDF renderer, so it is read here)
    const source = readFileSync(new URL('../tools/irreversible.ts', import.meta.url), 'utf8')
    assert.match(source, /action: z\.enum\(ACTION_KINDS as \[string, \.\.\.string\[\]\]\)/)
    assert.ok(!source.includes('book_expenses'))
  })

  test('get_context reports a batch as approved in Mado, whatever the policy says', async () => {
    assert.deepEqual(approvalChannels({ issue: 'chat' }), {
      issue: 'chat', issue_and_send: 'app', send_email: 'app', send_reminder: 'app', storno: 'app', cancel: 'app', delete: 'app', bookamat_sync: 'app', book_expenses: 'app',
    })
    const getContext = READ_TOOLS.find(d => d.name === 'get_context')!
    const settings = { ...SETTINGS, mcp_confirm_policy: { issue: 'chat', book_expenses: 'chat' }, mcp_approval_totp: false }
    const { data } = await getContext.run({}, tool(setup({ lines: [] }), settings))
    const connection = data.connection as { approval: Record<string, string>; approval_code_required: Record<string, boolean> }
    assert.equal(connection.approval.book_expenses, 'app')
    assert.equal(connection.approval.issue, 'chat')
    assert.equal(connection.approval.send_email, 'app')
    // The code per kind: the owner's setting (off here), and always for a batch (9d review)
    assert.deepEqual(connection.approval_code_required, {
      issue: false, issue_and_send: false, send_email: false, send_reminder: false, storno: false, cancel: false, delete: false, bookamat_sync: false, book_expenses: true,
    })
    const on = await getContext.run({}, tool(setup({ lines: [] }), { ...settings, mcp_approval_totp: true }))
    assert.ok(Object.values((on.data.connection as { approval_code_required: Record<string, boolean> }).approval_code_required).every(Boolean))
  })

  test('approving a batch in Mado checks the code whatever the owner\'s setting: approveAction and the page ask approvalCode (9d review)', () => {
    assert.equal(approvalCode('book_expenses', false), true)
    assert.equal(approvalCode('book_expenses', true), true)
    assert.equal(approvalCode('issue', false), false)
    assert.equal(approvalCode('issue', true), true)
    // confirm.ts and the page need the PDF renderer and React: read here. The code is checked
    // before the claim, the only call of checkCode, whenever approvalCode asks for it
    const confirm = readFileSync(new URL('../confirm.ts', import.meta.url), 'utf8')
    assert.match(confirm, /if \(approvalCode\(row\.kind, requireCode\)\) \{\s*const check = await checkCode\(\)/)
    assert.equal(confirm.match(/checkCode\(\)/g)?.length, 1)
    assert.ok(confirm.indexOf('approvalCode(row.kind, requireCode)') < confirm.indexOf("rpc('mcp_approve_action'"))
    const page = readFileSync(new URL('../../../app/mcp/approve/[id]/page.tsx', import.meta.url), 'utf8')
    assert.match(page, /<ApproveForm id=\{row\.id\} requireCode=\{approvalCode\(row\.kind, settings\?\.mcp_approval_totp !== false\)\}/)
  })
})
