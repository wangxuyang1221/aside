// Aside 0.6.0-alpha Coordinator (`Session`).
// Routes all 48 live tools across Catalog, Ledger, ArtifactStore, DailyPool,
// per-task isolated PageProcess workers, and Chrome native-messaging Bridges.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Catalog, type CoverageEntry } from './catalog.js'
import type { InputValidator } from './contract.js'
import {
  AsideError,
  clean,
  destination,
  errorCode,
  fail,
  failure,
  guard,
  jsonBytes,
  project,
  safeURL,
  token,
  type Fault,
  type Reply,
} from './errors.js'
import { Ledger, type OutcomeQuery } from './ledger.js'
import { ticket, type Bridge, type Event } from './native.js'
import type {
  ActionReply,
  Control,
  ControlReply,
  OpenedPageInfo,
  PageCall,
  PageSettings,
  PageToolName,
} from './page.js'
import { DailyPool, PageProcess, type ContextSelector, type PageState } from './pageProcess.js'
import {
  authorize,
  checkOutput,
  originAllowed,
  publish,
  type Policy,
  type Rules,
} from './policy.js'
import {
  byName,
  catalog as toolCatalog,
  discover,
  toolNames,
  type ArtifactInfo,
  type AppendBatch,
  type Command,
  type EventInfo,
  type Name,
  type PresetConfig,
  type PromptInfo,
  type Report,
  type ReportPage,
} from './tools.js'

type ValidatorFn = (value: unknown) => boolean
const rawValidators: Record<string, ValidatorFn> = createRequire(import.meta.url)('./validators.cjs')
const inputValidators = new Map<string, InputValidator>(
  toolNames.map((name) => [name, rawValidators[`input_${name}`]]),
)

const PAGE_READ_TOOLS = new Set<PageToolName>([
  'inspect',
  'wait',
  'logs',
  'request',
  'verify',
  'storage',
  'cookies',
  'routes',
])

const PAGE_WRITE_TOOLS = new Set<PageToolName>([
  'click',
  'fill',
  'press',
  'go',
  'screenshot',
  'answer',
  'pointer',
  'drop',
  'emulate',
  'evaluate',
  'run_local',
  'pdf',
  'set_storage',
  'set_cookies',
  'state',
  'route',
  'unroute',
  'offline',
  'trace',
  'video',
])

const CONTEXT_MUTATING_TOOLS = new Set<PageToolName>(['set_cookies', 'offline'])
const MAX_TASK_EVENTS = 512
const MAX_LINK_TICKETS = 4096
const LINK_TICKET_TTL_MS = 5 * 60 * 1000
const PROOF_TTL_MS = 30_000

type TaskPhase = 'ready' | 'paused' | 'review' | 'stopping' | 'finished' | 'sealed' | 'lost'

type TaskPlan = {
  window?: number
  group?:
    | { existing: string }
    | { name?: string; color?: string }
    | { none: true }
}

type Task = {
  append?: { phase: 'preparing' | 'committing' | 'ending' | 'ended' }
  id: string
  mode: 'daily' | 'incognito' | 'isolated'
  profile?: string
  preset?: PresetConfig
  plan?: TaskPlan
  bridge?: Bridge
  opening?: Promise<void>
  isolatedWorker?: PageProcess
  ended?: number
  sealed: boolean
  sealedItems?: string[]
  stopping?: string
  finishing: boolean
  stopEpoch: number
  revision: number
  members: Map<string, Member>
  history: Map<string, ReportPage>
  events: EventInfo[]
  eventSeq: number
  eventWaiters: Set<() => void>
  inflight: Set<Promise<unknown>>
  summary?: Report
  last: number
}

type Member = {
  task: Task
  item: string
  mode: 'daily' | 'isolated'
  access: 'control' | 'layout' | 'lost'
  source: 'borrowed' | 'temporary' | 'result' | 'isolated'
  page?: string
  oldPages: Set<string>
  tabHandle?: string
  tabId?: number
  window?: number
  group?: number
  placement?: string
  reason?: string
  context?: string
  worker?: PageProcess
  extensionGen?: string
  queue: Promise<void>
  waiting: number
  stopEpoch: number
  lost?: string
  closing: boolean
  uncertain: boolean
  inspectPage?: string
  pausedForReview: boolean
  reviewToken?: string
  reviewInspected: boolean
  pendingPrompt?: {
    prompt: PromptInfo
    receipt: string
    limitedPage: string
    pendingReceipts: string[]
  }
  proof?: {
    key: string
    expires: number
    doc: string
    revision: number
    stopEpoch: number
  }
  title?: string
  url?: string
  document?: string
  after?: string
}

type PopupRecord = {
  token: string
  task: Task
  opener: Member
  isolated: boolean
  candidateKey?: string
  context?: string
  tabId?: number
  window?: number
  title?: string
  url?: string
  document?: string
  originKey?: string
  reason?: string
}

type LinkTicketEntry = {
  url: string
  task: string
  expiresAt: number
}

type RemoteMember = {
  member: string
  ticket?: string
  page?: string
  tabId?: number
  windowId?: number
  window?: number
  groupId?: number
  group?: number
  placement?: string
  reason?: string
  source?: string
  active?: boolean
  location?: { documentId: string }
  document?: string
  documentId?: string
  title?: string
  url?: string
  closeProof?: string
  removedGroupId?: number
  removedWindowId?: number
  disposition?: string
  retained?: boolean
  detached?: boolean
  humanActive?: boolean
}

type RemoteStatus = {
  members: RemoteMember[]
  released?: RemoteMember[]
  sealed?: boolean
  popups?: Array<{
    opener: string
    openerItem?: string
    tabId: number
    window?: number
    title?: string
    url?: string
    document?: string
    candidate: string
    originKey?: string
    originOp?: string
    reason?: string
    gaps?: string[]
  }>
}

type RemoteReport = {
  pages?: RemoteMember[]
  unmanaged?: Array<{ tabId: number; windowId?: number; window?: number; groupId?: number; group?: number }>
  delivered?: boolean
}

function toReportPage(r: RemoteMember): ReportPage {
  const win = r.windowId ?? r.window
  const grp = r.groupId ?? r.group
  return {
    item: r.member,
    retained: Boolean(r.retained),
    ...(r.tabId !== undefined ? { tabId: r.tabId } : {}),
    ...(win !== undefined ? { window: win } : {}),
    ...(grp !== undefined ? { group: grp } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    disposition: r.disposition ?? (r.retained ? 'retained' : 'closed'),
    ...(r.detached !== undefined ? { detached: r.detached } : {}),
  }
}

function toReport(result: RemoteReport): Report {
  const pages = (result.pages ?? []).map(toReportPage)
  const unmanaged = result.unmanaged?.map((u) => ({
    tabId: u.tabId,
    window: u.windowId ?? u.window ?? 0,
    group: u.groupId ?? u.group ?? -1,
  }))
  return {
    pages,
    ...(result.delivered !== undefined ? { delivered: result.delivered } : {}),
    ...(unmanaged ? { unmanaged } : {}),
  }
}

function attachBridgeReport(error: unknown, stage: string): AsideError {
  const err = failure(error, stage)
  const retained = (error as { retained?: RemoteMember & RemoteReport })?.retained
  if (!retained) return err
  const rep: Report = retained.pages ? toReport(retained) : { pages: [toReportPage(retained)] }
  return new AsideError({ ...err.fault, report: rep })
}

function extensionFromMime(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
      return 'jpeg'
    case 'image/webp':
      return 'webp'
    case 'application/pdf':
      return 'pdf'
    case 'application/zip':
      return 'zip'
    case 'video/webm':
      return 'webm'
    case 'video/mp4':
      return 'mp4'
    case 'application/json':
      return 'json'
    case 'text/yaml':
      return 'yaml'
    case 'text/plain':
      return 'txt'
    default:
      return 'bin'
  }
}

function parseEventSeq(watermark: string | undefined): number {
  if (!watermark) return 0
  const m = /(\d+)$/.exec(watermark)
  return m ? Number(m[1]) : 0
}

function sanitizeGateway(
  cat: { protocol: number; install: string; preferred: string | undefined; coverage: CoverageEntry[] },
  tasks: string[],
) {
  return {
    protocol: cat.protocol,
    coverage: cat.coverage,
    tasks,
    ...(cat.preferred ? { preferred: cat.preferred } : {}),
    ...(cat.install !== undefined ? { install: cat.install } : {}),
    recovery: 'connection' as const,
  }
}

// Evidence is optional. Preserve task phase, live capabilities and prompt bindings first.
export function budgetTaskStatus(data: Record<string, unknown>, limit: number,
  continuation?: (item: string) => string): Record<string, unknown> {
  if (jsonBytes(data) <= limit) return data
  const { history, events, released, ...base } = data
  const members = (base.members as Record<string, unknown>[]).map(row => ({ ...row }))
  base.members = members
  if (jsonBytes(base) > limit) {
    for (const key of ['title', 'url', 'placement', 'context', 'document', 'source', 'mode', 'active', 'tab', 'group', 'window']) {
      for (const row of members) delete row[key]
      if (jsonBytes(base) <= limit) break
    }
  }
  if (jsonBytes(base) > limit) delete base.install
  if (jsonBytes(base) > limit) delete base.preferred
  if (jsonBytes(base) > limit) {
    for (const row of members) {
      const pending = row.pending as PromptInfo | undefined
      if (pending) {
        const { id, kind, type, multiple } = pending
        row.pending = { id, kind, type, multiple }
      }
    }
  }
  if (jsonBytes(base) > limit && continuation) {
    // Bind the continuation to a live item. Never cache an expiring capability.
    const prefix: Record<string, unknown>[] = []
    base.members = prefix
    base.more = token('mcur')
    for (const row of members) {
      prefix.push(row)
      if (jsonBytes(base) <= limit) continue
      prefix.pop()
      if (!prefix.length) fail('OVER_BUDGET', 'encode', 'none', 'fix')
      base.more = continuation(row.item as string)
      return base
    }
  }
  if (released && jsonBytes({ ...base, released }) <= limit) base.released = released
  for (const [key, items] of Object.entries({ events, history })) {
    if (!Array.isArray(items)) continue
    const picked: unknown[] = []
    for (let i = items.length - 1; i >= 0; i--) {
      if (jsonBytes({ ...base, [key]: [items[i], ...picked] }) > limit) break
      picked.unshift(items[i])
    }
    if (picked.length) base[key] = picked
  }
  return base
}

type AppendReply = {
  effect: 'done' | 'partial' | 'unknown'
  code?: string
  batch: AppendBatch
  report?: RemoteReport
  sameEpoch?: boolean
  state?: string
}

export function appendCapacity(limit: number, identity: { key: string; task: string; receipt: string; profile: string }) {
  const { key, task, receipt } = identity
  const largestId = 2147483647
  for (let n = 16; n > 0; n--) {
    const results = Array.from({ length: n }, () => ({ state: 'unknown', tabId: largestId, code: 'X'.repeat(32) }))
    const batch = { verified: false, window: largestId, groupId: largestId, unmanagedCount: largestId, results }
    const failure = { key, task, receipt, batch, code: 'X'.repeat(32), stage: 'dispatch', effect: 'unknown', next: 'reconcile' }
    const operation = { ...failure, profile: identity.profile, tool: 'group', state: 'settled', scope: 'root' }
    const success = { ok: true, key, task, receipt, batch, effect: 'done', replayed: true }
    if (Math.max(jsonBytes(success), jsonBytes({ ok: false, ...failure, reason: 'x'.repeat(128) }),
      jsonBytes({ ok: true, operation, match: 'unchecked' })) <= limit) return n
  }
  return 0
}

export class Session {
  private readonly memberCursors = new Map<string, { task: string; item: string; until: number }>()
  private readonly appendSupport = new WeakMap<Bridge, boolean>()
  private readonly ledger: Ledger
  private readonly pool = new DailyPool()
  private readonly catalog: Catalog
  private readonly tasks = new Map<string, Task>()
  private readonly members = new Map<string, Member>()
  private readonly byPage = new Map<string, Member>()
  private readonly byInspectPage = new Map<string, { member: Member; document: string; bridgeDocument?: string; epoch: number }>()
  private readonly retiredPages = new Map<string, Member>()
  private readonly byTabHandle = new Map<string, Member>()
  private readonly popups = new Map<string, PopupRecord>()
  private readonly linkTickets = new Map<string, LinkTicketEntry>()
  private initializing = 0
  private closed = false

  constructor(
    private readonly policy: Policy,
    private readonly roots: () => Promise<string[]>,
    private readonly validateReply: typeof import('./server.js').validateReply,
  ) {
    this.ledger = new Ledger({
      cacheBytes: policy.settings.cacheBytes,
      outputBytes: policy.settings.outputBytes,
    })
    this.catalog = new Catalog(
      (e) => this.onBridgeEvent(e),
      (b, reason) => {
        for (const t of this.tasks.values()) {
          if (t.bridge === b) this.loseTask(t, reason)
        }
      },
      { outputBytes: policy.settings.outputBytes },
    )
  }

  // --- Bridge & Worker Lifecycle ---

  private onBridgeEvent(e: Event): void {
    if (e.event === 'ended' && e.task) {
      const t = this.tasks.get(e.task)
      if (t) this.loseTask(t, e.reason ?? 'USER_STOPPED')
      return
    }
    const m = this.byTabHandle.get(e.page)
    if (!m || m.lost) return
    if (e.event === 'lost') {
      const reason = e.reason === 'STALE' ? 'DETACHED' : (e.reason ?? 'DETACHED')
      this.recordTaskEvent(m.task, { kind: reason === 'TARGET_CLOSED' ? 'closed' : 'detached', tab: m.item })
      void this.forgetMember(m, reason)
    } else {
      m.worker?.receive(e.body)
    }
  }

  private recordTaskEvent(t: Task, ev: Omit<EventInfo, 'seq'>): void {
    if (ev.kind === 'navigation' && ev.tab) {
      const member = t.members.get(ev.tab)
      if (member) this.invalidateInspectPage(member)
    }
    const seq = ++t.eventSeq
    t.events.push({ ...ev, seq })
    if (t.events.length > MAX_TASK_EVENTS) {
      t.events.splice(0, t.events.length - MAX_TASK_EVENTS)
    }
    for (const wake of t.eventWaiters) wake()
  }

  private invalidateInspectPage(m: Member): void {
    if (!m.inspectPage) return
    this.byInspectPage.delete(m.inspectPage)
    void m.worker?.discardInspect(m.item, undefined, m.inspectPage).catch(() => {})
    m.inspectPage = undefined
  }

  private mintPage(m: Member): string {
    this.invalidateInspectPage(m)
    if (m.page) {
      this.byPage.delete(m.page)
      this.retiredPages.set(m.page, m)
      m.oldPages.add(m.page)
    }
    const next = token('page')
    m.page = next
    this.byPage.set(next, m)
    return next
  }

  private retirePage(m: Member): void {
    this.invalidateInspectPage(m)
    if (m.page) {
      this.byPage.delete(m.page)
      this.retiredPages.set(m.page, m)
      m.oldPages.add(m.page)
      m.page = undefined
    }
  }

  private rotateSiblingContextPages(t: Task, contextId: string | undefined, excludeItem: string): void {
    if (!contextId) return
    for (const sibling of t.members.values()) {
      if (sibling.item === excludeItem || sibling.lost || sibling.mode !== 'isolated') continue
      if (sibling.context === contextId && sibling.page) {
        this.mintPage(sibling)
      }
    }
  }

