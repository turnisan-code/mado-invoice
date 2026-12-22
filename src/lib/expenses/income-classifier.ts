// The income classifier of PR 9c: Claude Opus 5.6 reads a credit that pays no Mado invoice (the
// „Einnahmen“ tab decides that) and proposes its Ertragskonto, Umsatzsteuerkonto, rate, country,
// the client's UID and a title. Ported from Bookmatic's lib/income-classifier.ts (origin/main
// 07a0818: classifyIncomeTransaction and its prompt, with PR 105's made-up example).
//
// What changed on the way:
// - the fix of Bookmatic's audit P2-10: the prompt offers only Ertragskonten, each with the
//   Umsatzsteuerkonten bookamat links to it (sales side), never a Vorsteuerkonto; an answer
//   whose Umsatzsteuerkonto was not offered with its Ertragskonto is unsure
//   (lib/expenses/income-guards.ts);
// - Haiku's free-text JSON (a prefilled „{“, temperature 0, one retry) is a structured output of
//   Opus 5.6 at low effort (its thinking cannot be turned off), with Anthropic's server-side
//   refusal fallback (`fallbacks: 'default'`), as the PDF reader (lib/expenses/pdf-reader.ts);
// - the system part is two blocks, each cached (`cache_control`, ephemeral): the rules with the
//   year's lists, the same for every credit until the owner changes an account; then the past
//   bookings, last, which every new booking changes — so a new booking rewrites only that block's
//   cache. The credit is the user message;
// - the owner's name and UID come from Einstellungen (or are passed in), never written here; the
//   statement's own IBAN is not among the CSV fields (lib/expenses/own-transfer.ts
//   promptCsvFields); no Drive invoice text (Mado searches none for such a credit);
// - the answer says, field by field, where the model is unsure (`uncertain`): either makes the
//   suggestion „niedrig“;
// - the answer goes through Bookmatic's checks (lib/expenses/income-guards.ts), and a failure is
//   a German row message, never a throw.
// Server only: the key is ANTHROPIC_API_KEY.
import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import * as z from 'zod/v4'
import type { EasybankTransaction } from './types'
import { answerText, withSchemaRetry, SCHEMA_FAILED, SCHEMA_FAILED_TEXT, type AiCallOptions } from './ai-call'
import { FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA, type ReaderAnswer } from './pdf-reader'
import { pdfReaderConfigured } from './reader-config'
import { OWNER_NAME, promptCsvFields } from './own-transfer'
import { OWN_VATIN } from './vatin'
import { cleanCounterparty } from './invoice-parsing'
import { CLASSIFIER_TIME_NOTE } from './receipt-match'
import {
  incomeExampleLines, incomeOutcomeOf, offeredRevenueAccounts, taughtIncomeExamples, unsuggestedIncomeNote,
  type IncomeContext, type IncomeExampleBooking, type IncomeLists, type IncomeOutcome,
} from './income-guards'

export type { IncomeContext, IncomeExampleBooking, IncomeLists, IncomeOutcome, IncomeSuggestion } from './income-guards'
export { pdfReaderConfigured }

export const INCOME_CLASSIFIER_MODEL = 'claude-opus-5-6'
// Thinking at low effort and the small answer; what is not used is not billed
export const INCOME_CLASSIFIER_MAX_TOKENS = 8192

// The categories the prompt names
export const INCOME_CATEGORIES = ['Dienstleistung', 'Produkt', 'Miete', 'Lizenz', 'Förderung', 'Sonstiges'] as const

// The answer's shape, as the API holds Claude to it. Words are strings, not enums: an answer of
// „Hoch“ or „Honorar“ must not make the whole answer unreadable (incomeSuggestionOf reads them).
export const INCOME_ANSWER = z.object({
  revenue_account_id: z.number(),
  vat_account_id: z.number(),
  vat_percent: z.number(),
  country: z.string().describe('"" für Österreich, sonst der ISO-Ländercode des Kunden'),
  vatin: z.string(),
  title: z.string(),
  category: z.string().describe(`Eines von: ${INCOME_CATEGORIES.join(', ')}`),
  reasoning: z.string(),
  certainty: z.string().describe('"hoch" oder "niedrig"'),
  uncertain: z.object({
    account: z.boolean().describe('true, wenn du beim Ertragskonto unsicher bist (mehrere Konten gleichermaßen plausibel, Art der Einnahme unklar), sonst false'),
    vat: z.boolean().describe('true, wenn du beim USt-Konto oder beim USt-Satz unsicher bist (Kundenland, UID oder Steuersatz unklar), sonst false'),
  }),
  skip: z.boolean(),
})
export type IncomeAnswer = z.infer<typeof INCOME_ANSWER>

