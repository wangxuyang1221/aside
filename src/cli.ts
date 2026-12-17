#!/usr/bin/env node
import { host, setup } from './native.js'

process.umask(0o077)
const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'mcp' && !args.length) {
    const { serve } = await import('./server.js')
    await serve()
  } else if (command === 'native-host') {
    host(args[0])
  } else if (command === 'setup' && (!args.length || (args.length === 2 && args[0] === '--user-data-dir'))) {
    setup(args[1])
    console.log('Native host registered. Load or reload the Aside extension in Chrome.')
  } else {
    console.error('Usage: aside setup [--user-data-dir <absolute-path>] | aside mcp')
    process.exitCode = 2
  }
} catch (error) {
  console.error(
    error instanceof Error && !('code' in error)
      ? error.message
      : 'Aside could not start. Check setup and file permissions.',
  )
  process.exitCode = 1
}
