// The browser stores money itself, and the answer can get lost on its way back: the page reads „Load failed“, though the
// row is there. So what was typed gets its ids here and keeps them from try to try until the page knows it is stored: a
// second try meets the first one's rows and stores no others (insertPayments, recordRefund in lib/services/payments.ts).
export function tryIds() {
  let ids: Record<string, string[]> = {}
  return {
    // `shown`: what the page lists. Once it lists a try's row, the same typed again is another payment.
    give: <T extends object>(rows: T[], shown: readonly { id: string }[]): (T & { id: string })[] => {
      const typed = JSON.stringify(rows)
      if (shown.some(row => ids[typed]?.includes(row.id))) delete ids[typed]
      const own = (ids[typed] ??= rows.map(() => crypto.randomUUID()))
      return rows.map((row, i) => ({ ...row, id: own[i] }))
    },
    stored: () => { ids = {} },
  }
}
