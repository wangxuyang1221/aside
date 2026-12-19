// Process supervisor for Aside 0.6.0-alpha executors.
// Hosts either a per-task isolated Chromium worker (multiple contexts & pages)
// or a per-tab daily root CDP adapter, preserving Windows containment & lease cleanup.

import { execFileSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AsideError, errorCode, fail, token, type Fault } from './errors.js'
import type { Bridge, Event } from './native.js'
import type {
  ActionReply,
  ArtifactData,
  Control,
  ControlReply,
  PageCall,
  PageMode,
  PageSettings,
  PageEngine,
} from './page.js'
import type { Policy } from './policy.js'
import { home, launcher, recoverExecutors, win, windows } from './platform/windows.js'
import type { EventInfo, PresetConfig } from './tools.js'

export type Resources = { directory: string; browserPid?: number }

export type ContextSelector = { fresh: true } | { same: string } | { name: string }

export type PageState = ReturnType<PageEngine['status']> & {
  opener?: string
  originOp?: string
  originKey?: string
  reason?: string
  popup?: boolean
}

export type InitResult = {
  view: string
  document: string
  title: string
  url: string
  context: string
}

export type DownloadInfo = {
  id: string
  item: string
  url: string
  suggestedFilename: string
  state: 'in_progress' | 'completed' | 'failed' | 'canceled'
  path?: string
  bytes?: number
  error?: string
}

export type WireArtifactData = {
  dataBase64: string
  mime: string
  sha256: string
  extension?: string
  ariaYaml?: string
}

export type WireActionReply = Omit<ActionReply, 'artifactData'> & {
  wireArtifact?: WireArtifactData
}

export type Request =
  | { kind: 'prepare' }
  | { kind: 'dispose' }
  | {
      kind: 'init'
      tab: string
      url: string
      mode?: PageMode
      document?: string
      tabId?: number
      popup?: string
      confidential: boolean
      context?: ContextSelector
      preset?: PresetConfig
      roots?: string[]
      policy?: Pick<Policy, 'replace' | 'settings'>
      profile?: string
    }
  | { kind: 'status' }
  | { kind: 'commitInspect'; tab: string; stage: string }
  | { kind: 'discardInspect'; tab: string; stage?: string; page?: string }
  | { kind: 'close'; tab: string; keepPage?: boolean }
  | { kind: 'run'; tab: string; call: PageCall; settings: PageSettings }
  | { kind: 'download'; downloadId: string; timeoutMs?: number }

type Incoming =
  | { kind: 'boot'; birth: string }
  | { kind: 'ready' }
  | { kind: 'response'; id: string; result: unknown; fault?: Fault }
  | { kind: 'fenced'; id: string }
  | { kind: 'signal'; resources: Resources }
  | { kind: 'cdp'; tab: string; body: object }
  | { kind: 'event'; tab: string; event: EventInfo }
  | { kind: 'control'; id: string; tab: string; request: Control }

export function reapBlocked(workerPid: number, resources?: Resources): void {
  if (!resources) return
  const { browserPid, directory } = resources
  if (
    dirname(directory) !== tmpdir() ||
    !basename(directory).startsWith('aside-v4-page-' + workerPid + '-') ||
    !existsSync(join(directory, '.aside-output'))
  ) {
    return
  }
  if (browserPid) {
    try {
      const info = execFileSync('/bin/ps', ['-o', 'ppid=,pgid=', '-p', String(browserPid)], {
        encoding: 'utf8',
      }).trim()
      const [parent, group] = info.split(/\s+/).map(Number)
      if (parent === workerPid && group === browserPid) process.kill(-browserPid, 'SIGKILL')
    } catch {}
  }
  try {
    rmSync(directory, { force: true, recursive: true })
  } catch {}
}

function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    'HOME',
    'TMPDIR',
    'PATH',
    'LANG',
    'LC_ALL',
    'ASIDE_CHROMIUM_EXECUTABLE',
    'PLAYWRIGHT_BROWSERS_PATH',
    'SystemRoot',
    ...(windows
      ? [
          'USERPROFILE',
          'LOCALAPPDATA',
          'APPDATA',
          'WINDIR',
          'PROGRAMFILES',
          'PROGRAMFILES(X86)',
          'PROGRAMDATA',
          'COMSPEC',
          'PATHEXT',
        ]
      : []),
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function startExecutor() {
  if (windows) {
    win().home(home, true)
    recoverExecutors(true)
  }
  const entry = windows ? './platform/bootstrap.js' : './executor.js'
  return fork(fileURLToPath(new URL(entry, import.meta.url)), [], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    ...(windows ? { windowsHide: true } : {}),
    env: minimalEnv(),
  })
}

