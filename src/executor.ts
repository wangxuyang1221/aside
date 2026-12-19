// Isolated per-task Chromium worker & daily root CDP adapter for Aside 0.6.0-alpha.
// Preserves Windows bootstrap containment (`aside-v4-page-<pid>-<uuid>`) and
// hosts multiple BrowserContexts & Pages inside one isolated Chromium Browser per task.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Worker, isMainThread, workerData } from 'node:worker_threads'
import {
  chromium,
  devices,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type ConnectOverCDPTransport,
  type Page,
} from 'playwright-core'
import { canonical, clean, fail, failure, safeURL, token } from './errors.js'
import {
  createContextState,
  PageEngine,
  type ActionReply,
  type Control,
  type ControlReply,
  type DownloadRecord,
  type PageMode,
  type SharedContextState,
  type StorageStateData,
} from './page.js'
import {
  reapBlocked,
  type ContextSelector,
  type DownloadInfo,
  type InitResult,
  type PageState,
  type Request,
  type Resources,
  type WireActionReply,
} from './pageProcess.js'
import { readInput, type Policy } from './policy.js'
import { windows } from './platform/windows.js'
import type { EventInfo, PresetConfig } from './tools.js'

type CDP = Record<string, any>

type ManagedContext = {
  id: string
  name?: string
  isDefault: boolean
  context: BrowserContext
  state: SharedContextState
  presetKey?: string
  preset?: PresetConfig
  roots?: string[]
}

type PopupCandidate = {
  page: Page
  contextId: string
  opener?: string
  originOp?: string
  originKey?: string
  reason?: string
  document: string
  expires: number
  title?: string
}

type EngineMeta = {
  mode: PageMode
  policy?: Pick<Policy, 'replace' | 'settings'>
  profile?: string
  confidential: boolean
}

function send(packet: object): void {
  if (process.connected) process.send!(packet, () => {})
}

const engines = new Map<string, PageEngine>()
const engineMeta = new Map<string, EngineMeta>()
const contextsById = new Map<string, ManagedContext>()
const contextsByName = new Map<string, ManagedContext>()
const pendingContexts = new Map<string, Promise<ManagedContext>>()
const restoringContexts = new Set<string>()
const itemToContext = new Map<string, ManagedContext>()
const knownPages = new WeakSet<Page>()
const popups = new Map<string, PopupCandidate>()
const downloads = new Map<string, DownloadRecord>()
const activeKeys = new Map<string, string>()

let defaultContext: ManagedContext | undefined
let isolatedBrowser: Promise<Browser> | undefined
let dailyBrowser: Browser | undefined
let dailyContext: Promise<ManagedContext> | undefined
let transport: ConnectOverCDPTransport | undefined
let action: string | undefined
let target: string | undefined
let root: string | undefined
let tabId: number | undefined
let initializationError: string | undefined
let ready = false

const pending = new Map<string, (m: { reply?: ControlReply; error?: string }) => void>()
const calls = new Map<string, { controller: AbortController; tab?: string }>()
const commands = new Map<number, { method: string; sessionId?: string }>()

const startup = new Set(['Page.getFrameTree', 'Page.enable', 'Runtime.enable', 'Target.setAutoAttach'])
const setup = new Set([
  'Runtime.runIfWaitingForDebugger',
  'Runtime.releaseObject',
  'Page.createIsolatedWorld',
  'Target.setAutoAttach',
  'Page.enable',
  'Page.getFrameTree',
  'Runtime.enable',
  'Page.setLifecycleEventsEnabled',
  'Page.setInterceptFileChooserDialog',
  'Inspector.enable',
  'Log.enable',
  'Network.enable',
  'DOM.getFrameOwner',
])

let resources: Resources
let watch: Worker | undefined

function requestParentControl(tab: string, request: Control): Promise<ControlReply> {
  const id = token('control')
  return new Promise<ControlReply>((resolve, reject) => {
    pending.set(id, (m) => {
      pending.delete(id)
      if (m.error) reject(new Error(m.error))
      else resolve(m.reply ?? {})
    })
    send({ kind: 'control', id, tab, request })
  })
}

