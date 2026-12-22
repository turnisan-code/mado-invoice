// The expense classifier of PR 9c („KI-Vorschläge“): Claude Opus 5.6 proposes the accounts, the VAT
// and the title for a debit no fixed rule and no Buchungsregel covers, and the guard chain checks
// the proposal (lib/expenses/classifier-guards.ts applyGuards). Ported from Bookmatic main's
// lib/ai-classifier.ts (buildExpensePrompt, parseExpenseSuggestion, classifyTransaction and the
// few-shot examples), the prompt's rules word for word but for what changed on the way:
// - the owner's name, business IBANs and UID come in as a parameter (Einstellungen), never as
//   constants; a part the owner left empty is left out. The statement's own account (the line's
//   column 0) is never among the IBANs named: it is not „the other“ business account, and like
//   the CSV's column 0 it stays out of the prompt;
// - the prompt is split: the stable part (the rules and the vendor hints, the year's accounts,
//   the Buchungsregeln's and past bookings' examples) is the system prompt, cached in two steps
//   (cache_control after the Buchungsregeln's examples, and after the past bookings, which change
//   with every new booking); the row itself (TRANSAKTION, the CSV fields, the RECHNUNGSTEXT) is
//   the user message;
// - TRANSAKTION names the payee (decision D15: „Empfänger (Name)“), and a payment whose purpose
//   cannot be read is a business expense to that payee, never guessed private;
// - a payment at a restaurant, café, bar or Imbiss is a business meal on „Besprechungskosten“ at
//   BA Betrag 50 %, never private, not unsure of private or BA for that (decision D21, 16 Dec 2026:
//   every line is on the business account; the owner sets „Privatentnahme“ by hand when it was);
// - one „certainty“ became one flag per part of the answer (Bookmatic audit P0-5): `uncertain`;
// - Haiku's free-text JSON with a prefilled „{“ and a retry at a higher temperature became a
//   structured output of Opus 5.6 at low effort, with Anthropic's server-side refusal fallback,
//   as lib/expenses/pdf-reader.ts asks (no prefill, no temperature: the model refuses both).
// Its answer is checked before it is parsed (how it ended, then the schema), and every failure is
// a German message for the row (`error`), as Bookmatic put it on ai_error. Server only: the key
// is ANTHROPIC_API_KEY.
import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import * as z from 'zod/v4'
import type { AiSuggestion, BookamatAccounts, EasybankTransaction, Vendor } from './types'
import { withSchemaRetry, SCHEMA_FAILED, SCHEMA_FAILED_TEXT, type AiCallOptions } from './ai-call'
import { FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA } from './pdf-reader'
import { pdfReaderConfigured } from './reader-config'
import { isPurchaseTaxAccount, isSalesTaxAccount, type TaxAccountLike } from './tax-accounts'
import type { VendorHint } from './classifier-guards'
import type { ReceiptFacts } from './receipt-facts'
import { FINANZAMT_TERMS, SVS_TERMS } from './refunds'
import { cleanCounterparty } from './invoice-parsing'
import { resolveExampleAccount } from './rule-accounts'
import { holderNameOf, promptCsvFields, OWN_BUSINESS_IBANS, OWNER_NAME } from './own-transfer'
import { otherBusinessIbans } from './owner'
import { OWN_VATIN } from './vatin'
import { guardedExpenseSuggestion, UNCERTAIN_PARTS, type UncertainPart } from './classifier-answer'

// The answer's reading and its guard chain live in the SDK-free lib/expenses/classifier-answer.ts
// (the row engine runs them on a stored answer); they are re-exported here for the callers
export {
  guardedExpenseSuggestion, modelId, modelNumber, parseExpenseSuggestion, UNCERTAIN_PARTS,
  type GuardedAnswerInput, type UncertainPart,
} from './classifier-answer'

export const CLASSIFIER_MODEL = 'claude-opus-5-6'
// Low-effort thinking plus the answer. The answer is a few hundred tokens and low-effort
// thinking on these rules rarely runs past 2,000; 8,192 leaves room for a long think on a hard
// row instead of cutting it off (a cut-off answer is the row's error, and what is not used is
// not billed). Analyse's timeout (lib/expenses/analyse-run.ts classifierOptions: at most 30 s)
// ends a call long before this many tokens; without a timeout the SDK takes a non-streaming
// request up to 21,333 (ten minutes at its 128,000 an hour).
export const CLASSIFIER_MAX_TOKENS = 8192

// Whether Mado can ask Claude at all: ANTHROPIC_API_KEY, as for the PDF reader
export const classifierConfigured = pdfReaderConfigured

