import {
  leases,
  tasks,
  tickets,
  creating,
  uuid,
  lookup,
  check,
  current,
  ready,
  fail,
  ordinary,
  candidate,
  verifyCandidate,
  split,
  delay,
  changed,
} from './state.js'
import { detach, observeDebugger } from './cdp.js'

const queues = new Map()
const groups = chrome.tabGroups
const tabs = chrome.tabs

async function layout(x, work) {
  const pending = (queues.get(x.window) || Promise.resolve()).then(async () => {
    x.moving = true
    try {
      return await work()
    } finally {
      x.moving = false
    }
  })
  const tail = pending.catch(() => {})
  queues.set(x.window, tail)
  try {
    return await pending
  } finally {
    if (queues.get(x.window) === tail) queues.delete(x.window)
  }
}

export function taskFor(sid, id) {
  const t = tasks.get(id)
  if (!t || t.sid !== sid || t.stopping) fail('STALE')
  t.active = Date.now()
  return t
}
export function begin(sid, a, send, onRelease) {
  const task = {
    sid,
    send,
    onRelease,
    id: a.task,
    name: a.name,
    color: a.color || 'blue',
    window: a.window,
    private: a.sessionKind === 'incognito',
    groups: new Map(),
    stopped: new Set(),
    members: new Map(),
    active: Date.now(),
  }
  tasks.set(task.id, task)
  return { task: task.id }
}
function reserve(task, id, window, source) {
  if (task.stopping || task.stopped.has(id)) fail('USER_TAKEOVER')
  if (leases.has(id)) fail('BUSY')
  const x = { id, window, task, member: uuid(), source, frames: 0, popups: new Set(), placement: 'inPlace' }
  leases.set(id, x)
  task.members.set(x.member, x)
  return x
}
export function describe(x) {
  return {
    member: x.member,
    page: x.page,
    source: x.source,
    placement: x.placement,
    reason: x.reason,
    groupId: x.group,
    tabId: x.id,
    windowId: x.window,
  }
}
async function chooseWindow(task, explicit) {
  const choices = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter(
    (w) => w.incognito === task.private,
  )
  const id = explicit ?? task.window
  if (id !== undefined) {
    const window = choices.find((w) => w.id === id)
    if (!window) fail('NO_WINDOW')
    if (window.state === 'minimized') fail('WINDOW_MINIMIZED')
    return window.id
  }
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
  // On macOS even a background tabs.create restores a minimized window.
  const visible = choices.filter((w) => w.state !== 'minimized')
  return (
    (visible.find((w) => w.id === last?.id) || visible[0])?.id ??
    fail(choices.length ? 'WINDOW_MINIMIZED' : 'NO_WINDOW')
  )
}
async function create(task, a) {
  if (task.private) fail('PRIVATE_READ_ONLY')
  if (!ordinary(a.url)) fail('DENIED')
  const window = await chooseWindow(task, a.window)
  if (task.stopping) fail('STALE')
  task.window ??= window
  const touched = new Set()
  creating.add(touched)
  try {
    const tab = await tabs.create({ windowId: window, url: a.url, active: false })
    if (tab.active || tab.windowId !== window || touched.has(tab.id) || task.stopping) fail('USER_TAKEOVER')
    return reserve(task, tab.id, window, a.disposition || 'result')
  } finally {
    creating.delete(touched)
  }
}
async function join(x) {
  if (x.group !== undefined) return
  await layout(x, async () => {
    const t = await current(x)
    if (x.group !== undefined) return
    const list = await tabs.query({ windowId: x.window })
    const origin = t.groupId === -1 ? null : await groups.get(t.groupId)
    const id = x.task.groups.get(x.window)
    const target = id === undefined ? null : await groups.get(id).catch(() => null)
    x.reason = t.pinned
      ? 'PINNED'
      : split(t)
        ? 'SPLIT'
        : t.active
          ? 'ACTIVE'
          : origin?.shared || target?.shared
            ? 'SHARED'
            : origin?.collapsed || target?.collapsed
              ? 'COLLAPSED'
              : origin && list.filter((v) => v.groupId === origin.id).length < 2
                ? 'LAST_MEMBER'
                : undefined
    if (x.reason) return
    if (!x.before) {
      // Keep original neighbors even when adjacent tabs have already moved.
      const order = list.map((v) => v.id)
      for (const y of [...leases.values()].reverse()) {
        if (y.window !== x.window || !y.before || y === x || y.group === undefined) continue
        const index = order.indexOf(y.id)
        if (index === -1) continue
        order.splice(index, 1)
        const right = order.indexOf(y.before.right)
        const left = order.indexOf(y.before.left)
        order.splice(right >= 0 ? right : left >= 0 ? left + 1 : y.before.index, 0, y.id)
      }
      const index = order.indexOf(t.id)
      x.before = { index, group: t.groupId, left: order[index - 1], right: order[index + 1] }
    }
    const options = target ? { groupId: target.id } : { createProperties: { windowId: x.window } }
    for (let i = 0; ; i++) {
      const now = await current(x)
      if (now.groupId !== t.groupId || now.pinned || now.active || x.touched) fail('STALE')
      try {
        x.group = await tabs.group({ tabIds: [x.id], ...options })
        break
      } catch (e) {
        if (i === 2 || !String(e).includes('dragging')) throw e
        await delay(100 * (i + 1))
      }
    }
    if (!target) {
      x.task.groups.set(x.window, x.group)
      check(x)
      await groups.update(x.group, { title: x.task.name, color: x.task.color })
    }
    if ((await current(x)).groupId !== x.group) fail('STALE')
    x.placement = 'grouped'
  })
}
async function restore(x) {
  if (x.group === undefined) return 'in-place'
  const t = await lookup(x.id)
  if (!t || t.groupId !== x.group || t.windowId !== x.window || t.active || t.pinned || x.touched)
    return 'handed-back'
  const origin = x.before.group
  if (origin !== -1) {
    const g = await groups.get(origin).catch(() => null)
    if (!g || g.windowId !== x.window || g.shared || g.collapsed || x.touched) return 'partial'
    await tabs.group({ tabIds: [x.id], groupId: origin })
  } else await tabs.ungroup(x.id)
  x.group = undefined
  x.placement = 'inPlace'
  const row = await tabs.query({ windowId: x.window })
  const page = row.find((t) => t.id === x.id)
  if (!page || page.active || page.groupId !== origin || page.pinned || x.touched) return 'handed-back'
  const rest = row.filter((t) => t.id !== x.id)
  const anchor = (id) => rest.findIndex((t) => t.id === id && leases.get(id)?.group === undefined)
  const left = anchor(x.before.left),
    right = anchor(x.before.right)
  if (left >= 0 && right >= 0 && left >= right) return 'partial'
  let index = right >= 0 ? right : left >= 0 ? left + 1 : Math.min(x.before.index, rest.length)
  if (origin !== -1) {
    const first = rest.findIndex((t) => t.groupId === origin)
    const last = rest.findLastIndex((t) => t.groupId === origin)
    if (first === -1) return 'partial'
    index = Math.min(last + 1, Math.max(first, index))
  } else if (rest[index - 1]?.groupId === rest[index]?.groupId && rest[index]?.groupId >= 0)
    return 'partial'
  if (page.index !== index) await tabs.move(x.id, { index })
  const after = await lookup(x.id)
  x.before = undefined
  if (after?.index !== index || after.groupId !== origin) return 'partial'
  return x.source === 'borrowed' ? 'restored' : 'kept'
}

