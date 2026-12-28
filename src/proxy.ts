import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { safeNextPath } from '@/app/auth/safe-next'
import { pendingTotpFactor } from '@/app/auth/mfa'
import { anonymousUiLang, UI_LANG_COOKIE } from '@/app/auth/ui-lang'
import { signInUnchecked, uncheckedPage } from '@/app/auth/unchecked'
import { PORTAL_TOKEN_HEADER, portalPageToken } from '@/app/portal/html-lang'

const PUBLIC_PATHS = ['/login', '/favicon.ico', '/manifest.webmanifest']
// /auth/callback turns the emailed recovery link into a session, so it runs before anyone is signed in.
const PUBLIC_PREFIXES = ['/portal/', '/api/portal/', '/api/cron/', '/api/gmail/callback', '/auth/', '/_next/', '/icon', '/apple-icon']

// The Claude connector's endpoints authenticate themselves (bearer token, OAuth client) or are
// public metadata; the cookie session plays no part, and a login redirect would break discovery.
// Exact paths only. The consent page stays behind sign-in and the second factor.
const SELF_AUTHENTICATED = new Set(['/api/mcp', '/api/oauth/token', '/api/oauth/revoke', '/oauth/authorize'])

// How long the Auth server has to say who is signed in: as long as it gives a request itself, so that a slow one
// still counts. Without a limit one that never answers leaves the page blank, and the library asks one that is down
// for 25 s before it gives up: as long as Vercel waits for the proxy
const CHECK_MS = 10_000

function isPublicPath(pathname: string) {
  return PUBLIC_PATHS.includes(pathname) || PUBLIC_PREFIXES.some(prefix => pathname.startsWith(prefix))
}

export async function proxy(request: NextRequest) {
  // Set here only, never taken from the visitor: the root layout prints a portal page's <html lang>
  // in the shared document's language.
  request.headers.delete(PORTAL_TOKEN_HEADER)
  const portalToken = portalPageToken(request.nextUrl.pathname)
  if (portalToken) request.headers.set(PORTAL_TOKEN_HEADER, portalToken)

  const path = request.nextUrl.pathname
  if (SELF_AUTHENTICATED.has(path) || path.startsWith('/.well-known/')) return NextResponse.next({ request })

  let response = NextResponse.next({ request })

  const limit = AbortSignal.timeout(CHECK_MS)
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          response = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options))
        },
      },
      // Over the limit it counts as the server's own failure: after no answer at all the library would ask again
      global: { fetch: (input, init) => fetch(input, { ...init, signal: limit }).catch(err => {
        if (limit.aborted) return new Response(null, { status: 500 })
        throw err
      }) },
    },
  )

  const { data: { user }, error } = await supabase.auth.getUser()
  const unchecked = !user && signInUnchecked(error)
  // The library clears the session when the Auth server fails to renew it: it stays, for the next try
  if (unchecked && !response.cookies.getAll().some(cookie => cookie.value)) response = NextResponse.next({ request })
  // With a verified authenticator, a password-only (aal1) session is not signed in yet.
  const mfaPending = user ? (await pendingTotpFactor(supabase.auth, user)) !== null : false
  const signedIn = !!user && !mfaPending
  const { pathname, search, searchParams } = request.nextUrl

  // Refreshed session cookies must travel with every redirect, or the browser keeps the stale ones.
  const withCookies = (res: NextResponse) => {
    response.cookies.getAll().forEach(cookie => res.cookies.set(cookie))
    return res
  }

  if (pathname === '/login') {
    if (!signedIn) return response
    return withCookies(NextResponse.redirect(new URL(safeNextPath(searchParams.get('next')), request.url)))
  }

  if (signedIn || isPublicPath(pathname)) return response

  if (unchecked && pathname.startsWith('/api/')) return withCookies(NextResponse.json({ error: 'The sign-in could not be checked', code: 'sign_in_unchecked' }, { status: 503 }))
  if (unchecked) {
    const lang = anonymousUiLang(request.cookies.get(UI_LANG_COOKIE)?.value, request.headers.get('accept-language'))
    return withCookies(new NextResponse(uncheckedPage(lang, `${pathname}${search}`), { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }))
  }
  if (pathname.startsWith('/api/')) return withCookies(NextResponse.json({ error: 'Unauthorized', code: 'unauthorized' }, { status: 401 }))
  const login = new URL('/login', request.url)
  if (mfaPending) login.searchParams.set('mfa', '1')
  if (pathname !== '/') login.searchParams.set('next', `${pathname}${search}`)
  return withCookies(NextResponse.redirect(login))
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|woff2?|ttf)$).*)'],
}
