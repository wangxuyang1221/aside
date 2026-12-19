// Shared by the native host and the extension worker. Measure the encoded bytes, not JS code units.
// Also provides browser-safe Playwright frame & document generation tracking for observation and target binding.

import type { Frame, Page } from 'playwright-core'

const MAX = 16 * 1024 * 1024
// A single Playwright utility-world bootstrap is ~340 KiB. Keep it on the
// direct path. Even a base64-encoded chunk fits the 1 MiB native limit.
const SLICE = 512 * 1024
type Packet = Record<string, any>
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf8', { fatal: true })
function base64(bytes: Uint8Array) {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64')
  let s = ''
  for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return btoa(s)
}
export function transmit(packet: Packet, post: (frame: Packet, encoded?: Uint8Array) => void) {
  const bytes = encoder.encode(JSON.stringify(packet))
  if (bytes.length > MAX) throw new Error('PAYLOAD_TOO_LARGE')
  if (bytes.length <= SLICE) return post(packet, bytes)
  const chunkId = crypto.randomUUID()
  const { sid, id } = packet
  for (let offset = 0; offset < bytes.length; offset += SLICE)
    post({
      sid,
      id,
      chunkId,
      offset,
      total: bytes.length,
      part: base64(bytes.subarray(offset, offset + SLICE)),
    })
}

export class Receiver {
  private partials = new Map<
    string,
    { bytes: Uint8Array; offset: number; timer: ReturnType<typeof setTimeout> }
  >()
  accept(packet: Packet): Packet | undefined {
    if (!Object.hasOwn(packet, 'chunkId')) return packet
    const { chunkId, offset, total, sid, id, part } = packet
    const key = JSON.stringify([sid, id, chunkId])
    const invalid = (): never => {
      throw new Error('INVALID_FRAME')
    }
    if (
      typeof chunkId !== 'string' ||
      chunkId.length > 64 ||
      !Number.isSafeInteger(total) ||
      total <= SLICE ||
      total > MAX ||
      typeof part !== 'string' ||
      part.length > 4 * Math.ceil(SLICE / 3)
    )
      return invalid()
    let state = this.partials.get(key)
    if (!state) {
      const used = [...this.partials.values()].reduce((n, p) => n + p.bytes.length, 0)
      if (offset !== 0 || this.partials.size >= 4 || used + total > 2 * MAX) return invalid()
      state = {
        bytes: new Uint8Array(total),
        offset: 0,
        timer: setTimeout(() => this.partials.delete(key), 5000),
      }
      this.partials.set(key, state)
    }
    if (offset !== state.offset || total !== state.bytes.length) return invalid()
    const decoded = atob(part)
    if (decoded.length !== Math.min(SLICE, total - offset)) return invalid()
    for (let i = 0; i < decoded.length; i++) state.bytes[offset + i] = decoded.charCodeAt(i)
    state.offset += decoded.length
    clearTimeout(state.timer)
    if (state.offset < total) {
      state.timer = setTimeout(() => this.partials.delete(key), 5000)
      return
    }
    this.partials.delete(key)
    const result = JSON.parse(decoder.decode(state.bytes))
    if (result.sid !== sid || result.id !== id || result.chunkId) return invalid()
    return result
  }
}

// --- Frame & Document Generation Tracking (0.6.0-alpha) ---

export type FrameInfo = {
  id: string
  parent?: string
  document?: string
  origin?: string
  accessible: boolean
}

export type FrameChainLink = {
  id: string
  document: string
  origin: string
}

export type FrameSignal = 'frame' | 'canvas' | 'video' | 'editor'

export type FrameGap = {
  code: 'FRAME_UNAVAILABLE' | 'CROSS_ORIGIN_FRAME'
  reason: 'detached' | 'probe_failed' | 'owner_missing' | 'child_missing' | 'subframe_omitted'
  frame?: string
  parent?: string
  ref?: string
}

export type FrameSnapshot = {
  hasContent: Set<Frame>
  frameGaps: FrameGap[]
  frames: FrameInfo[]
  gaps: string[]
  signals: FrameSignal[]
}

export type FrameResolution =
  | { ok: true; frame: Frame; id: string; document: string; chain: FrameChainLink[] }
  | { ok: false; code: 'STALE_REF' | 'DOCUMENT_CHANGED'; reason: string }

export type FrameTrackerHooks = {
  onMainNavigate?: (documentId: string, url: string) => void
  onFrameNavigate?: (frame: Frame, documentId: string) => void
  onFrameDetach?: (frame: Frame, frameId?: string) => void
}

function opaqueId(prefix: string): string {
  return prefix + '_' + crypto.randomUUID().replace(/-/g, '')
}

