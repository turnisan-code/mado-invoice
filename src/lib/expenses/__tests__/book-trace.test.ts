import './owner'
// The posting of a statement line, step by step: every database operation, every request to
// Bookamat and every load of a Beleg from the claim on, in order, with its values, its filters and
// its times, and the result. book.test.ts asks whether a case ends as it must; this pins how it
// gets there. That a payment is not booked twice rests on the order of these steps and on what each
// of them is filtered by, so a rewrite of the posting leaves every line here as it is.
//
// A case lists its steps by name: stepsOf says in full what a name stands for, and the first case
// spells every step out. [step, answer] is a step the stand-ins answer otherwise than usual. The
// clock moves one second with every step and stands still in between, so a time, printed as the
// seconds from the claim, says between which two steps it was taken. Nothing rewrites these lists
// by itself: whoever changes a step changes it here by hand, and the diff shows it.
// Made-up accounts, names, amounts and numbers only.
import { afterEach, beforeEach, describe, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { inspect, isDeepStrictEqual } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fakeSupabase, type Answer, type Op } from '@/lib/__tests__/fake-supabase'
import { resetGate, setGateClock } from '@/lib/bookamat-gate'
import { attachLineReceipt, bookLines, discardLinePending, forgetLineBooking, type LineSettings, type LoadedLine, type LoadReceipt } from '../book'

const OWN = 'AT611904300234573201'
const SETTINGS = {
  bookamat_username: 'synthetic', bookamat_api_key: 'not-a-key', bookamat_country: 'at',
  owner_name: 'Konrad Testmann', uid_number: 'ATU12345675', iban: OWN, own_ibans: [], expenses_from: '2026-01-01',
} as unknown as LineSettings

// ─── What the stand-ins hold ─────────────────────────────────────────────────

