import {
  leases,
  tasks,
  tickets,
  creating,
  uuid,
  lookup,
  check,
  mine,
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
import { bind, detach, generation } from './session.js'

const queues = new Map()
const groupLocks = new Map()
const groups = chrome.tabGroups
const tabs = chrome.tabs

async function layout(x, work, windows = [x.window], groupId) {
  if (groupId !== undefined) {
    if (groupLocks.has(groupId)) fail('GROUP_BUSY')
    groupLocks.set(groupId, x.task)
  }
  const pending = Promise.all(windows.map((id) => queues.get(id))).then(async () => {
    x.moving = true
    try {
      return await work()
    } finally {
      x.moving = false
    }
  })
  const tail = pending.catch(() => {})
  for (const id of windows) queues.set(id, tail)
  try {
    return await pending
  } finally {
    if (groupId !== undefined) groupLocks.delete(groupId)
    for (const id of windows) if (queues.get(id) === tail) queues.delete(id)
  }
}

export function taskFor(sid, id) {
  const t = tasks.get(id)
  if (!t || t.sid !== sid) fail('STALE')
  if (t.stopping) fail(t.stopReason || 'TASK_ENDED')
  return t
}
export async function begin(sid, a, send, onRelease) {
  const task = {
    sid,
    send,
    onRelease,
    id: a.task,
    alias: uuid(),
    revision: 0,
    name: a.name,
    color: a.color || 'blue',
    window: a.window,
    private: a.sessionKind === 'incognito',
    groups: new Map(),
    stopped: new Set(),
    members: new Map(),
    history: new Map(),
  }
  tasks.set(task.id, task)
  if (a.groupRef) {
    try {
      const ref = tickets.get(a.groupRef)
      if (!ref?.group || ref.sid !== sid || ref.expires < Date.now()) fail('STALE_GROUP')
      if (ref.private !== task.private) fail('WRONG_PROFILE')
      if (task.window !== undefined && task.window !== ref.window) fail('WINDOW_MISMATCH')
      const g = await groups.get(ref.id).catch(() => null)
      if (!g || g.windowId !== ref.window || tickets.get(a.groupRef) !== ref) fail('STALE_GROUP')
      taskFor(sid, task.id)
      task.target = { id: g.id, window: g.windowId }
      task.window = g.windowId
      task.groups.set(g.windowId, g.id)
    } catch (error) {
      tasks.delete(task.id)
      throw error
    }
  }
  return { task: task.id }
}
function reserve(task, id, window, source) {
  if (task.stopping || task.stopped.has(id)) fail(task.stopReason || 'USER_STOPPED')
  if (leases.has(id)) fail('BUSY')
  task.revision++
  const x = {
    id,
    window,
    task,
    member: 'item_' + uuid(),
    ticket: 'tab_' + uuid(),
    source,
    frames: 0,
    popups: new Map(),
    placement: 'inPlace',
  }
  leases.set(id, x)
  task.members.set(x.member, x)
  return x
}
export function describe(x) {
  return {
    member: x.member,
    page: x.page,
    ticket: x.ticket,
    source: x.source,
    placement: x.placement,
    reason: x.reason,
    groupId: x.group,
    tabId: x.id,
    windowId: x.window,
    active: x.active,
    removedGroupId: x.removedGroupId,
    removedWindowId: x.removedWindowId,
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
  if (!ordinary(a.url) && a.url !== 'about:blank') fail('DENIED')
  const source = a.fromPage && [...task.members.values()].find((m) => m.page === a.fromPage)
  const window = await chooseWindow(task, a.window)
  taskFor(task.sid, task.id)
  if (a.fromPage) {
    check(source)
    if (a.documentId) {
      const doc = await ready(source)
      check(source)
      if (a.documentId !== doc.documentId || a.generation !== generation(source)) fail('STALE_REF')
    }
  }
  taskFor(task.sid, task.id)
  task.window ??= window
  const touched = new Set()
  creating.add(touched)
  try {
    if (a.cancelled()) fail('CANCELLED')
    const tab = await tabs.create({ windowId: window, url: a.url, active: false })
    if (tab.windowId !== window || task.stopping || source?.done || source?.lost) {
      const retained = {
        member: 'item_' + uuid(),
        tabId: tab.id,
        windowId: tab.windowId,
        retained: true,
        disposition: 'handed-back',
      }
      task.history.set(tab.id, retained)
      throw Object.assign(new Error(task.stopReason || source?.lost || 'OUTCOME_UNKNOWN'), { retained })
    }
    const result = reserve(task, tab.id, window, a.disposition || 'result')
    result.blank = a.url === 'about:blank'
    result.openedFrom = source
    return result
  } finally {
    creating.delete(touched)
  }
}
async function join(x, a) {
  if (x.group !== undefined) return
  const destination = x.task.target?.window ?? x.window
  await layout(
    x,
    async () => {
      let t = await current(x)
      if (x.group !== undefined) return
      const list = await tabs.query({ windowId: x.window })
      const origin = t.groupId === -1 ? null : await groups.get(t.groupId)
      const id = x.task.target?.id ?? x.task.groups.get(x.window)
      const target = id === undefined ? null : await groups.get(id).catch(() => null)
      if (id !== undefined && !target) fail('STALE_GROUP')
      if (target && t.groupId === target.id) {
        x.group = target.id
        x.placement = 'alreadyGrouped'
        return
      }
      if (destination !== t.windowId && !a.moveWindow) {
        x.reason = 'WINDOW_MISMATCH'
        return
      }
      x.reason = t.pinned
        ? 'PINNED'
        : split(t)
          ? 'SPLIT'
          : origin?.shared || target?.shared
            ? 'SHARED'
            : origin?.collapsed || target?.collapsed
              ? 'COLLAPSED'
              : !a.permanent && origin && list.filter((v) => v.groupId === origin.id).length < 2
                ? 'LAST_MEMBER'
                : !a.permanent && destination !== t.windowId && list.length === 1
                  ? 'LAST_WINDOW_TAB'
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
        x.before = {
          index,
          window: t.windowId,
          group: t.groupId,
          left: order[index - 1],
          right: order[index + 1],
        }
      }
      if (destination !== t.windowId) {
        check(x)
        if (a.cancelled()) fail('CANCELLED')
        t = await tabs.move(x.id, { windowId: destination, index: -1 })
        x.window = destination
        check(x)
      }
      const options = target ? { groupId: target.id } : { createProperties: { windowId: x.window } }
      for (let i = 0; ; i++) {
        const now = await current(x)
        if (now.windowId !== destination || now.groupId !== t.groupId || now.pinned || x.touched)
          fail('STALE')
        if (a.cancelled()) fail('CANCELLED')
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
      if (a.permanent && origin && !(await groups.get(origin.id).catch(() => null)))
        x.removedGroupId = origin.id
      if (
        a.permanent &&
        destination !== x.before.window &&
        !(await chrome.windows.get(x.before.window).catch(() => null))
      )
        x.removedWindowId = x.before.window
    },
    [...new Set([x.window, destination])],
    x.task.target?.id ?? x.task.groups.get(x.window),
  )
}
async function restore(x) {
  if (x.group === undefined) return 'in-place'
  if (!x.before) return 'in-place'
  const t = await lookup(x.id)
  if (!t || t.groupId !== x.group || t.windowId !== x.window || t.pinned || x.touched) return 'handed-back'
  const origin = x.before.group
  if (x.window !== x.before.window) {
    const w = await chrome.windows.get(x.before.window).catch(() => null)
    if (!w || x.touched) return 'partial'
    await tabs.move(x.id, { windowId: w.id, index: -1 })
    x.window = w.id
    if (x.touched) return 'handed-back'
  }
  if (origin !== -1) {
    const g = await groups.get(origin).catch(() => null)
    if (!g || g.windowId !== x.window || g.shared || g.collapsed || x.touched) return 'partial'
    await tabs.group({ tabIds: [x.id], groupId: origin })
  } else await tabs.ungroup(x.id)
  x.group = undefined
  x.placement = 'inPlace'
  const row = await tabs.query({ windowId: x.window })
  const page = row.find((t) => t.id === x.id)
  if (!page || page.groupId !== origin || page.pinned || x.touched) return 'handed-back'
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
  } else if (rest[index - 1]?.groupId === rest[index]?.groupId && rest[index]?.groupId >= 0) return 'partial'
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
    if ([...creating].some((pending) => pending.has(c.id))) fail('BUSY')
    const source = a.fromPage && mine(task.sid, a.fromPage)
    if (source && (source.task !== task || !source.popups.has(c.id))) fail('STALE')
    x = reserve(task, c.id, c.window, 'borrowed')
    x.openedFrom = source
  }
  try {
    if (!existing && a.layoutToken) x.ticket = a.layoutToken
    if (a.candidate) {
      const c = candidate(task.sid, a.candidate)
      tickets.delete(a.candidate)
      const verified = await verifyCandidate(c)
      if (a.current) {
        const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
        if (!verified.active || verified.windowId !== w.id || !(await current(x)).active)
          fail('TARGET_CHANGED')
      }
      x.candidate = c
    }
    const t = await current(x)
    x.originalGroup ??= t.groupId
    if (kind !== 'add') {
      if (x.page) fail('BUSY')
      x.location = await ready(x)
      if (x.candidate && !existing) await verifyCandidate(x.candidate)
    }
    if (a.cancelled()) fail('CANCELLED')
    if (task.name || task.target) await join(x, a)
    check(x)
    if (task.window === undefined && x.group !== undefined) task.window = x.window
    if (kind !== 'add') {
      x.pending = true
      x.page = a.pageToken
      await rememberScroll(x, t)
      check(x)
      if (a.cancelled()) fail('CANCELLED')
      bind(x, t, lose)
    }
    const after = await current(x)
    x.active = after.active
    return { ...describe(x), windowId: after.windowId, groupId: after.groupId, location: x.location }
  } catch (error) {
    if (existing && kind === 'claim' && x.page && !x.done) await downgrade(x)
    else if (!existing) {
      const outcome = await release(x, kind === 'open' || !!x.lost)
      error.retained = outcome
    }
    throw error
  }
}