// ─── The prompt ──────────────────────────────────────────────────────────────

// What the system part is built from: the year's lists, the past bookings (null: they could not
// be read), the owner's name and UID (default: Einstellungen, lib/expenses/owner.ts)
export type IncomePromptOptions = {
  lists: IncomeLists | null | undefined
  examples?: readonly IncomeExampleBooking[] | null
  ownerName?: string
  ownVatin?: string
}

// P2-10: each Ertragskonto with the Umsatzsteuerkonten offered with it (offeredRevenueAccounts)
export function incomeAccountList(lists: IncomeLists | null | undefined): string {
  const offered = offeredRevenueAccounts(lists)
  if (!offered.length) return '  (keine)'
  return offered
    .map(o => `  ${o.account.id}: ${o.account.name}\n    USt-Konten: ${o.taxAccounts.length ? o.taxAccounts.map(a => `${a.id}: ${a.name}`).join('; ') : '(keine)'}`)
    .join('\n')
}

// The lists a credit's past bookings are taught with: the year set's (incomeExamplesBlock)
const incomeExampleLists = (lists: IncomeLists | null | undefined) =>
  ({ revenue: lists?.revenue_accounts ?? [], tax: lists?.purchasetax_accounts ?? [] })

// The past bookings a credit's prompt teaches (incomeExamplesBlock prints exactly these), in the
// order read
const incomeExamplesOf = (o: Pick<IncomePromptOptions, 'lists' | 'examples'>): IncomeExampleBooking[] =>
  taughtIncomeExamples(o.examples ?? [], incomeExampleLists(o.lists))

// The past income bookings as the last system block (they change with every new booking)
export function incomeExamplesBlock(o: IncomePromptOptions): string {
  const examples = o.examples === null
    ? '(Buchungshistorie nicht abrufbar)'
    : incomeExampleLines(incomeExamplesOf(o), incomeExampleLists(o.lists))
  return `VERGANGENE EINNAHMEN-BUCHUNGEN (Muster zum Lernen):
${examples}`
}

/**
 * The system part, two blocks: Bookmatic's rules, the year's Ertragskonten with their
 * Umsatzsteuerkonten, the tax rules, the choice of the Ertragskonto and the answer's fields; then
 * the past income bookings (incomeExamplesBlock). The same for every credit of an Analyse, so both
 * are cached, the examples last. The owner's name (an own transfer) and UID (never the client's)
 * are those of Einstellungen unless given; without a UID the line names none.
 */
export function incomeSystemBlocks(o: IncomePromptOptions): [string, string] {
  return [incomeRulesBlock(o), incomeExamplesBlock(o)]
}

// The system part as the model reads it: its blocks one after the other
export const incomeSystemPrompt = (o: IncomePromptOptions): string => incomeSystemBlocks(o).join('\n\n')

