'use client'

import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { FLUSH_EDITS_EVENT, type FlushEditsDetail } from '@/lib/issued-pdf'
import { dbErrorMessage } from '@/lib/api-errors'
import { useT } from '@/lib/i18n/client'
import type { TFn } from '@/lib/i18n'
import type { Client, DocumentType } from '@/types'
import type { PublicSettings } from '@/lib/public-settings'
import { addDays, today } from '@/lib/utils/document'
import { draftPayload, saveDraft as writeDraft, type DraftSaveMode } from '@/lib/services/drafts'
import {
  AUTOSAVE_DELAY, PATHS, adoptLineIds, contentKeyOf, dateChangeTerms, initialForm, itemsPayload, savedKeyOf, settleDue, storedKeyOf, termDays,
  type EditorDocument, type FormState, type LineItem, type SettledDue,
} from './model'
import { STORED_COLUMNS, goesOnFrom, mergeForms, shownAsStored, storedForm, type Known, type LeftEditor, type StoredDocument } from './stored'
import { BUYER_REFERENCE_EVENT, ISSUE_DATE_EVENT, type BuyerReferenceDetail, type IssueDateDetail } from './events'

// Unsaved edits kept on this device per document ('new' until the draft exists). `base` is the
// saved key the edits started from: a server copy that moved on since then is newer. It is null
// until the draft and its items were first saved.
export interface Backup { savedAt: number; base: string | null; form: FormState; due?: SettledDue }

function readBackup(key: string): Backup | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const b = JSON.parse(raw) as Partial<Backup> | null
    if (!b || typeof b.savedAt !== 'number' || !b.form || !Array.isArray(b.form.lines)) return null
    return { savedAt: b.savedAt, base: typeof b.base === 'string' ? b.base : null, form: b.form, due: b.due }
  } catch {
    return null
  }
}

function writeBackup(key: string, backup: Backup) {
  try { window.localStorage.setItem(key, JSON.stringify(backup)) } catch { /* storage full or blocked */ }
}

function removeBackup(key: string) {
  try { window.localStorage.removeItem(key) } catch { /* storage blocked */ }
}

// Coming back to the page, what is stored is looked at again, but not each time within these seconds;
// and nothing waits longer than that for the answer.
const LOOK_MS = 5000

// The editors left in this tab, by document: see goOn.
const leftEditors = new Map<string, LeftEditor & { written: Promise<void> }>()

// persist() words its own failures: a database error by its code (the deposit guards MI019–MI021
// included) or as no connection when offline, never by its text. Anything else thrown on the way
// is a bug: logged and worded generically.
class SaveError extends Error {}

function dbSaveError(error: { code?: string; message: string; details?: string | null }, t: TFn): SaveError {
  console.error('[editor] save failed:', error.code, error.message)
  return new SaveError(dbErrorMessage(t, error))
}

export function errorMessage(e: unknown, t: TFn): string {
  if (e instanceof SaveError) return e.message
  console.error('[editor] save failed:', e)
  return t('messages.generic')
}

export type PersistMode = DraftSaveMode

interface Options {
  type: DocumentType
  settings: PublicSettings
  // Every client the editor knows, including ones added from the picker.
  clients: Client[]
  doc?: EditorDocument
  defaultClientId?: string
  // Puts a new form in place of this one
  beginAnew: () => void
}

