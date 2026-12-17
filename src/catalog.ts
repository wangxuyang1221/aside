import { randomUUID } from 'node:crypto'
import { connectBridge, registry, type Bridge, type Event } from './native.js'
import { fail, type Args } from './tools.js'

type Listing = { rows: Args[]; windows: Args[]; groups: Args[]; incognito: boolean; unstable: boolean }
type Cursor = { expires: number; response: Args; candidate?: string }

export class Catalog {
  private connections = new Map<string, Promise<Bridge>>()
  private standard = new WeakMap<Bridge, Promise<void>>()
  private cursors = new Map<string, Cursor>()
  private candidates = new Map<string, { profile: string; expires: number }>()
  private install = registry().install
  constructor(
    private event: (e: Event) => void,
    private disconnected: (bridge: Bridge, reason: string) => void,
  ) {}
  private reset() {
    this.candidates.clear()
    this.cursors.clear()
  }
  close() {
    this.reset()
    for (const connection of this.connections.values())
      void connection.then(
        (b) => b.close(),
        () => {},
      )
  }
  connection(profile: string) {
    let connection = this.connections.get(profile)
    if (!connection) {
      connection = connectBridge(profile, this.event, reason => {
        if (this.connections.get(profile) === connection) this.connections.delete(profile)
        this.reset()
        void connection!.then(bridge => this.disconnected(bridge, reason))
      }).catch((e) => {
        this.connections.delete(profile)
        if (e instanceof Error && e.message === 'UPGRADE_REQUIRED') throw e
        return fail('PROFILE_OFFLINE')
      })
      this.connections.set(profile, connection)
    }
    return connection
  }
  state() {
    const info = registry()
    if (info.install !== this.install) {
      this.close()
      this.connections.clear()
      this.install = info.install
    }
    for (const map of [this.cursors, this.candidates])
      for (const [key, value] of map) if (value.expires < Date.now()) map.delete(key)
    return info
  }
  async status() {
    const { install, profiles, preferred } = this.state()
    return {
      protocol: 3,
      install,
      preferred,
      profiles: await Promise.all(
        profiles.map(async (profile) => ({
          profile,
          ...(await this.connection(profile).then(
            () => ({ online: true }),
            (e) => ({ online: false, reason: e.message }),
          )),
        })),
      ),
    }
  }
  forCandidate(key: string) {
    const c = this.candidates.get(key)
    if (!c || c.expires < Date.now()) fail('STALE')
    return c.profile
  }
  requireStandard(bridge: Bridge) {
    let known = this.standard.get(bridge)
    if (!known) {
      known = bridge.request<{ playwright: boolean }>('features', {}).then(features => {
        if (!features.playwright) fail('UPGRADE_REQUIRED')
      }, error => {
        if (['STALE', 'DENIED'].includes(error.message)) fail('UPGRADE_REQUIRED')
        throw error
      })
      this.standard.set(bridge, known)
      known.catch(() => this.standard.delete(bridge))
    }
    return known
  }
  async active(profile: string) {
    const data = await (await this.connection(profile)).request<Listing>('find', {})
    const windows = data.windows.filter(w => w.type === 'normal')
    const window = windows.find(w => w.focused) ?? windows.find(w => w.lastFocused)
    if (!window) fail('NO_WINDOW')
    const row = data.rows.find(r => r.windowId === window.id && r.active)
    if (!row) fail('NO_PAGE')
    if (!row.candidate || row.reason) fail(row.reason ?? 'RESTRICTED_TARGET')
    this.candidates.set(row.candidate, { profile, expires: Date.now() + 120000 })
    return row
  }
  private cursor(key: string, candidate?: string) {
    const item = this.cursors.get(key)
    if (!item || item.expires < Date.now() || candidate !== item.candidate) fail('STALE_CURSOR')
    return item.response
  }
  private paginate(parts: Args[], candidate?: string) {
    let next: string | null = null
    for (let i = parts.length - 1; i > 0; i--) {
      const key = randomUUID()
      this.cursors.set(key, { response: { ...parts[i], next }, candidate, expires: Date.now() + 60000 })
      next = key
    }
    return { ...parts[0], next }
  }
  async read(a: Args) {
    if (a.cursor) return this.cursor(a.cursor, a.candidate)
    const bridge = await this.connection(this.forCandidate(a.candidate))
    const { text, ...metadata } = await bridge.request<{
      text: string
      documentId: string
      gaps: string[]
    }>('read', { candidate: a.candidate })
    const parts = []
    for (let i = 0; i < text.length || i === 0; i += 16000)
      parts.push({ ...metadata, text: text.slice(i, i + 16000) })
    return this.paginate(parts, a.candidate)
  }
  async find(a: Args) {
    if (a.cursor) return this.cursor(a.cursor)
    const { profiles } = this.state()
    const rows: Args[] = [],
      windows: Args[] = [],
      groups: Args[] = []
    const coverage = await Promise.all(
      profiles.map(async (profile) => {
        try {
          const data = await (await this.connection(profile)).request<Listing>('find', {})
          const tagged = (row: Args) => ({ ...row, profile })
          for (const row of data.rows) {
            rows.push(tagged(row))
            if (row.candidate) this.candidates.set(row.candidate, { profile, expires: Date.now() + 120000 })
          }
          windows.push(...data.windows.map(tagged))
          for (const g of data.groups) {
            if (g.groupRef) this.candidates.set(g.groupRef, { profile, expires: Date.now() + 120000 })
            groups.push(tagged(g))
          }
          return { profile, online: true, incognito: data.incognito, unstable: data.unstable }
        } catch (e) {
          return {
            profile,
            online: false,
            reason: e instanceof Error && ['PAUSED','UPGRADE_REQUIRED'].includes(e.message) ? e.message : 'PROFILE_OFFLINE',
          }
        }
      }),
    )
    const counts = { tabs: rows.length, windows: windows.length, groups: groups.length }
    const selected = rows.filter(
      (row) =>
        !a.query ||
        [row.title, row.url].some((value) => value?.toLowerCase().includes(a.query.toLowerCase())),
    )
    selected.sort(
      (a, b) =>
        a.profile.localeCompare(b.profile) ||
        a.windowId - b.windowId ||
        a.index - b.index ||
        a.tabId - b.tabId,
    )
    const scan = randomUUID(),
      limit = a.limit ?? 100,
      parts = []
    for (let i = 0; i < selected.length || i === 0; i += limit)
      parts.push({ scan, counts, coverage, windows, groups, rows: selected.slice(i, i + limit) })
    return this.paginate(parts)
  }
}
