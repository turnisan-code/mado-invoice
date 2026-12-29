import { useCallback, useEffect, useState } from 'react'

const kept = new Map<string, unknown>()

// What a page tells only once (an import's result, what went wrong while issuing) before it loads anew. When that
// load fails, the error page takes the component and its state away. So it is kept until `loaded` comes anew, and
// „Erneut versuchen“ shows it again, unless the component starts with something new (`fresh`).
export function useShownOnce<T>(key: string, loaded: unknown, fresh = false): [T | null, (value: T | null) => void] {
  const [value, setValue] = useState<T | null>(() => (fresh ? undefined : kept.get(key) as T | undefined) ?? null)
  useEffect(() => {
    kept.delete(key)
    // Another page was opened before that load came: it was seen. The error page stands at the same address
    const at = window.location.pathname
    return () => { if (window.location.pathname !== at) kept.delete(key) }
  }, [key, loaded])
  return [value, useCallback((next: T | null) => { kept.set(key, next); setValue(next) }, [key])]
}
