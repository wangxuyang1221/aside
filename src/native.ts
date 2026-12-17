import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const home = process.env.ASIDE_HOME || join(homedir(), '.aside')
const endpoint = (profile: string) => join(home, profile.slice(0, 20) + '.sock')
const keyPath = join(home, 'pair-v2')
const hostName = 'dev.aside.bridge'
const maxMessage = 16 * 1024 * 1024
const accessScope = 'v3:inventory,layout,foreground-and-background-control'

function extensionOrigin() {
  const { key } = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex')
  const id = [...digest.slice(0, 32)].map((c) => 'abcdefghijklmnop'[parseInt(c, 16)]).join('')
  return 'chrome-extension://' + id + '/'
}
function checkHome() {
  const stat = lstatSync(home)
  if (!isAbsolute(home) || !stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new Error('Aside requires a private, user-owned state directory (0700).')
  if (Buffer.byteLength(endpoint('0'.repeat(20))) > 100) throw new Error('Choose a shorter ASIDE_HOME.')
}

export function setup(userData?: string) {
  const chrome = userData ?? join(homedir(), 'Library/Application Support/Google/Chrome')
  if (!isAbsolute(chrome) || !isAbsolute(home)) throw new Error('Use absolute paths.')
  const hosts = join(chrome, 'NativeMessagingHosts')
  const manifest = join(hosts, hostName + '.json')
  const path = join(home, 'native-host')
  const origin = extensionOrigin()
  if (existsSync(manifest)) {
    const prev = JSON.parse(readFileSync(manifest, 'utf8'))
    if (prev.path !== path || prev.allowed_origins?.[0] !== origin)
      throw new Error('A different host registration already exists.')
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  checkHome()
  if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' })
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
  const wrapper =
    '#!/bin/sh\nexport ASIDE_HOME=' +
    quote(home) +
    '\nexec ' +
    quote(process.execPath) +
    ' ' +
    quote(cli) +
    ' native-host "$@"\n'
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, wrapper, { mode: 0o700, flag: 'wx' })
  renameSync(temp, path)
  mkdirSync(hosts, { recursive: true })
  writeFileSync(
    manifest,
    JSON.stringify(
      { name: hostName, description: 'Aside', path, type: 'stdio', allowed_origins: [origin] },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  )
  const code = String(randomInt(100000, 1000000))
  put('pairing', { install: identity().install, code, expires: Date.now() + 900000 })
  return code
}

type Wire = Record<string, unknown>
export type Event = { event: 'cdp' | 'lost' | 'ended'; page: string; body: Record<string, any>; task?: string; reason?: string; result?: Wire }
function put(name: string, data: unknown) {
  const tmp = join(home, randomUUID())
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, join(home, name))
}

function get(name: string) {
  const path = join(home, name)
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
}
function identity() {
  checkHome()
  const key = readFileSync(keyPath)
  if (key.length !== 32) throw new Error('Invalid pairing data.')
  const mac = (...values: string[]) =>
    createHmac('sha256', key).update(JSON.stringify(values)).digest('hex')
  return { mac, install: mac('installation').slice(0, 24) }
}

function preferredProfile(install: string): string | undefined {
  const saved = get('default')
  return saved?.install === install ? saved.profile : undefined
}

export function registry() {
  if (!existsSync(keyPath)) return { install: '', profiles: [] as string[], preferred: undefined }
  const { install } = identity()
  const prefix = 'profile-' + install + '-'
  const profiles = readdirSync(home)
    .filter((f) => f.startsWith(prefix))
    .map((f) => f.slice(prefix.length))
    .filter(valid)
  return { install, profiles, preferred: preferredProfile(install) }
}
function valid(id: string) {
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)
}
export function setDefault(profile: string) {
  const { install, profiles } = registry()
  if (!profiles.includes(profile)) throw new Error('Unknown profile. Check aside_status.')
  put('default', { install, profile })
}

export function revoke() {
  checkHome()
  // Atomic key replacement invalidates every grant, including offline profiles.
  const temp = keyPath + '.' + randomUUID()
  writeFileSync(temp, randomBytes(32), { mode: 0o600, flag: 'wx' })
  renameSync(temp, keyPath)
}

function listen(socket: Socket, receive: (data: Record<string, any>) => void) {
  socket.on('error', () => socket.destroy())
  createInterface({ input: socket })
    .on('error', () => socket.destroy())
    .on('line', (line) => {
      try {
        receive(JSON.parse(line))
      } catch {
        socket.destroy()
      }
    })
  return (data: Wire) => {
    if (socket.destroyed) return
    if (socket.writableLength > maxMessage) return void socket.destroy()
    socket.write(JSON.stringify(data) + '\n')
  }
}

