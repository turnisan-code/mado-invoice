// Ported from Bookmatic lib/csv-parser.ts (475072f, brought up to 07a0818: PR „Payer names“
// and „SEPA-Zahlung“): the easybank rows as Bookmatic's expense engine reads them
// (EasybankTransaction: the gross amount, the type, the counterparty and the raw cells
// col0…col5). Papaparse is replaced by Mado's RFC 4180 splitter (lib/bank/parse.ts
// splitCsv); the logic per row is unchanged. Mado's own parser (lib/bank/parse.ts) reads
// the same file for the „Einnahmen“ tab.
import { parse, isValid, format } from 'date-fns'
import { splitCsv } from '@/lib/bank/parse'
import type { EasybankTransaction } from '@/lib/expenses/types'
import { BIC_IBAN_LINE, STAMP_START, bankLineKind, bicIbanLine, holderName, isReferenceLine, nonIbanCodeLine } from './own-transfer'

// Papaparse's `skipEmptyLines: true`: a line with nothing in it is no row
const rowsOf = (text: string, delimiter: string): string[][] =>
  splitCsv(text, delimiter).filter(row => !(row.length === 1 && row[0] === ''))

// Papaparse's `header: true`: the first row names the cells of every other row
function recordsOf(text: string, delimiter: string): Record<string, string>[] {
  const [header, ...rows] = rowsOf(text, delimiter)
  if (!header) return []
  return rows.map(row => Object.fromEntries(header.map((h, i) => [h, row[i] ?? ''])))
}

// easybank CSV format (no headers):
// Col 0: IBAN
// Col 1: Buchungstext (counterparty + reference, pipe-separated)
// Col 2: Buchungsdatum
// Col 3: Valutadatum
// Col 4: Betrag
// Col 5: Währung

// The receipt-amount check (gross or net of SPESEN, compared in cents) moved to the
// package-free lib/money.ts; re-exported for existing imports.
export { amountMatchesTransaction } from './money'

function parseAmount(raw: string): number {
  const cleaned = raw
    .replace(/[^\d,.\-]/g, '')
    .replace(/\.(?=\d{3})/g, '')  // remove thousands separator
    .replace(',', '.')             // decimal comma → point
  return parseFloat(cleaned) || 0
}

// easybank bundles card/foreign fees into the debit and records them as
// "SPESEN: X,XX" in the Buchungstext (occasionally without the colon). The
// merchant invoice is for the goods amount (gross − fee), so we surface the
// fee to make receipt matching work regardless of merchant (PayPal, Klarna,
// Revolut card, …).
function parseFee(buchungstext: string): number {
  const m = buchungstext.match(/SPESEN\s*:?\s*([\d.,]+)/i)
  if (!m) return 0
  return parseAmount(m[1])
}

// dd.MM.yyyy is the only format easybank actually exports (checked first, so it
// always wins when present). The slash formats below are an ambiguous fallback
// for other bank exports reaching the header-based parser — dd/MM and MM/dd
// can both match the same string (e.g. "03/06/2026"), so a slash date isn't
// pinned to one true reading. Kept only as a last resort; callers should treat
// a null return (nothing matched) as a hard parse failure, not a guess.
function parseDate(raw: string): string | null {
  const formats = ['dd.MM.yyyy', 'yyyy-MM-dd', 'dd/MM/yyyy', 'MM/dd/yyyy']
  for (const fmt of formats) {
    const parsed = parse(raw.trim(), fmt, new Date())
    if (isValid(parsed)) {
      // format() uses local calendar date — toISOString() would shift the date
      // back a day in timezones ahead of UTC (parser now also runs client-side)
      return format(parsed, 'yyyy-MM-dd')
    }
  }
  return null
}

function parseHeaderlessEasybank(csvContent: string): {
  transactions: EasybankTransaction[]
  errors: string[]
} {
  return easybankRows(rowsOf(csvContent, ';'))
}

// Mado: one statement line as stored (bank_lines.cells), read as the file's line is
export function transactionOfCells(cells: readonly string[]): EasybankTransaction | null {
  return easybankRows([[...cells]]).transactions[0] ?? null
}

