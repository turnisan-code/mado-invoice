// What was changed in a form against the row it was filled from. A save writes nothing else: the rest may have been
// changed on another device since, and settings left open on a computer would put back the IBAN changed on the phone.
export function changedOnly<T extends object>(row: T, known: object): Partial<T> {
  const was = known as Record<string, unknown>
  return Object.fromEntries(Object.entries(row).filter(([column, value]) => JSON.stringify(was[column]) !== JSON.stringify(value))) as Partial<T>
}
