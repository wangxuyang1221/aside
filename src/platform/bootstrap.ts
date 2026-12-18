import { win } from './windows.js'

// Until the parent confirms job membership, neither the executor nor Playwright
// is loaded. Parent death during bootstrap is also terminal.
const deadline = setTimeout(() => process.exit(1), 10000)
const quit = () => process.exit(1)
process.once('disconnect', quit)
process.once('message', async (message: { directory: string }) => {
  if (!message?.directory) quit()
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = message.directory
  process.chdir(message.directory)
  await import('../executor.js')
  clearTimeout(deadline)
  process.off('disconnect', quit)
  if (!process.connected) quit()
  process.send!({ kind: 'ready' })
})
process.send!({ kind: 'boot', birth: win().birth() })
