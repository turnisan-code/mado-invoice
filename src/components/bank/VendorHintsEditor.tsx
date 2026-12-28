'use client'

// Einstellungen → „Buchungsregeln“ → „Lieferanten-Hinweise (KI)“ (PR 9c, decision D17): the
// vendor behind a payment service's prefix in the bank text, and the country it supplies from.
// Claude reads every hint (lib/expenses/classifier.ts), the first whose prefix the counterparty
// holds gives the guards its country (lib/expenses/classifier-guards.ts matchVendorHint): a wrong
// hint is a one-row edit here, not a code change, and the order is the owner's to set (↑/↓).
// While the owner has saved none, Bookmatic's built-in hints apply (lib/expenses/vendor-hints.ts
// vendorHintsInEffect, DEFAULT_VENDOR_HINTS): named here, not editable; once the owner saves their
// own, only theirs apply, and the editor says so. Checked as the server reads them
// (lib/expenses/vendor-hints.ts parseVendorHints) and saved in the owner's order
// (settings.vendor_hints) through the Supabase client, as „Eigene Geschäftskonten“ are.
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { createClient } from '@/lib/supabase/client'
import { useT } from '@/lib/i18n/client'
import { dbErrorMessage } from '@/lib/api-errors'
import { parseVendorHints, vendorHintsInEffect, DEFAULT_VENDOR_HINTS, MAX_VENDOR_HINTS } from '@/lib/expenses/vendor-hints'
import type { VendorHint } from '@/lib/expenses/classifier-guards'

// A hint as the owner edits it; `key` is the list's own (never saved)
type Row = { key: number; prefix: string; name: string; country: string; note: string }
type Field = 'prefix' | 'name' | 'country' | 'note'
// What gets the focus once the list is drawn: a row's first field (one added, or the next after
// one removed), a row's arrow (one moved: the same arrow while the row can move that way, else the
// other), or the add button
type FocusTarget = number | { key: number; arrow: 'up' | 'down' } | 'add'

const rowOf = (h: VendorHint, key: number): Row => ({ key, prefix: h.prefix, name: h.name, country: h.country, note: h.note ?? '' })
const hintOf = (r: Row) => ({ prefix: r.prefix, name: r.name, country: r.country, note: r.note })
const blank = (r: Row) => !r.prefix.trim() && !r.name.trim() && !r.country.trim() && !r.note.trim()
// The built-in hints in one line: „PREFIX → Name (Land)“
const BUILT_IN = DEFAULT_VENDOR_HINTS.map(h => `${h.prefix} → ${h.name}${h.country ? ` (${h.country})` : ''}`).join(' · ')

