// A stand-in for Bookamat's list of bookings (`bookings/?…`), for tests, as far as Mado's paged
// reads rely on it. Bookamat's API is Django REST Framework; its order was read on 14 Dec 2026.
// - `date_from` and `date_until` keep the bookings of those days, both included.
// - Pages are numbered by `page` from 1, with `limit` bookings each, at most 100 (Bookamat's cap:
//   `limit=500` still answers 100). A page past the last is a 404. `count` is the number of all
//   the bookings asked for; `next` is the next page's address, null on the last page.
// - `ordering` names fields, comma-separated, a minus reversing one. A field Bookamat doesn't
//   order by is left out, as DRF does. Without one, the order is by date only.
// - Bookings that tie on every field asked for come in a new order on each request. That is the
//   worst case, not something read: Bookamat's own order is by date only, one day's bookings came
//   in no id order, and nothing keeps their order the same from one request to the next. Only an
//   ordering that names `id` gives every request the same order.
// Made-up bookings only.

export type ListedBooking = { id: number; date: string; [field: string]: unknown }

// The fields Bookamat's documentation lists for `ordering`
const FIELDS = new Set(['id', 'title', 'date', 'date_invoice', 'date_delivery', 'create_date', 'update_date'])
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 100

// The same numbers for the same seed (mulberry32): each request's shuffle of the ties is fixed
function shuffle(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const compareField = (field: string, a: ListedBooking, b: ListedBooking): number => {
  if (field === 'id') return a.id - b.id
  const x = String(a[field] ?? ''), y = String(b[field] ?? '')
  return x < y ? -1 : x > y ? 1 : 0
}

// `books[year]`: that year's bookings, in any order; a year not there answers 404, as Bookamat
// does for a year without books. `calls`: each request as `${year} ${path}`.
export function bookamatBooks(books: Record<number, readonly ListedBooking[]>) {
  const calls: string[] = []
  let requests = 0

  // The answer to `bookings/?${query}` of `year`
  const answer = (year: number, query: string): { status: number; body: unknown } => {
    requests++
    const list = books[year]
    if (!list) return { status: 404, body: { detail: 'Nicht gefunden.' } }
    const q = new URLSearchParams(query)
    const from = q.get('date_from'), until = q.get('date_until')
    const asked = list.filter(b => (!from || b.date >= from) && (!until || b.date <= until))
    const named = (q.get('ordering') ?? '').split(',').map(t => t.trim()).filter(t => FIELDS.has(t.replace(/^-/, '')))
    const terms = named.length ? named : ['date']
    const next = shuffle(requests)
    const tie = new Map([...asked].sort((a, b) => a.id - b.id).map(b => [b.id, next()]))
    const sorted = [...asked].sort((a, b) => {
      for (const t of terms) {
        const c = t.startsWith('-') ? -compareField(t.slice(1), a, b) : compareField(t, a, b)
        if (c) return c
      }
      return tie.get(a.id)! - tie.get(b.id)!
    })
    const wanted = Number(q.get('limit') ?? DEFAULT_LIMIT)
    const limit = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, MAX_LIMIT) : DEFAULT_LIMIT
    const page = Number(q.get('page') ?? '1')
    const pages = Math.max(1, Math.ceil(sorted.length / limit))
    if (!Number.isInteger(page) || page < 1 || page > pages) return { status: 404, body: { detail: 'Ungültige Seite.' } }
    const link = (n: number) => {
      const p = new URLSearchParams(q)
      p.set('page', String(n))
      return `https://www.bookamat.com/api/v1/at/${year}/bookings/?${p}`
    }
    return {
      status: 200,
      body: {
        count: sorted.length,
        next: page < pages ? link(page + 1) : null,
        previous: page > 1 ? link(page - 1) : null,
        results: sorted.slice((page - 1) * limit, page * limit),
      },
    }
  }

  // As GetPage (lib/bookamat-search.ts): a 404 is thrown as bookamatFetch throws every 404
  const get = async (year: number, path: string): Promise<unknown> => {
    calls.push(`${year} ${path}`)
    if (!path.startsWith('bookings/?')) throw new Error(`unexpected request ${path}`)
    const { status, body } = answer(year, path.slice('bookings/?'.length))
    if (status === 404) throw Object.assign(new Error((body as { detail: string }).detail), { code: 'year_missing' })
    return body
  }

  // As fetch, for bookamatFetch (lib/bookamat.ts): GET of a year's list only
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const m = /^https:\/\/www\.bookamat\.com\/api\/v1\/at\/(\d{4})\/(bookings\/\?(.*))$/.exec(url)
    if (!m || (init?.method ?? 'GET') !== 'GET') throw new Error(`unexpected request ${init?.method ?? 'GET'} ${url}`)
    calls.push(`${m[1]} ${m[2]}`)
    const { status, body } = answer(Number(m[1]), m[3])
    return new Response(JSON.stringify(body), { status })
  }) as typeof globalThis.fetch

  return { get, fetch, calls }
}

// One day of `year` after 1 January, as YYYY-MM-DD
export const dayOf = (year: number, n: number) => new Date(Date.UTC(year, 0, 1 + n)).toISOString().slice(0, 10)
