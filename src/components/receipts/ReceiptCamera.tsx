'use client'

// „Beleg fotografieren“ and „Aus Fotos“, on „Belege“ and on the phone's dashboard; on a wide screen one
// button, „Foto hinzufügen“. It says too when the last photo never arrived (camera-mark.ts). Nothing else
// of the receipts' code comes with it, so that the dashboard can show it at once.
//
// An input taken out of the page while the camera is open never tells of its photo: `hidden` hides the
// two, and is no reason not to render them.
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Camera, Images, X } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { useT } from '@/lib/i18n/client'
import { cameraMark, photoLost, type TakenFrom } from './camera-mark'
import { takenAt } from './taken-at'

const BUTTON = 'h-12 cursor-pointer gap-2 px-4 text-base focus-within:ring-3 focus-within:ring-ring/50'
// The outline variant below 48rem only: laid under the wide screen's colours, its hover and dark ones would win
const SECOND = 'max-md:flex-auto max-md:border-border max-md:bg-background max-md:text-foreground max-md:hover:bg-muted dark:max-md:border-input dark:max-md:bg-input/30 dark:max-md:hover:bg-input/50'

export interface ReceiptCameraProps {
  /** Resolves once closing Mado can't lose any of the photos. */
  onTake: (files: File[], from: TakenFrom) => Promise<void>
  hidden?: boolean
}

export default function ReceiptCamera({ onTake, hidden = false }: ReceiptCameraProps) {
  const { t, lang } = useT()
  const camera = useRef<HTMLInputElement>(null)
  const library = useRef<HTMLInputElement>(null)
  // `lost` has checked it already: here it is only read
  const lost = photoLost(useSyncExternalStore(cameraMark.subscribe, cameraMark.lost, cameraMark.none), '', 0)

  function took(input: HTMLInputElement, from: TakenFrom) {
    const files = [...input.files ?? []]
    // The same photo can be chosen again
    input.value = ''
    if (!files.length) return cameraMark.closed()
    const visit = cameraMark.arrived()
    void onTake(files, from).then(() => cameraMark.safe(visit))
  }
  const take = useRef(took)
  useEffect(() => { take.current = took })
  useEffect(() => {
    const inputs = [[camera.current!, 'camera'], [library.current!, 'library']] as const
    // Chosen before the page was ready
    for (const [input, from] of inputs) if (input.files?.length) take.current(input, from)
    // React tells of `cancel` only for a <dialog>
    for (const [input] of inputs) input.addEventListener('cancel', cameraMark.closed)
    return () => { for (const [input] of inputs) input.removeEventListener('cancel', cameraMark.closed) }
  }, [])

  const input = (from: TakenFrom) => (
    <input
      ref={from === 'camera' ? camera : library} type="file" accept="image/jpeg,image/png" className="sr-only"
      {...(from === 'camera' ? { capture: 'environment' as const } : { multiple: true })}
      onClick={() => cameraMark.set(from)} onChange={e => took(e.currentTarget, from)}
    />
  )
  return (
    <div hidden={hidden} className="space-y-2">
      {lost && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 pl-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
          <p className="min-w-0 flex-1 py-2.5">{t(lost.from === 'camera' ? 'receipts.lost' : 'receipts.lostChoice')} <span className="whitespace-nowrap">· {takenAt(lost.at, lang)}</span></p>
          <button type="button" aria-label={t('common.close')} className="flex size-11 shrink-0 items-center justify-center rounded-lg hover:bg-amber-100 dark:hover:bg-amber-900/40" onClick={cameraMark.dismiss}><X size={18} aria-hidden /></button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <label className={buttonVariants({ className: `${BUTTON} flex-auto md:hidden` })}><Camera aria-hidden /> {t('receipts.camera')}{input('camera')}</label>
        <label className={buttonVariants({ className: `${BUTTON} ${SECOND} md:px-5` })}>
          <Images aria-hidden className="md:hidden" /><Camera aria-hidden className="hidden md:block" />
          <span className="md:hidden">{t('receipts.library')}</span><span className="hidden md:inline">{t('receipts.add')}</span>{input('library')}
        </label>
      </div>
    </div>
  )
}