function decodeWireReply(raw: WireActionReply): ActionReply {
  if (!raw || typeof raw !== 'object') return { data: {} }
  const { wireArtifact, ...rest } = raw
  let artifactData: ArtifactData | undefined
  if (wireArtifact) {
    artifactData = {
      data: Buffer.from(wireArtifact.dataBase64, 'base64'),
      mime: wireArtifact.mime,
      sha256: wireArtifact.sha256,
      ...(wireArtifact.extension ? { extension: wireArtifact.extension } : {}),
      ...(wireArtifact.ariaYaml ? { ariaYaml: wireArtifact.ariaYaml } : {}),
    }
  }
  return { ...rest, ...(artifactData ? { artifactData } : {}) }
}

function callUsesGrant(call: PageCall): boolean {
  if (call.name === 'go') {
    const to = call.args.to
    return typeof to === 'object' && to !== null && 'grant' in to
  }
  if (call.name === 'fill') {
    const list = Array.isArray(call.args.fields)
      ? (call.args.fields as Array<{ value?: unknown }>)
      : [{ value: call.args.value }]
    return list.some((f) => typeof f.value === 'object' && f.value !== null && 'grant' in f.value)
  }
  return false
}

// One process per acquired daily tab OR one process per isolated task (hosting
// one Chromium Browser with multiple BrowserContexts & Pages). The parent owns
// the browser kill deadline even when an authorized snippet blocks the event loop.
export class PageProcess {
  private child = startExecutor()
  private job?: object
  private directory?: string
  private starting: object[] | undefined = windows ? [] : undefined
  private monitor?: NodeJS.Timeout
  private pending = new Map<string, (answer: Extract<Incoming, { kind: 'response' }>) => void>()
  private fenceWaiters = new Map<string, () => void>()
  private controls = new Map<string, (request: Control) => Promise<ControlReply>>()
  private resources?: Resources
  private closing?: Promise<void>
  private runningLocal = 0
  private exited: Promise<void>
  private dailyPage?: string
  private dailyItem?: string
  private isolatedTabs = new Set<string>()
  private bridge?: Bridge
  private lost?: () => void
  private eventHandler?: (tab: string, event: EventInfo) => void
  private reusable = true

  constructor() {
    this.exited = new Promise((resolve) => {
      const exit = async () => {
        clearInterval(this.monitor)
        if (this.job) win().stop(this.job)
        for (const [id, receive] of this.pending) {
          receive({
            kind: 'response',
            id,
            result: null,
            fault: {
              ok: false,
              code: 'CRASHED',
              effect: 'unknown',
              stage: 'executor',
              next: 'outcome',
            },
          })
        }
        for (const resolveFence of this.fenceWaiters.values()) resolveFence()
        this.fenceWaiters.clear()
        if (!this.closing) this.lost?.()
        if (this.job) {
          await this.finishCleanup(this.job)
        }
        resolve()
      }
      this.child.once('exit', exit)
      this.child.once('error', () => (this.child.pid ? this.child.kill() : exit()))
    })

    this.child.on('message', (m: Incoming) => {
      if (m.kind === 'boot') {
        if (!windows || this.job || this.closing || !this.child.pid) return
        const directory = join(home, 'aside-v4-page-' + this.child.pid + '-' + randomUUID())
        try {
          this.job = win().contain(this.child.pid, m.birth, launcher, directory)
          this.directory = directory
          this.monitor = setInterval(() => {
            if (this.job && win().status(this.job) !== -1) win().stop(this.job)
          }, 250)
          this.child.send({ directory }, () => {})
        } catch {
          this.child.kill()
        }
        return
      }
      if (m.kind === 'ready') {
        if (!this.job || !this.starting || this.closing) return
        const queued = this.starting
        this.starting = undefined
        for (const packet of queued) this.send(packet)
        return
      }
      if (m.kind === 'response') return this.pending.get(m.id)?.(m)
      if (m.kind === 'fenced') {
        const w = this.fenceWaiters.get(m.id)
        if (w) {
          this.fenceWaiters.delete(m.id)
          w()
        }
        return
      }
      if (m.kind === 'signal') {
        this.resources = m.resources
        return
      }
      if (this.closing) return
      if (m.kind === 'cdp') {
        if (this.bridge && this.dailyPage && (m.tab === this.dailyItem || m.tab === this.dailyPage)) {
          this.bridge.forward(this.dailyPage, m.body)
        }
        return
      }
      if (m.kind === 'event') {
        this.eventHandler?.(m.tab, m.event)
        return
      }
      if (m.kind === 'control') {
        const control = this.controls.get(m.tab)
        if (!control) return this.send({ kind: 'reply', id: m.id, error: 'DENIED' })
        void control(m.request).then(
          (reply) => this.send({ kind: 'reply', id: m.id, reply }),
          (e) => this.send({ kind: 'reply', id: m.id, error: errorCode(e) }),
        )
      }
    })
  }