function encodeWireReply(reply: ActionReply): WireActionReply {
  const { artifactData, ...rest } = reply
  if (!artifactData) return rest
  return {
    ...rest,
    wireArtifact: {
      dataBase64: artifactData.data.toString('base64'),
      mime: artifactData.mime,
      sha256: artifactData.sha256,
      ...(artifactData.extension ? { extension: artifactData.extension } : {}),
      ...(artifactData.ariaYaml ? { ariaYaml: artifactData.ariaYaml } : {}),
    },
  }
}

function receive(body: CDP): void {
  if (!transport) return
  const req = commands.get(body.id)
  if (body.id !== undefined) commands.delete(body.id)
  if (!ready && body.error && req && startup.has(req.method) && (!req.sessionId || req.sessionId === root)) {
    initializationError ??= ['DEBUGGER_BUSY', 'ATTACH_FAILED', 'TARGET_CLOSED', 'DETACHED'].includes(
      body.error.message,
    )
      ? body.error.message
      : 'PAGE_INIT_FAILED'
  }
  if (body.method === 'Target.attachedToTarget' && !body.sessionId) {
    const info = body.params.targetInfo
    if (target || info.type !== 'page' || info.tabId !== tabId) {
      initializationError = 'ROOT_MISMATCH'
      transport.close()
      return
    }
    target = info.targetId
    root = body.params.sessionId
  }
  if (body.method === 'Page.javascriptDialogClosed') {
    for (const engine of engines.values()) engine.clearDialog()
  }
  setImmediate(() => transport?.onmessage?.(body))
}

async function launchDailyContext(tab: string, chromeTabId: number): Promise<ManagedContext> {
  tabId = chromeTabId
  let closed = false
  transport = {
    send: (body: CDP) => {
      if (closed) return
      const { id, method, sessionId } = body
      if (!ready) commands.set(id, { method, sessionId })
      send({ kind: 'cdp', tab, body: { ...body, action: setup.has(method) ? undefined : action } })
    },
    close() {
      if (!closed) {
        closed = true
        this.onclose?.()
      }
    },
  }
  try {
    dailyBrowser = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: 5000 })
  } catch {
    fail(initializationError ?? 'PAGE_INIT_FAILED', 'pageReady')
  }
  if (initializationError) fail(initializationError, 'cdpRoot')
  if (!target || dailyBrowser.contexts().length !== 1 || dailyBrowser.contexts()[0].pages().length !== 1) {
    fail('ROOT_MISMATCH', 'cdpRoot')
  }
  ready = true
  const ctx = dailyBrowser.contexts()[0]
  const state = createContextState(token('ctx'))
  const managed: ManagedContext = { id: state.id, isDefault: true, context: ctx, state }
  contextsById.set(managed.id, managed)
  return managed
}

async function launchIsolatedBrowser(enginePath?: string): Promise<Browser> {
  const previous = process.env.TMPDIR
  let executable = enginePath ?? process.env.ASIDE_CHROMIUM_EXECUTABLE
  if (windows) {
    executable ??= [
      chromium.executablePath(),
      ...['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].map((key) =>
        join(process.env[key] ?? '', 'Google/Chrome/Application/chrome.exe'),
      ),
    ].find((file) => isAbsolute(file) && existsSync(file))
    if (!executable || !isAbsolute(executable) || !existsSync(executable)) {
      fail('BROWSER_UNAVAILABLE', 'launch', 'none', 'status')
    }
  }
  process.env.TMPDIR = resources.directory
  let launched: Browser
  try {
    launched = await chromium.launch({
      headless: true,
      executablePath: executable,
      chromiumSandbox: windows || undefined,
      timeout: 15000,
    })
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
  try {
    const session = await launched.newBrowserCDPSession()
    const info = await session.send('SystemInfo.getProcessInfo')
    resources.browserPid = info.processInfo.find((p) => p.type === 'browser')?.id
    await session.detach()
  } catch {}
  send({ kind: 'signal', resources })
  return launched
}

function buildContextOptions(
  preset?: PresetConfig,
  roots?: string[],
  storageStateOverride?: StorageStateData,
): BrowserContextOptions {
  const opts: BrowserContextOptions = {}

  if (preset?.device) {
    const descriptor = devices[preset.device]
    if (!descriptor) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: `unknown device preset: ${preset.device}` })
    }
    opts.viewport = descriptor.viewport
    opts.userAgent = descriptor.userAgent
    opts.deviceScaleFactor = descriptor.deviceScaleFactor
    opts.isMobile = descriptor.isMobile
    opts.hasTouch = descriptor.hasTouch
  }

  if (preset?.viewport) opts.viewport = preset.viewport
  if (preset?.dpr !== undefined) opts.deviceScaleFactor = preset.dpr
  if (preset?.locale) opts.locale = preset.locale
  if (preset?.timezone) opts.timezoneId = preset.timezone
  if (preset?.userAgent) opts.userAgent = preset.userAgent
  if (preset?.mobile !== undefined) opts.isMobile = preset.mobile
  if (preset?.touch !== undefined) opts.hasTouch = preset.touch
  if (preset?.serviceWorkers) opts.serviceWorkers = preset.serviceWorkers

  if (storageStateOverride) {
    opts.storageState = storageStateOverride as BrowserContextOptions['storageState']
  } else if (preset?.storageFile) {
    const raw = readInput(roots ?? [], preset.storageFile).buffer.toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      fail('STATE_INVALID', 'validate', 'none', 'fix', { reason: 'preset storageFile is not valid JSON' })
    }
    opts.storageState = parsed as BrowserContextOptions['storageState']
  }

  return opts
}

