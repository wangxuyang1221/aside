import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

for (const file of readdirSync('extension')) {
  if (file.endsWith('.js')) execFileSync(process.execPath, ['--check', join('extension', file)], { stdio: 'inherit' })
}
