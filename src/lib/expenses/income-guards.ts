// What Mado makes of the income classifier's answer (PR 9c), for a credit that pays no Mado
// invoice: what the classifier is offered, the past bookings it learns from, and the checks
// every answer goes through before its row shows it. Ported from Bookmatic's lib/matcher.ts
// enrichIncome (the chain after classifyIncomeTransaction), lib/income-classifier.ts (the
// answer's reading, formatPastIncomeExamples) and lib/drive-invoices.ts (invoiceNumberQuestion).
//
// The deliberate fix (Bookmatic audit P2-10): Bookmatic offered every Umsatz- and Vorsteuerkonto
// of the year beside the Ertragskonten. Here each Ertragskonto comes with the Umsatzsteuerkonten
// bookamat links to it, sales side only (offeredRevenueAccounts), and an answer whose
// Umsatzsteuerkonto was not offered with its Ertragskonto is never taken on trust
// (flagUnofferedVat).
//
// Pure and client-safe: a stored answer is checked again each time its row is built, so a new
// Buchungsregel or account list applies without asking Claude again. The call itself is
// lib/expenses/income-classifier.ts.
import type { AiIncomeSuggestion, BookamatAccount, BookamatAccounts, EasybankTransaction, UncertainPart } from './types'
import { bankTextOf, guardRevenueAccount, namesInterest } from './revenue-account'
import { isPurchaseTaxAccount, linkedTaxAccounts } from './tax-accounts'
import { resolveExampleAccount } from './rule-accounts'
import {
  authorityMentionNoteOf, flagAuthorityMention, flagOwnAccountCredit, flagRefundQuestion, isOwnCredit, ownCreditNote, refundQuestion,
  type RuleKeywords,
} from './refunds'
import { cleanCounterparty, extractIncomeInvoiceNumber, incomeInvoiceNumbers } from './invoice-parsing'
import { counterpartyAccountOf } from './own-transfer'
import { counterpartyVatin } from './vatin'
import { normalizeCountry } from './vat-origin'
import { statementBankAccountId } from './bank-account'

// The year's lists the classifier and its checks read: the Ertragskonten with the
// Umsatzsteuerkonten each links, every Umsatz-/Vorsteuerkonto with bookamat's group, the
// Zahlungsmittelkonten with their IBAN (lib/expenses/accounts.ts readExpenseAccounts)
export type IncomeLists = Pick<BookamatAccounts, 'revenue_accounts' | 'purchasetax_accounts' | 'bank_accounts'>

// Where the classifier says it is unsure, field by field
export type FieldUncertainty = { account: boolean; vat: boolean }
// A suggestion of the classifier, with where it said it is unsure (on a row this becomes the
// array form every suggestion carries: incomeUncertainParts)
export type IncomeSuggestion = AiIncomeSuggestion & { uncertain?: FieldUncertainty }

// The classifier's per-field uncertainty in the shape every row's suggestion carries
// („Unsicher“ on the page): its Ertragskonto → 'accounts', its Umsatzsteuerkonto or rate → 'vat_rate'
export function incomeUncertainParts(u: FieldUncertainty | null | undefined): Extract<UncertainPart, 'accounts' | 'vat_rate'>[] {
  return [...(u?.account ? ['accounts' as const] : []), ...(u?.vat ? ['vat_rate' as const] : [])]
}

// A credit as the checks read it: the line, the year's lists, the Buchungsregeln (the refund
// question, lib/expenses/refunds.ts refundQuestion)
export type IncomeContext = {
  tx: EasybankTransaction
  lists: IncomeLists | null | undefined
  vendors?: readonly RuleKeywords[]
}

// A credit as the invoice-number question reads it (an EasybankTransaction)
type CreditText = Pick<EasybankTransaction, 'counterparty' | 'reference'> & { raw?: EasybankTransaction['raw'] | null }

const joinNotes = (...parts: (string | null | undefined)[]): string | null => parts.filter(Boolean).join(' · ') || null

// ─── What the classifier is offered (P2-10) ──────────────────────────────────

