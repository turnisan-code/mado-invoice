import './owner'
// The income classifier of PR 9c (Claude Opus 5.6) without an API call: the prompt (Bookmatic's,
// with the owner from Einstellungen and PR 105's made-up example), the fix of Bookmatic's audit
// P2-10 (only Ertragskonten, each with its own Umsatzsteuerkonten, never a Vorsteuerkonto), the
// request (structured output, low effort, the refusal fallback, the cached system part), the
// answer's failures as row messages, and Bookmatic's checks on a good answer in their order.
// Bookmatic's income cases of lib/__tests__/classifier-prompt.test.ts and fixed-rules-wiring.test.ts
// are ported here. Synthetic rows in easybank's layout, documentation IBANs, made-up names,
// stamp counters from 9, made-up account ids.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Anthropic from '@anthropic-ai/sdk'
import {
  classifyIncome, incomeAccountList, incomeAnswer, incomeClassifierRequest, incomeCreditPrompt, incomeSystemBlocks, incomeSystemPrompt,
  IncomeClassifierError, INCOME_CLASSIFIER_MAX_TOKENS, INCOME_CLASSIFIER_MISSING, INCOME_CLASSIFIER_MODEL, INCOME_LISTS_MISSING,
  type IncomeClassification, type IncomeClassifierInput, type IncomeClassifierMessages, type IncomeRequest,
} from '../income-classifier'
import {
  asksMadoQuestion, formatPastIncomeExamples, guardIncomeSuggestion, incomeOutcomeOf, incomeSuggestionOf, invoiceNumberQuestion, offeredRevenueAccounts,
  severalNumbersNote, uncertainNote, unofferedVatNote, unsuggestedIncomeNote, NO_NUMBER_MADO_NOTE, type IncomeExampleBooking,
} from '../income-guards'
import { assetSaleRevenueNote, finanzamtRevenueNote, interestRevenueNote, otherRevenueNote, revenueCorrectedNote } from '../revenue-account'
import {
  authorityMentionNoteOf, ownCreditInvoiceNote, refundQuestion, textRuleQuestionNote, OWN_BUSINESS_CREDIT_NOTE, PRIVATE_DEPOSIT_GUESS_NOTE,
  type RuleKeywords,
} from '../refunds'
import { CLASSIFIER_TIME_NOTE } from '../receipt-match'
import { parseEasybankCsv } from '../csv-parser'
import type { ReaderAnswer } from '../pdf-reader'
import type { AiIncomeSuggestion, BookamatAccounts, EasybankTransaction } from '@/lib/expenses/types'
import { TEST_OWNER } from './owner'

// ─── The year's lists (made-up ids) ──────────────────────────────────────────

const UST_INLAND = { id: 8101, name: 'Umsatzsteuer Inland', group: '1' }
const KEINE_UST = { id: 8102, name: 'Keine Umsatzsteuer', group: '1' }
const IG_LEISTUNGEN = { id: 8103, name: 'IG Leistungen', group: '1' }
const DRITTLAND_LEISTUNGEN = { id: 8104, name: 'Drittland Leistungen', group: '1' }
const UST_FREI = { id: 8105, name: 'Umsatzsteuerfrei Inland', group: '1' }
const VST_INLAND = { id: 8201, name: 'Vorsteuer Inland', group: '2' }
const KEINE_VST = { id: 8202, name: 'Keine Vorsteuer', group: '2' }
const IG_ERWERB = { id: 8203, name: 'IG Erwerb von Leistungen', group: '2' }
const TAX = [UST_INLAND, KEINE_UST, IG_LEISTUNGEN, DRITTLAND_LEISTUNGEN, UST_FREI, VST_INLAND, KEINE_VST, IG_ERWERB]
// bookamat links an account by id and name (lib/expenses/accounts.ts costAccountOf)
const link = (a: { id: number; name: string }) => ({ id: a.id, name: a.name })

const EINNAHMEN = { id: 38180, name: 'Einnahmen', purchasetaxaccounts: [UST_INLAND, KEINE_UST, IG_LEISTUNGEN, DRITTLAND_LEISTUNGEN].map(link) }
const FREIE_DV = { id: 38181, name: 'Einnahmen aus freien Dienstverträgen', purchasetaxaccounts: [UST_INLAND, KEINE_UST, UST_FREI].map(link) }
// bookamat links a Vorsteuerkonto to it: never offered
const SONSTIGE = { id: 38183, name: 'Sonstige Einnahmen', purchasetaxaccounts: [UST_INLAND, KEINE_UST, VST_INLAND].map(link) }
const PRIVAT = { id: 38187, name: 'Privateinlagen (allgemein)', purchasetaxaccounts: [KEINE_UST].map(link) }
const REVENUE = [EINNAHMEN, FREIE_DV, SONSTIGE, PRIVAT]
// A Steuerkonto (an expense's): never offered for a credit
const LIZENZ = { id: 28213, name: 'Muster-Lizenzkosten', purchasetaxaccounts: [VST_INLAND].map(link) }
const BANK = [{ id: 5001, name: 'Geschäftskonto - Musterbank' }, { id: 5002, name: 'Geschäftskonto - Easybank', iban: 'AT61 1904 3002 3457 3201' }]
const LISTS: BookamatAccounts = { cost_accounts: [LIZENZ], revenue_accounts: REVENUE, purchasetax_accounts: TAX, bank_accounts: BANK }

// ─── Credits through the real parser („|“ a line break at 57 characters) ─────

