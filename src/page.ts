import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type ConnectOverCDPTransport,
} from 'playwright-core'
import { createConnection } from '@playwright/mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { type CallToolResult, type Root } from '@modelcontextprotocol/sdk/types.js'
import type { Bridge, Event } from './native.js'
import { upstreamConnection } from './upstream.js'

import { fail, ordinary, type Args } from './tools.js'
import { setTimeout as delay } from 'node:timers/promises'

type Observation = {
  location: { url: string; title: string; documentId?: string }
  generation: string
  popups: number[]
  stale?: boolean
}
type Reference = { ref: string; link?: string; linkIndex?: number; name?: string }
export type ExecutorResources = { directory: string; browserPid?: number }
export type TabHeader = { id: string; title: string; url: string; context?: string }
type Node = {
  role: string
  name?: string
  text?: string
  children?: (Node | string)[]
  ref?: string
  url?: string
  baseURI?: string
}

function hasRole(tree: (Node | string)[], role: string): boolean {
  return tree.some(
    (node) =>
      typeof node !== 'string' && (node.role === role || (node.children && hasRole(node.children, role))),
  )
}

function linksIn(tree: (Node | string)[], links: Node[] = []): Node[] {
  for (const node of tree) {
    if (typeof node === 'string') continue
    if (node.role === 'link' && node.ref) links.push(node)
    if (node.children) linksIn(node.children, links)
  }
  return links
}

// A navigation can create paused child targets before the triggering click
// resolves. Let Playwright initialize and resume them independently of input.
const sessionSetup = new Set([
  'Page.enable',
  'Page.getFrameTree',
  'Page.setLifecycleEventsEnabled',
  'Page.createIsolatedWorld',
  'Page.setInterceptFileChooserDialog',
  'Runtime.enable',
  'Runtime.releaseObject',
  'Runtime.runIfWaitingForDebugger',
  'Target.setAutoAttach',
  'Inspector.enable',
  'Log.enable',
  'Network.enable',
  'DOM.getFrameOwner',
])

// Playwright may write console errors even with automatic snapshots disabled.
// Only reap private directories marked by this version after the owner exited.
export function reapOutputs() {
  for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
    const match = /^aside-v[23]-page-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(entry.name)
    if (!match || !entry.isDirectory()) continue
    const path = join(tmpdir(), entry.name)
    try {
      if (lstatSync(path).uid !== process.getuid?.() || !lstatSync(join(path, '.aside-output')).isFile())
        continue
      process.kill(Number(match[1]), 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') rmSync(path, { recursive: true, force: true })
    }
  }
}

// A page owns the entire lifetime of one upstream MCP connection. The upstream
// "current tab" is never used to select among different borrowed documents.
export class Binding {
  private browser?: Browser
  private tab?: Page
  private context?: BrowserContext
  private inner?: Awaited<ReturnType<typeof createConnection>>
  private client?: Client
  private standard?: Awaited<ReturnType<typeof upstreamConnection>>
  private localTabs = new Map<string, { page: Page; context?: string; title?: string }>()
  private contexts = new Set<BrowserContext>()
  private selectedTab?: string
  private output?: string
  private transport?: ConnectOverCDPTransport
  private target?: string
  private initError = false
  initializationError?: string
  private ready = false
  private revision?: string
  private refs = new Map<string, Reference>()
  private observation?: Observation
  private action?: string
  private bootstrap = new Set<string>()
  private localEpoch = 0
  private uncertain = false
  private dialogPending = false
  private queue = Promise.resolve()
  private closing?: Promise<void>
  private interrupted = new AbortController()

  constructor(
    readonly page: string,
    readonly task: string,
    readonly member: string,
    readonly tabId?: number,
    readonly bridge?: Bridge,
  ) {}

  invalidate() {
    this.initError = true
    this.interrupted.abort()
    this.transport?.close()
    if (!this.bridge) void this.browser?.close().catch(() => {})
  }

  receive(message: Event['body']) {
    if (!this.transport || this.closing) return
    if (message.method === 'Page.javascriptDialogOpening') this.dialogPending = true
    if (message.method === 'Page.javascriptDialogClosed') this.dialogPending = false
    if (message.error && !this.ready) {
      this.initError = true
      if (/^[A-Z_]+$/.test(message.error.message)) this.initializationError ??= message.error.message
    }
    if (message.method === 'Target.attachedToTarget' && !message.sessionId) {
      const info = message.params.targetInfo
      if (this.target || info.type !== 'page' || info.tabId !== this.tabId) {
        this.initError = true
        return
      }
      this.target = info.targetId
    }
    setImmediate(() => {
      if (!this.closing) this.transport?.onmessage?.(message)
    })
  }

