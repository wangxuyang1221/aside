// Startup configuration, FD-3 policy loading, origin & grant authorization, and root-jailed file I/O.

import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { Socket } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { fail, token } from './errors.js'
import { validWindowsPath, win, windows } from './platform/windows.js'
import {
  enableablePackages,
  type EnablePack,
  type PresetConfig,
  type SettingsV6,
} from './tools.js'

// --- Grants & FD-3 Policy Schema ---

const grantBase = {
  alias: z.string().min(1).max(256),
  profile: z.string().min(1).max(256),
  expires: z.number().int(),
  value: z.string(),
  uses: z.number().int().positive().default(1),
}

const grantSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...grantBase,
    kind: z.literal('field'),
    origins: z.array(z.string().min(1)).min(1),
    selector: z.string().min(1).max(4096),
    type: z.string(),
    action: z.string(),
  }),
  z.strictObject({
    ...grantBase,
    kind: z.literal('url'),
    origin: z.string().min(1),
  }),
])

const replaceRuleSchema = z.strictObject({
  profile: z.string().min(1).max(256).optional(),
  origin: z.string().min(1).max(16384),
  selector: z.string().min(1).max(4096),
})

const fdPolicySchema = z.strictObject({
  runLocal: z.boolean().default(false),
  roots: z.array(z.string()).default([]),
  grants: z.array(grantSchema).max(64).default([]),
  replace: z.array(replaceRuleSchema).max(64).default([]),
})

// --- Settings v6 Schema (mirrors design/aside-0.6.0-alpha/contract/settings.schema.json) ---

const urlPattern = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s]+$/
const enableEnum = z.enum(enableablePackages as [EnablePack, ...EnablePack[]])

const presetSchema = z.strictObject({
  name: z.string().min(1).max(256),
  enginePath: z.string().min(1).max(4096).optional(),
  viewport: z
    .strictObject({
      width: z.number().int().min(1).max(16384),
      height: z.number().int().min(1).max(16384),
    })
    .optional(),
  dpr: z.number().min(0.5).max(4).optional(),
  locale: z.string().min(1).max(256).optional(),
  timezone: z.string().min(1).max(256).optional(),
  userAgent: z.string().min(1).max(4096).optional(),
  device: z.string().min(1).max(256).optional(),
  mobile: z.boolean().optional(),
  touch: z.boolean().optional(),
  serviceWorkers: z.enum(['block', 'allow']).optional(),
  proxyAlias: z.string().min(1).max(256).optional(),
  storageFile: z.string().min(1).max(4096).optional(),
  grants: z
    .array(
      z.strictObject({
        origin: z.string().max(16384).regex(urlPattern),
        permissions: z
          .array(z.string().min(1).max(256))
          .min(1)
          .max(64)
          .refine((items) => new Set(items).size === items.length),
      }),
    )
    .max(32)
    .optional(),
  sandbox: z.literal(true).optional(),
})

const settingsV6Schema = z.strictObject({
  version: z.literal(6),
  preset: z.enum(['minimal', 'standard']).optional(),
  enable: z
    .array(enableEnum)
    .max(16)
    .refine((items) => new Set(items).size === items.length)
    .optional(),
  mode: z.enum(['daily', 'isolated']).optional(),
  actionMs: z.number().int().min(1).max(30000).optional(),
  waitMs: z.number().int().min(1).max(30000).optional(),
  navigationMs: z.number().int().min(1).max(30000).optional(),
  idleMs: z.number().int().min(30000).max(86400000).optional(),
  outputBytes: z.number().int().min(1024).max(65536).optional(),
  cacheBytes: z.number().int().min(1048576).max(1073741824).optional(),
  images: z.enum(['auto', 'omit', 'include']).optional(),
  testId: z.string().min(1).max(256).optional(),
  consoleLevel: z.enum(['debug', 'info', 'warning', 'error']).optional(),
  redact: z.array(z.string().min(1).max(256)).max(128).optional(),
  allowOrigins: z.array(z.string().max(16384).regex(urlPattern)).max(256).optional(),
  denyOrigins: z.array(z.string().max(16384).regex(urlPattern)).max(256).optional(),
  isolation: z.enum(['shared', 'fresh']).optional(),
  presets: z
    .array(presetSchema)
    .max(32)
    .refine((items) => new Set(items.map((p) => p.name)).size === items.length)
    .optional(),
})