const OWN = 'AT611904300234573201'                 // the statement's own account (column 0)
const AT = 'AT380000000000000028'
const DE = 'DE89370400440532013000'
const firstLine = (words: string, stamp: string) => words.padEnd(57 - stamp.length) + stamp
const CREDIT = firstLine('Gutschrift Überweisung', 'FE/900003001')
const credit = (col1: string, amount = '1.200,00'): EasybankTransaction => {
  for (const line of col1.split('|')) assert.ok(line.length <= 57, `${line.length}: ${line}`)
  const { transactions, errors } = parseEasybankCsv(`${OWN};${col1};03.11.2026;03.11.2026;${amount};EUR`)
  assert.deepEqual(errors, [])
  assert.equal(transactions[0].type, 'income')
  return transactions[0]
}
// A client's payment naming one of the owner's invoices from before Mado
const CLIENT = credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster Studio GmbH|Honorar Oktober RN-202504901`)
// … naming none (the Mado question)
const NO_NUMBER = credit(`${CREDIT}|COBADEFFXXX ${DE} Beispiel Agentur GmbH|Honorar Oktober`)
// … whose purpose names the Finanzamt (a workshop held there)
const FA_CLIENT = credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster GmbH|Workshop Finanzamt Wien`)
// … whose payer a Buchungsregel names (the refund question)
const RECORDS = credit(`${CREDIT}|COBADEFFXXX ${DE} Muster Records GmbH|Lizenzen Q3`)
const RECORDS_RULE: RuleKeywords = { name: 'Muster Records', match_strings: ['Muster Records'], active: true }
// … from the owner's other business account (TEST_OWNER's)
const OWN_BUSINESS = credit(`${CREDIT}|BKAUATWWXXX ${TEST_OWNER.businessIbans[0]} Konrad Testmann|Honorar Oktober`)
// … naming two of the owner's older invoices
const TWO_NUMBERS = credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster Studio GmbH|RN-202504901, 202504902`)

// ─── The model's answer ──────────────────────────────────────────────────────

const ANSWER = {
  revenue_account_id: EINNAHMEN.id, vat_account_id: UST_INLAND.id, vat_percent: 20, country: '', vatin: '',
  title: 'Muster Studio GmbH – Honorar Oktober', category: 'Dienstleistung', reasoning: 'Kundenzahlung laut Zahlungstext.',
  certainty: 'hoch', uncertain: { account: false, vat: false }, skip: false,
}
type Answer = typeof ANSWER
const answer = (over: Partial<Answer> = {}): Answer => ({ ...ANSWER, ...over })
// Opus 5.6 thinks before it answers: the thinking block (empty, as the API sends it) comes first
const ok = (a: unknown = ANSWER): ReaderAnswer => ({ stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: JSON.stringify(a) }] })

// A stand-in for the SDK's beta messages API: each call's body and request options kept; it
// answers the answers given, one per call (an Error: that call fails). No network.
function standIn(...answers: (ReaderAnswer | Error)[]) {
  const calls: { body: IncomeRequest; options?: Anthropic.RequestOptions }[] = []
  const messages: IncomeClassifierMessages = {
    create: async (body, options) => {
      calls.push({ body, options })
      const a = answers[Math.min(calls.length, answers.length) - 1]
      if (a instanceof Error) throw a
      return a
    },
  }
  return { messages, calls }
}
const input = (tx: EasybankTransaction = CLIENT, over: Partial<IncomeClassifierInput> = {}): IncomeClassifierInput =>
  ({ tx, lists: LISTS, vendors: [], ...over })
const classify = (tx: EasybankTransaction, a: unknown = ANSWER, over: Partial<IncomeClassifierInput> = {}) =>
  classifyIncome(input(tx, over), {}, standIn(ok(a)).messages)
// The suggestion of a classification that has one
const suggested = (r: IncomeClassification) => {
  assert.ok(!('error' in r) && r.suggestion, JSON.stringify(r))
  return r as Extract<IncomeClassification, { answer: unknown }> & { suggestion: NonNullable<Extract<IncomeClassification, { answer: unknown }>['suggestion']> }
}

const G7_FREIE_DV = revenueCorrectedNote(FREIE_DV.name)

// ─── The prompt ──────────────────────────────────────────────────────────────

describe('incomeSystemPrompt — Bookmatic’s rules, the year’s lists, the owner from Einstellungen', () => {
  const p = incomeSystemPrompt({ lists: LISTS })
  test('its sections in Bookmatic’s order, the past bookings last (their own cached block); the credit is not in it', () => {
    const sections = [
      'Du bist ein österreichischer Steuerberater-Assistent. Lies die vollständigen Bankdaten der Transaktion sorgfältig durch und leite daraus ab, was diese Einnahme ist — bevor du klassifizierst.',
      'SCHRITT 1 — LIES DEN BUCHUNGSTEXT UND LEITE AB:', 'SCHRITT 2 — KLASSIFIZIERE:', 'VERFÜGBARE ERTRAGSKONTEN',
      'ÖSTERREICHISCHES STEUERRECHT:', 'ERTRAGSKONTO-WAHL (WICHTIG):', 'Antworte mit einem JSON-Objekt:', 'VERGANGENE EINNAHMEN-BUCHUNGEN (Muster zum Lernen):',
    ]
    const at = sections.map(s => p.indexOf(s))
    for (const [k, s] of sections.entries()) assert.ok(at[k] >= 0, s)
    assert.deepEqual(at, [...at].sort((a, b) => a - b))
    assert.ok(p.startsWith(sections[0]))
    assert.doesNotMatch(p, /TRANSAKTION:|Muster Studio|ALLE CSV-FELDER/)
    // the examples are said to be the last section, not „above“
    assert.ok(p.includes('Die VERGANGENEN EINNAHMEN-BUCHUNGEN (letzter Abschnitt) sind nur für USt-Satz und Kundenland\nals Muster gedacht, NICHT für die Wahl des Ertragskontos.'))
    assert.doesNotMatch(p, /VERGANGENEN BUCHUNGEN oben/)
    assert.deepEqual(incomeSystemBlocks({ lists: LISTS }).join('\n\n'), p)
  })
  test('the owner’s name from Einstellungen, or the one passed in — never written in the code', () => {
    assert.ok(p.includes(`ODER Auftraggeber = Kontoinhaber (${TEST_OWNER.name} überweist an sich selbst) → FIXE BUCHUNGSREGEL:`))
    const other = incomeSystemPrompt({ lists: LISTS, ownerName: 'Erika Beispiel' })
    assert.ok(other.includes('Kontoinhaber (Erika Beispiel überweist an sich selbst)'))
    assert.ok(!other.includes(TEST_OWNER.name))
    assert.ok(incomeSystemPrompt({ lists: LISTS, ownerName: '' }).includes('Kontoinhaber (der Inhaber des Kontos überweist an sich selbst)'))
    // the code names no owner: the name comes in
    const src = readFileSync(join(import.meta.dirname, '..', 'income-classifier.ts'), 'utf8')
    assert.equal(src.split('überweist an sich selbst').length - 1, 2)
    assert.ok(src.includes('`${ownerName} überweist an sich selbst`'))
  })
  test('the owner’s UID is never the client’s; without one none is named', () => {
    assert.ok(p.includes(`"vatin": <UID des Kunden falls bekannt, sonst "" — niemals ${TEST_OWNER.vatin} (eigene UID)>,`))
    assert.ok(incomeSystemPrompt({ lists: LISTS, ownVatin: 'ATU00000000' }).includes('niemals ATU00000000 (eigene UID)'))
    assert.ok(incomeSystemPrompt({ lists: LISTS, ownVatin: '' }).includes('"vatin": <UID des Kunden falls bekannt, sonst "">,'))
  })
  test('the FE/ rule with Bookmatic PR 105’s made-up example', () => {
    assert.ok(p.includes('- Eine FE/XXXXXX-Nummer ALLEIN ist KEIN Privateinlage-Marker — easybank vergibt FE-Referenzen auch für normale Kundenzahlungen (z.B. "RN-202605943 FE/900001008 ... Testkunde Nord GmbH" ist eine echte Einnahme!)'))
  })
  test('every Austrian rate (Bookmatic decisions H1): 20 % for services, a reduced one only when the invoice shows it; 4,9 % as 4.9', () => {
    assert.ok(p.includes('"vat_percent": <20, 13, 10, 4.9 oder 0 — als Zahl, 4,9 % ist 4.9>,'))
    const rules = p.slice(p.indexOf('ÖSTERREICHISCHES STEUERRECHT:'), p.indexOf('ERTRAGSKONTO-WAHL'))
    assert.ok(rules.includes('- Standard: 20 % USt für Dienstleistungen (ermäßigte Sätze 13, 10 oder 4,9 % nur, wenn die Rechnung sie ausweist)'), rules)
    assert.doesNotMatch(rules, /Künstler/)
  })
  test('the answer’s fields, with the uncertainty per field', () => {
    for (const line of [
      '"revenue_account_id": <Nummer des allgemeinen "Einnahmen"-Kontos (siehe ERTRAGSKONTO-WAHL); nur bei echter Privateinlage das Privateinlagen-Konto>,',
      '"vat_account_id": <Nummer eines USt-Kontos, das unter dem gewählten Ertragskonto steht>,',
      '"certainty": <"hoch" im Normalfall; "niedrig" wenn Kundenland/UID unklar sind oder mehrere',
      '"account": <true, wenn du beim Ertragskonto unsicher bist, sonst false>,',
      '"vat": <true, wenn du beim USt-Konto oder beim USt-Satz unsicher bist, sonst false>',
      '"skip": <true wenn nicht buchbar, sonst false>',
    ]) assert.ok(p.includes(line), line)
  })
  test('the past bookings as examples, by the year’s ids; none, or none readable, said so', () => {
    const past: IncomeExampleBooking[] = [{ title: 'RN_202504901 - Muster Studio GmbH', country: 'DE', amounts: [{ group: '1', costaccount: link(EINNAHMEN), purchasetaxaccount: link(UST_INLAND), tax_percent: '20.00' }] }]
    assert.equal(incomeSystemBlocks({ lists: LISTS, examples: past })[1], 'VERGANGENE EINNAHMEN-BUCHUNGEN (Muster zum Lernen):\n- "RN_202504901 - Muster Studio GmbH" → Ertragskonto: 38180 (Einnahmen), USt: 8101 (Umsatzsteuer Inland), 20.00% Steuer, Land: DE')
    assert.ok(p.endsWith('\n\nVERGANGENE EINNAHMEN-BUCHUNGEN (Muster zum Lernen):\n(keine Vergangenheitsbuchungen verfügbar)'))
    assert.ok(incomeSystemPrompt({ lists: LISTS, examples: null }).includes('(Buchungshistorie nicht abrufbar)'))
  })
})

describe('incomeCreditPrompt — the credit as the user message', () => {
  test('its bank text and every CSV field, never the statement’s own IBAN', () => {
    const m = incomeCreditPrompt(CLIENT)
    assert.ok(m.startsWith('TRANSAKTION:\n- Datum: 2026-11-03\n- Auftraggeber (bereinigt): Muster Studio GmbH\n- Auftraggeber (original): Muster Studio GmbH\n- Betrag: €1200.00\n'))
    assert.ok(m.includes(`- Verwendungszweck / Buchungstext: ${CLIENT.reference}`))
    assert.ok(m.includes(`\n\nALLE CSV-FELDER (vollständige Bankdaten — lies diese sorgfältig):\n  col1: ${CLIENT.raw.col1}\n  col2: 03.11.2026`))
    assert.ok(m.includes(AT))
    assert.ok(!m.includes(OWN) && !m.includes('col0'))
    // nowhere in the request either
    assert.ok(!JSON.stringify(incomeClassifierRequest(input())).includes(OWN))
  })
})

// ─── P2-10 ───────────────────────────────────────────────────────────────────

describe('P2-10 — only Ertragskonten, each with its own Umsatzsteuerkonten (sales side), never a Vorsteuerkonto', () => {
  test('each Ertragskonto with the sales side of what bookamat links to it, in the system part', () => {
    const list = [
      '  38180: Einnahmen',
      '    USt-Konten: 8101: Umsatzsteuer Inland; 8102: Keine Umsatzsteuer; 8103: IG Leistungen; 8104: Drittland Leistungen',
      '  38181: Einnahmen aus freien Dienstverträgen',
      '    USt-Konten: 8101: Umsatzsteuer Inland; 8102: Keine Umsatzsteuer; 8105: Umsatzsteuerfrei Inland',
      '  38183: Sonstige Einnahmen',
      '    USt-Konten: 8101: Umsatzsteuer Inland; 8102: Keine Umsatzsteuer',
      '  38187: Privateinlagen (allgemein)',
      '    USt-Konten: 8102: Keine Umsatzsteuer',
    ].join('\n')
    assert.equal(incomeAccountList(LISTS), list)
    assert.ok(incomeSystemPrompt({ lists: LISTS }).includes(`die bookamat dafür erlaubt; wähle das USt-Konto nur aus denen des gewählten Ertragskontos, auch bei 0 % USt:\n${list}\n`))
  })
  test('nothing else is sent: no Vorsteuerkonto (not even one bookamat links), no Steuerkonto, no list of every tax account', () => {
    const sent = JSON.stringify(incomeClassifierRequest(input()))
    assert.doesNotMatch(sent, /Vorsteuer|Erwerb|Lizenzkosten/)
    for (const id of [VST_INLAND.id, KEINE_VST.id, IG_ERWERB.id, LIZENZ.id]) assert.doesNotMatch(sent, new RegExp(`\\b${id}\\b`), String(id))
    // Bookmatic's „VERFÜGBARE USt-KONTEN“ listed every Umsatz- and Vorsteuerkonto
    assert.doesNotMatch(sent, /VERFÜGBARE USt-KONTEN/)
  })
  test('an Ertragskonto that links none: the whole sales side; one that links only Vorsteuerkonten: none', () => {
    const lists = { ...LISTS, revenue_accounts: [{ id: 1, name: 'Erlöse neu', purchasetaxaccounts: [] }, { id: 2, name: 'Erlöse falsch', purchasetaxaccounts: [link(VST_INLAND), link(KEINE_VST)] }] }
    const [none, wrong] = offeredRevenueAccounts(lists)
    assert.deepEqual(none.taxAccounts.map(a => a.id), [UST_INLAND, KEINE_UST, IG_LEISTUNGEN, DRITTLAND_LEISTUNGEN, UST_FREI].map(a => a.id))
    assert.deepEqual(wrong.taxAccounts, [])
    assert.ok(incomeAccountList(lists).endsWith('  2: Erlöse falsch\n    USt-Konten: (keine)'))
    assert.equal(incomeAccountList({ ...LISTS, revenue_accounts: [] }), '  (keine)')
  })
  test('the past bookings: income ones only, never one on a Vorsteuerkonto (by bookamat’s group, else by name)', () => {
    const booking = (title: string, groups: (string | number | undefined)[], pt?: { id: number; name: string }): IncomeExampleBooking => ({
      title, amounts: groups.map(group => ({ group, costaccount: link(EINNAHMEN), purchasetaxaccount: pt, tax_percent: '20.00' })),
    })
    const out = formatPastIncomeExamples([
      booking('Muster Software – Mai 2026', ['2'], link(VST_INLAND)),
      booking('RN_202504901 - Muster Studio GmbH', ['1'], link(UST_INLAND)),
      booking('Vorsteuer auf Einnahme', ['1'], link(VST_INLAND)),
      booking('Altes Konto', ['1'], { id: 9999, name: 'Konto alt' }),
      booking('Gemischt', ['2', '1'], link(UST_INLAND)),
      booking('Ohne Gruppe', [undefined], link(UST_INLAND)),
    ], { revenue: REVENUE, tax: [...TAX, { id: 9999, name: 'Konto alt', group: '2' }] })
    assert.equal(out, '- "RN_202504901 - Muster Studio GmbH" → Ertragskonto: 38180 (Einnahmen), USt: 8101 (Umsatzsteuer Inland), 20.00% Steuer')
    // without the lists, by name
    assert.doesNotMatch(formatPastIncomeExamples([booking('Vorsteuer auf Einnahme', ['1'], link(VST_INLAND))]), /Vorsteuer/)
  })
  test('an answer whose Umsatzsteuerkonto was not offered with its Ertragskonto is unsure, the note first; its id stays', async () => {
    const cases: [number, string][] = [
      [VST_INLAND.id, unofferedVatNote('Vorsteuer Inland', 'Einnahmen')],
      [UST_FREI.id, unofferedVatNote('Umsatzsteuerfrei Inland', 'Einnahmen')],   // another Ertragskonto's
      [999, unofferedVatNote('#999', 'Einnahmen')],
      [0, unofferedVatNote(null, 'Einnahmen')],
    ]
    for (const [vat, note] of cases) {
      const r = suggested(await classify(CLIENT, answer({ vat_account_id: vat })))
      assert.equal(r.suggestion.vat_account_id, vat, note)
      assert.equal(r.suggestion.certainty, 'niedrig', note)
      assert.equal(r.suggestion.reasoning, `${note} Kundenzahlung laut Zahlungstext.`)
      assert.equal(r.note, note)
    }
    assert.equal(unofferedVatNote('Vorsteuer Inland', 'Einnahmen'), '⚠ Umsatzsteuerkonto „Vorsteuer Inland“ ist beim Ertragskonto „Einnahmen“ nicht erlaubt — in den Details ein erlaubtes wählen.')
    assert.equal(unofferedVatNote(null, 'Einnahmen'), '⚠ Kein Umsatzsteuerkonto von der KI zum Ertragskonto „Einnahmen“ — in den Details eines wählen.')
    // one offered stays as it is: „hoch“, no note
    const fine = suggested(await classify(CLIENT, answer({ vat_account_id: KEINE_UST.id, vat_percent: 0 })))
    assert.deepEqual([fine.suggestion.vat_account_id, fine.suggestion.certainty, fine.note], [KEINE_UST.id, 'hoch', null])
  })
  test('judged on the Ertragskonto the account guard left: moved to „Einnahmen“ with an Umsatzsteuerkonto it re-picked, nothing more; one it could not re-pick, both notes in that order', async () => {
    const moved = suggested(await classify(CLIENT, answer({ revenue_account_id: FREIE_DV.id, vat_account_id: UST_FREI.id })))
    assert.deepEqual([moved.suggestion.revenue_account_id, moved.suggestion.vat_account_id], [EINNAHMEN.id, UST_INLAND.id])
    const repicked = `${G7_FREIE_DV} Umsatzsteuerkonto „Umsatzsteuerfrei Inland“ → „Umsatzsteuer Inland“.`
    assert.equal(moved.note, repicked)
    // „Einnahmen“ links only the reverse-charge accounts: no account to re-pick at 20 %
    const lists = { ...LISTS, revenue_accounts: [{ ...EINNAHMEN, purchasetaxaccounts: [link(IG_LEISTUNGEN), link(DRITTLAND_LEISTUNGEN)] }, FREIE_DV, PRIVAT] }
    const kept = suggested(await classify(CLIENT, answer({ revenue_account_id: FREIE_DV.id }), { lists }))
    const vatNote = unofferedVatNote('Umsatzsteuer Inland', 'Einnahmen')
    assert.deepEqual([kept.suggestion.revenue_account_id, kept.suggestion.vat_account_id], [EINNAHMEN.id, UST_INLAND.id])
    assert.equal(kept.note, `${G7_FREIE_DV} · ${vatNote}`)
    assert.equal(kept.suggestion.reasoning, `${vatNote} ${G7_FREIE_DV} Kundenzahlung laut Zahlungstext.`)
  })
})

// ─── The request ─────────────────────────────────────────────────────────────

describe('the request — Opus 5.6, structured output, the refusal fallback, the cached system part', () => {
  test('model, max tokens, betas, fallbacks, low effort, the schema; no prefill, no sampling parameters', async () => {
    const { messages, calls } = standIn(ok())
    await classifyIncome(input(), {}, messages)
    const [{ body }] = calls
    assert.equal(body.model, 'claude-opus-5-6')
    assert.equal(INCOME_CLASSIFIER_MODEL, 'claude-opus-5-6')
    assert.equal(body.max_tokens, INCOME_CLASSIFIER_MAX_TOKENS)
    assert.deepEqual(body.betas, ['server-side-fallback-2026-07-01', 'structured-outputs-2025-12-15'])
    assert.equal(body.fallbacks, 'default')
    assert.equal(body.output_config.effort, 'low')
    assert.equal(body.output_config.format.type, 'json_schema')
    // the credit is the only message, the user's: no assistant prefill
    assert.deepEqual(body.messages, [{ role: 'user', content: incomeCreditPrompt(CLIENT) }])
    assert.ok(!('temperature' in body) && !('top_p' in body) && !('top_k' in body) && !('thinking' in body))
  })
  test('the system part: two blocks, each cached, the same for every credit — the owner and the year’s lists in the first, the past bookings last', async () => {
    const { messages, calls } = standIn(ok(), ok())
    await classifyIncome(input(CLIENT), {}, messages)
    await classifyIncome(input(NO_NUMBER), {}, messages)
    const [a, b] = calls.map(c => c.body)
    const [rules, examples] = incomeSystemBlocks({ lists: LISTS })
    assert.deepEqual(a.system, [
      { type: 'text', text: rules, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: examples, cache_control: { type: 'ephemeral' } },
    ])
    assert.ok(examples.startsWith('VERGANGENE EINNAHMEN-BUCHUNGEN') && !rules.includes('VERGANGENE EINNAHMEN-BUCHUNGEN (Muster'))
    assert.deepEqual(b.system, a.system)
    // A new booking among the examples changes the last block only
    const past: IncomeExampleBooking[] = [{ title: 'RN_202504901 - Muster Studio GmbH', amounts: [{ group: '1', costaccount: link(EINNAHMEN), purchasetaxaccount: link(UST_INLAND), tax_percent: '20.00' }] }]
    const withPast = incomeClassifierRequest({ ...input(CLIENT), examples: past })
    assert.deepEqual(withPast.system[0], a.system[0])
    assert.notDeepEqual(withPast.system[1], a.system[1])
    // as sent (the SDK's format carries a parse function of its own per request)
    assert.equal(JSON.stringify(b.output_config), JSON.stringify(a.output_config))
    assert.notDeepEqual(b.messages, a.messages)
    // the owner passed in goes into it
    const named = incomeClassifierRequest(input(), { ownerName: 'Erika Beispiel', ownVatin: 'ATU00000000' }).system.map(b => b.text).join('\n\n')
    assert.equal(named, incomeSystemPrompt({ lists: LISTS, ownerName: 'Erika Beispiel', ownVatin: 'ATU00000000' }))
  })
  test('the schema: every field required, nothing else; words as strings, never enums; the uncertainty per field described for the model', () => {
    type Prop = { type: string; description?: string; properties?: Record<string, Prop>; required?: string[]; additionalProperties?: boolean }
    const schema = incomeClassifierRequest(input()).output_config.format.schema as unknown as Prop
    assert.deepEqual([...(schema.required ?? [])].sort(), [
      'category', 'certainty', 'country', 'reasoning', 'revenue_account_id', 'skip', 'title', 'uncertain', 'vat_account_id', 'vat_percent', 'vatin',
    ])
    assert.equal(schema.additionalProperties, false)
    const p = schema.properties!
    assert.deepEqual(['revenue_account_id', 'vat_account_id', 'vat_percent'].map(f => p[f].type), ['number', 'number', 'number'])
    assert.deepEqual(['country', 'vatin', 'title', 'category', 'reasoning', 'certainty'].map(f => p[f].type), Array(6).fill('string'))
    assert.equal(p.skip.type, 'boolean')
    assert.equal(p.certainty.description, '"hoch" oder "niedrig"')
    assert.equal(p.category.description, 'Eines von: Dienstleistung, Produkt, Miete, Lizenz, Förderung, Sonstiges')
    assert.doesNotMatch(JSON.stringify(schema), /"enum"/)
    const u = p.uncertain
    assert.equal(u.type, 'object')
    assert.deepEqual([...(u.required ?? [])].sort(), ['account', 'vat'])
    assert.equal(u.additionalProperties, false)
    assert.deepEqual([u.properties!.account.type, u.properties!.vat.type], ['boolean', 'boolean'])
    assert.match(u.properties!.account.description ?? '', /^true, wenn du beim Ertragskonto unsicher bist/)
    assert.match(u.properties!.vat.description ?? '', /^true, wenn du beim USt-Konto oder beim USt-Satz unsicher bist/)
  })
  test('the caller’s timeout, retries and signal go to the SDK as its request options; without them none', async () => {
    const signal = new AbortController().signal
    const timed = standIn(ok())
    await classifyIncome(input(), { timeoutMs: 30_000, maxRetries: 1, signal }, timed.messages)
    assert.deepEqual(timed.calls.map(c => c.options), [{ timeout: 30_000, maxRetries: 1, signal }])
    const plain = standIn(ok())
    await classifyIncome(input(), {}, plain.messages)
    assert.deepEqual(plain.calls.map(c => c.options), [undefined])
  })
  test('D25: an answer that never matched the schema is asked once more within the call’s time, and the second answer used; not when the caller allows no retry', async () => {
    const signal = new AbortController().signal
    const missed: ReaderAnswer = { stop_reason: 'schema_enforcement_failed', content: [{ type: 'thinking' }] }
    const twice = standIn(missed, ok())
    const r = await classifyIncome(input(), { timeoutMs: 30_000, maxRetries: 1, signal }, twice.messages)
    assert.ok(!('error' in r), JSON.stringify(r))
    assert.deepEqual(r.answer, ANSWER)
    assert.equal(twice.calls.length, 2)
    assert.deepEqual(twice.calls[1].body, twice.calls[0].body)
    assert.deepEqual(twice.calls.map(c => c.options), [{ timeout: 30_000, maxRetries: 1, signal }, { timeout: 30_000, maxRetries: 0, signal }])
    const once = standIn(missed, ok())
    const failed = await classifyIncome(input(), { timeoutMs: 20_000, maxRetries: 0, signal }, once.messages)
    assert.ok('error' in failed)
    assert.equal(failed.error, 'KI-Vorschlag nicht lesbar — Antwort der KI passte nicht zum Format')
    assert.equal(once.calls.length, 1)
  })
})

// ─── Failures ────────────────────────────────────────────────────────────────

describe('failures — never a throw: the row’s message, no suggestion, „Nicht erkannt“', () => {
  test('refused by Claude and its fallback, cut off, ended otherwise, no JSON, not the schema: „KI-Vorschlag nicht lesbar“', async () => {
    const cases: [ReaderAnswer, string][] = [
      [{ stop_reason: 'refusal', content: [{ type: 'text', text: 'Das kann ich nicht einordnen.' }] }, 'KI-Vorschlag nicht lesbar — Claude hat die Einordnung abgelehnt'],
      [{ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"revenue_account_id": 381' }] }, 'KI-Vorschlag nicht lesbar — Antwort der KI abgeschnitten'],
      [{ stop_reason: 'pause_turn', content: [] }, 'KI-Vorschlag nicht lesbar — Antwort der KI unvollständig (pause_turn)'],
      // D25: an answer that never matched the schema (asked once more first: the same again)
      [{ stop_reason: 'schema_enforcement_failed', content: [{ type: 'thinking' }] }, 'KI-Vorschlag nicht lesbar — Antwort der KI passte nicht zum Format'],
      [{ stop_reason: null }, 'KI-Vorschlag nicht lesbar — Antwort der KI unvollständig (ohne Grund)'],
      [{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'kein JSON' }] }, 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
      [ok(null), 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
      [ok({ ...ANSWER, revenue_account_id: '38180' }), 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
      [ok({ ...ANSWER, uncertain: undefined }), 'KI-Vorschlag nicht lesbar — keine gültige Antwort der KI'],
    ]
    for (const [a, error] of cases) {
      assert.deepEqual(await classifyIncome(input(CLIENT), {}, standIn(a).messages), { error, status: 'unknown', note: null }, String(a.stop_reason))
      assert.throws(() => incomeAnswer(a), (e: unknown) => e instanceof IncomeClassifierError && (e as Error).message === error)
    }
  })
  test('an API error or a timeout: „KI-Vorschlag fehlgeschlagen“; once the signal aborted: the Analyse’s time is up', async t => {
    t.mock.method(console, 'error', () => {})
    const timedOut = await classifyIncome(input(), {}, standIn(new Anthropic.APIConnectionTimeoutError()).messages)
    assert.deepEqual(timedOut, { error: 'KI-Vorschlag fehlgeschlagen — Zeitüberschreitung', status: 'unknown', note: null })
    const overloaded = await classifyIncome(input(), {}, standIn(new Error('529 Overloaded')).messages)
    assert.deepEqual(overloaded, { error: 'KI-Vorschlag fehlgeschlagen — Claude ist gerade überlastet, später erneut fragen', status: 'unknown', note: null })
    const ctl = new AbortController()
    const pending = classifyIncome(input(), { signal: ctl.signal }, { create: () => new Promise<ReaderAnswer>(() => {}) })
    ctl.abort()
    assert.deepEqual(await pending, { error: CLASSIFIER_TIME_NOTE, status: 'unknown', note: null })
  })
  test('the row still asks what its bank text asks: the Mado question, the owner’s own account, the authority', async () => {
    const refused: ReaderAnswer = { stop_reason: 'refusal', content: [] }
    assert.equal((await classifyIncome(input(NO_NUMBER), {}, standIn(refused).messages)).note, NO_NUMBER_MADO_NOTE)
    assert.equal((await classifyIncome(input(OWN_BUSINESS), {}, standIn(refused).messages)).note, OWN_BUSINESS_CREDIT_NOTE)
    const fa = authorityMentionNoteOf(FA_CLIENT)
    assert.ok(fa)
    assert.equal((await classifyIncome(input(FA_CLIENT), {}, standIn(refused).messages)).note, `${fa} · ${NO_NUMBER_MADO_NOTE}`)
    assert.equal(unsuggestedIncomeNote(CLIENT), null)
  })
  test('without the year’s Ertragskonten nothing is asked', async () => {
    for (const lists of [{ ...LISTS, revenue_accounts: [] }, { ...LISTS, revenue_accounts: undefined }, null]) {
      const { messages, calls } = standIn(ok())
      assert.deepEqual(await classifyIncome(input(NO_NUMBER, { lists }), {}, messages), { error: INCOME_LISTS_MISSING, status: 'unknown', note: NO_NUMBER_MADO_NOTE })
      assert.equal(calls.length, 0)
    }
  })
  test('without ANTHROPIC_API_KEY nothing is sent: Claude is not set up', async () => {
    const saved = process.env.ANTHROPIC_API_KEY
    try {
      delete process.env.ANTHROPIC_API_KEY
      assert.deepEqual(await classifyIncome(input()), { error: INCOME_CLASSIFIER_MISSING, status: 'unknown', note: null })
      assert.equal(INCOME_CLASSIFIER_MISSING, 'Claude ist nicht eingerichtet (ANTHROPIC_API_KEY fehlt) — kein KI-Vorschlag')
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = saved
    }
  })
})

// ─── A good answer, checked ──────────────────────────────────────────────────

describe('classifyIncome — a good answer through Bookmatic’s checks in their order, always „Prüfen“', () => {
  test('a client’s payment on „Einnahmen“ at „hoch“: „Prüfen“ all the same; the answer kept as it came', async () => {
    const r = suggested(await classify(CLIENT))
    assert.equal(r.status, 'needs_review')
    assert.deepEqual(r.answer, ANSWER)
    assert.equal(r.note, null)
    assert.deepEqual(r.suggestion, {
      revenue_account_id: EINNAHMEN.id, vat_account_id: UST_INLAND.id, bank_account_id: 5002, vat_percent: 20, country: '', vatin: '',
      title: 'Muster Studio GmbH – Honorar Oktober', category: 'Dienstleistung', reasoning: 'Kundenzahlung laut Zahlungstext.',
      certainty: 'hoch', source: 'ai', uncertain: { account: false, vat: false }, revenue_checked: true,
    })
    // the same answer, checked again (a stored one): the same outcome
    assert.deepEqual(incomeOutcomeOf(r.answer, input(CLIENT)), { suggestion: r.suggestion, status: 'needs_review', note: null })
  })
  test('1 the account guard, 4 the authority, 6 the invoice-number question: the guard’s note leads the row’s, the later checks’ lead the reasoning', async () => {
    const fa = authorityMentionNoteOf(FA_CLIENT)!
    assert.ok(fa)
    const r = suggested(await classify(FA_CLIENT, answer({ revenue_account_id: FREIE_DV.id })))
    assert.equal(r.suggestion.revenue_account_id, EINNAHMEN.id)
    assert.equal(r.suggestion.certainty, 'niedrig')
    assert.equal(r.suggestion.reasoning, `${fa} ${G7_FREIE_DV} Kundenzahlung laut Zahlungstext.`)
    assert.equal(r.note, `${G7_FREIE_DV} · ${fa} · ${NO_NUMBER_MADO_NOTE}`)
    assert.equal(r.status, 'needs_review')
  })
  test('2 P2-10 before 5 the refund question: the payer a Buchungsregel names', async () => {
    const asked = refundQuestion(RECORDS, [RECORDS_RULE])!
    assert.ok(asked)
    const vatNote = unofferedVatNote('Vorsteuer Inland', 'Einnahmen')
    const r = suggested(await classify(RECORDS, answer({ vat_account_id: VST_INLAND.id }), { vendors: [RECORDS_RULE] }))
    assert.equal(r.suggestion.reasoning, `${asked} ${vatNote} Kundenzahlung laut Zahlungstext.`)
    assert.equal(r.note, `${vatNote} · ${asked} · ${NO_NUMBER_MADO_NOTE}`)
    // without the rule: no question
    assert.equal(suggested(await classify(RECORDS, answer())).note, NO_NUMBER_MADO_NOTE)
  })
  test('3 the owner’s own account: unsure, its note first in the reasoning; no Mado question', async () => {
    const r = suggested(await classify(OWN_BUSINESS, answer()))
    assert.equal(r.suggestion.certainty, 'niedrig')
    assert.equal(r.suggestion.reasoning, `${OWN_BUSINESS_CREDIT_NOTE} Kundenzahlung laut Zahlungstext.`)
    assert.equal(r.note, null)
    assert.equal(asksMadoQuestion(OWN_BUSINESS), false)
  })
  test('6 the invoice-number question makes it „niedrig“ whatever the account; one number asks nothing', async () => {
    const none = suggested(await classify(NO_NUMBER))
    assert.deepEqual([none.suggestion.certainty, none.note, none.suggestion.reasoning], ['niedrig', NO_NUMBER_MADO_NOTE, 'Kundenzahlung laut Zahlungstext.'])
    const two = suggested(await classify(TWO_NUMBERS))
    assert.deepEqual([two.suggestion.certainty, two.note], ['niedrig', severalNumbersNote(['202504901', '202504902'])])
    assert.equal(severalNumbersNote(['202504901', '202504902']), '⚠ Mehrere Rechnungsnummern im Buchungstext (202504901, 202504902) — Titel und Belege prüfen')
    assert.equal(suggested(await classify(CLIENT)).suggestion.certainty, 'hoch')
  })
  test('a Privateinlage guess stays on Privateinlagen, unsure (flagPrivateDepositGuess)', async () => {
    const r = suggested(await classify(CLIENT, answer({ revenue_account_id: PRIVAT.id, vat_account_id: KEINE_UST.id, vat_percent: 0 })))
    assert.deepEqual([r.suggestion.revenue_account_id, r.suggestion.vat_account_id, r.suggestion.certainty], [PRIVAT.id, KEINE_UST.id, 'niedrig'])
    assert.match(r.suggestion.reasoning, /^⚠ Als Privateinlage eingestuft/)
  })
  test('D25 review: the model that gave the answer — a refusal fallback’s own; none said: Opus 5.6', async () => {
    const fallback: ReaderAnswer = { ...ok(), model: 'claude-opus-5-5' }
    const r = await classifyIncome(input(), {}, standIn(fallback).messages)
    assert.ok(!('error' in r))
    assert.equal(r.model, 'claude-opus-5-5')
    const own = await classifyIncome(input(), {}, standIn(ok()).messages)
    assert.ok(!('error' in own))
    assert.equal(own.model, INCOME_CLASSIFIER_MODEL)
  })
  test('D25 review: the JSON from the last text block', async () => {
    const two: ReaderAnswer = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hier ist die Antwort:' }, { type: 'text', text: JSON.stringify(ANSWER) }] }
    assert.deepEqual(incomeAnswer(two), ANSWER)
  })
  test('skip: no suggestion, „Nicht erkannt“ — the row’s questions still asked', async () => {
    const r = await classify(NO_NUMBER, answer({ skip: true }))
    assert.deepEqual(r, { answer: answer({ skip: true }), model: 'claude-opus-5-6', suggestion: null, status: 'unknown', note: NO_NUMBER_MADO_NOTE })
  })
})

describe('per-field uncertainty — either field makes it „niedrig“, its note first; „hoch“ only as said', () => {
  test('the account, the VAT, both; neither at „hoch“', async () => {
    const cases: [Answer['uncertain'], string | null][] = [
      [{ account: true, vat: false }, '⚠ KI unsicher beim Ertragskonto — bitte prüfen.'],
      [{ account: false, vat: true }, '⚠ KI unsicher bei der Umsatzsteuer (Konto oder Satz) — bitte prüfen.'],
      [{ account: true, vat: true }, '⚠ KI unsicher beim Ertragskonto und bei der Umsatzsteuer (Konto oder Satz) — bitte prüfen.'],
      [{ account: false, vat: false }, null],
    ]
    for (const [uncertain, note] of cases) {
      assert.equal(uncertainNote(uncertain), note)
      const r = suggested(await classify(CLIENT, answer({ uncertain })))
      assert.deepEqual(r.suggestion.uncertain, uncertain)
      assert.equal(r.suggestion.certainty, note ? 'niedrig' : 'hoch', JSON.stringify(uncertain))
      assert.equal(r.suggestion.reasoning, note ? `${note} Kundenzahlung laut Zahlungstext.` : 'Kundenzahlung laut Zahlungstext.')
      // the model's own unsureness is in the reasoning, not the row's note
      assert.equal(r.note, null)
    }
  })
  test('„hoch“ in any case; „niedrig“ or any other word is „niedrig“', async () => {
    for (const [certainty, expected] of [['hoch', 'hoch'], [' Hoch ', 'hoch'], ['niedrig', 'niedrig'], ['mittel', 'niedrig'], ['', 'niedrig']]) {
      assert.equal(suggested(await classify(CLIENT, answer({ certainty }))).suggestion.certainty, expected, certainty)
    }
  })
})

describe('incomeSuggestionOf — the answer read as bookamat books it (a stored answer too)', () => {
  const read = (over: Record<string, unknown>, tx: EasybankTransaction = CLIENT, lists: BookamatAccounts | null = LISTS) =>
    incomeSuggestionOf({ ...ANSWER, ...over }, tx, lists)!
  test('the country as bookamat reads it; the client’s UID, never the owner’s; the title at most 50 characters, else the payer; the category', () => {
    assert.equal(read({ country: ' uk ' }).country, 'GB')
    assert.equal(read({ vatin: TEST_OWNER.vatin }).vatin, '')
    assert.equal(read({ vatin: 'ATU' }).vatin, '')
    assert.equal(read({ vatin: 'DE123456789' }).vatin, 'DE123456789')
    assert.equal(read({ title: 'x'.repeat(60) }).title, 'x'.repeat(50))
    assert.equal(read({ title: '  ' }).title, 'Muster Studio GmbH')
    assert.equal(read({ category: '' }).category, 'Dienstleistung')
    assert.equal(read({ vat_percent: 4.9 }).vat_percent, 4.9)
  })
  test('the Zahlungsmittelkonto is the statement’s own (by its IBAN), never the model’s; else the one named after the bank', () => {
    assert.equal(read({}).bank_account_id, 5002)
    assert.equal(read({}, CLIENT, { ...LISTS, bank_accounts: [{ id: 7, name: 'Easybank Geschäftskonto' }] }).bank_account_id, 7)
    assert.equal(read({}, CLIENT, { ...LISTS, bank_accounts: [] }).bank_account_id, 0)
  })
  test('read field by field, never cast: string ids and rates, an id that is no whole number is none, no rate is 20, no uncertainty is none', () => {
    const r = read({ revenue_account_id: ' 38180 ', vat_account_id: 8101.5, vat_percent: '4,9 %', uncertain: undefined, certainty: 'hoch' })
    assert.deepEqual([r.revenue_account_id, r.vat_account_id, r.vat_percent, r.uncertain, r.certainty], [38180, 0, 4.9, { account: false, vat: false }, 'hoch'])
    assert.equal(read({ vat_percent: undefined }).vat_percent, 20)
    assert.equal(read({ skip: 'true' }).source, 'ai')
    assert.equal(incomeSuggestionOf({ ...ANSWER, skip: true }, CLIENT, LISTS), null)
  })
})

describe('invoiceNumberQuestion — none asks whether it is a Mado invoice; several are named', () => {
  test('none: the Mado question; one: nothing; several: all of them', () => {
    assert.deepEqual(invoiceNumberQuestion(NO_NUMBER), { note: NO_NUMBER_MADO_NOTE, unsure: true })
    assert.deepEqual(invoiceNumberQuestion(CLIENT), { note: null, unsure: false })
    assert.deepEqual(invoiceNumberQuestion(TWO_NUMBERS), { note: severalNumbersNote(['202504901', '202504902']), unsure: true })
    assert.deepEqual(invoiceNumberQuestion(TWO_NUMBERS, ['202504901']), { note: null, unsure: false })
    assert.equal(NO_NUMBER_MADO_NOTE, '⚠ Keine Rechnungsnummer im Buchungstext — eine Mado-Rechnung? Dann in Mado als bezahlt erfassen und hier nicht buchen.')
  })
  test('never for the owner’s own credits, nor the bank’s own interest posting; a client’s „Verzugszinsen“ is asked', () => {
    assert.equal(asksMadoQuestion(OWN_BUSINESS), false)
    assert.equal(asksMadoQuestion(credit('Habenzinsen 3. Quartal 2026 VD/900003002')), false)
    assert.equal(asksMadoQuestion(credit(`${CREDIT}|BKAUATWWXXX ${AT} Muster GmbH|inkl. Verzugszinsen`)), true)
  })
})

// Bookmatic's own expected outcomes of its chain (lib/__tests__/fixed-rules-wiring.test.ts
// analysedIncome, drive-invoices.test.ts, matcher.test.ts), run through the port: the same, but
// for the Drive note (Mado searches none) and the several-numbers note's wording
describe('Bookmatic’s expected outcomes, through the port', () => {
  const linked = (...accounts: { id: number; name: string }[]) => accounts.map(link)
  const B_EINNAHMEN = { id: 38180, name: 'Einnahmen', purchasetaxaccounts: linked(UST_INLAND, KEINE_UST) }
  const B_FREIE_DV = { id: 38181, name: 'Einnahmen aus freien Dienstverträgen', purchasetaxaccounts: linked(UST_INLAND, KEINE_UST) }
  const B_ANLAGEN = { id: 38182, name: 'Verkauf/Entnahme von Anlagen', purchasetaxaccounts: linked(UST_INLAND, KEINE_UST) }
  const B_SONSTIGE = { id: 38183, name: 'Sonstige Einnahmen', purchasetaxaccounts: linked(UST_INLAND, KEINE_UST) }
  const B_FA_REFUND = { id: 38184, name: 'Vom Finanzamt erstattete Umsatzsteuer', purchasetaxaccounts: linked(KEINE_UST) }
  const B_ZINSEN = { id: 38185, name: 'Zinsen und ähnliche Erträge', purchasetaxaccounts: linked(KEINE_UST) }
  const B_PRIVAT = { id: 38187, name: 'Privateinlagen (allgemein)', purchasetaxaccounts: linked(KEINE_UST) }
  const B_LISTS: BookamatAccounts = {
    cost_accounts: [], bank_accounts: BANK, purchasetax_accounts: [UST_INLAND, KEINE_UST, VST_INLAND, KEINE_VST],
    revenue_accounts: [B_EINNAHMEN, B_FREIE_DV, B_ANLAGEN, B_SONSTIGE, B_FA_REFUND, B_ZINSEN, B_PRIVAT],
  }
  const CLIENT_IBAN = 'AT000000000000000006'
  const instant = (stamp: string, rest: string) => `${firstLine('Gutschrift Echtzeitüberweisung', stamp)}|${rest}`
  const CLIENT_CREDIT = credit(instant('FE/900002044', `BKAUATWWXXX ${CLIENT_IBAN} Muster Studio GmbH|RN-202603960`), '120,00')
  const OWN_CREDIT_WITH_INVOICE = credit(instant('FE/900002045', `NTSBDEB1XXX ${DE} ${TEST_OWNER.name}|RN-202604939`))
  const INTEREST_CREDIT = credit('Habenzinsen 3. Quartal 2026                  VD/900002046', '3,12')
  const CLIENT_FA_TEXT = credit(instant('FE/900002051', `BKAUATWWXXX ${CLIENT_IBAN} Muster GmbH|Workshop Finanzamt Wien`), '450,00')
  const CLIENT_NO_NUMBER = credit(instant('FE/900002052', `BKAUATWWXXX ${CLIENT_IBAN} Muster GmbH|Projekt Juli`), '480,00')
  const CLIENT_TWO_NUMBERS = credit(instant('FE/900002053', `BKAUATWWXXX ${CLIENT_IBAN} Muster GmbH|RN 202501901 und RN 202501902`), '2.400,00')
  const OWN_BUSINESS_NO_NUMBER = credit(instant('FE/900002054', `BAWAATWWXXX ${TEST_OWNER.businessIbans[0]} ${TEST_OWNER.name}|Umbuchung`), '500,00')
  // What Bookmatic's classifyIncomeTransaction returned: no source, at „hoch“
  const modelAnswer = (over: Partial<AiIncomeSuggestion> = {}): AiIncomeSuggestion => ({
    revenue_account_id: B_FREIE_DV.id, vat_account_id: UST_INLAND.id, bank_account_id: 5002, vat_percent: 20,
    country: '', vatin: '', title: 'RN_202603960 - Muster Studio GmbH', category: 'Dienstleistung',
    reasoning: 'Laut Zahlungstext.', certainty: 'hoch', ...over,
  })
  // Bookmatic's analysedIncome(tx, answer, null, vendors): its ai_suggested and match_note
  function analysed(tx: EasybankTransaction, a: AiIncomeSuggestion, vendors?: readonly RuleKeywords[]): { ai_suggested: AiIncomeSuggestion; match_note: string | null }
  function analysed(tx: EasybankTransaction, a: null, vendors?: readonly RuleKeywords[]): { ai_suggested: undefined; match_note: string | null }
  function analysed(tx: EasybankTransaction, a: AiIncomeSuggestion | null, vendors: readonly RuleKeywords[] = []) {
    if (!a) return { ai_suggested: undefined, match_note: unsuggestedIncomeNote(tx, vendors) }
    const g = guardIncomeSuggestion(a, { tx, lists: B_LISTS, vendors })
    return { ai_suggested: g.suggestion, match_note: g.note }
  }
  const G7 = revenueCorrectedNote(B_FREIE_DV.name)

  test('„Einnahmen aus freien Dienstverträgen“ at „hoch“ → „Einnahmen“, „niedrig“, the note first; „Einnahmen“ stays as it is', () => {
    assert.deepEqual(analysed(CLIENT_CREDIT, modelAnswer()), {
      ai_suggested: { ...modelAnswer(), source: 'ai', revenue_account_id: B_EINNAHMEN.id, vat_account_id: UST_INLAND.id, certainty: 'niedrig', reasoning: `${G7} Laut Zahlungstext.`, revenue_checked: true },
      match_note: G7,
    })
    const einnahmen = modelAnswer({ revenue_account_id: B_EINNAHMEN.id })
    assert.deepEqual(analysed(CLIENT_CREDIT, einnahmen), { ai_suggested: { ...einnahmen, source: 'ai', revenue_checked: true }, match_note: null })
  })
  test('interest the bank text names, an asset’s sale, „Sonstige Einnahmen“, the Finanzamt’s refund account: kept and asked', () => {
    const cases: [EasybankTransaction, { id: number; name: string }, string][] = [
      [INTEREST_CREDIT, B_ZINSEN, interestRevenueNote(B_ZINSEN.name)],
      [CLIENT_CREDIT, B_ANLAGEN, assetSaleRevenueNote(B_ANLAGEN.name)],
      [CLIENT_CREDIT, B_SONSTIGE, otherRevenueNote(B_SONSTIGE.name)],
      [CLIENT_CREDIT, B_FA_REFUND, finanzamtRevenueNote(B_FA_REFUND.name)],
    ]
    for (const [tx, account, note] of cases) {
      const a = modelAnswer({ revenue_account_id: account.id, vat_account_id: KEINE_UST.id, vat_percent: 0 })
      assert.deepEqual(analysed(tx, a), { ai_suggested: { ...a, source: 'ai', certainty: 'niedrig', reasoning: `${note} Laut Zahlungstext.`, revenue_checked: true }, match_note: note }, account.name)
    }
  })
  test('a Privateinlage guess stays, unsure; from the owner’s private account with an invoice number: moved and still asked', () => {
    const a = modelAnswer({ revenue_account_id: B_PRIVAT.id, vat_account_id: KEINE_UST.id, vat_percent: 0 })
    assert.deepEqual(analysed(CLIENT_CREDIT, a), { ai_suggested: { ...a, source: 'ai', certainty: 'niedrig', reasoning: `${PRIVATE_DEPOSIT_GUESS_NOTE} Laut Zahlungstext.`, revenue_checked: true }, match_note: null })
    const own = analysed(OWN_CREDIT_WITH_INVOICE, modelAnswer())
    assert.deepEqual([own.ai_suggested.revenue_account_id, own.ai_suggested.certainty], [B_EINNAHMEN.id, 'niedrig'])
    assert.equal(own.ai_suggested.reasoning, `${ownCreditInvoiceNote('RN-202604939')} ${G7} Laut Zahlungstext.`)
    assert.equal(own.match_note, G7)
    assert.equal(analysed(OWN_CREDIT_WITH_INVOICE, null).match_note, ownCreditInvoiceNote('RN-202604939'))
  })
  test('a client’s purpose naming the Finanzamt: the question first in the reasoning, after the guard’s note on the row, the Mado question last', () => {
    const note = authorityMentionNoteOf(CLIENT_FA_TEXT)
    assert.equal(note, '⚠ Der Text nennt das Finanzamt, gezahlt hat aber „Muster GmbH“ — Kundenzahlung (dann Einnahme) oder Erstattung vom Finanzamt (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.')
    const a = modelAnswer({ revenue_account_id: B_EINNAHMEN.id })
    assert.deepEqual(analysed(CLIENT_FA_TEXT, a), { ai_suggested: { ...a, source: 'ai', revenue_checked: true, certainty: 'niedrig', reasoning: `${note} Laut Zahlungstext.` }, match_note: `${note} · ${NO_NUMBER_MADO_NOTE}` })
    const moved = analysed(CLIENT_FA_TEXT, modelAnswer())
    assert.equal(moved.ai_suggested.reasoning, `${note} ${G7} Laut Zahlungstext.`)
    assert.equal(moved.match_note, `${G7} · ${note} · ${NO_NUMBER_MADO_NOTE}`)
    assert.equal(analysed(CLIENT_FA_TEXT, null).match_note, `${note} · ${NO_NUMBER_MADO_NOTE}`)
  })
  test('a client whose purpose holds a Buchungsregel’s keyword: the refund question first in the reasoning, after the guard’s note on the row', () => {
    const tx = credit(instant('FE/900002055', `BKAUATWWXXX ${CLIENT_IBAN} Agentur X GmbH|Honorar Jingle Musternet Kampagne`), '450,00')
    const vendors: RuleKeywords[] = [{ name: 'Musternet Internet Studio', match_strings: ['MUSTERNET'], active: true }]
    const note = refundQuestion(tx, vendors)
    assert.equal(note, textRuleQuestionNote('MUSTERNET', 'Musternet Internet Studio', 'Agentur X GmbH'))
    const a = modelAnswer({ revenue_account_id: B_EINNAHMEN.id })
    assert.deepEqual(analysed(tx, a, vendors), { ai_suggested: { ...a, source: 'ai', revenue_checked: true, certainty: 'niedrig', reasoning: `${note} Laut Zahlungstext.` }, match_note: `${note} · ${NO_NUMBER_MADO_NOTE}` })
    assert.equal(analysed(tx, modelAnswer(), vendors).match_note, `${G7} · ${note} · ${NO_NUMBER_MADO_NOTE}`)
    const noRules = analysed(tx, a)
    assert.deepEqual([noRules.ai_suggested.reasoning, noRules.match_note], ['Laut Zahlungstext.', NO_NUMBER_MADO_NOTE])
  })
  test('no invoice number: „niedrig“ whatever the account, the Mado question on the row, with a suggestion or without; not for interest or the owner’s own accounts', () => {
    const a = modelAnswer({ revenue_account_id: B_EINNAHMEN.id, title: 'Muster GmbH – Projekt Juli' })
    assert.deepEqual(analysed(CLIENT_NO_NUMBER, a), { ai_suggested: { ...a, source: 'ai', revenue_checked: true, certainty: 'niedrig' }, match_note: NO_NUMBER_MADO_NOTE })
    const other = analysed(CLIENT_NO_NUMBER, modelAnswer({ revenue_account_id: B_SONSTIGE.id, vat_account_id: KEINE_UST.id, vat_percent: 0 }))
    assert.deepEqual([other.ai_suggested.certainty, other.match_note], ['niedrig', `${otherRevenueNote(B_SONSTIGE.name)} · ${NO_NUMBER_MADO_NOTE}`])
    assert.equal(analysed(CLIENT_NO_NUMBER, null).match_note, NO_NUMBER_MADO_NOTE)
    assert.equal(analysed(INTEREST_CREDIT, modelAnswer({ revenue_account_id: B_ZINSEN.id, vat_account_id: KEINE_UST.id, vat_percent: 0 })).match_note, interestRevenueNote(B_ZINSEN.name))
    assert.equal(analysed(OWN_BUSINESS_NO_NUMBER, null).match_note, OWN_BUSINESS_CREDIT_NOTE)
  })
  test('with its number the model’s certainty is kept; two numbers: „niedrig“, the note naming both (Mado’s wording)', () => {
    const a = modelAnswer({ revenue_account_id: B_EINNAHMEN.id })
    assert.deepEqual(analysed(CLIENT_CREDIT, a).ai_suggested, { ...a, source: 'ai', revenue_checked: true })
    assert.equal(analysed(CLIENT_CREDIT, modelAnswer({ revenue_account_id: B_EINNAHMEN.id, certainty: 'niedrig' })).ai_suggested.certainty, 'niedrig')
    const two = analysed(CLIENT_TWO_NUMBERS, a)
    assert.deepEqual([two.ai_suggested.certainty, two.match_note], ['niedrig', severalNumbersNote(['202501901', '202501902'])])
  })
  test('asksMadoQuestion / invoiceNumberQuestion (drive-invoices.test.ts, matcher.test.ts)', () => {
    const c = (reference: string, counterparty: string) => ({ reference, counterparty, raw: null })
    const asked = [
      c('Gutschrift Echtzeitüberweisung FE/900002059|BKAUATWWXXX AT000000000000000006 Muster GmbH|Projekt Juli', 'Projekt Juli'),
      ...['Rechnung Oktober', 'RE 2026-15', 'Rg 1070 Wien'].map(p => c(`Gutschrift|BKAUATWWXXX AT000000000000000006 Acme|${p}`, p)),
      c('Gutschrift Echtzeitüberweisung FE/900002061|BKAUATWWXXX AT000000000000000006 Interest Media GmbH|Honorar Juli', 'Honorar Juli'),
      c('Gutschrift Echtzeitüberweisung FE/900002062|BKAUATWWXXX AT000000000000000006 Muster GmbH|Honorar Juli inkl. Verzugszinsen', 'Honorar Juli inkl. Verzugszinsen'),
      c('Gutschrift Echtzeitüberweisung FE/900002063|BKAUATWWXXX AT000000000000000006 Acme|Workshop Zinsen und Kredite', 'Workshop Zinsen und Kredite'),
    ]
    for (const tx of asked) {
      assert.equal(asksMadoQuestion(tx), true, tx.reference)
      assert.deepEqual(invoiceNumberQuestion(tx), { note: NO_NUMBER_MADO_NOTE, unsure: true }, tx.reference)
    }
    const notAsked = [
      c('Gutschrift|BKAUATWWXXX AT000000000000000006 Muster GmbH|Rechnung Nr. 202501901', 'Rechnung Nr. 202501901'),
      c('Habenzinsen 3. Quartal 2026 VD/900002060', 'Habenzinsen 3. Quartal 2026'),
      c('Zinsgutschrift Festgeld VD/900002064', 'Zinsgutschrift Festgeld'),
      c(`Gutschrift|NTSBDEB1XXX ${DE} ${TEST_OWNER.name}|Zinsen Sparbuch`, 'Zinsen Sparbuch'),
      c('Gutschrift|BKAUATWWXXX AT000000000000000006 Muster GmbH|Privateinlage', 'Privateinlage'),
      c(`Gutschrift|NTSBDEB1XXX ${DE} ${TEST_OWNER.name}`, TEST_OWNER.name),
      c(`Gutschrift|NTSBDEB1XXX ${DE} ${TEST_OWNER.name} e.U.|Umbuchung`, 'Umbuchung'),
    ]
    for (const tx of notAsked) {
      assert.equal(asksMadoQuestion(tx), false, tx.reference)
      assert.deepEqual(invoiceNumberQuestion(tx), { note: null, unsure: false }, tx.reference)
    }
    const two = c('Gutschrift|BKAUATWWXXX AT000000000000000006 Acme|RN 202501901 RN 202501902', 'RN 202501901 RN 202501902')
    assert.deepEqual(invoiceNumberQuestion(two), { note: severalNumbersNote(['202501901', '202501902']), unsure: true })
    const three = credit(instant('FE/900002086', 'BKAUATWWXXX AT000000000000000001 Netzcom GmbH|RN 202501901, 202501902 und 202501903'), '2.400,00')
    assert.deepEqual(invoiceNumberQuestion(three), { note: severalNumbersNote(['202501901', '202501902', '202501903']), unsure: true })
  })
})

describe('formatPastIncomeExamples — Bookmatic’s income examples (lib/__tests__/classifier-prompt.test.ts)', () => {
  const booking = (title: string, groups: (string | number | undefined)[], pt?: { id: number; name: string }): IncomeExampleBooking => ({
    title, amounts: groups.map(group => ({ group, costaccount: { id: 701, name: 'Muster-Lizenzkosten' }, purchasetaxaccount: pt, tax_percent: '20.00' })),
  })
  const bookings = [
    booking('Muster Software – Mai 2026', ['2']),
    booking('RN_202504901 - Testkunde Nord GmbH', ['1'], { id: 6588, name: 'Umsatzsteuer Inland' }),
    booking('Muster Hosting + Spesen', ['2', 2]),
    booking('Gemischt', ['2', '1']),
    booking('Ohne Gruppe', [undefined]),
  ]
  test('income bookings only; nothing left says so', () => {
    const out = formatPastIncomeExamples(bookings)
    assert.match(out, /Testkunde Nord/)
    assert.doesNotMatch(out, /Muster Software|Muster Hosting|Gemischt|Ohne Gruppe/)
    assert.equal(formatPastIncomeExamples([bookings[0]]), '(keine Vergangenheitsbuchungen verfügbar)')
  })
  test('across years: without the lists as given; with them by the year set’s ids, `?` where it has none', () => {
    const client: IncomeExampleBooking = {
      title: 'RN_202512960 - Example Client GmbH', country: 'DE',
      amounts: [{ group: '1', costaccount: { id: 702, name: 'Einnahmen' }, purchasetaxaccount: { id: 6588, name: 'Umsatzsteuer Inland' }, tax_percent: '20.00' }],
    }
    const TAX27 = [{ id: 106588, name: 'Umsatzsteuer Inland', group: '1' }]
    assert.equal(formatPastIncomeExamples([client]),
      '- "RN_202512960 - Example Client GmbH" → Ertragskonto: 702 (Einnahmen), USt: 6588 (Umsatzsteuer Inland), 20.00% Steuer, Land: DE')
    assert.equal(formatPastIncomeExamples([client], { revenue: [{ id: 100702, name: 'Einnahmen' }], tax: TAX27 }),
      '- "RN_202512960 - Example Client GmbH" → Ertragskonto: 100702 (Einnahmen), USt: 106588 (Umsatzsteuer Inland), 20.00% Steuer, Land: DE')
    assert.equal(formatPastIncomeExamples([client], { revenue: [{ id: 702, name: 'Miete' }], tax: [] }),
      '- "RN_202512960 - Example Client GmbH" → Ertragskonto: ? (Einnahmen), USt: 6588 (Umsatzsteuer Inland), 20.00% Steuer, Land: DE')
    // a line without an Umsatzsteuerkonto names none
    assert.equal(formatPastIncomeExamples([booking('Ohne Konto', ['1'])]), '- "Ohne Konto" → Ertragskonto: 701 (Muster-Lizenzkosten), USt: — (keins), 20.00% Steuer')
    // at most ten
    assert.equal(formatPastIncomeExamples(Array.from({ length: 12 }, (_, k) => booking(`B${k}`, ['1']))).split('\n').length, 10)
  })
})

describe('the parts', () => {
  test('lib/expenses/income-guards.ts is pure: no SDK, no zod, no env variable — a stored answer is checked again on the page too', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'income-guards.ts'), 'utf8')
    const imports = Array.from(src.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*['"]([^'"]+)['"]/g)).map(m => m[1])
    assert.ok(imports.every(i => i.startsWith('./')), imports.join(', '))
    assert.doesNotMatch(src, /process\.env|@anthropic-ai|zod/)
  })
})

describe('the year’s lists and the examples are only read, never changed: classifyLine reuses them between asks', () => {
  const deepFreeze = <T>(v: T): T => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      Object.freeze(v)
      for (const x of Object.values(v)) deepFreeze(x)
    }
    return v
  }
  test('frozen, they give the same classification — a client’s payment, the Finanzamt in its purpose, a Vorsteuerkonto Claude picked', async () => {
    const past: IncomeExampleBooking[] = [{ title: 'RN_202504901 - Muster Studio GmbH', country: 'DE', amounts: [{ group: '1', costaccount: link(EINNAHMEN), purchasetaxaccount: link(UST_INLAND), tax_percent: '20.00' }] }]
    const shared = () => structuredClone({ lists: LISTS, examples: past })
    const cases: [EasybankTransaction, unknown][] = [[CLIENT, ANSWER], [FA_CLIENT, ANSWER], [NO_NUMBER, answer({ revenue_account_id: SONSTIGE.id, vat_account_id: VST_INLAND.id })]]
    for (const [tx, a] of cases) {
      const frozen = await classifyIncome(input(tx, deepFreeze(shared())), {}, standIn(ok(a)).messages)
      assert.deepEqual(frozen, await classifyIncome(input(tx, shared()), {}, standIn(ok(a)).messages))
      assert.ok(!('error' in frozen), JSON.stringify(frozen))
    }
  })
})
