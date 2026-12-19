import test from 'node:test'
import assert from 'node:assert/strict'
import { packInspect } from '../dist/inspectBudget.js'
import { validateReply } from '../dist/server.js'
import { budgetTaskStatus } from '../dist/session.js'
import { Ledger } from '../dist/ledger.js'
import { Observations } from '../dist/observe.js'
import { defaultSettings } from '../dist/policy.js'

const base = { page: 'page_' + 'x'.repeat(24), version: 'ver_' + 'v'.repeat(24), document: 'doc_' + 'd'.repeat(32) }
const after = 'after_' + 'a'.repeat(24)
const reserved = { artifact: 'art_' + 'a'.repeat(24), expiresAt: 1900000000000 }
const unusual = '汉字🌱\n\t"\\\u0001'
const bytes = value => Buffer.byteLength(JSON.stringify(value))
const node = i => ({ role: 'button', frame: 'F', ref: 'r' + i, depth: 1, name: unusual.repeat(3) + i })

function collect(source, limit, cache = false) {
  const pages = []
  let position
  do {
    const artifact = !position && cache ? reserved : undefined
    const more = 'cur_' + String(pages.length).padStart(24, '0')
    const { wire, next } = packInspect(source, { limit, after, more, artifact }, position)
    const envelope = { ok: true, ...wire, after, ...(artifact && {
      artifact: { ...artifact, sha256: 'b'.repeat(64), mime: 'application/json', bytes: bytes({ ...wire, after }) },
    }) }
    assert.ok(bytes(envelope) <= limit)
    validateReply('inspect', position ? { page: base.page, cursor: pages.at(-1).more } :
      { page: base.page, kind: source.kind, base: source.base, cache }, envelope, limit)
    assert.equal(Boolean(next), !!wire.more)
    if (next) assert.notDeepEqual(next, position)
    pages.push(JSON.parse(JSON.stringify(wire)))
    position = next
    assert.ok(pages.length < 4096)
  } while (position)
  return pages
}

test('all inspect variants fit the complete escaped UTF-8 envelope across the supported range', () => {
  const frames = Array.from({ length: 19 }, (_, i) => ({ id: 'F' + i, document: 'D' + i, accessible: true }))
  const nodes = Array.from({ length: 250 }, (_, i) => node(i))
  const links = nodes.map((n, i) => ({ link: 'L' + i, href: 'http://127.0.0.1/' + i, text: n.name }))
  const text = unusual.repeat(1750)
  const meta = { ...base, frames, signals: ['frame'], gaps: ['SUBFRAMES_NOT_INCLUDED'], title: unusual, url: 'http://127.0.0.1/' }
  for (const limit of [1024, 1025, 1201, 1536, 2048, 4095, 8192, 16384, 32768, 65535, 65536]) {
    const tree = collect({ ...meta, kind: 'tree', nodes }, limit, true)
    assert.deepEqual(tree.flatMap(p => p.nodes), nodes)
    assert.deepEqual(tree.flatMap(p => p.frames ?? []), frames)
    assert.deepEqual(tree.flatMap(p => p.gaps ?? []), meta.gaps)
    assert.equal(tree.filter(p => p.title !== undefined).length, 1)
    assert.deepEqual(collect({ ...meta, kind: 'links', links }, limit, true).flatMap(p => p.links), links)
    const chunks = collect({ ...meta, kind: 'text', text }, limit, true).map(p => p.text)
    assert.equal(chunks.join(''), text)
    assert.ok(chunks.every(chunk => chunk.isWellFormed()))
    assert.ok(collect({ ...meta, kind: 'exists', exists: true }, limit).every(p => p.exists))
    const changes = [{ index: 2, remove: 3, insert: nodes }, { index: 0, remove: 1, insert: [] }]
    const diff = collect({ ...meta, kind: 'diff', base: 'old', changes }, limit, true)
    const restored = ['a', 'b', 'c', 'd', 'e', 'f']
    const splices = diff.flatMap(p => p.changes)
    for (const h of splices) restored.splice(h.index, h.remove, ...h.insert)
    assert.deepEqual(restored, ['b', ...nodes, 'f'])
    assert.deepEqual(splices.filter(h => h.remove).map(h => h.remove), [3, 1])
  }
})

test('the final unit fits without a cursor, even at an exact single-byte boundary', () => {
  const source = { ...base, kind: 'text', text: 'x'.repeat(1600) }
  const exact = bytes({ ok: true, ...source, after })
  assert.equal(collect(source, exact).length, 1)
  assert.equal(collect(source, exact - 1).length, 2)
})

test('cached inspect includes the watermark across decimal byte-count boundaries', () => {
  const source = { ...base, kind: 'text', text: 'x'.repeat(12000) }
  for (const start of [1205, 10205]) {
    for (let limit = start; limit < start + 30; limit++) {
      const pages = collect(source, limit, true)
      assert.equal(pages.map(p => p.text).join(''), source.text)
    }
  }
})

