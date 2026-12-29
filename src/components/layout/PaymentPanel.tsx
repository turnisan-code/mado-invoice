'use client'

import { useEffect, useId, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { toast } from 'sonner'
import { formatDate, formatMoney, today, roundCents, settlesBalance } from '@/lib/utils/document'
import { tryIds } from '@/lib/utils/try-ids'
import { Trash2, Plus, CheckCircle2, Lock } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { useWrongField } from '@/components/ui/useWrongField'
import { Select } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { StatusBadge } from '@/components/lists/StatusBadge'
import type { BookamatPending, Currency, PaymentKind, PaymentMethod } from '@/types'
import { useT } from '@/lib/i18n/client'
import { n } from '@/lib/i18n'
import { asksForDecember, paidBeforeInvoice, paymentDateIssue, paymentState, SMALL_DIFFERENCE } from '@/lib/status'
import { dbErrorMessage } from '@/lib/api-errors'
import {
  BOOKING_COLUMNS, bookamatErrorMessage, bookingOfRow, duplicateCandidates, formatBookings, hasMoneyToBook, hasUnbookedMoney,
  requestBookamatAdopt, requestBookamatSync, type BookingRow,
} from '@/lib/bookamat-client'
import type { BookingCandidate, BookingRef } from '@/lib/bookamat-search'
import { BookamatDuplicateDialog } from '@/components/bookamat/BookamatDuplicateDialog'
import { BookamatForgetDialog } from '@/components/bookamat/BookamatForgetDialog'
import { loadMoneyLock } from '@/lib/deposits'
import { isBankFee } from '@/lib/bank/match'
import { paymentRows, recordInvoicePayments, removedBefore, removePayment as removePaymentRow, reopensOnRemoval, settledSum, settlementRow, skontoOffered } from '@/lib/services/payments'

interface Payment {
  id: string
  date: string
  amount: number
  note: string | null
  kind: PaymentKind
  method: PaymentMethod
  reference?: string | null
  credit_note_id?: string | null
}

type NewPayment = Omit<Payment, 'id' | 'credit_note_id'>

// `pending`: bookings a sync posted but could not record or confirm; the next sync settles them.
type BookamatInfo = { bookings: BookingRow[]; error: string | null; pending: BookamatPending[] }

async function fetchBookamatInfo(documentId: string): Promise<BookamatInfo | null> {
  const { data, error } = await createClient()
    .from('documents')
    .select(`bookamat_error, bookamat_pending, bookamat_bookings(${BOOKING_COLUMNS})`)
    .eq('id', documentId)
    .maybeSingle()
  if (error || !data) return null
  return {
    bookings: ((data.bookamat_bookings ?? []) as BookingRow[]).sort((a, b) => a.year - b.year),
    error: data.bookamat_error ?? null,
    pending: Array.isArray(data.bookamat_pending) ? data.bookamat_pending as BookamatPending[] : [],
  }
}

interface Props {
  documentId: string
  number: string | null
  status: string
  date: string
  total: number
  payments: Payment[]
  currency: Currency
  skontoPercent?: number | null
  skontoDays?: number | null
  bookamatConfigured?: boolean
  // Legacy single booking id; shown until the bookings are loaded.
  bookamatBookingId?: string | null
  // Why the invoice charges no VAT, if it does not ('non_eu', 'eu_reverse_charge'): a short foreign
  // payment's rest can then be closed as bank charges (D5).
  taxTreatment?: string | null
}

export default function PaymentPanel({
  documentId, number, status, date, total, payments: initial, currency, skontoPercent, skontoDays,
  bookamatConfigured, bookamatBookingId, taxTreatment,
}: Props) {
  const [payments, setPayments] = useState<Payment[]>(initial)
  // Payments can also be added elsewhere on the page (status pill → paid); follow server refreshes.
  const [seenInitial, setSeenInitial] = useState(initial)
  if (initial !== seenInitial) {
    setSeenInitial(initial)
    setPayments(initial)
  }
  const [payDate, setPayDate] = useState(today())
  const wrong = useWrongField<'date' | 'amount'>()
  const [amount, setAmount] = useState<number | null>(null)
  const [note, setNote] = useState('')
  const [reference, setReference] = useState('')
  const [method, setMethod] = useState<PaymentMethod>('bank')
  const [saving, setSaving] = useState(false)
  const [tries] = useState(tryIds)
  const [overpay, setOverpay] = useState<{ amount: number; choice: 'fee' | 'payment' } | null>(null)
  const [writingOff, setWritingOff] = useState(false)
  const [writeOffReason, setWriteOffReason] = useState('')
  const [writeOffInvalid, setWriteOffInvalid] = useState(false)
  const [pendingRemove, setPendingRemove] = useState<Payment | null>(null)
  const [removing, setRemoving] = useState(false)
  // „Buchung vergessen“: one of the bookings, or the attempts a sync could not settle.
  const [forget, setForget] = useState<'booking' | 'unsettled' | null>(null)
  // Why the sync is offered: the invoice was just paid in full, a part payment was just recorded,
  // or the owner asked to book what is still open.
  const [bookamatPrompt, setBookamatPrompt] = useState<'paid' | 'part' | 'new' | null>(null)
  const [bookamatBusy, setBookamatBusy] = useState<'sync' | 'attach' | null>(null)
  // Bookings Bookamat already has that may be this money: the sync booked nothing ('external_duplicate').
  const [duplicates, setDuplicates] = useState<BookingCandidate[] | null>(null)
  // Those the owner already said are other money in this dialog; sent again with the next ones.
  const [acknowledged, setAcknowledged] = useState<BookingRef[]>([])
  const [adopting, setAdopting] = useState<string | null>(null)
  // null until loaded from the database.
  const [bookamat, setBookamat] = useState<BookamatInfo | null>(null)
  // An advance invoice deducted on an issued final invoice: its payments stay (MI022).
  const [moneyLock, setMoneyLock] = useState<{ id: string; number: string } | null>(null)
  const router = useRouter()
  const supabase = createClient()
  const uid = useId()
  const { t, lang } = useT()

  const kindLabel: Record<PaymentKind, string | null> = {
    payment: null, skonto: t('payments.skonto'), writeoff: t('payments.writtenOff'),
    credit: t('lifecycle.payments.creditNotePlain'), refund: t('lifecycle.credit.refund'), fee: t('books.fees.kind'),
  }

  // The balance counts every kind but 'fee': a Skonto taken, a write-off or an applied credit note
  // closes the invoice like money would; dunning fees and interest are paid on top of it.
  const settling = payments.filter(settlesBalance)
  const totalPaid = settledSum(payments)
  const balanceDue = roundCents(total - totalPaid)
  const state = paymentState(total, settling)
  // An empty or zero invoice has nothing to pay, so it is never "paid in full".
  const nothingDue = state === 'nothing_due'
  const fullyPaid = !nothingDue && balanceDue <= 0.005
  const overpaid = state === 'overpaid'
  const writtenOff = roundCents(payments.filter(p => p.kind === 'writeoff').reduce((s, p) => s + p.amount, 0))

  // Payments belong to issued, live invoices: a draft has no legal number yet and a cancelled
  // invoice has been replaced by its Storno.
  const canRecord = !!number && status !== 'cancelled' && !nothingDue
  const december = asksForDecember(payDate, today())
  const early = paidBeforeInvoice(payDate, date)

  // Skonto may be taken when the money arrived within the Skonto window and covers the total
  // less the Skonto; tiny leftovers (bank fees, rounding) can be written off instead.
  const offerSkonto = canRecord && !fullyPaid && skontoOffered({ total, date, skontoPercent, skontoDays, payments })
  // Under a euro left over is a rounding or bank-fee difference, closed in one click; a larger
  // uncollectible balance is written off with a reason.
  const offerWriteoff = canRecord && !fullyPaid && balanceDue < SMALL_DIFFERENCE
  const offerUncollectible = canRecord && !fullyPaid && balanceDue >= SMALL_DIFFERENCE
  // A foreign transfer that arrived a little short on an invoice without VAT (D5): the rest is what
  // the payer's bank kept (isBankFee, the bank import's rule, against what was due before the last
  // payment). With VAT it stays open (a part payment) unless written off by hand.
  const bankFeesAfter = (rows: Payment[], open: number) => {
    const last = rows.filter(p => p.kind === 'payment').sort((a, b) => a.date.localeCompare(b.date)).at(-1)
    return !!last && isBankFee(open, roundCents(open + last.amount), taxTreatment)
  }
  const offerBankFees = canRecord && !fullyPaid && bankFeesAfter(payments, balanceDue)

  // Loaded with Bookamat set up or not: a booked payment stays locked (MI048), and „Buchung
  // vergessen“ must stay at hand, also after the Bookamat settings were removed.
  useEffect(() => {
    if (!number) return
    let active = true
    void fetchBookamatInfo(documentId).then(info => { if (active && info) setBookamat(info) })
    return () => { active = false }
  }, [documentId, number])

  useEffect(() => {
    if (!number) return
    let active = true
    loadMoneyLock(createClient(), documentId)
      .then(lock => { if (active) setMoneyLock(lock) })
      .catch(err => console.error('[PaymentPanel] deduction lock not loaded:', err))
    return () => { active = false }
  }, [documentId, number])

  async function loadBookamat() {
    const info = await fetchBookamatInfo(documentId)
    if (info) setBookamat(info)
  }

  const bookings = bookamat?.bookings ?? []
  const synced = bookings.length > 0 || (!bookamat && !!bookamatBookingId)
  // What may exist in Bookamat without being recorded here; discarding them has to name it.
  const unsettled = (bookamat?.pending ?? []).map(p => p.booking_id
    ? t('books.sync.booking', { id: p.booking_id, year: p.year })
    : t('books.sync.pendingTitle', { title: p.title, year: p.year }))
  const canSync = hasMoneyToBook({ number, status, payments })
  // A payment no booking covers yet (a new part payment, the rest after New Year): the sync books it.
  const unbookedMoney = !!bookamat && canSync && hasUnbookedMoney({ type: 'invoice', number, status, payments, bookamat_bookings: bookings, total })
  // The booking that locks a payment (D7, MI048); unknown until the bookings are loaded.
  const heldBy = (p: Payment) => (bookamat ? bookingOfRow(p, bookings) : null)
  // A payment whose booking a sync has not settled yet is locked as well (MI049).
  const pendingOf = (p: Payment) => (bookamat?.pending ?? []).some(e => e.payment_id === p.id)
  const anyHeld = !!bookamat && payments.some(p => !!bookingOfRow(p, bookings))
  const bookingLabel = (b: BookingRow) => t('books.sync.booking', { id: b.booking_id, year: b.year })

  async function recordRows(rows: NewPayment[]): Promise<boolean> {
    setSaving(true)
    try {
      let next = payments
      const { error, settled, statusError } = await recordInvoicePayments(supabase, { id: documentId, status, total, payments }, tries.give(rows, payments), {
        onInserted: added => { next = [...payments, ...added]; setPayments(next) },
      })
      if (error) { toast.error(dbErrorMessage(t, error)); return false }
      tries.stored()

      const fee = rows.find(r => r.kind === 'fee')
      const kind = rows[0].kind
      const label = fee && rows.length > 1 ? t('books.fees.recordedSplit', { amount: formatMoney(fee.amount, currency) })
        : kind === 'skonto' ? t('payments.skontoRecorded')
        : kind === 'writeoff' ? (rows[0].note === t('payments.bankFeesNote') ? t('payments.bankFeesRecorded') : t('payments.writtenOffRecorded'))
        : t('payments.paymentRecorded')
      // One message: a second one would cover the first. An error without a code is an answer that got lost: the step may
      // have worked
      if (statusError) toast.error(statusError.code ? t('payments.recordedNotPaid', { label, error: dbErrorMessage(t, statusError) }) : t('payments.recordedPaidUnknown', { label }), { duration: 8000 })
      else toast.success(t(settled ? 'payments.recordedAndPaid' : 'payments.recorded', { label }))
      // Each payment is booked when it arrives (D2), a part payment too. A rest the panel offers to
      // close (Skonto, bank charges) waits for the owner first, so a payment that settles the
      // invoice is not booked as a part; after that row the money is offered.
      const open = roundCents(total - settledSum(next))
      const restOffered = !settled && open > 0.005
        && (skontoOffered({ total, date, skontoPercent, skontoDays, payments: next }) || bankFeesAfter(next, open))
      if (bookamatConfigured && bookamat && !restOffered
        && hasUnbookedMoney({ type: 'invoice', number, status: settled ? 'paid' : status, payments: next, bookamat_bookings: bookings, total })) {
        setBookamatPrompt(settled ? 'paid' : 'part')
      }
      router.refresh()
      return true
    } finally {
      setSaving(false)
    }
  }

  async function addPayment() {
    if (!number) { toast.error(t('payments.issueBeforePayment')); return }
    if (status === 'cancelled') { toast.error(t('payments.cancelledInvoice')); return }
    const issue = paymentDateIssue(payDate, today())
    if (issue) { wrong.say({ field: 'date', why: issue === 'required' ? 'lifecycle.payments.dateRequired' : 'lifecycle.payments.dateFuture' }); return }
    const amt = amount ?? 0
    if (!amt || amt <= 0) { wrong.say({ field: 'amount', why: 'payments.invalidAmount' }); return }
    wrong.clear()
    // More than is open: most often a Mahnung paid with its fees and interest.
    if (amt > balanceDue + 0.005) { setOverpay({ amount: amt, choice: balanceDue > 0.005 ? 'fee' : 'payment' }); return }
    await submitPayment([paymentRow(amt)])
  }

  function paymentRow(amt: number, kind: PaymentKind = 'payment'): NewPayment {
    return { date: payDate, amount: amt, note: note.trim() || null, kind, method, reference: reference.trim() || null }
  }

  async function submitPayment(rows: NewPayment[]) {
    if (!(await recordRows(rows))) return
    setOverpay(null)
    setAmount(null)
    setNote('')
    setReference('')
  }

  async function confirmOverpay() {
    if (!overpay) return
    await submitPayment(paymentRows(overpay.amount, balanceDue, overpay.choice, paymentRow))
  }

  async function settleRemaining(kind: 'skonto' | 'writeoff', reason: string | null = null): Promise<boolean> {
    if (balanceDue <= 0.005) return false
    return recordRows([settlementRow(kind, balanceDue, today(), { skontoPercent, reason })])
  }

  async function writeOffUncollectible() {
    const reason = writeOffReason.trim()
    if (!reason) { setWriteOffInvalid(true); return }
    if (await settleRemaining('writeoff', reason)) {
      setWritingOff(false)
      setWriteOffReason('')
    }
  }

  async function removePayment(id: string) {
    const removed = payments.find(p => p.id === id)
    const next = payments.filter(p => p.id !== id)
    setRemoving(true)
    const { error } = await removePaymentRow(supabase, documentId, id, { reopen: reopensOnRemoval(status, total, next), removed })
    if (error && !(await removedBefore(supabase, documentId, error))) { toast.error(dbErrorMessage(t, error)); setRemoving(false); return }
    if (error) toast.info(t('payments.removedBefore'))
    setPayments(next)

    setRemoving(false)
    setPendingRemove(null)
    router.refresh()
  }

  // `acknowledge`: bookings in Bookamat the owner said are other money („trotzdem buchen“).
  async function syncToBookamat(acknowledge?: BookingRef[]) {
    setBookamatPrompt(null)
    setBookamatBusy('sync')
    const res = await requestBookamatSync(documentId, { acknowledge })
    setBookamatBusy(null)
    if (!res.ok) {
      const found = duplicateCandidates(res.payload)
      if (found.length) setDuplicates(found)
      else {
        closeDuplicates()
        toast.error(t('books.sync.failed', { error: bookamatErrorMessage(t, res.payload) }))
      }
      void loadBookamat()
      return
    }
    closeDuplicates()
    const { created, bookings: all, pdf, fees } = res.data
    setBookamat({ bookings: all, error: null, pending: [] })
    const made = formatBookings(t, created)
    if (!created.length) toast.info(t('books.sync.alreadySynced', { bookings: formatBookings(t, all) }))
    else if (pdf.error) toast.warning(t('books.sync.pdfNotAttached', { bookings: made, error: pdf.error }))
    else if (pdf.attached) toast.success(t('books.sync.syncedWithPdf', { bookings: made }))
    else toast.success(t('books.sync.syncedToast', { bookings: made }))
    if (fees > 0) toast.info(t('books.sync.feesNotBooked', { amount: formatMoney(fees, currency) }), { duration: 8000 })
  }

  // „Das ist diese Zahlung — übernehmen“: Mado records that booking and books nothing.
  async function adoptBooking(candidate: BookingCandidate) {
    setAdopting(`${candidate.year}:${candidate.bookingId}`)
    const res = await requestBookamatAdopt(documentId, { year: candidate.year, bookingId: candidate.bookingId, paymentId: candidate.paymentId })
    setAdopting(null)
    if (!res.ok) {
      toast.error(bookamatErrorMessage(t, res.payload))
      return
    }
    closeDuplicates()
    setBookamat({ bookings: res.data.bookings, error: null, pending: [] })
    toast.success(t('books.duplicates.adopted', { id: candidate.bookingId }))
    router.refresh()
  }

  function bookAnyway() {
    // For the payment whose search found it and the one it fits, so neither asks again; another
    // payment's search still sees it.
    const all: BookingRef[] = [...acknowledged, ...(duplicates ?? []).flatMap((c): BookingRef[] => {
      const payments = [...new Set([c.foundFor, c.paymentId].filter((p): p is string => !!p))]
      return payments.length ? payments.map(paymentId => ({ year: c.year, bookingId: c.bookingId, paymentId })) : [{ year: c.year, bookingId: c.bookingId, paymentId: null }]
    })]
    setAcknowledged(all)
    void syncToBookamat(all)
  }

  function closeDuplicates() {
    setDuplicates(null)
    setAcknowledged([])
  }

  async function attachAgain() {
    setBookamatBusy('attach')
    const res = await fetch('/api/bookamat/attach-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documentId }),
    }).catch(() => null)
    setBookamatBusy(null)
    const payload = res ? await res.json().catch(() => ({})) : {}
    if (!res?.ok) { toast.error(t('books.sync.attachFailed', { error: bookamatErrorMessage(t, payload) })); return }
    const count = Number(payload.attached) || 0
    if (payload.error) toast.warning(t('books.sync.attachFailed', { error: String(payload.error) }))
    else toast.success(n(count, t('books.sync.attachedOne'), t('books.sync.attachedOther', { count })))
    void loadBookamat()
  }

  // After „Buchung vergessen“: the payment is unlocked and unbooked again.
  function forgotten() {
    setForget(null)
    void loadBookamat()
    router.refresh()
  }

  const linkBtn = 'text-xs px-2 py-2 -my-2 rounded-md text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-100 transition-colors disabled:opacity-50'
  const overpayExcess = overpay ? roundCents(overpay.amount - Math.max(0, balanceDue)) : 0

  return (
    <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 sm:p-6 space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-sm font-semibold text-neutral-700 dark:text-neutral-300">{t('payments.title')}</h2>
        <div className="text-sm text-neutral-500 dark:text-neutral-400 flex items-center gap-2 flex-wrap">
          {status === 'cancelled' ? (
            <span className="font-semibold">{t('lifecycle.payments.cancelled')}</span>
          ) : nothingDue ? (
            <span className="font-semibold">{t('lifecycle.payments.nothingToPay')}</span>
          ) : (
            <>
              <span>
                {t('payments.balance')} <span className={overpaid ? 'text-red-600 dark:text-red-400 font-semibold' : state === 'written_off' ? 'text-orange-700 dark:text-orange-400 font-semibold' : fullyPaid ? 'text-green-700 dark:text-green-400 font-semibold' : 'font-semibold text-amber-700 dark:text-amber-400'}>
                  {overpaid ? t('payments.overpaidBy', { amount: formatMoney(-balanceDue, currency) })
                    : state === 'written_off' ? t('lifecycle.payments.writtenOff', { amount: formatMoney(writtenOff, currency) })
                    : fullyPaid ? t('payments.paidInFull') : formatMoney(balanceDue, currency)}
                </span>
              </span>
              {state === 'partially_paid' && <StatusBadge status="partially_paid" label={t('lifecycle.states.partially_paid')} />}
            </>
          )}
        </div>
      </div>

      {payments.length > 0 && (
        <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-sm">
          {payments.map(p => (
            <div key={p.id} className="flex items-center py-1 sm:py-2 gap-x-3 gap-y-0.5 flex-wrap">
              <span className="text-neutral-500 dark:text-neutral-400 w-24 shrink-0">{formatDate(p.date, lang)}</span>
              <span className="font-medium">{formatMoney(p.amount, currency)}</span>
              {p.kind === 'credit' && p.credit_note_id ? (
                <Link href={`/credit-notes/${p.credit_note_id}`} className="text-xs px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:underline shrink-0">
                  {p.note ? t('lifecycle.payments.creditNote', { number: p.note }) : t('lifecycle.payments.creditNotePlain')}
                </Link>
              ) : kindLabel[p.kind] && (
                <span className="text-xs px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-400 shrink-0">{kindLabel[p.kind]}</span>
              )}
              {p.method === 'cash' && (p.kind === 'payment' || p.kind === 'fee') && (
                <span className="text-xs px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300 shrink-0">{t('payments.cashBadge')}</span>
              )}
              {p.reference && <span className="text-xs text-neutral-500 dark:text-neutral-400 font-mono truncate min-w-0">{t('lifecycle.payments.referenceShort', { reference: p.reference })}</span>}
              {p.note && p.kind !== 'credit' && <span className="text-neutral-500 dark:text-neutral-400 flex-1 truncate min-w-0">{p.note}</span>}
              {heldBy(p) && (
                <span className="text-xs px-1.5 py-0.5 rounded bg-green-50 dark:bg-green-950 text-green-700 dark:text-green-300 shrink-0">{t('payments.bookedBadge', { id: heldBy(p)!.booking_id })}</span>
              )}
              {heldBy(p) ? (
                <span
                  role="img"
                  aria-label={t('payments.bookedRow', { amount: formatMoney(p.amount, currency), date: formatDate(p.date, lang), booking: bookingLabel(heldBy(p)!) })}
                  title={t('payments.bookedLocked')}
                  className="ml-auto h-11 w-11 -mr-2 sm:h-8 sm:w-8 sm:-mr-1 shrink-0 flex items-center justify-center text-neutral-400 dark:text-neutral-500"
                >
                  <Lock size={13} />
                </span>
              ) : pendingOf(p) ? (
                <span
                  role="img"
                  aria-label={t('payments.pendingRow', { amount: formatMoney(p.amount, currency), date: formatDate(p.date, lang) })}
                  title={t('lifecycle.errors.paymentPending')}
                  className="ml-auto h-11 w-11 -mr-2 sm:h-8 sm:w-8 sm:-mr-1 shrink-0 flex items-center justify-center text-neutral-400 dark:text-neutral-500"
                >
                  <Lock size={13} />
                </span>
              ) : !(moneyLock && p.kind === 'payment') && (
                <button
                  type="button"
                  onClick={() => setPendingRemove(p)}
                  aria-label={t('payments.removePayment', { amount: formatMoney(p.amount, currency), date: formatDate(p.date, lang) })}
                  className="ml-auto h-11 w-11 -mr-2 sm:h-8 sm:w-8 sm:-mr-1 shrink-0 flex items-center justify-center rounded-md text-neutral-500 dark:text-neutral-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {anyHeld && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('payments.bookedLocked')}</p>}
      {moneyLock && payments.some(p => p.kind === 'payment') && (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {t('records.deposits.paymentsLocked', { number: moneyLock.number })}{' '}
          <Link href={`/invoices/${moneyLock.id}`} className="underline underline-offset-2 hover:text-neutral-800 dark:hover:text-neutral-100">{t('deposits.history.openFinal')}</Link>
        </p>
      )}

      {(offerSkonto || offerBankFees || offerWriteoff || offerUncollectible) && (
        <div className="flex flex-wrap gap-2">
          {offerBankFees && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void settleRemaining('writeoff', t('payments.bankFeesNote'))}
              disabled={saving}
              title={t('payments.bankFeesHint', { amount: formatMoney(balanceDue, currency) })}
              className="text-xs"
            >
              {t('payments.bankFees', { amount: formatMoney(balanceDue, currency) })}
            </Button>
          )}
          {offerSkonto && (
            <Button type="button" variant="outline" onClick={() => void settleRemaining('skonto')} disabled={saving} className="text-xs">
              {t('payments.settleSkonto', { amount: formatMoney(balanceDue, currency) })}
            </Button>
          )}
          {offerWriteoff && (
            <Button type="button" variant="outline" onClick={() => void settleRemaining('writeoff')} disabled={saving} className="text-xs">
              {t('payments.writeOff', { amount: formatMoney(balanceDue, currency) })}
            </Button>
          )}
          {offerUncollectible && (
            <Button type="button" variant="outline" onClick={() => { setWriteOffInvalid(false); setWritingOff(true) }} disabled={saving} className="text-xs">
              {t('lifecycle.payments.writeOffOpen')}
            </Button>
          )}
        </div>
      )}

      {!fullyPaid && !number && (
        <p className="text-xs text-neutral-500 dark:text-neutral-400 pt-1">{t('payments.issueFirst')}</p>
      )}
      {!fullyPaid && canRecord && (
        <div className="space-y-2 pt-1">
          <div className="flex gap-2">
            <Input
              type="date"
              required
              max={today()}
              aria-label={t('payments.paymentDate')}
              value={payDate}
              onChange={e => { setPayDate(e.target.value); wrong.clear() }}
              className="flex-1 min-w-0"
              {...wrong.mark('date', early ? `${uid}-early${december ? ` ${uid}-december` : ''}` : december ? `${uid}-december` : undefined)}
            />
            <MoneyInput
              aria-label={t('payments.amount', { currency })}
              placeholder={t('payments.amount', { currency })}
              value={amount}
              onValueChange={v => { setAmount(v); wrong.clear() }}
              className="flex-1 min-w-0"
              {...wrong.mark('amount')}
            />
          </div>
          {wrong.why('date')}
          {wrong.why('amount')}
          {early && <p id={`${uid}-early`} className="text-xs text-neutral-500 dark:text-neutral-400">{t('payments.beforeInvoice', { date: formatDate(date, lang) })}</p>}
          {december && <p id={`${uid}-december`} className="text-xs text-neutral-500 dark:text-neutral-400">{t('payments.inDecember')}</p>}
          <div className="flex gap-2">
            <Select
              aria-label={t('payments.paymentMethod')}
              value={method}
              onChange={e => setMethod(e.target.value as PaymentMethod)}
              className="w-auto shrink-0"
            >
              <option value="bank">{t('payments.methodBank')}</option>
              <option value="cash">{t('payments.methodCash')}</option>
            </Select>
            <Input
              aria-label={t('lifecycle.payments.reference')}
              placeholder={t('lifecycle.payments.reference')}
              value={reference}
              maxLength={140}
              onChange={e => setReference(e.target.value)}
              className="flex-1 min-w-0"
            />
          </div>
          <div className="flex gap-2">
            <Input
              aria-label={t('payments.note')}
              placeholder={t('payments.note')}
              value={note}
              onChange={e => setNote(e.target.value)}
              className="flex-1 min-w-0"
            />
            <Button
              type="button"
              onClick={() => void addPayment()}
              disabled={saving}
              className="shrink-0"
            >
              <Plus size={13} />
              {saving ? t('common.saving') : t('payments.add')}
            </Button>
          </div>
        </div>
      )}

      {(bookamatConfigured || synced || unsettled.length > 0) && (
        <div className="space-y-1.5 pt-2 border-t border-neutral-100 dark:border-neutral-800">
          <div className="flex items-center justify-between gap-x-3 gap-y-1 flex-wrap">
            {synced ? (
              <span className="flex items-center gap-1.5 text-xs text-green-700 dark:text-green-400 min-w-0">
                <CheckCircle2 size={13} className="shrink-0" />
                <span className="break-words">{bookings.length ? t('books.sync.synced', { bookings: formatBookings(t, bookings) }) : t('payments.synced')}</span>
              </span>
            ) : bookamatConfigured && canSync ? (
              <button
                type="button"
                onClick={() => setBookamatPrompt(fullyPaid ? 'paid' : 'new')}
                disabled={!!bookamatBusy}
                className={`${linkBtn} -mx-2 font-medium`}
              >
                {bookamatBusy === 'sync' ? t('payments.syncing') : bookamat?.error ? t('books.sync.retry') : t('payments.syncTo')}
              </button>
            ) : bookamatConfigured ? (
              <span className="text-xs text-neutral-500 dark:text-neutral-400">{status === 'paid' ? t('books.errors.nothing_to_book') : t('payments.syncAvailableWhenPaid')}</span>
            ) : <span />}
            <span className="flex items-center gap-1 flex-wrap">
              {bookamatConfigured && synced && unbookedMoney && (
                <button type="button" onClick={() => setBookamatPrompt('new')} disabled={!!bookamatBusy} className={linkBtn}>
                  {t('books.sync.newMoney')}
                </button>
              )}
              {bookamatConfigured && bookings.length > 0 && (
                <button type="button" onClick={() => void attachAgain()} disabled={!!bookamatBusy} className={linkBtn}>
                  {bookamatBusy === 'attach' ? t('books.sync.attaching') : t('books.sync.attachAgain')}
                </button>
              )}
              {bookings.length > 0 && (
                <button type="button" onClick={() => setForget('booking')} disabled={!!bookamatBusy} className={`${linkBtn} hover:text-red-600 dark:hover:text-red-400`}>
                  {t('payments.forgetBooking')}
                </button>
              )}
              {unsettled.length > 0 && (
                <button type="button" onClick={() => setForget('unsettled')} disabled={!!bookamatBusy} className={`${linkBtn} hover:text-red-600 dark:hover:text-red-400`}>
                  {t('payments.discardUnsettled')}
                </button>
              )}
            </span>
          </div>
          {bookamat?.error && (
            <p role="status" className="text-xs text-red-600 dark:text-red-400 break-words">{t('books.sync.lastError', { error: bookamat.error })}</p>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!overpay}
        title={t('books.fees.splitTitle')}
        description={overpay ? t('books.fees.splitDesc', { amount: formatMoney(overpay.amount, currency), excess: formatMoney(overpayExcess, currency), balance: formatMoney(Math.max(balanceDue, 0), currency) }) : undefined}
        confirmLabel={saving ? t('common.saving') : t('books.fees.record')}
        busy={saving}
        onConfirm={() => void confirmOverpay()}
        onCancel={() => setOverpay(null)}
      >
        {overpay && (
          <fieldset className="space-y-2">
            <legend className="sr-only">{t('books.fees.splitTitle')}</legend>
            <label className="flex items-start gap-2 text-sm cursor-pointer">
              <input type="radio" name={`${uid}-overpay`} className="mt-1 shrink-0" checked={overpay.choice === 'fee'} onChange={() => setOverpay({ ...overpay, choice: 'fee' })} />
              <span>
                {t('books.fees.splitFee', { balance: formatMoney(Math.max(balanceDue, 0), currency), excess: formatMoney(overpayExcess, currency) })}
                <span className="block text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">{t('books.fees.splitFeeHint')}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm cursor-pointer">
              <input type="radio" name={`${uid}-overpay`} className="mt-1 shrink-0" checked={overpay.choice === 'payment'} onChange={() => setOverpay({ ...overpay, choice: 'payment' })} />
              <span>{t('books.fees.splitOverpay', { amount: formatMoney(overpay.amount, currency) })}</span>
            </label>
          </fieldset>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={writingOff}
        title={t('lifecycle.payments.writeOffTitle', { amount: formatMoney(Math.max(balanceDue, 0), currency) })}
        description={t('lifecycle.payments.writeOffDesc')}
        confirmLabel={saving ? t('common.saving') : t('lifecycle.payments.writeOffConfirm')}
        destructive
        busy={saving}
        onConfirm={() => void writeOffUncollectible()}
        onCancel={() => setWritingOff(false)}
      >
        <div className="space-y-1">
          <label htmlFor={`${uid}-writeoff-reason`} className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t('lifecycle.payments.writeOffReason')}</label>
          <Input
            id={`${uid}-writeoff-reason`}
            value={writeOffReason}
            maxLength={200}
            placeholder={t('lifecycle.payments.writeOffReasonPlaceholder')}
            aria-invalid={writeOffInvalid || undefined}
            aria-describedby={writeOffInvalid ? `${uid}-writeoff-error` : undefined}
            onChange={e => { setWriteOffReason(e.target.value); setWriteOffInvalid(false) }}
          />
          {writeOffInvalid && <p id={`${uid}-writeoff-error`} role="alert" className="text-xs text-red-600 dark:text-red-400">{t('lifecycle.payments.writeOffReasonRequired')}</p>}
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={!!pendingRemove}
        title={t('payments.removeTitle')}
        description={pendingRemove ? t('payments.removeDesc', { amount: formatMoney(pendingRemove.amount, currency), date: formatDate(pendingRemove.date, lang) }) : undefined}
        confirmLabel={removing ? t('common.removing') : t('common.remove')}
        destructive
        busy={removing}
        onConfirm={() => { if (pendingRemove) void removePayment(pendingRemove.id) }}
        onCancel={() => setPendingRemove(null)}
      />

      <BookamatForgetDialog
        mode={forget}
        documentId={documentId}
        bookings={bookings}
        unsettled={unsettled}
        currency={currency}
        onClose={() => setForget(null)}
        onDone={forgotten}
      />

      <ConfirmDialog
        open={bookamatPrompt !== null}
        title={t('payments.syncTitle')}
        description={t(bookamatPrompt === 'paid' ? 'payments.syncDesc' : bookamatPrompt === 'part' ? 'payments.syncPartDesc' : 'payments.syncNewDesc')}
        confirmLabel={bookamatBusy === 'sync' ? t('payments.syncing') : t('payments.syncButton')}
        cancelLabel={t('common.skip')}
        busy={bookamatBusy === 'sync'}
        onConfirm={() => void syncToBookamat()}
        onCancel={() => setBookamatPrompt(null)}
      />

      <BookamatDuplicateDialog
        open={!!duplicates}
        candidates={duplicates ?? []}
        busy={bookamatBusy === 'sync' ? 'sync' : adopting}
        onAdopt={c => void adoptBooking(c)}
        onBookAnyway={bookAnyway}
        onCancel={closeDuplicates}
      />
    </div>
  )
}
