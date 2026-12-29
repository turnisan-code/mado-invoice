import type { GmailCandidate, ReceiptRead, ReceiptVia } from '@/lib/expenses/receipt-types'

export type Language = 'de' | 'en'
export type Currency = 'EUR' | 'USD' | 'GBP'
export type TaxTreatment = 'at_vat' | 'eu_reverse_charge' | 'non_eu'
// What a document prints as: a credit note that cancels an invoice is a Storno.
export type DocumentKind = 'invoice' | 'quote' | 'credit_note' | 'storno'
export type ClientStatus = 'active' | 'inactive' | 'lead'
export type DocumentType = 'invoice' | 'quote' | 'credit_note'
export type DocumentStatus = 'draft' | 'sent' | 'paid' | 'overdue' | 'accepted' | 'rejected' | 'cancelled'
export type VatRate = 0 | 10 | 13 | 20
export type Unit = 'hour' | 'day' | 'flat' | 'piece' | 'month' | 'session'
// 'deduction': on a final invoice, what an earlier advance or partial invoice already carried, one
// negative line per VAT rate (src/lib/deposits.ts); never edited by hand.
export type LineType = 'item' | 'heading' | 'text' | 'separator' | 'subtotal' | 'page_break' | 'deduction'
// Invoices only: an Anzahlungsrechnung (money before the service), a Teilrechnung (a completed part
// of it) or the Schlussrechnung that deducts them.
export type InvoiceKind = 'standard' | 'advance' | 'partial' | 'final'
// 'payment' is money received; 'skonto' and 'writeoff' close a balance without a transfer;
// 'credit' is an issued credit note applied to its invoice; 'refund' is money paid back on a credit note;
// 'fee' is dunning fees and interest paid on top of an invoice (money, but no turnover and no balance).
export type PaymentKind = 'payment' | 'skonto' | 'writeoff' | 'credit' | 'refund' | 'fee'
export type PaymentMethod = 'bank' | 'cash'
// Issuer details every issued document needs; one entry per Settings field group.
export type IssuerField = 'companyName' | 'address' | 'uid' | 'iban'
// The stable code every API error answer carries next to its English `error` (logs only); the
// browser words it (src/lib/api-errors.ts). Lifecycle refusals keep their database code (MI0xx),
// and the archive, Bookamat and e-invoice routes add their own codes.
export type ApiErrorCode =
  | 'unauthorized' | 'invalid_json' | 'invalid_request' | 'not_found' | 'settings_missing' | 'database'
  | 'incomplete' | 'issue_failed' | 'not_issued' | 'archive_failed' | 'pdf_failed'
  | 'google_reauth' | 'google_failed' | 'drive_not_configured' | 'folder_not_found' | 'not_a_folder' | 'invalid_state'
  | 'invalid_address' | 'no_email' | 'nothing_outstanding' | 'not_remindable' | 'no_share_link'
  | 'invalid_status' | 'payment_date_invalid' | 'too_many_rows' | 'nothing_to_apply' | 'apply_failed'
  | 'inactive' | 'template_cancelled' | 'generate_failed' | 'link_expired' | 'expired' | 'answered'
  | 'too_many_files' | 'nothing_to_export' | 'server_error' | 'mfa_required' | 'sign_in_unchecked'
  | 'deposit_bad_amount' | 'empty_quote' | 'quote_converted' | 'exceeds_quote'
export type LifecycleErrorCode = `MI0${number}`
// Why a document cannot be issued yet (src/lib/utils/issue-checks.ts). Line problems carry the
// index in the item list and the 1-based position among item lines.
export type IssueProblem =
  | { code: 'settingsIncomplete'; fields: IssuerField[] }
  | { code: 'noClient' | 'noItems' | 'currencyNotEur' | 'reverseChargeNoUid' | 'clientCountryMissing' | 'noServiceDate' | 'negativeTotal' }
  | { code: 'periodStartMissing' | 'periodEndBeforeStart'; index?: number; position?: number }
  | { code: 'blankDescription' | 'badQuantity' | 'missingPrice' | 'badDiscount'; index: number; position: number }
  | { code: 'depositZero' | 'deductionExceedsTotal' | 'deductionsOutdated' | 'advanceDraftPending' | 'creditNoteDeductions' }
  | { code: 'advanceOpen' | 'advanceSettledElsewhere' | 'advanceNotDeducted' | 'quoteInvoiced'; number: string }