function easybankRows(rows: string[][]): {
  transactions: EasybankTransaction[]
  errors: string[]
} {
  const result = { data: rows }

  const transactions: EasybankTransaction[] = []
  const errors: string[] = []

  for (let rowIndex = 0; rowIndex < result.data.length; rowIndex++) {
    const row = result.data[rowIndex]
    const lineNo = rowIndex + 1
    const rawLine = row.join(';').slice(0, 100)

    if (row.length < 5) {
      errors.push(`Zeile ${lineNo} übersprungen — zu wenige Spalten (${row.length} statt mind. 5): "${rawLine}"`)
      continue
    }

    // Skip header rows if present — expected, not a parse failure
    if (row[0]?.toLowerCase().includes('iban') || row[2]?.toLowerCase().includes('datum')) continue

    const buchungstext = row[1]?.trim() || ''
    const rawDate = row[2]?.trim() || ''
    const rawAmount = row[4]?.trim() || ''
    const currency = row[5]?.trim() || 'EUR'

    const date = parseDate(rawDate)
    const amount = parseAmount(rawAmount)

    // A transaction that fails to parse must never just vanish — every skip is
    // reported so the user can compare "N Transaktionen" against the source
    // file instead of silently losing a taxable transaction.
    if (!date) {
      errors.push(`Zeile ${lineNo} übersprungen — Datum "${rawDate}" nicht lesbar: "${rawLine}"`)
      continue
    }
    if (isNaN(amount) || amount === 0) {
      errors.push(`Zeile ${lineNo} übersprungen — Betrag "${rawAmount}" ungültig oder null: "${rawLine}"`)
      continue
    }
    const txType: 'income' | 'expense' = amount > 0 ? 'income' : 'expense'

    // Extract counterparty: last pipe-separated segment that looks like a company name
    // Format: "Abbuchung Dauerauftrag   BG/...|BAWAATWWXXX IBAN Name|Verwendungszweck"
    // Or:     "Magenta Festnetz Rechnung 912345678901 vom 07.04.2026 - D|etails...|OG/...|BKAUATWWXXX..."
    // Income: "Gutschrift|NTSBDEB1XXX DE893... Konrad Testmann|RN-202605943" → need "Konrad Testmann"
    const parts = buchungstext.split('|')

    // The counterparty name is usually the last segment containing a company/person name
    // Try to find the most meaningful part
    let counterparty = ''
    let bicIbanName = ''   // name extracted from "BIC IBAN Name" segments
    const reference = buchungstext  // store full text as reference for invoice number extraction

    // The walk from the last line back: the first line that names someone. easybank's
    // account line („BIC IBAN Name“, letters in the IBAN allowed: GB29NWBK…) is passed over,
    // its holder kept; so is every reference line (lib/own-transfer.ts isReferenceLine: a
    // line starting like an IBAN, a bare BIC, a „BIC IBAN“ line — two letters and 10+
    // digits, or a code of 15+ characters with letters —, SPESEN, easybank's stamps,
    // RN-/RE-/RG- references, digits, a code starting with five digits, less than three
    // characters). A bare BIC
    // alone on its line is a real bank code occupying the line; an all-caps company name
    // with more after it („MEDIAMARKT GMBH“) is no BIC.
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i].trim()
      const account = bicIbanLine(part)
      if (account) {
        if (!bicIbanName && account.holder) bicIbanName = account.holder
        continue
      }
      // a code with letters that is no IBAN is named, as before („BOOKINGCOM BC12AB…“)
      if (isReferenceLine(part) && !nonIbanCodeLine(part)) continue
      // Found a meaningful segment
      counterparty = part
      break
    }

    // If we got a URL-like result (looks like a real domain), it's not a company name.
    // Require 3+ char segments to avoid clearing abbreviations like "Akad.f.Kunst"
    if (counterparty && /[a-zA-Z]{3,}\.[a-zA-Z]{3,}\.[a-zA-Z]{2,}/.test(counterparty)) counterparty = ''

    // Who the other side is, as the bank prints it: the holder after the paying account's
    // IBAN (lib/own-transfer.ts holderName — the text after the IBAN, else the next line when
    // only reference lines follow it; never a purpose line, never an IBAN inside a line).
    // A credit's name is its payer: that holder, else the account line's text, then the
    // walk. A debit keeps the walk — its purpose line stays its name, as before —, the
    // account line's text only when the walk found nothing.
    const holder = holderName(buchungstext, row[0])
    if (txType === 'income' && (holder || bicIbanName)) {
      counterparty = holder || bicIbanName
    } else if (!counterparty && bicIbanName) {
      counterparty = bicIbanName
    }

    // Fallback: extract first meaningful word group from start of buchungstext
    // e.g. "Magenta Festnetz Rechnung..." → "Magenta Festnetz"
    // e.g. "Abbuchung Dauerauftrag   BG/..." → skip to last pipe segment
    if (!counterparty) {
      const cleaned = buchungstext.replace(/\s+/g, ' ').trim()
      // Try: last pipe segment before order refs
      const allParts = buchungstext.split('|')
      for (let i = allParts.length - 1; i >= 0; i--) {
        const seg = allParts[i].trim()
        if (seg.length > 5 &&
            !/^[A-Z]{2}\d{2}/.test(seg) &&
            !BIC_IBAN_LINE.test(seg) &&
            !STAMP_START.test(seg) &&
            !/^SPESEN/i.test(seg) &&
            !/\.\w+\./.test(seg) &&
            !/^(RN|RE|RG)[_\-\/]/i.test(seg) &&
            !/^\d+$/.test(seg) &&
            !/^\d{5,}/.test(seg)) {
          counterparty = seg.substring(0, 50)
          break
        }
      }
      // Last resort: first 40 chars of buchungstext
      if (!counterparty) counterparty = cleaned.substring(0, 40)
    }

    // easybank's own first line names no one („Abbuchung Onlinebanking …BG/900002099“): for
    // a transfer the owner made (Onlinebanking, Dauerauftrag, Überweisung, SEPA-Zahlung) and
    // for a credit, a printed holder replaces it. A direct debit keeps it: its creditor may collect for
    // many shops (PayPal, Klarna, Amazon EU, Mollie, GoCardless), and „+ Buchungsregel“
    // would offer that name as a keyword matching every one of them.
    const lineKind = bankLineKind(counterparty)
    if ((lineKind === 'transfer' || lineKind === 'credit') && holder) counterparty = holder

    const gross = Math.abs(amount)
    const fee = parseFee(buchungstext)
    transactions.push({
      date,
      counterparty,
      amount: gross,
      type: txType,
      currency,
      reference,
      raw: Object.fromEntries(row.map((v, i) => [`col${i}`, v])),
      ...(fee > 0 && fee < gross ? { fee, net_amount: Math.round((gross - fee) * 100) / 100 } : {}),
    })
  }

  return { transactions, errors }
}

