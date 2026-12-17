import { execFileSync, fork } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
import { existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isMainThread, Worker, workerData } from 'node:worker_threads'
import type { CallToolResult, Root } from '@modelcontextprotocol/sdk/types.js'
import type { Bridge, Event } from './native.js'
import type { Binding, ExecutorResources, TabHeader } from './page.js'
import { fail, type Args } from './tools.js'

// Chromium gets its own process group from Playwright. Verify the live group
// leader still belongs to this executor before killing a blocked isolated job.
function reapBlocked(workerPid: number, resources?: ExecutorResources) {
  if (!resources) return
  const { browserPid, directory } = resources
  if (dirname(directory) !== tmpdir() || !basename(directory).startsWith('aside-v3-page-' + workerPid + '-') ||
      !existsSync(join(directory, '.aside-output'))) return
  if (browserPid) {
    try {
      const identity = execFileSync('/bin/ps', ['-o', 'ppid=,pgid=', '-p', String(browserPid)], { encoding: 'utf8' }).trim()
      const [parent, group] = identity.split(/\s+/).map(Number)
      if (parent === workerPid && group === browserPid) process.kill(-browserPid, 'SIGKILL')
    } catch {}
  }
  try { rmSync(directory, { force: true, recursive: true }) } catch {}
}

