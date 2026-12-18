import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Package on Windows x64.')
const stage = mkdtempSync(join(tmpdir(), 'aside-package-'))
const archive = 'aside-windows-x64.zip'
const zip = resolve('dist', archive)
try {
  // Only package current modules. Incremental tsc leaves removed modules behind.
  const modules = readdirSync('src', { recursive: true })
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) => ['.js', '.d.ts'].map((ext) => join('dist', name.slice(0, -3) + ext)))
  for (const file of [
    ...modules, 'dist/tools.json', 'dist/validators.cjs', 'dist/aside-host.exe', 'dist/aside-win.node',
    'extension', 'README.md', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml',
  ]) {
    // Avoid Node 22's recursive cpSync fast path, which can misencode Windows directories.
    await cp(file, join(stage, file), { recursive: true })
  }
  // A hoisted production install has no symlinks into the developer's pnpm store.
  execFileSync(process.execPath, [process.env.npm_execpath, 'install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--node-linker=hoisted'], { cwd: stage, stdio: 'inherit' })
  for (const name of readdirSync(join(stage, 'node_modules'))) {
    if (name.startsWith('.')) rmSync(join(stage, 'node_modules', name), { recursive: true, force: true })
  }
  // Git Bash can put a tar without ZIP or Windows drive support first on PATH.
  const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
  // Keep Unicode checkout paths out of tar's code-page-dependent arguments.
  execFileSync(tar, ['-acf', archive, 'dist', 'extension', 'README.md', 'package.json', 'node_modules'], { cwd: stage })
  copyFileSync(join(stage, archive), zip)
  const checksum = createHash('sha256').update(readFileSync(zip)).digest('hex')
  writeFileSync(zip + '.sha256', checksum + '  ' + archive + '\n')
  console.log(checksum, archive)
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4 })
}
