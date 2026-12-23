import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { looksBlank, photoSteps, prepareReceiptFile, scaleSteps, uprightPhoto, MAX_CANVAS_AREA, MAX_LONG_EDGE, MIN_SHORT_EDGE, type ImageEnv } from '../receipt-image'
import { PHOTO_MAX_BYTES } from '../limits'

// prepareReceiptFile with stand-ins for the browser (an <img>, canvases, object URLs): no DOM, no
// network. Synthetic only: the first bytes of a format, made-up names and sizes.
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const text = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0))
// A file of `size` bytes that starts with `head`
function fileOf(head: Uint8Array, size: number, name: string, type = ''): File {
  const b = new Uint8Array(size)
  b.set(head)
  return new File([b], name, { type })
}
const BIG = 6_000_000

type Fake = {
  decode?: boolean            // false: img.decode() rejects
  size?: [number, number]     // the image's natural size
  blobs?: (number | null)[]   // toBlob's size per call (null: no blob); then 1 000 000
  context?: boolean           // false: getContext('2d') → null
  blank?: boolean[]           // the 32×32 copy per step is all one colour
}
// The stand-ins and what they saw
function fakeEnv(f: Fake = {}) {
  const log: string[] = []
  const canvases: { width: number; height: number }[] = []
  const images: { src: string }[] = []
  const revoked: string[] = []
  let urls = 0, blobs = 0, copies = 0
  const env: ImageEnv = {
    image: () => {
      const img = {
        src: '', naturalWidth: f.size?.[0] ?? 4032, naturalHeight: f.size?.[1] ?? 3024,
        decode: async () => {
          log.push(`decode ${img.src}`)
          if (f.decode === false) throw new Error('EncodingError: the source image cannot be decoded')
        },
      }
      images.push(img)
      return img as unknown as HTMLImageElement
    },
    canvas: () => {
      const canvas = {
        width: 300, height: 150,
        getContext: () => (f.context === false ? null : {
          set fillStyle(v: string) { log.push(`fillStyle ${v}`) },
          fillRect: (...a: number[]) => log.push(`fillRect ${a.join(',')}`),
          drawImage: (_src: unknown, ...a: number[]) => log.push(`drawImage ${a.join(',')}`),
          getImageData: () => {
            const data = new Uint8ClampedArray(32 * 32 * 4).fill(255)
            if (!(f.blank?.[copies++] ?? false)) data[5] = 120
            return { data }
          },
        }),
        toBlob: (cb: (b: Blob | null) => void, type: string, q: number) => {
          log.push(`toBlob ${type} ${q} ${canvas.width}x${canvas.height}`)
          const n = f.blobs && blobs < f.blobs.length ? f.blobs[blobs] : 1_000_000
          blobs++
          cb(n === null ? null : new Blob([new Uint8Array(n)], { type }))
        },
      }
      canvases.push(canvas)
      return canvas as unknown as HTMLCanvasElement
    },
    objectUrl: () => `blob:test/${++urls}`,
    revokeObjectUrl: url => { revoked.push(url) },
  }
  const released = () => {
    assert.deepEqual([canvases.map(c => [c.width, c.height]), revoked, images.map(i => i.src)], [[[0, 0], [0, 0]], ['blob:test/1'], ['']])
  }
  return { env, log, canvases, images, released, blobsAsked: () => log.filter(l => l.startsWith('toBlob')) }
}