// Native Messaging limits each host-to-extension frame to 1 MiB.
function writeNative(message: Wire) {
  const json = JSON.stringify(message)
  const frame = (data: string) => {
    const header = Buffer.alloc(4)
    header.writeUInt32LE(Buffer.byteLength(data))
    process.stdout.write(Buffer.concat([header, Buffer.from(data)]))
  }
  if (Buffer.byteLength(json) > maxMessage) throw new Error('PAYLOAD_TOO_LARGE')
  if (Buffer.byteLength(json) < 512000) return frame(json)
  const chunkId = randomUUID()
  for (let i = 0; i < json.length; i += 64000)
    frame(JSON.stringify({ chunkId, i, part: json.slice(i, i + 64000), last: i + 64000 >= json.length }))
}

export function host(origin: string) {
  if (origin !== extensionOrigin()) throw new Error('Invalid extension origin.')
  const { install, mac } = identity()
  const peers = new Map<string, { send: (data: Wire) => void; socket: Socket }>()
  let profile = ''
  let approved = false
  let bound = false
  let incompatible = false
  let isDefault: boolean | undefined
  function syncDefault() {
    const selected = preferredProfile(install) === profile
    if (selected !== isDefault) {
      isDefault = selected
      writeNative({ control: 'default', selected })
    }
  }
  function current() {
    if (identity().install !== install) {
      writeNative({ control: 'revoked' })
      process.exit()
    }
  }
  function invitation() {
    const info = get('pairing')
    return info?.install === install && info.expires > Date.now() ? info.code : undefined
  }
  const server = createServer((socket) => {
    current()
    if (incompatible) {
      socket.end(JSON.stringify({ error: 'UPGRADE_REQUIRED' }) + '\n')
      return
    }
    const sid = randomUUID(),
      challenge = randomUUID()
    const timer = setTimeout(() => socket.destroy(), 4000)
    socket.on('close', () => {
      clearTimeout(timer)
      if (peers.delete(sid)) writeNative({ op: 'drop', sid })
    })
    const send = listen(socket, (m) => {
      current()
      if (!peers.has(sid)) {
        if (m.version !== 3) return void socket.end(JSON.stringify({ error: 'UPGRADE_REQUIRED' }) + '\n')
        if (typeof m.nonce !== 'string' || m.proof !== mac('peer', accessScope, profile, challenge, m.nonce)) return socket.destroy()
        clearTimeout(timer)
        peers.set(sid, { send, socket })
        send({ sid, welcome: mac('host', accessScope, profile, m.nonce, sid) })
      } else {
        try {
          if (process.stdout.writableLength > maxMessage && m.op === 'cdp') throw new Error('BRIDGE_BUSY')
          writeNative({ ...m, sid })
        } catch (error) {
          const message = error instanceof Error ? error.message : 'BRIDGE_ERROR'
          if (m.op === 'cdp') send({ page: m.page, event: 'cdp', body: { id: m.body.id, sessionId: m.body.sessionId, error: { message } } })
          else send({ id: m.id, error: message })
        }
      }
    })
    send({ challenge, version: 3 })
  })
  server.on('listening', () => {
    chmodSync(endpoint(profile), 0o600)
    if (incompatible) return
    put('profile-' + install + '-' + profile, { profile, protocol: 3 })
    bound = true
    isDefault = preferredProfile(install) === profile
    writeNative({ control: 'ready', version: 3, install, grant: mac('grant', accessScope, profile), isDefault })
  })
  // Probe a stale socket once. A live endpoint always wins.
  let retried = false
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EADDRINUSE' || retried) process.exit(1)
    retried = true
    const path = endpoint(profile)
    const probe = connect(path, () => process.exit(1))
    probe.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' || !lstatSync(path).isSocket())
        process.exit(1)
      unlinkSync(path)
      server.listen(path)
    })
  })
  let chunk: { id: string; data: string } | undefined
  function receive(packet: Record<string, any>) {
    current()
    if (packet.chunkId) {
      chunk ??= { id: packet.chunkId, data: '' }
      if (
        chunk.id !== packet.chunkId ||
        chunk.data.length !== packet.i ||
        typeof packet.part !== 'string' ||
        chunk.data.length + packet.part.length > maxMessage
      )
        process.exit(1)
      chunk.data += packet.part
      if (!packet.last) return
      packet = JSON.parse(chunk.data)
      chunk = undefined
    }
    if (packet.control === 'hello' && !profile && valid(packet.profile)) {
      profile = packet.profile
      const saved = get('profile-' + install + '-' + profile)
      if (packet.version !== 3) {
        incompatible = true
        // A registered legacy extension may advertise a version error to the CLI.
        // This endpoint never registers a peer, sends CDP, or replaces the grant.
        if (saved?.profile === profile && [mac('grant', profile), mac('grant', accessScope, profile)].includes(packet.grant))
          server.listen(endpoint(profile))
        return writeNative({ control: 'upgrade', version: 3 })
      }
      // The v2 pairing panel already disclosed signed-in page control. Exchange a
      // verified, registered legacy grant once, under the same extension origin.
      const legacy = saved?.profile === profile && saved.protocol === undefined && packet.grant === mac('grant', profile)
      approved = packet.grant === mac('grant', accessScope, profile) || legacy
      if (!approved) return writeNative({ control: 'invite', version: 3, code: invitation() })
    } else if (profile && !incompatible && !approved && packet.control === 'pair') {
      if (!packet.code || packet.code !== invitation())
        return writeNative({ control: 'invite', code: invitation() })
      unlinkSync(join(home, 'pairing'))
      approved = true
    } else if (bound && packet.control === 'revoke') {
      revoke()
      return current()
    } else if (bound && packet.control === 'default') {
      setDefault(profile)
      return syncDefault()
    } else if (bound && packet.control === 'pause') {
      // Drop per-client frozen cursors and handles as well as extension leases.
      for (const peer of peers.values()) peer.socket.destroy()
      return
    } else {
      if (bound) peers.get(packet.sid)?.send(packet)
      return
    }
    server.listen(endpoint(profile))
  }
  let code = invitation()
  setInterval(() => {
    current()
    if (bound) syncDefault()
    if (!incompatible && !approved && profile && code !== invitation()) {
      code = invitation()
      writeNative({ control: 'invite', code })
    }
  }, 1000).unref()
  let buffer = Buffer.alloc(0)
  process.stdin.on('data', (part: Buffer) => {
    buffer = Buffer.concat([buffer, part])
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE()
      if (size > maxMessage) process.exit(1)
      if (buffer.length < size + 4) break
      const packet = JSON.parse(buffer.subarray(4, size + 4).toString())
      buffer = buffer.subarray(size + 4)
      receive(packet)
    }
  })
  process.stdin.on('end', () => {
    if (server.listening) server.close()
    process.exit()
  })
  process.stdout.on('error', () => process.exit(1))
}

