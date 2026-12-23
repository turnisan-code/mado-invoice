// „Als Buchungsregel speichern“ (PR 9c): a Buchungsregel drafted from a debit no rule books, as the
// „Kontoauszug“ page shows it — Claude's suggestion or the owner's own fields —, for the owner to
// check and save (POST /api/booking-rules, lib/expenses/input.ts parseRule). Once saved, the line
// and the later payments with its keyword are booked by the rule.
//
// What the row books, never a default of its own: the accounts, the rate, BA Betrag and BA USt,
// the country and the UID come from lib/expenses/row-defaults.ts resolveExpenseDefaults — the
// owner's fields first, then Claude's —, with what the Steuerkonto locks. (Bookmatic's „save as
// vendor“ wrote 20 % and BA 100/100 whatever the row said.) The accounts by their title in the
// year's books (decision D7): a title the year's books have twice is none, as a rule would read
// it. The statement's own Zahlungsmittelkonto is the rule's „— das des Kontoauszugs —“ (''): the
// booking takes the statement's account first anyway, and a rule then fits every business account.
//
// The panel's checks as the owner changes the draft: what keeps it from being saved, field by field
// (ruleDraftProblems), keywords so short they fit other payees too (shortKeywords), and how many of
// the page's other open lines the keywords would fit as well (keywordMatches).
//
// Pure and client-safe.
import type { BankLineReview, BookingRule } from '@/types'
import type { BookamatAccount, BookamatAccounts, EasybankTransaction, MatchedTransaction } from './types'
import { resolveExpenseDefaults, type AccountLookup } from './row-defaults'
import { accountByTitle, vendorOf } from './rules'
import { matchRules } from './rule-match'
import { statementBankAccountId } from './bank-account'
import { cleanCounterparty } from './invoice-parsing'
import { holderNameOf } from './own-transfer'
import { noRuleDebit } from './ai-answer'
import type { Prepared } from './receipt-data'

// A Buchungsregel as POST /api/booking-rules takes it
export type RuleDraft = Omit<BookingRule, 'id' | 'created_at' | 'updated_at'>

// The new rule's title: the rule's name and the month („Muster Software 07/2026“)
export const RULE_TITLE_TEMPLATE = '{vendor} {month_short}'
// What the route takes of a text, and how many keywords (lib/expenses/input.ts parseRule)
export const TEXT_MAX = 200
export const MAX_KEYWORDS = 20

// The e-mail address of a From header („Muster Software <rechnung@muster.example>“ →
// „rechnung@muster.example“), as a rule's „E-Mail-Absender“ is searched (from:…); '' for none
export function senderAddress(from: string | null | undefined): string {
  const text = (from ?? '').trim()
  const angle = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(text)
  const bare = angle ? angle[1] : /([^\s<>"',;:()[\]]+@[^\s<>"',;:()[\]]+\.[^\s<>"',;:()[\]]+)/.exec(text)?.[1]
  const address = (bare ?? '').toLowerCase()
  return address.length <= TEXT_MAX ? address : ''
}

// Whether a row is one to draft a rule from: a debit no Buchungsregel (one applied, or several to
// choose among) and no fixed rule books, not split into several lines (a rule books one line)
export const ruleFromRowFits = (
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'rule_choices'>,
  review: Pick<BankLineReview, 'lines'> | null | undefined,
): boolean => noRuleDebit(row) && !(review?.lines?.length)

// Whether a line prepared on the phone stands at 0 % only until the owner settles its amounts: the
// debit is not what they confirmed there (receipt-data.ts), and they set no rate at the line (`typed`).
// A rule drafted from it would book every later debit without Vorsteuer
export const rateStillOpen = (prepared: Pick<Prepared, 'offer' | 'holds'> | null | undefined, typed: Pick<BankLineReview, 'override'>): boolean =>
  !!prepared && (!!prepared.offer || prepared.holds.some(h => h.why === 'amount')) && !typed.override?.tax_percent

