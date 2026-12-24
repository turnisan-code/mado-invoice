// When a photo was taken, in one short form. A file of its own: words.ts would bring the receipts'
// figures along where only this is needed.
import type { UiLang } from '@/lib/i18n'

export const takenAt = (at: string | number, lang: UiLang): string => new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-AT', {
  day: 'numeric', month: lang === 'en' ? 'short' : 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Vienna',
}).format(new Date(at))