  private detachSiblingContextMembers(t: Task, oldContextId: string | undefined, excludeItem: string): void {
    if (!oldContextId) return
    for (const sibling of [...t.members.values()]) {
      if (sibling.item === excludeItem || sibling.lost || sibling.mode !== 'isolated') continue
      if (sibling.context === oldContextId) {
        sibling.lost = 'DETACHED'
        sibling.access = 'lost'
        this.retirePage(sibling)
        t.members.delete(sibling.item)
        t.revision++
        t.history.set(sibling.item, {
          item: sibling.item,
          retained: false,
          disposition: 'closed',
          detached: true,
          reason: 'DETACHED',
        })
      }
    }
  }

  private loseTask(t: Task, reason: string): void {
    if (t.ended) return
    t.stopping = reason
    t.stopEpoch++
    t.ended = Date.now()
    this.ledger.expireTask(t.id)
    for (const wake of t.eventWaiters) wake()
    for (const m of [...t.members.values()]) {
      void this.forgetMember(m, reason)
    }
    if (t.isolatedWorker) {
      const worker = t.isolatedWorker
      t.isolatedWorker = undefined
      void worker.close()
    }
  }

  private async releaseDailyWorker(m: Member): Promise<void> {
    const worker = m.worker
    if (!worker) return
    // The extension owns debugger cleanup. Once the executor is unbound it
    // cannot receive page replies, even when the Chrome tab is retained.
    m.worker = undefined
    await this.pool.release(worker)
  }

  private async forgetMember(m: Member, reason = 'DETACHED', keepDailyTab = true): Promise<void> {
    if (m.lost && m.access === 'lost') return
    m.lost = reason
    m.access = 'lost'
    this.retirePage(m)
    if (m.tabHandle) this.byTabHandle.delete(m.tabHandle)
    const t = m.task
    t.members.delete(m.item)
    t.revision++

    if (m.mode === 'daily') {
      await this.releaseDailyWorker(m)
      if (!t.history.has(m.item)) {
        t.history.set(m.item, {
          item: m.item,
          ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
          ...(m.window !== undefined ? { window: m.window } : {}),
          ...(m.group !== undefined ? { group: m.group } : {}),
          retained: keepDailyTab,
          disposition: keepDailyTab ? 'retained' : 'closed',
          detached: true,
          ...(reason !== 'STALE_REF' ? { reason } : {}),
        })
      }
      return
    }

    // Isolated member
    if (!t.history.has(m.item)) {
      t.history.set(m.item, {
        item: m.item,
        retained: false,
        disposition: 'closed',
        detached: true,
        ...(reason !== 'STALE_REF' ? { reason } : {}),
      })
    }
    const worker = m.worker
    m.worker = undefined
    if (worker) {
      const hasOtherIsolated = [...t.members.values()].some((p) => p.worker === worker && !p.lost)
      if (!hasOtherIsolated && (t.ended || t.stopping || t.finishing)) {
        if (t.isolatedWorker === worker) t.isolatedWorker = undefined
        await worker.close().catch(() => {})
      } else {
        await worker.release(m.item, false).catch(() => {})
      }
    }
  }

  private ensureIsolatedWorker(t: Task): PageProcess {
    if (t.isolatedWorker) return t.isolatedWorker
    const worker = new PageProcess()
    worker.onLost(() => {
      if (t.isolatedWorker === worker) t.isolatedWorker = undefined
      for (const m of [...t.members.values()]) {
        if (m.worker === worker) {
          this.recordTaskEvent(t, { kind: 'crash', tab: m.item })
          void this.forgetMember(m, 'CRASHED')
        }
      }
    })
    worker.onEvent((tab, event) => {
      this.recordTaskEvent(t, { ...event, ...(event.tab ? {} : { tab }) })
    })
    t.isolatedWorker = worker
    return worker
  }

  private resolvePreset(name: string | undefined): PresetConfig | undefined {
    if (!name) return undefined
    const found = this.policy.settings.presets.find((p) => p.name === name)
    if (!found) fail('NOT_FOUND', 'locate', 'none', 'fix', { reason: `unknown preset: ${name}` })
    return found
  }