export type OfferedRevenueAccount = { account: BookamatAccount; taxAccounts: BookamatAccount[] }

/**
 * The Ertragskonten the classifier is offered, each with the Umsatzsteuerkonten it may take: the
 * sales side of those bookamat links to it, resolved against the year's list for their group
 * (lib/expenses/tax-accounts.ts linkedTaxAccounts; an Ertragskonto that links none: the whole sales
 * side, as the page and the guard read it). Never a Vorsteuerkonto, never a Steuerkonto.
 */
export function offeredRevenueAccounts(lists: IncomeLists | null | undefined): OfferedRevenueAccount[] {
  return (lists?.revenue_accounts ?? []).map(account => ({
    account,
    taxAccounts: linkedTaxAccounts(lists?.purchasetax_accounts, account.purchasetaxaccounts, 'sales'),
  }))
}

// The Umsatzsteuerkonto of an answer was not offered with its Ertragskonto: a Vorsteuerkonto,
// another Ertragskonto's, an id the year lacks (`vat` its name, else „#id“), or none (null)
export const unofferedVatNote = (vat: string | null, account: string): string =>
  vat
    ? `⚠ Umsatzsteuerkonto „${vat}“ ist beim Ertragskonto „${account}“ nicht erlaubt — in den Details ein erlaubtes wählen.`
    : `⚠ Kein Umsatzsteuerkonto von der KI zum Ertragskonto „${account}“ — in den Details eines wählen.`

/**
 * P2-10's other half, on the answer as the account guard left it: an Umsatzsteuerkonto that was
 * not offered with its Ertragskonto is unsure, the note first. Its id stays: the booking's
 * validation names the accounts allowed, and the owner picks. An Ertragskonto the year's list
 * lacks is left to the account guard (it said so already); a fixed rule's suggestion is left
 * alone.
 */
export function flagUnofferedVat<T extends AiIncomeSuggestion>(s: T, lists: IncomeLists | null | undefined): { suggestion: T; note: string | null } {
  if (s.source === 'rule') return { suggestion: s, note: null }
  const offer = offeredRevenueAccounts(lists).find(o => Number(o.account.id) === Number(s.revenue_account_id))
  if (!offer) return { suggestion: s, note: null }
  const vatId = Number(s.vat_account_id) || 0
  if (vatId && offer.taxAccounts.some(a => Number(a.id) === vatId)) return { suggestion: s, note: null }
  const named = vatId ? ((lists?.purchasetax_accounts ?? []).find(a => Number(a.id) === vatId)?.name.trim() ?? `#${vatId}`) : null
  const note = unofferedVatNote(named, offer.account.name.trim())
  return { suggestion: { ...s, certainty: 'niedrig', reasoning: `${note} ${s.reasoning || ''}`.trim() }, note }
}

// ─── Past bookings as examples ───────────────────────────────────────────────

// A past bookamat booking as the examples read it (bookamat's list of bookings)
export type IncomeExampleBooking = {
  title?: string | null
  country?: string | null
  amounts?: readonly {
    group?: string | number | null
    costaccount?: { id?: number; name?: string } | null
    purchasetaxaccount?: { id?: number; name?: string } | null
    tax_percent?: string | number | null
  }[] | null
}
type AccountRef = { id: number; name: string; group?: string | number | null }

// A booking all of whose lines are on one side: bookamat marks each line "2" (expense) or
// "1" (income). A booking without groups, or a mixed one, is neither.
const bookingInGroup = (b: IncomeExampleBooking, group: '1' | '2'): boolean =>
  !!b.amounts?.length && b.amounts.every(a => a.group != null && String(a.group) === group)

// An example's account as the year's lists know it (lib/expenses/rule-accounts.ts
// resolveExampleAccount): its id there, `?` when it has none; without the lists as given
const exampleAccountText = (a: { id?: number; name?: string } | null | undefined, list: readonly AccountRef[] | undefined): string => {
  if (!a) return '— (keins)'
  const r = resolveExampleAccount(a, list ? [...list] : null)
  return `${r.id ?? '?'} (${r.name || '?'})`
}

