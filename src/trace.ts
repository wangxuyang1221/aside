// Aside 0.6.0-alpha diagnostics (S5 logs & request) and per-page EventInfo stream.

import type { ConsoleMessage, Download, Frame, Page, Request, Response, Worker } from 'playwright-core'
import { envelopeBytes, fitText, type Reservation } from './inspectBudget.js'
import { clean, fail, guard, safeURL, token } from './errors.js'
import type { FrameTracker } from './frames.js'
import { filterMatches, parseBoundedRegex } from './observe.js'
import { defaultSettings, type EffectiveSettings, type Policy } from './policy.js'
import type { EventInfo } from './tools.js'

// --- Public 0.6 Diagnostic Types ---

export type ConsoleLevel = 'error' | 'warning' | 'info' | 'debug'

export type LogRowKind =
  | 'console'
  | 'pageerror'
  | 'request'
  | 'response'
  | 'failure'
  | 'redirect'
  | 'navigation'
  | 'worker'
  | 'download'

export type LogRow = {
  id: string
  seq: number
  kind: LogRowKind
  url?: string
  text?: string
  status?: number
  statusText?: string
  type?: string
  level?: string
  line?: number
  column?: number
  method?: string
  frame?: string
  at?: number
  duration?: number
  reason?: string
  index?: number
  request?: string
  serviceWorker?: boolean
}

export type LogsInput =
  | {
      page?: string
      kind: 'console'
      level?: ConsoleLevel
      history?: boolean
      since?: string
      waitMs?: number
      cache?: boolean
    }
  | {
      page?: string
      kind: 'network'
      static?: boolean
      filter?: string
      history?: boolean
      since?: string
      waitMs?: number
      cache?: boolean
    }
  | {
      page?: string
      cursor: string
    }

export type LogsResult = {
  entries: LogRow[]
  watermark: string
  lost?: number
  more?: string
  gaps?: string[]
}

export type RequestPart =
  | 'all'
  | 'request-headers'
  | 'response-headers'
  | 'request-body'
  | 'response-body'

export type RequestInput =
  | { page?: string; request: string; part?: RequestPart; cache?: boolean }
  | { page?: string; index: number; list?: string; part?: RequestPart; cache?: boolean }
  | { page?: string; cursor: string }

export type HeaderPair = { name: string; value: string }

export type PayloadPart = {
  headers?: HeaderPair[]
  body?: string
  encoding?: 'text' | 'base64'
  size?: number
  redacted?: boolean
}

export type RequestResult = {
  entry: LogRow
  request?: PayloadPart
  response?: PayloadPart
  more?: string
  gaps?: string[]
}

export type TraceOptions = {
  onNavigation?: (event: EventInfo) => void
  frames?: FrameTracker
  policy?: Pick<Policy, 'settings'>
  pageId?: string
}

// --- Internal Records ---

type BufferedEntry = {
  epoch: number
  document: string
  row: LogRow
  requestId?: string
  resourceType?: string
  okResponse?: boolean
  gap?: string
}

type StoredRequest = {
  id: string
  epoch: number
  document: string
  request: Request
  response?: Response
  startedAt: number
  serviceWorker: boolean
  frameId?: string
  frameMissingGap: boolean
  latestRow: LogRow
}

type NetworkListSnapshot = {
  watermark: string
  document: string
  epoch: number
  createdAt: number
  items: Array<{ index: number; requestId: string; row: LogRow }>
}

type WatermarkRecord = {
  watermark: string
  seq: number
  epoch: number
  document: string
  createdAt: number
  networkList?: NetworkListSnapshot
}

type LogsCursor = {
  cursor: string
  page: string
  expiresAt: number
  watermark: string
  lost?: number
  gaps?: string[]
  entries: LogRow[]
  offset: number
}

type RequestCursor = {
  cursor: string
  page: string
  expiresAt: number
  entry: LogRow
  request?: PayloadPart
  response?: PayloadPart
  gaps?: string[]
}

// --- Constants & Helpers ---

const MAX_RING_ENTRIES = 4096
const MAX_ACTION_EVENTS = 1024
const MAX_REQUESTS = 4096
const MAX_WATERMARKS = 128
const MAX_CURSORS = 32
const CURSOR_TTL_MS = 60_000
const STATIC_RESOURCE_TYPES = new Set(['stylesheet', 'image', 'font', 'media', 'script'])
const CONSOLE_LEVELS: readonly ConsoleLevel[] = ['debug', 'info', 'warning', 'error']
const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|(?:token|secret|credential|password|session)/i

