import {
  leases,
  tasks,
  tickets,
  epoch,
  prune,
  check,
  mine,
  ordinary,
  current,
  lookup,
  issueCandidate,
  versions,
  displayUrl,
  documentFor,
  inventory,
  read,
  ready,
  uuid,
  fail,
} from './state.js'
import {
  begin,
  taskFor,
  group,
  acquire,
  keep,
  release,
  end,
  lose,
  observeLayout,
  describe,
  show,
  observedScroll,
  downgrade,
} from './layout.js'
import { route, generation, recovered } from './session.js'

import { Receiver, transmit } from './playwright/frames.js'

let port,
  profile,
  invite,
  upgradeRequired = false,
  connected = false,
  isDefault,
  paused = false,
  retry = 0,
  pendingRevoke = false
const cleanError = (e) => (/^[A-Z_]+$/.test(e?.message) ? e.message : 'BRIDGE_ERROR')

function send(connection, m) {
  if (connection !== port) return
  const post = (packet) => connection.postMessage(packet)
  try {
    transmit({ ...m, bridge: 4, epoch }, post)
  } catch {
    if (m.event === 'cdp' && m.body?.id !== undefined)
      post({
        bridge: 4,
        epoch,
        sid: m.sid,
        page: m.page,
        event: 'cdp',
        body: { id: m.body.id, sessionId: m.body.sessionId, error: { message: 'PAYLOAD_TOO_LARGE' } },
      })
    else if (m.id) post({ bridge: 4, epoch, sid: m.sid, id: m.id, error: 'PAYLOAD_TOO_LARGE' })
  }
}
function drop(sid) {
  for (const [key, c] of tickets) if (!sid || c.sid === sid) tickets.delete(key)
  for (const x of leases.values()) if (x.reading && (!sid || x.task.sid === sid)) x.task.stopping = true
  for (const task of tasks.values()) if (!sid || task.sid === sid) void end(task, true, 'CONNECTION_LOST')
}
const proofState = (x, t) =>
  [x.task.revision, versions.get(x.id), t.windowId, t.groupId, t.index, t.pinned].join('/')
const protectedTab = (x, t) =>
  x.touched ||
  t.pinned ||
  x.keptGroup ||
  x.dialog ||
  x.uncertain ||
  x.pending ||
  x.action ||
  x.task.sealed ||
  splitTab(t)
function splitTab(t) {
  return t.splitViewId !== undefined && t.splitViewId !== -1
}

async function report(task) {
  const members = [],
    popups = []
  for (const x of task.members.values()) {
    if (x.done) continue
    const tab = await current(x)
    const frame = await documentFor(x.id)
    check(x)
    if (!protectedTab(x, tab) && frame?.documentId) {
      const state = proofState(x, tab)
      if (
        !x.proof ||
        state !== x.proof.state ||
        x.proof.expires < Date.now() ||
        x.proof.document !== frame.documentId
      )
        x.proof = { key: 'proof_' + uuid(), state, document: frame.documentId, expires: Date.now() + 30000 }
    } else x.proof = undefined
    members.push({
      ...describe(x),
      groupId: tab.groupId,
      windowId: tab.windowId,
      active: tab.active,
      title: tab.title,
      url: displayUrl(tab.url),
      document: frame?.documentId,
      closeProof: x.proof?.key,
      pending: x.pending,
    })
    for (const [id, p] of x.popups) {
      if (leases.has(id) || p.at + 120000 < Date.now()) continue
      const popup = await lookup(id)
      if (!popup || popup.incognito !== task.private || !ordinary(popup.url)) continue
      const document = (await documentFor(id))?.documentId
      if (!document) continue
      if (!tickets.has(p.key) || p.version !== versions.get(id)) {
        p.key = issueCandidate(task.sid, popup)
        p.version = versions.get(id)
      }
      popups.push({
        opener: x.page,
        tabId: id,
        window: popup.windowId,
        title: popup.title,
        url: displayUrl(popup.url),
        document,
        originOp: p.op,
        candidate: p.key,
      })
    }
  }
  taskFor(task.sid, task.id)
  return { members, popups, released: [...task.history.values()], sealed: !!task.sealed }
}

