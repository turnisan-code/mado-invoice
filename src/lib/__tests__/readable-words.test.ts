// Words stay readable in light and dark: every colour set on words has a contrast of at least 4.5 to 1 (WCAG 2.1 AA) against
// the background named with it or round it, else against the white page or the dark card, under the mouse too. Icons are left
// out: they may be paler.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const SRC = join(import.meta.dirname, '..', '..')

// ── The colours as Tailwind defines them (oklch) and their brightness ────────
const theme = readFileSync(join(SRC, '..', 'node_modules', 'tailwindcss', 'theme.css'), 'utf8')
const colours = new Map([...theme.matchAll(/--color-([a-z]+-\d+): oklch\(([\d.]+)% ([\d.]+) ([\d.]+)\)/g)].map(m => [m[1], brightness(+m[2] / 100, +m[3], +m[4])]))
colours.set('white', 1).set('black', 0)

function brightness(L: number, C: number, H: number): number {
  const a = C * Math.cos((H * Math.PI) / 180), b = C * Math.sin((H * Math.PI) / 180)
  const [l, m, s] = [L + 0.3963377774 * a + 0.2158037573 * b, L - 0.1055613458 * a - 0.0638541728 * b, L - 0.0894841775 * a - 1.291485548 * b].map(v => v ** 3)
  const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
  const [r, g, bl] = rgb.map(v => Math.min(1, Math.max(0, v)))
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl
}
const contrast = (words: string, back: string) => {
  const [x, y] = [colours.get(words)!, colours.get(back)!].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

// ── Every class text that colours something ──────────────────────────────────
const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(f => /\.(tsx|ts)$/.test(f) && !/__tests__|components\/pdf\//.test(f)).map(f => join(SRC, f))

// The client's web page and the last error page have no dark side
const LIGHT_ONLY = /app\/(portal\/|global-error)/
// What is off or over is pale on purpose; the rest stands on a ground of its own or is an icon
const PALE = [
  "'text-neutral-400 dark:text-neutral-500 line-through'", // the address of an expired link
  "'text-neutral-400 dark:text-neutral-500'}`}>\n", // a setting that does not apply to the chosen number format
  '"text-[11px] text-neutral-300 dark:text-neutral-600">{active.label}',
  '"text-sm font-semibold text-white dark:text-neutral-900">{initials}', // a client's initials on their dark square
  '`${INVALID_CLS} text-red-500`', // the mark on a line's date button, an icon
  "'border-blue-300 dark:border-blue-700 text-blue-500'",
]

type Pale = { at: string; words: string; back: string; theme: 'light' | 'dark'; ratio: number }

// Icons need 3 to 1 and are looked at by eye: the icon itself, what holds nothing but an icon, the colour of an icon by name
function onlyIcon(source: string, from: number, to: number, classes: string): boolean {
  const tag = source.slice(source.lastIndexOf('<', from), source.indexOf('>', to) + 1)
  return /^<[A-Z]\w*\b[^>]*\bsize=\{/.test(tag) || /\baria-hidden\b(?!="false")/.test(tag)
    || (/(^|\s)([\w-]+:)?w-\d+(\s|$)/.test(classes) && /items-center justify-center/.test(classes))
    || /^[^<]*>\s*<[A-Z]\w* size=\{\d+\}[^>]*\/>\s*(<span className="sr-only">[^\n]*<\/span>\s*)?<\//.test(source.slice(to))
    || /(\bicon: |\bcolor: |_ICON_CLS = [^\n]*)$/.test(source.slice(source.lastIndexOf('\n', from), from))
}

// The light backgrounds of the element nearest round a place: a chip, a row while it is highlighted
function round(file: string, source: string) {
  const found: { from: number; to: number; backs: string[] }[] = []
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n)) {
      const backs = [...n.openingElement.getText().matchAll(/(?<=[\s"'`])bg-([a-z]+-\d+|white|black)(?=[\s"'`])/g)].map(m => m[1])
      if (backs.length) found.push({ from: n.openingElement.end, to: n.closingElement.pos, backs })
    }
    ts.forEachChild(n, visit)
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX))
  return (at: number) => found.findLast(g => g.from <= at && at < g.to)?.backs
}

function pale(file: string, source = readFileSync(file, 'utf8')): Pale[] {
  const out: Pale[] = [], backsRound = round(file, source)
  for (const m of source.matchAll(/(["'`])((?:(?!\1)[^\n])*?\btext-[a-z]+-\d+(?:(?!\1)[^\n])*)\1/g)) {
    if (onlyIcon(source, m.index, m.index + m[0].length, m[2]) || PALE.some(p => source.startsWith(p, m.index))) continue
    const tokens = m[2].split(/[\s"'`]+/), pick = (re: RegExp) => tokens.map(x => re.exec(x)?.[1]).find(Boolean)
    const light = pick(/^text-([a-z]+-\d+|white|black)(?:\/\d+)?$/), dark = pick(/^dark:text-([a-z]+-\d+|white|black)(?:\/\d+)?$/) ?? light
    // Of two looks in one class text (chosen, or else) the second is the one that changes under the mouse
    const mouse = pick(/^hover:text-([a-z]+-\d+)$/), own = tokens.flatMap(x => /^bg-([a-z]+-\d+|white|black)$/.exec(x)?.[1] ?? [])
    const on = (back?: string) => (back ? [back] : backsRound(m.index) ?? ['white'])
    const sides = [
      ...on(own[0]).map(b => ['light', light, b] as const), ...on(own.at(-1)).map(b => ['light', mouse, b] as const),
      ['dark', dark, pick(/^dark:bg-([a-z]+-\d+|white|black)$/) ?? 'neutral-900'] as const,
    ]
    const see = tokens.some(x => /^(dark:)?text-[a-z]+-\d+\/\d+$/.test(x)) // see-through words are paler than their colour
    for (const [theme, words, back] of sides) {
      if (!words || !colours.has(words) || !colours.has(back) || (theme === 'dark' && LIGHT_ONLY.test(file))) continue
      const ratio = Math.round(contrast(words, back) * 100) / 100
      if (ratio < 4.5 || see) out.push({ at: `${relative(SRC, file)}:${source.slice(0, m.index).split('\n').length}`, words, back, theme, ratio })
    }
  }
  return out
}

test('the contrast is worked out as the browser shows it', () => {
  // Read off the running app: 3.78 and 6.93 on the dark card, 3.20 for an amount and 4.35 on a grey chip in light mode
  const seen: [string, string, number][] = [['neutral-500', 'neutral-900', 3.78], ['neutral-400', 'neutral-900', 6.93], ['amber-600', 'white', 3.2], ['neutral-500', 'neutral-100', 4.35]]
  for (const [words, back, ratio] of seen) assert.ok(Math.abs(contrast(words, back) - ratio) < 0.05, `${words} on ${back}: ${contrast(words, back)}`)
})

test('no words are set in a colour too pale for their background', () => {
  assert.ok(files.length > 150)
  assert.deepEqual(files.flatMap(f => pale(f)).map(f => `${f.at} ${f.theme}: ${f.words} on ${f.back} = ${f.ratio}`), [])
  // The tab that is not chosen stands on a grey strip, named with the strip and not with the tab
  for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), /shadow-sm[^'\n]*'\s+: 'text-neutral-500\b/, relative(SRC, f))
})

test('the look at the classes sees pale words and leaves icons alone', () => {
  const at = (source: string) => pale(join(SRC, 'x.tsx'), source).map(f => `${f.theme} ${f.words} on ${f.back}`)
  assert.deepEqual(at('<p className="text-neutral-500 dark:text-neutral-500">Entwurf</p>'), ['dark neutral-500 on neutral-900'])
  assert.deepEqual(at("<p className={`text-xs ${open ? 'text-amber-600 dark:text-amber-400' : ''}`}>{amount}</p>"), ['light amber-600 on white'])
  assert.deepEqual(at("draft: 'text-neutral-500 bg-neutral-100 dark:bg-neutral-800 dark:text-neutral-400',"), ['light neutral-500 on neutral-100'])
  assert.deepEqual(at('<span className="text-green-700/60 dark:text-green-400">an</span>'), ['light green-700 on white', 'dark green-400 on neutral-900'])
  assert.deepEqual(at('<Info size={14} className="text-neutral-400" /><button className="h-8 w-8 flex items-center justify-center text-neutral-400"><X size={12} /></button>'), [])
  assert.deepEqual(at('<span className="text-neutral-400"><Clip size={12} aria-hidden /></span><span aria-hidden className="text-neutral-400">·</span>'), [])
  assert.equal(pale(join(SRC, 'app/portal/x.tsx'), '<p className="text-neutral-900">x</p>').length, 0)
  // On the chip or the row round them, and in the colour they take under the mouse
  assert.deepEqual(at('<span className="bg-neutral-100 dark:bg-neutral-800"><b className="text-neutral-500 dark:text-neutral-400">von Hand</b></span>'), ['light neutral-500 on neutral-100'])
  const number = '<i className="text-neutral-500 dark:text-neutral-400">K-12</i>'
  assert.deepEqual(at(`<li className={\`px-3 \${on ? 'bg-neutral-100' : 'hover:bg-neutral-50'}\`}>${number}</li>${number}`), ['light neutral-500 on neutral-100'])
  assert.deepEqual(at('<button className="text-neutral-600 hover:text-red-500 dark:text-neutral-400">Trennen</button>'), ['light red-500 on white'])
})

// ── Under the mouse ──────────────────────────────────────────────────────────
// `dark:` comes after `hover:` in the style sheet: beside a colour for dark mode, one for the mouse needs its own there
function swallowed(file: string, source = readFileSync(file, 'utf8')): string[] {
  const out: string[] = []
  const visit = (n: ts.Node) => {
    const classes = ts.isStringLiteralLike(n) ? n.text : ts.isTemplateExpression(n) ? [n.head, ...n.templateSpans.map(s => s.literal)].map(x => x.text).join(' ') : ''
    const [mouse, dark, both] = ['hover:', 'dark:', 'dark:hover:'].map(on => classes.split(/\s+/).some(x => x.startsWith(`${on}text-`) && /^([a-z]+-\d+|white|black|foreground)(\/\d+)?$/.test(x.slice(on.length + 5))))
    if (mouse && dark && !both) out.push(`${relative(SRC, file)}: ${classes.trim()}`)
    ts.forEachChild(n, visit)
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS))
  return out
}

test('what takes another colour under the mouse does so in dark mode too', () => {
  assert.deepEqual(files.flatMap(f => swallowed(f)), [])
  const x = (classes: string) => swallowed(join(SRC, 'x.tsx'), `<button className={\`\${icon} ${classes}\`}>x</button>`)
  assert.deepEqual(x('text-neutral-500 dark:text-neutral-400 hover:text-red-600'), ['x.tsx: text-neutral-500 dark:text-neutral-400 hover:text-red-600'])
  assert.deepEqual(x('text-neutral-500 dark:text-neutral-400 hover:text-red-600 dark:hover:text-red-400'), [])
})
