'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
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
  AUTOSAVE_DELAY, PATHS, adoptLineIds, contentKeyOf, dateChangeTerms, initialForm, lineValues, savedKeyOf, settleDue, storedKeyOf, termDays,
  type EditorDocument, type FormState, type LineItem, type SettledDue,
} from './model'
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
}

// The editor's form state and the one write path for it: autosave, Save draft, issuing and the
// flush on leaving all go through persist(); every edit is backed up on the device at once.
export function useDocumentForm({ type, settings, clients, doc, defaultClientId }: Options) {
  const router = useRouter()
  const supabase = createClient()
  const { t } = useT()

  const [form, setForm] = useState<FormState>(() => initialForm(type, settings, clients, doc, defaultClientId))
  const [saving, setSaving] = useState(false)
  const [autoSaving, setAutoSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [docId, setDocId] = useState<string | null>(doc?.id ?? null)
  const [restoreOffer, setRestoreOffer] = useState<Backup | null>(null)
  // Save draft (or Cmd+S) without a client: the picker shows why, next to it.
  const [clientRequested, setClientRequested] = useState(false)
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
  const savedKeyRef = useRef(initialKeys.saved)
  // The document date the database holds; an autosave never replaces it with an empty field.
  const storedDateRef = useRef<string | null>(doc?.date ?? null)
  // The due date last written. On an issued invoice a new one can change its status, start its
  // reminders over and add to its history, so the page reloads its data after such a save.
  const savedDueRef = useRef<string | null>(doc?.due_date ?? null)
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

  // The one write path: header + items of `f` (writeDraft), inserting the draft once for a new
  // document. Throws on failure; returns the document id.
  async function persist(f: FormState, mode: PersistMode = 'auto'): Promise<string> {
    const c = clients.find(x => x.id === f.clientId)
    const { effective, fields, items, keepStoredDate } = draftPayload(type, f, { mode, settings, client: c })
    pendingWritesRef.current++
    try {
      if (!docIdRef.current) {
        if (misplacedRef.current) throw new SaveError(t('common.unknownError'))
        if (!fields.client_id) throw new SaveError(t('builder.selectClient'))
      }
      const saved = await writeDraft(supabase, { id: docIdRef.current, type, fields, items, keepStoredDate }, {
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
      if (saved.error) throw saved.error.kind === 'database' ? dbSaveError(saved.error.error, t) : new SaveError(t('common.unknownError'))
      const id = saved.id!
      const dueMoved = fields.due_date !== savedDueRef.current
      savedDueRef.current = fields.due_date

      // A cleared date counts as saved: the stored one stays until a new date is entered.
      savedKeyRef.current = JSON.stringify([{ ...fields, date: storedDateRef.current ?? fields.date }, lineValues(effective.lines)])
      savedOnceRef.current = true
      // Saving or issuing shows the date and due date that were filled in, and keeps the snapshot
      // in step so the next flush does not write the empty values back. An autosave leaves the
      // fields alone: a date input is empty while it is being typed in.
      if (mode !== 'auto' && (effective.date !== f.date || effective.dueDate !== f.dueDate)) {
        const cur = formRef.current
        formRef.current = { ...cur, date: cur.date || effective.date, dueDate: cur.dueDate || effective.dueDate }
        setForm(s => ({ ...s, date: s.date || effective.date, dueDate: s.dueDate || effective.dueDate }))
      }
      saveErrorRef.current = null
      setSaveError(null)
      setLastSaved(new Date())
      // Edits made while this was being written stay backed up, now against what was saved.
      if (isDirty(formRef.current)) backupNow()
      else removeBackup(backupKey(id))
      // The status badge, the reminders and the history of an issued invoice follow at once.
      if (mountedRef.current && (saved.statusChanged || (dueMoved && type === 'invoice' && !!doc?.number))) router.refresh()
      return id
    } finally {
      pendingWritesRef.current--
    }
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

  function restoreBackup() {
    if (!restoreOffer) return
    const f: FormState = { ...formRef.current, ...restoreOffer.form, currency: form.currency }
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
  const latest = useRef({ flush, saveDraft, isDirty, persist, serialized, applyOverrides, cancelAutoSave })
  useEffect(() => {
    formRef.current = form
    latest.current = { flush, saveDraft, isDirty, persist, serialized, applyOverrides, cancelAutoSave }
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
    const key = backupKey(docIdRef.current)
    const b = readBackup(key)
    if (!b) return
    const merged = { ...formRef.current, ...b.form, currency: formRef.current.currency }
    const newer = docIdRef.current
      ? (b.base === null || b.base === initialKeys.saved) && storedKeyOf(type, merged, storedDateRef.current) !== initialKeys.saved
      : contentKeyOf(merged) !== initialKeys.content
    if (!newer) { removeBackup(key); return }
    offerPendingRef.current = true
    setRestoreOffer(b)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
  // instead of cancelling it, and closing with unsaved work asks first.
  useEffect(() => {
    mountedRef.current = true
    const flushNow = () => { void latest.current.flush() }
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushNow() }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (pendingWritesRef.current > 0 || latest.current.isDirty(formRef.current)) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flushNow)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      mountedRef.current = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', flushNow)
      window.removeEventListener('beforeunload', onBeforeUnload)
      flushNow()
    }
  }, [])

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
    form, formKey, patch, setLines, updateLine,
    docId, saving, setSaving, saveStatus, clientRequested,
    restoreOffer, restoreBackup, discardBackup,
    formRef, docIdRef, savedKeyRef, issuingRef,
    persist, flush, serialized, cancelAutoSave, saveDraft, applyOverrides, fillEmptiedDate, dueFollows: due.follows,
  }
}
