import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { windows } from './platform/windows.js'
import { AttachedDrag } from './platform/drag.js'
import { Worker, isMainThread, workerData } from 'node:worker_threads'
import {
  chromium,
  type Browser,
  type BrowserContext,
  type ConnectOverCDPTransport,
  type Page,
} from 'playwright-core'
import { Engine, type Control } from './page.js'
import { clean, fail, failure, safeURL, token } from './errors.js'
import { reapBlocked, type PageState, type Request, type Resources } from './pageProcess.js'

type CDP = Record<string, any>
function send(packet: object) {
  if (process.connected) process.send!(packet, () => {})
}
const engines = new Map<string, Engine>()
const popups = new Map<
  string,
  { page: Page; opener: string; originOp?: string; document: string; expires: number; title?: string }
>()
let browser: Browser | undefined, context: Promise<BrowserContext> | undefined
let transport: ConnectOverCDPTransport | undefined
let drag: AttachedDrag | undefined
let action: string | undefined
let target: string | undefined, root: string | undefined, tabId: number | undefined
let initializationError: string | undefined,
  ready = false
const pending = new Map<string, (m: { value: string; error?: string }) => void>()
const calls = new Map<string, AbortController>()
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
function control(tab: string, request: Control) {
  const id = token('control')
  return new Promise<string>((resolve, reject) => {
    pending.set(id, (m) => {
      pending.delete(id)
      if (m.error) reject(new Error(m.error))
      else resolve(m.value)
    })
    send({ kind: 'control', id, tab, request })
  })
}
function receive(body: CDP) {
  if (!transport) return
  if (drag && body.id < 0) return drag.reply(body.id, body.sessionId, !!body.error)
  const req = commands.get(body.id)
  if (body.id !== undefined) commands.delete(body.id)
  if (!ready && body.error && req && startup.has(req.method) && (!req.sessionId || req.sessionId === root))
    initializationError ??= ['DEBUGGER_BUSY', 'ATTACH_FAILED', 'TARGET_CLOSED', 'DETACHED'].includes(
      body.error.message,
    )
      ? body.error.message
      : 'PAGE_INIT_FAILED'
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
  if (body.method === 'Page.javascriptDialogClosed')
    for (const engine of engines.values()) engine.clearDialog()
  setImmediate(() => transport?.onmessage?.(body))
}
async function launch(tab: string, chromeTabId?: number) {
  if (chromeTabId !== undefined) {
    tabId = chromeTabId
    let closed = false
    transport = {
      send: (body: CDP) => {
        if (closed) return
        const { id, method, sessionId } = body
        if (drag && sessionId === root && method === 'Input.dispatchMouseEvent' && body.params?.type === 'mouseMoved')
          drag.moved(body.params)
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
      browser = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: 5000 })
    } catch {
      fail(initializationError ?? 'PAGE_INIT_FAILED', 'pageReady')
    }
    if (initializationError) fail(initializationError, 'cdpRoot')
    if (!target || browser.contexts().length !== 1 || browser.contexts()[0].pages().length !== 1)
      fail('ROOT_MISMATCH', 'cdpRoot')
    if (windows && root) drag = new AttachedDrag(root, transport.send)
    ready = true
    return browser.contexts()[0]
  }
  const previous = process.env.TMPDIR
  let executable = process.env.ASIDE_CHROMIUM_EXECUTABLE
  if (windows) {
    executable ??= [chromium.executablePath(), ...['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA']
      .map((key) => join(process.env[key] ?? '', 'Google/Chrome/Application/chrome.exe'))]
      .find((file) => isAbsolute(file) && existsSync(file))
    if (!executable || !isAbsolute(executable) || !existsSync(executable)) fail('BROWSER_UNAVAILABLE')
  }
  process.env.TMPDIR = resources.directory
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: executable,
      chromiumSandbox: windows || undefined,
      timeout: 15000,
    })
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
  const session = await browser.newBrowserCDPSession()
  const info = await session.send('SystemInfo.getProcessInfo')
  resources.browserPid = info.processInfo.find((p) => p.type === 'browser')?.id
  await session.detach()
  send({ kind: 'signal', resources })
  return browser.newContext()
}
async function execute(req: Request, signal: AbortSignal) {
  if (req.kind === 'prepare') return
  if (req.kind === 'dispose') {
    if (!transport || !ready || watch || pending.size) fail('BUSY')
    transport.close()
    await browser?.close()
    engines.clear()
    popups.clear()
    commands.clear()
    transport = undefined
    drag = undefined
    browser = undefined
    context = undefined
    initializationError = root = target = action = undefined
    ready = false
    return
  }
  if (req.kind === 'init') {
    const ctx = await (context ??= launch(req.tab, req.tabId))
    const popup = req.popup ? popups.get(req.popup) : undefined
    if (req.popup && (!popup || popup.page.isClosed() || popup.expires < Date.now()))
      fail('STALE_CANDIDATE', 'bind')
    if (req.popup) popups.delete(req.popup)
    const page = popup?.page ?? (req.tabId !== undefined ? ctx.pages()[0] : await ctx.newPage())
    const engine = new Engine(
      req.tab,
      page,
      (r) => control(req.tab, r),
      req.document ?? popup?.document,
      req.confidential,
      drag?.perform,
    )
    engines.set(req.tab, engine)
    if (req.tabId === undefined) {
      page.on('popup', (popup) => {
        const id = token('popup')
        popups.set(id, {
          page: popup,
          opener: req.tab,
          originOp: engine.lastOp,
          document: token('doc'),
          expires: Date.now() + 120000,
        })
        // Sample optional metadata off the write path. A redirect or prompt can block title().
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
      if (!popup && req.url !== 'about:blank')
        await page.goto(req.url, { waitUntil: 'domcontentloaded', timeout: 15000 })
    }
    return engine.initial().catch((error) => {
      if (page.isClosed()) fail('TARGET_CLOSED', 'pageReady')
      throw error
    })
  }
  if (req.kind === 'status') {
    const rows: PageState[] = [...engines.values()].map((e) => e.status())
    for (const [tab, p] of popups) {
      if (p.page.isClosed() || p.expires < Date.now()) {
        popups.delete(tab)
        continue
      }
      rows.push({
        tab,
        prompt: undefined,
        document: p.document,
        opener: p.opener,
        originOp: p.originOp,
        closed: false,
        title: p.title,
        url: safeURL(p.page.url()),
      })
    }
    return rows
  }
  const engine = engines.get(req.tab)
  if (req.kind === 'close') {
    if (!engine) return
    engines.delete(req.tab)
    if (!engine.page.isClosed()) await engine.page.close()
    return
  }
  if (!engine) fail('STALE_REF')
  if (!windows && req.call.name === 'run_local' && !watch) {
    watch = new Worker(new URL(import.meta.url), { workerData: { parentPid: process.ppid, resources } })
    watch.unref()
  }
  action = req.settings.key
  try {
    return await engine.run(req.call, req.settings, signal)
  } finally {
    action = undefined
  }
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
  resources = { directory: windows ? process.cwd() : mkdtempSync(join(tmpdir(), 'aside-v4-page-' + process.pid + '-')) }
  writeFileSync(join(resources.directory, '.aside-output'), '', { flag: 'wx', mode: 0o600 })
  process.chdir(resources.directory)
  send({ kind: 'signal', resources })
  process.on('message', async (m: CDP) => {
    if (m.kind === 'cdp') return receive(m.body)
    if (m.kind === 'reply') return pending.get(m.id)?.({ value: m.value, error: m.error })
    if (m.kind === 'cancel') return calls.get(m.id)?.abort()
    if (m.kind !== 'request') return
    const c = new AbortController()
    calls.set(m.id, c)
    try {
      send({ kind: 'response', id: m.id, result: await execute(m.request, c.signal) })
    } catch (e) {
      const fault = failure(e, m.request.kind === 'init' ? 'pageReady' : 'execute').fault
      if (c.signal.aborted) Object.assign(fault, { code: 'CANCELLED', stage: 'cancel' })
      send({ kind: 'response', id: m.id, fault })
    } finally {
      calls.delete(m.id)
    }
  })
  process.once('disconnect', async () => {
    for (const controller of calls.values()) controller.abort()
    transport?.close()
    await context?.catch(() => {})
    await browser?.close().catch(() => {})
    if (!windows) rmSync(resources.directory, { recursive: true, force: true })
    process.exit(0)
  })
}
