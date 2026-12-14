/**
 * Transfers between the owner's own accounts (audit P1-12).
 *
 * The expense prompt used to call every payment with an IBAN or BIC in its text a private
 * transfer. Column 0 of the easybank CSV (the account's own IBAN) is in every prompt, so
 * it fired on every row: in production it titled nine business payments „Privatentnahme“
 * (two supplier invoices, ESt, USt, 4× Amazon, PayLife), two without any warning. An own
 * transfer is recognised here instead, in code, before any Buchungsregel, receipt search
 * or AI: the holder of the counterparty account is the owner himself.
 *
 * Pure, no server imports: lib/refunds.ts imports this, and it is in the client bundle.
 */

import type { AiSuggestion, BookamatAccounts } from '@/lib/expenses/types'

// Mado: OWNER_NAME and OWN_BUSINESS_IBANS come from Einstellungen (the owner's name, the
// IBAN on the owner's invoices and the other business accounts), set by lib/expenses/owner.ts
// setExpenseOwner before the engine runs — on the server per request and on the page from
// the settings it was given, so both read the same. Bookmatic kept them as constants here.

// The owner's name as the bank prints it as an account holder („Konrad Testmann“,
// „TESTMANN KONRAD“); '' = none set: then no holder is the owner.
export let OWNER_NAME = ''

/** An IBAN as it is compared: no spaces, upper-case. */
export const normIban = (v: string | null | undefined): string => (v || '').replace(/\s+/g, '').toUpperCase()

// The owner's other BUSINESS accounts (another bank's). A transfer to or from one of them is
// no Privatentnahme/Privateinlage, even with the owner as its holder. Never list a card
// issuer's or a collector's IBAN here (PayLife AT37…): its debits are business expenses.
export let OWN_BUSINESS_IBANS: string[] = []

// The IBAN lengths of the SEPA countries (Albania, Montenegro, North Macedonia, Moldova and
// Serbia, which joined the scheme lately, included); any other country 15–34 characters
const IBAN_LENGTH: Record<string, number> = {
  AT: 20, DE: 22, IE: 22, LT: 20, CH: 21, LU: 20, NL: 18, BE: 16, GB: 22, FR: 27, IT: 27,
  ES: 24, PL: 28, CZ: 24, SK: 24, HU: 28, SI: 19, HR: 21, SE: 24, DK: 18, FI: 18, PT: 25,
  MT: 31, CY: 28, BG: 22, RO: 24, LV: 21, LI: 21, EE: 20, GR: 27, NO: 15, IS: 26,
  MC: 27, SM: 27, GI: 23, AD: 24, VA: 22, AL: 28, ME: 22, MK: 19, MD: 24, RS: 22,
}
// Greedy and word-bounded: a whole token, never a prefix of a longer one (isIban checks it)
const IBAN_TOKEN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g

// ISO 13616's check digits (ISO 7064 mod 97-10): the first four characters moved to the
// end, each letter read as 10–35, the number mod 97 is 1
function checkDigitsHold(iban: string): boolean {
  let rest = 0
  for (const c of iban.slice(4) + iban.slice(0, 4)) {
    const v = c >= 'A' && c <= 'Z' ? String(c.charCodeAt(0) - 55) : c
    for (const d of v) rest = (rest * 10 + Number(d)) % 97
  }
  return rest === 1
}

/**
 * Is this an IBAN (shape and, for a known country, length)? One with a letter after its
 * check digits (GB29NWBK…, FR14…013M02606) also by its check digits: a mandate reference,
 * a creditor id or an IBAN cut at a line break is none. An all-digit one is not checked
 * (the tests' AT0000… accounts). An ISO 11649 creditor reference („RF18…“) is never one.
 */
export function isIban(v: string | null | undefined): boolean {
  const iban = normIban(v)
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false
  if (iban.startsWith('RF')) return false
  const length = IBAN_LENGTH[iban.slice(0, 2)]
  if (length && iban.length !== length) return false
  return !/[A-Z]/.test(iban.slice(4)) || checkDigitsHold(iban)
}

// An IBAN of a country in the table, at that country's length (isIban: and its check
// digits when it has letters)
const isTableIban = (iban: string): boolean => !!IBAN_LENGTH[iban.slice(0, 2)] && isIban(iban)

// ─── easybank's lines: the account line, reference lines, its own first line ─────────
// Column 1 of the CSV is one text; „|“ is a line break at 57 characters, not a field.

// A BIC: bank, country, location, optional branch („BKAUATWWXXX“, „REVOLT21XXX“, „ABNANL2A“)
const BIC = '[A-Z]{4}[A-Z]{2}[A-Z0-9]{2,5}'
/**
 * A line the parser passes over as „BIC IBAN“: a BIC-shaped word, then two letters and ten
 * or more digits (the walk's rule before PR „Payer names“: „KUNDENNR KD1234567890“), or an
 * IBAN-shaped code of 15+ characters with letters in it (GB29NWBK…). So a glued „BIC IBAN
 * Name“ line is never a name, while an order, flight or invoice number after an all-caps word
 * stays readable — „BESTELLUNG BE12345678 EXAMPLESHOP“, a card merchant „EUROWINGS EW1234“, a
 * purpose „RECHNUNGSNR RE123456“. An account line starts its line and is at most 46
 * characters long, so the bank never cuts its IBAN at the 57-character break.
 */
