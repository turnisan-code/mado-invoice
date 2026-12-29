'use client'

import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { buttonPlace, keepAtButton } from './list-place'

export type PopoverAnchor = { opener: HTMLElement; above: boolean; place: ReturnType<typeof buttonPlace> }

// Below the button, or above it when the popover would run off the bottom of the screen.
export function anchorTo(button: HTMLElement, height: number): PopoverAnchor {
  const above = button.getBoundingClientRect().bottom + height > window.innerHeight
  return { opener: button, above, place: buttonPlace(button, above) }
}

// A small dialog next to a line's button (service date, discount). A tap outside or Escape
// closes it, and focus returns to the button that opened it.
export function AnchoredPopover({ anchor, label, onClose, children }: {
  anchor: PopoverAnchor
  label: string
  onClose: () => void
  children: React.ReactNode
}) {
  const { opener, above, place } = anchor
  const boxRef = useRef<HTMLDivElement>(null)
  // `place` is where it opens, before its field takes the focus; from then on it goes along with the button
  useEffect(() => keepAtButton(opener, boxRef.current!, above), [opener, above])
  useEffect(() => () => { if (opener.isConnected) opener.focus({ preventScroll: true }) }, [opener])
  return createPortal(
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div
        ref={boxRef}
        role="dialog"
        aria-label={label}
        className="fixed z-50 w-max max-w-[calc(100vw-1rem)] bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-lg shadow-lg p-3 space-y-2"
        style={place}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
      >
        {children}
      </div>
    </>,
    document.body,
  )
}
