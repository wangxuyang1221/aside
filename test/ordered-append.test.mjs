import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { inspectAppend, interruptedAppend, matchesAppend, mustMoveRight } from '../extension/orderedAppend.js'
import { checkPostconditions, reviewEntry } from '../dist/contract.js'
import { Ledger } from '../dist/ledger.js'
import { appendCapacity } from '../dist/session.js'
import { validateReply } from '../dist/server.js'
import { expanded, toolNames } from '../dist/tools.js'

const validators = createRequire(import.meta.url)('../dist/validators.cjs')
const target = { id: 7, window: 1, generation: 10 }
const groups = [{ id: 7, windowId: 1, title: 'Fixture', color: 'blue' }]
const options = { private: false }
const tab = (id, index) => ({ id, index, groupId: [10, 11].includes(id) ? 7 : -1,
  incognito: false, windowId: 1, url: 'http://127.0.0.1/' + id })
const candidates = (tabs, ids) => ids.map(id => {
  const t = tabs.find(row => row.id === id)
  return { id, window: t.windowId, url: t.url }
})
const args = { key: 'batch', existing: 'G', append: ['A', 'B'] }
const results = [1, 2].map(tabId => ({ state: 'completed', tabId }))
const success = { ok: true, key: 'batch', task: 'T', receipt: 'R', effect: 'done',
  batch: { verified: true, results, groupId: 7, window: 1, unmanagedCount: 2 } }

test('expanded group discovery discriminates append and managed replies', () => {
  const { outputSchema } = expanded.find(tool => tool.name === 'group')
  const ajv = new Ajv2020({ strict: false, ownProperties: true })
  const validate = ajv.compile(outputSchema)
  assert.ok(validate(success))
  assert.ok(validate({ ok: true, key: 'add', receipt: 'R', effect: 'done', item: 'A' }))
  assert.equal(validate({ ...success, batch: {} }), false)
})

test('six candidate layouts and both input orders preserve every unmanaged tab', () => {
  for (const order of [[1, 2, 10, 11], [2, 1, 10, 11], [1, 10, 11, 2],
    [2, 10, 11, 1], [10, 11, 1, 2], [10, 11, 2, 1]]) {
    for (const ids of [[1, 2], [2, 1]]) {
      const tabs = [8, ...order, 9].map(tab)
      const plan = inspectAppend(target, candidates(tabs, ids), tabs, groups, options)
      assert.deepEqual(plan.unmanaged, [10, 11])
      for (const [count, id] of ids.entries()) {
        assert.ok(matchesAppend(plan, tabs, groups, count, target.generation))
        const item = tabs.find(t => t.id === id)
        const left = item.index < tabs.find(t => t.id === 10).index
        assert.equal(mustMoveRight(item, target, tabs), left)
        if (left) tabs.push(...tabs.splice(tabs.indexOf(item), 1))
        tabs.splice(tabs.indexOf(item), 1)
        const last = tabs.findLastIndex(t => t.groupId === target.id)
        item.groupId = target.id
        tabs.splice(last + 1, 0, item)
        tabs.forEach((t, i) => { t.index = i })
        assert.ok(matchesAppend(plan, tabs, groups, count + 1, target.generation))
      }
      assert.deepEqual(tabs.map(t => t.id), [8, 10, 11, ...ids, 9])
      assert.equal(matchesAppend(plan, tabs, groups, 2, target.generation + 1), false)
      assert.equal(matchesAppend(plan, tabs, [{ ...groups[0], title: 'Changed' }], 2, target.generation), false)
      tabs[1].index = 5
      assert.equal(matchesAppend(plan, tabs, groups, 2, target.generation), false)
    }
  }
})

test('source destruction is evaluated over the batch and cross-window consent is independent', () => {
  const tabs = [10, 11, 1, 2].map(tab)
  const origin = { id: 8, windowId: 2, title: 'Origin', color: 'red' }
  for (const row of tabs.slice(2)) Object.assign(row, { windowId: 2, groupId: 8 })
  const check = more => inspectAppend(target, candidates(tabs, [1, 2]), tabs, [...groups, origin], { ...options, ...more })
  assert.deepEqual(check({ permanent: true }), { code: 'WINDOW_MISMATCH', index: 0 })
  assert.deepEqual(check({ moveWindow: true }), { code: 'LAST_MEMBER', index: 1 })
  tabs[2].groupId = tabs[3].groupId = -1
  assert.deepEqual(check({ moveWindow: true }), { code: 'LAST_WINDOW_TAB', index: 1 })
  assert.equal(check({ moveWindow: true, permanent: true }).code, undefined)
  assert.equal(inspectAppend(target, candidates(tabs, [10]), tabs, groups, options).code, 'ALREADY_GROUPED')
  assert.equal(inspectAppend(target, candidates(tabs, [1, 1]), tabs, groups,
    { ...options, moveWindow: true }).code, 'DUPLICATE_MEMBER')
  assert.equal(inspectAppend(target, [], tabs, [{ ...groups[0], collapsed: true }], options).code, 'COLLAPSED')
})