export const BIC_IBAN_LINE = new RegExp(`^${BIC}\\s+[A-Z]{2}(?:\\d{10,}|\\d{2}[A-Z0-9]{11,}(?![A-Za-z0-9]))`)
const LETTER_CODE_LINE = new RegExp(`^${BIC}\\s+([A-Z]{2}\\d{2}[A-Z0-9]{11,})(?![A-Za-z0-9])`)
const DIGITS_CODE_LINE = new RegExp(`^${BIC}\\s+[A-Z]{2}\\d{10,}`)
/**
 * A „BIC IBAN“ line by its letters alone: a code of 15+ characters with letters that is no
 * IBAN (its check digits fail) and not the two letters and 10+ digits the walk always
 * skipped — „BOOKINGCOM BC12AB3456789012“, „POLIZZENNR PZ12AB3456789012 Praemie“. The
 * parser's walk names such a line as it did before PR „Payer names“ (a card merchant, a
 * debit's purpose line); who paid (holderPlace) still passes over it.
 */
export function nonIbanCodeLine(line: string | null | undefined): boolean {
  const text = (line || '').trim()
  const m = LETTER_CODE_LINE.exec(text)
  return !!m && !DIGITS_CODE_LINE.test(text) && !isIban(m[1])
}
const BIC_THEN_IBAN = new RegExp(`^(${BIC})\\s+([A-Z]{2}\\d{2}[A-Z0-9]{11,30})(?![A-Za-z0-9])`)
const IBAN_FIRST = /^([A-Z]{2}\d{2}[A-Z0-9]{11,30})(?![A-Za-z0-9])/

export type AccountLine = { iban: string; holder: string }

/**
 * easybank's account line („NWBKGB2LXXX GB29NWBK60161331926819 Example Client Ltd“): its
 * IBAN and the text after it, trimmed ('' when nothing follows). The IBAN must pass isIban.
 * When the BIC's country (its characters 5–6) differs from the IBAN's — a Guadeloupe BIC
 * with a French IBAN, a Jersey BIC with a British one, „NOTPROVIDED“ — the IBAN's country
 * must be in the table, at its length, and its check digits must hold, all-digit ones too.
 * So „KUNDENNR KD12…“, „REFERENZ RF18…“, „RECHNUNG RE2026…“ and „KUNDENNR ME1234…“ are none.
 * null for any other line.
 */
export function bicIbanLine(line: string | null | undefined): AccountLine | null {
  const text = (line || '').trim()
  const m = BIC_THEN_IBAN.exec(text)
  if (!m || !isIban(m[2])) return null
  if (m[1].slice(4, 6) !== m[2].slice(0, 2) && !(isTableIban(m[2]) && checkDigitsHold(m[2]))) return null
  return { iban: m[2], holder: text.slice(m[0].length).trim() }
}

// A line that starts with an IBAN of a country in the table, without a BIC (the
// Finanzamt's and the SVS's layout „AT… Name“): its IBAN and the text after it
function ibanFirstLine(line: string | null | undefined): AccountLine | null {
  const text = (line || '').trim()
  const m = IBAN_FIRST.exec(text)
  if (!m || !isTableIban(m[1])) return null
  return { iban: m[1], holder: text.slice(m[0].length).trim() }
}

/** An account line (bicIbanLine), else a line that starts with an IBAN of a country in the table. */
export const accountLine = (line: string | null | undefined): AccountLine | null => bicIbanLine(line) ?? ibanFirstLine(line)

/**
 * easybank's stamp: a code, „/“ and its running number („FE/900002096“). The codes seen: the
 * seven in the owner's 2026 exports (BG, FE, MC, OG, VD, VA, VB) and six more in other
 * easybank exports (AT, BX, IG, MB, RI, WF). The letters mean nothing the app needs (PR
 * „SEPA-Zahlung“, D2). A closed list, never a shape: a client's text that only looks like a
 * stamp („PO/4711“, „KW/45 Honorar“) stays text.
 */
const KNOWN_STAMP_CODES = 'OG|BG|MC|VD|FE'
export const NEW_STAMP_CODES = 'VA|VB|AT|BX|IG|MB|RI|WF'
export const STAMP_CODES = `${KNOWN_STAMP_CODES}|${NEW_STAMP_CODES}`
// The five long-known codes count as before. The eight others count only where easybank prints
// them in the owner's exports: ending a line, from column 46 (its first line padded to 45
// characters, „Abbuchung SEPA-Zahlung (EU-Raum)   VB/900000001“; bankLineKind and the history's
// lib/duplicates.ts). A line that holds only such a code („VA/123456789“), or a client's text
// with one elsewhere („AT/2026 Projekt“, „AT/Muster Verein“, „MB/12“), stays text and a name, as
// on main: it is never passed over, never refused as a name, and never makes another line the
// payer, which could decide a refund instead of asking (review, rechecks and the docs check of PR
// „SEPA-Zahlung“).
/** A line or segment that starts with easybank's stamp: a long-known code, its digits cut or not („FE/“). */
export const STAMP_START = new RegExp(`^(?:${KNOWN_STAMP_CODES})\\/`)
// A line the walk passes over as easybank's stamp: a long-known code with a digit after „/“
const STAMP_REFERENCE = new RegExp(`^(?:${KNOWN_STAMP_CODES})\\/\\d`)

