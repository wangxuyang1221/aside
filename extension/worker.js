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
  getLayoutRevision,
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
  prepareAppend,
  commitAppend,
  discardAppend,
  taskFor,
  group,
  acquire,
  keep,
  deliverTask,
  release,
  end,
  lose,
  fenceStop,
  observeLayout,
  describe,
  show,
  observedScroll,
  downgrade,
  syncWitness,
  recordWitnessEvent,
  assertCurrentTab,
  safeRemoveTab,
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
const READ_ONLY_OBSERVE_TOOLS = new Set([
  'inspect',
  'logs',
  'storage',
  'verify',
  'wait',
  'snapshot',
  'trace',
])
const protectedTab = (x, t) =>
  x.touched ||
  t.pinned ||
  x.keptGroup ||
  x.dialog ||
  x.beforeunloadPending ||
  x.beforeunloadDismissed ||
  x.uncertain ||
  x.pending ||
  x.action ||
  x.task.sealed ||
  x.humanActive ||
  splitTab(t)
function splitTab(t) {
  return t.splitViewId !== undefined && t.splitViewId !== -1
}
function isCleanForClose(x, t, witness) {
  return !!(
    !protectedTab(x, t) &&
    x.source !== 'borrowed' &&
    x.fromCreation &&
    !x.exposed &&
    !x.viewed &&
    !x.dirty &&
    !x.userEdited &&
    !x.foreignEdit &&
    witness?.ok &&
    witness.allFrames &&
    !witness.beforeunload &&
    !witness.humanActive &&
    witness.edits === x.agentWitnessEdits
  )
}
function proofMatches(proof, x, t, doc, witness, now) {
  return !!(
    proof &&
    now >= proof.issuedAt &&
    now < proof.expires &&
    proof.expires - proof.issuedAt <= 30000 &&
    proof.tabId === x.id &&
    proof.documentId === doc?.documentId &&
    proof.url === t.url &&
    proof.revision === x.task.revision &&
    proof.layoutRevision === getLayoutRevision() &&
    proof.navVersion === (versions.get(x.id) || 0) &&
    proof.editEpoch === x.editEpoch &&
    proof.witnessEdits === witness.edits &&
    proof.stopEpoch === x.stopEpoch &&
    proof.taskStopEpoch === x.task.stopEpoch &&
    proof.windowId === t.windowId &&
    proof.groupId === t.groupId &&
    proof.index === t.index &&
    proof.pinned === t.pinned
  )
}

