'use client'

// „Belege“ (Job 2): card receipts photographed on the phone. A photo is uploaded and read, the owner
// says who was there and taps „Passt“, and once the statement has the debit the photo goes to it by
// itself. The photos stand in two lists (lib/expenses/receipt-list.ts); one opens as its form
// (ReceiptSheet.tsx).
//
// What was entered is never dropped: closing the form, putting the phone away or leaving the page saves
// a draft, and what could not be saved stays in this tab (saves.ts) and is said. Nothing is matched or
// attached while a form is open, and nothing is booked here.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { Camera, ChevronRight, Loader2, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { reasonText } from '@/components/bank/drop-text'
import { Button, buttonVariants } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import { CARD_PHOTO_NAME, inboxPath, randomHex } from '@/lib/expenses/drop-match'
import { setExpenseOwner, type ExpenseOwner } from '@/lib/expenses/owner'
import type { MatchAnswer } from '@/lib/expenses/photo-match'
import { entryOf, type InboxPhoto } from '@/lib/expenses/receipt-data'
import { putAway, sameEntry, startForm, toEntry, withReading, type EntryBody, type FormState } from '@/lib/expenses/receipt-form'
import { groupReceipts, type ListRow } from '@/lib/expenses/receipt-list'
import type { Failed } from '@/lib/expenses/receipt-queue'
import type { ReceiptEntry } from '@/types'
import { neverRead, pageItems } from './page-items'
import ReceiptSheet from './ReceiptSheet'
import { attach, device, listInbox, matchReceipts, photos, reads, session, speak, type Inbox } from './requests'
import { isDone, isFailed, type LocalPhoto, type Saved } from './saves'
import { differing, receiptLine } from './words'

type Sheet = {
  path: string
  item: InboxPhoto | null         // as last listed: it may leave the list while its form is open
  form: FormState
  conflict: { mine: EntryBody; theirs: ReceiptEntry } | null
}

const QUIET = 'text-sm text-neutral-600 dark:text-neutral-400'
const WARN = 'text-sm text-amber-700 dark:text-amber-400'
const CARD = 'divide-y divide-neutral-100 overflow-hidden rounded-xl border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-700 dark:bg-neutral-900'
const ROW = 'flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left'