function incomeRulesBlock(o: IncomePromptOptions): string {
  const ownerName = (o.ownerName ?? OWNER_NAME).trim()
  const ownVatin = (o.ownVatin ?? OWN_VATIN).trim()
  return `Du bist ein österreichischer Steuerberater-Assistent. Lies die vollständigen Bankdaten der Transaktion sorgfältig durch und leite daraus ab, was diese Einnahme ist — bevor du klassifizierst. Die Transaktion folgt als eigene Nachricht.

SCHRITT 1 — LIES DEN BUCHUNGSTEXT UND LEITE AB:
Analysiere den Buchungstext und alle CSV-Felder. Erkenne z.B.:
- Eine FE/XXXXXX-Nummer ALLEIN ist KEIN Privateinlage-Marker — easybank vergibt FE-Referenzen auch für normale Kundenzahlungen (z.B. "RN-202605943 FE/900001008 ... Testkunde Nord GmbH" ist eine echte Einnahme!)
- "Privateinlage", "Private Einzahlung", "Eigeneinlage" ODER Auftraggeber = Kontoinhaber (${ownerName ? `${ownerName} überweist an sich selbst` : 'der Inhaber des Kontos überweist an sich selbst'}) → FIXE BUCHUNGSREGEL: revenue_account_id = Konto namens "Privateinlagen (allgemein)", vat_account_id = Konto namens "Keine Umsatzsteuer", vat_percent = 0, title = "Privateinlage MM/JJJJ", skip: false
- "MIETE", Dauerauftrag-Muster, monatlich gleicher Betrag → Mieteinnahme
- Firmenname (GmbH, e.U., OG) + Rechnungsnummer im Text → Dienstleistungseinnahme
- UID-Nummer explizit im Buchungstext (ATU..., DE...) → EU B2B, Reverse Charge möglich
- IBAN-Länderpräfix ≠ Kundenland: AT-Unternehmen nutzen oft LT-IBAN (Revolut), DE-IBAN (N26)

SCHRITT 2 — KLASSIFIZIERE:

VERFÜGBARE ERTRAGSKONTEN — unter jedem die USt-Konten (Umsatzsteuer-Ausgang), die bookamat dafür erlaubt; wähle das USt-Konto nur aus denen des gewählten Ertragskontos, auch bei 0 % USt:
${incomeAccountList(o.lists)}

ÖSTERREICHISCHES STEUERRECHT:
- Standard: 20 % USt für Dienstleistungen (ermäßigte Sätze 13, 10 oder 4,9 % nur, wenn die Rechnung sie ausweist)
- EU B2B mit UID-Nummer: Reverse Charge → 0% USt, country = ISO-Code des Kunden
- Drittland: 0% USt, country = Ländercode
- Privateinlagen: buchbar über Konto "Privateinlagen (allgemein)" mit "Keine Umsatzsteuer", 0% USt (siehe Regel oben)

ERTRAGSKONTO-WAHL (WICHTIG):
Wähle für JEDE echte Betriebseinnahme IMMER das allgemeine Haupt-Ertragskonto namens
"Einnahmen" (bzw. das allgemeinste "Einnahmen …"/"Erlöse …"-Konto in der Liste, falls kein
Konto exakt "Einnahmen" heißt). Das gilt für Dienstleistungen, Produkte, Recording-Sessions,
Beratung usw. — unabhängig von der Art der Leistung.
Verwende NIEMALS ein spezialisiertes Ertragskonto wie "Einnahmen aus freien Dienstverträgen",
"Miete", "Förderung", "Lizenz" o.ä. — auch dann nicht, wenn der Kontoname zur Leistung zu
passen scheint oder frühere Buchungen ein solches Konto verwendet haben. Die einzige Ausnahme
ist eine echte Privateinlage (siehe Regel oben), die auf das Privateinlagen-Konto gebucht wird.
Die VERGANGENEN EINNAHMEN-BUCHUNGEN (letzter Abschnitt) sind nur für USt-Satz und Kundenland
als Muster gedacht, NICHT für die Wahl des Ertragskontos.

Antworte mit einem JSON-Objekt:
{
  "revenue_account_id": <Nummer des allgemeinen "Einnahmen"-Kontos (siehe ERTRAGSKONTO-WAHL); nur bei echter Privateinlage das Privateinlagen-Konto>,
  "vat_account_id": <Nummer eines USt-Kontos, das unter dem gewählten Ertragskonto steht>,
  "vat_percent": <20, 13, 10, 4.9 oder 0 — als Zahl, 4,9 % ist 4.9>,
  "country": <"" für Österreich, sonst ISO-Ländercode>,
  "vatin": <UID des Kunden falls bekannt, sonst ""${ownVatin ? ` — niemals ${ownVatin} (eigene UID)` : ''}>,
  "title": <Buchungstitel max 50 Zeichen, z.B. "Kunde GmbH – Rechnung 2026/042">,
  "category": <"Dienstleistung", "Produkt", "Miete", "Lizenz", "Förderung", "Sonstiges">,
  "reasoning": <ein Satz auf Deutsch>,
  "certainty": <"hoch" im Normalfall; "niedrig" wenn Kundenland/UID unklar sind oder mehrere
    Ertragskonten gleichermaßen plausibel wären>,
  "uncertain": {
    "account": <true, wenn du beim Ertragskonto unsicher bist, sonst false>,
    "vat": <true, wenn du beim USt-Konto oder beim USt-Satz unsicher bist, sonst false>
  },
  "skip": <true wenn nicht buchbar, sonst false>
}`
}