const rule = (name: string, match: string, cost: string) => ({
  id: name, name, match_strings: [match], active: true, category: '', email_sender: '', email_body_keywords: [], cost_account: cost,
  tax_account: 'Vorsteuer Inland', bank_account: '', tax_percent: 20, ba_amount: 100, ba_tax: 100, country: '', vatin: '',
  title_template: `${name} {month_short}`, notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: true,
})
const RULES = [rule('Studio 4.1', 'TESTVERMIETER MAX', 'Miete und Pacht'), rule('Software Abo', 'MUSTER SOFTWARE', 'Lizenzgebühren')]
// A second one of the same payee, where a case has it: the owner picks one of the two
const TEAM = rule('Software Team', 'MUSTER SOFTWARE', 'Lizenzgebühren')
const ACCOUNTS = {
  'costaccounts/?group=2': [
    { id: 11, name: 'Lizenzgebühren', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
    { id: 12, name: 'Miete und Pacht', purchasetaxaccounts: [{ id: 21, name: 'Vorsteuer Inland' }] },
  ],
  'costaccounts/?group=1': [{ id: 32, name: 'Erlöse 20 %', purchasetaxaccounts: [{ id: 25, name: 'Umsatzsteuer Inland' }] }],
  'purchasetaxaccounts/': [
    { id: 21, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00'] }, { id: 25, name: 'Umsatzsteuer Inland', group: '1', tax_values: ['20.00'] },
  ],
  'bankaccounts/': [{ id: 41, name: 'Geschäftskonto - Musterbank', iban: OWN }],
}
const german = (day: string) => day.split('-').reverse().join('.')
const bankLine = (id: string, { text, amount, days: [posted, paid] = ['2026-06-15', '2026-06-15'], line }: World): LoadedLine => ({
  id, line_key: `key-${id}`, cells: [OWN, text, german(posted), german(paid), amount.toFixed(2).replace('.', ','), 'EUR'], statement_iban: OWN,
  booked_on: posted, amount, currency: 'EUR', status: 'open', review: {}, receipt_path: null, receipt_name: null, receipt_search: null,
  receipt_gmail: null, ai_answer: null, ai_claim: null, bookamat_claim: null, bookamat_pending: null, ...line,
})

// A line to book, with what its journal and its booking say, and what is special about the run.
// Where the line and its booking may differ (day, year, amount, title), some world has them differ:
// a value taken from the wrong one is seen
type World = {
  text: string
  amount: number
  // Posted by the bank, and paid (its Valutadatum)
  days?: [posted: string, paid: string]
  // null: asked for, but not in the database
  line?: Partial<LoadedLine> | null
  journal: { amount: number; date: string; kind: string; title: string; year: number }
  payload: object
  // The fingerprint of the booking the page showed, which comes with the line: what was shown or
  // approved before a rewrite must still be booked after it
  shown?: string
  // The claim's filters on the receipt the line was loaded with, and what its Beleg is called in Bookamat
  receipt: string
  file?: string
  // A second line of the same run
  also?: World
  // The Buchungsregeln, if not RULES
  rules?: object[]
  // Bookamat's bookings around the day
  bookings?: ReturnType<typeof listed>[]
  // Seconds the run has left at the claim, null: no deadline
  left?: number | null
  heal?: false
  loader?: false
}
const DAY = { date: '2026-06-15', year: 2026 }
const AMOUNT = {
  bankaccount: 41, country_dep: '', country_rec: '', deductibility_amount_percent: '100.00', deductibility_tax_percent: '100.00',
  purchasetaxaccount: 21, tax_percent: '20.00',
}
const DEBIT = { country: '', date: '2026-06-15', date_delivery: null, date_invoice: null, vatin: '' }
const NO_BELEG = `.is('receipt_path', null).is('receipt_gmail', null).is('receipt_search', null)`
const WITH_BELEG = `.eq('receipt_path', 'l-1/beleg.pdf').is('receipt_gmail', null).is('receipt_search', null)`
const BELEG = { receipt_path: 'l-1/beleg.pdf', receipt_name: 'beleg.pdf' }
// A Beleg from Gmail, found for TEAM: not the line's any more once the owner picks the other rule
const FOUND = { message_id: 'm-1', found_by: { sender: 'rechnung@muster.example', rule_ids: [TEAM.id] } }
const GMAIL = { candidate: FOUND, name: 'beleg.pdf', extracted: {} } as unknown as LoadedLine['receipt_gmail']

// Booked by a Buchungsregel, without a Beleg
const RENT: World = {
  text: 'Abbuchung Dauerauftrag|Testvermieter Max|Miete Juni', amount: -700, shown: 'fe328ffc', receipt: NO_BELEG,
  journal: { ...DAY, amount: -700, kind: 'expense', title: 'Studio 4.1 06/2026' },
  payload: { ...DEBIT, amounts: [{ ...AMOUNT, amount: '700.00', costaccount: 12 }], description: 'Abbuchung Dauerauftrag|Testvermieter Max|Miete Juni', title: 'Studio 4.1 06/2026' },
}
// Booked by a Buchungsregel: its Beleg is attached after the post. Paid in December, so booked in
// the old year, as December's, though the bank posted it in January
const SOFTWARE: World = {
  text: 'Abbuchung Lastschrift|MUSTER SOFTWARE Abo', amount: -49.9, days: ['2026-01-05', '2025-12-31'], line: BELEG, shown: '542c5108',
  receipt: WITH_BELEG, file: 'Software_Abo_12_2025_2025-12-31.pdf',
  journal: { amount: -49.9, date: '2025-12-31', kind: 'expense', title: 'Software Abo 12/2025', year: 2025 },
  payload: { ...DEBIT, amounts: [{ ...AMOUNT, amount: '49.90', costaccount: 11 }], date: '2025-12-31', description: 'Abbuchung Lastschrift|MUSTER SOFTWARE Abo', title: 'Software Abo 12/2025' },
}
// Booked by what the owner set, in the old year too, on a day of their own: it needs its Beleg,
// loaded before the post
const OVERRIDE = { cost_account_id: '11', purchasetax_account_id: '21', tax_percent: '20', date: '2025-12-30', title: ' Muster Verlag – Dezember 2025 ', country: ' at ' }
const PUBLISHER: World = {
  text: 'Abbuchung Lastschrift|Muster Verlag GmbH|Abo', amount: -49.9, days: ['2026-01-05', '2026-01-05'], line: { ...BELEG, review: { override: OVERRIDE } }, shown: 'd9de5d99',
  receipt: WITH_BELEG, file: 'Muster_Verlag_Dezember_2025_2025-12-30.pdf',
  journal: { amount: -49.9, date: '2025-12-30', kind: 'expense', title: 'Muster Verlag – Dezember 2025', year: 2025 },
  payload: { ...DEBIT, amounts: [{ ...AMOUNT, amount: '49.90', costaccount: 11 }], country: 'AT', date: '2025-12-30', description: 'Abbuchung Lastschrift|Muster Verlag GmbH|Abo', title: 'Muster Verlag – Dezember 2025' },
}
// A credit, booked by what the owner set
const FEE: World = {
  text: 'Gutschrift Überweisung|Agentur Beispiel GmbH|Honorar', amount: 840, shown: '70eb3cd5', receipt: NO_BELEG,
  line: { review: { override: { revenue_account_id: '32', vat_account_id: '25', vat_percent: '20' } } },
  journal: { ...DAY, amount: 840, kind: 'bank_income', title: 'Honorar' },
  payload: {
    amounts: [{ ...AMOUNT, amount: '840.00', costaccount: 32, purchasetaxaccount: 25, tax_percent: '20' }],
    country: '', date: '2026-06-15', date_invoice: null, description: 'Gutschrift Überweisung|Agentur Beispiel GmbH|Honorar', title: 'Honorar', vatin: '',
  },
}
// The rent as Bookamat lists it
const listed = (id: number, o: { title?: string; date?: string; status?: string; group?: string; amount?: string } = {}) =>
  ({ id, title: 'Studio 4.1 06/2026', date: '2026-06-15', ...o, amounts: [{ group: o.group ?? '2', amount: o.amount ?? '700.00', tax_percent: '20.00' }] })

// ─── The trace ───────────────────────────────────────────────────────────────

const T0 = Date.parse('2026-12-01T09:00:00Z')
const T = (seconds: number) => `T${seconds < 0 ? '-' : '+'}${Math.abs(seconds)}`
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
// A value on one line, nothing of it shortened, its keys sorted
const show = (value: unknown) =>
  inspect(value, { depth: null, breakLength: Infinity, compact: true, sorted: true, maxArrayLength: null, maxStringLength: null })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, at => T((Date.parse(at) - T0) / 1000))
// An operation as the chain that asks for it; what is new on an Op is printed after it, never left out
const chain = ({ table, action, columns, values, filters, returning, single, ...more }: Op) => [
  `${table}.${action}(${[columns, values].filter(v => v !== undefined).map(show).join(', ')})`,
  ...filters.map(([name, ...args]) => `${name}(${args.map(show).join(', ')})`),
  ...(returning === undefined ? [] : [`select(${show(returning)})`]),
  ...(single ? [single === 'maybe' ? 'maybeSingle()' : 'single()'] : []),
  ...(Object.keys(more).length ? [show(more)] : []),
].join('.')

type Http = { status: number; body?: unknown; headers?: Record<string, string> }
type Reply = Answer | Http | Awaited<ReturnType<LoadReceipt>> | Error
type Step = string | [step: string, answer: Reply]

const COLUMNS = 'id, line_key, cells, booked_on, amount, currency, statement_iban, status, review, receipt_path, receipt_name, receipt_search, receipt_gmail, ai_answer, ai_claim, bookamat_claim, bookamat_pending'
// What a run reads before its first claim, once for all its lines: listed in the first case, and
// counted in every other, whose claim is at T+0 only after exactly these steps
const LOAD = [
  `bank_lines.select('${COLUMNS}, updated_at').in('id', [ 'l-1' ])`,
  `booking_rules.select('*').order('name').order('id')`,
  `payments.select('import_ref').in('import_ref', [ 'key-l-1' ])`,
  `documents.select('type, number').in('type', [ 'invoice', 'credit_note' ]).not('number', 'is', null).order('id').range(0, 999)`,
  `GET at/2026/preferences/costaccounts/?group=2&format=json&limit=100 (20 s)`,
  `GET at/2026/preferences/costaccounts/?group=1&format=json&limit=100 (20 s)`,
  `GET at/2026/preferences/purchasetaxaccounts/?format=json&limit=100 (20 s)`,
  `GET at/2026/preferences/bankaccounts/?format=json&limit=100 (20 s)`,
  `bank_lines.select('${COLUMNS}').eq('status', 'open').gte('booked_on', '2026-05-01').lte('booked_on', '2026-07-25').order('booked_on').order('id').limit(3000)`,
  `bank_lines.select('${COLUMNS}').eq('status', 'skipped').gte('booked_on', '2026-05-01').lte('booked_on', '2026-07-25').order('booked_on').order('id').limit(3000)`,
  `GET at/2026/bookings/?date_from=2026-06-10&date_until=2026-06-15&limit=500&ordering=date,id&format=json (20 s)`,
  `cash_receipts.select('id, sha256, path, paid_on, total, status, read, data, bookamat_claim, bookamat_pending, created_at, bookamat_bookings(booking_id, year, amount, booked_on, pdf_attached_at)').gte('paid_on', '2026-06-07').lte('paid_on', '2026-06-15').order('created_at').order('id').limit(1000)`,
  `bookamat_bookings.select('id, year, booking_id, bank_line_id, document_id, payment_id').in('year', [ 2026 ]).order('id').range(0, 999)`,
]
// The step that ends it, for bookings of whatever years
const LAST = LOAD[LOAD.length - 1].split('.in(')[0]

// What a request carries besides; printed with it where it is anything else
const HEADERS = { Accept: 'application/json', Authorization: 'ApiKey synthetic:not-a-key' }
const CARRIED = { asking: { cache: 'no-store', headers: HEADERS }, sending: { cache: 'no-store', headers: { ...HEADERS, 'Content-Type': 'application/json' } } }

const savedEnv = process.env.VERCEL_ENV
beforeEach(() => { process.env.VERCEL_ENV = 'production'; resetGate() })
afterEach(() => {
  if (savedEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedEnv
})

// Runs `act`, answers its steps as `steps` says, and compares all it did, and its result, with them.
// `world`: a run that loads first; those steps are left out of the comparison unless `whole`.
async function follow(t: TestContext, steps: Step[], act: (supabase: SupabaseClient, loadReceipt: LoadReceipt) => Promise<unknown>, world?: World, whole = false) {
  // Bookamat's bookings are asked for in both years, for a line posted in one and booked in the other
  const loading = world ? LOAD.length + (world.journal.year < 2026 ? 1 : 0) : 0
  const skip = whole ? 0 : loading
  const lines = [world, world?.also].flatMap((w, i) => (w && w.line !== null ? [bankLine(`l-${i + 1}`, w)] : []))
  const done: string[] = []
  let now = T0 - loading * 1000
  let open = 0
  // The load reads side by side; the posting starts nothing, and ends in nothing, before its last step is answered
  const note = (line: string) => { done.push(open && done.length >= loading ? `${line} — before the last step was answered` : line) }
  const step = async <R>(line: string, usual: R): Promise<R> => {
    const planned = steps[done.length - skip]
    note(line)
    open++
    await nextTurn()
    open--
    now += 1000
    t.mock.timers.setTime(now)
    const reply = Array.isArray(planned) ? planned[1] : usual
    if (reply instanceof Error) throw reply
    return reply as R
  }

  t.mock.timers.enable({ apis: ['Date'], now })
  setGateClock({ sleep: async ms => note(`the gate waits ${ms} ms`) })
  for (const level of ['error', 'warn', 'log'] as const) t.mock.method(console, level, (...args: unknown[]) => note(`console.${level}(${args.map(show).join(', ')})`))
  const limits = new WeakMap<AbortSignal, number>()
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const { signal } = new AbortController()
    limits.set(signal, ms / 1000)
    return signal
  })
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, { method, body, signal, ...carried }: RequestInit = {}) => {
    const path = String(url).replace('https://www.bookamat.com/api/v1/', '')
    const list = done.length >= loading ? []
      : Object.entries(ACCOUNTS).find(([name]) => path.includes(`preferences/${name}`))?.[1] ?? world?.bookings?.filter(b => path.startsWith(`at/${b.date.slice(0, 4)}/`))
    const usual: Http = method === 'POST' ? { status: 201, body: { id: 9001 } } : { status: 200, body: { results: list ?? [], next: null } }
    const line = `${method} ${path}${body == null ? '' : ` ${show(JSON.parse(String(body)))}`} (${limits.get(signal!)} s)`
    const said = await step(isDeepStrictEqual(carried, CARRIED[body == null ? 'asking' : 'sending']) ? line : `${line} ${show(carried)}`, usual)
    return new Response(JSON.stringify(said.body), said)
  })
  const { client } = fakeSupabase(op => {
    const usual: Answer = done.length >= loading ? { data: op.action === 'select' ? [] : [{ id: 'l-1', bookamat_pending: null }] }
      : op.table === 'booking_rules' ? { data: world?.rules ?? RULES }
      : { data: op.table === 'bank_lines' && op.filters[0][0] === 'in' ? lines : [] }
    // A promise, which the builder awaits as it does an answer; and rows of the caller's own, as from a database
    return step(chain(op), usual).then(answer => structuredClone(answer)) as unknown as Answer
  })
  const load: LoadReceipt = ({ id, receipt_path, receipt_name }, { deadline } = {}) => step(
    `load ${show([id, receipt_path, receipt_name])} by ${deadline === undefined ? 'no time' : T((deadline - T0) / 1000)}`,
    { ok: true, bytes: new TextEncoder().encode('%PDF-1.7'), name: 'beleg.pdf' },
  )

  await act(client, load).then(
    result => [result].flat().forEach(r => note(`= ${show(r)}`)),
    (err: Error) => note(`throws ${err.constructor.name} ${show(Object.fromEntries(Object.entries({ ...err, message: err.message }).filter(([, v]) => v !== undefined)))}`),
  )
  // What is not waited for comes after the result
  do await nextTurn(); while (open)
  if (world) assert.equal(done.findIndex(line => line.startsWith(LAST)), LOAD.length - 1, 'the load has other steps than LOAD')
  assert.deepEqual(done.slice(skip), steps.map(s => (Array.isArray(s) ? s[0] : s)))
}

