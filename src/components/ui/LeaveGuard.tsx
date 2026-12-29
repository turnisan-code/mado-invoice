'use client'

import { useEffect, useRef, useState } from 'react'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useT } from '@/lib/i18n/client'
import { leavesPage } from './leave'

/**
 * What was typed is not lost to a tap on the menu: while `when`, every link out of the page asks first,
 * and so does „Abmelden“ (data-signs-out: the session would be over before the browser asks), and closing
 * the window where the browser lets a page ask (not on the iPhone and the iPad). A link marked
 * data-leaves („Abbrechen“) goes at once. The browser's own Back cannot be held up.
 * One per page: two would ask twice.
 */
export default function LeaveGuard({ when }: { when: boolean }) {
  const { t } = useT()
  const [tapped, setTapped] = useState<HTMLElement | null>(null)
  // Said yes: the same tap again, and this time it passes
  const leaving = useRef(false)

  useEffect(() => {
    if (!when) return
    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest<HTMLElement>('a[href], [data-signs-out]') : null
      if (leaving.current || !link || link.dataset.leaves !== undefined) return
      if (link instanceof HTMLAnchorElement && !leavesPage({ href: link.href, target: link.target, download: link.hasAttribute('download') }, e, window.location.href)) return
      e.preventDefault()
      e.stopPropagation()
      setTapped(link)
    }
    const onClose = (e: BeforeUnloadEvent) => {
      if (leaving.current) return
      e.preventDefault()
      e.returnValue = ''
    }
    document.addEventListener('click', onClick, true)
    window.addEventListener('beforeunload', onClose)
    return () => {
      document.removeEventListener('click', onClick, true)
      window.removeEventListener('beforeunload', onClose)
    }
  }, [when])

  return (
    <ConfirmDialog
      open={!!tapped}
      title={t('messages.leaveTitle')}
      description={t('messages.leaveDesc')}
      confirmLabel={t('messages.leave')}
      destructive
      onConfirm={() => { leaving.current = true; setTapped(null); tapped?.click() }}
      onCancel={() => setTapped(null)}
    />
  )
}