/**
 * The past bookings a credit's prompt teaches, in the order read: income bookings only (every
 * line group "1"; an expense booking would teach Vorsteuerkonten as income), and none whose
 * Umsatzsteuerkonto is a Vorsteuerkonto (P2-10: none is ever offered). At most ten.
 * `resolveWith`: as formatPastIncomeExamples.
 */
export function taughtIncomeExamples<T extends IncomeExampleBooking>(
  bookings: readonly T[],
  resolveWith?: { revenue: readonly AccountRef[]; tax: readonly AccountRef[] },
): T[] {
  return bookings
    .filter(b => bookingInGroup(b, '1'))
    .filter(b => {
      const pt = b.amounts![0].purchasetaxaccount
      if (!pt) return true
      // The side of the account the line names (across years: the one of that name)
      const id = resolveWith ? resolveExampleAccount(pt, [...resolveWith.tax]).id : null
      const known = id != null ? resolveWith?.tax.find(a => Number(a.id) === id) : undefined
      return !isPurchaseTaxAccount(known ?? { id: Number(pt.id) || 0, name: pt.name ?? '' })
    })
    .slice(0, 10)
}

/**
 * Few-shot lines from past bookamat bookings: the ones taughtIncomeExamples keeps. `resolveWith`:
 * the lists of the year set; each account is printed by its id there (the examples span two
 * years' books in January). Without them, as given.
 */
export function formatPastIncomeExamples(
  bookings: readonly IncomeExampleBooking[],
  resolveWith?: { revenue: readonly AccountRef[]; tax: readonly AccountRef[] },
): string {
  return incomeExampleLines(taughtIncomeExamples(bookings, resolveWith), resolveWith)
}

// The lines of the past bookings taught, `resolveWith` as formatPastIncomeExamples
export function incomeExampleLines(
  taught: readonly IncomeExampleBooking[],
  resolveWith?: { revenue: readonly AccountRef[]; tax: readonly AccountRef[] },
): string {
  return taught
    .map(b => {
      const amt = b.amounts![0]
      return `- "${b.title ?? ''}" → ` +
        `Ertragskonto: ${exampleAccountText(amt.costaccount, resolveWith?.revenue)}, ` +
        `USt: ${exampleAccountText(amt.purchasetaxaccount, resolveWith?.tax)}, ` +
        `${amt.tax_percent ?? '?'}% Steuer` +
        (b.country ? `, Land: ${b.country}` : '')
    })
    .join('\n') || '(keine Vergangenheitsbuchungen verfügbar)'
}

// ─── A credit without an invoice number, or with several (Bookmatic D1) ──────

// The Mado question: most client credits without a number were Mado invoices' payments
export const NO_NUMBER_MADO_NOTE = '⚠ Keine Rechnungsnummer im Buchungstext — eine Mado-Rechnung? Dann in Mado als bezahlt erfassen und hier nicht buchen.'
// A credit that is a Mado document's money asks no more whether it is one: the Mado question out
// of its note (Bookmatic lib/drive-invoices.ts withoutMadoQuestion)
export const withoutMadoQuestion = (note: string | null | undefined): string | null =>
  (note || '').split(' · ').filter(p => p && p !== NO_NUMBER_MADO_NOTE).join(' · ') || null
// Several numbers: one booking for the whole credit. Bookmatic said that only the first was
// searched in Drive and attached; Mado searches no invoice for such a credit, so the note says
// only what to check.
export const severalNumbersNote = (numbers: readonly string[]): string =>
  `⚠ Mehrere Rechnungsnummern im Buchungstext (${numbers.join(', ')}) — Titel und Belege prüfen`

/**
 * Whether a credit is asked whether it pays a Mado invoice: its bank text names no invoice
 * number (the strict reader, extractIncomeInvoiceNumber), and it is no Privateinlage, from none
 * of the owner's own accounts (their own rule and questions speak, lib/expenses/refunds.ts
 * isOwnCredit) and not the bank's own interest posting: interest its bank text names, with no
 * paying account. A client's credit always has one — „inkl. Verzugszinsen“ is asked.
 */
