import {
  leases,
  tasks,
  tickets,
  epoch,
  prune,
  check,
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
  show,
  observedScroll,
  downgrade,
} from './layout.js'
import { route, generation, recovered } from './session.js'

let port,
  profile,
  invite,
  upgradeRequired = false,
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
  for (const task of tasks.values()) if (!sid || task.sid === sid) void end(task, true, 'CONNECTION_LOST')
}
async function inspect(x) {
  const location = await ready(x)
  return { location, generation: generation(x), popups: [...x.popups] }
}

// Chrome may hold the navigation or script reply until the user answers the dialog.
async function untilDialog(x, work) {
  if (x.dialog) fail('DIALOG_PENDING')
  const action = x.action
  const opening = new Promise((_, reject) => {
    action.onDialog = () => reject(new Error('DIALOG_PENDING'))
  })
  try {
    return await Promise.race([work(), opening])
  } finally {
    delete action.onDialog
  }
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
      check(x)
      if (x.task.id !== a.task) fail('STALE')
      if (x.task.sealed || x.action || x.uncertain) fail('DENIED')
      if (a.generation !== before.generation || a.documentId !== before.location.documentId)
        fail('STALE_REF')
      if (a.url && !ordinary(a.url)) fail('DENIED')
      x.action = { key: a.key, op: a.op, generation: before.generation, scriptedInput: a.scriptedInput }
      x.popups.clear()
      if (a.url) {
        try {
          x.action.dispatched = true
          await untilDialog(x, () => chrome.tabs.update(x.id, { url: a.url }))
        } catch (error) {
          x.action = undefined
          x.uncertain = true
          fail(x.dialog || error?.message === 'DIALOG_PENDING' ? 'DIALOG_PENDING' : 'OUTCOME_UNKNOWN')
        }
      }
      return before
    }
    case 'complete': {
      const x = mine(sid, a.page)
      if (x.action?.key !== a.key || x.action.op !== a.op || x.task.id !== a.task) fail('STALE')
      const stale = a.uncertain && x.action.stale && !x.action.dispatched
      if (a.uncertain && !stale) x.uncertain = true
      try {
        const result = await untilDialog(x, async () => {
          await observedScroll(x)
          return inspect(x)
        })
        check(x)
        return { ...result, stale }
      } catch (error) {
        x.uncertain = true
        throw error
      } finally {
        x.action = undefined
      }
    }
  }
  const task = taskFor(sid, a.task)
  if (task.sealed && !['finish', 'release', 'abort', 'status', 'show'].includes(op)) fail('SEALED')
  switch (op) {
    case 'acceptOpen': {
      const x = mine(sid, a.page)
      if (x.task !== task || x.openedFrom?.page !== a.fromPage) fail('STALE')
      check(x.openedFrom)
      x.openedFrom = undefined
      return { tabId: x.id }
    }
    case 'status':
      return { members: [...task.members.values()].map(describe), released: [...task.history.values()], sealed: !!task.sealed }
    case 'show':
      return show(task, a)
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

// Receipts survive worker replacement, never authorize a new action or store page contents.
function receiptKey(a) {
  return 'op3/' + a.task + '/' + a.op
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
  if (op === 'stop') {
    try {
      const task = tasks.get(a.task)
      if (!task || task.sid !== sid) fail('STALE')
      const result = await stop(task, a.member)
      await record(a, 'observed', { operation: 'stop' })
      respond({ sid, id, value: result })
    } catch (e) { respond({ sid, id, error: cleanError(e) }) }
    return
  }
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
      await record(a, value.stale ? 'STALE_REF' : a.uncertain ? 'unknown' : 'observed', {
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

function stop(task, member) {
  if (!member) return end(task, true, 'USER_STOPPED').then(result => ({ ...result, stopped: true, reason: 'USER_STOPPED' }))
  const x = task.members.get(member)
  if (!x) fail('STALE')
  return lose(x.id, 'USER_STOPPED').then(result => ({ ...result, stopped: true, reason: 'USER_STOPPED' }))
}

function badge() {
  const text = paused ? 'II' : connected ? (leases.size ? String(leases.size) : '') : invite ? '?' : '!'
  void chrome.action.setBadgeText({ text })
}
async function control(m) {
  if (m.control === 'upgrade' || (m.control === 'ready' && m.version !== 3)) {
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
    await chrome.storage.session.remove(keys.filter((key) => key.startsWith('op3/')))
  }
  if (m.control === 'ready') {
    upgradeRequired = false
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
    if (!negotiated && port === connection) { upgradeRequired = true; badge() }
  }, 5000)
  let chunk
  function offline() {
    clearTimeout(handshake)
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
    if (m.control) {
      negotiated = true
      clearTimeout(handshake)
      void control(m)
    }
    else
      void dispatch(m, connection).finally(() => {
        if (m.op !== 'cdp') badge()
      })
  })
  void chrome.storage.local.get('grant').then(({ grant }) => {
    if (port === connection) connection.postMessage({ control: 'hello', version: 3, profile, grant })
  })
}

async function panel(m) {
  if (m.action === 'pair' && invite && invite === m.code)
    port?.postMessage({ control: 'pair', code: invite })
  if (m.action === 'default' && connected) port.postMessage({ control: 'default' })
  if (m.action === 'stopPage') await lose(m.id)
  if (m.action === 'stopTask' && tasks.has(m.id)) {
    const task = tasks.get(m.id)
    const result = await stop(task)
    task.send({ sid: task.sid, event: 'ended', task: task.id, reason: 'USER_STOPPED', result })
  }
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
  const data = await chrome.storage.session.get(null)
  const expired = Object.keys(data).filter(
    (k) => k.startsWith('op3/') && !tasks.has(k.split('/')[1]) && Date.now() - data[k].time > 900000,
  )
  if (expired.length) await chrome.storage.session.remove(expired)
})
async function start() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  await recovered
  const saved = await chrome.storage.local.get(['profile', 'paused', 'pendingRevoke'])
  profile = saved.profile || uuid().replaceAll('-', '')
  paused = !!saved.paused
  pendingRevoke = !!saved.pendingRevoke
  if (!saved.profile) await chrome.storage.local.set({ profile })
  await chrome.alarms.create('housekeeping', { periodInMinutes: 1 })
  connect()
}
void start()
