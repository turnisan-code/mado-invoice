import './owner'
// The expense classifier's one call to Claude (lib/expenses/classifier.ts classifyExpense) without
// the network: a stand-in for the SDK's beta messages API answers. What is sent (Opus 5.6 at low
// effort, the structured output, the refusal fallback, the cached system blocks, no temperature and
// no prefill), what comes back to the row (the guarded suggestion with Claude's answer, or the
// row's error), and when Claude is not asked at all. In place of Bookmatic's classifier-wiring
// test, which read its routes' source; its facts tests are in classifier-guards.test.ts.
// Made-up data only.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Anthropic from '@anthropic-ai/sdk'
import {
  CLASSIFIER_MAX_TOKENS,
  CLASSIFIER_MODEL,
  ClassifierAnswerError,
  classifierConfigured,
  classifierRequest,
  classifyExpense,
  expensePromptOf,
  guardedExpenseSuggestion,
  readClassifierResponse,
  type ClassifierMessages,
  type ClassifierRequest,
  type ClassifierResponse,
  type ExpenseAnswer,
  type ExpenseClassifierInput,
} from '../classifier'
import { FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA } from '../pdf-reader'
import { classifierLists } from '../account-lists'
import { TEST_OWNER } from './owner'
import type { BookamatAccounts, EasybankTransaction } from '../types'

// The 2026 books' Vorsteuer/Umsatzsteuer accounts (group "1" sales, "2" purchase), made-up ids
const VST_INLAND = { id: 6589, name: 'Vorsteuer Inland', group: '2', tax_values: ['20.00', '10.00', '13.00', '4.90'] }
const IG_ERWERB_LEIST = { id: 6594, name: 'IG Erwerb von Leistungen', group: '2', tax_values: ['20.00', '10.00', '13.00'] }
const DL_LEISTUNGEN = { id: 6596, name: 'Drittland Leistungen', group: '1' }
const DL_ERWERB = { id: 6597, name: 'Drittland Erwerb von Leistungen', group: '2', tax_values: ['20.00', '10.00', '13.00'] }
const KEINE_VST = { id: 6601, name: 'Keine Vorsteuer', group: '2', tax_values: ['0.00'] }
const link = (...as: { id: number; name: string }[]) => as.map(({ id, name }) => ({ id, name }))
const LIZENZ = { id: 701, name: 'Lizenzgebühren', purchasetaxaccounts: link(VST_INLAND, IG_ERWERB_LEIST, DL_ERWERB, KEINE_VST) }
const OWN_IBAN = 'AT611904300234573201'
// The statement's own account is found by its IBAN (lib/expenses/bank-account.ts
// statementBankAccountId), never by the bank's name: the name would give 8
const ACCOUNTS: BookamatAccounts = {
  ...classifierLists([LIZENZ], [], [VST_INLAND, IG_ERWERB_LEIST, DL_LEISTUNGEN, DL_ERWERB, KEINE_VST]),
  bank_accounts: [{ id: 8, name: 'Geschäftskonto - Easybank', iban: 'DE89370400440532013000' }, { id: 9, name: 'Geschäftskonto - Musterbank', iban: OWN_IBAN }],
}

// A card payment to a US software vendor, with the bank's SPESEN (synthetic, easybank's layout)
const col1 = 'Bezahlung Karte MC/900001030|E-COMM 21,60 USD 0,00 14.07. 10:12|MUSTER SOFTWARE INC\\SAN FRANCISCO|SPESEN: 0,52'
const TX: EasybankTransaction = {
  date: '2026-07-14', counterparty: 'MUSTER SOFTWARE INC\\SAN FRANCISCO', amount: 20.36, fee: 0.52, net_amount: 19.84,
  type: 'expense', currency: 'EUR', reference: col1, raw: { col0: OWN_IBAN, col1, col4: '-20,36' },
}
const INPUT: ExpenseClassifierInput = { transaction: TX, accounts: ACCOUNTS }