async function report(task, a = {}) {
  const members = [],
    popups = []
  const proofTargets =
    a.proofFor === undefined ? null : new Set(Array.isArray(a.proofFor) ? a.proofFor : [a.proofFor])
  for (const x of task.members.values()) {
    if (x.done) continue
    const tab = await current(x)
    const frame = await documentFor(x.id)
    const witness = await syncWitness(x, tab)
    check(x)
    const clean = isCleanForClose(x, tab, witness)
    const requested =
      proofTargets !== null &&
      (proofTargets.has(x.member) || proofTargets.has(x.page) || proofTargets.has(x.id))
    const canIssueProof =
      !!frame?.documentId &&
      !x.task.sealed &&
      !x.pending &&
      !x.action &&
      !x.dialog &&
      !x.beforeunloadPending &&
      (requested || clean)
    const now = Date.now()
    if (canIssueProof) {
      if (!proofMatches(x.proof, x, tab, frame, witness, now)) {
        x.proof = {
          key: 'proof_' + uuid(),
          tabId: x.id,
          documentId: frame.documentId,
          url: tab.url,
          revision: x.task.revision,
          navVersion: versions.get(x.id) || 0,
          editEpoch: x.editEpoch,
          layoutRevision: getLayoutRevision(),
          stopEpoch: x.stopEpoch,
          taskStopEpoch: x.task.stopEpoch,
          witnessEdits: witness.edits,
          windowId: tab.windowId,
          groupId: tab.groupId,
          index: tab.index,
          pinned: tab.pinned,
          issuedAt: now,
          expires: now + 30000,
        }
      }
    } else if (!requested) x.proof = undefined
    members.push({
      ...describe(x),
      groupId: tab.groupId,
      windowId: tab.windowId,
      index: tab.index,
      pinned: tab.pinned,
      active: tab.active,
      title: tab.title,
      url: displayUrl(tab.url),
      document: frame?.documentId,
      documentId: frame?.documentId,
      revision: x.task.revision,
      layoutRevision: getLayoutRevision(),
      editEpoch: x.editEpoch,
      stopEpoch: x.stopEpoch,
      dirty: !!x.dirty,
      userEdited: !!x.userEdited,
      exposed: !!(x.exposed || x.viewed),
      humanActive: !!x.humanActive,
      dialog: !!x.dialog,
      pendingPrompt: !!(x.dialog || x.beforeunloadPending),
      beforeunloadDismissed: !!x.beforeunloadDismissed,
      borrowed: x.source === 'borrowed',
      clean,
      closeProof: x.proof?.key,
      closeProofMeta: x.proof
        ? {
            tabId: x.proof.tabId,
            documentId: x.proof.documentId,
            revision: x.proof.revision,
            editEpoch: x.proof.editEpoch,
            layoutRevision: x.proof.layoutRevision,
            issuedAt: x.proof.issuedAt,
            expires: x.proof.expires,
          }
        : undefined,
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
        openerItem: x.member,
        tabId: id,
        window: popup.windowId,
        title: popup.title,
        url: displayUrl(popup.url),
        document,
        candidate: p.key,
        ...(p.confirmed && p.originKey
          ? { originKey: p.originKey, originOp: p.originKey }
          : { reason: 'ORIGIN_UNCONFIRMED', gaps: ['ORIGIN_UNCONFIRMED'] }),
      })
    }
  }
  taskFor(task.sid, task.id)
  return {
    members,
    popups,
    released: [...task.history.values()],
    sealed: !!task.sealed,
    revision: task.revision,
    layoutRevision: getLayoutRevision(),
    stopEpoch: task.stopEpoch,
  }
}

