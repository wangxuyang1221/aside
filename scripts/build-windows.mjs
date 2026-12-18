import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.platform !== 'win32') process.exit(0)
if (process.arch !== 'x64') throw new Error('Aside requires x64 Node on Windows.')

// Use the same stable Node-API import library on every supported Node release.
const sdk = 'node_modules/.cache/aside'
const version = 'v22.13.1'
mkdirSync(sdk, { recursive: true })
async function download(name, local, hash) {
  const path = join(sdk, local)
  const valid = (data) => createHash('sha256').update(data).digest('hex') === hash
  if (existsSync(path) && valid(readFileSync(path))) return
  const response = await fetch('https://nodejs.org/dist/' + version + '/' + name, { signal: AbortSignal.timeout(90000) })
  const data = Buffer.from(await response.arrayBuffer())
  if (!response.ok || !valid(data)) throw new Error('Node SDK integrity check failed for ' + name)
  writeFileSync(path, data)
}
await download('node-' + version + '-headers.tar.gz', 'headers.tgz', 'f9cde9ace585c3979f1b4ee247914f35fae6e7b7eabc6a40961f89ad39e78964')
await download('win-x64/node.lib', 'node.lib', '65e45757c026c93a170743a811ef1b921ae12d6d9dd62d258bbbca0626687626')
const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
execFileSync(tar, ['-xzf', 'headers.tgz', '--strip-components', '1'], { cwd: sdk })
const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
process.env.VS_ROOT = execFileSync(vswhere, [
  '-latest', '-version', '[17.0,)', '-products', '*', '-utf8',
  '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath',
], { encoding: 'utf8' }).trim()
execFileSync('cmd.exe', ['/d', '/c', 'scripts\\build-windows.cmd'], { stdio: 'inherit' })