// „N buchen“ on the world's lines
const book = (t: TestContext, world: World, steps: Step[], whole = false) => follow(t, steps, (supabase, loadReceipt) => bookLines(
  supabase, SETTINGS, [{ id: 'l-1', fingerprint: world.shown }, ...(world.also ? [{ id: 'l-2', fingerprint: world.also.shown }] : [])], {
    ...(world.left === null ? {} : { deadline: T0 + (world.left ?? 50) * 1000 }),
    ...(world.loader === false ? {} : { loadReceipt }), ...(world.heal === false ? { heal: false } : {}),
  },
), world, whole)

// ─── The steps by name ───────────────────────────────────────────────────────

// One line's; `from`: when its claim was made
function stepsOf({ journal: { amount, date, kind, title, year }, payload, receipt, file }: World, id = 'l-1', from = 0) {
  const row = `.eq('id', '${id}')`
  const held = `${row}.eq('bookamat_claim', '${T(from)}')`
  // `at`: when the attempt was journaled
  const journal = (at: number, more: object = {}) =>
    `bank_lines.update(${show({ bookamat_pending: { amount, at: T(at), before: [], booking_id: null, date, kind, title, year, ...more } })})${held}.select('id')`
  return {
    claim: `bank_lines.update({ bookamat_claim: '${T(from)}' })${row}.eq('status', 'open').or('bookamat_claim.is.null,bookamat_claim.lt."${T(from - 180)}"')${receipt}.select('bookamat_pending')`,
    // The line's receipt now, when the claim took no row
    reread: `bank_lines.select('receipt_path, receipt_gmail, receipt_search')${row}.maybeSingle()`,
    ledger: `bookamat_bookings.select('year, booking_id, booked_on, amount, pdf_attached_at').eq('bank_line_id', '${id}')`,
    // An earlier attempt asked for in Bookamat, and which of the bookings that fit Mado has recorded
    search: (seconds = 20, title = 'Studio%204%2E1%2006%2F2026') => `GET at/${year}/bookings/?title=${title}&date=${date}&format=json (${seconds} s)`,
    recorded: (...ids: string[]) => `bookamat_bookings.select('booking_id').eq('year', ${year}).in('booking_id', ${show(ids)})`,
    load: (by: string) => `load [ '${id}', 'l-1/beleg.pdf', 'beleg.pdf' ] by ${by}`,
    journal,
    unjournal: `bank_lines.update({ bookamat_pending: null })${held}.select('id')`,
    post: (seconds = 20, more: object = {}) => `POST at/${year}/bookings/ ${show({ ...payload, ...more })} (${seconds} s)`,
    // The journal again, with the number Bookamat gave
    number: (at: number, more: object = {}) => journal(at, { booking_id: '9001', ...more }),
    insert: `bookamat_bookings.insert(${show({ amount, bank_line_id: id, booked_on: date, booking_id: '9001', kind, year })})`,
    // Whose booking the number is, when it is recorded already
    whose: `bookamat_bookings.select('bank_line_id').eq('year', ${year}).eq('booking_id', '9001')`,
    mark: `bank_lines.update({ bookamat_claim: null, bookamat_pending: null, status: 'booked' })${row}`,
    attach: (seconds = 30) => `POST at/${year}/bookings/attachments/ { booking: 9001, file: 'JVBERi0xLjc=', name: '${file}' } (${seconds} s)`,
    attached: (at: number) => `bookamat_bookings.update({ pdf_attached_at: '${T(at)}' }).eq('bank_line_id', '${id}').eq('booking_id', '9001')`,
    release: `bank_lines.update({ bookamat_claim: null })${held}`,
    booked: (more: object = {}) => `= ${show({ bookingId: '9001', corrections: [], date, id, receiptError: null, status: 'booked', title, year, ...more })}`,
    failed: (code: string, error: string, more: object = {}) => `= ${show({ code, error, id, status: 'error', ...more })}`,
  }
}

// What the stand-ins answer instead of the usual
const NO_ROW = { data: [] }
const LOST = { error: { message: 'connection lost' } }
const TWICE = { error: { message: 'duplicate key value', code: '23505' } }
const TIMEOUT = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
const refused = (body: object): Http => ({ status: 400, body })
const list = (...results: (object | null)[]): Http => ({ status: 200, body: { results, next: null } })
// A claim that finds an attempt made at `at`
const attempt = (at: number, more: object = {}, { journal } = RENT) => ({ data: [{ bookamat_pending: { ...journal, at: iso(at), before: [], booking_id: null, ...more } }] })

// The texts, as the page shows them
const NO_TIME = 'Keine Zeit mehr in diesem Durchgang — nichts gesendet, erneut buchen'
const NO_TIME_BELEG = 'Keine Zeit mehr, um zu buchen und den Beleg anzuhängen — nichts gesendet, erneut buchen'
const RUNNING = 'Diese Zeile wird gerade gebucht, oder sie ist nicht mehr offen'
const CHANGED = 'Die Zeile hat sich seit der Anzeige geändert — Seite neu laden, prüfen, dann buchen'
const UNCONFIRMED = 'Bookamat hat die Buchung noch nicht bestätigt — in zwei Minuten erneut buchen: Mado sieht dann zuerst in Bookamat nach'
const UNCLEAR = 'In Bookamat 2026 ist nicht eindeutig zu finden, ob „Studio 4.1 06/2026“ am 15.06.2026 gebucht wurde — dort nachsehen; danach den Versuch verwerfen (in Bookamat geprüft)'
const ELSEWHERE = 'Buchung #9001 ist in Mado schon bei einem Beleg oder einer anderen Kontozeile vermerkt — in Bookamat prüfen'
const ATTACH_LATER = 'Beleg nicht angehängt — „Beleg anhängen“ an der Zeile'

// Bookamat's refusals Mado corrects, and what it says of them
const AMOUNT_BLOCKED = { amounts: { 0: { non_field_errors: ['Deductibility amount percent is blocked for this account.'] } } }
const AMOUNT_ZERO = 'BA Betrag auf 0 % gesetzt — bookamat sperrt das Feld für dieses Steuerkonto'
const TAX_ZERO = 'BA USt auf 0 % gesetzt — bookamat sperrt das Feld für dieses Steuerkonto'
const zeroed = (world: World, more: object = {}) => ({ amounts: (world.payload as { amounts: object[] }).amounts.map(a => ({ ...a, deductibility_amount_percent: '0.00' })), ...more })

// ─── The cases ───────────────────────────────────────────────────────────────

// With 17 s left at the claim, less than the 20 of a request: its limit, in brackets, shows the run's deadline
test('a plain debit, every step in full', t => book(t, { ...RENT, left: 17 }, [
  ...LOAD,
  `bank_lines.update({ bookamat_claim: 'T+0' }).eq('id', 'l-1').eq('status', 'open').or('bookamat_claim.is.null,bookamat_claim.lt."T-180"').is('receipt_path', null).is('receipt_gmail', null).is('receipt_search', null).select('bookamat_pending')`,
  `bookamat_bookings.select('year, booking_id, booked_on, amount, pdf_attached_at').eq('bank_line_id', 'l-1')`,
  `bank_lines.update({ bookamat_pending: { amount: -700, at: 'T+2', before: [], booking_id: null, date: '2026-06-15', kind: 'expense', title: 'Studio 4.1 06/2026', year: 2026 } }).eq('id', 'l-1').eq('bookamat_claim', 'T+0').select('id')`,
  `POST at/2026/bookings/ { amounts: [ { amount: '700.00', bankaccount: 41, costaccount: 12, country_dep: '', country_rec: '', deductibility_amount_percent: '100.00', deductibility_tax_percent: '100.00', purchasetaxaccount: 21, tax_percent: '20.00' } ], country: '', date: '2026-06-15', date_delivery: null, date_invoice: null, description: 'Abbuchung Dauerauftrag|Testvermieter Max|Miete Juni', title: 'Studio 4.1 06/2026', vatin: '' } (14 s)`,
  `bank_lines.update({ bookamat_pending: { amount: -700, at: 'T+2', before: [], booking_id: '9001', date: '2026-06-15', kind: 'expense', title: 'Studio 4.1 06/2026', year: 2026 } }).eq('id', 'l-1').eq('bookamat_claim', 'T+0').select('id')`,
  `bookamat_bookings.insert({ amount: -700, bank_line_id: 'l-1', booked_on: '2026-06-15', booking_id: '9001', kind: 'expense', year: 2026 })`,
  `bank_lines.update({ bookamat_claim: null, bookamat_pending: null, status: 'booked' }).eq('id', 'l-1')`,
  `bank_lines.update({ bookamat_claim: null }).eq('id', 'l-1').eq('bookamat_claim', 'T+0')`,
  `= { bookingId: '9001', corrections: [], date: '2026-06-15', id: 'l-1', receiptError: null, status: 'booked', title: 'Studio 4.1 06/2026', year: 2026 }`,
], true))