export async function downgrade(x) {
  if (x.channel) {
    x.task.send({ sid: x.task.sid, event: 'lost', page: x.page, reason: 'INIT_FAILED' })
    await detach(x)
  }
  x.pending = false
  x.channel = undefined
  x.page = undefined
  const tab = await current(x)
  return { ...describe(x), retained: true, detached: true, disposition: 'layout', groupId: tab.groupId }
}

async function scroll(x, action) {
  const [frame] = await chrome.scripting
    .executeScript({
      target: { tabId: x.id, documentIds: [x.location.documentId] },
      world: 'ISOLATED',
      func: (action, initial, expected) => {
        if (action === 'restore' && expected && scrollX === expected[0] && scrollY === expected[1])
          scrollTo({ left: initial[0], top: initial[1], behavior: 'instant' })
        return [scrollX, scrollY]
      },
      args: [action, x.scroll ?? null, x.lastScroll ?? null],
    })
    .catch(() => [])
  return frame?.result
}
async function rememberScroll(x, tab) {
  const w = await chrome.windows.get(tab.windowId)
  check(x)
  x.viewed ||= w.focused && (tab.active || split(tab))
  if (!x.viewed) x.scroll = await scroll(x, 'read')
}
export async function observedScroll(x) {
  if (!x.viewed && x.scroll && !x.done) x.lastScroll = await scroll(x, 'read')
}

