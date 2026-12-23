// Job 2: a photo of a Beleg too large for the reader (limits.ts PHOTO_MAX_BYTES) made smaller in the
// browser, before the upload: drawn onto a canvas and sent as a JPEG. A phone's photo often is too
// large. Everything else goes as it is, byte for byte: a PDF, a photo the reader takes, another image.
// A card receipt photographed under „Belege“ is always redrawn (uprightPhoto): upright, a JPEG, and
// small enough for a phone's network.
//
// DOM only: the page imports it (EL uploadReceipt, ReceiptDrop take). The image, the canvases and the
// object URLs come through ImageEnv, so the tests hand in stand-ins. Nothing runs on import.
import { sniffAttachmentType } from './attachment'
import { PHOTO_MAX_BYTES } from './limits'

// iOS limits a canvas by its area (16,7 MP); the reader takes no edge over 8000 px; a step that
// shrinks further keeps the short edge legible
export const MAX_CANVAS_AREA = 16_777_216
export const MAX_LONG_EDGE = 8000
export const MIN_SHORT_EDGE = 1000
// The long edge of a receipt photographed on the phone: its small print stays legible, at about 1 MB
export const PHOTO_EDGE = 2600

export type ScaleStep = { width: number; height: number; quality: number }
const STEP_FACTORS = [1, 0.8, 0.64, 0.5, 0.4]
// A float product such as 1290 · (8000 / 12000) lands a hair under 860: floored with a margin far
// below a pixel, which can never push a step over a limit
const floorPx = (x: number) => Math.max(1, Math.floor(x + 1e-6))

// The sizes to try, largest first, for an image of w × h px: the first fits the canvas and the long
// edge and never enlarges, the others are smaller while the short edge keeps 1000 px. [] for a size
// that is 0 or no number.
export function scaleSteps(w: number, h: number): ScaleStep[] {
  if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return []
  const s0 = Math.min(1, Math.sqrt(MAX_CANVAS_AREA / (w * h)), MAX_LONG_EDGE / Math.max(w, h))
  const steps: ScaleStep[] = []
  for (let i = 0; i < STEP_FACTORS.length; i++) {
    const width = floorPx(w * s0 * STEP_FACTORS[i]), height = floorPx(h * s0 * STEP_FACTORS[i])
    if (i > 0 && Math.min(width, height) < MIN_SHORT_EDGE) break
    steps.push({ width, height, quality: i < 2 ? 0.85 : 0.8 })
  }
  return steps
}

// The same for a receipt from the phone: from `maxEdge` down, but the short edge keeps 1000 px (a long
// bill) as far as the canvas and the photo itself have them
export function photoSteps(w: number, h: number, maxEdge: number): ScaleStep[] {
  const [first] = scaleSteps(w, h)
  if (!first) return []
  const { width, height } = first
  const s = Math.min(1, Math.max(maxEdge / Math.max(width, height), MIN_SHORT_EDGE / Math.min(width, height)))
  return scaleSteps(width * s, height * s).map(step => ({ ...step, quality: 0.8 }))
}

// A drawn canvas read back (RGBA): every pixel the same means the draw failed onto the white ground
// (iOS short of memory). No pixels at all counts as blank too.
export function looksBlank(rgba: ArrayLike<number>): boolean {
  for (let i = 4; i + 3 < rgba.length; i += 4) {
    if (rgba[i] !== rgba[0] || rgba[i + 1] !== rgba[1] || rgba[i + 2] !== rgba[2] || rgba[i + 3] !== rgba[3]) return false
  }
  return true
}

// The browser's pieces prepareReceiptFile uses
export type ImageEnv = {
  image: () => HTMLImageElement
  canvas: () => HTMLCanvasElement
  objectUrl: (blob: Blob) => string
  revokeObjectUrl: (url: string) => void
}
const browserEnv = (): ImageEnv => ({
  // An <img>, never createImageBitmap: it applies the EXIF orientation, so a portrait photo is drawn
  // upright and naturalWidth/Height are its upright size
  image: () => new Image(),
  canvas: () => document.createElement('canvas'),
  objectUrl: blob => URL.createObjectURL(blob),
  revokeObjectUrl: url => URL.revokeObjectURL(url),
})

// One size on the file's canvas: a white ground (a transparent PNG would turn black), the image, then
// a 32×32 copy read back (looksBlank). null when it failed: no context, a blank draw, no blob, a throw.
async function drawStep(img: HTMLImageElement, canvas: HTMLCanvasElement, probe: HTMLCanvasElement, step: ScaleStep): Promise<Blob | null> {
  try {
    canvas.width = step.width
    canvas.height = step.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, step.width, step.height)
    ctx.drawImage(img, 0, 0, step.width, step.height)
    probe.width = probe.height = 32
    const copy = probe.getContext('2d')
    if (!copy) return null
    copy.drawImage(canvas, 0, 0, 32, 32)
    if (looksBlank(copy.getImageData(0, 0, 32, 32).data)) return null
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', step.quality))
  } catch {
    return null
  }
}

// The first size whose JPEG the reader takes; null when the browser cannot read the image or none is
// small enough. One canvas per file, released before the next: iOS caps the memory of all together.
async function shrink(file: File, env: ImageEnv, steps: (w: number, h: number) => ScaleStep[]): Promise<Blob | null> {
  const img = env.image()
  const canvas = env.canvas()
  const probe = env.canvas()
  const url = env.objectUrl(file)
  try {
    img.src = url
    await img.decode()
    for (const step of steps(img.naturalWidth, img.naturalHeight)) {
      const blob = await drawStep(img, canvas, probe, step)
      if (blob && blob.size <= PHOTO_MAX_BYTES) return blob
    }
    return null
  } finally {
    canvas.width = canvas.height = 0
    probe.width = probe.height = 0
    env.revokeObjectUrl(url)
    img.src = ''
  }
}

// „IMG_0001.jpeg“ → „IMG_0001“; a name of an extension only → „beleg“
const baseName = (name: string) => name.replace(/\.[^./\\]*$/, '') || 'beleg'

/**
 * A chosen file as it is uploaded: a JPEG or PNG (by its bytes) over PHOTO_MAX_BYTES as a smaller
 * JPEG, any other the very same file. `failed`: it could not be made smaller, so `file` is the
 * original, which Mado keeps unread. Never throws.
 */
export async function prepareReceiptFile(file: File, env: ImageEnv = browserEnv()): Promise<{ file: File; failed: boolean }> {
  if (file.size <= PHOTO_MAX_BYTES) return { file, failed: false }
  try {
    const type = sniffAttachmentType(new Uint8Array(await file.slice(0, 1024).arrayBuffer()))
    if (type !== 'jpg' && type !== 'png') return { file, failed: false }
    const blob = await shrink(file, env, scaleSteps)
    return blob ? { file: new File([blob], `${baseName(file.name)}.jpg`, { type: 'image/jpeg' }), failed: false } : { file, failed: true }
  } catch {
    return { file, failed: true }
  }
}

/**
 * A receipt photographed on the phone (any image the browser can show, however small) as an upright
 * JPEG with a long edge of `maxEdge` at most. null: it could not be drawn. Never throws.
 */
export async function uprightPhoto(file: File, env: ImageEnv = browserEnv(), maxEdge = PHOTO_EDGE): Promise<Blob | null> {
  try {
    return await shrink(file, env, (w, h) => photoSteps(w, h, maxEdge))
  } catch {
    return null
  }
}