describe('a line without a Beleg', () => {
  const { claim, reread, ledger, search, recorded, journal, unjournal, post, number, insert, whose, mark, release, booked, failed } = stepsOf(RENT)

  // ── The claim
  for (const [name, line, said] of [
    ['booked already', { status: 'booked' }, `= { id: 'l-1', reason: 'Bereits gebucht', status: 'skipped' }`],
    ['skipped already', { status: 'skipped' }, `= { id: 'l-1', reason: 'Übersprungen', status: 'skipped' }`],
    ['not there', null, failed('not_found', 'Kontozeile nicht gefunden')],
  ] as const) {
    test(`${name}: not claimed, only the line after it`, t => {
      const next = stepsOf(RENT, 'l-2')
      return book(t, { ...RENT, line, also: RENT }, [
        next.claim, next.ledger, next.journal(2), next.post(), next.number(2), next.insert, next.mark, next.release, said, next.booked(),
      ])
    })
  }
  // The receipt the line was loaded with, and what differs when it is read again
  const searched = { ...BELEG, receipt_gmail: GMAIL, receipt_search: { at: '2026-06-20T08:00:00Z' } } as Partial<LoadedLine>
  const gmail = stepsOf({ ...RENT, receipt: `.eq('receipt_path', 'l-1/beleg.pdf').not('receipt_gmail', 'is', null).eq('receipt_search->>at', '2026-06-20T08:00:00Z')` })
  test('not claimed: another run has it', t => book(t, RENT, [
    [claim, NO_ROW], [reread, { data: { receipt_path: null, receipt_gmail: null, receipt_search: null } }], failed('in_progress', RUNNING),
  ]))
  for (const [name, now, code, text] of [
    ['another run has it, its Beleg from Gmail', {}, 'in_progress', RUNNING],
    ['it is gone', null, 'in_progress', RUNNING],
    ['its Beleg is another file', { receipt_path: 'l-1/neu.pdf' }, 'changed', CHANGED],
    ['its Beleg is not from Gmail any more', { receipt_gmail: null }, 'changed', CHANGED],
    ['Gmail was searched again', { receipt_search: { at: '2026-06-20T09:00:00Z' } }, 'changed', CHANGED],
  ] as const) {
    test(`not claimed: ${name}`, t => book(t, { ...RENT, line: searched }, [[gmail.claim, NO_ROW], [reread, { data: now && { ...searched, ...now } }], failed(code, text)]))
  }
  test('the claim fails: said, nothing to release', t => book(t, RENT, [[claim, LOST], failed('database', 'connection lost')]))

  // ── A run's last seconds
  test('7 s left at the claim: not claimed; a line booked already is said to be, all the same', t => book(t, { ...RENT, line: { status: 'booked' }, also: RENT, left: 7 }, [
    `= { id: 'l-1', reason: 'Bereits gebucht', status: 'skipped' }`, stepsOf(RENT, 'l-2').failed('timeout', NO_TIME),
  ]))
  test('8 s: too few once checked, not journaled', t => book(t, { ...RENT, left: 8 }, [claim, ledger, release, failed('timeout', NO_TIME)]))
  test('10 s: too few once journaled, not posted', t => book(t, { ...RENT, left: 10 }, [claim, ledger, journal(2), unjournal, release, failed('timeout', NO_TIME)]))
  test('11 s: too few once refused, not posted again', t => book(t, { ...RENT, left: 11 }, [
    claim, ledger, journal(2), [post(8), refused(AMOUNT_BLOCKED)], unjournal, release, failed('timeout', NO_TIME),
  ]))
  test('12 s: refused, corrected and posted again under the same journal', t => book(t, { ...RENT, left: 12 }, [
    claim, ledger, journal(2), [post(9), refused(AMOUNT_BLOCKED)], post(8, zeroed(RENT)), number(2), insert, mark, release, booked({ corrections: [AMOUNT_ZERO] }),
  ]))

  // ── Booked already, in Mado's own books
  test('in the ledger, its attempt still open: marked, nothing asked or posted; the line\'s day where the ledger has none', t => book(t, { ...RENT, bookings: [listed(9001)] }, [
    [claim, attempt(-300)], [ledger, { data: [{ year: 2026, booking_id: '9001', booked_on: null, amount: -700, pdf_attached_at: null }] }], mark, release, booked({ recovered: true, title: '' }),
  ]))
  test('the ledger cannot be read: nothing posted', t => book(t, RENT, [claim, [ledger, LOST], release, failed('database', 'connection lost')]))
  test('anything else goes wrong: said without a code, the claim released', t => book(t, RENT, [
    claim, [ledger, TIMEOUT], release, `= { error: 'The operation was aborted due to timeout', id: 'l-1', status: 'error' }`,
  ]))

  // ── An earlier attempt: what its journal says, not what the line would be booked as by now
  const THEN: World = { ...RENT, journal: { amount: -700.02, date: '2025-12-30', kind: 'expense', title: 'Miete Lager', year: 2025 } }
  const then = stepsOf(THEN)
  const fits = (id: number, o: Parameters<typeof listed>[1] = {}) => listed(id, { title: 'Miete Lager', date: '2025-12-30', amount: '700.02', ...o })
  test('an earlier attempt with its number: recorded, however young, before any check', t => book(t, { ...RENT, bookings: [listed(9001)] }, [
    [claim, attempt(-5, { booking_id: '9001' }, THEN)], ledger, then.insert, mark, release, then.booked({ recovered: true }),
  ]))
  test('an attempt Bookamat has: the live booking of its title, day, amount and direction, new since the post and recorded nowhere', t => book(t, { ...RENT, bookings: [listed(9001)] }, [
    [claim, attempt(-5, { before: [8004] }, THEN)], ledger,
    [then.search(20, 'Miete%20Lager'), list(
      fits(8001, { status: '3' }), fits(8002, { amount: '700.00' }), fits(8003, { group: '1' }), fits(8004), fits(8005),
      { ...fits(8006), amounts: null }, { ...fits(8007), id: null }, fits(9001),
    )],
    [then.recorded('8005', '9001'), { data: [{ booking_id: '8005' }] }], then.insert, mark, release, then.booked({ recovered: true }),
  ]))
  test('a credit\'s attempt Bookamat has, in a list without pages: recorded', t => {
    const fee = stepsOf(FEE)
    return book(t, FEE, [
      [fee.claim, attempt(-5, {}, FEE)], fee.ledger, [fee.search(20, 'Honorar'), { status: 200, body: [listed(9001, { title: 'Honorar', group: '1', amount: '840.00' })] }],
      fee.recorded('9001'), fee.insert, fee.mark, fee.release, fee.booked({ recovered: true }),
    ])
  })
  test('an attempt two minutes old that Bookamat does not have, what fits being recorded elsewhere: never arrived, booked anew', t => book(t, RENT, [
    [claim, attempt(-116)], ledger, [search(), list(listed(8005))], [recorded('8005'), { data: [{ booking_id: '8005' }] }], unjournal,
    journal(5), post(), number(5), insert, mark, release, booked(),
  ]))
  test('an attempt a second younger: open, its journal stays', t => book(t, { ...RENT, left: 12 }, [[claim, attempt(-116)], ledger, search(10), release, failed('unconfirmed', UNCONFIRMED)]))
  for (const lost of [NO_ROW, LOST]) {
    test(`the journal of one that never arrived not removed (${lost === LOST ? 'the database fails' : 'the claim is another\'s'}): nothing posted`, t => book(t, RENT, [
      [claim, attempt(-300)], ledger, search(), [unjournal, lost], release, failed('in_progress', RUNNING),
    ]))
  }
  for (const [name, said, code = 'unknown_outcome', text = UNCLEAR] of [
    ['an error', { status: 502, body: { detail: 'Bad gateway' } }, 'bookamat', 'Bad gateway'],
    ['a second page', { status: 200, body: { results: [listed(9001)], next: 'https://www.bookamat.com/api/v1/at/2026/bookings/?page=2' } }],
    ['a booking of another title', list(listed(9001), listed(8008, { title: 'Studio 4.1' }))],
    ['a booking of another day', list(listed(9001), listed(8009, { date: '2026-06-16' }))],
    ['no list', { status: 200, body: null }],
  ] as [string, Http, string?, string?][]) test(`Bookamat's answer about an attempt has ${name}: open, its journal stays`, t => book(t, RENT, [[claim, attempt(-300)], ledger, [search(), said], release, failed(code, text)]))
  test('an attempt without a title to ask for: open, its journal stays', t => book(t, RENT, [
    [claim, attempt(-300, { title: '' })], ledger, search(20, ''), release, failed('unknown_outcome', UNCLEAR.replace('Studio 4.1 06/2026', '')),
  ]))
  test('two bookings that may be the attempt\'s: open, its journal stays', t => book(t, RENT, [
    [claim, attempt(-300)], ledger, [search(), list(listed(9001), listed(9002))], recorded('9001', '9002'), release, failed('unknown_outcome', UNCLEAR),
  ]))
  test('the ledger cannot be asked about an attempt: open, its journal stays', t => book(t, RENT, [
    [claim, attempt(-300)], ledger, [search(), list(listed(9001))], [recorded('9001'), LOST], release, failed('database', 'connection lost'),
  ]))

  // ── The checks, under the claim
  test('Bookamat has the payment: its booking is said, nothing posted', t => book(t, { ...RENT, bookings: [listed(7001)] }, [
    claim, ledger, release, `= { existing: { certain: true, date: '2026-06-15', id: 7001, title: 'Studio 4.1 06/2026', total: 700 }, id: 'l-1', status: 'duplicate' }`,
  ]))
  test('a check holds it: its problem is said, nothing posted', t => {
    const message = '7 % ist kein österreichischer Steuersatz — ausländische USt ist hier nicht abziehbar: mit 0 % auf „Keine Vorsteuer“ buchen'
    return book(t, { ...RENT, line: { review: { override: { tax_percent: '7' } } }, shown: undefined }, [
      claim, ledger, release, failed('problems', `Nicht gebucht — ${message}`, { problems: [{ blocking: true, code: 'rate', line: undefined, message }] }),
    ])
  })
  test('the page showed another booking: nothing posted', t => book(t, { ...RENT, shown: '00000000' }, [claim, ledger, release, failed('changed', CHANGED)]))

  // ── The post
  for (const lost of [NO_ROW, LOST]) {
    test(`the journal not kept (${lost === LOST ? 'the database fails' : 'the claim is another\'s'}): nothing posted`, t => book(t, RENT, [
      claim, ledger, [journal(2), lost], release, failed('in_progress', `${RUNNING} — nichts gesendet`),
    ]))
  }
  for (const [name, heal, said, text] of [
    ['for a cause Mado does not correct', undefined, refused({ non_field_errors: ['Costaccount is not active.'] }), 'Costaccount is not active.'],
    ['for such a cause, corrections not wanted', false, refused({ non_field_errors: ['Costaccount is not active.'] }), 'Costaccount is not active.'],
    ['for one it corrects, but not with a 400', undefined, { status: 422, body: AMOUNT_BLOCKED }, 'Deductibility amount percent is blocked for this account.'],
  ] as const) test(`refused ${name}: the journal goes, the refusal is the answer`, t => book(t, { ...RENT, heal }, [claim, ledger, journal(2), [post(), said], unjournal, release, failed('bookamat', text)]))
  test('refused, and the journal does not go: the refusal is the answer all the same', t => book(t, RENT, [
    claim, ledger, journal(2), [post(), refused({ detail: 'Nein.' })], [unjournal, LOST], release, failed('bookamat', 'Nein.'),
  ]))
  test('refused for causes Mado corrects, corrections not wanted: said, not posted again, even if the journal does not go', t => book(t, { ...RENT, heal: false }, [
    claim, ledger, journal(2), [post(), refused({ amounts: { 0: { non_field_errors: ['Deductibility amount percent is blocked.', 'Deductibility tax percent is blocked.'] } } })],
    [unjournal, LOST], release,
    failed('refused', `Bookamat lehnt die Buchung ab: Deductibility amount percent is blocked. Deductibility tax percent is blocked. — nicht gebucht. Mado hätte korrigiert: ${AMOUNT_ZERO}; ${TAX_ZERO}. Auf „Kontoauszug“ prüfen und dort buchen`, {
      corrections: [AMOUNT_ZERO, TAX_ZERO], reason: 'Deductibility amount percent is blocked. Deductibility tax percent is blocked.',
    }),
  ]))
  for (const [name, said, words] of [
    ['no answer in time', TIMEOUT, ''],
    ['no connection', new TypeError('fetch failed'), ''],
    ['Bookamat fails (500), though it names a booking', { status: 500, body: { detail: 'Server error', booking: 9001 } }, ' (Bookamat 500: Server error)'],
    ['Bookamat fails (502)', { status: 502, body: { detail: 'Bad gateway' } }, ' (Bookamat 502: Bad gateway)'],
    ['accepted without a number', { status: 201, body: { id: null } }, ''],
    ['a conflict that names no booking', { status: 409, body: { detail: 'Conflict.' } }, ' (Bookamat 409: Conflict.)'],
  ] as const) test(`${name}: it may be booked, the journal stays`, t => book(t, RENT, [claim, ledger, journal(2), [post(), said], release, failed('unconfirmed', `${UNCONFIRMED}${words}`)]))
  test('a conflict that names a new booking: this one', t => book(t, RENT, [
    claim, ledger, journal(2), [post(), { status: 409, body: { booking: 9001 } }], number(2), insert, mark, release, booked(),
  ]))
  // The journal's `before`: what the owner set aside, then what has the same title and day. A
  // conflict that names one of them, or any other booking of the window, is not this booking
  for (const booking of [6001, 7003]) {
    test(`a conflict that names a booking that was there before (${booking}): it may be booked, the journal stays`, t => book(t, {
      ...RENT, line: { review: { ack_duplicate_ids: [6001, 7002] } },
      bookings: [listed(7001, { amount: '6.00' }), listed(7002), listed(7003, { title: 'Strom', amount: '80.00' }), listed(7004, { date: '2026-06-12', amount: '6.00' })],
    }, [
      claim, ledger, journal(2, { before: [6001, 7002, 7001] }), [post(), { status: 409, body: { detail: 'Conflict.', booking } }], release, failed('unconfirmed', `${UNCONFIRMED} (Bookamat 409: Conflict.)`),
    ]))
  }

  // ── The booking recorded
  test('its number is recorded elsewhere: it is not this line\'s, the attempt goes on without it', t => book(t, { ...RENT, line: { review: { ack_duplicate_ids: [6001] } } }, [
    claim, ledger, journal(2, { before: [6001] }), post(), number(2, { before: [6001] }),
    [insert, TWICE], [whose, { data: [{ bank_line_id: 'l-7' }] }], journal(2, { before: [6001, 9001] }), release, failed('db_write', ELSEWHERE),
  ]))
  test('the number of an attempt from before Mado kept what was there is recorded elsewhere: the same, even if the journal does not take it', t => book(t, RENT, [
    [claim, attempt(-300, { booking_id: '9001', before: undefined })], ledger,
    [insert, TWICE], [whose, { data: [{ bank_line_id: null }] }], [journal(-300, { before: [9001] }), LOST], release, failed('db_write', ELSEWHERE),
  ]))
  test('its number is recorded already, on which line cannot be read: said, not marked', t => book(t, RENT, [
    claim, ledger, journal(2), post(), number(2), [insert, TWICE], [whose, LOST], release, failed('db_write', 'In Bookamat gebucht (#9001), in Mado aber nicht vermerkt (connection lost) — erneut buchen vermerkt sie'),
  ]))
  // '': the database was not reached; '57014': it took too long
  for (const code of ['', '57014']) test(`the ledger does not take it${code && ` (${code})`}: said, not marked, the journal stays with its number`, t => book(t, RENT, [
    claim, ledger, journal(2), post(), number(2), [insert, { error: { message: 'connection lost', code } }], release,
    failed('db_write', 'In Bookamat gebucht (#9001), in Mado aber nicht vermerkt (connection lost) — erneut buchen vermerkt sie'),
  ]))
  test('the line cannot be marked: said', t => book(t, RENT, [
    claim, ledger, journal(2), post(), number(2), insert, [mark, LOST], release,
    failed('db_write', 'In Bookamat gebucht (#9001) und vermerkt, die Zeile aber nicht als gebucht markiert (connection lost) — erneut buchen markiert sie'),
  ]))
  test('the number not journaled, the claim not released: booked all the same', t => book(t, RENT, [
    claim, ledger, journal(2), post(), [number(2), LOST], insert, mark, [release, LOST], booked(),
  ]))
})

