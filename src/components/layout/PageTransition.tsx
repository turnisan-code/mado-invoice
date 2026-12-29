'use client'

import { useSelectedLayoutSegments } from 'next/navigation'

// Keyed by the page that is shown, not by the address: a new document gets its own address with its first save
// (adoptId in useDocumentForm), and its form, an open question and what is being typed must stay.
export default function PageTransition({ children }: { children: React.ReactNode }) {
  const page = useSelectedLayoutSegments().join('/')
  return (
    <div key={page} className="animate-fade-in">
      {children}
    </div>
  )
}
