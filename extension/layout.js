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
  getLayoutRevision,
} from './state.js'
import { bind, detach, generation } from './session.js'
import { inspectAppend, interruptedAppend, matchesAppend, mustMoveRight } from './orderedAppend.js'

const queues = new Map()
const groupLocks = new Map()
const groupGenerations = new Map()
let nextGroupGeneration = 0
const groups = chrome.tabGroups
const tabs = chrome.tabs

export function groupGeneration(groupId) {
  if (groupId === undefined || groupId < 0) return undefined
  let gen = groupGenerations.get(groupId)
  if (gen === undefined) {
    gen = ++nextGroupGeneration
    groupGenerations.set(groupId, gen)
  }
  return gen
}

function witnessScript() {
  if (!globalThis.__asideWitness) {
    const w = (globalThis.__asideWitness = {
      edits: 0,
      trustedEdits: 0,
      dirty: false,
      beforeunload: false,
    })
    const onEdit = (e) => {
      w.edits++
      if (e?.isTrusted) w.trustedEdits++
      w.dirty = true
      try {
        chrome.runtime
          .sendMessage({ asideWitness: 'edit', edits: w.edits, trusted: !!e?.isTrusted })
          .catch?.(() => {})
      } catch {}
    }
    for (const type of [
      'beforeinput',
      'input',
      'change',
      'keydown',
      'paste',
      'cut',
      'drop',
      'compositionstart',
    ])
      window.addEventListener(type, onEdit, { capture: true, passive: true })
    window.addEventListener(
      'beforeunload',
      () => {
        w.beforeunload = true
        try {
          chrome.runtime.sendMessage({ asideWitness: 'beforeunload' }).catch?.(() => {})
        } catch {}
      },
      { capture: true },
    )
  }
  return {
    edits: globalThis.__asideWitness.edits,
    trustedEdits: globalThis.__asideWitness.trustedEdits,
    dirty: globalThis.__asideWitness.dirty,
    beforeunload: globalThis.__asideWitness.beforeunload,
  }
}

export async function installWitness(x, { allowClosing = false } = {}) {
  if (!x || (x.done && !allowClosing)) return null
  const frames = await chrome.scripting
    .executeScript({
      target: { tabId: x.id, allFrames: true },
      world: 'ISOLATED',
      func: witnessScript,
    })
    .catch(() => null)
  if (!frames?.length) return null
  x.witnessInstalled = true
  return frames
}

export function recordWitnessEvent(tabId, msg) {
  const x = leases.get(tabId)
  if (!x || x.done) return
  if (msg.asideWitness === 'beforeunload') {
    x.beforeunloadPending = true
    if (x.closingAttempt) {
      x.closingAttempt.beforeunloadOpened = true
      x.closingAttempt.onInterrupt?.('beforeunload')
    }
    return
  }
  if (msg.asideWitness === 'edit') {
    if (!x.action || x.exposed || x.humanActive || x.viewed) {
      x.editEpoch++
      x.dirty = true
      x.userEdited = true
      x.foreignEdit = true
    }
  }
}

export async function syncWitness(x, tab, { afterAgentAction = false, allowClosing = false } = {}) {
  const t = tab ?? (await lookup(x.id))
  if (!t) return { ok: false, allFrames: false, edits: x.witnessEdits, beforeunload: false, humanActive: false }
  const w = await chrome.windows.get(t.windowId).catch(() => null)
  const humanActive = !!(w?.focused && (t.active || split(t)))
  x.humanActive = humanActive
  if (humanActive) {
    x.viewed = true
    x.exposed = true
  }
  if (t.url === 'about:blank' && x.blank && x.fromCreation && !x.exposed && !x.viewed && !x.dirty) {
    return { ok: true, allFrames: true, edits: 0, beforeunload: false, humanActive }
  }
  if (!ordinary(t.url)) {
    return {
      ok: false,
      allFrames: false,
      edits: x.witnessEdits,
      beforeunload: x.beforeunloadPending,
      humanActive,
    }
  }
  const [frames, navFrames] = await Promise.all([
    installWitness(x, { allowClosing }),
    chrome.webNavigation.getAllFrames({ tabId: x.id }).catch(() => null),
  ])
  if (!frames?.length) {
    return {
      ok: false,
      allFrames: false,
      edits: x.witnessEdits,
      beforeunload: x.beforeunloadPending,
      humanActive,
    }
  }
  const totalEdits = frames.reduce((sum, f) => sum + (f?.result?.edits || 0), 0)
  const anyBeforeunload = frames.some((f) => f?.result?.beforeunload)
  const expectedFrames = navFrames
    ? navFrames.filter((f) => !f.errorOccurred && ordinary(f.url)).length
    : frames.length
  const allFrames = frames.length >= expectedFrames
  if (afterAgentAction) {
    if (!x.exposed && !x.viewed && !humanActive && !x.foreignEdit) x.agentWitnessEdits = totalEdits
    x.witnessEdits = totalEdits
  } else {
    if (totalEdits > x.agentWitnessEdits) {
      if (totalEdits !== x.witnessEdits || !x.dirty) x.editEpoch++
      x.dirty = true
      x.userEdited = true
      x.foreignEdit = true
    }
    x.witnessEdits = totalEdits
  }
  if (anyBeforeunload) x.beforeunloadPending = true
  return { ok: true, allFrames, edits: totalEdits, beforeunload: anyBeforeunload, humanActive }
}