describe('a split, two cents over the bank\'s amount, refused four times: posted five times at most', () => {
  const line = { review: { lines: [{ label: 'Studio', amount_gross: 400.02, vat_percent: 20 }, { label: 'Lager', amount_gross: 300, vat_percent: 20 }] } }
  // The journal and the ledger keep what is posted, not the bank's amount
  const { claim, ledger, journal, unjournal, post, number, insert, mark, release, booked, failed } = stepsOf({ ...RENT, journal: { ...RENT.journal, amount: -700.02 } })
  const posted = (...percents: [betrag: string, ust: string][]) => post(20, { amounts: percents.map(([betrag, ust], i) => (
    { ...AMOUNT, amount: ['400.02', '300.00'][i], costaccount: 12, deductibility_amount_percent: betrag, deductibility_tax_percent: ust })) })
  const blocked = (i: number, field: 'amount' | 'tax') => refused({ amounts: { [i]: { non_field_errors: [`Deductibility ${field} percent is blocked for this account.`] } } })
  const last = posted(['0.00', '0.00'], ['0.00', '0.00'])
  for (const [name, then] of [
    ['accepted: booked, every correction said', [last, number(2), insert, mark, release, booked({
      corrections: [`Zeile 1: ${AMOUNT_ZERO}`, `Zeile 2: ${AMOUNT_ZERO}`, `Zeile 1: ${TAX_ZERO}`, `Zeile 2: ${TAX_ZERO}`],
    })]],
    ['refused, though for a cause Mado corrects: that is the answer', [
      [last, refused({ non_field_errors: ['Date invoice is required.'] })], unjournal, release, failed('bookamat', 'Date invoice is required.'),
    ]],
  ] as [string, Step[]][]) {
    test(`the fifth ${name}`, t => book(t, { ...RENT, line, shown: undefined }, [
      claim, ledger, journal(2),
      [posted(['100.00', '100.00'], ['100.00', '100.00']), blocked(0, 'amount')],
      [posted(['0.00', '100.00'], ['100.00', '100.00']), blocked(1, 'amount')],
      [posted(['0.00', '100.00'], ['0.00', '100.00']), blocked(0, 'tax')],
      [posted(['0.00', '0.00'], ['0.00', '100.00']), blocked(1, 'tax')],
      ...then,
    ]))
  }
})