// The editor's form state and the one write path for it: autosave, Save draft, issuing and the
// flush on leaving all go through persist(); every edit is backed up on the device at once.
export function useDocumentForm({ type, settings, clients, doc, defaultClientId, beginAnew }: Options) {
  const router = useRouter()
  const supabase = createClient()
  const { t } = useT()

  const [form, setForm] = useState<FormState>(() => initialForm(type, settings, clients, doc, defaultClientId))
  const [saving, setSaving] = useState(false)
  const [autoSaving, setAutoSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [docId, setDocId] = useState<string | null>(doc?.id ?? null)
  // The page „new“ at an address its form isn't for: Back to a draft that was created here, or a jump over the list from
  // such a draft to another or to „new“ itself, where Next keeps this form. Nothing of it is shown then (DocumentBuilder);
  // the restore effect loads the document, and after a jump a form of its own begins first.
  const pathname = usePathname(), own = `/${PATHS[type]}/${docId}`, begin = `/${PATHS[type]}/new`
  // The address it was opened at, from the first save on the draft's own
  const [home, setHome] = useState(pathname)
  if (pathname === own && home !== own) setHome(own)
  const misplaced = !doc && pathname !== own && (pathname !== begin || home !== begin)
  const [restoreOffer, setRestoreOffer] = useState<Backup | null>(null)
  // Save draft (or Cmd+S) without a client: the picker shows why, next to it.
  const [clientRequested, setClientRequested] = useState(false)
  // How often the form took over what was changed elsewhere: what was asked or loaded for it before is out of date.
  const [taken, setTaken] = useState(0)
  // Whether the due date follows the date and the client, as settled when it was last set
  const client = clients.find(c => c.id === form.clientId)
  const [lastDue, setLastDue] = useState(() => settleDue(type, settings, form, client))
  const due = settleDue(type, settings, form, client, lastDue)
  if (due !== lastDue) setLastDue(due)

  const formKey = savedKeyOf(type, form)
  const contentKey = contentKeyOf(form)
  const [initialKeys] = useState(() => ({ saved: formKey, content: contentKey }))

  const formRef = useRef(form)
  const docIdRef = useRef<string | null>(doc?.id ?? null)
  // What is stored, as this page last loaded or saved it. Null until a new draft has its lines too.
  const knownRef = useRef<Known | null>(doc ? { doc, form } : null)
  const savedKeyRef = useRef(initialKeys.saved)
  // The document date the database holds; an autosave never replaces it with an empty field.
  const storedDateRef = useRef<string | null>(doc?.date ?? null)
  // False from inserting a new draft until its items are written too.
  const savedOnceRef = useRef(!!doc)
  // Mounted without a document at a document's URL (see the restore effect): never insert one.
  const misplacedRef = useRef(false)
  const saveErrorRef = useRef<string | null>(null)
  const pendingWritesRef = useRef(0)
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const writeChain = useRef<Promise<void>>(Promise.resolve())
  const issuingRef = useRef(false)
  const mountedRef = useRef(false)
  const offerPendingRef = useRef(false)
  // The backup found on opening, until it is known what is stored; and what the offered one started from.
  const foundRef = useRef<Backup | null>(null)
  const offeredOnRef = useRef<FormState | null>(null)
  // When it was last looked at, whether that ever succeeded, and the number of saves and looks begun.
  const lookedAtRef = useRef(0)
  const lookedRef = useRef(false)
  const turnRef = useRef(0)
  // The page as it was loaded, when the form goes on from something newer.
  const olderRef = useRef<EditorDocument | null>(null)

  const patch = (p: Partial<FormState>) => setForm(f => ({ ...f, ...p }))
  const setLines = (fn: (lines: LineItem[]) => LineItem[]) => setForm(f => ({ ...f, lines: fn(f.lines) }))
  const updateLine = (id: string, p: Partial<LineItem>) => setLines(ls => ls.map(l => l.id === id ? { ...l, ...p } : l))

  const backupKey = (id: string | null) => `mado-invoice:unsaved:${type}:${id ?? 'new'}`

  // A new document has unsaved work once something beyond the client was entered.
  function isDirty(f: FormState) {
    return docIdRef.current ? storedKeyOf(type, f, storedDateRef.current) !== savedKeyRef.current : contentKeyOf(f) !== initialKeys.content
  }

  function canPersist(f: FormState) {
    return !misplacedRef.current && !!f.clientId && (!!docIdRef.current || contentKeyOf(f) !== initialKeys.content)
  }

  // A backup taken before the draft's first complete save has no base: the server copy may lack
  // the items, so it is offered whenever it differs.
  function backupNow() {
    const f = formRef.current
    if (!isDirty(f)) return
    const base = docIdRef.current && savedOnceRef.current ? savedKeyRef.current : null
    writeBackup(backupKey(docIdRef.current), { savedAt: Date.now(), base, form: f, due })
  }

  function cancelAutoSave() {
    if (autoSaveTimer.current) {
      clearTimeout(autoSaveTimer.current)
      autoSaveTimer.current = null
    }
  }

  // Runs writes strictly one after another so an autosave can never interleave with an explicit save.
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = writeChain.current.then(fn, fn)
    writeChain.current = run.then(() => undefined, () => undefined)
    return run
  }

  // The first write of a new document creates the draft; the address bar then shows its own URL
  // without leaving the editor, so a reload or Back finds the draft instead of an empty form.
  function adoptId(id: string) {
    docIdRef.current = id
    setDocId(id)
    removeBackup(backupKey(null))
    backupNow()
    const newPath = `/${PATHS[type]}/new`
    if (mountedRef.current && window.location.pathname === newPath) window.history.replaceState(null, '', `/${PATHS[type]}/${id}`)
  }

  function know(stored: Partial<StoredDocument>, now: FormState) {
    knownRef.current = { doc: stored, form: now }
    storedDateRef.current = now.date
    savedKeyRef.current = savedKeyOf(type, now)
    savedOnceRef.current = true
  }

  // The form takes over what was changed elsewhere since `base`; what was typed here since then stays,
  // unless it is to become `now` as a whole. True when that changed it.
  function takeOver(base: FormState, now: FormState, whole = false): boolean {
    const merged = (f: FormState) => whole ? now : mergeForms(type, base, f, now)
    const cur = formRef.current
    const next = merged(cur)
    if (next === cur) return false
    formRef.current = next
    setForm(merged)
    // Settled anew, as on opening it; an empty date field is one being typed in
    if (now.date !== base.date || next.dueDate !== cur.dueDate || next.clientId !== cur.clientId) {
      setLastDue(settleDue(type, settings, { ...next, date: next.date || now.date }, clients.find(x => x.id === next.clientId)))
    }
    setTaken(n => n + 1)
    return true
  }

  // This page was open before: what the editor of then knew, or is still writing, is newer than what the
  // page was loaded with. The form goes on from there, so nothing jumps back and nothing typed is lost.
  function goOn() {
    const left = leftEditors.get(docIdRef.current ?? '')
    const f = goesOnFrom(left, doc)
    if (!left || !f) return
    const known = left.known.current
    if (known) know(known.doc, known.form)
    if (left.writing) {
      // The backup on the device holds the same
      foundRef.current = null
      offerPendingRef.current = false
      writeChain.current = Promise.race([left.written, new Promise<void>(done => setTimeout(done, LOOK_MS))])
    }
    if (savedKeyOf(type, f) !== initialKeys.saved) olderRef.current = doc ?? null
    formRef.current = f
    setForm(f)
    setLastDue(settleDue(type, settings, f, clients.find(x => x.id === f.clientId)))
    // Not for this very editor: in development React mounts each one twice
    lookedRef.current = left.known !== knownRef
  }

  function sayTaken() {
    if (mountedRef.current) toast.info(t('builder.changedElsewhere'))
  }

  // The number, status and payments beside the form come from the server, on the document's own page.
  function reloadPage() {
    if (!mountedRef.current) return
    if (doc) router.refresh()
    else router.replace(`/${PATHS[type]}/${docIdRef.current}`)
  }

  // The one write path: header + items of `f` (writeDraft), inserting the draft once for a new
  // document. What was changed elsewhere meanwhile stays and goes into the form. Throws on failure;
  // returns the document id.
  async function persist(f: FormState, mode: PersistMode = 'auto'): Promise<string> {
    offerBackup(true)
    const c = clients.find(x => x.id === f.clientId)
    const { effective, fields, items, keepStoredDate } = draftPayload(type, f, { mode, settings, client: c })
    const known = knownRef.current
    const sent: FormState = keepStoredDate && storedDateRef.current ? { ...effective, date: storedDateRef.current } : effective
    let now = sent
    turnRef.current++
    pendingWritesRef.current++
    try {
      if (!docIdRef.current) {
        if (misplacedRef.current) throw new SaveError(t('common.unknownError'))
        if (!fields.client_id) throw new SaveError(t('builder.selectClient'))
      }
      const saved = await writeDraft(supabase, { id: docIdRef.current, type, fields, items, keepStoredDate }, {
        page: known ? {
          known: known.doc,
          lines: stored => {
            now = mergeForms(type, known.form, sent, storedForm(type, settings, clients, stored, known.form.lines))
            return itemsPayload(now.lines)
          },
        } : undefined,
        onHeaderSaved: (newId, inserted) => {
          if (inserted || !keepStoredDate) storedDateRef.current = fields.date
          if (inserted) adoptId(newId)
        },
      })
      if (saved.error?.kind === 'recurring_period') {
        // One invoice per period date of a recurring schedule: when another one already has this
        // date, the form goes back to the stored date and due date (the issue dialog moves both)
        // instead of holding a date that never saves.
        const { error, stored } = saved.error
        console.error('[editor] save failed:', error.code, error.message)
        if (stored) applyOverrides({ date: stored.date ?? '', dueDate: stored.due_date ?? '' })
        else if (storedDateRef.current) applyOverrides({ date: storedDateRef.current })
        throw new SaveError(t('messages.recurringDateTaken'))
      }
      if (saved.error?.kind === 'draft_only') {
        // Issued elsewhere meanwhile, or deleted: nothing was written.
        const { data, error } = await supabase.from('documents').select(STORED_COLUMNS).eq('id', docIdRef.current!).maybeSingle()
        if (error) throw dbSaveError(error, t)
        if (!data) throw new SaveError(t('messages.api.not_found'))
        looked(data as StoredDocument, mode === 'auto')
        if (mode === 'auto') return data.id
        throw new SaveError(t('builder.changedElsewhere'))
      }
      if (saved.error) throw saved.error.kind === 'database' ? dbSaveError(saved.error.error, t) : new SaveError(t('common.unknownError'))
      const id = saved.id!
      // A cleared date counts as saved: the stored one stays until a new date is entered. Issuing comes
      // next and gives the number, so from here on it is open whether the document has one.
      know({ ...(saved.stored ?? { ...fields, date: now.date, number: null }), ...(mode === 'issue' ? { number: undefined } : {}) }, now)
      // Saving or issuing shows the date and due date that were filled in, and keeps the snapshot
      // in step so the next flush does not write the empty values back. An autosave leaves the
      // fields alone: a date input is empty while it is being typed in.
      if (mode !== 'auto' && (effective.date !== f.date || effective.dueDate !== f.dueDate)) {
        const cur = formRef.current
        formRef.current = { ...cur, date: cur.date || effective.date, dueDate: cur.dueDate || effective.dueDate }
        setForm(s => ({ ...s, date: s.date || effective.date, dueDate: s.dueDate || effective.dueDate }))
      }
      const changed = takeOver(sent, now)
      saveErrorRef.current = null
      setSaveError(null)
      setLastSaved(new Date())
      // Edits made while this was being written stay backed up, now against what was saved.
      if (isDirty(formRef.current)) backupNow()
      else removeBackup(backupKey(id))
      // What is open on an issued invoice, its status, its reminders and its history follow at once: the payment card and
      // „Bezahlt“ go by them.
      if (mountedRef.current && (saved.statusChanged || (type === 'invoice' && !!doc?.number))) router.refresh()
      else if (changed && doc) reloadPage()
      lookedAtRef.current = Date.now()
      // Nothing is issued that was not on the screen when it was asked for.
      if (changed && mode === 'issue') throw new SaveError(t('builder.changedCheck'))
      if (changed) sayTaken()
      lookedRef.current = true
      return id
    } finally {
      pendingWritesRef.current--
    }
  }

  // Reads what is stored now: a page shown again on Back holds what it was first loaded with, and one
  // left open what was stored then. It follows whatever is still being written, and a save begun since
  // knows better. Nothing waits for it, and without an answer all goes on as it was.
  async function look() {
    const id = docIdRef.current
    if (!id || !knownRef.current || issuingRef.current || Date.now() - lookedAtRef.current < LOOK_MS) return
    lookedAtRef.current = Date.now()
    await writeChain.current
    if (pendingWritesRef.current) return
    const turn = ++turnRef.current
    const { data, error } = await supabase.from('documents').select(STORED_COLUMNS).eq('id', id).abortSignal(AbortSignal.timeout(LOOK_MS)).maybeSingle()
    if (turn !== turnRef.current || !mountedRef.current) return
    if (error) {
      lookedAtRef.current = 0
      latest.current.offerBackup(false)
      return
    }
    // What the first look at a page just loaded finds is how it opens: nothing is said.
    latest.current.looked(data as StoredDocument | null, lookedRef.current)
    lookedRef.current = true
  }

  function looked(stored: StoredDocument | null, say: boolean) {
    const known = knownRef.current
    if (!known) return
    const cur = formRef.current
    const unsaved = isDirty(cur)
    // Deleted elsewhere: the page says so, but not while it holds something that is stored nowhere.
    if (!stored) {
      if (!unsaved) reloadPage()
      return
    }
    const now = storedForm(type, settings, clients, stored, known.form.lines)
    const issued = known.doc.number === null && !!stored.number
    know(stored, now)
    // What was typed into a draft does not go into the invoice it became elsewhere: it is offered.
    const aside = issued && unsaved
    if (aside) {
      const b: Backup = { savedAt: Date.now(), base: savedKeyRef.current, form: mergeForms(type, known.form, cur, now) }
      writeBackup(backupKey(stored.id), b)
      foundRef.current = null
      offer(b)
    }
    const changed = takeOver(known.form, now, aside)
    offerBackup(true)
    if (isDirty(formRef.current)) backupNow()
    else {
      // Also a save that failed here only because its answer got lost
      saveErrorRef.current = null
      setSaveError(null)
      if (!offerPendingRef.current) removeBackup(backupKey(stored.id))
    }
    if (changed && say) sayTaken()
    if (doc ? changed || !shownAsStored(type, now, stored, doc) : issued) reloadPage()
    // Only what this device saved is missing beside the form: this page alone is loaded again, the
    // others one can go back to stay.
    else if (doc && doc === olderRef.current && mountedRef.current) router.replace(window.location.pathname + window.location.search, { scroll: false })
  }

  // Writes pending edits now (autosave timer, leaving the page, the status menu, Cmd+S).
  // Resolves once everything queued so far is written.
  function flush(): Promise<void> {
    cancelAutoSave()
    dueForEmptiedDate()
    if (issuingRef.current || !isDirty(formRef.current) || !canPersist(formRef.current)) return writeChain.current
    setAutoSaving(true)
    return serialized(async () => {
      const latest = formRef.current
      if (!isDirty(latest) || !canPersist(latest)) return
      await persist(latest)
    })
      .catch(e => {
        const msg = errorMessage(e, t)
        if (!saveErrorRef.current) toast.error(t('builder.notSavedToast', { error: msg }))
        saveErrorRef.current = msg
        setSaveError(msg)
      })
      .finally(() => setAutoSaving(false))
  }

  // Leaving the page writes what is still unsaved.
  function leave() {
    const writing = pendingWritesRef.current > 0 || isDirty(formRef.current)
    const written = flush()
    if (!docIdRef.current) return
    const left = { page: doc, form: formRef.current, known: knownRef, written, writing }
    leftEditors.set(docIdRef.current, left)
    void written.then(() => { left.writing = false })
  }

  async function saveDraft() {
    if (!formRef.current.clientId) {
      setClientRequested(true)
      toast.error(t('builder.selectClient'))
      return
    }
    cancelAutoSave()
    fillEmptiedDate()
    setSaving(true)
    try {
      const id = await serialized(() => persist(formRef.current, 'save'))
      toast.success(t('builder.draftSaved'))
      if (!doc) router.replace(`/${PATHS[type]}/${id}`)
      else router.refresh()
    } catch (e) {
      toast.error(errorMessage(e, t))
    } finally {
      setSaving(false)
    }
  }

  function offer(b: Backup) {
    offerPendingRef.current = true
    offeredOnRef.current = b.base === null ? null : knownRef.current?.form ?? null
    setRestoreOffer(b)
  }

  // Edits an earlier visit left on this device are offered while what is stored is still what they
  // started from. Until that was looked at (`sure`), others are kept.
  function offerBackup(sure: boolean) {
    const b = foundRef.current
    if (!b) return
    const merged = { ...formRef.current, ...b.form, currency: formRef.current.currency }
    const newer = docIdRef.current
      ? (b.base === null || b.base === savedKeyRef.current) && storedKeyOf(type, merged, storedDateRef.current) !== savedKeyRef.current
      : contentKeyOf(merged) !== initialKeys.content
    if (!newer && !sure) return
    foundRef.current = null
    if (newer) { offer(b); return }
    offerPendingRef.current = false
    if (!isDirty(formRef.current)) removeBackup(backupKey(docIdRef.current))
  }

  function restoreBackup() {
    if (!restoreOffer) return
    const edited: FormState = { ...formRef.current, ...restoreOffer.form, currency: form.currency }
    // What was changed elsewhere or typed here since the offer stays where the edits left it alone.
    const f = offeredOnRef.current ? mergeForms(type, offeredOnRef.current, edited, formRef.current) : edited
    const lines = f.lines.map(l => ({ ...l, service_date_end: l.service_date_end ?? null }))
    setForm({ ...f, lines: adoptLineIds(lines, formRef.current.lines) })
    setLastDue(settleDue(type, settings, f, clients.find(c => c.id === f.clientId), restoreOffer.due))
    offerPendingRef.current = false
    setRestoreOffer(null)
    toast.success(t('issueChecks.restored'))
  }

  function discardBackup() {
    offerPendingRef.current = false
    setRestoreOffer(null)
    // Edits made since opening are the backup now; only an untouched form drops it.
    if (!isDirty(formRef.current)) removeBackup(backupKey(docIdRef.current))
  }

  // The issue dialog's choices (today's date, the due date that follows) go into the snapshot and
  // the fields before anything is written, so the server renders exactly these values.
  function applyOverrides(o: Partial<FormState>) {
    formRef.current = { ...formRef.current, ...o }
    setForm(s => ({ ...s, ...o }))
  }

  // An emptied date is saved and issued as today's: a due date that follows the terms comes along.
  function fillEmptiedDate() {
    if (!formRef.current.date) applyOverrides(dateChangeTerms(type, settings, formRef.current, client, today(), due.follows))
  }

  // An autosave writes the date stored before in place of an emptied one, in a new draft today's: a due
  // date that follows the terms goes by that day, not by one typed and taken out again.
  function dueForEmptiedDate() {
    if (formRef.current.date || doc?.number || !due.follows) return
    const dueDate = addDays(storedDateRef.current ?? today(), termDays(type, settings, client))
    applyOverrides({ dueDate })
    setLastDue({ dueDate, follows: true })
  }

  // Listeners, timers and the actions that run after issuing call the latest render's functions
  // and read the latest form (the issue dialog may have changed the date since the click).
  const latest = useRef({ flush, saveDraft, isDirty, persist, serialized, applyOverrides, cancelAutoSave, look, looked, offerBackup, goOn, leave })
  useEffect(() => {
    formRef.current = form
    latest.current = { flush, saveDraft, isDirty, persist, serialized, applyOverrides, cancelAutoSave, look, looked, offerBackup, goOn, leave }
  })

  // An earlier visit left edits on this device that the server copy does not have.
  useEffect(() => {
    // Back to a draft that was created here can restore the empty editor it was started in (the
    // address bar switched to the draft without a navigation); load the draft itself instead.
    if (!doc && window.location.pathname !== `/${PATHS[type]}/new`) {
      misplacedRef.current = true
      router.replace(window.location.pathname + window.location.search)
      return
    }
    foundRef.current = readBackup(backupKey(docIdRef.current))
    if (!foundRef.current) return
    offerPendingRef.current = true
    // For a stored document the first look decides.
    if (!docIdRef.current) offerBackup(true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The address changed under this form: it ends as on leaving, which saves what is open in it.
  useEffect(() => {
    if (misplaced && pathname !== home) beginAnew()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [misplaced, pathname])

  // Every edit is backed up on the device at once and written to the server 2 s later. The date
  // is watched on its own: an empty one and today's give the same formKey.
  useEffect(() => {
    const f = formRef.current
    if (misplacedRef.current) return
    if (!latest.current.isDirty(f)) {
      if (!offerPendingRef.current) removeBackup(backupKey(docIdRef.current))
      return
    }
    backupNow()
    if (!canPersist(f)) return
    cancelAutoSave()
    autoSaveTimer.current = setTimeout(() => { autoSaveTimer.current = null; void latest.current.flush() }, AUTOSAVE_DELAY)
    return cancelAutoSave
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formKey, form.date])

  // Leaving never drops edits: hiding the tab, closing it and unmounting flush the autosave
  // instead of cancelling it, and closing with unsaved work asks first. Opening the page and coming
  // back to it look at what is stored by then.
  useEffect(() => {
    mountedRef.current = true
    const flushNow = () => { void latest.current.flush() }
    const lookNow = () => { void latest.current.look() }
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushNow(); else lookNow() }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (pendingWritesRef.current > 0 || latest.current.isDirty(formRef.current)) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', lookNow)
    window.addEventListener('focus', lookNow)
    window.addEventListener('pagehide', flushNow)
    window.addEventListener('beforeunload', onBeforeUnload)
    latest.current.goOn()
    lookNow()
    return () => {
      mountedRef.current = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', lookNow)
      window.removeEventListener('focus', lookNow)
      window.removeEventListener('pagehide', flushNow)
      window.removeEventListener('beforeunload', onBeforeUnload)
      latest.current.leave()
    }
  }, [])

  // Issued by the status menu, the page brings the number along: that was not elsewhere.
  useEffect(() => {
    if (doc?.number && knownRef.current) knownRef.current = { ...knownRef.current, doc: { ...knownRef.current.doc, number: doc.number } }
  }, [doc?.number])

  // The status menu issues this document from outside the builder; edits still waiting for the
  // autosave are written first, so the frozen PDF the server renders includes them. When its
  // issue dialog moves the date to today, the new dates are written from here.
  useEffect(() => {
    function onFlush(e: Event) {
      const { documentId, waitUntil } = (e as CustomEvent<FlushEditsDetail>).detail
      if (documentId !== docIdRef.current) return
      // flush() reports a failed save itself and resolves; edits still unsaved after it fail
      // the caller's flush, so it does not act on the stale database copy.
      waitUntil(latest.current.flush().then(() => {
        if (latest.current.isDirty(formRef.current)) throw new Error('Pending edits not saved')
      }))
      // The caller acts on what is stored: something changed elsewhere is on the screen by then.
      void latest.current.look()
    }
    function onIssueDate(e: Event) {
      const { documentId, date, dueDate, waitUntil } = (e as CustomEvent<IssueDateDetail>).detail
      if (documentId !== docIdRef.current) return
      const l = latest.current
      l.cancelAutoSave()
      l.applyOverrides(dueDate === undefined ? { date } : { date, dueDate })
      waitUntil(l.serialized(() => latest.current.persist(formRef.current)))
    }
    function onBuyerReference(e: Event) {
      const { documentId, buyerReference } = (e as CustomEvent<BuyerReferenceDetail>).detail
      if (documentId === docIdRef.current) setForm(f => ({ ...f, buyerReference }))
    }
    window.addEventListener(FLUSH_EDITS_EVENT, onFlush)
    window.addEventListener(ISSUE_DATE_EVENT, onIssueDate)
    window.addEventListener(BUYER_REFERENCE_EVENT, onBuyerReference)
    return () => {
      window.removeEventListener(FLUSH_EDITS_EVENT, onFlush)
      window.removeEventListener(ISSUE_DATE_EVENT, onIssueDate)
      window.removeEventListener(BUYER_REFERENCE_EVENT, onBuyerReference)
    }
  }, [])

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        if (docIdRef.current) void latest.current.flush()
        else void latest.current.saveDraft()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const needsClient = !docId && !form.clientId && contentKey !== initialKeys.content
  const saveStatus = saveError
    ? { text: t('builder.notSaved', { error: saveError }), cls: 'text-red-600 dark:text-red-400' }
    : autoSaving ? { text: t('common.saving'), cls: '' }
    : needsClient ? { text: t('issueChecks.chooseClientToSave'), cls: 'text-amber-700 dark:text-amber-400' }
    : lastSaved ? { text: t('builder.saved', { time: lastSaved.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }), cls: '' }
    : null

  return {
    form, formKey, patch, setLines, updateLine, taken,
    docId, saving, setSaving, saveStatus, clientRequested,
    misplaced, restoreOffer, restoreBackup, discardBackup,
    formRef, docIdRef, savedKeyRef, issuingRef,
    persist, flush, serialized, cancelAutoSave, saveDraft, applyOverrides, fillEmptiedDate, dueFollows: due.follows,
  }
}
