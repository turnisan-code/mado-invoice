// A stand-in for the Supabase query builder, for tests: every chain (from().select().eq()…,
// update().eq().or().select(), insert(), maybeSingle()) is recorded as one `Op` when awaited, and
// `answer` decides what it returns. Only what the code under test calls is supported.
import type { SupabaseClient } from '@supabase/supabase-js'

export type Op = {
  table: string
  action: 'select' | 'insert' | 'update' | 'delete'
  columns?: string
  values?: unknown
  returning?: string
  filters: [string, ...unknown[]][]
  single?: 'maybe' | 'single'
  // An upsert that leaves the rows alone that are there already
  ignoreDuplicates?: boolean
}

export type Answer = { data?: unknown; error?: { message: string; code?: string } | null }

export function fakeSupabase(answer: (op: Op) => Answer | undefined | Promise<Answer>) {
  const ops: Op[] = []
  const from = (table: string) => {
    const op: Op = { table, action: 'select', filters: [] }
    let throws = false
    const filter = (name: string) => (...args: unknown[]) => { op.filters.push([name, ...args]); return builder }
    const builder: Record<string, unknown> = {
      select(columns?: string) {
        if (op.action === 'select') op.columns = columns
        else op.returning = columns ?? '*'
        return builder
      },
      insert(values: unknown) { op.action = 'insert'; op.values = values; return builder },
      upsert(values: unknown, options?: { ignoreDuplicates?: boolean }) { op.action = 'insert'; op.values = values; op.ignoreDuplicates = options?.ignoreDuplicates; return builder },
      update(values: unknown) { op.action = 'update'; op.values = values; return builder },
      delete() { op.action = 'delete'; return builder },
      eq: filter('eq'), neq: filter('neq'), in: filter('in'), is: filter('is'), or: filter('or'), not: filter('not'),
      ilike: filter('ilike'), gte: filter('gte'), lte: filter('lte'), lt: filter('lt'), gt: filter('gt'), order: filter('order'), limit: filter('limit'), range: filter('range'),
      maybeSingle() { op.single = 'maybe'; return builder },
      single() { op.single = 'single'; return builder },
      // As postgrest-js does it: an answer with an error rejects instead of being returned
      throwOnError() { throws = true; return builder },
      then(resolve: (v: Answer) => unknown, reject: (e: unknown) => unknown) {
        ops.push(op)
        return Promise.resolve().then(() => answer(op) ?? { data: null, error: null }).then(r => {
          // .single() without a row is an error too
          const error = r.error ?? (op.single === 'single' && op.action === 'select' && r.data == null ? { code: 'PGRST116', message: 'no rows' } : null)
          if (throws && error) throw Object.assign(new Error(error.message), error)
          return { data: null, ...r, error }
        }).then(resolve, reject)
      },
    }
    return builder
  }
  return { client: { from } as unknown as SupabaseClient, ops }
}

// supabase-js's storage with these files in the bucket (each a JSON value, by its path), read only;
// `down`: it answers nothing
export const fakeStorage = (files: Record<string, unknown> = {}, down = false) => {
  const no = { data: null, error: { message: down ? 'storage down' : 'Object not found', statusCode: down ? '503' : '404' } }
  return { from: () => ({
    list: async (dir: string, o: { offset?: number }) => (down ? no
      : { data: o.offset ? [] : Object.keys(files).filter(p => p.startsWith(`${dir}/`)).map(p => ({ name: p.slice(dir.length + 1), created_at: null })), error: null }),
    download: async (path: string) => (!down && path in files ? { data: new Blob([JSON.stringify(files[path])]), error: null } : no),
  }) }
}

// Whether an op has the filter `name` on `column` (with `value`, when given).
export const hasFilter = (op: Op, name: string, column: string, value?: unknown) =>
  op.filters.some(f => f[0] === name && f[1] === column && (value === undefined || f[2] === value))

// The rows as a select returns them: only the columns `op.columns` names (all for '*' or none), so a
// column the code under test does not select is missing here as it is from the database (9d review)
export function selected<T extends object>(op: Op, rows: readonly T[]): Partial<T>[] {
  const columns = (op.columns ?? '*').split(',').map(c => c.trim()).filter(Boolean)
  if (columns.includes('*')) return [...rows]
  return rows.map(row => Object.fromEntries(columns.filter(c => c in row).map(c => [c, (row as Record<string, unknown>)[c]])) as Partial<T>)
}