test('two lines in one run: the first one\'s answer is lost, the second, a credit, is booked under its own claim', t => {
  const rent = stepsOf(RENT), fee = stepsOf(FEE, 'l-2', 5)
  return book(t, { ...RENT, also: FEE }, [
    rent.claim, rent.ledger, rent.journal(2), [rent.post(), TIMEOUT], rent.release,
    fee.claim, fee.ledger, fee.journal(7), fee.post(), fee.number(7), fee.insert, fee.mark, fee.release,
    rent.failed('unconfirmed', UNCONFIRMED), fee.booked(),
  ])
})

test('two lines in one run: the second is asked about the booking the first has just recorded: to be looked at anew', t => {
  const first = stepsOf(RENT), second = stepsOf(RENT, 'l-2', 5)
  return book(t, { ...RENT, also: { ...RENT, line: { review: { ack_duplicate_ids: [6001] } } }, bookings: [listed(9001)] }, [
    [first.claim, attempt(-5, { booking_id: '9001' })], first.ledger, first.insert, first.mark, first.release,
    second.claim, second.ledger, second.release, first.booked({ recovered: true }), second.failed('changed', CHANGED),
  ])
})

// What the loader gives instead of the Beleg, and what the line says then: before the post, and after it
const HEIC = { ok: true, bytes: new TextEncoder().encode('ftypheic'), name: 'beleg.heic' } as const
const EMPTY = { ok: true, bytes: new Uint8Array(), name: 'beleg.pdf' } as const
const MISSING = { ok: false, reason: 'missing', detail: 'Object not found' } as const
const DOWN = { ok: false, reason: 'failed', detail: '503 Service Unavailable' } as const
const LATE = { ok: false, reason: 'no_time', detail: 'not loaded in time' } as const
const THROWN = new Error('storage down')

describe('a Buchungsregel\'s Beleg, attached after the post', () => {
  const { claim, ledger, journal, post, number, insert, whose, mark, load, attach, attached, release, booked, failed } = stepsOf(SOFTWARE)

  test('loaded with 8 s kept for its own post', t => book(t, SOFTWARE, [
    claim, ledger, journal(2), post(), number(2), insert, mark, load('T+42'), attach(), attached(9), release, booked(),
  ]))
  test('without a deadline', t => book(t, { ...SOFTWARE, left: null }, [
    claim, ledger, journal(2), post(), number(2), insert, mark, load('no time'), attach(), attached(9), release, booked(),
  ]))
  test('17 s left at the claim: just enough', t => book(t, { ...SOFTWARE, left: 17 }, [
    claim, ledger, journal(2), post(14), number(2), insert, mark, load('T+9'), attach(9), attached(9), release, booked(),
  ]))
  test('16 s: booked, the Beleg not loaded any more', t => book(t, { ...SOFTWARE, left: 16 }, [
    claim, ledger, journal(2), post(13), number(2), insert, mark, release,
    booked({ receiptError: 'Beleg nicht angehängt (keine Zeit mehr) — „Beleg anhängen“ an der Zeile' }),
  ]))
  test('8 s: too few to post, said without the Beleg it does not need', t => book(t, { ...SOFTWARE, left: 8 }, [claim, ledger, release, failed('timeout', NO_TIME)]))
  test('its Beleg is from Gmail, found for another rule than the owner picked: booked without it, nothing said', t => book(t, {
    ...SOFTWARE, rules: [...RULES, TEAM], line: { ...BELEG, review: { rule_id: 'Software Abo' }, receipt_gmail: GMAIL },
  }, [
    claim.replace(`.is('receipt_gmail', null)`, `.not('receipt_gmail', 'is', null)`), ledger, journal(2), post(), number(2), insert, mark, release, booked(),
  ]))
  test('its number is recorded on this line already: marked, and its Beleg attached', t => book(t, SOFTWARE, [
    claim, ledger, journal(2), post(), number(2), [insert, TWICE], [whose, { data: [{ bank_line_id: 'l-1' }] }], mark, load('T+42'), attach(), attached(10), release, booked(),
  ]))
  test('no loader: booked, nothing said', t => book(t, { ...SOFTWARE, loader: false }, [claim, ledger, journal(2), post(), number(2), insert, mark, release, booked()]))
  for (const [name, given, receiptError] of [
    ['is not there', MISSING, 'Beleg nicht gefunden — nicht angehängt'],
    ['is not to be had', DOWN, 'Beleg nicht angehängt (Speicher nicht erreichbar: 503 Service Unavailable) — später „Beleg anhängen“ an der Zeile'],
    ['throws', THROWN, 'Beleg nicht angehängt (storage down)'],
    ['comes too late', LATE, 'Beleg nicht angehängt (keine Zeit mehr) — „Beleg anhängen“ an der Zeile'],
    ['is empty', EMPTY, 'Der Beleg ist eine leere Datei — nicht angehängt'],
    ['is no file Bookamat keeps', HEIC, 'HEIC-Datei kann bookamat nicht speichern (nur PDF, JPG, PNG, GIF)'],
  ] as const) test(`its Beleg ${name}: booked, and said`, t => book(t, SOFTWARE, [
    claim, ledger, journal(2), post(), number(2), insert, mark, [load('T+42'), given], release, booked({ receiptError }),
  ]))
  test('Bookamat does not take the Beleg: booked, and said', t => book(t, SOFTWARE, [
    claim, ledger, journal(2), post(), number(2), insert, mark, load('T+42'), [attach(), { status: 502, body: { detail: 'Bad gateway' } }], release,
    booked({ receiptError: 'Beleg nicht angehängt (Bad gateway)' }),
  ]))
  test('attached, and not noted: only logged', t => book(t, SOFTWARE, [
    claim, ledger, journal(2), post(), number(2), insert, mark, load('T+42'), attach(), [attached(9), LOST],
    `console.error('[expenses] pdf_attached_at not recorded:', 'connection lost')`, release, booked(),
  ]))
  test('booked by an earlier attempt: its Beleg is left to „Beleg anhängen“', t => book(t, SOFTWARE, [
    [claim, attempt(-5, { booking_id: '9001' }, SOFTWARE)], ledger, insert, mark, release,
    booked({ receiptError: ATTACH_LATER, recovered: true }),
  ]))
  for (const [name, pdf_attached_at, receiptError] of [['not attached', null, ATTACH_LATER], ['attached', '2026-06-20T10:00:00Z', null]] as const) {
    test(`in the ledger already, its Beleg ${name}`, t => book(t, SOFTWARE, [
      claim, [ledger, { data: [{ year: 2025, booking_id: '9001', booked_on: '2025-12-30', amount: -49.9, pdf_attached_at }] }], mark, release,
      booked({ date: '2025-12-30', receiptError, recovered: true, title: '' }),
    ]))
  }
  test('booked by an earlier attempt, or in the ledger already, its Beleg found for another rule than the owner picked: nothing said, „Beleg anhängen“ refuses it', async t => {
    const world = { ...SOFTWARE, rules: [...RULES, TEAM], line: { ...BELEG, review: { rule_id: 'Software Abo' }, receipt_gmail: GMAIL } }
    const claimed = claim.replace(`.is('receipt_gmail', null)`, `.not('receipt_gmail', 'is', null)`)
    await t.test('an earlier attempt', t => book(t, world, [
      [claimed, attempt(-5, { booking_id: '9001' }, SOFTWARE)], ledger, insert, mark, release, booked({ recovered: true }),
    ]))
    await t.test('the ledger', t => book(t, world, [
      claimed, [ledger, { data: [{ year: 2025, booking_id: '9001', booked_on: '2025-12-30', amount: -49.9, pdf_attached_at: null }] }], mark, release,
      booked({ date: '2025-12-30', recovered: true, title: '' }),
    ]))
  })
})