function attachContextListeners(managed: ManagedContext): void {
  managed.context.on('page', (newPage) => {
    // Allow page.on('popup') or explicit newPage() registration to mark knownPages first
    setImmediate(() => {
      if (knownPages.has(newPage) || newPage.isClosed()) return
      knownPages.add(newPage)
      const id = token('popup')
      popups.set(id, {
        page: newPage,
        contextId: managed.id,
        reason: 'ORIGIN_UNCONFIRMED',
        document: token('doc'),
        expires: Date.now() + 120_000,
      })
      void newPage
        .waitForLoadState('domcontentloaded')
        .then(() => newPage.title())
        .then(
          (title) => {
            const candidate = popups.get(id)
            if (candidate) candidate.title = clean(title)
          },
          () => {},
        )
    })
  })
}

async function createManagedContext(
  browser: Browser,
  opts: {
    name?: string
    isDefault: boolean
    preset?: PresetConfig
    roots?: string[]
    storageStateOverride?: StorageStateData
  },
): Promise<ManagedContext> {
  const ctxOpts = buildContextOptions(opts.preset, opts.roots, opts.storageStateOverride)
  const ctx = await browser.newContext(ctxOpts)

  if (opts.preset?.grants?.length) {
    try {
      for (const g of opts.preset.grants) {
        await ctx.grantPermissions(g.permissions, { origin: g.origin })
      }
    } catch (e) {
      await ctx.close().catch(() => {})
      throw e
    }
  }

  const state = createContextState(token('ctx'))
  const managed: ManagedContext = {
    id: state.id,
    name: opts.name,
    isDefault: opts.isDefault,
    context: ctx,
    state,
    presetKey: opts.preset ? canonical(opts.preset) : undefined,
    preset: opts.preset,
    roots: opts.roots,
  }
  contextsById.set(managed.id, managed)
  if (opts.name) contextsByName.set(opts.name, managed)
  if (opts.isDefault) defaultContext = managed
  attachContextListeners(managed)
  return managed
}