export type Grant = z.output<typeof grantSchema>
export type Rules = Omit<Extract<Grant, { kind: 'field' }>, 'value'>
export type ReplaceRule = z.output<typeof replaceRuleSchema>

export type EffectiveSettings = {
  version: '0.6.0-alpha'
  schemaVersion: 6
  preset: 'minimal' | 'standard'
  enable: EnablePack[]
  mode: 'daily' | 'isolated'
  actionMs: number
  waitMs: number
  navigationMs: number
  idleMs: number
  outputBytes: number
  cacheBytes: number
  isolation: 'shared' | 'fresh'
  images: 'auto' | 'omit' | 'include'
  consoleLevel: 'debug' | 'info' | 'warning' | 'error'
  testId: string
  redact: string[]
  allowOrigins: string[]
  denyOrigins: string[]
  presets: PresetConfig[]
}

export type Policy = {
  runLocal: boolean
  dedicatedHost: boolean
  roots: string[]
  grants: Grant[]
  replace: ReplaceRule[]
  home: string
  settings: EffectiveSettings
}

export const defaultSettings: EffectiveSettings = Object.freeze({
  version: '0.6.0-alpha',
  schemaVersion: 6,
  preset: 'standard',
  enable: [],
  mode: 'daily',
  actionMs: 5000,
  waitMs: 5000,
  navigationMs: 15000,
  idleMs: 900000,
  outputBytes: 16384,
  cacheBytes: 33554432,
  isolation: 'shared',
  images: 'auto',
  consoleLevel: 'info',
  testId: 'data-testid',
  redact: [],
  allowOrigins: [],
  denyOrigins: [],
  presets: [],
})

export function homeDir(): string {
  const location =
    process.env.ASIDE_HOME ||
    (windows ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Aside') : join(homedir(), '.aside'))
  return windows && /^[a-z]:[\\/]/i.test(location) ? resolve(location) : resolve(location)
}

export function stagedDir(base = homeDir()): string {
  const dir = join(base, 'staged')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export function normalizeOrigin(raw: string): string {
  if (!raw || /[\u0000-\u0020\u007f]/.test(raw) || !URL.canParse(raw)) fail('INVALID_POLICY')
  const u = new URL(raw)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) fail('INVALID_POLICY')
  if ((u.pathname !== '' && u.pathname !== '/') || u.search || u.hash) fail('INVALID_POLICY')
  return u.origin
}

const fdSleepBuf = new Int32Array(new SharedArrayBuffer(4))

function parseFdPolicyBytes(buf: Buffer): z.output<typeof fdPolicySchema> {
  if (!buf.byteLength || buf.byteLength >= 256 * 1024) fail('INVALID_POLICY')
  const decoded = new TextDecoder('utf8', { fatal: true }).decode(buf)
  buf.fill(0)
  const config = fdPolicySchema.parse(JSON.parse(decoded))
  if (new Set(config.grants.map((g) => g.alias)).size !== config.grants.length) fail('INVALID_POLICY')
  for (const r of config.replace) r.origin = normalizeOrigin(r.origin)
  return config
}

async function readFdPolicyAsync(): Promise<z.output<typeof fdPolicySchema>> {
  const number = process.env.ASIDE_POLICY_FD
  if (!number) return fdPolicySchema.parse({})
  delete process.env.ASIDE_POLICY_FD
  const fd = Number(number)
  if (number.trim() !== '3' || !Number.isSafeInteger(fd) || fd !== 3) fail('INVALID_POLICY')
  let st
  try {
    st = fstatSync(fd)
  } catch {
    try {
      closeSync(fd)
    } catch {}
    return fail('INVALID_POLICY')
  }
  // Use event-driven Socket on UNIX socketpairs (macOS/Linux spawn pipes) so large
  // chunked writes (up to 262,143 bytes) never stall in blocking uv_fs_read, while
  // still waiting cleanly for EOF when leaveOpen=true and remaining responsive to signals.
  const stream = st.isSocket()
    ? new Socket({ fd, readable: true, writable: false })
    : createReadStream('', { fd, autoClose: true, highWaterMark: 65536 })
  const maxBytes = 256 * 1024
  const chunks: Buffer[] = []
  let total = 0
  let overflow = false
  try {
    await new Promise<void>((resolveRead, rejectRead) => {
      stream.on('data', (chunk: Buffer | string) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += b.byteLength
        if (overflow || total >= maxBytes) {
          if (!overflow) {
            overflow = true
            for (const prev of chunks) prev.fill(0)
            chunks.length = 0
          }
          // Drain silently until EOF so writers sending 256 KiB–4 MiB never receive EPIPE
          b.fill(0)
          return
        }
        chunks.push(b)
      })
      stream.once('end', () => {
        stream.destroy()
        resolveRead()
      })
      stream.once('close', () => {
        resolveRead()
      })
      stream.once('error', (err: Error) => {
        stream.destroy()
        rejectRead(err)
      })
    })
    if (overflow || total === 0 || total >= maxBytes) {
      for (const c of chunks) c.fill(0)
      return fail('INVALID_POLICY')
    }
    const merged = Buffer.concat(chunks, total)
    for (const c of chunks) c.fill(0)
    return parseFdPolicyBytes(merged)
  } catch {
    for (const c of chunks) c.fill(0)
    return fail('INVALID_POLICY')
  }
}

