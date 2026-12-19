// Aside 0.6.0-alpha S1 read-only catalog (`tabs`, `read`) and candidate token registry.

import { clean, fail, guard, jsonBytes, safeURL, token } from './errors.js'
import { connectBridge, registry, ticket, type Bridge, type Event } from './native.js'
import { defaultSettings } from './policy.js'

const DEFAULT_CANDIDATE_TTL_MS = 120 * 1000
const DEFAULT_CURSOR_TTL_MS = 60 * 1000
const MAX_CURSOR_BYTES = 8 * 1024 * 1024
const MAX_SCANS_CACHED = 16
const MAX_PROFILES = 32
const VALID_COLORS = new Set<GroupColor>([
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
])

export type GroupColor =
  | 'grey'
  | 'blue'
  | 'red'
  | 'yellow'
  | 'green'
  | 'pink'
  | 'purple'
  | 'cyan'
  | 'orange'

export type CoverageEntry = {
  profile: string
  online: boolean
  incognito?: boolean
  unstable?: boolean
  reason?: string
}

export type WindowEntry = {
  profile: string
  id: number
  focused: boolean
  lastFocused: boolean
  state: string
  type: string
  incognito: boolean
}

export type GroupEntry = {
  ref: string
  profile: string
  id: number
  window: number
  title: string
  color: GroupColor
  collapsed: boolean
  shared?: boolean
}

export type TabOwner = {
  id: string
  own: boolean
  access: 'control' | 'layout' | 'pending'
  name?: string
}

export type TabEntry = {
  profile: string
  tabId: number
  tab?: string
  window: number
  index: number
  group: number
  title: string
  url: string
  pendingUrl?: string
  active: boolean
  incognito: boolean
  pinned: boolean
  discarded: boolean
  frozen?: boolean
  status: string
  opener?: number
  split?: number
  read: boolean
  control: boolean
  layout: boolean
  reason?: string
  owner?: TabOwner
}

export type TabsInput =
  | { query?: string; profile?: string; limit?: number; cursor?: undefined }
  | { cursor: string; query?: undefined; profile?: undefined; limit?: undefined }

export type TabsOutput = {
  ok: true
  scan: string
  counts: { tabs: number; windows: number; groups: number; matched: number }
  coverage: CoverageEntry[]
  current?: string
  windows: WindowEntry[]
  groups: GroupEntry[]
  tabs: TabEntry[]
  more?: string
  gaps?: string[]
}

export type ReadInput = {
  tab: string
  cursor?: string
}

export type ReadOutput = {
  ok: true
  tab: string
  document: string
  text: string
  signals: string[]
  more?: string
  gaps?: string[]
}

export type TabCandidate = {
  kind: 'tab'
  token: string
  profile: string
  key: string
  tabId: number
  windowId: number
  url: string
  documentId?: string
  generation: number
  incognito: boolean
  opener?: number
  discarded?: boolean
  frozen?: boolean
  task?: string
  expiresAt: number
}

export type GroupCandidate = {
  kind: 'group'
  token: string
  profile: string
  key: string
  groupId: number
  windowId: number
  title: string
  color: GroupColor
  incognito?: boolean
  generation: number
  expiresAt: number
}

export type RegisterTabInput = {
  profile: string
  key: string
  tabId: number
  windowId: number
  url: string
  documentId?: string
  incognito?: boolean
  opener?: number
  discarded?: boolean
  frozen?: boolean
  task?: string
}

export type RegisterGroupInput = {
  profile: string
  key: string
  groupId: number
  windowId: number
  title?: string
  color?: GroupColor
  incognito?: boolean
}

export type BridgeFactory = (
  profile: string,
  onEvent: (e: Event) => void,
  onDisconnect: (reason: string) => void,
) => Promise<Bridge>

export type CatalogOptions = {
  outputBytes?: number
  candidateTtlMs?: number
  cursorTtlMs?: number
  bridgeFactory?: BridgeFactory
}

