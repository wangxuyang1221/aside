import { execFileSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { basename, dirname, join } from 'node:path'
import { existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Failure, fail, token, errorCode, type Fault } from './errors.js'
import type { Bridge, Event } from './native.js'
import type { ActionReply, Control, PageCall, Settings, Engine } from './page.js'
import { home, launcher, recoverExecutors, win, windows } from './platform/windows.js'

export type Resources = { directory: string; browserPid?: number }
export type PageState = ReturnType<Engine['status']> & { opener?: string; originOp?: string }
export type Request =
  | { kind: 'prepare' }
  | { kind: 'dispose' }
  | {
      kind: 'init'
      tab: string
      url: string
      document?: string
      tabId?: number
      popup?: string
      confidential: boolean
    }
  | { kind: 'status' }
  | { kind: 'close'; tab: string }
  | { kind: 'run'; tab: string; call: PageCall; settings: Settings }
type Incoming =
  | { kind: 'boot'; birth: string }
  | { kind: 'ready' }
  | { kind: 'response'; id: string; result: unknown; fault?: Fault }
  | { kind: 'signal'; resources: Resources }
  | { kind: 'cdp'; tab: string; body: object }
  | { kind: 'control'; id: string; tab: string; request: Control }
export function reapBlocked(workerPid: number, resources?: Resources) {
  if (!resources) return
  const { browserPid, directory } = resources
  if (
    dirname(directory) !== tmpdir() ||
    !basename(directory).startsWith('aside-v4-page-' + workerPid + '-') ||
    !existsSync(join(directory, '.aside-output'))
  )
    return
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

function minimalEnv() {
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
    ...(windows ? ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'WINDIR', 'PROGRAMFILES',
      'PROGRAMFILES(X86)', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT'] : []),
  ])
    if (process.env[key]) env[key] = process.env[key]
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
// One process per acquired daily tab or isolated browser context. The parent owns
// the browser kill deadline even when an authorized snippet blocks the event loop.
export class PageProcess {
  private child = startExecutor()
  private job?: object
  private directory?: string
  private starting: object[] | undefined = windows ? [] : undefined
  private monitor?: NodeJS.Timeout
  private pending = new Map<string, (answer: Extract<Incoming, { kind: 'response' }>) => void>()
  private controls = new Map<string, (request: Control) => Promise<string>>()
  private resources?: Resources
  private closing?: Promise<void>
  private runningLocal = 0
  private exited: Promise<void>
  private dailyTab?: string
  private bridge?: Bridge
  private lost?: () => void
  private reusable = true
  constructor() {
    this.exited = new Promise((resolve) => {
      const exit = async () => {
        clearInterval(this.monitor)
        if (this.job) win().stop(this.job)
        for (const [id, receive] of this.pending)
          receive({
            kind: 'response',
            id,
            result: null,
            fault: { code: 'OUTCOME_UNKNOWN', effect: 'unknown', stage: 'executor' },
          })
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
      if (m.kind === 'signal') {
        this.resources = m.resources
        return
      }
      if (this.closing) return
      if (m.kind === 'cdp') {
        if (this.bridge && m.tab === this.dailyTab) this.bridge.forward(m.tab, m.body)
        return
      }
      const control = this.controls.get(m.tab)
      if (!control) return this.send({ kind: 'reply', id: m.id, error: 'DENIED' })
      void control(m.request).then(
        (value) => this.send({ kind: 'reply', id: m.id, value }),
        (e) => this.send({ kind: 'reply', id: m.id, error: errorCode(e) }),
      )
    })
  }
  private async finishCleanup(job: object) {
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
  prepare() {
    return this.call({ kind: 'prepare' })
  }
  bind(bridge: Bridge, tab: string, lost: () => void) {
    this.bridge = bridge
    this.dailyTab = tab
    this.lost = lost
    return this
  }
  async reset() {
    if (this.pending.size || this.closing || !this.reusable || !this.bridge) return false
    this.bridge = undefined
    this.dailyTab = undefined
    this.lost = undefined
    return this.call({ kind: 'dispose' }).then(
      () => true,
      () => false,
    )
  }
  private send(m: object) {
    if (this.starting) this.starting.push(m)
    else if (this.child.connected) this.child.send(m, () => {})
  }
  receive(body: Event['body']) {
    this.send({ kind: 'cdp', body })
  }
  private call<T>(request: Request, signal?: AbortSignal) {
    if (this.closing || !this.child.connected) fail('STALE_REF', 'executor')
    const id = token('rpc')
    return new Promise<T>((resolve, reject) => {
      const cancel = () => this.send({ kind: 'cancel', id })
      this.pending.set(id, (m) => {
        signal?.removeEventListener('abort', cancel)
        this.pending.delete(id)
        if (m.fault) reject(new Failure(m.fault))
        else resolve(m.result as T)
      })
      this.send({ kind: 'request', id, request })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
  }
  init(options: Omit<Extract<Request, { kind: 'init' }>, 'kind'>) {
    if (options.confidential) this.reusable = false
    return this.call<Awaited<ReturnType<Engine['initial']>>>({ kind: 'init', ...options })
  }
  status() {
    return this.call<PageState[]>({ kind: 'status' })
  }
  async release(tab: string) {
    // A synchronous local script can starve sibling messages in this context.
    const timer = setTimeout(() => void this.close(), 1000)
    try {
      await this.call({ kind: 'close', tab })
    } finally {
      clearTimeout(timer)
    }
  }
  onLost(lost: () => void) {
    this.lost = lost
  }
  async run(
    tab: string,
    call: PageCall,
    settings: Settings,
    signal: AbortSignal,
    control: (r: Control) => Promise<string>,
  ) {
    if (this.controls.has(tab)) fail('BUSY', 'executor')
    if (
      call.name === 'run_local' ||
      (call.name === 'navigate' && call.args.to.kind === 'grant') ||
      (call.name === 'fill' && call.args.fields.some((f) => f.value.kind === 'grant'))
    )
      this.reusable = false
    this.controls.set(tab, control)
    if (call.name === 'run_local') this.runningLocal++
    try {
      return await this.call<ActionReply>({ kind: 'run', tab, call, settings }, signal)
    } finally {
      if (call.name === 'run_local') this.runningLocal--
      this.controls.delete(tab)
    }
  }
  close() {
    return (this.closing ??= this.shutdown())
  }
  private async shutdown() {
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
  prepare() {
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
  async take() {
    if (this.closed) fail('TASK_ENDED')
    const available = this.idle
    this.idle = undefined
    return available ?? new PageProcess()
  }
  async release(w: PageProcess) {
    if (!this.closed && !this.idle && (await w.reset()) && !this.closed && !this.idle)
      this.idle = Promise.resolve(w)
    else await w.close()
  }
  async close() {
    this.closed = true
    const p = this.idle
    this.idle = undefined
    await p?.then(
      (w) => w.close(),
      () => {},
    )
  }
}
