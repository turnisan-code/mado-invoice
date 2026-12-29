// Mado's Analyse of a statement line (PR 9a, 9b, 9c): what Bookmatic's Analyse (lib/matcher.ts
// enrichExpense, processExpenseTransaction, processIncomeTransaction, findCsvDuplicates) makes
// of a line, without a Drive invoice. The receipt a debit's Gmail search found (PR 9b) is stored
// on the line and given to its row here (ExpenseLineState.found); so is Claude's last answer for
// the line (PR 9c, bank_lines.ai_answer), checked by the guards each time the row is built.
// A debit: the fixed rules (a transfer to the owner's own account, a card issuer's
// settlement), then the Buchungsregeln; any other debit gets Claude's suggestion, or is the
// owner's to fill in (withStoredAnswer). A credit that pays no Mado invoice (the „Einnahmen“ tab
// decides that): a refund of an expense is said and not booked, a Privateinlage follows its
// fixed rule, any other gets Claude's suggestion or is the owner's. A Buchungsregel's row is
// checked by the fact guards as notes (decision D20, withRuleFactNotes). Then every line is
// checked against the bookings Bookamat already has.
//
// Pure and client-safe: the server and the page run it on the same inputs. Only SDK-free
// modules: Claude is asked elsewhere (lib/expenses/classify.ts).
import type {
  AiSuggestion, BookamatAccounts, DuplicateInfo, EasybankTransaction, GmailCandidate, MatchedIncomeTransaction, MatchedTransaction, Vendor,
} from './types'
import type { BankLineAiAnswer, BankLineReview } from '@/types'
import {
  findCounterpartyAccount, ownerNameWithExtras, ownTransfer, ownTransferExpenseSuggestion, withInvoiceQuestion,
  OWN_BUSINESS_IBANS, type OwnTransfer,
} from './own-transfer'
import { cardSettlement, cardSettlementExpenseRow } from './card-settlement'
import {
  generateTitle, matchRules, otherRuleBookedNote, otherRuleBooking, ownRuleOverride, pickRule, receiptRuleIds, ruleChoiceStatus,
  ruleOutcome, ruleRowStatus, tiedRuleBookings, titleForMonth,
} from './rule-match'
import { amazonRefundOf, authorityMentionNoteOf, privateDepositKind, refundNote, refundQuestion, refundReason, PRIVATE_DEPOSIT_GUESS_NOTE } from './refunds'
import { statementBankAccountId } from './bank-account'
import { assignDuplicates, bankRows, nearBankDate, windowFor, yearEndOf, yearKey, type BookingLite, type DuplicateMatch } from './duplicates'
import { bookingDateOf } from './booking-dates'
import { cleanCounterparty, emailDateToIso, extractInvoiceNumberFromReference, incomeInvoiceNumbers, incomeTitle } from './invoice-parsing'
import { receiptDoubt, RECEIPT_NO_TEXT_NOTE, type ReceiptPick, type ReceiptRead, type ReceiptVia } from './receipt-match'
import { ruleAddressDroppedNote } from './rule-match'
import { guardedExpenseSuggestion, parseExpenseSuggestion } from './classifier-answer'
import { classifierFacts, type VendorHint } from './classifier-guards'
import { incomeOutcomeOf, incomeUncertainParts, unsuggestedIncomeNote } from './income-guards'
import { ruleFactNotes } from './rule-facts'
import {
  belegFree, belegRequired, fixedRuleDebit, noRuleDebit, AI_LISTS_MISSING_NOTE, AI_OUTDATED_NOTE, AI_SKIPPED_NOTE, BELEG_NET_NOTE, HAND_RECEIPT_AI_NOTE,
  type LineReceipt,
} from './ai-answer'

const EMPTY_RECEIPT = {
  gmail_message_id: null,
  gmail_subject: null,
  gmail_date: null,
  pdf_attachment_name: null,
  pdf_base64: null,
  extracted_invoice_date: null,
  extracted_invoice_number: null,
  extracted_amount: null,
} as const

const join = (...parts: (string | null | undefined)[]): string | null => parts.filter(Boolean).join(' · ') || null

// ─── Debits ──────────────────────────────────────────────────────────────────

// Moved from Bookmatic lib/matcher.ts
export const OWN_TRANSFER_RULE_NOTE = 'Feste Regel: Überweisung auf dein eigenes Konto'
export const OWN_TRANSFER_ACCOUNTS_MISSING_NOTE = '⚠ Überweisung auf dein eigenes Konto — Konto „Privatentnahmen (allgemein)“ oder „Keine Vorsteuer“ fehlt in bookamat: dort anlegen oder selbst ein Konto wählen'
export const OWN_TRANSFER_LISTS_MISSING_NOTE = '⚠ Überweisung auf dein eigenes Konto — Konten von bookamat nicht ladbar: Steuerkonto „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 % selbst wählen oder neu analysieren'