export async function assertCurrentTab(x, tab) {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] })
  const focused = wins.find((w) => w.focused)
  const last = focused ?? (await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null))
  const live = tab ?? (await current(x))
  if (!last || !live.active || live.windowId !== last.id) fail('TARGET_CHANGED')
}

export async function safeRemoveTab(x, a, { finishing = false } = {}) {
  if (x.dialog || x.beforeunloadPending || x.beforeunloadDismissed) {
    return { closed: false, uncertain: false, reason: x.beforeunloadDismissed ? 'PROTECTED' : 'DIALOG_PENDING' }
  }
  const attempt = {
    id: uuid(),
    beforeunloadOpened: false,
    beforeunloadDismissed: false,
    competingClose: false,
    interrupted: false,
    done: false,
    onInterrupt: null,
  }
  x.closingAttempt = attempt
  let timer
  const interrupted = new Promise((resolve) => {
    attempt.onInterrupt = (why) => resolve({ interrupted: true, why })
    timer = setTimeout(() => {
      attempt.interrupted = true
      resolve({ interrupted: true, why: 'timeout' })
    }, 2000)
  })
  const removal = tabs.remove(x.id).then(
    () => ({ removed: true }),
    (err) => ({ removed: false, err }),
  )
  try {
    const outcome = await Promise.race([removal, interrupted])
    attempt.done = true
    if (
      outcome.interrupted ||
      !outcome.removed ||
      attempt.beforeunloadOpened ||
      attempt.beforeunloadDismissed ||
      attempt.interrupted ||
      attempt.competingClose ||
      a?.cancelled?.() ||
      (!finishing && x.task.stopping) ||
      x.task.stopReason === 'USER_STOPPED' ||
      x.lost === 'USER_STOPPED'
    ) {
      x.uncertain = true
      x.touched = true
      return {
        closed: false,
        uncertain: true,
        reason: attempt.beforeunloadDismissed
          ? 'PROTECTED'
          : attempt.beforeunloadOpened
            ? 'DIALOG_PENDING'
            : 'OUTCOME_UNKNOWN',
      }
    }
    const stillThere = await lookup(x.id)
    if (stillThere || attempt.beforeunloadOpened || attempt.beforeunloadDismissed || attempt.competingClose) {
      x.uncertain = true
      x.touched = true
      return { closed: false, uncertain: true, reason: 'OUTCOME_UNKNOWN' }
    }
    return { closed: true, uncertain: false }
  } finally {
    clearTimeout(timer)
    if (x.closingAttempt === attempt) x.closingAttempt = undefined
  }
}

