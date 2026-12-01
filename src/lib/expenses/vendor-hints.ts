// The owner's „Lieferanten-Hinweise (KI)“ (settings.vendor_hints, PR 9c, decision D17) as they are
// saved and read: Claude reads every hint (lib/expenses/classifier.ts), and the first whose prefix
// the counterparty holds gives the guards its country (lib/expenses/classifier-guards.ts
// matchVendorHint). lib/expenses/input.ts re-exports the parser with what the routes accept.
//
// Pure and client-safe: the settings page can check a list as the server will.
import type { VendorHint } from './classifier-guards'
import { normalizeCountry } from './vat-origin'

// At most this many hints, each a prefix to find in the bank's counterparty, the vendor's name, the
// country it is established in ('' = Austria; two letters, as bookamat writes it: „uk“ → GB) and an
// optional note, each of a bounded length
export const MAX_VENDOR_HINTS = 100
const HINT_LIMITS = { prefix: 60, name: 120, note: 300 } as const

/**
 * A list of vendor hints as it is saved and read: each field trimmed, the country upper-cased and
 * normalised; a note left empty is none. null for anything else — not a list, more than
 * MAX_VENDOR_HINTS, an entry with a field it does not know, a prefix or name empty or too long, a
 * country that is no two letters, a note too long. Where the settings are read, null is no hints
 * (`?? []`): only a list this parser gave is ever saved.
 */
export function parseVendorHints(value: unknown): VendorHint[] | null {
  if (value == null) return []
  if (!Array.isArray(value) || value.length > MAX_VENDOR_HINTS) return null
  const out: VendorHint[] = []
  for (const v of value) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    if (Object.keys(o).some(k => !['prefix', 'name', 'country', 'note'].includes(k))) return null
    const text = (k: string, max: number, required: boolean): string | null => {
      const raw = o[k] ?? ''
      if (typeof raw !== 'string') return null
      const t = raw.trim()
      return t.length > max || (required && !t) ? null : t
    }
    const prefix = text('prefix', HINT_LIMITS.prefix, true)
    const name = text('name', HINT_LIMITS.name, true)
    const note = text('note', HINT_LIMITS.note, false)
    const rawCountry = text('country', 10, false)
    if (prefix === null || name === null || note === null || rawCountry === null) return null
    const country = rawCountry ? normalizeCountry(rawCountry) : ''
    if (country && !/^[A-Z]{2}$/.test(country)) return null
    out.push({ prefix, name, country, ...(note ? { note } : {}) })
  }
  return out
}

// The hints of the settings as read (settings.vendor_hints): a list this parser does not take is
// none — only a list it gave is ever saved
export const vendorHintsOf = (stored: unknown): VendorHint[] => parseVendorHints(stored) ?? []
