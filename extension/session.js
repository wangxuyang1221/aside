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

const ALLOWED_TOOLS = new Set([
  'click',
  'pointer',
  'fill',
  'press',
  'go',
  'answer',
  'drop',
  'emulate',
  'screenshot',
  'inspect',
  'wait',
  'evaluate',
  'run_local',
  'pdf',
  'verify',
  'storage',
  'set_storage',
  'logs',
  'request',
  'route',
  'unroute',
])
const INPUT_TOOLS = new Set(['click', 'pointer', 'fill', 'press', 'answer', 'drop', 'run_local'])
const NAVIGATE_TOOLS = new Set(['go', 'run_local'])
const FILE_TOOLS = new Set(['drop', 'fill', 'run_local'])

// Native Messaging carries one official CDP channel per immutable page handle.
class NativeClientChannel {
  closed = false
  emulated = false
  constructor(member) {
    this.member = member
  }
  send(body) {
    const x = this.member
    if (
      this.closed ||
      x.done ||
      x.task.stopping ||
      leases.get(x.id) !== x ||
      (x.boundStopEpoch !== undefined && x.stopEpoch !== x.boundStopEpoch) ||
      (x.boundTaskStopEpoch !== undefined && x.task.stopEpoch !== x.boundTaskStopEpoch)
    )
      return
    if (body.method === 'Page.javascriptDialogOpening') {
      x.dialog = true
      x.dialogType = body.params?.type
      if (body.params?.type === 'beforeunload') {
        x.beforeunloadPending = true
        if (x.closingAttempt) {
          x.closingAttempt.beforeunloadOpened = true
          x.closingAttempt.onInterrupt?.('beforeunload')
        }
      }
    }
    if (body.method === 'Page.javascriptDialogClosed') {
      x.dialog = false
      if (x.dialogType === 'beforeunload' || x.beforeunloadPending) {
        x.beforeunloadPending = false
        if (body.params?.result === false) {
          x.beforeunloadDismissed = true
          if (x.closingAttempt) {
            x.closingAttempt.beforeunloadDismissed = true
            x.closingAttempt.onInterrupt?.('dismissed')
          }
        }
      }
      x.dialogType = undefined
    }
    x.task.send({ sid: x.task.sid, page: x.page, event: 'cdp', body })
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.onClose?.()
  }
}

// Blink can hold a mouse move for five seconds when a background tab stops
// producing frames. Overlay.enable requests unbuffered input without drawing
// a highlight. Scope both domains to the original move on this session.
async function dragMove(owned, command, authorize) {
  await owned.sendCommand(undefined, 'DOM.enable')
  try {
    await owned.sendCommand(undefined, 'Overlay.enable')
    try {
      authorize(command)
      return await owned.sendCommand(undefined, command.method, command.params)
    } finally {
      // A tab can detach during cleanup. Preserve the original result or error.
      await owned.sendCommand(undefined, 'Overlay.disable').catch(() => {})
    }
  } finally {
    await owned.sendCommand(undefined, 'DOM.disable').catch(() => {})
  }
}

export function bind(x, tab, onLost) {
  x.boundStopEpoch = x.stopEpoch ?? 0
  x.boundTaskStopEpoch = x.task.stopEpoch ?? 0
  check(x)
  const channel = new NativeClientChannel(x)
  function authorize(command) {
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
      !(x.dialog && action && x.action?.key === action && x.action.tool === 'answer')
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
    if (method.startsWith('Input.') && !INPUT_TOOLS.has(x.action?.tool)) fail('DENIED')
    if (
      ['Page.navigate', 'Page.navigateToHistoryEntry'].includes(method) &&
      !NAVIGATE_TOOLS.has(x.action?.tool)
    )
      fail('DENIED')
    if (method === 'DOM.setFileInputFiles' && !FILE_TOOLS.has(x.action?.tool)) fail('DENIED')
    if (action) {
      if (x.action?.key !== action || performance.now() > x.action.expires) fail('STALE_REF')
      if (!ALLOWED_TOOLS.has(x.action.tool)) fail('DENIED')
      if (method.startsWith('Input.') && (x.action.generation !== generation(x) || x.dialog)) {
        fail('STALE_REF')
      }
    }
    if (sessionId && method === 'Target.setAutoAttach' && command.params?.autoAttach)
      command.params = {
        ...command.params,
        filter: [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }],
      }
  }
  const session = new ClientSession(
    channel,
    registry,
    {
      protocolVersion: 3,
      clientName: 'Aside',
      background: true,
      closeTabsOnDisconnect: false,
    },
    authorize,
  )
  let transparent = false
  session.onRootCommand = (command, owned) => {
    const { method, params, action } = command
    if (method === 'Emulation.setDeviceMetricsOverride') channel.emulated = true
    if (method === 'Emulation.clearDeviceMetricsOverride') channel.emulated = false
    if (method === 'Emulation.setDefaultBackgroundColorOverride') transparent = !!params?.color
    const scope = x.action
    if (
      method === 'Input.dispatchMouseEvent' &&
      params?.type === 'mouseMoved' &&
      params.buttons === 1 &&
      scope?.tool === 'pointer' &&
      navigator.platform === 'Win32'
    )
      return dragMove(owned, command, authorize)
    if (!action || channel.emulated || transparent || !['screenshot', 'pointer', 'run_local'].includes(scope?.tool))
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
  // Stop has already fenced the client. The owning debugger can still clear
  // its override before it releases the tab, even with another observer attached.
  if (x.channel.emulated) {
    await registry.ownedTab(x.id)?.sendCommand(undefined, 'Emulation.clearDeviceMetricsOverride').catch(() => {})
  }
  await registry.release(x.id)
}
