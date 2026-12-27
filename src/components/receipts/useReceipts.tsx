'use client'

// What „Belege“ and the phone's dashboard share: the list as this device knows it, whether the owner is
// still signed in, and the one form that can be open, from the photo just taken to „Passt“, „Später“ or
// „Verwerfen“. Matching photos with the statement stays in ReceiptsPage.tsx.
//
// What was entered is never dropped: closing the form, putting the phone away or leaving the page saves
// a draft, and what could not be saved stays on this device (saves.ts) and is said.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { toast } from 'sonner'
import { reasonText } from '@/components/bank/drop-text'
import { buttonVariants } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import { CARD_PHOTO_NAME, inboxPath, randomHex, type DropResponse } from '@/lib/expenses/drop-match'
import { DROP_MAX_FILES } from '@/lib/expenses/limits'
import { setExpenseOwner, type ExpenseOwner } from '@/lib/expenses/owner'
import type { MatchAnswer } from '@/lib/expenses/photo-match'
import { bookamatErrorMessage } from '@/lib/bookamat-client'
import { eur } from '@/lib/expenses/money'
import { entryOf, neverRead, receiptFigures, type InboxPhoto } from '@/lib/expenses/receipt-data'
import { payBy, putAway, sameEntry, startForm, toEntry, withReading, type EntryBody, type FormState } from '@/lib/expenses/receipt-form'
import { groupReceipts } from '@/lib/expenses/receipt-list'
import type { Failed } from '@/lib/expenses/receipt-queue'
import type { ReceiptEntry } from '@/types'
import { box, type TakenFrom } from './camera-mark'
import { cashView, noEnd, isAnswer, type CashLost, type CashNote } from './cash'
import { onReturn } from './on-return'
import { inForm, isChanged, isKept, pageItems, stored } from './page-items'
import type { ReceiptSheetProps } from './ReceiptSheet'
import { cashRequest, device, listInbox, photos, reads, relist, speak, stillUp, till, twin, wakePhotos, type Inbox } from './requests'
import { isDone, isFailed, isLost, UNREAD, type LocalPhoto, type Saved } from './saves'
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
// Typed, and stored a moment after. „Passt“ waits so long for the server before the phone's word is enough
const TYPED_MS = 500, PATIENCE_MS = 4_000
// A booking takes up to a minute: how often the list is asked for meanwhile
const RUNNING_MS = 5_000
// In place of one still shown, a toast without a type of its own would keep that one's red or green
const PLAIN = { id: 'receipts', type: undefined }

// Resolves once the photo can't be lost with this page: stored on this device, on the server, or discarded.
// One that came with nothing in it never is any of these: true, once one taken after it is safe
const held = (path: string, since: string) => new Promise<boolean>(done => {
  const look = () => {
    const l = photos.find(path)
    const missing = !!l && !l.safe
    if (missing && !(isLost(l) && photos.view().some(o => o.safe && o.takenAt! > since))) return
    off()
    done(missing)
  }
  const off = device.subscribe(look)
  look()
})

export interface ReceiptsOptions {
  owner: ExpenseOwner
  page: '/receipts' | '/dashboard' // where signing in leads back to
  readAll: boolean                // also the photos nobody read yet; false: only those uploaded from here
  every?: number                  // back on the page, the list is asked for again only after so long
  attach?: (path: string, lineId: string) => Promise<DropResponse | Failed> // „Zeile wählen“; without it none is offered
  onSaved?: () => void            // „Passt“ reached the server
  came?: number                   // changes when a photo was put into the box (camera-mark.ts)
}

