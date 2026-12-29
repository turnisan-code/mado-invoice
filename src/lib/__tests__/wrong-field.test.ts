// A form that can't be saved yet says why at the field it is about, which is marked and gets the cursor. Before, only
// a message at the edge of the screen said it for a few seconds: „Gültigen Betrag eingeben.“, with no field marked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateSchedule, type ScheduleFormValues } from '@/components/recurring/schedule-form'
import { makeT } from '@/lib/i18n'
import { expenseProblem, projectProblem, timeEntryProblem, type ExpenseValues, type ProjectValues } from '@/lib/services/projects'

const code = (file: string) => readFileSync(join(import.meta.dirname, '../../components', file), 'utf8')

// Every value a rule turns down, by the field it names
const project = (v: Partial<ProjectValues>) => projectProblem({ client_id: 'c1', name: 'Podcast', status: 'active', hourly_rate: 90, budget_hours: 10, budget_amount: 900, notes: '', ...v })
const time = (v: Partial<Parameters<typeof timeEntryProblem>[0]>) => timeEntryProblem({ project_id: 'p1', date: '2027-01-04', minutes: 60, rate: null, ...v })
const expense = (v: Partial<ExpenseValues>) => expenseProblem({ date: '2027-01-04', description: 'Zugticket', net_amount: 40, vat_rate: 10, billable: true, markup_percent: null, ...v })
const schedule = (v: Partial<ScheduleFormValues>) => validateSchedule({ name: 'Betreuung', interval: 'monthly', next_date: '2027-01-01', anchor_day: null, end_date: '', in_advance: false, mode: 'draft', ...v }, null)

const RULES = {
  project: [project, [['client_id', ''], ['name', ' '], ['hourly_rate', -1], ['budget_hours', -1], ['budget_amount', -0.01]]],
  time: [time, [['project_id', ''], ['date', ''], ['minutes', null], ['rate', -1]]],
  expense: [expense, [['date', ''], ['description', ' '], ['net_amount', null], ['net_amount', 0], ['net_amount', -5], ['markup_percent', -1], ['markup_percent', 1001]]],
  schedule: [schedule, [['name', ' '], ['next_date', ''], ['end_date', '2026-11-30']]],
} as const

test('a rule names the field it is about, with a sentence in both languages', () => {
  for (const [name, [rule, bad]] of Object.entries(RULES)) {
    const check = rule as (v: Record<string, unknown>) => ReturnType<typeof project>
    assert.equal(check({}), null, name)
    for (const [field, value] of bad) {
      const problem = check({ [field]: value })
      assert.equal(problem?.field, field, `${name}: ${field} = ${value}`)
      for (const lang of ['de', 'en'] as const) assert.match(makeT(lang)(problem!.why), /^\S.* .*\.$/, problem!.why)
    }
  }
})

// The day of a payment or a refund, asked before the amount
const PAID_ON = /const issue = paymentDateIssue\(\w+, today\(\)\)\n\s*if \(issue\) \{ wrong\.say\(\{ field: 'date', why: issue === 'required' \? 'lifecycle\.payments\.dateRequired' : 'lifecycle\.payments\.dateFuture' \}\); return \}\n[^\n]*\n\s*/.source
// Which form asks which rule, and where its fields stand; the last three check for themselves
const FORMS: [form: string, says: RegExp, fields: readonly string[], fieldsIn?: string][] = [
  ['projects/ProjectDialog.tsx', /const invalid = projectProblem\(values\)\n\s*if \(invalid\) \{ wrong\.say\(invalid\); return \}/, RULES.project[1].map(([f]) => f)],
  ['projects/TimeEntryDialog.tsx', /const problem = timeEntryProblem\([^\n]*\n\s*if \(problem\) wrong\.say\(problem\)\n\s*if \(problem \|\| minutes === null\) return/, RULES.time[1].map(([f]) => f)],
  ['projects/ExpenseDialog.tsx', /const problem = expenseProblem\(values\)\n\s*if \(problem\) \{ wrong\.say\(problem\); return \}/, RULES.expense[1].map(([f]) => f)],
  ['recurring/MakeRecurringDialog.tsx', /const invalid = validateSchedule\([^\n]*\n\s*if \(invalid\) \{ wrong\.say\(invalid\); return \}/, RULES.schedule[1].map(([f]) => f)],
  ['recurring/RecurringList.tsx', /const invalid = validateSchedule\([^\n]*\n\s*if \(invalid\) \{ wrong\.say\(invalid\); return \}/, RULES.schedule[1].map(([f]) => f), 'recurring/MakeRecurringDialog.tsx'],
  ['projects/StatementDialog.tsx', /wrong\.say\(\{ field: to \? 'from' : 'to', why: 'projects\.statement\.rangeInvalid' \}\); return/, ['from', 'to']],
  ['layout/PaymentPanel.tsx', new RegExp(PAID_ON + /if \(!amt \|\| amt <= 0\) \{ wrong\.say\(\{ field: 'amount', why: 'payments\.invalidAmount' \}\); return \}/.source), ['date', 'amount']],
  ['layout/CreditNoteSettlement.tsx', new RegExp(PAID_ON + /if \(amt <= 0\) \{ wrong\.say\(\{ field: 'amount', why: 'payments\.invalidAmount' \}\); return \}/.source), ['date', 'amount']],
]

test('every form marks each field its rule can name, with the sentence below it, until something is changed', () => {
  for (const [form, says, named, fieldsIn = form] of FORMS) {
    assert.match(code(form), says, form)
    const fields = [...new Set(named)]
    for (const field of fields) {
      assert.equal(code(fieldsIn).split(`{...wrong.mark('${field}'`).length, 2, `${form} marks ${field}`)
      assert.equal(code(fieldsIn).split(`{wrong.why('${field}')}`).length, 2, `${form} says why at ${field}`)
    }
    // Spread last: what stands after it would take the mark away again
    for (const tag of code(fieldsIn).match(/\{\.\.\.wrong\.mark\([^\n]*\)\}[^\n]*/g) ?? []) assert.match(tag, /\)\}( \/>|>)?$/, `${form}: ${tag}`)
    assert.match(code(form), /wrong\.clear\(\)/, form)
  }
})

test('the mark is read out with the sentence and the hint, and the field gets the cursor', () => {
  const hook = code('ui/useWrongField.tsx')
  assert.match(hook, /useEffect\(\(\) => \{ if \(wrong\) place\.current\?\.focus\(\) \}, \[wrong\]\)/)
  assert.match(hook, /'aria-invalid': true as const, 'aria-describedby': hint \? `\$\{id\} \$\{hint\}` : id/)
  assert.match(hook, /: \{ 'aria-describedby': hint \}/)
  assert.match(hook, /<p id=\{id\} role="alert"/)
})