  private async finishCleanup(job: object): Promise<void> {
    const deadline = Date.now() + 8000
    // The independent helper still owns cleanup after a stdio disconnect.
    // Waiting for its exit must not keep an otherwise idle MCP process alive.
    while (win().status(job) === -1 && Date.now() < deadline) await delay(25, undefined, { ref: false })
    if (win().status(job) === 0 || !this.directory) return
    console.error('Executor cleanup helper failed. Checking the owned directory.')
    // On helper loss the worker may exit before the last Chromium file closes.
    // Each retry checks the process identities, volume and directory ID anew.
    do {
      try {
        win().recoverLease(this.directory)
        if (!existsSync(this.directory)) return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EBUSY') break
      }
      await delay(40)
    } while (Date.now() < deadline)
    console.error('Cannot verify cleanup. Check ASIDE_HOME before continuing.')
  }

  prepare(): Promise<void> {
    return this.call({ kind: 'prepare' })
  }

  bind(bridge: Bridge, tab: string, lost: () => void): this {
    this.bridge = bridge
    this.dailyPage = tab
    this.dailyItem = undefined
    this.lost = lost
    return this
  }

  async reset(): Promise<boolean> {
    if (this.pending.size || this.closing || !this.reusable || !this.bridge) return false
    this.bridge = undefined
    this.dailyPage = undefined
    this.dailyItem = undefined
    this.isolatedTabs.clear()
    this.lost = undefined
    this.eventHandler = undefined
    return this.call({ kind: 'dispose' }).then(
      () => true,
      () => false,
    )
  }

  private send(m: object): void {
    if (this.starting) this.starting.push(m)
    else if (this.child.connected) this.child.send(m, () => {})
  }

  receive(body: Event['body']): void {
    this.send({ kind: 'cdp', body })
  }