export async function acquire(task, a, kind) {
  if (task.private && kind !== 'add') fail('PRIVATE_READ_ONLY')
  let x
  const existing = a.member !== undefined
  if (existing) {
    x = task.members.get(a.member)
    check(x)
    if (x.page && kind === 'claim') fail('BUSY')
  } else if (kind === 'open') x = await create(task, a)
  else {
    const c = candidate(task.sid, a.candidate)
    if (c.private !== task.private) fail('WRONG_PROFILE')
    if (creating.size) fail('BUSY')
    x = reserve(task, c.id, c.window, 'borrowed')
  }
  try {
    if (a.candidate) {
      const c = candidate(task.sid, a.candidate)
      await verifyCandidate(c)
      tickets.delete(a.candidate)
    }
    const t = await current(x)
    x.originalGroup ??= t.groupId
    if (kind !== 'add') {
      if (x.page) fail('BUSY')
      x.location = await ready(x)
    }
    if (task.name) await join(x)
    check(x)
    if (task.window === undefined && x.group !== undefined) task.window = x.window
    if (kind !== 'add') {
      x.page = uuid()
      x.root = uuid()
      x.children = new Map()
    }
    return { ...describe(x), location: x.location }
  } catch (error) {
    if (!existing) {
      const outcome = await release(x, kind === 'open')
      if (kind === 'open') error.retained = outcome
    }
    throw error
  }
}

