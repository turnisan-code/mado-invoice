// The list of catalogue items under a line's description is fixed to the window. As the page scrolls or a phone's
// keyboard comes it goes along with its field, and no entry of it lies where it can't be seen or tapped.
// Made-up data only.
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { keepAtField, listPlace } from '../../components/forms/builder/list-place'

const LIST = 288
const globals = globalThis as unknown as { window?: unknown }
afterEach(() => { delete globals.window })

// A window with one field, 40 px high, at `top`; the keyboard takes `keys` of what can be seen of it
function page({ width = 1280, height = 900, top = 300 } = {}) {
  const view = Object.assign(new EventTarget(), { offsetTop: 0, height })
  const window = Object.assign(new EventTarget(), { innerHeight: height, visualViewport: view, matchMedia: () => ({ matches: width < 640 }) })
  globals.window = window
  const at = { top, height: 40 }
  const field = { getBoundingClientRect: () => ({ left: 46, top: at.top, bottom: at.top + at.height }) } as unknown as HTMLElement
  const style: Record<string, string> = {}
  return {
    style, field, list: { style } as unknown as HTMLElement,
    scroll(by: number) { at.top -= by; window.dispatchEvent(new Event('scroll')) },
    keyboard(keys: number, offsetTop = 0) { Object.assign(view, { height: height - keys, offsetTop }); view.dispatchEvent(new Event(offsetTop ? 'scroll' : 'resize')) },
  }
}

test('the list goes along with its field while the page scrolls, until it is closed', () => {
  const p = page({ top: 650 })
  const end = keepAtField(p.field, p.list)
  assert.deepEqual([p.style.top, p.style.transform, p.style.left], ['646px', 'translateY(-100%)', '46px']) // above, 4 px off the field
  p.scroll(120)
  assert.deepEqual([p.style.top, p.style.transform], ['574px', 'none']) // room for it below the field now
  p.scroll(140)
  assert.equal(p.style.top, '434px')
  end()
  p.scroll(100)
  assert.equal(p.style.top, '434px')
})

test('with the phone’s keyboard open the list ends above it, or goes above the field', () => {
  const p = page({ width: 402, height: 874, top: 230 })
  keepAtField(p.field, p.list)
  assert.deepEqual([p.style.top, p.style.maxHeight, p.style.left], ['274px', `${LIST}px`, '1rem'])
  p.keyboard(380) // 494 of 874 left to see
  assert.deepEqual([p.style.top, p.style.maxHeight], ['274px', '212px'])
  p.scroll(-100)
  assert.deepEqual([p.style.top, p.style.transform], ['326px', 'translateY(-100%)'])
  p.keyboard(380, 120) // the part seen moves down inside the window, as Safari does it
  assert.deepEqual([p.style.top, p.style.maxHeight], ['374px', '232px'])
  p.keyboard(0)
  assert.deepEqual([p.style.top, p.style.maxHeight], ['374px', `${LIST}px`])
})

test('without a keyboard it stands below the field where it fits, else above, and inside the window', () => {
  for (const height of [500, 700, 900, 1180]) for (let top = 0; top <= height - 40; top += 10) {
    const field = { top, bottom: top + 40 }
    const place = listPlace(field, { top: 0, bottom: height }, height)
    const above = place.transform !== 'none', most = Number(/^(?:min\(288px, )?(-?\d+)px/.exec(place.maxHeight)![1])
    if (field.bottom + LIST <= height) assert.equal(above, false, `${height}: ${top}`)
    else assert.equal(above, top > height - field.bottom, `${height}: ${top}: the side with more room`)
    assert.ok(most <= (above ? top : height - field.bottom) - 4, `${height}: ${top}: ${most} px`)
  }
})

test('the description’s list is kept at its field, also when the text grows by a line', () => {
  const code = readFileSync(join(import.meta.dirname, '../../components/forms/builder/CatalogueField.tsx'), 'utf8')
  assert.match(code, /useLayoutEffect\(\(\) => \{\n\s*if \(shown && fieldRef\.current && listRef\.current\) return keepAtField\(fieldRef\.current, listRef\.current\)\n\s*\}, \[shown, value\]\)/)
  assert.match(code, /<AutoTextarea\n\s*ref=\{fieldRef\}/)
  assert.match(code, /<div ref=\{listRef\} className="fixed /)
  // The small form for a new item, under the entries: its buttons are in view when it opens and when it asks for a name
  assert.match(code, /useEffect\(\(\) => \{ newItemRef\.current\?\.scrollIntoView\(\{ block: 'nearest' \}\) \}, \[adding, noName\]\)/)
  assert.match(code, /<div ref=\{newItemRef\}/)
})

test('the entry the arrow keys mark is brought into view, and a resting mouse does not take the mark back', () => {
  const code = readFileSync(join(import.meta.dirname, '../../components/forms/builder/CatalogueField.tsx'), 'utf8')
  assert.match(code, /const mark = \(to: number\) => \{ e\.preventDefault\(\); setHighlight\(to\); listRef\.current\?\.querySelectorAll\('button'\)\[to\]\?\.scrollIntoView\(\{ block: 'nearest' \}\) \}/)
  for (const key of ['ArrowDown', 'ArrowUp']) assert.match(code, new RegExp(`e\\.key === '${key}'\\) mark\\(`))
  // As the list scrolls under it, the browser says the mouse entered another entry, though it never moved
  assert.doesNotMatch(code, /onMouse(Enter|Over)=/)
})