describe('prepareReceiptFile — a photo made smaller for the reader (Job 2)', () => {
  test('a photo of up to 3,7 MB, a PDF and another image of any size: the very same file, nothing drawn', async () => {
    for (const file of [
      fileOf(JPEG, PHOTO_MAX_BYTES, 'IMG_0001.jpg', 'image/jpeg'), fileOf(PNG, 900, 'Scan.png', 'image/png'),
      fileOf(text('%PDF-1.7\n'), BIG, 'Rechnung.pdf', 'application/pdf'), fileOf(text('GIF89a'), BIG, 'Beleg.gif', 'image/gif'),
      // a name and type that say JPEG are no JPEG
      fileOf(text('RIFF'), BIG, 'Beleg.jpg', 'image/jpeg'),
    ]) {
      const fake = fakeEnv()
      const out = await prepareReceiptFile(file, fake.env)
      assert.deepEqual([out.file === file, out.failed, fake.images.length + fake.canvases.length], [true, false, 0], file.name)
    }
  })
  test('one byte more: drawn on a white ground through an <img>, a JPEG named .jpg; everything released', async () => {
    for (const [head, name, want] of [[JPEG, 'IMG_0001.jpeg', 'IMG_0001.jpg'], [PNG, 'Scan.12.png', 'Scan.12.jpg'], [JPEG, '.jpg', 'beleg.jpg'], [JPEG, 'Foto', 'Foto.jpg']] as const) {
      const fake = fakeEnv({ blobs: [1_400_000] })
      const { file, failed } = await prepareReceiptFile(fileOf(head, PHOTO_MAX_BYTES + 1, name), fake.env)
      assert.deepEqual([file.name, file.type, file.size, failed], [want, 'image/jpeg', 1_400_000, false])
      assert.deepEqual(fake.log, [
        'decode blob:test/1', 'fillStyle #fff', 'fillRect 0,0,4032,3024', 'drawImage 0,0,4032,3024', 'drawImage 0,0,32,32', 'toBlob image/jpeg 0.85 4032x3024',
      ])
      fake.released()
    }
  })
  test('down the sizes until the reader takes it: 3,7 MB is enough, one byte more is not', async () => {
    const fake = fakeEnv({ blobs: [PHOTO_MAX_BYTES + 1, PHOTO_MAX_BYTES] })
    const { file, failed } = await prepareReceiptFile(fileOf(JPEG, BIG, 'IMG_0002.jpg'), fake.env)
    assert.deepEqual([file.size, failed, fake.blobsAsked()], [PHOTO_MAX_BYTES, false, ['toBlob image/jpeg 0.85 4032x3024', 'toBlob image/jpeg 0.85 3225x2419']])
  })
  test('a blank draw or no blob: the next size; blank at every size: the original, never an empty picture', async () => {
    const once = fakeEnv({ blank: [true], blobs: [null, 700_000] })
    assert.equal((await prepareReceiptFile(fileOf(JPEG, BIG, 'a.jpg'), once.env)).file.size, 700_000)
    assert.deepEqual(once.blobsAsked(), ['toBlob image/jpeg 0.85 3225x2419', 'toBlob image/jpeg 0.8 2580x1935'])
    const blank = fakeEnv({ blank: Array(5).fill(true) })
    const original = fileOf(JPEG, BIG, 'b.jpg')
    const out = await prepareReceiptFile(original, blank.env)
    assert.deepEqual([out.file === original, out.failed, blank.blobsAsked()], [true, true, []])
    blank.released()
  })
  test('too large at every size, an image the browser cannot read or without a size, no canvas: the original, said as failed, all released', async () => {
    for (const [why, f] of Object.entries({
      large: { blobs: Array(5).fill(PHOTO_MAX_BYTES + 1) }, decode: { decode: false }, size: { size: [0, 0] }, context: { context: false },
    } as Record<string, Fake>)) {
      const fake = fakeEnv(f)
      const original = fileOf(PNG, BIG, 'Scan.png', 'image/png')
      const out = await prepareReceiptFile(original, fake.env)
      assert.deepEqual([out.file === original, out.failed], [true, true], why)
      fake.released()
    }
  })
  test('never throws: a browser without a canvas, a file that cannot be read (a cloud file not on the device)', async () => {
    const original = fileOf(JPEG, BIG, 'c.jpg')
    const broken: ImageEnv = { ...fakeEnv().env, canvas: () => { throw new Error('canvas not available') } }
    assert.deepEqual(await prepareReceiptFile(original, broken), { file: original, failed: true })
    const gone = { name: 'd.jpg', type: 'image/jpeg', size: BIG, slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) } as unknown as File
    const out = await prepareReceiptFile(gone, fakeEnv().env)
    assert.deepEqual([out.file === gone, out.failed], [true, true])
  })
})

describe('uprightPhoto — a receipt photographed on the phone', () => {
  const small = fileOf(JPEG, 1_000_000, 'image.jpg', 'image/jpeg')
  test('always redrawn, a small JPEG too: 2600 px at most, as a JPEG; all released', async () => {
    const fake = fakeEnv({ size: [3024, 4032], blobs: [900_000] })
    const blob = await uprightPhoto(small, fake.env)
    assert.deepEqual([blob?.size, blob?.type, fake.blobsAsked()], [900_000, 'image/jpeg', ['toBlob image/jpeg 0.8 1950x2600']])
    fake.released()
  })
  test('a long bill keeps 1000 px across, a photo smaller than that its own size; the canvas and the reader’s limits hold', () => {
    const first = (w: number, h: number, edge = 2600) => { const s = photoSteps(w, h, edge)[0]; return `${s.width}x${s.height}` }
    assert.deepEqual([first(1170, 5000), first(800, 3000), first(640, 480), first(3024, 4032, 2000)], ['1000x4273', '800x3000', '640x480', '1500x2000'])
    assert.equal(first(1290, 12000), '860x8000')
    for (const [w, h] of [[3024, 4032], [8064, 6048], [16000, 16000], [1170, 5000]]) {
      for (const s of photoSteps(w, h, 2600)) assert.ok(s.width * s.height <= MAX_CANVAS_AREA && s.width <= w && s.height <= h, `${w}x${h}`)
    }
    assert.deepEqual(photoSteps(0, 100, 2600), [])
  })
  test('still too large for the reader: the next size', async () => {
    const fake = fakeEnv({ size: [3024, 4032], blobs: [PHOTO_MAX_BYTES + 1, 2_000_000] })
    assert.equal((await uprightPhoto(small, fake.env))?.size, 2_000_000)
  })
  test('what the browser can’t show or draw is null, never an error', async () => {
    for (const f of [{ decode: false }, { blank: Array(5).fill(true) }, { context: false }]) assert.equal(await uprightPhoto(small, fakeEnv(f).env), null)
    assert.equal(await uprightPhoto(small, { ...fakeEnv().env, canvas: () => { throw new Error('no canvas') } }), null)
  })
})

