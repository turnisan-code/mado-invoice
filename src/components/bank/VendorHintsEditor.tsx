'use client'

// Einstellungen → „Buchungsregeln“ → „Lieferanten-Hinweise (KI)“ (PR 9c, decision D17): the
// vendor behind a payment service's prefix in the bank text, and the country it supplies from.
// Claude reads every hint (lib/expenses/classifier.ts), the first whose prefix the counterparty
// holds gives the guards its country (lib/expenses/classifier-guards.ts matchVendorHint): a wrong
// hint is a one-row edit here, not a code change. Checked as the server reads them
// (lib/expenses/vendor-hints.ts parseVendorHints) and saved in the owner's order
// (settings.vendor_hints) through the Supabase client, as „Eigene Geschäftskonten“ are.
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { createClient } from '@/lib/supabase/client'
import { useT } from '@/lib/i18n/client'
import { parseVendorHints, MAX_VENDOR_HINTS } from '@/lib/expenses/vendor-hints'
import type { VendorHint } from '@/lib/expenses/classifier-guards'

// A hint as the owner edits it; `key` is the list's own (never saved)
type Row = { key: number; prefix: string; name: string; country: string; note: string }
type Field = 'prefix' | 'name' | 'country' | 'note'

const rowOf = (h: VendorHint, key: number): Row => ({ key, prefix: h.prefix, name: h.name, country: h.country, note: h.note ?? '' })
const hintOf = (r: Row) => ({ prefix: r.prefix, name: r.name, country: r.country, note: r.note })
const blank = (r: Row) => !r.prefix.trim() && !r.name.trim() && !r.country.trim() && !r.note.trim()

export default function VendorHintsEditor({ settingsId, hints }: { settingsId: string; hints: VendorHint[] }) {
  const { t } = useT()
  const router = useRouter()
  const [rows, setRows] = useState<Row[]>(() => hints.map(rowOf))
  const [busy, setBusy] = useState(false)
  const addButton = useRef<HTMLButtonElement>(null)
  // The row whose first field gets the focus once the list is drawn (one added, or the next after one removed)
  const focusNext = useRef<number | 'add' | null>(null)

  useEffect(() => {
    const target = focusNext.current
    if (target === null) return
    focusNext.current = null
    if (target === 'add') addButton.current?.focus()
    else document.getElementById(`vendor-hint-${target}-prefix`)?.focus()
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
    if (error) { toast.error(error.message); return }
    // As saved: trimmed, the country in capitals, empty rows gone
    setRows(parsed.map((h, i) => rowOf(h, kept[i].key)))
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

  return (
    <section className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-700 p-4 sm:p-6 space-y-3">
      <h2 className="text-sm font-semibold">{t('bookingRules.hints.title')}</h2>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bookingRules.hints.intro')}</p>
      {rows.length === 0 && <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bookingRules.hints.none')}</p>}
      <ul className="space-y-3">
        {rows.map((r, i) => (
          <li key={r.key} className="grid grid-cols-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_5rem_minmax(0,1.5fr)_2.25rem] gap-2 items-end">
            {input(r, i + 1, 'prefix', t('bookingRules.hints.prefix'), { placeholder: 'PAYPAL *', maxLength: 60 })}
            {input(r, i + 1, 'name', t('bookingRules.hints.name'), { maxLength: 120 })}
            {input(r, i + 1, 'country', t('bookingRules.hints.country'), { placeholder: 'AT', maxLength: 10 })}
            {input(r, i + 1, 'note', t('bookingRules.hints.note'), { maxLength: 300 })}
            <button type="button" aria-label={t('bookingRules.hints.remove', { n: i + 1 })} disabled={busy} onClick={() => remove(i)}
              className="h-9 w-9 flex items-center justify-center rounded-md text-neutral-500 hover:text-red-600 disabled:opacity-40">
              <Trash2 size={14} aria-hidden />
            </button>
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
