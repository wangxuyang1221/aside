import { setTimeout as delay } from 'node:timers/promises'
import { Catalog } from './catalog.js'
import { Ledger } from './ledger.js'
import { DailyPool, PageProcess } from './pageProcess.js'
import { authorize, type Policy, type Rules } from './policy.js'
import { receiptProfile, ticket, type Bridge, type Event } from './native.js'
import type { Command, Input, Output } from './tools.js'
import type { PageCall, Control, Settings } from './page.js'
import {
  clean,
  destination,
  fail,
  failure,
  Failure,
  guard,
  inlineLimit,
  jsonBytes,
  safeURL,
  token,
  type Reply,
  type Report,
} from './errors.js'

type Receipt = Output<'receipt'>
type Row = NonNullable<Output<'status'>['tabs']>[number]
type Source = Input<'bind'>['source']
type Task = {
  id: string
  mode: 'daily' | 'incognito' | 'isolated'
  profile?: string
  plan: Input<'begin'>
  bridge?: Bridge
  opening?: Promise<void>
  ended?: number
  sealed?: boolean
  stopping?: string
  finishing?: boolean
  members: Map<string, Member>
  history: Map<string, Report['pages'][number]>
  shared: Map<string, PageProcess>
  last: number
  inflight: Set<Promise<unknown>>
  summary?: Report
  revision: number
  layout: Promise<void>
}
type Member = {
  task: Task
  item: string
  tab: string
  tabId?: number
  worker?: PageProcess
  context?: string
  source: string
  queue: Promise<void>
  waiting: number
  generation?: string
  view?: string
  lost?: string
  closing?: boolean
  parent?: Member
  proof?: { key: string; expires: number; doc: string; revision: number }
  uncertain?: boolean
}
type Remote = {
  member: string
  ticket: string
  page?: string
  tabId: number
  windowId: number
  groupId?: number
  placement?: string
  reason?: string
  source: string
  active?: boolean
  location?: { documentId: string }
  document?: string
  title?: string
  url?: string
  closeProof?: string
  removedGroupId?: number
  removedWindowId?: number
  disposition?: string
  retained?: boolean
  detached?: boolean
}
type RemoteStatus = {
  members: Remote[]
  released: Remote[]
  sealed: boolean
  popups: (Row & { candidate: string })[]
}
type RemoteReport = {
  pages: Remote[]
  unmanaged?: { tabId: number; windowId: number; groupId: number }[]
  delivered?: boolean
}
function place(r: Remote) {
  return {
    item: r.member,
    tabId: r.tabId,
    window: r.windowId,
    group: r.groupId,
    placement: r.placement,
    reason: r.reason,
  }
}
function disposition(r: Remote): Report['pages'][number] {
  return {
    item: r.member,
    tabId: r.tabId,
    window: r.windowId,
    group: r.groupId,
    reason: r.reason,
    retained: !!r.retained,
    disposition: r.disposition ?? 'unknown',
    detached: r.detached,
  }
}
function report(result: RemoteReport): Report {
  return {
    pages: result.pages.map(disposition),
    delivered: result.delivered,
    unmanaged: result.unmanaged?.map((p) => ({ tabId: p.tabId, window: p.windowId, group: p.groupId })),
  }
}
function fact(p: Report['pages'][number]) {
  return { item: p.item, tabId: p.tabId, retained: p.retained, reason: p.reason ?? p.disposition }
}
function route(error: unknown, stage: string) {
  const e = failure(error, stage)
  const retained = (error as { retained?: Remote & RemoteReport })?.retained
  if (!retained) return e
  const r = retained.pages ? report(retained) : { pages: [disposition(retained)] }
  return new Failure({ ...e.fault, pages: r.pages.map(fact) }, r)
}
const transient = () => ({ state: 'queued', effect: 'none', op: '' }) as Receipt