// The user message: the credit, its bank text and every CSV field but the statement's own IBAN
export function incomeCreditPrompt(tx: EasybankTransaction): string {
  const fields = promptCsvFields(tx.raw)
  return `TRANSAKTION:
- Datum: ${tx.date}
- Auftraggeber (bereinigt): ${cleanCounterparty(tx.counterparty)}
- Auftraggeber (original): ${tx.counterparty}
- Betrag: €${tx.amount.toFixed(2)}
- Verwendungszweck / Buchungstext: ${tx.reference}${fields ? `\n\nALLE CSV-FELDER (vollständige Bankdaten — lies diese sorgfältig):\n${fields}` : ''}`
}

// ─── The request and its answer ──────────────────────────────────────────────

// A credit as the classifier is given it: the line, the year's lists, the Buchungsregeln (the
// refund question) and the past bookamat bookings (income ones are taught; null: not readable)
export type IncomeClassifierInput = IncomeContext & { examples?: readonly IncomeExampleBooking[] | null }

/**
 * The request one credit sends: Opus 5.6 at low effort, the answer held to INCOME_ANSWER, the
 * refusal fallback opted in; the system part's two blocks each cached (incomeSystemBlocks: the
 * rules with the year's lists, then the past bookings), the credit as the only message. No
 * prefill and no sampling parameters (Opus 5.6 refuses them).
 */
export function incomeClassifierRequest(input: IncomeClassifierInput, owner: { ownerName?: string; ownVatin?: string } = {}) {
  return {
    model: INCOME_CLASSIFIER_MODEL,
    max_tokens: INCOME_CLASSIFIER_MAX_TOKENS,
    betas: [FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA],
    fallbacks: 'default' as const,
    output_config: { effort: 'low' as const, format: betaZodOutputFormat(INCOME_ANSWER) },
    system: incomeSystemBlocks({ lists: input.lists, examples: input.examples, ...owner }).map(text => ({
      type: 'text' as const,
      text,
      cache_control: { type: 'ephemeral' as const },
    })),
    messages: [{ role: 'user' as const, content: incomeCreditPrompt(input.tx) }],
  }
}

export type IncomeRequest = ReturnType<typeof incomeClassifierRequest>
// The SDK's beta messages API as the classifier calls it; tests pass a stand-in, so nothing
// reaches the network
export type IncomeClassifierMessages = {
  create(body: IncomeRequest, options?: Anthropic.RequestOptions): PromiseLike<ReaderAnswer>
}

// The row messages of a classification that failed
export const INCOME_CLASSIFIER_MISSING = 'Claude ist nicht eingerichtet (ANTHROPIC_API_KEY fehlt) — kein KI-Vorschlag'
export const INCOME_LISTS_MISSING = 'Ertragskonten von bookamat nicht ladbar — kein KI-Vorschlag: Konten selbst wählen oder neu analysieren'
// Without Ertragskonten Claude is not asked (classifyIncome: INCOME_LISTS_MISSING)
const incomeListsMissing = (lists: IncomeLists | null | undefined): boolean => !lists?.revenue_accounts?.length

// What a „Probelauf“ says of a credit's examples (lib/expenses/classify.ts): the past bookings its
// prompt teaches, in the order read; none when Claude is not asked for want of Ertragskonten
export function incomeExamplesTaught(input: Pick<IncomeClassifierInput, 'lists' | 'examples'>): IncomeExampleBooking[] {
  return incomeListsMissing(input.lists) ? [] : incomeExamplesOf(input)
}
export const incomeUnreadableNote = (detail: string): string => `KI-Vorschlag nicht lesbar — ${detail}`
export function incomeFailedNote(e: unknown): string {
  if (e instanceof Anthropic.APIConnectionTimeoutError) return 'KI-Vorschlag fehlgeschlagen — Zeitüberschreitung'
  return `KI-Vorschlag fehlgeschlagen — ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`
}

