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
// Pure and client-safe.
import type { BankLineReview, BookingRule } from '@/types'
import type { BookamatAccount, BookamatAccounts, MatchedTransaction } from './types'
import { resolveExpenseDefaults, type AccountLookup } from './row-defaults'
import { accountByTitle } from './rules'
import { statementBankAccountId } from './bank-account'
import { cleanCounterparty } from './invoice-parsing'
import { holderNameOf } from './own-transfer'
import { noRuleDebit } from './ai-answer'

// A Buchungsregel as POST /api/booking-rules takes it
export type RuleDraft = Omit<BookingRule, 'id' | 'created_at' | 'updated_at'>

// The new rule's title: the rule's name and the month („Muster Software 07/2026“)
export const RULE_TITLE_TEMPLATE = '{vendor} {month_short}'
// What the route takes of a text (lib/expenses/input.ts parseRule)
const TEXT_MAX = 200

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
