// The batches of statement lines Claude prepares (9d, decision D9 (b)): Claude prepares, the owner
// approves in Mado, and Mado then books with „N buchen“'s own code (lib/expenses/book.ts
// bookLines: the fingerprints pinned, `pinned`, and Bookamat's refusals not corrected, `heal:
// false`, the owner's answer to Q9). Preparing is the booking's dry run over the booking's own
// loading (loadBooking, prepareLine): checking and booking are one code path, and nothing is
// claimed, written or posted. Bookamat is read as „N buchen“ reads it: the year's lists and the
// duplicate window, once.
//
// A line is prepared only when the page would tick it by itself — „Bereit“, and nothing holds it
// (the owner's answer to Q2: no KI-Vorschlag, no rule line in „Beleg fehlt“ or „Prüfen“, nothing
// only the owner ticks; lib/expenses/line-state.ts lineOnPage) — and when the dry run takes it.
// Refused besides what the dry run refuses: a booking Bookamat has of it, certain or possible,
// that the dry run only reports; a line booked, skipped or Mado's money; a credit (debits only, as
// the page lists them without a file); an open attempt, a booking claim younger than three minutes,
// an ask to Claude in progress (none of which the dry run checks); a line in another batch waiting
// for the owner, and one without a Beleg that a photo under „Belege“ may belong to (the caller reads
// both: `inOtherBatch`, `withPhoto`). Each refusal comes with its German reason (de.ts
// expenses.batch, and the booking's own words, LINE_TEXT).
//
// Server only.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankLine, BankLinePending, BookingRule } from '@/types'
import { BookamatError, refusedForNow } from '@/lib/bookamat'
import { makeT } from '@/lib/i18n'
import { formatMoney } from '@/lib/utils/document'
import {
  checkLineIds, loadBooking, prepareLine, CLAIM_TTL_MS, LINE_TEXT, type BookingLoad, type LineSettings, type LoadedLine, type Prepared,
} from './book'
import { lineKind, lineRow, lineTransaction } from './lines'
import { vendorsOf } from './rules'
import { lineViewOf } from './statement'
import { heldForPhoto, lineOnPage, type LinePill, type PageLineInput } from './line-state'
import { aiSuggestionOf } from './ai-page'
import { AI_CLAIM_TTL_MS } from './classify'
import { madoDocumentText, namedDocument } from './mado-numbers'
import { payloadFingerprint } from './fingerprint'
import { blockingProblems, problemText } from './booking-validation'
import { refundNote } from './refunds'
import { handReceipt } from './receipt-state'
import { normalizeCountry } from './vat-origin'
import { bicIbanLine } from './own-transfer'
import type { AiView } from './ai-answer'
import type { BookamatAccount, BookamatAccounts, BookingPayload, DuplicateInfo, EasybankTransaction, MatchedTransaction } from './types'

