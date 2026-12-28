// What was typed in Settings, the booking rules or a client's form is not lost to a tap on the menu:
// which taps ask first (src/components/ui/leave.ts, LeaveGuard.tsx).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { leavesPage } from '@/components/ui/leave'

const PAGE = 'https://mado.example/settings?section=banking#top'
const tap = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }
const link = (href: string, more: { target?: string; download?: boolean } = {}) => ({ href, target: '', download: false, ...more })
const source = (file: string) => readFileSync(new URL(`../../components/${file}`, import.meta.url), 'utf8')

describe('unsaved entries', () => {
  it('a link to another page asks, also one that loads anew', () => {
    for (const href of ['https://mado.example/invoices', '/dashboard', '/settings/rules', '/api/gmail/auth', 'https://other.example/'])
      assert.equal(leavesPage(link(href), tap, PAGE), true, href)
    assert.equal(leavesPage(link('/invoices', { target: '_self' }), tap, PAGE), true)
  })

  it('a link that leaves the page where it is does not', () => {
    for (const href of ['/settings?section=integrations', '#bank', PAGE, 'mailto:office@example.test', 'tel:+4312345'])
      assert.equal(leavesPage(link(href), tap, PAGE), false, href)
    assert.equal(leavesPage(link('/invoices', { target: '_blank' }), tap, PAGE), false)
    assert.equal(leavesPage(link('/api/export/accounting', { download: true }), tap, PAGE), false)
    for (const key of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey'] as const) assert.equal(leavesPage(link('/invoices'), { ...tap, [key]: true }, PAGE), false, key)
    assert.equal(leavesPage(link('/invoices'), { ...tap, button: 1 }, PAGE), false)
  })

  it('Settings, the booking rules and the client form ask; „Abbrechen“ of the form does not', () => {
    assert.match(source('forms/SettingsForm.tsx'), /<LeaveGuard when=\{unsaved\} \/>/)
    assert.match(source('bank/BookingRulesEditor.tsx'), /<LeaveGuard when=\{unsaved\} \/>/)
    assert.match(source('forms/ClientForm.tsx'), /<LeaveGuard when=\{isDirty\} \/>/)
    assert.match(source('forms/ClientForm.tsx'), /<Link href="\/clients" data-leaves=""/)
  })
})