// The title a rule names an account by: the account's, when the year's list has it once; else ''
function titleOf(list: readonly BookamatAccount[] | null | undefined, id: number): string {
  if (!id) return ''
  const account = (list ?? []).find(a => Number(a.id) === id)
  if (!account) return ''
  return accountByTitle(list, account.name).id === account.id ? account.name.trim().slice(0, TEXT_MAX) : ''
}

const lookupOf = (list: readonly BookamatAccount[] | null | undefined): AccountLookup => {
  const byId = new Map((list ?? []).map(a => [Number(a.id), a]))
  return id => byId.get(id)
}

export type RuleFromRowInput = {
  // The row as the page shows it: the owner's pick and fields applied (ExpenseLines withReview)
  row: Pick<MatchedTransaction, 'transaction' | 'vendor' | 'ai_suggested'>
  // The owner's fields on the line (review.override)
  override?: Record<string, string> | null
  // The accounts of the year the line is booked in
  lists: BookamatAccounts | null | undefined
  // The From of the Gmail receipt the line keeps, if any
  sender?: string | null
}

// Who the debit pays, as a rule's name and keyword: the payee the bank text prints after its IBAN
// (lib/expenses/own-transfer.ts holderNameOf — Claude's „Empfänger (Name)“; a direct debit's
// counterparty is its purpose line, „Abo Juli 2026“, no keyword for August), else the
// counterparty's clean name (a card payment's „ZAHLDIENST *SHOP\WIEN“ → „SHOP“)
export function payeeName(tx: MatchedTransaction['transaction']): string {
  return (holderNameOf(tx).trim() || cleanCounterparty(tx.counterparty ?? '').trim()).slice(0, TEXT_MAX)
}

/**
 * The Buchungsregel the row would make: its name and keyword the payee (payeeName), the category
 * Claude gave it, the accounts, rate, BA values, country and UID the row books, the Gmail
 * receipt's sender, the title „{vendor} {month_short}“, a Beleg needed. Every value as the route
 * takes it.
 */
export function ruleFromRow({ row, override, lists, sender }: RuleFromRowInput): RuleDraft {
  const tx = row.transaction
  const costNames = new Map((lists?.cost_accounts ?? []).map(a => [Number(a.id), a.name]))
  const csvBankId = statementBankAccountId(lists?.bank_accounts, tx.raw?.col0)
  const d = resolveExpenseDefaults(
    { vendor: row.vendor, ai_suggested: row.ai_suggested }, override ?? undefined,
    id => costNames.get(id), csvBankId, lookupOf(lists?.cost_accounts),
  )
  const name = payeeName(tx)
  const ai = row.ai_suggested?.source === 'ai' ? row.ai_suggested : null
  const percent = (v: number) => (Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0)
  return {
    name,
    active: true,
    category: (ai?.category ?? '').trim().slice(0, TEXT_MAX),
    match_strings: name ? [name] : [],
    email_sender: senderAddress(sender),
    email_body_keywords: [],
    cost_account: titleOf(lists?.cost_accounts, d.costAccountId),
    tax_account: titleOf(lists?.purchasetax_accounts, d.purchasetaxAccountId),
    bank_account: d.bankAccountId && d.bankAccountId !== csvBankId ? titleOf(lists?.bank_accounts, d.bankAccountId) : '',
    tax_percent: percent(d.taxPercent),
    ba_amount: percent(d.deductAmountPercent),
    ba_tax: percent(d.deductTaxPercent),
    country: d.country.trim().toUpperCase().slice(0, TEXT_MAX),
    vatin: d.vatin.trim().slice(0, TEXT_MAX),
    title_template: RULE_TITLE_TEMPLATE,
    notes_template: '',
    amount_min: null,
    amount_max: null,
    invoice_address_match: '',
    skip_receipt: false,
  }
}

// ─── The draft as the owner changes it ───────────────────────────────────────────