let presentation = Promise.resolve()
let showing
export function show(sid, a) {
  const run = presentation.then(async () => {
    let x, c
    if (a.candidate) {
      c = candidate(sid, a.candidate)
      if (c.private) fail('PRIVATE_READ_ONLY')
      if (leases.has(c.id) || [...creating].some((p) => p.has(c.id))) fail('BUSY')
      tickets.delete(a.candidate)
      x = { task: { sid }, id: c.id, reading: true, presenting: true, window: c.window }
      leases.set(x.id, x)
    } else {
      x = taskFor(sid, a.task).members.get(a.member)
      check(x)
    }
    const intent = (showing = { id: x.id, window: x.window })
    const validate = () => {
      check(x)
      if (intent.conflict || x.window !== intent.window || a.cancelled?.()) fail('TARGET_CHANGED')
    }
    let dispatched = false
    try {
      const t = c ? await verifyCandidate(c) : await current(x)
      if (!ordinary(t.url) && !x.blank) fail('RESTRICTED_TARGET')
      if (t.frozen || t.discarded) fail('TAB_SUSPENDED')
      if (split(t)) fail('SPLIT')
      let w = await chrome.windows.get(t.windowId)
      validate()
      if (w.state === 'minimized') {
        dispatched = true
        await chrome.windows.update(w.id, { state: 'normal' })
        validate()
      }
      if (!t.active) {
        dispatched = true
        await tabs.update(x.id, { active: true })
      }
      w = await chrome.windows.get(t.windowId)
      if (!w.focused && !intent.conflict) {
        validate()
        if (!(await lookup(x.id))?.active) intent.conflict = true
        validate()
        dispatched = true
        await chrome.windows.update(w.id, { focused: true })
      }
      const tab = await lookup(x.id)
      if (!tab) fail('TARGET_CLOSED')
      const window = await chrome.windows.get(tab.windowId)
      check(x)
      const shown =
        !intent.conflict &&
        tab.windowId === intent.window &&
        tab.active &&
        window.focused &&
        window.state !== 'minimized'
      return {
        op: a.op,
        tabId: x.id,
        window: window.id,
        shown,
        active: tab.active,
        focused: window.focused,
        state: window.state,
        at: Date.now(),
        reason: shown ? undefined : 'SHOW_PARTIAL',
      }
    } catch (e) {
      if (dispatched) fail('OUTCOME_UNKNOWN')
      throw e
    } finally {
      showing = undefined
      if (c && leases.get(x.id) === x) leases.delete(x.id)
    }
  })
  presentation = run.catch(() => {})
  return run
}