  async initialize(url?: string) {
    this.output = mkdtempSync(join(tmpdir(), 'aside-v3-page-' + process.pid + '-'))
    writeFileSync(join(this.output, '.aside-output'), '', { flag: 'wx', mode: 0o600 })
    if (this.bridge) {
      const bridge = this.bridge
      let closed = false
      this.transport = {
        send: (body) => {
          if (closed) return
          // Playwright initializes its utility world on navigation, sometimes
          // while the previous click is still settling. Recognize only the exact
          // bootstrap scripts observed before the first user action.
          const { method, params } = body as {
            method: string
            params?: { expression?: string; source?: string }
          }
          const script =
            method === 'Runtime.evaluate'
              ? params?.expression
              : method === 'Page.addScriptToEvaluateOnNewDocument'
                ? params?.source
                : undefined
          if (!this.ready && script) this.bootstrap.add(script)
          const setup = sessionSetup.has(method) || (script !== undefined && this.bootstrap.has(script))
          bridge.forward(this.page, { ...body, action: setup ? undefined : this.action })
        },
        close() {
          if (!closed) {
            closed = true
            this.onclose?.()
          }
        },
      }
      this.browser = await chromium.connectOverCDP(this.transport, { noDefaults: true, timeout: 5000 })
      if (this.browser.contexts().length !== 1 || !this.target) fail('INIT_FAILED')
      this.context = this.browser.contexts()[0]
      this.tab = this.context.pages()[0]
    } else {
      // Chromium's generated profile and artifacts belong to this executor.
      const previous = process.env.TMPDIR
      process.env.TMPDIR = this.output
      try {
        this.browser = await chromium.launch({
          headless: true, executablePath: process.env.ASIDE_CHROMIUM_EXECUTABLE, timeout: 15000,
        })
      } finally {
        if (previous === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = previous
      }
      if (this.initError) {
        await this.browser.close()
        fail('STALE')
      }
      this.context = await this.browser.newContext()
      if (this.initError) fail('STALE')
      this.tab = await this.context.newPage()
      if (this.initError) fail('STALE')
      await this.tab.goto(url!, { waitUntil: 'domcontentloaded', timeout: 15000 })
      this.trackContext(this.context)
    }
    await this.validate()
    for (const event of ['framenavigated', 'frameattached', 'framedetached'] as const)
      this.tab.on(event as 'framenavigated', () => {
        this.localEpoch++
        this.revision = undefined
      })
    this.inner = await createConnection(
      {
        browser: { isolated: false },
        webmcp: false,
        snapshot: { mode: 'none' },
        saveSession: false,
        codegen: 'none',
        outputDir: this.output,
        console: { level: 'error' },
        timeouts: { action: 5000 },
      },
      async () => this.context!,
    )
    const [server, client] = InMemoryTransport.createLinkedPair()
    this.client = new Client({ name: 'aside-page', version: '0.4.0' })
    await this.inner.connect(server)
    await this.client.connect(client)
    // A failed CDP initialization can still yield a Page object.
    await this.invoke('browser_snapshot', { depth: 4 })
    const state = await this.validate()
    this.ready = true
    return state.location
  }

  private async validate(): Promise<Observation> {
    if (
      this.closing ||
      this.initError ||
      !this.tab ||
      this.tab.isClosed() ||
      !this.context?.pages().includes(this.tab) ||
      (this.bridge && this.context.pages().length !== 1)
    )
      fail('STALE')
    const state = this.bridge
      ? await this.bridge.request<Observation>('check', { page: this.page })
      : {
          location: { url: this.tab.url(), title: await this.tab.title() },
          generation: String(this.localEpoch),
          popups: [],
        }
    if (this.closing || this.initError) fail('STALE')
    return state
  }
  private async invoke(name: string, args: object) {
    if (!this.bridge && this.context!.pages().length > 1) {
      await this.client!.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: this.context!.pages().indexOf(this.tab!) } })
    }
    const r = await this.client!.callTool({ name, arguments: { ...args } }, undefined, { timeout: 8000 })
    if (r.isError || !Array.isArray(r.content)) fail('UPSTREAM_ERROR')
  }
  private async snapshot() {
    this.refs.clear()
    this.revision = undefined
    const before = await this.validate()
    const tree = (await this.tab!.ariaSnapshotJSON({ mode: 'ai', timeout: 5000 })) as (Node | string)[]
    const seen = await this.validate()
    if (before.generation !== seen.generation || seen.location.url !== this.tab!.url()) fail('STALE_REF')
    const lines: string[] = [],
      gaps: string[] = []
    let linkIndex = 0
    const render = (node: Node | string, depth: number) => {
      const indent = '  '.repeat(depth)
      if (typeof node === 'string') {
        lines.push(indent + node)
        return
      }
      let line = indent + '- ' + node.role + (node.name ? ' ' + JSON.stringify(node.name) : '')
      if (node.role === 'iframe' && !node.children?.length) gaps.push('FRAME_UNAVAILABLE')
      if (node.ref) {
        const ref = node.ref
        delete node.ref
        if (/^(f\d+)?e\d+$/.test(ref)) {
          const token = randomUUID()
          this.refs.set(token, node.role === 'link'
            ? { ref, link: node.url, name: node.name, linkIndex: linkIndex++ }
            : { ref })
          node.ref = token
          line += ' [ref=' + token + ']'
        }
      }
      lines.push(line + (node.text ? ': ' + node.text : ''))
      for (const child of node.children || []) render(child, depth + 1)
    }
    for (const node of tree) render(node, 0)
    this.observation = seen
    this.revision = randomUUID()
    return {
      revision: this.revision,
      tree,
      snapshot: lines.join('\n'),
      location: seen.location,
      gaps,
      popups: seen.popups,
    }
  }
  private async wait(args: Args) {
    const end = Date.now() + (args.timeout ?? 5000)
    const e = args.expect
    do {
      try {
        const result = await this.snapshot()
        const u = new URL(result.location.url)
        if (
          (!e.text || result.snapshot.includes(e.text)) &&
          (!e.host || e.host === u.host) &&
          (!e.path || u.pathname === e.path) &&
          (!e.url || u.href === e.url) &&
          (!e.role || hasRole(result.tree, e.role))
        )
          return result
      } catch (error) {
        if (!(error instanceof Error) || !['STALE_REF', 'NOT_READY'].includes(error.message)) throw error
      }
      await delay(100)
    } while (Date.now() < end)
    fail('WAIT_TIMEOUT')
  }
  run(name: string, args: Args, open: (url: string, source?: Args) => Promise<unknown>) {
    return this.enqueue(() => this.perform(name, args, open))
  }
  private enqueue<T>(work: () => Promise<T>) {
    const result = this.queue.then(work)
    this.queue = result.then(
      () => {},
      () => {},
    )
    return result
  }
  private trackContext(context: BrowserContext, name?: string) {
    if (this.contexts.has(context)) return
    this.contexts.add(context)
    const track = (page: Page) => {
      const id = page === this.tab ? this.page : randomUUID()
      this.localTabs.set(id, { page, context: name })
      this.selectedTab ??= id
      page.once('close', () => {
        const position = [...this.localTabs.keys()].indexOf(id)
        this.localTabs.delete(id)
        if (this.selectedTab === id) this.selectedTab = [...this.localTabs.keys()][Math.min(position, this.localTabs.size - 1)]
      })
    }
    for (const page of context.pages()) track(page)
    context.on('page', track)
  }
  async headers(): Promise<TabHeader[]> {
    return Promise.all([...this.localTabs].map(async ([id, row]) => {
      // A JavaScript dialog can hold title() indefinitely. Selection and close
      // must still work for another tab in the same isolated context.
      const timer = new AbortController()
      try {
        const title = await Promise.race([
          row.page.title().catch(() => undefined),
          delay(250, undefined, { signal: timer.signal }),
        ])
        if (title !== undefined) row.title = title
        return { id, url: row.page.url(), title: row.title ?? '', context: row.context }
      } finally { timer.abort() }
    }))
  }
  async executorResources(): Promise<ExecutorResources> {
    const directory = this.output!
    if (this.bridge) return { directory }
    const cdp = await this.browser!.newBrowserCDPSession()
    try {
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
      const browserPid = processInfo.find(p => p.type === 'browser')?.id
      if (!browserPid) fail('INIT_FAILED')
      return { directory, browserPid }
    } finally { await cdp.detach() }
  }
  async closeLocal(id: string) {
    const tab = this.localTabs.get(id)
    if (this.bridge || !tab) fail('STALE')
    await tab.page.close()
  }
  raw(name: string, args: Args, roots: Root[], readOnly: boolean, selected?: string) {
    return this.enqueue(async () => {
      if (this.initError || this.closing) fail('STALE')
      if (this.bridge && selected && selected !== this.page) fail('STALE')
      const key = randomUUID()
      const scope = { task: this.task, page: this.page, key }
      await this.bridge?.request('playwrightBegin', { ...scope, tool: name, readOnly })
      this.action = key
      if (!readOnly) {
        this.revision = undefined
        this.refs.clear()
      }
      let transportFailed = false
      try {
        this.standard ??= await upstreamConnection(
          { browser: { isolated: false }, webmcp: false, console: { level: 'debug' } },
          async () => this.context!, roots,
        )
        const call = (name: string, args: Args) => this.standard!.client.callTool({ name, arguments: args }, undefined, {
          signal: this.interrupted.signal, timeout: Math.max(60000, (Number(args.time) || 0) * 1000 + 30000),
        })
        if (!this.bridge && selected) {
          const index = [...this.localTabs.keys()].indexOf(selected)
          if (index < 0) fail('STALE')
          if (this.selectedTab !== selected) {
            const select = await call('browser_tabs', { action: 'select', index })
            if (select.isError) fail('STALE')
            this.selectedTab = selected
          }
        }
        const before = new Set(this.localTabs.keys())
        const result = await call(name, args)
        if (!this.bridge && name === 'browser_tabs' && args.action === 'new') {
          for (const context of this.browser!.contexts()) this.trackContext(context, args.isolatedContext)
          this.selectedTab = [...this.localTabs.keys()].find(id => !before.has(id)) ?? this.selectedTab
        }
        return result as CallToolResult
      } catch (error) {
        transportFailed = true
        throw error
      } finally {
        this.action = undefined
        await this.bridge?.request('playwrightEnd', { ...scope, uncertain: transportFailed && !readOnly })
      }
    })
  }
  private async perform(
    name: string,
    args: Args,
    open: (url: string, source?: Args) => Promise<unknown>,
  ): Promise<unknown> {
    if (name === 'browser_snapshot') return this.snapshot()
    if (name === 'browser_wait') return this.wait(args)
    if (this.uncertain) fail('OUTCOME_UNKNOWN')
    const seen = await this.validate()
    const target = this.refs.get(args.target)
    if (
      !this.revision ||
      this.revision !== args.revision ||
      this.observation?.generation !== seen.generation ||
      (!target && name !== 'browser_navigate')
    )
      fail('STALE_REF')
    this.revision = undefined
    this.refs.clear()
    let url = args.url
    if ((name === 'browser_click' || name === 'browser_follow') && target?.linkIndex !== undefined) {
      const fresh = await this.tab!.ariaSnapshotJSON({ mode: 'ai', timeout: 5000 }) as (Node | string)[]
      const current = linksIn(fresh)[target.linkIndex]
      if (current?.ref !== target.ref || current.name !== target.name || current.url !== target.link)
        fail('STALE_REF')
    }
    if (name === 'browser_follow') {
      if (!target?.link) fail('NOT_A_LINK')
      const link = await this.tab!.getByRef(target.ref).evaluate(
        (el) =>
          el instanceof HTMLAnchorElement && !el.hasAttribute('download')
            ? {
                href: el.href,
                base: el.baseURI,
              }
            : null,
        undefined,
        { timeout: 3000 },
      ).catch(() => fail('STALE_REF'))
      if ((await this.validate()).generation !== seen.generation) fail('STALE_REF')
      if (!link || !ordinary(link.href)) fail('NOT_A_LINK')
      if (new URL(target.link, link.base).href !== link.href) fail('STALE_REF')
      url = link.href
      if (args.where === 'new') return open(url, { fromPage: this.page, generation: seen.generation, documentId: seen.location.documentId })
    }
    const action = {
      task: this.task,
      page: this.page,
      op: args.op,
      key: randomUUID(),
      generation: seen.generation,
      documentId: seen.location.documentId,
      scriptedInput: name === 'browser_type' || name === 'browser_select_option',
      url,
    }
    if (this.bridge) {
      try {
        await this.bridge.request('action', action)
      } catch (error) {
        if (this.dialogPending) fail('DIALOG_PENDING')
        throw error
      }
    }
    this.action = action.key
    let failed = false
    try {
      if (url) {
        if (!this.bridge) await this.tab!.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 })
      } else
        await this.invoke(
          name,
          { target: target!.ref, ...(name === 'browser_type' ? { text: args.text } : name === 'browser_select_option' ? { values: args.values } : {}) },
        )
    } catch {
      failed = this.uncertain = true
    } finally {
      this.action = undefined
    }
    try {
      const result = this.bridge
        ? await this.bridge.request<Observation>('complete', { ...action, uncertain: failed })
        : await this.validate()
      if (result.stale) {
        this.uncertain = false
        fail('STALE_REF')
      }
      if (!failed)
        return {
          performed: true,
          location: result.location,
          popups: result.popups,
          navigated: seen.generation !== result.generation,
        }
    } catch (e) {
      if (e instanceof Error && e.message === 'STALE_REF' && !this.uncertain) throw e
      this.uncertain = true
      if (this.dialogPending) fail('DIALOG_PENDING')
      if (e instanceof Error && e.message === 'DIALOG_PENDING') throw e
    }
    fail('OUTCOME_UNKNOWN')
  }
  close() {
    return (this.closing ??= this.dispose())
  }
  private async dispose() {
    this.transport?.close()
    await this.standard?.client.close().catch(() => {})
    await this.standard?.server.close().catch(() => {})
    await this.client?.close().catch(() => {})
    await this.inner?.close().catch(() => {})
    await this.browser?.close().catch(() => {})
    if (this.output) rmSync(this.output, { recursive: true, force: true })
  }
}