function normalizeConsoleLevel(raw: string): ConsoleLevel {
  if (raw === 'error' || raw === 'assert') return 'error'
  if (raw === 'warning' || raw === 'warn') return 'warning'
  if (raw === 'debug' || raw === 'trace' || raw === 'verbose') return 'debug'
  return 'info'
}

function redactHeaders(
  raw: HeaderPair[],
  extraRedact: string[],
  allowSensitive = false,
): { headers: HeaderPair[]; redacted: boolean } {
  if (allowSensitive) {
    return {
      headers: raw.map((h) => ({ name: h.name, value: clean(h.value, 2048) })),
      redacted: false,
    }
  }
  const extraLower = extraRedact.map((s) => s.toLowerCase())
  const kept: HeaderPair[] = []
  let redacted = false
  for (const h of raw) {
    const lower = h.name.toLowerCase()
    const isSensitive =
      SENSITIVE_HEADER_RE.test(h.name) || extraLower.some((pattern) => lower.includes(pattern))
    if (isSensitive) {
      redacted = true
      continue
    }
    kept.push({ name: h.name, value: clean(h.value, 2048) })
  }
  return { headers: kept, redacted }
}

function decodeBody(data: Buffer | null): { body?: string; encoding?: 'text' | 'base64'; size?: number } {
  if (!data) return {}
  const size = data.byteLength
  const text = data.toString('utf8')
  if (Buffer.from(text, 'utf8').equals(data)) {
    return { body: clean(text, text.length), encoding: 'text', size }
  }
  return { body: data.toString('base64'), encoding: 'base64', size }
}

function safeRequestFrame(req: Request): { frame: Frame | null; failed: boolean } {
  try {
    return { frame: req.frame(), failed: false }
  } catch {
    return { frame: null, failed: true }
  }
}

function safeServiceWorker(req: Request): Worker | null {
  try {
    return req.serviceWorker()
  } catch {
    return null
  }
}

// --- Trace Class ---

export class Trace {
  private readonly settings: EffectiveSettings
  private readonly frames?: FrameTracker
  private readonly pageId: string

  private readonly ring: BufferedEntry[] = []
  private readonly requestsById = new Map<string, StoredRequest>()
  private readonly requestIds = new WeakMap<Request, StoredRequest>()
  private readonly watermarks = new Map<string, WatermarkRecord>()
  private readonly listsByDocument = new Map<string, NetworkListSnapshot[]>()
  private readonly logsCursors = new Map<string, LogsCursor>()
  private readonly requestCursors = new Map<string, RequestCursor>()
  private readonly logWaiters = new Set<() => void>()

  private readonly actionEvents: EventInfo[] = []
  private readonly actionWaiters = new Set<() => void>()
  private actionSeq = 0
  private actionLost = 0

  private seq = 0
  private lostTotal = 0
  private epoch = 0
  private currentDocId: string
  private hidden = false

  constructor(
    private readonly page: Page,
    options?: TraceOptions,
  ) {
    this.settings = options?.policy?.settings ?? defaultSettings
    this.frames = options?.frames
    this.pageId = options?.pageId ?? 'page'
    this.currentDocId = this.frames?.mainDocument ?? token('doc')

    this.attachListeners(options?.onNavigation)
  }

  private get docId(): string {
    return this.frames?.mainDocument ?? this.currentDocId
  }

  private frameIdOf(frame: Frame | null): string | undefined {
    if (!frame) return undefined
    return this.frames ? this.frames.idOf(frame) : undefined
  }

