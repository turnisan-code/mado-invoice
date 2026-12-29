// What the routes get for @/lib/supabase/server in the tests of „Bar“ (scripts/test-resolve.mjs): signed in, the
// world's database, and its files as the bucket.
import type { world } from './cash-world'

// `keeps`: the bucket refuses to remove anything. `authError`: why the Auth server names nobody. `aal`: with an authenticator,
// `codeError`: what is said to its code
type Aal = { currentLevel?: string; nextLevel?: string; factors?: { status: string }[] }
export const seat: { w: ReturnType<typeof world> | null; signedIn: boolean; keeps?: boolean; authError?: { status?: number } | null; aal?: Aal; codeError?: { status?: number } | null } = { w: null, signedIn: true }
const none = { statusCode: '404', status: 404, message: 'Object not found' }

export async function createClient() {
  const w = seat.w!
  // A step like any other: it waits its turn, and Mado can end there
  const storage = { from: () => ({
    async upload(path: string, bytes: Uint8Array) { await w.step(`bucket upload ${path}`); w.files.set(path, { bytes: Buffer.from(bytes), added: new Date().toISOString() }); return { data: { path }, error: null } },
    async download(path: string) { await w.step(`bucket download ${path}`); const f = w.files.get(path); return f ? { data: new Blob([new Uint8Array(f.bytes)]), error: null } : { data: null, error: none } },
    async remove(paths: string[]) { await w.step(`bucket remove ${paths}`); if (seat.keeps) return { data: null, error: { message: 'storage down' } }; for (const p of paths) w.files.delete(p); return { data: [], error: null } },
    async info(path: string) { await w.step(`bucket info ${path}`); const f = w.files.get(path); return f ? { data: { createdAt: f.added }, error: null } : { data: null, error: none } },
    async list(_: string, o: { offset?: number; limit?: number }) { await w.step(`bucket list `); return { data: [...w.files].filter(([p]) => p.startsWith('inbox/')).map(([p, f]) => ({ name: p.slice(6), created_at: f.added })).slice(o.offset ?? 0, (o.offset ?? 0) + (o.limit ?? 100)), error: null } },
    async createSignedUrl(path: string) { await w.step(`bucket createSignedUrl ${path}`); return w.files.has(path) ? { data: { signedUrl: `${process.env.BUCKET_URL ?? 'https://bucket.test/'}${path}` }, error: null } : { data: null, error: none } },
  }) }
  const db = w.db.client as unknown as { from: (t: string) => unknown }
  return { from: db.from.bind(db), rpc: w.rpc, storage, auth: {
    getUser: async () => ({ data: { user: seat.signedIn ? { id: '11111111-1111-4111-8111-111111111111', factors: seat.aal?.factors ?? [] } : null }, error: seat.authError ?? null }),
    mfa: {
      getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: seat.aal?.currentLevel ?? 'aal1', nextLevel: seat.aal?.nextLevel ?? 'aal1' } }),
      challengeAndVerify: async () => ({ error: seat.codeError ?? null }),
    },
  } }
}
