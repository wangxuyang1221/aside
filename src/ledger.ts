import { createHmac, randomBytes } from 'node:crypto'
import { canonical, fail, failure, type Reply } from './errors.js'
import type { Command, Output } from './tools.js'
type Receipt = Output<'receipt'>
type Entry = {
  digest: string
  result: Promise<Reply>
  receipt: Receipt
  expires?: number
  available: boolean
  bytes: number
}

export class Ledger {
  private operations = new Map<string, Map<string, Entry>>()
  private secret = randomBytes(32)
  private bytes = 0
  private prune() {
    const now = Date.now()
    for (const [scope, ops] of this.operations) {
      for (const [op, e] of ops)
        if (e.expires && e.expires < now) {
          ops.delete(op)
          this.bytes -= e.bytes
        }
      if (!ops.size) this.operations.delete(scope)
    }
  }
  expire(scope: string) {
    for (const e of this.operations.get(scope)?.values() ?? []) e.expires ??= Date.now() + 900000
  }
  lookup(scope: string, op: string) {
    this.prune()
    return this.operations.get(scope)?.get(op)?.receipt
  }
  run(
    scope: string,
    op: string,
    call: Command,
    work: (receipt: Receipt) => Promise<Reply>,
    valid: (reply: Reply) => boolean,
    urgent = false,
  ) {
    this.prune()
    const digest = createHmac('sha256', this.secret).update(canonical(call)).digest('hex')
    let ops = this.operations.get(scope)
    if (!ops) this.operations.set(scope, (ops = new Map()))
    const previous = ops.get(op)
    if (previous) {
      if (previous.digest !== digest) {
        if (urgent)
          return work({ op: '', state: 'queued', effect: 'none' }).then(() =>
            fail('OP_CONFLICT', 'stop', 'done'),
          )
        fail('OP_CONFLICT')
      }
      if (!previous.available) fail('OUTCOME_UNKNOWN', 'receipt', 'unknown')
      const done = previous.receipt.state === 'settled'
      return previous.result.then((result) => {
        if (done && !valid(result)) fail('STALE_REF', 'replay', previous.receipt.effect)
        return result
      })
    }
    if (!urgent && ops.size >= 2048) fail('CAPACITY', 'admit')
    const receipt: Receipt = { op, state: 'queued', effect: 'none' }
    const entry: Entry = {
      digest,
      receipt,
      available: true,
      bytes: 0,
      result: Promise.resolve().then(() => work(receipt)),
    }
    ops.set(op, entry)
    entry.result = entry.result.then(
      (result) => {
        receipt.state = 'settled'
        receipt.effect = 'shown' in result.data && !result.data.shown ? 'partial' : 'done'
        if (call.name === 'end') {
          const { op: _, ...report } = result.data as Output<'end'>
          receipt.report = report
        }
        if (call.name === 'fill') receipt.completed = (result.data as Output<'fill'>).completed
        entry.bytes = Buffer.byteLength(JSON.stringify(result))
        this.bytes += entry.bytes
        if (this.bytes > 24 * 1024 * 1024) {
          for (const group of this.operations.values())
            for (const e of group.values()) {
              if (this.bytes <= 16 * 1024 * 1024 || e === entry || !e.bytes) continue
              this.bytes -= e.bytes
              e.bytes = 0
              e.available = false
              e.result = Promise.resolve({ data: {} })
            }
        }
        return result
      },
      (e) => {
        const err = failure(e, 'dispatch', receipt.state === 'dispatched' ? 'unknown' : 'none')
        Object.assign(receipt, {
          state: 'settled',
          cause: err.message,
          effect: err.fault.effect,
          stage: err.fault.stage,
          completed: err.fault.completed,
          report: err.report,
        })
        throw err
      },
    )
    return entry.result
  }
}