  private attachListeners(onNavigation?: TraceOptions['onNavigation']): void {
    const page = this.page

    page.on('framenavigated', (frame) => {
      const isMain = frame === page.mainFrame()
      if (isMain) {
        this.epoch++
        this.currentDocId = this.frames?.mainDocument ?? token('doc')
        // Associate the navigation request for this URL with the new document epoch
        for (let i = this.ring.length - 1; i >= 0; i--) {
          const item = this.ring[i]
          if (item.requestId) {
            const stored = this.requestsById.get(item.requestId)
            if (stored && stored.request.isNavigationRequest() && stored.request.url() === page.url()) {
              stored.epoch = this.epoch
              stored.document = this.docId
              item.epoch = this.epoch
              item.document = this.docId
              break
            }
          }
        }
      }

      const url = safeURL(frame.url())
      this.pushRing({
        kind: 'navigation',
        url,
        frame: this.frameIdOf(frame),
      })

      if (isMain) {
        const event = this.recordActionEvent({ kind: 'navigation', url })
        onNavigation?.(event)
      }
    })

    page.on('request', (req: Request) => {
      if (this.hidden) return
      const sw = safeServiceWorker(req)
      const isSw = Boolean(sw)
      const { frame, failed } = isSw ? { frame: null, failed: true } : safeRequestFrame(req)
      const frameId = frame ? this.frameIdOf(frame) : undefined
      const requestId = token('req')
      const url = safeURL(req.url())
      const method = req.method()
      const resourceType = req.resourceType()
      const now = Date.now()

      const entryRow = this.pushRing(
        {
          kind: 'request',
          url,
          method,
          type: resourceType,
          request: requestId,
          ...(frameId ? { frame: frameId } : {}),
          ...(isSw ? { serviceWorker: true } : {}),
        },
        {
          requestId,
          resourceType,
          gap: isSw && failed ? 'SW_FRAME_UNAVAILABLE' : undefined,
        },
      )

      const stored: StoredRequest = {
        id: requestId,
        epoch: this.epoch,
        document: this.docId,
        request: req,
        startedAt: now,
        serviceWorker: isSw,
        frameId,
        frameMissingGap: isSw && failed,
        latestRow: entryRow,
      }
      this.storeRequest(stored)

      const prevReq = req.redirectedFrom()
      if (prevReq) {
        const prevStored = this.requestIds.get(prevReq)
        this.pushRing(
          {
            kind: 'redirect',
            url,
            method,
            type: resourceType,
            request: prevStored?.id ?? requestId,
            ...(frameId ? { frame: frameId } : {}),
            ...(isSw ? { serviceWorker: true } : {}),
          },
          { requestId: prevStored?.id ?? requestId, resourceType },
        )
        this.recordActionEvent({ kind: 'redirect', url })
      }
    })

    page.on('response', (res: Response) => {
      if (this.hidden) return
      const req = res.request()
      const stored = this.requestIds.get(req)
      const requestId = stored?.id ?? token('req')
      const duration = stored ? Math.max(0, Date.now() - stored.startedAt) : undefined
      const status = res.status()
      const statusText = clean(res.statusText(), 128)
      const url = safeURL(res.url())
      const method = req.method()
      const resourceType = req.resourceType()
      const isSw = stored?.serviceWorker ?? Boolean(safeServiceWorker(req))
      const frameId = stored?.frameId

      const row = this.pushRing(
        {
          kind: 'response',
          url,
          method,
          type: resourceType,
          status,
          ...(statusText ? { statusText } : {}),
          duration,
          request: requestId,
          ...(frameId ? { frame: frameId } : {}),
          ...(isSw ? { serviceWorker: true } : {}),
        },
        {
          requestId,
          resourceType,
          okResponse: res.ok(),
          gap: stored?.frameMissingGap ? 'SW_FRAME_UNAVAILABLE' : undefined,
        },
      )

      if (stored) {
        stored.response = res
        stored.latestRow = row
      } else {
        this.storeRequest({
          id: requestId,
          epoch: this.epoch,
          document: this.docId,
          request: req,
          response: res,
          startedAt: Date.now(),
          serviceWorker: isSw,
          frameId,
          frameMissingGap: isSw && !frameId,
          latestRow: row,
        })
      }
    })

    page.on('requestfailed', (req: Request) => {
      if (this.hidden) return
      const stored = this.requestIds.get(req)
      const requestId = stored?.id ?? token('req')
      const duration = stored ? Math.max(0, Date.now() - stored.startedAt) : undefined
      const reason = clean(req.failure()?.errorText ?? 'request failed', 256)
      const url = safeURL(req.url())
      const method = req.method()
      const resourceType = req.resourceType()
      const isSw = stored?.serviceWorker ?? Boolean(safeServiceWorker(req))
      const frameId = stored?.frameId

      const row = this.pushRing(
        {
          kind: 'failure',
          url,
          method,
          type: resourceType,
          duration,
          reason,
          request: requestId,
          ...(frameId ? { frame: frameId } : {}),
          ...(isSw ? { serviceWorker: true } : {}),
        },
        {
          requestId,
          resourceType,
          okResponse: false,
          gap: stored?.frameMissingGap ? 'SW_FRAME_UNAVAILABLE' : undefined,
        },
      )

      if (stored) {
        stored.latestRow = row
      }
    })

    page.on('console', (msg: ConsoleMessage) => {
      if (this.hidden) return
      const loc = msg.location()
      this.pushRing({
        kind: 'console',
        level: normalizeConsoleLevel(msg.type()),
        text: clean(msg.text(), 2048),
        url: safeURL(loc.url),
        line: loc.lineNumber,
        column: loc.columnNumber,
      })
    })

    page.on('pageerror', (err: Error) => {
      if (this.hidden) return
      this.pushRing({
        kind: 'pageerror',
        level: 'error',
        text: clean(err.message || String(err), 2048),
        url: safeURL(page.url()),
        line: 0,
      })
    })

    page.on('worker', (worker: Worker) => {
      if (this.hidden) return
      this.pushRing({
        kind: 'worker',
        url: safeURL(worker.url()),
      })
    })

    page.on('download', (dl: Download) => {
      if (this.hidden) return
      // PageEngine publishes the action event once it has allocated the download ID.
      const url = safeURL(dl.url())
      this.pushRing({
        kind: 'download',
        url,
        text: clean(dl.suggestedFilename(), 256),
      })
    })

    page.on('crash', () => {
      this.recordActionEvent({ kind: 'crash', url: safeURL(page.url()) })
    })

    page.on('close', () => {
      this.recordActionEvent({ kind: 'closed', url: safeURL(page.url()) })
    })
  }

