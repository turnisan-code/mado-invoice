// What a document needs before it may get a number. Pure (type imports, the totals maths and the
// deposit rules), so the builder runs it on the editor state, the server on the stored document,
// and node can verify it directly. issue_document (supabase/migrations/20261031_editor.sql) enforces the
// same rules in SQL.
import type { TFn } from '@/lib/i18n'
import { depositProblems, isDeductionLine, type DepositCheck } from '@/lib/deposits'
import type { DocumentType, IssueProblem, IssuerField } from '@/types'
import { calcTotals, lineDiscountOutOfRange } from './document'

export interface IssueCheckItem {
  line_type?: string | null
  description: string | null
  quantity: number | null
  unit_price: number | null
  vat_rate?: number | null
  discount_type?: string | null
  discount_value?: number | null
  service_date: string | null
  service_date_end?: string | null
}

export interface IssuerSettings {
  company_name: string | null
  address_line1: string | null
  zip: string | null
  city: string | null
  uid_number: string | null
  iban: string | null
}

export const ISSUER_SETTINGS_COLUMNS = 'company_name, address_line1, zip, city, uid_number, iban'

export interface IssueCheckInput {
  type: DocumentType
  currency: string | null
  taxTreatment: string | null
  serviceDate: string | null
  serviceDateEnd: string | null
  // A Storno mirrors the invoice it cancels and must stay possible even when that invoice was
  // incomplete, so only the issuer, the client and the presence of lines are checked.
  isStorno: boolean
  client: { uid_number: string | null; country: string | null } | null
  items: IssueCheckItem[]
  settings: IssuerSettings | null
  // Invoices: what kind of invoice it is and, for a final invoice, what it deducts.
  deposit?: DepositCheck
}

const blank = (s: string | null | undefined) => !s || !s.trim()

export function missingIssuerFields(s: IssuerSettings | null | undefined): IssuerField[] {
  if (!s) return ['companyName', 'address', 'uid', 'iban']
  const missing: IssuerField[] = []
  if (blank(s.company_name)) missing.push('companyName')
  if (blank(s.address_line1) || blank(s.zip) || blank(s.city)) missing.push('address')
  if (blank(s.uid_number)) missing.push('uid')
  if (blank(s.iban)) missing.push('iban')
  return missing
}

// Quotes are offers, not invoices: § 11 UStG (service date, recipient UID) applies to invoices
// and credit notes only.
export function issueProblems(input: IssueCheckInput): IssueProblem[] {
  const problems: IssueProblem[] = []
  const missing = missingIssuerFields(input.settings)
  if (missing.length) problems.push({ code: 'settingsIncomplete', fields: missing })
  if (!input.client) problems.push({ code: 'noClient' })

  const items = input.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => (item.line_type ?? 'item') === 'item')
  if (!items.length) problems.push({ code: 'noItems' })
  // Invoices and quotes are EUR only; a credit note keeps the currency of the invoice it corrects.
  if (input.type !== 'credit_note' && input.currency !== 'EUR') problems.push({ code: 'currencyNotEur' })
  if (input.isStorno) return problems

  const invoiceLike = input.type !== 'quote'
  const { client, taxTreatment } = input
  if (invoiceLike && client && taxTreatment === 'eu_reverse_charge' && blank(client.uid_number)) {
    problems.push({ code: 'reverseChargeNoUid' })
  }
  if (invoiceLike && client && (taxTreatment === 'eu_reverse_charge' || taxTreatment === 'non_eu') && blank(client.country)) {
    problems.push({ code: 'clientCountryMissing' })
  }

  if (!input.serviceDate && input.serviceDateEnd) problems.push({ code: 'periodStartMissing' })
  else if (input.serviceDate && input.serviceDateEnd && input.serviceDateEnd < input.serviceDate) problems.push({ code: 'periodEndBeforeStart' })

  items.forEach(({ item, index }, n) => {
    const line = { index, position: n + 1 }
    if (blank(item.description)) problems.push({ code: 'blankDescription', ...line })
    if (item.quantity == null || !(item.quantity > 0)) problems.push({ code: 'badQuantity', ...line })
    if (item.unit_price == null || !Number.isFinite(item.unit_price)) problems.push({ code: 'missingPrice', ...line })
    if (lineDiscountOutOfRange(item)) problems.push({ code: 'badDiscount', ...line })
    if (!item.service_date && item.service_date_end) problems.push({ code: 'periodStartMissing', ...line })
    else if (item.service_date && item.service_date_end && item.service_date_end < item.service_date) problems.push({ code: 'periodEndBeforeStart', ...line })
  })

  if (invoiceLike && items.length && !input.serviceDate && items.some(({ item }) => !item.service_date)) {
    problems.push({ code: 'noServiceDate' })
  }
  // Money going back is a credit note. A document discount never changes the sign of the
  // total (it is capped at the net), so the lines decide.
  if (input.type !== 'credit_note' && items.length && issueTotal(input) < 0) problems.push({ code: 'negativeTotal' })
  if (input.type === 'invoice' && input.deposit) problems.push(...depositProblems({ items: input.items, taxTreatment, deposit: input.deposit }))
  // A credit note made from a final invoice copies its deductions, which only its Storno may keep:
  // on a partial credit they would take the advance payments off the credit.
  if (input.type === 'credit_note' && input.items.some(isDeductionLine)) problems.push({ code: 'creditNoteDeductions' })
  return problems
}