type RawListing = {
  rows: Array<{
    tabId: number
    windowId: number
    index: number
    groupId: number
    title?: string
    url?: string
    pendingUrl?: string
    active: boolean
    openerTabId?: number
    splitViewId?: number
    pinned: boolean
    discarded?: boolean
    frozen?: boolean
    incognito: boolean
    status?: string
    owner?: TabOwner
    candidate?: string
    documentId?: string
    read?: boolean
    control?: boolean
    layout?: boolean
    reason?: string
  }>
  windows: Array<{
    id: number
    focused: boolean
    lastFocused: boolean
    state: string
    type: string
    incognito: boolean
  }>
  groups: Array<{
    id: number
    windowId: number
    groupRef: string
    title?: string
    color?: string
    collapsed: boolean
    shared?: boolean
  }>
  incognito: boolean
  unstable: boolean
}

type RawRead = {
  document: string
  text: string
  signals?: string[]
  gaps?: string[]
}

type TabsCursorSlice = {
  scan: string
  expiresAt: number
  bytes: number
  page: TabsOutput
}

type ReadCursorSlice = {
  scan: string
  tab: string
  expiresAt: number
  bytes: number
  page: ReadOutput
}

function tabGenKey(profile: string, tabId: number): string {
  return `${profile}\0${tabId}`
}

function normalizeColor(raw: string | undefined): GroupColor {
  return raw && VALID_COLORS.has(raw as GroupColor) ? (raw as GroupColor) : 'grey'
}

function mintToken(kind: 'tab' | 'group', profile: string, key: string): string {
  try {
    return ticket(kind, profile, key)
  } catch {
    return token(kind)
  }
}

function mapReadError(error: unknown): never {
  const code = error instanceof Error ? error.message : 'TOOL_FAILED'
  switch (code) {
    case 'STALE_CANDIDATE':
    case 'STALE':
    case 'TARGET_CHANGED':
    case 'TARGET_CLOSED':
      fail('STALE_TAB', 'locate', 'none', 'status')
    case 'TAB_SUSPENDED':
      fail('TAB_SUSPENDED', 'authorize', 'none', 'stop')
    case 'RESTRICTED_TARGET':
      fail('RESTRICTED_TARGET', 'authorize', 'none', 'allow')
    case 'BUSY':
      fail('BUSY', 'reserve', 'none', 'wait')
    case 'CANCELLED':
      fail('CANCELLED', 'cancel', 'none', 'status')
    case 'PROFILE_OFFLINE':
    case 'OFFLINE':
    case 'CONNECTION_LOST':
      fail('OFFLINE', 'authorize', 'none', 'status')
    case 'UPGRADE_REQUIRED':
      fail('UPGRADE_REQUIRED', 'validate', 'none', 'stop')
    case 'PAUSED':
      fail('STOPPED', 'authorize', 'none', 'stop')
    default:
      fail(code, 'observe', 'none', 'status')
  }
}

export class Catalog {
  private connections = new Map<string, Promise<Bridge>>()
  private tabsCursors = new Map<string, TabsCursorSlice>()
  private readCursors = new Map<string, ReadCursorSlice>()
  private tabCandidates = new Map<string, TabCandidate>()
  private groupCandidates = new Map<string, GroupCandidate>()
  private tabGenerations = new Map<string, number>()
  private cursorBytes = 0
  private install: string
  private readonly outputBytes: number
  private readonly candidateTtlMs: number
  private readonly cursorTtlMs: number
  private readonly bridgeFactory: BridgeFactory