describe('scaleSteps, looksBlank', () => {
  const sizes = (w: number, h: number) => scaleSteps(w, h).map(s => `${s.width}x${s.height} ${s.quality}`)
  test('a phone photo: its own size, then smaller; 48 MP and a long screenshot start within the canvas and 8000 px; never enlarged', () => {
    assert.deepEqual(sizes(4032, 3024), ['4032x3024 0.85', '3225x2419 0.85', '2580x1935 0.8', '2016x1512 0.8', '1612x1209 0.8'])
    assert.equal(sizes(8064, 6048)[0], '4729x3547 0.85')
    assert.deepEqual([sizes(1290, 12000), sizes(1170, 2532), sizes(800, 600)], [['860x8000 0.85'], ['1170x2532 0.85'], ['800x600 0.85']])
    for (const [w, h] of [[0, 3024], [4032, 0], [NaN, 3024], [-4032, 3024], [Infinity, 3024]]) assert.deepEqual(scaleSteps(w, h), [])
    for (const [w, h] of [[4032, 3024], [3024, 4032], [8064, 6048], [1290, 12000], [4097, 4097], [9000, 300], [1, 100000], [16000, 16000]]) {
      scaleSteps(w, h).forEach((s, i) => {
        assert.ok(s.width * s.height <= MAX_CANVAS_AREA && Math.max(s.width, s.height) <= MAX_LONG_EDGE && s.width <= w && s.height <= h && s.width >= 1, `${w}x${h} ${i}`)
        assert.ok(i === 0 || Math.min(s.width, s.height) >= MIN_SHORT_EDGE, `${w}x${h} ${i} short edge`)
      })
    }
  })
  test('every pixel the same is blank, one that differs in any channel is not', () => {
    assert.deepEqual([looksBlank(new Uint8ClampedArray(400).fill(255)), looksBlank([])], [true, true])
    for (const c of [0, 1, 2, 3]) {
      const p = new Uint8ClampedArray(400).fill(255)
      p[396 + c] = 254
      assert.equal(looksBlank(p), false, `channel ${c}`)
    }
  })
})

// What the stand-ins replace, and where the page calls it, read from the source
describe('the browser’s parts and the page', () => {
  const src = (...p: string[]) => readFileSync(join(import.meta.dirname, '..', '..', '..', ...p), 'utf8')
  const code = src('lib', 'expenses', 'receipt-image.ts').replace(/^\s*\/\/.*$/gm, '')
  test('an <img> (it turns the photo upright), never createImageBitmap', () => {
    assert.match(code, /image: \(\) => new Image\(\),/)
    assert.match(code, /await img\.decode\(\)/)
    assert.doesNotMatch(code, /createImageBitmap/)
  })
  test('at a line: before the 15 MB check, and what goes up, its name and what is read are the smaller one; said once it is there', () => {
    const page = src('components', 'bank', 'ExpenseLines.tsx')
    const upload = page.slice(page.indexOf('async function uploadReceipt('), page.indexOf('async function readReceipt('))
    assert.match(upload, /setBusy\(true\)\n\s*const \{ file, failed \} = await prepareReceiptFile\(picked\)\n\s*if \(file\.size > 15 \* 1024 \* 1024\) \{ setBusy\(false\); toast\.error/)
    assert.equal(upload.match(/\bpicked\b/g)?.length, 2)
    assert.match(upload, /if \(attached && failed\) toast\.warning\(t\('expenses\.receiptShrinkFailed'\)\)/)
  })
  test('dropped: before the upload, its name the smaller one’s; said once however many', () => {
    const drop = src('components', 'bank', 'ReceiptDrop.tsx')
    const take = drop.slice(drop.indexOf('async function take('), drop.indexOf('const assign ='))
    assert.ok(take.indexOf('await prepareReceiptFile(picked)') > 0)
    assert.ok(take.indexOf('await prepareReceiptFile(picked)') < take.indexOf('inboxPath(file.name'))
    assert.equal(take.match(/\bpicked\b/g)?.length, 2)
    assert.match(take, /if \(failed\) toast\.warning\(t\('expenses\.receiptShrinkFailed'\), \{ id: 'receipt-shrink' \}\)/)
  })
})
