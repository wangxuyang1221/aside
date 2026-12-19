// Aside 0.6.0-alpha visual capture (S4 screenshot), masking, grid overlay,
// visual settle detection, and strict image-to-viewport coordinate mapping.

import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ElementHandle, JSHandle } from 'playwright-core'
import { fail, guard, token } from './errors.js'
import { Observations, type NodeTarget } from './observe.js'
import type { FocusInfo } from './tools.js'

export type Rect = {
  x: number
  y: number
  w: number
  h: number
}

export type ScreenshotArea =
  | 'viewport'
  | 'full'
  | { clip: Rect }
  | { target: NodeTarget }

export type ScreenshotAfter = {
  receipt: string
  region?: Rect
  ms?: number
}

export type ScreenshotOptions = {
  area?: ScreenshotArea
  scale?: 'css' | 'device'
  format?: 'png' | 'jpeg' | 'webp'
  quality?: number
  omitBackground?: boolean
  grid?: number
  after?: ScreenshotAfter
  inline?: boolean
}

export type ViewportGeometry = {
  document: string
  scrollX: number
  scrollY: number
  viewportW: number
  viewportH: number
  dpr: number
  visualScale: number
  emulateEpoch: number
}

export type ImageGeometrySnapshot = ViewportGeometry & {
  image: string
  clip: Rect
  width: number
  height: number
  scale: 'css' | 'device'
  pointable: boolean
  clipped: boolean
  at: number
}

export type ScreenshotResult = {
  image: string
  width: number
  height: number
  pointable: boolean
  focus?: FocusInfo
  change?: 'none' | 'changing' | 'settled'
  bytes: number
  mime: string
  data: Buffer
  sha256: string
  inline?: boolean
}

export type ResolvedImagePoint = {
  image: string
  cssX: number
  cssY: number
  x: number
  y: number
  region: Rect
  document: string
  validate: (wheel?: boolean) => Promise<void>
  dispose: () => Promise<void>
}

type StoredPhoto = ImageGeometrySnapshot & {
  png: Buffer
  raw: Buffer
}

export type PreparedScreenshot = {
  options: ScreenshotOptions
  stamp: string
  geometry: ViewportGeometry
  handle?: ElementHandle<Element>
  baseline?: { base: StoredPhoto; region: Rect }
}

const MAX_IMAGES = 16
const IMAGE_TTL_MS = 90_000
const MAX_PIXELS = 12_000_000
const MAX_ENCODED_BYTES = 8 * 1024 * 1024

function readPageViewport() {
  return {
    viewportW: innerWidth,
    viewportH: innerHeight,
    scrollX,
    scrollY,
    visualScale: visualViewport?.scale ?? 1,
    dpr: devicePixelRatio,
  }
}

function geometriesEqual(a: ViewportGeometry, b: ViewportGeometry): boolean {
  return (
    a.document === b.document &&
    a.scrollX === b.scrollX &&
    a.scrollY === b.scrollY &&
    a.viewportW === b.viewportW &&
    a.viewportH === b.viewportH &&
    a.dpr === b.dpr &&
    a.visualScale === b.visualScale &&
    a.emulateEpoch === b.emulateEpoch
  )
}

// A plain viewport has no fixed coordinates. Chrome can resize it as the
// debugger notice appears on a newly attached tab.
function liveViewport(options: ScreenshotOptions): boolean {
  return (options.area ?? 'viewport') === 'viewport' && !options.after
}

function matchesPreparation(options: ScreenshotOptions, a: ViewportGeometry, b: ViewportGeometry): boolean {
  return liveViewport(options)
    ? a.document === b.document && a.emulateEpoch === b.emulateEpoch
    : geometriesEqual(a, b)
}

function checkPixels(w: number, h: number, dpr: number, scale?: ScreenshotOptions['scale']): void {
  if (![w, h, dpr].every(n => Number.isFinite(n) && n > 0)) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  const ratio = scale === 'device' ? dpr : 1
  if (Math.floor(w * ratio) * Math.floor(h * ratio) > MAX_PIXELS) {
    fail('OVER_BUDGET', 'validate', 'none', 'fix', { reason: 'Reduce the capture area or scale to at most 12000000 pixels.' })
  }
}

