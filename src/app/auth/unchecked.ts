// The Auth server is asked on every request whether the owner is signed in. When it doesn't answer, nobody is
// let in, but nobody is told to sign in again either: the session is most likely fine.
import { makeT, type UiLang } from '@/lib/i18n'

// How long the Auth server has to say who is signed in: as long as it gives a request itself, so that a slow one
// still counts. Without a limit one that never answers leaves the page blank, and the library asks one that is down
// for 25 s before it gives up: as long as Vercel waits for the proxy
export const CHECK_MS = 10_000

// Why getUser() names no user: true when the server gave no answer (no status), failed itself, took too long
// (408), was asked too often (429) or was renewing this very session for another request (409). A session it
// refuses is another 4xx, one that isn't there a 400 of the library's own.
export function signInUnchecked(error: { status?: number } | null | undefined): boolean {
  return !!error && (!error.status || error.status >= 500 || [408, 409, 429].includes(error.status))
}

// The page shown then. The proxy answers with it itself, so it brings its own few styles. An empty href is the
// address the browser is at. „Anmelden“ leads back here by itself once the server answers, and is the way
// out for a session the server never answers for.
export function uncheckedPage(lang: UiLang, address: string): string {
  const t = makeT(lang)
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Mado Invoice</title>
<style>
:root { color-scheme: light dark; --page: #fafafa; --text: #171717; --soft: #737373; --line: #e5e5e5; --card: #fff; --main: #171717; --on-main: #fff }
@media (prefers-color-scheme: dark) { :root { --page: #0a0a0a; --text: #fafafa; --soft: #a3a3a3; --line: #404040; --card: #171717; --main: #fafafa; --on-main: #171717 } }
* { box-sizing: border-box }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 1.5rem; background: var(--page); color: var(--text); font: 0.875rem/1.45 system-ui, sans-serif; text-align: center }
main { max-width: 24rem }
h1 { margin: 0 0 1rem; font-size: 1.25rem; font-weight: 600 }
p { margin: 0 0 1rem; color: var(--soft) }
nav { display: flex; justify-content: center; gap: 0.5rem }
a { display: inline-flex; align-items: center; min-height: 2.25rem; padding: 0 0.875rem; border: 1px solid var(--line); border-radius: 0.5rem; background: var(--card); color: var(--text); font-weight: 500; text-decoration: none }
a.main { border-color: var(--main); background: var(--main); color: var(--on-main) }
</style>
</head>
<body>
<main>
<h1>${t('errors.somethingWrong')}</h1>
<p>${t('errors.signInUnchecked')}</p>
<nav><a href="/login?next=${encodeURIComponent(address)}">${t('account.signIn')}</a><a class="main" href="">${t('common.tryAgain')}</a></nav>
</main>
</body>
</html>
`
}