export interface Settings {
  id: string
  company_name: string
  owner_name: string
  address_line1: string
  address_line2: string | null
  zip: string
  city: string
  country: string
  email: string
  phone: string | null
  website: string | null
  uid_number: string
  iban: string
  bic: string
  // The owner's other business accounts: a transfer to or from one is no Privatentnahme/Privateinlage
  // (src/lib/expenses/owner.ts). The IBAN above and the statement's own account count anyway.
  own_ibans: string[]
  // From this bank date on Mado books statement lines (the switch-over from Bookmatic); null: not yet
  expenses_from: string | null
  // The owner's „Lieferanten-Hinweise (KI)“ (PR 9c, decision D17; lib/expenses/input.ts
  // parseVendorHints): a payment processor's prefix in the bank text, the vendor behind it, the
  // country it is established in ('' = AT). Absent before 20261202_ai_suggestions.sql. Empty:
  // Bookmatic's built-in list applies (lib/expenses/vendor-hints.ts DEFAULT_VENDOR_HINTS).
  vendor_hints?: { prefix: string; name: string; country: string; note?: string }[]
  bank_name: string | null
  bank_account_holder: string | null
  invoice_prefix: string
  quote_prefix: string
  credit_note_prefix: string
  next_invoice_number: number
  next_quote_number: number
  next_credit_note_number: number
  next_client_number: number
  invoice_number_format: string
  quote_number_format: string
  credit_note_number_format: string
  invoice_counter_year: number | null
  quote_counter_year: number | null
  credit_note_counter_year: number | null
  invoice_number_reset_yearly: boolean
  quote_number_reset_yearly: boolean
  credit_note_number_reset_yearly: boolean
  default_payment_days: number
  default_language: Language
  default_vat_rate: VatRate
  default_unit: Unit
  default_tax_treatment: TaxTreatment
  default_quote_validity_days: number
  logo_url: string | null
  invoice_footer_de: string | null
  invoice_footer_en: string | null
  quote_footer_de: string | null
  quote_footer_en: string | null
  credit_note_footer_de: string | null
  credit_note_footer_en: string | null
  tax_note_reverse_charge_de: string | null
  tax_note_reverse_charge_en: string | null
  tax_note_non_eu_de: string | null
  tax_note_non_eu_en: string | null
  gmail_email: string | null
  gmail_access_token: string | null
  gmail_refresh_token: string | null
  gmail_token_expiry: number | null
  gmail_connected_at: string | null
  gmail_scopes: string | null
  drive_folder_id: string | null
  drive_folder_name: string | null
  bookamat_username: string | null
  bookamat_api_key: string | null
  bookamat_country: string | null
  bookamat_bank_account_id: number | null
  bookamat_cash_account_id: number | null
  bookamat_cost_account_id: number | null
  bookamat_vat_account_0: number | null
  bookamat_vat_account_rc: number | null
  bookamat_vat_account_non_eu: number | null
  bookamat_vat_account_10: number | null
  bookamat_vat_account_13: number | null
  bookamat_vat_account_20: number | null
  bookamat_accounts_year: number | null
  bookamat_auto_sync: boolean
  bookamat_last_error: string | null
  bookamat_last_error_at: string | null
  google_last_error: string | null
  google_last_error_at: string | null
  email_subject_invoice_de: string | null
  email_body_invoice_de: string | null
  email_subject_invoice_en: string | null
  email_body_invoice_en: string | null
  email_subject_quote_de: string | null
  email_body_quote_de: string | null
  email_subject_quote_en: string | null
  email_body_quote_en: string | null
  email_subject_credit_note_de: string | null
  email_body_credit_note_de: string | null
  email_subject_credit_note_en: string | null
  email_body_credit_note_en: string | null
  email_subject_reminder_de: string | null
  email_body_reminder_de: string | null
  email_subject_reminder_en: string | null
  email_body_reminder_en: string | null
  reminders_enabled: boolean
  reminder_grace_days: number
  reminder_interval_days: number
  reminder_max_level: number
  reminder_fee: number
  reminder_interest_rate: number
  default_skonto_percent: number | null
  default_skonto_days: number | null
  ui_language: Language
  // The studio's own Peppol address; empty = 9914 (Austrian VAT number) with uid_number.
  peppol_scheme?: string | null
  peppol_id?: string | null
  // Claude connector: where each irreversible action is approved (a missing kind = 'app') and
  // whether approving in Mado asks for a current authenticator code (missing = true).
  mcp_confirm_policy?: McpConfirmPolicy
  mcp_approval_totp?: boolean
}