/**
 * The lines the parser's walk (lib/csv-parser.ts) passes over: a line starting like an
 * IBAN, a bare BIC, a „BIC IBAN“ line (BIC_IBAN_LINE: two letters and 10+ digits, as
 * before PR „Payer names“, or a code of 15+ characters with letters), SPESEN, easybank's
 * stamp alone on its line („FE/900002096“, a long-known code: the eight newer ones only end a
 * line), an invoice reference („RN-…“, „RE/…“,
 * „RG_…“), digits, a code starting with five digits, or less than three characters. Some
 * names are passed over too („DISTROKID“ is BIC-shaped): who paid is read by the narrower
 * name test (isHolderName).
 */
export function isReferenceLine(part: string | null | undefined): boolean {
  const p = (part || '').trim()
  return /^[A-Z]{2}\d{2}/.test(p)
    || new RegExp(`^${BIC}$`).test(p)
    || BIC_IBAN_LINE.test(p)
    || /^SPESEN\s*:?/i.test(p)
    || STAMP_REFERENCE.test(p)
    || /^(RN|RE|RG)[_\-\/]/i.test(p)
    || /^\d+$/.test(p)
    || /^\d{5,}/.test(p)
    || p.length < 3
}

// easybank's own first line: its booking words, then optionally its stamp („Abbuchung
// Dauerauftrag   BG/900002099“, „Gutschrift SEPA-Überweisung FE/0“ cut by the parser,
// „Abbuchung SEPA-Zahlung (EU-Raum)   VB/900000001“). „ue“ counts as „ü“, and words may be
// split by a space or a hyphen. „SEPA-Zahlung“ may carry a bracketed region („(EU-Raum)“,
// „(Nicht-EU-Raum)“). No u flag: the project compiles for a target without it (the i flag
// still matches „Ü“ to „ü“).
const STAMP = `(?:\\s+(?:${STAMP_CODES})\\/\\d*)?`
const UE = '(?:ü|ue)'
const JOIN = '[-\\s]?'
const OLD_TRANSFER_WORDS = `online${JOIN}banking|dauerauftrag|(?:(?:echtzeit|sepa|auslands|inlands)${JOIN})?${UE}berweisung`
const TRANSFER_WORD = `(?:${OLD_TRANSFER_WORDS}|sepa${JOIN}zahlung(?:\\s*\\([^)]*\\))?)`
const DEBIT_WORD = `(?:(?:sepa${JOIN})?(?:firmen${JOIN})?lastschrift|einzugserm(?:ä|ae)chtigung)`
const RETURN_WORD = `(?:r${UE}ckbuchung|r${UE}ck${JOIN}${UE}berweisung)`
const TRANSFER_LINE = new RegExp(`^abbuchung\\s+${TRANSFER_WORD}${STAMP}$`, 'i')
const DEBIT_LINE = new RegExp(`^(?:abbuchung\\s+)?${DEBIT_WORD}${STAMP}$`, 'i')
const CREDIT_LINE = new RegExp(`^(?:gutschrift(?:\\s+(?:${TRANSFER_WORD}|${DEBIT_WORD}))?|(?:gutschrift\\s+)?${RETURN_WORD})${STAMP}$`, 'i')
// easybank's own lines as the app read them before PR „SEPA-Zahlung“: its words without
// „SEPA-Zahlung“, and a stamp of the five long-known codes only (newBankLine)
const KNOWN_STAMP = `(?:\\s+(?:${KNOWN_STAMP_CODES})\\/\\d*)?`
const KNOWN_TRANSFER_WORD = `(?:${OLD_TRANSFER_WORDS})`
const KNOWN_BANK_LINES = [
  new RegExp(`^abbuchung\\s+${KNOWN_TRANSFER_WORD}${KNOWN_STAMP}$`, 'i'),
  new RegExp(`^(?:abbuchung\\s+)?${DEBIT_WORD}${KNOWN_STAMP}$`, 'i'),
  new RegExp(`^(?:gutschrift(?:\\s+(?:${KNOWN_TRANSFER_WORD}|${DEBIT_WORD}))?|(?:gutschrift\\s+)?${RETURN_WORD})${KNOWN_STAMP}$`, 'i'),
]

