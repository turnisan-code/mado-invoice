// Claude's answer to the expense classifier (PR 9c), read and checked without asking Claude: the
// answer's fields as a suggestion (parseExpenseSuggestion) and that suggestion through the guard
// chain (guardedExpenseSuggestion). Moved out of lib/expenses/classifier.ts, which loads the
// Anthropic SDK and re-exports all of this: Mado stores the answer as it came
// (bank_lines.ai_answer) and runs these on it each time the row is built
// (lib/expenses/analyse.ts withStoredAnswer), so a new Buchungsregel, vendor hint or account list
// applies without asking Claude again.
//
// Pure and client-safe: no Anthropic SDK, no zod, no Supabase, no env variable. The owner (name,
// UID, business accounts) is the one lib/expenses/owner.ts setExpenseOwner set.
import type { AiSuggestion, BookamatAccounts, EasybankTransaction } from './types'
import { normalizeCountry } from './vat-origin'
import { applyGuards, classifierFacts, matchVendorHint, normalizeSupplierRegion, type VendorHint } from './classifier-guards'
import type { ReceiptFacts } from './receipt-facts'
import { cleanCounterparty } from './invoice-parsing'
import { statementBankAccountId } from './bank-account'

// The parts of a suggestion the model may not be sure of (Bookmatic's „certainty": niedrig cases,
// each on the part it is about; lib/expenses/classifier.ts UNCERTAIN_NOTES says when)
export const UNCERTAIN_PARTS = ['accounts', 'vat_rate', 'ba', 'receipt_needed', 'private'] as const
export type UncertainPart = (typeof UNCERTAIN_PARTS)[number]

// A model id as a number. A model that answers "6589" instead of 6589 must still match
// the account: a string id found no Steuerkonto, and every link check was skipped
// without a word. Anything else (missing, 0, not a whole number) is 0, „none“.
export const modelId = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN
  return Number.isInteger(n) && n > 0 ? n : 0
}
// A percentage from the model: 20, "20", "20 %" or "0,5"; undefined when there is none.
export const modelNumber = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v
    : typeof v === 'string' && v.trim() ? Number(v.replace('%', '').replace(',', '.').trim())
    : NaN
  return Number.isFinite(n) ? n : undefined
}

// The parts the model marked uncertain, in UNCERTAIN_PARTS' order (true, or the string)
const uncertainOf = (v: unknown): UncertainPart[] => {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  return UNCERTAIN_PARTS.filter(p => o[p] === true || o[p] === 'true')
}

// The model's JSON as an AiSuggestion, before the guards. Ids and numbers are
// converted, not cast. The country is normalised as bookamat does (UK → GB, EL → GR),
// so the region is derived from a code bookamat accepts. `uncertain` lists the parts the
// model was not sure of; any of them makes the suggestion „niedrig“.
export function parseExpenseSuggestion(
  json: Record<string, unknown>,
  fallbackTitle: string,
  bankAccountId: number
): AiSuggestion {
  const country = normalizeCountry(typeof json.country === 'string' ? json.country : '')
  // Deductibility is stored two ways that must stay consistent: percent (what the
  // bookamat payload needs) and share 0.0–1.0 (what the user's spec asked for, for
  // reporting/validation). Reconcile whichever the model filled so they never diverge.
  const rawPercent = modelNumber(json.deductibility_amount_percent)
  const rawShare = modelNumber(json.deductible_share)
  let deductibility_amount_percent: number
  if (rawShare != null && rawShare >= 0 && rawShare <= 1) {
    deductibility_amount_percent = Math.round(rawShare * 100)
  } else if (rawPercent != null && rawPercent >= 0 && rawPercent <= 100) {
    deductibility_amount_percent = rawPercent
  } else {
    deductibility_amount_percent = 100
  }
  const deductible_share = Math.round((deductibility_amount_percent / 100) * 100) / 100
  const text = (v: unknown) => (typeof v === 'string' ? v : '')
  const uncertain = uncertainOf(json.uncertain)

  return {
    cost_account_id: modelId(json.cost_account_id),
    purchasetax_account_id: modelId(json.purchasetax_account_id),
    bank_account_id: bankAccountId,
    tax_percent: modelNumber(json.tax_percent) ?? 20,
    deductibility_amount_percent,
    deductible_share,
    country,
    supplier_region: normalizeSupplierRegion(text(json.supplier_region) || undefined, country),
    vatin: text(json.vatin),
    title: (text(json.title) || fallbackTitle).slice(0, 50),
    category: text(json.category) || 'Sonstiges',
    reasoning: text(json.reasoning),
    requires_invoice: typeof json.requires_invoice === 'boolean' ? json.requires_invoice : json.requires_invoice !== 'false',
    certainty: uncertain.length ? 'niedrig' : 'hoch',
    uncertain,
  }
}

// What the guards read beside the answer: the debit, the year's lists (the Zahlungsmittelkonten
// with their IBAN: the statement's own account is found by it, never by the bank's name), the
// owner's vendor hints, and the line's receipt — its text and what the reader found
export type GuardedAnswerInput = {
  transaction: EasybankTransaction
  accounts: BookamatAccounts
  vendorHints?: readonly VendorHint[]
  invoiceText?: string | null
  receipt?: ReceiptFacts
}

// Claude's answer as the row's suggestion: parsed (the title falls back to the counterparty's
// clean name, the bank account is the statement's own), marked as the AI's, and checked by the
// guard chain with what the receipt and the bank line say. null when Claude found no account
// (skip). Pure: Mado runs it again on a stored answer whenever the row is built.
export function guardedExpenseSuggestion(answer: Record<string, unknown>, input: GuardedAnswerInput): AiSuggestion | null {
  if (answer.skip === true || answer.skip === 'true') return null
  const { transaction, accounts } = input
  const bankId = statementBankAccountId(accounts.bank_accounts, transaction.raw?.col0)
  const suggestion: AiSuggestion = { ...parseExpenseSuggestion(answer, cleanCounterparty(transaction.counterparty), bankId), source: 'ai' }
  const hint = matchVendorHint(transaction.counterparty, input.vendorHints ?? [])
  return applyGuards(suggestion, accounts, classifierFacts({
    transaction,
    invoiceText: input.invoiceText,
    receipt: input.receipt,
    // VAT shown: by the model's own reading too
    modelForeignVat: answer.foreign_vat,
    hintCountry: hint ? hint.country || '' : undefined,
  }))
}