// Claude's answer as the schema holds it: the sales side's „Drittland Leistungen“ for a US
// service (the audit's P1-3 shape), which the guards set right
const SURE = { accounts: false, vat_rate: false, ba: false, receipt_needed: false, private: false }
const ANSWER: ExpenseAnswer = {
  cost_account_id: 701, purchasetax_account_id: DL_LEISTUNGEN.id, tax_percent: 20, deductibility_amount_percent: 100, deductible_share: 1,
  country: 'US', supplier_region: 'third_country', vatin: '', foreign_vat: false, title: 'Muster Software – Juli 2026', category: 'Software',
  reasoning: 'SaaS-Abo eines US-Anbieters: Reverse Charge.', requires_invoice: true, uncertain: SURE, skip: false,
}
// An answer as the API gives it: thinking first (empty, as Opus 5.6 omits it), then the text
const ok = (answer: unknown = ANSWER, model = 'claude-opus-5-6'): ClassifierResponse =>
  ({ stop_reason: 'end_turn', model, content: [{ type: 'thinking' }, { type: 'text', text: JSON.stringify(answer) }] })

// A stand-in for the SDK's beta messages API: each call's body and request options kept; it
// answers the answers given, one per call (an Error: that call fails). No network.
function standIn(...answers: (ClassifierResponse | Error)[]) {
  const calls: { body: ClassifierRequest; options?: Anthropic.RequestOptions }[] = []
  const messages: ClassifierMessages = {
    create: async (body, options) => {
      calls.push({ body, options })
      const answer = answers[Math.min(calls.length, answers.length) - 1]
      if (answer instanceof Error) throw answer
      return answer
    },
  }
  return { messages, calls }
}