async function resolveIsolatedContext(
  selector?: ContextSelector,
  preset?: PresetConfig,
  roots?: string[],
): Promise<ManagedContext> {
  const browser = await (isolatedBrowser ??= launchIsolatedBrowser(preset?.enginePath))
  const wantPresetKey = preset ? canonical(preset) : undefined

  if (selector && 'fresh' in selector) {
    return createManagedContext(browser, { isDefault: false, preset, roots })
  }

  if (selector && 'same' in selector) {
    const existing = itemToContext.get(selector.same)
    if (!existing) {
      fail('NOT_FOUND', 'locate', 'none', 'status', {
        reason: `item ${selector.same} not found in isolated task`,
      })
    }
    if (restoringContexts.has(existing.id)) {
      fail('BUSY', 'reserve', 'none', 'wait', {
        reason: 'target context is currently restoring state',
      })
    }
    if (wantPresetKey && existing.presetKey !== wantPresetKey) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
        reason: 'preset conflicts with existing target context',
      })
    }
    return existing
  }

  if (selector && 'name' in selector) {
    const existing = contextsByName.get(selector.name)
    if (existing) {
      if (restoringContexts.has(existing.id)) {
        fail('BUSY', 'reserve', 'none', 'wait', {
          reason: `named context "${selector.name}" is currently restoring state`,
        })
      }
      if (wantPresetKey && existing.presetKey !== wantPresetKey) {
        fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
          reason: `preset conflicts with existing named context "${selector.name}"`,
        })
      }
      return existing
    }
    const pendingKey = `name:${selector.name}`
    let pending = pendingContexts.get(pendingKey)
    if (!pending) {
      pending = createManagedContext(browser, { name: selector.name, isDefault: false, preset, roots }).finally(() => {
        if (pendingContexts.get(pendingKey) === pending) pendingContexts.delete(pendingKey)
      })
      pendingContexts.set(pendingKey, pending)
    }
    const resolved = await pending
    if (wantPresetKey && resolved.presetKey !== wantPresetKey) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
        reason: `preset conflicts with existing named context "${selector.name}"`,
      })
    }
    return resolved
  }

  if (defaultContext) {
    if (restoringContexts.has(defaultContext.id)) {
      fail('BUSY', 'reserve', 'none', 'wait', {
        reason: 'default task context is currently restoring state',
      })
    }
    if (wantPresetKey && defaultContext.presetKey !== wantPresetKey) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
        reason: 'preset conflicts with existing default task context',
      })
    }
    return defaultContext
  }

  const defaultKey = '__default__'
  let pendingDefault = pendingContexts.get(defaultKey)
  if (!pendingDefault) {
    pendingDefault = createManagedContext(browser, { isDefault: true, preset, roots }).finally(() => {
      if (pendingContexts.get(defaultKey) === pendingDefault) pendingContexts.delete(defaultKey)
    })
    pendingContexts.set(defaultKey, pendingDefault)
  }
  const resolvedDefault = await pendingDefault
  if (wantPresetKey && resolvedDefault.presetKey !== wantPresetKey) {
    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
      reason: 'preset conflicts with existing default task context',
    })
  }
  return resolvedDefault
}

function attachEnginePopupListener(
  tab: string,
  page: Page,
  engine: PageEngine,
  managedCtx: ManagedContext,
): void {
  page.on('popup', (popup) => {
    knownPages.add(popup)
    const id = token('popup')
    // Never fall back to engine.lastKey: idle popups MUST be marked ORIGIN_UNCONFIRMED.
    const originKey = activeKeys.get(tab)
    popups.set(id, {
      page: popup,
      contextId: managedCtx.id,
      opener: tab,
      ...(originKey ? { originKey, originOp: engine.lastOp } : { reason: 'ORIGIN_UNCONFIRMED' }),
      document: token('doc'),
      expires: Date.now() + 120_000,
    })
    engine.trace.recordActionEvent({ kind: 'popup', tab: id, url: safeURL(popup.url()) })
    void popup
      .waitForLoadState('domcontentloaded')
      .then(() => popup.title())
      .then(
        (title) => {
          const candidate = popups.get(id)
          if (candidate) candidate.title = clean(title)
        },
        () => {},
      )
  })
}

function assertRestoreEligible(tab: string): {
  oldEngine: PageEngine
  oldManaged: ManagedContext
  meta: EngineMeta
} {
  const oldEngine = engines.get(tab)
  const oldManaged = itemToContext.get(tab)
  const meta = engineMeta.get(tab)
  if (!oldEngine || !oldManaged || !meta || meta.mode !== 'isolated' || !isolatedBrowser) {
    fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
  }
  if (restoringContexts.has(oldManaged.id)) {
    fail('BUSY', 'reserve', 'none', 'wait', {
      reason: 'context is already restoring state',
    })
  }
  // State restore requires an exclusive, blank isolated context (never destroy sibling pages!)
  const contextPeers = [...itemToContext.entries()].filter(([, ctx]) => ctx.id === oldManaged.id)
  if (contextPeers.length > 1 || oldManaged.context.pages().length > 1) {
    fail('INVALID_SCOPE', 'authorize', 'none', 'stop', {
      reason: 'state restore requires an exclusive isolated context with no sibling pages',
    })
  }
  const currentUrl = oldEngine.page.url()
  if (currentUrl !== 'about:blank' && currentUrl !== '') {
    fail('INVALID_SCOPE', 'authorize', 'none', 'stop', {
      reason: 'state restore requires a blank initial page (about:blank)',
    })
  }
  return { oldEngine, oldManaged, meta }
}

