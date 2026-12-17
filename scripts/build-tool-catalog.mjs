import { writeFile } from 'node:fs/promises'
import { upstreamTools } from '../dist/upstream.js'

// Materialize the exact pinned contract so discovery can run without a page executor.
const tools = await upstreamTools()
await writeFile(new URL('../dist/playwright-tools.json', import.meta.url), JSON.stringify(tools))
