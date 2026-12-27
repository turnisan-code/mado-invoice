// What the fact guards say of a card receipt the owner prepared on the phone (Job 2), before its line
// may be ticked by itself: „Passt“ confirmed the figures and named a Steuerkonto, not that a car's
// fuel, a laptop or a Buchungsregel that does not fit is booked right. Claude's answers go through
// these guards (classifier-guards.ts) and a rule's row through its own (rule-facts.ts); a prepared line
// may have neither. Notes only, each a reason not to tick (receipt-data.ts withReceiptData): the
// owner's accounts stay as they are.
//
// Pure, but run on the server only: the page has no text of the receipt.
import type { BankLineHandRead } from '@/types'
import type { AiSuggestion, BookamatAccounts, MatchedTransaction } from './types'
import type { LineReceipt } from './ai-answer'
import { classifierFacts, type GuardFacts } from './classifier-guards'
import { assetVerdict, carVerdict } from './expense-guards'
import { otherMerchantAbroad } from './photo-match'
import { resolveExpenseDefaults } from './row-defaults'
import { ruleFactNotes } from './rule-facts'
import { regionOfCountry } from './vat-origin'

export function receiptChecks(a: {
  // The row, and its fields as they would be booked: the owner's at the line, the phone's, the row's own
  row: MatchedTransaction; override: Record<string, string> | undefined
  // Never the guest: the guards read a car cost from the title („Tanja Tankstelle“)
  merchant: string
  // The owner said on the phone that it is a rental car
  rental: boolean
  hand: Pick<BankLineHandRead, 'photo' | 'read'>; receipt: LineReceipt; lists: BookamatAccounts | null
}): string[] {
  const { row, lists, hand, receipt, rental } = a
  // The line says so already (receipt-data.ts)
  if (!lists) return []
  const d = resolveExpenseDefaults(row, a.override, id => lists.cost_accounts.find(c => Number(c.id) === id)?.name)
  const facts: GuardFacts = {
    ...classifierFacts({ transaction: row.transaction, invoiceText: receipt.text, receipt: receipt.facts }),
    // A photo has no text, so the facts take it as not read; but it was, and its answer decides
    carCost: rental ? 'rental' : hand.photo ? hand.photo.car_cost : undefined,
  }
  const notes: string[] = []
  // A Steuerkonto the fitting rule books was settled with the rule; a car's cost only together with its
  // Vorsteuerkonto: a rule without Vorsteuer says nothing of the 20 % the phone books there
  const byRule = d.costAccountId === Number(row.vendor?.cost_account_id)
  const taxByRule = byRule && d.purchasetaxAccountId === Number(row.vendor?.purchasetax_account_id)
  if (!taxByRule) {
    const s: AiSuggestion = {
      cost_account_id: d.costAccountId, purchasetax_account_id: d.purchasetaxAccountId, bank_account_id: 0, tax_percent: d.taxPercent,
      deductibility_amount_percent: d.deductAmountPercent, country: d.country, supplier_region: regionOfCountry(d.country), vatin: d.vatin,
      title: a.merchant, category: '', reasoning: '', requires_invoice: true, source: 'rule',
    }
    const car = carVerdict(s, lists, facts, false)
    // A rental the owner named, booked without Vorsteuer already: the note would only repeat it
    if (car?.note && !(rental && !car.wrong)) notes.push(car.note)
    const asset = byRule ? null : assetVerdict(s, lists, facts, false)
    if (asset?.note) notes.push(asset.note)
  }
  if (row.vendor) notes.push(...ruleFactNotes(row.vendor, lists, facts))
  // Never attached by itself (photo-match.ts), but the owner can choose it: Vorsteuer from another's bill
  if (otherMerchantAbroad(row.transaction, { merchant: a.merchant, country: d.country || hand.photo?.country, vatin: d.vatin || hand.read?.vatin })) {
    notes.push('Beleg aus Österreich, Kartenzahlung bei einem anderen Händler im Ausland — richtige Abbuchung?')
  }
  return notes
}