export interface Client {
  id: string
  created_at: string
  client_number: string | null
  name: string
  company: string | null
  address_line1: string
  address_line2: string | null
  zip: string
  city: string
  country: string
  email: string
  phone: string | null
  uid_number: string | null
  tax_treatment: TaxTreatment
  language: Language
  currency: Currency
  // null = settings.default_payment_days
  payment_days: number | null
  // Skonto prefilled on the client's new invoices: null = the settings default, 0 = none.
  skonto_percent?: number | null
  skonto_days?: number | null
  status: ClientStatus
  tags: string[]
  notes: string | null
  reminders_opt_out: boolean
  // Further recipients (e.g. an accounting mailbox), prefilled as CC on every email to the client.
  cc_emails: string[]
  // Addresses a Claude session put on email or cc_emails, kept by the database until the owner
  // saves the client in Mado (20261105_mcp_drafts.sql); absent before that migration.
  mcp_recipients?: string[]
  // When a Claude session last created or changed the client, until the owner saves it in Mado;
  // meanwhile the reminder cron and its Bookamat step skip its documents, a schedule that issues
  // automatically creates drafts for it, no archive copy is made from it, the portal leaves its
  // recipient block out, and the client page says so. Absent before that migration.
  mcp_written_at?: string | null
  // E-invoicing: the preferred format, the client's Peppol address (empty = derived from its UID),
  // the buyer reference prefilled on its e-invoices and the supplier number it assigned to the studio.
  einvoice_format?: EInvoiceFormat | null
  peppol_scheme?: string | null
  peppol_id?: string | null
  buyer_reference?: string | null
  supplier_number?: string | null
}

// Settings values a new client starts with.
export interface ClientDefaults {
  country: string
  tax_treatment: TaxTreatment
  language: Language
  payment_days: number
  skonto_percent: number | null
  skonto_days: number | null
}

// A client's own price for a catalogue item (rate card); picking the item for that client uses it.
export interface ClientRate {
  id: string
  client_id: string
  catalogue_item_id: string
  price: number
  note: string | null
}

// What the catalogue page shows per item: document lines that use it and the latest document date.
export interface CatalogueUsage {
  uses: number
  lastUsed: string | null
}

export interface CountryOption {
  code: string
  name: string
  eu: boolean
}

// Structured e-invoice formats: ebInterface 6.1 (Austrian public sector) and Peppol BIS Billing 3.0 (UBL).
export type EInvoiceFormat = 'ebinterface' | 'ubl'

export interface CatalogueItem {
  id: string
  name_de: string
  name_en: string
  description_de: string | null
  description_en: string | null
  default_price: number
  unit: Unit
  vat_rate: VatRate
  category: string | null
  sort_order: number
  active: boolean
}

