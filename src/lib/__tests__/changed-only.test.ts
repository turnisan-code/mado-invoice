// Settings left open on a computer still show the IBAN from before it was changed on the phone. Saving the bank's name
// there wrote all four fields, and the old IBAN was on the next invoice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbErrorMessage } from '@/lib/api-errors'
import { saveProject } from '@/lib/services/projects'
import { changedOnly, knownAfter } from '@/lib/utils/changed-only'
import { isValidBic, isValidIban, normalizeBic, normalizeIban, normalizeVatId } from '@/lib/utils/validation'

// Node has it, the types installed for Node don't
const { stripTypeScriptTypes } = nodeModule as unknown as { stripTypeScriptTypes: (code: string) => string }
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
  const [, filledFrom] = /const known = useRef<object>\((\{ \.\.\.settings, [^\n]+\})\)\n/.exec(form)!
  // An IBAN stored with spaces is no change either: written without them it would be the old one, put back
  const stored = { iban: 'AT61 1904 3002 3457 3201', bic: 'bkau at ww', uid_number: 'ATU 12345675', bank_name: 'Bank' }
  const known = new Function('settings', 'normalizeIban', 'normalizeBic', 'normalizeVatId', `return ${stripTypeScriptTypes(`(${filledFrom})`)}`)(stored, normalizeIban, normalizeBic, normalizeVatId)
  assert.deepEqual(changedOnly({ iban: normalizeIban(stored.iban), bic: normalizeBic(stored.bic), uid_number: normalizeVatId(stored.uid_number), bank_name: 'Bank AG' }, known), { bank_name: 'Bank AG' })
  assert.match(body('saveSection'), /known\.current = knownAfter\(known\.current, change, !!error\)/)
})

test('a save whose answer got lost may be stored: the old value typed back after it is written, not called unchanged', () => {
  // The new IBAN is stored, the page says that it could not be saved, and the owner goes back to the old one
  let stored: object = { iban: 'old', bank_name: 'Bank' }, known: object = { ...stored }
  const save = (typed: object, answer: 'comes' | 'lost') => {
    const change = changedOnly(typed, known)
    stored = { ...stored, ...change }
    known = knownAfter(known, change, answer === 'lost')
    return change
  }
  save({ iban: 'new', bank_name: 'Bank' }, 'lost')
  assert.deepEqual(save({ iban: 'old', bank_name: 'Bank' }, 'comes'), { iban: 'old' })
  assert.deepEqual(stored, { iban: 'old', bank_name: 'Bank' })
  assert.deepEqual(save({ iban: 'old', bank_name: 'Bank' }, 'comes'), {}, 'known again once an answer came')
  // A project's dialog stays open after the error, and an hourly rate goes the same way
  assert.match(component('projects/ProjectDialog.tsx'), /const change = changedOnly\(row, known\.current\)\n\s+const \{ error \} = await saveProject\(supabase, change, opened\.id\)\n\s+known\.current = knownAfter\(known\.current, change, !!error\)/)
})

// A section's own save, taken out of the form and run: what it writes when these fields stand in it
async function writes(section: string, fields: object, known: object): Promise<object[]> {
  const written: object[] = []
  const real: Record<string, unknown> = {
    ...fields, known: { current: known }, settings: { id: 's1' }, changedOnly, knownAfter, normalizeIban, normalizeBic, isValidIban, isValidBic, Object, Math, parseFloat, parseInt, toast: { success() {} },
    supabase: { from: () => ({ update: (change: object) => ({ eq: async () => { written.push(change); return { error: null } } }) }) },
  }
  const scope = new Proxy(real, { has: () => true, get: (all, name) => (typeof name === 'symbol' ? undefined : name in all ? all[name] : () => {}) })
  const code = ['saveSection', section].map(name => { const from = form.indexOf(`async function ${name}(`); return form.slice(from, form.indexOf('\n  }\n', from) + 4) }).join('\n')
  await new Function('scope', `with (scope) { return (() => { ${stripTypeScriptTypes(code)}; return ${section}() })() }`)(scope)
  return written
}

