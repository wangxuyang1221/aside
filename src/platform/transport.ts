import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { win, windows } from './windows.js'

class Pipe extends Duplex {
  constructor(private handle: object) {
    super({ allowHalfOpen: false })
  }
  override _read() {
    win().transfer(this.handle, true, null, (data) => {
      if (!this.destroyed) this.push(data)
    })
  }
  override _write(chunk: Buffer, _: BufferEncoding, done: (error?: Error) => void) {
    win().transfer(this.handle, false, chunk, (ok) => done(ok ? undefined : new Error('CONNECTION_LOST')))
  }
  override _destroy(error: Error | null, done: (error: Error | null) => void) {
    win().disconnect(this.handle)
    done(error)
  }
}

export async function openEndpoint(path: string): Promise<Duplex> {
  if (!windows) return connect(path)
  // Another MCP may have occupied the waiting instance. Only retry an
  // unopened pipe. Once connected, no handshake or operation is replayed.
  const deadline = Date.now() + 1000
  for (let backoff = 4; ; backoff = Math.min(40, backoff * 2)) {
    try {
      return new Pipe(win().connect(path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || Date.now() >= deadline)
        throw new Error('PROFILE_OFFLINE')
      await delay(backoff)
    }
  }
}

export function serveEndpoint(accept: (client: Duplex) => void, ready: () => void) {
  if (windows) {
    let handle: object | undefined
    let timer: NodeJS.Timeout | undefined
    return {
      listen(path: string) {
        handle = win().listen(path)
        timer = setInterval(() => {
          const next = win().accept(handle!)
          if (next) accept(new Pipe(next))
        }, 8)
        ready()
      },
      close() {
        clearInterval(timer)
        if (handle) win().close(handle)
      },
    }
  }
  const server = createServer(accept)
  return {
    listen(path: string) {
      server.on('listening', () => {
        chmodSync(path, 0o600)
        ready()
      })
      // Probe a stale socket once. A live endpoint always wins.
      let retried = false
      server.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code !== 'EADDRINUSE' || retried) process.exit(1)
        retried = true
        const probe = connect(path, () => process.exit(1))
        probe.on('error', (error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' || !lstatSync(path).isSocket())
            process.exit(1)
          unlinkSync(path)
          server.listen(path)
        })
      })
      server.listen(path)
    },
    close() {
      if (server.listening) server.close()
    },
  }
}