// The document's total before its document-level discount and a final invoice's deductions
// (checked on their own), as calcTotals computes it.
export function issueTotal(input: Pick<IssueCheckInput, 'items' | 'taxTreatment'>): number {
  const lines = input.items.filter(i => !isDeductionLine(i)).map(i => ({ ...i, vat_rate: i.vat_rate ?? null }))
  return calcTotals(lines, [], null, input.taxTreatment).total
}

// Pointed out before issuing, never refused: with a due date before its own date an invoice is
// overdue, and a quote expired, at once.
export function dueBeforeDate(type: DocumentType, date: string | null, dueDate: string | null | undefined): boolean {
  return type !== 'credit_note' && !!date && !!dueDate && dueDate < date
}

// An old draft that keeps its date can be due, or valid until, a day that is over by now: the same at
// once, and the client may get the automatic reminder the day after the invoice.
export function dueOver(type: DocumentType, date: string | null, dueDate: string | null | undefined, today: string): boolean {
  return type !== 'credit_note' && !!dueDate && dueDate < today && !dueBeforeDate(type, date, dueDate)
}

// Likewise the UID of a business on an invoice of more than 10,000 € with Austrian VAT (§ 11 UStG): not
// every client with a company name has one. The total the invoice states counts, VAT included (UStR 2000
// Rz 1554): on a final invoice that of the whole service, before what it deducts, or a large job billed in
// smaller invoices would never be asked about. Reverse charge always needs the UID (issueProblems).
export function clientUidMissing({ type, items, discount, taxTreatment, client }: {
  type: DocumentType
  items: readonly Parameters<typeof calcTotals>[0][number][]
  discount: Parameters<typeof calcTotals>[2]
  taxTreatment: string | null | undefined
  client: { company: string | null; uid_number?: string | null } | null | undefined
}): boolean {
  return type === 'invoice' && (!taxTreatment || taxTreatment === 'at_vat')
    && !!client && !blank(client.company) && blank(client.uid_number)
    && calcTotals(items.filter(i => !isDeductionLine(i)), [], discount, taxTreatment).total > 10_000
}

// Why a line has 0 %, as an invoice may say it. „befreit“ or „nicht“ count only beside the tax they speak of, and a
// paragraph only with the law on VAT: „Kilometergeld (§ 26 EStG)“ or „Durchlauf 2 der Korrektur“ give no reason
const TAX = String.raw`(?:(?:\b|umsatz|mehrwert)steuer(?:bar\w*|pflichtig\w*)?|\bust|\bmwst|\bvat|\btax(?:able)?)\b(?![ -]?(?:id|nr|no\b|num|reg))`
// Nor do „Preise ohne USt“ or „Vielen Dank im Namen des Teams“: not after these words in the same sentence, unless it goes
// on to say why („…, da nicht steuerbar“, „… – Gebühr in Ihrem Namen bezahlt“)
const notAfter = (words: string) => String.raw`(?<!\b(?:${words})\b[^.:!;\n]{0,40})`
const ZERO_RATE_REASON = new RegExp([
  // steuerfrei, USt.-frei, Steuerbefreiung, VAT exempt
  String.raw`(?:steuer|\b(?:ust|mwst|vat|tax))[.\s-]{0,2}(?:be)?(?:frei|free|exempt)|zero.rated|\bexempt\b|\bbefreit (?:nach|gem|lt|laut)|echt befreit`,
  // nicht steuerbar, keine USt, unterliegt nicht der Umsatzsteuer, outside the scope of VAT; USt entfällt
  String.raw`${notAfter('preise?|prices?')}\b(?:nicht|keine?|ohne|befreit|not|no|without|free|outside|out of)\b[^.,;\n]{0,30}?${TAX}`,
  String.raw`${TAX}\.?[^.,;\n]{0,20}?\b(?:nicht|entfällt|befreit|not)\b(?![^.,;\n]{0,30}(?:enthalt|includ))`,
  // the same after „Preis“ and „Danke“, where it can only be a reason
  String.raw`\b(?:nicht|not) (?:(?:umsatz)?steuer|tax)(?:bar|able)|\b(?:nicht de[rm]|not subject to) [^.,;\n]{0,20}?${TAX}`,
  String.raw`\b(?:keine?|ohne|no|without) ${TAX}\.?,? (?:da|weil|wegen|as|because)\b|\b(?:in (?:ihrem|deinem|eurem) namen|on your behalf)\b`,
  // durchlaufender Posten, im Namen und auf Rechnung des Kunden, on your behalf, in the client's name
  String.raw`durchlauf(?:end|pos)|durchl\. ?posten|${notAfter('danke?|thanks?')}\bi[mn] (?!eigene|meine|unsere)(?:\w+ )?namen\b|\bnamens (?:und|de[sr])\b|\bauf rechnung de[sr]\b`,
  String.raw`disbursement|pass.through|${notAfter('danke?|thanks?')}\bbehalf\b|\bin (?:your |their |the (?:\S+['’]s? )?)name\b`,
  // Übergang der Steuerschuld, innergemeinschaftliche Lieferung, § 6 Abs. 1 UStG
  String.raw`steuerschuld|reverse.charge|innergemeinschaftlich|intra.community|ausfuhrlieferung|differenzbesteuer|kleinunternehm`,
  String.raw`(?<!§ ?1[12]\b[^§\n]{0,20})\bustg\b|mwst.?syst|vat directive`,
].join('|'), 'i')

