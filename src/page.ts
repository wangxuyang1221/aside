// Aside 0.6.0-alpha Page Engine (G1 + G2 + S3–S6 + M2–M3).
// Wraps a Playwright Page with FrameTracker, Observations, Visual, Trace,
// prompt queue, download capture, owned route registry, and stop fence.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inspect } from 'node:util'
import { runInNewContext } from 'node:vm'
import type { Dialog, Download, FileChooser, Frame, Locator, Page, Route } from 'playwright-core'
import { createGesture, stepGesture, type GestureState } from './contract.js'
import {
  AsideError,
  clean,
  destination,
  fail,
  failure,
  guard,
  jsonBytes,
  safeURL,
  token,
  type Image,
} from './errors.js'
import { FrameTracker } from './frames.js'
import {
  fieldInfo,
  Observations,
  permitted,
  type InspectInput,
  type NodeTarget,
  type ResolvedTarget,
} from './observe.js'
import {
  defaultSettings,
  originAllowed,
  readInput,
  type EffectiveSettings,
  type Policy,
  type ReplaceRule,
  type Rules,
} from './policy.js'
import type { EventInfo, PromptInfo } from './tools.js'
import { Trace, type LogsInput, type RequestInput } from './trace.js'
import { Visual, type Rect, type ResolvedImagePoint, type ScreenshotOptions } from './visual.js'

// --- Public Types ---

export type PageToolName =
  | 'inspect'
  | 'wait'
  | 'click'
  | 'fill'
  | 'press'
  | 'go'
  | 'screenshot'
  | 'answer'
  | 'pointer'
  | 'drop'
  | 'emulate'
  | 'logs'
  | 'request'
  | 'evaluate'
  | 'run_local'
  | 'pdf'
  | 'verify'
  | 'storage'
  | 'set_storage'
  | 'cookies'
  | 'set_cookies'
  | 'state'
  | 'route'
  | 'routes'
  | 'unroute'
  | 'offline'
  | 'trace'
  | 'video'

export type PageCall = {
  name: PageToolName
  args: Record<string, unknown>
}

export type PageMode = 'daily' | 'isolated'

export type PageSettings = {
  inspectDocument?: string
  inspectArtifact?: { artifact: string; expiresAt: number }
  roots: string[]
  rules: Rules[]
  replace?: ReplaceRule[]
  runLocal: boolean
  dedicatedHost?: boolean
  settings?: EffectiveSettings
  profile?: string
  key?: string
  actionKey?: string
  receipt?: string
  page?: string
  document?: string
}

export type Settings = PageSettings

export type OpenedPageInfo = {
  task: string
  item: string
  mode: PageMode
  page: string
  context?: string
  tabId?: number
  group?: number
  window?: number
  placement?: string
  reason?: string
}

export type StorageStateCookie = {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: 'Strict' | 'Lax' | 'None'
}

export type StorageStateOrigin = {
  origin: string
  localStorage: Array<{ name: string; value: string }>
  indexedDB?: unknown[]
}

export type StorageStateData = {
  cookies: StorageStateCookie[]
  origins: StorageStateOrigin[]
}

export type Control =
  | { kind: 'grant'; alias: string; grantKind: 'field' | 'url' }
  | { kind: 'navigate'; url: string }
  | { kind: 'reset' }
  | { kind: 'dispatched'; key?: string; receipt?: string }
  | { kind: 'open_new'; url: string; keep?: 'temporary' | 'result' }
  | { kind: 'can_restore_state' }
  | { kind: 'restore_state'; storageState: StorageStateData }
  | { kind: 'context_epoch' }

export type ControlReply = {
  value?: string
  opened?: OpenedPageInfo
  context?: string
  document?: string
}

export type ArtifactData = {
  data: Buffer
  mime: string
  sha256: string
  extension?: string
  ariaYaml?: string
}

export type ActionReply = {
  inspectStage?: string
  inspectLinks?: { link: string; href: string }[]
  data: Record<string, unknown>
  artifactData?: ArtifactData
  image?: Image
  uri?: string
  dispatched?: boolean
  open?: { url: string; keep?: 'temporary' | 'result' }
}

export type PageReply = ActionReply

export type DownloadRecord = {
  id: string
  item: string
  url: string
  suggestedFilename: string
  state: 'in_progress' | 'completed' | 'failed' | 'canceled'
  path?: string
  bytes?: number
  error?: string
  startedAt: number
  finishedAt?: number
  ready: Promise<void>
}

export type OwnedRoute = {
  id: string
  scope: 'page' | 'context'
  glob: string
  method?: string
  type?: string
  hits: number
  remaining?: number
  effectiveFrom: number
  active: boolean
  inFlight: number
  waiters: Set<() => void>
  handler: (route: Route) => Promise<void>
}

export type SharedContextState = {
  id: string
  epoch: number
  offline: boolean
  routes: Map<string, OwnedRoute>
  confidentialPages: Set<string>
  activeTrace?: { id: string }
}

export function createContextState(id = token('ctx')): SharedContextState {
  return { id, epoch: 0, offline: false, routes: new Map(), confidentialPages: new Set() }
}

export type PageEngineOptions = {
  mode?: PageMode
  contextId?: string
  contextState?: SharedContextState
  document?: string
  confidential?: boolean
  policy?: Pick<Policy, 'replace' | 'settings'>
  profile?: string
  stagedBaseDir?: string
  onDownload?: (record: DownloadRecord) => void
  onEvent?: (event: EventInfo) => void
}

export type RunHooks = {
  onDispatch?: () => Promise<void> | void
}

type ImagePointTarget = { image: string; x: number; y: number; region?: Rect }
type AnyTarget = NodeTarget | ImagePointTarget

type ActivePrompt = {
  info: PromptInfo
  dialog?: Dialog
  chooser?: FileChooser
  priorFilesCount?: number
}

type CursorPage<T> = {
  cursor: string
  page: string
  kind: 'storage' | 'cookies' | 'routes'
  items: T[]
  offset: number
  expiresAt: number
}

// --- Helpers ---

const SENSITIVE_STORAGE_RE = /(?:password|passwd|token|secret|auth|session|cookie|jwt|bearer|api[_-]?key|credential)/i
const MODIFIER_PLATFORM_META = process.platform === 'darwin' ? 'Meta' : 'Control'
const MAX_CURSORS = 32
const CURSOR_TTL_MS = 60_000

function isImagePoint(target: unknown): target is ImagePointTarget {
  return (
    typeof target === 'object' &&
    target !== null &&
    'image' in target &&
    typeof (target as ImagePointTarget).image === 'string' &&
    typeof (target as ImagePointTarget).x === 'number' &&
    typeof (target as ImagePointTarget).y === 'number'
  )
}

function normalizeModifier(mod: string): 'Alt' | 'Control' | 'Meta' | 'Shift' {
  if (mod === 'ControlOrMeta') return MODIFIER_PLATFORM_META
  if (mod === 'Alt' || mod === 'Control' || mod === 'Meta' || mod === 'Shift') return mod
  fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: `unsupported modifier: ${mod}` })
}

function normalizeChord(chord: string): string {
  return chord
    .split('+')
    .map((part) => (part === 'ControlOrMeta' ? MODIFIER_PLATFORM_META : part))
    .join('+')
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function isLosslessJsonValue(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'undefined' || typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    return false
  }
  if (typeof value === 'object') {
    if (
      value instanceof Map ||
      value instanceof Set ||
      value instanceof RegExp ||
      value instanceof Date ||
      value instanceof Error ||
      ArrayBuffer.isView(value) ||
      value instanceof ArrayBuffer
    ) {
      return false
    }
    if (seen.has(value)) return false
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!isLosslessJsonValue(item, seen)) return false
      }
    } else {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof k !== 'string') return false
        if (!isLosslessJsonValue(v, seen)) return false
      }
    }
    seen.delete(value)
    return true
  }
  return false
}

function formatScriptValue(
  value: unknown,
  format: 'auto' | 'json' | 'string' = 'auto',
): { format: 'json' | 'string' | 'inspect'; result: string } {
  if (format === 'string') {
    return { format: 'string', result: String(value) }
  }
  if (isLosslessJsonValue(value)) {
    try {
      const encoded = JSON.stringify(value)
      if (encoded !== undefined) {
        return { format: 'json', result: encoded }
      }
    } catch {}
  }
  if (format === 'json') {
    fail('ENCODE_FAILED', 'encode', 'unknown', 'reconcile', {
      reason: 'value cannot be losslessly encoded as JSON',
    })
  }
  return {
    format: 'inspect',
    result: inspect(value, {
      depth: 6,
      colors: false,
      customInspect: false,
      maxArrayLength: 200,
      maxStringLength: 4096,
    }),
  }
}

function validateStorageState(raw: unknown): StorageStateData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'storage state must be a JSON object' })
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.cookies) || !Array.isArray(obj.origins)) {
    fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'storage state must contain cookies and origins arrays' })
  }
  const cookies: StorageStateCookie[] = []
  for (const item of obj.cookies) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'invalid cookie entry in storage state' })
    }
    const c = item as Record<string, unknown>
    if (
      typeof c.name !== 'string' ||
      !c.name ||
      typeof c.value !== 'string' ||
      typeof c.domain !== 'string' ||
      !c.domain ||
      typeof c.path !== 'string' ||
      !c.path.startsWith('/') ||
      typeof c.expires !== 'number' ||
      !Number.isFinite(c.expires) ||
      typeof c.httpOnly !== 'boolean' ||
      typeof c.secure !== 'boolean'
    ) {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'malformed cookie fields in storage state' })
    }
    const sameSite = c.sameSite === undefined ? 'Lax' : c.sameSite
    if (sameSite !== 'Strict' && sameSite !== 'Lax' && sameSite !== 'None') {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'invalid cookie sameSite in storage state' })
    }
    cookies.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite,
    })
  }

  const origins: StorageStateOrigin[] = []
  for (const item of obj.origins) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'invalid origin entry in storage state' })
    }
    const o = item as Record<string, unknown>
    if (typeof o.origin !== 'string' || !URL.canParse(o.origin)) {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'invalid origin URL in storage state' })
    }
    const parsed = new URL(o.origin)
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'non-HTTP(S) origin in storage state' })
    }
    if (!Array.isArray(o.localStorage)) {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'origin localStorage must be an array' })
    }
    const ls: Array<{ name: string; value: string }> = []
    for (const pair of o.localStorage) {
      if (
        !pair ||
        typeof pair !== 'object' ||
        typeof (pair as Record<string, unknown>).name !== 'string' ||
        typeof (pair as Record<string, unknown>).value !== 'string'
      ) {
        fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'invalid localStorage item in storage state' })
      }
      ls.push({ name: (pair as { name: string }).name, value: (pair as { value: string }).value })
    }
    origins.push({
      origin: parsed.origin,
      localStorage: ls,
      ...(Array.isArray(o.indexedDB) ? { indexedDB: o.indexedDB } : {}),
    })
  }
  return { cookies, origins }
}

function headersArrayToRecord(headers?: Array<{ name: string; value: string }>): Record<string, string> | undefined {
  if (!headers) return undefined
  const out: Record<string, string> = {}
  for (const h of headers) out[h.name] = h.value
  return out
}

function isSensitiveStorageKey(name: string, value: string, redactPatterns: string[]): boolean {
  if (SENSITIVE_STORAGE_RE.test(name)) return true
  const lowerName = name.toLowerCase()
  const lowerVal = value.toLowerCase()
  for (const pat of redactPatterns) {
    const p = pat.toLowerCase()
    if (lowerName.includes(p) || lowerVal.includes(p)) return true
  }
  return false
}

function formatVerifyLocator(target: NodeTarget, lang: 'js' | 'python' | 'java' | 'csharp', testIdAttr: string): string {
  const esc = (s: string) => JSON.stringify(s)
  const buildBase = (): { expr: string; py: string; java: string; cs: string } => {
    if (typeof target === 'string') {
      return {
        expr: `page.locator(${esc(target)})`,
        py: `page.locator(${esc(target)})`,
        java: `page.locator(${esc(target)})`,
        cs: `page.Locator(${esc(target)})`,
      }
    }
    if ('css' in target) {
      return {
        expr: `page.locator(${esc(target.css)})`,
        py: `page.locator(${esc(target.css)})`,
        java: `page.locator(${esc(target.css)})`,
        cs: `page.Locator(${esc(target.css)})`,
      }
    }
    if ('role' in target) {
      const nameJs = target.name !== undefined ? `, { name: ${esc(target.name)}, exact: true }` : ''
      const namePy = target.name !== undefined ? `, name=${esc(target.name)}, exact=True` : ''
      const nameJava =
        target.name !== undefined
          ? `, new Page.GetByRoleOptions().setName(${esc(target.name)}).setExact(true)`
          : ''
      const nameCs =
        target.name !== undefined ? `, new() { Name = ${esc(target.name)}, Exact = true }` : ''
      return {
        expr: `page.getByRole(${esc(target.role)}${nameJs})`,
        py: `page.get_by_role(${esc(target.role)}${namePy})`,
        java: `page.getByRole(AriaRole.${target.role.toUpperCase().replace(/[^A-Z0-9]/g, '_')}${nameJava})`,
        cs: `page.GetByRole(AriaRole.${target.role[0]?.toUpperCase() ?? ''}${target.role.slice(1)}${nameCs})`,
      }
    }
    if ('text' in target) {
      return {
        expr: `page.getByText(${esc(target.text)}, { exact: true })`,
        py: `page.get_by_text(${esc(target.text)}, exact=True)`,
        java: `page.getByText(${esc(target.text)}, new Page.GetByTextOptions().setExact(true))`,
        cs: `page.GetByText(${esc(target.text)}, new() { Exact = true })`,
      }
    }
    if ('label' in target) {
      return {
        expr: `page.getByLabel(${esc(target.label)}, { exact: true })`,
        py: `page.get_by_label(${esc(target.label)}, exact=True)`,
        java: `page.getByLabel(${esc(target.label)}, new Page.GetByLabelOptions().setExact(true))`,
        cs: `page.GetByLabel(${esc(target.label)}, new() { Exact = true })`,
      }
    }
    if ('testId' in target) {
      if (testIdAttr === 'data-testid') {
        return {
          expr: `page.getByTestId(${esc(target.testId)})`,
          py: `page.get_by_test_id(${esc(target.testId)})`,
          java: `page.getByTestId(${esc(target.testId)})`,
          cs: `page.GetByTestId(${esc(target.testId)})`,
        }
      }
      const sel = `[${testIdAttr}=${esc(target.testId)}]`
      return {
        expr: `page.locator(${esc(sel)})`,
        py: `page.locator(${esc(sel)})`,
        java: `page.locator(${esc(sel)})`,
        cs: `page.Locator(${esc(sel)})`,
      }
    }
    // { ref }
    return {
      expr: `page.locator(${esc(`[data-aside-ref="${target.ref}"]`)})`,
      py: `page.locator(${esc(`[data-aside-ref="${target.ref}"]`)})`,
      java: `page.locator(${esc(`[data-aside-ref="${target.ref}"]`)})`,
      cs: `page.Locator(${esc(`[data-aside-ref="${target.ref}"]`)})`,
    }
  }
  const built = buildBase()
  if (lang === 'python') return built.py
  if (lang === 'java') return built.java
  if (lang === 'csharp') return built.cs
  return built.expr
}