export function frameOrigin(frame: Frame): string {
  try {
    const raw = frame.url()
    if (!raw || !URL.canParse(raw)) return 'null'
    const parsed = new URL(raw)
    return parsed.origin === 'null' ? 'null' : parsed.origin
  } catch {
    return 'null'
  }
}

export function frameOriginChain(frame: Frame): string[] {
  const chain: string[] = []
  for (let current: Frame | null = frame; current; current = current.parentFrame()) {
    chain.unshift(frameOrigin(current))
  }
  return chain
}

export class FrameTracker {
  private readonly frameIds = new WeakMap<Frame, string>()
  private readonly idToFrame = new Map<string, Frame>()
  private readonly docIds = new WeakMap<Frame, string>()
  private readonly observedDocById = new Map<string, string>()
  private readonly inaccessibleFrames = new WeakSet<Frame>()
  private mainVersion = 0

  constructor(
    readonly page: Page,
    initialDocument?: string,
    private readonly hooks?: FrameTrackerHooks,
  ) {
    const root = page.mainFrame()
    this.docIds.set(root, initialDocument || opaqueId('doc'))
    this.registerFrame(root)

    page.on('frameattached', (frame) => {
      this.registerFrame(frame)
      if (!this.docIds.has(frame)) this.docIds.set(frame, opaqueId('doc'))
    })

    page.on('framenavigated', (frame) => {
      const nextDoc = opaqueId('doc')
      this.docIds.set(frame, nextDoc)
      this.inaccessibleFrames.delete(frame)
      this.registerFrame(frame)
      if (frame === page.mainFrame()) {
        this.mainVersion++
        this.hooks?.onMainNavigate?.(nextDoc, page.url())
      }
      this.hooks?.onFrameNavigate?.(frame, nextDoc)
    })

    page.on('framedetached', (frame) => {
      const existingId = this.frameIds.get(frame)
      if (existingId) {
        this.idToFrame.delete(existingId)
        this.observedDocById.delete(existingId)
      }
      this.inaccessibleFrames.delete(frame)
      this.hooks?.onFrameDetach?.(frame, existingId)
    })
  }

  private registerFrame(frame: Frame): string {
    let id = this.frameIds.get(frame)
    if (!id) {
      id = opaqueId('frame')
      this.frameIds.set(frame, id)
    }
    this.idToFrame.set(id, frame)
    return id
  }

  document(frame: Frame = this.page.mainFrame()): string {
    let doc = this.docIds.get(frame)
    if (!doc) {
      doc = opaqueId('doc')
      this.docIds.set(frame, doc)
    }
    return doc
  }

  syncMainDocument(documentId: string): void {
    const root = this.page.mainFrame()
    if (this.document(root) !== documentId) {
      this.docIds.set(root, documentId)
      this.mainVersion++
    }
  }

  get mainDocument(): string {
    return this.document(this.page.mainFrame())
  }

  get version(): number {
    return this.mainVersion
  }

  get stamp(): string {
    return `${this.mainVersion}|${this.mainDocument}|${this.page.url()}`
  }

  idOf(frame: Frame): string {
    return this.registerFrame(frame)
  }

  recordObserved(frame: Frame): string {
    const id = this.registerFrame(frame)
    this.observedDocById.set(id, this.document(frame))
    return id
  }

  isAccessible(frame: Frame): boolean {
    return !frame.isDetached() && !this.inaccessibleFrames.has(frame)
  }

  markInaccessible(frame: Frame): void {
    this.inaccessibleFrames.add(frame)
  }

  chainOf(frame: Frame): FrameChainLink[] {
    const chain: FrameChainLink[] = []
    for (let current: Frame | null = frame; current; current = current.parentFrame()) {
      chain.unshift({
        id: this.registerFrame(current),
        document: this.document(current),
        origin: frameOrigin(current),
      })
    }
    return chain
  }

  resolveFrame(frameId?: string): FrameResolution {
    if (!frameId) {
      const root = this.page.mainFrame()
      if (root.isDetached()) {
        return { ok: false, code: 'STALE_REF', reason: 'main frame is detached' }
      }
      const id = this.registerFrame(root)
      return {
        ok: true,
        frame: root,
        id,
        document: this.document(root),
        chain: this.chainOf(root),
      }
    }

    const frame = this.idToFrame.get(frameId)
    if (!frame || frame.isDetached()) {
      return { ok: false, code: 'STALE_REF', reason: 'frame reference is unknown or detached' }
    }

    const observedDoc = this.observedDocById.get(frameId)
    const currentDoc = this.document(frame)
    if (observedDoc && observedDoc !== currentDoc) {
      return { ok: false, code: 'DOCUMENT_CHANGED', reason: 'frame navigated since observation' }
    }

    // Verify ancestor chain has not detached or navigated away since observation
    for (let parent = frame.parentFrame(); parent; parent = parent.parentFrame()) {
      if (parent.isDetached()) {
        return { ok: false, code: 'STALE_REF', reason: 'ancestor frame is detached' }
      }
      const parentId = this.frameIds.get(parent)
      if (parentId) {
        const expectedParentDoc = this.observedDocById.get(parentId)
        if (expectedParentDoc && expectedParentDoc !== this.document(parent)) {
          return { ok: false, code: 'DOCUMENT_CHANGED', reason: 'ancestor frame navigated since observation' }
        }
      }
    }

    return {
      ok: true,
      frame,
      id: frameId,
      document: currentDoc,
      chain: this.chainOf(frame),
    }
  }