test('oversized insert fragments replace their live splice slot before the next insertion', () => {
  const big = i => ({ ...node(i), name: unusual.repeat(130) + i })
  const changes = [
    { index: 3, remove: 2, insert: [big(1), node(2), big(3), big(4)] },
    { index: 1, remove: 1, insert: [big(5), big(6), big(7), node(8)] },
  ]
  const pages = collect({ ...base, kind: 'diff', base: 'old', changes }, 1024, true)
  const restored = ['a', 'b', 'c', 'd', 'e', 'f']
  const fragments = new Map()
  const completed = []
  for (const p of pages) {
    for (const h of p.changes) {
      assert.equal(fragments.size, 0)
      restored.splice(h.index, h.remove, ...h.insert)
    }
    for (const f of p.fragments ?? []) {
      assert.equal(f.part, 'insert')
      const prior = fragments.get(f.index) ?? ''
      assert.equal(f.offset, prior.length)
      if (f.last) {
        const full = JSON.parse(prior + f.data)
        assert.equal(restored[f.index]?.ref, full.ref)
        restored[f.index] = full
        fragments.delete(f.index)
        completed.push(f.index)
      } else fragments.set(f.index, prior + f.data)
    }
  }
  assert.deepEqual(completed, [3, 3, 3, 1, 1, 1])
  assert.equal(fragments.size, 0)
  assert.deepEqual(restored, ['a', ...changes[1].insert, 'c', ...changes[0].insert, 'f'])
})

test('fragment offsets, identities and JSON round-trip are lossless for each oversized part', () => {
  const large = unusual.repeat(800)
  const bigNode = { ...node(0), name: large, link: 'L', replaceRef: 'R' }
  const bigLink = { link: 'L', text: large, href: 'http://127.0.0.1/' + 'a'.repeat(2200) }
  const bigFrame = { id: 'F', accessible: true, origin: large }
  const bigFocus = { role: 'textbox', frame: 'F', receiver: 'R', name: large }
  for (const [part, item, input] of [
    ['node', bigNode, { kind: 'tree', nodes: [bigNode] }],
    ['insert', bigNode, { kind: 'diff', base: 'old', changes: [{ index: 0, remove: 2, insert: [bigNode] }] }],
    ['link', bigLink, { kind: 'links', links: [bigLink] }],
    ['frame', bigFrame, { kind: 'tree', nodes: [], frames: [bigFrame] }],
    ['focus', bigFocus, { kind: 'text', text: '', focus: bigFocus }],
    ['title', large, { kind: 'exists', exists: false, title: large }],
    ['url', large, { kind: 'exists', exists: true, url: large }],
  ]) {
    const pages = collect({ ...base, ...input }, 1024, input.kind !== 'exists')
    let json = ''
    for (const [i, p] of pages.entries()) {
      assert.equal(p.fragments.length, 1)
      const [f] = p.fragments
      assert.equal(f.part, part)
      assert.equal(f.offset, json.length)
      assert.equal(f.last, i === pages.length - 1)
      assert.ok(f.data.isWellFormed())
      json += f.data
    }
    assert.deepEqual(JSON.parse(json), item)
    if (part === 'insert') assert.equal(pages.flatMap(p => p.changes).length, 1)
    if (part === 'node') assert.equal(pages[0].nodes[0].ref, bigNode.ref)
    if (part === 'link') assert.equal(pages[0].links[0].link, bigLink.link)
  }
})

test('32 active cursor chains survive a discarded transition and an exact retry', async () => {
  const main = {}
  const page = { mainFrame: () => main, on: () => {} }
  const obs = new Observations(page, 'item', 'D', { policy: { replace: [], settings: { ...defaultSettings, outputBytes: 1024 } } })
  obs.inspect = async () => ({ ...base, document: 'D', kind: 'text', text: 'y'.repeat(4000) })
  const opts = { signal: new AbortController().signal, after: () => after, rules: [], pageId: base.page, restricted: false }
  const cursors = []
  for (let i = 0; i < 32; i++) {
    const stage = await obs.stageInspect({ kind: 'text' }, opts)
    obs.commitInspect(stage.inspectStage)
    cursors.push(stage.wire.more)
  }
  const input = { cursor: cursors[0] }
  const stage = await obs.stageInspect(input, opts)
  obs.discardInspect(stage.inspectStage)
  const retry = await obs.stageInspect(input, opts)
  assert.equal(retry.wire.text, stage.wire.text)
  obs.commitInspect(retry.inspectStage)
  await assert.rejects(obs.stageInspect(input, opts), /EXPIRED/)
  for (const cursor of cursors.slice(1)) {
    const { inspectStage } = await obs.stageInspect({ cursor }, opts)
    obs.discardInspect(inspectStage)
  }
})

