'use client'

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { Select } from '@/components/ui/select'
import { formatMoney } from '@/lib/utils/document'
import { catalogueName, cataloguePrice, draftNames, nextSortOrder, type RateMap } from '@/lib/utils/catalogue'
import { useT } from '@/lib/i18n/client'
import { dbErrorMessage } from '@/lib/api-errors'
import type { DictKey } from '@/lib/i18n'
import type { CatalogueItem, Language, Unit, VatRate } from '@/types'
import { AutoTextarea } from './AutoTextarea'
import { keepAtField } from './list-place'
import { UNITS, VAT_RATES } from './model'

const EMPTY_DRAFT = { name_de: '', name_en: '', default_price: 0, unit: 'flat' as Unit, vat_rate: 20 as VatRate, category: '' }

// A line's description: free text over several lines, and while it is a single line a search of
// the catalogue (arrow keys pick, Escape closes, Enter on a highlighted entry takes it). It stays
// a textbox, the one role a textarea may have; aria-controls and aria-activedescendant tie the list to it.
export function CatalogueField({ value, language, items, rates, invalid, className, onChange, onPick, onItemCreated }: {
  value: string
  language: Language
  items: CatalogueItem[]
  // The client's own prices, shown (and taken) instead of the catalogue price.
  rates: RateMap
  invalid: boolean
  className: string
  onChange: (description: string) => void
  onPick: (item: CatalogueItem) => void
  onItemCreated: (item: CatalogueItem) => void
}) {
  const { t } = useT()
  const listId = useId()
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const newItemRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState(EMPTY_DRAFT)
  const [nameMissing, setNameMissing] = useState(false)
  const createInFlight = useRef(false)

  // Several lines are a written description, not a search.
  const searchable = (text: string) => !text.includes('\n')
  const q = value.toLowerCase()
  const matches = items.filter(i => {
    if (!i.active) return false
    const n = catalogueName(i, language).toLowerCase()
    return !q || n.includes(q) || i.name_de.toLowerCase().includes(q) || (i.name_en ?? '').toLowerCase().includes(q)
  })
  const shown = open && searchable(value)
  // Said when an item without a name is to be added, gone with the first letter of one.
  const noName = nameMissing && !draftNames(draft)
  const nameField = noName ? { 'aria-invalid': true, 'aria-describedby': `${listId}-name-error` } : {}

  // `value`: a text that grows by a line makes its field higher.
  useLayoutEffect(() => {
    if (shown && fieldRef.current && listRef.current) return keepAtField(fieldRef.current, listRef.current)
  }, [shown, value])

  // The small form comes below the entries: it is brought into view with its buttons, and again with its message.
  useEffect(() => { newItemRef.current?.scrollIntoView({ block: 'nearest' }) }, [adding, noName])

  function openList() {
    setOpen(true)
    setHighlight(-1)
  }

  function close() {
    setOpen(false)
    setAdding(false)
  }

  function pick(item: CatalogueItem) {
    onPick(item)
    setOpen(false)
  }

  function startAdding() {
    setAdding(true)
    setNameMissing(false)
  }

  async function createItem() {
    const names = draftNames(draft)
    if (!names) { setNameMissing(true); return }
    // A second tap while the first is on its way would save the item twice.
    if (createInFlight.current) return
    createInFlight.current = true
    const payload = {
      ...names,
      default_price: draft.default_price,
      unit: draft.unit,
      vat_rate: draft.vat_rate,
      category: draft.category.trim() || null,
      sort_order: nextSortOrder(items),
      active: true,
    }
    const { data, error } = await createClient().from('catalogue_items').insert(payload).select().single()
    createInFlight.current = false
    if (error) {
      console.error('[editor] catalogue item not created:', error.code, error.message)
      toast.error(dbErrorMessage(t, error))
      return
    }
    onItemCreated(data)
    pick(data)
    setAdding(false)
    setDraft(EMPTY_DRAFT)
    toast.success(t('builder.itemAdded'))
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!shown) {
      if (e.key === 'ArrowDown' && searchable(value)) { e.preventDefault(); openList() }
      return
    }
    const count = matches.length + 1
    // A long list scrolls: the marked entry is brought into view. The mouse marks only when it moves itself
    // (onMouseMove), not when the list moves under it.
    const mark = (to: number) => { e.preventDefault(); setHighlight(to); listRef.current?.querySelectorAll('button')[to]?.scrollIntoView({ block: 'nearest' }) }
    if (e.key === 'ArrowDown') mark((highlight + 1) % count)
    else if (e.key === 'ArrowUp') mark(highlight <= 0 ? count - 1 : highlight - 1)
    else if (e.key === 'Escape') { e.preventDefault(); close() }
    else if (e.key === 'Enter' && highlight >= 0) {
      e.preventDefault()
      if (highlight < matches.length) pick(matches[highlight])
      else startAdding()
    }
  }

  return (
    // The popup closes once focus has left both the description and the popup itself.
    <div className="relative min-w-0" onBlur={e => { if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) close() }}>
      <AutoTextarea
        ref={fieldRef}
        value={value}
        placeholder={t('builder.descriptionPlaceholder')}
        aria-label={t('builder.description')}
        aria-invalid={invalid || undefined}
        aria-controls={shown ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={shown && highlight >= 0 && highlight < matches.length ? `${listId}-${highlight}` : undefined}
        onChange={e => {
          onChange(e.target.value)
          setHighlight(-1)
          if (!open && searchable(e.target.value)) openList()
        }}
        onFocus={() => { if (searchable(value)) openList() }}
        onKeyDown={onKeyDown}
        className={className}
      />
      {shown && (
        <div ref={listRef} className="fixed z-50 w-[calc(100vw-2rem)] sm:w-96 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-lg shadow-lg overflow-auto">
          <div role="listbox" id={listId} aria-label={t('builder.catalogueItems')}>
            {matches.length === 0 && (
              <p className="px-3 py-4 text-xs text-neutral-500 dark:text-neutral-400 text-center">{t('builder.noItems')}</p>
            )}
            {matches.map((item, i) => (
              <button
                key={item.id}
                type="button"
                role="option"
                id={`${listId}-${i}`}
                aria-selected={highlight === i}
                tabIndex={-1}
                onMouseDown={e => e.preventDefault()}
                onMouseMove={() => setHighlight(i)}
                onClick={() => pick(item)}
                className={`w-full text-left px-3 py-2.5 sm:py-2 text-sm flex justify-between items-center gap-3 ${highlight === i ? 'bg-neutral-100 dark:bg-neutral-800' : 'hover:bg-neutral-50 dark:hover:bg-neutral-800'}`}
              >
                <span className="min-w-0 truncate">{catalogueName(item, language)}</span>
                <span className="text-xs text-neutral-500 dark:text-neutral-400 shrink-0 text-right">
                  {formatMoney(cataloguePrice(item, rates))}/{t(`units.${item.unit}` as DictKey)}
                  {rates[item.id] !== undefined && <span className="block text-[11px]">{t('rates.clientRate')}</span>}
                </span>
              </button>
            ))}
          </div>
          <div className="border-t border-neutral-100 dark:border-neutral-800">
            {adding ? (
              <div ref={newItemRef} className="p-3 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <Input value={draft.name_de} onChange={e => setDraft(d => ({ ...d, name_de: e.target.value }))} placeholder={t('builder.nameDe')} aria-label={t('builder.nameDeLabel')} autoFocus {...nameField} />
                  <Input value={draft.name_en} onChange={e => setDraft(d => ({ ...d, name_en: e.target.value }))} placeholder={t('builder.nameEn')} aria-label={t('builder.nameEnLabel')} {...nameField} />
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <MoneyInput value={draft.default_price} onValueChange={n => setDraft(d => ({ ...d, default_price: n ?? 0 }))} placeholder={t('builder.price')} aria-label={t('builder.price')} className="col-span-2 sm:col-span-1" />
                  <Select value={draft.unit} onChange={e => setDraft(d => ({ ...d, unit: e.target.value as Unit }))} aria-label={t('builder.unit')}>
                    {UNITS.map(u => <option key={u} value={u}>{t(`units.${u}`)}</option>)}
                  </Select>
                  <Select value={draft.vat_rate} onChange={e => setDraft(d => ({ ...d, vat_rate: parseInt(e.target.value) as VatRate }))} aria-label={t('builder.vatRate')}>
                    {VAT_RATES.map(r => <option key={r} value={r}>{r}%</option>)}
                  </Select>
                </div>
                <Input value={draft.category} onChange={e => setDraft(d => ({ ...d, category: e.target.value }))} placeholder={t('builder.category')} aria-label={t('builder.category')} />
                {noName && <p id={`${listId}-name-error`} role="alert" className="text-xs text-red-600 dark:text-red-400">{t('catalogue.nameRequired')}</p>}
                <div className="flex gap-2">
                  <Button type="button" onMouseDown={e => e.preventDefault()} onClick={() => void createItem()}>{t('builder.addAndUse')}</Button>
                  <Button type="button" variant="outline" onMouseDown={e => e.preventDefault()} onClick={() => setAdding(false)}>{t('common.cancel')}</Button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={e => e.preventDefault()}
                onMouseMove={() => setHighlight(matches.length)}
                onClick={startAdding}
                className={`w-full text-left px-3 py-2.5 text-xs text-neutral-600 dark:text-neutral-400 flex items-center gap-1.5 ${highlight === matches.length ? 'bg-neutral-100 dark:bg-neutral-800' : 'hover:bg-neutral-50 dark:hover:bg-neutral-800'}`}
              >
                <Plus size={12} /> {t('builder.newCatalogueItem')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