// Moved from Bookmatic lib/ai-classifier.ts: a debit to an account of the owner's that the
// fixed rule did not take (one of the owner's business accounts; a holder that is the owner's
// name with a title or „e.U.“) is no business expense, and which it is is the owner's call
export const OWN_BUSINESS_DEBIT_NOTE = '⚠ Überweisung auf dein anderes Geschäftskonto — keine Ausgabe und keine Privatentnahme: hier nicht buchen, in bookamat als Übertrag zwischen den Zahlungsmittelkonten erfassen.'
export const ownAccountNote = (holder: string): string =>
  `⚠ Empfänger trägt deinen Namen („${holder}“) — eine Umbuchung zwischen deinen Konten oder eine Privatentnahme, keine Betriebsausgabe? Privatentnahme: Steuerkonto „Privatentnahmen (allgemein)“, „Keine Vorsteuer“, 0 %; Umbuchung: hier nicht buchen.`

export function ownAccountNoteOf(tx: EasybankTransaction): string | null {
  if (ownTransfer(tx)) return null
  const account = findCounterpartyAccount(tx.raw?.col1 ?? tx.reference, tx.raw?.col0)
  if (!account) return null
  if (OWN_BUSINESS_IBANS.includes(account.iban)) return OWN_BUSINESS_DEBIT_NOTE
  return ownerNameWithExtras(account.holder) ? ownAccountNote(account.holder) : null
}

// The statement's own Zahlungsmittelkonto (its IBAN is the line's column 0)
export const lineBankAccountId = (tx: EasybankTransaction, lists: Pick<BookamatAccounts, 'bank_accounts'> | null | undefined): number =>
  statementBankAccountId(lists?.bank_accounts, tx.raw?.col0)
// …and its name, which an account keeps from year to year; null when no account is the statement's
export const lineBankName = (tx: EasybankTransaction, lists: Pick<BookamatAccounts, 'bank_accounts'> | null | undefined): string | null =>
  lists?.bank_accounts.find(a => a.id === lineBankAccountId(tx, lists))?.name ?? null

export function ownTransferExpenseRow(tx: EasybankTransaction, own: OwnTransfer, lists?: BookamatAccounts | null): MatchedTransaction {
  const suggestion = lists ? ownTransferExpenseSuggestion(own, lists, lineBankAccountId(tx, lists)) : null
  const missing = withInvoiceQuestion(lists ? OWN_TRANSFER_ACCOUNTS_MISSING_NOTE : OWN_TRANSFER_LISTS_MISSING_NOTE, own)
  return {
    transaction: tx,
    vendor: null,
    confidence: 0,
    ...EMPTY_RECEIPT,
    title: 'Privatentnahme',
    status: suggestion ? 'needs_review' : 'unknown_vendor',
    match_note: suggestion ? OWN_TRANSFER_RULE_NOTE : missing,
    ai_suggested: suggestion ?? undefined,
  }
}

// The Gmail search's outcome a line keeps (bank_lines.receipt_search, PR 9b), as Bookmatic's
// GmailFind gave it to the row (lib/expenses/gmail-receipt.ts): the receipt attached — its e-mail
// and part, the e-mail's text for the rules' „E-Mail enthält“ —, how it was proven, what Claude
// read and its text layer; what was found and not attached; the notes and the failed searches
export type StoredGmailFind = {
  chosen: {
    messageId: string; partId: string | null; fileName: string; subject: string; date: string | null
    via: ReceiptVia; bodyText?: string
  } | null
  check: ReceiptPick['check']
  read: ReceiptRead | null
  text: string | null
  note: string | null
  plainNote: string | null
  candidates: GmailCandidate[]
  failed: string[]
}

export type ExpenseLineState = {
  // The rule the owner picked among those that fit equally („Regel wählen“)
  ruleId?: string | null
  // A Beleg uploaded by hand: a Buchungsregel's row needs nothing more
  receipt?: boolean
  // What the line's Gmail search found (PR 9b)
  found?: StoredGmailFind | null
}