// Include enough of the invoice that the VAT-relevant parts are always present.
// The supplier UID sits in the header and the tax summary ("zzgl. 20% MwSt",
// "innergemeinschaftliche Lieferung", totals) sits at the very bottom — after
// all line items — so on a long invoice we keep the head AND the tail rather
// than blindly truncating the first N chars (which drops the tax summary).
export function invoiceExcerpt(text: string | null | undefined, maxChars = 6000): string {
  const t = (text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (t.length <= maxChars) return t
  const head = t.slice(0, Math.floor(maxChars * 0.6))
  const tail = t.slice(-Math.floor(maxChars * 0.4))
  return `${head}\n…\n[gekürzt — Rechnungsende:]\n${tail}`
}

// Only skip truly anonymous card/ATM transactions where there is no vendor info at all.
// Everything else (SVS, Finanzamt, private payments) goes to the AI for classification;
// a transfer to the owner's own account never gets here (the fixed rule, lib/expenses/analyse.ts).
export function isNonBookable(tx: Pick<EasybankTransaction, 'counterparty'>): boolean {
  const cp = tx.counterparty.toUpperCase().trim()
  return /^POS\s+\d{3,}\s+[A-Z]\d{3}/.test(cp)
}

// ── The few-shot examples ────────────────────────────────────────────────────────

// The payment-processor → real-vendor hint block from the owner's vendor hints
// (Einstellungen, decision D17): a wrong hint is a one-row edit, not a code change. The
// prompt still works without any.
export function formatVendorHintsBlock(hints: readonly VendorHint[]): string {
  if (!hints.length) return '(keine hinterlegt)'
  return hints
    .map(h => `   - "${h.prefix}" → ${h.name} (${h.note ? h.note + ', ' : ''}${h.country || 'AT'})`)
    .join('\n')
}

// A past bookamat booking as the examples read it (structurally Bookmatic's BookamatBooking):
// its title, its country and its lines' side and accounts; the rest is not read
export type PastBooking = {
  id?: number
  title: string
  date?: string
  country?: string | null
  amounts?: {
    group?: string | number | null
    costaccount?: { id?: number; name?: string } | null
    purchasetaxaccount?: { id?: number; name?: string } | null
    amount?: string | number | null
    tax_percent?: string | number | null
    deductibility_amount_percent?: string | number | null
  }[] | null
}

// A booking all of whose lines are on one side: bookamat marks each line "2"
// (expense) or "1" (income). A booking without groups, or a mixed one, is neither.
export const bookingInGroup = (b: Pick<PastBooking, 'amounts'>, group: '1' | '2'): boolean =>
  !!b.amounts?.length && b.amounts.every(a => a.group != null && String(a.group) === group)

type AccountRef = { id: number; name: string }

// An example's account as the year's lists know it (resolveExampleAccount): its id
// there, `?` when it has none
export const exampleAccountText = (a: { id?: number; name?: string } | null | undefined, list: AccountRef[]) => {
  const r = resolveExampleAccount(a, list)
  return `${r.id ?? '?'} (${r.name || '?'})`
}

// The past bookings a debit's prompt teaches, in the order read: expense bookings only
// (every line group "2"), and none on a sales-side Vorsteuerkonto. Income bookings carry
// „Umsatzsteuer Inland“ or „Drittland Leistungen“; taught as expense examples, they put
// outbound accounts on expenses (audit P1-3). `resolveWith`: as formatPastExpenseExamples.
export function taughtExpenseExamples<T extends PastBooking>(
  bookings: readonly T[],
  ptAccounts: TaxAccountLike[] = [],
  resolveWith?: { cost: AccountRef[]; tax: AccountRef[] },
): T[] {
  return bookings
    .filter(b => bookingInGroup(b, '2'))
    .filter(b => {
      const pt = b.amounts![0].purchasetaxaccount
      if (!pt) return true
      // The side of the account the line names (across years: the one of that name)
      const id = resolveWith ? resolveExampleAccount(pt, resolveWith.tax).id : pt.id
      return !isSalesTaxAccount(ptAccounts.find(a => a.id === id) ?? { id: pt.id ?? 0, name: pt.name ?? '' })
    })
}

// The lists a debit's past bookings are taught with: the year set's (expensePromptOf)
const exampleListsOf = (accounts: ExpenseClassifierInput['accounts']) =>
  ({ cost: accounts.cost_accounts, tax: accounts.purchasetax_accounts })

// The past bookings the prompt of `input` teaches (expensePromptOf prints exactly these), in
// the order read: what a „Probelauf“ says of them (lib/expenses/classify.ts)
export function expenseExamplesTaught(input: Pick<ExpenseClassifierInput, 'pastBookings' | 'accounts'>): PastBooking[] {
  return taughtExpenseExamples(input.pastBookings ?? [], input.accounts.purchasetax_accounts, exampleListsOf(input.accounts))
}

// Few-shot lines from past bookamat bookings: the ones taughtExpenseExamples keeps.
// `resolveWith`: the lists of the year set. The examples span two years' books in
// January, so each account is printed by its id in these lists, never by an id of
// another year's (lib/expenses/rule-accounts.ts). Without them the lines are as before.
export function formatPastExpenseExamples(
  bookings: readonly PastBooking[],
  ptAccounts: TaxAccountLike[] = [],
  resolveWith?: { cost: AccountRef[]; tax: AccountRef[] },
): string {
  return expenseExampleLines(taughtExpenseExamples(bookings, ptAccounts, resolveWith), resolveWith)
}

// The lines of the past bookings taught, `resolveWith` as formatPastExpenseExamples
function expenseExampleLines(taught: readonly PastBooking[], resolveWith?: { cost: AccountRef[]; tax: AccountRef[] }): string {
  const lines = taught
    .map(b => {
      const amt = b.amounts![0]
      const cost = resolveWith
        ? exampleAccountText(amt.costaccount, resolveWith.cost)
        : `${amt.costaccount?.id} (${amt.costaccount?.name ?? '?'})`
      const tax = resolveWith && amt.purchasetaxaccount
        ? exampleAccountText(amt.purchasetaxaccount, resolveWith.tax)
        : `${amt.purchasetaxaccount?.id ?? '—'} (${amt.purchasetaxaccount?.name ?? 'keins'})`
      return `- "${b.title}" → ` +
        `Konto: ${cost}, ` +
        `USt-Konto: ${tax}, ` +
        `${amt.tax_percent ?? 0}% Steuer, ${amt.deductibility_amount_percent ?? 100}% abzugsfähig` +
        (b.country ? `, Land: ${b.country}` : '')
    })
  return lines.length ? lines.join('\n') : '(keine Vergangenheitsbuchungen verfügbar)'
}

// Few-shot lines from the owner's Buchungsregeln (the first 12 active ones). A rule on
// a sales-side Vorsteuerkonto would teach the wrong side, so it is left out, and so is a
// rule whose Steuerkonto the year set does not have (a rule not yet re-picked after a
// year switch would teach last year's id).
export function formatVendorExamples(
  vendors: readonly Vendor[],
  accounts: Pick<BookamatAccounts, 'cost_accounts' | 'purchasetax_accounts'>
): string {
  return vendors
    .filter(v => v.active && v.cost_account_id)
    .filter(v => !isSalesTaxAccount(accounts.purchasetax_accounts.find(a => a.id === v.purchasetax_account_id)))
    .filter(v => accounts.cost_accounts.some(a => Number(a.id) === Number(v.cost_account_id)))
    .slice(0, 12)
    .map(v => {
      const costAcct = accounts.cost_accounts.find(a => a.id === v.cost_account_id)
      const ptAcct = accounts.purchasetax_accounts.find(a => a.id === v.purchasetax_account_id)
      return `- "${v.name}" (Keywords: ${v.match_strings.slice(0, 2).join(', ')}): ` +
        `${costAcct?.name ?? v.cost_account_id}, ${v.tax_percent}% USt (${ptAcct?.name ?? v.purchasetax_account_id}), ` +
        `${v.deductibility_amount_percent}% abzugsfähig` +
        (v.country ? `, Land: ${v.country}` : '') +
        (v.vatin ? `, UID: ${v.vatin}` : '')
    })
    .join('\n')
}

// The Vorsteuerkonten an expense may use: the purchase side only. „Drittland
// Leistungen“, „Umsatzsteuer Inland“ & Co. are for the owner's own sales; offered to
// the model, „Drittland Leistungen“ ended up on Anthropic and Hertz UK (audit P1-3).
export const expenseTaxAccounts = <T extends TaxAccountLike>(all: T[]): T[] =>
  all.filter(a => isPurchaseTaxAccount(a))

// ── The answer ───────────────────────────────────────────────────────────────────

// What each field of the answer means: the schema's descriptions and the prompt's ANTWORT
// section say the same, from here. Bookmatic's JSON template, its „certainty“ replaced by
// `uncertain`.
export const ANSWER_FIELD_NOTES = {
  cost_account_id: 'Nummer aus der Aufwandskontenliste; null nur bei "skip": true',
  purchasetax_account_id: 'Nummer aus der Vorsteuerkonten-Liste; bei 0 % USt die ID von "Keine Vorsteuer" — nie 0, bookamat verlangt ein Vorsteuerkonto; null nur bei "skip": true',
  tax_percent: '20, 13, 10, 4.9 oder 0 — als Zahl, 4,9 % ist 4.9',
  deductibility_amount_percent: '100, 75, 60, 50 oder 25',
  deductible_share: 'derselbe Wert als Anteil 0.0–1.0, z.B. 0.5 bei 50%, 1.0 bei 100% — muss zu deductibility_amount_percent passen',
  country: '"" für Österreich, sonst ISO-Ländercode wie "IE", "DE", "US", "GB" (Großbritannien, nie "UK")',
  supplier_region: '"AT" wenn der Lieferant österreichisch ist; "EU" wenn in der EU aber nicht AT; "third_country" wenn außerhalb der EU (US, UK, CH, …). Richtet sich nach dem Sitz der rechnungsstellenden Gesellschaft, nicht nach dem Markennamen. Entscheidet das Vorsteuerkonto (IG-Erwerb vs. Drittland-Erwerb) bei Reverse Charge.',
  vatin: 'UID-Nummer des Lieferanten falls bekannt, sonst "" — niemals die eigene UID des Nutzers',
  foreign_vat: 'true NUR wenn ein nicht-österreichischer Lieferant auf dem Beleg eigene Umsatzsteuer mit POSITIVEM Betrag verrechnet hat (REGEL 0c a); false bei 0 %, Reverse Charge, steuerfreier Lieferung, österreichischer USt oder ohne Beleg',
  title: 'Buchungstitel max 50 Zeichen, z.B. "iZotope – Juni 2026"',
  category: '"Software", "Hardware", "Telekommunikation", "Büro", "Miete", "Reise", "Bewirtung", "SVS", "Finanzamt", "Privatentnahme", "Privateinlage", "Sonstiges"',
  reasoning: 'ein Satz auf Deutsch',
  requires_invoice: 'true für Betriebsausgaben mit Lieferant; false für privat/SVS/Finanzamt/Miete',
  skip: 'true nur wenn absolut unklassifizierbar und kein passendes Konto gefunden; sonst false',
} as const

// When the model says it is not sure of each part of a suggestion (Bookmatic's „certainty":
// niedrig cases, each on the part it is about; the parts: lib/expenses/classifier-answer.ts)
export const UNCERTAIN_NOTES: Record<UncertainPart, string> = {
  accounts: 'true, wenn Steuerkonto oder Vorsteuerkonto unsicher sind: der Lieferant oder sein Land ist unklar, mehrere Konten wären gleichermaßen plausibel, es gibt kein passendes Vorsteuerkonto, ein Anlagenkonto (Regel 8), eine Umbuchung auf das andere Geschäftskonto (Regel 1), der Zweck ist nicht lesbar (Regel 1), der SONDERFALL (Software/Online-Dienst eines Drittland-Lieferanten mit ausgewiesener Steuer), sonst jeder andere Zweifel an einem der beiden Konten; sonst false',
  vat_rate: 'true, wenn tax_percent unsicher ist: kein RECHNUNGSTEXT, obwohl ein Beleg angehängt war, ein Restaurant ohne RECHNUNGSTEXT (Regel 7), ein Mietwagen oder Carsharing (REGEL 0d b: Elektroauto?) oder der SONDERFALL; sonst false',
  // D21: whether a restaurant meal was a business meal is no doubt of BA Betrag or of private: it is
  // one (Regel 7), and the owner says when it was not (Bookmatic asked „ob eine Bewirtung ein
  // Geschäftsessen war“ here)
  ba: 'true, wenn deductibility_amount_percent unsicher ist: ein geschätzter privater Anteil (z.B. Telefon, Internet, ein anteilig privates Abo); nicht bei einem Restaurant (Regel 7: ein Geschäftsessen, 50 %); sonst false',
  receipt_needed: 'true, wenn unsicher ist, ob ein Beleg nötig ist (requires_invoice): z.B. ob eine laufende Zahlung Miete, Sozialversicherung oder Steuer ist (kein Beleg) oder ein Einkauf (Beleg); sonst false',
  private: 'true, wenn unsicher ist, ob die Zahlung privat oder betrieblich ist: du stufst sie als privat ein, ohne dass ihr Zweck eindeutig privat ist, Kfz-Kosten fürs eigene Auto (REGEL 0d a), ein Mietwagen oder Carsharing (REGEL 0d b: privat genutzt?) oder eine Überweisung auf ein eigenes Konto, die dich trotzdem erreicht (Regel 1); nicht bei einem Restaurant (Regel 7: ein Geschäftsessen); sonst false',
}

// The answer's shape, as the API holds Claude to it: every field required, the account ids
// null only when it skips. Strings where an enum would be: the SDK sends an enum as the field's
// description only, and a wrong word („third country“, „Reisen“) must not fail the whole read —
// parseExpenseSuggestion reads it as Bookmatic did. No .int(), .min() or .max() either: the API
// takes no such limit, the SDK only names it in the description, and this schema's own check
// would then fail the whole read on an odd number; parseExpenseSuggestion reads the numbers as
// Bookmatic did (a share or percent out of range falls back). Each description sits on the
// field's own schema (inside .nullable(), none on the object `uncertain`): describing a wrapper
// makes zod hoist what is inside it into $defs.
const N = ANSWER_FIELD_NOTES
export const EXPENSE_ANSWER = z.object({
  cost_account_id: z.number().describe(N.cost_account_id).nullable(),
  purchasetax_account_id: z.number().describe(N.purchasetax_account_id).nullable(),
  tax_percent: z.number().describe(N.tax_percent),
  deductibility_amount_percent: z.number().describe(N.deductibility_amount_percent),
  deductible_share: z.number().describe(N.deductible_share),
  country: z.string().describe(N.country),
  supplier_region: z.string().describe(N.supplier_region),
  vatin: z.string().describe(N.vatin),
  foreign_vat: z.boolean().describe(N.foreign_vat),
  title: z.string().describe(N.title),
  category: z.string().describe(N.category),
  reasoning: z.string().describe(N.reasoning),
  requires_invoice: z.boolean().describe(N.requires_invoice),
  uncertain: z.object({
    accounts: z.boolean().describe(UNCERTAIN_NOTES.accounts),
    vat_rate: z.boolean().describe(UNCERTAIN_NOTES.vat_rate),
    ba: z.boolean().describe(UNCERTAIN_NOTES.ba),
    receipt_needed: z.boolean().describe(UNCERTAIN_NOTES.receipt_needed),
    private: z.boolean().describe(UNCERTAIN_NOTES.private),
  }),
  skip: z.boolean().describe(N.skip),
})
export type ExpenseAnswer = z.infer<typeof EXPENSE_ANSWER>
// Built once: the same bytes on every request
const EXPENSE_FORMAT = betaZodOutputFormat(EXPENSE_ANSWER)

// ── The prompt ───────────────────────────────────────────────────────────────────

// The owner as the prompt names them (Einstellungen): the name the bank prints as an account
// holder, the business accounts, the UID. '' and [] are left out; so is the statement's own
// account among the business accounts (buildExpensePrompt).
export type PromptOwner = { name: string; businessIbans: readonly string[]; vatin: string }
// The owner as lib/expenses/owner.ts setExpenseOwner set them for this request
export const currentPromptOwner = (): PromptOwner => ({ name: OWNER_NAME, businessIbans: OWN_BUSINESS_IBANS, vatin: OWN_VATIN })

export type ExpensePromptInput = {
  transaction: EasybankTransaction
  invoiceText?: string | null
  costAccounts: { id: number; name: string }[]
  // Purchase side only (expenseTaxAccounts)
  purchaseTaxAccounts: { id: number; name: string }[]
  vendorExamples: string
  pastExamples: string
  vendorHintsBlock: string
  owner: PromptOwner
}

// The system prompt's blocks, the most stable first — the rules (with the owner and the vendor
// hints), the year's accounts, the Buchungsregeln's examples, the past bookings — and the row.
// Nothing of the row, no date or time, is in the system blocks: every row of the statement shares
// them, and the cache with them (the statement's own account, left out of the business accounts,
// is the same on each of its rows).
export type ExpensePrompt = { system: string[]; user: string }

// The ANTWORT section: every field of the answer with what it means
function answerSection(owner: PromptOwner): string {
  const notes: Record<string, string> = { ...ANSWER_FIELD_NOTES }
  if (owner.vatin) notes.vatin = notes.vatin.replace('niemals die eigene UID des Nutzers', `niemals ${owner.vatin} (eigene UID)`)
  const field = (key: string) => `  "${key}": <${notes[key]}>,`
  const before = Object.keys(ANSWER_FIELD_NOTES).filter(k => k !== 'skip')
  return [
    'ANTWORT — fülle jedes Feld des vorgegebenen JSON-Formats:',
    '{',
    ...before.map(field),
    '  "uncertain": {   (je Teil des Vorschlags: true, wenn du dir dabei nicht sicher bist)',
    UNCERTAIN_PARTS.map(p => `    "${p}": <${UNCERTAIN_NOTES[p]}>`).join(',\n'),
    '  },',
    `  "skip": <${notes.skip}>`,
    '}',
  ].join('\n')
}

// The rules, Bookmatic's KLASSIFIZIERUNGSREGELN 1–8 with REGEL 0–0d, and the answer's fields.
// Mado's own: rule 7's GESCHÄFTSESSEN and rule 1's restaurant sentence (D21, 16 Dec 2026: a
// restaurant paid from the business account is a Besprechung, never guessed private; rule 7's tax
// part stays Bookmatic's), and rule 4 as D22 has it (16 Dec 2026: no Beleg only for the
// Finanzamt, the Sozialversicherung and rent; rent by card needs one, other recurring payments too)
function rulesBlock(owner: PromptOwner, vendorHintsBlock: string): string {
  const holder = owner.name ? ` (Inhaber des Gegenkontos: ${owner.name})` : ''
  const businessAccounts = owner.businessIbans.length
    ? ` Ausnahme: eine Überweisung auf das andere Geschäftskonto des Nutzers (IBAN ${owner.businessIbans.join(', ')}) ist eine Umbuchung zwischen seinen Konten — keine Privatentnahme und keine Ausgabe: dann title = "Umbuchung", uncertain.accounts = true, "skip": false.`
    : ''
  const ownUid = owner.vatin ? `/${owner.vatin}` : ''
  return `Du bist ein österreichischer Steuerberater-Assistent für einen Einzelunternehmer (Regelbesteuerung). Klassifiziere die Banktransaktion, die dir die Nachricht des Nutzers zeigt, für bookamat.

KLASSIFIZIERUNGSREGELN:

1. PRIVATE ZAHLUNGEN (requires_invoice: false, keine Rechnung nötig):
   - Überweisungen auf eigene Konten des Nutzers${holder} bucht die App selbst, bevor du gefragt wirst. Erreicht dich trotzdem eine: title = "Privatentnahme" und uncertain.private = true.${businessAccounts} Eine Überweisung an eine ANDERE Person ist kein Hinweis auf privat — viele Lieferanten sind Einzelpersonen.
   - Eine IBAN oder ein BIC im Buchungstext sagt NICHTS darüber, ob eine Zahlung privat ist — fast jede Überweisung und Lastschrift zeigt IBAN und BIC der Gegenseite.
   - Privat ist eine Zahlung, wenn ihr ZWECK privat ist: private Versicherungen (Kranken-, Zusatz-, Brillen-/Nulltarif-, Unfall-, Lebens-, Haushalts-, private Rechtsschutzversicherung), Spenden, private Einkäufe, oder der Verwendungszweck nennt die Zahlung selbst privat (z.B. "Private Auszahlung") — ein Name wie "…Privatuniversität", "Privatklinik" oder "Privatbank" zählt nicht. Essen oder Trinken in einem Restaurant, Café, einer Bar, einem Beisl/Gasthaus oder Imbiss ist NIE privat, auch nicht ein einzelnes Mittagessen an einem Wochentag: das ist ein Geschäftsessen (Regel 7).
   - Dann: title = "Privatentnahme", category = "Privatentnahme" → Steuerkonto: das Konto namens "Privatentnahmen (allgemein)" aus der Kontenliste
   - USt-Konto: das Konto namens "Keine Vorsteuer" aus der Vorsteuerkonten-Liste (purchasetax_account_id auf dessen ID setzen, NICHT 0)
   - tax_percent: 0, requires_invoice: false
   - Bist du nicht sicher, ob der Zweck privat ist: uncertain.private = true.
   - Ein Firmenname oder eine Rechnungs-, Bestell-, Polizzen- oder Vertragsnummer zeigt nur, dass es keine Überweisung auf ein eigenes Konto ist; ob die Zahlung privat oder betrieblich ist, entscheidet allein ihr Zweck.
   - Ist der Zweck nicht lesbar (im Verwendungszweck steht nur ein Code oder eine Referenz, keine Wörter) und sagt auch sonst nichts, was gekauft wurde (keine Regel hier, kein Beispiel, kein RECHNUNGSTEXT): NICHT "privat" raten. Dann ist es eine Betriebsausgabe an den Empfänger der Zahlung (TRANSAKTION "Empfänger (Name)", ist das leer, die Gegenseite): requires_invoice = true, uncertain.accounts = true. In diesem Fall macht nur ein Verwendungszweck, der es deutlich sagt, eine Zahlung privat; private Versicherungen (Regel 1) und REGEL 0d gelten weiter.

2. SOZIALVERSICHERUNG (requires_invoice: false):
   - ${SVS_TERMS.map(t => `"${t}"`).join(', ')}
   - → Kranken-/Sozialversicherungsbeitrag, Konto aus meiner History, 0% USt

3. FINANZAMT / STEUERN (requires_invoice: false):
   - ${FINANZAMT_TERMS.map(t => `"${t}"`).join(', ')}, "2601/03+", "0601/", "USt-Voranmeldung", Steuervorauszahlungen
   - Empfänger "Wien 3/6/7/11/15 Schwechat Gerasd" (so heißt das Konto des Finanzamts im Buchungstext)
   - Zahlungsreferenz der Form JJMM/MM+Betrag mit E oder U am Ende (z.B. "2601/03+10000E", "2510/12+25000U"):
     · endet sie auf E = Einkommensteuer-Vorauszahlung → cost_account_id = Aufwandskonto "Einkommensteuer" (NIE eine Betriebsausgabe)
     · endet sie auf U = Umsatzsteuer → cost_account_id = Aufwandskonto "Umsatzsteuer laufendes Jahr" (ein Aufwandskonto, kein Vorsteuerkonto)
     · in beiden Fällen purchasetax_account_id = "Keine Vorsteuer", tax_percent 0
   - → USt-Zahlung oder Steuervorauszahlung, Konto aus meiner History, 0% USt

4. MIETE / PACHT (requires_invoice: false):
   - Laufende Miet- und Pachtzahlungen per Überweisung, Dauerauftrag oder Lastschrift
   - → Miete, Konto aus History, 20% USt, keine Einzelrechnung nötig
   - Miete per Karte (z.B. Geräte in einem Geschäft gemietet) braucht einen Beleg: requires_invoice = true.
   - Nur Miete/Pacht, Sozialversicherung (Regel 2) und Finanzamt (Regel 3) brauchen keinen Beleg; jede andere laufende Betriebsausgabe (z.B. Wirtschaftskammer, Abos, Telefon) schon: requires_invoice = true.

5. PAYMENT-PROCESSOR-PRÄFIXE (echter Lieferant steht nach dem *):
${vendorHintsBlock}
   Die LÄNDERANGABE eines passenden Hinweises gibt den NIEDERLASSUNGSORT (Sitz) des Lieferanten
   an und ist für die Entscheidung Inlandsumsatz vs. Reverse Charge MASSGEBLICH. Wichtig: Eine
   im Rechnungskopf/-fuß genannte ausländische UID ALLEIN ändert den Sitz NICHT — Firmen haben
   oft mehrere USt-Registrierungen (z.B. NUKI Home Solutions GmbH hat ihren Sitz in Graz/AT,
   führt aber auch eine deutsche UID). Ein hinterlegter AT-Sitz bedeutet: österreichischer
   Lieferant → bei ausgewiesener österreichischer USt (20/13/10/4,9 %) ein normaler
   INLANDSUMSATZ (REGEL 0), KEIN IG-Erwerb. Weiche vom hinterlegten Sitz nur ab, wenn die
   rechnungsstellende GESELLSCHAFT eindeutig eine andere, im Ausland ansässige Firma ist. Für
   Steuersatz und Beträge bleibt der Rechnungstext maßgeblich; für den SITZ ist der Hinweis
   maßgeblich.
   Ein Kauf über einen Zahlungsdienst (PAYPAL *X, KLARNA*X, MOL*X, SQ *X, SUMUP *X) ist ein KAUF
   bei X, NIE eine Gebühr des Zahlungsdienstes: Steuerkonto und USt nach der gekauften Sache und
   der Rechnung von X. "SPESEN: …" im Buchungstext sind die Bankspesen für die Fremdwährung (die
   App bucht sie als eigene 0-%-Zeile), kein Hinweis auf eine Gebühr.
   Ausnahme — PADDLE.NET*: Paddle (UK) ist selbst der Verkäufer — Rechnung und Land von Paddle — ein Kauf, nie eine Gebühr.

6. STEUER-ENTSCHEIDUNG:

   REGEL 0 — WIRD ECHTE ÖSTERREICHISCHE UMSATZSTEUER AUSGEWIESEN?
   Prüfe ZUERST das Land des LIEFERANTEN (UID im Briefkopf/Absender — NICHT die UID des
   Empfängers, "Ihre UID"/"Rechnung an"${ownUid} ist die eigene UID des Nutzers, niemals
   der Lieferant). NUR wenn der Lieferant selbst österreichisch ist (ATU-UID ODER
   österreichische Absenderanschrift) UND der Beleg eine USt-/MwSt-Zeile mit POSITIVEM Betrag
   ausweist (z.B. "zzgl. 20% Mehrwertsteuer", "20% USt", "10% MwSt"):
   → INLANDSUMSATZ (außer Kfz-Kosten, REGEL 0d). purchasetax_account_id = das inländische
     "Vorsteuer"-Konto (z.B. "Vorsteuer", "Vorsteuer 20%", "Vorsteuer Inland"), tax_percent =
     ausgewiesener Satz (20/13/10/4,9 %), country = "", supplier_region = "AT". NIEMALS
     Reverse Charge — auch nicht bei Software/elektronischen Leistungen; ein österreichischer
     SaaS-Anbieter mit ATU-UID ist ein normaler Inlandsumsatz.
     Eine ATU-UID des Lieferanten mit ausgewiesener österreichischer USt ist IMMER ein
     Inlandsumsatz, auch wenn die Firma im Ausland sitzt (z.B. Amazon EU S.à r.l., Luxemburg,
     mit ATU-Nummer) — NIE "IG Erwerb" oder "Drittland"; country = "".
     WICHTIG: Wähle für einen österreichischen Lieferanten NIEMALS ein Vorsteuerkonto, dessen
     Name "IG Erwerb", "innergemeinschaftlich" oder "Drittland" enthält — das sind Reverse-
     Charge-Konten und für einen Inlandsumsatz IMMER falsch. Gibt es kein inländisches
     "Vorsteuer"-Konto in der Liste, setze purchasetax_account_id = 0 (nicht ersatzweise ein
     IG-/Drittland-Konto).
   WICHTIG: Eine ausgewiesene 20/13/10-%-Zeile ALLEIN beweist NICHT, dass es österreichische
   USt ist — Frankreich, die Slowakei, Estland u.a. haben ebenfalls einen 20%-Satz, Italien
   10 %, Kroatien 13 %. Bei einem NICHT-österreichischen Lieferanten NIEMALS aus einer solchen
   Zeile auf "Vorsteuer Inland" schließen, selbst wenn der Betrag plausibel aussieht — weiter
   mit REGEL 0c unten.

   REGEL 0b — ÖSTERREICHISCHER LIEFERANT OHNE AUSGEWIESENE USt (Kleinunternehmer/steuerbefreit):
   Lieferant ist österreichisch (ATU-UID/AT-Anschrift), aber der Beleg zeigt KEINE USt-Zeile
   (Nettobetrag, "umsatzsteuerbefreit", "Kleinunternehmer gem. § 6 Abs 1 Z 27 UStG" o.ä.):
   → tax_percent = 0, purchasetax_account_id = ID des Kontos "Keine Vorsteuer" (NICHT 0 —
     bookamat verlangt immer ein Vorsteuerkonto). Erfinde NIEMALS 20% Vorsteuer auf einen
     Betrag, für den keine USt in Rechnung gestellt wurde.

   REGEL 0c — AUSLÄNDISCHE USt AUSGEWIESEN ODER LEISTUNG IM AUSLAND VERBRAUCHT = KEIN REVERSE CHARGE:
   Prüfe VOR Reverse Charge, ob einer dieser Fälle vorliegt:
   (a) Ein NICHT-österreichischer Lieferant hat auf dem Beleg seine EIGENE Umsatzsteuer
       verrechnet: eine VAT-/MwSt-/TVA-/IVA-/Sales-Tax-Zeile mit POSITIVEM Betrag — z.B.
       britische VAT auf der Rechnung einer Autovermietung in Großbritannien, deutsche MwSt
       (19 %/7 %) auf einer Restaurantrechnung aus München.
   (b) Die Leistung wurde vor Ort im Ausland erbracht und dort verbraucht, und zwar eine
       dieser Leistungen, die dort steuerbar sind: Restaurant/Bewirtung/Catering, Hotel/
       Übernachtung oder eine andere Leistung an einem Grundstück im Ausland, Personen-
       beförderung (Taxi, Bahn, Flug, Bus), kurzfristiger Mietwagen (bis 30 Tage), Maut,
       Parken, Eintritt zu einer Veranstaltung/Messe/Konferenz — auch wenn der Beleg keine
       Steuerzeile zeigt.
   NICHT (b): andere Leistungen an mein Unternehmen, auch wenn sie im Ausland erbracht
   werden (Beratung, Technik, Geräte- oder Backline-Miete, Software, Werbung) — dafür gilt
   REVERSE CHARGE. Steht auf der Rechnung „Reverse Charge“, „Steuerschuldnerschaft des
   Leistungsempfängers“, „Art. 196“ oder „§ 13b“, gilt ebenfalls REVERSE CHARGE.
   Trifft (a) oder (b) zu:
   → KEIN Reverse Charge. tax_percent = 0, purchasetax_account_id = ID des Kontos "Keine
     Vorsteuer" (NICHT 0). Ausländische Umsatzsteuer ist in Österreich nicht als Vorsteuer
     abziehbar; der Bruttobetrag inkl. ausländischer Steuer ist der Aufwand.
   → country = Land des Lieferanten (z.B. "GB", "DE"), vatin = seine UID falls vorhanden,
     supplier_region wie üblich ("EU" bzw. "third_country").
   → NIEMALS ein "IG Erwerb"- oder "Drittland"-Konto und NIEMALS tax_percent 20 für eine
     ausländische Steuer.
   Großbritannien ist Drittland (country = "GB", nie "UK").

   REGEL 0d — KFZ-KOSTEN (keine Vorsteuer, § 12 Abs 2 Z 2 lit b UStG; geht REGEL 0, 0b und 0c vor):
   Der Nutzer fährt für den Betrieb sein eigenes, privates Auto und rechnet dafür Kilometergeld ab.
   (a) Laufende Kosten eines Autos oder Motorrads — Tanken oder Laden, Parken/Garage, Vignette,
       Maut (ASFINAG), Autowäsche, Werkstatt/Service, Reifen, Pickerl (§ 57a), ÖAMTC/ARBÖ — sind
       mit dem Kilometergeld abgegolten und KEINE Betriebsausgabe, im Inland wie im Ausland und
       auch mit österreichischer USt auf dem Beleg:
       → title = "Privatentnahme – <Lieferant>", category = "Privatentnahme", cost_account_id =
         das Konto "Privatentnahmen (allgemein)", purchasetax_account_id = ID von "Keine
         Vorsteuer", tax_percent = 0, requires_invoice = false, uncertain.private = true, in
         "reasoning": "Kfz-Kosten fürs eigene Auto — mit dem Kilometergeld abgegolten".
   (b) Mietwagen ohne Fahrer (Autovermietung: Sixt, Hertz, Avis, Europcar, Buchbinder …) und
       Carsharing (SHARE NOW, Free2Move, Getaround …) sind eine Betriebsausgabe OHNE Vorsteuer,
       im Inland wie im Ausland:
       → ein betriebliches Steuerkonto (z.B. "Reisekosten (Fahrtkosten)"), purchasetax_account_id
         = ID von "Keine Vorsteuer", tax_percent = 0, category = "Reise", uncertain.private = true,
         uncertain.vat_rate = true.
   KEINE Kfz-Kosten (Personenbeförderung, Vorsteuer mit Beleg abziehbar): Taxi, Uber, Bolt,
   Mietwagen mit Fahrer, Bahn, Bus, Straßenbahn, Flug, E-Scooter, Leihrad/Bike-Sharing →
   REGEL 0 bzw. 0c.

   Nur wenn weder REGEL 0, 0b, 0c noch 0d zutrifft, weiter mit REVERSE CHARGE. Ob die Leistung
   Software, elektronisch, digital oder ein Abo ist, ändert daran nichts — eine im Ausland
   verbrauchte Leistung oder ausländische USt auf dem Beleg (REGEL 0c) dagegen schon.

   REVERSE CHARGE (Leistungsempfänger schuldet die Steuer, § 19 Abs 1 2. Satz UStG):
   Gilt für Leistungen von einem NICHT in Österreich niedergelassenen Lieferanten, der KEINE
   eigene Umsatzsteuer verrechnet und dessen Leistung nicht vor Ort im Ausland verbraucht
   wird (typisch: Software, SaaS, Cloud, Lizenzen, Online-Werbung, Beratung; Waren aus der EU
   als IG-Erwerb). Ob er in der EU oder im Drittland sitzt, ändert daran nichts (beide lösen
   Reverse Charge gleichermaßen aus), nur das Konto (siehe unten).
   Bestimme das Land des Lieferanten aus der tatsächlich RECHNUNGSSTELLENDEN Gesellschaft
   im Rechnungskopf, NICHT aus dem Markennamen — z.B. AWS-Rechnungen kommen oft von "Amazon Web
   Services EMEA SARL" (Luxemburg, EU), während eine Anthropic-Rechnung von "Anthropic, PBC"
   (San Francisco, USA, Drittland) kommt. Der PAYMENT-PROCESSOR-PRÄFIXE-Abschnitt oben ist nur
   ein grober Anhaltspunkt und NIEMALS maßgeblich, wenn der Rechnungstext ein anderes Land zeigt.

   Bei Reverse Charge:
   → tax_percent = 20 (bzw. 13, 10 oder 4.9 bei ermäßigten Waren, z. B. Bücher 10, Grundnahrungsmittel 4.9)
     — das ist die vom LEISTUNGSEMPFÄNGER SELBST zu berechnende österreichische Steuer.
     ⚠ ENTSCHEIDEND: Die Rechnung eines EU-Lieferanten weist fast immer "0% MwSt",
     "steuerfreie innergemeinschaftliche Lieferung" o.ä. aus — das ist die Sicht des
     LIEFERANTEN und darf NIEMALS als tax_percent = 0 übernommen werden. Bei Reverse Charge /
     IG-Erwerb ist tax_percent IMMER 20 (oder der ermäßigte Satz 13, 10 bzw. 4.9), NIE 0
     — bookamat berechnet daraus die IG-Erwerbsteuer (KZ 057) und die abziehbare Vorsteuer
     (KZ 066). tax_percent = 0 zusammen mit einem "IG Erwerb"-/"Drittland Erwerb"-Konto ist
     IMMER falsch.
   → vatin = UID des Lieferanten falls vorhanden, sonst ""
   → country = tatsächliches Land des Lieferanten (DE, IE, US, …) — niemals "AT"
     Hat der Lieferant eine EU-UID, ist country das Land dieser UID (PL… → "PL", IT… → "IT",
     EL… → "GR") — nicht das Land des Marktplatzes ("AMZN Mktp DE") und nicht eine Anschrift
     außerhalb der EU.
   → purchasetax_account_id hängt von der Lieferantenregion ab — unterschiedliche Konten:
      • Lieferant in der EU (nicht AT): "IG Erwerb von Leistungen" (Dienstleistungen) bzw.
        "IG Erwerb" (körperliche Waren: Hardware, Material, "Lieferung/Paket/Versand", DHL)
      • Lieferant im Drittland (US, UK, CH, …): "Drittland Erwerb von Leistungen" — nur für
        Dienstleistungen. Waren aus dem Drittland sind kein Reverse Charge, sondern eine
        Einfuhr (die Einfuhrumsatzsteuer verrechnet der Zoll/Spediteur gesondert):
        tax_percent = 0, "Keine Vorsteuer".
      • "IG Lieferungen", "IG Leistungen", "Drittland Lieferungen", "Drittland Leistungen"
        (ohne "Erwerb") und Vorsteuerkonten namens "Umsatzsteuer …" sind Ausgangskonten für
        eigene Verkäufe und als purchasetax_account_id einer Ausgabe IMMER falsch.
      • Gibt es kein passendes Konto in der Vorsteuerkonten-Liste, wähle "Keine Vorsteuer" mit
        tax_percent = 0 (NICHT purchasetax_account_id = 0, und NIEMALS ersatzweise das
        Inlands- oder EU-Konto), setze uncertain.accounts = true und schreibe in "reasoning",
        dass kein passendes Drittland-/EU-Konto gefunden wurde und die Zeile manuell zu
        prüfen ist.
   → deductibility_amount_percent ist UNABHÄNGIG von tax_percent zu setzen: bei teilweise
     privat genutzten Leistungen (z.B. anteilig privates SaaS-Abo) reduziert dies NUR den
     abzugsfähigen Vorsteuer-Anteil, NICHT die Höhe der selbst berechneten Steuer. Standard
     100%, sonst laut Kontext/Kategorie (z.B. Bewirtung 50%).

   SONDERFALL — Drittland-Lieferant weist eine "VAT"/"Tax"-Zeile mit POSITIVEM Betrag aus:
   Das ist seine eigene (ausländische) Steuer → REGEL 0c, KEIN Reverse Charge: tax_percent 0
   und Vorsteuerkonto "Keine Vorsteuer" — z.B. britische VAT auf einer Mietwagenrechnung aus
   Großbritannien. Wurde die Leistung NICHT vor Ort im Ausland verbraucht (z.B. Software,
   SaaS, Online-Dienst), gilt dasselbe, aber setze uncertain.accounts = true und
   uncertain.vat_rate = true und schreibe in "reasoning" "unsicher — Drittland-Lieferant mit
   ausgewiesener Steuer, bitte manuell prüfen".

7. Bewirtung (Restaurants): 50% abzugsfähig, deductibility_amount_percent = 50. Steuer: Restaurant in Österreich → REGEL 0; Restaurant im Ausland → REGEL 0c (0 %, "Keine Vorsteuer"), nie Reverse Charge. Ohne RECHNUNGSTEXT (kein Beleg) keine Steuersätze raten: tax_percent = 0, "Keine Vorsteuer", uncertain.vat_rate = true — die Sätze (Speisen 10 %, Getränke 20 %, Trinkgeld 0 %) kommen vom Beleg.
   GESCHÄFTSESSEN: Jede Zahlung hier geht vom Geschäftskonto ab (mit der Geschäftskarte oder per Überweisung). Eine Zahlung in einem Restaurant, Café, einer Bar, einem Beisl/Gasthaus oder Imbiss (Essen oder Trinken vor Ort — kein Supermarkt; kein Lieferdienst und keine Essenszustellung, auch wenn der Text das Restaurant nennt) ist ein Geschäftsessen (Besprechung): category = "Bewirtung", cost_account_id = das Konto namens "Besprechungskosten" aus der Kontenliste (gibt es keines, ein Bewirtungskonto wie "Bewirtungskosten"), deductibility_amount_percent = 50, requires_invoice = true. NIE "Privatentnahme", auch nicht für ein einzelnes Mittagessen an einem Wochentag; deshalb uncertain.private = false und uncertain.ba = false (war es privat, wählt der Nutzer selbst "Privatentnahmen (allgemein)"). Die Steuer wie oben. Ein Restaurant erkennst du am Empfänger und am Buchungstext (z.B. "Restaurant", "Gasthaus", "Gasthof", "Beisl", "Wirt", "Café", "Bar", "Bistro", "Pizzeria", "Trattoria", "Sushi", "Asian", "Kebab", "Imbiss") und an deinem Wissen über den Namen. Bist du nicht sicher, ob der Empfänger überhaupt ein Restaurant ist, gelten die übrigen Regeln wie bisher (Zweifel am Konto: uncertain.accounts = true).

8. ANLAGEN: Konten wie "Betriebs- und Geschäftsausstattung" oder "… (Abschreibung)" nur für einen
   Gegenstand mit Anschaffungskosten über 1.000 € (netto; brutto, wenn die Vorsteuer nicht
   abziehbar ist), dann uncertain.accounts = true. Bis 1.000 € (geringwertiges Wirtschaftsgut) das
   Konto "Geringwertige WG (Betriebsausgabe)", sofern vorhanden. Ein Abo oder eine laufende
   Lizenz ist keine Anlage.

${answerSection(owner)}`
}

// The year's accounts the answer picks from
function accountsBlock(p: Pick<ExpensePromptInput, 'costAccounts' | 'purchaseTaxAccounts'>): string {
  const costAccountList = p.costAccounts.map(a => `  ${a.id}: ${a.name}`).join('\n')
  const ptAccountList = p.purchaseTaxAccounts.map(a => `  ${a.id}: ${a.name}`).join('\n')
  return `VERFÜGBARE AUFWANDSKONTEN:
${costAccountList}

VORSTEUERKONTEN (nur diese sind für eine Ausgabe zulässig):
${ptAccountList}`
}

// The row: the payment, the bank's fields, the receipt's text. Without the CSV's own IBAN
// (column 0): it is on every row and says nothing. „Empfänger (Name)“: the payee the bank text
// names (lib/expenses/own-transfer.ts holderNameOf), empty when it names none (a card payment).
export function expenseRowPrompt(transaction: EasybankTransaction, invoiceText?: string | null): string {
  const cleanName = cleanCounterparty(transaction.counterparty)
  const payee = holderNameOf(transaction)
  const rawMeta = promptCsvFields(transaction.raw)
  return `TRANSAKTION:
- Datum: ${transaction.date}
- Gegenseite (bereinigt): ${cleanName}
- Gegenseite (original): ${transaction.counterparty}
- Empfänger (Name):${payee ? ` ${payee}` : ''}
- Betrag: €${transaction.amount.toFixed(2)}
- Richtung: Abbuchung (Ausgabe)
- Verwendungszweck: ${transaction.reference}
${rawMeta ? `\nALLE CSV-FELDER (vollständige Bankdaten):\n${rawMeta}` : ''}
${invoiceText ? `\nRECHNUNGSTEXT (aus Beleg — für die Steuer maßgeblich, sorgfältig lesen inkl. UID und MwSt-Ausweis am Ende):\n${invoiceExcerpt(invoiceText)}` : ''}`.trimEnd()
}

// The classification prompt, built from what was already fetched. Pure, so its rules
// can be tested. The business accounts named are those other than the statement's own (the
// line's column 0): a transfer can only go to another one, and the statement's IBAN is not sent.
export function buildExpensePrompt(p: ExpensePromptInput): ExpensePrompt {
  const owner = { ...p.owner, businessIbans: otherBusinessIbans(p.owner.businessIbans, p.transaction.raw?.col0) }
  return {
    system: [
      rulesBlock(owner, p.vendorHintsBlock),
      accountsBlock(p),
      `BEISPIELE AUS BESTEHENDEN BUCHUNGSREGELN:\n${p.vendorExamples || '(keine vorhanden)'}`,
      `MEINE VERGANGENEN BUCHUNGEN IN BOOKAMAT (lerne daraus welche Konten ich verwende):\n${p.pastExamples}`,
    ],
    user: expenseRowPrompt(p.transaction, p.invoiceText),
  }
}

// ── Asking Claude ────────────────────────────────────────────────────────────────

// What the classifier is given for one debit. `accounts`: the year's lists (lib/expenses/
// account-lists.ts classifierLists); `vendors`: the Buchungsregeln (the first 12 active ones are
// taught); `pastBookings`: the last months' bookamat bookings (null: they could not be read);
// `vendorHints`: the owner's; `invoiceText` and `receipt`: what the line's Gmail receipt gave
// (its text layer, what the PDF reader read of it); `owner`: Einstellungen' owner, the one
// setExpenseOwner set when not given. The guards always read the owner setExpenseOwner set
// (lib/expenses/vatin.ts, own-transfer.ts): a caller that passes `owner` passes that same one.
export type ExpenseClassifierInput = {
  transaction: EasybankTransaction
  accounts: BookamatAccounts
  vendors?: readonly Vendor[]
  pastBookings?: readonly PastBooking[] | null
  vendorHints?: readonly VendorHint[]
  invoiceText?: string | null
  receipt?: ReceiptFacts
  owner?: PromptOwner
}

// The prompt for one debit, from what the caller fetched
export function expensePromptOf(input: ExpenseClassifierInput): ExpensePrompt {
  const { accounts } = input
  return buildExpensePrompt({
    transaction: input.transaction,
    invoiceText: input.invoiceText,
    costAccounts: accounts.cost_accounts,
    purchaseTaxAccounts: expenseTaxAccounts(accounts.purchasetax_accounts),
    vendorExamples: formatVendorExamples(input.vendors ?? [], accounts),
    pastExamples: input.pastBookings === null
      ? '(Buchungshistorie nicht abrufbar)'
      : expenseExampleLines(expenseExamplesTaught(input), exampleListsOf(accounts)),
    vendorHintsBlock: formatVendorHintsBlock(input.vendorHints ?? []),
    owner: input.owner ?? currentPromptOwner(),
  })
}

// The system blocks marked for the prompt cache (at most 4 per request): the end of the
// Buchungsregeln's examples — the rules, the vendor hints, the accounts and those examples change
// only when the owner edits them — and the end of the past bookings, the last block, which every
// new booking changes. A new booking rewrites the last block's cache only.
export const CACHED_SYSTEM_BLOCKS = [2, 3] as const

// The request one classification sends: the stable system blocks, two of them marked for the
// prompt cache (CACHED_SYSTEM_BLOCKS), then the row
export function classifierRequest(prompt: ExpensePrompt) {
  const cached = new Set<number>(CACHED_SYSTEM_BLOCKS)
  return {
    model: CLASSIFIER_MODEL,
    max_tokens: CLASSIFIER_MAX_TOKENS,
    betas: [FALLBACK_BETA, STRUCTURED_OUTPUTS_BETA],
    fallbacks: 'default' as const,
    output_config: { effort: 'low' as const, format: EXPENSE_FORMAT },
    system: prompt.system.map((text, i) => ({
      type: 'text' as const,
      text,
      ...(cached.has(i) ? { cache_control: { type: 'ephemeral' as const } } : {}),
    })),
    messages: [{ role: 'user' as const, content: prompt.user }],
  }
}

export type ClassifierRequest = ReturnType<typeof classifierRequest>
// What a classification gets back: how it ended, the model that answered (with the fallback,
// not always Opus 5.6) and its content
export type ClassifierResponse = {
  stop_reason: string | null
  model?: string
  content?: readonly { type: string; text?: string }[] | null
}
// The SDK's beta messages API as the classifier calls it; tests pass a stand-in, so nothing
// reaches the network
export type ClassifierMessages = {
  create(body: ClassifierRequest, options?: Anthropic.RequestOptions): PromiseLike<ClassifierResponse>
}

let client: Anthropic | null = null
const sdkMessages = (): ClassifierMessages => ({
  create: (body, options) => {
    client ??= new Anthropic()
    return client.beta.messages.create(body, options) as PromiseLike<ClassifierResponse>
  },
})

/**
 * The answer could not be used: Claude declined it (and the fallback model too), it was cut off
 * (max_tokens) or ended any other way than end_turn, or it held no answer of the schema. The row
 * says so (`error`) and keeps no suggestion.
 */
export class ClassifierAnswerError extends Error {
  constructor(detail: string) {
    super(`KI-Vorschlag nicht lesbar — ${detail}`)
    this.name = 'ClassifierAnswerError'
    Object.setPrototypeOf(this, ClassifierAnswerError.prototype)
  }
}

// The answer as the schema holds it, or why it can't be used: how it ended first, then its text
export function readClassifierResponse(msg: ClassifierResponse): ExpenseAnswer {
  if (msg.stop_reason === 'refusal') throw new ClassifierAnswerError('Claude hat den Vorschlag abgelehnt')
  if (msg.stop_reason === SCHEMA_FAILED) throw new ClassifierAnswerError(SCHEMA_FAILED_TEXT)
  if (msg.stop_reason !== 'end_turn') {
    throw new ClassifierAnswerError(msg.stop_reason === 'max_tokens'
      ? 'Antwort der KI abgeschnitten'
      : `Antwort der KI unvollständig (${msg.stop_reason ?? 'ohne Grund'})`)
  }
  const text = (msg.content ?? []).map(b => (b.type === 'text' ? b.text ?? '' : '')).join('')
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new ClassifierAnswerError('keine gültige Antwort der KI')
  }
  const out = EXPENSE_ANSWER.safeParse(json)
  if (!out.success) throw new ClassifierAnswerError('keine gültige Antwort der KI')
  return out.data
}

