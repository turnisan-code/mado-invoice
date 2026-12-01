// The owner as the expense engine knows them, from Mado's Einstellungen: their name (an own
// transfer is one to an account they hold), their UID (never a supplier's or a client's) and
// their business accounts (the IBAN on their invoices and any other, „Eigene Geschäftskonten“:
// a transfer between them is no Privatentnahme). Bookmatic kept these as constants.
//
// Pure and client-safe. The server sets the owner per request before it runs the engine;
// the page sets it from the settings it was given, so both read the same.
import { setOwnVatin } from './vatin'
import { normIban, setOwner } from './own-transfer'

export type ExpenseOwner = { name: string; vatin: string; businessIbans: string[] }

export type OwnerSettings = {
  owner_name?: string | null
  uid_number?: string | null
  iban?: string | null
  own_ibans?: readonly string[] | null
}

export function expenseOwnerOf(settings: OwnerSettings): ExpenseOwner {
  return {
    name: (settings.owner_name ?? '').trim(),
    vatin: (settings.uid_number ?? '').trim(),
    businessIbans: [settings.iban ?? '', ...(settings.own_ibans ?? [])].filter(v => v.trim() !== ''),
  }
}

export function setExpenseOwner(owner: ExpenseOwner): void {
  setOwnVatin(owner.vatin)
  setOwner({ name: owner.name, businessIbans: owner.businessIbans })
}

// The owner's business accounts other than a statement's own (its IBAN: the line's column 0,
// bank_lines.statement_iban), compared without spaces and case: what the classifier may name as
// „the other business account“. The statement's own IBAN is never sent to Claude.
export function otherBusinessIbans(businessIbans: readonly string[], statementIban: string | null | undefined): string[] {
  const own = normIban(statementIban)
  return businessIbans.filter(iban => !own || normIban(iban) !== own)
}