  verifyChain(expected: readonly FrameChainLink[]): FrameResolution {
    if (!expected.length) {
      return { ok: false, code: 'STALE_REF', reason: 'empty frame chain' }
    }
    const leaf = expected[expected.length - 1]
    const frame = this.idToFrame.get(leaf.id)
    if (!frame || frame.isDetached()) {
      return { ok: false, code: 'STALE_REF', reason: 'target frame detached or unknown' }
    }
    const liveChain = this.chainOf(frame)
    if (liveChain.length !== expected.length) {
      return { ok: false, code: 'STALE_REF', reason: 'frame parent chain length changed' }
    }
    for (let i = 0; i < expected.length; i++) {
      const want = expected[i]
      const got = liveChain[i]
      if (want.id !== got.id) {
        return { ok: false, code: 'STALE_REF', reason: 'frame parent chain changed' }
      }
      if (want.document !== got.document) {
        return { ok: false, code: 'DOCUMENT_CHANGED', reason: 'frame document changed' }
      }
      if (want.origin !== got.origin) {
        return { ok: false, code: 'DOCUMENT_CHANGED', reason: 'frame origin changed' }
      }
    }
    return {
      ok: true,
      frame,
      id: leaf.id,
      document: leaf.document,
      chain: liveChain,
    }
  }

  async snapshot(): Promise<FrameSnapshot> {
    const allFrames = this.page.frames()
    const liveSet = new Set(allFrames)

    // Prune detached frame entries from the lookup table
    for (const [id, f] of this.idToFrame.entries()) {
      if (!liveSet.has(f) || f.isDetached()) {
        this.idToFrame.delete(id)
        this.observedDocById.delete(id)
      }
    }

    const mainOrigin = frameOrigin(this.page.mainFrame())
    const signals = new Set<FrameSignal>()
    const gaps: string[] = []
    if (allFrames.length > 1) signals.add('frame')

    const frames: FrameInfo[] = new Array(allFrames.length)
    const hasContent = new Set<Frame>()
    const frameGaps: FrameGap[] = []

    await Promise.all(
      allFrames.map(async (frame, index) => {
        const id = this.recordObserved(frame)
        const parent = frame.parentFrame()
        const origin = frameOrigin(frame)
        const row: FrameInfo = {
          id,
          ...(parent ? { parent: this.recordObserved(parent) } : {}),
          document: this.document(frame),
          origin: origin === 'null' ? undefined : origin,
          accessible: true,
        }
        frames[index] = row

        if (frame.isDetached()) {
          row.accessible = false
          this.inaccessibleFrames.add(frame)
          gaps.push('FRAME_UNAVAILABLE')
          frameGaps.push({ code: 'FRAME_UNAVAILABLE', reason: 'detached', frame: id, parent: row.parent })
          return
        }

        const probe = await frame
          .evaluate(() => ({
            hasContent: !!document.body && (!!document.body.textContent?.trim() ||
              !!document.body.querySelector('input,button,select,textarea,a[href],iframe,[role],img,canvas,video,[contenteditable]')),
            canvas: !!document.querySelector('canvas'),
            video: !!document.querySelector('video'),
            editor: !!document.querySelector('textarea,[contenteditable="true"],[contenteditable=""],[role="textbox"]'),
          }))
          .catch(() => null)

        if (!probe) {
          row.accessible = false
          this.inaccessibleFrames.add(frame)
          const crossOrigin = origin !== mainOrigin
          const code = crossOrigin ? 'CROSS_ORIGIN_FRAME' : 'FRAME_UNAVAILABLE'
          gaps.push(code)
          frameGaps.push({ code, reason: 'probe_failed', frame: id, parent: row.parent })
          return
        }

        this.inaccessibleFrames.delete(frame)
        if (probe.hasContent) hasContent.add(frame)
        if (probe.canvas) signals.add('canvas')
        if (probe.video) signals.add('video')
        if (probe.editor) signals.add('editor')
      }),
    )

    return {
      frames,
      hasContent,
      frameGaps,
      gaps: [...new Set(gaps)],
      signals: [...signals],
    }
  }
}
