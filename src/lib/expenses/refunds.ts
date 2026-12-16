/**
 * Refunds among the bank's credits (audit P1-4).
 *
 * Every credit becomes an income row (lib/csv-parser.ts decides by the sign alone). A
 * refund from an expense vendor is not revenue: it reduces that expense
 * (Aufwandsminderung). This app offers only revenue accounts for a credit, so it cannot
 * book one correctly; July's „PADDLE.NET* KLANGIO +0,83“ was proposed as „Einnahmen“.
 * Such a credit is shown with its reason, gets no suggestion and is booked in bookamat.
 *
 * Pure (no googleapis, pdf-parse or Anthropic), so it is tested on its own. Used by
 * lib/matcher.ts, by the enrich route when bookamat's account lists are missing, and by a
 * draft's conversion on the import page (lib/import-drafts.ts): no package, no env variable.
 */

import type { EasybankTransaction, MatchedIncomeTransaction, Vendor } from '@/lib/expenses/types'
import { extractIncomeInvoiceNumber, incomeInvoiceNumbers, invoiceKey, isOwnNumberForm } from './invoice-parsing'
import {
  accountLine, bicIbanLine, counterpartyAccountOf, holderPlaceOf, isHolderName, isIban, isReferenceLine, normIban, ownerNameWithExtras,
  ownTransfer, OWN_BUSINESS_IBANS, payerPastNewBankLineOf, type CounterpartyAccount,
} from './own-transfer'
// From the card issuers' table, never from lib/card-settlement.ts: that module imports
// this one (a cycle)
import { issuerCreditReason } from './card-issuers'
import { amazonRef } from './amazon-ref'

// The CSV's columns (raw) where the caller has them: an own transfer is read from them
type CreditText = Pick<EasybankTransaction, 'counterparty' | 'reference'> & { raw?: EasybankTransaction['raw'] | null }
// What the refund check reads of a Buchungsregel: its keywords
export type RuleKeywords = Pick<Vendor, 'name' | 'match_strings' | 'active'>

/**
 * How bank texts name the Sozialversicherung and the Finanzamt. The expense prompt
 * (lib/ai-classifier.ts, rules 2 and 3) lists these words as text for payments to
 * them; it can build its lists from here (adding the Finanzamt's payment references
 * for debits, „2601/03+“, „0601/“, „USt-Voranmeldung“) instead of keeping a copy.
 */
export const SVS_TERMS = ['Sozialvers.', 'Sozialversicherung', 'SVS', 'WGKK', 'ÖGK'] as const
export const FINANZAMT_TERMS = ['Finanzamt', 'Abgabenkonto'] as const

// The words anywhere („Sozialversicherungsanstalt“, „Sozialvers.Anstalt“, „FINANZAMT
// OESTERREICH“, „Abgabenkonto 03 …“); the acronyms only as words of their own, so a
// code that merely contains „SVS“ doesn't count. No u flag: the project compiles for a
// target without it.
export const SVS_PATTERN = /sozialvers|(?:^|[^a-z0-9äöüß])(?:svs|wgkk|ögk|oegk)(?![a-z0-9äöüß])/i
export const FINANZAMT_PATTERN = /finanzamt|abgabenkonto/i
// The Finanzamt's own account as the bank prints its holder: „Wien 3/6/7/11/15 Schwechat
// Gerasd“ (cut at the field's length), as on the owner's FA debits. Read from the paying
// account's holder only, never from a client's text.
export const FINANZAMT_HOLDER = /schwechat\s*gerasd/i

/**
 * Payment processors whose card purchases read „PROCESSOR*VENDOR“ on the statement
 * („PADDLE.NET* KLANGIO“, „KLARNA*THOMANN“, „MOL*NUKI“, „PAYPAL *STEAM“). A credit in
 * that form gives a card purchase back. A payout from PayPal or Stripe to the owner
 * reads differently („PayPal Europe S.a r.l. et Cie …“) and stays a client payment.
 */
export const PAYMENT_PROCESSORS = ['PADDLE.NET', 'PADDLE', 'STRIPE', 'KLARNA', 'PAYPAL', 'MOL', 'SQ', 'SUMUP'] as const
// „PROCESSOR*VENDOR“ in a bank text: group 1 the processor, group 2 the vendor up to the
// next „\“, „|“ or „*“. Shared by the refund check here and the import's checks on debits.
export const PROCESSOR_PURCHASE = new RegExp(
  `(?:^|[^a-z0-9.])(${PAYMENT_PROCESSORS.map(p => p.replace(/\./g, '\\.')).join('|')})\\s*\\*\\s*([a-z0-9][^\\\\|*]*)`,
  'i',
)

// A purchase through a payment processor named in a bank text or counterparty
// („PAYPAL *INTERNETBS“, „PADDLE.NET* KLANGIO\LISBOA“, „MOL*NUKI HOME SOLUTION“): the
// processor as PAYMENT_PROCESSORS writes it, and the vendor behind it (trimmed, at most
// 40 characters). null when the text names none — a payout from PayPal or Stripe
// („PayPal Europe S.a r.l. et Cie …“) is not in that form.
export function processorPurchaseOf(text: string | null | undefined): { processor: string; vendor: string } | null {
  const m = (text || '').match(PROCESSOR_PURCHASE)
  return m ? { processor: m[1].toUpperCase(), vendor: m[2].trim().slice(0, 40) } : null
}

// The paying account, read from the bank text (column 1, else the reference). Odd text
// (a draft's row) is none, as in ownTransfer: this runs before every credit's checks.
const payingAccount = (tx: CreditText): CounterpartyAccount | null => counterpartyAccountOf(tx)
const fromOwnBusinessAccount = (account: CounterpartyAccount | null): boolean =>
  !!account && OWN_BUSINESS_IBANS.includes(account.iban)

