import type { Locator } from 'playwright-core'
import { fail, failure } from '../errors.js'
import type { Drag } from '../page.js'

type Point = { x: number; y: number; modifiers?: number }

// Playwright uses positive IDs and reserves -9999 for Browser.close. Late
// acknowledgements must stay distinct even when the executor is reused.
let nextId = -10_000

// Background drags on Windows can stall before dragstart with interception
// enabled. Use Playwright's checked hover points and let Chrome handle the
// mouse sequence on the existing, authorized root session.
export class AttachedDrag {
  private move?: (point: Point) => void
  private pending?: { id: number; finish: (error: boolean) => void }

  constructor(
    private readonly sessionId: string,
    private readonly send: (command: object) => void,
  ) {}

  moved(point: Point) {
    this.move?.(point)
  }

  reply(id: number, sessionId: string, error: boolean) {
    if (sessionId === this.sessionId && this.pending?.id === id) this.pending.finish(error)
  }

  private async hover(target: Locator, held: boolean, signal: AbortSignal) {
    let point: Point | undefined
    this.move = (params) => {
      point = params
      if (held) Object.assign(params, { button: 'left', buttons: 1, force: 0.5 })
    }
    try {
      await target.hover({ signal })
      if (!point) fail('STALE_REF', 'pointer')
      return point
    } finally {
      this.move = undefined
    }
  }

  private async button(point: Point, down: boolean, signal: AbortSignal) {
    signal.throwIfAborted()
    const id = --nextId
    const { x, y, modifiers } = point
    const params = {
      x, y, modifiers,
      type: down ? 'mousePressed' : 'mouseReleased',
      button: 'left', buttons: down ? 1 : 0, clickCount: 1,
    }
    let abort!: () => void
    try {
      await new Promise<void>((resolve, reject) => {
        this.pending = { id, finish: (error) => error ? reject(new Error('BRIDGE_ERROR')) : resolve() }
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        this.send({ id, sessionId: this.sessionId, method: 'Input.dispatchMouseEvent', params })
      })
    } finally {
      this.pending = undefined
      signal.removeEventListener('abort', abort)
    }
  }

  perform: Drag = async (from, to, validate, parent) => {
    const deadline = AbortSignal.timeout(5000)
    const signal = AbortSignal.any([parent, deadline])
    let phase: 'start' | 'held' | 'release' = 'start'
    try {
      const start = await this.hover(from, false, signal)
      await validate()
      await this.button(start, true, signal)
      phase = 'held'
      await validate()
      const end = await this.hover(to, true, signal)
      await validate()
      phase = 'release'
      await this.button(end, false, signal)
    } catch (error) {
      // A release can commit a drop. Never release or retry on a failed move.
      if (phase === 'held' && !parent.aborted)
        this.send({ id: --nextId, sessionId: this.sessionId, method: 'Input.cancelDragging', params: {} })
      if (deadline.aborted) fail('WAIT_TIMEOUT', 'pointer', 'unknown')
      const result = failure(error, 'pointer', 'unknown')
      if (phase !== 'start') result.fault.effect = 'unknown'
      throw result
    }
  }
}
