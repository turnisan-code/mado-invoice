'use client'

// D23: „Belege ablegen“ on „Kontoauszug“ → Ausgaben: several PDFs or photos (JPEG, PNG; Job 2) at
// once, dragged here or chosen. Each goes into the private bucket's inbox, then the drop route reads
// it and attaches it to the debit it belongs to (lib/expenses/receipt-drop.ts), two at a time; one
// whose line changed meanwhile is sent once more. What is not attached is listed with why and the
// debits it may belong to („Zu …“, „Verwerfen“); several invoices of one debit are said as its
// parts. Files an earlier visit left in the inbox are listed again („Erneut zuordnen“) — and,
// without the reader or the switch-over date, still listed to discard; so is a Beleg removed from
// its line. „Verwerfen“ asks first: what lies here may be the only copy. While they are being
// assigned, „N buchen“ waits (onRunning); the lines are read again after each run (onDone).
// `compact`: the strip at the top of „Braucht dich“ — one line, the long hint and the Amazon text as
// its titles.
import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { FileUp, Loader2, Paperclip, RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { createClient } from '@/lib/supabase/client'
import { useT } from '@/lib/i18n/client'
import { n, type DictKey, type TFn } from '@/lib/i18n'
import { apiErrorMessage } from '@/lib/api-errors'
import { dropFiles, inboxName, inboxPath, inboxPdfs, partsOf, INBOX_PAGE, type DropOpen, type DropResponse } from '@/lib/expenses/drop-match'
import { DROP_MAX_FILES } from '@/lib/expenses/limits'
import { prepareReceiptFile } from '@/lib/expenses/receipt-image'

// `n`: how often the inbox changed on this visit: a Beleg removed from its line (`lineId`: the last
// one's), or the phone's photos attached by themselves (null)
export type InboxChanges = { n: number; lineId: string | null }

interface Props {
  // Whether Claude can read PDFs and photos (ANTHROPIC_API_KEY): without it nothing is dropped — what
  // is in the inbox is still listed, to discard (D23 review)
  reader: boolean
  // The switch-over date: without it nothing is matched (the drop route's 409)
  switchFrom: string | null
  // A booking runs, or the phone's photos are attached: nothing is dropped meanwhile
  disabled: boolean
  // Open Amazon debits Claude is asked about only once their Beleg is there (lib/expenses/ai-page.ts)
  amazonWaiting: number
  onRunning: (on: boolean) => void
  // The lines read again; `attached`: the debits a PDF was attached to (asked about again, D23)
  onDone: (attached: string[]) => Promise<void>
  // Counts up when a Beleg was removed from a line or photos went to theirs: the inbox is listed
  // again, and no result here says any more that a file is attached to the line it was removed from
  inboxChanges: InboxChanges
  // The strip at the top of „Braucht dich“: one line instead of the box (the variants without the
  // reader or the switch-over date stay as they are)
  compact?: boolean
  // Its title's level: 4 under the group head „Braucht dich“ (an h3), else 3
  level?: 3 | 4
}

// Requests at a time (each a read of up to a minute)
const DROPS_AT_ONCE = 2
// The drop route's refusals the page shows in its words (D24: the storage failing the PDF too)
const OWN_CODES = new Set(['no_switch', 'receipt_gone', 'not_candidate', 'has_receipt', 'not_attachable', 'reader_missing', 'receipt_load_failed'])
const BUCKET = 'receipts'

type Item = {
  key: string
  name: string
  path: string | null                       // in the inbox once uploaded
  busy: boolean
  result: DropResponse | null
  error: string | null
  refused?: 'not_pdf' | 'too_large'          // not taken by the page
}

// The PDFs in the inbox, oldest first, its reads (sidecars) left out — page by page (D23 review);
// null unread
const inboxPaths = (): Promise<string[] | null> => inboxPdfs(async offset => {
  const { data, error } = await createClient().storage.from(BUCKET).list('inbox', { limit: INBOX_PAGE, offset, sortBy: { column: 'created_at', order: 'asc' } })
  return error ? null : data ?? []
})

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('')

// Why a PDF was not attached, as the result list says it
const REASON_KEY: Partial<Record<DropOpen['reason'], DictKey>> = {
  no_match: 'expenses.drop.reason.noMatch',
  ambiguous: 'expenses.drop.reason.ambiguous',
  amount: 'expenses.drop.reason.amount',
  only_amount: 'expenses.drop.reason.onlyAmount',
  credit_note: 'expenses.drop.reason.creditNote',
  not_invoice: 'expenses.drop.reason.notInvoice',
  unreadable: 'expenses.drop.reason.unreadable',
  not_pdf: 'expenses.drop.reason.notPdf',
  too_large: 'expenses.drop.reason.tooLarge',
  image_too_large: 'expenses.drop.reason.imageTooLarge',
  pages: 'expenses.drop.reason.pages',
  changed: 'expenses.drop.reason.changed',
  removed: 'expenses.drop.reason.removed',
}
// The answers sent again on the owner's „Erneut zuordnen“ (the read is kept: nothing read twice);
// D23 review: 'taken' too — once the line's Beleg is removed, its booking failed or it is open again
const RETRY = new Set<DropOpen['reason']>(['changed', 'booking', 'unreadable', 'taken'])

function reasonText(t: TFn, r: DropOpen): string {
  const key = REASON_KEY[r.reason]
  if (key) return t(key)
  if (r.reason === 'duplicate') return t('expenses.drop.reason.duplicate', { line: r.line ?? '' })
  if (r.reason === 'booking') return t('expenses.drop.reason.booking', { line: r.line ?? '' })
  if (r.reason === 'not_bookable') return t('expenses.drop.reason.notBookable', { reason: r.text ?? '' })
  const taken = r.taken
  if (!taken) return t('expenses.drop.reason.noMatch')
  if (taken.state === 'pending') return t('expenses.drop.reason.booking', { line: taken.label })
  return t(taken.state === 'has_receipt' ? 'expenses.drop.reason.taken.hasReceipt' : taken.state === 'booked' ? 'expenses.drop.reason.taken.booked' : 'expenses.drop.reason.taken.skipped', { line: taken.label })
}

async function failText(t: TFn, res: Response | null): Promise<string> {
  if (!res) return t('messages.network')
  const body = await res.json().catch(() => ({})) as { error?: unknown; code?: unknown }
  if (typeof body.error === 'string' && body.error && typeof body.code === 'string' && OWN_CODES.has(body.code)) return body.error
  return apiErrorMessage(t, body)
}

export default function ReceiptDrop({ reader, switchFrom, disabled, amazonWaiting, onRunning, onDone, inboxChanges, compact = false, level = 3 }: Props) {
  const { t } = useT()
  const [items, setItems] = useState<Item[]>([])
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [running, setRunning] = useState(false)
  const [over, setOver] = useState(false)
  // The inbox's PDFs (paths), as last listed
  const [inbox, setInbox] = useState<string[]>([])
  // The file „Verwerfen“ asks about
  const [discarding, setDiscarding] = useState<{ path: string; name: string; key?: string } | null>(null)
  const runningRef = useRef(false)

  const update = (key: string, patch: Partial<Item>) => setItems(list => list.map(i => (i.key === key ? { ...i, ...patch } : i)))

  // The inbox, its reads (sidecars) left out: on mount, after each run and once a Beleg came back
  const listInbox = useCallback(async () => {
    const paths = await inboxPaths()
    if (paths) setInbox(paths)
  }, [])
  // D23 review: listed whatever the reader and the switch-over date — what was left there can
  // always be discarded
  useEffect(() => {
    let live = true
    void inboxPaths().then(paths => {
      setItems(list => list.filter(i => !(i.result?.status === 'attached' && i.result.line_id === inboxChanges.lineId)))
      if (live && paths) setInbox(paths)
    })
    return () => { live = false }
  }, [inboxChanges])

  // One PDF to the drop route; an answer of a line changed meanwhile is asked once more
  type Posted = { result: DropResponse } | { error: string }
  async function post(body: Record<string, unknown>): Promise<Posted> {
    const once = async (): Promise<Posted> => {
      const res = await fetch('/api/bank-lines/drop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
      if (!res?.ok) return { error: await failText(t, res) }
      const result = await res.json().catch(() => null) as DropResponse | null
      return result ? { result } : { error: t('messages.network') }
    }
    const first = await once()
    return 'result' in first && first.result.status === 'open' && first.result.reason === 'changed' ? once() : first
  }

  // The item's PDF sent; the line it was attached to, if any
  async function send(key: string, body: Record<string, unknown>): Promise<string | null> {
    update(key, { busy: true, error: null })
    const out = await post(body)
    if ('error' in out) {
      update(key, { busy: false, error: out.error })
      return null
    }
    if (out.result.status === 'discarded') {
      setItems(list => list.filter(i => i.key !== key))
      return null
    }
    update(key, { busy: false, result: out.result })
    return out.result.status === 'attached' ? out.result.line_id : null
  }

  // Jobs two at a time, „N buchen“ waiting; then the inbox listed and the lines read again
  async function inTurn(jobs: { go: () => Promise<string | null> }[]) {
    if (!jobs.length || runningRef.current) return
    runningRef.current = true
    setRunning(true)
    onRunning(true)
    setProgress({ done: 0, total: jobs.length })
    const queue = [...jobs]
    const attached: string[] = []
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const id = await job.go().catch(() => null)
        if (id) attached.push(id)
        setProgress(p => (p ? { ...p, done: p.done + 1 } : p))
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(DROPS_AT_ONCE, jobs.length) }, worker))
      await listInbox()
      await onDone(attached)
    } finally {
      runningRef.current = false
      setRunning(false)
      onRunning(false)
    }
  }

  // Dropped or chosen: PDFs up to 10 MB and photos, at most 30; each uploaded under a name of its
  // own (a photo too large for the reader made smaller first), then sent
  async function take(files: File[]) {
    if (disabled || runningRef.current || !files.length) return
    const { take: taken, refused, tooMany } = dropFiles(files)
    if (tooMany) {
      toast.error(t('expenses.drop.tooMany', { max: DROP_MAX_FILES }))
      return
    }
    const fresh: Item[] = [
      ...taken.map(f => ({ key: randomHex(8), name: f.name, path: null, busy: true, result: null, error: null })),
      ...refused.map(r => ({ key: randomHex(8), name: r.name, path: null, busy: false, result: null, error: null, refused: r.reason })),
    ]
    setItems(list => [...fresh, ...list])
    const bucket = createClient().storage.from(BUCKET)
    await inTurn(taken.map((picked, k) => ({
      go: async () => {
        const key = fresh[k].key
        const { file, failed } = await prepareReceiptFile(picked)
        const path = inboxPath(file.name, randomHex(8))
        const { error } = await bucket.upload(path, file, { upsert: false, contentType: file.type || 'application/pdf' })
        if (error) {
          update(key, { busy: false, error: t('expenses.receiptFailed', { error: error.message }) })
          return null
        }
        update(key, { path })
        if (failed) toast.warning(t('expenses.receiptShrinkFailed'), { id: 'receipt-shrink' })
        return send(key, { path, name: file.name })
      },
    })))
  }

  // „Zu …“, „Erneut zuordnen“: one item sent again
  const assign = (item: Item, lineId?: string) => {
    if (!item.path || disabled) return
    void inTurn([{ go: () => send(item.key, { path: item.path, name: item.name, ...(lineId ? { line_id: lineId } : {}) }) }])
  }
  // „Erneut zuordnen“ for the inbox: each PDF sent again (its read kept: no second read)
  const retryInbox = (paths: readonly string[]) => {
    if (disabled || runningRef.current) return
    const fresh = paths.map(path => ({ key: randomHex(8), name: inboxName(path), path, busy: true, result: null, error: null }))
    setItems(list => [...fresh, ...list])
    void inTurn(fresh.map(item => ({ go: () => send(item.key, { path: item.path }) })))
  }
  // „Verwerfen“, confirmed: the PDF and its read leave the inbox
  async function discard(path: string, key?: string) {
    if (key) update(key, { busy: true })
    const out = await post({ path, discard: true })
    if ('error' in out) {
      if (key) update(key, { busy: false, error: out.error })
      else toast.error(out.error)
      return
    }
    if (key) setItems(list => list.filter(i => i.key !== key))
    setInbox(list => list.filter(p => p !== path))
  }

  const parts = partsOf(items.map(i => i.result))
  // The inbox's PDFs this list does not show yet
  const shown = new Set(items.map(i => i.path))
  const leftovers = inbox.filter(p => !shown.has(p))
  const busy = disabled || running

  // The inbox's PDFs this list does not show: assigned again, or discarded (D23 review: discarded
  // also without the reader or the switch-over date)
  const leftoverList = leftovers.length > 0 && (
    <div className="space-y-2 border-t border-neutral-200 dark:border-neutral-700 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-medium">{t('expenses.drop.leftover', { count: leftovers.length })}</p>
        {reader && switchFrom && (
          <Button type="button" variant="outline" size="sm" disabled={busy} className="min-h-9" onClick={() => retryInbox(leftovers)}>
            <RotateCcw size={12} aria-hidden /> {t('expenses.drop.retryAll')}
          </Button>
        )}
      </div>
      <ul className="space-y-1">
        {leftovers.map(path => (
          <li key={path} className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 text-xs">
            <span className="break-all flex-1 min-w-0">{inboxName(path)}</span>
            <Button type="button" variant="ghost" size="sm" disabled={busy} className="min-h-9 self-start sm:self-auto" onClick={() => setDiscarding({ path, name: inboxName(path) })}>
              <Trash2 size={12} aria-hidden /> {t('expenses.drop.discard')}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )

  const discardDialog = (
    <ConfirmDialog
      open={!!discarding}
      title={t('expenses.drop.discardTitle')}
      description={discarding ? t('expenses.drop.discardText', { file: discarding.name }) : ''}
      confirmLabel={t('expenses.drop.discard')}
      destructive
      onConfirm={() => {
        if (discarding) void discard(discarding.path, discarding.key)
        setDiscarding(null)
      }}
      onCancel={() => setDiscarding(null)}
    />
  )

  const Title = level === 4 ? 'h4' : 'h3'
  const title = <Title className="text-sm font-medium">{t('expenses.drop.title')}</Title>
  if (!reader) {
    return leftoverList ? (
      <div className="rounded-lg border-2 border-dashed border-neutral-300 dark:border-neutral-600 p-4 space-y-1">
        {title}
        {leftoverList}
        {discardDialog}
      </div>
    ) : null
  }
  if (!switchFrom) {
    return (
      <div className="rounded-lg border-2 border-dashed border-neutral-300 dark:border-neutral-600 p-4 space-y-1">
        {title}
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {t('expenses.drop.noSwitch')} <Link href="/settings/rules" className="underline underline-offset-2">{t('statement.rulesLink')}</Link>
        </p>
        {leftoverList}
        {discardDialog}
      </div>
    )
  }

  // „Belege auswählen“ and the progress: in the box, or at the end of the strip's line (compact)
  const choose = (
    <label className={`inline-flex ${compact ? 'min-h-11 sm:min-h-9 ml-auto' : 'min-h-11'} items-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-700 px-3 text-sm font-medium focus-within:ring-3 focus-within:ring-ring/50 focus-within:border-ring ${busy ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800'}`}>
      <FileUp size={16} aria-hidden /> {t('expenses.drop.choose')}
      <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" className="sr-only" disabled={busy}
        onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void take(files) }} />
    </label>
  )
  const progressLine = (
    <p aria-live="polite" className="inline-flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400">
      {running && progress && <><Loader2 size={12} className="animate-spin" aria-hidden /> {t('expenses.drop.progress', { done: progress.done, total: progress.total })}</>}
    </p>
  )

  return (
    <div
      className={`rounded-lg border-2 border-dashed ${compact ? 'p-2 sm:px-3 space-y-2' : 'p-4 space-y-3'} transition-colors ${over ? 'border-blue-400 bg-blue-50/50 dark:border-blue-500 dark:bg-blue-950/20' : 'border-neutral-300 dark:border-neutral-600'}`}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = busy ? 'none' : 'copy'
        if (!over) setOver(true)
      }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={e => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setOver(false)
        void take(Array.from(e.dataTransfer.files))
      }}
    >
      {compact ? (
        // One line: 📎 „Belege ablegen“ — on a pointer device „PDFs oder Fotos hierher ziehen oder“ —
        // the progress and „Belege auswählen“ on the right; the hint as its tooltip (not the results'
        // under it)
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1" title={t('expenses.drop.hint')}>
          <Paperclip size={14} aria-hidden className="shrink-0 text-neutral-500 dark:text-neutral-400" />
          {title}
          <span className="hidden pointer-fine:inline text-xs text-neutral-500 dark:text-neutral-400">{t('expenses.drop.stripPointer')}</span>
          {progressLine}
          {choose}
        </div>
      ) : (
        <>
          <div className="space-y-1">
            {title}
            <p className="hidden pointer-fine:block text-xs text-neutral-500 dark:text-neutral-400">{t('expenses.drop.hint')}</p>
            <p className="pointer-fine:hidden text-xs text-neutral-500 dark:text-neutral-400">{t('expenses.drop.hintTouch')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {choose}
            {progressLine}
          </div>
        </>
      )}

      {amazonWaiting > 0 && (compact ? (
        <p className="text-xs text-neutral-500 dark:text-neutral-400" title={n(amazonWaiting, t('expenses.drop.amazonWaitsOne'), t('expenses.drop.amazonWaits', { count: amazonWaiting }))}>
          {n(amazonWaiting, t('expenses.drop.waitingOne'), t('expenses.drop.waitingOther', { count: amazonWaiting }))}
        </p>
      ) : (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          {n(amazonWaiting, t('expenses.drop.amazonWaitsOne'), t('expenses.drop.amazonWaits', { count: amazonWaiting }))}
        </p>
      ))}

      {items.length > 0 && (
        <ul className="space-y-2">
          {items.map((item, i) => {
            const r = item.result
            const part = parts.get(i)
            return (
              <li key={item.key} className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 text-xs">
                <span className="break-all font-medium">{item.name}</span>
                <span className="flex-1 min-w-0">
                  {item.busy && <Loader2 size={12} className="inline animate-spin text-neutral-400" aria-hidden />}
                  {!item.busy && item.refused && (
                    <span className="text-amber-700 dark:text-amber-400">{t(item.refused === 'not_pdf' ? 'expenses.drop.refusedNotPdf' : 'expenses.drop.reason.tooLarge')}</span>
                  )}
                  {!item.busy && item.error && <span className="text-red-600 dark:text-red-400">{t('expenses.drop.failed', { error: item.error })}</span>}
                  {!item.busy && r?.status === 'attached' && (
                    <span className="text-green-700 dark:text-green-400">
                      {t('expenses.drop.attached', { line: r.label })} · {t(r.on === 'order' ? 'expenses.drop.on.order' : r.on === 'invoice' ? 'expenses.drop.on.invoice' : 'expenses.drop.on.owner')}
                    </span>
                  )}
                  {!item.busy && r?.status === 'open' && (
                    <span className="text-amber-700 dark:text-amber-400">
                      {t('expenses.drop.open')} · {part ? t('expenses.drop.reason.parts', { line: part.label, count: part.count }) : reasonText(t, r)}
                    </span>
                  )}
                </span>
                {!item.busy && item.path && (r?.status === 'open' || item.error) && (
                  <span className="flex flex-wrap gap-2">
                    {r?.status === 'open' && r.suggestions.map(s => (
                      <Button key={s.lineId} type="button" variant="outline" size="sm" disabled={busy} className="whitespace-normal h-auto min-h-9 text-left"
                        onClick={() => assign(item, s.lineId)}>
                        {t('expenses.drop.assign', { line: s.label })}
                      </Button>
                    ))}
                    {(item.error || (r?.status === 'open' && RETRY.has(r.reason))) && (
                      <Button type="button" variant="outline" size="sm" disabled={busy} className="min-h-9" onClick={() => assign(item)}>
                        <RotateCcw size={12} aria-hidden /> {t('expenses.drop.retryAll')}
                      </Button>
                    )}
                    <Button type="button" variant="ghost" size="sm" disabled={busy} className="min-h-9" onClick={() => setDiscarding({ path: item.path!, name: item.name, key: item.key })}>
                      <Trash2 size={12} aria-hidden /> {t('expenses.drop.discard')}
                    </Button>
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {leftoverList}
      {discardDialog}
    </div>
  )
}