/**
 * A debit's row (Bookmatic lib/matcher.ts enrichExpense, without the AI: PR 9c). An own transfer
 * and a card issuer's settlement first, by their fixed rules, before any Buchungsregel or receipt.
 * Then the Buchungsregeln, first without the receipt's text; with the receipt the line's Gmail
 * search attached, a rule whose invoice address is not on it drops out. The receipt's fields as
 * Bookmatic's Analyse filled them: its e-mail and part, the invoice number read (else the bank
 * text's), the invoice date read (else the e-mail's), the euro total, how it was proven, what was
 * found and not attached unless the receipt is proven, the rules whose sender sent it.
 */
export function analyseExpense(
  tx: EasybankTransaction, vendors: readonly Vendor[], lists: BookamatAccounts | null | undefined, state: ExpenseLineState = {},
): MatchedTransaction {
  const own = ownTransfer(tx)
  if (own) return ownTransferExpenseRow(tx, own, lists)
  const settlement = cardSettlement(tx)
  if (settlement) {
    const named = matchRules(tx, [...vendors])
    return cardSettlementExpenseRow(tx, settlement, lists, (named.rule ?? named.tie[0])?.name)
  }

  const fast = matchRules(tx, [...vendors])
  const found = state.found ?? null
  const chosen = found?.chosen ?? null
  // With the receipt's text, when an invoice address could not be checked without it (a scan
  // has no text: its address stays unchecked)
  const receiptText = found?.text?.trim() ? found.text.toLowerCase() : ''
  const m = receiptText && fast.addressUnchecked
    ? matchRules(tx, [...vendors], address => receiptText.includes(address.toLowerCase()))
    : fast
  const outcome = ruleOutcome(fast, m)
  // The rules whose sender's search found the receipt attached: a pick of another drops it
  const sent = chosen?.via
  let gmailRuleIds = sent?.kind === 'sender' ? sent.ruleIds : undefined
  if (sent?.kind === 'sender' && outcome.kind !== 'ai' && chosen) {
    gmailRuleIds = receiptRuleIds({ email: { subject: chosen.subject, bodyText: chosen.bodyText ?? '' }, sender: sent.sender, ruleIds: sent.ruleIds }, outcome.choices)
  }
  // What the row says of its receipt: how it was proven or why it is doubtful, the searches
  // that failed
  const receiptNote = (): string | null => [found?.note, ...(found?.failed ?? [])].filter(Boolean).join(' · ') || null
  const receiptFields = () => {
    const read = chosen ? found?.read ?? null : null
    return {
      gmail_message_id: chosen?.messageId ?? null,
      gmail_part_id: chosen?.partId ?? null,
      gmail_subject: chosen?.subject ?? null,
      gmail_date: chosen?.date ?? null,
      pdf_attachment_name: chosen?.fileName ?? null,
      pdf_base64: null,
      extracted_invoice_number: read?.invoice_number || extractInvoiceNumberFromReference(tx),
      extracted_invoice_date: read?.date || emailDateToIso(chosen?.date),
      extracted_amount: read?.amount || null,
      ...(chosen && found?.check ? { receipt_check: found.check } : {}),
      ...(found && found.check !== 'amount' && found.candidates.length ? { gmail_candidates: found.candidates } : {}),
      ...(gmailRuleIds ? { gmail_rule_ids: gmailRuleIds } : {}),
    }
  }
  // Rules that fit equally, or that lost only by their address on the receipt: the owner picks
  // one („Regel wählen“)
  if (outcome.kind === 'choice') {
    const open: MatchedTransaction = {
      transaction: tx,
      vendor: null,
      confidence: 0,
      ...receiptFields(),
      title: tx.counterparty,
      status: ruleChoiceStatus({ gmail_message_id: chosen?.messageId ?? null }, outcome.choices),
      match_note: join(outcome.note, receiptNote()),
      rule_choices: outcome.choices,
      rule_tie_checked: true,
    }
    return applyRulePick(open, state.ruleId, !!state.receipt)
  }

  const fields = receiptFields()
  if (outcome.kind === 'rule') {
    const row: MatchedTransaction = {
      transaction: tx,
      vendor: outcome.rule,
      confidence: 1,
      ...fields,
      title: generateTitle(outcome.rule, tx.date),
      // „Kein Beleg“ until its receipt is there, „Prüfen“ while it is not proven
      status: ruleRowStatus(fields, outcome.rule),
      match_note: join(receiptNote(), ...outcome.notes),
      ...(outcome.choices.length ? { rule_choices: outcome.choices } : {}),
      ...(outcome.pick ? { rule_pick: outcome.pick } : {}),
      rule_tie_checked: true,
    }
    return applyRulePick(row, state.ruleId, !!state.receipt)
  }
  // No rule: the owner fills it in (PR 9c asks Claude). The one rule that fit by its keyword and
  // lost by its invoice address says why; a debit to an account of the owner's says so first.
  return {
    transaction: tx,
    vendor: null,
    confidence: 0,
    ...fields,
    title: tx.counterparty,
    status: 'unknown_vendor',
    match_note: join(ownAccountNoteOf(tx), outcome.note, receiptNote()),
    rule_tie_checked: true,
  }
}