export type BankLineKind = 'transfer' | 'debit' | 'credit'
/**
 * easybank's own first line, by kind — it names no one:
 * - 'transfer': a transfer the owner made — Abbuchung Onlinebanking, Dauerauftrag,
 *   (Echtzeit-/SEPA-/Auslands-/Inlands-)Überweisung, SEPA-Zahlung (with any bracketed region);
 * - 'debit': a direct debit — (SEPA-)(Firmen-)Lastschrift, Einzugsermächtigung;
 * - 'credit': Gutschrift alone or with any of these, Rückbuchung, Rücküberweisung.
 * null for anything else: „Bezahlung Karte“, „Private Einzahlung“, „PAYLIFE ABRECHNUNG VOM
 * …“, an Amazon order line. A newer stamp code counts only where easybank prints its stamp,
 * from column 46, whole or cut by the parser („Gutschrift Überweisung … VA/9“): a client's
 * „Gutschrift AT/2026“, „Gutschrift VA/900000001“ or „Rückbuchung MB/12“ stays a name (rechecks
 * and the docs check of PR „SEPA-Zahlung“).
 */
const NEW_END_STAMP = new RegExp(`(?:${NEW_STAMP_CODES})\\/\\d*$`, 'i')
export function bankLineKind(s: string | null | undefined): BankLineKind | null {
  const p = (s || '').trim()
  const end = NEW_END_STAMP.exec(p)
  if (end && end.index < 45) return null
  return TRANSFER_LINE.test(p) ? 'transfer' : DEBIT_LINE.test(p) ? 'debit' : CREDIT_LINE.test(p) ? 'credit' : null
}
/**
 * Whether a line is easybank's own (bankLineKind) only since PR „SEPA-Zahlung“: its
 * „SEPA-Zahlung“ words, or one of the eight newer stamp codes from column 46. Before that PR
 * the app read such a line as text, so as a name, even a credit's payer (payerPastNewBankLine).
 */
export function newBankLine(s: string | null | undefined): boolean {
  const p = (s || '').trim()
  return bankLineKind(p) !== null && !KNOWN_BANK_LINES.some(r => r.test(p))
}