function readFdPolicy(): z.output<typeof fdPolicySchema> {
  const number = process.env.ASIDE_POLICY_FD
  if (!number) return fdPolicySchema.parse({})
  delete process.env.ASIDE_POLICY_FD
  const fd = Number(number)
  if (number.trim() !== '3' || !Number.isSafeInteger(fd) || fd !== 3) fail('INVALID_POLICY')
  try {
    const data = Buffer.alloc(256 * 1024)
    let len = 0
    const deadline = Date.now() + 2000
    while (len < data.length) {
      let n: number
      try {
        n = readSync(fd, data, len, data.length - len, null)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if ((code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') && Date.now() < deadline) {
          Atomics.wait(fdSleepBuf, 0, 0, 5)
          continue
        }
        throw err
      }
      if (!n) break
      len += n
    }
    if (!len || len === data.length) fail('INVALID_POLICY')
    return parseFdPolicyBytes(data.subarray(0, len))
  } catch {
    return fail('INVALID_POLICY')
  } finally {
    try {
      closeSync(fd)
    } catch {}
  }
}

function readSettingsFile(): SettingsV6 | undefined {
  const filePath = process.env.ASIDE_SETTINGS
  if (!filePath) return undefined
  if (filePath.includes('\0') || !isAbsolute(filePath)) fail('INVALID_POLICY')
  if (windows && !validWindowsPath(filePath)) fail('INVALID_POLICY')
  try {
    const raw = windows ? win().read(filePath, false) : readFileSync(filePath)
    if (raw.byteLength > 256 * 1024) fail('INVALID_POLICY')
    const text = new TextDecoder('utf8', { fatal: true }).decode(raw)
    const parsed = settingsV6Schema.parse(JSON.parse(text)) as SettingsV6
    if (parsed.allowOrigins) parsed.allowOrigins = parsed.allowOrigins.map(normalizeOrigin)
    if (parsed.denyOrigins) parsed.denyOrigins = parsed.denyOrigins.map(normalizeOrigin)
    return parsed
  } catch {
    fail('INVALID_POLICY')
  }
}

function parseEnableEnv(raw: string | undefined): EnablePack[] {
  if (!raw) return []
  const allowed = new Set<string>(enableablePackages)
  const result: EnablePack[] = []
  for (const part of raw.split(',')) {
    const name = part.trim()
    if (!name || name === 'trusted' || name === 'research' || name === 'core') continue
    if (allowed.has(name) && !result.includes(name as EnablePack)) {
      result.push(name as EnablePack)
    }
  }
  return result
}

function resolveSettings(): EffectiveSettings {
  const file = readSettingsFile()

  let preset: 'minimal' | 'standard' = file?.preset ?? defaultSettings.preset
  const envPreset = process.env.ASIDE_PRESET
  if (envPreset !== undefined && envPreset !== '') {
    if (envPreset !== 'minimal' && envPreset !== 'standard') fail('INVALID_POLICY')
    preset = envPreset
  }

  const enableSet = new Set<EnablePack>(file?.enable ?? [])
  for (const pack of parseEnableEnv(process.env.ASIDE_ENABLE)) enableSet.add(pack)

  return {
    version: '0.6.0-alpha',
    schemaVersion: 6,
    preset,
    enable: [...enableSet],
    mode: file?.mode ?? defaultSettings.mode,
    actionMs: file?.actionMs ?? defaultSettings.actionMs,
    waitMs: file?.waitMs ?? defaultSettings.waitMs,
    navigationMs: file?.navigationMs ?? defaultSettings.navigationMs,
    idleMs: file?.idleMs ?? defaultSettings.idleMs,
    outputBytes: file?.outputBytes ?? defaultSettings.outputBytes,
    cacheBytes: file?.cacheBytes ?? defaultSettings.cacheBytes,
    isolation: file?.isolation ?? defaultSettings.isolation,
    images: file?.images ?? defaultSettings.images,
    consoleLevel: file?.consoleLevel ?? defaultSettings.consoleLevel,
    testId: file?.testId ?? defaultSettings.testId,
    redact: [...(file?.redact ?? defaultSettings.redact)],
    allowOrigins: [...(file?.allowOrigins ?? defaultSettings.allowOrigins)],
    denyOrigins: [...(file?.denyOrigins ?? defaultSettings.denyOrigins)],
    presets: [...(file?.presets ?? defaultSettings.presets)],
  }
}

// Read once before forking. Never pass inherited descriptors or the grant table to an executor.
export async function loadPolicyAsync(): Promise<Policy> {
  const fdConfig = await readFdPolicyAsync()
  const settings = resolveSettings()
  const trustedEnv = process.env.ASIDE_TRUSTED_HOST === '1'
  delete process.env.ASIDE_TRUSTED_HOST
  const dedicatedHost = Boolean(trustedEnv && fdConfig.runLocal === true)
  return {
    runLocal: fdConfig.runLocal,
    dedicatedHost,
    roots: fdConfig.roots,
    grants: fdConfig.grants,
    replace: fdConfig.replace,
    home: homeDir(),
    settings,
  }
}

export function loadPolicy(): Policy {
  const fdConfig = readFdPolicy()
  const settings = resolveSettings()
  const trustedEnv = process.env.ASIDE_TRUSTED_HOST === '1'
  delete process.env.ASIDE_TRUSTED_HOST
  const dedicatedHost = Boolean(trustedEnv && fdConfig.runLocal === true)
  return {
    runLocal: fdConfig.runLocal,
    dedicatedHost,
    roots: fdConfig.roots,
    grants: fdConfig.grants,
    replace: fdConfig.replace,
    home: homeDir(),
    settings,
  }
}

export function authorize(policy: Policy, alias: string, profile: string, kind: Grant['kind']): Grant {
  const grant = policy.grants.find((g) => g.alias === alias)
  if (!grant) fail('GRANT_REQUIRED')
  if (grant.kind !== kind || grant.profile !== profile || grant.expires <= Date.now() || grant.uses <= 0) {
    fail('DENIED')
  }
  return grant
}

export function originAllowed(settings: Pick<EffectiveSettings, 'allowOrigins' | 'denyOrigins'>, rawUrl: string): boolean {
  let origin: string
  try {
    const u = new URL(rawUrl)
    if (!['http:', 'https:'].includes(u.protocol)) return false
    origin = u.origin
  } catch {
    return false
  }
  if (settings.denyOrigins.includes(origin)) return false
  if (settings.allowOrigins.length > 0 && !settings.allowOrigins.includes(origin)) return false
  return true
}

export function replaceAuthorized(
  policy: Pick<Policy, 'replace'>,
  profile: string | undefined,
  rawUrl: string,
  selector: string,
): boolean {
  let origin: string
  try {
    const u = new URL(rawUrl)
    if (!['http:', 'https:'].includes(u.protocol)) return false
    origin = u.origin
  } catch {
    return false
  }
  return policy.replace.some(
    (rule) =>
      rule.origin === origin &&
      rule.selector === selector &&
      (rule.profile === undefined || rule.profile === profile),
  )
}

function within(root: string, file: string): boolean {
  const rel = relative(root, file)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

export function pathIn(roots: string[], name: string): { path: string; name: string } {
  if (!name || name.includes('\0') || !roots.length || !roots.every(isAbsolute)) fail('PATH_OUTSIDE_ROOTS')
  if (windows && (!validWindowsPath(name, true) || !roots.every((r) => validWindowsPath(r)))) {
    fail('PATH_OUTSIDE_ROOTS')
  }
  const file = resolve(roots[0], name)
  const root = roots.find((r) => within(r, file))
  if (!root) fail('PATH_OUTSIDE_ROOTS')
  if (windows) return { path: file, name: relative(root, file) }
  const base = realpathSync(root)
  const path = resolve(base, relative(root, file))
  if (!within(base, path) || realpathSync(dirname(path)) !== dirname(path)) fail('PATH_OUTSIDE_ROOTS')
  return { path, name: relative(base, path) }
}

export function readInput(roots: string[], name: string): { name: string; buffer: Buffer } {
  try {
    const { path } = pathIn(roots, name)
    if (windows) return { name: basename(path), buffer: win().read(path, false) }
    if (!lstatSync(path).isFile()) fail('PATH_OUTSIDE_ROOTS')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (
        !stat.isFile() ||
        stat.size > 16 * 1024 * 1024 ||
        realpathSync(path) !== path ||
        lstatSync(path).ino !== stat.ino
      ) {
        fail('PATH_OUTSIDE_ROOTS')
      }
      return { name: basename(path), buffer: readFileSync(fd) }
    } finally {
      closeSync(fd)
    }
  } catch {
    fail('PATH_OUTSIDE_ROOTS')
  }
}

export function checkOutput(roots: string[], name: string): void {
  let exists: boolean
  try {
    const file = pathIn(roots, name === 'auto' ? 'aside' : name)
    const found = windows ? !!win().exists(file.path) : !!lstatSync(file.path, { throwIfNoEntry: false })
    exists = name !== 'auto' && found
  } catch {
    fail('PATH_OUTSIDE_ROOTS', 'publish')
  }
  if (exists) fail('FILE_EXISTS', 'publish')
}

export function publish(
  roots: string[],
  input: string,
  extension: string,
  data: Buffer | string,
): { file: string; uri: string } {
  const name = input === 'auto' ? token('aside') + '.' + extension : input
  try {
    const file = pathIn(roots, name)
    if (windows) {
      win().write(file.path, token('.aside'), Buffer.from(data), false, false)
      return { file: file.name, uri: pathToFileURL(file.path).href }
    }
    const temp = join(dirname(file.path), token('.aside'))
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
    try {
      if (pathIn(roots, name).path !== file.path) fail('PATH_OUTSIDE_ROOTS')
      linkSync(temp, file.path)
    } finally {
      unlinkSync(temp)
    }
    return { file: file.name, uri: pathToFileURL(file.path).href }
  } catch (e) {
    fail((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'FILE_EXISTS' : 'PATH_OUTSIDE_ROOTS', 'publish')
  }
}

export const fileType = (file: string): string => extname(file).toLowerCase().slice(1)