/**
 * The owner's pick among the rules („Regel wählen“, or a rule other than the one that fit), applied
 * after the row's receipt as Bookmatic's page applied it: a receipt the picked rule's sender did not
 * send drops out (lib/expenses/rule-match.ts pickRule). A Beleg uploaded by hand makes a rule's
 * row ready. A choice not made yet stays a choice.
 */
export function applyRulePick(row: MatchedTransaction, ruleId: string | null | undefined, handReceipt: boolean): MatchedTransaction {
  const withReceipt = (r: MatchedTransaction): MatchedTransaction =>
    handReceipt && r.vendor && r.status === 'no_invoice' ? { ...r, status: 'ready' } : r
  const choice = !row.vendor && !!row.rule_choices?.length
  if (ruleId && (choice || (row.vendor && row.vendor.id !== ruleId))) return withReceipt(pickRule(row, ruleId, 'owner'))
  return choice ? row : withReceipt(row)
}

// ─── Claude's stored answer on a debit (PR 9c) ───────────────────────────────

// What a debit's row reads besides its stored answer: the line's receipt (lib/expenses/ai-answer.ts
// lineReceiptOf), the owner's vendor hints, and the owner's review — the fields set (the
// Steuerkonto booked) and „ohne Beleg“
export type ExpenseAnswerState = StoredAnswerState & {
  receipt: LineReceipt
  hints: readonly VendorHint[]
  review: Pick<BankLineReview, 'override' | 'lines' | 'no_receipt'>
}

// The note of the one rule that fit by its keyword and lost by its invoice address (rule-match.ts
// ruleAddressDroppedNote): Claude's answer is unsure then
const DROPPED_HEAD = '⚠ Regel „'
const DROPPED_TAIL = ruleAddressDroppedNote({ name: '' }).slice(DROPPED_HEAD.length + 1)
const isAddressDroppedNote = (part: string) => part.startsWith(DROPPED_HEAD) && part.endsWith(DROPPED_TAIL)
const noteParts = (note: string | null | undefined) => (note || '').split(' · ').filter(Boolean)

/**
 * A debit no fixed rule and no Buchungsregel books, once its receipt is settled (the Gmail
 * search's, one attached from its list, one uploaded by hand) — Claude's stored answer on it, as
 * Bookmatic's Analyse (lib/matcher.ts enrichExpense) put the classifier's on the row:
 * - the answer through the guard chain (lib/expenses/classifier-answer.ts
 *   guardedExpenseSuggestion) with the receipt's text and facts, the vendor hints, the owner and
 *   the statement's own Zahlungsmittelkonto; then „niedrig“ for a Gmail receipt attached without
 *   amount proof, or when the one rule that fit lost by its invoice address;
 * - its title the AI's; its notes: the safety net's, the receipt's (said plainly when it needs no
 *   Beleg), a scan, or a hand upload Mado did not read (D23); a note of an account of the owner's goes
 *   (the guards say it in the reasoning);
 * - never „Bereit“ — only the owner ticks it: „Beleg fehlt“ without a Beleg when it needs one
 *   (requires_invoice) or books a business Steuerkonto (D15 (1), lib/expenses/ai-answer.ts
 *   belegRequired) and the owner did not say „ohne Beleg“; else „Prüfen“. Neither on a debit that
 *   needs no Beleg (D22, belegFree: the Finanzamt, the Sozialversicherung, rent not paid by card).
 * A failed answer is the row's ai_error; a skip leaves it the owner's, with a note. Without the
 * year's lists nothing unchecked is shown — but its title, Claude's, which no guard reads: the
 * duplicate check reads a row's title (a „Privatentnahme“), and builds other years' lines without
 * their lists (lib/expenses/lines.ts checkDuplicates). An answer the line has outgrown (its cells,
 * the receipt text Claude read or its year changed: `outdated`; a hand upload Claude did not read
 * does not outdate it, one Mado read (D23) does, like a Gmail receipt) is not used at all — no
 * suggestion, no title, no
 * failure —, the row says so („KI-Vorschlag veraltet — erneut fragen“) and is the owner's. A row
 * without an answer is the owner's: „Beleg fehlt“ only once the owner set a business Steuerkonto
 * for it, without a Beleg (D15 (1)). A fixed rule's row takes no answer; the safety net applies to
 * it once the owner moved it off the rule's Steuerkonto (withFixedRuleNet).
 */