async function execute(sid, op, a, respond) {
  switch (op) {
    case 'features':
      return { online: true, incognito: await chrome.extension.isAllowedIncognitoAccess() }
    case 'find':
      return inventory(sid)
    case 'read':
      return read(sid, a.candidate)
    case 'begin':
      return begin(sid, a, respond, badge)
    case 'show':
      return show(sid, a)
    case 'navigate':
    case 'reset': {
      const x = mine(sid, a.page)
      if (
        x.task.id !== a.task ||
        x.action?.key !== a.key ||
        x.action.generation !== generation(x) ||
        a.cancelled()
      )
        fail('STALE_REF')
      if (op === 'reset' && x.action.tool === 'emulate') {
        await chrome.debugger.sendCommand({ tabId: x.id }, 'Emulation.clearDeviceMetricsOverride')
        return {}
      }
      if (op !== 'navigate' || x.action.tool !== 'navigate' || !ordinary(a.url)) fail('DENIED')
      await chrome.tabs.update(x.id, { url: a.url })
      return ready(x)
    }
    case 'ready': {
      const x = mine(sid, a.page)
      if (!x.pending || x.task.id !== a.task) fail('STALE')
      const now = await ready(x)
      if (
        now.documentId !== x.location.documentId ||
        now.version !== x.location.version ||
        now.url !== x.location.url
      )
        fail('TARGET_CHANGED')
      check(x)
      if (x.openedFrom) {
        check(x.openedFrom)
        x.openedFrom.popups.delete(x.id)
        x.openedFrom = undefined
      }
      x.pending = false
      return { location: now, generation: generation(x) }
    }
    case 'action': {
      const activeTask = taskFor(sid, a.task)
      const previous = [...activeTask.history.values()].find((p) => p.page === a.page)
      if (previous) fail(previous.reason ?? 'STALE_REF')
      const x = mine(sid, a.page)
      const [t, frame] = await Promise.all([
        current(x),
        a.readOnly && !x.dialog ? documentFor(x.id) : undefined,
      ])
      const document = frame?.documentId
      check(x)
      if (x.task.id !== a.task || x.action || x.pending) fail('BUSY')
      if (!ordinary(t.url) && t.url !== 'about:blank') fail('RESTRICTED_TARGET')
      if (x.dialog && a.tool !== 'respond') fail('DIALOG_PENDING')
      if (!a.readOnly && (x.task.sealed || x.uncertain)) fail(x.task.sealed ? 'SEALED' : 'OUTCOME_UNKNOWN')
      if (a.generation && a.generation !== generation(x)) fail('STALE_REF')
      if (a.cancelled()) fail('CANCELLED')
      x.action = {
        key: uuid(),
        request: a.request,
        op: a.op,
        tool: a.tool,
        generation: generation(x),
        expires: performance.now() + a.budget,
      }
      return { key: x.action.key, generation: generation(x), document }
    }
    case 'complete': {
      const x = mine(sid, a.page)
      if (x.task.id !== a.task || x.action?.key !== a.key) fail('STALE_REF')
      if (a.effect === 'unknown') x.uncertain = true
      if (x.action.op) x.lastOp = x.action.op
      const { tool } = x.action
      x.action = undefined
      // Pure observations must not claim any intervening user scroll as our own.
      if (!x.dialog && tool !== 'snapshot' && tool !== 'trace') await observedScroll(x)
      check(x)
      return { generation: generation(x), hasPopup: x.popups.size > 0 }
    }
  }
  const task = taskFor(sid, a.task)
  if (task.sealed && !['finish', 'release', 'abort', 'status'].includes(op)) fail('SEALED')
  switch (op) {
    case 'status':
      return report(task)
    case 'closeTab': {
      const x = mine(sid, a.page)
      if (x.task !== task) fail('STALE')
      const proof = x.proof
      x.proof = undefined
      const doc = await documentFor(x.id)
      const t = await current(x)
      if (
        !proof ||
        proof.key !== a.closeProof ||
        proof.expires < Date.now() ||
        doc?.documentId !== proof.document ||
        protectedTab(x, t) ||
        proof.state !== proofState(x, t) ||
        a.cancelled()
      )
        fail('TAB_PROTECTED')
      await chrome.tabs.remove(x.id)
      if (await lookup(x.id)) fail('OUTCOME_UNKNOWN')
      const result = await (x.done ?? lose(x.id, 'TARGET_CLOSED'))
      return { ...result, disposition: 'closed', retained: false }
    }
    case 'claim':
    case 'open':
      return acquire(task, a, op)
    case 'group':
      return group(task, a)
    case 'keep':
      return keep(task, a)
    case 'finish':
      return end(task, false)
    case 'release':
    case 'abort': {
      const x = task.members.get(a.member)
      if (op === 'abort') {
        if (x?.done) return x.done
        if (!x && task.history.has(a.member)) return task.history.get(a.member)
      }
      check(x)
      if (op === 'abort' && a.preserveMember) return downgrade(x)
      return release(x, op === 'abort' && x.source !== 'borrowed')
    }
    default:
      fail('DENIED')
  }
}

