import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Binding } from './page.js'
import { fail, type Args } from './tools.js'

// A killed stdio server cannot run finally blocks. Keep the isolated browser
// under a child that still owns its Playwright connection when IPC closes.
export class Isolated {
  readonly bridge = undefined
  private child = fork(fileURLToPath(import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  private pending = new Map<string, (message: Args) => void>()
  private exited: Promise<void>
  constructor(
    readonly page: string,
    readonly task: string,
    readonly member: string,
    public openingFrom?: string,
  ) {
    this.exited = new Promise((resolve) => {
      // A parent-initiated IPC disconnect can leave the stdio 'close'
      // notification pending after the child has already exited.
      const exited = () => {
        for (const finish of this.pending.values()) finish({ error: 'OUTCOME_UNKNOWN' })
        resolve()
      }
      this.child.once('exit', exited)
      this.child.on('error', () => (this.child.pid ? this.invalidate() : exited()))
    })
    this.child.on('message', (m: Args) => this.pending.get(m.id)?.(m))
  }

  private call(name: string, args: Args) {
    if (!this.child.connected) fail('STALE')
    return new Promise<Args>((resolve, reject) => {
      const id = randomUUID()
      this.pending.set(id, (m) => {
        this.pending.delete(id)
        if (m.error) reject(new Error(m.error))
        else resolve(m.result)
      })
      this.child.send({ id, name, args })
    })
  }
  initialize(url: string) {
    return this.call('initialize', { url })
  }
  async run(name: string, args: Args, open: (url: string) => Promise<unknown>) {
    const result = await this.call(name, args)
    return result.openUrl ? open(result.openUrl) : result
  }
  invalidate() {
    if (this.child.connected) this.child.disconnect()
  }
  close() {
    this.invalidate()
    return this.exited
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  const binding = new Binding(randomUUID(), randomUUID(), randomUUID())
  let starting: Promise<unknown> | undefined
  process.once('disconnect', async () => {
    binding.invalidate()
    await starting?.catch(() => {})
    await binding.close()
  })
  process.on('message', async ({ id, name, args }: Args) => {
    try {
      const result =
        name === 'initialize'
          ? await (starting = binding.initialize(args.url))
          : await binding.run(name, args, async (openUrl) => ({ openUrl }))
      if (process.connected) process.send!({ id, result })
    } catch (e) {
      const error = e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'TOOL_FAILED'
      if (process.connected) process.send!({ id, error })
    }
  })
}
