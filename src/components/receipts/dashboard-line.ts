// What the phone's dashboard says of the card receipts, in one line each: how many need the owner and how
// many wait for the statement, as „Belege“ lists them, and what this phone still has to bring up. Pure.
import type { MatchAnswer } from '@/lib/expenses/photo-match'
import type { groupReceipts } from '@/lib/expenses/receipt-list'
import { stored } from './page-items'
import type { Inbox } from './requests'
import { isLost, type LocalPhoto } from './saves'

/** null: not known for sure, and then no number is said. */
export function counts(data: Inbox | null, failed: boolean, match: MatchAnswer | null, groups: Pick<ReturnType<typeof groupReceipts>, 'check' | 'waiting'>, gone: readonly LocalPhoto[]): { check: number; waiting: number } | null {
  if (!data || failed) return null
  const rows = [...groups.check, ...groups.waiting]
  // Without the match, a photo two debits fit would count as one that waits. None is asked for only for
  // those paid in cash
  if (data.switch_from && !match && rows.some(r => !r.cash && r.item && !r.item.line && !r.item.load_failed)) return null
  return { check: groups.check.length + gone.length, waiting: groups.waiting.length }
}

export type OnPhone = { say: 'keep' | 'lostOne' | 'failed' | 'stored' | 'storedAuth' | 'storedUp' | 'uploading'; count: number; paths: string[] }

/**
 * What is still on this phone, the most urgent first: a photo to be kept on paper as it is only in this
 * page, one the server refused, as „Erneut versuchen“ settles it right here, one that is missing, then what
 * waits and what is on its way. null: nothing here goes up by itself or failed to go up.
 */
export function onPhone(local: readonly LocalPhoto[], signedOut: boolean): OnPhone | null {
  // An entry that won't go by itself is not on its way: „Belege“ says so, and it counts as one to check
  const here = local.filter(l => !l.gone && (l.upload !== 'ok' || (l.sending && (!l.failed || stored(l)))))
  if (!here.length) return null
  const answer = (say: OnPhone['say'], of: readonly LocalPhoto[]): OnPhone => ({ say, count: of.length, paths: of.map(l => l.path) })
  const loose = here.filter(l => l.upload !== 'ok' && !l.safe)
  if (signedOut) return loose.length ? answer('keep', loose) : answer('storedAuth', here)
  const refused = here.filter(l => typeof l.upload === 'object' && !isLost(l))
  if (refused.length) return answer('failed', refused)
  const lost = here.filter(isLost)
  if (lost.length) return answer('lostOne', lost)
  if (loose.some(l => l.upload !== 'running')) return answer('keep', loose)
  for (const say of ['storedAuth', 'stored'] as const) {
    const waits = here.filter(l => stored(l) === say)
    if (waits.length) return answer(say, waits)
  }
  return answer(here.every(l => l.safe) ? 'storedUp' : 'uploading', here)
}
