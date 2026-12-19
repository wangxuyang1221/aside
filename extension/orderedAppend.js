// Pure layout checks shared by preparation, the locked sequence and release readback.
const attrs = (g) => [g.id, g.windowId, g.title, g.color, !!g.collapsed, !!g.shared]
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const inOrder = (tabs, group) =>
  tabs.filter(t => t.groupId === group).sort((a, b) => a.index - b.index).map(t => t.id)

export function inspectAppend(target, candidates, tabs, groups, options) {
  const group = groups.find(g => g.id === target.id)
  const reject = (code, index = 0) => ({ code, index })
  if (!group || group.windowId !== target.window) return reject('STALE_GROUP')
  if (group.shared || group.collapsed) return reject(group.shared ? 'SHARED' : 'COLLAPSED')
  const unmanaged = inOrder(tabs, target.id)
  if (!unmanaged.length) return reject('STALE_GROUP')
  const selected = new Set()
  const sources = []
  const windows = new Set([target.window])
  for (const [index, candidate] of candidates.entries()) {
    const t = tabs.find(tab => tab.id === candidate.id)
    if (!t || t.windowId !== candidate.window || t.url !== candidate.url) return reject('STALE_CANDIDATE', index)
    if (selected.has(t.id)) return reject('DUPLICATE_MEMBER', index)
    if (t.incognito !== options.private) return reject('WRONG_PROFILE', index)
    if (t.groupId === target.id) return reject('ALREADY_GROUPED', index)
    if (t.pinned) return reject('PINNED', index)
    if (t.splitViewId !== undefined && t.splitViewId !== -1) return reject('SPLIT', index)
    if (t.windowId !== target.window && !options.moveWindow) return reject('WINDOW_MISMATCH', index)
    selected.add(t.id)
    windows.add(t.windowId)
    const origin = groups.find(g => g.id === t.groupId)
    if (t.groupId >= 0 && !origin) return reject('STALE_GROUP', index)
    if (origin?.shared || origin?.collapsed) return reject(origin.shared ? 'SHARED' : 'COLLAPSED', index)
    if (!options.permanent) {
      const remaining = tabs.filter(tab => tab.windowId === t.windowId && !selected.has(tab.id))
      if (origin && !remaining.some(tab => tab.groupId === origin.id)) return reject('LAST_MEMBER', index)
      if (t.windowId !== target.window && !remaining.length) return reject('LAST_WINDOW_TAB', index)
    }
    sources.push({ id: t.id, window: t.windowId, group: t.groupId, index: t.index })
  }
  const plan = { target, unmanaged, sources, windows: [...windows], attrs: attrs(group) }
  return { ...plan, others: surrounding(plan, tabs) }
}

function surrounding(plan, tabs) {
  const selected = new Set(plan.sources.map(s => s.id))
  return plan.windows.map(window => tabs
    .filter(t => t.windowId === window && !selected.has(t.id))
    .sort((a, b) => a.index - b.index)
    .map(t => [t.id, t.groupId, t.pinned]))
}

export function matchesAppend(plan, tabs, groups, completed, generation) {
  const { target, unmanaged, sources } = plan
  const group = groups.find(g => g.id === target.id)
  const expected = [...unmanaged, ...sources.slice(0, completed).map(s => s.id)]
  return !!group && generation === target.generation && equal(attrs(group), plan.attrs) &&
    equal(inOrder(tabs, target.id), expected) && equal(surrounding(plan, tabs), plan.others)
}

export function mustMoveRight(tab, target, tabs) {
  return tab.windowId !== target.window ||
    tabs.some(t => t.groupId === target.id && t.index > tab.index)
}

// Reconcile only the attempted prefix. An unresolved Chrome call may still take
// effect after this snapshot, so its target cannot be reported as unchanged.
export function interruptedAppend(plan, pages, { completed, moved, inFlight, code }) {
  const actual = new Map(pages?.map(p => [p.tabId, p]))
  const results = plan.sources.map(({ id: tabId }, i) => {
    if (i > completed) return { state: 'failed', tabId, code: 'NOT_ATTEMPTED' }
    const tab = actual.get(tabId)
    if (!tab || (i === completed && inFlight)) return { state: 'unknown', tabId, code: 'OUTCOME_UNKNOWN' }
    if (tab.groupId === plan.target.id && tab.windowId === plan.target.window && !tab.movedSinceSeal)
      return { state: 'completed', tabId }
    const movedOnly = i === completed && moved && tab.windowId === plan.target.window && tab.groupId !== plan.target.id
    return { state: 'failed', tabId, code: movedOnly ? 'MOVED_ONLY' : code }
  })
  const effect = results.some(r => r.state === 'completed' || r.code === 'MOVED_ONLY') ? 'partial' : 'unknown'
  return { effect, results }
}