  private storeRequest(stored: StoredRequest): void {
    this.requestIds.set(stored.request, stored)
    while (this.requestsById.size >= MAX_REQUESTS) {
      const oldest = this.requestsById.keys().next().value
      if (!oldest) break
      this.requestsById.delete(oldest)
    }
    this.requestsById.set(stored.id, stored)
  }

  private pushRing(
    fields: Omit<LogRow, 'id' | 'seq' | 'at'>,
    meta?: { requestId?: string; resourceType?: string; okResponse?: boolean; gap?: string },
  ): LogRow {
    const seq = ++this.seq
    const row: LogRow = {
      id: token('log'),
      seq,
      at: Date.now(),
      ...fields,
    }
    if (this.ring.length >= MAX_RING_ENTRIES) {
      this.ring.shift()
      this.lostTotal++
    }
    this.ring.push({
      epoch: this.epoch,
      document: this.docId,
      row,
      requestId: meta?.requestId,
      resourceType: meta?.resourceType,
      okResponse: meta?.okResponse,
      gap: meta?.gap,
    })
    for (const wake of this.logWaiters) wake()
    return row
  }

  // --- Confidential Mode ---

  get isConfidential(): boolean {
    return this.hidden
  }

  confidential(): void {
    this.hidden = true
    this.ring.length = 0
    this.requestsById.clear()
    this.watermarks.clear()
    this.listsByDocument.clear()
    this.logsCursors.clear()
    this.requestCursors.clear()
  }

  // --- Action EventInfo Stream (for actionEvents / wait / status) ---

  recordActionEvent(ev: Omit<EventInfo, 'seq'>): EventInfo {
    const seq = ++this.actionSeq
    const full: EventInfo = { seq, ...ev }
    if (this.actionEvents.length >= MAX_ACTION_EVENTS) {
      this.actionEvents.shift()
      this.actionLost++
    }
    this.actionEvents.push(full)
    for (const wake of this.actionWaiters) wake()
    return full
  }

  currentActionWatermark(): string {
    return `ev_${this.actionSeq}`
  }