  private call<T>(request: Request, signal?: AbortSignal): Promise<T> {
    if (this.closing || !this.child.connected) fail('STALE_REF', 'executor')
    const id = token('rpc')
    return new Promise<T>((resolve, reject) => {
      const cancel = () => this.send({ kind: 'cancel', id })
      this.pending.set(id, (m) => {
        signal?.removeEventListener('abort', cancel)
        this.pending.delete(id)
        if (m.fault) reject(new AsideError(m.fault))
        else resolve(m.result as T)
      })
      this.send({ kind: 'request', id, request })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
  }

  init(options: Omit<Extract<Request, { kind: 'init' }>, 'kind'>): Promise<InitResult> {
    if (options.confidential) this.reusable = false
    if (options.tabId !== undefined) this.dailyItem = options.tab
    else this.isolatedTabs.add(options.tab)
    return this.call<InitResult>({ kind: 'init', ...options }).catch((e) => {
      if (options.tabId === undefined) this.isolatedTabs.delete(options.tab)
      throw e
    })
  }

  commitInspect(tab: string, stage: string): Promise<void> {
    return this.call({ kind: 'commitInspect', tab, stage })
  }

  discardInspect(tab: string, stage?: string, page?: string): Promise<void> {
    return this.call({ kind: 'discardInspect', tab, stage, page })
  }

  status(): Promise<PageState[]> {
    return this.call<PageState[]>({ kind: 'status' })
  }

  getDownload(downloadId: string, timeoutMs?: number): Promise<DownloadInfo> {
    return this.call<DownloadInfo>({ kind: 'download', downloadId, timeoutMs })
  }

  // High-priority out-of-band stop fence: interrupts in-flight operations
  // immediately without waiting behind queued commands.
  // Returns true when acknowledged by executor, false on timeout or closed channel.
  async fenceStop(item?: string): Promise<boolean> {
    if (this.closing || !this.child.connected) return false
    const id = token('fence')
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.fenceWaiters.delete(id)
        resolve(false)
      }, 800)
      this.fenceWaiters.set(id, () => {
        clearTimeout(timer)
        resolve(true)
      })
      this.send({ kind: 'fenceStop', id, ...(item ? { item } : {}) })
    })
  }

  async release(tab: string, keepPage = false): Promise<void> {
    // Only force-close on timeout when no sibling isolated tabs remain in this process.
    const canKillProcessOnTimeout = this.isolatedTabs.size <= 1
    const timer = setTimeout(() => {
      if (canKillProcessOnTimeout) void this.close()
    }, 1500)
    try {
      await this.call({ kind: 'close', tab, keepPage })
    } finally {
      this.isolatedTabs.delete(tab)
      clearTimeout(timer)
    }
  }

  onLost(lost: () => void): void {
    this.lost = lost
  }

  onEvent(handler: (tab: string, event: EventInfo) => void): void {
    this.eventHandler = handler
  }

  async run(
    tab: string,
    call: PageCall,
    settings: PageSettings,
    signal: AbortSignal,
    control: (r: Control) => Promise<ControlReply>,
  ): Promise<ActionReply> {
    if (this.controls.has(tab)) fail('BUSY', 'executor', 'none', 'wait')
    if (call.name === 'run_local' || callUsesGrant(call)) {
      this.reusable = false
    }
    this.controls.set(tab, control)
    if (call.name === 'run_local') this.runningLocal++
    try {
      const wire = await this.call<WireActionReply>({ kind: 'run', tab, call, settings }, signal)
      return decodeWireReply(wire)
    } finally {
      if (call.name === 'run_local') this.runningLocal--
      this.controls.delete(tab)
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.shutdown())
  }

  private async shutdown(): Promise<void> {
    if (this.child.connected) this.child.disconnect()
    // With stdin closed, the job and its independent helper can finish
    // teardown even when a Chromium process is slow to release its files.
    if (this.job && win().status(this.job) === -1) {
      this.child.unref()
      this.monitor?.unref()
    }
    if (this.job && this.runningLocal) win().stop(this.job)
    const timer = setTimeout(() => {
      if (this.job) return win().stop(this.job)
      if (this.child.pid) reapBlocked(this.child.pid, this.resources)
      this.child.kill('SIGKILL')
    }, 1600)
    if (windows) timer.unref()
    try {
      await this.exited
    } finally {
      clearTimeout(timer)
    }
  }
}

// Retain at most one empty executor per MCP connection. The browser connection
// is torn down before reuse. Executors that saw a grant or a local script retire.
export class DailyPool {
  private idle?: Promise<PageProcess>
  private closed = false

  prepare(): Promise<PageProcess> | undefined {
    if (!this.idle && !this.closed) {
      const worker = new PageProcess()
      this.idle = worker.prepare().then(
        () => worker,
        async (e) => {
          this.idle = undefined
          await worker.close()
          throw e
        },
      )
    }
    return this.idle
  }

  async take(): Promise<PageProcess> {
    if (this.closed) fail('STOPPED', 'reserve', 'none', 'stop')
    const available = this.idle
    this.idle = undefined
    return available ?? new PageProcess()
  }

  async release(w: PageProcess): Promise<void> {
    if (!this.closed && !this.idle && (await w.reset()) && !this.closed && !this.idle) {
      this.idle = Promise.resolve(w)
    } else {
      await w.close()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const p = this.idle
    this.idle = undefined
    await p?.then(
      (w) => w.close(),
      () => {},
    )
  }
}
