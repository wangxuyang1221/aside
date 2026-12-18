import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { home, launcher, recoverExecutors, validWindowsPath, win, writeState } from './windows.js'

const name = 'dev.aside.bridge'
const manifest = join(home, name + '.json')
const record = join(home, 'installation.json')
const cli = fileURLToPath(new URL('../cli.js', import.meta.url))
type Installation = { id: string; origin: string; versions: string[] }
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const generation = (id: string) => join(home, 'host-' + id)
const binary = (id: string) => join(generation(id), 'aside-host.exe')
const config = (id: string) => join(generation(id), 'aside-host.config')
const read = (file: string) => win().read(file, true)
const conflict = () => { throw new Error('Unexpected Chrome host or state. Check ASIDE_HOME and run doctor.') }

function contents(origin: string, id: string) {
  return JSON.stringify({ name, description: 'Aside', path: binary(id), type: 'stdio', allowed_origins: [origin] })
}
function installed(origin: string) {
  const registered = !!win().registration(manifest, 'check')
  const state: Installation | undefined = existsSync(record) ? JSON.parse(read(record).toString()) : undefined
  if (state && (!/^[a-f0-9-]{36}$/.test(state.id) || state.origin !== origin ||
      !Array.isArray(state.versions) || !state.versions.every((id) => /^[a-f0-9]{64}$/.test(id)))) conflict()
  const current = existsSync(manifest) ? read(manifest).toString() : undefined
  const active = state?.versions.find((id) => current === contents(origin, id))
  if ((registered || current !== undefined) && !active) conflict()
  return { registered, state, active }
}
function version(exe: Buffer, settings: Buffer) {
  return createHash('sha256').update(sha(exe)).update(settings).digest('hex')
}
function verifyVersion(id: string) {
  if (version(read(binary(id)), read(config(id))) !== id) conflict()
}
export function install(origin: string) {
  if (!validWindowsPath(home)) throw new Error('Choose an absolute local NTFS path for ASIDE_HOME.')
  win().policy()
  win().home(home, true)
  const existing = installed(origin)
  const state = existing.state ?? { id: randomUUID(), origin, versions: [] as string[] }
  const exe = readFileSync(launcher)
  const settings = Buffer.from([process.execPath, cli, origin].join('\n'), 'utf16le')
  const id = version(exe, settings)
  // A persisted list of approved generations makes an interrupted switch
  // recoverable without restoring a snapshot over someone else's registry key.
  if (!state.versions.includes(id)) {
    state.versions.push(id)
    writeState(record, JSON.stringify(state))
  }
  win().home(generation(id), true)
  if (!existsSync(binary(id))) writeState(binary(id), exe, false)
  if (!existsSync(config(id))) writeState(config(id), settings, false)
  verifyVersion(id)
  if (installed(origin).active !== existing.active) conflict()
  if (id !== existing.active) writeState(manifest, contents(origin, id))
  win().registration(manifest, 'add')
  const result = installed(origin)
  if (!result.registered || result.active !== id) conflict()
}

export function configuration() {
  return {
    extension: fileURLToPath(new URL('../../extension/', import.meta.url)),
    command: process.execPath, args: [cli, 'mcp'],
    ...(process.env.ASIDE_HOME ? { env: { ASIDE_HOME: home } } : {}),
  }
}
export function diagnose(origin: string) {
  const report: Record<string, unknown> = { home, architecture: process.arch, ...configuration() }
  const inspect = (fn: () => unknown) => {
    try { return fn() } catch (e) { return (e as Error).message }
  }
  report.binary = inspect(() => ({ api: win().version(), launcher: existsSync(launcher) }))
  report.policy = inspect(() => { win().policy(); return 'allowed' })
  report.session = inspect(() => win().session() ? 'identified' : 'unknown')
  report.state = inspect(() => { win().home(home, false); return 'private' })
  report.registration = inspect(() => {
    const { registered, active } = installed(origin)
    if (!registered || !active) return 'missing — run setup'
    verifyVersion(active)
    return read(config(active)).toString('utf16le') === [process.execPath, cli, origin].join('\n')
      ? 'registered' : 'different installation — use its Node and CLI or run setup'
  })
  return report
}

export function uninstall(origin: string) {
  return win().lock(() => {
    if (!existsSync(home) && !win().registration(manifest, 'check')) return
    win().home(home, false)
    const { state, registered } = installed(origin)
    if (!state) conflict()
    recoverExecutors()
    const files = readdirSync(home)
    if (files.some((file) => file.startsWith('aside-v4-page-')))
      throw new Error('Stop running tasks before removing Aside.')
    for (const id of state!.versions)
      if (existsSync(binary(id)) && existsSync(config(id))) verifyVersion(id)
    // Invalidate live hosts first. A failed removal is safe to retry.
    const key = join(home, 'pair-v2')
    if (existsSync(key)) win().remove(key)
    if (registered) win().registration(manifest, 'remove')
    for (const file of files) {
      if (/^(?:pairing|default|profile-[0-9a-f]{24}-[0-9a-f]{32})$/.test(file)) win().remove(join(home, file))
    }
    for (const id of state!.versions) {
      for (const file of [binary(id), config(id)]) {
        if (existsSync(file)) win().remove(file)
      }
      if (existsSync(generation(id))) rmdirSync(generation(id))
    }
    if (existsSync(manifest)) win().remove(manifest)
    win().remove(record)
    if (!readdirSync(home).length) rmdirSync(home)
    else console.error('Unrecognized files were preserved in ASIDE_HOME.')
  })
}