export async function group(task, a) {
  if (a.action === 'update') {
    if (a.name) task.name = a.name
    if (a.color) task.color = a.color
    for (const [window, id] of task.groups)
      await layout(
        { task, window },
        async () => {
          const g = await groups.get(id).catch(() => null)
          taskFor(task.sid, task.id)
          if (!g || g.shared) fail('GROUP_UNAVAILABLE')
          await groups.update(id, { title: a.name, color: a.color })
        },
        [window],
        id,
      )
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
  const disposition = await layout(x, () => restore(x), [x.window, x.before?.window ?? x.window])
  if (x.placement === 'alreadyGrouped') {
    x.group = undefined
    x.placement = 'inPlace'
  }
  return { ...describe(x), disposition }
}
export async function keep(task, a) {
  const all = a.scope === 'group'
  if (all)
    return layout(
      { task, window: task.window },
      () => deliver(task, a),
      [...task.groups.keys()],
      task.target?.id,
    )
  const x = task.members.get(a.member)
  check(x)
  if (x.source === 'borrowed') fail('DENIED')
  await current(x)
  x.source = 'result'
  return { members: [describe(x)] }
}

async function deliver(task, a) {
  taskFor(task.sid, task.id)
  const expected = new Set(a.expected)
  if (!expected.size || expected.size !== a.expected.length) fail('INVALID_ARGUMENT')
  const delivery = [...expected].map((member) => {
    const x = task.members.get(member)
    return x ? { member, tabId: x.id, groupId: x.group, windowId: x.window } : { member }
  })
  const allTabs = await tabs.query({})
  taskFor(task.sid, task.id)
  const pages = a.expected.map((member) => {
    const x = task.members.get(member)
    if (!x || x.done) return { member, reason: 'MISSING_MEMBER' }
    const t = allTabs.find((t) => t.id === x.id)
    const matches =
      t &&
      x.group !== undefined &&
      t.groupId === x.group &&
      t.windowId === x.window &&
      (x.source !== 'borrowed' || a.includeBorrowed)
    return {
      ...describe(x),
      groupId: t?.groupId,
      retained: !!t,
      reason: matches ? undefined : x.reason || 'NOT_GROUPED',
    }
  })
  const selected = [...task.members.values()].filter((x) => !x.done && x.group !== undefined)
  for (const x of selected)
    if (!expected.has(x.member)) pages.push({ ...describe(x), reason: 'UNEXPECTED_MEMBER' })
  const unmanaged = allTabs
    .filter((t) => task.groups.get(t.windowId) === t.groupId && !task.members.has(leases.get(t.id)?.member))
    .map(({ id: tabId, windowId, groupId }) => ({ tabId, windowId, groupId }))
  if (pages.some((p) => p.reason))
    throw Object.assign(new Error('DELIVERY_MISMATCH'), { retained: { pages, unmanaged } })
  for (const x of selected) {
    if (x.source === 'temporary') x.source = 'result'
    x.keptGroup = true
  }
  task.delivery = delivery
  task.sealed = true
  return { members: selected.map(describe), pages, unmanaged }
}

export function release(x, preserve) {
  if (preserve || x.action || x.uncertain) x.touched = true
  if (x.done) return x.done
  // A followed result becomes independent only after its first verified snapshot.
  const pending = []
  for (const child of x.task.members.values()) {
    if (child.openedFrom !== x) continue
    child.openedFrom = undefined
    child.lost = x.lost || x.task.stopReason || 'STALE'
    if (child.lost === 'USER_STOPPED') x.task.stopped.add(child.id)
    pending.push(release(child, true))
  }
  x.done = (async () => {
    if (x.page)
      x.task.send({
        sid: x.task.sid,
        event: 'lost',
        page: x.page,
        reason: x.lost || x.task.stopReason || 'STALE',
      })
    await Promise.all([
      detach(x).catch(() => {
        x.quarantined = true
      }),
      ...pending,
    ])
    const disposition = await layout(x, async () => {
      if (x.quarantined) return 'quarantined'
      if (x.touched || x.dialog) return 'handed-back'
      if (x.scroll && x.lastScroll && !x.viewed) await scroll(x, 'restore')
      if (x.touched) return 'handed-back'
      if (x.keptGroup) return (await lookup(x.id))?.groupId === x.group ? 'kept-group' : 'partial'
      if (x.source === 'temporary') {
        const t = await lookup(x.id)
        if (
          !t ||
          x.touched ||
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
    }, [x.window, x.before?.window ?? x.window]).catch(() => 'partial')
    if (!x.quarantined && leases.get(x.id) === x) leases.delete(x.id)
    const t = await lookup(x.id)
    const result = {
      ...describe(x),
      disposition: x.partial ? 'partial' : disposition,
      retained: !!t,
      groupId: t?.groupId,
      detached: !x.quarantined,
      reason: x.lost || x.task.stopReason || x.reason,
      effect: x.action || x.uncertain ? 'unknown' : undefined,
    }
    x.task.history.set(x.member, result)
    x.task.members.delete(x.member)
    x.task.revision++
    x.task.onRelease()
    changed()
    return result
  })()
  return x.done
}
export function end(task, preserve, reason) {
  if (reason === 'USER_STOPPED' || !task.stopReason) task.stopReason = reason
  task.stopping = true
  if (preserve) for (const x of task.members.values()) x.touched = true
  if (task.ending) return task.ending
  const pending = [...task.members.values()].map((x) => release(x, preserve))
  task.ending = Promise.all(pending).then(async () => {
    const tabsNow = await tabs.query({})
    tasks.delete(task.id)
    const actual = new Map(tabsNow.map((t) => [t.id, t]))
    const pages = [...task.history.values()].map((p) => {
      const t = actual.get(p.tabId)
      return {
        ...p,
        retained: !!t,
        active: t?.active,
        groupId: t?.groupId,
        windowId: t?.windowId ?? p.windowId,
      }
    })
    const delivered =
      task.delivery &&
      !!task.sealed &&
      task.delivery.every((p) => {
        const t = actual.get(p.tabId)
        return (
          t && t.groupId === p.groupId && t.windowId === p.windowId && task.history.get(p.member)?.detached
        )
      })
    const managed = new Set(pages.map((p) => p.tabId))
    const unmanaged = tabsNow
      .filter((t) => t.groupId >= 0 && task.groups.get(t.windowId) === t.groupId && !managed.has(t.id))
      .map(({ id: tabId, windowId, groupId }) => ({ tabId, windowId, groupId }))
    return { pages, delivered, unmanaged }
  })
  return task.ending
}
export function lose(id, reason = 'USER_STOPPED') {
  const x = leases.get(id)
  if (!x) return
  if (x.done && reason !== 'USER_STOPPED') return x.done
  if (x.reading) {
    x.task.stopping = true
    return
  }
  x.lost = reason
  if (reason === 'USER_STOPPED') x.task.stopped.add(id)
  return release(x, true)
}
export function observeLayout() {
  tabs.onActivated.addListener(({ tabId }) => {
    changed()
    const x = leases.get(tabId)
    if (x) x.viewed = true
    if (showing && showing.id !== tabId) showing.conflict = true
  })
  tabs.onCreated.addListener((t) => {
    for (const pending of creating) pending.add(t.id)
    changed()
  })
  tabs.onDetached.addListener((id) => {
    changed()
    const x = leases.get(id)
    if (x && !x.moving) x.touched = true
  })
  tabs.onAttached.addListener((id, info) => {
    changed()
    const x = leases.get(id)
    if (x) x.window = info.newWindowId
  })
  tabs.onRemoved.addListener((id) => {
    changed(id)
    void lose(id, 'TARGET_CLOSED')
  })
  tabs.onReplaced.addListener((_, old) => {
    changed(old)
    void lose(old, 'TARGET_REPLACED')
  })
  tabs.onMoved.addListener((id) => {
    changed()
    const x = leases.get(id)
    if (x && !x.moving) x.touched = true
  })
  tabs.onUpdated.addListener((id, delta) => {
    changed()
    const x = leases.get(id)
    if (
      x &&
      !x.moving &&
      (delta.pinned !== undefined ||
        delta.splitViewId !== undefined ||
        (delta.groupId !== undefined && delta.groupId !== (x.group ?? x.originalGroup)))
    )
      x.touched = true
  })
  chrome.windows.onFocusChanged.addListener((id) => {
    changed()
    if (id >= 0 && showing && showing.window !== id) showing.conflict = true
    if (id >= 0)
      void tabs
        .query({ windowId: id, active: true })
        .then((active) => {
          for (const t of active) {
            const x = leases.get(t.id)
            if (x) x.viewed = true
          }
        })
        .catch(() => {})
  })
  groups.onRemoved.addListener((g) => {
    changed()
    for (const [key, ref] of tickets) if (ref.group && ref.id === g.id) tickets.delete(key)
    for (const task of tasks.values())
      if (!task.target && task.groups.get(g.windowId) === g.id) task.groups.delete(g.windowId)
  })
  groups.onUpdated.addListener(() => changed())
  for (const event of [
    chrome.webNavigation.onBeforeNavigate,
    chrome.webNavigation.onCommitted,
    chrome.webNavigation.onHistoryStateUpdated,
    chrome.webNavigation.onReferenceFragmentUpdated,
    chrome.webNavigation.onErrorOccurred,
  ])
    event.addListener(({ tabId, frameId }) => changed(frameId === 0 ? tabId : undefined))
  chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
    const x = leases.get(sourceTabId)
    if (x?.popups) x.popups.set(tabId, { op: x.action?.op ?? x.lastOp, at: Date.now() })
  })
  chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
    const x = leases.get(tabId)
    if (frameId === 0 && x?.page && url && !ordinary(url) && url !== 'about:blank')
      void lose(tabId, 'RESTRICTED_TARGET')
  })
}
