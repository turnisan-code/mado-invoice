/** Whether a tap on this link takes the page away: a new tab, a download, a mail program or another part
    of the same page does not (LeaveGuard.tsx). */
export function leavesPage(
  link: { href: string; target: string; download: boolean },
  tap: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  page: string,
): boolean {
  if (tap.button !== 0 || tap.metaKey || tap.ctrlKey || tap.shiftKey || tap.altKey) return false
  if (link.download || (link.target && link.target !== '_self')) return false
  const to = new URL(link.href, page), here = new URL(page)
  return /^https?:$/.test(to.protocol) && (to.origin !== here.origin || to.pathname !== here.pathname)
}