export function withStoredAnswer(row: MatchedTransaction, lists: BookamatAccounts | null | undefined, state: ExpenseAnswerState): MatchedTransaction {
  if (!noRuleDebit(row)) return fixedRuleDebit(row) ? withFixedRuleNet(row, lists, state) : row
  const tx = row.transaction
  const kept = state.stored?.kind === 'expense' && (state.stored.error || state.stored.answer) ? state.stored : null
  // Outgrown: not used, only said
  const outdated = !!kept && state.outdated
  const stored = outdated ? null : kept
  const { receipt, review } = state

  let suggestion: AiSuggestion | null = null
  let aiError: string | undefined
  if (stored?.error) aiError = stored.error
  else if (stored && !lists) aiError = AI_LISTS_MISSING_NOTE
  else if (stored && lists) {
    suggestion = guardedExpenseSuggestion(stored.answer!, {
      transaction: tx, accounts: lists, vendorHints: state.hints, invoiceText: receipt.text, receipt: receipt.facts,
    })
    if (suggestion && (receiptDoubt(row) || noteParts(row.match_note).some(isAddressDroppedNote))) {
      suggestion = { ...suggestion, certainty: 'niedrig' }
    }
  }
  const skipped = !!stored && !!lists && !stored.error && !suggestion
  const skip = stored?.answer?.skip === true || stored?.answer?.skip === 'true'
  const title = suggestion?.title
    || (stored?.answer && !lists && !skip ? parseExpenseSuggestion(stored.answer, cleanCounterparty(tx.counterparty), 0).title : row.title)
  const withAi = suggestion ? { ...row, ai_suggested: suggestion } : row
  const net = belegRequired(withAi, review, lists, receipt.attached)
  if (!stored && !net && !outdated) return row
  // D22: the Finanzamt, the Sozialversicherung, rent not paid by card — no Beleg, whatever
  // Claude's requires_invoice says
  const free = belegFree(withAi, review, lists)

  // The receipt's notes: said plainly on a row that needs no Beleg; an account of the owner's
  // is in the suggestion's reasoning
  let note = row.match_note ?? ''
  if (suggestion && (!suggestion.requires_invoice || free) && receipt.note && receipt.plainNote) note = note.replace(receipt.note, receipt.plainNote)
  const own = suggestion ? ownAccountNoteOf(tx) : null
  const parts = noteParts(note).filter(p => p !== own)
  // D23: a hand upload Mado read with its text is read; read without one, a scan
  const unread = suggestion && receipt.attached
    ? (receipt.kind === 'hand' && !receipt.text ? (receipt.hand?.scan ? RECEIPT_NO_TEXT_NOTE : HAND_RECEIPT_AI_NOTE) : !receipt.text ? RECEIPT_NO_TEXT_NOTE : null)
    : null

  const needsBeleg = !receipt.attached && !review.no_receipt && (net || (!!suggestion?.requires_invoice && !free))
  const out: MatchedTransaction = {
    ...withAi,
    title,
    status: needsBeleg ? 'missing_invoice' : suggestion ? 'needs_review' : row.status,
    match_note: join(outdated ? AI_OUTDATED_NOTE : null, net ? BELEG_NET_NOTE : null, ...parts, skipped ? AI_SKIPPED_NOTE : null, unread),
  }
  if (aiError) out.ai_error = aiError
  return out
}

/**
 * D15 (1) on a fixed rule's row (an own transfer, a card settlement): exempt while it books the
 * Steuerkonto the rule set; moved by the owner's fields or split lines onto another business
 * Steuerkonto, without a Beleg and without „ohne Beleg“, it is „Beleg fehlt“ with the safety net's
 * note first, as the booking refuses it (lib/expenses/ai-answer.ts belegRequired).
 */
export function withFixedRuleNet(
  row: MatchedTransaction, lists: BookamatAccounts | null | undefined, state: Pick<ExpenseAnswerState, 'receipt' | 'review'>,
): MatchedTransaction {
  if (!belegRequired(row, state.review, lists, state.receipt.attached)) return row
  return { ...row, status: 'missing_invoice', match_note: join(BELEG_NET_NOTE, ...noteParts(row.match_note)) }
}