  constructor(
    private readonly onEvent: (e: Event) => void = () => {},
    private readonly onDisconnected: (bridge: Bridge, reason: string) => void = () => {},
    options: CatalogOptions = {},
  ) {
    this.outputBytes = options.outputBytes ?? defaultSettings.outputBytes
    this.candidateTtlMs = options.candidateTtlMs ?? DEFAULT_CANDIDATE_TTL_MS
    this.cursorTtlMs = options.cursorTtlMs ?? DEFAULT_CURSOR_TTL_MS
    this.bridgeFactory = options.bridgeFactory ?? connectBridge
    this.install = this.safeInstall()
  }

  private safeInstall(): string {
    try {
      return registry().install
    } catch {
      return ''
    }
  }

  private resetCache(): void {
    this.tabsCursors.clear()
    this.readCursors.clear()
    this.tabCandidates.clear()
    this.groupCandidates.clear()
    this.cursorBytes = 0
  }

  private prune(now = Date.now()): void {
    for (const [id, c] of this.tabCandidates) {
      if (c.expiresAt <= now) this.tabCandidates.delete(id)
    }
    for (const [id, c] of this.groupCandidates) {
      if (c.expiresAt <= now) this.groupCandidates.delete(id)
    }
    for (const [id, s] of this.tabsCursors) {
      if (s.expiresAt <= now) {
        this.tabsCursors.delete(id)
        this.cursorBytes -= s.bytes
      }
    }
    for (const [id, s] of this.readCursors) {
      if (s.expiresAt <= now) {
        this.readCursors.delete(id)
        this.cursorBytes -= s.bytes
      }
    }
  }

  close(): void {
    this.resetCache()
    for (const conn of this.connections.values()) {
      void conn.then(
        (b) => b.close(),
        () => {},
      )
    }
    this.connections.clear()
  }

  connection(profile: string): Promise<Bridge> {
    let conn = this.connections.get(profile)
    if (!conn) {
      conn = this.bridgeFactory(profile, this.onEvent, (reason) => {
        if (this.connections.get(profile) === conn) this.connections.delete(profile)
        this.invalidateProfile(profile)
        void conn!.then(
          (b) => this.onDisconnected(b, reason),
          () => {},
        )
      }).catch((e) => {
        if (this.connections.get(profile) === conn) this.connections.delete(profile)
        if (e instanceof Error && e.message === 'UPGRADE_REQUIRED') throw e
        fail('OFFLINE', 'authorize', 'none', 'status')
      })
      this.connections.set(profile, conn)
    }
    return conn
  }

  state(): { install: string; profiles: string[]; preferred: string | undefined } {
    const info = registry()
    if (info.install !== this.install) {
      this.close()
      this.install = info.install
    }
    this.prune()
    if (info.profiles.length > MAX_PROFILES) {
      fail('OVER_BUDGET', 'observe', 'none', 'stop')
    }
    return info
  }

  async status(signal?: AbortSignal): Promise<{
    protocol: number
    install: string
    preferred: string | undefined
    coverage: CoverageEntry[]
  }> {
    if (signal) guard(signal)
    const { install, profiles, preferred } = this.state()
    const coverage = await Promise.all(
      [...profiles].sort().map(async (profile): Promise<CoverageEntry> => {
        try {
          const bridge = await this.connection(profile)
          const feat = await bridge.request<{ online?: boolean; incognito?: boolean }>('features', {}, signal)
          return {
            profile,
            online: feat.online !== false,
            ...(feat.incognito !== undefined ? { incognito: feat.incognito } : {}),
          }
        } catch (e) {
          if (signal?.aborted) fail('CANCELLED', 'cancel', 'none', 'status')
          const msg = e instanceof Error ? e.message : 'OFFLINE'
          return {
            profile,
            online: false,
            reason: msg === 'PAUSED' || msg === 'UPGRADE_REQUIRED' ? msg : 'OFFLINE',
          }
        }
      }),
    )
    return { protocol: 4, install, preferred, coverage }
  }

