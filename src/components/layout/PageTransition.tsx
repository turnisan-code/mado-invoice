'use client'

import { createContext, startTransition, useContext, useEffect, useState } from 'react'
import { usePathname, useRouter, useSearchParams, useSelectedLayoutSegments } from 'next/navigation'
import { addressOf, bringUpToDate, nowShown, type Shown } from '@/lib/kept-pages'
import { createClient } from '@/lib/supabase/client'

const Old = createContext(false)

// Keyed by the page that is shown, not by the address: a new document gets its own address with its first save
// (adoptId in useDocumentForm), and its form, an open question and what is being typed must stay.
//
// On Back and Forward Next shows a page as it was loaded. It is there at once and in its old place; when something was
// saved since, it is loaded again behind it. Not with router.refresh(): that throws away all the other kept pages, with
// the place one was at in each, and asks for every link in view again.
export default function PageTransition({ children }: { children: React.ReactNode }) {
  const page = useSelectedLayoutSegments().join('/')
  const address = addressOf(usePathname(), useSearchParams())
  const router = useRouter()
  const [shown, setShown] = useState<Shown>({ address, arrival: null, old: false })
  if (shown.address !== address) setShown(nowShown(shown, address))
  const { arrival } = shown
  useEffect(() => {
    if (!arrival) return
    const upToDate = () => setShown(s => (s.old && s.arrival === arrival ? { ...s, old: false } : s))
    return bringUpToDate(arrival, {
      // A load that fails puts the browser's error page in the place of the one that is there: without a network the
      // page stays as it is, and can be used at once
      reachable: async () => !(await createClient().from('settings').select('id', { head: true }).limit(1).retry(false).abortSignal(AbortSignal.timeout(5000))).error,
      // Both at once: the page is not old any more in the moment the new content is there
      load: () => startTransition(() => {
        router.replace(window.location.pathname + window.location.search, { scroll: false })
        upToDate()
      }),
      leaveIt: upToDate,
    })
  }, [arrival, router])
  return (
    <Old value={shown.old}>
      <div key={page} className="animate-fade-in">
        {children}
      </div>
    </Old>
  )
}

// Around a part that copies what was loaded and then keeps its copy (the settings' fields, the catalogue's rows): a new
// load alone does not reach it. While the page is known to be old nothing can be typed in it, so nothing old is saved,
// and it starts anew with the new content.
export function AsStored({ children }: { children: React.ReactNode }) {
  const old = useContext(Old)
  return (
    <div key={String(old)} inert={old} className={old ? 'opacity-60 starting:opacity-100 transition-opacity delay-700' : undefined}>
      {children}
    </div>
  )
}