async function handleRestoreState(tab: string, storageState: StorageStateData): Promise<ControlReply> {
  const { oldEngine, oldManaged, meta } = assertRestoreEligible(tab)
  const browser = await isolatedBrowser!

  // Lock target context so no concurrent open() can attach a sibling while restore runs
  restoringContexts.add(oldManaged.id)
  let newManaged: ManagedContext | undefined
  try {
    // Create & verify replacement context BEFORE touching or closing the old context
    newManaged = await createManagedContext(browser, {
      isDefault: false,
      preset: oldManaged.preset,
      roots: oldManaged.roots,
      storageStateOverride: storageState,
    })

    const newPage = await newManaged.context.newPage()
    knownPages.add(newPage)
    const newEngine = createEngineForPage(tab, newPage, newManaged, meta)
    await newEngine.initial()

    // Final synchronous exclusivity re-check immediately before committing swap
    const livePeers = [...itemToContext.entries()].filter(([, ctx]) => ctx.id === oldManaged.id)
    if (livePeers.length > 1 || oldManaged.context.pages().length > 1) {
      fail('INVALID_SCOPE', 'authorize', 'none', 'stop', {
        reason: 'sibling page joined context during state restore',
      })
    }

    // Commit swap: rebind context mappings & replace old engine (no siblings exist)
    if (oldManaged.isDefault) {
      newManaged.isDefault = true
      defaultContext = newManaged
    }
    if (oldManaged.name) {
      newManaged.name = oldManaged.name
      contextsByName.set(oldManaged.name, newManaged)
    }

    engines.set(tab, newEngine)
    itemToContext.set(tab, newManaged)

    await oldEngine.dispose().catch(() => {})
    contextsById.delete(oldManaged.id)
    await oldManaged.context.close().catch(() => {})

    return { context: newManaged.id, document: newEngine.obs.document() }
  } catch (e) {
    // Roll back new context on any error without mutating old context
    if (newManaged) {
      contextsById.delete(newManaged.id)
      await newManaged.context.close().catch(() => {})
    }
    throw e
  } finally {
    restoringContexts.delete(oldManaged.id)
  }
}

function createEngineForPage(
  tab: string,
  page: Page,
  managedCtx: ManagedContext,
  meta: EngineMeta,
  document?: string,
): PageEngine {
  const stagedBaseDir = join(resources.directory, 'staged')
  const engine = new PageEngine(
    tab,
    page,
    async (req: Control): Promise<ControlReply> => {
      if (req.kind === 'can_restore_state') {
        assertRestoreEligible(tab)
        return {}
      }
      if (req.kind === 'restore_state') {
        return handleRestoreState(tab, req.storageState)
      }
      return requestParentControl(tab, req)
    },
    {
      mode: meta.mode,
      contextId: managedCtx.id,
      contextState: managedCtx.state,
      document,
      confidential: meta.confidential,
      policy: meta.policy,
      profile: meta.profile,
      stagedBaseDir,
      onDownload: (record) => {
        downloads.set(record.id, record)
      },
      onEvent: (event: EventInfo) => {
        send({ kind: 'event', tab, event })
      },
    },
  )

  if (meta.mode === 'isolated') {
    attachEnginePopupListener(tab, page, engine, managedCtx)
  }

  return engine
}