// Receipt keys contain no operation text, scope, URL or arguments.
const cancelled = new Map()
const running = new Set()
async function receiptKey(a) {
  const bytes = new TextEncoder().encode(
    JSON.stringify(['aside-4', a.scope === 'group' ? a.task : (a.scope ?? a.task), a.op]),
  )
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return 'op4/' + Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}
async function record(key, state, extra = {}) {
  await chrome.storage.session.set({ [key]: { state, epoch, time: Date.now(), ...extra } })
}
function disposition(p) {
  return {
    item: p.member,
    tabId: p.tabId,
    window: p.windowId,
    group: p.groupId,
    retained: !!p.retained,
    disposition: p.disposition ?? 'unknown',
    detached: p.detached,
    reason: p.reason,
  }
}
async function dispatch(m, connection) {
  const { sid, id, op, args: a } = m
  const respond = (value) => send(connection, value)
  if (op === 'drop') return drop(sid)
  if (!sid || m.bridge !== 4 || m.epoch !== epoch) return respond({ sid, id, error: 'UPGRADE_REQUIRED' })
  if (op === 'cancel') {
    cancelled.set(sid + '/' + a.request, Date.now() + 30000)
    for (const x of leases.values())
      if (x.task.sid === sid && x.action?.request === a.request) {
        x.action = undefined
        x.uncertain = true
      }
    return
  }
  if (!connected || paused || pendingRevoke) return respond({ sid, id, error: 'PAUSED' })
  if (op === 'cdp') return route(m, respond)
  if (!id || !a || typeof a !== 'object') return respond({ sid, id, error: 'INVALID_ARGUMENT' })
  const until = performance.now() + Math.min(m.deadlineMs ?? 25000, 25000)
  a.request = id
  a.cancelled = () =>
    port !== connection ||
    !connected ||
    paused ||
    pendingRevoke ||
    cancelled.has(sid + '/' + id) ||
    performance.now() > until
  const stopNow = op === 'stop'
  let key,
    owns = false
  try {
    let result
    if (stopNow) {
      const task = taskFor(sid, a.task)
      result = await stop(task, a.member)
    }
    if (a.op) {
      key = await receiptKey(a)
      if (op === 'receipt') {
        const saved = (await chrome.storage.session.get(key))[key]
        if (!saved) fail('OUTCOME_UNKNOWN')
        const { epoch: prior, time, ...receipt } = saved
        if (receipt.state !== 'settled' && prior !== epoch)
          return respond({
            sid,
            id,
            value: { state: 'settled', effect: 'unknown', cause: 'OUTCOME_UNKNOWN' },
          })
        return respond({ sid, id, value: receipt })
      }
      const completing = ['ready', 'abort', 'complete'].includes(op)
      if (running.has(key)) fail('BUSY')
      running.add(key)
      owns = true
      const [recorded, used] = await Promise.all([
        chrome.storage.session.get(key),
        completing || stopNow ? 0 : chrome.storage.session.getBytesInUse(null),
      ])
      const previous = recorded[key]
      if (completing) {
        if (previous?.state !== 'dispatched' || previous.epoch !== epoch) fail('STALE')
      } else {
        if (previous) fail('OP_CONFLICT')
        if (used > 4 * 1024 * 1024) fail('CAPACITY')
        await record(key, 'dispatched', { effect: 'unknown' })
      }
    }
    if (!stopNow) {
      if (a.cancelled()) fail('CANCELLED')
      result = await execute(sid, op, a, respond)
    }
    if (key && !['open', 'claim', 'action'].includes(op)) {
      const extra = {
        effect: a.effect ?? (result.shown === false ? 'partial' : 'done'),
        cause: a.cause,
        stage: a.stage,
        completed: a.completed,
      }
      if (op === 'abort') extra.effect = a.effect ?? 'none'
      if (result.pages && ['stop', 'finish'].includes(op))
        extra.report = {
          pages: result.pages.map(disposition),
          delivered: result.delivered,
          unmanaged: result.unmanaged?.map((p) => ({ tabId: p.tabId, window: p.windowId, group: p.groupId })),
        }
      else if (['release', 'abort', 'closeTab', 'stop'].includes(op))
        extra.report = { pages: [disposition(result)] }
      await record(key, 'settled', extra)
    }
    respond({ sid, id, value: result })
  } catch (error) {
    const code = cleanError(error)
    if (key && owns && !['OP_CONFLICT', 'STALE'].includes(code) && !pendingRevoke)
      await record(key, 'settled', {
        cause: code,
        effect: code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'none',
        stage: op,
      }).catch(() => {})
    respond({ sid, id, error: code, retained: error.retained })
  } finally {
    if (owns) running.delete(key)
  }
}