  registerTab(input: RegisterTabInput): string {
    const now = Date.now()
    const id = mintToken('tab', input.profile, input.key)
    const generation = this.tabGenerations.get(tabGenKey(input.profile, input.tabId)) ?? 0
    this.tabCandidates.set(id, {
      kind: 'tab',
      token: id,
      profile: input.profile,
      key: input.key,
      tabId: input.tabId,
      windowId: input.windowId,
      url: input.url,
      ...(input.documentId ? { documentId: input.documentId } : {}),
      generation,
      incognito: Boolean(input.incognito),
      ...(input.opener !== undefined ? { opener: input.opener } : {}),
      ...(input.discarded !== undefined ? { discarded: input.discarded } : {}),
      ...(input.frozen !== undefined ? { frozen: input.frozen } : {}),
      ...(input.task ? { task: input.task } : {}),
      expiresAt: now + this.candidateTtlMs,
    })
    return id
  }

  registerGroup(input: RegisterGroupInput): string {
    const now = Date.now()
    const id = mintToken('group', input.profile, input.key)
    this.groupCandidates.set(id, {
      kind: 'group',
      token: id,
      profile: input.profile,
      key: input.key,
      groupId: input.groupId,
      windowId: input.windowId,
      title: clean(input.title ?? '', 100),
      color: normalizeColor(input.color),
      ...(input.incognito !== undefined ? { incognito: input.incognito } : {}),
      generation: 0,
      expiresAt: now + this.candidateTtlMs,
    })
    return id
  }

  resolveTab(tabToken: string): TabCandidate {
    const now = Date.now()
    const candidate = this.tabCandidates.get(tabToken)
    if (!candidate || candidate.expiresAt <= now) {
      if (candidate) this.tabCandidates.delete(tabToken)
      fail('STALE_TAB', 'locate', 'none', 'status')
    }
    const currentGen = this.tabGenerations.get(tabGenKey(candidate.profile, candidate.tabId)) ?? 0
    if (candidate.generation !== currentGen) {
      this.tabCandidates.delete(tabToken)
      fail('STALE_TAB', 'locate', 'none', 'status')
    }
    return candidate
  }

  resolveGroup(groupToken: string): GroupCandidate {
    const now = Date.now()
    const candidate = this.groupCandidates.get(groupToken)
    if (!candidate || candidate.expiresAt <= now) {
      if (candidate) this.groupCandidates.delete(groupToken)
      fail('STALE_GROUP', 'locate', 'none', 'status')
    }
    return candidate
  }

  invalidateTab(profile: string, tabId: number): void {
    const gKey = tabGenKey(profile, tabId)
    const nextGen = (this.tabGenerations.get(gKey) ?? 0) + 1
    this.tabGenerations.set(gKey, nextGen)
    for (const [id, c] of this.tabCandidates) {
      if (c.profile === profile && c.tabId === tabId) {
        this.tabCandidates.delete(id)
        for (const [cid, slice] of this.readCursors) {
          if (slice.tab === id) {
            this.readCursors.delete(cid)
            this.cursorBytes -= slice.bytes
          }
        }
      }
    }
  }

  invalidateProfile(profile: string): void {
    for (const [id, c] of this.tabCandidates) {
      if (c.profile === profile) this.tabCandidates.delete(id)
    }
    for (const [id, c] of this.groupCandidates) {
      if (c.profile === profile) this.groupCandidates.delete(id)
    }
    for (const [cid, slice] of this.tabsCursors) {
      if (slice.page.coverage.some((entry) => entry.profile === profile)) {
        this.tabsCursors.delete(cid)
        this.cursorBytes -= slice.bytes
      }
    }
    for (const [cid, slice] of this.readCursors) {
      if (!this.tabCandidates.has(slice.tab)) {
        this.readCursors.delete(cid)
        this.cursorBytes -= slice.bytes
      }
    }
  }