// The row's message for a failed classification: the answer's own, or the API's (a timeout, an
// abort, a rate limit, an error status) as it came
export function classifierErrorText(e: unknown): string {
  if (e instanceof ClassifierAnswerError) return e.message
  const message = e instanceof Error ? e.message : String(e)
  return `KI-Vorschlag fehlgeschlagen — ${message.slice(0, 300)}`
}

// One classification's outcome: the guarded suggestion (null: Claude found no account) with
// Claude's answer as it came and the model that gave it — or why there is none
export type ClassifyResult =
  | { suggestion: AiSuggestion | null; answer: ExpenseAnswer; model: string }
  | { error: string }

/**
 * One classification of a debit by Claude Opus 5.6. `opts`: the time this call may take, its
 * retries and the signal that aborts it (Analyse's run, lib/expenses/analyse-run.ts
 * classifierOptions). null when Claude is not asked: no ANTHROPIC_API_KEY, or an anonymous card
 * row (POS without a merchant). Never throws: a failed call or an answer that can't be used is
 * `{ error }`.
 */
export async function classifyExpense(
  input: ExpenseClassifierInput,
  opts: AiCallOptions = {},
  messages: ClassifierMessages = sdkMessages(),
): Promise<ClassifyResult | null> {
  if (!classifierConfigured()) return null
  if (isNonBookable(input.transaction)) return null
  try {
    const request = classifierRequest(expensePromptOf(input))
    const msg = await withSchemaRetry(options => messages.create(request, options), opts)
    const answer = readClassifierResponse(msg)
    return { suggestion: guardedExpenseSuggestion(answer, input), answer, model: msg.model || CLASSIFIER_MODEL }
  } catch (e) {
    return { error: classifierErrorText(e) }
  }
}
