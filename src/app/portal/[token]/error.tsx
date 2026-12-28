'use client'

import { useEffect } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { ErrorPageProps } from '@/components/layout/RetryButton'
import { PortalNotice } from './PortalLanguage'

// The client's view of a failure: no app links, no technical detail, a way to try again.
export default function PortalError({ error, retry }: ErrorPageProps) {
  useEffect(() => { console.error(error) }, [error])
  return (
    <PortalNotice
      icon={<AlertTriangle size={28} className="mx-auto text-neutral-400" aria-hidden="true" />}
      title="messages.portal.errorTitle"
      body="messages.portal.errorBody"
      retry={retry}
    />
  )
}