function stop(task, member) {
  if (!member)
    return end(task, true, 'USER_STOPPED').then((result) => ({
      ...result,
      stopped: true,
      reason: 'USER_STOPPED',
    }))
  const x = task.members.get(member)
  if (!x) fail('STALE')
  return lose(x.id, 'USER_STOPPED').then((result) => ({ ...result, stopped: true, reason: 'USER_STOPPED' }))
}

function badge() {
  const text = paused ? 'II' : connected ? (leases.size ? String(leases.size) : '') : invite ? '?' : '!'
  void chrome.action.setBadgeText({ text })
}
async function control(m) {
  if (m.control === 'stage' && m.version === 4) {
    await chrome.storage.local.set({ grant: m.grant })
    port?.postMessage({ control: 'confirm', grant: m.grant })
    return
  }
  if (m.control === 'default') {
    isDefault = m.selected
    return
  }
  if (m.control === 'upgrade' || (m.control === 'ready' && m.version !== 4)) {
    connected = false
    upgradeRequired = true
    drop()
    badge()
    return
  }
  if (m.control === 'invite' || m.control === 'revoked') {
    upgradeRequired = false
    drop()
    invite = m.code
    connected = false
    pendingRevoke = false
    await chrome.storage.local.remove(['grant', 'pendingRevoke'])
    const keys = Object.keys(await chrome.storage.session.get(null))
    await chrome.storage.session.remove(keys.filter((key) => /^op[34]\//.test(key)))
  }
  if (m.control === 'ready') {
    upgradeRequired = false
    isDefault = m.isDefault
    await chrome.storage.local.set({ grant: m.grant })
    connected = true
    invite = undefined
    retry = 0
    if (pendingRevoke) port?.postMessage({ control: 'revoke' })
  }
  badge()
}

function connect() {
  if (port || !profile) return
  const connection = (port = chrome.runtime.connectNative('dev.aside.bridge'))
  let negotiated = false
  const handshake = setTimeout(() => {
    if (!negotiated && port === connection) {
      upgradeRequired = true
      badge()
    }
  }, 5000)
  const receiver = new Receiver()
  function offline() {
    clearTimeout(handshake)
    if (port !== connection) return
    port = undefined
    connected = false
    isDefault = undefined
    invite = undefined
    drop()
    badge()
    setTimeout(connect, Math.min(15000, 500 * 2 ** retry++))
  }
  connection.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    offline()
  })
  connection.onMessage.addListener((m) => {
    if (port !== connection) return
    try {
      m = receiver.accept(m)
    } catch {
      connection.disconnect()
      return offline()
    }
    if (!m) return
    if (m.control) {
      negotiated = true
      clearTimeout(handshake)
      void control(m)
    } else
      void dispatch(m, connection).finally(() => {
        if (m.op !== 'cdp') badge()
      })
  })
  void chrome.storage.local.get('grant').then(({ grant }) => {
    if (port === connection)
      connection.postMessage({ control: 'hello', version: 4, profile, epoch, grant, pendingRevoke })
  })
}

