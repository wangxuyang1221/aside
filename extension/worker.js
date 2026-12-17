// Only the extension can grant a document or assign a Chrome tab to a session.
const shares = new Map(),
  tickets = new Map(),
  leases = new Map()
const uuid = () => crypto.randomUUID()
const lookup = (id) => chrome.tabs.get(id).catch(() => undefined)
const fail = (code) => {
  throw new Error(code)
}
let port
function send(m) {
  try {
    port?.postMessage(m)
  } catch {}
}
function badge(tabId, text, title) {
  void chrome.action.setBadgeText({ tabId, text }).catch(() => {})
  void chrome.action.setTitle({ tabId, title }).catch(() => {})
}
function forget(id) {
  shares.delete(id)
  for (const [key, c] of tickets) if (c.share.id === id) tickets.delete(key)
  badge(id, '', 'Share this page with Aside once')
}
async function documentId(tab) {
  if (!tab || tab.incognito || tab.discarded || tab.pendingUrl || tab.status !== 'complete') return
  const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null)
  if (frames?.length === 1 && frames[0].url === tab.url) return frames[0].documentId
}
async function toggleShare(tab) {
  const id = tab.id
  if (shares.has(id) || leases.has(id)) return revoke(id)
  const url = new URL(tab.url)
  if (
    !tab.active ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    ['chromewebstore.google.com', 'chrome.google.com'].includes(url.hostname) ||
    (await chrome.windows.get(tab.windowId)).type !== 'normal'
  )
    return badge(id, 'N/A', 'This page cannot be shared')
  const doc = await documentId(tab)
  if (!doc) return badge(id, 'N/A', 'Wait for a single-frame page to finish loading')
  connectHost()
  shares.set(id, { id, url: tab.url, doc, window: tab.windowId })
  badge(id, 'ON', 'Shared for one borrow. Click to revoke.')
}
chrome.action.onClicked.addListener((tab) =>
  toggleShare(tab).catch(() => badge(tab.id, '!', 'Could not share page')),
)

async function find(sid, query = '') {
  const tabs = []
  for (const [key, c] of tickets) if (c.expires <= Date.now()) tickets.delete(key)
  for (const share of shares.values()) {
    const t = await lookup(share.id)
    if (
      t?.url !== share.url ||
      t.windowId !== share.window ||
      !t.title.toLowerCase().includes(query.toLowerCase())
    )
      continue
    if ((await documentId(t)) !== share.doc || shares.get(t.id) !== share) continue
    const candidate = uuid()
    tickets.set(candidate, { sid, share, expires: Date.now() + 60000 })
    tabs.push({
      candidate,
      title: t.title.slice(0, 120),
      origin: new URL(t.url).origin,
      windowId: t.windowId,
      index: t.index,
      active: t.active,
      busy: leases.has(t.id),
    })
  }
  return { tabs: tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index) }
}
function check(x) {
  if (x.done || leases.get(x.id) !== x || shares.get(x.id) !== x.share) fail('STALE')
}
function mine(sid, page) {
  const x = [...leases.values()].find((x) => x.sid === sid && x.page === page)
  if (!x) fail('STALE')
  check(x)
  return x
}
async function current(x) {
  const t = await lookup(x.id)
  if (t?.url !== x.share.url || t.windowId !== x.share.window || (await documentId(t)) !== x.share.doc)
    fail('STALE')
  if (t.active) fail('USER_ACTIVE')
  check(x)
  return t
}
let layout = Promise.resolve()
function serialize(fn) {
  const work = layout.then(fn)
  layout = work.catch(() => {})
  return work
}
async function claim(sid, candidate) {
  const c = tickets.get(candidate)
  if (!c || c.sid !== sid || c.expires <= Date.now()) fail('STALE')
  tickets.delete(candidate)
  const { share } = c
  if (shares.get(share.id) !== share) fail('STALE')
  if (leases.has(share.id)) fail('BUSY')
  const x = { share, id: share.id, sid, page: uuid(), root: uuid() }
  leases.set(x.id, x)
  try {
    await serialize(async () => {
      const row = await chrome.tabs.query({ windowId: share.window })
      const t = await current(x)
      x.originalGroup = t.groupId
      if (t.pinned || t.groupId !== -1) return
      x.before = { index: t.index, left: row[t.index - 1]?.id, right: row[t.index + 1]?.id }
      const other = [...leases.values()].find(
        (y) => !y.done && y.sid === sid && y.share.window === share.window && y.group !== undefined,
      )
      const options = other ? { groupId: other.group } : { createProperties: { windowId: share.window } }
      x.group = await chrome.tabs.group({ tabIds: [t.id], ...options })
      if (!other) await chrome.tabGroups.update(x.group, { title: 'Aside · ' + sid.slice(0, 6) })
      if ((await current(x)).groupId !== x.group) fail('STALE')
    })
    check(x)
    x.ready = true
    return { page: x.page, grouped: x.group !== undefined }
  } catch (e) {
    // The user may still be switching away from the page they just shared.
    if (e.message === 'USER_ACTIVE' && x.group === undefined && !x.done) leases.delete(x.id)
    else await release(x)
    throw e
  }
}

