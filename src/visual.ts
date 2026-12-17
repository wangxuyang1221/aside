import { setTimeout as delay } from 'node:timers/promises'
import { fail, guard } from './errors.js'
import type { Aim, Input, Rect } from './tools.js'
import { Observations } from './observe.js'
import { fileType, publish } from './policy.js'

type Shot = Input<'screenshot'>
type Photo = {
  png: Buffer
  raw: Buffer
  width: number
  height: number
  rect: Rect
  geometry: string
  pointable: boolean
  clipped: boolean
  at: number
  scale: 'css' | 'device'
}
type Pixel = Extract<Aim, { by: 'pixel' }>
const viewport = () => ({
  width: innerWidth,
  height: innerHeight,
  x: scrollX,
  y: scrollY,
  scale: visualViewport?.scale,
  dpr: devicePixelRatio,
})
function contains(p: Photo, r: Rect) {
  if (r.x < 0 || r.y < 0 || r.x + r.w > p.width || r.y + r.h > p.height)
    fail('UNSUPPORTED_GEOMETRY', 'region')
}
function difference(a: Photo, b: Photo, r: Rect) {
  if (a.width !== b.width || a.height !== b.height) return { ratio: 1, edges: 0 }
  let changed = 0,
    edges = 0,
    matched = 0,
    count = 0
  for (let y = Math.floor(r.y); y < r.y + r.h; y++)
    for (let x = Math.floor(r.x); x < r.x + r.w; x++) {
      const i = y * a.width + x
      count++
      if (Math.abs(a.raw[i] - b.raw[i]) > 24) changed++
      if (x && y) {
        const edge = (p: Photo) =>
          Math.max(Math.abs(p.raw[i] - p.raw[i - 1]), Math.abs(p.raw[i] - p.raw[i - p.width]))
        const l = edge(a),
          m = edge(b)
        // Weight strong edges. Small brightness shifts under hover can flip a
        // binary threshold on most antialiased glyph pixels without moving them.
        if (Math.max(l, m) > 32) {
          edges += Math.max(l, m)
          matched += Math.min(Math.max(l, m), Math.min(l, m) + 16)
        }
      }
    }
  return { ratio: changed / Math.max(1, count), edges: edges ? matched / edges : 1 }
}
function grid(width: number, height: number, step: number) {
  const lines: string[] = []
  for (let x = step; x < width; x += step)
    lines.push('<path d="M' + x + ' 0V' + height + '"/><text x="' + (x + 2) + '" y="14">' + x + '</text>')
  for (let y = step; y < height; y += step)
    lines.push('<path d="M0 ' + y + 'H' + width + '"/><text x="2" y="' + (y - 2) + '">' + y + '</text>')
  return Buffer.from(
    '<svg width="' +
      width +
      '" height="' +
      height +
      '" xmlns="http://www.w3.org/2000/svg"><g fill="#f45" stroke="#f45" stroke-opacity=".65" font-size="11">' +
      lines.join('') +
      '</g></svg>',
  )
}
function screenEvidence() {
  const controller = new AbortController()
  const expiry = setTimeout(() => controller.abort(), 90000)
  const elements = new WeakMap<Element, string>()
  function fingerprint(el: Element) {
    const b = el.getBoundingClientRect()
    return [b.x, b.y, b.width, b.height, el.scrollLeft, el.scrollTop].join(',')
  }
  for (const el of document.querySelectorAll('*')) {
    const b = el.getBoundingClientRect()
    if (b.bottom >= 0 && b.right >= 0 && b.x < innerWidth && b.y < innerHeight)
      elements.set(el, fingerprint(el))
  }
  let intervention = false
  for (const type of ['pointerdown', 'keydown', 'wheel'])
    window.addEventListener(
      type,
      (e) => {
        if (e.isTrusted) intervention = true
      },
      { capture: true, signal: controller.signal },
    )
  return {
    check(x: number, y: number) {
      const el = document.elementFromPoint(x, y)
      if (controller.signal.aborted) return 'STALE_IMAGE'
      if (intervention) return 'USER_EDITED'
      if (!el || !elements.has(el) || elements.get(el) !== fingerprint(el)) return 'SCENE_CHANGED'
      return ''
    },
    dispose() {
      clearTimeout(expiry)
      controller.abort()
    },
  }
}
export class Visual {
  private evidence?: import('playwright-core').JSHandle<ReturnType<typeof screenEvidence>>
  private current?: Photo
  private previous?: { op: string; photo: Photo }
  constructor(private obs: Observations) {}
  startWrite(op: string, visual: boolean) {
    this.previous = visual && this.current ? { op, photo: this.current } : undefined
  }
  reset() {
    this.current = undefined
    const e = this.evidence
    this.evidence = undefined
    if (e)
      void e
        .evaluate((v) => v.dispose())
        .catch(() => {})
        .finally(() => e.dispose().catch(() => {}))
  }
  private async capture(area: Shot['area'], scale: Photo['scale'], omitBackground = false): Promise<Photo> {
    const page = this.obs.page
    const locator = area?.kind === 'element' ? await this.obs.resolve(area.target) : undefined
    const clip = area?.kind === 'clip' ? area.region : undefined
    const before = await page.evaluate(viewport)
    const rect = clip ?? { x: 0, y: 0, w: before.width, h: before.height }
    if (clip && (clip.x + clip.w > before.width || clip.y + clip.h > before.height))
      fail('UNSUPPORTED_GEOMETRY')
    const mask = page.frames().map((f) => f.locator(this.obs.maskedFields))
    const options = { type: 'png' as const, scale, omitBackground, mask, maskColor: '#303030', timeout: 5000 }
    const png = locator
      ? await locator.screenshot(options)
      : await page.screenshot({
          ...options,
          fullPage: area?.kind === 'full',
          clip: clip ? { x: clip.x, y: clip.y, width: clip.w, height: clip.h } : undefined,
        })
    const width = png.readUInt32BE(16),
      height = png.readUInt32BE(20)
    if (width * height > 12000000) fail('PAYLOAD_TOO_LARGE', 'image')
    const { default: sharp } = await import('sharp')
    const raw = await sharp(png).removeAlpha().greyscale().raw().toBuffer()
    const geometry = JSON.stringify(before)
    const pointable =
      (!area || area.kind === 'clip' || area.kind === 'viewport') &&
      before.scale === 1 &&
      geometry === JSON.stringify(await page.evaluate(viewport))
    return { png, raw, width, height, geometry, rect, scale, pointable, clipped: !!clip, at: Date.now() }
  }
  private repeat(p: Photo) {
    return this.capture(p.clipped ? { kind: 'clip', region: p.rect } : undefined, p.scale)
  }
  async shot(a: Shot, roots: string[], signal: AbortSignal) {
    let change: 'settled' | 'changing' | 'none' | undefined
    let photo: Photo | undefined
    const stamp = this.obs.stamp
    if (a.after) {
      if (a.after.op !== this.previous?.op) fail('STALE_IMAGE', 'after')
      const base = this.previous.photo
      const r = a.after.region ?? { x: 0, y: 0, w: base.width, h: base.height }
      contains(base, r)
      let last = base,
        quiet = 0
      change = 'none'
      const until = Date.now() + (a.after.ms ?? 3000)
      do {
        guard(signal)
        const next = await this.repeat(base)
        const d = difference(base, next, r),
          delta = difference(last, next, r)
        change = d.ratio > 0.015 || d.edges < 0.9 ? 'changing' : 'none'
        if (change === 'changing' && delta.ratio <= 0.015 && delta.edges >= 0.9) {
          quiet ||= Date.now()
          if (Date.now() - quiet >= 250) {
            change = 'settled'
            break
          }
        } else quiet = 0
        last = next
        await delay(120, undefined, { signal })
      } while (Date.now() < until)
    }
    this.reset()
    this.evidence = await this.obs.page.evaluateHandle(screenEvidence)
    photo = await this.capture(a.area, a.scale ?? 'css', a.omitBackground)
    if (
      !photo.pointable &&
      !a.area &&
      photo.geometry !== JSON.stringify(await this.obs.page.evaluate(viewport))
    ) {
      this.reset()
      this.evidence = await this.obs.page.evaluateHandle(screenEvidence)
      photo = await this.capture(a.area, a.scale ?? 'css', a.omitBackground)
    }
    guard(signal)
    const base = await this.obs.basic()
    const focus = await this.obs.focus()
    if (stamp !== this.obs.stamp) fail('VIEW_CHANGED', 'capture')
    this.current = photo
    const { width, height, pointable } = photo
    const suffix = a.file && fileType(a.file)
    const format =
      a.format ?? (suffix === 'jpg' || suffix === 'jpeg' ? 'jpeg' : suffix === 'webp' ? 'webp' : 'png')
    let bytes = photo.png
    if (a.grid || format !== 'png') {
      const { default: sharp } = await import('sharp')
      let pipeline = sharp(bytes)
      if (a.grid) pipeline = pipeline.composite([{ input: grid(width, height, a.grid) }])
      bytes = await pipeline.toFormat(format).toBuffer()
    }
    if (bytes.length > 8 * 1024 * 1024) fail('PAYLOAD_TOO_LARGE', 'encode')
    guard(signal)
    const saved = a.file ? publish(roots, a.file, format, bytes) : undefined
    return {
      data: {
        ...base,
        tab: this.obs.tab,
        op: a.op,
        width,
        height,
        pointable,
        focus,
        change,
        file: saved?.file,
      },
      image: { type: 'image' as const, mimeType: 'image/' + format, data: bytes.toString('base64') },
      uri: saved?.uri,
    }
  }
  async pixel(aim: Pixel, wheel = false) {
    const photo = this.current
    if (!photo || Date.now() - photo.at > 60000) fail('STALE_IMAGE', 'image')
    if (!photo.pointable) fail('UNSUPPORTED_GEOMETRY', 'image')
    const { width, height, rect } = photo
    const { x, y } = aim
    if (x >= width || y >= height) fail('UNSUPPORTED_GEOMETRY', 'pixel')
    const point = { x: rect.x + ((x + 0.5) * rect.w) / width, y: rect.y + ((y + 0.5) * rect.h) / height }
    const r = aim.region ?? {
      x: Math.max(0, x - 64),
      y: Math.max(0, y - 24),
      w: Math.min(width, x + 64) - Math.max(0, x - 64),
      h: Math.min(height, y + 24) - Math.max(0, y - 24),
    }
    contains(photo, r)
    if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) fail('UNSUPPORTED_GEOMETRY', 'region')
    const page = this.obs.page
    const problem = await this.evidence?.evaluate((e, p) => e.check(p.x, p.y), point)
    if (problem) fail(problem, 'hit')
    const hit = await page.evaluateHandle((p) => document.elementFromPoint(p.x, p.y), point)
    const validate = async () => {
      if (JSON.stringify(await page.evaluate(viewport)) !== photo.geometry) fail('VIEW_CHANGED', 'geometry')
      if (
        !(await hit.evaluate(
          (el, p) => !!el && el === document.elementFromPoint(p.x, p.y) && !el.matches(p.secret),
          { ...point, secret: this.obs.maskedFields },
        ))
      )
        fail('SCENE_CHANGED', 'hit')
      if (wheel) return
      const fresh = await this.repeat(photo)
      const d = difference(photo, fresh, r)
      if (d.edges < 0.9 || (d.ratio > 0.2 && d.edges < 0.98)) fail('SCENE_CHANGED', 'compare')
    }
    return { ...point, validate, dispose: () => hit.dispose() }
  }
}