function assertRectWithin(width: number, height: number, r: Rect, label = 'image region', units = 'image pixels'): void {
  if (
    !Number.isFinite(r.x) ||
    !Number.isFinite(r.y) ||
    !Number.isFinite(r.w) ||
    !Number.isFinite(r.h) ||
    r.x < 0 ||
    r.y < 0 ||
    r.w <= 0 ||
    r.h <= 0 ||
    r.x + r.w > width ||
    r.y + r.h > height
  ) {
    const x = Number.isFinite(r.x) ? Math.min(Math.max(r.x, 0), width - 1) : 0
    const y = Number.isFinite(r.y) ? Math.min(Math.max(r.y, 0), height - 1) : 0
    const w = Math.min(width - x, r.w > 0 ? r.w : 1)
    const h = Math.min(height - y, r.h > 0 ? r.h : 1)
    const axes = [
      r.x + r.w > width && `x+w=${r.x + r.w} > ${width}`,
      r.y + r.h > height && `y+h=${r.y + r.h} > ${height}`,
    ].filter(Boolean).join(', ') || 'invalid origin or size'
    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
      reason: `${label} exceeds the ${width}x${height} ${units} (${axes}). At (${x},${y}) use w <= ${width - x} and h <= ${height - y}. Try x=${x} y=${y} w=${w} h=${h}.`,
    })
  }
}

function pixelDifference(a: StoredPhoto, b: StoredPhoto, r: Rect): { ratio: number; edges: number } {
  if (a.width !== b.width || a.height !== b.height) return { ratio: 1, edges: 0 }
  let changed = 0
  let edges = 0
  let matched = 0
  let count = 0
  const yStart = Math.max(0, Math.floor(r.y))
  const yEnd = Math.min(a.height, Math.ceil(r.y + r.h))
  const xStart = Math.max(0, Math.floor(r.x))
  const xEnd = Math.min(a.width, Math.ceil(r.x + r.w))

  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const i = y * a.width + x
      count++
      if (Math.abs(a.raw[i] - b.raw[i]) > 24) changed++
      if (x > 0 && y > 0) {
        const edgeA = Math.max(Math.abs(a.raw[i] - a.raw[i - 1]), Math.abs(a.raw[i] - a.raw[i - a.width]))
        const edgeB = Math.max(Math.abs(b.raw[i] - b.raw[i - 1]), Math.abs(b.raw[i] - b.raw[i - b.width]))
        const strong = Math.max(edgeA, edgeB)
        if (strong > 32) {
          edges += strong
          matched += Math.min(strong, Math.min(edgeA, edgeB) + 16)
        }
      }
    }
  }
  return { ratio: changed / Math.max(1, count), edges: edges ? matched / edges : 1 }
}

function buildGridOverlay(width: number, height: number, step: number): Buffer {
  const lines: string[] = []
  for (let x = step; x < width; x += step) {
    lines.push(`<path d="M${x} 0V${height}"/><text x="${x + 2}" y="14">${x}</text>`)
  }
  for (let y = step; y < height; y += step) {
    lines.push(`<path d="M0 ${y}H${width}"/><text x="2" y="${y - 2}">${y}</text>`)
  }
  return Buffer.from(
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
      `<g fill="#f45" stroke="#f45" stroke-opacity=".65" font-size="11" font-family="monospace">${lines.join('')}</g>` +
      `</svg>`,
  )
}

function installScreenEvidence() {
  const controller = new AbortController()
  const expiry = setTimeout(() => controller.abort(), 90_000)
  const elements = new WeakMap<Element, string>()

  function fingerprint(el: Element) {
    const b = el.getBoundingClientRect()
    return [b.x, b.y, b.width, b.height, el.scrollLeft, el.scrollTop].join(',')
  }

  for (const el of document.querySelectorAll('*')) {
    const b = el.getBoundingClientRect()
    if (b.bottom >= 0 && b.right >= 0 && b.x < innerWidth && b.y < innerHeight) {
      elements.set(el, fingerprint(el))
    }
  }

  let humanIntervention = false
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    window.addEventListener(
      type,
      (e) => {
        if (e.isTrusted) humanIntervention = true
      },
      { capture: true, signal: controller.signal },
    )
  }

  return {
    check(x: number, y: number) {
      if (controller.signal.aborted) return 'IMAGE_CHANGED'
      if (humanIntervention) return 'USER_EDITED'
      const el = document.elementFromPoint(x, y)
      if (!el || !elements.has(el) || elements.get(el) !== fingerprint(el)) return 'GEOMETRY_CHANGED'
      return ''
    },
    dispose() {
      clearTimeout(expiry)
      controller.abort()
    },
  }
}

