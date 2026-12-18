import {
  closeSync,
  readFileSync,
  readSync,
  openSync,
  fstatSync,
  lstatSync,
  realpathSync,
  linkSync,
  unlinkSync,
  writeFileSync,
  constants,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { fail, token } from './errors.js'
import { validWindowsPath, win, windows } from './platform/windows.js'

const base = {
  alias: z.string().min(1),
  profile: z.string().min(1),
  expires: z.number().int(),
  value: z.string(),
  uses: z.number().int().positive().default(1),
}
const grant = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base,
    kind: z.literal('field'),
    origins: z.array(z.string()).min(1),
    selector: z.string().min(1),
    type: z.string(),
    action: z.string(),
  }),
  z.strictObject({ ...base, kind: z.literal('url'), origin: z.string() }),
])
const policy = z.strictObject({
  runLocal: z.boolean().default(false),
  roots: z.array(z.string()).default([]),
  grants: z.array(grant).max(64).default([]),
})
export type Grant = z.output<typeof grant>
export type Rules = Omit<Extract<Grant, { kind: 'field' }>, 'value'>
export type Policy = z.output<typeof policy>

// Read once before forking. Never pass inherited descriptors or the grant table to an executor.
export function loadPolicy(): Policy {
  const number = process.env.ASIDE_POLICY_FD
  if (!number) return policy.parse({})
  delete process.env.ASIDE_POLICY_FD
  const fd = Number(number)
  if (!Number.isSafeInteger(fd) || fd < 3) fail('INVALID_POLICY')
  try {
    const data = Buffer.alloc(256 * 1024)
    let len = 0
    while (len < data.length) {
      const n = readSync(fd, data, len, data.length - len, null)
      if (!n) break
      len += n
    }
    if (!len || len === data.length) fail('INVALID_POLICY')
    const config = policy.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(data.subarray(0, len))))
    if (new Set(config.grants.map((g) => g.alias)).size !== config.grants.length) fail('INVALID_POLICY')
    data.fill(0)
    return config
  } catch {
    fail('INVALID_POLICY')
  } finally {
    closeSync(fd)
  }
}

export function authorize(policy: Policy, alias: string, profile: string, kind: Grant['kind']) {
  const grant = policy.grants.find((g) => g.alias === alias)
  if (!grant) fail('GRANT_REQUIRED')
  if (grant.kind !== kind || grant.profile !== profile || grant.expires <= Date.now() || grant.uses <= 0)
    fail('DENIED')
  return grant
}

function within(root: string, file: string) {
  const path = relative(root, file)
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}
function pathIn(roots: string[], name: string) {
  if (!name || name.includes('\0') || !roots.length || !roots.every(isAbsolute)) fail('PATH_OUTSIDE_ROOTS')
  if (windows && (!validWindowsPath(name, true) || !roots.every((r) => validWindowsPath(r))))
    fail('PATH_OUTSIDE_ROOTS')
  const file = resolve(roots[0], name)
  const root = roots.find((r) => within(r, file))
  if (!root) fail('PATH_OUTSIDE_ROOTS')
  if (windows) return { path: file, name: relative(root, file) }
  const base = realpathSync(root)
  const path = resolve(base, relative(root, file))
  if (!within(base, path) || realpathSync(dirname(path)) !== dirname(path)) fail('PATH_OUTSIDE_ROOTS')
  return { path, name: relative(base, path) }
}
export function readInput(roots: string[], name: string) {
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
      )
        fail('PATH_OUTSIDE_ROOTS')
      return { name: basename(path), buffer: readFileSync(fd) }
    } finally {
      closeSync(fd)
    }
  } catch {
    fail('PATH_OUTSIDE_ROOTS')
  }
}
export function checkOutput(roots: string[], name: string) {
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
export function publish(roots: string[], input: string, extension: string, data: Buffer | string) {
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
export const fileType = (file: string) => extname(file).toLowerCase().slice(1)