  private resolveProfile(requested?: string, groupRef?: string): string {
    const { profiles, preferred } = this.catalog.state()
    let groupProfile: string | undefined
    if (groupRef) {
      groupProfile = this.catalog.resolveGroup(groupRef).profile
    }
    if (groupProfile && requested && groupProfile !== requested) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', { reason: 'profile conflicts with existing group' })
    }
    const profile =
      requested ?? groupProfile ?? preferred ?? (profiles.length === 1 ? profiles[0] : undefined)
    if (!profile) {
      fail('NO_PROFILE', 'authorize', 'none', 'status')
    }
    if (!profiles.includes(profile)) {
      fail('OFFLINE', 'authorize', 'none', 'status')
    }
    return profile
  }

  private createTask(opts: {
    mode: 'daily' | 'incognito' | 'isolated'
    profile?: string
    preset?: PresetConfig
    plan?: TaskPlan
  }): Task {
    const activeTasks = [...this.tasks.values()].filter((t) => !t.ended).length
    if (activeTasks >= 16) fail('OVER_BUDGET', 'reserve', 'none', 'stop')
    const id = ticket('task', opts.profile)
    const t: Task = {
      id,
      mode: opts.mode,
      profile: opts.profile,
      preset: opts.preset,
      plan: opts.plan,
      sealed: false,
      finishing: false,
      stopEpoch: 0,
      revision: 0,
      members: new Map(),
      history: new Map(),
      events: [],
      eventSeq: 0,
      eventWaiters: new Set(),
      inflight: new Set(),
      last: Date.now(),
    }
    this.tasks.set(id, t)
    return t
  }

  private async activateDailyTask(t: Task): Promise<Bridge> {
    if (!t.profile) fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
    if (!t.opening) {
      t.opening = (async () => {
        const bridge = await this.catalog.connection(t.profile!)
        t.bridge = bridge
        if (t.stopping || t.ended) fail('STOPPED', 'reserve', 'none', 'stop')
        const group = t.plan?.group
        let groupRef: string | undefined
        let name: string | undefined
        let color: string | undefined
        if (group && 'existing' in group) {
          groupRef = this.catalog.resolveGroup(group.existing).key
        } else if (group && !('none' in group)) {
          name = group.name ?? 'Aside'
          color = group.color
        }
        await bridge.request('begin', {
          task: t.id,
          window: t.plan?.window,
          sessionKind: t.mode === 'incognito' ? 'incognito' : 'normal',
          groupRef,
          name,
          color,
        })
      })()
    }
    await t.opening
    if (!t.bridge) fail('OFFLINE', 'authorize', 'none', 'status')
    return t.bridge
  }

  private registerMember(opts: {
    task: Task
    item: string
    mode: 'daily' | 'isolated'
    access: 'control' | 'layout'
    source: Member['source']
    tabHandle?: string
    tabId?: number
    window?: number
    group?: number
    placement?: string
    reason?: string
    context?: string
    worker?: PageProcess
    extensionGen?: string
    title?: string
    url?: string
    document?: string
  }): Member {
    const m: Member = {
      task: opts.task,
      item: opts.item,
      mode: opts.mode,
      access: opts.access,
      source: opts.source,
      oldPages: new Set(),
      tabHandle: opts.tabHandle,
      tabId: opts.tabId,
      window: opts.window,
      group: opts.group,
      placement: opts.placement,
      reason: opts.reason,
      context: opts.context,
      worker: opts.worker,
      extensionGen: opts.extensionGen,
      queue: Promise.resolve(),
      waiting: 0,
      stopEpoch: opts.task.stopEpoch,
      closing: false,
      uncertain: false,
      pausedForReview: false,
      reviewInspected: false,
      title: opts.title,
      url: opts.url,
      document: opts.document,
    }
    if (opts.mode === 'daily') {
      opts.worker?.onEvent((tab, event) => this.recordTaskEvent(m.task, { ...event, tab: event.tab ?? tab }))
    }
    if (opts.access === 'control') {
      this.mintPage(m)
    }
    opts.task.members.set(m.item, m)
    opts.task.revision++
    this.members.set(m.item, m)
    if (m.tabHandle) this.byTabHandle.set(m.tabHandle, m)
    return m
  }

  private cacheLinksFromInspect(taskId: string, links: ActionReply['inspectLinks']): void {
    const expiresAt = Date.now() + LINK_TICKET_TTL_MS
    for (const { link, href } of links ?? []) {
      if (this.linkTickets.size >= MAX_LINK_TICKETS) {
        const oldest = this.linkTickets.keys().next().value
        if (oldest) this.linkTickets.delete(oldest)
      }
      this.linkTickets.set(link, { url: href, task: taskId, expiresAt })
    }
  }

  private resolveOpenUrl(
    rawUrl: unknown,
    profileOrIsolated: string,
  ): { url: string; confidential: boolean } {
    if (rawUrl === undefined) return { url: 'about:blank', confidential: false }
    if (typeof rawUrl === 'string') {
      const normalized = destination(rawUrl)
      if (!originAllowed(this.policy.settings, normalized)) {
        fail('DENIED', 'authorize', 'none', 'allow', { reason: 'origin is denied by policy' })
      }
      return { url: normalized, confidential: false }
    }
    if (rawUrl && typeof rawUrl === 'object') {
      if ('grant' in rawUrl && typeof (rawUrl as { grant?: unknown }).grant === 'string') {
        const alias = (rawUrl as { grant: string }).grant
        const g = authorize(this.policy, alias, profileOrIsolated, 'url')
        const normalized = destination(g.value)
        if (g.kind !== 'url' || new URL(normalized).origin !== g.origin || !originAllowed(this.policy.settings, normalized)) {
          fail('DENIED', 'authorize', 'none', 'allow')
        }
        g.uses--
        return { url: normalized, confidential: true }
      }
      if ('link' in rawUrl && typeof (rawUrl as { link?: unknown }).link === 'string') {
        const ticketId = (rawUrl as { link: string }).link
        const entry = this.linkTickets.get(ticketId)
        if (!entry || entry.expiresAt <= Date.now()) {
          if (entry) this.linkTickets.delete(ticketId)
          fail('STALE_REF', 'locate', 'none', 'inspect', { reason: 'unknown or expired link ticket' })
        }
        const normalized = destination(entry.url)
        if (!originAllowed(this.policy.settings, normalized)) {
          fail('DENIED', 'authorize', 'none', 'allow')
        }
        return { url: normalized, confidential: false }
      }
    }
    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }

  private fieldRulesFor(m: Member): Rules[] {
    const scopeProfile = m.mode === 'daily' ? m.task.profile : 'isolated'
    return this.policy.grants.flatMap((g) => {
      if (g.kind !== 'field' || g.profile !== scopeProfile) return []
      const { value: _v, ...rule } = g
      return [rule]
    })
  }

  private storeArtifact(
    reply: ActionReply,
    meta: { task?: string; item?: string; kind: string },
    reserved?: PageSettings['inspectArtifact'],
  ): ArtifactInfo | undefined {
    if (!reply.artifactData) return undefined
    const info = this.ledger.artifacts.put({
      data: reply.artifactData.data,
      mime: reply.artifactData.mime,
      task: meta.task,
      item: meta.item,
      kind: meta.kind,
      ariaYaml: reply.artifactData.ariaYaml,
      filenameHint: reply.artifactData.extension,
    }, reserved)
    return info
  }

  private activeDiscovery(): {
    available: string[]
    unavailable: Array<{ name: string; reason: string }>
    packages: string[]
  } {
    const active = discover(this.policy.settings, { dedicatedHost: this.policy.dedicatedHost })
    const availableSet = new Set<string>(active.map((t) => t.name))
    const packages = [...new Set(toolCatalog.filter((e) => availableSet.has(e.tool.name)).map((e) => e.pack))]
    const unavailable: Array<{ name: string; reason: string }> = []
    for (const entry of toolCatalog) {
      if (availableSet.has(entry.tool.name)) continue
      let reason = `pack "${entry.pack}" not enabled`
      if (entry.pack === 'research') reason = 'not available in 0.6.0-alpha'
      else if (entry.pack === 'trusted') reason = 'requires dedicated trusted host and runLocal policy'
      unavailable.push({ name: entry.tool.name, reason })
    }
    return { available: active.map((t) => t.name), unavailable, packages }
  }

  // --- Top-Level Dispatcher ---

  async call(command: Command, signal: AbortSignal): Promise<Reply> {
    if (this.closed) fail('STOPPED', 'reserve', 'none', 'stop')
    guard(signal)

    const { name, args } = command

    if (name === 'debug' || name === 'record') {
      fail('UNSUPPORTED', 'authorize', 'none', 'stop')
    }

    // Read-only non-page tools
    switch (name) {
      case 'tabs':
        return { data: await this.catalog.tabs(args as Parameters<Catalog['tabs']>[0], undefined, signal) }
      case 'read':
        return { data: await this.catalog.read(args as Parameters<Catalog['read']>[0], signal) }
      case 'config':
        return { data: this.handleConfig(args) }
      case 'outcome':
        return { data: this.ledger.outcome(args as OutcomeQuery, inputValidators) }
      case 'status':
        return { data: await this.handleStatus(args, signal) }
      case 'stop':
        return { data: await this.handleStop(args, signal) }
    }

    if (typeof args.task === 'string' && this.tasks.get(args.task)?.append) {
      fail('PROTECTED', 'reserve', 'none', 'status')
    }

    // Root lifecycle tools
    switch (name) {
      case 'begin':
        return this.handleBegin(args, signal)
      case 'open':
        return this.handleOpen(args, signal)
      case 'attach':
        return this.handleAttach(args, signal)
      case 'review':
        return this.handleReview(args)
      case 'group':
        return this.handleGroup(args, signal)
      case 'deliver':
        return this.handleDeliver(args, signal)
      case 'release':
        return this.handleRelease(args, signal)
      case 'close':
        return this.handleClose(args, signal)
      case 'finish':
        return this.handleFinish(args, signal)
      case 'show':
        return this.handleShow(args, signal)
      case 'export_file':
        return this.handleExportFile(args)
      case 'download':
        return this.handleDownload(args, signal)
    }

    // Page read tools (do NOT consume page ticket!)
    if (PAGE_READ_TOOLS.has(name as PageToolName)) {
      return this.handlePageRead(name as PageToolName, args, signal)
    }

    // Page write tools (reserve key + unique predecessor page, advance page generation)
    if (PAGE_WRITE_TOOLS.has(name as PageToolName)) {
      return this.handlePageWrite(name as PageToolName, args, signal)
    }

    fail('UNSUPPORTED', 'authorize', 'none', 'stop')
  }

  // --- Read Tools: `config`, `status` ---

  private handleConfig(args: Record<string, unknown>): Record<string, unknown> {
    const taskId = typeof args.task === 'string' ? args.task : undefined
    let t: Task | undefined
    if (taskId) {
      t = this.tasks.get(taskId)
      if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')
    }
    const disc = this.activeDiscovery()
    const preset = t?.preset
    const effectiveMode: 'daily' | 'isolated' =
      t ? (t.mode === 'isolated' ? 'isolated' : 'daily') : this.policy.settings.mode

    const settings: Record<string, unknown> = {
      version: '0.6.0-alpha',
      engine: 'chromium',
      mode: effectiveMode,
      actionMs: this.policy.settings.actionMs,
      navigationMs: this.policy.settings.navigationMs,
      waitMs: this.policy.settings.waitMs,
      outputBytes: this.policy.settings.outputBytes,
      idleMs: this.policy.settings.idleMs,
      packages: disc.packages,
      grants: this.policy.grants.map((g) => g.alias),
      ...(t?.profile ? { profile: t.profile } : {}),
      ...(preset ? { preset: preset.name } : {}),
      ...(preset?.viewport ? { viewport: preset.viewport } : {}),
      ...(preset?.dpr !== undefined ? { dpr: preset.dpr } : {}),
      ...(preset?.serviceWorkers ? { serviceWorkers: preset.serviceWorkers } : {}),
    }

    return {
      ok: true,
      settings,
      available: disc.available,
      unavailable: disc.unavailable,
    }
  }

  private async collectTaskSnapshot(
    t: Task,
    opts: { proofFor?: string; signal: AbortSignal },
  ): Promise<{
    members: Array<Record<string, unknown>>
    released: ReportPage[]
    gaps: string[]
  }> {
    const gaps = new Set<string>()
    const memberRows: Array<Record<string, unknown>> = []
    const seenItems = new Set<string>()
    const releasedMap = new Map<string, ReportPage>()

    for (const [k, v] of t.history) releasedMap.set(k, v)

    // 1. Daily bridge status (if active)
    let remote: RemoteStatus | undefined
    if (t.bridge && !t.ended) {
      try {
        remote = await t.bridge.request<RemoteStatus>(
          'status',
          {
            task: t.id,
            ...(opts.proofFor ? { proofFor: opts.proofFor } : {}),
          },
          opts.signal,
        )
      } catch {
        // Task bridge may have disconnected; fall back to local state
      }
    }

    if (remote?.released) {
      for (const rel of remote.released) {
        releasedMap.set(rel.member, toReportPage(rel))
      }
    }

    if (t.append) {
      // Layout leases have no debugger, writable page, close proof or review token.
      const members = (remote?.members ?? []).map(r => ({
        item: r.member, access: 'layout', mode: t.mode, source: 'borrowed',
        tabId: r.tabId, window: r.windowId, group: r.groupId,
      }))
      return { members, released: t.summary?.pages ?? [], gaps: [] }
    }

    // 2. Worker statuses for isolated + daily controlled members
    const workers = new Set<PageProcess>()
    if (t.isolatedWorker) workers.add(t.isolatedWorker)
    for (const m of t.members.values()) {
      if (m.worker) workers.add(m.worker)
    }
    const workerStates = (
      await Promise.all([...workers].map((w) => w.status().catch(() => [] as PageState[])))
    ).flat()
    const stateByTab = new Map<string, PageState>()
    const isolatedPopups: PageState[] = []
    for (const st of workerStates) {
      if (st.popup) isolatedPopups.push(st)
      else stateByTab.set(st.tab, st)
    }

    // 3. Map live daily members from remote
    const remoteByItem = new Map<string, RemoteMember>()
    for (const r of remote?.members ?? []) {
      remoteByItem.set(r.member, r)
    }

    for (const m of t.members.values()) {
      seenItems.add(m.item)
      const r = remoteByItem.get(m.item)
      const st = stateByTab.get(m.item)

      if (r) {
        if (r.title !== undefined) m.title = clean(r.title)
        if (r.url !== undefined) m.url = safeURL(r.url)
        if (r.document || r.documentId) m.document = r.document ?? r.documentId
        if (r.windowId !== undefined) m.window = r.windowId
        if (r.groupId !== undefined) m.group = r.groupId
        if (r.humanActive && !m.uncertain && !m.pausedForReview) {
          m.pausedForReview = true
          m.reviewToken ??= token('rev')
          m.reviewInspected = false
        }
      }
      if (st) {
        if (st.title !== undefined) m.title = st.title
        if (st.url !== undefined) m.url = st.url
        if (st.document) m.document = st.document
        if (st.after) m.after = st.after
      }

      // Fresh close proof for isolated member when requested or clean
      let proof: string | undefined = r?.closeProof
      if (m.mode === 'isolated') {
        const eligible =
          !m.lost &&
          !m.closing &&
          !m.uncertain &&
          !m.pendingPrompt &&
          !st?.prompt &&
          !st?.closed &&
          !m.waiting &&
          !t.sealed &&
          !t.stopping &&
          Boolean(st?.document || m.document)
        if (eligible && (opts.proofFor === m.item || opts.proofFor === undefined)) {
          const doc = st?.document ?? m.document ?? ''
          const now = Date.now()
          if (
            !m.proof ||
            m.proof.doc !== doc ||
            m.proof.revision !== t.revision ||
            m.proof.stopEpoch !== m.stopEpoch ||
            m.proof.expires <= now
          ) {
            m.proof = {
              key: token('proof'),
              doc,
              revision: t.revision,
              stopEpoch: m.stopEpoch,
              expires: now + PROOF_TTL_MS,
            }
          }
          proof = m.proof.key
        } else if (!eligible) {
          m.proof = undefined
        }
      }

      const activePrompt = m.pendingPrompt?.prompt ?? st?.prompt
      const row: Record<string, unknown> = {
        item: m.item,
        access: m.lost ? 'lost' : m.access,
        source: m.source,
        mode: m.mode,
        ...(m.access === 'control' && !m.lost && m.page ? { page: m.page } : {}),
        ...(m.tabHandle ? { tab: m.tabHandle } : {}),
        ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
        ...(m.window !== undefined ? { window: m.window } : {}),
        ...(m.group !== undefined ? { group: m.group } : {}),
        ...(r?.active !== undefined ? { active: r.active } : {}),
        ...(m.placement ? { placement: m.placement } : {}),
        ...(m.reason ? { reason: m.reason } : {}),
        ...(m.context ? { context: m.context } : {}),
        ...(activePrompt ? { pending: activePrompt } : {}),
        ...(proof ? { proof } : {}),
        ...(m.pausedForReview && m.reviewToken ? { review: m.reviewToken } : {}),
        ...(m.title !== undefined ? { title: m.title } : {}),
        ...(m.url !== undefined ? { url: m.url } : {}),
        ...(m.document ? { document: m.document } : {}),
      }
      if (m.uncertain) {
        delete row.page
        delete row.proof
        delete row.review
        row.reason = 'UNRESOLVED'
        const doc = st?.document
        const bridgeDocument = r?.document ?? r?.documentId
        const eligible = doc && m.access === 'control' && m.worker && st && !st.closed && !activePrompt &&
          !m.lost && !m.closing && !m.pausedForReview && !r?.humanActive && !t.stopping && !t.ended && !t.finishing
        const current = m.inspectPage ? this.byInspectPage.get(m.inspectPage) : undefined
        if (m.inspectPage && (!eligible || current?.document !== doc || current?.bridgeDocument !== bridgeDocument)) {
          this.invalidateInspectPage(m)
        }
        if (eligible && doc) {
          m.inspectPage ??= token('inspect')
          this.byInspectPage.set(m.inspectPage, { member: m, document: doc, bridgeDocument, epoch: m.stopEpoch })
          row.inspectPage = m.inspectPage
        }
      }
      memberRows.push(row)
    }

    // 4. Daily popups
    for (const p of remote?.popups ?? []) {
      const opener = this.byTabHandle.get(p.opener) ?? (p.openerItem ? t.members.get(p.openerItem) : undefined)
      if (!opener || !t.profile) continue
      const popupToken = this.catalog.registerTab({
        profile: t.profile,
        key: p.candidate,
        tabId: p.tabId,
        windowId: p.window ?? 0,
        url: safeURL(p.url ?? ''),
        documentId: p.document,
        task: t.id,
      })
      if (seenItems.has(popupToken)) continue
      seenItems.add(popupToken)
      const unconfirmed = p.reason === 'ORIGIN_UNCONFIRMED' || !p.originKey
      if (unconfirmed) gaps.add('ORIGIN_UNCONFIRMED')
      this.popups.set(popupToken, {
        token: popupToken,
        task: t,
        opener,
        isolated: false,
        candidateKey: p.candidate,
        tabId: p.tabId,
        window: p.window,
        title: clean(p.title ?? ''),
        url: safeURL(p.url ?? ''),
        document: p.document,
        originKey: unconfirmed ? undefined : p.originKey,
        reason: unconfirmed ? 'ORIGIN_UNCONFIRMED' : undefined,
      })
      memberRows.push({
        item: popupToken,
        access: 'popup',
        source: 'borrowed',
        mode: 'daily',
        tab: popupToken,
        tabId: p.tabId,
        ...(p.window !== undefined ? { window: p.window } : {}),
        opener: opener.item,
        ...(unconfirmed ? { reason: 'ORIGIN_UNCONFIRMED' } : { originKey: p.originKey }),
        title: clean(p.title ?? ''),
        url: safeURL(p.url ?? ''),
        ...(p.document ? { document: p.document } : {}),
      })
    }

    // 5. Isolated popups
    for (const p of isolatedPopups) {
      const popupToken = p.tab
      if (seenItems.has(popupToken)) continue
      seenItems.add(popupToken)
      const opener = p.opener ? t.members.get(p.opener) : undefined
      const unconfirmed = p.reason === 'ORIGIN_UNCONFIRMED' || !p.originKey
      if (unconfirmed) gaps.add('ORIGIN_UNCONFIRMED')
      if (opener) {
        this.popups.set(popupToken, {
          token: popupToken,
          task: t,
          opener,
          isolated: true,
          context: p.context,
          title: p.title,
          url: p.url,
          document: p.document,
          originKey: unconfirmed ? undefined : p.originKey,
          reason: unconfirmed ? 'ORIGIN_UNCONFIRMED' : undefined,
        })
      }
      memberRows.push({
        item: popupToken,
        access: 'popup',
        source: 'isolated',
        mode: 'isolated',
        tab: popupToken,
        ...(opener ? { opener: opener.item } : {}),
        ...(p.context ? { context: p.context } : {}),
        ...(unconfirmed ? { reason: 'ORIGIN_UNCONFIRMED' } : { originKey: p.originKey }),
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.url !== undefined ? { url: p.url } : {}),
        ...(p.document ? { document: p.document } : {}),
      })
    }

    return {
      members: memberRows,
      released: [...releasedMap.values()],
      gaps: [...gaps],
    }
  }

  private async handleStatus(args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const cat = await this.catalog.status(signal)
    const activeTasks = [...this.tasks.values()].filter((t) => !t.ended).map((t) => t.id)
    const gateway = sanitizeGateway(cat, activeTasks)
    // Reserve room for the requested operation even with many unrelated active tasks.
    if (args.task || args.key) {
      const gatewayLimit = this.policy.settings.outputBytes - 720
      if (jsonBytes(gateway) > gatewayLimit) delete gateway.install
      if (jsonBytes(gateway) > gatewayLimit) delete gateway.preferred
      if (jsonBytes(gateway) > gatewayLimit) gateway.tasks = activeTasks.filter(id => id === args.task)
      if (jsonBytes(gateway) > gatewayLimit) gateway.coverage = []
    }

    // Variant 2: history by root key
    if (typeof args.key === 'string') {
      const page = this.ledger.history(
        { key: args.key, cursor: typeof args.cursor === 'string' ? args.cursor : undefined },
        { outputBytes: this.policy.settings.outputBytes, envelope: { ok: true, kind: 'history', ...gateway } },
      )
      return {
        ok: true,
        kind: 'history',
        ...gateway,
        history: page.history,
        ...(page.more ? { more: page.more } : {}),
      }
    }

    // Variant 1: summary
    if (typeof args.task !== 'string') {
      return {
        ok: true,
        kind: 'summary',
        ...gateway,
      }
    }

    // Variants 3-7: task details
    const t = this.tasks.get(args.task)
    if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')
    const cursor = typeof args.cursor === 'string' ? this.memberCursors.get(args.cursor) : undefined
    if (args.cursor && (!cursor || cursor.task !== t.id || cursor.until <= Date.now())) {
      fail('EXPIRED', 'locate', 'none', 'status')
    }

    const after = typeof args.after === 'string' ? args.after : undefined
    const fromKey = typeof args.from === 'string' ? args.from : undefined
    const openerFilter = typeof args.opener === 'string' ? args.opener : undefined
    const proofFor = typeof args.proofFor === 'string' ? args.proofFor : undefined
    const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 0

    if (proofFor && !t.members.has(proofFor)) {
      fail('NOT_FOUND', 'locate', 'none', 'status')
    }

    // Optional wait for task events after watermark
    if (after && waitMs > 0) {
      const afterSeq = parseEventSeq(after)
      const deadline = Date.now() + waitMs
      while (t.eventSeq <= afterSeq && Date.now() < deadline && !t.ended && !t.stopping) {
        guard(signal)
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            t.eventWaiters.delete(finish)
            signal.removeEventListener('abort', finish)
            resolve()
          }
          const timer = setTimeout(finish, Math.min(remaining, 250))
          t.eventWaiters.add(finish)
          signal.addEventListener('abort', finish, { once: true })
        })
      }
    }

    // Optional wait for popup matching `from`
    let snap = await this.collectTaskSnapshot(t, { proofFor, signal })
    if (fromKey && waitMs > 0) {
      const matchesPopup = (rows: Array<Record<string, unknown>>) =>
        rows.some(
          (r) =>
            r.access === 'popup' &&
            (!openerFilter || r.opener === openerFilter) &&
            (r.originKey === fromKey || r.reason === 'ORIGIN_UNCONFIRMED'),
        )
      const deadline = Date.now() + waitMs
      while (!matchesPopup(snap.members) && Date.now() < deadline && !t.ended && !t.stopping) {
        guard(signal)
        await delay(Math.min(75, Math.max(1, deadline - Date.now())), undefined, { signal })
        snap = await this.collectTaskSnapshot(t, { proofFor, signal })
      }
    }

    let phase: TaskPhase = 'ready'
    if (t.stopping) phase = t.ended ? 'finished' : 'stopping'
    else if (t.ended) phase = 'finished'
    else if (t.sealed) phase = 'sealed'
    else if ([...t.members.values()].some((m) => m.pausedForReview)) phase = 'review'

    const afterSeq = parseEventSeq(after)
    const filteredEvents = after
      ? t.events.filter((ev) => ev.seq > afterSeq).slice(-128)
      : t.events.slice(-128)
    const latestAfter = `tev_${t.eventSeq}`
    const history = this.ledger.taskHistory(t.id, 64)

    if (cursor) {
      const index = snap.members.findIndex(row => row.item === cursor.item)
      if (index < 0) fail('EXPIRED', 'locate', 'none', 'status')
      snap.members = snap.members.slice(index)
    }
    return budgetTaskStatus({
      ok: true,
      kind: 'task',
      ...gateway,
      task: t.id,
      members: snap.members,
      phase,
      ...(t.sealed ? { sealed: true } : {}),
      ...(snap.released.length ? { released: { pages: snap.released } } : {}),
      ...(filteredEvents.length ? { events: filteredEvents } : {}),
      after: latestAfter,
      ...(history.length ? { history } : {}),
      ...(snap.gaps.length ? { gaps: snap.gaps } : {}),
    }, this.policy.settings.outputBytes, item => {
      const id = token('mcur')
      if (this.memberCursors.size >= 128) this.memberCursors.delete(this.memberCursors.keys().next().value!)
      this.memberCursors.set(id, { task: t.id, item, until: Date.now() + 60_000 })
      return id
    })
  }

  // --- Independent High-Priority Fence: `stop` ---

  private async handleStop(args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const taskId = args.task as string
    const itemId = typeof args.item === 'string' ? args.item : undefined
    const t = this.tasks.get(taskId)
    if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')

    const receipt = token('rcpt')

    // Stop single member
    if (itemId) {
      const m = t.members.get(itemId)
      if (!m) fail('NOT_FOUND', 'locate', 'none', 'status')

      m.stopEpoch++
      m.lost = 'USER_STOPPED'
      this.retirePage(m)
      this.recordTaskEvent(t, { kind: 'detached', tab: m.item })

      const pages: ReportPage[] = []
      if (m.mode === 'isolated') {
        const w = m.worker
        if (w) {
          await w.fenceStop(m.item)
          await w.release(m.item, false).catch(() => {})
        }
        const pageRep: ReportPage = {
          item: m.item,
          retained: false,
          disposition: 'stopped',
          detached: true,
          reason: 'USER_STOPPED',
        }
        t.history.set(m.item, pageRep)
        m.worker = undefined
        m.access = 'lost'
        t.members.delete(m.item)
        t.revision++
        pages.push(pageRep)
      } else {
        // Daily member: urgent stop fence on bridge, NEVER closes daily tab!
        let remotePage: ReportPage | undefined
        if (t.bridge) {
          const res = await t.bridge.stop<RemoteMember>({ task: t.id, member: m.item }, signal).catch(() => undefined)
          if (res) remotePage = toReportPage({ ...res, retained: true })
        }
        await this.forgetMember(m, 'USER_STOPPED', true)
        pages.push(
          remotePage ?? {
            item: m.item,
            ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
            ...(m.window !== undefined ? { window: m.window } : {}),
            ...(m.group !== undefined ? { group: m.group } : {}),
            retained: true,
            disposition: 'retained',
            detached: true,
            reason: 'USER_STOPPED',
          },
        )
      }

      return {
        ok: true,
        receipt,
        effect: 'done',
        report: { pages },
      }
    }

    // Stop whole task immediately (preserves sibling tasks, NEVER closes daily tabs!)
    t.stopEpoch++
    t.stopping = 'USER_STOPPED'
    for (const wake of t.eventWaiters) wake()

    const liveMembers = [...t.members.values()]
    for (const m of liveMembers) {
      m.stopEpoch++
      m.lost = 'USER_STOPPED'
      this.retirePage(m)
    }

    const fenceOps: Array<Promise<unknown>> = []
    let dailyReport: Report | undefined

    if (t.isolatedWorker) {
      const worker = t.isolatedWorker
      fenceOps.push(
        worker
          .fenceStop()
          .then(() => worker.close())
          .catch(() => {}),
      )
      t.isolatedWorker = undefined
    }

    if (t.bridge) {
      fenceOps.push(
        t.bridge
          .stop<RemoteReport>({ task: t.id }, signal)
          .then((res) => {
            dailyReport = toReport(res)
          })
          .catch(() => {}),
      )
    }

    await Promise.all(fenceOps)

    const pagesMap = new Map<string, ReportPage>()
    for (const p of dailyReport?.pages ?? []) pagesMap.set(p.item, { ...p, retained: true })

    for (const m of liveMembers) {
      if (m.mode === 'daily') {
        await this.releaseDailyWorker(m).catch(() => {})
        if (m.tabHandle) this.byTabHandle.delete(m.tabHandle)
        if (!pagesMap.has(m.item)) {
          pagesMap.set(m.item, {
            item: m.item,
            ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
            ...(m.window !== undefined ? { window: m.window } : {}),
            ...(m.group !== undefined ? { group: m.group } : {}),
            retained: true,
            disposition: 'retained',
            detached: true,
            reason: 'USER_STOPPED',
          })
        }
      } else {
        m.worker = undefined
        if (!pagesMap.has(m.item)) {
          pagesMap.set(m.item, {
            item: m.item,
            retained: false,
            disposition: 'stopped',
            detached: true,
            reason: 'USER_STOPPED',
          })
        }
      }
      m.access = 'lost'
      t.members.delete(m.item)
      t.history.set(m.item, pagesMap.get(m.item)!)
    }

    for (const [k, v] of t.history) {
      if (!pagesMap.has(k)) pagesMap.set(k, v)
    }

    t.ended = Date.now()
    const finalReport: Report = {
      pages: [...pagesMap.values()],
      ...(dailyReport?.unmanaged ? { unmanaged: dailyReport.unmanaged } : {}),
    }
    t.summary = finalReport
    this.ledger.expireTask(t.id)

    return {
      ok: true,
      receipt,
      effect: 'done',
      report: finalReport,
    }
  }

  // --- Root Tools: `begin`, `open`, `attach`, `review`, `group`, `deliver`, `release`, `close`, `finish`, `show`, `export_file`, `download` ---

  // Save only replies that can be sent unchanged on replay. Evidence may be
  // larger than the inline budget, especially for an interrupted page action.
  private checkedFault(name: Name, args: Record<string, unknown>, fault: Fault): Fault {
    const limit = this.policy.settings.outputBytes
    if (jsonBytes(fault) > limit) {
      for (const key of ['events', 'after', 'title', 'url', 'document', 'candidates', 'report', 'artifact', 'gaps', 'reason'] as const) {
        delete fault[key]
        if (jsonBytes(fault) <= limit) break
      }
      if (jsonBytes(fault) > limit && fault.pending) {
        const { id, kind, type, multiple } = fault.pending
        fault.pending = { id, kind, type, multiple }
      }
    }
    try {
      return this.validateReply(name, args, fault, limit) as Fault
    } catch {
      const sent = fault.effect !== 'none'
      return this.validateReply(name, args, {
        ok: false, code: 'TOOL_FAILED', stage: 'encode', effect: sent ? 'unknown' : 'none',
        next: sent ? 'outcome' : 'status', key: args.key, receipt: fault.receipt,
      }, limit) as Fault
    }
  }

  private async runRootOp(
    tool: Name,
    args: Record<string, unknown>,
    opts: { scope: string; task?: string; item?: string; profile?: string },
    exec: (receipt: string) => Promise<Reply>,
  ): Promise<Reply> {
    const key = args.key as string
    const res = this.ledger.reserve({
      scope: opts.scope,
      key,
      tool,
      args,
      task: opts.task,
      item: opts.item,
      profile: opts.profile,
    })

    if (res.status === 'replay') return res.reply
    if (res.status === 'in_flight') {
      fail('BUSY', 'reserve', 'none', 'wait', {
        key,
        receipt: res.record.receipt,
        ...(opts.task ? { task: opts.task } : {}),
        ...(opts.item ? { item: opts.item } : {}),
      })
    }
    if (res.status === 'pending') {
      fail('PROMPT', 'dispatch', 'unknown', 'answer', {
        key,
        receipt: res.record.receipt,
        ...(res.record.entry.task ? { task: res.record.entry.task } : {}),
        ...(res.record.entry.item ? { item: res.record.entry.item } : {}),
        page: res.record.entry.page,
        pending: res.record.entry.pending,
        needs: 'answer',
      })
    }

    const receipt = res.record.receipt
    try {
      const reply = await exec(receipt)
      this.validateReply(tool, args, { ...reply.data, replayed: true }, this.policy.settings.outputBytes)
      this.ledger.settle(receipt, reply)
      return reply
    } catch (e) {
      const currentEntry = this.ledger.getByReceipt(receipt)
      const wasDispatched = currentEntry?.state === 'sent' || currentEntry?.state === 'pending'
      const projected = project(e, tool, {
        append: Array.isArray(args.append),
        key,
        receipt,
        task: opts.task ?? currentEntry?.task,
        item: opts.item ?? currentEntry?.item,
        ...(wasDispatched ? { effect: e instanceof AsideError && e.fault.effect !== 'none' ? e.fault.effect : 'unknown' } : {}),
      })
      if (wasDispatched && projected.effect === 'none') {
        projected.effect = 'unknown'
        projected.next = 'outcome'
      }
      const fault = this.checkedFault(tool, args, projected)
      if (!wasDispatched && fault.effect === 'none') {
        this.ledger.releasePredecessorOnNotSent(receipt, { data: fault }, { code: fault.code, stage: fault.stage, next: fault.next })
      } else {
        this.ledger.settle(receipt, { data: fault })
      }
      throw new AsideError(fault)
    }
  }

  private async handleBegin(args: Record<string, unknown>, _signal: AbortSignal): Promise<Reply> {
    return this.runRootOp('begin', args, { scope: 'root' }, async (receipt) => {
      const key = args.key as string
      const hasDailyArgs =
        args.profile !== undefined || args.window !== undefined || args.group !== undefined
      const mode =
        (args.mode as 'daily' | 'incognito' | 'isolated' | undefined) ??
        (hasDailyArgs ? 'daily' : this.policy.settings.mode)

      let profile: string | undefined
      let preset: PresetConfig | undefined
      let plan: TaskPlan | undefined

      if (mode === 'isolated') {
        preset = this.resolvePreset(typeof args.preset === 'string' ? args.preset : undefined)
      } else {
        const group = args.group as TaskPlan['group']
        const existingRef = group && 'existing' in group ? group.existing : undefined
        profile = this.resolveProfile(
          typeof args.profile === 'string' ? args.profile : undefined,
          existingRef,
        )
        plan = {
          window: typeof args.window === 'number' ? args.window : undefined,
          group,
        }
      }

      const t = this.createTask({ mode, profile, preset, plan })
      this.ledger.bindTask(receipt, t.id, undefined, profile)
      this.ledger.markSent(receipt, { task: t.id, profile })

      if (mode !== 'isolated') {
        try {
          await this.activateDailyTask(t)
        } catch (e) {
          this.loseTask(t, errorCode(e))
          throw attachBridgeReport(e, 'begin')
        }
      }

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          task: t.id,
          mode: t.mode,
          ...(t.profile ? { profile: t.profile } : {}),
        },
      }
    })
  }

  private async openMemberInTask(opts: {
    t: Task
    mode: 'daily' | 'isolated'
    url: string
    confidential: boolean
    preset?: PresetConfig
    context?: ContextSelector
    keep?: 'temporary' | 'result'
    window?: number
    opKey: string
    scope: string
    signal: AbortSignal
  }): Promise<Member> {
    const { t, mode, url, confidential, preset, context, keep, window, opKey, scope, signal } = opts
    if (t.mode === 'incognito') fail('PRIVATE_READ_ONLY', 'authorize', 'none', 'stop')
    if (t.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')
    if (t.stopping || t.ended || t.finishing || this.closed) fail('STOPPED', 'reserve', 'none', 'stop')

    const activeWorkers = [...this.members.values()].filter((m) => m.worker && !m.lost).length
    if (t.members.size >= 64 || this.initializing >= 4 || activeWorkers + this.initializing >= 16) {
      fail('OVER_BUDGET', 'reserve', 'none', 'stop')
    }

    this.initializing++
    let m: Member | undefined
    let remote: RemoteMember | undefined
    try {
      guard(signal)

      if (mode === 'isolated') {
        const worker = this.ensureIsolatedWorker(t)
        const item = token('item')
        const effectiveContext: ContextSelector | undefined =
          context ?? (this.policy.settings.isolation === 'fresh' ? { fresh: true } : undefined)
        const roots = preset?.storageFile ? await this.roots() : undefined
        const init = await worker.init({
          tab: item,
          url,
          mode: 'isolated',
          confidential,
          context: effectiveContext,
          preset,
          roots,
          policy: { replace: this.policy.replace, settings: this.policy.settings },
        })
        if (t.stopping || t.ended || t.finishing) {
          await worker.release(item, false).catch(() => {})
          fail('STOPPED', 'reserve', 'none', 'stop')
        }
        m = this.registerMember({
          task: t,
          item,
          mode: 'isolated',
          access: 'control',
          source: 'isolated',
          context: init.context,
          worker,
          title: init.title,
          url: init.url,
          document: init.document,
        })
        return m
      }

      // Daily mode open
      const bridge = await this.activateDailyTask(t)
      guard(signal)
      const pageToken = ticket('tab', t.profile)
      remote = await bridge.request<RemoteMember>(
        'open',
        {
          task: t.id,
          scope,
          op: opKey,
          pageToken,
          url,
          window,
          disposition: keep,
        },
        signal,
      )
      if (!remote.page || remote.tabId === undefined) fail('TOOL_FAILED', 'reserve', 'unknown', 'outcome')

      const worker = (await this.pool.take()).bind(bridge, remote.page, () => {
        if (m && !m.lost) {
          void bridge.stop({ task: t.id, member: m.item }).catch(() => {})
          void this.forgetMember(m, 'OUTCOME_UNKNOWN', true)
        }
      })

      m = this.registerMember({
        task: t,
        item: remote.member,
        mode: 'daily',
        access: 'control',
        source: (remote.source as Member['source']) ?? (keep === 'result' ? 'result' : 'temporary'),
        tabHandle: remote.page,
        tabId: remote.tabId,
        window: remote.windowId ?? remote.window,
        group: remote.groupId ?? remote.group,
        placement: remote.placement,
        reason: remote.reason,
        worker,
      })

      const init = await worker.init({
        tab: m.item,
        url: 'about:blank',
        mode: 'daily',
        tabId: m.tabId,
        document: remote.location?.documentId ?? remote.document,
        confidential,
        policy: { replace: this.policy.replace, settings: this.policy.settings },
        profile: t.profile,
      })
      guard(signal)

      const ready = await bridge.request<{ generation: string }>('ready', {
        task: t.id,
        scope,
        op: opKey,
        page: m.tabHandle,
      })
      m.extensionGen = ready.generation
      m.title = init.title
      m.url = init.url
      m.document = init.document
      return m
    } catch (e) {
      if (m) {
        if (remote && t.bridge) {
          await t.bridge
            .request('abort', {
              task: t.id,
              scope,
              op: opKey,
              member: m.item,
              cause: errorCode(e),
              stage: 'pageReady',
            })
            .catch(() => {})
        }
        await this.forgetMember(m, errorCode(e), mode === 'daily')
      }
      throw attachBridgeReport(e, 'pageReady')
    } finally {
      this.initializing--
    }
  }

  private async handleOpen(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const existingTaskId = typeof args.task === 'string' ? args.task : undefined
    const scope = existingTaskId ? `task:${existingTaskId}` : 'root'

    return this.runRootOp('open', args, { scope, task: existingTaskId }, async (receipt) => {
      const key = args.key as string
      let t: Task
      let createdNewTask = false

      if (existingTaskId) {
        const found = this.tasks.get(existingTaskId)
        if (!found) fail('NOT_FOUND', 'locate', 'none', 'status')
        if (found.ended || found.stopping || found.finishing) fail('STOPPED', 'reserve', 'none', 'stop')
        if (found.mode === 'incognito') fail('PRIVATE_READ_ONLY', 'authorize', 'none', 'stop')
        if (found.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')
        t = found
      } else {
        const hasDailyArgs =
          args.profile !== undefined ||
          args.window !== undefined ||
          args.group !== undefined ||
          args.keep !== undefined
        const requestedMode = args.mode as 'daily' | 'isolated' | undefined
        const mode: 'daily' | 'isolated' =
          requestedMode ?? (hasDailyArgs ? 'daily' : this.policy.settings.mode)

        let profile: string | undefined
        let preset: PresetConfig | undefined
        let plan: TaskPlan | undefined

        if (mode === 'isolated') {
          if (args.keep !== undefined || args.window !== undefined || args.profile || args.group) {
            fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
          }
          preset = this.resolvePreset(typeof args.preset === 'string' ? args.preset : undefined)
        } else {
          const group = args.group as TaskPlan['group']
          const existingRef = group && 'existing' in group ? group.existing : undefined
          profile = this.resolveProfile(
            typeof args.profile === 'string' ? args.profile : undefined,
            existingRef,
          )
          plan = {
            window: typeof args.window === 'number' ? args.window : undefined,
            group,
          }
        }
        t = this.createTask({ mode, profile, preset, plan })
        createdNewTask = true
      }

      const targetMode: 'daily' | 'isolated' =
        args.mode === 'isolated'
          ? 'isolated'
          : args.mode === 'daily'
            ? 'daily'
            : t.mode === 'isolated'
              ? 'isolated'
              : 'daily'

      if (targetMode === 'daily' && t.mode === 'isolated') {
        fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
      }
      if (targetMode === 'isolated' && (args.keep !== undefined || args.window !== undefined)) {
        fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
      }

      const preset =
        typeof args.preset === 'string' ? this.resolvePreset(args.preset) : t.preset
      const { url, confidential } = this.resolveOpenUrl(
        args.url,
        targetMode === 'isolated' ? 'isolated' : t.profile!,
      )
      const context = args.context as ContextSelector | undefined
      const keep = args.keep as 'temporary' | 'result' | undefined
      const window = typeof args.window === 'number' ? args.window : undefined

      this.ledger.bindTask(receipt, t.id, undefined, t.profile)
      this.ledger.markSent(receipt, { task: t.id, profile: t.profile })

      try {
        const m = await this.openMemberInTask({
          t,
          mode: targetMode,
          url,
          confidential,
          preset,
          context,
          keep,
          window,
          opKey: key,
          scope: `task:${t.id}`,
          signal,
        })

        this.ledger.bindTask(receipt, t.id, m.item, t.profile)

        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            page: m.page!,
            task: t.id,
            item: m.item,
            mode: m.mode,
            ...(m.context ? { context: m.context } : {}),
            ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
            ...(m.group !== undefined ? { group: m.group } : {}),
            ...(m.window !== undefined ? { window: m.window } : {}),
            ...(m.placement ? { placement: m.placement } : {}),
            ...(m.reason ? { reason: m.reason } : {}),
            ...(m.title !== undefined ? { title: m.title } : {}),
            ...(m.url !== undefined ? { url: m.url } : {}),
            ...(m.document ? { document: m.document } : {}),
            recovery: 'connection',
          },
        }
      } catch (e) {
        if (createdNewTask && t.members.size === 0) {
          this.loseTask(t, errorCode(e))
        }
        throw e
      }
    })
  }

  private async handleAttach(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const existingTaskId = typeof args.task === 'string' ? args.task : undefined
    const scope = existingTaskId ? `task:${existingTaskId}` : 'root'

    return this.runRootOp('attach', args, { scope, task: existingTaskId }, async (receipt) => {
      const key = args.key as string
      const tabToken = args.tab as string
      const requireCurrent = args.requireCurrent === true

      // 1. Check popup candidate adoption
      const popup = this.popups.get(tabToken)
      if (popup) {
        if (!existingTaskId || popup.task.id !== existingTaskId) {
          fail('INVALID_ARGUMENT', 'validate', 'none', 'fix', {
            reason: 'attaching a popup requires its owning task ID',
          })
        }
        const t = popup.task
        if (t.ended || t.stopping || t.finishing) fail('STOPPED', 'reserve', 'none', 'stop')
        if (t.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')

        this.ledger.bindTask(receipt, t.id, undefined, t.profile)
        this.popups.delete(tabToken)

        if (popup.isolated) {
          this.ledger.markSent(receipt)
          const worker = this.ensureIsolatedWorker(t)
          const item = token('item')
          const init = await worker.init({
            tab: item,
            url: 'about:blank',
            mode: 'isolated',
            popup: tabToken,
            confidential: false,
            policy: { replace: this.policy.replace, settings: this.policy.settings },
          })
          const m = this.registerMember({
            task: t,
            item,
            mode: 'isolated',
            access: 'control',
            source: 'isolated',
            context: init.context,
            worker,
            title: init.title,
            url: init.url,
            document: init.document,
          })
          this.ledger.bindTask(receipt, t.id, m.item)
          return {
            data: {
              ok: true,
              key,
              receipt,
              effect: 'done',
              page: m.page!,
              task: t.id,
              item: m.item,
              mode: 'isolated',
              ...(m.context ? { context: m.context } : {}),
              title: m.title,
              url: m.url,
              document: m.document,
              recovery: 'connection',
            },
          }
        }

        // Daily popup adoption
        const m = await this.claimDailyTab({
          t,
          receipt,
          candidateKey: popup.candidateKey,
          fromPage: popup.opener.tabHandle,
          generation: popup.opener.extensionGen,
          requireCurrent,
          opKey: key,
          scope: `task:${t.id}`,
          signal,
        })
        this.ledger.bindTask(receipt, t.id, m.item, t.profile)
        return this.startReply(key, receipt, m)
      }

      // 2. Check existing layout member in task
      const layoutMember = this.byTabHandle.get(tabToken) ?? this.members.get(tabToken)
      if (layoutMember && layoutMember.mode === 'daily') {
        const t = layoutMember.task
        if (existingTaskId && t.id !== existingTaskId) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
        if (t.ended || t.stopping || t.finishing) fail('STOPPED', 'reserve', 'none', 'stop')
        if (t.mode === 'incognito') fail('PRIVATE_READ_ONLY', 'authorize', 'none', 'stop')
        if (t.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')

        if (layoutMember.access === 'control' && layoutMember.worker && layoutMember.page && !layoutMember.lost) {
          this.ledger.bindTask(receipt, t.id, layoutMember.item, t.profile)
          this.ledger.markSent(receipt, { task: t.id, item: layoutMember.item, profile: t.profile })
          return this.startReply(key, receipt, layoutMember)
        }

        this.ledger.bindTask(receipt, t.id, layoutMember.item, t.profile)
        const upgraded = await this.claimDailyTab({
          t,
          receipt,
          prior: layoutMember,
          requireCurrent,
          opKey: key,
          scope: `task:${t.id}`,
          signal,
        })
        return this.startReply(key, receipt, upgraded)
      }

      // 3. Existing Chrome tab candidate from `tabs`
      const cand = this.catalog.resolveTab(tabToken)
      if (cand.incognito) fail('PRIVATE_READ_ONLY', 'authorize', 'none', 'stop')

      let t: Task
      let createdNewTask = false
      if (existingTaskId) {
        const found = this.tasks.get(existingTaskId)
        if (!found) fail('NOT_FOUND', 'locate', 'none', 'status')
        if (found.ended || found.stopping || found.finishing) fail('STOPPED', 'reserve', 'none', 'stop')
        if (found.mode !== 'daily') fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
        if (found.profile !== cand.profile) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
        if (found.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')
        t = found
      } else {
        t = this.createTask({ mode: 'daily', profile: cand.profile })
        createdNewTask = true
      }

      this.ledger.bindTask(receipt, t.id, undefined, t.profile)

      try {
        const m = await this.claimDailyTab({
          t,
          receipt,
          candidateKey: cand.key,
          requireCurrent,
          opKey: key,
          scope: `task:${t.id}`,
          signal,
        })
        this.ledger.bindTask(receipt, t.id, m.item, t.profile)
        return this.startReply(key, receipt, m)
      } catch (e) {
        if (createdNewTask && t.members.size === 0) {
          this.loseTask(t, errorCode(e))
          await t.bridge?.stop({ task: t.id }).catch(() => {})
        }
        throw e
      }
    })
  }

  private async claimDailyTab(opts: {
    t: Task
    receipt: string
    candidateKey?: string
    prior?: Member
    fromPage?: string
    generation?: string
    requireCurrent: boolean
    opKey: string
    scope: string
    signal: AbortSignal
  }): Promise<Member> {
    const { t, receipt, candidateKey, prior, fromPage, generation, requireCurrent, opKey, scope, signal } = opts
    const bridge = await this.activateDailyTask(t).catch(e => {
      fail(errorCode(e), 'reserve', 'none', 'status')
    })
    let remote: RemoteMember | undefined
    let m: Member | undefined
    try {
      guard(signal)
      remote = await bridge.request<RemoteMember>(
        'claim',
        {
          task: t.id,
          scope,
          op: opKey,
          pageToken: ticket('tab', t.profile),
          candidate: candidateKey,
          member: prior?.item,
          fromPage,
          generation,
          requireCurrent,
          current: requireCurrent,
        },
        signal,
      ).catch(error => {
        // Only the extension can confirm rejection before acquiring the tab.
        // A lost reply may hide a successful claim, so it still counts as sent.
        if (error.claimRejected) fail(errorCode(error), 'reserve', 'none')
        this.ledger.markSent(receipt)
        throw error
      })
      this.ledger.markSent(receipt)
      if (!remote.page || remote.tabId === undefined) fail('TOOL_FAILED', 'reserve', 'unknown', 'outcome')

      const worker = (await this.pool.take()).bind(bridge, remote.page, () => {
        if (m && !m.lost) {
          void bridge.stop({ task: t.id, member: m.item }).catch(() => {})
          void this.forgetMember(m, 'OUTCOME_UNKNOWN', true)
        }
      })

      m = this.registerMember({
        task: t,
        item: remote.member,
        mode: 'daily',
        access: 'control',
        source: (remote.source as Member['source']) ?? 'borrowed',
        tabHandle: remote.page,
        tabId: remote.tabId,
        window: remote.windowId ?? remote.window,
        group: remote.groupId ?? remote.group,
        placement: remote.placement,
        reason: remote.reason,
        worker,
      })

      const init = await worker.init({
        tab: m.item,
        url: 'about:blank',
        mode: 'daily',
        tabId: m.tabId,
        document: remote.location?.documentId ?? remote.document,
        confidential: false,
        policy: { replace: this.policy.replace, settings: this.policy.settings },
        profile: t.profile,
      })
      guard(signal)

      const ready = await bridge.request<{ generation: string }>('ready', {
        task: t.id,
        scope,
        op: opKey,
        page: m.tabHandle,
      })
      m.extensionGen = ready.generation
      m.title = init.title
      m.url = init.url
      m.document = init.document
      return m
    } catch (e) {
      if (m) {
        if (remote) {
          await bridge
            .request('abort', {
              task: t.id,
              scope,
              op: opKey,
              member: m.item,
              preserveMember: Boolean(prior),
              cause: errorCode(e),
              stage: 'pageReady',
            })
            .catch(() => {})
        }
        await this.forgetMember(m, errorCode(e), true)
      }
      throw attachBridgeReport(e, 'attach')
    }
  }

  private startReply(key: string, receipt: string, m: Member): Reply {
    return {
      data: {
        ok: true,
        key,
        receipt,
        effect: 'done',
        page: m.page!,
        task: m.task.id,
        item: m.item,
        mode: m.mode,
        ...(m.context ? { context: m.context } : {}),
        ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
        ...(m.group !== undefined ? { group: m.group } : {}),
        ...(m.window !== undefined ? { window: m.window } : {}),
        ...(m.placement ? { placement: m.placement } : {}),
        ...(m.reason ? { reason: m.reason } : {}),
        ...(m.title !== undefined ? { title: m.title } : {}),
        ...(m.url !== undefined ? { url: m.url } : {}),
        ...(m.document ? { document: m.document } : {}),
        recovery: 'connection',
      },
    }
  }

  private async handleReview(args: Record<string, unknown>): Promise<Reply> {
    const taskId = args.task as string
    const itemId = args.item as string
    const reviewToken = args.review as string
    return this.runRootOp('review', args, { scope: `task:${taskId}`, task: taskId, item: itemId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      const m = t?.members.get(itemId)
      if (!t || !m || m.lost || t.ended || t.stopping || m.stopEpoch !== t.stopEpoch) {
        fail('STOPPED', 'authorize', 'none', 'stop')
      }
      // NEVER unlock uncertain/unresolved operations via review!
      if (m.uncertain) {
        fail('UNRESOLVED', 'reserve', 'none', 'reconcile', {
          reason: 'review cannot unlock an operation with unknown outcome',
        })
      }
      if (!m.pausedForReview || m.reviewToken !== reviewToken) {
        fail('STALE_REF', 'locate', 'none', 'status')
      }
      if (!m.reviewInspected) {
        fail('NOT_RETURNED', 'authorize', 'none', 'handoff', {
          reason: 're-inspect the page after human return before acknowledging review',
        })
      }

      this.ledger.markSent(receipt, { task: t.id, item: m.item })
      m.pausedForReview = false
      m.reviewToken = undefined
      m.reviewInspected = false
      const nextPage = this.mintPage(m)

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          page: nextPage,
          task: t.id,
          item: m.item,
          ...(m.title !== undefined ? { title: m.title } : {}),
          ...(m.url !== undefined ? { url: m.url } : {}),
          ...(m.document ? { document: m.document } : {}),
        },
      }
    })
  }

  private async handleAppendGroup(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    return this.runRootOp('group', args, { scope: 'root' }, async receipt => {
      const key = args.key as string
      const append = args.append as string[]
      const target = this.catalog.resolveGroup(args.existing as string)
      const { profile } = target
      const bridge = await this.catalog.connection(profile)
      if (!this.appendSupport.has(bridge)) {
        const features = await bridge.request<{ orderedAppend?: boolean }>('features', {}, signal)
        this.appendSupport.set(bridge, features.orderedAppend === true)
      }
      if (!this.appendSupport.get(bridge)) fail('UPGRADE_REQUIRED', 'validate', 'none', 'stop')
      const t = this.createTask({ mode: target.incognito ? 'incognito' : 'daily', profile })
      t.bridge = bridge
      t.append = { phase: 'preparing' }
      this.ledger.bindTask(receipt, t.id, undefined, profile)
      const task = t.id
      const capacity = appendCapacity(this.policy.settings.outputBytes, { key, task, receipt, profile })
      const candidates: ReturnType<Catalog['resolveTab']>[] = []
      let begun = false
      let dispatched = false
      try {
        if (append.length > capacity) fail('OVER_BUDGET', 'validate', 'none', 'fix', {
          reason: `At most ${capacity} tabs fit the current outputBytes budget.`,
        })
        for (const [index, id] of append.entries()) {
          try {
            const tab = this.catalog.resolveTab(id)
            if (tab.profile !== profile || tab.incognito !== !!target.incognito) fail('WRONG_PROFILE')
            candidates.push(tab)
          } catch (error) {
            const code = errorCode(error)
            fail(code, 'locate', 'none', 'status', {
              batch: { verified: false, results: append.map((_, i) =>
                ({ state: 'failed', code: index === i ? code : 'NOT_ATTEMPTED' })) },
            })
          }
        }
        guard(signal)
        begun = true
        await bridge.request('begin', {
          task, groupRef: target.key, orderedAppend: true, sessionKind: target.incognito ? 'incognito' : 'normal',
        }, signal)
        if (t.stopping || t.ended) fail('STOPPED', 'reserve', 'none', 'stop')
        const prepared = await bridge.request<{ plan?: string; batch?: AppendBatch; code?: string; index?: number }>(
          'prepareAppend', { task, candidates: candidates.map(c => c.key),
            moveWindow: !!args.moveWindow, permanent: !!args.permanent }, signal)
        if (!prepared.plan) {
          const code = prepared.code ?? 'STALE_GROUP'
          const hint = code === 'WINDOW_MISMATCH' ? ' Use moveWindow: true to move it to the group window.' :
            ['LAST_MEMBER', 'LAST_WINDOW_TAB'].includes(code) ? ' Set permanent: true only to allow source removal.' : ''
          fail(code, 'validate', 'none', 'fix', {
            batch: prepared.batch, reason: `append[${prepared.index ?? 0}] failed. No tabs moved.${hint}`,
          })
        }
        guard(signal)
        if (t.stopping || t.ended) fail('STOPPED', 'reserve', 'none', 'stop')
        this.ledger.markSent(receipt, { task, profile })
        dispatched = true
        t.append.phase = 'committing'
        const verified = (reply?: AppendReply) => reply?.effect === 'done' && reply.batch?.verified &&
          reply.batch.groupId === target.groupId && reply.batch.window === target.windowId &&
          reply.batch.results.length === candidates.length &&
          reply.batch.results.every((row, i) => row.state === 'completed' && row.tabId === candidates[i].tabId)
        let result: AppendReply
        try {
          result = await bridge.request<AppendReply>('commitAppend', { task, plan: prepared.plan, op: key }, signal)
        } catch {
          const saved = await bridge.request<AppendReply>('receipt', { task, op: key }).catch(() => undefined)
          if (saved?.sameEpoch && saved.state === 'settled' && verified(saved)) result = saved
          else result = { effect: 'unknown', code: 'OUTCOME_UNKNOWN', batch: { verified: false,
            results: candidates.map(c => ({ state: 'unknown', tabId: c.tabId, code: 'OUTCOME_UNKNOWN' })) } }
        }
        t.append.phase = 'ending'
        if (result.report) t.summary = toReport(result.report)
        if (verified(result)) {
          t.sealed = true
          return { data: { ok: true, task, key, receipt, effect: 'done', batch: result.batch } }
        }
        fail(result.code ?? 'LAYOUT_CHANGED', 'dispatch', result.effect === 'partial' ? 'partial' : 'unknown',
          'reconcile', { batch: { ...result.batch, verified: false } })
      } catch (error) {
        if (!dispatched && !(error instanceof AsideError)) fail(errorCode(error), 'validate', 'none', 'status')
        throw error
      } finally {
        if (!dispatched && begun) await bridge.request('discardAppend', { task }).catch(() => {})
        t.ended = Date.now()
        t.append.phase = 'ended'
        this.ledger.expireTask(task)
        for (const wake of t.eventWaiters) wake()
      }
    })
  }

  private async handleGroup(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    if ('append' in args) return this.handleAppendGroup(args, signal)
    const taskId = args.task as string
    return this.runRootOp('group', args, { scope: `task:${taskId}`, task: taskId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')
      if (!t.profile) fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
      if (t.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')
      if (t.ended || t.stopping || t.finishing) fail('STOPPED', 'reserve', 'none', 'stop')

      const change = args.change as Record<string, unknown>
      const bridge = await this.activateDailyTask(t)

      if ('add' in change && typeof change.add === 'string') {
        const cand = this.catalog.resolveTab(change.add)
        if (cand.profile !== t.profile) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
        this.ledger.markSent(receipt, { task: t.id, profile: t.profile })
        const r = await bridge
          .request<RemoteMember>(
            'group',
            {
              task: t.id,
              action: 'add',
              candidate: cand.key,
              moveWindow: change.moveWindow,
              permanent: change.permanent,
              name: change.name,
              color: change.color,
              layoutToken: ticket('tab', t.profile),
              op: key,
            },
            signal,
          )
          .catch((e) => {
            throw attachBridgeReport(e, 'layout')
          })
        if (!t.members.has(r.member)) {
          this.registerMember({
            task: t,
            item: r.member,
            mode: 'daily',
            access: 'layout',
            source: (r.source as Member['source']) ?? 'borrowed',
            tabHandle: r.ticket ?? r.page,
            tabId: r.tabId,
            window: r.windowId ?? r.window,
            group: r.groupId ?? r.group,
            placement: r.placement,
            reason: r.reason,
          })
        }
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            item: r.member,
            ...(r.ticket || r.page ? { tab: r.page ?? r.ticket } : {}),
            ...(r.tabId !== undefined ? { tabId: r.tabId } : {}),
            ...(r.windowId !== undefined ? { window: r.windowId } : {}),
            ...(r.placement ? { placement: r.placement } : {}),
            ...(r.reason ? { reason: r.reason } : {}),
          },
        }
      }

      if ('remove' in change && typeof change.remove === 'string') {
        const m = t.members.get(change.remove)
        if (!m || m.mode !== 'daily') fail('NOT_FOUND', 'locate', 'none', 'status')
        this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
        const r = await bridge
          .request<RemoteMember>('group', { task: t.id, action: 'remove', member: m.item, op: key }, signal)
          .catch((e) => {
            throw attachBridgeReport(e, 'layout')
          })
        if (m.access === 'layout') await this.forgetMember(m, 'STALE_REF', true)
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            item: m.item,
            ...(r.tabId !== undefined ? { tabId: r.tabId } : {}),
            ...(r.removedWindowId !== undefined ? { removedWindow: r.removedWindowId } : {}),
            ...(r.removedGroupId !== undefined ? { removedGroup: r.removedGroupId } : {}),
            ...(r.disposition ? { disposition: r.disposition } : {}),
          },
        }
      }

      if ('update' in change && change.update && typeof change.update === 'object') {
        const upd = change.update as { name?: string; color?: string }
        this.ledger.markSent(receipt, { task: t.id, profile: t.profile })
        const r = await bridge
          .request<{ name?: string; color?: string }>('group', { task: t.id, action: 'update', ...upd, op: key }, signal)
          .catch((e) => {
            throw attachBridgeReport(e, 'layout')
          })
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            ...(r.name ? { name: r.name } : {}),
            ...(r.color ? { color: r.color } : {}),
          },
        }
      }

      if ('keep' in change && typeof change.keep === 'string') {
        const m = t.members.get(change.keep)
        if (!m || m.mode !== 'daily') fail('NOT_FOUND', 'locate', 'none', 'status')
        this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
        await bridge
          .request('keep', { task: t.id, action: 'keep', member: m.item, op: key }, signal)
          .catch((e) => {
            throw attachBridgeReport(e, 'layout')
          })
        m.source = 'result'
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            item: m.item,
            ...(m.tabId !== undefined ? { tabId: m.tabId } : {}),
            disposition: 'result',
          },
        }
      }

      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    })
  }

  private async handleDeliver(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const taskId = args.task as string
    const expected = args.expected as string[]
    const includeBorrowed = args.includeBorrowed === true

    return this.runRootOp('deliver', args, { scope: `task:${taskId}`, task: taskId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')
      if (!t.profile) fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
      if (t.sealed) fail('PROTECTED', 'authorize', 'none', 'handoff')
      if (t.ended || t.stopping || t.finishing) fail('STOPPED', 'reserve', 'none', 'stop')

      const bridge = await this.activateDailyTask(t)
      this.ledger.markSent(receipt, { task: t.id, profile: t.profile })

      const res = await bridge
        .request<{
          sealed: true
          members: RemoteMember[]
          groups: number[]
          unmanaged?: Array<{ tabId: number; windowId?: number; window?: number; groupId?: number; group?: number }>
        }>(
          'deliver',
          {
            task: t.id,
            expected,
            includeBorrowed,
            op: key,
            scope: 'group',
          },
          signal,
        )
        .catch((e) => {
          throw attachBridgeReport(e, 'deliver')
        })

      t.sealed = true
      t.sealedItems = [...expected]
      t.revision++

      const unmanaged = (res.unmanaged ?? []).map((u) => ({
        tabId: u.tabId,
        window: u.windowId ?? u.window ?? 0,
        group: u.groupId ?? u.group ?? -1,
      }))

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          members: [...expected],
          unmanaged,
          groups: res.groups ?? [],
          sealed: true,
        },
      }
    })
  }

  private async handleRelease(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const taskId = args.task as string
    const itemId = args.item as string
    return this.runRootOp('release', args, { scope: `task:${taskId}`, task: taskId, item: itemId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      const m = t?.members.get(itemId)
      if (!t || !m) fail('NOT_FOUND', 'locate', 'none', 'status')
      if (m.closing || t.finishing) fail('BUSY', 'reserve', 'none', 'wait')
      if (t.ended || t.stopping) fail('STOPPED', 'reserve', 'none', 'stop')

      m.closing = true
      this.retirePage(m)
      this.ledger.markSent(receipt, { task: t.id, item: m.item })

      try {
        const timer = new AbortController()
        try {
          await Promise.race([m.queue.catch(() => {}), delay(5000, undefined, { signal: timer.signal })])
        } finally {
          timer.abort()
        }

        let pageRep: ReportPage
        if (m.mode === 'daily' && t.bridge) {
          await this.releaseDailyWorker(m).catch(() => {})
          const r = await t.bridge
            .request<RemoteMember>('release', { task: t.id, member: m.item, op: key }, signal)
            .catch((e) => {
              throw attachBridgeReport(e, 'release')
            })
          pageRep = toReportPage(r)
          await this.forgetMember(m, 'STALE_REF', true)
        } else {
          await this.forgetMember(m, 'STALE_REF', false)
          pageRep = {
            item: m.item,
            retained: false,
            disposition: 'released',
            detached: true,
          }
        }
        t.history.set(m.item, pageRep)
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            report: { pages: [pageRep] },
          },
        }
      } catch (e) {
        m.closing = false
        throw e
      }
    })
  }

  private async handleClose(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const taskId = args.task as string
    const itemId = args.item as string
    const proofTicket = args.proof as string

    return this.runRootOp('close', args, { scope: `task:${taskId}`, task: taskId, item: itemId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      const m = t?.members.get(itemId)
      if (!t || !m) fail('NOT_FOUND', 'locate', 'none', 'status')
      if (t.ended || t.stopping) fail('STOPPED', 'reserve', 'none', 'stop')
      if (m.closing || t.finishing) fail('BUSY', 'reserve', 'none', 'wait')
      if (this.byInspectPage.has(proofTicket)) fail('STALE_PAGE', 'locate', 'none', 'status')
      if (t.sealed || m.uncertain || m.pendingPrompt || m.waiting) {
        fail('PROTECTED', 'authorize', 'none', 'handoff')
      }

      if (m.mode === 'isolated') {
        const saved = m.proof
        m.proof = undefined
        const states = m.worker ? await m.worker.status().catch(() => [] as PageState[]) : []
        const st = states.find((s) => s.tab === m.item)
        if (
          !saved ||
          saved.key !== proofTicket ||
          saved.expires <= Date.now() ||
          saved.revision !== t.revision ||
          saved.stopEpoch !== m.stopEpoch ||
          !st ||
          st.closed ||
          st.prompt ||
          saved.doc !== st.document
        ) {
          fail('STALE_PROOF', 'locate', 'none', 'status')
        }

        m.closing = true
        this.retirePage(m)
        this.ledger.markSent(receipt, { task: t.id, item: m.item })
        await this.forgetMember(m, 'TARGET_CLOSED', false)
        const pageRep: ReportPage = {
          item: m.item,
          retained: false,
          disposition: 'closed',
          detached: true,
        }
        t.history.set(m.item, pageRep)
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            report: { pages: [pageRep] },
          },
        }
      }

      // Daily member close: verified via Chrome extension full-frame witness & fresh <=30s proof
      if (!t.bridge) fail('OFFLINE', 'authorize', 'none', 'status')
      m.closing = true
      this.ledger.markSent(receipt, { task: t.id, item: m.item })
      try {
        const res = await t.bridge
          .request<RemoteMember>(
            'closeTab',
            {
              task: t.id,
              page: m.tabHandle,
              member: m.item,
              closeProof: proofTicket,
              proof: proofTicket,
              op: key,
            },
            signal,
          )
          .catch((e) => {
            throw attachBridgeReport(e, 'close')
          })
        const pageRep = toReportPage(res)
        await this.forgetMember(m, 'TARGET_CLOSED', false)
        t.history.set(m.item, pageRep)
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            report: { pages: [pageRep] },
          },
        }
      } catch (e) {
        m.closing = false
        throw e
      }
    })
  }

  private async handleFinish(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const taskId = args.task as string
    return this.runRootOp('finish', args, { scope: `task:${taskId}`, task: taskId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')
      if (t.ended && t.summary) {
        this.ledger.markSent(receipt, { task: t.id })
        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            report: t.summary,
          },
        }
      }
      if (t.finishing) fail('BUSY', 'reserve', 'none', 'wait')

      t.finishing = true
      for (const m of t.members.values()) this.retirePage(m)

      const timer = new AbortController()
      try {
        await Promise.race([
          Promise.allSettled([...t.inflight]),
          delay(5000, undefined, { signal: timer.signal }),
        ])
      } finally {
        timer.abort()
      }

      this.ledger.markSent(receipt, { task: t.id })

      const liveMembers = [...t.members.values()]
      const pagesMap = new Map<string, ReportPage>()

      // 1. Close isolated worker cleanly
      if (t.isolatedWorker) {
        const worker = t.isolatedWorker
        t.isolatedWorker = undefined
        await worker.close().catch(() => {})
      }
      for (const m of liveMembers) {
        if (m.mode === 'isolated') {
          m.worker = undefined
          m.lost = 'TASK_ENDED'
          m.access = 'lost'
          t.members.delete(m.item)
          const pageRep: ReportPage = {
            item: m.item,
            retained: false,
            disposition: 'closed',
            detached: true,
          }
          t.history.set(m.item, pageRep)
          pagesMap.set(m.item, pageRep)
        }
      }

      // 2. Finish daily task on extension (retains results & borrowed tabs, closes only provably clean temporary tabs)
      let dailyReport: Report | undefined
      if (t.bridge) {
        // Release Playwright daily workers cleanly before extension finish
        for (const m of liveMembers) {
          if (m.mode === 'daily') await this.releaseDailyWorker(m).catch(() => {})
        }
        const raw = await t.bridge
          .request<RemoteReport>('finish', { task: t.id, op: key }, signal)
          .catch((e) => {
            throw attachBridgeReport(e, 'finish')
          })
        dailyReport = toReport(raw)
        for (const p of dailyReport.pages) {
          pagesMap.set(p.item, p)
          t.history.set(p.item, p)
        }
        for (const m of liveMembers) {
          if (m.mode === 'daily') {
            if (m.tabHandle) this.byTabHandle.delete(m.tabHandle)
            m.lost = 'TASK_ENDED'
            m.access = 'lost'
            t.members.delete(m.item)
          }
        }
      }

      for (const [k, v] of t.history) {
        if (!pagesMap.has(k)) pagesMap.set(k, v)
      }

      const finalReport: Report = {
        pages: [...pagesMap.values()],
        ...(dailyReport?.delivered !== undefined ? { delivered: dailyReport.delivered } : {}),
        ...(dailyReport?.unmanaged ? { unmanaged: dailyReport.unmanaged } : {}),
      }

      t.ended = Date.now()
      t.summary = finalReport
      this.ledger.expireTask(t.id)

      if (finalReport.delivered === false) {
        throw new AsideError({
          ok: false,
          code: 'DELIVERY_MISMATCH',
          stage: 'finish',
          effect: 'partial',
          next: 'status',
          key,
          receipt,
          task: t.id,
          report: finalReport,
        })
      }

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          report: finalReport,
        },
      }
    })
  }

  private async handleShow(args: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    return this.runRootOp('show', args, { scope: 'root' }, async (receipt) => {
      const key = args.key as string
      const tabRef = args.tab as string

      // Match active member (by item, page, or tabHandle)
      const m = this.members.get(tabRef) ?? this.byPage.get(tabRef) ?? this.byTabHandle.get(tabRef)
      if (m) {
        if (m.lost || m.task.ended || m.task.stopping) fail('STOPPED', 'reserve', 'none', 'stop')
        if (m.mode === 'isolated') fail('SCOPE_UNAVAILABLE', 'authorize', 'none', 'stop')
        const bridge = await this.activateDailyTask(m.task)
        this.ledger.bindTask(receipt, m.task.id, m.item, m.task.profile)
        this.ledger.markSent(receipt, { task: m.task.id, item: m.item, profile: m.task.profile })

        const res = await bridge
          .request<{
            shown: boolean
            active: boolean
            focused: boolean
            tabId: number
            window: number
            state: string
            at: number
            reason?: string
          }>('show', { member: m.item, task: m.task.id, scope: tabRef, op: key }, signal)
          .catch((e) => {
            throw attachBridgeReport(e, 'show')
          })

        if (m.access === 'control') {
          m.pausedForReview = true
          m.reviewToken = token('rev')
          m.reviewInspected = false
        }

        return {
          data: {
            ok: true,
            key,
            receipt,
            effect: 'done',
            shown: res.shown,
            active: res.active,
            focused: res.focused,
            tabId: res.tabId,
            window: res.window,
            state: res.state,
            at: res.at,
            ...(res.reason ? { reason: res.reason } : {}),
          },
        }
      }

      // Catalog tab candidate
      const cand = this.catalog.resolveTab(tabRef)
      const bridge = await this.catalog.connection(cand.profile)
      this.ledger.markSent(receipt, { profile: cand.profile })
      const res = await bridge
        .request<{
          shown: boolean
          active: boolean
          focused: boolean
          tabId: number
          window: number
          state: string
          at: number
          reason?: string
        }>('show', { candidate: cand.key, scope: tabRef, op: key }, signal)
        .catch((e) => {
          throw attachBridgeReport(e, 'show')
        })

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          shown: res.shown,
          active: res.active,
          focused: res.focused,
          tabId: res.tabId,
          window: res.window,
          state: res.state,
          at: res.at,
          ...(res.reason ? { reason: res.reason } : {}),
        },
      }
    })
  }

  private async handleExportFile(args: Record<string, unknown>): Promise<Reply> {
    return this.runRootOp('export_file', args, { scope: 'root' }, async (receipt) => {
      const key = args.key as string
      const artifactId = args.artifact as string
      const pathArg = typeof args.path === 'string' ? args.path : 'auto'
      const format = (args.format as 'original' | 'aria-yaml' | undefined) ?? 'original'

      const cached = this.ledger.artifacts.get(artifactId)

      let payload: Buffer
      let mime: string
      let ext: string

      if (format === 'aria-yaml') {
        if (cached.ariaYaml === undefined) {
          fail('UNSUPPORTED', 'validate', 'none', 'fix', {
            reason: 'artifact does not have an aria-yaml representation',
          })
        }
        payload = Buffer.from(cached.ariaYaml, 'utf8')
        mime = 'text/yaml'
        ext = 'yaml'
      } else {
        payload = cached.data
        mime = cached.info.mime
        ext = cached.filenameHint ?? extensionFromMime(mime)
      }

      const roots = await this.roots()
      checkOutput(roots, pathArg)

      this.ledger.markSent(receipt)
      const pub = publish(roots, pathArg, ext, payload)
      const sha256 = createHash('sha256').update(payload).digest('hex')

      const info: ArtifactInfo = {
        artifact: cached.info.artifact,
        bytes: payload.byteLength,
        mime,
        sha256,
        file: pub.file,
        uri: pub.uri,
        expiresAt: cached.info.expiresAt,
      }

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          artifact: info,
        },
        uri: pub.uri,
      }
    })
  }

  private async handleDownload(args: Record<string, unknown>, _signal: AbortSignal): Promise<Reply> {
    const taskId = args.task as string
    const downloadId = args.download as string
    const pathArg = typeof args.path === 'string' ? args.path : 'auto'
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined

    return this.runRootOp('download', args, { scope: `task:${taskId}`, task: taskId }, async (receipt) => {
      const key = args.key as string
      const t = this.tasks.get(taskId)
      if (!t) fail('NOT_FOUND', 'locate', 'none', 'status')
      if (t.ended || t.stopping) fail('STOPPED', 'reserve', 'none', 'stop')
      if (!t.isolatedWorker) {
        fail('UNSUPPORTED', 'authorize', 'none', 'stop', {
          reason: 'download export is only supported for isolated tasks',
        })
      }

      const dl = await t.isolatedWorker.getDownload(downloadId, timeoutMs)
      if (dl.state === 'in_progress') {
        fail('INCOMPLETE', 'publish', 'none', 'reconcile', { reason: 'download is still in progress' })
      }
      if (dl.state !== 'completed' || !dl.path) {
        fail('NOT_CAPTURED', 'publish', 'none', 'status', {
          reason: dl.error ?? `download state is ${dl.state}`,
        })
      }

      const data = readFileSync(dl.path)
      const roots = await this.roots()
      checkOutput(roots, pathArg)

      const rawExt = extname(dl.suggestedFilename).replace(/^\./, '').toLowerCase()
      const ext = rawExt && /^[a-z0-9]{1,12}$/.test(rawExt) ? rawExt : 'bin'

      this.ledger.markSent(receipt, { task: t.id, item: dl.item })
      const pub = publish(roots, pathArg, ext, data)

      const stored = this.ledger.artifacts.put({
        data,
        mime: 'application/octet-stream',
        task: t.id,
        item: dl.item,
        kind: 'download',
        filenameHint: ext,
      })

      const info: ArtifactInfo = {
        ...stored,
        file: pub.file,
        uri: pub.uri,
      }

      return {
        data: {
          ok: true,
          key,
          receipt,
          effect: 'done',
          artifact: info,
        },
        uri: pub.uri,
      }
    })
  }

  // --- Page Read Tools (NEVER consume `page` ticket) ---

  private resolvePageMember(pageToken: string): { member: Member; isCurrent: boolean; isLimitedPrompt: boolean } {
    const live = this.byPage.get(pageToken)
    if (live) {
      return {
        member: live,
        isCurrent: live.page === pageToken,
        isLimitedPrompt: live.pendingPrompt?.limitedPage === pageToken,
      }
    }
    const retired = this.retiredPages.get(pageToken)
    if (retired) {
      return { member: retired, isCurrent: false, isLimitedPrompt: false }
    }
    fail('STALE_PAGE', 'locate', 'none', 'status')
  }

  private async enqueueMember(m: Member, signal: AbortSignal, run: () => Promise<Reply>,
    cancelBeforeStart: (code: string, stage: string, next: 'wait' | 'status', extra?: { retryAfterMs: number }) => never,
  ): Promise<Reply> {
    if (m.waiting >= 32) return cancelBeforeStart('OVER_BUDGET', 'reserve', 'wait', { retryAfterMs: 100 })
    m.waiting++
    let started = false
    let cancelled = false
    let cancel!: () => void
    const early = new Promise<never>((_, reject) => {
      cancel = () => {
        if (started || cancelled) return
        cancelled = true
        try { cancelBeforeStart('CANCELLED', 'reserve', 'status') } catch (error) { reject(error) }
      }
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    const job = m.queue.then(async () => {
      started = true
      if (cancelled) return early
      return run()
    })
    const tail = job.then(() => {}, () => {})
    m.queue = tail
    m.task.inflight.add(tail)
    void tail.finally(() => {
      m.waiting--
      m.task.inflight.delete(tail)
    })
    try { return await Promise.race([job, early]) }
    finally { signal.removeEventListener('abort', cancel) }
  }

  private async handlePageRead(
    name: PageToolName,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Reply> {
    const pageToken = args.page as string
    const recovery = this.byInspectPage.get(pageToken)
    if (recovery && (name !== 'inspect' || args.cache || !['tree', 'text', 'exists'].includes(String(args.kind ?? 'tree')))) {
      fail('STALE_PAGE', 'locate', 'none', 'status')
    }
    const m = recovery?.member ?? this.resolvePageMember(pageToken).member
    const worker = m.worker
    const epoch = m.stopEpoch
    const taskEpoch = m.task.stopEpoch
    const pending = m.pendingPrompt?.prompt.id
    const review = m.reviewToken
    const generation = m.extensionGen
    return this.enqueueMember(m, signal, async () => {
      const t = m.task
      const check = () => {
        guard(signal)
        if (m.lost || t.stopping || t.ended || t.finishing || m.closing || this.closed ||
          epoch !== m.stopEpoch || taskEpoch !== t.stopEpoch) fail('STOPPED', 'authorize', 'none', 'stop')
        const valid = recovery
          ? m.uncertain && !m.pendingPrompt && !m.pausedForReview && m.inspectPage === pageToken &&
            m.document === recovery.document && recovery.epoch === m.stopEpoch
          : m.page === pageToken && !m.uncertain && m.pendingPrompt?.prompt.id === pending && m.reviewToken === review
        if (!valid || !worker || worker !== m.worker) fail('STALE_PAGE', 'locate', 'none', 'status')
      }
      check()
      if (generation !== m.extensionGen) fail('STALE_PAGE', 'locate', 'none', 'status')
      const bridge = m.mode === 'daily' ? t.bridge : undefined
      const reserved = ['inspect', 'logs', 'request'].includes(name) && args.cache ? this.ledger.artifacts.reserve() : undefined
      const auth = await bridge?.request<{ key: string; generation: string; document?: string }>('action', {
        page: m.tabHandle, task: t.id, tool: name, readOnly: true,
        budget: Math.max(5000, this.policy.settings.waitMs + 5000),
      }, signal)
      let reply: ActionReply | undefined
      try {
        try {
          check()
          if (recovery?.bridgeDocument && auth?.document !== recovery.bridgeDocument) {
            this.invalidateInspectPage(m)
            fail('STALE_PAGE', 'locate', 'none', 'status')
          }
          const settings: PageSettings = {
            roots: [], rules: this.fieldRulesFor(m), replace: recovery ? [] : this.policy.replace,
            runLocal: false, settings: this.policy.settings,
            profile: m.mode === 'daily' ? t.profile : 'isolated',
            actionKey: auth?.key, page: pageToken, document: recovery ? undefined : auth?.document,
            inspectArtifact: reserved, inspectDocument: recovery?.document,
          }
          reply = await worker!.run(m.item, { name, args }, settings, signal, async req => {
            if (req.kind === 'context_epoch') return {}
            fail('DENIED', 'authorize', 'none', 'allow')
          })
        } finally {
          if (bridge && auth) {
            try {
              const done = await bridge.request<{ generation: string }>('complete', {
                page: m.tabHandle, task: t.id, key: auth.key, effect: reply ? 'done' : 'none',
              })
              if (done.generation) m.extensionGen = done.generation
            } catch (error) {
              // A cancelled read may already have released its bridge action.
              if (reply) throw error
            }
          }
        }
        check()
        if (recovery && reply.data.document !== recovery.document) fail('STALE_PAGE', 'locate', 'none', 'status')
        const artifact = this.storeArtifact(reply, { task: t.id, item: m.item, kind: name }, reserved)
        const data = this.validateReply(name, args, { ok: true, ...reply.data, ...(artifact ? { artifact } : {}) },
          this.policy.settings.outputBytes)
        if (reply.inspectStage) await worker!.commitInspect(m.item, reply.inspectStage)
        if (name === 'inspect') {
          if (!recovery) {
            this.cacheLinksFromInspect(t.id, reply.inspectLinks)
            if (m.pausedForReview) m.reviewInspected = true
          }
          if (typeof data.title === 'string') m.title = data.title
          if (typeof data.url === 'string') m.url = data.url
          if (typeof data.document === 'string') m.document = data.document
        }
        return { data }
      } catch (error) {
        if (reserved) this.ledger.artifacts.discard(reserved.artifact)
        if (reply?.inspectStage) await worker!.discardInspect(m.item, reply.inspectStage).catch(() => {})
        throw error
      }
    }, (code, stage, next, extra) => fail(code, stage, 'none', next, extra))
  }

  // --- Page Write Tools (Key + Unique Predecessor + Advance Page Ticket) ---

  private async handlePageWrite(
    name: PageToolName,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Reply> {
    const key = args.key as string
    const inputPage = args.page as string
    const { member: m, isCurrent, isLimitedPrompt } = this.resolvePageMember(inputPage)
    const t = m.task
    const taskScope = `task:${t.id}`

    // 1. Reserve (key, predecessor) FIRST so exact retries replay even after page rotated!
    const res = this.ledger.reserve({
      scope: taskScope,
      key,
      tool: name,
      args,
      task: t.id,
      item: m.item,
      page: inputPage,
      profile: t.profile,
    })

    if (res.status === 'replay') return res.reply
    if (res.status === 'in_flight') {
      fail('BUSY', 'reserve', 'none', 'wait', {
        key,
        receipt: res.record.receipt,
        task: t.id,
        item: m.item,
      })
    }
    if (res.status === 'pending') {
      fail('PROMPT', 'dispatch', 'unknown', 'answer', {
        key,
        receipt: res.record.receipt,
        task: t.id,
        item: m.item,
        page: res.record.entry.page,
        pending: res.record.entry.pending,
        needs: 'answer',
      })
    }

    const receipt = res.record.receipt

    const abortPreDispatch = (
      code: string,
      stage?: string,
      next?: Parameters<typeof fail>[3],
      extra?: Parameters<typeof fail>[4],
    ): never => {
      const fault = this.checkedFault(name, args, project(
        new AsideError({
          ok: false,
          code,
          stage: stage ?? 'authorize',
          effect: 'none',
          next: next ?? 'status',
          ...extra,
        }),
        name,
        { key, receipt, task: t.id, item: m.item, effect: 'none' },
      ))
      this.ledger.releasePredecessorOnNotSent(receipt, { data: fault }, {
        code: fault.code,
        stage: fault.stage,
        next: fault.next,
      })
      throw new AsideError(fault)
    }

    // 2. Pre-dispatch live-state & authorization checks
    if (m.lost === 'USER_STOPPED' || t.stopping || t.ended || m.closing || this.closed) {
      abortPreDispatch('STOPPED', 'reserve', 'stop')
    }
    if (m.lost || !m.worker) {
      abortPreDispatch('DETACHED', 'locate', 'status')
    }
    if (t.sealed) {
      abortPreDispatch('PROTECTED', 'authorize', 'handoff')
    }
    if (name === 'run_local' && (!this.policy.runLocal || !this.policy.dedicatedHost)) {
      abortPreDispatch('DENIED', 'authorize', 'allow')
    }

    // Prompt vs regular write ticket check
    if (name === 'answer') {
      const promptId = args.prompt as string
      if (m.pendingPrompt) {
        if (inputPage !== m.pendingPrompt.limitedPage && inputPage !== m.page) {
          abortPreDispatch('STALE_PAGE', 'locate', 'inspect')
        }
        if (promptId !== m.pendingPrompt.prompt.id) {
          abortPreDispatch('STALE_PROMPT', 'locate', 'status')
        }
      } else if (!isCurrent) {
        abortPreDispatch('STALE_PAGE', 'locate', 'inspect')
      }
    } else {
      if (m.uncertain) {
        abortPreDispatch('STALE_PAGE', 'locate', 'status')
      }
      if (m.pendingPrompt) {
        abortPreDispatch('PENDING', 'observe', 'status', {
          reason: 'a prompt is pending on this page; answer it first',
        })
      }
      if (m.pausedForReview) {
        abortPreDispatch('HUMAN_ACTIVE', 'authorize', 'handoff', {
          review: m.reviewToken,
          reason: 'page is paused for human review; inspect and call review first',
        })
      }
      if (!isCurrent && !isLimitedPrompt) {
        abortPreDispatch('STALE_PAGE', 'locate', 'inspect')
      }
    }

    const worker = m.worker
    const epoch = m.stopEpoch
    const taskEpoch = t.stopEpoch
    const prompt = m.pendingPrompt?.prompt.id
    const generation = m.extensionGen
    const runOp = async (): Promise<Reply> => {
      let dispatched = false
      let auth: { key: string; generation: string; document?: string } | undefined
      const bridge = m.mode === 'daily' ? t.bridge : undefined
      const answeredPending = name === 'answer' ? m.pendingPrompt : undefined
      // Collect every chained receipt currently in `pending` state matching this prompt ID
      const pendingReceiptsToAnswer: string[] = answeredPending
        ? answeredPending.pendingReceipts.filter((r) => {
            const ent = this.ledger.getByReceipt(r)
            return ent?.state === 'pending' && ent.pending?.id === answeredPending.prompt.id
          })
        : []
      let answeredChained = false
      let restoredNewContext: string | undefined

      const markChainedAnswered = () => {
        if (answeredChained || !answeredPending) return
        answeredChained = true
        for (const r of pendingReceiptsToAnswer) {
          this.ledger.markAnswered(r, answeredPending.prompt.id)
        }
      }

      const settleChainedAsUnknown = () => {
        if (!answeredChained) return
        for (const r of pendingReceiptsToAnswer) {
          const ent = this.ledger.getByReceipt(r)
          if (ent && (ent.state === 'sent' || ent.state === 'pending')) {
            this.ledger.settle(r, {
              data: {
                ok: false,
                code: 'OUTCOME_UNKNOWN',
                stage: 'dispatch',
                effect: 'unknown',
                next: 'reconcile',
                key: ent.key,
                receipt: r,
                task: t.id,
                item: m.item,
              },
            })
          }
        }
      }

      try {
        guard(signal)
        if (m.lost || t.stopping || t.ended || t.finishing || m.closing || this.closed) {
          fail('STOPPED', 'reserve', 'none', 'stop')
        }
        if (m.page !== inputPage || worker !== m.worker || m.stopEpoch !== epoch || taskEpoch !== t.stopEpoch ||
            m.uncertain || m.pendingPrompt?.prompt.id !== prompt || generation !== m.extensionGen || t.sealed) {
          fail('STALE_PAGE', 'locate', 'none', 'status')
        }
        if (m.pausedForReview && name !== 'answer') fail('HUMAN_ACTIVE', 'authorize', 'none', 'handoff')

        const needsRoots =
          name === 'drop' ||
          name === 'state' ||
          (name === 'answer' && Boolean((args.answer as Record<string, unknown>)?.files)) ||
          (name === 'run_local' && typeof args.file === 'string')
        const roots = needsRoots ? await this.roots() : []

        const budget =
          name === 'go' || name === 'run_local' || name === 'fill' || name === 'evaluate'
            ? Math.max(this.policy.settings.navigationMs, 15000)
            : Math.max(this.policy.settings.actionMs, 8000)

        if (bridge) {
          auth = await bridge.request<{ key: string; generation: string; document?: string }>(
            'action',
            {
              page: m.tabHandle,
              task: t.id,
              op: key,
              tool: name,
              readOnly: false,
              budget,
              generation: name === 'answer' ? undefined : generation,
              pendingPromptId: name === 'answer' ? args.prompt : undefined,
            },
            signal,
          )
        }

        const settings: PageSettings = {
          roots,
          rules: this.fieldRulesFor(m),
          replace: this.policy.replace,
          runLocal: this.policy.runLocal,
          dedicatedHost: this.policy.dedicatedHost,
          settings: this.policy.settings,
          profile: m.mode === 'daily' ? t.profile : 'isolated',
          key,
          actionKey: auth?.key,
          receipt,
          page: inputPage,
          document: auth?.document,
        }

        const control = async (req: Control): Promise<ControlReply> => {
          guard(signal)
          if (m.lost || t.stopping || t.ended) fail('STOPPED', 'dispatch', dispatched ? 'unknown' : 'none', 'stop')

          if (req.kind === 'dispatched') {
            if (!dispatched) {
              dispatched = true
              this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
              markChainedAnswered()
            }
            return {}
          }

          if (req.kind === 'grant') {
            const scopeProfile = m.mode === 'daily' ? t.profile! : 'isolated'
            const g = authorize(this.policy, req.alias, scopeProfile, req.grantKind)
            if (req.grantKind === 'url') {
              const normalized = destination(g.value)
              if (g.kind !== 'url' || new URL(normalized).origin !== g.origin || !originAllowed(this.policy.settings, normalized)) {
                fail('DENIED', 'authorize', 'none', 'allow')
              }
            }
            g.uses--
            return { value: g.value }
          }

          if (req.kind === 'navigate') {
            if (!bridge || !auth) fail('UNSUPPORTED', 'authorize', 'none', 'stop')
            await bridge.request('go', {
              page: m.tabHandle,
              task: t.id,
              key: auth.key,
              url: req.url,
            })
            return {}
          }

          if (req.kind === 'reset') {
            if (bridge && auth) {
              await bridge.request('reset', { page: m.tabHandle, task: t.id, key: auth.key })
            }
            return {}
          }

          if (req.kind === 'context_epoch') {
            this.rotateSiblingContextPages(t, m.context, m.item)
            return {}
          }

          if (req.kind === 'open_new') {
            const newContext: ContextSelector | undefined =
              m.mode === 'isolated'
                ? this.policy.settings.isolation === 'fresh'
                  ? { fresh: true }
                  : { same: m.item }
                : undefined
            const child = await this.openMemberInTask({
              t,
              mode: m.mode,
              url: req.url,
              confidential: false,
              preset: t.preset,
              context: newContext,
              keep: req.keep,
              opKey: key,
              scope: taskScope,
              signal,
            })
            const opened: OpenedPageInfo = {
              task: t.id,
              item: child.item,
              mode: child.mode,
              page: child.page!,
              ...(child.context ? { context: child.context } : {}),
              ...(child.tabId !== undefined ? { tabId: child.tabId } : {}),
              ...(child.group !== undefined ? { group: child.group } : {}),
              ...(child.window !== undefined ? { window: child.window } : {}),
              ...(child.placement ? { placement: child.placement } : {}),
              ...(child.reason ? { reason: child.reason } : {}),
            }
            return { opened }
          }

          fail('DENIED', 'authorize', 'none', 'allow')
        }

        const actionReply = await m.worker!.run(m.item, { name, args }, settings, signal, control)
        if (actionReply.dispatched && !dispatched) {
          dispatched = true
          this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
          markChainedAnswered()
        }
        // Even if a tool returned without firing onDispatch (e.g. no-op or immediate action), transition queued->sent before settling done!
        if (!dispatched) {
          dispatched = true
          this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
          markChainedAnswered()
        }

        if (bridge && auth) {
          const done = await bridge
            .request<{ generation: string }>('complete', {
              page: m.tabHandle,
              task: t.id,
              key: auth.key,
              op: key,
              pendingPromptId: (actionReply.data.pending as PromptInfo | undefined)?.id,
              effect: 'done',
            })
            .catch(() => undefined)
          if (done?.generation) m.extensionGen = done.generation
          auth = undefined
        }
        if (m.lost || t.stopping || t.ended || m.closing || this.closed) fail('STOPPED', 'dispatch', 'unknown', 'stop')

        // Advance page ticket
        const nextPage = this.mintPage(m)
        if (typeof actionReply.data.title === 'string') m.title = actionReply.data.title
        if (typeof actionReply.data.url === 'string') m.url = actionReply.data.url
        if (typeof actionReply.data.document === 'string') m.document = actionReply.data.document
        if (typeof actionReply.data.after === 'string') m.after = actionReply.data.after

        // Handle answered prompt settlement vs chained new prompt
        const newPrompt = actionReply.data.pending as PromptInfo | undefined
        if (newPrompt?.id) {
          // Carry forward any prior interrupted ops (currently in `sent`) into `pending(newPrompt)`
          // so no predecessor receipt is ever stranded in `sent`!
          const carried: string[] = []
          if (answeredChained) {
            for (const r of pendingReceiptsToAnswer) {
              const ent = this.ledger.getByReceipt(r)
              if (ent?.state === 'sent') {
                this.ledger.markPending(r, newPrompt, nextPage, {
                  task: t.id,
                  item: m.item,
                  title: typeof actionReply.data.title === 'string' ? actionReply.data.title : undefined,
                  url: typeof actionReply.data.url === 'string' ? actionReply.data.url : undefined,
                  document: typeof actionReply.data.document === 'string' ? actionReply.data.document : undefined,
                  events: Array.isArray(actionReply.data.events) ? (actionReply.data.events as EventInfo[]) : undefined,
                  after: typeof actionReply.data.after === 'string' ? actionReply.data.after : undefined,
                })
                carried.push(r)
              }
            }
          }
          m.pendingPrompt = { prompt: newPrompt, receipt, limitedPage: nextPage, pendingReceipts: carried }
        } else if (answeredPending) {
          m.pendingPrompt = undefined
          settleChainedAsUnknown()
        }

        // Handle context mutations
        if (name === 'state' && actionReply.data.action === 'restore' && typeof actionReply.data.context === 'string') {
          restoredNewContext = actionReply.data.context
          m.context = restoredNewContext
        } else if (CONTEXT_MUTATING_TOOLS.has(name)) {
          this.rotateSiblingContextPages(t, m.context, m.item)
        }

        const artifact = this.storeArtifact(actionReply, { task: t.id, item: m.item, kind: name })

        // Respect policy.settings.images for screenshot inline images
        let image = actionReply.image
        if (name === 'screenshot') {
          if (this.policy.settings.images === 'omit') image = undefined
          else if (
            this.policy.settings.images === 'include' &&
            !image &&
            args.inline !== false &&
            actionReply.artifactData
          ) {
            image = {
              type: 'image',
              data: actionReply.artifactData.data.toString('base64'),
              mimeType: actionReply.artifactData.mime,
            }
          }
        }

        const data: Record<string, unknown> = {
          ok: true,
          key,
          receipt,
          effect: 'done',
          page: nextPage,
          ...actionReply.data,
          ...(artifact ? { artifact } : {}),
        }
        const reply: Reply = {
          data,
          ...(image ? { image } : {}),
          ...(actionReply.uri ? { uri: actionReply.uri } : {}),
        }

        this.validateReply(name, args, { ...reply.data, replayed: true }, this.policy.settings.outputBytes)
        this.ledger.settle(receipt, reply)
        return reply
      } catch (e) {
        const rawErr = failure(e, dispatched ? 'dispatch' : name, dispatched ? 'unknown' : 'none')

        // Check PROMPT interruption on dispatched write
        if (rawErr.fault.code === 'PROMPT' && rawErr.fault.pending?.id) {
          if (!dispatched) {
            dispatched = true
            this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
            markChainedAnswered()
          }
          const limitedPage = this.mintPage(m)
          const pendingPatch = {
            task: t.id,
            item: m.item,
            title: rawErr.fault.title,
            url: rawErr.fault.url,
            document: rawErr.fault.document,
            events: rawErr.fault.events,
            after: rawErr.fault.after,
          }
          const nextPendingReceipts: string[] = []
          // Re-park any previously interrupted receipts into pending(newPrompt) instead of leaving them in `sent`
          if (answeredChained) {
            for (const r of pendingReceiptsToAnswer) {
              const ent = this.ledger.getByReceipt(r)
              if (ent?.state === 'sent') {
                this.ledger.markPending(r, rawErr.fault.pending, limitedPage, pendingPatch)
                nextPendingReceipts.push(r)
              }
            }
          }
          this.ledger.markPending(receipt, rawErr.fault.pending, limitedPage, pendingPatch)
          nextPendingReceipts.push(receipt)
          m.pendingPrompt = {
            prompt: rawErr.fault.pending,
            receipt,
            limitedPage,
            pendingReceipts: nextPendingReceipts,
          }
          if (bridge && auth) {
            await bridge
              .request('complete', {
                page: m.tabHandle,
                task: t.id,
                key: auth.key,
                op: key,
                pendingPromptId: rawErr.fault.pending.id,
                effect: 'unknown',
              })
              .catch(() => {})
          }
          const fault = project(
            new AsideError({
              ...rawErr.fault,
              code: 'PROMPT',
              stage: 'dispatch',
              effect: 'unknown',
              next: 'answer',
              needs: 'answer',
              page: limitedPage,
            }),
            name,
            { key, receipt, task: t.id, item: m.item, page: limitedPage },
          )
          throw new AsideError(this.checkedFault(name, args, fault))
        }

        // Enforce post-dispatch safety: once dispatched, effect is NEVER 'none'
        let effect = rawErr.fault.effect
        if (dispatched && effect === 'none') {
          effect = m.page && m.page !== inputPage ? 'done' : 'unknown'
        }
        if ((name === 'evaluate' || name === 'run_local') && (rawErr.fault.code === 'SCRIPT_ERROR' || rawErr.fault.code === 'ENCODE_FAILED')) {
          if (!dispatched) {
            dispatched = true
            this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
          }
          if (effect === 'none') effect = 'unknown'
        }

        if (bridge && auth) {
          await bridge
            .request('complete', {
              page: m.tabHandle,
              task: t.id,
              key: auth.key,
              op: key,
              uncertain: rawErr.fault.uncertainIndex !== undefined,
              effect,
            })
            .catch(() => {})
        }

        let nextPageForFault: string | undefined
        if (dispatched && (effect === 'unknown' || rawErr.fault.uncertainIndex !== undefined)) {
          m.uncertain = true
          this.retirePage(m)
        } else if ((effect === 'done' || effect === 'partial') && !m.lost && !t.stopping && !t.ended &&
                   !m.closing && !m.uncertain && !m.pendingPrompt) {
          nextPageForFault = m.page && m.page !== inputPage ? m.page : this.mintPage(m)
        }

        const fault = this.checkedFault(name, args, project(
          new AsideError({
            ...rawErr.fault,
            effect,
            ...(nextPageForFault ? { page: nextPageForFault } : {}),
          }),
          name,
          {
            key,
            receipt,
            task: t.id,
            item: m.item,
            ...(nextPageForFault ? { page: nextPageForFault } : {}),
            effect,
          },
        ))

        if (!dispatched && fault.effect === 'none') {
          this.ledger.releasePredecessorOnNotSent(receipt, { data: fault }, {
            code: fault.code,
            stage: fault.stage,
            next: fault.next,
          })
        } else {
          if (!dispatched) {
            this.ledger.markSent(receipt, { task: t.id, item: m.item, profile: t.profile })
          }
          this.ledger.settle(receipt, { data: fault })
          settleChainedAsUnknown()
        }

        throw new AsideError(fault)
      }
    }

    return this.enqueueMember(m, signal, runOp, abortPreDispatch)
  }

  // --- Clean Shutdown ---

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.byInspectPage.clear()
    this.memberCursors.clear()
    const closeOps: Array<Promise<unknown>> = []
    for (const t of this.tasks.values()) {
      t.stopping = 'STOPPED'
      t.stopEpoch++
      for (const wake of t.eventWaiters) wake()
      if (t.isolatedWorker) {
        const w = t.isolatedWorker
        t.isolatedWorker = undefined
        closeOps.push(w.close().catch(() => {}))
      }
      for (const m of t.members.values()) {
        if (m.mode === 'daily') closeOps.push(this.releaseDailyWorker(m).catch(() => {}))
      }
    }
    await Promise.all(closeOps)
    await this.pool.close().catch(() => {})
    this.catalog.close()
    this.ledger.artifacts.clear()
  }
}