export function asksMadoQuestion(tx: CreditText): boolean {
  return !extractIncomeInvoiceNumber(tx) && !isOwnCredit(tx) && !(namesInterest(tx) && !counterpartyAccountOf(tx))
}

/**
 * What a credit's invoice numbers (`numbers`: the strict reader's, incomeInvoiceNumbers) ask of
 * its row: none and the Mado question applies (asksMadoQuestion) — NO_NUMBER_MADO_NOTE; several —
 * the note names them all; else nothing. `note` goes into the row's note; `unsure`: the
 * suggestion becomes „niedrig“, whatever its account.
 */
export function invoiceNumberQuestion(
  tx: CreditText,
  numbers: readonly string[] = incomeInvoiceNumbers(tx),
): { note: string | null; unsure: boolean } {
  if (numbers.length > 1) return { note: severalNumbersNote(numbers), unsure: true }
  if (!numbers.length && asksMadoQuestion(tx)) return { note: NO_NUMBER_MADO_NOTE, unsure: true }
  return { note: null, unsure: false }
}

// ─── The answer, read ────────────────────────────────────────────────────────

// The classifier said where it is unsure: the note in front of its reasoning
export const uncertainNote = (u: FieldUncertainty): string | null =>
  u.account && u.vat ? '⚠ KI unsicher beim Ertragskonto und bei der Umsatzsteuer (Konto oder Satz) — bitte prüfen.'
  : u.account ? '⚠ KI unsicher beim Ertragskonto — bitte prüfen.'
  : u.vat ? '⚠ KI unsicher bei der Umsatzsteuer (Konto oder Satz) — bitte prüfen.'
  : null

// An id of the answer as a number: anything that is no whole number above 0 is 0, „none“
const answerId = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN
  return Number.isInteger(n) && n > 0 ? n : 0
}
// A rate of the answer: 20, "20", "20 %" or "4,9"; undefined when there is none
const answerNumber = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v
    : typeof v === 'string' && v.trim() ? Number(v.replace('%', '').replace(',', '.').trim())
    : NaN
  return Number.isFinite(n) ? n : undefined
}
const answerText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * The classifier's answer as a suggestion, before the checks, or null when it said the credit is
 * not bookable (`skip`). Read field by field, never cast (a stored answer is read again): the ids
 * as whole numbers (0 = none), the rate (20 when it gave none), the country as bookamat reads it
 * (UK → GB), never the owner's own UID, the title at most 50 characters (else the payer). The
 * Zahlungsmittelkonto is the statement's own (by its IBAN, column 0), never the model's. „hoch“
 * only when it said „hoch“ and no field is unsure; any other word is „niedrig“. Where it is unsure
 * the note goes in front of its reasoning.
 */
export function incomeSuggestionOf(
  answer: Readonly<Record<string, unknown>>,
  tx: EasybankTransaction,
  lists: IncomeLists | null | undefined,
): IncomeSuggestion | null {
  if (answer.skip === true) return null
  const u = answer.uncertain && typeof answer.uncertain === 'object' ? answer.uncertain as Record<string, unknown> : {}
  const uncertain: FieldUncertainty = { account: u.account === true, vat: u.vat === true }
  const note = uncertainNote(uncertain)
  const reasoning = answerText(answer.reasoning)
  return {
    revenue_account_id: answerId(answer.revenue_account_id),
    vat_account_id: answerId(answer.vat_account_id),
    bank_account_id: statementBankAccountId(lists?.bank_accounts, tx.raw?.col0),
    vat_percent: answerNumber(answer.vat_percent) ?? 20,
    country: normalizeCountry(answerText(answer.country)),
    vatin: counterpartyVatin(answerText(answer.vatin)),
    title: (answerText(answer.title) || cleanCounterparty(tx.counterparty)).slice(0, 50),
    category: answerText(answer.category) || 'Dienstleistung',
    reasoning: note ? `${note} ${reasoning}`.trim() : reasoning,
    certainty: answerText(answer.certainty).toLowerCase() === 'hoch' && !note ? 'hoch' : 'niedrig',
    source: 'ai',
    uncertain,
  }
}