export class Visual {
  private readonly images = new Map<string, StoredPhoto>()
  private readonly receiptBaselines = new Map<string, StoredPhoto>()
  private evidence?: JSHandle<ReturnType<typeof installScreenEvidence>>
  private latestImageId?: string
  private emulateEpoch = 0

  constructor(private readonly obs: Observations) {
    this.obs.page.on('framenavigated', (frame) => {
      if (frame === this.obs.page.mainFrame()) {
        this.invalidateImages()
      }
    })
  }

  get currentEmulateEpoch(): number {
    return this.emulateEpoch
  }

  startWrite(receipt: string, visual = true): void {
    const latest = this.latestImageId ? this.images.get(this.latestImageId) : undefined
    if (visual && latest) {
      if (this.receiptBaselines.size >= MAX_IMAGES) {
        const oldest = this.receiptBaselines.keys().next().value
        if (oldest) this.receiptBaselines.delete(oldest)
      }
      this.receiptBaselines.set(receipt, latest)
    }
  }

  invalidateImages(bumpEmulate = false): void {
    if (bumpEmulate) this.emulateEpoch++
    this.images.clear()
    this.latestImageId = undefined
    this.disposeEvidence()
  }

  reset(): void {
    this.invalidateImages(false)
  }

  private disposeEvidence(): void {
    const handle = this.evidence
    this.evidence = undefined
    if (handle) {
      void handle
        .evaluate((v) => v.dispose())
        .catch(() => {})
        .finally(() => handle.dispose().catch(() => {}))
    }
  }

  async readGeometry(): Promise<ViewportGeometry> {
    const vp = await this.obs.page.evaluate(readPageViewport)
    return {
      document: this.obs.document(),
      scrollX: vp.scrollX,
      scrollY: vp.scrollY,
      viewportW: vp.viewportW,
      viewportH: vp.viewportH,
      dpr: vp.dpr,
      visualScale: vp.visualScale,
      emulateEpoch: this.emulateEpoch,
    }
  }

  getGeometry(imageId: string): ImageGeometrySnapshot | undefined {
    const photo = this.images.get(imageId)
    if (!photo) return undefined
    const { png: _p, raw: _r, ...meta } = photo
    return meta
  }

  private storePhoto(photo: StoredPhoto): void {
    const now = Date.now()
    for (const [id, p] of this.images) {
      if (now - p.at > IMAGE_TTL_MS) this.images.delete(id)
    }
    while (this.images.size >= MAX_IMAGES) {
      const oldest = this.images.keys().next().value
      if (!oldest) break
      this.images.delete(oldest)
    }
    this.images.set(photo.image, photo)
    this.latestImageId = photo.image
  }