// Likewise a line with 0 % beside Austrian VAT whose reason no text of the invoice gives: an exemption has to
// be named there (§ 11 UStG), and only what is passed on in the client's own name carries no VAT.
export function zeroRateUnexplained({ type, items, notes, taxTreatment }: {
  type: DocumentType
  items: readonly Pick<IssueCheckItem, 'line_type' | 'description' | 'quantity' | 'unit_price' | 'vat_rate'>[]
  notes: string | null | undefined
  taxTreatment: string | null | undefined
}): boolean {
  return type === 'invoice' && (!taxTreatment || taxTreatment === 'at_vat')
    && items.some(i => (i.line_type ?? 'item') === 'item' && i.vat_rate === 0 && !!i.quantity && !!i.unit_price)
    && ![notes, ...items.map(i => i.description)].some(text => !!text && ZERO_RATE_REASON.test(text))
}

// Time entries and expenses billed on an invoice whose line is gone (a link lost before line ids
// were kept): the invoice may bill less than their projects show as billed, so issuing warns.
export function unlinkedEntries<T extends { document_item_id: string | null }>(billed: readonly T[], lineIds: readonly string[]): T[] {
  const lines = new Set(lineIds)
  return billed.filter(e => !e.document_item_id || !lines.has(e.document_item_id))
}

export function issueProblemMessage(p: IssueProblem, t: TFn): string {
  switch (p.code) {
    case 'settingsIncomplete':
      return t('issueChecks.problems.settingsIncomplete', { fields: p.fields.map(f => t(`issueChecks.issuerFields.${f}`)).join(', ') })
    case 'blankDescription':
    case 'badQuantity':
    case 'missingPrice':
      return t(`issueChecks.problems.${p.code}`, { position: p.position })
    case 'periodStartMissing':
    case 'periodEndBeforeStart':
      return p.position ? t(`issueChecks.problems.${p.code}Line`, { position: p.position }) : t(`issueChecks.problems.${p.code}`)
    case 'badDiscount':
      return t('editor.problems.badDiscount', { position: p.position })
    case 'negativeTotal':
      return t('editor.problems.negativeTotal')
    case 'depositZero':
    case 'deductionExceedsTotal':
    case 'deductionsOutdated':
    case 'advanceDraftPending':
    case 'creditNoteDeductions':
      return t(`deposits.problems.${p.code}`)
    case 'advanceOpen':
    case 'advanceSettledElsewhere':
    case 'advanceNotDeducted':
    case 'quoteInvoiced':
      return t(`deposits.problems.${p.code}`, { number: p.number })
    default:
      return t(`issueChecks.problems.${p.code}`)
  }
}

export class IssueCheckError extends Error {
  problems: IssueProblem[]

  constructor(problems: IssueProblem[], t: TFn) {
    super(problems.map(p => issueProblemMessage(p, t)).join(' '))
    this.name = 'IssueCheckError'
    this.problems = problems
  }
}