// ─── The checks, in Bookmatic's order ────────────────────────────────────────

/**
 * The checks every suggestion of the classifier goes through, in the order of Bookmatic's
 * enrichIncome:
 * 1. the income account guard (lib/expenses/revenue-account.ts): a client's payment on
 *    „Einnahmen“, moved there unsure with a note; Privateinlagen left to the checks below; the
 *    Finanzamt's refund, interest the bank text names, an asset's sale and „Sonstige Einnahmen“
 *    kept and asked;
 * 2. P2-10: an Umsatzsteuerkonto not offered with the Ertragskonto it now has (flagUnofferedVat);
 * 3. a credit from one of the owner's own accounts, or any Privateinlage the fixed rule did not
 *    take (flagOwnAccountCredit, judged by the name of the Ertragskonto it now has);
 * 4. a text naming the Finanzamt or the Sozialversicherung though someone else paid
 *    (flagAuthorityMention);
 * 5. a payer and a text that point different ways as to a Buchungsregel (flagRefundQuestion);
 * 6. the invoice-number question: none (a Mado invoice?) or several — „niedrig“, whatever the
 *    account.
 * Each unsure check puts its note in front of the reasoning. `note`: the row's note — the
 * account guard's first (the collapsed row shows it before the reasoning), then P2-10's, the
 * authority or refund question, the invoice-number question.
 */
export function guardIncomeSuggestion(s: IncomeSuggestion, ctx: IncomeContext): { suggestion: IncomeSuggestion; note: string | null } {
  const { tx, lists } = ctx
  const vendors = ctx.vendors ?? []
  const revenueAccounts = lists?.revenue_accounts ?? []
  const guarded = guardRevenueAccount({ ...s, source: 'ai' as const }, {
    revenueAccounts, taxAccounts: lists?.purchasetax_accounts, bankText: bankTextOf(tx),
  })
  const offered = flagUnofferedVat(guarded.suggestion, lists)
  const name = revenueAccounts.find(a => a.id === offered.suggestion.revenue_account_id)?.name
  const checked = flagRefundQuestion(flagAuthorityMention(flagOwnAccountCredit(offered.suggestion, tx, name), tx), tx, vendors)
  const question = invoiceNumberQuestion(tx)
  const suggestion = question.unsure ? { ...checked, certainty: 'niedrig' as const } : checked
  const mentionNote = authorityMentionNoteOf(tx) ?? refundQuestion(tx, vendors)
  return { suggestion, note: joinNotes(guarded.note, offered.note, mentionNote, question.note) }
}

/**
 * The row's note when it has no suggestion (the classifier said it is not bookable, or failed):
 * the authority or refund question, a credit from one of the owner's own accounts
 * (lib/expenses/refunds.ts ownCreditNote), the invoice-number question.
 */
export function unsuggestedIncomeNote(tx: EasybankTransaction, vendors: readonly RuleKeywords[] = []): string | null {
  return joinNotes(authorityMentionNoteOf(tx) ?? refundQuestion(tx, vendors), ownCreditNote(tx), invoiceNumberQuestion(tx).note)
}

// What a credit's row gets from an answer: the checked suggestion, always „Prüfen“ (a guess of
// the AI is never ready, PDF or not: Bookmatic audit P1-5), with the row's note; or, when the
// classifier said it is not bookable, none — the owner's to fill in
export type IncomeOutcome =
  | { suggestion: IncomeSuggestion; status: 'needs_review'; note: string | null }
  | { suggestion: null; status: 'unknown'; note: string | null }

export function incomeOutcomeOf(answer: Readonly<Record<string, unknown>>, ctx: IncomeContext): IncomeOutcome {
  const s = incomeSuggestionOf(answer, ctx.tx, ctx.lists)
  if (!s) return { suggestion: null, status: 'unknown', note: unsuggestedIncomeNote(ctx.tx, ctx.vendors) }
  const g = guardIncomeSuggestion(s, ctx)
  return { suggestion: g.suggestion, status: 'needs_review', note: g.note }
}
