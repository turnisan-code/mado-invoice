'use client'

import { useEffect, useId, useRef, useState } from 'react'
import type { DictKey } from '@/lib/i18n'
import { useT } from '@/lib/i18n/client'

// Why a form can't be saved yet, told at the field it is about: that one is marked and gets the cursor, and the
// sentence stands below it until something is changed (`clear`). `mark(field, hint)`: `hint` the id of what
// describes the field anyway; spread last
export function useWrongField<F extends string>() {
  const id = `${useId()}-why`
  const { t } = useT()
  const [wrong, setWrong] = useState<{ field: F; why: DictKey } | null>(null)
  const place = useRef<HTMLElement | null>(null)
  useEffect(() => { if (wrong) place.current?.focus() }, [wrong])
  return {
    say: ({ field, why }: { field: F; why: DictKey }) => setWrong({ field, why }),
    clear: () => setWrong(null),
    mark: (field: F, hint?: string) => wrong?.field === field
      ? { ref: (el: HTMLElement | null) => { place.current = el }, 'aria-invalid': true as const, 'aria-describedby': hint ? `${id} ${hint}` : id }
      : { 'aria-describedby': hint },
    why: (field: F) => wrong?.field === field && <p id={id} role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{t(wrong.why)}</p>,
  }
}

export type WrongField<F extends string> = ReturnType<typeof useWrongField<F>>