async function restore(x) {
  if (x.group === undefined) return 'in-place'
  const t = await lookup(x.id)
  if (t?.groupId !== x.group || t.windowId !== x.share.window || t.pinned) return 'handed-back'
  await chrome.tabs.ungroup(x.id)
  if (x.touched || t.active) return 'handed-back'
  const row = await chrome.tabs.query({ windowId: t.windowId })
  const page = row.find((v) => v.id === t.id)
  if (!page || page.active || page.groupId !== -1 || page.pinned) return 'handed-back'
  const remaining = row.filter((v) => v.id !== x.id)
  const right = remaining.findIndex((v) => v.id === x.before.right)
  const left = remaining.findIndex((v) => v.id === x.before.left)
  const index = right >= 0 ? right : left >= 0 ? left + 1 : Math.min(x.before.index, remaining.length)
  if (page.index !== index) await chrome.tabs.move(x.id, { index })
  const after = await lookup(x.id)
  return after?.groupId === -1 && after.index === index ? 'restored' : 'partial'
}
const debug = (x, method, params = {}) => chrome.debugger.sendCommand({ tabId: x.id }, method, params)
async function detach(x) {
  await x.attaching?.catch(() => {})
  if (!x.attached) return
  if (!x.touched && x.scroll) {
    const t = await lookup(x.id)
    if (!t?.active && (await documentId(t)) === x.share.doc && !x.touched) {
      await debug(x, 'Runtime.callFunctionOn', {
        executionContextId: x.world,
        functionDeclaration:
          'function(left,top){ if(scrollX!==left||scrollY!==top)scrollTo({left,top,behavior:"instant"}) }',
        arguments: x.scroll.map((value) => ({ value })),
      }).catch(() => {
        x.partial = true
      })
    }
  }
  x.attached = false
  await debug(x, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
  await chrome.debugger.detach({ tabId: x.id }).catch(() => {
    x.partial = true
  })
}
function release(x) {
  if (x.done) return x.done
  forget(x.id)
  send({ sid: x.sid, event: 'lost', page: x.page })
  x.done = (async () => {
    await detach(x)
    const disposition = await serialize(() => restore(x)).catch(() => 'partial')
    leases.delete(x.id)
    return { page: x.page, disposition: x.partial ? 'partial' : disposition }
  })()
  return x.done
}
function revoke(id) {
  const x = leases.get(id)
  if (x) {
    x.touched = true
    return release(x)
  }
  if (shares.has(id)) forget(id)
}
function drop(sid) {
  for (const [key, c] of tickets) if (c.sid === sid) tickets.delete(key)
  for (const x of leases.values()) if (x.sid === sid) void release(x)
}
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (leases.has(tabId)) revoke(tabId)
})
chrome.tabs.onRemoved.addListener((id) => revoke(id))
chrome.tabs.onDetached.addListener((id) => revoke(id))
chrome.tabs.onMoved.addListener((id) => {
  const x = leases.get(id)
  if (x?.ready && !x.done) revoke(id)
})
chrome.tabs.onReplaced.addListener((_, old) => revoke(old))
chrome.tabs.onUpdated.addListener((id, change) => {
  const x = leases.get(id)
  if (!x || x.done) return
  if (
    change.pinned !== undefined ||
    (x.ready && change.groupId !== undefined && change.groupId !== (x.group ?? x.originalGroup))
  )
    revoke(id)
})
for (const event of [
  chrome.webNavigation.onBeforeNavigate,
  chrome.webNavigation.onCommitted,
  chrome.webNavigation.onHistoryStateUpdated,
  chrome.webNavigation.onReferenceFragmentUpdated,
]) {
  event.addListener(({ tabId }) => revoke(tabId))
}
chrome.debugger.onDetach.addListener(({ tabId }) => {
  const x = leases.get(tabId)
  if (x?.attached) {
    x.attached = false
    revoke(tabId)
  }
})