// The fields of a draft the owner can change in the panel, in the panel's order
export type RuleDraftField =
  | 'name' | 'category' | 'match_strings' | 'cost_account' | 'tax_account' | 'bank_account'
  | 'tax_percent' | 'ba_amount' | 'ba_tax' | 'country' | 'vatin' | 'email_sender' | 'title_template'

// Why a field keeps the draft from being saved: empty, a number outside 0–100, too many keywords,
// a text too long
export type RuleDraftProblem = { field: RuleDraftField; problem: 'missing' | 'range' | 'tooMany' | 'tooLong' }

/**
 * What keeps a draft from being saved, field by field in the panel's order: what the route
 * refuses (lib/expenses/input.ts parseRule — a name, texts of at most TEXT_MAX characters, at
 * most MAX_KEYWORDS keywords, the rate and the BA values from 0 to 100) and what the page asks
 * before it saves (a keyword, a Steuerkonto). The fields the panel does not show are the
 * draft's own (ruleFromRow), as the route takes them. None: the draft can be saved.
 */
export function ruleDraftProblems(d: RuleDraft): RuleDraftProblem[] {
  const out: RuleDraftProblem[] = []
  const tooLong = (v: unknown) => typeof v !== 'string' || v.length > TEXT_MAX
  const percentOk = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100
  const text = (field: RuleDraftField, value: unknown, required = false) => {
    if (tooLong(value)) out.push({ field, problem: 'tooLong' })
    else if (required && !(value as string).trim()) out.push({ field, problem: 'missing' })
  }
  text('name', d.name, true)
  text('category', d.category)
  const keywords = Array.isArray(d.match_strings) ? d.match_strings : []
  if (!keywords.some(k => typeof k === 'string' && k.trim())) out.push({ field: 'match_strings', problem: 'missing' })
  else if (keywords.length > MAX_KEYWORDS) out.push({ field: 'match_strings', problem: 'tooMany' })
  else if (keywords.some(tooLong)) out.push({ field: 'match_strings', problem: 'tooLong' })
  text('cost_account', d.cost_account, true)
  text('tax_account', d.tax_account)
  text('bank_account', d.bank_account)
  for (const field of ['tax_percent', 'ba_amount', 'ba_tax'] as const) {
    if (!percentOk(d[field])) out.push({ field, problem: 'range' })
  }
  text('country', d.country)
  text('vatin', d.vatin)
  text('email_sender', d.email_sender)
  text('title_template', d.title_template)
  return out
}

// A keyword shorter than this fits other payees' payments too: a rule fits a payment by a keyword
// anywhere in its counterparty or bank text (lib/expenses/rule-match.ts matchRules)
export const SHORT_KEYWORD = 4

// The keywords shorter than SHORT_KEYWORD characters, trimmed, each once
export const shortKeywords = (keywords: readonly string[]): string[] =>
  [...new Set(keywords.map(k => k.trim()).filter(k => k && [...k].length < SHORT_KEYWORD))]

/**
 * How many of `payments` the keywords fit, as a Buchungsregel's keywords fit a payment
 * (lib/expenses/rule-match.ts matchRules: any case, anywhere in the counterparty or the bank
 * text). The amount range and the invoice address a rule may add are not counted: the draft has
 * none.
 */
export function keywordMatches(
  keywords: readonly string[],
  payments: readonly Pick<EasybankTransaction, 'counterparty' | 'reference' | 'amount'>[],
): number {
  const probe = vendorOf({
    id: 'draft', name: 'draft', active: true, category: '', match_strings: [...keywords], email_sender: '', email_body_keywords: [],
    cost_account: '', tax_account: '', bank_account: '', tax_percent: 0, ba_amount: 0, ba_tax: 0, country: '', vatin: '',
    title_template: '', notes_template: '', amount_min: null, amount_max: null, invoice_address_match: '', skip_receipt: false,
    created_at: '', updated_at: '',
  }, null)
  return payments.filter(tx => matchRules(tx, [probe]).rule !== null).length
}