function formatVerifyCodeSample(
  locatorExpr: string,
  kind: 'visible' | 'text' | 'list' | 'value' | 'checked' | 'locator',
  expected: unknown,
  lang: 'js' | 'python' | 'java' | 'csharp',
): string {
  const esc = (v: unknown) => JSON.stringify(v)
  if (kind === 'locator') return locatorExpr
  if (lang === 'python') {
    if (kind === 'visible') return `expect(${locatorExpr}).to_be_visible()`
    if (kind === 'text') return `expect(${locatorExpr}).to_be_visible()`
    if (kind === 'list') return `expect(${locatorExpr}).to_have_text(${esc(expected)})`
    if (kind === 'checked') return `expect(${locatorExpr}).to_be_checked(checked=${expected ? 'True' : 'False'})`
    return `expect(${locatorExpr}).to_have_value(${esc(expected)})`
  }
  if (lang === 'java') {
    if (kind === 'visible' || kind === 'text') return `assertThat(${locatorExpr}).isVisible();`
    if (kind === 'list') return `assertThat(${locatorExpr}).hasText(new String[]{${(expected as string[]).map(esc).join(', ')}});`
    if (kind === 'checked') return `assertThat(${locatorExpr}).${expected ? 'isChecked()' : 'not().isChecked()'};`
    return `assertThat(${locatorExpr}).hasValue(${esc(expected)});`
  }
  if (lang === 'csharp') {
    if (kind === 'visible' || kind === 'text') return `await Expect(${locatorExpr}).ToBeVisibleAsync();`
    if (kind === 'list') return `await Expect(${locatorExpr}).ToHaveTextAsync(new[] { ${(expected as string[]).map(esc).join(', ')} });`
    if (kind === 'checked') return `await Expect(${locatorExpr}).ToBeCheckedAsync(new() { Checked = ${expected ? 'true' : 'false'} });`
    return `await Expect(${locatorExpr}).ToHaveValueAsync(${esc(expected)});`
  }
  // js
  if (kind === 'visible' || kind === 'text') return `await expect(${locatorExpr}).toBeVisible();`
  if (kind === 'list') return `await expect(${locatorExpr}).toHaveText(${esc(expected)});`
  if (kind === 'checked') return `await expect(${locatorExpr}).toBeChecked({ checked: ${expected ? 'true' : 'false'} });`
  return `await expect(${locatorExpr}).toHaveValue(${esc(expected)});`
}

// --- Action Dispatch Boundary Tracker ---

class ActionGuard {
  issued = false
  completed = 0
  inFlightIndex?: number
  private readonly controller = new AbortController()
  readonly signal: AbortSignal

  constructor(
    parent: AbortSignal,
    private readonly getStopEpoch: () => number,
    readonly startStopEpoch: number,
    private readonly onDispatchHook?: () => Promise<void> | void,
  ) {
    this.signal = AbortSignal.any([parent, this.controller.signal])
  }

  isStopped(): boolean {
    return this.getStopEpoch() !== this.startStopEpoch
  }

  checkPreDispatch(): void {
    if (this.getStopEpoch() !== this.startStopEpoch) {
      fail('STOPPED', 'reserve', 'none', 'stop')
    }
    guard(this.signal)
  }

  checkPostDispatch(): void {
    if (this.getStopEpoch() !== this.startStopEpoch) {
      fail('STOPPED', 'dispatch', 'unknown', 'outcome')
    }
    if (this.signal.aborted) {
      fail('CANCELLED', 'dispatch', 'unknown', 'outcome')
    }
  }

  async dispatch(index?: number): Promise<void> {
    if (this.issued) {
      this.checkPostDispatch()
      this.inFlightIndex = index
      return
    }
    this.checkPreDispatch()
    this.inFlightIndex = index
    this.issued = true
    await this.onDispatchHook?.()
    this.checkPostDispatch()
  }

  interrupt(): void {
    this.controller.abort()
  }
}

// --- PageEngine Class ---

export class PageEngine {
  readonly tab: string
  readonly item: string
  readonly mode: PageMode
  readonly contextId: string
  readonly frames: FrameTracker
  readonly obs: Observations
  readonly visual: Visual
  readonly trace: Trace

  private readonly contextState: SharedContextState
  private readonly pageRoutes = new Map<string, OwnedRoute>()
  private readonly downloads = new Map<string, DownloadRecord>()
  private readonly stagedDirs = new Set<string>()
  private readonly cursors = new Map<string, CursorPage<unknown>>()
  private readonly usedPromptIds = new Set<string>()
  private readonly stagedBaseDir: string
  private readonly onDownload?: (record: DownloadRecord) => void
  private readonly onEvent?: (event: EventInfo) => void

  private prompt?: ActivePrompt
  private interrupt?: (info: PromptInfo) => void
  private authorized?: { rule: Rules; locator: Locator }
  private initialSize: ReturnType<Page['viewportSize']>
  private emulated = false
  private activeVideo?: { id: string; path: string }
  private stopEpoch = 0
  private activeAbort?: AbortController
  private saved?: { view: string; document: string; title: string; url: string }
  lastOp?: string
  lastKey?: string

  constructor(
    item: string,
    readonly page: Page,
    private readonly control: (request: Control) => Promise<ControlReply>,
    options: PageEngineOptions = {},
  ) {
    this.item = item
    this.tab = item
    this.mode = options.mode ?? 'isolated'
    this.contextState = options.contextState ?? createContextState(options.contextId)
    this.contextId = this.contextState.id
    this.stagedBaseDir = options.stagedBaseDir ?? join(tmpdir(), 'aside-staged')
    this.onDownload = options.onDownload
    this.onEvent = options.onEvent

    const policySettings = options.policy?.settings ?? defaultSettings
    page.setDefaultTimeout(policySettings.actionMs)
    page.setDefaultNavigationTimeout(policySettings.navigationMs)
    this.initialSize = page.viewportSize()

    this.frames = new FrameTracker(page, options.document)
    this.obs = new Observations(page, item, options.document, {
      policy: options.policy ?? { replace: [], settings: policySettings },
      profile: options.profile,
      frameTracker: this.frames,
    })
    this.trace = new Trace(page, {
      frames: this.frames,
      policy: { settings: policySettings },
      pageId: item,
      onNavigation: this.onEvent,
    })
    if (options.confidential) this.markConfidential()
    this.visual = new Visual(this.obs)

    this.attachPageListeners()
  }

  private markConfidential(): void {
    this.trace.confidential()
    this.contextState.confidentialPages.add(this.item)
  }