export function parseEasybankCsv(csvContent: string): {
  transactions: EasybankTransaction[]
  errors: string[]
} {
  // Check if first row looks like it has no headers (starts with AT/IBAN or is raw data)
  const firstLine = csvContent.trim().split('\n')[0]
  const isHeaderless = /^[A-Z]{2}\d{2}/.test(firstLine.trim()) ||
    firstLine.split(';').length >= 5 && !firstLine.toLowerCase().includes('datum')

  if (isHeaderless) {
    return parseHeaderlessEasybank(csvContent)
  }

  // Fallback: try header-based parsing
  const errors: string[] = []

  let result = { data: recordsOf(csvContent, ';') }
  if (result.data.length === 0 || Object.keys(result.data[0] as object).length <= 1) {
    result = { data: recordsOf(csvContent, ',') }
  }

  if (result.data.length === 0) {
    return { transactions: [], errors: ['Could not parse CSV — unrecognized format'] }
  }

  const headers = Object.keys(result.data[0] as object)
  const dateCol = headers.find(h => /buchungsdatum|datum|date/i.test(h)) || null
  const counterpartyCol = headers.find(h => /buchungstext|auftraggeber|empf|name/i.test(h)) || null
  const amountCol = headers.find(h => /betrag|amount|umsatz/i.test(h)) || null
  const currencyCol = headers.find(h => /währung|currency/i.test(h)) || null

  if (!dateCol || !amountCol) {
    return { transactions: [], errors: ['Could not find required columns in CSV'] }
  }

  const transactions: EasybankTransaction[] = []

  for (let rowIndex = 0; rowIndex < result.data.length; rowIndex++) {
    const row = result.data[rowIndex] as Record<string, string>
    const lineNo = rowIndex + 1
    const date = dateCol ? parseDate(row[dateCol]) : null
    const amount = amountCol ? parseAmount(row[amountCol]) : 0
    const counterparty = counterpartyCol ? row[counterpartyCol]?.trim() : 'Unknown'
    const currency = currencyCol ? row[currencyCol]?.trim() : 'EUR'

    if (!date) {
      errors.push(`Zeile ${lineNo} übersprungen — Datum "${dateCol ? row[dateCol] : ''}" nicht lesbar`)
      continue
    }
    if (isNaN(amount) || amount === 0) {
      errors.push(`Zeile ${lineNo} übersprungen — Betrag "${amountCol ? row[amountCol] : ''}" ungültig oder null`)
      continue
    }

    transactions.push({
      date,
      counterparty: counterparty || 'Unknown',
      amount: Math.abs(amount),
      type: amount > 0 ? 'income' : 'expense',
      currency: currency || 'EUR',
      reference: row['Verwendungszweck'] || row['Reference'] || counterparty || '',
      raw: row,
    })
  }

  return { transactions, errors }
}