// An invoice word, with or without a number („RN-202612960“, „Re-Nr. 202604960“,
// „Rechnung“); „RE/MAX Immobilien GmbH“ stays a name
const INVOICE_WORD_LINE = /^(?:RN|RE|RG|Re-?Nr\.?|Rg\.?\s*-?\s*Nr\.?|Rechnungs-?(?:nummer|nr\.?)|Rechnung(?:\s*(?:Nr\.?|No\.?|Nummer))?|INV\s*-|Invoice(?:\s*(?:No\.?|Nr\.?|Number))?)\s*[-_\/:#.]?\s*(?:\d|$)/i
// A web address: the parser's own test (lib/csv-parser.ts)
const WEB_ADDRESS = /[a-zA-Z]{3,}\.[a-zA-Z]{3,}\.[a-zA-Z]{2,}/

/**
 * The name test: who paid is a name unless it is empty, digits (or starts with five), an
 * invoice word with or without a number, a line starting with an IBAN or a „BIC IBAN“ line,
 * a SPESEN line („Auslandsspesen 1,50“), easybank's stamp with or without digits, a card
 * stamp (POS, E-COMM), a web address, or easybank's own first line (bankLineKind) or its
 * first word alone. „DISTROKID“, „SOUNDCLOUD“, „RE/MAX Immobilien GmbH“ and „A1“ are names.
 */
export function isHolderName(s: string | null | undefined): boolean {
  const p = (s || '').trim()
  return passesNameChecks(p) && bankLineKind(p) === null
}
// The name test's checks other than easybank's own line (bankLineKind), on a trimmed line: the
// whole test as it stood before PR „SEPA-Zahlung“ for a line that PR newly reads as easybank's
// (newBankLine), whose old bankLineKind was null (payerPastNewBankLine)
function passesNameChecks(p: string): boolean {
  if (!p || /^\d+$/.test(p) || /^\d{5,}/.test(p)) return false
  if (INVOICE_WORD_LINE.test(p)) return false
  if (IBAN_FIRST.test(p) || BIC_IBAN_LINE.test(p)) return false
  if (/^\S*spesen\b/i.test(p)) return false
  if (STAMP_START.test(p)) return false
  // a card stamp: „POS 23,90 0001 K002 …“, „E-COMM X7Y2Z9 K002 …“ — its next word holds a
  // digit; „POS Media GmbH“ is a name
  if (/^(POS|E-COMM)(?:\s+\S*\d|\s*$)/.test(p)) return false
  if (WEB_ADDRESS.test(p)) return false
  return !/^abbuchung$/i.test(p)
}

/**
 * Where a bank text names the other side's account and its holder (holderName):
 * - `account`: the line of that account — the first account line (bicIbanLine) that is not
 *   the CSV's own and yields a name, else the first such line; without one, the same of the
 *   lines starting with an IBAN of a country in the table (the Finanzamt's layout). Lines
 *   whose check digits hold come first: a reference word may spell its code's country
 *   („MANDATREF AT1234…“), and the tests' all-digit accounts still read when alone. -1: none;
 * - `iban`: its IBAN ('' when none);
 * - `line`: the line the holder stands on — the account's own line (the text after its
 *   IBAN), else the next line when only reference lines (isReferenceLine) follow that one.
 *   -1: no name can be read;
 * - `name`: that holder, when it passes the name test (isHolderName); else ''.
 */
export type HolderPlace = { account: number; iban: string; line: number; name: string }
// The account lines holderPlace tries, in its order, each with the line its holder would stand
// on: the text after its IBAN, else the next line when only reference lines follow that one
// ('' when neither). Without an account line, the lines starting with an IBAN; with one that
// yields no name, those are not read.
type HolderSlot = { k: number; iban: string; line: number; text: string }
function holderSlots(bankText: string | null | undefined, ownIban?: string | null): HolderSlot[] {
  const lines = (bankText || '').split('|')
  const own = normIban(ownIban)
  for (const read of [bicIbanLine, ibanFirstLine]) {
    const accounts: { k: number; account: AccountLine }[] = []
    for (let k = 0; k < lines.length; k++) {
      const account = read(lines[k])
      if (account && account.iban !== own) accounts.push({ k, account })
    }
    const ordered = [...accounts.filter(a => checkDigitsHold(a.account.iban)), ...accounts.filter(a => !checkDigitsHold(a.account.iban))]
    if (ordered.length) {
      return ordered.map(({ k, account }) => {
        if (account.holder) return { k, iban: account.iban, line: k, text: account.holder }
        const next = k + 1 < lines.length && lines.slice(k + 2).every(l => isReferenceLine(l)) ? lines[k + 1].trim() : ''
        return { k, iban: account.iban, line: k + 1, text: next }
      })
    }
  }
  return []
}
export function holderPlace(bankText: string | null | undefined, ownIban?: string | null): HolderPlace {
  const slots = holderSlots(bankText, ownIban)
  const payer = slots.find(s => isHolderName(s.text))
  if (payer) return { account: payer.k, iban: payer.iban, line: payer.line, name: payer.text }
  return slots.length ? { account: slots[0].k, iban: slots[0].iban, line: -1, name: '' } : { account: -1, iban: '', line: -1, name: '' }
}

/**
 * Whether holderPlace read the payer only after passing over an account line whose holder
 * would stand on easybank's own line that PR „SEPA-Zahlung“ newly reads as one (newBankLine)
 * and that the name test took as a name before that PR: „…|BIC IBAN|Gutschrift SEPA-Zahlung
 * (EU-Raum)|BIC IBAN Finanzamt Oesterreich“. Before that PR the walk took that line as the
 * payer; now it reads a later account's holder, which may be a client's text. Only the accounts
 * the walk tries before the payer's count, never the CSV's own, and not a line the old name test
 * refused anyway („Gutschrift SEPA-Zahlung (www.muster.at)“, a web address): a text with
 * easybank's long-known words reads exactly as before.
 */
export function payerPastNewBankLine(bankText: string | null | undefined, ownIban?: string | null): boolean {
  let passed = false
  for (const s of holderSlots(bankText, ownIban)) {
    if (isHolderName(s.text)) return passed
    if (newBankLine(s.text) && passesNameChecks(s.text.trim())) passed = true
  }
  return false
}

/**
 * Who a bank text names as the other side — the payer of a credit: the holder printed
 * after the IBAN of the first account line („BIC IBAN Name“, letters allowed) that is not
 * the CSV's own and yields a name — the text after the IBAN, else the next line when only
 * reference lines follow that one („…|BIC IBAN|Name“, „…|BIC IBAN|Name|RN-202612960“).
 * Without an account line, only a line that starts with an IBAN of a country in the table
 * (the Finanzamt's and the SVS's layout „AT… Name“), the same way: an IBAN inside a line
 * („Bitte auf DE89… überweisen“) never names anyone. '' unless it passes the name test.
 */
export function holderName(bankText: string | null | undefined, ownIban?: string | null): string {
  return holderPlace(bankText, ownIban).name
}

export type CounterpartyAccount = { iban: string; holder: string }

/**
 * The counterparty's account in an easybank bank text: the first IBAN that is not the
 * CSV's own (column 0), and its holder. The „|“ in the text is a line break at 57
 * characters, not a field separator: the holder is the text after the IBAN on the same
 * line („…|BIC IBAN Konrad Testmann|Private Auszahlung“, „…|IBAN Wien 3/6/7/11/15
 * Schwechat Gerasd|2601/03+10000E“). Only when nothing follows it there and the next line
 * is the last one, that line is the holder („…|BIC IBAN|Beispiel GmbH“). Otherwise there
 * is none (''). A card row has no IBAN; „SOFTWARE“ or „BROTHERS“ are no account.
 */
export function findCounterpartyAccount(bankText: string | null | undefined, ownIban?: string | null): CounterpartyAccount | null {
  const lines = (bankText || '').split('|')
  const own = normIban(ownIban)
  for (let k = 0; k < lines.length; k++) {
    const re = new RegExp(IBAN_TOKEN.source, 'g')
    let m: RegExpExecArray | null
    while ((m = re.exec(lines[k]))) {
      const iban = m[0]
      if (!isIban(iban) || iban === own) continue
      let holder = lines[k].slice(m.index + iban.length).trim()
      if (!holder && k === lines.length - 2) holder = lines[k + 1].trim()
      return { iban, holder }
    }
  }
  return null
}

// A name's words, as compared: lower-case, without diacritics, anything but a letter a
// space („Testmann, Konrad“ → testmann konrad)
const nameText = (s: string): string =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ß/g, 'ss').replace(/[^a-z]+/g, ' ')
const nameTokens = (s: string): string[] => nameText(s).trim().split(' ').filter(Boolean)
let OWNER_TOKENS: string[] = []

