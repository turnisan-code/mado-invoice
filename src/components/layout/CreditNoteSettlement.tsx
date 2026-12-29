'use client'

import { useEffect, useId, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Lock, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { useWrongField } from '@/components/ui/useWrongField'
import { Select } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { StatusBadge } from '@/components/lists/StatusBadge'
import { formatDate, formatMoney, roundCents, today } from '@/lib/utils/document'
import { tryIds } from '@/lib/utils/try-ids'
import { asksForDecember, creditNoteOpen, creditNoteSettled, paidBeforeInvoice, paymentDateIssue } from '@/lib/status'
import { apiErrorMessage, dbErrorMessage, requestErrorMessage } from '@/lib/api-errors'
import {
  BOOKING_COLUMNS, bookamatErrorMessage, bookamatState, bookingOfRow, duplicateCandidates, formatBookings, planBookings, requestBookamatAdopt,
  requestBookamatSync, unbookedPlan, type BookingRow,
} from '@/lib/bookamat-client'
import { loadMoneyLock } from '@/lib/deposits'
import { recordRefund, removedBefore, removePayment } from '@/lib/services/payments'
import { useT } from '@/lib/i18n/client'
import type { BookamatPending, Currency, PaymentMethod } from '@/types'
import type { BookingCandidate, BookingRef } from '@/lib/bookamat-search'
import { BookamatDuplicateDialog } from '@/components/bookamat/BookamatDuplicateDialog'
import { BookamatForgetDialog } from '@/components/bookamat/BookamatForgetDialog'

type Row = { id: string; date: string; amount: number }
type Refund = Row & { method: PaymentMethod; note: string | null; reference: string | null }

interface Props {
  creditNoteId: string
  issued: boolean
  /** The credit note's number once issued (the Bookamat sync needs it). */
  number?: string | null
  /** The credit note's own date. */
  issuedOn: string
  total: number
  currency: Currency
  /** The invoice the credit note corrects, with what is still open on it. */
  invoice: { id: string; number: string | null; open: number } | null
  /** 'credit' rows on the invoice that apply this credit note. */
  applied: Row[]
  refunds: Refund[]
  bookamatConfigured?: boolean
}

// How an issued credit note is settled: applied to the open balance of its invoice (automatic on
// issue) and/or paid back to the client. Refunds are money and reduce the VAT report's turnover
// in the period they were paid; each is booked in Bookamat from here once recorded (D2).
export default function CreditNoteSettlement({ creditNoteId, issued, number = null, issuedOn, total, currency, invoice, applied, refunds, bookamatConfigured = false }: Props) {
  const [date, setDate] = useState(today())
  const wrong = useWrongField<'date' | 'amount'>()
  const [amount, setAmount] = useState<number | null>(null)
  const [method, setMethod] = useState<PaymentMethod>('bank')
  const [reference, setReference] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [tries] = useState(tryIds)
  const [confirmOver, setConfirmOver] = useState(false)
  const [pendingRemove, setPendingRemove] = useState<Refund | null>(null)
  const router = useRouter()
  const supabase = createClient()
  const uid = useId()
  const { t, lang } = useT()

  const appliedSum = roundCents(applied.reduce((s, r) => s + r.amount, 0))
  const refundedSum = roundCents(refunds.reduce((s, r) => s + r.amount, 0))
  const open = creditNoteOpen(total, appliedSum, refundedSum)
  const settled = creditNoteSettled(total, appliedSum, refundedSum)
  const canApply = issued && !applied.length && !!invoice && invoice.open > 0.005 && open > 0.005
  const applyAmount = invoice ? roundCents(Math.min(open, invoice.open)) : 0
  const invoiceLabel = invoice?.number ?? t('common.draft')
  const december = asksForDecember(date, today())
  const early = paidBeforeInvoice(date, issuedOn)

  // The corrected invoice is an advance invoice an issued final invoice deducts with the money
  // received on it: refunds would change that money, so none is recorded or removed (MI022).
  const [moneyLock, setMoneyLock] = useState<{ invoiceId: string; id: string; number: string } | null>(null)
  const invoiceId = invoice?.id ?? null
  useEffect(() => {
    if (!issued || !invoiceId) return
    let current = true
    loadMoneyLock(createClient(), invoiceId)
      .then(lock => { if (current) setMoneyLock(lock && { invoiceId, ...lock }) })
      .catch(err => console.error('[CreditNoteSettlement] deduction lock not loaded:', err))
    return () => { current = false }
  }, [issued, invoiceId])
  const locked = moneyLock && moneyLock.invoiceId === invoiceId ? moneyLock : null

  // Bookamat books each refund once it is paid, on its own date.
  const [bookamat, setBookamat] = useState<{ error: string | null; bookings: BookingRow[]; pending: BookamatPending[] } | null>(null)
  // „Buchung vergessen“ on one of its bookings (after deleting it in Bookamat), or the attempts a
  // sync could not settle.
  const [forget, setForget] = useState<'booking' | 'unsettled' | null>(null)
  const [syncing, setSyncing] = useState(false)
  // Bookings Bookamat already has that may be this refund: the sync booked nothing ('external_duplicate').
  const [duplicates, setDuplicates] = useState<BookingCandidate[] | null>(null)
  const [acknowledged, setAcknowledged] = useState<BookingRef[]>([])
  const [adopting, setAdopting] = useState<string | null>(null)
  const syncable = issued && !!number && refunds.length > 0 && bookamatConfigured
  const [loads, setLoads] = useState(0)
  // Loaded with Bookamat set up or not: a booked refund stays locked (MI048), and „Buchung
  // vergessen“ must stay at hand.
  useEffect(() => {
    if (!issued || !number) return
    let current = true
    void createClient()
      .from('documents')
      .select(`bookamat_error, bookamat_pending, bookamat_bookings(${BOOKING_COLUMNS})`)
      .eq('id', creditNoteId)
      .maybeSingle()
      .then(({ data }) => {
        if (current && data) {
          setBookamat({
            error: data.bookamat_error ?? null,
            bookings: (data.bookamat_bookings ?? []) as BookingRow[],
            pending: Array.isArray(data.bookamat_pending) ? data.bookamat_pending as BookamatPending[] : [],
          })
        }
      })
    return () => { current = false }
  }, [issued, number, creditNoteId, refundedSum, loads])
  const refundRows = refunds.map(r => ({ id: r.id, date: r.date, amount: r.amount, kind: 'refund', method: r.method }))
  // What may exist in Bookamat without being recorded here; discarding them has to name it.
  const unsettled = (bookamat?.pending ?? []).map(p => p.booking_id
    ? t('books.sync.booking', { id: p.booking_id, year: p.year })
    : t('books.sync.pendingTitle', { title: p.title, year: p.year }))
  const syncState = bookamat && bookamatState({
    type: 'credit_note', number, status: 'sent', bookamat_error: bookamat.error, bookamat_bookings: bookamat.bookings, payments: refundRows,
    total: Math.max(0, roundCents(total - appliedSum)),
  })
  // As the sync books them: what the credit note did not credit to its invoice (bookableTotal).
  const unbooked = bookamat
    ? unbookedPlan(planBookings({ type: 'credit_note', total: Math.max(0, roundCents(total - appliedSum)), rows: refundRows }), bookamat.bookings)
    : []
  // The booking that locks a refund (D7, MI048); unknown until the bookings are loaded.
  const heldBy = (r: Refund) => (bookamat ? bookingOfRow({ ...r, kind: 'refund' }, bookamat.bookings) : null)
  // A refund whose booking a sync has not settled yet is locked as well (MI049).
  const pendingOf = (r: Refund) => (bookamat?.pending ?? []).some(e => e.payment_id === r.id)

  async function apply() {
    setSaving(true)
    try {
      const res = await fetch(`/api/credit-notes/${creditNoteId}/apply`, { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(apiErrorMessage(t, data, t('messages.api.apply_failed'))); return }
      toast.success(t('lifecycle.credit.applied', { amount: formatMoney(data.applied, currency), number: invoiceLabel }))
      router.refresh()
    } catch (err) {
      toast.error(requestErrorMessage(t, err))
    } finally {
      setSaving(false)
    }
  }

  // `acknowledge`: bookings in Bookamat the owner said are other money („trotzdem buchen“).
  async function syncToBookamat(acknowledge?: BookingRef[]) {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await requestBookamatSync(creditNoteId, { acknowledge })
      if (!res.ok) {
        const error = bookamatErrorMessage(t, res.payload)
        const found = duplicateCandidates(res.payload)
        if (found.length) setDuplicates(found)
        else {
          closeDuplicates()
          toast.error(t('books.sync.failed', { error }))
        }
        // What the attempt booked before it failed, and its open attempts, as they are now.
        setLoads(n => n + 1)
        return
      }
      closeDuplicates()
      const { created, bookings, pdf } = res.data
      setBookamat({ error: null, bookings, pending: [] })
      const made = formatBookings(t, created)
      if (!created.length) toast.info(t('books.sync.alreadySynced', { bookings: formatBookings(t, bookings) }))
      else if (pdf.error) toast.warning(t('books.sync.pdfNotAttached', { bookings: made, error: pdf.error }))
      else toast.success(t(pdf.attached ? 'books.sync.syncedWithPdf' : 'books.sync.syncedToast', { bookings: made }))
      router.refresh()
    } finally {
      setSyncing(false)
    }
  }

  // „Das ist diese Zahlung — übernehmen“: Mado records that booking and books nothing.
  async function adoptBooking(candidate: BookingCandidate) {
    setAdopting(`${candidate.year}:${candidate.bookingId}`)
    const res = await requestBookamatAdopt(creditNoteId, { year: candidate.year, bookingId: candidate.bookingId, paymentId: candidate.paymentId })
    setAdopting(null)
    if (!res.ok) {
      toast.error(bookamatErrorMessage(t, res.payload))
      return
    }
    closeDuplicates()
    setBookamat(b => ({ error: null, bookings: res.data.bookings, pending: b?.pending ?? [] }))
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

  async function addRefund(allowOver = false) {
    const issue = paymentDateIssue(date, today())
    if (issue) { wrong.say({ field: 'date', why: issue === 'required' ? 'lifecycle.payments.dateRequired' : 'lifecycle.payments.dateFuture' }); return }
    const amt = amount ?? 0
    if (amt <= 0) { wrong.say({ field: 'amount', why: 'payments.invalidAmount' }); return }
    wrong.clear()
    if (amt > open + 0.005 && !allowOver) { setConfirmOver(true); return }
    setConfirmOver(false)
    setSaving(true)
    try {
      const [row] = tries.give([{ date, amount: amt, method, reference: reference.trim() || null, note: note.trim() || null }], refunds)
      const { error } = await recordRefund(supabase, creditNoteId, row)
      if (error) { toast.error(dbErrorMessage(t, error)); return }
      tries.stored()
      toast.success(t('lifecycle.credit.refundRecorded'))
      setAmount(null)
      setReference('')
      setNote('')
      router.refresh()
    } catch (err) {
      toast.error(requestErrorMessage(t, err))
    } finally {
      setSaving(false)
    }
  }

  async function removeRefund(refund: Refund) {
    setSaving(true)
    try {
      const { error } = await removePayment(supabase, creditNoteId, refund.id, {
        reopen: false,
        removed: { amount: refund.amount, date: refund.date, kind: 'refund', method: refund.method },
      })
      if (error && !(await removedBefore(supabase, creditNoteId, error))) { toast.error(dbErrorMessage(t, error)); return }
      if (error) toast.info(t('payments.removedBefore'))
      setPendingRemove(null)
      router.refresh()
    } catch (err) {
      toast.error(requestErrorMessage(t, err))
    } finally {
      setSaving(false)
    }
  }

  const tag = 'text-xs px-1.5 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 shrink-0'

  return (
    <section aria-labelledby="credit-settlement" className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 sm:p-6 space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 id="credit-settlement" className="text-sm font-semibold text-neutral-700 dark:text-neutral-300">{t('lifecycle.credit.title')}</h2>
        {issued && (settled
          ? <StatusBadge status="settled" label={t('lifecycle.states.settled')} />
          : <span className="text-sm font-semibold text-amber-700 dark:text-amber-400">{t('lifecycle.credit.open', { amount: formatMoney(open, currency) })}</span>)}
      </div>

      {!issued ? (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('lifecycle.credit.notIssued')}</p>
      ) : (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {invoice ? t('lifecycle.credit.invoiceHint', { number: invoiceLabel }) : t('lifecycle.credit.standaloneHint')}
        </p>
      )}

      {(applied.length > 0 || refunds.length > 0) && (
        <div className="divide-y divide-neutral-100 dark:divide-neutral-800 text-sm">
          {applied.map(r => (
            <div key={r.id} className="flex items-center py-1 sm:py-2 gap-x-3 gap-y-0.5 flex-wrap">
              <span className="text-neutral-500 dark:text-neutral-400 w-24 shrink-0">{formatDate(r.date, lang)}</span>
              <span className="font-medium">{formatMoney(r.amount, currency)}</span>
              {invoice && <Link href={`/invoices/${invoice.id}`} className={`${tag} hover:underline`}>{t('lifecycle.credit.appliedTo', { number: invoiceLabel })}</Link>}
            </div>
          ))}
          {refunds.map(r => (
            <div key={r.id} className="flex items-center py-1 sm:py-2 gap-x-3 gap-y-0.5 flex-wrap">
              <span className="text-neutral-500 dark:text-neutral-400 w-24 shrink-0">{formatDate(r.date, lang)}</span>
              <span className="font-medium">{formatMoney(r.amount, currency)}</span>
              <span className={tag}>{t('lifecycle.credit.refund')}</span>
              {r.method === 'cash' && <span className="text-xs px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300 shrink-0">{t('payments.cashBadge')}</span>}
              {r.reference && <span className="text-xs text-neutral-500 dark:text-neutral-400 font-mono truncate min-w-0">{t('lifecycle.payments.referenceShort', { reference: r.reference })}</span>}
              {r.note && <span className="text-neutral-500 dark:text-neutral-400 flex-1 truncate min-w-0">{r.note}</span>}
              {heldBy(r) && (
                <span className="text-xs px-1.5 py-0.5 rounded bg-green-50 dark:bg-green-950 text-green-700 dark:text-green-300 shrink-0">{t('payments.bookedBadge', { id: heldBy(r)!.booking_id })}</span>
              )}
              {heldBy(r) ? (
                <span
                  role="img"
                  aria-label={t('payments.bookedRow', { amount: formatMoney(r.amount, currency), date: formatDate(r.date, lang), booking: t('books.sync.booking', { id: heldBy(r)!.booking_id, year: heldBy(r)!.year }) })}
                  title={t('payments.bookedLocked')}
                  className="ml-auto h-11 w-11 -mr-2 sm:h-8 sm:w-8 sm:-mr-1 shrink-0 flex items-center justify-center text-neutral-400 dark:text-neutral-500"
                >
                  <Lock size={13} />
                </span>
              ) : pendingOf(r) ? (
                <span
                  role="img"
                  aria-label={t('payments.pendingRow', { amount: formatMoney(r.amount, currency), date: formatDate(r.date, lang) })}
                  title={t('lifecycle.errors.paymentPending')}
                  className="ml-auto h-11 w-11 -mr-2 sm:h-8 sm:w-8 sm:-mr-1 shrink-0 flex items-center justify-center text-neutral-400 dark:text-neutral-500"
                >
                  <Lock size={13} />
                </span>
              ) : !locked && (
                <button
                  type="button"
                  onClick={() => setPendingRemove(r)}
                  aria-label={t('lifecycle.credit.removeRefund', { amount: formatMoney(r.amount, currency), date: formatDate(r.date, lang) })}
                  className="ml-auto h-11 w-11 -mr-2 sm:h-8 sm:w-8 sm:-mr-1 shrink-0 flex items-center justify-center rounded-md text-neutral-500 dark:text-neutral-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {locked && (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {t('records.deposits.refundsLocked', { number: locked.number, invoice: invoiceLabel })}{' '}
          <Link href={`/invoices/${locked.id}`} className="underline underline-offset-2 hover:text-neutral-800 dark:hover:text-neutral-100">{t('deposits.history.openFinal')}</Link>
        </p>
      )}

      {bookamat && refunds.some(r => !!heldBy(r)) && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('payments.bookedLocked')}</p>}

      {bookamat && syncState && (syncable || bookamat.bookings.length > 0 || unsettled.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          {syncState === 'synced' && bookamat.bookings.length > 0 && (
            <span className="text-neutral-500 dark:text-neutral-400">{t('books.sync.synced', { bookings: formatBookings(t, bookamat.bookings) })}</span>
          )}
          {bookamat.bookings.length > 0 && (
            <button
              type="button"
              onClick={() => setForget('booking')}
              disabled={syncing}
              className="px-2 py-2 -my-2 rounded-md text-neutral-500 dark:text-neutral-400 hover:text-red-600 dark:hover:text-red-400 transition-colors disabled:opacity-50"
            >
              {t('payments.forgetBooking')}
            </button>
          )}
          {unsettled.length > 0 && (
            <button
              type="button"
              onClick={() => setForget('unsettled')}
              disabled={syncing}
              className="px-2 py-2 -my-2 rounded-md text-neutral-500 dark:text-neutral-400 hover:text-red-600 dark:hover:text-red-400 transition-colors disabled:opacity-50"
            >
              {t('payments.discardUnsettled')}
            </button>
          )}
          {syncable && syncState === 'failed' && bookamat.error && (
            <span role="alert" className="text-red-600 dark:text-red-400 min-w-0 break-words">{t('books.sync.lastError', { error: bookamat.error })}</span>
          )}
          {syncable && syncState !== 'none' && (syncState !== 'synced' || unbooked.length > 0) && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void syncToBookamat()}
              disabled={syncing}
              className="text-xs"
            >
              <RefreshCw size={12} className={syncing ? 'animate-spin' : undefined} aria-hidden="true" />
              {syncing ? t('messages.creditBookamat.syncing')
                : syncState === 'synced' ? t('messages.creditBookamat.syncNew')
                : syncState === 'failed' ? t('books.sync.retry')
                : t('messages.creditBookamat.sync')}
            </Button>
          )}
          {syncable && syncState === 'unsynced' && <span className="text-neutral-500 dark:text-neutral-400">{t('messages.creditBookamat.hint')}</span>}
        </div>
      )}

      {canApply && (
        <Button
          type="button"
          variant="outline"
          onClick={() => void apply()}
          disabled={saving}
          className="text-xs"
        >
          {saving ? t('lifecycle.credit.applying') : t('lifecycle.credit.applyTo', { amount: formatMoney(applyAmount, currency), number: invoiceLabel })}
        </Button>
      )}

      {issued && !settled && !locked && (
        <div className="space-y-2 pt-1">
          <div className="flex gap-2">
            <Input
              type="date"
              required
              max={today()}
              aria-label={t('lifecycle.credit.refundDate')}
              value={date}
              onChange={e => { setDate(e.target.value); wrong.clear() }}
              className="flex-1 min-w-0"
              {...wrong.mark('date', early ? `${uid}-early${december ? ` ${uid}-december` : ''}` : december ? `${uid}-december` : undefined)}
            />
            <MoneyInput
              aria-label={t('lifecycle.credit.refundAmount', { currency })}
              placeholder={t('lifecycle.credit.refundAmount', { currency })}
              value={amount}
              onValueChange={v => { setAmount(v); wrong.clear() }}
              className="flex-1 min-w-0"
              {...wrong.mark('amount')}
            />
          </div>
          {wrong.why('date')}
          {wrong.why('amount')}
          {early && <p id={`${uid}-early`} className="text-xs text-neutral-500 dark:text-neutral-400">{t('lifecycle.credit.refundBefore', { date: formatDate(issuedOn, lang) })}</p>}
          {december && <p id={`${uid}-december`} className="text-xs text-neutral-500 dark:text-neutral-400">{t('lifecycle.credit.refundInDecember')}</p>}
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
            <Button type="button" onClick={() => void addRefund()} disabled={saving} className="shrink-0">
              <Plus size={13} />
              {saving ? t('common.saving') : t('lifecycle.credit.recordRefund')}
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmOver}
        title={t('lifecycle.credit.overRefundTitle')}
        description={t('lifecycle.credit.overRefundDesc', { amount: formatMoney(amount ?? 0, currency), open: formatMoney(open, currency) })}
        confirmLabel={t('payments.recordAnyway')}
        busy={saving}
        onConfirm={() => void addRefund(true)}
        onCancel={() => setConfirmOver(false)}
      />

      <ConfirmDialog
        open={!!pendingRemove}
        title={t('lifecycle.credit.removeRefundTitle')}
        description={pendingRemove ? t('lifecycle.credit.removeRefundDesc', { amount: formatMoney(pendingRemove.amount, currency), date: formatDate(pendingRemove.date, lang) }) : undefined}
        confirmLabel={saving ? t('common.removing') : t('common.remove')}
        destructive
        busy={saving}
        onConfirm={() => { if (pendingRemove) void removeRefund(pendingRemove) }}
        onCancel={() => setPendingRemove(null)}
      />

      <BookamatDuplicateDialog
        open={!!duplicates}
        candidates={duplicates ?? []}
        busy={syncing ? 'sync' : adopting}
        refund
        onAdopt={c => void adoptBooking(c)}
        onBookAnyway={bookAnyway}
        onCancel={closeDuplicates}
      />

      <BookamatForgetDialog
        mode={forget}
        documentId={creditNoteId}
        bookings={bookamat?.bookings ?? []}
        unsettled={unsettled}
        currency={currency}
        onClose={() => setForget(null)}
        onDone={() => { setForget(null); setLoads(n => n + 1); router.refresh() }}
      />
    </section>
  )
}
