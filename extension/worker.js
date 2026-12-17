import {
  leases,
  tasks,
  tickets,
  epoch,
  prune,
  check,
  lookup,
  mine,
  ordinary,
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
} from './layout.js'
import { route, generation, recoverAttachments } from './cdp.js'

let port,
  profile,
  invite,
  connected = false,
  paused = false,
  retry = 0,
  pendingRevoke = false
const cleanError = (e) => (/^[A-Z_]+$/.test(e?.message) ? e.message : 'BRIDGE_ERROR')

function send(connection, m) {
  if (connection !== port) return
  const json = JSON.stringify(m)
  if (json.length < 64000) return connection.postMessage(m)
  const chunkId = uuid()
  for (let i = 0; i < json.length; i += 64000)
    connection.postMessage({ chunkId, i, part: json.slice(i, i + 64000), last: i + 64000 >= json.length })
}
function drop(sid) {
  for (const [key, c] of tickets) if (!sid || c.sid === sid) tickets.delete(key)
  for (const x of leases.values()) if (x.reading && (!sid || x.task.sid === sid)) x.task.stopping = true
  for (const task of tasks.values()) if (!sid || task.sid === sid) void end(task, true)
}
async function inspect(x) {
  const location = await ready(x)
  return { location, generation: generation(x), popups: [...x.popups] }
}

async function execute(sid, op, a, respond) {
  switch (op) {
    case 'find':
      return inventory(sid)
    case 'read':
      return read(sid, a.candidate)
    case 'begin':
      return begin(sid, a, respond, badge)
    case 'check':
      return inspect(mine(sid, a.page))
    case 'action': {
      const x = mine(sid, a.page)
      const before = await inspect(x)
      if (x.task.sealed || x.action || x.uncertain) fail('DENIED')
      if (a.generation !== before.generation || a.documentId !== before.location.documentId)
        fail('STALE_REF')
      if (a.url && !ordinary(a.url)) fail('DENIED')
      x.action = { key: a.key, op: a.op, generation: before.generation }
      x.popups.clear()
      if (a.url) {
        try {
          await chrome.tabs.update(x.id, { url: a.url })
        } catch {
          x.action = undefined
          x.uncertain = true
          fail(x.dialog ? 'DIALOG_PENDING' : 'OUTCOME_UNKNOWN')
        }
      }
      return before
    }
    case 'complete': {
      const x = mine(sid, a.page)
      if (x.action?.key !== a.key || x.action.op !== a.op || x.task.id !== a.task) fail('STALE')
      x.action = undefined
      if (a.uncertain) x.uncertain = true
      const result = await inspect(x)
      for (const id of result.popups) {
        if ((await lookup(id))?.active) {
          // Site scripts can activate their own popup before Chrome notifies us.
          // Leave both tabs alone once that happens.
          x.touched = x.uncertain = true
          return { ...result, activePopup: id }
        }
      }
      return result
    }
  }
  const task = taskFor(sid, a.task)
  if (task.sealed && !['finish', 'release', 'abort', 'status'].includes(op)) fail('SEALED')
  switch (op) {
    case 'status':
      return { members: [...task.members.values()].map(describe), sealed: !!task.sealed }
    case 'open':
    case 'claim':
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
      check(x)
      return release(x, op === 'abort' && x.source !== 'borrowed')
    }
    default:
      fail('DENIED')
  }
}