// The owner as Einstellungen give it: the name and the business accounts (lib/expenses/owner.ts)
export function setOwner(owner: { name?: string | null; businessIbans?: readonly (string | null | undefined)[] | null }): void {
  OWNER_NAME = (owner.name ?? '').trim()
  OWNER_TOKENS = nameTokens(OWNER_NAME)
  OWN_BUSINESS_IBANS = Array.from(new Set((owner.businessIbans ?? []).map(normIban).filter(isIban)))
}

/**
 * Is this account holder the owner himself, in either order („Konrad Testmann“,
 * „TESTMANN KONRAD“, „Testmann, Konrad“)? Exactly his name: anything more (e.U., GmbH, a
 * title, a second person, a firm name) is another account holder.
 */
export function isOwnerName(holder: string | null | undefined): boolean {
  const words = nameTokens(holder || '').sort()
  const owner = OWNER_TOKENS.slice().sort()
  return owner.length > 0 && words.length === owner.length && words.every((w, k) => w === owner[k])
}

// What may stand beside the owner's name on an account that is still his: an academic or
// honorific title (Mag., Dr., DI, Dipl.-Ing., Ing., MA, BA, MSc, BSc, Prof.) or „e.U.“ /
// „eU“ (his sole proprietorship is no other person). As name words: „Dipl.-Ing.“ is
// „dipl ing“, „e.U.“ is „e u“ (read as one).
const NAME_EXTRAS = new Set(['mag', 'dr', 'di', 'dipl', 'ing', 'ma', 'ba', 'msc', 'bsc', 'prof', 'eu'])

/**
 * Is this account holder the owner, alone or with only a title or „e.U.“ besides („Mag.
 * Konrad Testmann“, „Konrad Testmann e.U.“, „TESTMANN KONRAD, MSc“)? Not the fixed rule's
 * test (isOwnerName, his name exactly), but the question whether an account the rule did
 * not take is still one of his own. A firm (GmbH, OG, KG, AG) is a separate legal person,
 * and any other word a second person or a firm name: no.
 */
export function ownerNameWithExtras(holder: string | null | undefined): boolean {
  if (OWNER_TOKENS.length === 0) return false
  const rest = nameText(holder || '').replace(/(^| )e u(?= |$)/g, '$1eu').trim().split(' ').filter(Boolean)
  for (const w of OWNER_TOKENS) {
    const k = rest.indexOf(w)
    if (k < 0) return false
    rest.splice(k, 1)
  }
  return rest.every(w => NAME_EXTRAS.has(w))
}

/**
 * Does the owner's full name (either order, with or without a comma) stand in the bank
 * text outside the holder field („…Vers.-Nr. …, Testmann Konrad|…|BIC IBAN|Muster Versicherung
 * …“)? The lines are joined without a separator first: the bank cuts names and words at
 * the line break. The surname alone never counts („GOOGLE WORKSPACE_TESTM“). `holder`:
 * the holder field, when the caller has it; else it is read from the text.
 */
export function ownerNameInText(bankText: string | null | undefined, holder?: string | null): boolean {
  try {
    if (OWNER_TOKENS.length === 0) return false
    const text = bankText || ''
    const field = (holder ?? findCounterpartyAccount(text)?.holder ?? '').trim()
    const at = field ? text.indexOf(field) : -1
    const outside = at >= 0 ? text.slice(0, at) + text.slice(at + field.length) : text
    const joined = nameText(outside.split('|').join(''))
    const reversed = [OWNER_TOKENS[OWNER_TOKENS.length - 1], ...OWNER_TOKENS.slice(0, -1)]
    return [OWNER_TOKENS, reversed].some(words => joined.includes(words.join(' ')) || joined.includes(words.join('')))
  } catch {
    return false
  }
}

/**
 * A private title or category: „Privatentnahme“, „Privateinlage“ (also „Privat-Entnahme“).
 * Shared by the classifier's guards, the drafts and the import page.
 */
export const PRIVATE_TITLE = /privat\s*-?\s*(entnahme|einlage)/i

/**
 * A guess that called a debit private — no Beleg needed (requires_invoice false, a
 * private title or category, no Buchungsregel) — booked on a business Steuerkonto after
 * all: a business expense needs its Beleg like any other, so the import page blocks it
 * like a missing one. `bookedCostAccounts`: the Steuerkonto names the booking's lines use
 * (undefined: not known); `hasReceipt`: a receipt attached by hand or found at Analyse.
 */