export default function ReceiptsPage({ owner }: { owner: ExpenseOwner }) {
  const { t, lang } = useT()
  // The owner's own UID on a receipt is none of the seller's
  setExpenseOwner(owner)
  const { local } = useSyncExternalStore(device.subscribe, device.now, device.onServer)
  const [data, setData] = useState<Inbox | null>(null)
  const [failed, setFailed] = useState<Failed | null>(null)
  const [signedOut, setSignedOut] = useState(false)
  const [match, setMatch] = useState<MatchAnswer | null>(null)
  const [sheet, setSheet] = useState<Sheet | null>(null)
  // The photos being saved or attached: only their own form waits
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const loads = useRef(0)
  const alive = useRef(true)
  // Pairs attached or tried on this visit: one that did not go is tried again on the next
  const tried = useRef(new Set<string>())
  const attaching = useRef<Promise<void>>(Promise.resolve())
  const openPath = useRef<string | null>(null)

  const { list, gone } = pageItems(data?.items ?? [], local, reads.state, photos.dropped)
  const groups = groupReceipts(list, match, data?.newest_booked_on ?? null, data?.reader ?? true)
  const rows = [...groups.check, ...groups.waiting]

  const words = (f: Failed) => (f === 'auth' ? t('messages.api.unauthorized') : f === 'offline' ? t('messages.network') : f.error || t('messages.generic'))
  // What kept a photo from being read, where that says nothing of the photo
  const notRead = (path: string) => { const r = reads.state(path); return isFailed(r) ? words(r) : null }
  const works = (path: string, on: boolean) => setBusy(s => new Set(on ? [...s, path] : [...s].filter(p => p !== path)))
  const say = (f: Failed) => {
    if (f === 'auth') setSignedOut(true)
    toast.error(words(f), { id: 'receipts' })
  }

  // ─── Loading ───

  const load = useCallback(async (first = false) => {
    const mine = ++loads.current
    const out = await listInbox()
    if (mine !== loads.current || !alive.current) return
    if (isFailed(out)) {
      if (out === 'auth') setSignedOut(true)
      setFailed(out)
      return
    }
    setFailed(null)
    setData(out)
    if (!out.reader) return
    // One after another, each once; one whose answer never came once more
    for (const p of out.items) {
      if (!neverRead(p) || photos.dropped(p.path)) continue
      const state = reads.state(p.path)
      if (state === 'offline' || state === 'auth') reads.wake(p.path)
      else reads.ask(p.path, first && isFailed(state))
    }
  }, [])

  useEffect(() => { speak(t) }, [t])
  useEffect(() => {
    alive.current = true
    const wake = (first = false) => {
      void session().then(s => {
        if (!alive.current || s === 'offline') return
        setSignedOut(s === 'auth')
        if (s === 'ok') photos.wake()
      })
      void load(first)
    }
    const onVisible = () => { if (document.visibilityState === 'visible') wake() }
    const onOnline = () => wake()
    wake(true)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    return () => {
      alive.current = false
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
    }
  }, [load])

  // A reading that found the session over, as any other request
  const expired = rows.some(r => reads.state(r.path) === 'auth')
  useEffect(() => { if (expired) setSignedOut(true) }, [expired])

  // Closing the tab now would lose a photo or an entry: the browser asks
  const holds = local.some(l => l.upload !== 'ok' || l.unsent)
  useEffect(() => {
    if (!holds) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [holds])

  // ─── Matching ───

  const still = local.some(l => l.saving) || rows.some(r => r.local === 'uploading' || r.local === 'reading')
  const matching = !!data?.switch_from && !sheet && !still && list.some(l => l.item && !l.item.line && !l.item.load_failed)
  useEffect(() => {
    if (!matching || !data) return
    let live = true
    const go = async () => {
      if (!live) return
      const answer = await matchReceipts()
      if (!answer || !live) return
      setMatch(answer)
      const went: string[] = []
      for (const { path, lineId } of answer.pairs) {
        // An entry only this device has would stay behind
        if (!live || openPath.current || !data.reader) break
        if (tried.current.has(`${path} ${lineId}`) || photos.dropped(path) || photos.find(path)?.unsent) continue
        tried.current.add(`${path} ${lineId}`)
        const out = await attach(path, lineId, true)
        if (!isFailed(out) && out.status === 'attached') went.push(out.label)
      }
      if (!went.length || !alive.current) return
      toast.success(went.length === 1 ? t('receipts.state.attached', { line: went[0] }) : t('expenses.phone.attached', { count: went.length }))
      await load()
    }
    attaching.current = attaching.current.then(go)
    return () => { live = false }
  }, [matching, data, load, t])

  // ─── The form ───

  const now = sheet && (photos.find(sheet.path)?.path ?? sheet.path)
  const openRow = rows.find(r => r.path === now) ?? null
  const openLocal: LocalPhoto | null = now ? photos.find(now) : null
  const item = openRow?.item ?? sheet?.item ?? null
  const stored = item ? entryOf(item) : null

  // The reading came while the form is open: „Passt“ waits a second from now
  const came = !!sheet && sheet.form.seenAt == null && !!item && !!(item.read || item.photo)
  useEffect(() => {
    if (!came || !item) return
    setSheet(s => s && { ...s, item, form: withReading(s.form, item, Date.now()) })
  }, [came, item])

  function open(path: string, photo: InboxPhoto | null) {
    const unsent = photos.find(path)?.unsent
    const form = startForm(photo, Date.now(), unsent?.entry)
    openPath.current = path
    setSheet({ path, item: photo, form: unsent ? { ...form, baseAt: unsent.base } : form, conflict: null })
  }
  function close() {
    openPath.current = null
    setSheet(null)
  }

  // How a save ended that nobody waits for; what is not saved is said in the list
  const heard = (out: Saved) => {
    if (!alive.current) return
    if (out === 'booked') toast.error(t('receipts.notSaved.booked'), { id: 'receipts' })
    if (out === 'auth') setSignedOut(true)
    if (out === 'gone' || (isDone(out) && (out.lineId || out.path))) void load()
  }

  // An entry still on its way, or sent in vain, counts as saved: a draft never goes after a „Passt“
  const onWay = openLocal?.unsent && (openLocal.saving || openLocal.failed) ? openLocal.unsent.entry : null
  const left = sheet ? putAway(sheet.form, onWay ?? stored) : {}

  // Put away without „Passt“: a draft; a change to a confirmed entry only stays on this device
  function away(keepalive = false) {
    if (!sheet || !now || photos.dropped(now)) return
    const { form } = sheet
    const { send, keep } = left
    if (send) void photos.save(now, send, { base: form.baseAt, sha256: item?.sha256, keepalive }).then(heard)
    else if (keep) photos.keep(now, keep, form.baseAt)
    else if (!onWay) photos.keep(now, null)
  }
  const leave = useRef(away)
  const shown = useRef(sheet)
  useEffect(() => { leave.current = away; shown.current = sheet })
  useEffect(() => {
    const onHide = () => leave.current(true)
    const onHidden = () => { if (document.visibilityState === 'hidden') onHide() }
    document.addEventListener('visibilitychange', onHidden)
    window.addEventListener('pagehide', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      window.removeEventListener('pagehide', onHide)
      onHide()
    }
  }, [])

  async function save(entry: EntryBody, base: string | null) {
    if (!sheet || !now) return
    const { path } = sheet
    works(path, true)
    const out = await photos.save(now, entry, { base, sha256: item?.sha256 })
    if (!alive.current) return
    works(path, false)
    // The form was closed meanwhile: the list says the rest
    if (openPath.current !== path) return heard(out)
    if (isDone(out)) {
      if (out.lineId) toast.success(t('expenses.phone.attached', { count: 1 }))
      // Typed or read while it was on its way: that waits for „Passt“ again
      const form = shown.current?.form
      if (!form || sameEntry(toEntry(form, true), entry)) close()
      else setSheet(s => s && { ...s, conflict: null })
      if (out.lineId || out.path) void load()
    } else if (isFailed(out)) {
      // A photo that did not go up says so in the form, with „Erneut versuchen“
      if (isFailed(photos.find(path)?.upload)) setSignedOut(s => s || out === 'auth')
      else say(out)
    } else if (typeof out === 'object') {
      const { current } = out
      if (current) setSheet(s => s && { ...s, conflict: { mine: entry, theirs: current } })
      else say({ error: '' })
    } else if (out === 'booked') {
      toast.error(t('receipts.notSaved.booked'), { id: 'receipts' })
      close()
      void load()
    } else {
      toast.error(t(out === 'gone' ? 'receipts.gone' : `receipts.notSaved.${out}`), { id: 'receipts' })
      if (out === 'gone') void load()
    }
  }

  function decide(mine: boolean) {
    if (!sheet?.conflict || !now) return
    const { conflict } = sheet
    if (mine) return void save(conflict.mine, conflict.theirs.at)
    photos.keep(now, null)
    const sha256 = item?.sha256 ?? openLocal?.sha256 ?? ''
    const theirs = item && { ...item, sha256: item.sha256 ?? sha256, data: { v: 1 as const, sha256, not_lines: item.data?.not_lines ?? [], entry: conflict.theirs } }
    setSheet({ ...sheet, item: theirs, conflict: null, form: startForm(theirs, Date.now()) })
    void load()
  }

  async function discard(path: string) {
    close()
    const out = await photos.drop(path)
    if (out !== 'ok' && alive.current) say(out)
  }

  // „Zeile wählen“: what was entered goes first
  async function pick(lineId: string) {
    if (!sheet || !now) return
    const { form, path } = sheet
    works(path, true)
    const send = left.send ?? onWay
    const saved: Saved | null = send ? await photos.save(now, send, { base: left.send ? form.baseAt : openLocal!.unsent!.base, sha256: item?.sha256 }) : null
    if (saved && !isDone(saved)) {
      if (!alive.current) return
      works(path, false)
      if (isFailed(saved)) say(saved)
      else toast.error(t(typeof saved === 'object' ? 'receipts.conflict.title' : saved === 'gone' ? 'receipts.gone' : `receipts.notSaved.${saved}`), { id: 'receipts' })
      return
    }
    // A change that was typed back is none, as when the form is put away
    if (!send) photos.keep(now, null)
    const out = await attach(saved?.path ?? now, lineId, false)
    if (!alive.current) return
    works(path, false)
    if (isFailed(out)) say(out)
    else if (out.status === 'attached') {
      toast.success(t('receipts.state.attached', { line: out.label }))
      // Another photo's form may be open by now
      if (openPath.current === path) close()
    } else if (out.status === 'open') toast.error(t('expenses.drop.failed', { error: reasonText(t, out) }), { id: 'receipts' })
    void load()
  }

  function take(files: FileList | null) {
    const file = files?.[0]
    if (!file) return
    const path = inboxPath(CARD_PHOTO_NAME, randomHex(8))
    photos.add(path, file, new Date().toISOString())
    open(path, null)
  }

  // ─── What is shown ───

  // A full load, the session is lost; in a tab of its own while this one still has something to send
  const signIn = signedOut ? (
    <a href="/login?next=/receipts" target={holds ? '_blank' : undefined} className={buttonVariants({ className: 'h-12 w-full px-5 text-base sm:w-auto' })}>{t('receipts.signIn')}</a>
  ) : null

  const uploadError = (l: LocalPhoto | null) => (l && isFailed(l.upload) ? (typeof l.upload === 'object' ? t('expenses.receiptFailed', { error: l.upload.error }) : words(l.upload)) : null)
  const taken = (at: string | null) => [t('receipts.form.photo'), at && new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-AT', { day: 'numeric', month: lang === 'en' ? 'short' : 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Vienna' }).format(new Date(at))].filter(Boolean).join(' · ')

  function row(r: ListRow) {
    const l = photos.find(r.path)
    const name = receiptLine(r.item, l?.unsent?.entry ?? null, lang) || taken(r.takenAt)
    const error = r.item ? null : uploadError(l)
    const note = error ?? (r.hint === 'load_failed' ? t('receipts.loadFailed') : r.hint ? t(`receipts.hint.${r.hint}`) : (r.state === 'unread' ? notRead(r.path) : null) ?? t(`receipts.state.${r.state}`, { line: r.item?.line?.label ?? '' }))
    const spins = r.state === 'uploading' || r.state === 'reading'
    const tone = error ? 'text-sm text-red-600 dark:text-red-400' : r.hint || r.state === 'unread' ? WARN : r.state === 'ready' ? 'text-sm text-green-700 dark:text-green-400' : QUIET
    const text = (
      <span className="min-w-0 flex-1">
        <span className="block break-words font-medium">{name}</span>
        <span className={`flex items-center gap-1.5 ${tone}`}>
          {spins && !error && <Loader2 size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
          <span className="min-w-0 break-words">{note}</span>
        </span>
      </span>
    )
    const more = <ChevronRight size={18} aria-hidden className="shrink-0 text-neutral-400 dark:text-neutral-500" />
    // What is kept beside it can't be read right now: opened, an entry could be overwritten unseen
    if (r.item?.load_failed) return <li key={r.path} className={ROW}>{text}</li>
    // The statement page finishes it, and there it is edited
    if (r.item?.line) return <li key={r.path}><Link href="/bank" className={`${ROW} hover:bg-muted`}>{text}{more}</Link></li>
    return (
      <li key={r.path} className="sm:flex sm:items-center">
        <button type="button" className={`${ROW} min-w-0 sm:flex-1 hover:bg-muted focus-visible:bg-muted focus-visible:outline-none`} onClick={() => open(r.path, r.item)}>{text}{!error && more}</button>
        {error && !signedOut && <Button type="button" variant="outline" className="mb-3 ml-4 h-11 sm:mr-3 sm:mb-0 sm:ml-0" onClick={() => photos.retry(r.path)}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>}
      </li>
    )
  }

  // No longer in the inbox, with an entry only this device has: sent again it finds the photo's line
  const goneRow = (l: LocalPhoto) => (
    <li key={l.path} className="space-y-2 px-4 py-3">
      <p className="break-words font-medium">{receiptLine(null, l.unsent!.entry, lang) || l.unsent!.entry.with || taken(l.takenAt)}</p>
      <p className={WARN}>{l.failed === 'busy' || l.failed === 'skipped' ? t(`receipts.notSaved.${l.failed}`) : `${t('receipts.gone')} · ${t('receipts.hint.changed')}`}</p>
      <div className="flex flex-wrap gap-2">
        {l.failed && <Button type="button" variant="outline" className="h-11" disabled={l.saving} onClick={() => void photos.save(l.path, l.unsent!.entry, { base: l.unsent!.base }).then(heard)}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>}
        <Button type="button" variant="ghost" className="h-11" disabled={l.saving} onClick={() => photos.keep(l.path, null)}>{t('expenses.drop.discard')}</Button>
      </div>
    </li>
  )

  const section = (title: string, content: React.ReactNode[]) => content.length > 0 && (
    <section className="space-y-2">
      <h2 className="text-sm font-medium text-neutral-700 dark:text-neutral-300">{title}</h2>
      <ul className={CARD}>{content}</ul>
    </section>
  )

  const onDevice = !!openLocal?.unsent && !openLocal.saving
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 sm:p-8">
      <h1 className="text-xl font-semibold sm:text-2xl">{t('nav.receipts')}</h1>
      <div className="space-y-2">
        {signIn ?? (
          <label className={buttonVariants({ className: 'h-12 w-full cursor-pointer gap-2 px-5 text-base focus-within:ring-3 focus-within:ring-ring/50 sm:w-auto' })}>
            <Camera aria-hidden /> {t('receipts.add')}
            <input type="file" accept="image/jpeg,image/png" className="sr-only" onChange={e => { take(e.target.files); e.target.value = '' }} />
          </label>
        )}
        <p className={QUIET}>{t('receipts.keep')}</p>
      </div>

      {data && !data.switch_from && (
        <p className={WARN}>{t('expenses.drop.noSwitch')} <Link href="/settings/rules" className="underline underline-offset-2">{t('statement.rulesLink')}</Link></p>
      )}
      {failed && failed !== 'auth' && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="min-w-0 break-words text-sm text-red-600 dark:text-red-400">{words(failed)}</p>
          <Button type="button" variant="outline" className="h-11" onClick={() => void load()}><RotateCcw aria-hidden /> {t('common.tryAgain')}</Button>
        </div>
      )}
      {!data && !failed && <p className={`flex items-center gap-2 ${QUIET}`}><Loader2 size={14} aria-hidden className="animate-spin motion-reduce:animate-none" /> {t('common.loading')}</p>}
      {data && !rows.length && !gone.length && <p className={QUIET}>{t('receipts.empty')}</p>}

      {section(t('receipts.check'), [...gone.map(goneRow), ...groups.check.map(row)])}
      {section(t('receipts.waiting'), groups.waiting.map(row))}

      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('receipts.privacy')}</p>

      {sheet && now && (
        <ReceiptSheet
          key={sheet.path} path={now} form={sheet.form} onForm={form => setSheet(s => s && { ...s, form })} item={item} local={openLocal} busy={busy.has(sheet.path)}
          reading={!!openRow && (!openRow.item || openRow.local === 'reading' || (neverRead(openRow.item) && openRow.local !== 'failed' && (data?.reader ?? true)))}
          hint={openRow?.hint ?? (onDevice ? 'changed' : null)} lineIds={openRow?.lineIds ?? []} near={openRow?.near ?? []} lines={match?.lines ?? {}} changed={!!left.keep}
          failed={uploadError(openLocal)} notRead={notRead(now)} signIn={signIn}
          conflict={sheet.conflict && (([mine, theirs]) => ({ mine, theirs }))(differing(sheet.conflict.mine, sheet.conflict.theirs, item, lang, t('receipts.form.tip')))}
          onConflict={decide}
          onSubmit={() => void save(toEntry(sheet.form, true), sheet.form.baseAt)}
          onClose={() => { away(); close() }}
          onDiscard={() => void discard(now)}
          onUndo={left.keep || (onDevice && stored?.confirmed) ? () => { photos.keep(now, null); setSheet({ ...sheet, form: startForm(item, Date.now()) }) } : undefined}
          onReadAgain={item && !item.line && (data?.reader ?? true) ? () => reads.ask(now, true) : undefined}
          onRetry={() => photos.retry(now)}
          onPick={id => void pick(id)}
        />
      )}
    </div>
  )
}