async function execute(req: Request, signal: AbortSignal): Promise<unknown> {
  if (req.kind === 'prepare') return

  if (req.kind === 'dispose') {
    if (!transport || !ready || watch || pending.size) fail('BUSY', 'reserve', 'none', 'wait')
    // The pool has unbound the daily bridge. No further CDP command can
    // receive a response here, including commands issued during disposal.
    transport.close()
    for (const eng of engines.values()) {
      await eng.dispose().catch(() => {})
    }
    await dailyBrowser?.close().catch(() => {})
    engines.clear()
    engineMeta.clear()
    contextsById.clear()
    contextsByName.clear()
    itemToContext.clear()
    popups.clear()
    downloads.clear()
    commands.clear()
    defaultContext = undefined
    transport = undefined
    dailyBrowser = undefined
    dailyContext = undefined
    initializationError = root = target = action = undefined
    ready = false
    return
  }

  if (req.kind === 'init') {
    const mode: PageMode = req.tabId !== undefined ? 'daily' : (req.mode ?? 'isolated')
    const popup = req.popup ? popups.get(req.popup) : undefined
    if (req.popup && (!popup || popup.page.isClosed() || popup.expires < Date.now())) {
      fail('STALE_TAB', 'locate', 'none', 'status', { reason: 'popup candidate is stale or closed' })
    }
    if (req.popup) popups.delete(req.popup)

    let managedCtx: ManagedContext
    if (req.tabId !== undefined) {
      managedCtx = await (dailyContext ??= launchDailyContext(req.tab, req.tabId))
    } else if (popup) {
      const popupCtx = contextsById.get(popup.contextId)
      if (!popupCtx) fail('STALE_TAB', 'locate', 'none', 'status')
      managedCtx = popupCtx
    } else {
      managedCtx = await resolveIsolatedContext(req.context, req.preset, req.roots)
    }

    const page =
      popup?.page ??
      (req.tabId !== undefined ? managedCtx.context.pages()[0] : await managedCtx.context.newPage())
    knownPages.add(page)

    const meta: EngineMeta = {
      mode,
      policy: req.policy,
      profile: req.profile,
      confidential: req.confidential,
    }
    const engine = createEngineForPage(req.tab, page, managedCtx, meta, req.document ?? popup?.document)
    engines.set(req.tab, engine)
    engineMeta.set(req.tab, meta)
    itemToContext.set(req.tab, managedCtx)

    if (req.tabId === undefined && !popup && req.url && req.url !== 'about:blank') {
      await page.goto(req.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
    }

    const initial = await engine.initial().catch((error) => {
      if (page.isClosed()) fail('DETACHED', 'pageReady', 'unknown', 'outcome')
      throw error
    })

    const result: InitResult = {
      ...initial,
      context: managedCtx.id,
    }
    return result
  }

  if (req.kind === 'status') {
    const rows: PageState[] = [...engines.values()].map((e) => e.status())
    for (const [id, p] of popups) {
      if (p.page.isClosed() || p.expires < Date.now()) {
        popups.delete(id)
        continue
      }
      rows.push({
        tab: id,
        item: id,
        mode: 'isolated',
        context: p.contextId,
        prompt: undefined,
        document: p.document,
        opener: p.opener,
        originOp: p.originOp,
        originKey: p.originKey,
        reason: p.reason,
        popup: true,
        closed: false,
        title: p.title,
        url: safeURL(p.page.url()),
        after: 'ev_0',
      })
    }
    return rows
  }

  if (req.kind === 'download') {
    const record = downloads.get(req.downloadId)
    if (!record) fail('NOT_FOUND', 'locate', 'none', 'status', { reason: 'unknown download ID' })
    if (record.state === 'in_progress') {
      const waitMs = req.timeoutMs ?? 15000
      await Promise.race([
        record.ready,
        new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
      ])
    }
    const info: DownloadInfo = {
      id: record.id,
      item: record.item,
      url: record.url,
      suggestedFilename: record.suggestedFilename,
      state: record.state,
      ...(record.path ? { path: record.path } : {}),
      ...(record.bytes !== undefined ? { bytes: record.bytes } : {}),
      ...(record.error ? { error: record.error } : {}),
    }
    return info
  }

  if (req.kind === 'close') {
    const engine = engines.get(req.tab)
    if (!engine) return
    engines.delete(req.tab)
    engineMeta.delete(req.tab)
    itemToContext.delete(req.tab)
    await engine.restoreEmulation().catch(() => {})
    await engine.dispose().catch(() => {})
    if (!req.keepPage && !engine.page.isClosed()) {
      await engine.page.close().catch(() => {})
    }
    return
  }

  const engine = engines.get(req.tab)
  if (!engine) fail('STALE_PAGE', 'locate', 'none', 'inspect')

  if (req.kind === 'commitInspect') return engine.obs.commitInspect(req.stage)
  if (req.kind === 'discardInspect') return engine.obs.discardInspect(req.stage, req.page)

  if (!windows && req.call.name === 'run_local' && !watch) {
    watch = new Worker(new URL(import.meta.url), { workerData: { parentPid: process.ppid, resources } })
    watch.unref()
  }

  action = req.settings.actionKey ?? req.settings.key
  if (req.settings.key) activeKeys.set(req.tab, req.settings.key)
  try {
    const reply = await engine.run(req.call, req.settings, signal)
    return encodeWireReply(reply)
  } finally {
    action = undefined
    activeKeys.delete(req.tab)
  }
}

async function shutdownAll(): Promise<void> {
  transport?.close()
  for (const entry of calls.values()) entry.controller.abort()
  for (const engine of engines.values()) {
    engine.fenceStop()
    await engine.dispose().catch(() => {})
  }
  for (const managed of contextsById.values()) {
    if (managed.state.activeTrace) {
      await managed.context.tracing.stop().catch(() => {})
      managed.state.activeTrace = undefined
    }
    for (const r of managed.state.routes.values()) {
      await managed.context.unroute(r.glob, r.handler).catch(() => {})
    }
    managed.state.routes.clear()
    await managed.context.close().catch(() => {})
  }
  await dailyContext?.catch(() => {})
  await dailyBrowser?.close().catch(() => {})
  if (isolatedBrowser) {
    const b = await isolatedBrowser.catch(() => undefined)
    await b?.close().catch(() => {})
  }
  if (!windows) rmSync(resources.directory, { recursive: true, force: true })
}

if (!isMainThread) {
  setInterval(() => {
    if (process.ppid !== workerData.parentPid) {
      reapBlocked(process.pid, workerData.resources)
      process.kill(process.pid, 'SIGKILL')
    }
  }, 500)
} else {
  if (!windows) process.umask(0o077)
  resources = {
    directory: windows ? process.cwd() : mkdtempSync(join(tmpdir(), 'aside-v4-page-' + process.pid + '-')),
  }
  writeFileSync(join(resources.directory, '.aside-output'), '', { flag: 'wx', mode: 0o600 })
  process.chdir(resources.directory)
  send({ kind: 'signal', resources })

  process.on('message', async (m: CDP) => {
    if (m.kind === 'cdp') return receive(m.body)
    if (m.kind === 'reply') return pending.get(m.id)?.({ reply: m.reply, error: m.error })
    if (m.kind === 'cancel') return calls.get(m.id)?.controller.abort()

    // High-priority out-of-band stop fence: executes immediately without waiting behind queued commands
    if (m.kind === 'fenceStop') {
      const targetItem = typeof m.item === 'string' ? m.item : undefined
      if (targetItem) {
        engines.get(targetItem)?.fenceStop()
        for (const entry of calls.values()) {
          if (entry.tab === targetItem) entry.controller.abort()
        }
      } else {
        for (const engine of engines.values()) engine.fenceStop()
        for (const entry of calls.values()) entry.controller.abort()
      }
      if (typeof m.id === 'string') send({ kind: 'fenced', id: m.id })
      return
    }

    if (m.kind !== 'request') return
    const controller = new AbortController()
    const reqTab = 'tab' in m.request ? (m.request.tab as string) : undefined
    calls.set(m.id, { controller, tab: reqTab })
    try {
      send({ kind: 'response', id: m.id, result: await execute(m.request, controller.signal) })
    } catch (e) {
      const fault = failure(e, m.request.kind === 'init' ? 'pageReady' : 'execute').fault
      if (controller.signal.aborted && fault.code === 'TOOL_FAILED') {
        Object.assign(fault, { code: 'CANCELLED', stage: 'cancel' })
      }
      send({ kind: 'response', id: m.id, fault })
    } finally {
      calls.delete(m.id)
    }
  })

  process.once('disconnect', async () => {
    await shutdownAll()
    process.exit(0)
  })
}