test('1024-byte status prioritizes unresolved members and a terminal outcome cannot point back to outcome', () => {
  const ledger = new Ledger({ outputBytes: 1024 })
  const gateway = { tasks: ['T'], coverage: [], protocol: 4, recovery: 'connection' }
  for (let i = 0; i < 64; i++) {
    const key = 'job.' + i
    const { record } = ledger.reserve({ scope: 'task:T', task: 'T', item: 'I', key, tool: 'click', args: { key }, parentRoot: 'job' })
    ledger.markSent(record.receipt)
    const op = ledger.settle(record.receipt, { data: { ok: false, code: 'STOPPED', effect: 'unknown', next: 'outcome' } })
    assert.equal(op.next, 'reconcile')
  }
  const data = budgetTaskStatus({ ok: true, ...gateway, kind: 'task', task: 'T', phase: 'ready',
    history: ledger.taskHistory('T'), events: Array.from({ length: 128 }, (_, seq) => ({ kind: 'navigation', seq })),
    members: [{ item: 'I', access: 'control', reason: 'UNRESOLVED', inspectPage: 'P', title: 'a'.repeat(4000) }],
  }, 1024)
  validateReply('status', { task: 'T' }, data, 1024)
  assert.equal(data.members[0].inspectPage, 'P')
  assert.equal(data.members[0].page, undefined)
  const envelope = { ok: true, ...gateway, kind: 'history' }
  let cursor
  let count = 0
  do {
    const page = ledger.history({ key: 'job', cursor }, { outputBytes: 1024, envelope })
    validateReply('status', { key: 'job', cursor }, { ...envelope, ...page }, 1024)
    count += page.history.length
    cursor = page.more
  } while (cursor)
  assert.equal(count, 64)
})

test('small status continuations preserve every unresolved member and prompt binding', () => {
  const members = Array.from({ length: 16 }, (_, i) => ({
    item: 'item_' + i, access: 'control', title: unusual.repeat(600),
    ...(!i ? { page: 'P', pending: { kind: 'dialog', id: 'Q', message: unusual.repeat(900) } }
      : { reason: 'UNRESOLVED', inspectPage: 'read_' + i }),
  }))
  let start = 0
  const seen = []
  do {
    let next
    const reply = budgetTaskStatus({
      ok: true, kind: 'task', protocol: 4, coverage: [], tasks: ['T'], recovery: 'connection',
      task: 'T', phase: 'ready', members: members.slice(start),
    }, 1024, item => {
      next = members.findIndex(m => m.item === item)
      return 'mcur_' + 'x'.repeat(24)
    })
    validateReply('status', { task: 'T' }, reply, 1024)
    assert.ok(reply.members.length > 0)
    assert.equal(!!reply.more, !!next)
    seen.push(...reply.members)
    start = next
  } while (start !== undefined)
  assert.equal(seen[0].pending.id, 'Q')
  assert.deepEqual(seen.map(m => m.inspectPage), members.map(m => m.inspectPage))
})

test('diagnostic cursors include artifact bytes and preserve escaped request and response bodies', async () => {
  const { Trace } = await import('../dist/trace.js')
  const trace = new Trace({ on() {} }, { policy: { settings: { ...defaultSettings, outputBytes: 1024 } } })
  const entry = { id: 'L', seq: 1, kind: 'request', request: 'Q', url: 'x'.repeat(1200) }
  const body = unusual.repeat(200)
  const headers = Array.from({ length: 25 }, (_, i) => ({ name: 'test-' + i, value: unusual.repeat(2) }))
  const payload = { headers, body, size: Buffer.byteLength(body), encoding: 'text' }
  let result = trace.paginateRequestDetail('P', entry, payload, payload, [], reserved)
  const pages = []
  do {
    const args = pages.length ? { page: 'P', cursor: pages.at(-1).more } : { page: 'P', cache: true, request: 'Q' }
    const artifact = pages.length ? undefined : { ...reserved, bytes: bytes(result), sha256: '0'.repeat(64), mime: 'application/json' }
    validateReply('request', args, { ok: true, ...result, artifact }, 1024)
    pages.push(result)
    assert.ok(pages.length < 100)
    result = result.more && trace.continueRequestCursor('P', result.more)
  } while (result)
  for (const part of ['request', 'response']) {
    assert.deepEqual(pages.flatMap(p => p[part]?.headers || []), headers)
    assert.equal(pages.map(p => p[part]?.body || '').join(''), body)
  }
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: 'L' + i, seq: i, kind: 'console', text: unusual.repeat(10) }))
  let logs = trace.paginateLogs('P', rows, 'W', 1, [], 0, reserved)
  const read = []
  do {
    const artifact = read.length ? undefined : { ...reserved, bytes: bytes(logs), sha256: '0'.repeat(64), mime: 'application/json' }
    validateReply('logs', { page: 'P', kind: 'console', cache: !!artifact }, { ok: true, ...logs, artifact }, 1024)
    read.push(...logs.entries)
    logs = logs.more && trace.continueLogsCursor('P', logs.more)
  } while (logs)
  assert.deepEqual(read, rows)
})
