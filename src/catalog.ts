import { connectBridge, registry, ticket, type Bridge, type Event } from './native.js'
import { clean, fail, safeURL, token } from './errors.js'
import type { Input, Output } from './tools.js'
type Scan = Output<'tabs'>
type Reading = Output<'read'>
type Tab = Scan['tabs'][number]
type Listing = {
  rows: Array<
    Tab & {
      candidate?: string
      windowId: number
      groupId: number
      pendingUrl?: string
      openerTabId?: number
      splitViewId?: number
    }
  >
  windows: Scan['windows']
  groups: Array<Scan['groups'][number] & { windowId: number; groupRef: string }>
  incognito: boolean
  unstable: boolean
}
type Slice = { expires: number; result: Reading | Scan; tab?: string; scan: string }
type Candidate = {
  profile: string
  key: string
  expires: number
  private?: boolean
  opener?: string
  task?: string
}
export class Catalog {
  private connections = new Map<string, Promise<Bridge>>()
  private cursors = new Map<string, Slice>()
  private candidates = new Map<string, Candidate>()
  private install = registry().install
  constructor(
    private event: (e: Event) => void,
    private disconnected: (bridge: Bridge, reason: string) => void,
  ) {}
  private reset() {
    this.cursors.clear()
    this.candidates.clear()
  }
  close() {
    this.reset()
    for (const conn of this.connections.values())
      void conn.then(
        (b) => b.close(),
        () => {},
      )
    this.connections.clear()
  }
  connection(profile: string) {
    let conn = this.connections.get(profile)
    if (!conn) {
      conn = connectBridge(profile, this.event, (reason) => {
        if (this.connections.get(profile) === conn) this.connections.delete(profile)
        this.reset()
        void conn!.then(
          (b) => this.disconnected(b, reason),
          () => {},
        )
      }).catch((e) => {
        if (this.connections.get(profile) === conn) this.connections.delete(profile)
        if (e?.message === 'UPGRADE_REQUIRED') throw e
        return fail('PROFILE_OFFLINE', 'route')
      })
      this.connections.set(profile, conn)
    }
    return conn
  }
  state() {
    const info = registry()
    if (info.install !== this.install) {
      this.close()
      this.install = info.install
    }
    for (const table of [this.candidates, this.cursors])
      for (const [id, v] of table) if (v.expires < Date.now()) table.delete(id)
    if (info.profiles.length > 32) fail('CAPACITY')
    return info
  }
  async status() {
    const { install, profiles, preferred } = this.state()
    return {
      protocol: 4,
      install,
      preferred,
      profiles: await Promise.all(
        profiles.map(async (profile) => ({
          profile,
          ...(await this.connection(profile)
            .then((b) => b.request<{ online: boolean; incognito: boolean }>('features', {}))
            .catch((e) => ({ online: false, reason: e.message }))),
        })),
      ),
    }
  }
  register(profile: string, key: string, extra: Partial<Candidate> = {}) {
    const id = ticket('tab', profile, key)
    if (!this.candidates.has(id))
      this.candidates.set(id, { profile, key, expires: Date.now() + 120000, ...extra })
    return id
  }
  resolve(id: string) {
    const c = this.candidates.get(id)
    if (!c || c.expires < Date.now()) fail('STALE_CANDIDATE', 'route')
    return c
  }
  async active(profile: string) {
    const data = await (await this.connection(profile)).request<Listing>('find', {})
    const w = currentWindow(data.windows)
    if (!w) fail('NO_WINDOW')
    const row = data.rows.find((r) => r.windowId === w.id && r.active)
    if (!row) fail('NO_PAGE')
    if (!row.candidate || row.reason) fail(row.reason ?? 'RESTRICTED_TARGET')
    return this.register(profile, row.candidate)
  }
  private cursor(id: string, tab?: string) {
    const c = this.cursors.get(id)
    if (!c || c.expires < Date.now() || tab !== c.tab) fail('STALE_CURSOR')
    return c.result
  }
  private paginate<T extends Reading | Scan>(parts: T[], tab?: string): T {
    if (Buffer.byteLength(JSON.stringify(parts)) > 8 * 1024 * 1024) fail('CAPACITY')
    const scan = token('scan')
    const groups = new Set([...this.cursors.values()].map((s) => s.scan))
    let size =
      Buffer.byteLength(JSON.stringify([...this.cursors.values()])) + Buffer.byteLength(JSON.stringify(parts))
    for (const old of groups) {
      if (groups.size < 8 && size <= 8 * 1024 * 1024) break
      for (const [id, c] of this.cursors)
        if (c.scan === old) {
          this.cursors.delete(id)
          size -= Buffer.byteLength(JSON.stringify(c))
        }
      groups.delete(old)
    }
    for (let i = parts.length - 1; i > 0; --i) {
      const id = token('cursor')
      this.cursors.set(id, { tab, scan, expires: Date.now() + 60000, result: parts[i] })
      parts[i - 1].next = id
    }
    return parts[0]
  }
  async read({ tab, cursor }: Input<'read'>) {
    if (cursor) return this.cursor(cursor, tab) as Reading
    const { profile, key } = this.resolve(tab)
    const data = await (await this.connection(profile)).request<Reading>('read', { candidate: key })
    const text = clean(data.text, 8 * 1024 * 1024)
    const parts: Reading[] = []
    // Keep escaped JSON within the wire budget, including non-ASCII text.
    let part = '',
      size = 0
    for (const character of text) {
      const bytes = Buffer.byteLength(JSON.stringify(character)) - 2
      if (size + bytes > 26000 || part.length + character.length > 16000) {
        parts.push({ ...data, tab, text: part })
        part = ''
        size = 0
      }
      part += character
      size += bytes
    }
    parts.push({ ...data, tab, text: part })
    return this.paginate(parts, tab)
  }
  async tabs(a: Input<'tabs'>): Promise<Scan> {
    if (a.cursor) {
      if (a.query || a.limit) fail('INVALID_ARGUMENT')
      return this.cursor(a.cursor) as Scan
    }
    const { profiles, preferred } = this.state()
    const windows: Scan['windows'] = [],
      groups: Scan['groups'] = [],
      rows: Tab[] = []
    let active: string | undefined
    const coverage = await Promise.all(
      profiles.sort().map(async (profile) => {
        try {
          const data = await (await this.connection(profile)).request<Listing>('find', {})
          const current =
            profile === (preferred ?? (profiles.length === 1 ? profiles[0] : undefined))
              ? currentWindow(data.windows)
              : undefined
          for (const row of data.rows) {
            const tab = row.candidate
              ? this.register(profile, row.candidate, { private: row.incognito })
              : undefined
            if (current && row.active && current.id === row.windowId) active = tab
            rows.push({
              profile,
              tab,
              tabId: row.tabId,
              window: row.windowId,
              index: row.index,
              group: row.groupId,
              title: clean(row.title ?? ''),
              url: safeURL(row.url ?? ''),
              pendingUrl: row.pendingUrl && safeURL(row.pendingUrl),
              active: row.active,
              opener: row.openerTabId,
              split: row.splitViewId,
              pinned: row.pinned,
              discarded: !!row.discarded,
              frozen: row.frozen,
              incognito: row.incognito,
              status: row.status ?? 'unknown',
              owner: row.owner,
              read: !!row.read,
              control: !!row.control,
              layout: !!row.layout,
              reason: row.reason,
            })
          }
          windows.push(...data.windows.map((w) => ({ ...w, profile })))
          for (const g of data.groups)
            groups.push({
              profile,
              id: g.id,
              window: g.windowId,
              ref: this.register(profile, g.groupRef),
              title: g.title && clean(g.title, 100),
              color: g.color,
              collapsed: g.collapsed,
              shared: g.shared,
            })
          return { profile, online: true, incognito: data.incognito, unstable: data.unstable }
        } catch (e) {
          return {
            profile,
            online: false,
            reason:
              e instanceof Error && ['PAUSED', 'UPGRADE_REQUIRED'].includes(e.message)
                ? e.message
                : 'PROFILE_OFFLINE',
          }
        }
      }),
    )
    const query = a.query?.toLowerCase()
    const selected = rows.filter(
      (r) => !query || [r.title, r.url].some((v) => v.toLowerCase().includes(query)),
    )
    selected.sort(
      (a, b) =>
        a.profile.localeCompare(b.profile) || a.window - b.window || a.index - b.index || a.tabId - b.tabId,
    )
    const counts = {
      tabs: rows.length,
      windows: windows.length,
      groups: groups.length,
      matched: selected.length,
    }
    const scan = token('scan')
    const parts: Scan[] = []
    const part = (): Scan => ({ scan, counts, coverage, windows: [], groups: [], tabs: [], next: null })
    let page = part(),
      size = Buffer.byteLength(JSON.stringify(page))
    const add = (row: object, insert: () => void) => {
      const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
      if (size + bytes > 62000 || page.tabs.length >= (a.limit ?? 100)) {
        parts.push(page)
        page = part()
        size = Buffer.byteLength(JSON.stringify(page))
      }
      size += bytes
      insert()
    }
    for (const w of windows) add(w, () => page.windows.push(w))
    for (const g of groups) add(g, () => page.groups.push(g))
    for (const row of selected)
      add(row, () => {
        page.tabs.push(row)
        if (active && row.tab === active) page.current = active
      })
    parts.push(page)
    return this.paginate(parts)
  }
}
function currentWindow(windows: Scan['windows']) {
  const normal = windows.filter((w) => w.type === 'normal' && !w.incognito)
  return normal.find((w) => w.focused) ?? normal.find((w) => w.lastFocused)
}