const de = makeT('de')
const deDay = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`

// ─── What a batch shows and keeps ────────────────────────────────────────────────

export type BatchAccount = { id: number; name: string | null }

// One amount line as it will be posted: its Steuerkonto, Vorsteuerkonto (none on a line without
// VAT) and Zahlungsmittelkonto by name and id, the rate, BA Betrag and BA USt (null: not sent,
// Bookamat sets it for the account)
export type BatchAmount = {
  amount: string; costAccount: BatchAccount; taxAccount: BatchAccount | null; bankAccount: BatchAccount
  rate: string; baAmount: string | null; baTax: string | null
}

// Where the booking comes from: a Buchungsregel (`pick`: chosen among several by the owner or by
// the receipt's invoice address), a fixed rule (an own transfer, a card settlement), Claude's
// suggestion, a receipt the owner prepared on the phone (receipt-data.ts), or their own fields at
// the line
export type BatchSource =
  | { kind: 'rule'; id: string; name: string; pick?: 'owner' | 'address' }
  | { kind: 'fixed'; reasoning: string }
  | { kind: 'ai'; model: string | null; at: string | null; reasoning: string }
  | { kind: 'phone' }
  | { kind: 'owner' }

// The line's Beleg: the one the booking attaches (uploaded by hand or from Gmail; `required`: the
// safety net of D15 (1) asks for it, and the post waits until it is loaded, else it is attached
// after the post as time allows), none needed, or the owner's „Ohne Beleg buchen“
export type BatchBeleg =
  | { state: 'attached'; name: string | null; from: 'hand' | 'gmail'; required: boolean }
  | { state: 'not_needed' }
  | { state: 'owner_none' }

// A booking the owner set aside with „Trotzdem buchen“: as Bookamat has it in the window read, or
// only its id (Bookamat no longer has it there)
export type BatchAcknowledged = { id: number; title: string | null; date: string | null; amount: number | null }

// What the approval card shows of a line (9d spec §3 „In Mado“): the bank's date, payee, amount
// and purpose; the booking as it will be posted — title, dates, description, each amount line,
// the country as posted (UK → GB), the UID —; where it comes from; its Beleg; the bookings set
// aside; and the booking's notes that hold nothing back
export type BatchPreview = {
  date: string; payee: string; amount: number; purpose: string
  title: string; bookingDate: string; invoiceDate: string | null; deliveryDate: string | null; description: string
  amounts: BatchAmount[]; country: string; vatin: string
  source: BatchSource; beleg: BatchBeleg; acknowledged: BatchAcknowledged[]; notes: string[]
}

// What a line was when it was prepared, as the database keeps it (updated_at moves on every change
// of the line: its review, Beleg, „ohne Beleg“, Claude's answer), and the Buchungsregeln: what the
// batch compares on view, on approve and at the run (9d spec §4.4). readBatchState reads the same.
export type LineStamp = { updated_at: string | null; status: BankLine['status']; bookamat_pending: BankLinePending | null }
export type RuleStamp = { id: string; updated_at: string | null }
export type BatchState = { lines: Record<string, LineStamp | null>; rules: RuleStamp[] }

// Why a line is not batched: a code (the booking's own, or one of this file's), the owner's German
// reason, and the state the page shows when that is the reason
export type BatchRefusal = { code: string; reason: string; pill?: LinePill }

export type BatchLine =
  | { id: string; ok: true; fingerprint: string; preview: BatchPreview }
  | ({ id: string; ok: false } & BatchRefusal)

export type Batch = {
  // Every line can be batched; else nothing is to be prepared, and each refusal is listed
  ready: boolean
  lines: BatchLine[]
  // Bookamat refused a read for now (busy, or its hourly or daily limit): try again later
  refusedForNow: 'busy' | 'rate_limited' | null
  state: BatchState
}

// ─── What holds a line ───────────────────────────────────────────────────────────

const refusal = (code: string, reason: string, pill?: LinePill): BatchRefusal => ({ code, reason, ...(pill ? { pill } : {}) })

export type HoldLine = Pick<BankLine, 'id' | 'status' | 'amount' | 'bookamat_pending' | 'bookamat_claim'> & Partial<Pick<BankLine, 'ai_claim'>>

// A claim taken this long ago or less still holds its line
const fresh = (at: string | null | undefined, ttl: number, now: number): boolean => {
  const t = Date.parse(at ?? '')
  return Number.isFinite(t) && now - t < ttl
}

/**
 * What holds a line whatever it shows: booked or skipped, in another batch waiting for the owner,
 * a credit, an open attempt („Versuch offen“: „N buchen“ on the page settles it), a booking claim
 * younger than three minutes, an ask to Claude in progress (its claim lasts 90 seconds). null:
 * nothing.
 */
export function lineHold(line: HoldLine, now: number, inOtherBatch?: ReadonlySet<string>): BatchRefusal | null {
  if (line.status === 'booked') return refusal('booked', 'Bereits gebucht', 'booked')
  if (line.status === 'skipped') return refusal('skipped', 'Übersprungen', 'skipped')
  if (inOtherBatch?.has(line.id)) return refusal('in_batch', de('expenses.batch.inOtherBatch'))
  if (lineKind(line) !== 'expense') return refusal('not_debit', de('expenses.batch.notDebit'))
  if (line.bookamat_pending) return refusal('pending', de('expenses.batch.pending'), 'pending')
  if (fresh(line.bookamat_claim, CLAIM_TTL_MS, now)) return refusal('claimed', de('expenses.batch.claimed'))
  if (fresh(line.ai_claim, AI_CLAIM_TTL_MS, now)) return refusal('asking', de('expenses.batch.asking'))
  return null
}

// A booking Bookamat has of the line, certain or possible, in the owner's words (also a run's result, 9d)
export const dupText = (d: Pick<DuplicateInfo, 'id' | 'title' | 'date' | 'total' | 'certain'>) =>
  de(d.certain ? 'expenses.batch.duplicate' : 'expenses.batch.possible', { title: d.title, date: deDay(d.date), amount: formatMoney(d.total, 'EUR', 'de'), id: d.id })

/**
 * Why the page would not tick the line by itself (`p`: the line as lineOnPage built it), or null:
 * it is „Bereit“ and bookable. A booking Bookamat has of it, certain or possible; Mado's money, the
 * switch-over, another account or currency („Nicht hier buchen“); a check that failed; Claude's
 * suggestion (only the owner ticks it, Q2); a photo that may be its Beleg (line-state.ts
 * `photoWaits`); a payment of 1.–15. January the owner has yet to say the year of (`fifteen`); the
 * booking's own problems; a review that cannot be stored; a Beleg D15 (1) asks for; else the state it
 * shows („Beleg fehlt“, „Regel wählen“, „Prüfen“, „Nicht erkannt“).
 */
export function pageHold(p: Pick<ReturnType<typeof lineOnPage>, 'v' | 'row' | 'pill' | 'ticked' | 'dup' | 'refund' | 'problems' | 'invalid' | 'net' | 'prepared' | 'photoWaits' | 'fifteen' | 'ready'>): BatchRefusal | null {
  if (p.ticked) return null
  const { pill } = p
  if (pill === 'booked') return refusal('booked', 'Bereits gebucht', pill)
  if (pill === 'skipped') return refusal('skipped', 'Übersprungen', pill)
  if (pill === 'pending') return refusal('pending', de('expenses.batch.pending'), pill)
  if (pill === 'blocked') return refusal('blocked', p.v.madoDocument ?? p.v.gate ?? (p.refund ? refundNote(p.refund) : de('expenses.pill.blocked')), pill)
  if (pill === 'failed') return refusal('duplicate_check_failed', `${LINE_TEXT.checkFailed} (${p.row.duplicate_check_failed ?? '—'})`, pill)
  if ((pill === 'duplicate' || pill === 'possible') && p.dup) return refusal(p.dup.certain ? 'duplicate' : 'possible_duplicate', dupText(p.dup), pill)
  // Before Claude's answer, which such a line may show too: what is to check is what the phone says
  if (pill === 'review' && p.prepared?.holds.length) return refusal('not_ready', de('expenses.batch.phoneHold', { hold: p.prepared.holds[0].text }), pill)
  if (aiSuggestionOf(p.row)) return refusal('ai_suggestion', de('expenses.batch.aiSuggestion'), pill)
  if (p.photoWaits) return refusal('photo_waits', de('expenses.batch.photoWaits'), pill)
  if (p.ready && p.fifteen) return refusal('not_ready', de('expenses.batch.fifteen', { year: Number(p.fifteen.paid.slice(0, 4)) - 1 }), pill)
  const blocking = blockingProblems(p.problems)
  if (pill === 'ready' && blocking.length) return refusal('problems', `Nicht gebucht — ${problemText(blocking)}`, pill)
  if (pill === 'ready' && p.invalid) return refusal('invalid_review', de('expenses.batch.invalidReview'), pill)
  if (pill === 'ready' && p.net.required) return refusal('receipt_required', LINE_TEXT.receiptRequired, pill)
  return refusal('not_ready', de('expenses.batch.notReady', { state: de(`expenses.pill.${pill}`) }), pill)
}

// ─── Preparing ───────────────────────────────────────────────────────────────────

/**
 * The bank's text as the approval card shows it: its lines (easybank joins them with „|“) without
 * the account line's BIC and IBAN (the holder's name stays), and any other IBAN-like code cut to
 * its last four characters — also one the bank's line break split (cut before the lines are
 * split, 9d review).
 */
export function purposeOf(tx: Pick<EasybankTransaction, 'reference'>): string {
  const parts = (tx.reference ?? '').split('|').map(part => {
    const account = bicIbanLine(part)
    return account ? account.holder : part
  })
  return cutIbans(parts.join('|')).split('|').map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ')
}

// The length of an IBAN by its country (the IBAN registry: Europe and its neighbours)
const IBAN_LENGTH: Readonly<Record<string, number>> = {
  AD: 24, AL: 28, AT: 20, BA: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FO: 18,
  FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, HR: 21, HU: 28, IE: 22, IS: 26, IT: 27, LI: 21, LT: 20, LU: 20, LV: 21,
  MC: 27, MD: 24, ME: 22, MK: 19, MT: 31, NL: 18, NO: 15, PL: 28, PT: 25, RO: 24, RS: 22, SE: 24, SI: 19, SK: 24, SM: 27,
  TR: 26, UA: 29, VA: 22, XK: 20,
}
const ALNUM = /[A-Za-z0-9]/
// An IBAN-like code of any country written as one word: 15 to 34 characters
const IBAN_WORD = /^[A-Za-z]{2}\d{2}[A-Za-z0-9]{11,30}(?![A-Za-z0-9])/

// The IBAN that starts at `start`, as [where it ends, its characters], or null. Written as one
// word, in groups of four („AT61 1904 3002 3457 3201“), in any case, or split anywhere by
// easybank's line break („|“): as many characters as the country's IBAN has, at least half of them
// after the check digits digits (so words after an IBAN in groups stay); another country's as one
// word only.
function ibanAt(text: string, start: number): [number, string] | null {
  if (!/[A-Za-z]/.test(text[start]) || (start > 0 && ALNUM.test(text[start - 1]))) return null
  let code = ''
  const ends: number[] = []
  for (let i = start; i < text.length && code.length < 34;) {
    if (ALNUM.test(text[i])) { code += text[i]; ends.push(++i); continue }
    let j = i
    while (j < text.length && (text[j] === ' ' || text[j] === '|')) j++
    const sep = text.slice(i, j)
    const spaces = sep.split(' ').length - 1
    // One „|“ anywhere; one space only between groups of four
    if (j === i || j >= text.length || !ALNUM.test(text[j]) || spaces > 1 || sep.split('|').length > 2 || (spaces && code.length % 4)) break
    i = j
  }
  if (!/^[A-Za-z]{2}\d{2}/.test(code)) return null
  const length = IBAN_LENGTH[code.slice(0, 2).toUpperCase()]
  if (length && code.length >= length) {
    const bban = code.slice(4, length)
    if (bban.replace(/\D/g, '').length * 2 >= bban.length) return [ends[length - 1], code.slice(0, length)]
  }
  const word = IBAN_WORD.exec(text.slice(start))
  return word ? [start + word[0].length, word[0]] : null
}

// Any IBAN-like code in a text, cut to its last four characters (the bank's text, a payee's name,
// Claude's reasoning about the line, a line's reason, as Claude gets them: 9d)
export function cutIbans(text: string): string {
  let out = ''
  for (let i = 0; i < text.length;) {
    const iban = ibanAt(text, i)
    if (iban) {
      out += `…${iban[1].slice(-4)}`
      i = iban[0]
    } else out += text[i++]
  }
  return out
}

// The page's view of a line from the booking's loading (lib/expenses/statement.ts lineViewOf: as
// analyseStored builds it for the page)
function viewOf(load: BookingLoad, line: LoadedLine): PageLineInput & { line: { id: string } } {
  const tx = lineTransaction(line)
  const kind = lineKind(line)
  const year = load.yearOf(line, tx)
  const lists = load.listsOf(year)
  const named = namedDocument(tx, load.madoNumbers)
  const built = load.builtOf.get(line.id) ?? lineRow(line, vendorsOf(load.rules, lists), lists, load.ai)
  const view = lineViewOf(
    { line, tx, kind, year, madoDocument: named ? madoDocumentText(named, kind === 'bank_income') : null, built },
    { settings: load.settings, lists, dup: load.dup, paid: load.invoicePaid, rules: load.rules },
  )
  return { ...view, line }
}

const accountOf = (list: readonly BookamatAccount[] | undefined, id: number): BatchAccount =>
  ({ id, name: (list ?? []).find(a => Number(a.id) === Number(id))?.name ?? null })

/**
 * A booking's amount lines as they will be posted, each account by its name in the year's lists
 * (`lists`; none: the names are null): what the approval card shows, and Claude's list of the
 * lines (9d).
 */
export function amountsOf(payload: Pick<BookingPayload, 'amounts'>, lists: BookamatAccounts | null): BatchAmount[] {
  return payload.amounts.map(a => ({
    amount: a.amount,
    costAccount: accountOf(lists?.cost_accounts, a.costaccount),
    taxAccount: a.purchasetaxaccount ? accountOf(lists?.purchasetax_accounts, a.purchasetaxaccount) : null,
    bankAccount: accountOf(lists?.bank_accounts, a.bankaccount),
    rate: a.tax_percent, baAmount: a.deductibility_amount_percent ?? null, baTax: a.deductibility_tax_percent ?? null,
  }))
}

function sourceOf(row: MatchedTransaction, ai: AiView | null, phone: boolean): BatchSource {
  // Also on a rule's line: the Steuerkonto, rates and title booked are those of the phone
  if (phone) return { kind: 'phone' }
  if (row.vendor) return { kind: 'rule', id: row.vendor.id, name: row.vendor.name, ...(row.rule_pick ? { pick: row.rule_pick } : {}) }
  const s = row.ai_suggested
  if (s?.source === 'rule') return { kind: 'fixed', reasoning: s.reasoning }
  if (s?.source === 'ai') return { kind: 'ai', model: ai?.model ?? null, at: ai?.at ?? null, reasoning: s.reasoning }
  return { kind: 'owner' }
}

function previewOf(load: BookingLoad, line: LoadedLine, tx: EasybankTransaction, prep: Exclude<Prepared, { result: unknown }>): BatchPreview {
  const { payload, lists } = prep
  const row = prep.built.row as MatchedTransaction
  const beleg: BatchBeleg = prep.receipt
    ? { state: 'attached', name: line.receipt_name, from: handReceipt(line) ? 'hand' : 'gmail', required: prep.beleg }
    : line.review?.no_receipt ? { state: 'owner_none' } : { state: 'not_needed' }
  const window = load.dup.acknowledged.get(line.id) ?? []
  const acknowledged = (line.review?.ack_duplicate_ids ?? []).map(id => {
    const b = window.find(x => x.id === Number(id))
    return b ? { id: b.id, title: b.title, date: b.date, amount: b.total } : { id: Number(id), title: null, date: null, amount: null }
  })
  return {
    date: String(line.booked_on), payee: tx.counterparty, amount: Number(line.amount), purpose: purposeOf(tx),
    // As it is posted: the title trimmed, the country's alias resolved (lib/expenses/post-booking.ts)
    title: payload.title.trim(), bookingDate: payload.date, invoiceDate: payload.date_invoice ?? null, deliveryDate: payload.date_delivery ?? null,
    description: payload.description,
    amounts: amountsOf(payload, lists),
    country: normalizeCountry(payload.country), vatin: payload.vatin,
    source: sourceOf(row, prep.built.ai ?? null, prep.built.kind === 'expense' && !!prep.built.prepared && !line.review?.rule_id), beleg, acknowledged,
    notes: prep.problems.filter(p => !p.blocking).map(p => p.message),
  }
}

const stampOf = (line: LoadedLine): LineStamp => ({ updated_at: line.updated_at ?? null, status: line.status, bookamat_pending: line.bookamat_pending ?? null })
const ruleStamps = (rules: readonly Pick<BookingRule, 'id' | 'updated_at'>[]): RuleStamp[] => rules.map(r => ({ id: r.id, updated_at: r.updated_at ?? null }))

// One line of a batch: what holds it, the dry run's refusals, a booking Bookamat has of it, the
// page's tick — or its fingerprint and preview
function prepareOne(load: BookingLoad, id: string, now: number, inOtherBatch: ReadonlySet<string> | undefined, withPhoto: ReadonlySet<string>): BatchLine {
  const line = load.lines.get(id)
  if (!line) return { id, ok: false, ...refusal('not_found', 'Kontozeile nicht gefunden') }
  const held = lineHold(line, now, inOtherBatch)
  if (held) return { id, ok: false, ...held }

  // The dry run (lib/expenses/book.ts dryRunLine): what „N buchen“ would check
  const tx = lineTransaction(line)
  const prep = prepareLine(load, line, { id })
  if ('result' in prep) {
    const r = prep.result
    if (r.status === 'duplicate') return { id, ok: false, ...refusal(r.existing.certain ? 'duplicate' : 'possible_duplicate', dupText(r.existing), r.existing.certain ? 'duplicate' : 'possible') }
    // A debit whose text names a Mado document: that document's money (credits stopped above)
    if (r.status === 'skipped') return { id, ok: false, ...refusal('mado_document', r.reason, 'blocked') }
    if (r.status === 'error') {
      // Bookamat busy or at its limit: said so, in its own words
      const listErr = r.code === 'accounts' ? load.listErrors.get(load.yearOf(line, tx)) : undefined
      if (listErr instanceof BookamatError && refusedForNow(listErr.code)) return { id, ok: false, ...refusal(listErr.code, `${r.error} — ${listErr.message}`) }
      const dupCode = r.code === 'duplicate_check_failed' ? load.dup.failedCode : null
      if (dupCode && refusedForNow(dupCode)) return { id, ok: false, ...refusal(dupCode, r.error) }
      return { id, ok: false, ...refusal(r.code ?? 'error', r.error) }
    }
    return { id, ok: false, ...refusal(r.status, LINE_TEXT.changed) }
  }

  // The page's tick: „Bereit“ and bookable, as the page shows the line as stored
  const page = heldForPhoto(lineOnPage(viewOf(load, line), line.review ?? {}, load.listsOf, year => LINE_TEXT.accounts(year)), withPhoto)
  const hold = pageHold(page)
  if (hold) return { id, ok: false, ...hold }
  // The fingerprint „N buchen“ sends is the page's; the booking compares it with its own
  const fingerprint = payloadFingerprint(prep.payload)
  if (payloadFingerprint(page.payload) !== fingerprint) return { id, ok: false, ...refusal('differs', de('expenses.batch.differs')) }
  return { id, ok: true, fingerprint, preview: previewOf(load, line, tx, prep) }
}

/**
 * A batch of 1–MAX_BOOK different statement lines, checked as „N buchen“ checks them and as the
 * page ticks them: per line its booking's fingerprint and preview, or why it is refused. Nothing is
 * written. `now`: the clock the claims are read against; `inOtherBatch`: the lines another batch
 * waiting for the owner holds, `withPhoto`: those a photo may belong to (receipt-inbox.ts
 * linesWithPhoto; the caller reads both). Too many or repeated ids: EntryError.
 */
export async function prepareBatch(
  supabase: SupabaseClient, settings: LineSettings, ids: readonly string[],
  opts: { deadline?: number; now?: number; inOtherBatch?: ReadonlySet<string>; withPhoto?: ReadonlySet<string> } = {},
): Promise<Batch> {
  // As a pinned booking takes them: each line once, at most MAX_BOOK
  checkLineIds(ids)
  const load = await loadBooking(supabase, settings, ids, { deadline: opts.deadline })
  const now = opts.now ?? Date.now()
  const lines = ids.map(id => prepareOne(load, id, now, opts.inOtherBatch, opts.withPhoto ?? new Set()))
  const codes = lines.flatMap(l => (l.ok ? [] : [l.code]))
  return {
    ready: lines.every(l => l.ok),
    lines,
    refusedForNow: codes.includes('rate_limited') ? 'rate_limited' : codes.includes('busy') ? 'busy' : null,
    state: {
      lines: Object.fromEntries(ids.map(id => {
        const line = load.lines.get(id)
        return [id, line ? stampOf(line) : null]
      })),
      rules: ruleStamps(load.rules),
    },
  }
}

/**
 * The state of a batch's lines and of the Buchungsregeln as the database has them now, read
 * without Bookamat: what the batch compares on view, on approve and at the run with what
 * prepareBatch kept (`state`). A line gone is null.
 */
export async function readBatchState(supabase: SupabaseClient, ids: readonly string[]): Promise<BatchState> {
  const { data: lineData, error: lineErr } = await supabase.from('bank_lines').select('id, updated_at, status, bookamat_pending').in('id', [...ids])
  if (lineErr) throw new BookamatError('database', lineErr.message)
  const { data: ruleData, error: ruleErr } = await supabase.from('booking_rules').select('id, updated_at').order('name').order('id')
  if (ruleErr) throw new BookamatError('database', ruleErr.message)
  const byId = new Map(((lineData ?? []) as LoadedLine[]).map(l => [l.id, l]))
  return {
    lines: Object.fromEntries(ids.map(id => {
      const line = byId.get(id)
      return [id, line ? stampOf(line) : null]
    })),
    rules: ruleStamps((ruleData ?? []) as Pick<BookingRule, 'id' | 'updated_at'>[]),
  }
}
