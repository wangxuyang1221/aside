import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { defaultSettings } from '../dist/policy.js'
import { validateReply } from '../dist/server.js'
import { Session } from '../dist/session.js'
import { Visual } from '../dist/visual.js'
import { guard } from '../dist/errors.js'

test('daily read cleanup preserves cancellation but still rejects an unconfirmed success', async () => {
  const session = new Session({ settings: defaultSettings, grants: [], replace: [] }, async () => [], validateReply)
  try {
    for (const cancel of [true, false]) {
      const controller = new AbortController()
      const calls = []
      const bridge = {
        async request(op, args) {
          calls.push([op, args.effect])
          if (op === 'action') return { key: 'auth' }
          throw new Error('STALE_REF')
        },
      }
      const worker = {
        async run() {
          if (cancel) controller.abort()
          guard(controller.signal)
          return { data: {} }
        },
      }
      session.byPage.set('P', {
        mode: 'daily', page: 'P', waiting: 0, queue: Promise.resolve(), worker,
        task: { id: 'T', bridge, inflight: new Set() },
      })
      await assert.rejects(session.call({ name: 'inspect', args: { page: 'P' } }, controller.signal),
        { message: cancel ? 'CANCELLED' : 'STALE_REF' })
      assert.deepEqual(calls, [['action', undefined], ['complete', cancel ? 'none' : 'done']])
    }
  } finally {
    await session.close()
  }
})

test('attach replays a confirmed reservation refusal but keeps a lost claim reply uncertain', async () => {
  for (const [code, claimRejected, effect] of [['BUSY', true, 'none'], ['CONNECTION_LOST', false, 'unknown']]) {
    const session = new Session({ settings: defaultSettings }, async () => [], validateReply)
    const signal = new AbortController().signal
    const calls = []
    const bridge = {
      async request(op) {
        calls.push(op)
        throw Object.assign(new Error(code), { claimRejected })
      },
      async stop() { calls.push('stop') },
    }
    session.catalog.resolveTab = () => ({ key: 'candidate' })
    session.activateDailyTask = async task => (task.bridge = bridge)
    const command = { name: 'attach', args: { tab: 'A', key: 'claim' } }
    try {
      const first = await session.call(command, signal).catch(e => e.fault)
      assert.deepEqual([first.code, first.effect], [code, effect])
      const replay = await session.call(command, signal)
      assert.deepEqual(replay.data, first)
      const { data } = await session.call({ name: 'outcome', args: {
        receipt: first.receipt, expect: { tool: 'attach', args: command.args },
      } }, signal)
      assert.deepEqual([data.match, data.operation.state, data.operation.effect], ['same', 'settled', effect])
      assert.deepEqual(calls, ['claim', 'stop'])
    } finally {
      await session.close()
    }
  }
})

function popup() {
  const viewport = { viewportW: 128, viewportH: 72, scrollX: 0, scrollY: 0, dpr: 1, visualScale: 1 }
  const captures = []
  const page = {
    on() {},
    frames: () => [],
    evaluate: async () => ({ ...viewport }),
    evaluateHandle: async () => undefined,
    async screenshot({ clip }) {
      const width = clip?.width ?? viewport.viewportW
      const height = clip?.height ?? viewport.viewportH
      captures.push([width, height])
      viewport.viewportH = 66
      return sharp({ create: { width, height, channels: 3, background: '#000' } }).toFormat('png').toBuffer()
    },
  }
  const obs = { page, stamp: 'D', document: () => 'D', focus: async () => undefined }
  return { visual: new Visual(obs), captures, viewport, obs }
}

test('a missing screenshot target handle fails before dispatch', async () => {
  const { visual, captures, obs } = popup()
  obs.resolveTarget = async () => ({ locator: { elementHandle: async () => null } })
  await assert.rejects(visual.prepareScreenshot({ area: { target: '#gone' } }), e =>
    e.fault.code === 'STALE_TARGET' && e.fault.stage === 'locate' && e.fault.effect === 'none')
  assert.deepEqual(captures, [])
})

test('a fresh viewport resamples a resize once and exposes only the stable image for pointing', async () => {
  const { visual, captures } = popup()
  const shot = await visual.capturePrepared(await visual.prepareScreenshot())
  assert.deepEqual(captures, [[128, 72], [128, 66]])
  assert.deepEqual([shot.width, shot.height, shot.pointable], [128, 66, true])
  assert.equal(visual.getGeometry(shot.image).viewportH, 66)
})

test('resizing cannot relax a clip, a baseline region or the document binding', async () => {
  const { visual, captures, viewport, obs } = popup()
  const clip = { x: 0, y: 0, w: 128, h: 72 }
  const prepared = await visual.prepareScreenshot({ area: { clip } })
  await assert.rejects(visual.capturePrepared(prepared), { message: 'GEOMETRY_CHANGED' })
  await assert.rejects(visual.prepareScreenshot({ area: { clip } }), e =>
    e.fault.code === 'INVALID_ARGUMENT' && e.fault.effect === 'none')
  assert.deepEqual(captures, [[128, 72]])
  await visual.capturePrepared(await visual.prepareScreenshot())
  visual.startWrite('R')
  await assert.rejects(visual.prepareScreenshot({ after: { receipt: 'R', region: clip } }), e =>
    e.fault.code === 'INVALID_ARGUMENT' && e.fault.reason.includes('after.region'))
  const fresh = await visual.prepareScreenshot()
  viewport.viewportH++
  obs.stamp = 'next'
  await assert.rejects(visual.capturePrepared(fresh), { message: 'GEOMETRY_CHANGED' })
  assert.equal(captures.length, 2)
})