async function execute(sid, op, a, respond) {
  switch (op) {
    case 'features':
      return { online: true, orderedAppend: true, incognito: await chrome.extension.isAllowedIncognitoAccess() }
    case 'find':
      return inventory(sid)
    case 'read':
      return read(sid, a.candidate)
    case 'begin':
      return begin(sid, a, respond, badge)
    case 'show':
      return show(sid, a)
    case 'go':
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
        x.channel.emulated = false
        return {}
      }
      if (!['go', 'navigate'].includes(op) || !['go', 'navigate'].includes(x.action.tool) || !ordinary(a.url))
        fail('DENIED')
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
      if (x.requireCurrent) await assertCurrentTab(x)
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
      if (x.dialog && a.tool !== 'answer') fail('DIALOG_PENDING')
      if (x.pendingPromptId && !a.readOnly && (a.tool !== 'answer' || x.pendingPromptId !== a.pendingPromptId))
        fail('STALE_PROMPT')
      if (!a.readOnly && (x.task.sealed || x.uncertain)) fail(x.task.sealed ? 'SEALED' : 'OUTCOME_UNKNOWN')
      if (a.generation && a.generation !== generation(x)) fail('STALE_REF')
      if (a.cancelled()) fail('CANCELLED')
      x.action = {
        key: uuid(),
        request: a.request,
        op: a.op,
        tool: a.tool,
        readOnly: !!a.readOnly,
        generation: generation(x),
        expires: performance.now() + a.budget,
      }
      return { key: x.action.key, generation: generation(x), document }
    }
    case 'complete': {
      const x = mine(sid, a.page)
      if (x.task.id !== a.task || x.action?.key !== a.key) fail('STALE_REF')
      const { tool, readOnly, op: operation } = x.action
      if (operation !== a.op) fail('STALE_REF')
      x.action = undefined
      if (!readOnly && a.effect !== 'none') {
        if (a.pendingPromptId) x.pendingPromptId = a.pendingPromptId
        else if (tool === 'answer' && a.effect === 'done') x.pendingPromptId = undefined
        if ((a.effect === 'unknown' || a.uncertain) && !a.pendingPromptId) x.uncertain = true
        if (operation) x.lastOp = operation
        if (!x.dialog) await syncWitness(x, undefined, { afterAgentAction: true })
        if (!x.dialog && !READ_ONLY_OBSERVE_TOOLS.has(tool)) await observedScroll(x)
      } else if (readOnly && !x.dialog) {
        await syncWitness(x, undefined, { afterAgentAction: false })
      }
      check(x)
      return { generation: generation(x), hasPopup: x.popups.size > 0 }
    }
  }
  const task = taskFor(sid, a.task)
  if (task.orderedAppend) {
    if (op === 'prepareAppend') return prepareAppend(task, a)
    if (op === 'commitAppend') return commitAppend(task, a)
    if (op === 'discardAppend') return discardAppend(task)
    if (op === 'status') {
      const live = new Map((await chrome.tabs.query({})).map(tab => [tab.id, tab]))
      const members = [...task.members.values()].map(x => ({
        member: x.member, tabId: x.id, windowId: live.get(x.id)?.windowId, groupId: live.get(x.id)?.groupId,
      }))
      return { members, sealed: !!task.sealed }
    }
    fail('BUSY')
  }
  if (task.sealed && !['finish', 'release', 'abort', 'status'].includes(op)) fail('SEALED')
  switch (op) {
    case 'status':
      return report(task, a)
    case 'close':
    case 'closeTab': {
      const x = a.page
        ? mine(sid, a.page)
        : task.members.get(a.member ?? a.item)
      check(x)
      if (x.task !== task) fail('STALE')
      const proof = x.proof
      x.proof = undefined
      const [doc, t] = await Promise.all([documentFor(x.id), current(x)])
      const witness = await syncWitness(x, t)
      check(x)
      if (a.cancelled()) fail('CANCELLED')
      const ticket = a.closeProof ?? a.proof
      const now = Date.now()
      if (!proof || !ticket || proof.key !== ticket || !proofMatches(proof, x, t, doc, witness, now))
        fail('STALE_PROOF')
      if (
        x.dialog ||
        x.beforeunloadPending ||
        x.beforeunloadDismissed ||
        x.humanActive ||
        x.task.sealed ||
        x.pending ||
        x.action ||
        x.uncertain ||
        x.keptGroup ||
        t.pinned ||
        splitTab(t) ||
        x.touched ||
        !witness.ok ||
        !witness.allFrames ||
        witness.beforeunload
      )
        fail(x.dialog || x.beforeunloadPending ? 'DIALOG_PENDING' : 'PROTECTED')
      const clean = isCleanForClose(x, t, witness)
      if (!clean) {
        const ap = a.approval
        const approved = !!(
          ap &&
          ap.userConfirmed === true &&
          ap.forProof === ticket &&
          ap.purpose === 'discard-this-page' &&
          (!a.op || !ap.intent || ap.intent === a.op) &&
          Number.isSafeInteger(ap.issued) &&
          Number.isSafeInteger(ap.expires) &&
          ap.issued >= proof.issuedAt &&
          now >= ap.issued &&
          now < ap.expires &&
          ap.expires - ap.issued <= 30000
        )
        if (!approved) fail('PROTECTED')
      }
      const removed = await safeRemoveTab(x, a)
      if (!removed.closed) {
        const retained = {
          ...describe(x),
          retained: true,
          detached: false,
          disposition: 'retained',
          reason: removed.reason,
        }
        throw Object.assign(
          new Error(removed.uncertain ? 'OUTCOME_UNKNOWN' : removed.reason || 'PROTECTED'),
          { retained },
        )
      }
      const result = await (x.done ?? lose(x.id, 'TARGET_CLOSED'))
      return { ...result, disposition: 'closed', retained: false }
    }
    case 'attach':
    case 'claim':
    case 'open':
      return acquire(task, a, op === 'attach' ? 'claim' : op)
    case 'group':
      return group(task, a)
    case 'deliver':
      return deliverTask(task, a)
    case 'keep':
      return keep(task, a)
    case 'finish':
      return end(task, false)
    case 'release':
    case 'abort': {
      const ref = a.member ?? a.item
      const x = task.members.get(ref)
      if (op === 'abort') {
        if (x?.done) return x.done
        if (!x && task.history.has(ref)) return task.history.get(ref)
      }
      check(x)
      if (op === 'abort' && a.preserveMember) return downgrade(x)
      return release(x, op === 'abort' && x.source !== 'borrowed', { closeTemporary: false })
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
        if (!x.action.readOnly) x.uncertain = true
        x.action = undefined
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
      // Immediately advance stopEpoch & close CDP channels synchronously before any async work.
      result = await stop(task, a.member ?? a.item)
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
        return respond({ sid, id, value: { ...receipt, sameEpoch: prior === epoch } })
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
    if (key && !['open', 'claim', 'attach', 'action'].includes(op)) {
      const extra = {
        effect: a.effect ?? (result.shown === false ? 'partial' : 'done'),
        cause: a.cause,
        stage: a.stage,
        completed: a.completed,
      }
      if (op === 'commitAppend') {
        extra.effect = result.effect
        extra.code = result.code
        extra.batch = result.batch
      }
      if (op === 'abort') extra.effect = a.effect ?? 'none'
      if (result.pages && ['stop', 'finish', 'deliver', 'keep'].includes(op))
        extra.report = {
          pages: result.pages.map(disposition),
          delivered: result.delivered,
          unmanaged: result.unmanaged?.map((p) => ({
            tabId: p.tabId,
            window: p.windowId ?? p.window,
            group: p.groupId ?? p.group,
          })),
        }
      else if (['release', 'abort', 'closeTab', 'close', 'stop'].includes(op))
        extra.report = { pages: [disposition(result)] }
      await record(key, 'settled', extra)
    }
    respond({ sid, id, value: result })
  } catch (error) {
    const code = cleanError(error)
    if (op === 'commitAppend') {
      // Receipt admission can fail before execute() consumes the prepared plan.
      const task = tasks.get(a.task)
      if (task?.sid === sid && task.orderedAppend && task.append?.token === a.plan && !task.append?.committing)
        await discardAppend(task).catch(() => {})
    }
    if (key && owns && !['OP_CONFLICT', 'STALE'].includes(code) && !pendingRevoke) {
      const failedExtra = {
        cause: code,
        effect: code === 'OUTCOME_UNKNOWN' || op === 'commitAppend' || (op === 'complete' && a.effect !== 'none') ? 'unknown' : 'none',
        stage: op,
      }
      if (error.retained) {
        failedExtra.report = error.retained.pages
          ? {
              pages: error.retained.pages.map(disposition),
              delivered: error.retained.delivered,
              unmanaged: error.retained.unmanaged?.map((p) => ({
                tabId: p.tabId,
                window: p.windowId ?? p.window,
                group: p.groupId ?? p.group,
              })),
            }
          : { pages: [disposition(error.retained)] }
      }
      await record(key, 'settled', failedExtra).catch(() => {})
    }
    respond({ sid, id, error: code, retained: error.retained,
      ...(op === 'claim' && !a.claimed ? { claimRejected: true } : {}) })
  } finally {
    if (owns) running.delete(key)
  }
}

function stop(task, memberRef) {
  if (!memberRef) {
    fenceStop(task)
    return end(task, true, 'USER_STOPPED').then((result) => ({
      ...result,
      stopped: true,
      stopEpoch: task.stopEpoch,
      reason: 'USER_STOPPED',
    }))
  }
  const x = fenceStop(task, memberRef)
  return lose(x.id, 'USER_STOPPED').then((result) => ({
    ...result,
    stopped: true,
    stopEpoch: x.stopEpoch,
    reason: 'USER_STOPPED',
  }))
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
  if (sender.id === chrome.runtime.id && sender.tab?.id !== undefined && m?.asideWitness) {
    recordWitnessEvent(sender.tab.id, m)
    return
  }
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