  private async captureRaw(
    area: ScreenshotArea | undefined,
    scale: 'css' | 'device',
    omitBackground: boolean,
    signal?: AbortSignal,
    prepared?: PreparedScreenshot,
  ): Promise<StoredPhoto> {
    const page = this.obs.page
    const handle = prepared?.handle
    const isClip = typeof area === 'object' && area !== null && 'clip' in area
    const isTarget = typeof area === 'object' && area !== null && 'target' in area
    const isFull = area === 'full'

    if (signal) guard(signal)
    if (isTarget && !handle) fail('STALE_TARGET', 'locate', 'unknown', 'outcome')
    const before = await this.readGeometry()

    let clipRect: Rect
    if (isClip) {
      assertRectWithin(before.viewportW, before.viewportH, area.clip, 'area.clip', 'CSS px viewport')
      clipRect = { x: area.clip.x, y: area.clip.y, w: area.clip.w, h: area.clip.h }
    } else {
      clipRect = { x: 0, y: 0, w: before.viewportW, h: before.viewportH }
      if (!isFull && !isTarget) checkPixels(clipRect.w, clipRect.h, before.dpr, scale)
    }

    const mask = page.frames().map((f) => f.locator(this.obs.maskedFields))
    const shotOptions = {
      type: 'png' as const,
      scale,
      omitBackground,
      mask,
      maskColor: '#303030',
      timeout: 5000,
    }

    const png = handle
      ? await handle.screenshot(shotOptions)
      : await page.screenshot({
          ...shotOptions,
          fullPage: isFull,
          clip: isClip ? { x: clipRect.x, y: clipRect.y, width: clipRect.w, height: clipRect.h } : undefined,
        })

    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    if (width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
      fail('PAYLOAD_TOO_LARGE', 'encode', 'none', 'export', { reason: 'captured image dimensions exceed limit' })
    }

    const { default: sharp } = await import('sharp')
    const raw = await sharp(png).removeAlpha().greyscale().raw().toBuffer()
    const after = await this.readGeometry()
    const resized = before.viewportW !== after.viewportW || before.viewportH !== after.viewportH ||
      before.dpr !== after.dpr || before.visualScale !== after.visualScale
    if (resized && !(prepared && liveViewport(prepared.options))) {
      fail('GEOMETRY_CHANGED', 'dispatch', 'unknown', 'outcome')
    }

    const pointable =
      !isFull &&
      !isTarget &&
      before.visualScale === 1 &&
      geometriesEqual(before, after)

    return {
      image: token('img'),
      document: before.document,
      scrollX: before.scrollX,
      scrollY: before.scrollY,
      viewportW: before.viewportW,
      viewportH: before.viewportH,
      dpr: before.dpr,
      visualScale: before.visualScale,
      emulateEpoch: before.emulateEpoch,
      clip: clipRect,
      width,
      height,
      scale,
      pointable,
      clipped: isClip,
      at: Date.now(),
      png,
      raw,
    }
  }

  private repeatBaseline(base: StoredPhoto, signal?: AbortSignal): Promise<StoredPhoto> {
    const area: ScreenshotArea = base.clipped ? { clip: base.clip } : 'viewport'
    return this.captureRaw(area, base.scale, false, signal)
  }