/**
 * Decision D20: a Buchungsregel's row checked by the fact guards with the facts of the receipt it
 * keeps (lib/expenses/rule-facts.ts ruleFactNotes) — as notes, first, never changing the rule's
 * accounts. A row with a note is „Prüfen“ instead of „Bereit“ („Kein Beleg“ stays). Rules to
 * choose among, and rows of other kinds, as they are.
 */
export function withRuleFactNotes(row: MatchedTransaction, lists: BookamatAccounts | null | undefined, receipt: LineReceipt): MatchedTransaction {
  if (!row.vendor || !lists) return row
  const facts = classifierFacts({ transaction: row.transaction, invoiceText: receipt.text, receipt: receipt.facts })
  const notes = ruleFactNotes(row.vendor, lists, facts)
  if (!notes.length) return row
  return { ...row, status: row.status === 'ready' ? 'needs_review' : row.status, match_note: join(...notes, row.match_note) }
}

// ─── Credits that pay no Mado invoice ────────────────────────────────────────

export const PRIVATE_DEPOSIT_RULE_NOTE = 'Regel: Privateinlagen (allgemein) · Keine Umsatzsteuer · 0%'

const monthYear = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(0, 4)}`

// Claude's last answer for a line (bank_lines.ai_answer) and whether the line has outgrown it
// (lib/expenses/ai-answer.ts aiInputsHash)
export type StoredAnswerState = { stored: BankLineAiAnswer | null; outdated: boolean }

export type CreditLineState = {
  // PR 9c: Claude's last answer for the credit (kind 'income'; any other is not its)
  ai?: StoredAnswerState | null
}

export function analyseCredit(
  tx: EasybankTransaction, vendors: readonly Vendor[], lists: BookamatAccounts | null | undefined, state: CreditLineState = {},
): MatchedIncomeTransaction {
  const base = {
    transaction: tx,
    drive_file_id: null,
    drive_file_name: null,
    pdf_base64: null,
    extracted_invoice_number: null,
    extracted_invoice_date: null,
    extracted_amount: null,
    drive_match: 'none' as const,
  }
  const refund = refundReason(tx, [...vendors])
  if (refund) {
    // D23: an Amazon refund by its order — the counterparty may be the bank's „303-… AMZN Mktp DE“ line
    const order = amazonRefundOf(refund)
    const title = order ? `Amazon-Erstattung ${order}` : `Erstattung ${cleanCounterparty(tx.counterparty)}`
    return { ...base, title: title.slice(0, 50), status: 'unknown', refund, match_note: refundNote(refund) }
  }
  const deposit = privateDepositKind(tx)
  if (deposit) {
    // The fixed rule (Bookmatic lib/matcher.ts enrichIncome): Privateinlagen (allgemein),
    // Keine Umsatzsteuer, 0 %. Without the Privateinlagen account: the owner's to book.
    const privateAccount = (lists?.revenue_accounts ?? []).find(a => /privateinlag/i.test(a.name))
    const noVat = (lists?.purchasetax_accounts ?? []).find(a => /keine\s+umsatzsteuer/i.test(a.name))
    const title = `Privateinlage ${monthYear(tx.date)}`
    return {
      ...base,
      title,
      status: privateAccount ? 'needs_review' : 'unknown',
      match_note: join(privateAccount ? PRIVATE_DEPOSIT_RULE_NOTE : null, deposit === 'wording' && !ownTransfer(tx) ? PRIVATE_DEPOSIT_GUESS_NOTE : null),
      ai_suggested: privateAccount ? {
        revenue_account_id: privateAccount.id,
        vat_account_id: noVat?.id ?? 0,
        bank_account_id: lineBankAccountId(tx, lists),
        vat_percent: 0,
        country: '',
        vatin: '',
        title,
        category: 'Sonstiges',
        reasoning: 'Private Einzahlung — fixe Buchungsregel: Privateinlagen (allgemein), Keine Umsatzsteuer, 0% USt.',
        certainty: 'hoch',
        source: 'rule',
      } : undefined,
    }
  }
  // A client's text naming the Finanzamt or the Sozialversicherung is asked about (Bookmatic
  // lib/matcher.ts bareIncomeRow), and so is a credit whose payer and text point different ways
  // as to a Buchungsregel (refundQuestion: a rule decides no credit since PR „Payer names“)
  const question = authorityMentionNoteOf(tx) ?? refundQuestion(tx, vendors)
  const plain: MatchedIncomeTransaction = { ...base, title: tx.counterparty.slice(0, 50), status: 'unknown', match_note: question }
  // PR 9c: Claude's stored answer, checked again (lib/expenses/income-guards.ts incomeOutcomeOf):
  // its suggestion always „Prüfen“ (a guess of the AI is never ready); none when it said the credit
  // is not bookable; its failure as the row's ai_error. Without the year's lists nothing unchecked
  // is shown. As Bookmatic's enrichIncome, a row Claude answered names the bank text's first
  // invoice number (the booking's description), and a row without a suggestion asks what such a
  // row asks there (unsuggestedIncomeNote: the authority or refund question, a credit from one of
  // the owner's own accounts, the invoice-number question).
  const stored = state.ai?.stored?.kind === 'income' ? state.ai.stored : null
  if (!stored || (!stored.error && !stored.answer)) return plain
  // An answer the line has outgrown (its year changed: another year's accounts) is not used
  if (state.ai?.outdated) return { ...plain, match_note: join(AI_OUTDATED_NOTE, question) }
  const unsuggested = unsuggestedIncomeNote(tx, vendors)
  const invoiceNumber = incomeInvoiceNumbers(tx)[0] ?? null
  if (stored.error) return { ...plain, extracted_invoice_number: invoiceNumber, match_note: unsuggested, ai_error: stored.error }
  if (!lists) return { ...plain, match_note: unsuggested, ai_error: AI_LISTS_MISSING_NOTE }
  const outcome = incomeOutcomeOf(stored.answer!, { tx, lists, vendors })
  if (!outcome.suggestion) return { ...plain, extracted_invoice_number: invoiceNumber, match_note: join(AI_SKIPPED_NOTE, outcome.note) }
  const { uncertain, ...suggestion } = outcome.suggestion
  return {
    ...base,
    extracted_invoice_number: invoiceNumber,
    // „RN_<Nr> - <payer>“ with an invoice number in the bank text, else the AI's title (Bookmatic
    // lib/matcher.ts incomeTitle)
    title: incomeTitle(tx, invoiceNumber, suggestion.title),
    status: 'needs_review',
    match_note: outcome.note,
    // „Unsicher“ in the one shape every row's suggestion carries
    ai_suggested: { ...suggestion, uncertain: incomeUncertainParts(uncertain) },
  }
}

// ─── Bookings Bookamat already has ───────────────────────────────────────────

// `bank`: the name of the Zahlungsmittelkonto the line's money is on (lineBankName), when known
export type AnalysedLine = { override?: Record<string, string> | null; ack?: readonly number[]; bank?: string | null }
  & ({ kind: 'expense'; row: MatchedTransaction } | { kind: 'income'; row: MatchedIncomeTransaction })

// The window of bookings to read for these lines (lib/expenses/duplicates.ts): around each
// line's bank date and day of payment, and its Buchungsdatum as the owner set it
export function duplicateWindow(lines: readonly AnalysedLine[]): { from: string; until: string } | null {
  return windowFor(lines.flatMap(l => paymentRows(l).windowRows))
}

function paymentRows(l: AnalysedLine) {
  const tx = l.row.transaction
  const bookedDate = bookingDateOf(tx, l.override ?? undefined, l.kind)
  if (l.kind === 'income') return { ...bankRows(tx, { kind: 'income', bookedDate }), titles: [] as string[], bookedDate }
  const row = l.row
  // A Buchungsregel's title names the month it is booked in (titleForMonth). Bookings from before that
  // name the posting's: known as well
  const inMonth = (t: string) => titleForMonth(t, tx.date, bookedDate)
  const own = row.vendor || row.title === 'Privatentnahme' ? row.title : null
  const title = l.override?.title || (own && inMonth(own))
  const titles = row.vendor ? [] : (row.rule_choices ?? []).flatMap(r => { const t = generateTitle(r, tx.date); return [...new Set([inMonth(t), t])] })
  const before = own && !l.override?.title && title !== own ? [own] : []
  return { ...bankRows(tx, { kind: 'expense', bookedDate, title, titles: [...titles, ...before] }), titles, bookedDate }
}

const asInfo = (m: DuplicateMatch): DuplicateInfo => ({ id: m.id, title: m.title, date: m.date, total: m.total, certain: m.certain, ...(m.bank ? { bank: m.bank } : {}), ...(m.viaTip ? { viaTip: m.viaTip } : {}), ...(m.elsewhere ? { elsewhere: m.elsewhere } : {}), ...(m.onlyAsked ? { onlyAsked: m.onlyAsked } : {}) })

function annotate<T extends MatchedTransaction | MatchedIncomeTransaction>(row: T, match: DuplicateMatch | null): T {
  if (!match) return row
  return match.certain
    ? { ...row, duplicate_of: asInfo(match), status: 'duplicate', own_status: row.status }
    : { ...row, duplicate_of: asInfo(match) }
}

// The line only asked about its booking. `skipped`: it may be the booking of a line the owner skipped
export function askedAbout<T extends MatchedTransaction | MatchedIncomeTransaction>(row: T, skipped = false): T {
  if (!row.duplicate_of) return row
  const { own_status, ...rest } = row
  return { ...rest, duplicate_of: { ...row.duplicate_of, certain: false, ...(skipped ? { skipped } : {}) }, status: own_status ?? row.status } as T
}

// Each line with the booking it most likely repeats (Bookmatic lib/matcher.ts
// processExpenseTransaction): certain → „Bereits gebucht“, else „möglicherweise bereits
// gebucht“; either is held until the owner books it anyway. A booking is given to one line
// only; the bookings the owner said are not a line's payment (`ack`) are never its, and go to
// the next line they may be. A line that set one aside, and that none is left for, is asked
// about the one another line has.
// `bookings` null: the check could not run — every line says so and none is booked.
export function annotateDuplicates(
  lines: readonly AnalysedLine[], bookings: BookingLite[] | null, failed?: string | null,
): (MatchedTransaction | MatchedIncomeTransaction)[] {
  if (!bookings) return lines.map(l => ({ ...l.row, duplicate_check_failed: failed || 'Bookamat nicht lesbar' }))
  const acks = lines.map(l => new Set(l.ack ?? []))
  const built = lines.map((l, k) => {
    const p = paymentRows(l)
    return { ...p, row: { ...p.row, bank: l.bank, not: acks[k], ...(l.kind === 'income' ? { names: incomeInvoiceNumbers(l.row.transaction) } : {}) } }
  })
  // A Buchungsdatum the owner moved to another day near the bank date is checked there too (as
  // Bookmatic's booking route did)
  const moved = built.map(({ row, bookedDate }) => (bookedDate === row.date || bookedDate === row.payDate || !nearBankDate(row.date, bookedDate)
    ? null : { ...row, date: bookedDate, payDate: null, invoiceKey: null }))
  const assigned: (DuplicateMatch | null)[] = lines.map(() => null)
  const taken = new Set<string>()
  const give = (k: number, m: DuplicateMatch | null) => { if (m) { assigned[k] = m; taken.add(yearKey(m)) } }
  // The lines with a „not this one“ come last: what the owner says of one takes no booking from another
  for (const said of [false, true]) {
    const ks = lines.flatMap((_, k) => (!!acks[k].size === said ? [k] : []))
    assignDuplicates(ks.map(k => built[k].row), bookings, taken).forEach((m, i) => give(ks[i], m))
    for (const k of ks) if (moved[k] && !assigned[k]) give(k, assignDuplicates([moved[k]], bookings, taken)[0])
  }
  // A bill for December the owner set to 31.12. may be booked there by hand, and that booking given to another
  // debit of its amount: this one is asked about it too, or its bill would be booked again
  moved.forEach((day, k) => {
    if (!day || assigned[k] || day.date !== yearEndOf(built[k].row)) return
    const m = assignDuplicates([day], bookings.filter(b => b.date === day.date))[0]
    if (m) assigned[k] = { ...m, certain: false, onlyAsked: true }
  })
  // Mado may have given two equal payments each other's booking: a line whose owner said „not this
  // one“ is free, and could be booked again, only when no booking may be its own, also none another
  // line has. That line keeps it, as before, until this one is skipped for it (lib/expenses/lines.ts)
  lines.forEach((_, k) => {
    if (assigned[k] || !acks[k].size) return
    assigned[k] = assignDuplicates([built[k].row], bookings)[0] ?? (moved[k] && assignDuplicates([moved[k]], bookings)[0])
  })
  return lines.map((l, k) => {
    const acked = acks[k]
    // „Trotzdem buchen“ said of one booking, another is only asked about: the line is not put away for it
    const match = assigned[k] && { ...assigned[k], certain: assigned[k].certain && !acked.size }
    if (l.kind === 'income') return annotate(l.row, match)
    const tied = tiedRuleBookings(built[k].row, built[k].titles, bookings)
    const own = ownRuleOverride(l.row, { match, tied })
    if (own) return annotate(l.row, own)
    const other = match?.certain ? otherRuleBooking(l.row, match) : null
    if (other && match && l.row.vendor) {
      return annotate({ ...l.row, match_note: join(otherRuleBookedNote(other, l.row.vendor), l.row.match_note) }, { ...match, certain: false })
    }
    return annotate(l.row, match)
  })
}
