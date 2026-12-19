import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { PageEngine } from '../dist/page.js'

function fixture() {
  const frame = {
    url: () => 'http://localhost/', parentFrame: () => null, isDetached: () => false,
    evaluate: async () => ({ hasContent: true }),
  }
  const page = Object.assign(new EventEmitter(), {
    url: frame.url, mainFrame: () => frame, frames: () => [frame], title: async () => '',
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, viewportSize: () => null,
    addInitScript: async () => {},
  })
  const events = []
  const engine = new PageEngine('item', page, async () => ({}), { onEvent: e => events.push(e) })
  engine.obs.focus = async () => undefined
  const run = (name, args) => engine.run({ name, args }, { rules: [] }, new AbortController().signal)
  return { page, frame, engine, events, run }
}

test('a download produces one actionable ID shared by the page and task streams', async () => {
  const { page, engine, events } = fixture()
  page.emit('download', {
    suggestedFilename: () => 'sample.txt', url: () => 'http://localhost/sample.txt',
    failure: async () => null, path: async () => null,
  })
  assert.equal(events.length, 1)
  assert.deepEqual(engine.trace.actionEventsSince().events, events)
  const record = engine.getDownload(events[0].download)
  await record.ready
  assert.equal(record.state, 'completed')
})

test('cached inspect serializes the same page and watermark used in its reply', async () => {
  const { engine, run } = fixture()
  engine.obs.inspect = async () => ({
    page: 'item', version: 'v', document: engine.obs.document(), kind: 'text', text: '🌿'.repeat(9000),
  })
  const { data, artifactData } = await run('inspect', { kind: 'text', cache: true })
  assert.ok(data.more && data.after)
  assert.deepEqual(JSON.parse(artifactData.data), data)
})

test('a busy bridge preserves every live button reference across inspect pages', async () => {
  const { page, engine, run } = fixture()
  const buttons = Array.from({ length: 251 }, (_, i) => ({ role: 'button', name: 'Action ' + i, ref: 'e' + i }))
  page.ariaSnapshotJSON = async () => buttons
  let active = 0
  page.locator = () => ({
    async evaluate() {
      const queued = ++active
      await new Promise(resolve => setImmediate(resolve))
      active--
      if (queued > 32) throw new Error('Locator timed out in bridge queue')
      return { elementEditEpoch: 0 }
    },
    getAttribute: async () => null,
  })
  const rows = []
  let cursor
  do {
    const { data, inspectStage } = await run('inspect', cursor ? { cursor } : {})
    engine.obs.commitInspect(inspectStage)
    rows.push(...data.nodes)
    cursor = data.more
  } while (cursor)
  assert.deepEqual(rows.map(row => row.name), buttons.map(button => button.name))
  assert.ok(rows.every(row => row.ref))
  assert.equal(new Set(rows.map(row => row.ref)).size, buttons.length)
})

test('delayed native toggles accept only one matching event pair during the write', async () => {
  for (const scenario of ['normal', 'expired', 'extra', 'keyboard', 'untrusted', 'wrong-state']) {
    const { frame, run } = fixture()
    let now = 0
    const handlers = new Map()
    const window = {}
    const document = { addEventListener: (type, handler) => handlers.set(type, handler), querySelectorAll: () => [el] }
    const el = {
      nodeType: 1, tagName: 'INPUT', type: 'checkbox', checked: false, defaultChecked: false,
      ownerDocument: document, isConnected: true, getAttribute: () => null,
      matches: selector => selector.includes('type=checkbox'),
    }
    frame.evaluate = async script => runInNewContext(script, { window, document, performance: { now: () => now } })
    const fire = type => handlers.get(type)({ target: el, type, key: ' ', isTrusted: scenario !== 'untrusted' })
    const handle = {
      evaluate: async (fn, arg) => runInNewContext('(' + fn + ')(el, arg)', { window, document, el, arg }),
      dispose: async () => {},
      async setChecked(checked) {
        now += scenario === 'expired' ? 3000 : 1200
        if (scenario === 'keyboard') fire('keydown')
        el.checked = scenario === 'wrong-state' ? !checked : checked
        fire('input')
        fire('change')
        if (scenario === 'extra') fire('input')
      },
    }
    frame.locator = () => ({ count: async () => 1, elementHandle: async () => handle, evaluate: handle.evaluate })
    const fill = () => run('fill', { target: '#send', value: { checked: true }, timeoutMs: 2000 })
    if (scenario === 'normal') {
      assert.equal((await fill()).data.completed, 1)
      el.checked = false
      fire('input')
      await assert.rejects(fill(), e => e.fault.code === 'USER_EDITED' && e.fault.effect === 'none')
    } else await assert.rejects(fill(), { message: 'USER_EDITED' }, scenario)
  }
})
