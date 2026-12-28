'use client'

import { useEffect, useRef, useTransition } from 'react'
import type { ErrorInfo } from 'next/error'
import { RotateCw } from 'lucide-react'

// What Next hands an error page, by Next's own type: when a version renames one of these, the type
// check fails, not the button. 16.3 made unstable_retry retry, and „Erneut versuchen“ did nothing.
export type ErrorPageProps = Pick<ErrorInfo, 'error' | 'retry'>

// The reference the server logged the failure under. A browser component can throw anything.
export const errorDigest = (error: unknown) =>
  typeof error === 'object' && error && 'digest' in error && typeof error.digest === 'string' ? error.digest : null

// A try that fails too draws the error page anew: its button takes the focus over, so that Enter works again
let pressed = false

// „Erneut versuchen“ on every error page. The arrow turns while the page loads again: a try that
// fails too ends on the same error page, and without it the button would look dead.
export default function RetryButton({ retry, className, children }: { retry: ErrorInfo['retry']; className: string; children: React.ReactNode }) {
  const [trying, startTransition] = useTransition()
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!pressed || trying) return
    pressed = false
    button.current?.focus()
  }, [trying])
  // Next takes an error page away only for another path. The menu's link to this very page, and Back to another period
  // of it, loaded everything and left the error standing: they count as a try too
  useEffect(() => {
    const path = window.location.pathname
    const again = () => { if (window.location.pathname === path) startTransition(retry) }
    const tapped = (e: MouseEvent) => {
      const link = e.defaultPrevented && e.target instanceof Element ? e.target.closest('a') : null
      if (link?.origin === window.location.origin && link.pathname === path) again()
    }
    window.addEventListener('click', tapped)
    window.addEventListener('popstate', again)
    return () => {
      window.removeEventListener('click', tapped)
      window.removeEventListener('popstate', again)
    }
  }, [retry])
  return (
    <button ref={button} type="button" onClick={() => { pressed = true; startTransition(retry) }} disabled={trying} aria-busy={trying} className={className}>
      <RotateCw size={14} className={trying ? 'animate-spin' : ''} aria-hidden="true" /> {children}
    </button>
  )
}
