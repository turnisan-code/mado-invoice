'use client'

// What „Belege“ does with its receipts, apart from the statement: the list as this device knows it,
// whether the owner is still signed in, and the one form that can be open, from the photo just taken to
// „Passt“, „Später“ or „Verwerfen“. Matching photos with the statement stays in ReceiptsPage.tsx.
//
// What was entered is never dropped: closing the form, putting the phone away or leaving the page saves
// a draft, and what could not be saved stays in this tab (saves.ts) and is said.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { reasonText } from '@/components/bank/drop-text'
import { buttonVariants } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import { CARD_PHOTO_NAME, inboxPath, randomHex, type DropResponse } from '@/lib/expenses/drop-match'
import { setExpenseOwner, type ExpenseOwner } from '@/lib/expenses/owner'
import type { MatchAnswer } from '@/lib/expenses/photo-match'
import { entryOf, type InboxPhoto } from '@/lib/expenses/receipt-data'
import { putAway, sameEntry, startForm, toEntry, withReading, type EntryBody, type FormState } from '@/lib/expenses/receipt-form'
import { groupReceipts } from '@/lib/expenses/receipt-list'
import type { Failed } from '@/lib/expenses/receipt-queue'
import type { ReceiptEntry } from '@/types'
import { isChanged, isKept, neverRead, pageItems } from './page-items'
import type { ReceiptSheetProps } from './ReceiptSheet'
import { device, listInbox, photos, reads, session, speak, type Inbox } from './requests'
import { isDone, isFailed, LOST, UNREAD, type LocalPhoto, type Saved } from './saves'
import { differing } from './words'

type Sheet = {
  path: string
  item: InboxPhoto | null         // as last listed: it may leave the list while its form is open
  form: FormState
  conflict: { mine: EntryBody; theirs: ReceiptEntry } | null
}

// The moment a form opens or its reading arrives: read once each, though the second is during a render,
// where the lint rule allows no `Date.now()`
const clock = () => Date.now()

export interface ReceiptsOptions {
  owner: ExpenseOwner
  attach: (path: string, lineId: string) => Promise<DropResponse | Failed> // „Zeile wählen“
}

export function useReceipts({ owner, attach }: ReceiptsOptions) {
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
  const [wasExpired, setWasExpired] = useState(false)
  if (expired !== wasExpired) {
    setWasExpired(expired)
    if (expired) setSignedOut(true)
  }

  // Closing the tab now would lose a photo or an entry: the browser asks
  const holds = local.some(l => !l.safe)
  useEffect(() => {
    if (!holds) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [holds])

  // The photos can be matched with the statement now: none is under way and no form is open
  const still = local.some(l => l.saving) || rows.some(r => r.local === 'uploading' || r.local === 'reading')
  const matching = !!data?.switch_from && !sheet && !still && list.some(l => l.item && !l.item.line && !l.item.load_failed)

  // ─── The form ───

  const now = sheet && (photos.find(sheet.path)?.path ?? sheet.path)
  const openRow = rows.find(r => r.path === now) ?? null
  const openLocal: LocalPhoto | null = now ? photos.find(now) : null
  const item = openRow?.item ?? sheet?.item ?? null
  const saved = item ? entryOf(item) : null

  // The reading came while the form is open: „Passt“ waits a second from now
  if (sheet && sheet.form.seenAt == null && item && (item.read || item.photo)) setSheet({ ...sheet, item, form: withReading(sheet.form, item, clock()) })

  function open(path: string, photo: InboxPhoto | null) {
    const unsent = photos.find(path)?.unsent
    const form = startForm(photo, clock(), unsent?.entry)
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
  const onWay = openLocal?.sending?.entry ?? null
  const left = sheet ? putAway(sheet.form, onWay ?? saved) : {}

  // Put away without „Passt“: a draft; a change to a confirmed entry only stays on this device
  function away(keepalive = false) {
    if (!sheet || !now || photos.dropped(now)) return
    const { form } = sheet
    const { send, keep } = left
    if (send) void photos.save(now, send, { base: form.baseAt, sha256: item?.sha256, keepalive }).then(heard)
    else if (keep) photos.keep(now, keep, form.baseAt)
    // Typed back: what goes by itself stays. Nothing typed at all: a change may have come from another tab
    else if (form.dirty) photos.undo(now)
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
    setSheet({ ...sheet, item: theirs, conflict: null, form: startForm(theirs, clock()) })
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
    const saved: Saved | null = send ? await photos.save(now, send, { base: left.send ? form.baseAt : openLocal!.sending!.base, sha256: item?.sha256 }) : null
    if (saved && !isDone(saved)) {
      if (!alive.current) return
      works(path, false)
      if (isFailed(saved)) say(saved)
      else toast.error(t(typeof saved === 'object' ? 'receipts.conflict.title' : saved === 'gone' ? 'receipts.gone' : `receipts.notSaved.${saved}`), { id: 'receipts' })
      return
    }
    // A change that was typed back is none, as when the form is put away
    if (!send) photos.keep(now, null)
    const out = await attach(saved?.path ?? now, lineId)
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

  const uploadError = (l: LocalPhoto | null) => {
    if (!l || !isFailed(l.upload)) return null
    if (typeof l.upload !== 'object') return words(l.upload)
    const { error } = l.upload
    return error === LOST.error ? t('receipts.lost') : error === UNREAD.error ? t('receipts.loadFailed') : t('expenses.receiptFailed', { error })
  }

  const changed = !!openLocal && isChanged(openLocal)
  const shows: (ReceiptSheetProps & { key: string }) | null = sheet && now ? {
    key: sheet.path, path: now, form: sheet.form, onForm: form => setSheet(s => s && { ...s, form }), item, local: openLocal, busy: busy.has(sheet.path),
    reading: !!openRow && (!openRow.item || openRow.local === 'reading' || (neverRead(openRow.item) && openRow.local !== 'failed' && (data?.reader ?? true))),
    hint: openRow?.hint ?? (changed ? 'changed' : null), changed: !!left.keep,
    failed: uploadError(openLocal), notRead: notRead(now), signIn,
    conflict: sheet.conflict && (([mine, theirs]) => ({ mine, theirs }))(differing(sheet.conflict.mine, sheet.conflict.theirs, item, lang, t('receipts.form.tip'))),
    onConflict: decide,
    onSubmit: () => void save(toEntry(sheet.form, true), sheet.form.baseAt),
    onClose: () => { away(); close() },
    onDiscard: () => void discard(now),
    // Back to what is confirmed: a change goes first; without one, an entry not saved gives way to the server's
    onUndo: left.keep || (openLocal && isKept(openLocal)) ? () => { photos.undo(now); open(sheet.path, item) }
      : changed && saved?.confirmed ? () => { photos.keep(now, null); open(sheet.path, item) } : undefined,
    onReadAgain: item && !item.line && (data?.reader ?? true) ? () => reads.ask(now, true) : undefined,
    onRetry: () => void photos.retry(now),
    lineIds: openRow?.lineIds ?? [], near: openRow?.near ?? [], lines: match?.lines ?? {}, onPick: id => void pick(id),
  } : null

  return { t, lang, data, failed, signedOut, signIn, gone, groups, setMatch, matching, load, alive, openPath, open, heard, take, form: shows, words, notRead, uploadError }
}