/**
 * A private deposit, which lib/matcher.ts books by its fixed rule: explicit wording
 * („Privateinlage“, „private Einzahlung“, „Eigeneinlage“) — 'wording' — or a transfer
 * from one of the owner's own accounts (lib/own-transfer.ts) whose text names no
 * invoice — 'own'; with one it may be a client paying through his private account. An
 * invoice is named when the own-transfer check finds an invoice-like token („RN-…“, „Rg
 * 4711“) or the strict reader one of the owner's invoice numbers (extractIncomeInvoiceNumber:
 * „Re-Nr. …“, „Invoice # …“, a „|“ part „202501901“). Never from one of his business
 * accounts (OWN_BUSINESS_IBANS, checked first, whatever the text says): a client payment
 * received there, or a transfer between his accounts (flagOwnAccountCredit asks). A bare
 * FE/… reference is no marker: easybank puts those on client payments too.
 */
export const PRIVATE_DEPOSIT_PATTERN = /privateinlage|private\s+einzahlung|eigeneinlage/i
export type PrivateDeposit = 'wording' | 'own' | null
export function privateDepositKind(tx: CreditText): PrivateDeposit {
  if (fromOwnBusinessAccount(payingAccount(tx))) return null
  if (PRIVATE_DEPOSIT_PATTERN.test(`${tx.reference || ''} ${tx.counterparty || ''}`)) return 'wording'
  const own = ownTransfer(tx)
  return own && !own.invoiceRef && !extractIncomeInvoiceNumber(tx) ? 'own' : null
}
export const isPrivateDeposit = (tx: CreditText): boolean => privateDepositKind(tx) !== null

/**
 * The AI put a credit on the Privateinlagen account although the fixed rule did not
 * recognise it (no private wording, not from the owner's own account): the owner's to
 * check, never ticked by „Alle“.
 */
export const PRIVATE_DEPOSIT_GUESS_NOTE = '⚠ Als Privateinlage eingestuft, aber nicht als Überweisung von deinem eigenen Konto erkannt — prüfen.'
type Guess = { certainty?: 'hoch' | 'niedrig'; reasoning: string }
const flagGuess = <T extends Guess>(s: T, note: string): T =>
  ({ ...s, certainty: 'niedrig', reasoning: `${note} ${s.reasoning || ''}`.trim() })
export function flagPrivateDepositGuess<T extends Guess>(s: T, revenueAccountName: string | null | undefined): T {
  return /privateinlag/i.test(revenueAccountName || '') ? flagGuess(s, PRIVATE_DEPOSIT_GUESS_NOTE) : s
}

/**
 * A credit from one of the owner's own accounts that the fixed rule did not take, checked
 * against where it came from. From one of his business accounts (OWN_BUSINESS_IBANS): a
 * client payment received there, or a transfer between his accounts — never a
 * Privateinlage, and only he knows which. From his own private account with an invoice
 * number in the text (as privateDepositKind reads it): a client paying through it, or a
 * Privateinlage. From an account in his name with a title or „e.U.“ besides
 * (ownerNameWithExtras): a transfer between his accounts, a Privateinlage or a client
 * payment. Its note, or null for anyone else. No question asks about a Drive invoice of
 * its amount any more: Analyse finds a Drive invoice only by the bank text's number (P1-10).
 */
export const OWN_BUSINESS_CREDIT_NOTE = '⚠ Von deinem anderen Geschäftskonto — eine Kundenzahlung, die dort einging? Dann als Einnahme mit ihrem Eingangsdatum buchen; sonst ein Übertrag zwischen deinen Konten: hier nicht buchen.'
export const ownCreditInvoiceNote = (ref: string): string =>
  `⚠ Von deinem eigenen Konto, aber mit Rechnungsnummer „${ref}“ im Text — Kundenzahlung über dein Privatkonto (dann Einnahme zu dieser Rechnung) oder Privateinlage? Bitte prüfen.`
export const ownAccountCreditNote = (holder: string): string =>
  `⚠ Von einem Konto auf deinen Namen („${holder}“) — Übertrag zwischen deinen Konten (dann hier nicht buchen), Privateinlage oder Kundenzahlung? Bitte prüfen.`
export function ownCreditNote(tx: CreditText): string | null {
  const account = payingAccount(tx)
  if (!account) return null
  if (fromOwnBusinessAccount(account)) return OWN_BUSINESS_CREDIT_NOTE
  const own = ownTransfer(tx)
  // The number that kept the fixed rule off (privateDepositKind): the own-transfer check's
  // token, else the strict reader's
  const ref = own ? (own.invoiceRef ?? extractIncomeInvoiceNumber(tx)) : null
  if (ref) return ownCreditInvoiceNote(ref)
  // The holder as the payer reader takes it when the account line has none: his name alone
  // on the next line, a reference after it („…|BIC IBAN|<Name>|RE-2026-0042 …“)
  const reading = account.holder ? null : payerReadingOf(tx)
  const holder = account.holder || (reading?.printed ? reading.payer : '')
  return ownerNameWithExtras(holder) ? ownAccountCreditNote(holder) : null
}

// A credit the owner's own rule or questions take: a Privateinlage (the fixed rule) or one
// from one of his own accounts (ownCreditNote asks). Neither a client's question about an
// authority (authorityMention) nor the Mado question (lib/drive-invoices.ts) is its.
export const isOwnCredit = (tx: CreditText): boolean => isPrivateDeposit(tx) || ownCreditNote(tx) !== null

/**
 * The AI's answer on a credit: from one of the owner's own accounts (ownCreditNote)
 * unsure, whatever account the AI chose; otherwise only a Privateinlage guess is
 * (flagPrivateDepositGuess).
 */
export function flagOwnAccountCredit<T extends Guess>(s: T, tx: CreditText, revenueAccountName: string | null | undefined): T {
  const note = ownCreditNote(tx)
  return note ? flagGuess(s, note) : flagPrivateDepositGuess(s, revenueAccountName)
}

