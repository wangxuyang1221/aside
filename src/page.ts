import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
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
import type { Bridge, Event } from './native.js'

export function fail(code: string): never {
  throw new Error(code)
}
export type Args = Record<string, string>

// A page owns the entire lifetime of one upstream MCP connection. The upstream
// "current tab" is never used to select among different borrowed documents.
export class Binding {
  private browser?: Browser
  private tab?: Page
  private context?: BrowserContext
  private inner?: Awaited<ReturnType<typeof createConnection>>
  private client?: Client
  private output?: string
  private transport?: ConnectOverCDPTransport
  private target?: string
  private initError = false
  private ready = false
  private revision?: string
  private refs = new Map<string, string>()
  private queue = Promise.resolve()
  private closing?: Promise<void>

  constructor(
    readonly page: string,
    readonly bridge?: Bridge,
  ) {}

  invalidate() {
    this.initError = true
    this.transport?.close()
  }

  receive(message: Event['body']) {
    if (!this.transport || this.closing) return
    if (message.error && !this.ready) this.initError = true
    if (message.method === 'Target.attachedToTarget' && !message.sessionId) {
      const info = message.params.targetInfo
      if (this.target || info.type !== 'page' || !info.tabId) {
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
    if (this.bridge) {
      const bridge = this.bridge
      let closed = false
      this.transport = {
        send: (body) => {
          if (!closed) bridge.forward(this.page, body)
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
      this.browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ASIDE_CHROMIUM_EXECUTABLE,
        timeout: 15000,
      })
      this.context = await this.browser.newContext({ acceptDownloads: false })
      this.tab = await this.context.newPage()
      await this.tab.goto(url!, { waitUntil: 'domcontentloaded', timeout: 15000 })
    }
    await this.validate()
    this.tab.on('framenavigated', (frame) => {
      if (frame === this.tab?.mainFrame()) this.revision = undefined
    })
    this.output = mkdtempSync(join(tmpdir(), 'aside-page-'))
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
    this.client = new Client({ name: 'aside-page', version: '0.1.0' })
    await this.inner.connect(server)
    await this.client.connect(client)
    // A failed CDP initialization can still yield a Page object.
    await this.read(4)
    await this.validate()
    this.ready = true
  }

  private async validate() {
    if (
      this.closing ||
      this.initError ||
      !this.tab ||
      this.tab.isClosed() ||
      this.context?.pages().length !== 1 ||
      this.context.pages()[0] !== this.tab
    )
      fail('STALE')
    await this.bridge?.request('check', { page: this.page })
    if (this.closing || this.initError) fail('STALE')
  }
  private async invoke(name: string, args: object) {
    const r = await this.client!.callTool({ name, arguments: { ...args } }, undefined, { timeout: 8000 })
    if (r.isError || !Array.isArray(r.content)) fail('UPSTREAM_ERROR')
    return r.content.map((block) => block.text).join('\n') as string
  }
  private async read(depth: number) {
    const text = await this.invoke('browser_snapshot', { depth })
    const snapshot = text.match(/### Snapshot\s+\x60\x60\x60(?:yaml)?\n([\s\S]*?)\n\x60\x60\x60/)?.[1]
    if (snapshot === undefined) fail('NO_SNAPSHOT')
    return snapshot
  }

  run(name: string, args: Args) {
    const result = this.queue.then(() => this.perform(name, args))
    this.queue = result.then(
      () => {},
      (error) => {
        if (error?.message !== 'STALE_REF') this.invalidate()
      },
    )
    return result
  }
  private async perform(name: string, args: Args) {
    await this.validate()
    if (name === 'browser_snapshot') {
      this.refs.clear()
      this.revision = undefined
      const raw = await this.read(10)
      await this.validate()
      const revision = (this.revision = randomUUID())
      const snapshot = raw.replace(/\[ref=(e\d+)\]/g, (_, ref) => {
        const token = randomUUID()
        this.refs.set(token, ref)
        return '[ref=' + token + ']'
      })
      return { revision, snapshot }
    }
    const target = this.refs.get(args.target)
    if (!target || !this.revision || this.revision !== args.revision) fail('STALE_REF')
    this.revision = undefined
    this.refs.clear()
    try {
      await this.invoke(name, name === 'browser_type' ? { target, text: args.text } : { target })
      await this.validate()
      return { performed: true }
    } catch {
      // A mouse/key event may have been delivered even if the reply was lost.
      fail('OUTCOME_UNKNOWN')
    }
  }

  close() {
    return (this.closing ??= this.dispose())
  }
  private async dispose() {
    this.transport?.close()
    await this.client?.close().catch(() => {})
    await this.inner?.close().catch(() => {})
    await this.browser?.close().catch(() => {})
    if (this.output) rmSync(this.output, { recursive: true, force: true })
  }
}