// Receipts survive worker replacement, never authorize a new action or store page contents.
function receiptKey(a) {
  return 'op/' + a.task + '/' + a.op
}
async function receipt(a) {
  const key = receiptKey(a)
  return (await chrome.storage.session.get(key))[key]
}
async function record(a, state, extra = {}) {
  const key = receiptKey(a)
  await chrome.storage.session.set({ [key]: { state, epoch, time: Date.now(), ...extra } })
}
async function dispatch(m, connection) {
  const { sid, id, op, args: a } = m
  const respond = (value) => send(connection, value)
  if (op === 'drop') return drop(sid)
  if (!connected || paused || pendingRevoke) return respond({ sid, id, error: 'PAUSED' })
  if (op === 'cdp') return route(m, respond)
  const mutation = a.op && !['receipt', 'complete'].includes(op)
  let dispatched = false
  try {
    if (op === 'receipt') {
      const value = await receipt(a)
      if (!value) fail('OUTCOME_UNKNOWN')
      return respond({ sid, id, value })
    }
    if (mutation || op === 'complete') {
      taskFor(sid, a.task)
      const previous = await receipt(a)
      if (op === 'complete') {
        if (previous?.operation !== 'action' || previous.state !== 'dispatching') fail('STALE')
      } else {
        if (previous) fail('OUTCOME_UNKNOWN')
        await record(a, 'dispatching', { operation: op })
      }
      dispatched = true
    }
    if (port !== connection || !connected || paused || pendingRevoke) fail('STALE')
    const value = await execute(sid, op, a, respond)
    if (port !== connection || !connected || paused || pendingRevoke) fail('STALE')
    if ((mutation && op !== 'action') || op === 'complete')
      await record(a, a.uncertain ? 'unknown' : 'observed', {
        tabId: value.tabId,
        source: value.source,
        disposition: value.disposition,
      })
    respond({ sid, id, value })
  } catch (e) {
    const error = cleanError(e)
    if (dispatched && port === connection && connected && !pendingRevoke)
      await record(a, error, { tabId: e.retained?.tabId, disposition: e.retained?.disposition }).catch(
        () => {},
      )
    respond({ sid, id, error, retained: e.retained })
  }
}

function badge() {
  const text = paused ? 'II' : connected ? (leases.size ? String(leases.size) : '') : invite ? '?' : '!'
  void chrome.action.setBadgeText({ text })
}
async function control(m) {
  if (m.control === 'invite' || m.control === 'revoked') {
    drop()
    invite = m.code
    connected = false
    pendingRevoke = false
    await chrome.storage.local.remove(['grant', 'pendingRevoke'])
    const keys = Object.keys(await chrome.storage.session.get(null))
    await chrome.storage.session.remove(keys.filter((key) => key.startsWith('op/')))
  }
  if (m.control === 'ready') {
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
  let chunk
  function offline() {
    if (port !== connection) return
    port = undefined
    connected = false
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
    if (m.chunkId) {
      chunk ??= { id: m.chunkId, data: '' }
      if (
        m.chunkId !== chunk.id ||
        m.i !== chunk.data.length ||
        chunk.data.length + m.part.length > 16 * 1024 * 1024
      ) {
        connection.disconnect()
        return offline()
      }
      chunk.data += m.part
      if (!m.last) return
      m = JSON.parse(chunk.data)
      chunk = undefined
    }
    if (m.control) void control(m)
    else
      void dispatch(m, connection).finally(() => {
        if (m.op !== 'cdp') badge()
      })
  })
  void chrome.storage.local.get('grant').then(({ grant }) => {
    if (port === connection) connection.postMessage({ control: 'hello', version: 2, profile, grant })
  })
}

async function panel(m) {
  if (m.action === 'pair' && invite && invite === m.code)
    port?.postMessage({ control: 'pair', code: invite })
  if (m.action === 'default' && connected) port.postMessage({ control: 'default' })
  if (m.action === 'stopPage') lose(m.id)
  if (m.action === 'stopTask' && tasks.has(m.id)) await end(tasks.get(m.id), true)
  if (m.action === 'pause' || m.action === 'resume') {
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
    paused,
    invite,
    pendingRevoke,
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
  for (const t of tasks.values()) if (Date.now() - t.active > 15 * 60 * 1000) void end(t, true)
  const data = await chrome.storage.session.get(null)
  const expired = Object.keys(data).filter(
    (k) => k.startsWith('op/') && !tasks.has(k.split('/')[1]) && Date.now() - data[k].time > 900000,
  )
  if (expired.length) await chrome.storage.session.remove(expired)
})
async function start() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  await recoverAttachments()
  const saved = await chrome.storage.local.get(['profile', 'paused', 'pendingRevoke'])
  profile = saved.profile || uuid().replaceAll('-', '')
  paused = !!saved.paused
  pendingRevoke = !!saved.pendingRevoke
  if (!saved.profile) await chrome.storage.local.set({ profile })
  await chrome.alarms.create('housekeeping', { periodInMinutes: 1 })
  connect()
}
void start()
