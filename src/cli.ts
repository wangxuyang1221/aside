#!/usr/bin/env node
import { host, setup, revoke, setDefault } from './native.js'

process.umask(0o077)
const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'mcp' && !args.length) {
    const { serve } = await import('./server.js')
    await serve()
  } else if (command === 'native-host') {
    host(args[0])
  } else if (
    command === 'setup' &&
    (!args.length || (args.length === 2 && args[0] === '--user-data-dir'))
  ) {
    const code = setup(args[1])
    console.log(
      'Native host registered. Open Aside in Chrome and compare this pairing code (valid for 15 minutes): ' +
        code,
    )
  } else if (command === 'revoke' && !args.length) {
    revoke()
    console.log('Pairings revoked. Active hosts will disconnect on their next check.')
  } else if (command === 'default' && args.length === 1) {
    setDefault(args[0])
    console.log('Default Chrome profile updated.')
  } else {
    console.error(
      'Usage: aside setup [--user-data-dir <absolute-path>] | aside default <profile> | aside revoke | aside mcp',
    )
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