  async active(profile: string, signal?: AbortSignal): Promise<string> {
    if (signal) guard(signal)
    const data = await (await this.connection(profile)).request<RawListing>('find', {}, signal)
    const normal = data.windows.filter((w) => w.type === 'normal' && !w.incognito)
    const win = normal.find((w) => w.focused) ?? normal.find((w) => w.lastFocused)
    if (!win) fail('NOT_FOUND', 'locate', 'none', 'status')
    const row = data.rows.find((r) => r.windowId === win.id && r.active)
    if (!row) fail('NOT_FOUND', 'locate', 'none', 'status')
    if (!row.candidate || row.reason) fail(row.reason ?? 'RESTRICTED_TARGET', 'authorize', 'none', 'allow')
    return this.registerTab({
      profile,
      key: row.candidate,
      tabId: row.tabId,
      windowId: row.windowId,
      url: safeURL(row.url ?? ''),
      documentId: row.documentId,
      incognito: row.incognito,
      opener: row.openerTabId,
      discarded: row.discarded,
      frozen: row.frozen,
    })
  }

  private evictCursorsIfNeeded(incomingBytes: number): void {
    if (incomingBytes > MAX_CURSOR_BYTES) {
      fail('OVER_BUDGET', 'observe', 'none', 'stop')
    }
    const scanOrder: string[] = []
    const seen = new Set<string>()
    for (const s of this.tabsCursors.values()) {
      if (!seen.has(s.scan)) {
        seen.add(s.scan)
        scanOrder.push(s.scan)
      }
    }
    for (const s of this.readCursors.values()) {
      if (!seen.has(s.scan)) {
        seen.add(s.scan)
        scanOrder.push(s.scan)
      }
    }
    for (const scan of scanOrder) {
      if (seen.size < MAX_SCANS_CACHED && this.cursorBytes + incomingBytes <= MAX_CURSOR_BYTES) break
      for (const [id, s] of this.tabsCursors) {
        if (s.scan === scan) {
          this.tabsCursors.delete(id)
          this.cursorBytes -= s.bytes
        }
      }
      for (const [id, s] of this.readCursors) {
        if (s.scan === scan) {
          this.readCursors.delete(id)
          this.cursorBytes -= s.bytes
        }
      }
      seen.delete(scan)
    }
  }

  private storeTabsPages(scan: string, pages: TabsOutput[]): TabsOutput {
    if (pages.length > 1) {
      const expiresAt = Date.now() + this.cursorTtlMs
      const sizes = pages.slice(1).map((p) => jsonBytes(p))
      const incomingBytes = sizes.reduce((sum, n) => sum + n, 0)
      this.evictCursorsIfNeeded(incomingBytes)
      for (let i = pages.length - 1; i > 0; i--) {
        const cursorId = token('tcur')
        const page = pages[i]
        const bytes = jsonBytes(page)
        this.tabsCursors.set(cursorId, { scan, expiresAt, bytes, page })
        this.cursorBytes += bytes
        pages[i - 1].more = cursorId
      }
    }
    return structuredClone(pages[0])
  }

  private storeReadPages(tab: string, pages: ReadOutput[]): ReadOutput {
    if (pages.length > 1) {
      const scan = token('rscan')
      const expiresAt = Date.now() + this.cursorTtlMs
      const sizes = pages.slice(1).map((p) => jsonBytes(p))
      const incomingBytes = sizes.reduce((sum, n) => sum + n, 0)
      this.evictCursorsIfNeeded(incomingBytes)
      for (let i = pages.length - 1; i > 0; i--) {
        const cursorId = token('rcur')
        const page = pages[i]
        const bytes = jsonBytes(page)
        this.readCursors.set(cursorId, { scan, tab, expiresAt, bytes, page })
        this.cursorBytes += bytes
        pages[i - 1].more = cursorId
      }
    }
    return structuredClone(pages[0])
  }