export interface Document {
  id: string
  created_at: string
  type: DocumentType
  number: string | null
  client_id: string
  client?: Client
  date: string
  service_date: string | null
  service_date_end?: string | null
  due_date: string | null
  status: DocumentStatus
  language: Language
  currency: Currency
  tax_treatment: TaxTreatment
  exchange_rate: number
  notes: string | null
  notes_internal: string | null
  converted_from_id: string | null
  recurring_schedule_id?: string | null
  cancels_document_id?: string | null
  discount_type: 'percent' | 'fixed' | null
  discount_value: number | null
  bookamat_booking_id?: string | null
  bookamat_error?: string | null
  bookamat_claimed_at?: string | null
  bookamat_pending?: BookamatPending[] | null
  reminder_sent_at?: string | null
  reminder_level?: number
  skonto_percent?: number | null
  skonto_days?: number | null
  sent_at?: string | null
  responded_at?: string | null
  share_token?: string | null
  share_expires_at?: string | null
  portal_viewed_at?: string | null
  drive_file_id?: string | null
  issued_at?: string | null
  pdf_path?: string | null
  // The buyer's reference (Auftragsreferenz / order number) its PDF and e-invoices carry; null =
  // never set (the corrected invoice's, else the client's default applies), '' = cleared on purpose.
  buyer_reference?: string | null
  invoice_kind?: InvoiceKind
  // On an advance or partial invoice: the final invoice that deducts it.
  final_invoice_id?: string | null
  // The total it was issued with (src/lib/pdf/issue.ts); null before issuing and for older documents.
  issued_total?: number | null
  // When a Claude session last recorded, changed or removed a payment row of the invoice or a refund
  // of the credit note, until the owner confirms its payments on its page (20261105_mcp_drafts.sql);
  // meanwhile the reminder cron and the automatic Bookamat step skip it, no archive copy is made of
  // it and the portal shows no payments on it. Absent before that migration.
  mcp_payments_at?: string | null
  items?: DocumentItem[]
  payments?: Payment[]
}

export interface DocumentItem {
  id: string
  document_id: string
  sort_order: number
  line_type: LineType
  description: string
  service_date: string | null
  // End of the line's service period; null = a single day (service_date).
  service_date_end?: string | null
  quantity: number | null
  unit: Unit | null
  unit_price: number | null
  vat_rate: VatRate | null
  catalogue_item_id: string | null
  discount_type?: 'percent' | 'fixed' | null
  discount_value?: number | null
}

export interface Payment {
  id: string
  document_id: string
  date: string
  amount: number
  note: string | null
  kind: PaymentKind
  method: PaymentMethod
  import_ref: string | null
  reference: string | null
  credit_note_id: string | null
}

// What the money side of a document looks like, derived from its payments (never stored).
export type PaymentState = 'nothing_due' | 'unpaid' | 'partially_paid' | 'paid' | 'written_off' | 'overpaid'

// A status as shown: the stored status, or a state derived from payments or dates.
export type DisplayStatus = DocumentStatus | 'partially_paid' | 'written_off' | 'settled' | 'expired'

// One Bookamat booking: a payment received on an invoice ('income') or a refund paid back on a
// credit note ('refund', negative).
export type BookamatBookingKind = 'income' | 'refund'

export interface BookamatBooking {
  id: string
  document_id: string
  year: number
  booking_id: string
  amount: number
  kind: BookamatBookingKind
  booked_on: string | null
  pdf_attached_at: string | null
  // The payment (or refund) it books; null for a booking from before bookings per payment, which
  // covers its year's money.
  payment_id: string | null
  created_at: string
}

// ─── Bank statement lines and Buchungsregeln (PR 9a) ─────────────────────────

// A statement line booked straight into Bookamat: a debit ('expense') or a credit that pays no
// Mado invoice ('bank_income').
export type BankBookingKind = 'expense' | 'bank_income'

export type BankLineStatus = 'open' | 'skipped' | 'booked'

// One split line of a booking as the owner set it (the expense engine's BookingLine).
export interface BankLineSplit {
  label: string
  amount_gross: number
  vat_percent: number
  deductibility_amount_percent?: number
  deductibility_tax_percent?: number
  cost_account_id?: number
  purchasetax_account_id?: number
  bank_account_id?: number
}