async function panel(m) {
  if (m.action === 'pair' && invite && invite === m.code) port?.postMessage({ control: 'pair', code: invite })
  if (m.action === 'default' && connected) port.postMessage({ control: 'default' })
  if (m.action === 'stopPage') await lose(m.id)
  if (m.action === 'stopTask' && tasks.has(m.id)) {
    const task = tasks.get(m.id)
    const result = await stop(task)
    task.send({ sid: task.sid, event: 'ended', task: task.id, reason: 'USER_STOPPED', result })
  }
  // An agent can start between the last panel refresh and a click on the switch.
  if ((m.action === 'pause' && (!tasks.size || m.confirmed)) || m.action === 'resume') {
    paused = m.action === 'pause'
    if (paused) {
      drop()
      port?.postMessage({ control: 'pause' })
    }
    await chrome.storage.local.set({ paused })
  }
  if (m.action === 'revoke') {
    pendingRevoke = true
    drop()
    await chrome.storage.local.set({ pendingRevoke: true })
    port?.postMessage({ control: 'revoke' })
  }
  badge()
  return {
    profile,
    connected,
    isDefault,
    paused,
    invite,
    pendingRevoke,
    upgradeRequired,
    tasks: [...tasks.values()].map((t) => ({
      id: t.id,
      name: t.name || 'Untitled task',
      source: t.sid.slice(0, 6),
      pages: [...t.members.values()].map((x) => ({ id: x.id, mode: x.page ? 'Control' : 'Layout' })),
    })),
  }
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL('popup.html')) return
  void panel(m).then(reply)
  return true
})
observeLayout()
chrome.runtime.onStartup.addListener(connect)
chrome.runtime.onInstalled.addListener(connect)
chrome.alarms.onAlarm.addListener(async ({ name }) => {
  if (name !== 'housekeeping') return
  connect()
  prune()
  for (const [id, until] of cancelled) if (until < Date.now()) cancelled.delete(id)
  const data = await chrome.storage.session.get(null)
  const expired = Object.keys(data).filter(
    (k) => /^op[34]\//.test(k) && !tasks.size && Date.now() - data[k].time > 900000,
  )
  if (expired.length) await chrome.storage.session.remove(expired)
})
async function start() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  await recovered
  const saved = await chrome.storage.local.get(['profile', 'paused', 'pendingRevoke'])
  profile = saved.profile || crypto.randomUUID().replaceAll('-', '')
  paused = !!saved.paused
  pendingRevoke = !!saved.pendingRevoke
  if (!saved.profile) await chrome.storage.local.set({ profile })
  await chrome.alarms.create('housekeeping', { periodInMinutes: 1 })
  connect()
}
void start()