test('what makes sense only together is written together, as it stands in the form', async () => {
  // Both changed on the phone since: neither the BIC of that account nor its days may end up beside what is typed here
  const account = { iban: 'AT611904300234573201', bic: 'BKAUATWW', bank_name: 'Bank', bank_account_holder: null }
  const banking = { ...account, bank_account_holder: '' }
  assert.deepEqual(await writes('saveBankingSection', { banking: { ...banking, iban: 'AT48 3200 0000 1234 5864' } }, account), [{ ...account, iban: 'AT483200000012345864' }])
  assert.deepEqual(await writes('saveBankingSection', { banking: { ...banking, bank_name: 'Bank AG' } }, account), [{ bank_name: 'Bank AG' }], 'a name alone leaves the IBAN')
  assert.deepEqual(await writes('saveBankingSection', { banking: { ...banking, bic: 'BKAUATWWXXX' } }, account), [{ bic: 'BKAUATWWXXX' }])
  const offer = { default_skonto_percent: 3, default_skonto_days: 8 }
  assert.deepEqual(await writes('saveTerms', { terms: { default_skonto_percent: '5', default_skonto_days: '8' } }, offer), [{ default_skonto_percent: 5, default_skonto_days: 8 }])
  assert.deepEqual(await writes('saveTerms', { terms: { default_skonto_percent: '3', default_skonto_days: '10' } }, offer), [{ default_skonto_percent: 3, default_skonto_days: 10 }])
  assert.deepEqual(await writes('saveTerms', { terms: { default_skonto_percent: '3', default_skonto_days: '8' } }, offer), [])
})

test('a next number typed by hand and a language chosen are written even if this page knows the same value', () => {
  // The number may have been used up meanwhile, and the menu may have switched the language
  assert.match(form, /saveSection\(config, \{ \.\.\.counters, \.\.\.years \}\)/)
  assert.match(form, /\}, defaults\.ui_language !== lang \? \{ ui_language: defaults\.ui_language \} : \{\}\)/)
})

test('a project writes only what was changed as well: an old hourly rate would price the hours not billed yet', async () => {
  const dialog = component('projects/ProjectDialog.tsx')
  assert.match(dialog, /const \[opened\] = useState\(project\)/)
  assert.match(dialog, /const known = useRef<object>\(project \?\? \{\}\)/)
  const writes: object[] = []
  const supabase = { from: () => ({ update: (row: object) => ({ eq: async () => { writes.push(row); return { error: null } } }) }) } as unknown as SupabaseClient
  assert.deepEqual(await saveProject(supabase, { budget_hours: 20 }, 'p1'), { id: 'p1', error: null })
  assert.deepEqual(await saveProject(supabase, {}, 'p1'), { id: 'p1', error: null })
  assert.deepEqual(writes, [{ budget_hours: 20 }], 'nothing changed, nothing written')
})

test('a client is written whole, as that confirms what Claude changed on it, so its form starts from what is stored now', () => {
  assert.match(component('forms/ClientForm.tsx'), /saveClient\(supabase, payload, client\.id\)/)
  const section = component('layout/ClientEditSection.tsx')
  assert.match(section, /<ClientForm client=\{editing\}/)
  assert.match(section, /\(editing \?\? client\)\.mcp_written_at/, 'and what Claude changed since is said above it')
})

test('without an answer the client\'s form does not open with what the page shows: saved, that would put the old address back', async () => {
  const section = component('layout/ClientEditSection.tsx')
  const from = section.indexOf('async function edit()')
  const edit = stripTypeScriptTypes(section.slice(from, section.indexOf('\n  }\n', from) + 4))
  // „Bearbeiten“ pressed on a page that still shows the old address, and what the database answers
  const press = async (answer: object) => {
    const did: unknown[] = []
    const query: object = new Proxy({}, { get: (_, step) => (step === 'then' ? (done: (a: object) => void) => done(answer) : () => query) })
    const run = new Function('client', 'createClient', 'setOpening', 'setEditing', 'toast', 'dbErrorMessage', 't', 'router', `return (async () => { ${edit}; await edit() })()`)
    await run({ id: 'c1', address_line1: 'old' }, () => query, () => {}, (c: unknown) => did.push(c), { error: (text: string) => did.push(text) }, dbErrorMessage, (key: string) => key, { refresh: () => did.push('page loaded anew') })
    return did
  }
  assert.deepEqual(await press({ data: { id: 'c1', address_line1: 'new' }, error: null }), [{ id: 'c1', address_line1: 'new' }])
  for (const message of ['TypeError: Failed to fetch', 'TimeoutError: signal timed out']) assert.deepEqual(await press({ data: null, error: { code: '', message } }), ['messages.network'], message)
  assert.deepEqual(await press({ data: null, error: null }), ['page loaded anew'], 'deleted meanwhile')
})