// bank_lines.review: the owner's state of a line, saved as it changes.
export interface BankLineReview {
  // The Buchungsregel chosen among those that fit equally („Regel wählen“), or none
  rule_id?: string | null
  // The fields the owner set, as the engine reads them (lib/expenses/row-defaults.ts): account
  // ids of the line's year, rates and BA values, title, Buchungs-/Rechnungs-/Lieferdatum, UID,
  // country, description. '' is a field cleared on purpose.
  override?: Record<string, string>
  // Split lines; none = one line
  lines?: BankLineSplit[]
  // Job 2: the photo `lines` were read from („So buchen“; its bytes' sha256), and whether the owner
  // changed them since: then they stay when that photo goes, but the row still says whose they are
  split_from?: string
  split_edited?: boolean
  // Bookamat bookings the owner said are not this payment („trotzdem buchen“)
  ack_duplicate_ids?: number[]
  // PR 9c, decision D15: the owner's explicit „ohne Beleg“ for a line no Buchungsregel books on a
  // business Steuerkonto — without it (or a Beleg) the booking refuses the line
  no_receipt?: boolean
}

// bank_lines.bookamat_pending: a booking about to be posted (no booking_id: the outcome is unknown
// until Bookamat is asked) or posted and not recorded yet. The next attempt settles it first.
export interface BankLinePending {
  year: number
  kind: BankBookingKind
  booking_id: string | null
  amount: number
  date: string
  title: string
  at: string
  // Bookings Bookamat had before the post that look like it (same title and date), and those the
  // owner said are not this payment („trotzdem buchen“): never the one this attempt made
  before?: number[]
}

export interface BankLine {
  id: string
  line_key: string
  cells: string[]
  statement_iban: string
  booked_on: string
  value_on: string | null
  amount: number
  currency: string
  counterparty: string
  bank_text: string
  fee: number | null
  status: BankLineStatus
  review: BankLineReview
  receipt_path: string | null
  receipt_name: string | null
  // PR 9b: the line's last Gmail search, and a receipt the owner attached from its list
  receipt_search: BankLineReceiptSearch | null
  receipt_gmail: BankLineGmailReceipt | null
  // PR 9c: Claude's last answer for a line no Buchungsregel covers (absent before 9c's migration)
  ai_answer?: BankLineAiAnswer | null
  // PR 9c: when an ask for this line started (lib/expenses/classify.ts): one at a time; one older
  // than 90 seconds is taken as gone. null: none running (absent before 9c's migration)
  ai_claim?: string | null
  bookamat_claim: string | null
  bookamat_pending: BankLinePending | null
  created_at: string
  updated_at: string
}

// PR 9c „KI-Vorschläge“: Claude's last answer for a statement line, stored as it came. The guards
// are not stored: they run on it each time the row is built, so a new Buchungsregel, vendor hint
// or account list applies without asking Claude again.
export interface BankLineAiAnswer {
  kind: 'expense' | 'income'
  model: string
  at: string
  // A hash of what Claude was given (lib/expenses/ai-answer.ts aiInputsHash): the answer's kind,
  // the line's cells, the year it is booked in, and for a debit which receipt it had. When it no
  // longer matches the line's, the answer is not used: the row says it is outdated („KI-Vorschlag
  // veraltet — erneut fragen“) and is the owner's to fill in or to ask again
  inputs: string
  answer: Record<string, unknown> | null
  error: string | null
  // A failure only: how many asks in a row have failed (this one included; a failure stored
  // without it counts as 1). After three the page's automatic run no longer asks the line: only
  // „Erneut fragen“ does (lib/expenses/ai-answer.ts autoAskAllowed)
  attempts?: number
}

