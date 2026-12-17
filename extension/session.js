import { ClientSession } from './playwright/clientSession.js'
import { TabRegistry } from './playwright/tabRegistry.js'
import { ChromeListeners } from './playwright/chromeListeners.js'
import { captureScreenshot } from './screenshot.js'
import { check, fail, leases, lookup, mine, ordinary, versions } from './state.js'

const listeners = new ChromeListeners()
const registry = new TabRegistry(listeners)
listeners.setEnabled(true)
export const recovered = registry.ready

export function generation(x) {
  return String(versions.get(x.id) || 0)
}

// Native Messaging carries one official CDP channel per immutable page handle.
class NativeClientChannel {
  closed = false
  constructor(member) {
    this.member = member
  }
  send(body) {
    const x = this.member
    if (this.closed || x.done || x.task.stopping || leases.get(x.id) !== x) return
    if (body.method === 'Page.javascriptDialogOpening') {
      x.dialog = true
      x.action?.onDialog?.()
    }
    if (body.method === 'Page.javascriptDialogClosed') x.dialog = false
    x.task.send({ sid: x.task.sid, page: x.page, event: 'cdp', body })
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.onClose?.()
  }
}

export function bind(x, tab, onLost) {
  check(x)
  const channel = new NativeClientChannel(x)
  const session = new ClientSession(
    channel,
    registry,
    {
      protocolVersion: 3,
      clientName: 'Aside',
      background: true,
      closeTabsOnDisconnect: false,
    },
    (command) => {
      check(x)
      const { method, sessionId, action } = command
      if (channel.closed) fail('DETACHED')
      if (
        !sessionId &&
        ![
          'Browser.getVersion',
          'Browser.setDownloadBehavior',
          'Target.setAutoAttach',
          'Target.getTargetInfo',
        ].includes(method)
      )
        fail('DENIED')
      if (
        method === 'Page.handleJavaScriptDialog' &&
        !(x.dialog && action && x.action?.key === action && x.action.tool === 'respond')
      )
        fail('DIALOG_PENDING')
      if (
        method === 'Page.close' ||
        (method === 'Page.navigate' &&
          !ordinary(command.params?.url) &&
          command.params?.url !== 'about:blank')
      )
        fail('DENIED')
      if (
        (method.startsWith('Input.') ||
          ['Page.navigate', 'Page.navigateToHistoryEntry', 'DOM.setFileInputFiles'].includes(method)) &&
        !action
      )
        fail('DENIED')
      if (
        method.startsWith('Input.') &&
        !['fill', 'keys', 'pointer', 'respond', 'run_local'].includes(x.action?.tool)
      )
        fail('DENIED')
      if (method === 'Page.navigate' && !['navigate', 'run_local'].includes(x.action?.tool)) fail('DENIED')
      if (action) {
        if (x.action?.key !== action || performance.now() > x.action.expires) fail('STALE_REF')
        if (method.startsWith('Input.') && (x.action.generation !== generation(x) || x.dialog)) {
          fail('STALE_REF')
        }
      }
      if (sessionId && method === 'Target.setAutoAttach' && command.params?.autoAttach)
        command.params = {
          ...command.params,
          filter: [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }],
        }
    },
  )
  let emulated = false
  let transparent = false
  session.onRootCommand = ({ method, params, action }, owned) => {
    if (method === 'Emulation.setDeviceMetricsOverride') emulated = true
    if (method === 'Emulation.clearDeviceMetricsOverride') emulated = false
    if (method === 'Emulation.setDefaultBackgroundColorOverride') transparent = !!params?.color
    const scope = x.action
    if (!action || emulated || transparent || !['screenshot', 'pointer', 'run_local'].includes(scope?.tool))
      return
    // Pair the clip with the exact layout Playwright used to construct it.
    // A second read can already have a different scroll origin.
    if (method === 'Page.getLayoutMetrics') {
      return owned.sendCommand(undefined, method, params).then((metrics) => {
        scope.layout = metrics
        return metrics
      })
    }
    if (method !== 'Page.captureScreenshot' || !scope.layout) return
    const metrics = scope.layout
    delete scope.layout
    const validate = () => {
      check(x)
      if (channel.closed) fail('DETACHED')
      if (x.action?.key !== action) fail('STALE_REF')
    }
    return captureScreenshot(params, metrics, (name, args) => {
      validate()
      return owned.sendCommand(undefined, name, args)
    }).then((result) => {
      validate()
      return result
    })
  }
  session.onDebuggerDetached = (tabId, reason) => {
    if (reason === 'canceled_by_user') return onLost(tabId, 'USER_STOPPED')
    void lookup(tabId).then((tab) => {
      if (leases.get(tabId) === x && !x.done) return onLost(tabId, tab ? 'DETACHED' : 'TARGET_CLOSED')
    })
  }
  registry.claim(tab, session)
  x.channel = channel
  session.didInitialize()
}

export function route({ sid, page, body }, respond) {
  try {
    const x = mine(sid, page)
    if (!x.channel || x.channel.closed) fail('DETACHED')
    x.channel.onMessage(body)
  } catch (error) {
    respond({
      sid,
      page,
      event: 'cdp',
      body: { id: body.id, sessionId: body.sessionId, error: { message: error.message } },
    })
  }
}

export async function detach(x) {
  if (!x.channel) return
  x.channel.close()
  await registry.release(x.id)
}
