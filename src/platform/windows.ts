import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

type Binding = {
  version(): number
  session(): string
  lock<T>(fn: () => T): T
  home(path: string, create: boolean): void
  pinHome(path: string): object
  readKey(directory: object): Buffer
  policy(): void
  registration(path: string, action: 'check' | 'add' | 'remove'): number
  read(path: string, state: boolean): Buffer
  exists(path: string): number
  write(path: string, temp: string, data: Buffer, state: boolean, replace: boolean): void
  remove(path: string): void
  listen(path: string): object
  accept(pipe: object): object | undefined
  close(pipe: object): void
  connect(path: string): object
  transfer(pipe: object, read: boolean, data: Buffer | null, done: (value: Buffer | true | null) => void): void
  disconnect(pipe: object): void
  recoverLease(path: string): void
  birth(): string
  contain(pid: number, birth: string, launcher: string, directory: string): object
  stop(job: object): void
  status(job: object): number
}
export const windows = process.platform === 'win32'
const location = process.env.ASIDE_HOME || (windows
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Aside')
  : join(homedir(), '.aside'))
export const home = windows && /^[a-z]:[\\/]/i.test(location) ? resolve(location) : location
export const launcher = fileURLToPath(new URL('../aside-host.exe', import.meta.url))
let binding: Binding | undefined
export function win(): Binding {
  if (binding) return binding
  if (!windows || process.arch !== 'x64') throw new Error('Use x64 Node on Windows.')
  let addon: Binding
  try {
    addon = createRequire(import.meta.url)('../aside-win.node')
    if (addon.version() !== 1) throw new Error()
  } catch {
    throw new Error('Install the complete Windows x64 package or run pnpm build with the Windows build tools.')
  }
  return binding = addon
}

export function writeState(path: string, data: Buffer | string, replace = true) {
  win().write(path, '.aside-' + randomUUID(), Buffer.from(data), true, replace)
}

// Recovery checks the parent, helper and executor identities and the recorded
// directory ID. Never delete a directory just because its name matches.
export function recoverExecutors(allowBusy = false) {
  for (const file of readdirSync(home)) {
    if (!/^\.lease-aside-v4-page-[0-9]+-[a-f0-9-]{36}$/.test(file)) continue
    try {
      win().recoverLease(join(home, file.slice('.lease-'.length)))
    } catch (error) {
      if (!allowBusy || (error as NodeJS.ErrnoException).code !== 'EBUSY') throw error
    }
  }
}

export function validWindowsPath(input: string, relative = false) {
  const drive = /^[a-z]:[\\/]/i.test(input)
  if (!drive && (!relative || /^[\\/]/.test(input))) return false
  const components = (drive ? input.slice(3) : input).split(/[\\/]/)
  return components.every((part) =>
    !/[<>:"|?*\x00-\x1f]/.test(part) && (part === '.' || !/[. ]$/.test(part)) &&
    !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])(?:\.|$)/i.test(part),
  )
}
