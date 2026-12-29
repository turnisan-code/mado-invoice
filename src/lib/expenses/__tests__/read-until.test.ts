// „Kontoauszug bis …“: the next export starts on that day, so another account read further must not move it.
// Made-up accounts only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSupabase, hasFilter, selected } from '@/lib/__tests__/fake-supabase'
import { lastRead, readUntil, type ReadUntil } from '@/lib/expenses/read-until'

const INVOICES = 'AT611904300234573201', SECOND = 'AT022050302101023600', PRIVATE = 'AT483200000012345864'
const line = (statement_iban: string, booked_on: string): ReadUntil => ({ statement_iban, booked_on })
const MAIN = [line(INVOICES, '2026-12-01'), line(INVOICES, '2026-12-14'), line(INVOICES, '2026-12-10')]
type Settings = Parameters<typeof readUntil>[1]

const CASES: [name: string, stored: ReadUntil[], Settings, until: ReadUntil | null][] = [
  ['one account', MAIN, { iban: INVOICES }, MAIN[1]],
  ['its IBAN written with blanks', MAIN, { iban: 'at61 1904 3002 3457 3201' }, MAIN[1]],
  ['a second business account read further', [...MAIN, line(SECOND, '2026-12-28')], { iban: INVOICES, own_ibans: [SECOND] }, MAIN[1]],
  ['a private one read by mistake', [...MAIN, line(PRIVATE, '2026-12-28')], { iban: INVOICES }, MAIN[1]],
  ['no statement of the one on the invoices: the next business account', [line(SECOND, '2026-12-14'), line(PRIVATE, '2026-12-28')], { iban: INVOICES, own_ibans: [SECOND] }, line(SECOND, '2026-12-14')],
  ['of no business account: the newest line', [line(PRIVATE, '2026-12-14'), line(SECOND, '2026-12-10')], { iban: INVOICES }, line(PRIVATE, '2026-12-14')],
  ['no account in Settings', MAIN, null, MAIN[1]],
  ['nothing read yet', [], { iban: INVOICES }, null],
]

test('it is the day of the account on the invoices, however far another one was read', async () => {
  for (const [name, stored, settings, until] of CASES) {
    const { client } = fakeSupabase(op => {
      const rows = stored.filter(l => !hasFilter(op, 'eq', 'statement_iban') || hasFilter(op, 'eq', 'statement_iban', l.statement_iban))
      return { data: selected(op, rows.sort((a, b) => b.booked_on.localeCompare(a.booked_on)).slice(0, 1)) }
    })
    assert.deepEqual(await readUntil(client, settings), until, name)
  }
  // A read that fails is not „nothing read yet“
  await assert.rejects(readUntil(fakeSupabase(() => ({ error: { message: 'canceling statement', code: '57014' } })).client, { iban: INVOICES }))
})

test('a file read on the page moves it on by the same rule, and going back to an older one does not', () => {
  const own = [INVOICES, SECOND], until = line(INVOICES, '2026-12-14')
  assert.deepEqual(lastRead([until, line(INVOICES, '2026-12-18'), line(INVOICES, '2026-12-20')], own), line(INVOICES, '2026-12-20'))
  assert.deepEqual(lastRead([until, line(INVOICES, '2026-11-30')], own), until)
  assert.deepEqual(lastRead([until, line(SECOND, '2026-12-28')], own), until)
  // The first statement of the account that counts, after another one's
  assert.deepEqual(lastRead([line(PRIVATE, '2026-12-28'), until], own), until)
})

test('the dashboard and the upload box go by it', () => {
  const source = (file: string) => readFileSync(join(import.meta.dirname, '../../..', file), 'utf8')
  assert.match(source('app/(app)/dashboard/page.tsx'), /const statementUntil = \(await readUntil\(supabase, settings\)\)\?\.booked_on\n/)
  assert.match(source('app/(app)/bank/page.tsx'), /readUntil=\{await readUntil\(supabase, settings\)\}/)
  assert.match(source('components/bank/StatementPage.tsx'), /setUntil\(u => lastRead\(\[\.\.\.\(u \? \[u\] : \[\]\), \.\.\.\(r\.view\?\.lines \?\? \[\]\)\.map\(v => v\.line\)\], businessIbans\)\)/)
})
