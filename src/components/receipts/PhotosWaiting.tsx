'use client'

// What a phone still has of its receipts goes up on every page of Mado, not only where they are shown:
// iOS starts a page it threw away where it was. The code for it is loaded only when something waits, and
// never for a desktop's dashboard.
import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { useT } from '@/lib/i18n/client'
import { WAITS } from '@/lib/expenses/photo-record'
import { onReturn } from './on-return'

const waits = () => { try { return localStorage.getItem(WAITS) != null } catch { return false } }

export default function PhotosWaiting() {
  const { t } = useT()
  const path = usePathname()
  useEffect(() => {
    if (path === '/dashboard' && window.matchMedia('(min-width: 48rem)').matches) return
    const wake = () => {
      if (!waits()) return
      import('./requests').then(m => { m.speak(t); return m.wakePhotos() }).catch(() => {})
    }
    wake()
    return onReturn(wake)
  }, [path, t])
  return null
}