test('append and legacy branches are exclusive, ordered and bounded', () => {
  assert.equal(toolNames.length, 48)
  const legacy = { task: 'T', key: args.key, change: { add: 'B' } }
  assert.ok(validators.input_group(legacy))
  assert.ok(validators.input_group(args))
  for (const invalid of [{ ...legacy, ...args }, { ...args, task: 'T' }, { ...args, append: [] },
    { ...args, append: ['A', 'A'] }, { ...args, append: Array.from({ length: 17 }, (_, i) => 't' + i) }]) {
    assert.equal(validators.input_group(invalid), false)
  }
  validateReply('group', args, success, 1024)
  assert.throws(() => checkPostconditions('group', legacy, success), /FOREIGN_BATCH/)
  assert.throws(() => checkPostconditions('group', args, { ...success, batch: undefined }), /APPEND_VARIANT/)
  assert.throws(() => checkPostconditions('group', args, { ...success, batch: { verified: true, results: [results[0]] } }))
  assert.throws(() => reviewEntry({ ...success, tool: 'group', scope: 'task:T', state: 'settled' }), /FOREIGN_BATCH/)
  const size = { key: 'a'.repeat(100), task: 't'.repeat(125), receipt: 'r'.repeat(30), profile: 'p'.repeat(32) }
  assert.ok(appendCapacity(1024, size) < 16)
  assert.equal(appendCapacity(65536, size), 16)
})

test('a partial result preserves per-item states and never certifies a delivery', () => {
  const partial = { ok: false, key: 'batch', receipt: 'R', task: 'T', code: 'LAYOUT_CHANGED',
    stage: 'dispatch', effect: 'partial', next: 'reconcile', batch: { verified: false, results: [
      results[0], { state: 'failed', code: 'MOVED_ONLY', tabId: 2 }, { state: 'failed', code: 'NOT_ATTEMPTED' },
    ] } }
  const input = { ...args, append: ['A', 'B', 'C'] }
  validateReply('group', input, partial, 1024)
  partial.batch.results[1] = { state: 'unknown', code: 'OUTCOME_UNKNOWN' }
  validateReply('group', input, partial, 1024)
  partial.batch.verified = true
  assert.throws(() => checkPostconditions('group', input, partial))
  partial.batch.verified = false
  partial.batch.results[1].code = 'ANY_TEXT'
  assert.throws(() => checkPostconditions('group', input, partial))
})

test('exact intent replay retains the batch while a different order reveals no detail', () => {
  const ledger = new Ledger()
  const op = { scope: 'root', key: 'batch', tool: 'group', args }
  const { record } = ledger.reserve(op)
  ledger.bindTask(record.receipt, 'T')
  ledger.markSent(record.receipt)
  ledger.settle(record.receipt, { data: { ...success, receipt: record.receipt } })
  const replay = ledger.reserve(op)
  assert.equal(replay.status, 'replay')
  assert.ok(replay.reply.data.replayed)
  assert.deepEqual(replay.reply.data.batch, success.batch)
  const reversed = { ...args, append: ['B', 'A'] }
  assert.throws(() => ledger.reserve({ ...op, args: reversed }), /KEY_CONFLICT/)
  const read = args => ledger.outcome({ key: 'batch', expect: { tool: 'group', args } }, { group: validators.input_group, outcome: validators.input_outcome })
  assert.deepEqual(read(args).operation.batch, success.batch)
  assert.equal(read(reversed).match, 'different')
  assert.equal(read(reversed).operation.batch, undefined)
  assert.equal(ledger.expireRecord(record.receipt).batch, undefined)
})

test('release readback distinguishes moved, indeterminate and untouched candidates', () => {
  const tabs = [1, 10, 11, 2, 3].map(tab)
  const plan = inspectAppend(target, candidates(tabs, [1, 2, 3]), tabs, groups, options)
  const pages = [1, 2, 3].map(tabId => ({ tabId, windowId: 1, groupId: tabId === 1 ? 7 : -1 }))
  const interrupted = inFlight => interruptedAppend(plan, pages, {
    completed: 1, moved: true, inFlight, code: 'LAYOUT_CHANGED',
  })
  assert.deepEqual(interrupted(false), { effect: 'partial', results: [
    { state: 'completed', tabId: 1 },
    { state: 'failed', tabId: 2, code: 'MOVED_ONLY' },
    { state: 'failed', tabId: 3, code: 'NOT_ATTEMPTED' },
  ] })
  assert.deepEqual(interrupted(true).results[1], { state: 'unknown', tabId: 2, code: 'OUTCOME_UNKNOWN' })
  pages[0].movedSinceSeal = true
  assert.equal(interrupted(true).results[0].state, 'failed')
  assert.equal(interrupted(true).effect, 'unknown')
})
