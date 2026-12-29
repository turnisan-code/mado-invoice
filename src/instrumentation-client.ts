// Runs once in the browser, before the app does (Next's file convention)
import { setsOut, watchRequests } from '@/lib/kept-pages'

watchRequests(window)

export const onRouterTransitionStart = setsOut