  async tabs(
    args: TabsInput = {},
    profiles?: readonly string[],
    signal?: AbortSignal,
  ): Promise<TabsOutput> {
    if (signal) guard(signal)
    const now = Date.now()
    this.prune(now)

    if (args.cursor !== undefined) {
      if (args.query !== undefined || args.profile !== undefined || args.limit !== undefined) {
        fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
      }
      const saved = this.tabsCursors.get(args.cursor)
      if (!saved || saved.expiresAt <= now) {
        if (saved) {
          this.tabsCursors.delete(args.cursor)
          this.cursorBytes -= saved.bytes
        }
        fail('EXPIRED', 'locate', 'none', 'status')
      }
      return structuredClone(saved.page)
    }

    const availableProfiles = profiles !== undefined ? [...new Set(profiles)] : this.state().profiles
    if (availableProfiles.length > MAX_PROFILES) {
      fail('OVER_BUDGET', 'observe', 'none', 'stop')
    }

    let targetProfiles: string[]
    if (args.profile !== undefined) {
      if (!availableProfiles.includes(args.profile)) {
        fail('NO_PROFILE', 'authorize', 'none', 'status')
      }
      targetProfiles = [args.profile]
    } else {
      targetProfiles = [...availableProfiles].sort()
    }

    const windows: WindowEntry[] = []
    const groups: GroupEntry[] = []
    const rows: TabEntry[] = []
    const focusedActiveTabs: string[] = []
    const lastFocusedActiveTabs: string[] = []
    let anyUnstable = false
    let offlineCount = 0

    const coverage = await Promise.all(
      targetProfiles.map(async (profile): Promise<CoverageEntry> => {
        try {
          const bridge = await this.connection(profile)
          const data = await bridge.request<RawListing>('find', {}, signal)
          if (data.unstable) anyUnstable = true

          const focusedNormalIds = new Set(
            data.windows.filter((w) => w.type === 'normal' && !w.incognito && w.focused).map((w) => w.id),
          )
          const lastFocusedNormalIds = new Set(
            data.windows.filter((w) => w.type === 'normal' && !w.incognito && w.lastFocused).map((w) => w.id),
          )
          const windowIncognito = new Map(data.windows.map((w) => [w.id, w.incognito]))

          for (const row of data.rows) {
            const cleanedUrl = safeURL(row.url ?? '')
            const pendingUrl = row.pendingUrl ? safeURL(row.pendingUrl) : ''
            const tabToken = row.candidate
              ? this.registerTab({
                  profile,
                  key: row.candidate,
                  tabId: row.tabId,
                  windowId: row.windowId,
                  url: cleanedUrl,
                  documentId: row.documentId,
                  incognito: row.incognito,
                  opener: row.openerTabId,
                  discarded: row.discarded,
                  frozen: row.frozen,
                })
              : undefined

            if (row.active && tabToken) {
              if (focusedNormalIds.has(row.windowId)) focusedActiveTabs.push(tabToken)
              if (lastFocusedNormalIds.has(row.windowId)) lastFocusedActiveTabs.push(tabToken)
            }

            const entry: TabEntry = {
              profile,
              tabId: row.tabId,
              ...(tabToken ? { tab: tabToken } : {}),
              window: row.windowId,
              index: row.index,
              group: row.groupId,
              title: clean(row.title ?? ''),
              url: cleanedUrl,
              ...(pendingUrl ? { pendingUrl } : {}),
              active: Boolean(row.active),
              incognito: Boolean(row.incognito),
              pinned: Boolean(row.pinned),
              discarded: Boolean(row.discarded),
              ...(row.frozen !== undefined ? { frozen: Boolean(row.frozen) } : {}),
              status: row.status ?? 'unknown',
              ...(typeof row.openerTabId === 'number' && row.openerTabId >= 0 ? { opener: row.openerTabId } : {}),
              ...(typeof row.splitViewId === 'number' && row.splitViewId >= -1 ? { split: row.splitViewId } : {}),
              read: Boolean(row.read),
              control: Boolean(row.control),
              layout: Boolean(row.layout),
              ...(row.reason ? { reason: row.reason } : {}),
              ...(row.owner
                ? {
                    owner: {
                      id: row.owner.id,
                      own: Boolean(row.owner.own),
                      access: row.owner.access,
                      ...(row.owner.name ? { name: clean(row.owner.name, 100) } : {}),
                    },
                  }
                : {}),
            }
            rows.push(entry)
          }

          for (const w of data.windows) {
            windows.push({
              profile,
              id: w.id,
              focused: Boolean(w.focused),
              lastFocused: Boolean(w.lastFocused),
              state: w.state,
              type: w.type,
              incognito: Boolean(w.incognito),
            })
          }

          for (const g of data.groups) {
            const color = normalizeColor(g.color)
            const title = clean(g.title ?? '', 100)
            const ref = this.registerGroup({
              profile,
              key: g.groupRef,
              groupId: g.id,
              windowId: g.windowId,
              title,
              color,
              incognito: windowIncognito.get(g.windowId),
            })
            groups.push({
              ref,
              profile,
              id: g.id,
              window: g.windowId,
              title,
              color,
              collapsed: Boolean(g.collapsed),
              ...(g.shared !== undefined ? { shared: Boolean(g.shared) } : {}),
            })
          }

          return {
            profile,
            online: true,
            incognito: Boolean(data.incognito),
            unstable: Boolean(data.unstable),
          }
        } catch (e) {
          if (signal?.aborted) fail('CANCELLED', 'cancel', 'none', 'status')
          offlineCount++
          const msg = e instanceof Error ? e.message : 'OFFLINE'
          return {
            profile,
            online: false,
            reason: msg === 'PAUSED' || msg === 'UPGRADE_REQUIRED' ? msg : 'OFFLINE',
          }
        }
      }),
    )

    // `current` is ONLY set when there is a single uniquely determinable focused active tab across online profiles.
    let current: string | undefined
    if (offlineCount === 0) {
      if (focusedActiveTabs.length === 1) {
        current = focusedActiveTabs[0]
      } else if (
        focusedActiveTabs.length === 0 &&
        targetProfiles.length === 1 &&
        lastFocusedActiveTabs.length === 1
      ) {
        current = lastFocusedActiveTabs[0]
      }
    }

    const query = args.query?.toLowerCase()
    const selected = rows.filter(
      (r) => !query || r.title.toLowerCase().includes(query) || r.url.toLowerCase().includes(query),
    )
    selected.sort(
      (a, b) =>
        a.profile.localeCompare(b.profile) || a.window - b.window || a.index - b.index || a.tabId - b.tabId,
    )
    windows.sort((a, b) => a.profile.localeCompare(b.profile) || a.id - b.id)
    groups.sort((a, b) => a.profile.localeCompare(b.profile) || a.window - b.window || a.id - b.id)

    const counts = {
      tabs: rows.length,
      windows: windows.length,
      groups: groups.length,
      matched: selected.length,
    }
    const gaps: string[] = []
    if (offlineCount > 0) gaps.push('PARTIAL_COVERAGE')
    if (anyUnstable) gaps.push('UNSTABLE_SCAN')

    const scan = token('scan')
    const maxTabsPerPage = args.limit ?? 100
    const pageBudget = Math.max(4096, this.outputBytes - 256)

    const makePage = (): TabsOutput => ({
      ok: true,
      scan,
      counts,
      coverage,
      windows: [],
      groups: [],
      tabs: [],
      ...(gaps.length ? { gaps } : {}),
    })

    const pages: TabsOutput[] = []
    let page = makePage()
    let size = jsonBytes(page)
    let pageItems = 0

    const pushRow = (row: object, insert: () => void, isTab = false): void => {
      const rowBytes = jsonBytes(row) + 1
      if (
        pageItems > 0 &&
        (size + rowBytes > pageBudget || (isTab && page.tabs.length >= maxTabsPerPage))
      ) {
        pages.push(page)
        page = makePage()
        size = jsonBytes(page)
        pageItems = 0
      }
      insert()
      size += rowBytes
      pageItems++
    }

    for (const w of windows) pushRow(w, () => page.windows.push(w))
    for (const g of groups) pushRow(g, () => page.groups.push(g))
    for (const row of selected) pushRow(row, () => page.tabs.push(row), true)
    pages.push(page)

    // Emit `current` at most once across all pages — solely on the page containing that tab.
    if (current) {
      const ownerPage = pages.find((p) => p.tabs.some((t) => t.tab === current))
      if (ownerPage) ownerPage.current = current
    }

    return this.storeTabsPages(scan, pages)
  }