// PR 9b „Belege aus Gmail“. What the line's last Gmail search found (lib/expenses/receipts.ts),
// as Bookmatic's Analyse handed it to a row (lib/expenses/gmail-receipt.ts GmailFind): the receipt
// it attached — its e-mail and part, never its data (the copy is receipt_path) —, how that was
// proven, what Claude read on it and its text layer; what it found and did not attach; its notes
// and the searches that failed. The line's row is built from it again on every read
// (lib/expenses/lines.ts lineRow).
export interface BankLineReceiptChosen {
  message_id: string
  part_id: string | null
  file_name: string
  subject: string
  from: string
  date: string | null
  sha256: string | null
  // Which search found it: a Buchungsregel's sender (with the rules searched), a payment
  // processor, the vendor's name
  via: ReceiptVia
  // The e-mail's own text, capped: the rules' „E-Mail enthält“ (lib/expenses/rule-match.ts
  // receiptRuleIds)
  body_text?: string | null
}
export interface BankLineReceiptSearch {
  at: string
  chosen: BankLineReceiptChosen | null
  check: 'amount' | 'number' | 'ambiguous' | 'unchecked' | null
  read: ReceiptRead | null
  // The chosen PDF's text layer, capped (the invoice address of tied rules; 9c's classifier)
  text: string | null
  note: string | null
  plain_note: string | null
  candidates: GmailCandidate[]
  failed: string[]
  // D23: 'hand': kept only for a Beleg by hand Mado read (no Gmail search made); its removal
  // forgets it all (lib/expenses/receipts.ts withoutChosen)
  origin?: 'hand'
  // D23: what Mado read of the line's Beleg by hand (lib/expenses/receipt-state.ts handReadOf)
  hand?: BankLineHandRead | null
}
// What a photo of a Beleg shows besides what a PDF read holds (lib/expenses/photo-reader.ts, Job 2).
// Amounts in euros: a receipt in another currency has none here, only its rates (`amount_gross` 0).
export interface PhotoRead {
  merchant: string | null
  country: string | null         // the seller's, ISO
  is_restaurant: boolean
  car_cost: 'running' | 'rental' | null
  bill: number | null            // the total without the tip
  tip: number | null             // printed or written by hand, never worked out
  paid_total: number | null      // what was charged, as printed
  cash_given: number | null; change: number | null
  payment_words: string | null
  card_slip_only: boolean        // a card terminal's slip, no bill: no Vorsteuer from it
  vat_lines: { label: string; vat_percent: number; amount_gross: number }[]
  vat_unread: boolean            // a line's rate or amount was not readable: `vat_lines` lacks it
}
// What the owner entered for a receipt on the phone (Job 2), before its debit is on the
// statement (lib/expenses/receipt-data.ts). Amounts in `currency`. null: not entered — the reading
// counts then, unless the amounts were seen
export interface ReceiptEntry {
  at: string                     // when it was saved, the server's time
  confirmed: boolean             // „Passt“; false: a draft
  amounts_seen: boolean          // the reading was on screen at „Passt“, or every amount was typed
  merchant: string | null; date: string | null; currency: string | null
  bill: number | null            // without the tip
  tip: number | null
  paid: number | null            // what was charged: bill and tip
  rates: { percent: number; gross: number; label: string }[] | null
  with: string                   // „Mit wem?“ in full
  title: string                  // at most 50; '': made at the line
  account: string                // the Steuerkonto's title; '': none chosen
  ba_amount: number; ba_tax: number
  rental: boolean                // „War ein Mietwagen“
  // Paid in cash: booked from the phone, never matched with a debit. In another currency `paid` is the
  // euros it cost, the only amount kept
  cash?: true
}
// What travels with a Beleg besides its read (Job 2): the lines it was removed from, which it never
// goes back to by itself, and what the owner entered on the phone. Beside its file in the inbox
// (`<path>.data.json`), on the line in receipt_search.hand; `sha256`: the file it belongs to. A
// field not known here is kept as it is.
export interface ReceiptData { v: 1; sha256: string; not_lines: string[]; entry?: ReceiptEntry | null }
// A Beleg uploaded by hand or dropped on „Kontoauszug“ (D23), as Mado read it: valid only while `path` is the
// line's receipt_path and the line has no Gmail receipt
export interface BankLineHandRead {
  path: string; sha256: string; at: string; via: 'upload' | 'drop'
  pages: number | null
  text: string | null            // text layer, capped (RECEIPT_TEXT_MAX); null: none
  read: ReceiptRead | null       // the reader's read; a photo's `amount` is what was charged, tip included
  unread: 'not_pdf' | 'too_large' | 'image_too_large' | 'pages' | 'failed' | null
  // A photo's own facts. Not there: a PDF, or a file from before Mado read photos; null: tried, no
  // photo Mado reads
  photo?: PhotoRead | null
  data?: ReceiptData | null
}
// A PDF of that list the owner attached („Anhängen“), with what was read of it
// (lib/expenses/gmail-attach.ts withGmailCandidate)
export interface BankLineGmailReceipt {
  candidate: GmailCandidate
  name: string | null
  extracted: { invoice_number?: string | null; date?: string | null; amount?: number | null }
  unreadable: boolean
  sha256: string | null
  text: string | null
}

