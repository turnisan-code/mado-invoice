// A result told only once (an import, notes on issuing) comes back when the reload right after it failed, and never
// again (src/lib/utils/shown-once.ts). React itself runs the hook, on a page that is no more than its address.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { useShownOnce } from '@/lib/utils/shown-once'

const listens = { addEventListener() {}, removeEventListener() {} }
const window = { ...listens, location: { pathname: '/bank' }, HTMLIFrameElement: class {} }
const document = { ...listens, nodeType: 9, activeElement: null }
Object.assign(globalThis, { window, document })
const place = () => ({ ...listens, nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', textContent: '', ownerDocument: document }) as unknown as Element

// The component from when it appears until it goes: `rows` are what the page loaded, new ones with every load
function appears(key: string, rows: unknown[], fresh = false) {
  let [shown, tell]: ReturnType<typeof useShownOnce<string>> = [null, () => {}]
  function Component({ rows }: { rows: unknown[] }) {
    [shown, tell] = useShownOnce<string>(key, rows, fresh)
    return null
  }
  const root = createRoot(place())
  const loaded = (rows: unknown[]) => flushSync(() => root.render(createElement(Component, { rows })))
  loaded(rows)
  return { shows: () => shown, tell: (value: string | null) => flushSync(() => tell(value)), loaded, goes: () => flushSync(() => root.unmount()) }
}

test('told, and the reload failed: it is there again with „Erneut versuchen“, and not a third time', () => {
  const first = appears('a', [1])
  assert.equal(first.shows(), null)
  first.tell('3 Zahlungen')
  assert.equal(first.shows(), '3 Zahlungen')
  // The error page takes its place, at the same address
  first.goes()
  const again = appears('a', [2])
  assert.equal(again.shows(), '3 Zahlungen')
  again.goes()
  assert.equal(appears('a', [3]).shows(), null)
})

test('it stays until it is closed, and does not come back once the reload is there', () => {
  const page = appears('b', [1])
  page.tell('3 Zahlungen')
  page.loaded([1, 2])
  assert.equal(page.shows(), '3 Zahlungen')
  page.goes()
  assert.equal(appears('b', [3]).shows(), null)
})

test('closed, or with a new statement at hand, it does not come back either', () => {
  for (const [key, close, fresh] of [['c', true, false], ['d', false, true]] as const) {
    const page = appears(key, [1])
    page.tell('3 Zahlungen')
    if (close) page.tell(null)
    page.goes()
    assert.equal(appears(key, [2], fresh).shows(), null, key)
  }
})

test('told, and another page was opened before the reload was there: it was seen, and does not come back', () => {
  const page = appears('e', [1])
  page.tell('3 Zahlungen')
  // The router has the new address in place when the old page's component goes
  window.location.pathname = '/invoices'
  page.goes()
  window.location.pathname = '/bank'
  assert.equal(appears('e', [2]).shows(), null)
})