export type Bridge = {
  request<T>(op: string, args: Wire): Promise<T>
  forward(page: string, body: object): void
  close(): void
}
export async function connectBridge(
  profile: string,
  onEvent: (m: Event) => void,
  onDisconnect: (reason: string) => void,
): Promise<Bridge> {
  const { mac, install } = identity()
  const nonce = randomUUID()
  const socket = connect(endpoint(profile))
  const pending = new Map<string, (data: Wire) => void>()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(), 4000)
    let ready = false
    socket.on('close', () => {
      clearTimeout(timer)
      const reason = registry().install === install ? 'CONNECTION_LOST' : 'PAIRING_REVOKED'
      reject(new Error('PROFILE_OFFLINE'))
      if (ready) onDisconnect(reason)
      for (const fn of pending.values()) fn({ error: reason })
    })
    const send = listen(socket, (m) => {
      if (!ready) {
        if (m.error === 'UPGRADE_REQUIRED' || (m.challenge && m.version !== 3)) {
          reject(new Error('UPGRADE_REQUIRED'))
          return socket.destroy()
        }
        if (m.challenge) return send({ version: 3, nonce, proof: mac('peer', accessScope, profile, m.challenge, nonce) })
        if (m.welcome !== mac('host', accessScope, profile, nonce, m.sid)) return socket.destroy()
        ready = true
        clearTimeout(timer)
        resolve({
          async request<T>(op: string, args: Wire) {
            if (identity().install !== install) throw new Error('PAIRING_REVOKED')
            if (socket.destroyed) throw new Error('PROFILE_OFFLINE')
            return new Promise<T>((ok, fail) => {
              const id = randomUUID()
              const expiry = setTimeout(() => socket.destroy(), 25000)
              pending.set(id, (response) => {
                clearTimeout(expiry)
                pending.delete(id)
                if (response.error)
                  fail(Object.assign(new Error(String(response.error)), { retained: response.retained }))
                else ok(response.value as T)
              })
              send({ id, op, args })
            })
          },
          forward(page, body) {
            if (identity().install !== install) return socket.destroy()
            send({ op: 'cdp', page, body })
          },
          close() {
            socket.destroy()
          },
        })
      } else if (m.id) pending.get(m.id)?.(m)
      else if (m.event) onEvent(m as Event)
    })
  })
}