describe('a line that needs its Beleg: loaded before the post', () => {
  const { claim, ledger, load, journal, unjournal, post, number, insert, mark, attach, attached, release, booked, failed } = stepsOf(PUBLISHER)

  test('loaded with 18 s kept for the post and the attach', t => book(t, PUBLISHER, [
    claim, ledger, load('T+32'), journal(3), post(), number(3), insert, mark, attach(), attached(9), release, booked(),
  ]))
  test('without a deadline', t => book(t, { ...PUBLISHER, left: null }, [
    claim, ledger, load('no time'), journal(3), post(), number(3), insert, mark, attach(), attached(9), release, booked(),
  ]))
  test('a booking of the title and day it is booked with was there before', t => book(t, {
    ...PUBLISHER, bookings: ['2025-12-30', '2026-01-05'].map((date, i) => listed(7001 + i, { title: 'Muster Verlag – Dezember 2025', date, amount: '6.00' })),
  }, [
    claim, ledger, load('T+32'), journal(3, { before: [7001] }), post(), number(3, { before: [7001] }), insert, mark, attach(), attached(9), release, booked(),
  ]))
  test('19 s left at the claim: too few to load', t => book(t, { ...PUBLISHER, left: 19 }, [claim, ledger, release, failed('receipt_no_time', NO_TIME_BELEG)]))
  test('20 s: too few once loaded', t => book(t, { ...PUBLISHER, left: 20 }, [claim, ledger, load('T+2'), release, failed('receipt_no_time', NO_TIME_BELEG)]))
  test('21 s: too few once journaled, even if the journal does not go', t => book(t, { ...PUBLISHER, left: 21 }, [
    claim, ledger, load('T+3'), journal(3), [unjournal, LOST], release, failed('receipt_no_time', NO_TIME_BELEG),
  ]))
  test('22 s: posted with 10 s kept for the attach', t => book(t, { ...PUBLISHER, left: 22 }, [
    claim, ledger, load('T+4'), journal(3), post(8), number(3), insert, mark, attach(14), attached(9), release, booked(),
  ]))
  test('its Beleg a picture only its name tells: attached as one', t => book(t, PUBLISHER, [
    claim, ledger, [load('T+32'), { ok: true, bytes: new TextEncoder().encode('jfif'), name: 'beleg.jpg' }], journal(3), post(), number(3), insert, mark,
    `POST at/2025/bookings/attachments/ { booking: 9001, file: 'amZpZg==', name: 'Muster_Verlag_Dezember_2025_2025-12-30.jpg' } (30 s)`, attached(9), release, booked(),
  ]))
  for (const [name, given, reason] of [
    ['is not there', MISSING, 'nicht gefunden'], ['is empty', EMPTY, 'leere Datei'], ['is no file Bookamat keeps', HEIC, 'HEIC-Datei kann bookamat nicht speichern (nur PDF, JPG, PNG, GIF)'],
  ] as const) test(`its Beleg ${name}: nothing journaled or posted`, t => book(t, PUBLISHER, [
    claim, ledger, [load('T+32'), given], release, failed('receipt_unavailable', `Der Beleg lässt sich nicht anhängen (${reason}) — nichts gebucht: Beleg neu anhängen, dann buchen`, { reason }),
  ]))
  test('its Beleg is not to be had: nothing journaled or posted', t => book(t, PUBLISHER, [
    claim, ledger, [load('T+32'), DOWN], release,
    failed('receipt_load_failed', 'Der Beleg lässt sich nicht anhängen (Speicher nicht erreichbar: 503 Service Unavailable) — nichts gebucht: später erneut buchen', { reason: '503 Service Unavailable' }),
  ]))
  test('its Beleg comes too late: nothing journaled or posted', t => book(t, PUBLISHER, [claim, ledger, [load('T+32'), LATE], release, failed('receipt_no_time', NO_TIME_BELEG)]))
  test('no loader: nothing journaled or posted', t => book(t, { ...PUBLISHER, loader: false }, [
    claim, ledger, release, failed('receipt_unavailable', 'Der Beleg lässt sich nicht anhängen (nicht ladbar) — nichts gebucht: Beleg neu anhängen, dann buchen', { reason: 'nicht ladbar' }),
  ]))
  test('a country alias, then a refusal, corrected; a problem that holds nothing: all said with the booking', t => book(t, {
    ...PUBLISHER, line: { ...BELEG, review: { override: { ...OVERRIDE, country: 'uk' } } }, shown: undefined,
  }, [
    claim, ledger, load('T+32'), journal(3), [post(20, { country: 'GB' }), refused(AMOUNT_BLOCKED)], post(20, zeroed(PUBLISHER, { country: 'GB' })), number(3), insert, mark, attach(), attached(10), release,
    booked({
      corrections: ['Land „uk“ → „GB“', AMOUNT_ZERO],
      problems: [{ blocking: false, line: undefined, message: 'Herkunftsland GB mit „Vorsteuer Inland“ — ausländische USt ist hier nicht abziehbar: „Keine Vorsteuer“ mit 0 % wählen. Verrechnet der Lieferant österreichische USt, seine UID (ATU…) eintragen.' }],
    }),
  ]))
})

describe('a long text is cut', () => {
  const x = (n: number) => 'x'.repeat(n)
  const rent = stepsOf(RENT), software = stepsOf(SOFTWARE), publisher = stepsOf(PUBLISHER)
  const down: Http = { status: 502, body: { detail: x(600) } }
  const posted = [software.claim, software.ledger, software.journal(2), software.post(), software.number(2), software.insert, software.mark]

  test('the database\'s, at 500', t => book(t, RENT, [[rent.claim, { error: { message: x(600) } }], rent.failed('database', x(500))]))
  test('Bookamat\'s, at 200, in a lost answer\'s', t => book(t, RENT, [
    rent.claim, rent.ledger, rent.journal(2), [rent.post(), down], rent.release, rent.failed('unconfirmed', `${UNCONFIRMED} (Bookamat 502: ${x(200)})`),
  ]))
  test('the loader\'s, at 200, before the post', t => book(t, PUBLISHER, [
    publisher.claim, publisher.ledger, [publisher.load('T+32'), new Error(x(600))], publisher.release,
    publisher.failed('receipt_load_failed', `Der Beleg lässt sich nicht anhängen (Speicher nicht erreichbar: ${x(200)}) — nichts gebucht: später erneut buchen`, { reason: x(200) }),
  ]))
  for (const [name, then, receiptError] of [
    ['the loader\'s', [[software.load('T+42'), new Error(x(600))]], `Beleg nicht angehängt (${x(277)}`],
    ['the storage\'s', [[software.load('T+42'), { ...DOWN, detail: x(600) }]], `Beleg nicht angehängt (Speicher nicht erreichbar: ${x(250)}`],
    ['Bookamat\'s', [software.load('T+42'), [software.attach(), down]], `Beleg nicht angehängt (${x(277)}`],
  ] as [string, Step[], string][]) test(`${name}, at 300, after the post`, t => book(t, SOFTWARE, [...posted, ...then, software.release, software.booked({ receiptError })]))
})

// ─── „Beleg anhängen“, „Buchung vergessen“, „Offenen Versuch verwerfen“ ──────

const throws = (code: string, message: string, status: number, more: object = {}) => `throws BookamatError ${show({ code, detail: {}, message, status, ...more })}`

