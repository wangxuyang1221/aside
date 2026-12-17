import { leases, check, mine, ready, current, documentFor, fail, versions, lookup } from './state.js'

const debug = (x, method, params = {}, sessionId) =>
  chrome.debugger.sendCommand(sessionId ? { tabId: x.id, sessionId } : { tabId: x.id }, method, params)
function event(x, body) {
  x.task.send({ sid: x.task.sid, page: x.page, event: 'cdp', body })
}

// A terminated MV3 worker can leave its debugger session attached. A session
// record and a command through this extension must identify the same root.
const attachment = (id) => 'debug/' + id
export async function recoverAttachments() {
  const saved = await chrome.storage.session.get(null)
  for (const [key, target] of Object.entries(saved)) {
    if (!key.startsWith('debug/')) continue
    const tabId = Number(key.slice(6))
    const info = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo').catch(() => null)
    if (info?.targetInfo.targetId === target) {
      try {
        await chrome.debugger.detach({ tabId })
      } catch {
        continue
      }
    }
    await chrome.storage.session.remove(key)
  }
}

export function observeDebugger(lose) {
  chrome.debugger.onDetach.addListener(({ tabId }) => {
    const x = leases.get(tabId)
    if (x?.attached) {
      x.attached = false
      lose(tabId)
    }
  })
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const x = leases.get(source.tabId)
    if (!x?.attached) return
    if (method === 'Page.javascriptDialogOpening') {
      x.dialog = true
      x.touched = true
    }
    if (method === 'Page.javascriptDialogClosed') x.dialog = false
    if (x.done || (source.sessionId && !x.children.has(source.sessionId))) return
    const sessionId = source.sessionId || x.root
    if (method === 'Target.attachedToTarget') {
      if (params.targetInfo.type !== 'iframe') {
        const release = async () => {
          if (params.waitingForDebugger)
            await debug(x, 'Runtime.runIfWaitingForDebugger', {}, params.sessionId)
          await debug(x, 'Target.detachFromTarget', { sessionId: params.sessionId }, source.sessionId)
        }
        void release().catch(() => lose(x.id))
        return
      }
      x.children.set(params.sessionId, sessionId)
    }
    if (method === 'Target.detachedFromTarget') {
      const remove = (id) => {
        x.children.delete(id)
        for (const [child, parent] of x.children) if (parent === id) remove(child)
      }
      remove(params.sessionId)
    }
    if (
      [
        'Page.frameAttached',
        'Page.frameDetached',
        'Page.frameNavigated',
        'Page.navigatedWithinDocument',
      ].includes(method)
    ) {
      x.frames++
    }
    event(x, { method, params, sessionId })
  })
}
async function attach(x) {
  const before = await ready(x)
  // getTargets().attached also includes read-only browser clients. Only a
  // successful attach grants this extension a session it may later detach.
  check(x)
  await chrome.debugger.attach({ tabId: x.id }, '1.3').catch(() => fail('DEBUGGER_BUSY'))
  x.attached = true
  check(x)
  const { targetInfo } = await debug(x, 'Target.getTargetInfo')
  if (targetInfo.type !== 'page' || !targetInfo.browserContextId || targetInfo.url !== before.url)
    fail('TARGET_MISMATCH')
  await chrome.storage.session.set({ [attachment(x.id)]: targetInfo.targetId })
  x.target = targetInfo.targetId
  check(x)
  const { frameTree } = await debug(x, 'Page.getFrameTree')
  const { executionContextId } = await debug(x, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id })
  const { result } = await debug(x, 'Runtime.evaluate', {
    contextId: executionContextId,
    expression: '[scrollX,scrollY]',
    returnByValue: true,
  })
  x.scroll = { world: executionContextId, position: result.value, doc: before.documentId }
  if ((await ready(x)).documentId !== before.documentId) fail('STALE')
  event(x, {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: x.root,
      targetInfo: { ...targetInfo, tabId: x.id, attached: true },
      waitingForDebugger: false,
    },
  })
}

export async function detach(x) {
  await x.attaching?.catch(() => {})
  if (x.attached) await disconnectDebugger(x)
  if (x.target && !x.quarantined) await chrome.storage.session.remove(attachment(x.id)).catch(() => {})
}

async function disconnectDebugger(x) {
  if (x.scroll && !x.touched && !x.dialog) {
    const doc = await documentFor(x.id)
    if (doc?.documentId === x.scroll.doc && !x.touched) {
      await debug(x, 'Runtime.callFunctionOn', {
        executionContextId: x.scroll.world,
        functionDeclaration:
          'function(left,top){if(scrollX!==left||scrollY!==top)scrollTo({left,top,behavior:"instant"})}',
        arguments: x.scroll.position.map((value) => ({ value })),
      }).catch(() => {
        x.partial = true
      })
    }
  }
  await debug(x, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
  if (!x.attached) return
  x.attached = false
  await chrome.debugger.detach({ tabId: x.id }).catch(async () => {
    // The tab may already be gone by the time Chrome reports the detach.
    x.quarantined = !!(await lookup(x.id))
  })
}

const allowed = new Set(
  (
    'Page.enable Page.getFrameTree Page.setLifecycleEventsEnabled Page.addScriptToEvaluateOnNewDocument Page.createIsolatedWorld Page.getLayoutMetrics ' +
    'Runtime.enable Runtime.evaluate Runtime.callFunctionOn Runtime.releaseObject Runtime.releaseObjectGroup Runtime.getProperties Runtime.runIfWaitingForDebugger ' +
    'Inspector.enable Log.enable Network.enable Emulation.setFocusEmulationEnabled DOM.getFrameOwner DOM.describeNode DOM.resolveNode DOM.getContentQuads DOM.getBoxModel DOM.scrollIntoViewIfNeeded ' +
    'Input.dispatchKeyEvent Input.insertText Input.dispatchMouseEvent Input.dispatchTouchEvent Page.setInterceptFileChooserDialog'
  ).split(' '),
)

export function generation(x) {
  return (versions.get(x.id) || 0) + '/' + x.frames
}

async function command(x, { method, params, sessionId, action }) {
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
  if (!x.attached || (sessionId !== x.root && !x.children.has(sessionId))) fail('STALE')
  const child = sessionId === x.root ? undefined : sessionId
  if (method === 'Page.bringToFront') return {}
  if (method === 'Target.setAutoAttach') {
    // Playwright sends this again on each child session. Exclude other top-level pages.
    return debug(
      x,
      method,
      {
        autoAttach: true,
        flatten: true,
        waitForDebuggerOnStart: true,
        filter: [{ type: 'iframe' }, { exclude: true }],
      },
      child,
    )
  }
  if (!allowed.has(method)) fail('DENIED')
  if (method.startsWith('Input.')) {
    if (!action) fail('DENIED')
    await current(x)
  }
  if (action && (action !== x.action?.key || x.action.generation !== generation(x) || x.dialog))
    fail('STALE_REF')
  check(x)
  return debug(x, method, params, child)
}

export async function route({ sid, page, body }, send) {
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
}