// A Buchungsregel. Accounts by their Bookamat title, looked up in each year's accounts.
export interface BookingRule {
  id: string
  name: string
  active: boolean
  category: string
  match_strings: string[]
  email_sender: string
  email_body_keywords: string[]
  cost_account: string
  tax_account: string
  bank_account: string
  tax_percent: number
  ba_amount: number
  ba_tax: number
  country: string
  vatin: string
  title_template: string
  notes_template: string
  amount_min: number | null
  amount_max: number | null
  invoice_address_match: string
  skip_receipt: boolean
  created_at: string
  updated_at: string
}

// A document's Bookamat state as lists show it; 'none' when there is nothing to book (yet).
export type BookamatState = 'synced' | 'unsynced' | 'failed' | 'none'

// documents.bookamat_pending: a booking a sync was about to post (no booking_id: the outcome is
// unknown until Bookamat is asked) or posted but could not record. The next sync settles it first.
export interface BookamatPending {
  year: number
  kind: BookamatBookingKind
  // The payment it books (absent in entries written before bookings per payment).
  payment_id?: string | null
  booking_id: string | null
  amount: number
  date: string
  title: string
  at: string
  // Bookings of this title and date Bookamat had before the post, one the owner said is other money
  // („trotzdem buchen“) too: never the one this attempt made
  before?: string[]
}

export interface ReminderLogEntry {
  id: string
  document_id: string
  level: number
  sent_at: string
  to_email: string | null
  subject: string | null
}

export type DocumentEventType =
  | 'issued' | 'emailed' | 'mailto_opened' | 'reminder_sent' | 'status_changed'
  | 'payment_added' | 'payment_removed' | 'storno_created' | 'archived' | 'drive_archived'
  | 'portal_viewed' | 'portal_responded' | 'bookamat_synced' | 'converted' | 'einvoice_exported'
  | 'deposit_created' | 'deposit_linked' | 'deposit_released'
  | 'project_invoiced' | 'project_released' | 'reminders_reset' | 'reminders_restored'

export interface DocumentEvent {
  id: string
  document_id: string
  created_at: string
  type: DocumentEventType
  detail: Record<string, unknown>
  // The Claude connection that wrote it (set by the database); null for the browser and the crons.
  actor?: McpClientKind | null
}

export type EmailTemplateKind = 'invoice' | 'quote' | 'credit_note' | 'reminder'

// What the reminder dialog shows before anything is sent or recorded.
export interface ReminderDraft {
  level: number
  title: string
  number: string
  to: string
  cc: string[]
  subject: string
  body: string
  attachments: string[]
  gmail: boolean
  // The last reminder before this one, sent back with it: when another went out since, nothing is sent
  lastSentAt: string | null
}

// One printed row between an invoice's total and its balance due: money received, an applied
// credit note, Skonto or a write-off (src/lib/payment-summary.ts).
export interface PaymentSummaryLine {
  kind: 'paid' | 'credit' | 'skonto' | 'writeoff'
  amount: number
  creditNoteNumber: string | null
}

export interface DocumentTotals {
  subtotal: number
  discount_amount: number
  vat_groups: { rate: VatRate; base: number; amount: number }[]
  total_vat: number
  total: number
  total_paid: number
  balance_due: number
}

export type RecurringInterval = 'weekly' | 'monthly' | 'quarterly' | 'half_yearly' | 'yearly'
export type RecurringMode = 'draft' | 'issue'

export interface RecurringSchedule {
  id: string
  created_at: string
  source_document_id: string
  name: string
  interval: RecurringInterval
  anchor_day: number
  next_date: string
  // Whole periods are billed up to this day (pastEnd in src/lib/utils/recurring.ts)
  end_date: string | null
  active: boolean
  in_advance: boolean
  mode: RecurringMode
  last_generated_at: string | null
  last_document_id: string | null
  // Days a run skipped that no invoice of the schedule covered (src/lib/utils/recurring.ts
  // notBilled), until the owner dismisses them; absent before 20261107_recurring.sql is applied.
  unbilled?: { start: string; end: string }[]
}