export async function group(task, a) {
  if (a.action === 'update') {
    if (a.name) task.name = a.name
    if (a.color) task.color = a.color
    for (const id of task.groups.values()) {
      const g = await groups.get(id).catch(() => null)
      if (g && !g.shared && !task.stopping) await groups.update(id, { title: a.name, color: a.color })
    }
    return { name: task.name, color: task.color, groups: [...task.groups.values()] }
  }
  if (a.action === 'add') {
    task.name ??= a.name || 'Aside'
    if (a.color) task.color = a.color
    return acquire(task, a, 'add')
  }
  const x = task.members.get(a.member)
  check(x)
  if (!x.page) return release(x, false)
  const disposition = await layout(x, () => restore(x))
  return { ...describe(x), disposition }
}
export async function keep(task, a) {
  const all = a.scope === 'group'
  const selected = all
    ? [...task.members.values()].filter(
        (x) => x.group !== undefined && (a.includeBorrowed || x.source !== 'borrowed'),
      )
    : [task.members.get(a.member)]
  if (!selected.length) fail('EMPTY_DELIVERY')
  for (const x of selected) {
    check(x)
    if (!all && x.source === 'borrowed') fail('DENIED')
    const t = await current(x)
    if (all && t.groupId !== x.group) fail('STALE')
  }
  for (const x of selected) check(x)
  for (const x of selected) {
    if (x.source === 'temporary') x.source = 'result'
    if (all) x.keptGroup = true
  }
  if (all) task.sealed = true
  return { members: selected.map(describe) }
}

export function release(x, preserve) {
  if (preserve || x.action || x.uncertain) x.touched = true
  if (x.done) return x.done
  x.done = (async () => {
    if (x.page) x.task.send({ sid: x.task.sid, event: 'lost', page: x.page })
    await detach(x)
    const disposition = await layout(x, async () => {
      if (x.quarantined) return 'quarantined'
      if (x.touched || x.dialog) return 'handed-back'
      if (x.keptGroup) return 'kept-group'
      if (x.source === 'temporary') {
        const t = await lookup(x.id)
        if (
          !t ||
          x.touched ||
          t.active ||
          t.pinned ||
          t.windowId !== x.window ||
          t.groupId !== (x.group ?? x.originalGroup) ||
          leases.get(x.id) !== x
        )
          return 'handed-back'
        await tabs.remove(x.id)
        return (await lookup(x.id)) ? 'partial' : 'closed'
      }
      const outcome = await restore(x)
      return x.source === 'result' && outcome === 'in-place' ? 'kept' : outcome
    }).catch(() => 'partial')
    if (!x.quarantined && leases.get(x.id) === x) leases.delete(x.id)
    x.task.members.delete(x.member)
    x.task.onRelease()
    changed()
    const t = await lookup(x.id)
    return {
      ...describe(x),
      disposition: x.partial ? 'partial' : disposition,
      retained: !!t,
      groupId: t?.groupId,
      detached: !x.quarantined,
    }
  })()
  return x.done
}
export function end(task, preserve) {
  task.stopping = true
  const pending = [...task.members.values()].map((x) => release(x, preserve))
  tasks.delete(task.id)
  return Promise.all(pending).then((pages) => ({ pages }))
}
export function lose(id) {
  for (const pending of creating) pending.add(id)
  const x = leases.get(id)
  if (!x) return
  if (x.reading) {
    x.task.stopping = true
    return
  }
  x.task.stopped.add(id)
  void release(x, true)
}
export function observeLayout() {
  observeDebugger(lose)
  tabs.onActivated.addListener(({ tabId }) => {
    changed()
    lose(tabId)
  })
  tabs.onCreated.addListener(() => changed())
  tabs.onDetached.addListener((id) => {
    changed(id)
    lose(id)
  })
  tabs.onRemoved.addListener((id) => {
    changed(id)
    lose(id)
  })
  tabs.onReplaced.addListener((_, old) => {
    changed(old)
    lose(old)
  })
  tabs.onMoved.addListener((id) => {
    changed()
    if (!leases.get(id)?.moving) lose(id)
  })
  tabs.onUpdated.addListener((id, delta) => {
    changed()
    const x = leases.get(id)
    if (
      delta.pinned !== undefined ||
      delta.splitViewId !== undefined ||
      (delta.groupId !== undefined && !x?.moving && delta.groupId !== (x?.group ?? x?.originalGroup))
    )
      lose(id)
  })
  chrome.windows.onFocusChanged.addListener((id) => {
    changed()
    if (id >= 0)
      void tabs
        .query({ windowId: id, active: true })
        .then((active) => {
          for (const t of active) if (leases.has(t.id)) lose(t.id)
        })
        .catch(() => {})
  })
  groups.onRemoved.addListener((g) => {
    changed()
    for (const task of tasks.values())
      if (task.groups.get(g.windowId) === g.id) task.groups.delete(g.windowId)
  })
  groups.onUpdated.addListener((g) => {
    changed()
    if (g.shared) for (const x of leases.values()) if (x.group === g.id) lose(x.id)
  })
  for (const event of [
    chrome.webNavigation.onBeforeNavigate,
    chrome.webNavigation.onCommitted,
    chrome.webNavigation.onHistoryStateUpdated,
    chrome.webNavigation.onReferenceFragmentUpdated,
    chrome.webNavigation.onErrorOccurred,
  ])
    event.addListener(({ tabId }) => changed(tabId))
  chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
    leases.get(sourceTabId)?.popups?.add(tabId)
  })
}