describe('„Beleg anhängen“', () => {
  const line = `bank_lines.select('${COLUMNS}').eq('id', 'l-1').maybeSingle()`
  const rules = `booking_rules.select('*').order('name').order('id')`
  const ledger = `bookamat_bookings.select('year, booking_id, booked_on, pdf_attached_at').eq('bank_line_id', 'l-1')`
  const { load, attach, attached } = stepsOf({ ...SOFTWARE, file: 'Beleg_2025-12-31.pdf' }), undated = stepsOf({ ...SOFTWARE, file: 'Beleg.pdf' })
  const booked = (o: Partial<LoadedLine> = {}): Answer => ({ data: bankLine('l-1', { ...SOFTWARE, line: { ...BELEG, status: 'booked', ...o } }) })
  const recorded = (o: object = {}): Answer => ({ data: [{ year: 2025, booking_id: '9001', booked_on: '2025-12-31', pdf_attached_at: null, ...o }] })
  const NOTHING = throws('not_found', 'Diese Zeile hat keine Buchung mit Beleg zum Anhängen', 404)
  const failing = throws('database', 'connection lost', 0)
  const run = (t: TestContext, steps: Step[]) => follow(t, steps, (supabase, loadReceipt) => attachLineReceipt(supabase, SETTINGS, 'l-1', loadReceipt, { deadline: T0 + 50_000 }))

  test('loaded, attached, noted', t => run(t, [[line, booked()], [ledger, recorded()], load('T+42'), attach(), attached(4), '= { attached: true }']))
  test('its booking has no day: attached without one', t => run(t, [[line, booked()], [ledger, recorded({ booked_on: null })], load('T+42'), undated.attach(), attached(4), '= { attached: true }']))
  test('attached before: nothing sent', t => run(t, [[line, booked()], [ledger, recorded({ pdf_attached_at: '2026-06-20T10:00:00Z' })], '= { attached: true }']))
  for (const [name, of] of [['no line', { data: null }], ['a line not booked', booked({ status: 'open' })], ['a line without a Beleg', booked({ receipt_path: null })]] as const) {
    test(`${name}: nothing to attach`, t => run(t, [[line, of], NOTHING]))
  }
  test('no booking: nothing to attach', t => run(t, [[line, booked()], ledger, NOTHING]))
  for (const [name, picked, then] of [
    ['kept', 'Software Team', [[ledger, recorded()], load('T+42'), attach(), attached(5), '= { attached: true }']],
    ['dropped', 'Software Abo', [throws('held', 'Der Beleg aus Gmail gehört nach der gewählten Regel nicht zu dieser Zeile — nicht angehängt', 409)]],
  ] as [string, string, Step[]][]) {
    test(`a Beleg from Gmail the line's rule ${name}`, t => run(t, [
      [line, booked({ review: { rule_id: picked }, receipt_gmail: GMAIL })],
      [rules, { data: [...RULES, TEAM] }], ...then,
    ]))
  }
  for (const [name, given, code, status, text] of [
    ['is not there', MISSING, 'receipt_gone', 404, 'Beleg nicht gefunden — nicht angehängt'],
    ['is empty', EMPTY, 'receipt_gone', 404, 'Der Beleg ist eine leere Datei — nicht angehängt'],
    ['is not to be had', DOWN, 'receipt_load_failed', 503, 'Beleg nicht angehängt (Speicher nicht erreichbar: 503 Service Unavailable) — später „Beleg anhängen“ an der Zeile'],
    ['throws', THROWN, 'receipt_load_failed', 503, 'Beleg nicht angehängt (storage down)'],
    ['comes too late', LATE, 'timeout', 502, 'Beleg nicht angehängt (keine Zeit mehr) — „Beleg anhängen“ an der Zeile'],
    ['is no file Bookamat keeps', HEIC, 'bookamat', 502, 'HEIC-Datei kann bookamat nicht speichern (nur PDF, JPG, PNG, GIF)'],
  ] as const) test(`its Beleg ${name}: not attached`, t => run(t, [[line, booked()], [ledger, recorded()], [load('T+42'), given], throws(code, text, status)]))
  test('Bookamat does not take it: not attached', t => run(t, [
    [line, booked()], [ledger, recorded()], load('T+42'), [attach(), refused({ name: ['Invalid extension.'] })], throws('bookamat', 'Beleg nicht angehängt (Invalid extension.)', 502),
  ]))
  test('the database fails at the line', t => run(t, [[line, LOST], failing]))
  test('the database fails at the rules', t => run(t, [[line, booked({ receipt_search: { chosen: FOUND } as unknown as LoadedLine['receipt_search'] })], [rules, LOST], failing]))
  test('the database fails at the ledger', t => run(t, [[line, booked()], [ledger, LOST], failing]))
})

describe('„Buchung vergessen“', () => {
  const ledger = `bookamat_bookings.select('year, booking_id').eq('bank_line_id', 'l-1')`
  const ask = `GET at/2026/bookings/9001/?format=json (20 s)`
  const remove = `bookamat_bookings.delete().eq('bank_line_id', 'l-1').eq('booking_id', '9001')`
  const reopen = `bank_lines.update({ status: 'open' }).eq('id', 'l-1')`
  const reopenBooked = `${reopen}.eq('status', 'booked').select('id')`
  const recorded: Answer = { data: [{ year: 2026, booking_id: '9001' }] }
  const gone: Http = { status: 404, body: { detail: 'Nicht gefunden.' } }
  const failing = throws('database', 'connection lost', 0)
  const run = (t: TestContext, steps: Step[]) => follow(t, steps, supabase => forgetLineBooking(supabase, SETTINGS, 'l-1'))

  for (const [name, said] of [['has it not', gone], ['has deleted it', { status: 200, body: { id: 9001, status: '3' } }]] as const) {
    test(`Bookamat ${name}: forgotten, the line open again`, t => run(t, [[ledger, recorded], [ask, said], remove, reopen, `= { forgotten: '9001' }`]))
  }
  for (const body of [{ id: 9001, status: '1' }, false, 0, '']) test(`Bookamat has it, or answers something odd (${JSON.stringify(body)}): nothing forgotten`, t => run(t, [
    [ledger, recorded], [ask, { status: 200, body }],
    throws('forget_still_booked', 'Bookamat hat Buchung #9001 noch — zuerst dort löschen, dann hier vergessen', 409, { detail: { id: '9001', year: 2026 } }),
  ]))
  test('Bookamat cannot be asked: nothing forgotten', t => run(t, [
    [ledger, recorded], [ask, { status: 502, body: { detail: 'Bad gateway' } }], throws('bookamat', 'Bad gateway', 502, { body: { detail: 'Bad gateway' } }),
  ]))
  test('a booked line without a booking: open again', t => run(t, [ledger, reopenBooked, '= { forgotten: null }']))
  test('no booking, no booked line', t => run(t, [ledger, [reopenBooked, NO_ROW], throws('forget_not_found', 'Diese Zeile hat keine Buchung zum Vergessen', 404)]))
  for (const [name, steps] of Object.entries<Step[]>({
    'at the ledger': [[ledger, LOST]], 'at a line without a booking': [ledger, [reopenBooked, LOST]],
    'at the booking': [[ledger, recorded], [ask, gone], [remove, LOST]], 'at the line': [[ledger, recorded], [ask, gone], remove, [reopen, LOST]],
  })) test(`the database fails ${name}`, t => run(t, [...steps, failing]))
})

describe('„Offenen Versuch verwerfen“', () => {
  const { search, recorded, unjournal, release } = stepsOf(RENT)
  const claim = `bank_lines.update({ bookamat_claim: 'T+0' }).eq('id', 'l-1').or('bookamat_claim.is.null,bookamat_claim.lt."T-180"').select('bookamat_pending')`
  const failing = throws('database', 'connection lost', 0)
  const run = (t: TestContext, steps: Step[], force?: boolean) => follow(t, steps, supabase => discardLinePending(supabase, SETTINGS, 'l-1', force ? { force } : undefined))
  const detail = { id: '9001', title: 'Studio 4.1 06/2026', year: 2026 }

  test('none open: said, even if the claim is not released', t => run(t, [claim, [release, LOST], '= { discarded: false }']))
  test('one two minutes old that Bookamat does not have: discarded', t => run(t, [[claim, attempt(-119)], search(), unjournal, release, '= { discarded: true }']))
  test('one a second younger: kept, whatever the owner says, even with its number', t => run(t, [
    [claim, attempt(-118, { booking_id: '9001' })], release, throws('unconfirmed', UNCONFIRMED, 409),
  ], true))
  test('one the owner checked: discarded without asking Bookamat', t => run(t, [[claim, attempt(-119)], unjournal, release, '= { discarded: true }'], true))
  for (const force of [false, true]) test(`one with its number: kept${force ? ', whatever the owner says' : ''}`, t => run(t, [
    [claim, attempt(-119, { booking_id: '9001' })], release, throws('unknown_outcome', 'Bookamat hat Buchung #9001 dieser Zeile angenommen — erneut buchen erfasst sie', 409, { detail }),
  ], force))
  test('one Bookamat has: kept', t => run(t, [
    [claim, attempt(-119)], [search(), list(listed(9001))], recorded('9001'), release, throws('unknown_outcome', 'Bookamat hat Buchung #9001 dieser Zeile — erneut buchen erfasst sie', 409, { detail }),
  ]))
  test('Bookamat\'s answer is unclear: kept', t => run(t, [
    [claim, attempt(-119)], [search(), list(null)], release, throws('unknown_outcome', UNCLEAR, 0, { detail: { title: 'Studio 4.1 06/2026', year: 2026 } }),
  ]))
  test('not claimed: kept', t => run(t, [[claim, NO_ROW], throws('in_progress', RUNNING, 409)]))
  test('the claim lost at the end: kept', t => run(t, [[claim, attempt(-119)], search(), [unjournal, NO_ROW], release, throws('in_progress', RUNNING, 409)]))
  test('the database fails at the claim', t => run(t, [[claim, LOST], failing]))
  test('the database fails at the journal', t => run(t, [[claim, attempt(-119)], search(), [unjournal, LOST], release, failing]))
})

for (const [name, act] of Object.entries<Parameters<typeof follow>[2]>({
  bookLines: supabase => bookLines(supabase, SETTINGS, [{ id: 'l-1' }]), attachLineReceipt: (supabase, loadReceipt) => attachLineReceipt(supabase, SETTINGS, 'l-1', loadReceipt),
  forgetLineBooking: supabase => forgetLineBooking(supabase, SETTINGS, 'l-1'), discardLinePending: supabase => discardLinePending(supabase, SETTINGS, 'l-1'),
})) {
  test(`outside production ${name} reads, writes and sends nothing`, t => {
    process.env.VERCEL_ENV = 'preview'
    return follow(t, [throws('preview', 'Diese Version bucht nicht in Bookamat — nur die Produktion bucht', 403)], act)
  })
}