async function layout(x, work, windows = [x.window], groupId) {
  let lock
  if (groupId !== undefined) {
    lock = groupLocks.get(groupId) ?? { task: x.task, count: 0 }
    if (lock.task !== x.task) fail('GROUP_BUSY')
    lock.count++
    groupLocks.set(groupId, lock)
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
    if (lock && --lock.count === 0) groupLocks.delete(groupId)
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
    orderedAppend: !!a.orderedAppend,
    revision: 0,
    stopEpoch: 0,
    name: a.name,
    color: a.color || 'blue',
    window: a.window,
    private: a.sessionKind === 'incognito',
    groups: new Map(),
    groupGenerations: new Map(),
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
      const gen = groupGeneration(g.id)
      task.target = { id: g.id, window: g.windowId, generation: gen }
      task.window = g.windowId
      task.groups.set(g.windowId, g.id)
      task.groupGenerations.set(g.id, gen)
    } catch (error) {
      tasks.delete(task.id)
      throw error
    }
  }
  return { task: task.id }
}
function reserve(task, id, window, source, fromCreation = false) {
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
    fromCreation,
    frames: 0,
    popups: new Map(),
    placement: 'inPlace',
    editEpoch: 0,
    stopEpoch: 0,
    dirty: false,
    userEdited: false,
    foreignEdit: false,
    exposed: source === 'borrowed',
    humanActive: false,
    witnessInstalled: false,
    witnessEdits: 0,
    agentWitnessEdits: 0,
    beforeunloadPending: false,
    beforeunloadDismissed: false,
    movedSinceSeal: false,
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
    groupGeneration: x.groupGeneration,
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
    if (a.generation !== generation(source)) fail('STALE_REF')
  }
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
    const result = reserve(task, tab.id, window, a.disposition || 'result', true)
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
        x.groupGeneration = groupGeneration(target.id)
        x.task.groupGenerations.set(target.id, x.groupGeneration)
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
      x.groupGeneration = groupGeneration(x.group)
      x.task.groupGenerations.set(x.group, x.groupGeneration)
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
  if (kind === 'claim') a.claimed = true
  try {
    if (!existing && a.layoutToken) x.ticket = a.layoutToken
    const requireCurrent = !!(a.requireCurrent || a.current)
    if (a.candidate) {
      const c = candidate(task.sid, a.candidate)
      tickets.delete(a.candidate)
      const verified = await verifyCandidate(c)
      if (requireCurrent) await assertCurrentTab(x, verified)
      x.candidate = c
      x.requireCurrent = requireCurrent
    }
    const t = await current(x)
    x.originalGroup ??= t.groupId
    if (kind !== 'add') {
      if (x.page) fail('BUSY')
      x.location = await ready(x)
      if (x.candidate && !existing) await verifyCandidate(x.candidate)
      if (requireCurrent) await assertCurrentTab(x)
      if (ordinary(x.location.url)) {
        const frames = await installWitness(x)
        if (frames?.length) {
          const initial = frames.reduce((sum, f) => sum + (f?.result?.edits || 0), 0)
          x.witnessEdits = initial
          x.agentWitnessEdits = initial
        }
      }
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
      if (requireCurrent) await assertCurrentTab(x)
      if (a.cancelled()) fail('CANCELLED')
      bind(x, t, lose)
    }
    const after = await current(x)
    if (requireCurrent) await assertCurrentTab(x, after)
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
  const visible = tab.active || split(tab)
  x.humanActive = !!(w.focused && visible)
  x.viewed ||= x.humanActive || tab.active
  if (x.viewed) x.exposed = true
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
      x = { task: { sid }, id: c.id, reading: true, window: c.window }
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

const appendErrors = new Set([
  'STALE_CANDIDATE', 'STALE_GROUP', 'WRONG_PROFILE', 'DUPLICATE_MEMBER', 'ALREADY_GROUPED',
  'BUSY', 'PINNED', 'SPLIT', 'SHARED', 'COLLAPSED', 'LAST_MEMBER', 'LAST_WINDOW_TAB',
  'WINDOW_MISMATCH', 'GROUP_REPLACED', 'GROUP_BUSY', 'LAYOUT_CHANGED', 'USER_STOPPED', 'CANCELLED',
  'HUMAN_ACTIVE', 'TARGET_CLOSED', 'STALE', 'DELIVERY_MISMATCH',
])
const appendCode = error => appendErrors.has(error?.message) ? error.message : 'BRIDGE_ERROR'
const appendSnapshot = () => Promise.all([tabs.query({}), groups.query({})])

function checkAppend(task, a) {
  if (task.stopReason === 'USER_STOPPED') fail('USER_STOPPED')
  taskFor(task.sid, task.id)
  if (a.cancelled()) fail('CANCELLED')
  if (task.stopEpoch !== task.append.epoch || groupGeneration(task.target.id) !== task.target.generation)
    fail('GROUP_REPLACED')
  for (const x of task.append.items) {
    check(x)
    if (x.touched || x.humanActive) fail('HUMAN_ACTIVE')
  }
}

export async function prepareAppend(task, a) {
  if (!task.orderedAppend || task.append || !task.target || !Array.isArray(a.candidates) ||
      !a.candidates.length || a.candidates.length > 16) fail('INVALID_ARGUMENT')
  const items = []
  const results = a.candidates.map(() => ({ state: 'failed', code: 'NOT_ATTEMPTED' }))
  const options = { private: task.private, moveWindow: !!a.moveWindow, permanent: !!a.permanent }
  const state = task.append = { epoch: task.stopEpoch, items, options, keys: a.candidates, results }
  let index = 0
  try {
    for (const key of a.candidates) {
      index = items.length
      const c = candidate(task.sid, key)
      if (items.some(x => x.id === c.id)) fail('DUPLICATE_MEMBER')
      if ([...creating].some(pending => pending.has(c.id))) fail('BUSY')
      const x = reserve(task, c.id, c.window, 'borrowed')
      items.push(x)
      x.candidate = c
      const tab = await verifyCandidate(c)
      results[index].tabId = c.id
      x.originalGroup = tab.groupId
      checkAppend(task, a)
    }
    const [all, allGroups] = await appendSnapshot()
    const plan = inspectAppend(task.target, items.map(x => x.candidate), all, allGroups, options)
    if (plan.code) {
      index = plan.index
      fail(plan.code)
    }
    checkAppend(task, a)
    state.plan = plan
    state.token = uuid()
    return { plan: state.token }
  } catch (error) {
    const code = appendCode(error)
    results[index].code = code
    await end(task, true).catch(() => {})
    return { effect: 'none', code, index, batch: { verified: false, results } }
  }
}

export async function discardAppend(task) {
  if (!task.orderedAppend || task.append?.committing) fail('STALE')
  await end(task, true)
  return { discarded: true }
}

export async function commitAppend(task, a) {
  const state = task.append
  if (!task.orderedAppend || !state?.token || state.token !== a.plan || !a.op) fail('STALE')
  state.token = undefined
  state.committing = true
  const { plan, items, results } = state
  const { target } = plan
  const batch = { verified: false, results, window: target.window, groupId: target.id, unmanagedCount: plan.unmanaged.length }
  let completed = 0
  let moved = false
  let inFlight = false
  let report
  const snapshot = async (count) => {
    checkAppend(task, a)
    const [all, allGroups] = await appendSnapshot()
    checkAppend(task, a)
    if (!matchesAppend(plan, all, allGroups, count, groupGeneration(target.id))) fail('LAYOUT_CHANGED')
    return all
  }
  const issue = async (x, run) => {
    checkAppend(task, a)
    x.moving = true
    inFlight = true
    try {
      await run()
      inFlight = false
    } catch (error) {
      // Chrome explicitly refused the call. No retries while the user is dragging.
      if (/dragging|dragged/i.test(error?.message)) {
        inFlight = false
        fail('LAYOUT_CHANGED')
      }
      throw error
    } finally {
      x.moving = false
    }
  }
  try {
    await layout({ task }, async () => {
      checkAppend(task, a)
      for (const [i, x] of items.entries()) {
        if (candidate(task.sid, state.keys[i]) !== x.candidate) fail('STALE_CANDIDATE')
        await verifyCandidate(x.candidate)
      }
      const [all, allGroups] = await appendSnapshot()
      const checked = inspectAppend(target, items.map(x => x.candidate), all, allGroups, state.options)
      if (checked.code || JSON.stringify(checked) !== JSON.stringify(plan)) fail(checked.code || 'LAYOUT_CHANGED')
      checkAppend(task, a)
      for (const key of state.keys) tickets.delete(key)
      for (const x of items) {
        moved = false
        await verifyCandidate(x.candidate)
        let live = await snapshot(completed)
        let tab = live.find(t => t.id === x.id)
        if (!tab || tab.windowId !== x.candidate.window || tab.groupId !== x.originalGroup ||
            tab.url !== x.candidate.url || tab.pinned || split(tab)) fail('LAYOUT_CHANGED')
        if (mustMoveRight(tab, target, live)) {
          const move = tab.windowId !== target.window ? { windowId: target.window, index: -1 } : { index: -1 }
          await issue(x, () => tabs.move(x.id, move))
          moved = true
          x.window = target.window
          live = await snapshot(completed)
          tab = live.find(t => t.id === x.id)
          if (!tab || tab.pinned || split(tab) || tab.url !== x.candidate.url ||
              tab.incognito !== task.private || mustMoveRight(tab, target, live)) fail('LAYOUT_CHANGED')
        }
        await issue(x, () => tabs.group({ tabIds: [x.id], groupId: target.id }))
        x.group = target.id
        x.groupGeneration = target.generation
        x.placement = 'grouped'
        await snapshot(completed + 1)
        results[completed++] = { state: 'completed', tabId: x.id }
        moved = false
      }
      checkAppend(task, a)
      await deliver(task, { expected: items.map(x => x.member), includeBorrowed: true, cancelled: a.cancelled })
      checkAppend(task, a)
    }, plan.windows, target.id)
    checkAppend(task, a)
    report = await end(task, false)
    if (!report.delivered || a.cancelled() || task.stopEpoch !== state.epoch || task.stopReason ||
        report.pages.some(p => p.movedSinceSeal || !p.detached || p.reason)) fail('LAYOUT_CHANGED')
    batch.verified = true
    return { effect: 'done', batch, report }
  } catch (error) {
    const code = appendCode(error)
    report = await end(task, true).catch(e => e.retained)
    const interrupted = interruptedAppend(plan, report?.pages, { completed, moved, inFlight, code })
    batch.results = interrupted.results
    const effect = interrupted.effect
    return { effect, code, batch, report }
  }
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
export async function deliverTask(task, a) {
  const windows = [...new Set([...task.groups.keys(), ...(task.window !== undefined ? [task.window] : [])])]
  return layout(
    { task, window: task.window },
    () => deliver(task, a),
    windows,
    task.target?.id,
  )
}

export async function keep(task, a) {
  const all = a.scope === 'group'
  if (all) return deliverTask(task, a)
  const x = task.members.get(a.member)
  check(x)
  if (x.source === 'borrowed') fail('DENIED')
  await current(x)
  x.source = 'result'
  return { members: [describe(x)] }
}

async function deliver(task, a) {
  taskFor(task.sid, task.id)
  if (task.sealed) fail('SEALED')
  if (!Array.isArray(a.expected)) fail('INVALID_ARGUMENT')
  const expected = new Set(a.expected)
  if (!expected.size || expected.size !== a.expected.length) fail('INVALID_ARGUMENT')
  const [allTabs, allGroups] = await Promise.all([tabs.query({}), groups.query({})])
  taskFor(task.sid, task.id)
  if (task.orderedAppend) {
    checkAppend(task, a)
    if (!matchesAppend(task.append.plan, allTabs, allGroups, a.expected.length, groupGeneration(task.target.id)))
      fail('LAYOUT_CHANGED')
  }
  const liveTabs = new Map(allTabs.map((t) => [t.id, t]))
  const liveGroups = new Map(allGroups.map((g) => [g.id, g]))
  const seenTabIds = new Set()
  const deliveredMembers = []
  const delivery = []
  const selectedGroupKeys = new Set()
  for (const [w, g] of task.groups) selectedGroupKeys.add(`${w}/${g}`)

  const pages = a.expected.map((member) => {
    const x = task.members.get(member)
    if (!x || x.done) {
      return { member, retained: false, detached: true, disposition: 'missing', reason: 'MISSING_MEMBER' }
    }
    const t = liveTabs.get(x.id)
    const duplicate = seenTabIds.has(x.id)
    seenTabIds.add(x.id)
    if (t && t.groupId >= 0) selectedGroupKeys.add(`${t.windowId}/${t.groupId}`)
    if (x.group !== undefined && x.group >= 0) selectedGroupKeys.add(`${x.window}/${x.group}`)
    const liveGroup = x.group !== undefined ? liveGroups.get(x.group) : undefined
    let reason
    if (duplicate) reason = 'DUPLICATE_MEMBER'
    else if (!t) reason = 'MISSING_MEMBER'
    else if (x.lost || x.quarantined) reason = 'DETACHED'
    else if (x.source === 'borrowed' && a.includeBorrowed !== true) reason = 'BORROWED_MEMBER'
    else if (x.group === undefined || x.group < 0) reason = x.reason || 'NOT_GROUPED'
    else if (t.windowId !== x.window) reason = 'WINDOW_MISMATCH'
    else if (t.groupId !== x.group) reason = 'NOT_GROUPED'
    else if (!liveGroup || liveGroup.windowId !== t.windowId || groupGenerations.get(x.group) !== x.groupGeneration)
      reason = 'GROUP_REPLACED'
    else if (x.movedSinceSeal) reason = 'LAYOUT_CHANGED'

    if (!reason) {
      deliveredMembers.push(x)
      delivery.push({
        member: x.member,
        tabId: x.id,
        groupId: x.group,
        windowId: x.window,
        groupGeneration: x.groupGeneration,
        source: x.source,
      })
    }
    return {
      ...describe(x),
      windowId: t?.windowId ?? x.window,
      groupId: t?.groupId,
      retained: !!t,
      detached: !x.channel || x.channel.closed,
      disposition: reason ? 'mismatch' : 'kept-group',
      reason,
    }
  })

  for (const x of task.members.values()) {
    if (x.done || expected.has(x.member)) continue
    if (x.group !== undefined || x.source !== 'temporary') {
      const t = liveTabs.get(x.id)
      pages.push({
        ...describe(x),
        windowId: t?.windowId ?? x.window,
        groupId: t?.groupId,
        retained: !!t,
        detached: !x.channel || x.channel.closed,
        disposition: 'unexpected',
        reason: 'UNEXPECTED_MEMBER',
      })
    }
  }

  const expectedTabIds = new Set(deliveredMembers.map((x) => x.id))
  const unmanaged = allTabs
    .filter(
      (t) =>
        t.groupId >= 0 &&
        selectedGroupKeys.has(`${t.windowId}/${t.groupId}`) &&
        !expectedTabIds.has(t.id),
    )
    .map(({ id: tabId, windowId, groupId }) => ({ tabId, windowId, groupId }))

  if (pages.some((p) => p.reason))
    throw Object.assign(new Error('DELIVERY_MISMATCH'), { retained: { pages, delivered: false, unmanaged } })

  for (const x of deliveredMembers) {
    if (x.source === 'temporary') x.source = 'result'
    x.keptGroup = true
    x.sealedGroup = x.group
    x.sealedWindow = x.window
    x.sealedGroupGeneration = x.groupGeneration
  }
  task.delivery = delivery
  task.deliveredGroups = [...new Set(delivery.map((d) => d.groupId))]
  task.sealed = true
  task.revision++
  return {
    sealed: true,
    revision: task.revision,
    layoutRevision: getLayoutRevision(),
    members: deliveredMembers.map(describe),
    groups: task.deliveredGroups,
    pages,
    unmanaged,
  }
}

export function fenceStop(task, memberRef) {
  if (!memberRef) {
    task.stopEpoch = (task.stopEpoch || 0) + 1
    task.stopping = true
    task.stopReason = 'USER_STOPPED'
    for (const x of task.members.values()) {
      x.stopEpoch = (x.stopEpoch || 0) + 1
      x.lost = 'USER_STOPPED'
      x.touched = true
      x.action = undefined
      task.stopped.add(x.id)
      if (x.closingAttempt) {
        x.closingAttempt.interrupted = true
        x.closingAttempt.onInterrupt?.('stopped')
      }
      x.channel?.close()
    }
    return undefined
  }
  const x =
    task.members.get(memberRef) ??
    [...task.members.values()].find((m) => m.page === memberRef || m.id === memberRef)
  if (!x) fail('STALE')
  x.stopEpoch = (x.stopEpoch || 0) + 1
  x.lost = 'USER_STOPPED'
  x.touched = true
  x.action = undefined
  task.stopped.add(x.id)
  if (x.closingAttempt) {
    x.closingAttempt.interrupted = true
    x.closingAttempt.onInterrupt?.('stopped')
  }
  x.channel?.close()
  return x
}

export function release(x, preserve, options = {}) {
  const closeTemporary = !!options.closeTemporary && !preserve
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
    const urgentStop = x.lost === 'USER_STOPPED' || x.task.stopReason === 'USER_STOPPED'
    let disposition
    if (x.quarantined) disposition = 'quarantined'
    else if (urgentStop) disposition = 'handed-back'
    else if (x.task.orderedAppend) disposition = x.keptGroup && !x.touched ? 'kept-group' : 'handed-back'
    else
      disposition = await layout(
        x,
        async () => {
          if (x.quarantined) return 'quarantined'
          if (x.touched || x.dialog) return 'handed-back'
          if (x.scroll && x.lastScroll && !x.viewed) await scroll(x, 'restore')
          if (x.touched) return 'handed-back'
          if (x.keptGroup) {
            const live = await lookup(x.id)
            return live &&
              live.groupId === x.group &&
              live.windowId === x.window &&
              !x.movedSinceSeal
              ? 'kept-group'
              : 'partial'
          }
          if (x.source === 'temporary' && closeTemporary) {
            const t = await lookup(x.id)
            if (
              !t ||
              x.touched ||
              x.dirty ||
              x.userEdited ||
              x.foreignEdit ||
              x.exposed ||
              x.viewed ||
              x.humanActive ||
              !x.fromCreation ||
              x.dialog ||
              x.beforeunloadPending ||
              x.beforeunloadDismissed ||
              x.uncertain ||
              t.pinned ||
              split(t) ||
              t.active ||
              t.windowId !== x.window ||
              t.groupId !== (x.group ?? x.originalGroup) ||
              leases.get(x.id) !== x
            )
              return 'handed-back'
            const witness = await syncWitness(x, t, { allowClosing: true })
            if (
              !witness.ok ||
              !witness.allFrames ||
              witness.beforeunload ||
              witness.humanActive ||
              x.dirty ||
              x.userEdited ||
              x.foreignEdit ||
              x.exposed ||
              x.touched ||
              witness.edits !== x.agentWitnessEdits
            )
              return 'handed-back'
            const removed = await safeRemoveTab(x, undefined, { finishing: true })
            return removed.closed ? 'closed' : 'partial'
          }
          const outcome = await restore(x)
          return x.source === 'result' && outcome === 'in-place' ? 'kept' : outcome
        },
        [x.window, x.before?.window ?? x.window],
      ).catch(() => 'partial')
    if (!x.quarantined && leases.get(x.id) === x) leases.delete(x.id)
    const t = await lookup(x.id)
    const result = {
      ...describe(x),
      disposition: x.partial ? 'partial' : disposition,
      retained: !!t,
      groupId: t?.groupId,
      detached: !x.quarantined,
      movedSinceSeal: !!x.movedSinceSeal,
      reason: x.lost || x.task.stopReason || x.reason,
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
  if (reason === 'USER_STOPPED' && !task.stopping) fenceStop(task)
  if (reason === 'USER_STOPPED' || !task.stopReason) task.stopReason = reason
  task.stopping = true
  if (preserve) for (const x of task.members.values()) x.touched = true
  if (task.ending) return task.ending
  const pending = [...task.members.values()].map((x) =>
    release(x, preserve, { closeTemporary: !preserve }),
  )
  task.ending = Promise.all(pending).then(async () => {
    const [tabsNow, groupsNow] = await Promise.all([tabs.query({}), groups.query({})])
    tasks.delete(task.id)
    const actual = new Map(tabsNow.map((t) => [t.id, t]))
    const actualGroups = new Map(groupsNow.map((g) => [g.id, g]))
    const deliveryByMember = new Map((task.delivery ?? []).map((p) => [p.member, p]))
    const deliveredGroupKeys = new Set(
      (task.delivery ?? []).map((p) => `${p.windowId}/${p.groupId}`),
    )
    const pages = [...task.history.values()].map((p) => {
      const t = actual.get(p.tabId)
      let mismatchReason = p.reason
      const expected = deliveryByMember.get(p.member)
      if (!preserve && task.sealed && expected) {
        const g = actualGroups.get(expected.groupId)
        if (!t) mismatchReason = 'MISSING_MEMBER'
        else if (!p.detached) mismatchReason = 'INCOMPLETE_RELEASE'
        else if (p.movedSinceSeal) mismatchReason = 'LAYOUT_CHANGED'
        else if (t.windowId !== expected.windowId) mismatchReason = 'WINDOW_MISMATCH'
        else if (t.groupId !== expected.groupId) mismatchReason = 'LAYOUT_CHANGED'
        else if (
          !g ||
          g.windowId !== expected.windowId ||
          groupGenerations.get(expected.groupId) !== expected.groupGeneration
        )
          mismatchReason = 'GROUP_REPLACED'
      }
      return {
        ...p,
        retained: !!t,
        active: t?.active,
        groupId: t?.groupId,
        windowId: t?.windowId ?? p.windowId,
        reason: mismatchReason,
      }
    })
    let delivered
    if (task.delivery && task.sealed) {
      const retainedDeliveredTabs = pages
        .filter((p) => p.retained && deliveryByMember.has(p.member))
        .map((p) => p.tabId)
      const distinctDelivered = retainedDeliveredTabs.length === new Set(retainedDeliveredTabs).size
      const extraRetainedInGroup = pages.some(
        (p) =>
          p.retained &&
          !deliveryByMember.has(p.member) &&
          p.groupId !== undefined &&
          p.groupId >= 0 &&
          deliveredGroupKeys.has(`${p.windowId}/${p.groupId}`),
      )
      delivered =
        distinctDelivered &&
        !extraRetainedInGroup &&
        task.delivery.every((p) => {
          const t = actual.get(p.tabId)
          const g = actualGroups.get(p.groupId)
          const hist = task.history.get(p.member)
          return !!(
            t &&
            g &&
            t.groupId === p.groupId &&
            t.windowId === p.windowId &&
            g.windowId === p.windowId &&
            groupGenerations.get(p.groupId) === p.groupGeneration &&
            hist?.detached === true &&
            !hist?.movedSinceSeal
          )
        })
    }
    const groupKeys = new Set(deliveredGroupKeys)
    for (const [w, g] of task.groups) groupKeys.add(`${w}/${g}`)
    const managed = new Set(
      task.delivery ? task.delivery.map((p) => p.tabId) : pages.map((p) => p.tabId),
    )
    const unmanaged = tabsNow
      .filter((t) => t.groupId >= 0 && groupKeys.has(`${t.windowId}/${t.groupId}`) && !managed.has(t.id))
      .map(({ id: tabId, windowId, groupId }) => ({ tabId, windowId, groupId }))
    if (!preserve && task.orderedAppend && task.delivery) {
      delivered &&= matchesAppend(task.append.plan, tabsNow, groupsNow, task.delivery.length, groupGeneration(task.target.id)) &&
        !task.append.items.some(x => x.touched || x.movedSinceSeal || x.humanActive || leases.get(x.id) === x)
    }
    if (!preserve && task.sealed && task.delivery && !delivered) {
      throw Object.assign(new Error('LAYOUT_CHANGED'), {
        retained: { pages, delivered: false, unmanaged },
      })
    }
    return {
      pages,
      delivered,
      unmanaged,
      layoutRevision: getLayoutRevision(),
      revision: task.revision,
    }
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
  if (x.lost !== reason) x.stopEpoch = (x.stopEpoch || 0) + 1
  x.lost = reason
  x.action = undefined
  if (x.closingAttempt) {
    if (reason === 'TARGET_CLOSED' && !x.closingAttempt.done) {
      if (x.closingAttempt.beforeunloadOpened || x.closingAttempt.beforeunloadDismissed) {
        x.closingAttempt.competingClose = true
        x.closingAttempt.onInterrupt?.('competingClose')
      }
    } else if (reason === 'USER_STOPPED') {
      x.closingAttempt.interrupted = true
      x.closingAttempt.onInterrupt?.('stopped')
    }
  }
  if (reason === 'USER_STOPPED') {
    x.task.stopped.add(id)
    x.channel?.close()
  }
  return release(x, true)
}
export function observeLayout() {
  tabs.onActivated.addListener(({ tabId, windowId }) => {
    changed()
    for (const y of leases.values()) {
      if (y.window === windowId && y.id !== tabId) y.humanActive = false
    }
    const x = leases.get(tabId)
    if (x) {
      x.viewed = true
      x.exposed = true
      x.humanActive = true
    }
    if (showing && showing.id !== tabId) showing.conflict = true
  })
  tabs.onCreated.addListener((t) => {
    const ownCreate = [...creating].some((pending) => {
      pending.add(t.id)
      return true
    })
    changed()
    if (!ownCreate && t.openerTabId !== undefined && !leases.has(t.id)) {
      const opener = leases.get(t.openerTabId)
      if (opener?.popups && !opener.popups.has(t.id)) {
        opener.popups.set(t.id, { confirmed: false, at: Date.now() })
      }
    }
  })
  tabs.onDetached.addListener((id) => {
    changed()
    const x = leases.get(id)
    if (x && !x.moving) {
      x.touched = true
      if (x.task.sealed && x.keptGroup) x.movedSinceSeal = true
    }
  })
  tabs.onAttached.addListener((id, info) => {
    changed()
    const x = leases.get(id)
    if (x) {
      x.window = info.newWindowId
      if (x.task.sealed && x.keptGroup && info.newWindowId !== x.sealedWindow) x.movedSinceSeal = true
    }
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
    if (x && !x.moving) {
      x.touched = true
      if (x.task.orderedAppend && x.keptGroup) x.movedSinceSeal = true
    }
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
    ) {
      x.touched = true
      if (
        x.task.sealed &&
        x.keptGroup &&
        delta.groupId !== undefined &&
        delta.groupId !== x.sealedGroup
      )
        x.movedSinceSeal = true
    }
  })
  chrome.windows.onFocusChanged.addListener((id) => {
    changed()
    if (id >= 0 && showing && showing.window !== id) showing.conflict = true
    for (const y of leases.values()) {
      if (y.window !== id) y.humanActive = false
    }
    if (id >= 0)
      void tabs
        .query({ windowId: id, active: true })
        .then((active) => {
          for (const t of active) {
            const x = leases.get(t.id)
            if (x) {
              x.viewed = true
              x.exposed = true
              x.humanActive = true
            }
          }
        })
        .catch(() => {})
  })
  groups.onRemoved.addListener((g) => {
    changed()
    groupGenerations.delete(g.id)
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
  for (const event of [chrome.webNavigation.onCommitted, chrome.webNavigation.onDOMContentLoaded])
    event.addListener(({ tabId, frameId, url }) => {
      const x = leases.get(tabId)
      if (!x || x.done) return
      if (frameId === 0) {
        x.witnessEdits = 0
        x.agentWitnessEdits = 0
        x.beforeunloadPending = false
        x.beforeunloadDismissed = false
      }
      if (ordinary(url) && !x.task.orderedAppend) void installWitness(x)
    })
  chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
    const x = leases.get(sourceTabId)
    if (!x?.popups) return
    const proven = !!(x.action && x.action.op && performance.now() <= x.action.expires)
    if (proven) x.popups.set(tabId, { originKey: x.action.op, confirmed: true, at: Date.now() })
    else x.popups.set(tabId, { confirmed: false, at: Date.now() })
  })
  chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
    const x = leases.get(tabId)
    if (frameId === 0 && x?.page && url && !ordinary(url) && url !== 'about:blank')
      void lose(tabId, 'RESTRICTED_TARGET')
  })
}
