// Settings left open on a computer still show the IBAN from before it was changed on the phone. Saving the bank's name
// there wrote all four fields, and the old IBAN was on the next invoice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { saveProject } from '@/lib/services/projects'
import { changedOnly } from '@/lib/utils/changed-only'

const component = (path: string) => readFileSync(join(import.meta.dirname, '../../components', path), 'utf8')
const form = component('forms/SettingsForm.tsx')

test('a save writes what was changed in the form, and nothing that only the stored row has differently by now', () => {
  const known = { iban: 'AT611904300234573201', bic: 'BKAUATWW', bank_name: null, bank_account_holder: 'Muster', next_invoice_number: 12, tags: ['a', 'b'] }
  const typed = { iban: known.iban, bic: known.bic, bank_name: 'Beispielbank', bank_account_holder: 'Muster' }
  assert.deepEqual(changedOnly(typed, known), { bank_name: 'Beispielbank' })
  assert.deepEqual(changedOnly({ ...typed, bank_name: null }, known), {}, 'nothing changed, nothing to write')
  assert.deepEqual(changedOnly({ bank_account_holder: null }, known), { bank_account_holder: null }, 'emptied')
  assert.deepEqual(changedOnly({ tags: ['a', 'b'] }, known), {}, 'a list by what is in it')
  assert.deepEqual(changedOnly({ tags: ['b', 'a'] }, known), { tags: ['b', 'a'] })
  assert.deepEqual(changedOnly({ website: null, reminder_fee: 0 }, known), { website: null, reminder_fee: 0 }, 'a column the page does not know is written')
})

test('every section of the settings saves that way, against the row its fields were filled from', () => {
  const body = (name: string) => {
    const from = form.indexOf(`async function ${name}(`)
    assert.ok(from > 0, name)
    return form.slice(from, form.indexOf('\n  }\n', from))
  }
  for (const name of ['saveBiz', 'saveContact', 'saveBankingSection', 'saveDocsSection', 'saveDefaults', 'saveTerms', 'saveReminders', 'saveFooter', 'saveTaxNotes', 'saveTemplates']) {
    assert.match(body(name), /await saveSection\(/, name)
    assert.doesNotMatch(body(name), /\.update\(/, name)
  }
  // A load of the page while the form is open brings a new row, but not into the fields
  assert.match(form, /const known = useRef<object>\(settings \?\? \{\}\)/)
  assert.match(body('saveSection'), /if \(!error\) known\.current = \{ \.\.\.known\.current, \.\.\.change \}/)
})

test('a next number typed by hand and a language chosen are written even if this page knows the same value', () => {
  // The number may have been used up meanwhile, and the menu may have switched the language
  assert.match(form, /saveSection\(config, \{ \.\.\.counters, \.\.\.years \}\)/)
  assert.match(form, /\}, defaults\.ui_language !== lang \? \{ ui_language: defaults\.ui_language \} : \{\}\)/)
})

test('a project writes only what was changed as well: an old hourly rate would price the hours not billed yet', async () => {
  const dialog = component('projects/ProjectDialog.tsx')
  assert.match(dialog, /const \[opened\] = useState\(project\)/)
  assert.match(dialog, /saveProject\(supabase, changedOnly\(row, opened\), opened\.id\)/)
  const writes: object[] = []
  const supabase = { from: () => ({ update: (row: object) => ({ eq: async () => { writes.push(row); return { error: null } } }) }) } as unknown as SupabaseClient
  assert.deepEqual(await saveProject(supabase, { budget_hours: 20 }, 'p1'), { id: 'p1', error: null })
  assert.deepEqual(await saveProject(supabase, {}, 'p1'), { id: 'p1', error: null })
  assert.deepEqual(writes, [{ budget_hours: 20 }], 'nothing changed, nothing written')
})

test('a client is written whole, as that confirms what Claude changed on it, so its form starts from what is stored now', () => {
  assert.match(component('forms/ClientForm.tsx'), /saveClient\(supabase, payload, client\.id\)/)
  const section = component('layout/ClientEditSection.tsx')
  assert.match(section, /from\('clients'\)\.select\('\*'\)\.eq\('id', client\.id\)[^\n]+\n\s+setOpening\(false\)\n\s+setEditing\(data \?\? client\)/)
  assert.match(section, /<ClientForm client=\{editing\}/)
  assert.match(section, /\(editing \?\? client\)\.mcp_written_at/, 'and what Claude changed since is said above it')
})