function event(x, body) {
  send({ sid: x.sid, page: x.page, event: 'cdp', body })
}
chrome.debugger.onEvent.addListener((source, method, params) => {
  const x = leases.get(source.tabId)
  if (!x?.attached || x.done || source.sessionId) return
  if (method === 'Page.frameAttached') return void revoke(x.id)
  event(x, { method, params, sessionId: x.root })
})
async function attach(x) {
  await current(x)
  await chrome.debugger.attach({ tabId: x.id }, '1.3')
  x.attached = true
  await current(x)
  const { targetInfo } = await debug(x, 'Target.getTargetInfo')
  if (targetInfo.type !== 'page' || !targetInfo.browserContextId || targetInfo.url !== x.share.url)
    fail('TARGET_MISMATCH')
  const { frameTree } = await debug(x, 'Page.getFrameTree')
  const { executionContextId } = await debug(x, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id })
  x.world = executionContextId
  const { result } = await debug(x, 'Runtime.evaluate', {
    contextId: x.world,
    expression: '[scrollX,scrollY]',
    returnByValue: true,
  })
  x.scroll = result.value
  await current(x)
  event(x, {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: x.root,
      targetInfo: { ...targetInfo, tabId: x.id, attached: true },
      waitingForDebugger: false,
    },
  })
}

const allowed = new Set(
  (
    'Page.enable Page.getFrameTree Page.setLifecycleEventsEnabled Page.addScriptToEvaluateOnNewDocument Page.createIsolatedWorld Page.getLayoutMetrics ' +
    'Runtime.enable Runtime.evaluate Runtime.callFunctionOn Runtime.releaseObject Runtime.releaseObjectGroup Runtime.getProperties Runtime.runIfWaitingForDebugger ' +
    'Inspector.enable Log.enable Network.enable Emulation.setFocusEmulationEnabled DOM.describeNode DOM.resolveNode DOM.getContentQuads DOM.getBoxModel DOM.scrollIntoViewIfNeeded ' +
    'Input.dispatchKeyEvent Input.insertText Input.dispatchMouseEvent Input.dispatchTouchEvent Page.setInterceptFileChooserDialog'
  ).split(' '),
)
async function command(x, { method, params, sessionId }) {
  check(x)
  if (!sessionId) {
    if (method === 'Browser.getVersion')
      return {
        product: navigator.userAgent.match(/Chrome\/[0-9.]+/)[0],
        protocolVersion: '1.3',
        userAgent: navigator.userAgent,
      }
    if (method === 'Target.getTargetInfo') return {}
    if (method !== 'Target.setAutoAttach' || x.attaching) fail('DENIED')
    x.attaching = attach(x)
    await x.attaching
    return {}
  }
  if (!x.attached || sessionId !== x.root) fail('STALE')
  // The bridge exposes one root page and cannot activate or create other targets.
  if (method === 'Page.bringToFront' || method === 'Target.setAutoAttach') return {}
  if (!allowed.has(method)) fail('DENIED')
  return debug(x, method, params)
}
async function dispatch(m) {
  const { op, sid, id, page, body, args } = m
  if (op === 'drop') return drop(sid)
  if (op === 'cdp') {
    try {
      const x = mine(sid, page)
      const result = await command(x, body)
      check(x)
      event(x, { id: body.id, sessionId: body.sessionId, result: result ?? {} })
    } catch {
      send({
        sid,
        event: 'cdp',
        page,
        body: { id: body.id, sessionId: body.sessionId, error: { message: 'Command failed' } },
      })
    }
    return
  }
  try {
    let value
    if (op === 'find') value = await find(sid, args.query)
    else if (op === 'finish') {
      drop(sid)
      value = true
    } else if (op === 'claim') value = await claim(sid, args.candidate)
    else if (op === 'release') value = await release(mine(sid, args.page))
    else if (op === 'check') {
      await current(mine(sid, args.page))
      value = true
    } else fail('DENIED')
    send({ sid, id, value })
  } catch (e) {
    send({
      sid,
      id,
      error: ['STALE', 'BUSY', 'USER_ACTIVE', 'DENIED'].includes(e.message) ? e.message : 'BRIDGE_ERROR',
    })
  }
}

function connectHost() {
  if (port) return
  const connection = (port = chrome.runtime.connectNative('dev.aside.bridge'))
  let chunk
  connection.onMessage.addListener((m) => {
    if (m.chunkId) {
      if (!chunk) chunk = { id: m.chunkId, data: '' }
      if (chunk.id !== m.chunkId || m.i !== chunk.data.length || m.i + m.part.length > 16 * 1024 * 1024) {
        connection.disconnect()
        offline()
        return
      }
      chunk.data += m.part
      if (!m.last) return
      m = JSON.parse(chunk.data)
      chunk = undefined
    }
    void dispatch(m)
  })
  function offline() {
    if (connection !== port) return
    port = undefined
    for (const id of shares.keys()) {
      revoke(id)
      badge(id, '!', 'Native host offline. Check setup and share again.')
    }
  }
  connection.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    offline()
  })
}
chrome.runtime.onInstalled.addListener(connectHost)
chrome.runtime.onStartup.addListener(connectHost)