  async read(args: ReadInput, signal?: AbortSignal): Promise<ReadOutput> {
    if (signal) guard(signal)
    const now = Date.now()
    this.prune(now)

    // Always validate candidate tab token; never substitute current tab.
    const candidate = this.resolveTab(args.tab)

    if (args.cursor !== undefined) {
      const saved = this.readCursors.get(args.cursor)
      if (!saved || saved.expiresAt <= now) {
        if (saved) {
          this.readCursors.delete(args.cursor)
          this.cursorBytes -= saved.bytes
        }
        fail('EXPIRED', 'locate', 'none', 'status')
      }
      if (saved.tab !== args.tab) {
        fail('STALE_TAB', 'locate', 'none', 'status')
      }
      return structuredClone(saved.page)
    }

    if (candidate.discarded || candidate.frozen) {
      fail('TAB_SUSPENDED', 'authorize', 'none', 'stop')
    }

    let raw: RawRead
    try {
      const bridge = await this.connection(candidate.profile)
      raw = await bridge.request<RawRead>('read', { candidate: candidate.key }, signal)
    } catch (e) {
      if (e instanceof Error && ['STALE_CANDIDATE', 'STALE', 'TARGET_CHANGED', 'TARGET_CLOSED'].includes(e.message)) {
        this.invalidateTab(candidate.profile, candidate.tabId)
      }
      mapReadError(e)
    }

    if (candidate.documentId && raw.document && candidate.documentId !== raw.document) {
      this.invalidateTab(candidate.profile, candidate.tabId)
      fail('STALE_TAB', 'locate', 'none', 'status')
    }
    if (raw.document) candidate.documentId = raw.document

    const documentId = raw.document || token('doc')
    const text = clean(raw.text ?? '', 8 * 1024 * 1024)
    const signals = Array.isArray(raw.signals)
      ? raw.signals.filter((v): v is string => typeof v === 'string')
      : []
    const gaps = Array.isArray(raw.gaps)
      ? raw.gaps.filter((v): v is string => typeof v === 'string')
      : []

    const envelopeSample: ReadOutput = {
      ok: true,
      tab: args.tab,
      document: documentId,
      text: '',
      signals,
      more: 'rcur_' + 'x'.repeat(24),
      ...(gaps.length ? { gaps } : {}),
    }
    const textBudget = Math.max(256, this.outputBytes - jsonBytes(envelopeSample))

    const pages: ReadOutput[] = []
    let chunk = ''
    let chunkBytes = 0
    for (const ch of text) {
      const chBytes = Buffer.byteLength(JSON.stringify(ch)) - 2
      if (chunk.length > 0 && chunkBytes + chBytes > textBudget) {
        pages.push({
          ok: true,
          tab: args.tab,
          document: documentId,
          text: chunk,
          signals,
          ...(gaps.length ? { gaps } : {}),
        })
        chunk = ''
        chunkBytes = 0
      }
      chunk += ch
      chunkBytes += chBytes
    }
    pages.push({
      ok: true,
      tab: args.tab,
      document: documentId,
      text: chunk,
      signals,
      ...(gaps.length ? { gaps } : {}),
    })

    return this.storeReadPages(args.tab, pages)
  }
}