  async prepareScreenshot(options: ScreenshotOptions = {}, signal?: AbortSignal): Promise<PreparedScreenshot> {
    if (signal) guard(signal)
    const ms = options.after?.ms ?? 3000
    if (!['css', 'device'].includes(options.scale ?? 'css') ||
        !['png', 'jpeg', 'webp'].includes(options.format ?? 'png') ||
        [options.inline, options.omitBackground].some(v => v !== undefined && typeof v !== 'boolean') ||
        !Number.isInteger(ms) || ms < 1 || ms > 30000) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    const format = options.format ?? 'png'
    if (options.quality !== undefined && format === 'png') {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'quality is only supported for jpeg and webp' })
    }
    const quality = format === 'png' ? undefined : (options.quality ?? 90)
    if (quality !== undefined && (!Number.isInteger(quality) || quality < 1 || quality > 100)) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'quality must be an integer between 1 and 100' })
    }
    if (options.grid !== undefined && (!Number.isInteger(options.grid) || options.grid < 20 || options.grid > 400)) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'grid must be an integer between 20 and 400' })
    }

    const stamp = this.obs.stamp
    const area = options.area ?? 'viewport'
    const target = typeof area === 'object' && 'target' in area
      ? await this.obs.resolveTarget(area.target, { signal }) : undefined
    const handle = await target?.locator.elementHandle({ timeout: 2000 })
    if (target && !handle) fail('STALE_TARGET', 'locate', 'none', 'inspect')
    try {
      const geometry = await this.readGeometry()
      const { viewportW, viewportH, dpr } = geometry
      if (typeof area === 'object' && 'clip' in area) {
        assertRectWithin(viewportW, viewportH, area.clip, 'area.clip', 'CSS px viewport')
        checkPixels(area.clip.w, area.clip.h, dpr, options.scale)
      } else if (handle) {
        const box = await handle.boundingBox()
        if (!box) fail('STALE_TARGET', 'locate', 'none', 'inspect')
        checkPixels(box.width, box.height, dpr, options.scale)
      } else if (area === 'full') {
        const size = await this.obs.page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])
        checkPixels(Math.max(viewportW, size[0]), Math.max(viewportH, size[1]), dpr, options.scale)
      } else checkPixels(viewportW, viewportH, dpr, options.scale)

      let baseline: PreparedScreenshot['baseline']
      if (options.after) {
        const base = this.receiptBaselines.get(options.after.receipt)
        if (!base) fail('IMAGE_CHANGED', 'locate', 'none', 'inspect', { reason: 'No baseline screenshot for that receipt.' })
        const region = options.after.region ?? { x: 0, y: 0, w: base.width, h: base.height }
        assertRectWithin(base.width, base.height, region, 'after.region', 'baseline image pixels')
        if (base.clipped) assertRectWithin(viewportW, viewportH, base.clip, 'baseline clip', 'CSS px viewport')
        checkPixels(base.clipped ? base.clip.w : viewportW, base.clipped ? base.clip.h : viewportH, dpr, base.scale)
        baseline = { base, region }
      }
      if (target && handle) await this.obs.verifyElementWitness(handle, target.witness, { frame: target.frame })
      if (!matchesPreparation(options, geometry, await this.readGeometry()) || stamp !== this.obs.stamp) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect')
      }
      if (signal) guard(signal)
      return { stamp, geometry, options, handle, baseline }
    } catch (error) {
      await handle?.dispose().catch(() => {})
      throw error
    }
  }

  async capturePrepared(prepared: PreparedScreenshot, signal?: AbortSignal): Promise<ScreenshotResult> {
    const { options, stamp, geometry, baseline } = prepared
    const { format = 'png', quality, scale = 'css', omitBackground = false } = options
    if (!matchesPreparation(options, geometry, await this.readGeometry()) || stamp !== this.obs.stamp) {
      fail('GEOMETRY_CHANGED', 'dispatch', 'unknown', 'outcome')
    }
    let change: ScreenshotResult['change']
    if (baseline && options.after) {
      const { base, region } = baseline
      let last = base
      let quietSince = 0
      change = 'none'
      const until = Date.now() + (options.after.ms ?? 3000)

      do {
        if (signal) guard(signal)
        const next = await this.repeatBaseline(base, signal)
        const diffFromBase = pixelDifference(base, next, region)
        const diffFromLast = pixelDifference(last, next, region)
        const changed = diffFromBase.ratio > 0.015 || diffFromBase.edges < 0.9
        change = changed ? 'changing' : 'none'
        if (changed && diffFromLast.ratio <= 0.015 && diffFromLast.edges >= 0.9) {
          quietSince ||= Date.now()
          if (Date.now() - quietSince >= 250) {
            change = 'settled'
            break
          }
        } else {
          quietSince = 0
        }
        last = next
        await delay(120, undefined, { signal })
      } while (Date.now() < until)
    }

    this.disposeEvidence()
    this.evidence = await this.obs.page.evaluateHandle(installScreenEvidence).catch(() => undefined)

    let photo = await this.captureRaw(options.area, scale, omitBackground, signal, prepared)
    if (!photo.pointable && (!options.area || options.area === 'viewport')) {
      const liveGeom = await this.readGeometry()
      if (stamp === this.obs.stamp && geometry.emulateEpoch === liveGeom.emulateEpoch && !geometriesEqual(photo, liveGeom)) {
        this.disposeEvidence()
        this.evidence = await this.obs.page.evaluateHandle(installScreenEvidence).catch(() => undefined)
        photo = await this.captureRaw(options.area, scale, omitBackground, signal)
      }
    }

    if (signal) guard(signal)
    const focus = await this.obs.focus().catch(() => undefined)
    if (stamp !== this.obs.stamp) {
      fail('DOCUMENT_CHANGED', 'observe', 'none', 'inspect', { reason: 'document navigated during screenshot' })
    }

    let encoded: Buffer = photo.png
    if (options.grid || format !== 'png') {
      const { default: sharp } = await import('sharp')
      let pipeline = sharp(encoded)
      if (options.grid) {
        pipeline = pipeline.composite([{ input: buildGridOverlay(photo.width, photo.height, options.grid) }])
      }
      if (format === 'jpeg') {
        encoded = await pipeline.jpeg({ quality: quality ?? 90 }).toBuffer()
      } else if (format === 'webp') {
        encoded = await pipeline.webp({ quality: quality ?? 90 }).toBuffer()
      } else {
        encoded = await pipeline.png().toBuffer()
      }
    }

    if (encoded.byteLength > MAX_ENCODED_BYTES) {
      fail('PAYLOAD_TOO_LARGE', 'encode', 'done', 'export', { reason: 'encoded screenshot exceeds 8 MiB limit' })
    }

    if (signal) guard(signal)
    this.storePhoto(photo)

    const sha256 = createHash('sha256').update(encoded).digest('hex')
    const mime = `image/${format}`

    return {
      image: photo.image,
      width: photo.width,
      height: photo.height,
      pointable: photo.pointable,
      ...(focus ? { focus } : {}),
      ...(change ? { change } : {}),
      bytes: encoded.byteLength,
      mime,
      data: encoded,
      sha256,
      ...(options.inline !== undefined ? { inline: options.inline } : {}),
    }
  }

  async resolveImagePoint(
    imageId: string,
    x: number,
    y: number,
    region?: Rect,
    currentGeometry?: ViewportGeometry,
  ): Promise<ResolvedImagePoint> {
    const photo = this.images.get(imageId)
    if (!photo || Date.now() - photo.at > IMAGE_TTL_MS) {
      fail('IMAGE_CHANGED', 'locate', 'none', 'inspect', { reason: 'image snapshot is missing, expired, or invalidated' })
    }

    if (!photo.pointable) {
      fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', {
        reason: 'screenshot is not pointable (full-page, element, zoomed, or unstable viewport)',
      })
    }

    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= photo.width || y >= photo.height) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'pixel coordinates are outside image bounds' })
    }

    const r: Rect = region ?? {
      x: Math.max(0, x - 64),
      y: Math.max(0, y - 24),
      w: Math.min(photo.width, x + 64) - Math.max(0, x - 64),
      h: Math.min(photo.height, y + 24) - Math.max(0, y - 24),
    }
    assertRectWithin(photo.width, photo.height, r)
    if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'point lies outside the specified region' })
    }

    const live = currentGeometry ?? (await this.readGeometry())
    if (live.document !== photo.document) {
      fail('IMAGE_CHANGED', 'locate', 'none', 'inspect', { reason: 'document changed since screenshot was taken' })
    }
    if (live.emulateEpoch !== photo.emulateEpoch) {
      fail('IMAGE_CHANGED', 'locate', 'none', 'inspect', { reason: 'emulation settings changed since screenshot' })
    }
    if (!geometriesEqual(photo, live)) {
      fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', {
        reason: 'viewport size, scroll position, zoom, or DPR changed since screenshot',
      })
    }

    const cssX = photo.clip.x + ((x + 0.5) * photo.clip.w) / photo.width
    const cssY = photo.clip.y + ((y + 0.5) * photo.clip.h) / photo.height

    if (this.evidence) {
      const problem = await this.evidence
        .evaluate((ev, pt) => ev.check(pt.x, pt.y), { x: cssX, y: cssY })
        .catch(() => '')
      if (problem === 'USER_EDITED') fail('USER_EDITED', 'locate', 'none', 'review')
      if (problem === 'IMAGE_CHANGED') fail('IMAGE_CHANGED', 'locate', 'none', 'inspect')
      if (problem === 'GEOMETRY_CHANGED') fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect')
    }

    const page = this.obs.page
    const hit = await page.evaluateHandle((pt) => document.elementFromPoint(pt.x, pt.y), { x: cssX, y: cssY })

    const validate = async (wheel = false): Promise<void> => {
      const checkGeom = await this.readGeometry()
      if (checkGeom.document !== photo.document || checkGeom.emulateEpoch !== photo.emulateEpoch) {
        fail('IMAGE_CHANGED', 'locate', 'none', 'inspect')
      }
      if (!geometriesEqual(photo, checkGeom)) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect')
      }
      const sameHit = await hit
        .evaluate(
          (el, p) => !!el && el === document.elementFromPoint(p.x, p.y) && !el.matches(p.secret),
          { x: cssX, y: cssY, secret: this.obs.maskedFields },
        )
        .catch(() => false)
      if (!sameHit) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', { reason: 'element at point changed or is masked' })
      }
      if (wheel) return
      const fresh = await this.repeatBaseline(photo)
      const diff = pixelDifference(photo, fresh, r)
      if (diff.edges < 0.9 || (diff.ratio > 0.2 && diff.edges < 0.98)) {
        fail('IMAGE_CHANGED', 'locate', 'none', 'inspect', { reason: 'visual region around target point changed' })
      }
    }

    return {
      image: photo.image,
      cssX,
      cssY,
      x: cssX,
      y: cssY,
      region: r,
      document: photo.document,
      validate,
      dispose: async () => {
        await hit.dispose().catch(() => {})
      },
    }
  }
}