  private parseActionWatermark(after?: string): number {
    if (!after) return 0
    const m = /^ev_(\d+)$/.exec(after)
    if (!m) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'invalid event watermark' })
    return Number(m[1])
  }

  actionEventsSince(after?: string, limit = 64): { events: EventInfo[]; after: string; lost?: number } {
    const sinceSeq = this.parseActionWatermark(after)
    const oldest = this.actionEvents.length ? this.actionEvents[0].seq : this.actionSeq + 1
    const lost = sinceSeq > 0 && sinceSeq + 1 < oldest ? oldest - sinceSeq - 1 : 0
    const matched = this.actionEvents.filter((e) => e.seq > sinceSeq).slice(0, limit)
    const lastSeq = matched.length ? matched[matched.length - 1].seq : Math.max(sinceSeq, this.actionSeq)
    return {
      events: matched,
      after: `ev_${lastSeq}`,
      ...(lost > 0 ? { lost } : {}),
    }
  }

  async waitForActionEvent(
    predicate: (ev: EventInfo) => boolean,
    opts: { after?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ events: EventInfo[]; after: string; matched: EventInfo }> {
    const sinceSeq = this.parseActionWatermark(opts.after)
    const timeoutMs = opts.timeoutMs ?? this.settings.waitMs
    const deadline = Date.now() + timeoutMs

    for (;;) {
      if (opts.signal) guard(opts.signal)
      const unseen = this.actionEvents.filter((e) => e.seq > sinceSeq)
      const hit = unseen.find(predicate)
      if (hit) {
        return {
          events: unseen.slice(0, 64),
          after: `ev_${unseen[unseen.length - 1].seq}`,
          matched: hit,
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        fail('WAIT_TIMEOUT', 'observe', 'none', 'status', { reason: 'timed out waiting for page event' })
      }
      await this.waitSignal(this.actionWaiters, remaining, opts.signal)
    }
  }

  private waitSignal(waiters: Set<() => void>, ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) fail('CANCELLED', 'cancel', 'none', 'status')
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        waiters.delete(onWake)
        signal?.removeEventListener('abort', onAbort)
      }
      const onWake = () => {
        cleanup()
        resolve()
      }
      const onAbort = () => {
        cleanup()
        reject(new Error('CANCELLED'))
      }
      const timer = setTimeout(onWake, ms)
      waiters.add(onWake)
      signal?.addEventListener('abort', onAbort, { once: true })
    }).catch(() => {
      if (signal?.aborted) fail('CANCELLED', 'cancel', 'none', 'status')
    })
  }

  // --- Watermark & Cursor Management ---

  private issueWatermark(seq: number, networkList?: NetworkListSnapshot): string {
    while (this.watermarks.size >= MAX_WATERMARKS) {
      const oldest = this.watermarks.keys().next().value
      if (!oldest) break
      this.watermarks.delete(oldest)
    }
    const id = token('wm')
    const record: WatermarkRecord = {
      watermark: id,
      seq,
      epoch: this.epoch,
      document: this.docId,
      createdAt: Date.now(),
      networkList,
    }
    if (networkList) {
      networkList.watermark = id
      const docLists = this.listsByDocument.get(this.docId) ?? []
      docLists.push(networkList)
      if (docLists.length > 32) docLists.shift()
      this.listsByDocument.set(this.docId, docLists)
    }
    this.watermarks.set(id, record)
    return id
  }

  private pruneCursors(): void {
    const now = Date.now()
    for (const [k, c] of this.logsCursors) {
      if (c.expiresAt <= now) this.logsCursors.delete(k)
    }
    while (this.logsCursors.size > MAX_CURSORS) {
      const oldest = this.logsCursors.keys().next().value
      if (!oldest) break
      this.logsCursors.delete(oldest)
    }
    for (const [k, c] of this.requestCursors) {
      if (c.expiresAt <= now) this.requestCursors.delete(k)
    }
    while (this.requestCursors.size > MAX_CURSORS) {
      const oldest = this.requestCursors.keys().next().value
      if (!oldest) break
      this.requestCursors.delete(oldest)
    }
  }

  // --- S5 `logs` ---

  async logs(input: LogsInput, options: { pageId?: string; signal?: AbortSignal; artifact?: Reservation } = {}): Promise<LogsResult> {
    if (this.hidden) fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'page is confidential' })
    const pageId = options.pageId ?? input.page ?? this.pageId

    if ('cursor' in input) {
      return this.continueLogsCursor(pageId, input.cursor)
    }

    if (input.kind === 'network' && input.filter) {
      parseBoundedRegex(input.filter)
    }

    let sinceSeq = 0
    if (input.since) {
      const wm = this.watermarks.get(input.since)
      if (!wm) {
        fail('EXPIRED', 'observe', 'none', 'reconcile', { reason: 'watermark is unknown or expired' })
      }
      sinceSeq = wm.seq
    }

    const waitMs = input.waitMs ?? 0
    const deadline = Date.now() + waitMs

    for (;;) {
      if (options.signal) guard(options.signal)
      const collected = this.collectLogs(input, sinceSeq)
      if (collected.entries.length > 0 || Date.now() >= deadline) {
        const latestSeq = collected.entries.length
          ? collected.entries[collected.entries.length - 1].seq
          : Math.max(sinceSeq, this.seq)
        const networkList: NetworkListSnapshot | undefined =
          input.kind === 'network'
            ? {
                watermark: '',
                document: this.docId,
                epoch: this.epoch,
                createdAt: Date.now(),
                items: collected.networkItems,
              }
            : undefined
        const watermark = this.issueWatermark(latestSeq, networkList)
        return this.paginateLogs(pageId, collected.entries, watermark, collected.lost, collected.gaps, 0, options.artifact)
      }
      const remaining = deadline - Date.now()
      await this.waitSignal(this.logWaiters, Math.min(remaining, 250), options.signal)
    }
  }

  private collectLogs(
    input: Exclude<LogsInput, { cursor: string }>,
    sinceSeq: number,
  ): {
    entries: LogRow[]
    networkItems: Array<{ index: number; requestId: string; row: LogRow }>
    lost: number
    gaps: string[]
  } {
    const history = Boolean(input.history)
    const gaps = new Set<string>()

    const oldestSeq = this.ring.length ? this.ring[0].row.seq : this.seq + 1
    let lost = 0
    if (sinceSeq > 0 && sinceSeq + 1 < oldestSeq) {
      lost = oldestSeq - sinceSeq - 1
      gaps.add('LOG_OVERFLOW')
    } else if (sinceSeq === 0 && this.lostTotal > 0) {
      lost = this.lostTotal
      gaps.add('LOG_OVERFLOW')
    }

    const scoped = this.ring.filter(
      (item) => item.row.seq > sinceSeq && (history || item.epoch === this.epoch),
    )

    if (input.kind === 'console') {
      const minLevel = input.level ?? this.settings.consoleLevel ?? 'info'
      const minRank = CONSOLE_LEVELS.indexOf(minLevel)
      const entries: LogRow[] = []
      for (const item of scoped) {
        if (item.row.kind !== 'console' && item.row.kind !== 'pageerror') continue
        const rowLevel = normalizeConsoleLevel(item.row.level ?? 'info')
        if (CONSOLE_LEVELS.indexOf(rowLevel) < minRank) continue
        entries.push({ ...item.row })
      }
      return { entries, networkItems: [], lost, gaps: [...gaps] }
    }

    // kind === 'network'
    const includeStatic = Boolean(input.static)
    const rawNetwork = scoped.filter((item) => {
      if (!['request', 'response', 'failure', 'redirect'].includes(item.row.kind)) return false
      if (!includeStatic && item.resourceType && STATIC_RESOURCE_TYPES.has(item.resourceType)) {
        // Exclude successful static assets; keep failures or error status codes
        if (item.row.kind === 'failure') return true
        if (item.row.kind === 'response' && (item.row.status ?? 0) >= 400) return true
        if (item.row.kind === 'request') {
          const stored = item.requestId ? this.requestsById.get(item.requestId) : undefined
          if (!stored) return false
          if (stored.response && !stored.response.ok()) return true
          if (stored.request.failure()) return true
          return false
        }
        return false
      }
      return true
    })

    const urls = rawNetwork.map((item) => item.row.url ?? '')
    const mask = input.filter ? filterMatches(urls, input.filter) : undefined

    const entries: LogRow[] = []
    const networkItems: Array<{ index: number; requestId: string; row: LogRow }> = []
    let nextIndex = 1

    for (let i = 0; i < rawNetwork.length; i++) {
      if (mask && !mask[i]) continue
      const item = rawNetwork[i]
      if (item.gap) gaps.add(item.gap)
      const indexedRow: LogRow = { ...item.row, index: nextIndex }
      entries.push(indexedRow)
      if (item.requestId) {
        networkItems.push({ index: nextIndex, requestId: item.requestId, row: indexedRow })
      }
      nextIndex++
    }

    return { entries, networkItems, lost, gaps: [...gaps] }
  }

  private paginateLogs(
    pageId: string,
    allEntries: LogRow[],
    watermark: string,
    lost: number,
    gaps: string[],
    offset: number,
    artifact?: Reservation,
  ): LogsResult {
    const budget = this.settings.outputBytes
    const slice: LogRow[] = []
    const cursor = token('cur')
    gaps = [...gaps]
    let idx = offset
    const fits = (row: LogRow) => envelopeBytes({
      entries: [...slice, row], watermark, lost: lost || undefined, gaps: gaps.length ? gaps : undefined,
      more: idx + 1 < allEntries.length ? cursor : undefined,
    }, artifact) <= budget
    while (idx < allEntries.length) {
      let row = allEntries[idx]
      if (!fits(row)) {
        if (slice.length) break
        const { id, seq, kind, request, index } = row
        const minimal = { id, seq, kind, request, index }
        if (!gaps.includes('ENTRY_TRUNCATED')) gaps.push('ENTRY_TRUNCATED')
        const text = fitText(row.text ?? row.url ?? '', 0, budget, text => fits({ ...minimal, text }))
        row = { ...minimal, text }
      }
      slice.push(row)
      idx++
    }

    let more: string | undefined
    if (idx < allEntries.length) {
      more = cursor
      this.logsCursors.set(more, {
        cursor: more,
        page: pageId,
        expiresAt: Date.now() + CURSOR_TTL_MS,
        watermark,
        ...(lost > 0 ? { lost } : {}),
        ...(gaps.length ? { gaps } : {}),
        entries: allEntries,
        offset: idx,
      })
      this.pruneCursors()
    }

    return {
      entries: slice,
      watermark,
      ...(lost > 0 ? { lost } : {}),
      ...(more ? { more } : {}),
      ...(gaps.length ? { gaps } : {}),
    }
  }

  private continueLogsCursor(pageId: string, cursorId: string): LogsResult {
    this.pruneCursors()
    const cur = this.logsCursors.get(cursorId)
    if (!cur) {
      fail('EXPIRED', 'observe', 'none', 'reconcile', { reason: 'logs cursor expired or evicted' })
    }
    if (cur.page !== pageId) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'cursor belongs to a different page' })
    }
    const result = this.paginateLogs(pageId, cur.entries, cur.watermark, cur.lost ?? 0, cur.gaps ?? [], cur.offset)
    this.logsCursors.delete(cursorId)
    return result
  }

  // --- S5 `request` (Never re-fetches!) ---

  async request(
    input: RequestInput,
    options: { pageId?: string; allowSensitiveHeaders?: boolean; artifact?: Reservation } = {},
  ): Promise<RequestResult> {
    if (this.hidden) fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'page is confidential' })
    const pageId = options.pageId ?? input.page ?? this.pageId

    if ('cursor' in input) {
      return this.continueRequestCursor(pageId, input.cursor)
    }

    let stored: StoredRequest | undefined
    let entryRow: LogRow | undefined

    if ('request' in input) {
      stored = this.requestsById.get(input.request)
      if (!stored) {
        fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'request ID not found or evicted' })
      }
      entryRow = { ...stored.latestRow }
    } else {
      // 1-based index lookup bound to a network list watermark
      let listSnap: NetworkListSnapshot | undefined
      if (input.list) {
        const wm = this.watermarks.get(input.list)
        if (!wm?.networkList) {
          fail('EXPIRED', 'observe', 'none', 'reconcile', { reason: 'network list watermark expired or unknown' })
        }
        listSnap = wm.networkList
      } else {
        const docLists = this.listsByDocument.get(this.docId) ?? []
        if (docLists.length === 0) {
          fail('NOT_FOUND', 'locate', 'none', 'status', {
            reason: 'no network list recorded for current document; call logs(kind:"network") first',
          })
        }
        if (docLists.length > 1) {
          fail('AMBIGUOUS', 'locate', 'none', 'choose', {
            reason: 'multiple network lists exist for current document; pass list watermark explicitly',
          })
        }
        listSnap = docLists[0]
      }

      const item = listSnap.items.find((it) => it.index === input.index)
      if (!item) {
        fail('NOT_FOUND', 'locate', 'none', 'status', { reason: `index ${input.index} not present in network list` })
      }
      stored = this.requestsById.get(item.requestId)
      if (!stored) {
        fail('EVICTED', 'observe', 'none', 'reconcile', { reason: 'recorded request was evicted from buffer' })
      }
      entryRow = { ...item.row }
    }

    const part: RequestPart = input.part ?? 'all'
    const allowSensitive = Boolean(options.allowSensitiveHeaders)
    const gaps: string[] = []
    if (stored.frameMissingGap) gaps.push('SW_FRAME_UNAVAILABLE')

    const req = stored.request
    const res = stored.response ?? (await Promise.resolve(req.existingResponse()).catch(() => null))

    let reqPart: PayloadPart | undefined
    let resPart: PayloadPart | undefined

    if (part === 'all' || part === 'request-headers' || part === 'request-body') {
      reqPart = {}
      if (part === 'all' || part === 'request-headers') {
        const rawHeaders = await req.headersArray().catch(() => null)
        if (rawHeaders) {
          const { headers, redacted } = redactHeaders(rawHeaders, this.settings.redact, allowSensitive)
          reqPart.headers = headers
          if (redacted) reqPart.redacted = true
        } else {
          gaps.push('REQUEST_HEADERS_UNAVAILABLE')
        }
      }
      if (part === 'all' || part === 'request-body') {
        const decoded = decodeBody(req.postDataBuffer())
        if (decoded.body !== undefined) {
          reqPart.body = decoded.body
          reqPart.encoding = decoded.encoding
          reqPart.size = decoded.size
        }
      }
    }

    if (part === 'all' || part === 'response-headers' || part === 'response-body') {
      if (res) {
        resPart = {}
        if (part === 'all' || part === 'response-headers') {
          const rawHeaders = await res.headersArray().catch(() => null)
          if (rawHeaders) {
            const { headers, redacted } = redactHeaders(rawHeaders, this.settings.redact, allowSensitive)
            resPart.headers = headers
            if (redacted) resPart.redacted = true
          } else {
            gaps.push('RESPONSE_HEADERS_UNAVAILABLE')
          }
        }
        if (part === 'all' || part === 'response-body') {
          const buf = await res.body().catch(() => null)
          if (buf) {
            const decoded = decodeBody(buf)
            resPart.body = decoded.body
            resPart.encoding = decoded.encoding
            resPart.size = decoded.size
          } else {
            gaps.push('RESPONSE_BODY_UNAVAILABLE')
          }
        }
      } else if (part === 'response-headers' || part === 'response-body') {
        gaps.push('NO_RESPONSE')
      }
    }

    return this.paginateRequestDetail(pageId, entryRow, reqPart, resPart, gaps, options.artifact, part)
  }

  private paginateRequestDetail(
    pageId: string,
    entry: LogRow,
    reqPart: PayloadPart | undefined,
    resPart: PayloadPart | undefined,
    gaps: string[],
    artifact?: Reservation,
    part?: RequestPart,
  ): RequestResult {
    const limit = this.settings.outputBytes
    const cursor = token('cur')
    const fits = (data: RequestResult) => envelopeBytes(data, artifact, undefined,
      part === 'request-body' ? data.request?.body : part === 'response-body' ? data.response?.body : undefined) <= limit
    const wire: RequestResult = { entry, request: reqPart, response: resPart, gaps: gaps.length ? gaps : undefined }
    if (fits(wire)) return wire
    // Reserve room for one unit and the continuation before consuming headers.
    const { id, seq, kind, request, index } = entry
    const minimal = { id, seq, kind, request, index }
    const compact = () => {
      if (gaps.includes('ENTRY_TRUNCATED')) fail('OVER_BUDGET', 'encode', 'none', 'fix')
      return this.paginateRequestDetail(pageId, minimal, reqPart, resPart, [...gaps, 'ENTRY_TRUNCATED'], artifact, part)
    }
    if (!fits({ entry, more: cursor, gaps: wire.gaps })) return compact()
    const rest: RequestResult = { ...wire }
    const out: RequestResult = { entry, more: cursor, gaps: wire.gaps }
    for (const key of ['request', 'response'] as const) {
      const current = rest[key]
      if (!current) continue
      if (fits({ ...out, [key]: current })) {
        out[key] = current
        delete rest[key]
        continue
      }
      if (out.request) break
      const { headers, body, ...info } = current
      const piece: PayloadPart = { ...info }
      if (!fits({ ...out, [key]: piece })) return compact()
      if (headers?.length) {
        piece.headers = []
        for (const header of headers) {
          piece.headers.push(header)
          if (!fits({ ...out, [key]: piece })) { piece.headers.pop(); break }
        }
        if (piece.headers.length < headers.length) {
          const used = piece.headers.length
          if (!used) {
            if (!gaps.includes('ENTRY_TRUNCATED') && fits({ ...out, entry: minimal,
              [key]: { ...piece, headers: [headers[0]] }, gaps: [...gaps, 'ENTRY_TRUNCATED'] })) return compact()
            delete piece.headers
            out.gaps = [...new Set([...gaps, 'HEADER_TRUNCATED'])]
            if (!fits({ ...out, [key]: piece })) return compact()
          }
          rest[key] = { ...current, headers: headers.slice(used || 1) }
          out[key] = piece
          break
        }
      }
      if (body) {
        const data = fitText(body, 0, limit, data => fits({ ...out, [key]: { ...piece, body: data } }))
        if (!data && !piece.headers?.length) return compact()
        if (data) piece.body = data
        rest[key] = { ...info, body: body.slice(data.length) }
      } else delete rest[key]
      out[key] = piece
      break
    }
    if (!rest.request && !rest.response) delete out.more
    else {
      this.requestCursors.set(cursor, { ...rest, cursor, page: pageId, expiresAt: Date.now() + CURSOR_TTL_MS })
      this.pruneCursors()
    }
    return out
  }

  private continueRequestCursor(pageId: string, cursorId: string): RequestResult {
    this.pruneCursors()
    const cur = this.requestCursors.get(cursorId)
    if (!cur) {
      fail('EXPIRED', 'observe', 'none', 'reconcile', { reason: 'request detail cursor expired or evicted' })
    }
    if (cur.page !== pageId) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'cursor belongs to a different page' })
    }
    const result = this.paginateRequestDetail(pageId, cur.entry, cur.request, cur.response, cur.gaps ?? [])
    this.requestCursors.delete(cursorId)
    return result
  }
}