export class Session {
  private ledger = new Ledger()
  private pool = new DailyPool()
  private tasks = new Map<string, Task>()
  private members = new Map<string, Member>()
  private views = new Map<string, Member>()
  private popups = new Map<string, Member>()
  private catalog = new Catalog(
    (e) => this.event(e),
    (b, reason) => {
      for (const t of this.tasks.values()) if (t.bridge === b) this.loseTask(t, reason)
    },
  )
  private initializing = 0
  private readers = 0
  private closed = false
  constructor(
    private policy: Policy,
    private roots: () => Promise<string[]>,
  ) {}
  private event(e: Event) {
    if (e.event === 'ended' && e.task) {
      const t = this.tasks.get(e.task)
      if (t) this.loseTask(t, e.reason ?? 'USER_STOPPED')
      return
    }
    const m = this.members.get(e.page)
    if (!m || m.lost) return
    if (e.event === 'lost')
      void this.forget(m, e.reason === 'STALE' ? 'STALE_REF' : (e.reason ?? 'STALE_REF'))
    else m.worker?.receive(e.body)
  }
  private loseTask(t: Task, reason: string) {
    t.stopping = reason
    t.ended = Date.now()
    this.ledger.expire(t.id)
    for (const m of t.members.values()) void this.forget(m, reason)
  }
  private async forget(m: Member, reason = 'STALE_REF') {
    if (m.lost) return
    m.lost = reason
    this.ledger.expire(m.tab)
    const t = m.task
    t.members.delete(m.tab)
    t.revision++
    for (const child of t.members.values()) if (child.parent === m) void this.forget(child, reason)
    if (!m.worker) return
    if (m.tabId) return this.pool.release(m.worker)
    t.history.set(m.item, {
      item: m.item,
      disposition: 'closed',
      retained: false,
      detached: true,
      reason: reason === 'STALE_REF' ? undefined : reason,
    })
    if (![...t.members.values()].some((p) => p.worker === m.worker)) {
      for (const [name, w] of t.shared) if (w === m.worker) t.shared.delete(name)
      await m.worker.close()
    } else await m.worker.release(m.tab).catch(() => this.dropContext(t, m.worker!))
  }
  private dropContext(t: Task, worker: PageProcess) {
    for (const [name, w] of t.shared) if (w === worker) t.shared.delete(name)
    for (const p of t.members.values()) if (p.worker === worker) void this.forget(p, 'OUTCOME_UNKNOWN')
  }
  private verify(m: Member) {
    if (m.lost || m.task.stopping) fail(m.lost ?? m.task.stopping!, 'owner')
    if (m.closing || m.task.ended || this.closed) fail('TASK_ENDED', 'owner')
  }
  private get(id: string) {
    const t = this.tasks.get(id)
    if (!t) fail('TASK_ENDED', 'route')
    return t
  }
  private member(tab: string, t?: Task) {
    const m = this.members.get(tab)
    if (!m || (t && m.task !== t)) fail('STALE_REF', 'route')
    this.verify(m)
    return m
  }
  private create(a: Input<'begin'>): Task {
    if ([...this.tasks.values()].filter((t) => !t.ended).length >= 16) fail('CAPACITY', 'task')
    const mode = a.mode ?? 'daily'
    let profile: string | undefined
    if (mode === 'isolated') {
      if (a.window !== undefined || a.profile || a.group) fail('INVALID_ARGUMENT')
    } else {
      const { profiles, preferred } = this.catalog.state()
      let group: string | undefined
      if (a.group?.kind === 'existing') {
        try {
          group = this.catalog.resolve(a.group.ref).profile
        } catch {
          fail('STALE_GROUP')
        }
      }
      if (group && a.profile && group !== a.profile) fail('WRONG_PROFILE')
      if (a.group?.kind === 'new' && (a.group.name?.length ?? 0) > 100) fail('INVALID_ARGUMENT')
      profile = a.profile ?? group ?? preferred ?? (profiles.length === 1 ? profiles[0] : undefined)
      if (!profile && profiles.length > 1) fail('PROFILE_REQUIRED')
      if (!profile || !profiles.includes(profile)) fail('PROFILE_OFFLINE')
    }
    const id = ticket('task', profile)
    const t: Task = {
      id,
      mode,
      profile,
      plan: a,
      revision: 0,
      members: new Map(),
      history: new Map(),
      shared: new Map(),
      last: Date.now(),
      inflight: new Set(),
      layout: Promise.resolve(),
    }
    this.tasks.set(id, t)
    return t
  }
  private async activate(t: Task) {
    if (!t.profile) return
    if (!t.opening)
      t.opening = (async () => {
        const { window, group } = t.plan
        const bridge = (t.bridge = await this.catalog.connection(t.profile!))
        if (t.stopping || t.ended) fail(t.stopping ?? 'TASK_ENDED')
        await bridge.request('begin', {
          task: t.id,
          window,
          sessionKind: t.mode === 'incognito' ? 'incognito' : 'normal',
          groupRef: group?.kind === 'existing' ? this.catalog.resolve(group.ref).key : undefined,
          name: group?.kind === 'new' ? (group.name ?? 'Aside') : undefined,
          color: group?.kind === 'new' ? group.color : undefined,
        })
      })()
    return t.opening
  }
  private remember(m: Member, view: string) {
    if (m.view) this.views.delete(m.view)
    this.views.set(view, m)
    m.view = view
  }
  private register(t: Task, tab: string, item: string, source: string, tabId?: number, worker?: PageProcess) {
    const m: Member = { tab, task: t, item, source, tabId, worker, queue: Promise.resolve(), waiting: 0 }
    t.members.set(tab, m)
    t.revision++
    this.members.set(tab, m)
    return m
  }
  private grant(t: Task, alias: string, kind: 'field' | 'url', local: boolean) {
    const g = authorize(this.policy, alias, local ? 'isolated' : t.profile!, kind)
    if (g.kind === 'url' && new URL(destination(g.value)).origin !== g.origin) fail('DENIED')
    g.uses--
    return g.value
  }
  private async acquire(
    t: Task,
    src: Source,
    op: string | undefined,
    scope: string,
    signal: AbortSignal,
    parent?: Member,
  ): Promise<Output<'bind'>> {
    if (t.mode === 'incognito') fail('PRIVATE_READ_ONLY')
    if (t.sealed) fail('SEALED')
    if (
      t.members.size >= 64 ||
      this.initializing >= 4 ||
      [...this.members.values()].filter((m) => m.worker && !m.lost).length + this.initializing >= 8
    )
      fail('CAPACITY')
    this.initializing++
    let m: Member | undefined, remote: Remote | undefined, prior: Member | undefined
    const check = () => {
      guard(signal)
      if (parent) this.verify(parent)
      if (t.stopping || t.ended || t.finishing || this.closed) fail(t.stopping ?? 'TASK_ENDED', 'commit')
    }
    const common = { task: t.id, scope, op }
    try {
      await this.activate(t)
      check()
      let tab =
        src.kind === 'current'
          ? await this.catalog.active(t.profile ?? fail('ISOLATED_ONLY'))
          : src.kind === 'tab'
            ? src.tab
            : undefined
      if (tab) prior = this.members.get(tab)
      if (prior) {
        this.member(prior.tab, t)
        if (prior.worker) {
          const state = await prior.worker.status()
          const row = state.find((p) => p.tab === prior!.tab)!
          if (!prior.view || !row || row.closed) fail('STALE_REF')
          return {
            op: op ?? '',
            task: t.id,
            tab: prior.tab,
            item: prior.item,
            tabId: prior.tabId,
            view: prior.view,
            title: row.title ?? '',
            url: row.url,
            document: row.document,
          }
        }
      }
      const popup = tab ? this.popups.get(tab) : undefined
      if (popup) {
        this.verify(popup)
        if (popup.task !== t) fail('WRONG_PROFILE')
        parent = popup
      }
      const context = src.kind === 'new' ? src.context : undefined
      const isolated = t.mode === 'isolated' || !!context || (!!popup && !popup.tabId)
      if (
        isolated &&
        src.kind === 'new' &&
        (src.keep || src.window !== undefined || (context?.kind === 'fresh' && t.mode !== 'isolated'))
      )
        fail('ISOLATED_ONLY')
      let url = 'about:blank'
      if (src.kind === 'new' && src.url !== undefined)
        url =
          typeof src.url === 'string'
            ? destination(src.url)
            : destination(this.grant(t, src.url.alias, 'url', isolated))
      check()
      if (isolated) {
        if (src.kind !== 'new' && !popup) fail('ISOLATED_ONLY')
        const same = context?.kind === 'same' ? this.member(context.tab, t) : popup
        if (same?.tabId || (same && !same.worker)) fail('ISOLATED_ONLY')
        const shared = context?.kind === 'shared' ? context.name : same?.context
        const worker = same?.worker ?? (shared ? t.shared.get(shared) : undefined) ?? new PageProcess()
        worker.onLost(() => this.dropContext(t, worker))
        if (shared) t.shared.set(shared, worker)
        m = this.register(t, token('tab'), token('item'), 'isolated', undefined, worker)
        m.context = shared
      } else {
        const c = tab && !prior ? this.catalog.resolve(tab) : undefined
        if (c?.profile && c.profile !== t.profile) fail('WRONG_PROFILE')
        if (c?.task && c.task !== t.id) fail('WRONG_PROFILE')
        remote = await t.bridge!.request<Remote>(
          src.kind === 'new' ? 'open' : 'claim',
          {
            ...common,
            pageToken: ticket('tab', t.profile),
            url,
            candidate: c?.key,
            member: prior?.item,
            fromPage: parent?.tab,
            generation: parent?.generation,
            current: src.kind === 'current',
            window: src.kind === 'new' ? src.window : undefined,
            disposition: src.kind === 'new' ? src.keep : undefined,
          },
          signal,
        )
        if (!remote.page) fail('ROOT_MISMATCH', 'reserve')
        const worker = (await this.pool.take()).bind(t.bridge!, remote.page, () => {
          if (m && !m.lost) void this.stopLost(m)
        })
        m = this.register(t, remote.page, remote.member, remote.source, remote.tabId, worker)
      }
      m.parent = parent
      check()
      const initial = await m.worker!.init({
        tab: m.tab,
        url: isolated ? url : 'about:blank',
        tabId: m.tabId,
        document: remote?.location?.documentId,
        popup: isolated && popup ? tab : undefined,
        confidential: src.kind === 'new' && typeof src.url === 'object',
      })
      check()
      if (remote) {
        const ready = await t.bridge!.request<{ generation: string }>('ready', { ...common, page: m.tab })
        m.generation = ready.generation
        if (prior) await this.forget(prior)
      }
      check()
      this.verify(m)
      m.parent = undefined
      this.remember(m, initial.view)
      return {
        ...(remote ? place(remote) : {}),
        op: op ?? '',
        task: t.id,
        tab: m.tab,
        item: m.item,
        context: m.context,
        ...initial,
      }
    } catch (error) {
      if (!m) throw route(error, 'reserve')
      const err = failure(error, 'pageReady')
      const reason =
        t.stopping ?? parent?.lost ?? (m.lost && m.lost !== 'STALE' ? m.lost : undefined) ?? err.message
      const stage = reason === 'ATTACH_FAILED' || reason === 'DEBUGGER_BUSY' ? 'attach' : err.fault.stage
      const result = remote
        ? await t
            .bridge!.request<Remote>('abort', {
              ...common,
              member: m.item,
              preserveMember: !!prior,
              cause: reason,
              stage,
            })
            .catch(() => undefined)
        : undefined
      await this.forget(m, reason)
      const p = result
        ? disposition(result)
        : { item: m.item, tabId: m.tabId, retained: !!m.tabId, disposition: m.tabId ? 'unknown' : 'closed' }
      throw new Failure({ code: reason, stage, effect: err.fault.effect, pages: [fact(p)] }, { pages: [p] })
    } finally {
      this.initializing--
    }
  }
  private async stopLost(m: Member) {
    await m.task.bridge?.request('stop', { task: m.task.id, member: m.item }).catch(() => {})
    await this.forget(m, 'OUTCOME_UNKNOWN')
  }
  private async list(
    t: Task,
    from?: Member,
  ): Promise<Pick<Output<'status'>, 'tabs' | 'sealed' | 'released'>> {
    // An action only needs its popup hints. Don't wait for unrelated executors.
    const remote =
      t.bridge && (!from || from.tabId)
        ? await t.bridge.request<RemoteStatus>('status', { task: t.id })
        : undefined
    const rows: Row[] = []
    const members = !from ? [...t.members.values()] : from.tabId ? [] : [from]
    const engines = new Set(members.map((m) => m.worker).filter((w): w is PageProcess => !!w))
    const states = (await Promise.all([...engines].map((w) => w.status()))).flat()
    for (const r of from ? [] : (remote?.members ?? [])) {
      const tab = r.page ?? r.ticket
      const state = states.find((s) => s.tab === tab)
      if (state?.prompt) this.views.set(state.prompt.view, this.member(tab, t))
      rows.push({
        ...place(r),
        tab,
        source: r.source,
        access: r.page ? 'control' : 'layout',
        title: clean(r.title ?? ''),
        url: safeURL(r.url ?? ''),
        document: r.document,
        active: r.active,
        closeProof: r.closeProof,
        prompt: state?.prompt,
      })
    }
    for (const { candidate, ...row } of remote?.popups ?? []) {
      const source = t.members.get(row.opener!)
      if (!source) continue
      const tab = this.catalog.register(t.profile!, candidate, { opener: source.tab, task: t.id })
      this.popups.set(tab, source)
      rows.push({
        ...row,
        tab,
        source: 'borrowed',
        access: 'popup',
        title: clean(row.title ?? ''),
        url: safeURL(row.url ?? ''),
      })
    }
    for (const state of states) {
      const { tab, prompt, closed, opener, ...rest } = state
      if (closed || (from && !opener)) continue
      if (opener) {
        const source = t.members.get(opener)
        if (source) {
          this.popups.set(tab, source)
          rows.push({ ...rest, tab, opener, source: 'isolated', access: 'popup', context: source.context })
        }
        continue
      }
      const m = t.members.get(tab)
      if (!m || m.tabId) continue
      if (prompt) this.views.set(prompt.view, m)
      if (prompt || m.uncertain || m.closing || m.waiting || t.sealed) m.proof = undefined
      else if (
        !m.proof ||
        m.proof.doc !== state.document ||
        m.proof.revision !== t.revision ||
        m.proof.expires <= Date.now()
      )
        m.proof = {
          key: token('proof'),
          doc: state.document,
          expires: Date.now() + 30000,
          revision: t.revision,
        }
      rows.push({
        ...rest,
        tab,
        item: m.item,
        prompt,
        source: m.source,
        context: m.context,
        access: 'control',
        closeProof: m.proof?.key,
      })
    }
    return {
      tabs: rows,
      released: [...(remote?.released ?? []).map(disposition), ...t.history.values()],
      sealed: !!t.sealed,
    }
  }
  private async status(a: Input<'status'>, signal: AbortSignal) {
    const status = {
      ...(await this.catalog.status()),
      tasks: [...this.tasks.values()].filter((t) => !t.ended).map((t) => t.id),
    }
    if (!a.task) return status
    const t = this.get(a.task)
    if (t.ended) fail(t.stopping ?? 'TASK_ENDED')
    const p = a.popup
    if (p) this.member(p.from, t)
    const until = Date.now() + (p?.ms ?? 0)
    for (;;) {
      guard(signal)
      const list = await this.list(t)
      if (!p || list.tabs?.some((r) => r.opener === p.from && r.originOp === p.op) || Date.now() >= until)
        return { ...status, ...list }
      await delay(75, undefined, { signal })
    }
  }
  private async group(t: Task, a: Input<'group'>, signal: AbortSignal): Promise<Output<'group'>> {
    if (!t.profile) fail('ISOLATED_ONLY')
    if (t.sealed) fail('SEALED')
    if (t.stopping || t.finishing || t.ended) fail(t.stopping ?? 'TASK_ENDED')
    const action = a.action
    if ('name' in action && (action.name?.length ?? 0) > 100) fail('INVALID_ARGUMENT')
    await this.activate(t)
    const tab = 'tab' in action ? action.tab : undefined
    const m = tab ? this.members.get(tab) : undefined
    if (m) {
      this.member(m.tab, t)
      if (!m.tabId) fail('ISOLATED_ONLY')
    }
    const c = tab && !m ? this.catalog.resolve(tab) : undefined
    if (c && c.profile !== t.profile) fail('WRONG_PROFILE')
    const keep = action.kind === 'keep' || action.kind === 'seal'
    const expected = action.kind === 'seal' ? action.expected.map((id) => this.member(id, t).item) : undefined
    const r = await t
      .bridge!.request<
        Remote & {
          members?: Remote[]
          unmanaged?: Remote[]
          groups?: number[]
          name?: string
          color?: string
        }
      >(
        keep ? 'keep' : 'group',
        {
          ...action,
          layoutToken: ticket('tab', t.profile),
          op: a.op,
          task: t.id,
          action: action.kind,
          candidate: c?.key,
          member: m?.item,
          scope: action.kind === 'seal' ? 'group' : undefined,
          expected,
        },
        signal,
      )
      .catch((e) => {
        throw route(e, 'layout')
      })
    if (action.kind === 'seal') t.sealed = true
    if (action.kind === 'remove' && m && !m.worker) await this.forget(m)
    if (action.kind === 'add' && !m) this.register(t, r.ticket, r.member, r.source, r.tabId)
    return {
      op: a.op,
      ...place(r),
      tab: r.page ?? r.ticket,
      removedGroup: r.removedGroupId,
      removedWindow: r.removedWindowId,
      members: r.members?.map((x) => x.page ?? x.ticket),
      groups: r.groups,
      name: r.name,
      color: r.color,
      unmanaged: r.unmanaged?.map((x) => x.tabId),
      disposition: r.disposition,
    }
  }
  private async end(t: Task, a: Input<'end'>): Promise<Output<'end'>> {
    const action = a.action,
      stopping = action.kind === 'stop'
    const tab = 'tab' in action ? action.tab : undefined
    if (t.ended && t.summary && !tab) return { op: a.op, ...t.summary }
    const m = tab ? this.member(tab, t) : undefined
    if (!stopping && (t.finishing || m?.closing)) fail('BUSY')
    if (t.ended) fail(t.stopping ?? 'TASK_ENDED')
    // Never seal an in-flight page just to wait for a destructive close.
    if (action.kind === 'close' && (!m?.worker || m.waiting || m.uncertain || t.sealed)) fail('TAB_PROTECTED')
    if (!m) {
      t.finishing = true
      if (stopping) t.stopping = 'USER_STOPPED'
    } else m.closing = true
    try {
      if (action.kind === 'close' && m && !m.tabId) {
        const proof = m.proof
        m.proof = undefined
        const state = (await m.worker!.status()).find((s) => s.tab === m.tab)
        if (
          !proof ||
          proof.key !== action.closeProof ||
          proof.expires <= Date.now() ||
          proof.revision !== t.revision ||
          proof.doc !== state?.document ||
          state.closed ||
          state.prompt ||
          m.lost ||
          m.uncertain ||
          t.sealed ||
          t.stopping
        )
          fail('TAB_PROTECTED')
      }
      if (!stopping && action.kind !== 'close') {
        const draining = m ? [m.queue] : [...t.inflight]
        const timer = new AbortController()
        try {
          await Promise.race([Promise.allSettled(draining), delay(5000, undefined, { signal: timer.signal })])
        } finally {
          timer.abort()
        }
      }
      const reason = stopping ? 'USER_STOPPED' : 'STALE_REF'
      const list = m ? [m] : [...t.members.values()]
      const local = list.filter((p) => !p.tabId)
      const closing = Promise.all(local.map((p) => this.forget(p, reason)))
      const result: Report = { pages: [] }
      if (t.bridge && (!m || m.tabId)) {
        const response = await t.bridge.request<RemoteReport & Remote>(
          action.kind === 'close' ? 'closeTab' : action.kind,
          {
            task: t.id,
            page: m?.tab,
            member: m?.item,
            op: a.op,
            closeProof: action.kind === 'close' ? action.closeProof : undefined,
          },
        )
        if (m) result.pages.push(disposition(response))
        else Object.assign(result, report(response))
      }
      await closing
      await Promise.all(list.filter((p) => p.tabId).map((p) => this.forget(p, reason)))
      result.pages.push(...[...t.history.values()].filter((p) => !m || p.item === m.item))
      if (!m) {
        t.ended = Date.now()
        t.summary = result
        this.ledger.expire(t.id)
      }
      if (result.delivered === false && !stopping)
        throw new Failure(
          { code: 'DELIVERY_MISMATCH', stage: 'finish', effect: 'partial', pages: result.pages.map(fact) },
          result,
        )
      return { op: a.op, ...result }
    } catch (e) {
      if (!t.ended) {
        if (m) m.closing = false
        else t.finishing = false
      }
      throw e
    }
  }
  private async show(a: Input<'show'>, signal: AbortSignal) {
    const m = this.members.get(a.tab)
    if (m) {
      this.verify(m)
      if (!m.tabId) fail('ISOLATED_ONLY')
      return m.task.bridge!.request<Output<'show'>>(
        'show',
        { member: m.item, task: m.task.id, scope: a.tab, op: a.op },
        signal,
      )
    }
    const c = this.catalog.resolve(a.tab)
    const bridge = await this.catalog.connection(c.profile)
    return bridge.request<Output<'show'>>('show', { candidate: c.key, scope: a.tab, op: a.op }, signal)
  }
  private async receipt(a: Input<'receipt'>) {
    const known = this.ledger.lookup(a.scope, a.op)
    if (known) return known
    const profile = receiptProfile(a.scope)
    if (!profile) fail('OUTCOME_UNKNOWN', 'receipt', 'unknown')
    const result = await (await this.catalog.connection(profile)).request<Receipt>('receipt', a)
    return { ...result, op: a.op }
  }
  private async page(m: Member, c: PageCall, signal: AbortSignal, receipt: Receipt): Promise<Reply> {
    const { task: t, worker, tab } = m
    if (!worker) fail('STALE_REF', 'route')
    this.verify(m)
    if (m.waiting >= 32) fail('CAPACITY', 'queue')
    m.waiting++
    const readOnly = c.name === 'snapshot' || c.name === 'trace' || c.name === 'screenshot'
    const budget =
      c.name === 'snapshot'
        ? Math.max(5500, (c.args.wait?.ms ?? 0) + 5000)
        : c.name === 'screenshot'
          ? (c.args.after?.ms ?? 0) + 10000
          : ['navigate', 'run_local', 'fill', 'evaluate'].includes(c.name)
            ? 30000
            : 8000
    const deadline = Date.now() + budget
    const run = async (): Promise<Reply> => {
      guard(signal)
      this.verify(m)
      if (t.finishing) fail('TASK_ENDED', 'queue')
      if (m.uncertain && !readOnly && c.name !== 'respond') fail('OUTCOME_UNKNOWN', 'queue', 'unknown')
      if (t.sealed && !readOnly) fail('SEALED')
      if (deadline <= Date.now()) fail('WAIT_TIMEOUT', 'queue')
      if ('view' in c.args && c.args.view !== m.view && c.name !== 'respond') fail('STALE_REF', 'view')
      if (c.name === 'run_local' && !this.policy.runLocal) fail('DENIED', 'policy')
      const bridge = m.tabId ? t.bridge : undefined
      const op = receipt.op || undefined
      const withFiles =
        ('save' in c.args && c.args.save) ||
        ('file' in c.args && c.args.file) ||
        (c.name === 'respond' && ['upload', 'drop'].includes(c.args.answer.kind)) ||
        (c.name === 'run_local' && c.args.source.kind === 'file')
      const roots = withFiles ? await this.roots() : []
      const rules: Rules[] = this.policy.grants.flatMap((g) => {
        if (g.kind !== 'field' || g.profile !== (m.tabId ? t.profile : 'isolated')) return []
        const { value, ...rule } = g
        return [rule]
      })
      this.verify(m)
      guard(signal)
      const auth = await bridge?.request<{ key: string; generation: string; document?: string }>('action', {
        page: tab,
        task: t.id,
        op,
        tool: c.name,
        readOnly,
        budget,
        generation: readOnly || c.name === 'respond' ? undefined : m.generation,
      })
      const settings: Settings = {
        roots,
        runLocal: this.policy.runLocal,
        rules,
        key: auth?.key,
        document: auth?.document,
      }
      const expiry = new AbortController()
      const active = AbortSignal.any([signal, expiry.signal])
      const control = async (r: Control): Promise<string> => {
        guard(active)
        this.verify(m)
        if (r.kind === 'grant') {
          const field =
            c.name === 'fill' &&
            c.args.fields.some((f) => f.value.kind === 'grant' && f.value.alias === r.alias)
          if (!field && !(c.name === 'navigate' && c.args.to.kind === 'grant' && c.args.to.alias === r.alias))
            fail('DENIED')
          return this.grant(t, r.alias, field ? 'field' : 'url', !m.tabId)
        }
        if (
          !bridge ||
          (r.kind === 'navigate' && c.name !== 'navigate') ||
          (r.kind === 'reset' && c.name !== 'emulate')
        )
          fail('DENIED')
        await bridge.request(r.kind, {
          page: tab,
          task: t.id,
          key: auth?.key,
          url: r.kind === 'navigate' ? r.url : undefined,
        })
        return ''
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let success = false
      let interrupt: (() => void) | undefined
      const finish = (extra: object) =>
        bridge?.request<{ generation: string; hasPopup: boolean }>('complete', {
          page: tab,
          task: t.id,
          key: auth?.key,
          op,
          ...extra,
        })
      try {
        this.verify(m)
        guard(signal)
        receipt.state = 'dispatched'
        if (!readOnly) {
          m.view = undefined
          m.proof = undefined
        }
        const timeout = new Promise<never>((_, reject) => {
          if (!readOnly) {
            interrupt = () => reject(new Failure({ code: 'CANCELLED', effect: 'unknown', stage: 'cancel' }))
            signal.addEventListener('abort', interrupt, { once: true })
          }
          timer = setTimeout(
            () => {
              expiry.abort()
              reject(
                new Failure({
                  code: readOnly ? 'WAIT_TIMEOUT' : 'OUTCOME_UNKNOWN',
                  effect: readOnly ? 'none' : 'unknown',
                  stage: 'deadline',
                }),
              )
            },
            Math.max(1, deadline - Date.now()),
          )
        })
        const result = await Promise.race([worker.run(tab, c, settings, active, control), timeout])
        clearTimeout(timer)
        if (result.open) {
          const child = await this.acquire(
            t,
            { kind: 'new', task: t.id, url: result.open.url, keep: result.open.keep },
            undefined,
            t.id,
            signal,
            m,
          )
          result.data = { ...result.data, newTab: child.tab }
        }
        if (op && jsonBytes(result.data) > inlineLimit) fail('PAYLOAD_TOO_LARGE', 'output', 'done')
        success = true
        const done = await finish({
          effect: 'done',
          completed: 'completed' in result.data ? result.data.completed : undefined,
        })
        this.verify(m)
        if (done) m.generation = done.generation
        if (
          'view' in result.data &&
          typeof result.data.view === 'string' &&
          !('cursor' in c.args && c.args.cursor)
        )
          this.remember(m, result.data.view)
        if (op && c.name !== 'emulate' && !readOnly && (!bridge || done?.hasPopup)) {
          const hints = await this.list(t, m).catch(() => undefined)
          this.verify(m)
          const popupTabs = hints?.tabs
            ?.filter((row) => row.opener === tab && row.originOp === op)
            .map((row) => row.tab)
          if (popupTabs?.length && jsonBytes({ ...result.data, popupTabs }) <= inlineLimit)
            result.data = { ...result.data, popupTabs }
        }
        return result
      } catch (error) {
        const lost = t.stopping ?? m.lost
        const original = failure(error, c.name, readOnly ? 'none' : 'unknown')
        const err = lost
          ? new Failure(
              { ...original.fault, code: lost, stage: c.name, effect: readOnly ? 'none' : 'unknown' },
              original.report,
            )
          : original
        if (err.fault.effect === 'unknown' && !readOnly) m.uncertain = true
        if (!success)
          await finish({
            effect: err.fault.effect,
            cause: err.message,
            stage: err.fault.stage,
            completed: err.fault.completed,
          })?.catch(() => {})
        if (
          !readOnly &&
          (err.fault.stage === 'deadline' || (signal.aborted && err.fault.effect === 'unknown'))
        )
          await this.stopLost(m)
        throw err
      } finally {
        clearTimeout(timer)
        if (interrupt) signal.removeEventListener('abort', interrupt)
      }
    }
    const result = m.queue.then(run)
    m.queue = result.then(
      () => {},
      () => {},
    )
    try {
      return await result
    } finally {
      m.waiting--
    }
  }
  private track(t: Task, work: () => Promise<Reply>) {
    if (t.ended || t.stopping || t.finishing) fail(t.stopping ?? 'TASK_ENDED', 'admit')
    t.last = Date.now()
    const result = work()
    t.inflight.add(result)
    const release = () => {
      t.inflight.delete(result)
      t.last = Date.now()
    }
    void result.then(release, release)
    return result
  }
  private readonly janitor = setInterval(() => this.prune(), 30000).unref()
  private prune() {
    for (const t of this.tasks.values()) {
      if (!t.ended && !t.finishing && !t.members.size && !t.inflight.size && Date.now() - t.last > 120000) {
        t.ended = Date.now()
        this.ledger.expire(t.id)
        void t.bridge?.request('finish', { task: t.id }).catch(() => {})
      }
      if (t.ended && Date.now() - t.ended > 900000) {
        for (const map of [this.members, this.views, this.popups])
          for (const [id, m] of map) if (m.task === t) map.delete(id)
        this.tasks.delete(t.id)
      }
    }
  }
  private valid(reply: Reply) {
    const data = reply.data
    if ('tab' in data && typeof data.tab === 'string') {
      const m = this.members.get(data.tab)
      if (!m || m.lost || m.task.ended) return false
      if ('view' in data && data.view && data.view !== m.view) return false
    }
    return true
  }
  async call(c: Command, signal: AbortSignal): Promise<Reply> {
    guard(signal)
    this.catalog.state()
    this.prune()
    const valid = (r: Reply) => this.valid(r)
    switch (c.name) {
      case 'status':
        return { data: await this.status(c.args, signal) }
      case 'tabs':
        return { data: await this.catalog.tabs(c.args) }
      case 'read': {
        if (this.readers >= 8) fail('CAPACITY')
        this.readers++
        try {
          return { data: await this.catalog.read(c.args) }
        } finally {
          this.readers--
        }
      }
      case 'receipt':
        return { data: await this.receipt(c.args) }
      case 'begin': {
        const t = this.create(c.args)
        try {
          if (t.mode === 'daily' && !t.plan.group) await this.pool.prepare()
          if (t.plan.group?.kind === 'existing') await this.activate(t)
        } catch (e) {
          this.tasks.delete(t.id)
          throw e
        }
        return { data: { task: t.id, mode: t.mode, profile: t.profile } }
      }
      case 'show': {
        const a = c.args
        return this.ledger.run(
          a.tab,
          a.op,
          c,
          async (r) => {
            r.state = 'dispatched'
            try {
              return { data: await this.show(a, signal) }
            } finally {
              if (!this.members.has(a.tab)) this.ledger.expire(a.tab)
            }
          },
          () => true,
        )
      }
      case 'bind': {
        const { op, source } = c.args
        const scope = source.task ?? (source.kind === 'tab' ? source.tab : fail('INVALID_ARGUMENT'))
        return this.ledger.run(
          scope,
          op,
          c,
          async (r) => {
            let implicit: Task | undefined
            try {
              if (
                !source.task &&
                (source.kind !== 'tab' || this.members.has(source.tab) || this.popups.has(source.tab))
              )
                fail('INVALID_ARGUMENT')
              const task = source.task
                ? this.get(source.task)
                : (implicit = this.create({ profile: this.catalog.resolve(scope).profile }))
              return await this.track(task, async () => {
                r.state = 'dispatched'
                return { data: await this.acquire(task, source, op, scope, signal) }
              })
            } catch (e) {
              if (implicit) {
                await implicit.bridge?.request('finish', { task: implicit.id }).catch(() => {})
                implicit.ended = Date.now()
              }
              throw e
            } finally {
              if (!source.task && !this.members.has(scope)) this.ledger.expire(scope)
            }
          },
          valid,
        )
      }
      case 'group': {
        const a = c.args,
          t = this.get(a.task)
        return this.ledger.run(
          t.id,
          a.op,
          c,
          async (r) =>
            this.track(t, () => {
              const prior = a.action.kind === 'seal' ? [...t.inflight] : []
              const work = t.layout.then(async () => {
                await Promise.allSettled(prior)
                guard(signal)
                r.state = 'dispatched'
                return { data: await this.group(t, a, signal) }
              })
              t.layout = work.then(
                () => {},
                () => {},
              )
              return work
            }),
          valid,
        )
      }
      case 'end': {
        const a = c.args,
          t = this.get(a.task)
        return this.ledger.run(
          t.id,
          a.op,
          c,
          async (r) => {
            r.state = 'dispatched'
            return { data: await this.end(t, { ...a, op: r.op }) }
          },
          () => true,
          a.action.kind === 'stop',
        )
      }
      default: {
        const a = c.args
        const m = 'tab' in a ? this.members.get(a.tab) : this.views.get(a.view)
        if (!m) fail('STALE_REF', 'route')
        const op = 'op' in a ? a.op : a.save?.op
        const execute = (r: Receipt) => this.track(m.task, () => this.page(m, c, signal, r))
        return op ? this.ledger.run(m.task.id, op, c, execute, valid) : execute(transient())
      }
    }
  }
  async close() {
    this.closed = true
    clearInterval(this.janitor)
    this.catalog.close()
    await this.pool.close()
    const workers = new Set([...this.members.values()].map((m) => m.worker))
    await Promise.allSettled([...workers].map((w) => w?.close()))
  }
}