describe('classifyExpense — one classification by Claude Opus 5.6 (PR 9c)', () => {
  const saved = process.env.ANTHROPIC_API_KEY
  before(() => { process.env.ANTHROPIC_API_KEY = 'sk-ant-test' })
  after(() => {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = saved
  })

  test('the request: Opus 5.6 at low effort, the answer held to the schema, the refusal fallback opted in; the stable system blocks cached in two steps, the row as the one user message', async () => {
    const { messages, calls } = standIn(ok())
    await classifyExpense(INPUT, {}, messages)
    assert.equal(calls.length, 1)
    const [{ body }] = calls
    assert.equal(body.model, 'claude-opus-5-6')
    assert.equal(CLASSIFIER_MODEL, 'claude-opus-5-6')
    assert.equal(body.max_tokens, CLASSIFIER_MAX_TOKENS)
    assert.ok(CLASSIFIER_MAX_TOKENS >= 4096, 'never less than the PDF reader’s')
    assert.deepEqual(body.betas, ['server-side-fallback-2026-07-01', 'structured-outputs-2025-12-15'])
    assert.deepEqual(body.betas, [FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA])
    assert.equal(body.fallbacks, 'default')
    assert.equal(body.output_config.effort, 'low')
    assert.equal(body.output_config.format.type, 'json_schema')
    const prompt = expensePromptOf(INPUT)
    // A breakpoint after the Buchungsregeln's examples, and one after the past bookings
    assert.deepEqual(body.system, [
      { type: 'text', text: prompt.system[0] },
      { type: 'text', text: prompt.system[1] },
      { type: 'text', text: prompt.system[2], cache_control: { type: 'ephemeral' } },
      { type: 'text', text: prompt.system[3], cache_control: { type: 'ephemeral' } },
    ])
    assert.deepEqual(body.messages, [{ role: 'user', content: prompt.user }])
    assert.match(prompt.user, /^TRANSAKTION:\n- Datum: 2026-07-14\n/)
    // No prefill (one user turn, nothing after it), no sampling parameters, no thinking
    // parameter: Opus 5.6 refuses the first two and always thinks
    for (const key of ['temperature', 'top_p', 'top_k', 'thinking', 'stop_sequences']) assert.ok(!(key in body), key)
    assert.deepEqual(Object.keys(body).sort(), ['betas', 'fallbacks', 'max_tokens', 'messages', 'model', 'output_config', 'system'])
  })
  test('the caller’s timeout, retries and signal go to the SDK as its request options; without them none', async () => {
    const signal = new AbortController().signal
    const timed = standIn(ok())
    await classifyExpense(INPUT, { timeoutMs: 30_000, maxRetries: 1, signal }, timed.messages)
    assert.deepEqual(timed.calls.map(c => c.options), [{ timeout: 30_000, maxRetries: 1, signal }])
    const plain = standIn(ok())
    await classifyExpense(INPUT, {}, plain.messages)
    assert.deepEqual(plain.calls.map(c => c.options), [undefined])
  })
  test('D25: an answer that never matched the schema is asked once more within the call’s time, and the second answer used; not when the caller allows no retry', async () => {
    const signal = new AbortController().signal
    const missed: ClassifierResponse = { stop_reason: 'schema_enforcement_failed', content: [{ type: 'thinking' }] }
    const twice = standIn(missed, ok())
    const out = await classifyExpense(INPUT, { timeoutMs: 30_000, maxRetries: 1, signal }, twice.messages)
    assert.ok(out && 'suggestion' in out && out.suggestion)
    assert.deepEqual(out.answer, ANSWER)
    // the same request again, with what the first left of 2 × 30 s: one request's timeout, no retries of its own
    assert.equal(twice.calls.length, 2)
    assert.deepEqual(twice.calls[1].body, twice.calls[0].body)
    assert.deepEqual(twice.calls.map(c => c.options), [{ timeout: 30_000, maxRetries: 1, signal }, { timeout: 30_000, maxRetries: 0, signal }])
    // Analyse with little time left gives no retry: the first answer is the row's error
    const once = standIn(missed, ok())
    assert.deepEqual(await classifyExpense(INPUT, { timeoutMs: 20_000, maxRetries: 0, signal }, once.messages), { error: 'KI-Vorschlag nicht lesbar — Antwort der KI passte nicht zum Format' })
    assert.equal(once.calls.length, 1)
  })
  test('a good answer: parsed, marked as the AI’s, on the statement’s own bank account, and checked by the guards — with the answer as it came and the model that gave it', async () => {
    const out = await classifyExpense(INPUT, {}, standIn(ok()).messages)
    assert.ok(out && 'suggestion' in out && out.suggestion)
    const s = out.suggestion
    // „Drittland Leistungen“ (sales side) → „Drittland Erwerb von Leistungen“ (lib/expenses/classifier-guards.ts)
    assert.deepEqual([s.cost_account_id, s.purchasetax_account_id, s.tax_percent, s.bank_account_id], [701, DL_ERWERB.id, 20, 9])
    assert.deepEqual([s.source, s.vorsteuer_checked, s.certainty, s.uncertain], ['ai', true, 'niedrig', []])
    assert.match(s.reasoning, /^⚠ Vorsteuerkonto „Drittland Leistungen“ → „Drittland Erwerb von Leistungen“: ein Ausgangskonto/)
    assert.ok(s.reasoning.endsWith('SaaS-Abo eines US-Anbieters: Reverse Charge.'))
    assert.deepEqual(out.answer, ANSWER)
    assert.equal(out.model, 'claude-opus-5-6')
    // Answered by the fallback model: its name is kept
    const fallback = await classifyExpense(INPUT, {}, standIn(ok(ANSWER, 'claude-opus-4-8')).messages)
    assert.ok(fallback && 'model' in fallback)
    assert.equal(fallback.model, 'claude-opus-4-8')
  })
  test('the model’s own doubt: each part it was not sure of, „niedrig“ — a clean answer stays „hoch“', async () => {
    const clean = { ...ANSWER, purchasetax_account_id: DL_ERWERB.id }
    const sure = await classifyExpense(INPUT, {}, standIn(ok(clean)).messages)
    assert.ok(sure && 'suggestion' in sure && sure.suggestion)
    assert.deepEqual([sure.suggestion.certainty, sure.suggestion.uncertain, sure.suggestion.reasoning], ['hoch', [], 'SaaS-Abo eines US-Anbieters: Reverse Charge.'])
    const unsure = await classifyExpense(INPUT, {}, standIn(ok({ ...clean, uncertain: { ...SURE, vat_rate: true, receipt_needed: true } })).messages)
    assert.ok(unsure && 'suggestion' in unsure && unsure.suggestion)
    assert.deepEqual([unsure.suggestion.certainty, unsure.suggestion.uncertain], ['niedrig', ['vat_rate', 'receipt_needed']])
  })
  test('the stored answer guarded again gives the same suggestion (guardedExpenseSuggestion, as the row is built)', async () => {
    const out = await classifyExpense(INPUT, {}, standIn(ok()).messages)
    assert.ok(out && 'answer' in out)
    const stored = JSON.parse(JSON.stringify(out.answer)) as Record<string, unknown>
    assert.deepEqual(guardedExpenseSuggestion(stored, INPUT), out.suggestion)
  })
  test('what the guards read besides the answer: the model’s foreign_vat, the receipt’s text, the owner’s vendor hint', async () => {
    // Foreign VAT the model read on the receipt: 0 %, „Keine Vorsteuer“, never reverse charge
    const gb = { ...ANSWER, country: 'GB', vatin: 'GB123456789', purchasetax_account_id: DL_ERWERB.id, foreign_vat: true }
    const vat = await classifyExpense(INPUT, {}, standIn(ok(gb)).messages)
    assert.ok(vat && 'suggestion' in vat && vat.suggestion)
    assert.deepEqual([vat.suggestion.purchasetax_account_id, vat.suggestion.tax_percent], [KEINE_VST.id, 0])
    assert.match(vat.suggestion.reasoning, /^⚠ Ausländischer Beleg \(GB\) — ausländische USt ist hier nicht abziehbar/)
    // The receipt's ATU number with Austrian VAT: a domestic supply
    const invoiceText = 'Muster Software GmbH, Wien\nUSt-IdNr. ATU87654321\nAbo 16,53 €\nUSt 20 % 3,31 €\nGesamt 19,84 €'
    const atu = await classifyExpense({ ...INPUT, invoiceText, receipt: { vatin: 'ATU87654321', state: 'read' } }, {}, standIn(ok({ ...ANSWER, purchasetax_account_id: DL_ERWERB.id })).messages)
    assert.ok(atu && 'suggestion' in atu && atu.suggestion)
    assert.deepEqual([atu.suggestion.purchasetax_account_id, atu.suggestion.country, atu.suggestion.vatin], [VST_INLAND.id, '', 'ATU87654321'])
    // The owner's vendor hint states an Austrian seat: the US answer is asked
    const hinted = await classifyExpense({ ...INPUT, vendorHints: [{ prefix: 'MUSTER SOFTWARE', name: 'Muster Software', country: '' }] }, {}, standIn(ok({ ...ANSWER, purchasetax_account_id: DL_ERWERB.id })).messages)
    assert.ok(hinted && 'suggestion' in hinted && hinted.suggestion)
    assert.match(hinted.suggestion.reasoning, /^⚠ Lieferantensitz weicht ab: hinterlegt „AT", KI erkannte „US"/)
  })
  test('D25 review: the JSON from the last text block', async () => {
    const two: ClassifierResponse = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hier ist die Antwort:' }, { type: 'thinking' }, { type: 'text', text: JSON.stringify(ANSWER) }] }
    assert.deepEqual(readClassifierResponse(two), ANSWER)
  })
  test('skip: no suggestion, Claude’s answer kept — no error', async () => {
    const skipped = { ...ANSWER, cost_account_id: null, purchasetax_account_id: null, skip: true }
    assert.deepEqual(await classifyExpense(INPUT, {}, standIn(ok(skipped)).messages), { suggestion: null, answer: skipped, model: 'claude-opus-5-6' })
  })
  test('an answer that can’t be used is the row’s error: declined, cut off, ended otherwise, not JSON, not of the schema', async () => {
    const cases: [ClassifierResponse, string][] = [
      // a refusal with its words, an answer cut off mid-JSON: said before any parsing
      [{ stop_reason: 'refusal', content: [{ type: 'text', text: 'Das kann ich nicht einschätzen.' }] }, 'KI-Vorschlag nicht lesbar — Claude hat den Vorschlag abgelehnt'],
      [{ stop_reason: 'max_tokens', content: [{ type: 'thinking' }, { type: 'text', text: '{"cost_account_id": 70' }] }, 'KI-Vorschlag nicht lesbar — Antwort der KI abgeschnitten'],
      [{ stop_reason: 'pause_turn', content: [] }, 'KI-Vorschlag nicht lesbar — Antwort der KI unvollständig (pause_turn)'],
      // D25: an answer that never matched the schema (asked once more first: the same again)
      [{ stop_reason: 'schema_enforcement_failed', content: [{ type: 'thinking' }] }, 'KI-Vorschlag nicht lesbar — Antwort der KI passte nicht zum Format'],
      [{ stop_reason: null }, 'KI-Vorschlag nicht lesbar — Antwort der KI unvollständig (ohne Grund)'],
      [{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'kein JSON' }] }, 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
      [ok(null), 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
      [ok({ ...ANSWER, tax_percent: 'zwanzig' }), 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
      [ok({ ...ANSWER, uncertain: undefined }), 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
    ]
    for (const [answer, error] of cases) {
      assert.deepEqual(await classifyExpense(INPUT, {}, standIn(answer).messages), { error }, String(answer.stop_reason))
      assert.throws(() => readClassifierResponse(answer), (e: unknown) => e instanceof ClassifierAnswerError && (e as Error).message === error)
    }
  })
  // The row showed the SDK's message, which is the status and the answer's JSON: „529 {"type":"error","error":{"type":…“
  test('an API error, a timeout or an abort is the row’s error in words, the log has it as it came; never thrown', async t => {
    const logged = t.mock.method(console, 'error', () => {})
    const api = (status: number, type: string, message: string) => Anthropic.APIError.generate(status, { type: 'error', error: { type, message } }, undefined, new Headers())
    const cases: [Error, string][] = [
      [new Anthropic.APIConnectionTimeoutError(), 'Zeitüberschreitung'],
      [new Anthropic.APIConnectionError({ message: undefined }), 'keine Verbindung zu Claude, später erneut fragen'],
      [new TypeError('terminated'), 'keine Verbindung zu Claude, später erneut fragen'],
      [api(529, 'overloaded_error', 'Overloaded'), 'Claude ist gerade überlastet, später erneut fragen'],
      [api(429, 'rate_limit_error', 'Too many requests'), 'zu viele Anfragen in kurzer Zeit, gleich erneut fragen'],
      [api(401, 'authentication_error', 'invalid x-api-key'), 'Anthropic nimmt den Schlüssel nicht an (ANTHROPIC_API_KEY)'],
      [api(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'), 'das Guthaben bei Anthropic ist aufgebraucht'],
      [api(503, 'api_error', 'Internal server error'), 'Claude antwortet gerade nicht, später erneut fragen'],
      // Anything else as the API wrote it, without the JSON around it
      [api(404, 'not_found_error', 'model: claude-x'), '404 model: claude-x'],
    ]
    for (const [e, words] of cases) {
      assert.deepEqual(await classifyExpense(INPUT, { timeoutMs: 30_000, maxRetries: 0 }, standIn(e).messages), { error: `KI-Vorschlag fehlgeschlagen — ${words}` })
      assert.deepEqual(logged.mock.calls.at(-1)?.arguments, ['[expenses] Claude:', e.message])
    }
    // Analyse's deadline came: aborted at once, whatever the call does
    const controller = new AbortController()
    controller.abort()
    const never: ClassifierMessages = { create: () => new Promise<ClassifierResponse>(() => {}) }
    assert.deepEqual(await classifyExpense(INPUT, { signal: controller.signal }, never), { error: 'KI-Vorschlag fehlgeschlagen — Zeitüberschreitung' })
    // A long message is cut for the row
    const long = await classifyExpense(INPUT, {}, standIn(new Error('x'.repeat(1000))).messages)
    assert.ok(long && 'error' in long)
    assert.equal(long.error, `KI-Vorschlag fehlgeschlagen — ${'x'.repeat(300)}`)
  })
  test('Claude is not asked for an anonymous card row (POS without a merchant): null, no call', async () => {
    const { messages, calls } = standIn(ok())
    const pos = { ...TX, counterparty: 'POS 123456 K002 14.07. 10:12', raw: { col0: OWN_IBAN, col1: 'Bezahlung Karte MC/900001031|POS 123456 K002 14.07. 10:12' } }
    assert.equal(await classifyExpense({ ...INPUT, transaction: pos }, {}, messages), null)
    assert.equal(calls.length, 0)
  })
  test('the owner: Einstellungen’ owner when none is given, the one given otherwise', async () => {
    const plain = standIn(ok())
    await classifyExpense(INPUT, {}, plain.messages)
    assert.match(plain.calls[0].body.system[0].text, new RegExp(`Inhaber des Gegenkontos: ${TEST_OWNER.name}`))
    assert.ok(plain.calls[0].body.system[0].text.includes(`"Ihre UID"/"Rechnung an"/${TEST_OWNER.vatin} ist die eigene UID des Nutzers`))
    const other = standIn(ok())
    await classifyExpense({ ...INPUT, owner: { name: 'Erika Beispiel', businessIbans: [], vatin: '' } }, {}, other.messages)
    assert.match(other.calls[0].body.system[0].text, /Inhaber des Gegenkontos: Erika Beispiel/)
    assert.doesNotMatch(other.calls[0].body.system[0].text, new RegExp(TEST_OWNER.name))
  })
  test('the statement’s own IBAN never reaches Claude: Einstellungen’ IBAN (the statement’s account) is left out of the business accounts the prompt names, the other one is named', async () => {
    // The real setup: the business accounts are Einstellungen' IBAN — the statement's own — and the others
    const OTHER = 'AT990000000000000777'
    const owner = { name: TEST_OWNER.name, businessIbans: [OWN_IBAN.replace(/(.{4})/g, '$1 ').toLowerCase().trim(), OTHER], vatin: TEST_OWNER.vatin }
    const { messages, calls } = standIn(ok(), ok())
    await classifyExpense({ ...INPUT, owner }, {}, messages)
    const sent = JSON.stringify(calls[0].body)
    assert.ok(!sent.includes(OWN_IBAN), 'the statement’s IBAN was sent')
    assert.ok(!sent.replace(/\s/g, '').toUpperCase().includes(OWN_IBAN), 'the statement’s IBAN was sent, spaced')
    assert.ok(sent.includes(`Geschäftskonto des Nutzers (IBAN ${OTHER}) ist eine Umbuchung`))
    // Another line of the same statement: byte for byte the same system blocks (the cache serves it)
    const other = { ...TX, date: '2026-07-20', reference: col1.replace('14.07.', '20.07.'), raw: { ...TX.raw, col1: col1.replace('14.07.', '20.07.') } }
    await classifyExpense({ ...INPUT, transaction: other, owner }, {}, messages)
    assert.deepEqual(calls[1].body.system, calls[0].body.system)
    assert.notDeepEqual(calls[1].body.messages, calls[0].body.messages)
    // Only the statement's own account among them: the Umbuchung clause is left out
    const alone = standIn(ok())
    await classifyExpense({ ...INPUT, owner: { ...owner, businessIbans: [OWN_IBAN] } }, {}, alone.messages)
    const aloneSent = JSON.stringify(alone.calls[0].body)
    assert.ok(!aloneSent.includes(OWN_IBAN))
    assert.ok(!aloneSent.includes('Geschäftskonto des Nutzers (IBAN'))
  })
  test('what the caller fetched reaches the prompt: the Buchungsregeln, the past bookings (null: not readable), the vendor hints', () => {
    const vendor = { id: 'r1', name: 'Muster Hosting', match_strings: ['MUSTER HOSTING'], active: true, cost_account_id: 701, purchasetax_account_id: 6589, tax_percent: 20, deductibility_amount_percent: 100, country: '', vatin: '' }
    const booking = { title: 'Muster Hosting – Juni 2026', amounts: [{ group: '2', costaccount: { id: 701, name: 'Lizenzgebühren' }, purchasetaxaccount: { id: 6589, name: 'Vorsteuer Inland' }, tax_percent: '20.00', deductibility_amount_percent: '100.00' }] }
    const p = expensePromptOf({ ...INPUT, vendors: [vendor as never], pastBookings: [booking], vendorHints: [{ prefix: 'MOL*NUKI', name: 'Nuki', country: 'AT' }] })
    assert.equal(p.system[2], 'BEISPIELE AUS BESTEHENDEN BUCHUNGSREGELN:\n- "Muster Hosting" (Keywords: MUSTER HOSTING): Lizenzgebühren, 20% USt (Vorsteuer Inland), 100% abzugsfähig')
    assert.equal(p.system[3], 'MEINE VERGANGENEN BUCHUNGEN IN BOOKAMAT (lerne daraus welche Konten ich verwende):\n- "Muster Hosting – Juni 2026" → Konto: 701 (Lizenzgebühren), USt-Konto: 6589 (Vorsteuer Inland), 20.00% Steuer, 100.00% abzugsfähig')
    assert.ok(p.system[0].includes('   - "MOL*NUKI" → Nuki (AT)\n'))
    assert.match(expensePromptOf({ ...INPUT, pastBookings: null }).system[3], /\n\(Buchungshistorie nicht abrufbar\)$/)
    assert.match(expensePromptOf(INPUT).system[3], /\n\(keine Vergangenheitsbuchungen verfügbar\)$/)
    // Only the purchase side is offered
    assert.doesNotMatch(p.system[1], /6596: Drittland Leistungen/)
    assert.equal(classifierRequest(p).system.length, 4)
  })
  test('the year’s lists and the past bookings are only read, never changed: classifyLine reuses them between asks', async () => {
    const deepFreeze = <T>(v: T): T => {
      if (v && typeof v === 'object' && !Object.isFrozen(v)) {
        Object.freeze(v)
        for (const x of Object.values(v)) deepFreeze(x)
      }
      return v
    }
    const booking = { title: 'Muster Hosting – Juni 2026', amounts: [{ group: '2', costaccount: { id: 701, name: 'Lizenzgebühren' }, purchasetaxaccount: { id: 6589, name: 'Vorsteuer Inland' }, tax_percent: '20.00', deductibility_amount_percent: '100.00' }] }
    const shared = () => structuredClone({ accounts: ACCOUNTS, pastBookings: [booking] })
    // The guards set Claude's sales-side account right, reading the lists: the same with them frozen
    const frozen = await classifyExpense({ ...INPUT, ...deepFreeze(shared()) }, {}, standIn(ok()).messages)
    assert.deepEqual(frozen, await classifyExpense({ ...INPUT, ...shared() }, {}, standIn(ok()).messages))
    assert.ok(frozen && !('error' in frozen) && frozen.suggestion, JSON.stringify(frozen))
  })
})

describe('classifyExpense — without ANTHROPIC_API_KEY Claude is never asked', () => {
  test('no key, or a blank one: null, no call', async () => {
    const saved = process.env.ANTHROPIC_API_KEY
    try {
      for (const key of [undefined, '  ']) {
        if (key === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = key
        assert.equal(classifierConfigured(), false)
        const { messages, calls } = standIn(ok())
        assert.equal(await classifyExpense(INPUT, {}, messages), null)
        assert.equal(calls.length, 0)
      }
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = saved
    }
  })
})