export default function VendorHintsEditor({ settingsId, hints, onChanged }: { settingsId: string; hints: VendorHint[]; onChanged: (changed: boolean) => void }) {
  const { t } = useT()
  const router = useRouter()
  const [rows, setRows] = useState<Row[]>(() => hints.map(rowOf))
  // The owner's hints as saved: none, and the built-in ones apply (as Claude and the guards read them)
  const [saved, setSaved] = useState<readonly VendorHint[]>(hints)
  const builtInApply = vendorHintsInEffect(saved) === DEFAULT_VENDOR_HINTS
  const changed = JSON.stringify(rows.filter(r => !blank(r)).map(hintOf)) !== JSON.stringify(saved.map((h, i) => hintOf(rowOf(h, i))))
  useEffect(() => onChanged(changed), [changed, onChanged])
  const [busy, setBusy] = useState(false)
  // What the list last said to a screen reader (a hint moved)
  const [announcement, setAnnouncement] = useState('')
  const addButton = useRef<HTMLButtonElement>(null)
  const focusNext = useRef<FocusTarget | null>(null)

  useEffect(() => {
    const target = focusNext.current
    if (target === null) return
    focusNext.current = null
    if (target === 'add') addButton.current?.focus()
    else if (typeof target === 'number') document.getElementById(`vendor-hint-${target}-prefix`)?.focus()
    else document.getElementById(`vendor-hint-${target.key}-${target.arrow}`)?.focus()
  }, [rows])

  const set = (key: number, field: Field, value: string) => setRows(list => list.map(r => (r.key === key ? { ...r, [field]: value } : r)))

  function add() {
    const key = rows.reduce((max, r) => Math.max(max, r.key), -1) + 1
    focusNext.current = key
    setRows(list => [...list, { key, prefix: '', name: '', country: '', note: '' }])
  }

  function remove(index: number) {
    focusNext.current = rows[index + 1]?.key ?? rows[index - 1]?.key ?? 'add'
    setRows(list => list.filter((_, i) => i !== index))
  }

  // One place up (-1) or down (+1): the first hint that fits applies. The focus stays on the row's
  // arrow — the other one once the row is first or last — and the new place is said.
  function move(index: number, by: -1 | 1) {
    const to = index + by
    const row = rows[index]
    if (!row || to < 0 || to >= rows.length) return
    const again = by < 0 ? to > 0 : to < rows.length - 1
    focusNext.current = { key: row.key, arrow: (by < 0) === again ? 'up' : 'down' }
    setRows(list => {
      const next = [...list]
      next.splice(index, 1)
      next.splice(to, 0, row)
      return next
    })
    setAnnouncement(t('bookingRules.hints.moved', { hint: row.prefix.trim() || row.name.trim() || String(index + 1), n: to + 1, count: rows.length }))
  }

  async function save() {
    // Rows left empty are none; every other one as the server reads it
    const kept = rows.filter(r => !blank(r))
    if (kept.length > MAX_VENDOR_HINTS) { toast.error(t('bookingRules.hints.tooMany', { max: MAX_VENDOR_HINTS })); return }
    const bad = kept.find(r => !parseVendorHints([hintOf(r)]))
    if (bad) { toast.error(t('bookingRules.hints.invalid', { n: rows.indexOf(bad) + 1 })); return }
    const parsed = parseVendorHints(kept.map(hintOf))
    if (!parsed) { toast.error(t('messages.generic')); return }
    setBusy(true)
    const { error } = await createClient().from('settings').update({ vendor_hints: parsed }).eq('id', settingsId)
    setBusy(false)
    if (error) {
      console.error('[booking rules] hints not saved:', error.code, error.message)
      toast.error(dbErrorMessage(t, error))
      return
    }
    // As saved: trimmed, the country in capitals, empty rows gone
    setRows(parsed.map((h, i) => rowOf(h, kept[i].key)))
    setSaved(parsed)
    toast.success(t('bookingRules.hints.saved'))
    router.refresh()
  }

  const input = (r: Row, n: number, field: Field, label: string, opts: { placeholder?: string; maxLength?: number } = {}) => (
    <label className="block text-xs text-neutral-500 dark:text-neutral-400 space-y-1 min-w-0">
      <span className="block font-medium">{label}</span>
      <Input
        id={`vendor-hint-${r.key}-${field}`}
        value={r[field]}
        disabled={busy}
        placeholder={opts.placeholder}
        maxLength={opts.maxLength}
        aria-label={t('bookingRules.hints.fieldOf', { field: label, n })}
        onChange={e => set(r.key, field, e.target.value)}
      />
    </label>
  )
  const ICON_BUTTON = 'h-9 w-9 flex items-center justify-center rounded-md text-neutral-500 disabled:opacity-40'

  return (
    <section className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 sm:p-6 space-y-3">
      <h2 className="text-sm font-semibold">{t('bookingRules.hints.title')}</h2>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bookingRules.hints.intro')}</p>
      <p role="status" className="sr-only">{announcement}</p>
      {/* Which hints apply now: the built-in ones while none of the owner's are saved, else only the owner's */}
      <p className="text-xs text-neutral-500 dark:text-neutral-400 break-words">
        {builtInApply ? t('bookingRules.hints.builtIn', { count: DEFAULT_VENDOR_HINTS.length, hints: BUILT_IN }) : t('bookingRules.hints.ownApply')}
      </p>
      {rows.length === 0 && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bookingRules.hints.none')}</p>}
      <ul className="space-y-3">
        {rows.map((r, i) => (
          <li key={r.key} className="grid grid-cols-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_5rem_minmax(0,1.5fr)_auto] gap-2 items-end">
            {input(r, i + 1, 'prefix', t('bookingRules.hints.prefix'), { placeholder: 'PAYPAL *', maxLength: 60 })}
            {input(r, i + 1, 'name', t('bookingRules.hints.name'), { maxLength: 120 })}
            {input(r, i + 1, 'country', t('bookingRules.hints.country'), { placeholder: 'AT', maxLength: 10 })}
            {input(r, i + 1, 'note', t('bookingRules.hints.note'), { maxLength: 300 })}
            <div className="flex items-center">
              <button type="button" id={`vendor-hint-${r.key}-up`} aria-label={t('bookingRules.hints.moveUp', { n: i + 1 })} disabled={busy || i === 0} onClick={() => move(i, -1)}
                className={`${ICON_BUTTON} hover:text-neutral-900 dark:hover:text-neutral-100`}>
                <ArrowUp size={14} aria-hidden />
              </button>
              <button type="button" id={`vendor-hint-${r.key}-down`} aria-label={t('bookingRules.hints.moveDown', { n: i + 1 })} disabled={busy || i === rows.length - 1} onClick={() => move(i, 1)}
                className={`${ICON_BUTTON} hover:text-neutral-900 dark:hover:text-neutral-100`}>
                <ArrowDown size={14} aria-hidden />
              </button>
              <button type="button" aria-label={t('bookingRules.hints.remove', { n: i + 1 })} disabled={busy} onClick={() => remove(i)}
                className={`${ICON_BUTTON} hover:text-red-600`}>
                <Trash2 size={14} aria-hidden />
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button ref={addButton} type="button" variant="outline" disabled={busy || rows.length >= MAX_VENDOR_HINTS} onClick={add}>
          <Plus size={14} aria-hidden /> {t('bookingRules.hints.add')}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void save()}>{t('common.save')}</Button>
      </div>
    </section>
  )
}
