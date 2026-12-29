// Pure number helpers (no React, no path aliases) so the bank-statement modules can run under plain node.

// Accepts Austrian and English notation: "1.234,56", "12,5", "12.5", "1,234.56".
// With both separators present the last one is the decimal separator; a separator that
// occurs more than once on its own is a thousands separator. With more than one of them the
// digits stand in groups of three, else it is a slip of the finger ("12,50,"): no number.
export function parseLocaleNumber(raw: string): number | null {
  // Of separators typed right after one another the last one counts: „12,,50“
  const s = raw.replace(/[\s€$£%]/g, '').replace(/[.,]+(?=[.,])/g, '')
  if (!s) return null
  const commas = (s.match(/,/g) ?? []).length
  const dots = (s.match(/\./g) ?? []).length
  if (commas + dots > 1 && !/^-?\d{1,3}([.,])\d{3}(\1\d{3})*((?!\1)[.,]\d*)?$/.test(s)) return null
  let normalized: string
  if (commas && dots) {
    const commaIsDecimal = s.lastIndexOf(',') > s.lastIndexOf('.')
    const decimalCount = commaIsDecimal ? commas : dots
    if (decimalCount > 1) return null
    normalized = commaIsDecimal ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')
  } else if (commas) {
    normalized = commas === 1 ? s.replace(',', '.') : s.replace(/,/g, '')
  } else {
    // A lone dot followed by exactly three digits is the Austrian thousands dot ("1.500" = 1500),
    // but not after a zero ("0.250"); a comma stays the decimal separator ("1,500" = 1.5).
    const thousandsDot = dots === 1 && /^-?[1-9]\d{0,2}\.\d{3}$/.test(s)
    normalized = dots === 1 && !thousandsDot ? s : s.replace(/\./g, '')
  }
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(normalized)) return null
  const n = Number(normalized)
  return Number.isFinite(n) ? n : null
}

export function formatLocaleNumber(n: number | null, decimals: number): string {
  if (n === null || Number.isNaN(n)) return ''
  return new Intl.NumberFormat('de-AT', { minimumFractionDigits: 0, maximumFractionDigits: decimals, useGrouping: false }).format(n)
}

// The one definition; utils/document.ts re-exports it (that module imports '@/types' and
// cannot be loaded by node for verification). Half away from zero like Postgres and MoneyInput,
// so −1.005 and 1.005 round alike; toPrecision drops binary noise (1234.565 × 100 = 123456.4999…),
// and `|| 0` avoids a −0 that would print as "-0,00 €".
export const roundCents = (n: number) => (Math.sign(n) * Math.round(Number((Math.abs(n) * 100).toPrecision(15)))) / 100 || 0