export function useReceipts({ owner, page, readAll, every = 0, attach, onSaved, came }: ReceiptsOptions) {
  const { t, lang } = useT()
  // The owner's own UID on a receipt is none of the seller's
  setExpenseOwner(owner)
  const { local } = useSyncExternalStore(device.subscribe, device.now, device.onServer)
  const [data, setData] = useState<Inbox | null>(null)
  const [failed, setFailed] = useState<Failed | null>(null)
  const [over, setSignedOut] = useState(false)
  const [match, setMatch] = useState<MatchAnswer | null>(null)
  const [sheet, setSheet] = useState<Sheet | null>(null)
  // The photos being saved or attached: only their own form waits
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  // „bar buchen“: what Mado asked, or how the last tap ended; gone with the form
  const [note, setNote] = useState<CashNote | null>(null)
  // What an answer changed is drawn at once: once iOS has ended Safari's network process, React draws nothing any
  // more but what a tap sets (ReceiptForm.tsx). A question of Mado's stayed unseen, or why it did not book
  const [drawn, setDrawn] = useState(0)
  const draw = useCallback(() => flushSync(() => setDrawn(n => n + 1)), [])
  // Also when only the list was told so: the session on this device can look good still
  const signedOut = over || failed === 'auth'
  const loads = useRef(0)         // how many lists were asked for …
  const newest = useRef(0)        // … and the last of them that is shown
  const asked = useRef(0)
  const alive = useRef(true)
  const openPath = useRef<string | null>(null)

  const { list, gone } = pageItems(data?.items ?? [], local, reads.state, photos.dropped)
  const groups = groupReceipts(list, match, data?.newest_booked_on ?? null, data?.reader ?? true)
  const rows = [...groups.check, ...groups.waiting, ...groups.booked]

  const words = (f: Failed) => (f === 'auth' ? t('messages.api.unauthorized') : f === 'offline' ? t('messages.network') : f.error || t('messages.generic'))
  // What kept a photo from being read, where that says nothing of the photo
  const notRead = (path: string) => { const r = reads.state(path); return isFailed(r) ? words(r) : null }
  const works = (path: string, on: boolean) => setBusy(s => new Set(on ? [...s, path] : [...s].filter(p => p !== path)))
  const say = (f: Failed) => {
    if (f === 'auth') setSignedOut(true)
    toast.error(words(f), { id: 'receipts' })
  }

  // ─── Loading ───

  // How a „bar buchen“ ended whose answer got lost, by whichever list knows: its open form shows it, else a toast does
  const tell = useCallback(({ names, cash }: CashLost) => {
    if (names.includes(alive.current && openPath.current ? photos.find(openPath.current)?.path ?? openPath.current : '')) return true
    // One after the other: „Gebucht ✓“ came in place of another receipt's „Nicht gebucht“ just said
    if (stillUp(toast.getToasts().find(x => x.id === 'receipts' && 'title' in x && x.title !== t('receipts.cash.noAnswer')))) return false
    if (cash?.state === 'booked') toast.success(t('receipts.cash.toast', { amount: eur(cash.booking?.amount ?? 0) }), { id: 'receipts' })
    else toast.error(t(cash ? 'receipts.cash.state.unclear' : 'receipts.cash.noReply'), { id: 'receipts' })
    return true
  }, [t])

  const load = useCallback(async (first = false) => {
    const mine = ++loads.current
    asked.current = Date.now()
    const known = till.asking()
    const out = await listInbox()
    // Shown though a later one is still on its way: that can take its time, or fail. Never in its place
    if (mine < newest.current || !alive.current) return
    if (isFailed(out)) {
      if (mine !== loads.current) return
      // Not had: back on the page it is asked for at once
      asked.current = 0
      if (out === 'auth') setSignedOut(true)
      setFailed(out)
      draw()
      return
    }
    newest.current = mine
    setFailed(null)
    setData(out)
    known(out.items, true, tell)
    draw()
    if (!out.reader || !readAll) return
    // One after another, each once; one whose answer never came once more
    for (const p of out.items) {
      if (!neverRead(p) || photos.dropped(p.path)) continue
      const state = reads.state(p.path)
      if (state === 'offline' || state === 'auth') reads.wake(p.path)
      else reads.ask(p.path, first && isFailed(state))
    }
  }, [readAll, draw, tell])

  useEffect(() => { speak(t) }, [t])
  useEffect(() => { relist.current = load; return () => { relist.current = null } }, [load])
  useEffect(() => {
    alive.current = true
    // Side by side with the list: that comes also while renewing the session takes its time
    const wake = () => wakePhotos().then(s => { if (alive.current && s !== 'offline') setSignedOut(s === 'auth') })
    const start = () => {
      void wake().then(() => {
        // An entry of an earlier visit: only a list asked for from now on says whether its photo is still there
        if (alive.current && photos.view().some(l => l.upload === 'ok' && l.unsent)) void load(true)
      })
      void load(true)
    }
    start()
    const stop = onReturn(() => { void wake(); if (Date.now() - asked.current >= every) void load() })
    return () => { alive.current = false; stop() }
  }, [load, every])

  // A reading or an upload that found the session over, as any other request
  const expired = local.some(l => l.upload === 'auth' || l.failed === 'auth') || rows.some(r => reads.state(r.path) === 'auth')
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
  const matching = !!data?.switch_from && !sheet && !still && rows.some(r => !r.cash && r.item && !r.item.line && !r.item.load_failed)

  // Mado is booking one, and the answer goes to a request this page doesn't have, or lost: the list says how it
  // ended, and only when it is asked for. Again after each answer, `drawn` counts them, also after a list that
  // did not come: with bad net that one was the last
  const elsewhere = !!data?.items.some(i => i.cash?.state === 'running' && !till.running(i.path)) || till.unsure()
  useEffect(() => {
    if (!elsewhere || signedOut) return
    const timer = setTimeout(() => void load(), RUNNING_MS)
    return () => clearTimeout(timer)
  }, [elsewhere, signedOut, drawn, load])

  // ─── The form ───

  const now = sheet && (photos.find(sheet.path)?.path ?? sheet.path)
  const openRow = rows.find(r => r.path === now) ?? null
  const openLocal: LocalPhoto | null = now ? photos.find(now) : null
  const item = inForm(openRow?.item ?? null, sheet?.item ?? null)
  const saved = item ? entryOf(item) : null

  // The reading came while the form is open: „Passt“ waits a second from now
  if (sheet && sheet.form.seenAt == null && item && (item.read || item.photo)) setSheet({ ...sheet, item, form: withReading(sheet.form, item, clock()) })

  function open(path: string, photo: InboxPhoto | null) {
    const unsent = photos.find(path)?.unsent
    const form = startForm(photo, clock(), unsent?.entry)
    openPath.current = path
    setSheet({ path, item: photo, form: unsent ? { ...form, baseAt: unsent.base } : form, conflict: null })
    setNote(null)
  }
  function close() {
    openPath.current = null
    setSheet(null)
    setNote(null)
  }

  // How a save ended that nobody waits for; what is not saved is said in the list
  const heard = (out: Saved) => {
    if (!alive.current) return
    if (typeof out === 'object' && 'current' in out) toast.error(t('receipts.conflict.title'), { id: 'receipts' })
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
    // First, and in one go: a page that ends may get no further
    photos.jot(now, left, form.baseAt)
    if (send) void photos.save(now, send, { base: form.baseAt, sha256: item?.sha256, keepalive }).then(heard)
    else if (keep) photos.keep(now, keep, form.baseAt)
    // Typed back: what goes by itself stays. Nothing typed at all: a change may have come from another tab
    else if (form.dirty) photos.undo(now)
  }
  const jot = () => { if (sheet && now && (left.send || left.keep || openLocal)) photos.jot(now, left, sheet.form.baseAt) }
  const leave = useRef(away)
  const typed = useRef(jot)
  const shown = useRef(sheet)
  useEffect(() => { leave.current = away; typed.current = jot; shown.current = sheet })
  const opened = sheet?.form
  useEffect(() => {
    if (!opened) return
    // What is there by then, not as of the last key: „Passt“ may have come in between
    const timer = setTimeout(() => typed.current(), TYPED_MS)
    return () => clearTimeout(timer)
  }, [opened])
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
    const saving = photos.save(now, entry, { base, sha256: item?.sha256 }).then(out => { if (isDone(out) && alive.current) onSaved?.(); return out })
    const late = new Promise<'stored'>(done => { setTimeout(() => void photos.stored(now).then(ok => { if (ok) done('stored') }), PATIENCE_MS) })
    const out = await Promise.race([saving, late])
    if (out === 'stored') void saving.then(heard)
    if (!alive.current) return
    works(path, false)
    const l = photos.find(path)
    if (out === 'stored' || ((out === 'offline' || out === 'auth') && l?.safe)) {
      // It goes up by itself: the phone's word is enough
      if (out === 'auth') setSignedOut(true)
      const form = shown.current?.form
      if (openPath.current === path && (!form || sameEntry(toEntry(form, true), entry))) {
        close()
        toast(t(`receipts.${(l && stored(l)) ?? 'storedUp'}`), PLAIN)
      }
      return
    }
    ended(path, entry, out)
  }

  // What a save came to, with its form open or closed meanwhile
  function ended(path: string, entry: EntryBody, out: Saved) {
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

  // ─── Paid in cash ───

  // One receipt as the server just said it is, before any list asked for earlier
  function put(p: InboxPhoto) {
    newest.current = ++loads.current
    setData(d => d && { ...d, items: d.items.some(o => o.path === p.path) ? d.items.map(o => (o.path === p.path ? p : o)) : [...d.items, p] })
  }

  // „44,00 € bar buchen“, and „Ja“ to what was asked: nothing here runs again by itself. The form closes only
  // once it is booked; on another page by then, or with the form closed, a toast says how it ended
  async function book(is?: string) {
    if (!sheet || !now || till.running(now)) return
    const { path, form } = sheet
    const entry = toEntry(form, true)
    setNote(null)
    const end = await till.book(now, { entry, base: form.baseAt, sha256: item?.sha256, is })
    if (end.status !== 'unsaved' && end.status !== 'lost' && end.item) put(end.item)
    const here = () => alive.current && openPath.current === path
    const free = !('item' in end && end.item?.cash)
    const said = (text: string) => { if (here()) setNote({ said: text, free }); else toast.error(text, { id: 'receipts' }) }
    if (noEnd(end)) return void again(path).then(draw)
    // The page shown by now
    void relist.current?.()
    if (end.status === 'booked') {
      // One the owner made by hand may be of another amount
      toast.success(t('receipts.cash.toast', { amount: eur(end.item?.cash?.booking?.amount ?? receiptFigures(entry, null).charged ?? 0) }), { id: 'receipts' })
      if (!here()) return
      if (end.item?.cash?.photo === false || end.notes.length) setNote({ notes: end.notes })
      else close()
    } else if (end.status === 'ask') {
      if (here()) setNote({ ask: end.ask })
      else said(t('receipts.cash.asks'))
    } else if (end.status === 'not') {
      const reason = bookamatErrorMessage(t, end, end.error)
      // Another request has it, or had: „nicht gebucht“ is not known then
      said(end.item?.cash ? reason : t(end.code === 'bookamat' ? 'receipts.cash.notThere' : 'receipts.cash.not', { reason }))
    }
    else if (end.status === 'unclear') { if (!here()) said(t('receipts.cash.state.unclear')) }
    else if (end.status === 'unsaved') {
      // Not where the phone could not store it: with the app closed now, what was entered is gone
      if (end.saved === 'late' || end.saved === 'offline') said(t(photos.find(path)?.safe ? 'receipts.cash.notNet' : 'receipts.cash.notKept'))
      else if (here()) ended(path, entry, end.saved)
      else {
        // The other device has it, or had: „noch nicht gebucht“ is not known then
        said(t(end.saved === 'booked' || end.saved === 'busy' ? `receipts.notSaved.${end.saved}` : 'receipts.cash.state.open'))
        heard(end.saved)
      }
    }
  }

  // No answer to the booking: the list knows what became of it. Asked for, never booked again
  async function again(path: string) {
    const here = () => alive.current && openPath.current === path
    if (here()) setNote({ lost: true })
    works(path, true)
    const mine = ++loads.current
    const known = till.asking()
    const list = await listInbox()
    works(path, false)
    // Something newer is shown already: what there is still to say, the next list says
    if (mine < newest.current) return
    if (list === 'auth') setSignedOut(true)
    if (isFailed(list)) {
      // Unless another list has come since
      if (!here() && till.lost(photos.find(path)?.path ?? path)) toast.error(t('receipts.cash.noAnswer'), { id: 'receipts' })
      return
    }
    const shown = alive.current
    if (shown) {
      // Whole: the page may have none yet, where the first one failed
      newest.current = mine
      setFailed(null)
      setData(list)
    } else void relist.current?.() // The page there is now has not got it: it asks for its own, until it knows
    known(list.items, shown, tell)
  }

  // „Ja, mit Karte“: the form says so too, or it would take the entry for an older one and stay open
  function paidByCard() {
    if (!sheet || !now || till.justAsked(now)) return
    const form = payBy(sheet.form, false)
    setNote(null)
    setSheet({ ...sheet, form })
    void save(toEntry(form, true), form.baseAt)
  }

  // „In Bookamat nachsehen“, „Foto anhängen“, „Buchung vergessen“: each asks once
  async function settle(what: 'look' | 'photo' | 'forget') {
    if (!sheet || !now) return
    const { path } = sheet
    works(path, true)
    const out = await cashRequest({ do: what, path: now })
    if (!alive.current) return
    works(path, false)
    if (!isAnswer(out)) return say(out)
    if (out.item) put(out.item)
    else void load()
    if (openPath.current !== path) return
    const wait = out.item?.cash?.look_in ?? 0
    const left = out.item?.cash?.booking?.id
    setNote({
      free: out.status === 'free',
      said: out.status === 'free' ? t('receipts.cash.free') : out.status === 'not' ? bookamatErrorMessage(t, out, out.error)
        : out.status === 'unclear' ? t('receipts.cash.lookLater', { minutes: Math.max(1, Math.ceil(wait / 60)) })
        : out.status === 'booked' && what === 'forget' && left ? t('receipts.cash.stillBooked', { id: left }) : null,
    })
  }

  function decide(mine: boolean) {
    if (!sheet?.conflict || !now) return
    const { conflict } = sheet
    // Theirs is replaced with the next tap on „bar buchen“, not by this one
    if (mine && conflict.mine.cash) return setSheet({ ...sheet, conflict: null, form: { ...sheet.form, baseAt: conflict.theirs.at } })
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
    if (!sheet || !now || !attach) return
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

  // Each photo is a receipt of its own; the form opens for a single one. Resolves once none can be lost
  async function take(files: readonly File[], from: TakenFrom): Promise<void> {
    if (files.length > DROP_MAX_FILES) return void toast.error(t('expenses.drop.tooMany', { max: DROP_MAX_FILES }), { id: 'receipts' })
    // Not waited for, whatever the answer: where granted, the browser won't clear what waits here to make room
    if (from === 'camera') void navigator.storage?.persist?.().catch(() => {})
    const paths = files.map(file => {
      const path = inboxPath(CARD_PHOTO_NAME, randomHex(8))
      photos.add(path, file, new Date().toISOString())
      return path
    })
    if (paths.length === 1) open(paths[0], null)
    // The others of this choice don't make up for one that is missing
    const since = new Date().toISOString()
    await Promise.all(paths.map(async path => {
      // Added again since: „bitte nochmals hinzufügen“ is done. Where something was entered, the owner says so
      if (await held(path, since) && !photos.find(path)?.unsent) void photos.drop(path)
    }))
  }

  // Taken on the dashboard before this code was there, perhaps on an earlier visit to it: each once
  const taker = useRef(take)
  useEffect(() => { taker.current = take })
  useEffect(() => {
    for (let x = box.shift(); x; x = box.shift()) void taker.current(x.files, x.from).then(x.done)
  }, [came])

  // The photo just added is there already: its form gives way to the other's, unless something is typed
  const twice = (path: string, as: string) => {
    const mine = openPath.current === path
    if (mine && shown.current?.form.dirty) return false
    toast(t('receipts.twice'), { id: 'receipts-twice' })
    if (mine) {
      const there = rows.find(r => r.path === as)
      if (there && !there.item?.line && !there.item?.load_failed) open(as, there.item)
      else close()
    }
    return true
  }
  useEffect(() => { twin.current = twice; return () => { twin.current = null } })

  // ─── What is shown ───

  // A full load, the session is lost; in a tab of its own while this one still has something to send. What
  // was typed is stored at the tap: Safari drops a write that begins as the page goes
  const signIn = signedOut ? (
    <a href={`/login?next=${page}`} onClick={() => typed.current()} target={holds ? '_blank' : undefined} className={buttonVariants({ className: 'h-12 w-full px-5 text-base sm:w-auto' })}>{t('receipts.signIn')}</a>
  ) : null

  const uploadError = (l: LocalPhoto | null) => {
    if (!l || !isFailed(l.upload)) return null
    if (typeof l.upload !== 'object') return words(l.upload)
    const { error } = l.upload
    return isLost(l) ? t('receipts.lostOne') : error === UNREAD.error ? t('receipts.loadFailed') : t('expenses.receiptFailed', { error })
  }

  const changed = !!openLocal && isChanged(openLocal)
  // „That one“ is no „book it anyway“: should it be gone from Bookamat by now, Mado asks again
  const answer = (is?: string) => { if (!now || till.justAsked(now)) return; if (!is) till.agree(now); void book(is).then(draw) }
  const shows: (ReceiptSheetProps & { key: string }) | null = sheet && now ? {
    key: sheet.path, path: now, form: sheet.form, onForm: form => setSheet(s => s && { ...s, form }), item, local: openLocal, busy: busy.has(sheet.path),
    reading: !!openRow && (!openRow.item || openRow.local === 'reading' || (neverRead(openRow.item) && openRow.local !== 'failed' && !isFailed(reads.state(now)) && (data?.reader ?? true))),
    // What the match says of it is settled on „Belege“
    hint: (attach && openRow?.hint) ?? (changed ? 'changed' : null), changed: !!left.keep,
    failed: openLocal && stored(openLocal) ? null : uploadError(openLocal), notRead: notRead(now), signIn,
    conflict: sheet.conflict && (([mine, theirs]) => ({ mine, theirs }))(differing(sheet.conflict.mine, sheet.conflict.theirs, item, lang, t('receipts.form.tip'))),
    onConflict: decide,
    onSubmit: () => void (sheet.form.values.cash ? book().then(draw) : save(toEntry(sheet.form, true), sheet.form.baseAt)),
    // The lost answer counts no more once any list asked for after it has come, not only the one it asked for itself
    cash: cashView(till.running(now), item, till.lost(now) ? { ...note, lost: true } : note?.lost ? null : note, sheet.form.values.date),
    // „Nicht gebucht“ no more once it is, by the other device
    said: note?.free && item?.cash ? null : note?.lost && !till.lost(now) && !item?.cash ? t('receipts.cash.noReply') : note?.said ?? null,
    onCash: {
      onAnswer: answer, onCard: paidByCard, onBack: () => setNote(null),
      onLook: () => void settle('look').then(draw), onAttach: () => void settle('photo').then(draw), onForget: () => void settle('forget').then(draw),
      onAgain: () => void again(sheet.path).then(draw),
    },
    onClose: () => { away(); close() },
    onDiscard: () => void discard(now),
    // Back to what is confirmed: a change goes first; without one, an entry not saved gives way to the server's
    onUndo: left.keep || (openLocal && isKept(openLocal)) ? () => { photos.undo(now); open(sheet.path, item) }
      : changed && saved?.confirmed ? () => { photos.keep(now, null); open(sheet.path, item) } : undefined,
    onReadAgain: item && !item.line && (data?.reader ?? true) ? () => reads.ask(now, true) : undefined,
    onRetry: isLost(openLocal) ? undefined : () => void photos.retry(now),
    ...(attach && { lineIds: openRow?.lineIds ?? [], near: openRow?.near ?? [], lines: match?.lines ?? {}, onPick: (id: string) => void pick(id) }),
  } : null

  return { t, lang, local, data, failed, signedOut, signIn, gone, groups, match, setMatch, matching, load, alive, openPath, open, heard, take, form: shows, words, notRead, uploadError }
}