// A keyword as a whole word of the text („MAGENTA“ in „Magenta Telekom“, not „romiete“
// inside „Büromiete“). Shorter than three characters it says nothing.
function hasWord(text: string, word: string): boolean {
  const w = word.trim().toLowerCase()
  if (w.length < 3) return false
  const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9äöüß])${escaped}(?![a-z0-9äöüß])`, 'i').test(text)
}

// ─── Who paid, and what the text says after that (PR „Payer names“) ──────────────────────

// A line that only completes a name the bank cut at the line's end: a legal form alone
const LEGAL_FORM_ALONE = /^(?:&\s*Co\.?\s*)?(?:GmbH(?:\s*&\s*Co\.?\s*KG)?|Ges\.?\s*m\.?\s*b\.?\s*H\.?|m\.?\s*b\.?\s*H\.?|KG|OG|AG|SE|e\.?\s*U\.?|e\.?\s*V\.?|Ltd\.?|Limited|plc|LLC|Inc\.?|S\.?\s*A\.?|SARL|S\.?\s*r\.?\s*l\.?|S\.?\s*p\.?\s*A\.?|B\.?\s*V\.?|N\.?\s*V\.?|A\/S|ApS|AB|Oy)$/i

/**
 * Who paid a credit, and the text after that, from its bank text (lib/own-transfer.ts
 * holderTextOf: column 1, else a reference that holds an account line):
 * - `printed`: an account line, or a line starting with an IBAN, of someone else stands in it;
 * - `payer`: the holder printed after that account's IBAN (holderNameOf); '' when an account
 *   is printed but no payer can be read; when none is printed (card rows, another bank's
 *   export, a hand-built row), the counterparty, as before;
 * - `holderText`: the text after the account line's IBAN, whether or not the name test
 *   takes it („12345 Media GmbH“, „Reisespesen Service GmbH“): a Buchungsregel may name it;
 * - `iban`: the printed account's IBAN ('' when none);
 * - `after`: shown in a note as the text after the payer — the lines after the payer's line,
 *   after the account line when no payer can be read, without reference lines
 *   (isReferenceLine) and without a line that only completes a cut name (a legal form
 *   alone: „GmbH“, „Ltd“);
 * - `text`: searched for a rule's keyword or an authority — the same lines with only account
 *   lines and empty ones left out: the walk's reference lines hold text too („DISTROKID“
 *   alone, „912345678901 Testnetz Gutschrift“, „KW45 Jingle …“);
 * - `next`: the first line after the account line that is no account line.
 */
type PayerReading = { printed: boolean; payer: string; holderText: string; iban: string; after: string[]; text: string[]; next: string }
function payerReadingOf(tx: CreditText): PayerReading {
  const read = holderPlaceOf(tx)
  if (!read || read.place.account < 0) {
    return { printed: false, payer: (tx.counterparty || '').trim(), holderText: '', iban: '', after: [], text: [], next: '' }
  }
  const { text, place } = read
  const lines = text.split('|').map(l => l.trim())
  const rest = lines.slice((place.name ? place.line : place.account) + 1)
  return {
    printed: true,
    payer: place.name,
    holderText: accountLine(lines[place.account])?.holder ?? '',
    iban: place.iban,
    after: rest.filter(l => !isReferenceLine(l) && !LEGAL_FORM_ALONE.test(l)),
    text: rest.filter(l => l && !accountLine(l)),
    next: lines.slice(place.account + 1).find(l => l && !accountLine(l)) ?? '',
  }
}

// The bank text: column 1, else the reference
const creditTextOf = (tx: CreditText): string => (typeof tx.raw?.col1 === 'string' ? tx.raw.col1 : (tx.reference || ''))

// The parts of a Buchungsregel's keywords („Testmann Anton|Miete“ has two)
const partsOf = (v: RuleKeywords): string[] =>
  (v.match_strings || []).flatMap(s => (s || '').split('|')).map(part => part.trim()).filter(Boolean)
// The account a keyword part names: „BIC IBAN Name“ or „BIC IBAN“ (saved by „+ Buchungsregel“
// from an older reading of a debit, or typed), or a bare IBAN; null for a word or a name
function accountOfPart(part: string): string | null {
  const line = bicIbanLine(part.trim().toUpperCase())
  if (line) return line.iban
  const iban = normIban(part)
  return isIban(iban) ? iban : null
}

// The active Buchungsregel that names who paid a credit: a keyword part that is a word of
// the payer's name — the keyword step of matchRules (lib/rule-match.ts) on the payer alone,
// without its amount range, which a partial refund would fail; when no payer can be read,
// of the text after the account line's IBAN —, or one that names an account standing in the
// bank text. Never the free text after the payer (AUDIT.md item 4): a client's „Miete
// Aufnahmeraum“ or „Jingle Magenta Kampagne“ says nothing about who pays; refundQuestion
// asks about that. `iban`: the account a part named, else ''.
type RuleHit = { rule: RuleKeywords; iban: string }
function ruleOf(reading: PayerReading, bankText: string, vendors: readonly RuleKeywords[]): RuleHit | null {
  const who = reading.payer || reading.holderText
  for (const v of vendors) {
    if (!v.active) continue
    for (const part of partsOf(v)) {
      const iban = accountOfPart(part)
      if (iban ? hasWord(bankText, iban) : !!who && hasWord(who, part)) return { rule: v, iban: iban ?? '' }
    }
  }
  return null
}

// The first active Buchungsregel with a keyword part (a word, not an account) in these lines
function keywordIn(lines: readonly string[], vendors: readonly RuleKeywords[]): { keyword: string; rule: string } | null {
  const text = lines.join(' ')
  if (!text.trim()) return null
  for (const v of vendors) {
    if (!v.active) continue
    const part = partsOf(v).find(p => !accountOfPart(p) && hasWord(text, p))
    if (part) return { keyword: part, rule: v.name }
  }
  return null
}

// The text names one of the owner's invoices: an RN number (invoiceKey), or a number in his
// form YYYYMMNNN (lib/invoice-parsing.ts). A vendor's own number („Testnetz Rechnung
// 912345678901“) is none.
const namesOwnInvoice = (tx: CreditText): boolean =>
  !!invoiceKey(`${tx.reference || ''} ${tx.counterparty || ''}`) || incomeInvoiceNumbers(tx).some(isOwnNumberForm)

// A card transaction: easybank writes them as „MC/…|E-COMM …“ or „MC/…|POS …“, debit or
// credit. Clients pay by transfer, so a credit in that form gives a purchase back (July's
// „MC/900001014|E-COMM 0,83 … PADDLE.NET* KLANGIO“).
export const CARD_TRANSACTION = /(?:^|[\s|])MC\/\d+[^|]*\|\s*(?:E-COMM|POS)\b/i

// ─── The Sozialversicherung and the Finanzamt: who pays decides ───────────────────────

export type Authority = 'Sozialversicherung' | 'Finanzamt'

// The authority a text names: the SVS by its words, the Finanzamt by its name or the
// Abgabenkonto
const authorityNamedIn = (text: string): Authority | null =>
  SVS_PATTERN.test(text) ? 'Sozialversicherung' : FINANZAMT_PATTERN.test(text) ? 'Finanzamt' : null
// The authority an account's holder is: as its name says (cut by the bank at the line's
// end, „Sozialversicherungsansta“, it still does), or the Finanzamt's own account
const authorityOfHolder = (holder: string): Authority | null =>
  authorityNamedIn(holder) ?? (FINANZAMT_HOLDER.test(holder) ? 'Finanzamt' : null)
/**
 * Whether the payer was read past easybank's own line that only PR „SEPA-Zahlung“ reads as one
 * (lib/own-transfer.ts payerPastNewBankLine): „…|BIC IBAN|Gutschrift SEPA-Zahlung
 * (EU-Raum)|BIC IBAN Finanzamt Oesterreich“. Before that PR that line was the payer, so no
 * authority was ever decided here. Who paid is not certain: no authority is decided by the
 * payer read, and the authority note names no payer (a Buchungsregel's question still names
 * it). A text with easybank's long-known words reads as before (recheck of PR „SEPA-Zahlung“).
 */
const payerUncertain = (tx: CreditText): boolean => payerPastNewBankLineOf(tx)
/**
 * The Sozialversicherung or the Finanzamt paying this credit, or null. Who pays decides,
 * not what a client wrote („Workshop Finanzamt Wien“, „Honorar … abzgl.
 * Sozialversicherung“): the payer is the holder printed after the paying account's IBAN
 * (payerReadingOf), never a purpose line.
 * - „Abgabenkonto“ in the bank text: the Finanzamt, whoever the holder (its own word);
 * - else, with an account printed: its holder alone — the SVS by its words, the Finanzamt
 *   by its name or its account („Wien 3/6/7/11/15 Schwechat Gerasd“); anyone else is none (a
 *   client whose name has „SVS“ as a word of its own is taken for the SVS); none when no
 *   holder can be read („…|BIC IBAN|Sozialversicherungsanstalt|Rückzahlung …“: refundQuestion
 *   asks), and none when the payer was read past easybank's own line that only PR
 *   „SEPA-Zahlung“ reads as one (payerUncertain: as before that PR, none is decided);
 * - else (no account in the text: card rows, another bank's export, a draft's hand-built
 *   row): the counterparty, as before.
 */
export function authorityCredit(tx: CreditText): Authority | null {
  if (/abgabenkonto/i.test(tx.reference || '')) return 'Finanzamt'
  const reading = payerReadingOf(tx)
  if (reading.printed) return reading.payer && !payerUncertain(tx) ? authorityOfHolder(reading.payer) : null
  return authorityNamedIn(tx.counterparty || '')
}

// The Finanzamt's own payment reference (the expense prompt's rule 3, D22): JJMM/MM, „+“, the
// amount in cents, E (Einkommensteuer) or U (Umsatzsteuer) — „2601/03+10000E“,
// „2607/09+48210U“. The whole token, its months real: never any slash-number text.
export const FINANZAMT_REFERENCE = /^\d{2}(?:0[1-9]|1[0-2])\/(?:0[1-9]|1[0-2])\+\d{1,10}[EU]$/
// That reference as the counterparty, or as the reference's leading token (another bank's
// export: its Verwendungszweck)
const financeOfficeReference = (tx: CreditText): boolean =>
  FINANZAMT_REFERENCE.test((tx.counterparty || '').trim()) || FINANZAMT_REFERENCE.test((tx.reference || '').trim().split(/[\s|]+/)[0])
// The SVS's acronym at a payee's start, and what parts it from the rest (D22)
const SVS_ACRONYM_START = /^(?:svs|wgkk|ögk|oegk)(?![a-z0-9äöüß])[^a-z0-9äöüß]*/i
/**
 * D22: the authority a debit's payee is, read from the payee's start, never from a word further on:
 * the Finanzamt by its reference („2607/09+48210U“), its account („Wien 3/6/7/11/15 Schwechat
 * Gerasd“) or its name („Finanzamt Österreich“, „Abgabenkonto …“); the SVS by its name
 * („Sozialvers.Anstalt d. Selbstaendige“) or its acronym alone or before that name („SVS“, „ÖGK“).
 * A firm with the acronym in its name („SVS Mustertech GmbH“, „SVS-Musterbau GmbH“) and a purpose
 * that names them („Honorar abzgl. Sozialversicherung“, „Beitrag Finanzamt Seminar“) are none.
 */
function authorityPayee(name: string): Authority | null {
  const n = name.trim()
  if (!n) return null
  if (FINANZAMT_REFERENCE.test(n) || FINANZAMT_HOLDER.test(n) || /^(?:finanzamt|abgabenkonto)/i.test(n)) return 'Finanzamt'
  const rest = n.replace(SVS_ACRONYM_START, '')
  return !rest || /^sozialvers/i.test(rest) ? 'Sozialversicherung' : null
}
// A counterparty that names someone: not „Unknown“ (the header path's), a legal form alone or no name
const counterpartyName = (named: string): string =>
  isHolderName(named) && named !== 'Unknown' && !LEGAL_FORM_ALONE.test(named) ? named : ''
/**
 * Decision D22: the Sozialversicherung or the Finanzamt this debit pays, or null — authorityCredit's
 * twin, stricter: who is paid decides (authorityPayee), never a purpose line someone else wrote (a
 * Steuerberater's „Vertretung Finanzamt“ or „Abgabenkonto“, a client's „abzgl. Sozialversicherung“).
 * - With an account printed: the text where its holder stands — the payee read after its IBAN
 *   (payerReadingOf reads the other side's holder: a debit's payee), else the text after the IBAN,
 *   else the next line („…|BIC IBAN|Sozialvers.Anstalt d. Selbstaendige|Vorschreib. …“). Anyone
 *   else is none, whatever the text says;
 * - with none printed (another bank's export, a draft's hand-built row): the counterparty, when it
 *   names someone;
 * - only when no payee can be read (none stands there, or it was read past easybank's own line that
 *   only PR „SEPA-Zahlung“ reads as one: payerUncertain): „Abgabenkonto“ in the bank text, or the
 *   Finanzamt's reference (FINANZAMT_REFERENCE) as the counterparty or the reference's leading token.
 * A card row is never asked here: belegFree (lib/expenses/ai-answer.ts) asks a card payment for its
 * Beleg first — the two are never paid by card.
 */
export function authorityDebit(tx: CreditText): Authority | null {
  const reading = payerReadingOf(tx)
  const payee = !reading.printed ? counterpartyName((tx.counterparty || '').trim())
    : payerUncertain(tx) ? '' : (reading.payer || reading.holderText || reading.next)
  if (payee) return authorityPayee(payee)
  return /abgabenkonto/i.test(tx.reference || '') || financeOfficeReference(tx) ? 'Finanzamt' : null
}
// Who paid a credit that is not the Sozialversicherung's or the Finanzamt's, as the bank
// names him: the printed holder — the text after the account line's IBAN even when the name
// test rejects it („12345 Media GmbH“), as the Buchungsregel check reads it —; with no account
// printed, the counterparty, when that is a name (not „GUTSCHRIFT“, a legal form alone, or
// the header path's „Unknown“). '' when it is theirs, or no one can be named.
function otherPayer(tx: CreditText): string {
  if (authorityCredit(tx)) return ''
  const reading = payerReadingOf(tx)
  if (reading.printed) return reading.payer || reading.holderText
  return counterpartyName(reading.payer)
}

// D23: a credit Amazon pays back for one of its orders. Amazon must be who pays: the printed payer — else the
// account line's text, else the line after it — starts with AMAZON/AMZN. With no account printed (card rows,
// another bank's export): the counterparty does, or the counterparty is the bank's own Amazon line
// („<order> AMZN …“) and no other line names anyone. A client passing a purchase on is revenue.
// D23 review: AMAZON as a word („AMAZON.DE“, not „Amazonas …“); a text that names an order is a
// purpose, no payer („Amazon Bestellung 303-… weiterverrechnet“ after a nameless account).
const AMAZON_PAYER = /^(?:AMAZON(?![A-Za-z])|AMZN)/i
const ORDER_NAMED = /(?:\d{3}|D\d{2})-\d{7}-\d{7}/i
const amazonPayer = (s: string) => AMAZON_PAYER.test(s) && !ORDER_NAMED.test(s)
const AMAZON_BANK_LINE = /^(?:\d{3}|D\d{2})-\d{7}-\d{7}\s+AMZN/i
export function amazonRefundOrder(tx: CreditText): string | null {
  const text = creditTextOf(tx)
  const ref = amazonRef([text, tx.counterparty])
  if (!ref) return null
  const r = payerReadingOf(tx)
  if (r.printed) return amazonPayer((r.payer || r.holderText || r.next).trim()) ? ref.order : null
  const cp = (tx.counterparty || '').trim()
  if (amazonPayer(cp)) return ref.order
  const others = text.split('|').map(l => l.trim()).filter(l => l && l !== cp)
  return AMAZON_BANK_LINE.test(cp) && others.every(l => isReferenceLine(l)) ? ref.order : null
}
// refundReason's word for it: „Amazon-Bestellung <order>“
export const AMAZON_REFUND = 'Amazon-Bestellung'
export const AMAZON_REFUND_NOTE = (order: string) => `⚠ Amazon-Erstattung zu Bestellung ${order} — nicht hier buchen, keine Einnahme: in bookamat als Aufwandsminderung auf das Steuerkonto der Bestellung buchen, mit demselben Vorsteuerkonto und Satz (Beleg: Amazons Gutschrift)`
// The order of an Amazon refund's reason, else null
export const amazonRefundOf = (reason: string): string | null =>
  reason.startsWith(`${AMAZON_REFUND} `) ? reason.slice(AMAZON_REFUND.length + 1) : null

/**
 * Why a credit is a refund from an expense vendor, or null when it isn't one. Decided only
 * where who paid is certain:
 * - the Sozialversicherung pays it → „Sozialversicherung“, or the Finanzamt → „Finanzamt“
 *   (authorityCredit: by the paying account's holder, or the Abgabenkonto);
 * - it is a card purchase given back („PROCESSOR*VENDOR“) → „Kauf bei VENDOR über X“;
 * - a card issuer pays it, as its account's holder (a credit balance after a returned
 *   purchase, a bonus: money of a settlement back) → „Guthaben aus der
 *   Kreditkartenabrechnung PayLife“ (lib/card-issuers.ts). An issuer only named in a
 *   client's text („Workshop bezahlt per Amex“) is none;
 * - Amazon pays it back for an order the text names (D23, amazonRefundOrder; checked last) →
 *   „Amazon-Bestellung <order>“.
 * „Gutschrift“ alone says nothing: every credit's bank text starts with it. A private
 * deposit and a credit naming one of the owner's invoices (RN-…) are never refunds.
 * A Buchungsregel decides no credit any more (PR „Payer names“, D2): a vendor the owner pays
 * may pay him too (royalties, a payout, a landlord who is a client), and „Gutschrift“ is
 * also a self-billed invoice. A credit a rule names is asked instead (refundQuestion), so
 * `vendors` is not read here; the callers pass them on.
 */
export function refundReason(tx: CreditText, vendors: readonly RuleKeywords[]): string | null {
  // Mado: not read (see above); kept so the callers' signature stays Bookmatic's
  void vendors
  if (isPrivateDeposit(tx)) return null
  const counterparty = tx.counterparty || ''
  const reference = tx.reference || ''
  if (invoiceKey(`${reference} ${counterparty}`)) return null

  // Who pays, not what a client wrote: a client's text naming either is asked instead
  // (authorityMention)
  const authority = authorityCredit(tx)
  if (authority) return authority

  const purchase = processorPurchaseOf(counterparty) ?? processorPurchaseOf(reference)
  if (purchase) return `Kauf bei ${purchase.vendor} über ${purchase.processor}`
  if (CARD_TRANSACTION.test(reference)) {
    const merchant = counterparty.split('\\')[0].trim().slice(0, 40)
    return merchant ? `Kartenzahlung bei ${merchant} zurück` : 'Kartenzahlung zurück'
  }
  // A card issuer as the paying account's holder; a card row above has no such account,
  // and an issuer named there („AMEX TRAVEL“) is a merchant
  const issuerCredit = issuerCreditReason(tx)
  if (issuerCredit) return issuerCredit
  const amazon = amazonRefundOrder(tx)
  if (amazon) return `${AMAZON_REFUND} ${amazon}`
  return null
}

/** What a refund row says instead of a suggestion. */
export const REFUND_NOTE = '⚠ Erstattung — in bookamat als Aufwandsminderung buchen'
/**
 * The Finanzamt's credit is no reduction of an expense: it pays back Umsatzsteuer
 * (bookamat's Ertragskonto „Vom Finanzamt erstattete USt“) or Einkommensteuer (private,
 * a Privateinlage), and the bank text doesn't say which.
 */
export const FINANZAMT_CREDIT_NOTE =
  '⚠ Gutschrift vom Finanzamt — in bookamat buchen: USt-Erstattung auf „Vom Finanzamt erstattete USt“, Einkommensteuer-Erstattung als Privateinlage'
/**
 * The Sozialversicherung pays back contributions (a reduction of the Sozialversicherung
 * expense) but also pays benefits to the insured (Wahlarzt-Kostenerstattung, Krankengeld,
 * Wochengeld): those are private.
 */
export const SVS_CREDIT_NOTE =
  '⚠ Gutschrift der Sozialversicherung — in bookamat buchen: Beitragsgutschrift als Aufwandsminderung auf „Sozialversicherung“, Leistungen (Arztkosten, Krankengeld …) als Privateinlage'
export function refundNote(reason: string): string {
  const amazonOrder = amazonRefundOf(reason)
  return reason === 'Finanzamt' ? FINANZAMT_CREDIT_NOTE
    : reason === 'Sozialversicherung' ? SVS_CREDIT_NOTE
    : amazonOrder ? AMAZON_REFUND_NOTE(amazonOrder)
    : `${REFUND_NOTE} (${reason})`
}

/**
 * A credit whose text names the Finanzamt or the Sozialversicherung, paid by someone else:
 * a holder is printed, and the credit is not theirs (authorityCredit). Mostly a client's
 * payment („Workshop Finanzamt Wien“, „Honorar Juli abzgl. Sozialversicherung“) — but it
 * may be the authority's from an account the app does not know, so it is asked, never
 * booked in bulk. Read in the counterparty and the whole bank text (a purpose over two
 * lines). None for the owner's own accounts: their own rules and questions speak
 * (isPrivateDeposit, ownCreditNote). `holder` '' when the payer was read past easybank's own
 * line that only PR „SEPA-Zahlung“ reads as one (payerUncertain): the note then names no payer,
 * where before that PR it quoted easybank's line as the payer.
 */
export type AuthorityMention = { authority: Authority; holder: string }
export function authorityMention(tx: CreditText): AuthorityMention | null {
  const holder = otherPayer(tx)
  if (!holder || ownerNameWithExtras(holder)) return null
  if (isOwnCredit(tx)) return null
  const authority = authorityNamedIn(`${tx.counterparty || ''} ${tx.reference || ''}`)
  return authority ? { authority, holder: payerUncertain(tx) ? '' : holder } : null
}
// The note; `holder` null or '': no payer can be read after the account line (refundQuestion
// c), or who paid is not certain (payerUncertain)
export const authorityMentionNote = (m: { authority: Authority; holder: string | null }): string => {
  const who = m.holder ? `, gezahlt hat aber „${m.holder}“` : '; wer gezahlt hat, ist nicht eindeutig'
  return m.authority === 'Finanzamt'
    ? `⚠ Der Text nennt das Finanzamt${who} — Kundenzahlung (dann Einnahme) oder Erstattung vom Finanzamt (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.`
    : `⚠ Der Text nennt die Sozialversicherung${who} — Kundenzahlung (dann Einnahme) oder Gutschrift der Sozialversicherung (dann nicht hier, sondern in bookamat buchen)? Bitte prüfen.`
}
// The note for a credit, or null when its text names neither or the authority pays it
export const authorityMentionNoteOf = (tx: CreditText): string | null => {
  const m = authorityMention(tx)
  return m ? authorityMentionNote(m) : null
}
// The AI's answer on such a credit: unsure, the note first, so „Alle“ never ticks it
export function flagAuthorityMention<T extends Guess>(s: T, tx: CreditText): T {
  const note = authorityMentionNoteOf(tx)
  return note ? flagGuess(s, note) : s
}

// ─── Who paid and the text point different ways: the row asks (PR „Payer names“, D2) ────

const REFUND_THERE = 'Erstattung (dann nicht hier, sondern in bookamat als Aufwandsminderung buchen)'
/** The notes of a credit the refund decision asks about (refundQuestionOf), verbatim. */
export const payerRuleQuestionNote = (payer: string, rule: string, text: readonly string[] = []): string =>
  `⚠ Gezahlt hat „${payer}“ (Buchungsregel „${rule}“) — ${REFUND_THERE} oder Einnahme? Bitte prüfen.${text.length ? ` Text: „${text.join(' / ')}“` : ''}`
export const textRuleQuestionNote = (keyword: string, rule: string, payer: string): string =>
  `⚠ Der Text enthält „${keyword}“ (Buchungsregel „${rule}“), gezahlt hat aber „${payer}“ — ${REFUND_THERE} oder Kundenzahlung (dann Einnahme)? Bitte prüfen.`
export const unclearPayerQuestionNote = (line: string, keyword: string, rule: string): string =>
  `⚠ Wer gezahlt hat, ist nicht eindeutig (nach dem Konto steht „${line}“); der Text enthält „${keyword}“ (Buchungsregel „${rule}“) — ${REFUND_THERE} oder Einnahme? Bitte prüfen.`

/**
 * A credit whose payer and text point different ways as to a Buchungsregel — or whose payer
 * cannot be read —, asked instead of decided (D2), with its note:
 * - a) a Buchungsregel names the payer (a keyword part is a word of the payer's name — when
 *   no payer can be read, of the text after the account line's IBAN) or the paying account
 *   (a part „BIC IBAN Name“, „BIC IBAN“ or a bare IBAN that stands in the bank text): refund
 *   or revenue? The text after the payer follows, when there is one, reference lines left out;
 * - b) no rule names the payer, but a line after the payer holds an active rule's keyword
 *   part as a word — any line but an account line, the walk's reference lines included
 *   („912345678901 Testnetz Gutschrift“): refund or the client's payment?
 * - c) an account is printed but no payer can be read, and a line after it holds a rule's
 *   keyword part — or names the Finanzamt or the SVS: then the authority question's text.
 *   Without either, the Finanzamt or the SVS named elsewhere in the bank text (a purpose
 *   before the account line, another account's holder) asks the authority question too.
 * None for the owner's own credits (their own rule and questions speak: isOwnCredit), a
 * credit refundReason decides, a text naming one of the owner's invoices (an RN number, or a
 * number in his form YYYYMMNNN), and a credit the authority question asks (authorityMention).
 * One question per row.
 */
export type RefundQuestion = { case: 'a' | 'b' | 'c'; note: string }
export function refundQuestionOf(tx: CreditText, vendors: readonly RuleKeywords[]): RefundQuestion | null {
  if (isOwnCredit(tx) || refundReason(tx, vendors) || namesOwnInvoice(tx) || authorityMention(tx)) return null
  const reading = payerReadingOf(tx)
  // The owner himself as the payer (his name alone on the line after the account line): his
  // own money, never a refund or a client's payment — no question
  if (ownerNameWithExtras(reading.payer)) return null
  const hit = ruleOf(reading, creditTextOf(tx), vendors)
  if (hit) {
    const payer = reading.payer || reading.holderText || `Konto ${hit.iban || reading.iban}`
    return { case: 'a', note: payerRuleQuestionNote(payer, hit.rule.name, reading.after) }
  }
  if (!reading.printed) {
    // No account printed and no name to quote (otherPayer ''): the authority question, asked
    // with who paid unclear
    const authority = otherPayer(tx) ? null : authorityNamedIn(`${tx.counterparty || ''} ${tx.reference || ''}`)
    return authority ? { case: 'c', note: authorityMentionNote({ authority, holder: null }) } : null
  }
  if (reading.payer) {
    const k = keywordIn(reading.text, vendors)
    return k ? { case: 'b', note: textRuleQuestionNote(k.keyword, k.rule, reading.payer) } : null
  }
  const authority = authorityNamedIn(reading.text.join(' '))
  if (authority) return { case: 'c', note: authorityMentionNote({ authority, holder: null }) }
  const k = keywordIn(reading.text, vendors)
  if (k) return { case: 'c', note: unclearPayerQuestionNote(reading.next, k.keyword, k.rule) }
  // Elsewhere in the bank text, only where the lines after the account line leave it silent:
  // „…|Rueckzahlung Finanzamt Wien|BIC IBAN|Gutschrift SEPA-Zahlung (EU-Raum)“ asks as D1
  // promised, and so does its „Gutschrift Überweisung“ form (recheck of PR „SEPA-Zahlung“)
  const elsewhere = authorityNamedIn(creditTextOf(tx))
  return elsewhere ? { case: 'c', note: authorityMentionNote({ authority: elsewhere, holder: null }) } : null
}

// A note of the refund question (refundQuestionOf), whatever rule or keyword it names
const isRefundQuestionNote = (note: string): boolean =>
  /^⚠ (?:Gezahlt hat „|Der Text enthält „|Wer gezahlt hat, ist nicht eindeutig)/.test(note) || note.includes('; wer gezahlt hat, ist nicht eindeutig —')
/** A row's match_note without the refund question: a credit Mado's booking covers is Mado's payment. */
export const withoutRefundQuestion = (note: string | null | undefined): string | null =>
  (note || '').split(' · ').filter(p => p && !isRefundQuestionNote(p)).join(' · ') || null
/** The AI's answer without the refund question flagRefundQuestion put in front of its reasoning. */
export function withoutRefundQuestionGuess<T extends Guess>(s: T | undefined, tx: CreditText, vendors: readonly RuleKeywords[]): T | undefined {
  const note = s ? refundQuestion(tx, vendors) : null
  return s && note && (s.reasoning || '').startsWith(note) ? { ...s, reasoning: s.reasoning.slice(note.length).trim() } : s
}
/** The note of a credit that is asked (refundQuestionOf), else null. */
export const refundQuestion = (tx: CreditText, vendors: readonly RuleKeywords[]): string | null =>
  refundQuestionOf(tx, vendors)?.note ?? null
// The AI's answer on such a credit: unsure, the note first, so „Alle“ never ticks it
export function flagRefundQuestion<T extends Guess>(s: T, tx: CreditText, vendors: readonly RuleKeywords[]): T {
  const note = refundQuestion(tx, vendors)
  return note ? flagGuess(s, note) : s
}

// ─── Drafts saved before refunds were decided by who pays ─────────────────────────────

// An old refund row of the Finanzamt or the Sozialversicherung that someone else paid
export const staleAuthorityRefundNote = (holder: string): string =>
  `⚠ Älterer Entwurf: als Erstattung eingestuft, gezahlt hat aber „${holder}“ — eine Kundenzahlung? Dann CSV neu analysieren.`
// … whose payer cannot be read after the account line (an older reader took the purpose line)
export const STALE_UNCLEAR_AUTHORITY_REFUND_NOTE =
  '⚠ Älterer Entwurf: als Erstattung eingestuft, wer gezahlt hat, ist aber nicht eindeutig — CSV neu analysieren, dann entscheiden.'
// An old refund row of a Buchungsregel: a rule decides no credit any more (D2)
export const staleRuleRefundNote = (rule: string): string =>
  `⚠ Älterer Entwurf: als Erstattung (Buchungsregel „${rule}“) eingestuft — jetzt wird bei solchen Gutschriften gefragt: CSV neu analysieren, dann entscheiden.`

/**
 * A draft analysed before this update, loaded (lib/import-drafts.ts convertDraftRows,
 * before the income account guard): an income row the refund check now calls a refund
 * (an SVS credit with a purpose line) becomes a refund row, as the booking route already
 * treats it: `refund`, its note in front of match_note, its suggestion kept but never
 * booked. Only a row with no refund yet, no Mado invoice and no fixed rule's suggestion. A
 * row held as booked (status 'duplicate') converts too and keeps its hold, as a new Analyse
 * holds a refund row (PR „Job 1 fixes“ § 3.1): its booking is then shown beside the refund,
 * not beside a revenue suggestion. `changed`: the converted rows not held as booked — the
 * page unticks them; a held row is never counted or unticked.
 * Such a row the refund decision now asks about (refundQuestion, with `rules`, the current
 * Buchungsregeln) becomes „Unsicher“, the question first: `asked`, counted and unticked the
 * same way — a row held as booked too when the owner booked it anyway (`acked`, „Trotzdem
 * buchen“: then bookable). A row that carries a refund question already, whatever rule it
 * names (a draft the updated page saved, a rule renamed since), is left as it is.
 * An old refund row of the Finanzamt or the Sozialversicherung that they no longer pay keeps
 * `refund`: there is no AI answer to fall back on, and the booking route keeps skipping it
 * until a new Analyse. Its note says so, in front, once: who paid (a client whose text named
 * them), or that who paid is unclear (no payer readable after the account line).
 * An old refund row of a Buchungsregel („Buchungsregel „X““, PR „Payer names“): a rule
 * decides no credit any more (D2). The refund the check now gives instead (the Finanzamt,
 * the SVS, a card purchase given back) replaces it, its note in front; without one it keeps
 * `refund` — the booking route keeps skipping it — with a note in front, once: a new Analyse
 * asks. With no rules (none could be read, or none are saved) the old rule refunds and the
 * questions are left as they are. Converting twice changes nothing.
 */
export function refundDraftRows(
  rows: MatchedIncomeTransaction[],
  rules: readonly RuleKeywords[],
  // The rows held as booked that the owner booked anyway (review.acked_income)
  acked: readonly number[] | null = null,
): { rows: MatchedIncomeTransaction[]; changed: number[]; asked: number[] } {
  const changed: number[] = []
  const asked: number[] = []
  const released = new Set((acked ?? []).map(Number))
  const notesOf = (t: MatchedIncomeTransaction): string[] => (t.match_note || '').split(' · ').filter(Boolean)
  const withNote = (t: MatchedIncomeTransaction, note: string): MatchedIncomeTransaction =>
    notesOf(t).includes(note) ? t : { ...t, match_note: [note, t.match_note].filter(Boolean).join(' · ') }
  const out = rows.map((t, i) => {
    if (!t?.transaction) return t
    if (t.refund) {
      const byRule = /^Buchungsregel „(.*)“$/.exec(t.refund)
      if (byRule) {
        if (rules.length === 0) return t
        const reason = refundReason(t.transaction, rules)
        if (!reason) return withNote(t, staleRuleRefundNote(byRule[1]))
        const old = refundNote(t.refund)
        return { ...t, refund: reason, match_note: [refundNote(reason), ...notesOf(t).filter(n => n !== old)].join(' · ') }
      }
      if (t.refund !== 'Finanzamt' && t.refund !== 'Sozialversicherung') return t
      if (authorityCredit(t.transaction)) return t
      const payer = otherPayer(t.transaction)
      return withNote(t, payer ? staleAuthorityRefundNote(payer) : STALE_UNCLEAR_AUTHORITY_REFUND_NOTE)
    }
    if (t.mado_invoice || t.ai_suggested?.source === 'rule') return t
    const reason = refundReason(t.transaction, rules)
    if (reason) {
      if (t.status !== 'duplicate') changed.push(i)
      return { ...t, refund: reason, match_note: [refundNote(reason), t.match_note].filter(Boolean).join(' · ') }
    }
    if (rules.length === 0 || notesOf(t).some(isRefundQuestionNote)) return t
    const note = refundQuestion(t.transaction, rules)
    if (!note) return t
    if (t.status !== 'duplicate' || released.has(i)) asked.push(i)
    return {
      ...t,
      match_note: [note, t.match_note].filter(Boolean).join(' · '),
      ai_suggested: t.ai_suggested ? flagGuess(t.ai_suggested, note) : t.ai_suggested,
    }
  })
  return { rows: out, changed, asked }
}

// The page's notice after `n` rows of an older draft became refund rows (joined to its
// others); `unticked`: some of them were ticked (the page unticks them)
export const refundDraftNotice = (n: number, unticked = true): string =>
  `Älterer Entwurf: ${n === 1 ? 'eine Gutschrift ist' : `${n} Gutschriften sind`} jetzt als Erstattung erkannt — nicht hier als Einnahme buchen, sondern in bookamat${unticked ? '; nicht mehr angekreuzt' : ''}.`
// The page's notice after `n` credits of an older draft are now asked whether they are a
// refund or revenue (refundQuestion); `unticked`: some of them were ticked (the page unticks them)
export const refundQuestionDraftNotice = (n: number, unticked = true): string =>
  `Älterer Entwurf: bei ${n === 1 ? 'einer Gutschrift' : `${n} Gutschriften`} ist jetzt fraglich, ob Erstattung oder Einnahme — die Frage steht an der Zeile${unticked ? '; nicht mehr angekreuzt' : ''}.`