export type ProjectStatus = 'active' | 'done' | 'archived'

export interface Project {
  id: string
  created_at: string
  client_id: string
  name: string
  status: ProjectStatus
  // Net hourly rate of time entries without their own rate.
  hourly_rate: number | null
  budget_hours: number | null
  // Net budget for all billable time and expenses.
  budget_amount: number | null
  notes: string | null
}

export interface TimeEntry {
  id: string
  created_at: string
  project_id: string
  date: string
  minutes: number
  description: string
  billable: boolean
  // null = the project's hourly rate.
  rate: number | null
  invoiced_document_id: string | null
  document_item_id: string | null
  // The hourly rate it was billed at; only meaningful while invoiced_document_id is set.
  billed_rate: number | null
}

// A cost passed on to the client (input VAT stays in Bookamat), billed at net plus markup.
export interface ProjectExpense {
  id: string
  created_at: string
  project_id: string
  date: string
  description: string
  net_amount: number
  vat_rate: VatRate
  billable: boolean
  markup_percent: number | null
  invoiced_document_id: string | null
  document_item_id: string | null
}

// How "Invoice unbilled" turns time entries into lines: one per entry, per description or per day.
export type InvoiceGrouping = 'entry' | 'description' | 'day'

// ─── Claude connector (supabase/migrations/20261105_mcp.sql) ────────────────
// The irreversible actions Claude can prepare; each runs only after the owner approved it.
// 'issue_and_send' issues one draft and emails it with a single approval. 'book_expenses' books a
// batch of statement lines (9d, 20261215_mcp_expenses.sql): always approved in Mado with a fresh
// authenticator code, never in the chat, and not in the owner's policy (ACTION_KINDS).
export type McpActionKind =
  | 'issue' | 'issue_and_send' | 'send_email' | 'send_reminder' | 'storno' | 'cancel' | 'delete' | 'bookamat_sync' | 'book_expenses'
// Where an action is approved: in Mado ('app', the default) or in the Claude app's own prompt ('chat').
export type McpApproval = 'app' | 'chat'
// The kinds the owner's policy sets (Account → Connected apps): every kind but a batch of statement
// lines, which the database never lets Claude confirm (settings_mcp_confirm_policy_check).
export type McpPolicyKind = Exclude<McpActionKind, 'book_expenses'>
export type McpConfirmPolicy = Partial<Record<McpPolicyKind, McpApproval>>
// claude.ai (web, desktop, mobile), Claude Code on the owner's computer, or the static client.
export type McpClientKind = 'claude_ai' | 'claude_code' | 'static'
// 'expired' is never stored: a pending action past expires_at.
export type McpActionStatus = 'pending' | 'running' | 'done' | 'failed' | 'rejected'

// A Claude connection as the owner can read it; its session tokens and rate counters are server-only.
export interface McpGrant {
  id: string
  client_name: string
  client_kind: McpClientKind
  redirect_uri: string
  scopes: string[]
  created_at: string
  last_used_at: string | null
  // Moved forward by every token refresh; the connection ends after 30 days without one.
  idle_expires_at: string
  expires_at: string
  revoked_at: string | null
  revoked_reason: string | null
}

export interface McpAction {
  id: string
  handle_hash: string
  grant_id: string
  kind: McpActionKind
  args: Record<string, unknown>
  args_hash: string
  fingerprint: string
  label: string
  preview: Record<string, unknown>
  approval: McpApproval
  status: McpActionStatus
  created_at: string
  expires_at: string
  claimed_at: string | null
  claimed_via: McpApproval | null
  claimed_session: string | null
  finished_at: string | null
  result: Record<string, unknown> | null
  error: Record<string, unknown> | null
}

export interface McpCall {
  id: number
  grant_id: string
  tool: string
  ok: boolean
  error_code: string | null
  ms: number | null
  created_at: string
}