export function privateGuessOnBusiness(
  t: { vendor?: unknown; ai_suggested?: Pick<AiSuggestion, 'requires_invoice' | 'title' | 'category'> | null },
  bookedCostAccounts: (string | null | undefined)[],
  hasReceipt: boolean,
): boolean {
  const ai = t.ai_suggested
  if (t.vendor || !ai || ai.requires_invoice !== false) return false
  if (!PRIVATE_TITLE.test(`${ai.title || ''} ${ai.category || ''}`)) return false
  // Only an account that needs a Beleg counts: a private one does not, nor a tax payment
  // (Einkommensteuer, Umsatzsteuer laufendes Jahr) or the Sozialversicherung — where the
  // old IBAN rule's ESt/USt „Privatentnahme“ rows belong
  return !hasReceipt && bookedCostAccounts.some(name => !!name && !NO_BELEG_ACCOUNT.test(name))
}
const NO_BELEG_ACCOUNT = /privat|einkommensteuer|umsatzsteuer|sozialversicherung/i

// An invoice-like token: RN-/RN:/RN_ + digits, „Re-“ + digits, „Rg“ + digits, „Rechnung“
// (Rechnungsnr., Rechnungsnummer, Rechnung Nr.) + number, INV-…. It must start a word.
// (invoice-parsing's helpers are narrower — RN with six digits — or looser: „RG“ inside
// „Salzburg 1234“.)
const INVOICE_REF = /(?:^|[^A-Za-z0-9ÄÖÜäöüß])(RN\s*[-:_\/]?\s*\d+(?:[-\/]\d+)*|Re\s*-\s*\d+(?:[-\/]\d+)*|Rg\.?\s*(?:-?\s*Nr\.?)?\s*[-:#]?\s*\d+|Rechnung(?:s?\s*-?\s*(?:nummer|nr\.?|no\.?))?\s*[-:#]?\s*\d+|INV\s*-\s*[A-Z0-9]+(?:-[A-Z0-9]+)*)/i

// The first invoice-like token of a bank text outside its holder field. The lines are
// read joined both ways: a number cut at the line break, and a token at a line's start.
function invoiceRefOutside(bankText: string, holder: string): string | null {
  const at = holder ? bankText.indexOf(holder) : -1
  const outside = at >= 0 ? bankText.slice(0, at) + bankText.slice(at + holder.length) : bankText
  const lines = outside.split('|')
  const m = lines.join(' ').match(INVOICE_REF) || lines.join('').match(INVOICE_REF)
  return m ? m[1].trim() : null
}

export type OwnTransfer = {
  iban: string
  holder: string
  // An invoice-like token in the bank text („RE-12345“): an Auslagenersatz, or a client
  // paying through the owner's private account — never decided by the fixed rule alone
  invoiceRef: string | null
}

// An own transfer whose text names an invoice, where no suggestion asks about it
// (bookamat's lists missing, lib/matcher.ts; the import page's box): its note, with the
// question appended
export const withInvoiceQuestion = (text: string, own: Pick<OwnTransfer, 'invoiceRef'>): string =>
  own.invoiceRef
    ? `${text} · ⚠ Rechnungsnummer „${own.invoiceRef}“ im Text — Auslagenersatz? Dann die Ausgabe selbst gesondert buchen.`
    : text

type TransferText = { reference?: string | null; raw?: Record<string, string> | null }
// A row as the payer readers take it: an EasybankTransaction, or a draft's
type HolderText = TransferText & { counterparty?: string | null }

// The CSV's own IBAN of a row: column 0, else the IBAN column of a CSV with a header line
function ownIbanOf(tx: TransferText): string | null {
  const own = tx.raw?.col0 ?? tx.raw?.IBAN
  return typeof own === 'string' ? own : null
}

/**
 * The bank text a row's holder is read from: column 1; without it, the reference only when
 * one of its lines is an account line or starts with an IBAN of a country in the table
 * (accountLine: easybank's export with a header line, old and hand-built draft rows).
 * null otherwise: another bank's reference is its Verwendungszweck, which names no payer.
 */
export function holderTextOf(tx: HolderText | null | undefined): string | null {
  if (!tx) return null
  const col1 = tx.raw?.col1
  if (typeof col1 === 'string') return col1
  const reference = typeof tx.reference === 'string' ? tx.reference : ''
  return reference.split('|').some(line => accountLine(line)) ? reference : null
}

/**
 * Where a bank row's text names the other side (holderPlace), read from its bank text
 * (holderTextOf) with column 0 (else the header's IBAN column) as the own IBAN, and that
 * text. null when no text is read. Never throws: odd text has none.
 */
export function holderPlaceOf(tx: HolderText | null | undefined): { text: string; place: HolderPlace } | null {
  try {
    const text = holderTextOf(tx)
    return tx && text !== null ? { text, place: holderPlace(text, ownIbanOf(tx)) } : null
  } catch {
    return null
  }
}

/** payerPastNewBankLine of a bank row, read as holderPlaceOf reads it. Never throws. */
export function payerPastNewBankLineOf(tx: HolderText | null | undefined): boolean {
  try {
    const text = holderTextOf(tx)
    return !!tx && text !== null && payerPastNewBankLine(text, ownIbanOf(tx))
  } catch {
    return false
  }
}

/**
 * A bank row's holder (holderName) — for a credit, who paid —, read from its bank text
 * (holderTextOf), never from transaction.counterparty, with column 0 (else the header's
 * IBAN column) as the own IBAN. '' when none is printed. Never throws: odd text has none.
 */
export function holderNameOf(tx: HolderText | null | undefined): string {
  return holderPlaceOf(tx)?.place.name ?? ''
}

/**
 * A bank row's counterparty account (findCounterpartyAccount), read from its bank text:
 * column 1, else the reference; never the CSV's own IBAN (column 0). For a credit, the
 * paying account and its holder. Never throws: odd text (a draft's row) has none.
 */
export function counterpartyAccountOf(tx: TransferText | null | undefined): CounterpartyAccount | null {
  try {
    if (!tx) return null
    const col1 = tx.raw?.col1
    const col0 = tx.raw?.col0
    return findCounterpartyAccount(typeof col1 === 'string' ? col1 : (tx.reference || ''), typeof col0 === 'string' ? col0 : null)
  } catch {
    return null
  }
}

/**
 * A transfer between this account and one of the owner's own private accounts: the
 * counterparty account's holder is exactly the owner, and it is none of his business
 * accounts (checked first). Read from the bank text (column 1, else the reference), never
 * from transaction.counterparty: the parser stops at the purpose text („Private
 * Auszahlung“). The owner's name in the reference alone („Büromiete Musterstraße 1Konrad
 * Testmann“) is no transfer. Never throws: odd text is no transfer.
 */
export function ownTransfer(tx: TransferText | null | undefined): OwnTransfer | null {
  try {
    if (!tx) return null
    const col1 = tx.raw?.col1
    const bankText = typeof col1 === 'string' ? col1 : (tx.reference || '')
    const col0 = tx.raw?.col0
    const account = findCounterpartyAccount(bankText, typeof col0 === 'string' ? col0 : null)
    if (!account) return null
    if (OWN_BUSINESS_IBANS.includes(account.iban)) return null
    if (!isOwnerName(account.holder)) return null
    return { iban: account.iban, holder: account.holder, invoiceRef: invoiceRefOutside(bankText, account.holder) }
  } catch {
    return null
  }
}

/**
 * The „ALLE CSV-FELDER“ lines of the expense prompt („  key: value“), without the CSV's
 * own IBAN (column 0, and any field holding the same IBAN): it is on every row and says
 * nothing about the payment. `raw` itself is unchanged; the import page shows it.
 */
export function promptCsvFields(raw: Record<string, string> | null | undefined): string {
  const fields = raw || {}
  const own = isIban(fields.col0) ? normIban(fields.col0) : ''
  return Object.entries(fields)
    .filter(([, v]) => v)
    .filter(([, v]) => !own || normIban(String(v)) !== own)
    .map(([k, v]) => `  ${k}: ${v}`)
    .join('\n')
}

/**
 * The fixed rule's suggestion for an own transfer (a debit): „Privatentnahmen
 * (allgemein)“ (that exact name, else the only Steuerkonto starting with
 * „Privatentnahme“), „Keine Vorsteuer“ (linked to it, else by name in the list), 0 %, on
 * the CSV's own bank account. Certain — unless the text names an invoice (Auslagenersatz?
 * then the expense itself is booked on its own). Null when bookamat lacks either account.
 */
export function ownTransferExpenseSuggestion(
  own: OwnTransfer,
  lists: Pick<BookamatAccounts, 'cost_accounts' | 'purchasetax_accounts'> | null | undefined,
  csvBankId: number,
): AiSuggestion | null {
  const costAccounts = lists?.cost_accounts ?? []
  const squash = (name: string) => name.replace(/\s+/g, '').toLowerCase()
  const named = costAccounts.filter(a => /^privatentnahme/i.test(a.name.trim()))
  const cost = costAccounts.find(a => squash(a.name) === 'privatentnahmen(allgemein)') ?? (named.length === 1 ? named[0] : undefined)
  if (!cost) return null
  const keineVorsteuer = (a: { name: string }) => /^keine\s*vorsteuer/i.test(a.name.trim())
  const tax = (cost.purchasetaxaccounts ?? []).find(keineVorsteuer) ?? (lists?.purchasetax_accounts ?? []).find(keineVorsteuer)
  if (!tax) return null
  return {
    cost_account_id: cost.id,
    purchasetax_account_id: tax.id,
    bank_account_id: csvBankId,
    tax_percent: 0,
    // As any suggestion: Privatentnahmen's own lock books 0 / 0 (lib/account-locks.ts),
    // and a row the owner moves to a business account books like any other expense
    deductibility_amount_percent: 100,
    deductible_share: 1,
    country: '',
    supplier_region: 'AT',
    vatin: '',
    title: 'Privatentnahme',
    category: 'Privatentnahme',
    reasoning: own.invoiceRef
      ? `⚠ Überweisung auf dein eigenes Konto, aber mit Rechnungsnummer „${own.invoiceRef}“ im Text — Auslagenersatz? Dann die Ausgabe selbst gesondert buchen.`
      : `Überweisung auf dein eigenes Konto (Inhaber ${own.holder}, IBAN …${own.iban.slice(-4)}) — Privatentnahme (feste Regel).`,
    requires_invoice: false,
    certainty: own.invoiceRef ? 'niedrig' : 'hoch',
    source: 'rule',
  }
}