class Executor {
  private process = fork(fileURLToPath(import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  private pending = new Map<string, (m: Args) => void>()
  private exited: Promise<void>
  private resources?: ExecutorResources
  owner?: PageProcess

  constructor() {
    this.exited = new Promise(resolve => {
      const exit = () => {
        for (const finish of this.pending.values()) finish({ error: 'OUTCOME_UNKNOWN' })
        resolve()
      }
      this.process.once('exit', exit)
      this.process.on('error', () => this.process.pid ? this.process.kill() : exit())
    })
    this.process.on('message', (m: Args) => {
      if (m.resources) {
        const owner = this.owner
        if (!this.resources && owner && owner.page === m.page)
          this.resources = owner.bridge ? { directory: m.resources.directory } : m.resources
      } else if (m.cdp || m.rpc) {
        const owner = this.owner
        if (owner && owner.page === m.page) void owner.forward(m)
      } else this.pending.get(m.id)?.(m)
    })
  }
  send(m: Args) {
    if (this.process.connected) this.process.send(m, () => {})
  }
  get available() {
    return this.process.connected
  }
  call<T>(name: string, args: Args): Promise<T> {
    if (!this.process.connected) fail('STALE')
    return new Promise<T>((resolve, reject) => {
      const id = randomUUID()
      this.pending.set(id, m => {
        this.pending.delete(id)
        if (m.error) reject(Object.assign(new Error(m.error), { initializationError: m.initializationError }))
        else resolve(m.result)
      })
      this.process.send({ id, name, args }, error => {
        if (error) this.pending.get(id)?.({ error: 'OUTCOME_UNKNOWN' })
      })
    })
  }
  close() {
    if (this.process.connected) this.process.disconnect()
    const deadline = setTimeout(() => {
      if (this.process.pid) reapBlocked(this.process.pid, this.resources)
      this.process.kill('SIGKILL')
    }, this.resources ? 2000 : 20000)
    deadline.unref()
    return this.exited.finally(() => clearTimeout(deadline))
  }
}

// Prepare one executor with the first task. Only fully disposed built-in v3
// sessions can return to the pool; executors that ran standard code retire.
export class PagePool {
  private idle?: Executor
  private warmed?: Promise<unknown>
  private closed = false
  warm() {
    if (this.closed) fail('STALE')
    if (!this.warmed) {
      const worker = this.idle = new Executor()
      this.warmed = worker.call('ready', {}).catch(async error => {
        if (this.idle === worker) this.idle = undefined
        this.warmed = undefined
        await worker.close()
        throw error
      })
    }
    return this.warmed
  }
  take() {
    if (this.closed) fail('STALE')
    const next = this.idle?.available ? this.idle : new Executor()
    this.idle = undefined
    return next
  }
  async put(worker: Executor) {
    if (!this.closed && !this.idle?.available && worker.available) this.idle = worker
    else await worker.close()
  }
  async close() {
    this.closed = true
    await this.idle?.close()
    this.idle = undefined
  }
}

// One executor holds exactly one live page lease. Stop and revocation run in the parent.
export class PageProcess {
  private worker: Executor
  private closing?: Promise<void>
  private inFlight = 0
  private standardUsed = false
  initializationError?: string

  constructor(
    private pool: PagePool,
    readonly page: string,
    readonly task: string,
    readonly member: string,
    readonly tabId?: number,
    readonly bridge?: Bridge,
    public openingFrom?: string,
  ) {
    this.worker = pool.take()
    this.worker.owner = this
  }
  async forward(m: Args) {
    if (this.closing || !this.bridge) return
    if (m.cdp) return this.bridge.forward(this.page, m.cdp)
    let response: Args
    try {
      if (!['check', 'action', 'complete', 'playwrightBegin', 'playwrightEnd'].includes(m.rpc)) fail('DENIED')
      const value = await this.bridge.request(m.rpc, { ...m.args, page: this.page, task: this.task })
      response = { value }
    } catch (e) { response = { error: (e as Error).message } }
    this.worker.send({ reply: m.id, page: this.page, ...response })
  }
  receive(cdp: Event['body']) {
    if (!this.closing) this.worker.send({ page: this.page, cdp })
  }
  private async call<T>(name: string, args: Args) {
    if (this.closing) fail('STALE')
    this.inFlight++
    try { return await this.worker.call<T>(name, args) }
    finally { this.inFlight-- }
  }
  async initialize(url?: string) {
    try {
      return await this.call<Args>('initialize', { url, page: this.page, task: this.task, member: this.member, tabId: this.tabId })
    } catch (e) {
      this.initializationError = (e as Args).initializationError
      throw e
    }
  }
  async run(name: string, args: Args, open: (url: string, source?: Args) => Promise<unknown>) {
    const result = await this.call<Args>(name, args)
    return result.openUrl ? open(result.openUrl, result.source) : result
  }
  headers(): Promise<TabHeader[]> {
    if (this.bridge) return this.bridge.request<Omit<TabHeader, 'id'>>('tabInfo', { page: this.page }).then(h => [{ ...h, id: this.page }])
    return this.call('headers', {})
  }
  closeLocal(id: string) {
    if (this.bridge) fail('DENIED')
    return this.call('closeLocal', { id })
  }
  raw(name: string, args: Args, roots: Root[], readOnly: boolean, selected?: string) {
    this.standardUsed = true
    return this.call<CallToolResult>('playwright', { name, args, roots, readOnly, selected })
  }
  invalidate() {
    this.closing ??= this.dispose()
  }
  private async dispose() {
    this.worker.owner = undefined
    if (!this.bridge || this.inFlight || this.standardUsed) return this.worker.close()
    try {
      await this.worker.call('dispose', {})
      await this.pool.put(this.worker)
    } catch { await this.worker.close() }
  }
  close() {
    this.invalidate()
    return this.closing!
  }
}

if (!isMainThread && workerData?.parentPid) {
  // A synchronous snippet cannot receive IPC disconnect if the stdio parent dies.
  setInterval(() => {
    if (process.ppid !== workerData.parentPid) {
      reapBlocked(process.pid, workerData.resources)
      process.kill(process.pid, 'SIGKILL')
    }
  }, 500)
} else if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  const { Binding, reapOutputs } = await import('./page.js')
  reapOutputs()
  let binding: Binding | undefined
  let starting: Promise<unknown> | undefined
  const parentPid = process.ppid
  let watchdog: Worker | undefined
  const pending = new Map<string, (m: Args) => void>()
  const send = (message: Args) => {
    if (process.connected) process.send!(message, () => {})
  }
  const bridgeFor = (page: string): Bridge => ({
    forward: (_page, cdp) => send({ cdp, page }),
    close() {},
    request<T>(rpc: string, args: Args) {
      if (!process.connected) fail('STALE')
      const id = randomUUID()
      return new Promise<T>((resolve, reject) => {
        pending.set(id, m => {
          pending.delete(id)
          if (m.error) reject(new Error(m.error))
          else resolve(m.value)
        })
        send({ rpc, id, args, page })
      })
    },
  })
  async function dispose() {
    binding?.invalidate()
    await starting?.catch(() => {})
    await binding?.close()
    starting = binding = undefined
  }
  process.once('disconnect', async () => {
    for (const finish of pending.values()) finish({ error: 'STALE' })
    await dispose()
    process.exit(0)
  })
  process.on('message', async (m: Args) => {
    if (m.reply) return pending.get(m.reply)?.(m)
    if (m.cdp) return binding?.page === m.page && binding?.receive(m.cdp)
    const { id, name, args } = m
    try {
      let result
      if (name === 'ready') result = true
      else if (name === 'dispose') result = await dispose()
      else if (name === 'initialize') {
        if (binding) fail('BUSY')
        binding = new Binding(args.page, args.task, args.member, args.tabId, args.tabId === undefined ? undefined : bridgeFor(args.page))
        result = await (starting = binding.initialize(args.url))
      } else if (name === 'headers') result = await binding!.headers()
      else if (name === 'closeLocal') result = await binding!.closeLocal(args.id)
      else if (name === 'playwright') {
        if (args.name === 'browser_run_code_unsafe' && !watchdog) {
          const resources = await binding!.executorResources()
          send({ page: binding!.page, resources })
          watchdog = new Worker(new URL(import.meta.url), { workerData: { parentPid, resources } })
          watchdog.unref()
        }
        result = await binding!.raw(args.name, args.args, args.roots, args.readOnly, args.selected)
      }
      else result = await binding!.run(name, args, async (openUrl, source) => ({ openUrl, source }))
      send({ id, result })
    } catch (e) {
      const error = e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'TOOL_FAILED'
      send({ id, error, initializationError: binding?.initializationError })
    }
  })
}