// A classification that cannot be used, with the row's message
export class IncomeClassifierError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IncomeClassifierError'
    Object.setPrototypeOf(this, IncomeClassifierError.prototype)
  }
}

let client: Anthropic | null = null
const sdkMessages = (): IncomeClassifierMessages => ({
  create: (body, options) => {
    if (!pdfReaderConfigured()) return Promise.reject(new IncomeClassifierError(INCOME_CLASSIFIER_MISSING))
    client ??= new Anthropic()
    return client.beta.messages.create(body, options) as PromiseLike<ReaderAnswer>
  },
})

// The answer as the schema holds it, or why it can't be used: how it ended first (a refusal of
// the whole fallback chain, cut off, any end but end_turn), then its text
export function incomeAnswer(msg: ReaderAnswer): IncomeAnswer {
  if (msg.stop_reason === 'refusal') throw new IncomeClassifierError(incomeUnreadableNote('Claude hat die Einordnung abgelehnt'))
  if (msg.stop_reason === SCHEMA_FAILED) throw new IncomeClassifierError(incomeUnreadableNote(SCHEMA_FAILED_TEXT))
  if (msg.stop_reason !== 'end_turn') {
    throw new IncomeClassifierError(incomeUnreadableNote(msg.stop_reason === 'max_tokens'
      ? 'Antwort der KI abgeschnitten'
      : `Antwort der KI unvollständig (${msg.stop_reason ?? 'ohne Grund'})`))
  }
  const text = answerText(msg.content)
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new IncomeClassifierError(incomeUnreadableNote('keine gültige Antwort der KI'))
  }
  const out = INCOME_ANSWER.safeParse(json)
  if (!out.success) throw new IncomeClassifierError(incomeUnreadableNote('keine gültige Antwort der KI'))
  return out.data
}

// What one classification gives the row: the answer as it came (to keep: its checks run again
// on it whenever the row is built, lib/expenses/income-guards.ts incomeOutcomeOf) with the
// checked suggestion — always „Prüfen“ — or none when it said the credit is not bookable, and the
// model that gave it (D25 review: a refusal fallback's own, as for an expense); or the row message
// of a failure. Either way the row's note.
export type IncomeClassification =
  | (IncomeOutcome & { answer: IncomeAnswer; model: string })
  | { error: string; status: 'unknown'; note: string | null }

/**
 * One credit, classified. `opts`: the time this call may take, its retries and the signal that
 * aborts it (lib/expenses/analyse-run.ts classifierOptions), and the owner's name and UID for the
 * prompt (default: Einstellungen). Never throws: without the year's Ertragskonten nothing is
 * asked; an answer that can't be used, an API error or a timeout is the row's message — once the
 * signal aborted, that the Analyse ran out of time (CLASSIFIER_TIME_NOTE).
 */
export async function classifyIncome(
  input: IncomeClassifierInput,
  opts: AiCallOptions & { ownerName?: string; ownVatin?: string } = {},
  messages: IncomeClassifierMessages = sdkMessages(),
): Promise<IncomeClassification> {
  const { ownerName, ownVatin, ...call } = opts
  const failed = (error: string): IncomeClassification =>
    ({ error, status: 'unknown', note: unsuggestedIncomeNote(input.tx, input.vendors) })
  if (incomeListsMissing(input.lists)) return failed(INCOME_LISTS_MISSING)
  let answer: IncomeAnswer
  let model: string
  try {
    const request = incomeClassifierRequest(input, { ownerName, ownVatin })
    const msg = await withSchemaRetry(options => messages.create(request, options), call)
    answer = incomeAnswer(msg)
    model = msg.model || INCOME_CLASSIFIER_MODEL
  } catch (e) {
    return failed(call.signal?.aborted ? CLASSIFIER_TIME_NOTE : e instanceof IncomeClassifierError ? e.message : incomeFailedNote(e))
  }
  return { answer, model, ...incomeOutcomeOf(answer, input) }
}
