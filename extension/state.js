// Only this worker can reserve a real tab. Chrome IDs never leave their profile.
export const leases = new Map()
export const tasks = new Map()
export const tickets = new Map()
export const creating = new Set()
export const uuid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('')
export const lookup = (id) => chrome.tabs.get(id).catch(() => undefined)
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const fail = (code) => {
  throw new Error(code)
}
export const epoch = uuid()
export const versions = new Map()
export let changes = 0
export let layoutRevision = 0
export function changed(id) {
  ++changes
  ++layoutRevision
  if (id !== undefined) versions.set(id, changes)
}
export function getLayoutRevision() {
  return layoutRevision
}
export function check(x) {
  if (x?.lost || x?.task?.stopReason) fail(x.lost || x.task.stopReason)
  if (
    !x ||
    x.done ||
    x.task.stopping ||
    leases.get(x.id) !== x ||
    (x.boundStopEpoch !== undefined && x.stopEpoch !== x.boundStopEpoch) ||
    (x.boundTaskStopEpoch !== undefined && x.task.stopEpoch !== x.boundTaskStopEpoch)
  )
    fail('STALE')
}
export function mine(sid, page) {
  const x = [...leases.values()].find((x) => x.task.sid === sid && page && x.page === page)
  check(x)
  return x
}
export function ordinary(url) {
  if (!URL.canParse(url)) return false
  const u = new URL(url)
  return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password
}
export function displayUrl(url) {
  if (!url || !URL.canParse(url)) return ''
  const u = new URL(url)
  if (!['http:', 'https:'].includes(u.protocol)) return u.protocol
  return (
    u.origin +
    u.pathname
      .split('/')
      .map((s) => (s.length > 32 ? '…' : s))
      .join('/')
      .slice(0, 512)
  )
}
export function split(t) {
  return t.splitViewId !== undefined && t.splitViewId !== -1
}
export async function documentFor(id) {
  return chrome.webNavigation.getFrame({ tabId: id, frameId: 0 }).catch(() => null)
}
export async function current(x) {
  check(x)
  const t = await lookup(x.id)
  check(x)
  if (!t) fail('TARGET_CLOSED')
  if (t.incognito !== x.task.private) fail('STALE')
  if (t.windowId !== x.window && !x.moving) {
    x.window = t.windowId
    x.touched = true
  }
  return t
}
export async function ready(x) {
  const until = Date.now() + 12000
  do {
    if (x.dialog) fail('DIALOG_PENDING')
    const version = versions.get(x.id)
    const [t, frame] = await Promise.all([current(x), documentFor(x.id)])
    if (t.discarded || t.frozen) fail('TAB_SUSPENDED')
    if ((!t.pendingUrl && t.status === 'complete') || x.dialog) {
      if (x.dialog) fail('DIALOG_PENDING')
      if (!ordinary(t.url) && !(x.blank && t.url === 'about:blank')) fail('RESTRICTED_TARGET')
      if (
        version === versions.get(x.id) &&
        frame?.documentId &&
        frame.url === t.url &&
        (!frame.documentLifecycle || frame.documentLifecycle === 'active')
      ) {
        check(x)
        return {
          url: t.url,
          title: t.title,
          documentId: frame.documentId,
          tabId: t.id,
          windowId: t.windowId,
          groupId: t.groupId,
          version: versions.get(t.id) || 0,
        }
      }
    }
    await delay(60)
  } while (Date.now() < until)
  fail('NOT_READY')
}
export function candidate(sid, key) {
  const c = tickets.get(key)
  if (!c || c.group || c.sid !== sid || c.expires < Date.now() || versions.get(c.id) !== c.version)
    fail('STALE_CANDIDATE')
  return c
}
export function issueCandidate(sid, tab) {
  const key = uuid()
  tickets.set(key, {
    sid,
    id: tab.id,
    window: tab.windowId,
    private: tab.incognito,
    url: tab.url,
    version: versions.get(tab.id),
    expires: Date.now() + 120000,
  })
  return key
}
export async function verifyCandidate(c) {
  const t = await lookup(c.id)
  if (
    !t ||
    t.windowId !== c.window ||
    t.url !== c.url ||
    t.incognito !== c.private ||
    versions.get(c.id) !== c.version
  )
    fail('STALE_CANDIDATE')
  return t
}
export function prune() {
  for (const [key, c] of tickets) if (c.expires < Date.now()) tickets.delete(key)
}
export async function inventory(sid) {
  prune()
  let windows, groups, tabs, unstable
  const windowTypes = ['normal', 'popup', 'panel', 'app', 'devtools']
  for (let i = 0; i < 2; i++) {
    const before = changes
    ;[windows, groups, tabs] = await Promise.all([
      chrome.windows.getAll({ windowTypes }),
      chrome.tabGroups.query({}),
      chrome.tabs.query({}),
    ])
    unstable =
      before !== changes ||
      tabs.some(
        (t) =>
          !windows.some((w) => w.id === t.windowId) ||
          (t.groupId !== -1 && !groups.some((g) => g.id === t.groupId)),
      )
    if (!unstable) break
  }
  const rows = tabs.map((t) => {
    const id = t.id
    const x = leases.get(id)
    const key = id >= 0 ? issueCandidate(sid, t) : undefined
    const reason = x
      ? 'BUSY'
      : !key || !ordinary(t.url)
        ? 'RESTRICTED_TARGET'
        : t.discarded || t.frozen
          ? 'TAB_SUSPENDED'
          : t.status !== 'complete'
            ? 'NOT_READY'
            : t.incognito
              ? 'PRIVATE_READ_ONLY'
              : undefined
    return {
      tabId: id,
      windowId: t.windowId,
      index: t.index,
      title: t.title,
      url: displayUrl(t.url),
      pendingUrl: displayUrl(t.pendingUrl),
      groupId: t.groupId,
      openerTabId: t.openerTabId,
      pinned: t.pinned,
      active: t.active,
      incognito: t.incognito,
      splitViewId: t.splitViewId,
      status: t.status,
      discarded: t.discarded,
      frozen: t.frozen,
      owner: x && {
        id: x.task.alias || 'pending',
        name: x.task.name,
        own: x.task.sid === sid,
        access: x.reading || x.pending ? 'pending' : x.page ? 'control' : 'layout',
      },
      candidate: key,
      layout: !!(!x && key && !t.pinned && !split(t)),
      read: !reason || reason === 'PRIVATE_READ_ONLY',
      control: !reason,
      reason,
    }
  })
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
  return {
    rows,
    groups: groups.map((g) => {
      const groupRef = uuid()
      tickets.set(groupRef, {
        sid,
        group: true,
        id: g.id,
        window: g.windowId,
        private: windows.find((w) => w.id === g.windowId)?.incognito,
        expires: Date.now() + 120000,
      })
      return { ...g, groupRef }
    }),
    windows: windows.map(({ id, type, state, focused, incognito }) => ({
      id,
      type,
      state,
      focused,
      lastFocused: id === last?.id,
      incognito,
    })),
    unstable,
    incognito: await chrome.extension.isAllowedIncognitoAccess(),
    epoch,
  }
}
export async function read(sid, key) {
  const c = candidate(sid, key)
  if (leases.has(c.id) || [...creating].some((p) => p.has(c.id))) fail('BUSY')
  const x = { id: c.id, task: { sid }, reading: true }
  leases.set(c.id, x)
  try {
    const t = await verifyCandidate(c)
    if (t.discarded || t.frozen) fail('TAB_SUSPENDED')
    if (!ordinary(t.url)) fail('RESTRICTED_TARGET')
    const frame = await documentFor(t.id)
    if (!frame?.documentId || frame.url !== t.url) fail('STALE')
    check(x)
    const [result] = await chrome.scripting
      .executeScript({
        target: { tabId: t.id, documentIds: [frame.documentId] },
        world: 'ISOLATED',
        func: () => {
          const text = document.body?.innerText || ''
          const signals = []
          for (const [selector, name] of [
            ['iframe,frame', 'frame'],
            ['canvas', 'canvas'],
            ['video', 'video'],
            ['textarea,[contenteditable=true],[role=textbox]', 'editor'],
          ])
            if (document.querySelector(selector)) signals.push(name)
          if (text.trim().length < 48) signals.push('sparse')
          return { text, signals }
        },
      })
      .catch(() => [])
    if (!result || result.documentId !== frame.documentId) fail('RESTRICTED_TARGET')
    await verifyCandidate(c)
    check(x)
    if ((await documentFor(t.id))?.documentId !== frame.documentId) fail('TARGET_CHANGED')
    check(x)
    return {
      ...result.result,
      document: frame.documentId,
      gaps: result.result.signals.includes('frame') ? ['SUBFRAMES_NOT_INCLUDED'] : [],
    }
  } finally {
    if (leases.get(c.id) === x) leases.delete(c.id)
  }
}