  private hasPlaywrightFfmpeg(): boolean {
    const req = createRequire(import.meta.url)
    let pkgRoot: string | undefined
    try {
      let cur = dirname(req.resolve('playwright-core'))
      for (let depth = 0; depth < 8; depth++) {
        if (existsSync(join(cur, 'package.json')) && existsSync(join(cur, 'browsers.json'))) {
          pkgRoot = cur
          break
        }
        const parent = dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    } catch {
      return false
    }
    if (!pkgRoot) return false

    let expectedRev: string | undefined
    try {
      const manifest = JSON.parse(readFileSync(join(pkgRoot, 'browsers.json'), 'utf8')) as {
        browsers?: Array<{ name?: string; revision?: string }>
      }
      expectedRev = manifest.browsers?.find((b) => b.name === 'ffmpeg')?.revision
    } catch {
      return false
    }
    if (!expectedRev) return false

    let browsersDir = process.env.PLAYWRIGHT_BROWSERS_PATH
    if (browsersDir === '0') {
      browsersDir = join(pkgRoot, '.local-browsers')
    } else if (!browsersDir) {
      if (process.platform === 'darwin') {
        browsersDir = join(homedir(), 'Library', 'Caches', 'ms-playwright')
      } else if (process.platform === 'win32') {
        browsersDir = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright')
      } else {
        browsersDir = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright')
      }
    }
    if (!browsersDir || !existsSync(browsersDir)) return false

    const binNames =
      process.platform === 'win32'
        ? ['ffmpeg-win64.exe', 'ffmpeg-win32.exe']
        : process.platform === 'darwin'
          ? ['ffmpeg-mac', 'ffmpeg-mac-arm64']
          : ['ffmpeg-linux', 'ffmpeg-linux-arm64']
    const exactDir = join(browsersDir, `ffmpeg-${expectedRev}`)
    return binNames.some((bin) => existsSync(join(exactDir, bin)))
  }

  private allocatePromptId(): string {
    let id = token('prompt')
    while (this.usedPromptIds.has(id)) id = token('prompt')
    this.usedPromptIds.add(id)
    if (this.usedPromptIds.size > 4096) {
      const oldest = this.usedPromptIds.values().next().value
      if (oldest) this.usedPromptIds.delete(oldest)
    }
    return id
  }

  private emitActionEvent(ev: Omit<EventInfo, 'seq'>): EventInfo {
    const full = this.trace.recordActionEvent(ev)
    this.onEvent?.(full)
    return full
  }

  private attachPageListeners(): void {
    const page = this.page

    page.on('dialog', (dialog) => {
      const dialogType = dialog.type() as 'alert' | 'confirm' | 'prompt' | 'beforeunload'
      const info: PromptInfo = {
        id: this.allocatePromptId(),
        kind: 'dialog',
        type: dialogType,
        message: clean(dialog.message(), 512),
        ...(dialogType === 'prompt' ? { defaultValue: clean(dialog.defaultValue(), 512) } : {}),
      }
      this.prompt = { info, dialog }
      this.emitActionEvent({ kind: 'dialog', prompt: info })
      this.interrupt?.(info)
    })

    page.on('filechooser', (chooser) => {
      const info: PromptInfo = {
        id: this.allocatePromptId(),
        kind: 'chooser',
        multiple: chooser.isMultiple(),
      }
      const active: ActivePrompt = { info, chooser }
      this.prompt = active
      // Capture prior selected file count asynchronously (and also check live in answer)
      void chooser
        .element()
        .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0)
        .then(
          (count) => {
            if (this.prompt === active) active.priorFilesCount = count
          },
          () => {},
        )
      this.emitActionEvent({ kind: 'chooser', prompt: info })
      this.interrupt?.(info)
    })

    page.on('download', (dl: Download) => {
      const id = token('dl')
      const suggestedFilename = clean(dl.suggestedFilename(), 256) || 'download'
      const url = safeURL(dl.url())
      const record: DownloadRecord = {
        id,
        item: this.item,
        url,
        suggestedFilename,
        state: 'in_progress',
        startedAt: Date.now(),
        ready: Promise.resolve(),
      }
      record.ready = (async () => {
        try {
          const failureText = await dl.failure()
          if (failureText) {
            record.state = failureText.toLowerCase().includes('cancel') ? 'canceled' : 'failed'
            record.error = clean(failureText, 256)
            record.finishedAt = Date.now()
            return
          }
          const dlPath = await dl.path().catch(() => null)
          if (dlPath) {
            record.path = dlPath
            try {
              record.bytes = statSync(dlPath).size
            } catch {}
          }
          record.state = 'completed'
          record.finishedAt = Date.now()
        } catch (err) {
          record.state = 'failed'
          record.error = clean(err instanceof Error ? err.message : String(err), 256)
          record.finishedAt = Date.now()
        }
      })()
      this.downloads.set(id, record)
      this.onDownload?.(record)
      this.emitActionEvent({ kind: 'download', download: id, url })
    })

    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) {
        this.authorized = undefined
        this.prompt = undefined
        this.cursors.clear()
      }
    })

    page.on('close', () => {
      this.cleanupStaged()
    })
  }

  // --- Lifecycle & Stop Fence ---

  fenceStop(): void {
    this.stopEpoch++
    this.activeAbort?.abort()
  }

  get currentStopEpoch(): number {
    return this.stopEpoch
  }

  clearDialog(): void {
    if (this.prompt?.dialog) this.prompt = undefined
  }

  async initial(): Promise<{ view: string; document: string; title: string; url: string }> {
    await Promise.all([this.installImeTracker(), this.obs.ensureEditObserver()])
    const [basic] = await Promise.all([this.obs.basic(), this.obs.focus().catch(() => undefined)])
    return (this.saved = basic)
  }

  private imeTrackerInstalled = false

  private async installImeTracker(): Promise<void> {
    const script = `(() => {
      if (window.__aside_ime_installed) return;
      window.__aside_ime_installed = true;
      window.__aside_ime_composing = false;
      document.addEventListener('compositionstart', () => { window.__aside_ime_composing = true; }, true);
      document.addEventListener('compositionend', () => { window.__aside_ime_composing = false; }, true);
    })();`
    if (!this.imeTrackerInstalled) {
      this.imeTrackerInstalled = true
      await this.page.addInitScript(script).catch(() => {})
    }
    await Promise.all(this.page.frames().map(frame => frame.evaluate(script).catch(() => {})))
  }

  status() {
    return {
      tab: this.tab,
      item: this.item,
      mode: this.mode,
      context: this.contextId,
      prompt: this.prompt?.info,
      title: this.saved?.title,
      url: safeURL(this.page.url()),
      document: this.obs.document(),
      closed: this.page.isClosed(),
      after: this.trace.currentActionWatermark(),
    }
  }

  getDownload(downloadId: string): DownloadRecord | undefined {
    return this.downloads.get(downloadId)
  }

  async restoreEmulation(): Promise<void> {
    if (!this.emulated || this.page.isClosed()) return
    this.emulated = false
    try {
      if (this.initialSize) {
        await this.page.setViewportSize(this.initialSize).catch(() => {})
      } else {
        await this.control({ kind: 'reset' }).catch(() => {})
      }
      await this.page
        .emulateMedia({
          colorScheme: null,
          contrast: null,
          media: null,
          reducedMotion: null,
          forcedColors: null,
        })
        .catch(() => {})
      this.visual.invalidateImages(true)
    } catch {}
  }

  async dispose(): Promise<void> {
    this.fenceStop()
    if (this.activeVideo) {
      const vid = this.activeVideo
      this.activeVideo = undefined
      await this.page.screencast.stop().catch(() => {})
      rmSync(vid.path, { force: true })
    }
    for (const r of [...this.pageRoutes.values()]) {
      await this.page.unroute(r.glob, r.handler).catch(() => {})
      this.pageRoutes.delete(r.id)
    }
    this.cleanupStaged()
  }

  private cleanupStaged(): void {
    if (this.activeVideo) {
      rmSync(this.activeVideo.path, { force: true })
      this.activeVideo = undefined
    }
    for (const dir of this.stagedDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    this.stagedDirs.clear()
  }

  // --- Shared Helpers ---

  private ensureIsolated(feature: string): void {
    if (this.mode !== 'isolated') {
      fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop', {
        reason: `${feature} is only available in isolated mode`,
      })
    }
  }

  private async verifyAuthorizedSubmitGuard(): Promise<void> {
    if (!this.authorized) return
    const { rule, locator } = this.authorized
    const handle = await locator.elementHandle({ timeout: 500 }).catch(() => null)
    if (!handle) fail('DENIED', 'authorize', 'none', 'allow', { reason: 'authorized field detached' })
    try {
      const frame = await handle.ownerFrame()
      if (!frame || !permitted(rule, frame, await handle.evaluate(fieldInfo, this.obs.fieldOptions([rule.selector])))) {
        fail('DENIED', 'authorize', 'none', 'allow', { reason: 'authorized field guard failed' })
      }
    } finally {
      await handle.dispose().catch(() => {})
    }
  }

  private async hitTestMatchesLocator(locator: Locator, frame: Frame, viewportX: number, viewportY: number): Promise<boolean> {
    try {
      // Playwright's frameElement().boundingBox() is already in main-frame viewport coordinates
      // (even for deeply nested iframes). Subtract only this target frame's own box + border/padding once.
      let localX = viewportX
      let localY = viewportY
      if (frame.parentFrame()) {
        const frameEl = await frame.frameElement().catch(() => null)
        if (!frameEl) return false
        const box = await frameEl.boundingBox().catch(() => null)
        const inset = await frameEl
          .evaluate((el) => {
            const s = getComputedStyle(el as Element)
            return {
              x: (parseFloat(s.borderLeftWidth) || 0) + (parseFloat(s.paddingLeft) || 0),
              y: (parseFloat(s.borderTopWidth) || 0) + (parseFloat(s.paddingTop) || 0),
            }
          })
          .catch(() => ({ x: 0, y: 0 }))
        await frameEl.dispose().catch(() => {})
        if (!box) return false
        localX -= box.x + inset.x
        localY -= box.y + inset.y
      }
      return await locator.evaluate(
        (el, pt) => {
          if (!el.isConnected) return false
          const hit = el.ownerDocument.elementFromPoint(pt.x, pt.y)
          if (!hit) return false
          return hit === el || el.contains(hit) || hit.contains(el)
        },
        { x: localX, y: localY },
      )
    } catch {
      return false
    }
  }

  private async resolvePointerAim(
    aim: AnyTarget,
    opts: { timeoutMs: number; signal: AbortSignal; wheel?: boolean; hitTest?: boolean },
  ): Promise<{
    x: number
    y: number
    locator?: Locator
    resolved?: ResolvedTarget
    imagePoint?: ResolvedImagePoint
    dispose: () => Promise<void>
  }> {
    if (isImagePoint(aim)) {
      const pt = await this.visual.resolveImagePoint(aim.image, aim.x, aim.y, aim.region)
      try {
        await pt.validate(Boolean(opts.wheel))
      } catch (e) {
        await pt.dispose()
        throw e
      }
      return {
        x: pt.x,
        y: pt.y,
        imagePoint: pt,
        dispose: () => pt.dispose(),
      }
    }
    const resolved = await this.obs.resolveTarget(aim, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    })
    await resolved.locator.scrollIntoViewIfNeeded({ timeout: Math.min(2000, opts.timeoutMs) }).catch(() => {})
    if (!(await resolved.locator.isVisible().catch(() => false))) {
      fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', {
        reason: 'pointer target is not visible before dispatch',
      })
    }
    const box = await resolved.locator.boundingBox({ timeout: Math.min(2000, opts.timeoutMs) }).catch(() => null)
    if (!box || box.width <= 0 || box.height <= 0) {
      fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', { reason: 'target element has no visible box' })
    }
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    if (opts.hitTest) {
      const hitOk = await this.hitTestMatchesLocator(resolved.locator, resolved.frame, x, y)
      if (!hitOk) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', {
          reason: 'pointer target is occluded before dispatch',
        })
      }
    }
    return {
      x,
      y,
      locator: resolved.locator,
      resolved,
      dispose: async () => {},
    }
  }

  private storeCursorPage<T>(
    pageId: string,
    kind: CursorPage<T>['kind'],
    items: T[],
    offset: number,
  ): string {
    const now = Date.now()
    for (const [k, v] of this.cursors) {
      if (v.expiresAt <= now) this.cursors.delete(k)
    }
    while (this.cursors.size >= MAX_CURSORS) {
      const oldest = this.cursors.keys().next().value
      if (!oldest) break
      this.cursors.delete(oldest)
    }
    const id = token('cur')
    this.cursors.set(id, {
      cursor: id,
      page: pageId,
      kind,
      items,
      offset,
      expiresAt: now + CURSOR_TTL_MS,
    })
    return id
  }

  private paginateList<T extends object>(
    pageId: string,
    kind: CursorPage<T>['kind'],
    items: T[],
    offset: number,
    outputBytes: number,
  ): { slice: T[]; more?: string } {
    const budget = Math.max(1024, outputBytes - 1024)
    const slice: T[] = []
    let used = 0
    let idx = offset
    while (idx < items.length) {
      const sz = jsonBytes(items[idx]) + 2
      if (slice.length > 0 && used + sz > budget) break
      slice.push(items[idx])
      used += sz
      idx++
    }
    const more = idx < items.length ? this.storeCursorPage(pageId, kind, items, idx) : undefined
    return { slice, more }
  }

  private popCursor<T>(pageId: string, kind: CursorPage<T>['kind'], cursorId: string): CursorPage<T> {
    const entry = this.cursors.get(cursorId)
    if (!entry || entry.expiresAt <= Date.now()) {
      this.cursors.delete(cursorId)
      fail('EXPIRED', 'observe', 'none', 'reconcile', { reason: 'cursor is unknown or expired' })
    }
    if (entry.page !== pageId || entry.kind !== kind) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'cursor does not match query or page' })
    }
    this.cursors.delete(cursorId)
    return entry as CursorPage<T>
  }

  // --- G1 Single-Dispatch `click` (FIXES COUNTEREXAMPLE 1) ---

  private async runClick(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<void> {
    const target = args.target as AnyTarget
    const button = (args.button as 'left' | 'middle' | 'right' | undefined) ?? 'left'
    const count = (args.count as number | undefined) ?? 1
    const rawMods = (args.modifiers as string[] | undefined) ?? []
    const delayMs = (args.delayMs as number | undefined) ?? 0
    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.actionMs ?? defaultSettings.actionMs

    if (rawMods.includes('ControlOrMeta') && rawMods.includes('Meta')) {
      fail('DUPLICATE_MODIFIER', 'validate', 'none', 'fix')
    }
    const modifiers = rawMods.map(normalizeModifier)

    // Pre-arm read-only verification — NEVER calls locator.click({ trial: true })!
    const stamp = this.obs.stamp
    await this.verifyAuthorizedSubmitGuard()
    action.checkPreDispatch()

    let x = 0
    let y = 0
    let resolved: ResolvedTarget | undefined
    let imagePoint: ResolvedImagePoint | undefined

    if (isImagePoint(target)) {
      imagePoint = await this.visual.resolveImagePoint(target.image, target.x, target.y, target.region)
      try {
        await imagePoint.validate(false)
      } catch (e) {
        await imagePoint.dispose()
        throw e
      }
      x = imagePoint.x
      y = imagePoint.y
    } else {
      resolved = await this.obs.resolveTarget(target, { timeoutMs, signal: action.signal })
      const visible = await resolved.locator.isVisible().catch(() => false)
      if (!visible) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', { reason: 'click target is not visible' })
      }
      const enabled = await resolved.locator.isEnabled().catch(() => true)
      if (!enabled) {
        fail('STALE_TARGET', 'locate', 'none', 'inspect', { reason: 'click target is disabled' })
      }
      await resolved.locator.scrollIntoViewIfNeeded({ timeout: Math.min(2000, timeoutMs) }).catch(() => {})
      const box = await resolved.locator.boundingBox({ timeout: Math.min(2000, timeoutMs) }).catch(() => null)
      if (!box || box.width <= 0 || box.height <= 0) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', { reason: 'click target has empty bounding box' })
      }
      x = box.x + box.width / 2
      y = box.y + box.height / 2

      // Read-only hit-test BEFORE arming (zero pointer events dispatched)
      const hitOk = await this.hitTestMatchesLocator(resolved.locator, resolved.frame, x, y)
      if (!hitOk) {
        fail('GEOMETRY_CHANGED', 'locate', 'none', 'inspect', { reason: 'click target is occluded before dispatch' })
      }
      await this.obs.verifyElementWitness(resolved.locator, resolved.witness, { frame: resolved.frame })
    }

    if (stamp !== this.obs.stamp) {
      await imagePoint?.dispose()
      fail('DOCUMENT_CHANGED', 'locate', 'none', 'inspect')
    }

    // Gesture state machine (count === 2 -> limit 2, count === 1 -> limit 1; count === 3 extends with same fencing)
    let gesture: GestureState = createGesture(count >= 2 ? 2 : 1)
    const pressedMods: Array<'Alt' | 'Control' | 'Meta' | 'Shift'> = []

    const abortDispatched = (code: string, reason: string): never => {
      ;[gesture] = stepGesture(gesture, code === 'STOPPED' ? 'stop' : 'mismatch')
      fail(code, 'dispatch', 'unknown', 'outcome', { reason })
    }

    const verifyLiveBeforePress = async (): Promise<void> => {
      if (action.isStopped()) {
        abortDispatched('STOPPED', 'operation stopped during pointer dispatch')
      }
      if (action.signal.aborted) {
        abortDispatched('CANCELLED', 'operation cancelled during pointer dispatch')
      }
      if (stamp !== this.obs.stamp) {
        abortDispatched('DOCUMENT_CHANGED', 'document changed during pointer dispatch')
      }
      if (imagePoint) {
        try {
          await imagePoint.validate(false)
        } catch (e) {
          const code = e instanceof AsideError ? e.fault.code : 'GEOMETRY_CHANGED'
          abortDispatched(code, 'image point drifted after move')
        }
      } else if (resolved) {
        const hitOk = await this.hitTestMatchesLocator(resolved.locator, resolved.frame, x, y)
        if (!hitOk) {
          abortDispatched('GEOMETRY_CHANGED', 'click target became occluded or swapped after move')
        }
        try {
          await this.obs.verifyElementWitness(resolved.locator, resolved.witness, { frame: resolved.frame })
        } catch (e) {
          const code = e instanceof AsideError ? e.fault.code : 'STALE_TARGET'
          abortDispatched(code, 'click target witness changed before press')
        }
      }
      // Synchronous stop/cancel/document re-check AFTER all async IPC checks!
      if (action.isStopped()) {
        abortDispatched('STOPPED', 'operation stopped after pre-press verification')
      }
      if (action.signal.aborted) {
        abortDispatched('CANCELLED', 'operation cancelled after pre-press verification')
      }
      if (stamp !== this.obs.stamp) {
        abortDispatched('DOCUMENT_CHANGED', 'document changed after pre-press verification')
      }
    }

    try {
      ;[gesture] = stepGesture(gesture, 'arm')
      // Commit `sent` via Coordinator BEFORE first visible pointer command!
      await action.dispatch()

      for (const mod of modifiers) {
        action.checkPostDispatch()
        await this.page.keyboard.down(mod)
        pressedMods.push(mod)
      }

      const [movedState, emitMove] = stepGesture(gesture, 'move')
      gesture = movedState
      if (emitMove !== 'move') {
        abortDispatched('OUTCOME_UNKNOWN', 'gesture refused move')
      }
      await this.page.mouse.move(x, y)

      // NEVER retry down1 if hit-test failed, occluded, swapped, timed out, or stopped!
      await verifyLiveBeforePress()

      for (let press = 1; press <= count; press++) {
        if (press > 1) {
          await verifyLiveBeforePress()
        }
        if (press <= 2) {
          const [downState, emitDown] = stepGesture(gesture, press === 1 ? 'down1' : 'down2')
          gesture = downState
          if (!emitDown) abortDispatched('OUTCOME_UNKNOWN', `gesture refused down${press}`)
        }
        // Final synchronous stop/cancel/stamp check immediately before mouse.down (zero awaits in between)
        if (action.isStopped()) {
          abortDispatched('STOPPED', 'operation stopped immediately before mouse down')
        }
        if (action.signal.aborted) {
          abortDispatched('CANCELLED', 'operation cancelled immediately before mouse down')
        }
        if (stamp !== this.obs.stamp) {
          abortDispatched('DOCUMENT_CHANGED', 'document changed immediately before mouse down')
        }
        await this.page.mouse.down({ button, clickCount: press })

        if (delayMs > 0) {
          try {
            await delay(delayMs, undefined, { signal: action.signal })
          } catch {
            abortDispatched('STOPPED', 'interrupted during click hold delay')
          }
        }

        if (action.isStopped() || action.signal.aborted) {
          abortDispatched('STOPPED', 'stopped before mouse release')
        }

        if (press <= 2) {
          const [upState, emitUp] = stepGesture(gesture, press === 1 ? 'up1' : 'up2')
          gesture = upState
          if (!emitUp) abortDispatched('OUTCOME_UNKNOWN', `gesture refused up${press}`)
        }
        await this.page.mouse.up({ button, clickCount: press })

        // Confirm press completion before allowing any subsequent press
        if (action.isStopped() || action.signal.aborted) {
          abortDispatched('STOPPED', 'stopped after mouse release')
        }
        if (press <= 2) {
          ;[gesture] = stepGesture(gesture, press === 1 ? 'confirm1' : 'confirm2')
        }
      }

      // Flush queued microtasks / asynchronous file chooser event if document is still live
      if (!this.prompt && !this.page.isClosed() && stamp === this.obs.stamp) {
        await this.page.evaluate(() => 0).catch(() => {})
      }
    } finally {
      for (const mod of pressedMods.reverse()) {
        if (!this.page.isClosed()) {
          await this.page.keyboard.up(mod).catch(() => {})
        }
      }
      await imagePoint?.dispose()
    }
  }

  // --- G2 Unified `fill`, `press`, `answer` (FIXES COUNTEREXAMPLE 2) ---

  private async runFill(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<{ completed: number; total: number }> {
    type FillField = {
      target: NodeTarget
      value:
        | string
        | { grant: string; typing?: boolean; clearFirst?: boolean }
        | { checked: boolean }
        | { slider: number }
        | { select: Array<string | { value: string } | { label: string } | { index: number }> }
        | { type: string; clearFirst?: boolean; delayMs?: number }
      replaceRef?: string
      submit?: boolean
    }

    const fields: FillField[] = Array.isArray(args.fields)
      ? (args.fields as FillField[])
      : [
          {
            target: args.target as NodeTarget,
            value: args.value as FillField['value'],
            replaceRef: args.replaceRef as string | undefined,
            submit: args.submit as boolean | undefined,
          },
        ]

    const total = fields.length
    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.actionMs ?? defaultSettings.actionMs

    // Up-front invariant validation on `submit`
    for (let i = 0; i < total; i++) {
      const v = fields[i].value
      const isTextOrGrant = typeof v === 'string' || (typeof v === 'object' && v !== null && ('type' in v || 'grant' in v))
      if (fields[i].submit && (i !== total - 1 || !isTextOrGrant)) {
        fail('INVALID_SUBMIT', 'validate', 'none', 'fix')
      }
    }

    for (let i = 0; i < total; i++) {
      const field = fields[i]
      // Pre-dispatch checks for field i: if anything fails here, field i was NOT dispatched
      // (`completed = i, failedIndex = i, total`).
      if (action.issued) {
        action.checkPostDispatch()
      } else {
        action.checkPreDispatch()
      }
      if (this.prompt) {
        fail('PENDING', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'wait', {
          completed: i,
          failedIndex: i,
          total,
          reason: 'prompt is pending before field fill',
        })
      }

      const resolved = await this.obs.resolveTarget(field.target, { timeoutMs, signal: action.signal })
      const handle = await resolved.locator.elementHandle({ timeout: Math.min(2000, timeoutMs) }).catch(() => null)
      if (!handle) {
        fail('STALE_TARGET', 'locate', i > 0 ? 'partial' : 'none', 'inspect', {
          completed: i,
          failedIndex: i,
          total,
        })
      }

      try {
        const val = field.value
        const isGrant = typeof val === 'object' && val !== null && 'grant' in val
        const rule = isGrant ? s.rules.find((r) => r.alias === val.grant) : undefined
        const info = await handle.evaluate(fieldInfo, this.obs.fieldOptions())

        if (isGrant && !rule) {
          fail('GRANT_REQUIRED', 'authorize', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'allow')
        }
        if (rule && !permitted(rule, resolved.frame, info)) {
          fail('DENIED', 'authorize', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'allow')
        }
        const sensitive = info.sensitive || resolved.witness.sensitive || isGrant

        // Unified edit-safety guard across ALL target types (`string`, `{ref}`, `{css}`, `{role}`, `{text}`, `{label}`, `{testId}`)
        await this.obs.assertEditableSafe(handle, {
          replaceRef: field.replaceRef,
          frame: resolved.frame,
          witness: resolved.witness,
        })

        // Variant-specific read-only pre-validation BEFORE dispatching input for field i
        let selectIndexes: number[] | undefined
        let sliderSpec: { min: number; max: number; step: number | null } | undefined

        if (typeof val === 'object' && val !== null && 'checked' in val) {
          const checkMeta = await handle.evaluate((el) => {
            const input = el as HTMLInputElement
            const tag = el.tagName.toLowerCase()
            const type = tag === 'input' ? (input.type || '').toLowerCase() : ''
            const role = (el.getAttribute('role') || '').toLowerCase()
            return { tag, type, role }
          })
          const isRadio = checkMeta.type === 'radio' || checkMeta.role === 'radio'
          if (isRadio && val.checked === false) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix', {
              reason: 'cannot uncheck a radio button',
            })
          }
        } else if (typeof val === 'object' && val !== null && 'slider' in val) {
          if (!Number.isFinite(val.slider)) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix')
          }
          const rangeMeta = await handle.evaluate((el) => {
            const input = el as HTMLInputElement
            const isRange = el.tagName.toLowerCase() === 'input' && input.type.toLowerCase() === 'range'
            const min = input.min !== '' ? Number(input.min) : 0
            const max = input.max !== '' ? Number(input.max) : 100
            const stepAttr = input.step
            const step = !stepAttr || stepAttr === 'any' ? null : Number(stepAttr)
            return { isRange, min, max, step }
          })
          if (!rangeMeta.isRange) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix', {
              reason: 'target is not a range slider',
            })
          }
          if (val.slider < rangeMeta.min || val.slider > rangeMeta.max) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix', {
              reason: `slider value ${val.slider} out of bounds [${rangeMeta.min}, ${rangeMeta.max}]`,
            })
          }
          sliderSpec = { min: rangeMeta.min, max: rangeMeta.max, step: rangeMeta.step }
        } else if (typeof val === 'object' && val !== null && 'select' in val) {
          const selectMeta = await handle.evaluate((el) => {
            if (el.tagName.toLowerCase() !== 'select') return null
            const sel = el as HTMLSelectElement
            return {
              multiple: sel.multiple,
              options: Array.from(sel.options).map((o, idx) => ({
                index: idx,
                value: o.value,
                label: (o.label || o.textContent || '').trim(),
                disabled: o.disabled,
              })),
            }
          })
          if (!selectMeta) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix', {
              reason: 'target is not a <select> element',
            })
          }
          if (val.select.length === 0 && !selectMeta.multiple) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix', {
              reason: 'cannot clear a single-select element with []',
            })
          }
          if (!selectMeta.multiple && val.select.length > 1) {
            fail('INVALID_ARGUMENT', 'validate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'fix', {
              reason: 'cannot select multiple options on a single-select element',
            })
          }
          const resolvedIdxs: number[] = []
          for (const spec of val.select) {
            if (typeof spec === 'string') {
              const byVal = selectMeta.options.filter((o) => o.value === spec)
              if (byVal.length > 1) fail('AMBIGUOUS', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'choose')
              if (byVal.length === 1) {
                resolvedIdxs.push(byVal[0].index)
                continue
              }
              const byLabel = selectMeta.options.filter((o) => o.label === spec)
              if (byLabel.length > 1) fail('AMBIGUOUS', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'choose')
              if (byLabel.length === 0) fail('NOT_FOUND', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'status')
              resolvedIdxs.push(byLabel[0].index)
            } else if ('value' in spec) {
              const byVal = selectMeta.options.filter((o) => o.value === spec.value)
              if (byVal.length > 1) fail('AMBIGUOUS', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'choose')
              if (byVal.length === 0) fail('NOT_FOUND', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'status')
              resolvedIdxs.push(byVal[0].index)
            } else if ('label' in spec) {
              const byLabel = selectMeta.options.filter((o) => o.label === spec.label)
              if (byLabel.length > 1) fail('AMBIGUOUS', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'choose')
              if (byLabel.length === 0) fail('NOT_FOUND', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'status')
              resolvedIdxs.push(byLabel[0].index)
            } else if ('index' in spec) {
              if (!Number.isInteger(spec.index) || spec.index < 0 || spec.index >= selectMeta.options.length) {
                fail('NOT_FOUND', 'locate', i > 0 ? 'partial' : 'none', i > 0 ? 'inspect' : 'status')
              }
              resolvedIdxs.push(spec.index)
            }
          }
          selectIndexes = resolvedIdxs
        }

        // Re-check live witness + editEpoch + stopEpoch right before dispatching field i
        let witness = await this.obs.verifyElementWitness(handle, resolved.witness, {
          frame: resolved.frame,
          checkEditEpoch: true,
          checkValue: true,
        })
        if (action.isStopped()) {
          fail('STOPPED', 'reserve', i > 0 ? 'partial' : 'none', i > 0 ? 'reconcile' : 'stop')
        }
        guard(action.signal)

        // Cross dispatch boundary BEFORE focus() or any visible DOM input for field i!
        if (field.submit) await this.verifyAuthorizedSubmitGuard()
        await action.dispatch(i)

        // Fetch secret right before writing if grant field (focus occurs post-dispatch on locked ElementHandle)
        let secretValue: string | undefined
        if (isGrant && rule) {
          action.checkPostDispatch()
          await handle.focus()
          action.checkPostDispatch()
          const focusedCheck = await handle.evaluate(fieldInfo, this.obs.fieldOptions([rule.selector]))
          if (!focusedCheck.connected || !focusedCheck.focus || !permitted(rule, resolved.frame, focusedCheck)) {
            fail('FOCUS_CHANGED', 'dispatch', i > 0 ? 'partial' : 'unknown', i > 0 ? 'reconcile' : 'outcome')
          }
          const grantRep = await this.control({ kind: 'grant', alias: rule.alias, grantKind: 'field' })
          if (typeof grantRep.value !== 'string') {
            fail('DENIED', 'authorize', i > 0 ? 'partial' : 'unknown', i > 0 ? 'reconcile' : 'allow')
          }
          secretValue = grantRep.value
          this.markConfidential()
          await this.obs.markGrant(handle, rule.selector)
          this.authorized = { rule, locator: resolved.locator }
        }

        const checkReceiver = async () => {
          action.checkPostDispatch()
          await this.obs.checkParentFocus(resolved.frame)
          const live = await handle.evaluate(fieldInfo, this.obs.fieldOptions()).catch(() => null)
          if (!live?.connected || !live.focus || (rule && !permitted(rule, resolved.frame, live))) {
            fail('FOCUS_CHANGED', 'dispatch', 'unknown', 'outcome')
          }
          action.checkPostDispatch()
        }
        const write = async (run: () => Promise<unknown>, focused = false) => {
          if (focused) await checkReceiver()
          await this.obs.writePrimitive(handle, witness, async () => {
            action.checkPostDispatch()
            await run()
          }, focused, typeof val === 'object' && 'checked' in val ? { checked: val.checked, timeoutMs } : undefined)
        }
        const refresh = async () => {
          witness = await this.obs.verifyElementWitness(handle, witness, { frame: resolved.frame, checkEditEpoch: true })
          if (!witness.agentValueMatches) fail('USER_EDITED', 'dispatch', 'unknown', 'outcome')
        }
        try {
          if (typeof val === 'string') {
            await write(() => handle.fill(val, { timeout: timeoutMs }))
          } else if ('checked' in val) {
            await write(() => handle.setChecked(val.checked, { timeout: timeoutMs }))
          } else if ('slider' in val) {
            await write(() => handle.fill(String(val.slider), { timeout: timeoutMs }))
            const readback = await handle.evaluate((el) => Number((el as HTMLInputElement).value))
            const tol = sliderSpec?.step && sliderSpec.step > 0 ? sliderSpec.step / 2 + 1e-9 : 1e-6
            if (!Number.isFinite(readback) || Math.abs(readback - val.slider) > tol) {
              fail('OUTCOME_UNKNOWN', 'dispatch', 'unknown', 'outcome', { reason: 'slider readback did not match target value' })
            }
          } else if ('select' in val) {
            await write(() => handle.selectOption((selectIndexes ?? []).map(index => ({ index })), { timeout: timeoutMs }))
          } else if ('grant' in val && !val.typing) {
            await write(() => handle.fill(secretValue!, { timeout: timeoutMs }), true)
          } else {
            if (!isGrant) await handle.focus()
            if (val.clearFirst) {
              await write(() => handle.fill('', { timeout: timeoutMs }), true)
              await refresh()
            }
            const text = 'type' in val ? val.type : secretValue!
            let first = true
            for (const ch of text) {
              if (!first && 'type' in val && val.delayMs) await delay(val.delayMs, undefined, { signal: action.signal })
              first = false
              await this.obs.verifyElementWitness(handle, witness, { frame: resolved.frame, checkEditEpoch: true, checkValue: true })
              await write(() => this.page.keyboard.type(ch), true)
              await checkReceiver()
              await refresh()
            }
          }
          if (field.submit) {
            await refresh()
            await this.verifyAuthorizedSubmitGuard()
            await write(() => this.page.keyboard.press('Enter'), true)
          }
        } catch (error) {
          if (!sensitive || error instanceof AsideError) throw error
          fail('OUTCOME_UNKNOWN', 'dispatch', 'unknown', 'outcome', { reason: 'sensitive field input failed' })
        }

        action.inFlightIndex = undefined
        action.completed = i + 1
      } finally {
        await handle.dispose().catch(() => {})
      }
    }

    return { completed: action.completed, total }
  }

  private async runPress(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<void> {
    const focused = await this.obs.checkFocus()
    const chord = typeof args.chord === 'string' ? normalizeChord(args.chord) : undefined
    const text = typeof args.text === 'string' ? args.text : undefined
    if (text === undefined && !chord) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    if (text !== undefined && !focused.editable) fail('FOCUS_CHANGED', 'locate', 'none', 'inspect')
    const mutating = !chord || !['Tab', 'Shift+Tab', 'Escape'].includes(chord)
    if (mutating && focused.editable) {
      await this.obs.assertEditableSafe(focused.handle, {
        frame: focused.frame, witness: focused.witness, allowReplaceRef: false,
      })
    }
    if (args.enter || chord?.endsWith('Enter')) await this.verifyAuthorizedSubmitGuard()
    await action.dispatch()
    try {
      await this.obs.checkFocus()
      const run = async () => {
        action.checkPostDispatch()
        if (chord) await this.page.keyboard.press(chord)
        else await this.page.keyboard.insertText(text!)
      }
      if (mutating && focused.editable) await this.obs.writePrimitive(focused.handle, focused.witness, run, true)
      else await run()
      if (args.enter) {
        await this.verifyAuthorizedSubmitGuard()
        const live = await this.obs.checkFocus(false)
        await this.obs.assertEditableSafe(live.handle, { frame: live.frame, witness: live.witness, allowReplaceRef: false })
        await this.obs.writePrimitive(live.handle, live.witness, () => {
          action.checkPostDispatch()
          return this.page.keyboard.press('Enter')
        }, true)
      }
    } catch (error) {
      if (!focused.sensitive || error instanceof AsideError) throw error
      fail('OUTCOME_UNKNOWN', 'dispatch', 'unknown', 'outcome', { reason: 'sensitive keyboard input failed' })
    }
  }

  private async runAnswer(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<void> {
    const promptId = args.prompt as string
    const ans = args.answer as Record<string, unknown>
    const active = this.prompt

    if (!active || active.info.id !== promptId) {
      fail('STALE_PROMPT', 'locate', 'none', 'status', {
        reason: 'no active prompt matching the supplied prompt ID',
      })
    }

    if (active.dialog) {
      if (typeof ans.accept !== 'boolean') {
        fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'dialog answer must specify accept boolean' })
      }
      if (ans.accept) {
        if (ans.text !== undefined && active.dialog.type() !== 'prompt') {
          fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
            reason: `text is only allowed for prompt dialogs, not ${active.dialog.type()}`,
          })
        }
        await action.dispatch()
        this.prompt = undefined
        await active.dialog.accept(typeof ans.text === 'string' ? ans.text : undefined)
      } else {
        await action.dispatch()
        this.prompt = undefined
        await active.dialog.dismiss()
      }
      return
    }

    if (active.chooser) {
      if (Array.isArray(ans.files)) {
        const paths = ans.files as string[]
        if (paths.length === 0 || (paths.length > 1 && !active.chooser.isMultiple())) {
          fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
            reason: 'invalid file count for file chooser',
          })
        }
        // Stage into a task-private persistent temp directory so delayed page reads succeed
        const loaded = paths.map((p) => readInput(s.roots, p))
        const uploadDir = join(this.stagedBaseDir, token('upload'))
        mkdirSync(uploadDir, { recursive: true, mode: 0o700 })
        this.stagedDirs.add(uploadDir)
        const stagedPaths: string[] = []
        for (let idx = 0; idx < loaded.length; idx++) {
          const itemDir = join(uploadDir, String(idx))
          mkdirSync(itemDir, { recursive: true, mode: 0o700 })
          const stagedFile = join(itemDir, loaded[idx].name)
          writeFileSync(stagedFile, loaded[idx].buffer, { mode: 0o600 })
          stagedPaths.push(stagedFile)
        }
        await action.dispatch()
        this.prompt = undefined
        await active.chooser.setFiles(stagedPaths)
        return
      }

      if (ans.cancel === true) {
        // Intercepted Playwright filechooser never alters input.files unless setFiles() is called.
        // Dismiss cleanly without calling setFiles(), then verify prior files remain intact.
        const beforeCount = await active.chooser
          .element()
          .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0)
          .catch(() => active.priorFilesCount ?? 0)
        await action.dispatch()
        this.prompt = undefined
        const afterCount = await active.chooser
          .element()
          .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0)
          .catch(() => beforeCount)
        if (afterCount !== beforeCount) {
          fail('OUTCOME_UNKNOWN', 'dispatch', 'unknown', 'reconcile', {
            reason: 'file chooser cancel altered prior selected files',
          })
        }
        return
      }

      if (ans.clear === true) {
        await action.dispatch()
        this.prompt = undefined
        await active.chooser.setFiles([])
        return
      }
    }

    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  // --- S3 `inspect`, `wait`, `go`, `pointer`, `drop`, `emulate` ---

  private async runInspect(args: Record<string, unknown>, s: PageSettings, signal: AbortSignal): Promise<ActionReply> {
    const pageId = s.page ?? this.item
    const { wire, after, ariaYaml, inspectStage, inspectLinks } = await this.obs.stageInspect(args as InspectInput, {
      pageId, rules: s.rules, signal, after: () => this.trace.currentActionWatermark(),
      artifact: s.inspectArtifact, restricted: !!s.inspectDocument,
    })
    const data: Record<string, unknown> = { ...wire, after }
    let artifactData: ArtifactData | undefined
    if (args.cache === true) {
      const jsonBuf = Buffer.from(JSON.stringify(data), 'utf8')
      artifactData = {
        data: jsonBuf,
        mime: 'application/json',
        sha256: sha256Hex(jsonBuf),
        extension: 'json',
        ...(ariaYaml ? { ariaYaml } : {}),
      }
    }
    return { data, artifactData, inspectStage, inspectLinks }
  }

  private async evaluateWaitCondition(
    cond: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if ('text' in cond && typeof cond.text === 'string') {
      const state = (cond.state as 'visible' | 'hidden' | 'absent' | undefined) ?? 'visible'
      const match = (cond.match as 'first' | 'any' | 'unique' | undefined) ?? 'first'
      const loc = this.page.getByText(cond.text)
      const count = await loc.count().catch(() => 0)
      if (state === 'absent') return count === 0
      if (count === 0) return false
      if (match === 'first') {
        const vis = await loc.first().isVisible().catch(() => false)
        return state === 'visible' ? vis : !vis
      }
      let visCount = 0
      let hidCount = 0
      const limit = Math.min(count, 64)
      for (let i = 0; i < limit; i++) {
        const vis = await loc.nth(i).isVisible().catch(() => false)
        if (vis) visCount++
        else hidCount++
      }
      const targetCount = state === 'visible' ? visCount : hidCount
      return match === 'unique' ? targetCount === 1 : targetCount > 0
    }

    if ('target' in cond && 'state' in cond) {
      const target = cond.target as NodeTarget
      const state = cond.state as 'attached' | 'detached' | 'visible' | 'hidden' | 'enabled' | 'editable'
      if (state === 'detached') {
        const existsRes = await this.obs.inspect({ kind: 'exists', target }, { signal })
        return existsRes.kind === 'exists' && !existsRes.exists
      }
      let resolved: ResolvedTarget
      try {
        resolved = await this.obs.resolveTarget(target, { timeoutMs: 0, signal })
      } catch (e) {
        if (e instanceof AsideError && ['NOT_FOUND', 'STALE_REF', 'STALE_TARGET'].includes(e.fault.code)) {
          return false
        }
        throw e
      }
      if (state === 'attached') return true
      if (state === 'visible') return await resolved.locator.isVisible().catch(() => false)
      if (state === 'hidden') return !(await resolved.locator.isVisible().catch(() => false))
      if (state === 'enabled') return await resolved.locator.isEnabled().catch(() => false)
      if (state === 'editable') return await resolved.locator.isEditable().catch(() => false)
      return false
    }

    if ('role' in cond && typeof cond.role === 'string') {
      const count = await this.page
        .getByRole(cond.role as Parameters<Page['getByRole']>[0])
        .count()
        .catch(() => 0)
      return count > 0
    }

    if ('url' in cond && typeof cond.url === 'string') {
      return this.page.url() === cond.url
    }

    if ('path' in cond && typeof cond.path === 'string') {
      try {
        return new URL(this.page.url()).pathname === cond.path
      } catch {
        return false
      }
    }

    if ('host' in cond && typeof cond.host === 'string') {
      try {
        return new URL(this.page.url()).host === cond.host
      } catch {
        return false
      }
    }

    if ('load' in cond && typeof cond.load === 'string') {
      const readyState = await this.page.evaluate(() => document.readyState).catch(() => '')
      return cond.load === 'load' ? readyState === 'complete' : readyState === 'interactive' || readyState === 'complete'
    }

    if ('event' in cond && typeof cond.event === 'string') {
      const after = cond.after as string | undefined
      const { events } = this.trace.actionEventsSince(after)
      return events.some((e) => e.kind === cond.event)
    }

    return false
  }

  private async runWait(args: Record<string, unknown>, s: PageSettings, signal: AbortSignal): Promise<ActionReply> {
    const startMs = Date.now()
    const pageId = s.page ?? this.item
    const startStopEpoch = this.stopEpoch
    const startWatermark = this.trace.currentActionWatermark()

    const checkLive = () => {
      if (this.stopEpoch !== startStopEpoch) fail('STOPPED', 'observe', 'none', 'stop')
      guard(signal)
    }

    if (typeof args.delayMs === 'number') {
      checkLive()
      await delay(args.delayMs, undefined, { signal })
      checkLive()
      const ev = this.trace.actionEventsSince(startWatermark)
      return {
        data: {
          page: pageId,
          matched: [],
          elapsedMs: Math.max(0, Date.now() - startMs),
          ...(ev.events.length ? { events: ev.events } : {}),
          after: ev.after,
          ...(this.prompt ? { pending: this.prompt.info, needs: 'answer' } : {}),
          url: safeURL(this.page.url()),
          document: this.obs.document(),
        },
      }
    }

    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.waitMs ?? defaultSettings.waitMs
    const deadline = startMs + timeoutMs

    if (typeof args.text === 'string') {
      const text = args.text
      for (;;) {
        checkLive()
        const visible = await this.page.getByText(text).first().isVisible().catch(() => false)
        if (visible) {
          const ev = this.trace.actionEventsSince(startWatermark)
          return {
            data: {
              page: pageId,
              matched: [0],
              elapsedMs: Math.max(0, Date.now() - startMs),
              ...(ev.events.length ? { events: ev.events } : {}),
              after: ev.after,
              ...(this.prompt ? { pending: this.prompt.info, needs: 'answer' } : {}),
              url: safeURL(this.page.url()),
              document: this.obs.document(),
            },
          }
        }
        if (Date.now() >= deadline) {
          fail('WAIT_TIMEOUT', 'observe', 'none', 'status', { reason: `timed out waiting for text` })
        }
        await delay(Math.min(60, Math.max(10, deadline - Date.now())), undefined, { signal })
      }
    }

    const conditions = (args.conditions as Array<Record<string, unknown>>) ?? []
    const matchMode = (args.match as 'all' | 'any' | undefined) ?? 'all'

    for (;;) {
      checkLive()
      const matched: number[] = []
      for (let i = 0; i < conditions.length; i++) {
        checkLive()
        if (await this.evaluateWaitCondition(conditions[i], signal)) {
          matched.push(i)
        }
      }
      const satisfied = matchMode === 'any' ? matched.length > 0 : matched.length === conditions.length
      if (satisfied) {
        const ev = this.trace.actionEventsSince(startWatermark)
        return {
          data: {
            page: pageId,
            matched,
            elapsedMs: Math.max(0, Date.now() - startMs),
            ...(ev.events.length ? { events: ev.events } : {}),
            after: ev.after,
            ...(this.prompt ? { pending: this.prompt.info, needs: 'answer' } : {}),
            url: safeURL(this.page.url()),
            document: this.obs.document(),
          },
        }
      }
      if (Date.now() >= deadline) {
        fail('WAIT_TIMEOUT', 'observe', 'none', 'status', { reason: 'wait conditions timed out' })
      }
      await delay(Math.min(60, Math.max(10, deadline - Date.now())), undefined, { signal })
    }
  }

  private async runGo(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    const to = args.to
    const waitUntil = (args.waitUntil as 'commit' | 'domcontentloaded' | 'load' | undefined) ?? 'domcontentloaded'
    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.navigationMs ?? defaultSettings.navigationMs
    const effectiveSettings = s.settings ?? defaultSettings

    if (to === 'back' || to === 'forward' || to === 'reload') {
      await action.dispatch()
      const resp =
        to === 'back'
          ? await this.page.goBack({ waitUntil, timeout: timeoutMs })
          : to === 'forward'
            ? await this.page.goForward({ waitUntil, timeout: timeoutMs })
            : await this.page.reload({ waitUntil, timeout: timeoutMs })
      const moved = to === 'reload' ? true : resp !== null
      const httpStatus = resp?.status()
      return {
        data: {
          moved,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
      }
    }

    let url: string
    let openNew: { keep?: 'temporary' | 'result' } | undefined

    if (typeof to === 'string') {
      url = destination(to)
    } else if (typeof to === 'object' && to !== null && 'grant' in to) {
      const alias = (to as { grant: string }).grant
      const rep = await this.control({ kind: 'grant', alias, grantKind: 'url' })
      if (!rep.value) fail('DENIED', 'authorize', 'none', 'allow')
      url = destination(rep.value)
      this.markConfidential()
    } else if (typeof to === 'object' && to !== null && 'link' in to) {
      const linkObj = to as { link: NodeTarget; where?: 'current' | 'new'; keep?: 'temporary' | 'result' }
      if (typeof linkObj.link === 'string' && linkObj.link.startsWith('lnk_')) {
        const ticket = this.obs.resolveLinkTicket(linkObj.link)
        url = destination(ticket.url)
      } else {
        const resolved = await this.obs.resolveTarget(linkObj.link, { timeoutMs, signal: action.signal })
        const href = await resolved.locator
          .evaluate((el) =>
            el instanceof HTMLAnchorElement &&
            el.hasAttribute('href') &&
            !el.hasAttribute('download') &&
            !el.hasAttribute('onclick')
              ? el.href
              : null,
          )
          .catch(() => null)
        if (!href) fail('INVALID_ARGUMENT', 'locate', 'none', 'fix', { reason: 'target is not a navigable link' })
        url = destination(href)
      }
      if (linkObj.where === 'new') {
        openNew = { keep: linkObj.keep }
      }
    } else {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    }

    if (!originAllowed(effectiveSettings, url)) {
      fail('DENIED', 'authorize', 'none', 'allow', { reason: 'destination origin is blocked by policy' })
    }

    await action.dispatch()

    if (openNew) {
      const rep = await this.control({ kind: 'open_new', url, keep: openNew.keep })
      return {
        data: {
          ...(rep.opened ? { opened: rep.opened } : {}),
        },
        open: { url, keep: openNew.keep },
      }
    }

    if (this.mode === 'daily' && this.initialSize === null) {
      await this.control({ kind: 'navigate', url }).catch(() =>
        fail('NAVIGATION_FAILED', 'dispatch', 'unknown', 'outcome'),
      )
      return { data: { moved: true } }
    }

    try {
      const resp = await this.page.goto(url, { waitUntil, timeout: timeoutMs })
      const httpStatus = resp?.status()
      return {
        data: {
          moved: true,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
      }
    } catch (e) {
      if (e instanceof AsideError) throw e
      fail('NAVIGATION_FAILED', 'dispatch', 'unknown', 'outcome', {
        reason: clean(e instanceof Error ? e.message : String(e), 256),
      })
    }
  }

  private async runPointer(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<void> {
    const gesture = args.gesture as Record<string, unknown>
    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.actionMs ?? defaultSettings.actionMs
    await this.verifyAuthorizedSubmitGuard()

    if ('hover' in gesture) {
      const aim = await this.resolvePointerAim(gesture.hover as AnyTarget, { timeoutMs, signal: action.signal })
      try {
        await action.dispatch()
        if (aim.locator) await aim.locator.hover({ timeout: timeoutMs })
        else await this.page.mouse.move(aim.x, aim.y)
      } finally {
        await aim.dispose()
      }
      return
    }

    if ('drag' in gesture && 'to' in gesture) {
      const from = await this.resolvePointerAim(gesture.drag as AnyTarget, {
        timeoutMs,
        signal: action.signal,
        hitTest: true,
      })
      let to: Awaited<ReturnType<PageEngine['resolvePointerAim']>> | undefined
      try {
        to = await this.resolvePointerAim(gesture.to as AnyTarget, {
          timeoutMs,
          signal: action.signal,
          hitTest: true,
        })
        const steps = (gesture.steps as number | undefined) ?? 8
        await action.dispatch()
        // Use Playwright native dragTo when both ends are DOM locators in the SAME frame
        // (supports steps & Win32 background drag). Both aims were already resolved & checked
        // for visibility/boundingBox pre-dispatch, so force: true skips post-mousedown rAF
        // stability checks that throttle in Win32 background tabs. Cross-iframe drags use
        // viewport coordinates so the target is not mis-resolved inside the source frame.
        if (from.locator && to.locator && from.resolved?.frame === to.resolved?.frame) {
          await from.locator.dragTo(to.locator, {
            force: true,
            ...(gesture.steps !== undefined ? { steps: gesture.steps as number } : {}),
            timeout: timeoutMs,
            signal: action.signal,
          })
        } else {
          await this.page.mouse.move(from.x, from.y)
          action.checkPostDispatch()
          await this.page.mouse.down()
          try {
            action.checkPostDispatch()
            await this.page.mouse.move(to.x, to.y, { steps })
          } finally {
            // Never release a drop after stop/cancellation
            action.checkPostDispatch()
            await this.page.mouse.up()
          }
        }
      } finally {
        await from.dispose()
        await to?.dispose()
      }
      return
    }

    if ('wheel' in gesture) {
      const wheel = gesture.wheel as { dx: number; dy: number }
      if ('at' in gesture && gesture.at !== undefined) {
        const at = await this.resolvePointerAim(gesture.at as AnyTarget, {
          timeoutMs,
          signal: action.signal,
          wheel: true,
        })
        try {
          await action.dispatch()
          if (at.locator) await at.locator.hover({ timeout: timeoutMs })
          else await this.page.mouse.move(at.x, at.y)
          action.checkPostDispatch()
          await this.page.mouse.wheel(wheel.dx, wheel.dy)
        } finally {
          await at.dispose()
        }
      } else {
        // Omitting `at` MUST NOT move the cursor
        await action.dispatch()
        await this.page.mouse.wheel(wheel.dx, wheel.dy)
      }
      return
    }

    if ('path' in gesture && Array.isArray(gesture.path)) {
      type PathStep =
        | { move: ImagePointTarget }
        | { down: 'left' | 'middle' | 'right' }
        | { up: 'left' | 'middle' | 'right' }
        | { pause: number }
      const steps = gesture.path as PathStep[]
      // Validate balance & pause budget before dispatching
      let totalPause = 0
      const heldCheck = new Set<string>()
      for (const step of steps) {
        if ('down' in step) {
          if (heldCheck.has(step.down)) fail('UNBALANCED', 'validate', 'none', 'fix')
          heldCheck.add(step.down)
        }
        if ('up' in step) {
          if (!heldCheck.delete(step.up)) fail('UNBALANCED', 'validate', 'none', 'fix')
        }
        if ('pause' in step) totalPause += step.pause
      }
      if (heldCheck.size > 0) fail('UNBALANCED', 'validate', 'none', 'fix')
      if (totalPause > 2000) fail('OVER_BUDGET', 'validate', 'none', 'fix')

      // Pre-resolve every image point before dispatching step 0
      const resolvedMoves = new Map<number, ResolvedImagePoint>()
      try {
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i]
          if ('move' in step) {
            const pt = await this.visual.resolveImagePoint(
              step.move.image,
              step.move.x,
              step.move.y,
              step.move.region,
            )
            await pt.validate(true)
            resolvedMoves.set(i, pt)
          }
        }

        await action.dispatch()

        for (let i = 0; i < steps.length; i++) {
          action.checkPostDispatch()
          const step = steps[i]
          if ('move' in step) {
            const pt = resolvedMoves.get(i)!
            await this.page.mouse.move(pt.x, pt.y)
          } else if ('down' in step) {
            await this.page.mouse.down({ button: step.down })
          } else if ('up' in step) {
            await this.page.mouse.up({ button: step.up })
          } else if ('pause' in step) {
            await delay(step.pause, undefined, { signal: action.signal })
          }
        }
      } finally {
        for (const pt of resolvedMoves.values()) {
          await pt.dispose()
        }
      }
      return
    }

    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  private async runDrop(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<void> {
    const target = args.target as NodeTarget
    const rawFiles = args.files as string[] | undefined
    const rawData = args.data as Array<{ mime: string; value: string }> | undefined

    if (rawData) {
      const mimes = rawData.map((d) => d.mime.trim().toLowerCase())
      if (mimes.some((m) => !m) || new Set(mimes).size !== mimes.length) {
        fail('INVALID_MIME', 'validate', 'none', 'fix')
      }
    }

    const resolved = await this.obs.resolveTarget(target, { signal: action.signal })
    const filePayloads = rawFiles
      ? rawFiles.map((p) => {
          const f = readInput(s.roots, p)
          return { name: f.name, mimeType: 'application/octet-stream', buffer: f.buffer }
        })
      : undefined
    const dataRecord = rawData ? Object.fromEntries(rawData.map((d) => [d.mime, d.value])) : undefined

    await action.dispatch()
    await resolved.locator.drop({
      ...(filePayloads ? { files: filePayloads } : {}),
      ...(dataRecord ? { data: dataRecord } : {}),
    })
  }

  private async runEmulate(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<void> {
    const size = args.size as { width: number; height: number } | null | undefined
    const media: Parameters<Page['emulateMedia']>[0] = {}
    for (const key of ['colorScheme', 'contrast', 'media', 'reducedMotion', 'forcedColors'] as const) {
      if (Object.hasOwn(args, key)) {
        ;(media as Record<string, unknown>)[key] = args[key]
      }
    }

    await action.dispatch()
    this.emulated = true

    if (size !== undefined) {
      if (size === null) {
        if (this.initialSize) await this.page.setViewportSize(this.initialSize)
        else await this.control({ kind: 'reset' })
      } else {
        await this.page.setViewportSize(size)
      }
    }

    action.checkPostDispatch()
    if (Object.keys(media).length > 0) {
      await this.page.emulateMedia(media)
    }

    this.visual.invalidateImages(true)
  }

  // --- S4 `screenshot`, S5 `logs`/`request`, S6 `evaluate`/`run_local` ---

  private async runScreenshot(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    const opts: ScreenshotOptions = {
      area: args.area as ScreenshotOptions['area'],
      scale: args.scale as ScreenshotOptions['scale'],
      format: args.format as ScreenshotOptions['format'],
      quality: args.quality as number | undefined,
      omitBackground: args.omitBackground as boolean | undefined,
      grid: args.grid as number | undefined,
      after: args.after as ScreenshotOptions['after'],
      inline: args.inline as boolean | undefined,
    }
    const prepared = await this.visual.prepareScreenshot(opts, action.signal)
    let shot
    try {
      action.checkPreDispatch()
      await action.dispatch()
      shot = await this.visual.capturePrepared(prepared, action.signal)
    } finally {
      await prepared.handle?.dispose().catch(() => {})
    }
    const ext = opts.format ?? 'png'
    return {
      data: {
        image: shot.image,
        width: shot.width,
        height: shot.height,
        pointable: shot.pointable,
        ...(shot.focus ? { focus: shot.focus } : {}),
        ...(shot.change ? { change: shot.change } : {}),
      },
      artifactData: {
        data: shot.data,
        mime: shot.mime,
        sha256: shot.sha256,
        extension: ext,
      },
      ...(opts.inline ? { image: { type: 'image', data: shot.data.toString('base64'), mimeType: shot.mime } } : {}),
    }
  }

  private async runLogs(args: Record<string, unknown>, s: PageSettings, signal: AbortSignal): Promise<ActionReply> {
    const pageId = s.page ?? this.item
    const result = await this.trace.logs(args as LogsInput, { pageId, signal, artifact: s.inspectArtifact })
    let artifactData: ArtifactData | undefined
    if (args.cache === true) {
      const buf = Buffer.from(JSON.stringify(result), 'utf8')
      artifactData = { data: buf, mime: 'application/json', sha256: sha256Hex(buf), extension: 'json' }
    }
    return { data: result as unknown as Record<string, unknown>, artifactData }
  }

  private async runRequest(args: Record<string, unknown>, s: PageSettings, signal: AbortSignal): Promise<ActionReply> {
    guard(signal)
    const pageId = s.page ?? this.item
    const result = await this.trace.request(args as RequestInput, { pageId, artifact: s.inspectArtifact })
    guard(signal)
    let artifactData: ArtifactData | undefined
    if (args.cache === true) {
      const part = args.part as string | undefined
      const bodyStr =
        part === 'request-body'
          ? result.request?.body
          : part === 'response-body'
            ? result.response?.body
            : undefined
      const buf =
        bodyStr !== undefined ? Buffer.from(bodyStr, 'utf8') : Buffer.from(JSON.stringify(result), 'utf8')
      artifactData = {
        data: buf,
        mime: bodyStr !== undefined ? 'text/plain' : 'application/json',
        sha256: sha256Hex(buf),
        extension: bodyStr !== undefined ? 'txt' : 'json',
      }
    }
    return { data: result as unknown as Record<string, unknown>, artifactData }
  }

  private async runEvaluate(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    if (this.trace.isConfidential) {
      fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'cannot evaluate on confidential page' })
    }
    const fn = args.fn as string
    const target = args.target as NodeTarget | undefined
    const format = (args.format as 'auto' | 'json' | 'string' | undefined) ?? 'auto'
    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.actionMs ?? defaultSettings.actionMs

    const resolved = target ? await this.obs.resolveTarget(target, { timeoutMs, signal: action.signal }) : undefined

    await action.dispatch()

    let value: unknown
    try {
      value = resolved
        ? await resolved.locator.evaluate(
            async (el, expr) => {
              const v = eval('(' + expr + ')')
              return typeof v === 'function' ? await v(el) : v
            },
            fn,
            { timeout: timeoutMs },
          )
        : await this.page.evaluate(async (expr) => {
            const v = eval('(' + expr + ')')
            return typeof v === 'function' ? await v() : v
          }, fn)
    } catch (e) {
      fail('SCRIPT_ERROR', 'dispatch', 'unknown', 'reconcile', {
        reason: clean(e instanceof Error ? e.message : String(e), 256),
      })
    }

    action.checkPostDispatch()
    const formatted = formatScriptValue(value, format)
    const maxBytes = s.settings?.outputBytes ?? defaultSettings.outputBytes
    const buf = Buffer.from(formatted.result, 'utf8')

    let artifactData: ArtifactData | undefined
    if (args.cache === true) {
      artifactData = {
        data: buf,
        mime: formatted.format === 'json' ? 'application/json' : 'text/plain',
        sha256: sha256Hex(buf),
        extension: formatted.format === 'json' ? 'json' : 'txt',
      }
    }

    if (buf.byteLength > maxBytes) {
      if (artifactData) {
        return {
          data: { format: 'inspect', result: '<cached artifact>' },
          artifactData,
        }
      }
      fail('PAYLOAD_TOO_LARGE', 'encode', 'done', 'export', {
        reason: 'evaluate result exceeds outputBytes; pass cache: true to store as artifact',
      })
    }

    return { data: formatted, artifactData }
  }

  private async runLocal(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    if (!s.dedicatedHost || !s.runLocal) {
      fail('DENIED', 'authorize', 'none', 'allow', {
        reason: 'run_local requires dedicated trusted host with runLocal policy enabled',
      })
    }
    if (this.trace.isConfidential) {
      fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'cannot run_local on confidential page' })
    }
    const timeoutMs = (args.timeoutMs as number | undefined) ?? 30000
    const code =
      typeof args.code === 'string'
        ? args.code
        : readInput(s.roots, args.file as string).buffer.toString('utf8')

    await action.dispatch()

    let value: unknown
    try {
      value = await runInNewContext(
        '(' + code + ')(page, context)',
        {
          page: this.page,
          context: this.page.context(),
          Buffer,
          URL,
          setTimeout,
          clearTimeout,
          TextEncoder,
          TextDecoder,
        },
        { timeout: timeoutMs },
      )
    } catch (e) {
      fail('SCRIPT_ERROR', 'dispatch', 'unknown', 'reconcile', {
        reason: clean(e instanceof Error ? e.message : String(e), 256),
      })
    }

    action.checkPostDispatch()
    const formatted = formatScriptValue(value, 'auto')
    const maxBytes = s.settings?.outputBytes ?? defaultSettings.outputBytes
    const buf = Buffer.from(formatted.result, 'utf8')

    let artifactData: ArtifactData | undefined
    if (args.cache === true) {
      artifactData = {
        data: buf,
        mime: formatted.format === 'json' ? 'application/json' : 'text/plain',
        sha256: sha256Hex(buf),
        extension: formatted.format === 'json' ? 'json' : 'txt',
      }
    }

    if (buf.byteLength > maxBytes) {
      if (artifactData) {
        return { data: { format: 'inspect', result: '<cached artifact>' }, artifactData }
      }
      fail('PAYLOAD_TOO_LARGE', 'encode', 'done', 'export')
    }

    return { data: formatted, artifactData }
  }

  // --- M2 (C1–C3): storage, cookies, state, route, routes, unroute, offline, pdf, verify ---

  private async runStorage(args: Record<string, unknown>, s: PageSettings): Promise<ActionReply> {
    const pageId = s.page ?? this.item
    const effective = s.settings ?? defaultSettings

    if (typeof args.cursor === 'string') {
      const entry = this.popCursor<{ name: string; value?: string; redacted?: boolean }>(pageId, 'storage', args.cursor)
      const { slice, more } = this.paginateList(pageId, 'storage', entry.items, entry.offset, effective.outputBytes)
      return { data: { entries: slice, ...(more ? { more } : {}) } }
    }

    if (!originAllowed(effective, this.page.url())) {
      fail('DENIED', 'authorize', 'none', 'allow', { reason: 'page origin is not allowed for storage access' })
    }

    const area = args.area as 'local' | 'session'
    const filterName = args.name as string | undefined

    const rawEntries = await this.page.evaluate(
      ({ storeArea, keyName }) => {
        const store = storeArea === 'local' ? window.localStorage : window.sessionStorage
        if (keyName !== undefined) {
          const val = store.getItem(keyName)
          return val === null ? [] : [{ name: keyName, value: val }]
        }
        const out: Array<{ name: string; value: string }> = []
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i)
          if (k !== null) out.push({ name: k, value: store.getItem(k) ?? '' })
        }
        out.sort((a, b) => a.name.localeCompare(b.name))
        return out
      },
      { storeArea: area, keyName: filterName },
    )

    const sanitized = rawEntries.map((e) => {
      if (isSensitiveStorageKey(e.name, e.value, effective.redact)) {
        return { name: clean(e.name, 256), redacted: true }
      }
      return { name: clean(e.name, 256), value: clean(e.value, 4096) }
    })

    const { slice, more } = this.paginateList(pageId, 'storage', sanitized, 0, effective.outputBytes)
    return { data: { entries: slice, ...(more ? { more } : {}) } }
  }

  private async runSetStorage(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<void> {
    const effective = s.settings ?? defaultSettings
    if (!originAllowed(effective, this.page.url())) {
      fail('DENIED', 'authorize', 'none', 'allow', { reason: 'page origin is not allowed for storage mutation' })
    }
    const area = args.area as 'local' | 'session'
    const change = args.change as { set?: string; value?: string; remove?: string; clear?: true }
    if (this.mode === 'daily' && area === 'local' && change.clear === true) {
      fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop', {
        reason: 'clearing localStorage in daily mode can affect other tabs on the same origin',
      })
    }

    await action.dispatch()
    await this.page.evaluate(
      ({ storeArea, op }) => {
        const store = storeArea === 'local' ? window.localStorage : window.sessionStorage
        if (op.clear) store.clear()
        else if (typeof op.remove === 'string') store.removeItem(op.remove)
        else if (typeof op.set === 'string') store.setItem(op.set, op.value ?? '')
      },
      { storeArea: area, op: change },
    )
  }

  private async runCookies(args: Record<string, unknown>, s: PageSettings): Promise<ActionReply> {
    this.ensureIsolated('cookies')
    const pageId = s.page ?? this.item
    const effective = s.settings ?? defaultSettings

    if (typeof args.cursor === 'string') {
      const entry = this.popCursor<Record<string, unknown>>(pageId, 'cookies', args.cursor)
      const { slice, more } = this.paginateList(pageId, 'cookies', entry.items, entry.offset, effective.outputBytes)
      return { data: { cookies: slice, ...(more ? { more } : {}) } }
    }

    const filterName = args.name as string | undefined
    const all = args.all === true
    const urls = args.urls as string[] | undefined

    let targetUrls: string[] | undefined
    if (!all) {
      targetUrls = urls ?? [this.page.url()]
      for (const u of targetUrls) {
        if (!originAllowed(effective, u)) {
          fail('DENIED', 'authorize', 'none', 'allow', { reason: 'cookie origin is not allowed by policy' })
        }
      }
    }

    const raw = targetUrls ? await this.page.context().cookies(targetUrls) : await this.page.context().cookies()
    const filtered = raw
      .filter((c) => {
        if (filterName && c.name !== filterName) return false
        if (all && (effective.allowOrigins.length || effective.denyOrigins.length)) {
          const scheme = c.secure ? 'https://' : 'http://'
          const host = c.domain.replace(/^\./, '')
          const probe = `${scheme}${host}${c.path || '/'}`
          if (!originAllowed(effective, probe)) return false
        }
        return true
      })
      .map((c) => {
        const lowerName = c.name.toLowerCase()
        const redacted = effective.redact.some(
          (p) => lowerName.includes(p.toLowerCase()) || c.value.toLowerCase().includes(p.toLowerCase()),
        )
        const base: Record<string, unknown> = {
          name: c.name,
          ...(redacted ? { redacted: true } : { value: c.value }),
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          expires: c.expires,
          sameSite: c.sameSite,
        }
        return base
      })

    const { slice, more } = this.paginateList(pageId, 'cookies', filtered, 0, effective.outputBytes)
    return { data: { cookies: slice, ...(more ? { more } : {}) } }
  }

  private async runSetCookies(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    this.ensureIsolated('set_cookies')
    const effective = s.settings ?? defaultSettings
    const change = args.change as Record<string, unknown>
    const ctx = this.page.context()

    if ('set' in change && typeof change.set === 'object' && change.set !== null) {
      const c = change.set as Record<string, unknown>
      if (c.path !== undefined && (typeof c.path !== 'string' || !c.path.startsWith('/'))) {
        fail('INVALID_PATH', 'validate', 'none', 'fix')
      }
      const probeUrl =
        typeof c.url === 'string'
          ? c.url
          : `${c.secure === false ? 'http' : 'https'}://${String(c.domain).replace(/^\./, '')}${String(c.path ?? '/')}`
      if (!originAllowed(effective, probeUrl)) {
        fail('DENIED', 'authorize', 'none', 'allow', { reason: 'cookie target origin is not allowed' })
      }
      await action.dispatch()
      await ctx.addCookies([c as unknown as Parameters<typeof ctx.addCookies>[0][number]])
    } else if ('remove' in change && typeof change.remove === 'string') {
      if (change.path !== undefined && (typeof change.path !== 'string' || !change.path.startsWith('/'))) {
        fail('INVALID_PATH', 'validate', 'none', 'fix')
      }
      const domain = typeof change.domain === 'string' ? change.domain : undefined
      const path = typeof change.path === 'string' ? change.path : undefined
      const hasOriginPolicy = effective.allowOrigins.length > 0 || effective.denyOrigins.length > 0

      if (hasOriginPolicy) {
        const current = await ctx.cookies()
        const targetDomain = domain?.toLowerCase()
        const matched = current.filter((existing) => {
          if (existing.name !== change.remove) return false
          if (path && existing.path !== path) return false
          if (targetDomain !== undefined && existing.domain.toLowerCase() !== targetDomain) {
            return false
          }
          return true
        })

        // Validate every matched cookie using its ACTUAL protocol (secure ? https : http) and domain!
        const allowedMatched = []
        let sawDisallowed = false
        for (const existing of matched) {
          const scheme = existing.secure ? 'https://' : 'http://'
          const probe = `${scheme}${existing.domain.replace(/^\./, '')}${existing.path || '/'}`
          if (originAllowed(effective, probe)) allowedMatched.push(existing)
          else sawDisallowed = true
        }

        if (domain) {
          if (sawDisallowed) {
            fail('DENIED', 'authorize', 'none', 'allow', {
              reason: 'matching cookie belongs to a disallowed origin',
            })
          }
          if (matched.length === 0) {
            const host = domain.replace(/^\./, '')
            const allowedAny =
              originAllowed(effective, `https://${host}${path ?? '/'}`) ||
              originAllowed(effective, `http://${host}${path ?? '/'}`)
            if (!allowedAny) {
              fail('DENIED', 'authorize', 'none', 'allow', { reason: 'cookie remove target domain is not allowed' })
            }
          }
        } else if (!originAllowed(effective, this.page.url())) {
          fail('DENIED', 'authorize', 'none', 'allow', { reason: 'page origin is not allowed for cookie mutation' })
        }

        await action.dispatch()
        for (const existing of allowedMatched) {
          await ctx.clearCookies({ name: existing.name, domain: existing.domain, path: existing.path })
        }
      } else {
        await action.dispatch()
        await ctx.clearCookies({
          name: change.remove,
          ...(domain ? { domain } : {}),
          ...(path ? { path } : {}),
        })
      }
    } else if (change.clear === true) {
      if (effective.allowOrigins.length > 0 || effective.denyOrigins.length > 0) {
        const current = await ctx.cookies()
        const allowedEntries = current.filter((existing) => {
          const scheme = existing.secure ? 'https://' : 'http://'
          const probe = `${scheme}${existing.domain.replace(/^\./, '')}${existing.path || '/'}`
          return originAllowed(effective, probe)
        })
        await action.dispatch()
        for (const existing of allowedEntries) {
          await ctx.clearCookies({ name: existing.name, domain: existing.domain, path: existing.path })
        }
      } else {
        await action.dispatch()
        await ctx.clearCookies()
      }
    } else {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    }

    this.contextState.epoch++
    await this.control({ kind: 'context_epoch' }).catch(() => {})
    return { data: { context: this.contextId } }
  }

  private async runState(args: Record<string, unknown>, s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    this.ensureIsolated('state')
    const act = args.action as { export?: true; indexedDB?: boolean; restore?: string }

    if (act.export === true) {
      if (this.trace.isConfidential) {
        fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'cannot export state from confidential page' })
      }
      await action.dispatch()
      const stateObj = await this.page.context().storageState({ indexedDB: Boolean(act.indexedDB) })
      const buf = Buffer.from(JSON.stringify(stateObj, null, 2), 'utf8')
      return {
        data: { action: 'export', context: this.contextId },
        artifactData: {
          data: buf,
          mime: 'application/json',
          sha256: sha256Hex(buf),
          extension: 'json',
        },
      }
    }

    if (typeof act.restore === 'string') {
      const raw = readInput(s.roots, act.restore).buffer.toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'storage state file is not valid JSON' })
      }
      const validated = validateStorageState(parsed)
      // Pre-check exclusive, blank isolated context BEFORE dispatch so refusal has effect='none'
      await this.control({ kind: 'can_restore_state' })

      await action.dispatch()
      const rep = await this.control({ kind: 'restore_state', storageState: validated })
      return {
        data: { action: 'restore', context: rep.context ?? this.contextId },
      }
    }

    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  private async runRoute(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    const scope = (args.scope as 'page' | 'context' | undefined) ?? 'page'
    const rule = args.rule as {
      glob: string
      method?: string
      type?: string
      times?: number
      response:
        | { abort: string }
        | { status: number; body?: string; contentType?: string; headers?: Array<{ name: string; value: string }> }
        | { continue: true; headers?: Array<{ name: string; value: string }> }
        | { forward: true; status?: number; body?: string; headers?: Array<{ name: string; value: string }> }
    }

    if (scope === 'context') this.ensureIsolated('context route')
    if ('forward' in rule.response) this.ensureIsolated('route forward')

    const id = token('route')
    const effectiveFrom = Date.now()
    const expectedMethod = rule.method?.toUpperCase()
    const expectedType = rule.type?.toLowerCase()

    const effective = _s.settings ?? defaultSettings
    const owned: OwnedRoute = {
      id,
      scope,
      glob: rule.glob,
      method: expectedMethod,
      type: expectedType,
      hits: 0,
      remaining: rule.times,
      effectiveFrom,
      active: true,
      inFlight: 0,
      waiters: new Set(),
      handler: async (route: Route) => {
        if (!owned.active) {
          await route.fallback()
          return
        }
        const req = route.request()
        if (expectedMethod && req.method().toUpperCase() !== expectedMethod) {
          await route.fallback()
          return
        }
        if (expectedType && req.resourceType().toLowerCase() !== expectedType) {
          await route.fallback()
          return
        }
        if (owned.remaining !== undefined && owned.remaining <= 0) {
          await route.fallback()
          return
        }
        owned.hits++
        if (owned.remaining !== undefined) owned.remaining--
        owned.inFlight++
        try {
          const resp = rule.response
          if ('abort' in resp) {
            await route.abort(resp.abort)
          } else if ('status' in resp && !('forward' in resp)) {
            await route.fulfill({
              status: resp.status,
              ...(resp.body !== undefined ? { body: resp.body } : {}),
              ...(resp.contentType !== undefined ? { contentType: resp.contentType } : {}),
              ...(resp.headers ? { headers: headersArrayToRecord(resp.headers) } : {}),
            })
          } else if ('continue' in resp) {
            await route.continue({
              ...(resp.headers
                ? { headers: { ...req.headers(), ...headersArrayToRecord(resp.headers) } }
                : {}),
            })
          } else if ('forward' in resp) {
            // Restrict forward strictly to same-origin authorized URLs and block cross-origin redirect escape!
            const reqUrl = req.url()
            const pageUrl = req.frame().page().url()
            let sameOrigin = false
            try {
              const reqOrigin = new URL(reqUrl).origin
              const pageOrigin = new URL(pageUrl).origin
              sameOrigin = reqOrigin === pageOrigin && originAllowed(effective, reqUrl)
            } catch {
              sameOrigin = false
            }
            if (!sameOrigin) {
              await route.abort('accessdenied')
              return
            }
            const fetched = await route.fetch({ maxRedirects: 0 })
            if (fetched.status() >= 300 && fetched.status() < 400) {
              const loc = fetched.headers()['location']
              if (loc) {
                let redirectAllowed = false
                try {
                  const targetUrl = new URL(loc, reqUrl).href
                  redirectAllowed =
                    new URL(targetUrl).origin === new URL(reqUrl).origin && originAllowed(effective, targetUrl)
                } catch {
                  redirectAllowed = false
                }
                if (!redirectAllowed) {
                  await route.abort('accessdenied')
                  return
                }
              }
            }
            await route.fulfill({
              response: fetched,
              ...(resp.status !== undefined ? { status: resp.status } : {}),
              ...(resp.body !== undefined ? { body: resp.body } : {}),
              ...(resp.headers
                ? { headers: { ...fetched.headers(), ...headersArrayToRecord(resp.headers) } }
                : {}),
            })
          }
        } finally {
          owned.inFlight--
          if (owned.inFlight === 0) {
            for (const w of owned.waiters) w()
            owned.waiters.clear()
          }
        }
      },
    }

    await action.dispatch()
    if (scope === 'context') {
      await this.page.context().route(rule.glob, owned.handler)
      this.contextState.routes.set(id, owned)
    } else {
      await this.page.route(rule.glob, owned.handler)
      this.pageRoutes.set(id, owned)
    }

    return {
      data: {
        rule: id,
        scope,
        effectiveFrom,
      },
    }
  }

  private async runRoutes(args: Record<string, unknown>, s: PageSettings): Promise<ActionReply> {
    const pageId = s.page ?? this.item
    const effective = s.settings ?? defaultSettings

    if (typeof args.cursor === 'string') {
      const entry = this.popCursor<Record<string, unknown>>(pageId, 'routes', args.cursor)
      const { slice, more } = this.paginateList(pageId, 'routes', entry.items, entry.offset, effective.outputBytes)
      return { data: { rules: slice, ...(more ? { more } : {}) } }
    }

    const toRow = (r: OwnedRoute) => ({
      id: r.id,
      scope: r.scope,
      glob: r.glob,
      hits: r.hits,
      ...(r.remaining !== undefined ? { remaining: r.remaining } : {}),
      ...(r.method ? { method: r.method } : {}),
      ...(r.type ? { type: r.type } : {}),
    })

    const all = [...this.pageRoutes.values(), ...this.contextState.routes.values()].map(toRow)
    const { slice, more } = this.paginateList(pageId, 'routes', all, 0, effective.outputBytes)
    return { data: { rules: slice, ...(more ? { more } : {}) } }
  }

  private async runUnroute(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    const ruleId = args.rule as string
    const owned = this.pageRoutes.get(ruleId) ?? this.contextState.routes.get(ruleId)
    if (!owned) {
      fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'route rule ID is unknown or unowned' })
    }

    await action.dispatch()
    // Stop matching new requests immediately, but keep Playwright Fetch interception active
    // until all in-flight handlers finish draining (avoids duplicate browser re-requests).
    owned.active = false
    if (owned.scope === 'context') {
      this.contextState.routes.delete(ruleId)
    } else {
      this.pageRoutes.delete(ruleId)
    }

    const drained = owned.inFlight
    if (owned.inFlight > 0) {
      const drainedOk = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          owned.waiters.delete(onDone)
          resolve(false)
        }, 5000)
        const onDone = () => {
          clearTimeout(timer)
          resolve(true)
        }
        owned.waiters.add(onDone)
      })
      if (!drainedOk) {
        // NEVER call page.unroute / context.unroute while inFlight > 0 (keeps Fetch interception
        // intact so Chromium will not duplicate the in-flight request); defer unroute until drained.
        owned.waiters.add(() => {
          if (owned.scope === 'context') {
            void this.page.context().unroute(owned.glob, owned.handler).catch(() => {})
          } else {
            void this.page.unroute(owned.glob, owned.handler).catch(() => {})
          }
        })
        fail('DRAIN_TIMEOUT', 'cleanup', 'unknown', 'reconcile', {
          reason: 'timed out waiting for in-flight route handlers to drain',
        })
      }
    }

    if (owned.scope === 'context') {
      await this.page.context().unroute(owned.glob, owned.handler)
    } else {
      await this.page.unroute(owned.glob, owned.handler)
    }

    return { data: { drained } }
  }

  private async runOffline(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    this.ensureIsolated('offline')
    const offline = Boolean(args.offline)
    await action.dispatch()
    await this.page.context().setOffline(offline)
    this.contextState.offline = offline
    this.contextState.epoch++
    await this.control({ kind: 'context_epoch' }).catch(() => {})
    return { data: { context: this.contextId } }
  }

  private async runPdf(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    if (this.trace.isConfidential) {
      fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'cannot print confidential page to PDF' })
    }
    const paper = (args.paper as 'Letter' | 'A4' | undefined) ?? 'Letter'
    const background = Boolean(args.background)

    await action.dispatch()
    let buf: Buffer
    try {
      buf = await this.page.pdf({ format: paper, printBackground: background })
    } catch (e) {
      fail('UNSUPPORTED', 'dispatch', 'unknown', 'stop', {
        reason: clean(e instanceof Error ? e.message : 'PDF printing is not supported in this browser mode', 256),
      })
    }
    if (buf.byteLength < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      fail('UNSUPPORTED', 'dispatch', 'unknown', 'stop', { reason: 'browser did not return a valid PDF document' })
    }
    return {
      data: {},
      artifactData: {
        data: buf,
        mime: 'application/pdf',
        sha256: sha256Hex(buf),
        extension: 'pdf',
      },
    }
  }

  private async runVerify(args: Record<string, unknown>, s: PageSettings, signal: AbortSignal): Promise<ActionReply> {
    const check = args.check as Record<string, unknown>
    const lang = (args.language as 'js' | 'python' | 'java' | 'csharp' | undefined) ?? 'js'
    const timeoutMs = (args.timeoutMs as number | undefined) ?? s.settings?.waitMs ?? defaultSettings.waitMs
    const testIdAttr = s.settings?.testId ?? defaultSettings.testId

    if ('locator' in check) {
      const target = check.locator as NodeTarget
      await this.obs.resolveTarget(target, { timeoutMs, signal })
      const locatorExpr = formatVerifyLocator(target, lang, testIdAttr)
      return {
        data: {
          kind: 'locator',
          matched: true,
          locator: locatorExpr,
          codeSample: formatVerifyCodeSample(locatorExpr, 'locator', undefined, lang),
        },
      }
    }

    if ('visible' in check) {
      const target = check.visible as NodeTarget
      const locatorExpr = formatVerifyLocator(target, lang, testIdAttr)
      let matched = false
      try {
        const resolved = await this.obs.resolveTarget(target, { timeoutMs: Math.min(timeoutMs, 1000), signal })
        matched = await resolved.locator.isVisible().catch(() => false)
      } catch (e) {
        if (!(e instanceof AsideError) || !['NOT_FOUND', 'STALE_REF', 'STALE_TARGET'].includes(e.fault.code)) throw e
      }
      return {
        data: {
          kind: 'check',
          matched,
          actual: [matched ? 'visible' : 'hidden'],
          codeSample: formatVerifyCodeSample(locatorExpr, 'visible', true, lang),
        },
      }
    }

    if ('text' in check && typeof check.text === 'string') {
      const expected = check.text
      const locatorExpr = formatVerifyLocator({ text: expected }, lang, testIdAttr)
      const matched = await this.page.getByText(expected, { exact: true }).first().isVisible().catch(() => false)
      const snippet = matched
        ? expected
        : clean(
            await this.page
              .evaluate(() => (document.body?.innerText ?? '').trim().slice(0, 512))
              .catch(() => ''),
            512,
          )
      return {
        data: {
          kind: 'check',
          matched,
          actual: [snippet],
          ...(!matched ? { diff: `expected visible text ${JSON.stringify(expected)}` } : {}),
          codeSample: formatVerifyCodeSample(locatorExpr, 'text', expected, lang),
        },
      }
    }

    if ('list' in check && Array.isArray(check.items)) {
      const target = check.list as NodeTarget
      const expected = check.items as string[]
      const locatorExpr = formatVerifyLocator(target, lang, testIdAttr)
      const resolved = await this.obs.resolveTarget(target, { timeoutMs, signal })
      const actual = await resolved.locator.evaluate((el) => {
        const items = el.querySelectorAll('li, [role="listitem"], option, tr')
        const list = items.length > 0 ? Array.from(items) : Array.from(el.children)
        return list.map((node) => ((node as HTMLElement).innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim())
      })
      const matched = actual.length === expected.length && actual.every((v, idx) => v === expected[idx])
      return {
        data: {
          kind: 'check',
          matched,
          actual,
          ...(!matched
            ? { diff: `expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}` }
            : {}),
          codeSample: formatVerifyCodeSample(locatorExpr, 'list', expected, lang),
        },
      }
    }

    if ('target' in check && 'value' in check) {
      const target = check.target as NodeTarget
      const expected = check.value as string | boolean
      const locatorExpr = formatVerifyLocator(target, lang, testIdAttr)
      const resolved = await this.obs.resolveTarget(target, { timeoutMs, signal })
      const value = await this.obs.compareFieldValue(resolved, expected)
      if (value.sensitive) {
        return { data: {
          kind: 'check', matched: value.matched, actual: ['<redacted>'],
          ...(!value.matched ? { diff: '<redacted>' } : {}),
          codeSample: '<redacted>',
        } }
      }
      if (typeof expected === 'boolean') {
        const checked = await resolved.locator.isChecked().catch(() => false)
        const matched = checked === expected
        return {
          data: {
            kind: 'check',
            matched,
            actual: [String(checked)],
            ...(!matched ? { diff: `expected checked=${expected}, actual=${checked}` } : {}),
            codeSample: formatVerifyCodeSample(locatorExpr, 'checked', expected, lang),
          },
        }
      }
      const actualVal = value.actual
      const matched = actualVal === expected
      return {
        data: {
          kind: 'check',
          matched,
          actual: [clean(actualVal, 512)],
          ...(!matched
            ? { diff: `expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actualVal)}` }
            : {}),
          codeSample: formatVerifyCodeSample(locatorExpr, 'value', expected, lang),
        },
      }
    }

    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  // --- M3 (V1 — isolated `debug` package): `trace` and `video` ---

  private async runTrace(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    this.ensureIsolated('trace')
    if (this.trace.isConfidential || this.contextState.confidentialPages.size > 0) {
      fail('CONFIDENTIAL', 'authorize', 'none', 'allow', {
        reason: 'cannot trace a context containing a confidential page',
      })
    }
    const act = args.action as { start?: true; screenshots?: boolean; sources?: boolean; snapshots?: boolean; stop?: string }

    if (act.start === true) {
      if (this.contextState.activeTrace) {
        fail('BUSY', 'reserve', 'none', 'wait', { reason: 'tracing is already active in this context' })
      }
      await action.dispatch()
      await this.page.context().tracing.start({
        screenshots: act.screenshots === true,
        sources: act.sources === true,
        snapshots: act.snapshots === true,
      })
      const recording = token('trace')
      this.contextState.activeTrace = { id: recording }
      return { data: { action: 'start', recording } }
    }

    if (typeof act.stop === 'string') {
      if (!this.contextState.activeTrace || this.contextState.activeTrace.id !== act.stop) {
        fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'no matching active trace recording' })
      }
      await action.dispatch()
      mkdirSync(this.stagedBaseDir, { recursive: true, mode: 0o700 })
      const tmpZip = join(this.stagedBaseDir, token('trace') + '.zip')
      let buf: Buffer
      try {
        await this.page.context().tracing.stop({ path: tmpZip })
        buf = readFileSync(tmpZip)
      } finally {
        this.contextState.activeTrace = undefined
        rmSync(tmpZip, { force: true })
      }
      if (buf.byteLength < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        fail('INCOMPLETE', 'publish', 'unknown', 'reconcile', { reason: 'trace stop did not produce a valid ZIP archive' })
      }
      return {
        data: { action: 'stop' },
        artifactData: {
          data: buf,
          mime: 'application/zip',
          sha256: sha256Hex(buf),
          extension: 'zip',
        },
      }
    }

    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  private async runVideo(args: Record<string, unknown>, _s: PageSettings, action: ActionGuard): Promise<ActionReply> {
    this.ensureIsolated('video')
    if (this.trace.isConfidential) {
      fail('CONFIDENTIAL', 'authorize', 'none', 'allow', { reason: 'cannot record video of a confidential page' })
    }
    const act = args.action as
      | { start: true; size?: { width: number; height: number }; format?: 'webm' | 'mp4' }
      | { stop: string }
      | { chapter: string; title: string }
      | { hints: string; visible: boolean }

    if ('start' in act && act.start === true) {
      if (act.format === 'mp4') {
        fail('UNSUPPORTED', 'authorize', 'none', 'stop', {
          reason: 'MP4 encoding is not available; record with format "webm"',
        })
      }
      if (this.activeVideo) {
        fail('BUSY', 'reserve', 'none', 'wait', { reason: 'video recording is already active on this page' })
      }
      if (!this.page.screencast || typeof this.page.screencast.start !== 'function') {
        fail('UNSUPPORTED', 'dispatch', 'none', 'fix', { reason: 'screencast video recording is unavailable' })
      }
      if (action.isStopped()) {
        fail('STOPPED', 'reserve', 'none', 'stop')
      }
      guard(action.signal)
      // Probe ffmpeg encoder availability BEFORE dispatch & BEFORE screencast.start so missing
      // encoder returns UNSUPPORTED + effect='none' with zero screencast side effects!
      if (!this.hasPlaywrightFfmpeg()) {
        fail('UNSUPPORTED', 'dispatch', 'none', 'fix', {
          reason: 'video recording encoder (ffmpeg) is unavailable',
        })
      }
      await action.dispatch()
      mkdirSync(this.stagedBaseDir, { recursive: true, mode: 0o700 })
      const tmpVideo = join(this.stagedBaseDir, token('video') + '.webm')
      try {
        await this.page.screencast.start({
          path: tmpVideo,
          ...(act.size ? { size: act.size } : {}),
        })
      } catch (e) {
        rmSync(tmpVideo, { force: true })
        const msg = e instanceof Error ? e.message : String(e)
        if (/ffmpeg|executable doesn'?t exist|enoent|encoder|screencast.*(unavail|unsupport)/i.test(msg)) {
          fail('UNSUPPORTED', 'dispatch', 'none', 'fix', {
            reason: 'video recording encoder (ffmpeg) is unavailable',
          })
        }
        throw e
      }
      const recording = token('vid')
      this.activeVideo = { id: recording, path: tmpVideo }
      return { data: { action: 'start', recording } }
    }

    if ('stop' in act && typeof act.stop === 'string') {
      if (!this.activeVideo || this.activeVideo.id !== act.stop) {
        fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'no matching active video recording' })
      }
      const { path: tmpVideo } = this.activeVideo
      await action.dispatch()
      let buf: Buffer
      try {
        // Flush at least two compositor frames before stopping so headless screencast emits valid clusters
        await this.page
          .evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
          .catch(() => {})
        await this.page.screencast.stop()
        buf = readFileSync(tmpVideo)
      } finally {
        this.activeVideo = undefined
        rmSync(tmpVideo, { force: true })
      }
      // Verify WebM EBML header (1a 45 df a3)
      if (
        buf.byteLength < 4 ||
        buf[0] !== 0x1a ||
        buf[1] !== 0x45 ||
        buf[2] !== 0xdf ||
        buf[3] !== 0xa3
      ) {
        fail('INCOMPLETE', 'publish', 'unknown', 'reconcile', { reason: 'video stop did not produce valid WebM bytes' })
      }
      return {
        data: { action: 'stop' },
        artifactData: {
          data: buf,
          mime: 'video/webm',
          sha256: sha256Hex(buf),
          extension: 'webm',
        },
      }
    }

    if ('chapter' in act && typeof act.chapter === 'string') {
      if (!this.activeVideo || this.activeVideo.id !== act.chapter) {
        fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'no matching active video recording' })
      }
      if (typeof this.page.screencast?.showChapter !== 'function') {
        fail('UNSUPPORTED', 'authorize', 'none', 'stop', { reason: 'video chapter overlays are not supported' })
      }
      await action.dispatch()
      await this.page.screencast.showChapter(act.title)
      return { data: { action: 'chapter', recording: act.chapter } }
    }

    if ('hints' in act && typeof act.hints === 'string') {
      if (!this.activeVideo || this.activeVideo.id !== act.hints) {
        fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'no matching active video recording' })
      }
      if (typeof this.page.screencast?.showActions !== 'function' || typeof this.page.screencast?.hideActions !== 'function') {
        fail('UNSUPPORTED', 'authorize', 'none', 'stop', { reason: 'video action hints are not supported' })
      }
      await action.dispatch()
      if (act.visible) await this.page.screencast.showActions()
      else await this.page.screencast.hideActions()
      return { data: { action: 'hints', recording: act.hints } }
    }

    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  // --- Main Command Dispatcher ---

  async run(
    c: PageCall,
    s: PageSettings,
    signal: AbortSignal,
    hooks?: RunHooks,
  ): Promise<ActionReply> {
    if (s.inspectDocument && (this.obs.document() !== s.inspectDocument || this.prompt)) {
      fail('STALE_PAGE', 'locate', 'none', 'status')
    }
    if (s.document) this.obs.syncDocument(s.document)
    this.obs.ruleSelectors = s.rules.map(r => r.selector)
    guard(signal)

    // Read-only tools (NEVER consume page token, NEVER trigger write dispatch)
    const isReadOnly =
      c.name === 'inspect' ||
      c.name === 'wait' ||
      c.name === 'logs' ||
      c.name === 'request' ||
      c.name === 'verify' ||
      c.name === 'storage' ||
      c.name === 'cookies' ||
      c.name === 'routes'

    if (isReadOnly) {
      switch (c.name) {
        case 'inspect':
          return this.runInspect(c.args, s, signal)
        case 'wait':
          return this.runWait(c.args, s, signal)
        case 'logs':
          return this.runLogs(c.args, s, signal)
        case 'request':
          return this.runRequest(c.args, s, signal)
        case 'verify':
          return this.runVerify(c.args, s, signal)
        case 'storage':
          return this.runStorage(c.args, s)
        case 'cookies':
          return this.runCookies(c.args, s)
        case 'routes':
          return this.runRoutes(c.args, s)
      }
    }

    // Write tools: refuse pre-dispatch if a prompt is already pending (except `answer`)
    if (this.prompt && c.name !== 'answer') {
      fail('PENDING', 'observe', 'none', 'status', {
        reason: `a ${this.prompt.info.kind} prompt is already pending; answer it first`,
      })
    }

    const startWatermark = this.trace.currentActionWatermark()
    const receipt = s.receipt ?? (typeof c.args.key === 'string' ? c.args.key : token('op'))
    const stopController = new AbortController()
    this.activeAbort = stopController
    const combinedSignal = AbortSignal.any([signal, stopController.signal])
    const startStopEpoch = this.stopEpoch

    const onDispatch = async () => {
      this.lastOp = receipt
      this.lastKey = s.key ?? (typeof c.args.key === 'string' ? c.args.key : undefined)
      if (c.name !== 'screenshot') {
        this.visual.startWrite(receipt, ['click', 'pointer', 'press', 'fill'].includes(c.name))
      }
      if (hooks?.onDispatch) {
        await hooks.onDispatch()
      } else {
        await this.control({ kind: 'dispatched', key: this.lastKey, receipt: s.receipt })
      }
    }

    const action = new ActionGuard(combinedSignal, () => this.stopEpoch, startStopEpoch, onDispatch)
    const fillTotal =
      c.name === 'fill' ? (Array.isArray(c.args.fields) ? c.args.fields.length : 1) : undefined

    const execute = async (): Promise<ActionReply> => {
      switch (c.name) {
        case 'click':
          await this.runClick(c.args, s, action)
          return { data: {} }
        case 'fill': {
          const res = await this.runFill(c.args, s, action)
          return { data: { completed: res.completed } }
        }
        case 'press':
          await this.runPress(c.args, s, action)
          return { data: {} }
        case 'answer':
          await this.runAnswer(c.args, s, action)
          return { data: {} }
        case 'go':
          return await this.runGo(c.args, s, action)
        case 'pointer':
          await this.runPointer(c.args, s, action)
          return { data: {} }
        case 'drop':
          await this.runDrop(c.args, s, action)
          return { data: {} }
        case 'emulate':
          await this.runEmulate(c.args, s, action)
          return { data: {} }
        case 'screenshot':
          return await this.runScreenshot(c.args, s, action)
        case 'evaluate':
          return await this.runEvaluate(c.args, s, action)
        case 'run_local':
          return await this.runLocal(c.args, s, action)
        case 'pdf':
          return await this.runPdf(c.args, s, action)
        case 'set_storage':
          await this.runSetStorage(c.args, s, action)
          return { data: {} }
        case 'set_cookies':
          return await this.runSetCookies(c.args, s, action)
        case 'state':
          return await this.runState(c.args, s, action)
        case 'route':
          return await this.runRoute(c.args, s, action)
        case 'unroute':
          return await this.runUnroute(c.args, s, action)
        case 'offline':
          return await this.runOffline(c.args, s, action)
        case 'trace':
          return await this.runTrace(c.args, s, action)
        case 'video':
          return await this.runVideo(c.args, s, action)
        default:
          fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
      }
    }

    try {
      const pendingPrompt = new Promise<ActionReply>((_resolve, reject) => {
        this.interrupt = (info) => {
          action.interrupt()
          if (!action.issued) {
            reject(new AsideError({ ok: false, code: 'PENDING', stage: 'observe', effect: 'none', next: 'status' }))
            return
          }
          // Prompt interrupted an active dispatched write: throw bound PROMPT with effect 'unknown', next 'answer'
          const fillExtras =
            c.name === 'fill' && fillTotal !== undefined
              ? {
                  completed: action.completed,
                  total: fillTotal,
                  ...(action.inFlightIndex !== undefined
                    ? { uncertainIndex: action.inFlightIndex }
                    : action.completed < fillTotal
                      ? { uncertainIndex: action.completed }
                      : {}),
                }
              : {}
          reject(
            new AsideError({
              ok: false,
              code: 'PROMPT',
              stage: 'dispatch',
              effect: 'unknown',
              next: 'answer',
              pending: info,
              needs: 'answer',
              ...fillExtras,
            }),
          )
        }
      })

      const reply = await Promise.race([execute(), pendingPrompt])
      if (!this.prompt && ['fill', 'press', 'click'].includes(c.name)) await this.obs.focus().catch(() => undefined)
      const ev = this.trace.actionEventsSince(startWatermark)
      const title = clean(await this.page.title().catch(() => ''))
      const url = safeURL(this.page.url())
      const document = this.obs.document()

      return {
        ...reply,
        dispatched: action.issued,
        data: {
          ...reply.data,
          ...(ev.events.length ? { events: ev.events } : {}),
          after: ev.after,
          ...(this.prompt ? { pending: this.prompt.info, needs: 'answer' } : {}),
          title,
          url,
          document,
        },
      }
    } catch (e) {
      const defaultEffect = action.issued ? 'unknown' : 'none'
      const err = failure(e, action.issued ? 'dispatch' : c.name, defaultEffect)
      // Enforce post-dispatch safety: once dispatched, effect is NEVER 'none'
      if (action.issued && err.fault.effect === 'none') {
        err.fault.effect = 'unknown'
        err.fault.stage = 'dispatch'
        err.fault.next = err.fault.code === 'PROMPT' ? 'answer' : 'outcome'
      }
      // Enforce exact fill prefix invariants (never include both failedIndex and uncertainIndex!)
      if (c.name === 'fill' && fillTotal !== undefined) {
        const completed = action.completed
        err.fault.completed = completed
        err.fault.total = fillTotal
        if (action.inFlightIndex !== undefined) {
          delete err.fault.failedIndex
          err.fault.uncertainIndex = action.inFlightIndex
          err.fault.effect = completed > 0 ? 'partial' : 'unknown'
          if (err.fault.code !== 'PROMPT') {
            err.fault.next = completed > 0 ? 'reconcile' : 'outcome'
          }
        } else if (completed < fillTotal) {
          delete err.fault.uncertainIndex
          err.fault.failedIndex = completed
          err.fault.effect = completed > 0 ? 'partial' : 'none'
          if (completed > 0) err.fault.next = 'inspect'
        }
      }
      // Attach latest action events and document metadata if safe
      const ev = this.trace.actionEventsSince(startWatermark)
      if (ev.events.length && !err.fault.events) err.fault.events = ev.events
      if (!err.fault.after) err.fault.after = ev.after
      throw err
    } finally {
      action.interrupt()
      this.interrupt = undefined
      if (this.activeAbort === stopController) this.activeAbort = undefined
    }
  }
}

export { PageEngine as Engine }
