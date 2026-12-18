import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename } from 'node:path'
import { createRequire } from 'node:module'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js'
import { Session } from './session.js'
import { loadPolicy } from './policy.js'
import { fail, inlineLimit, project, type Reply } from './errors.js'
import { instructions, contracts, tools, type Command, type Name } from './tools.js'

type Validators = Record<`${'input' | 'output'}_${Name}`, (value: unknown) => boolean>
const validators: Validators = createRequire(import.meta.url)('./validators.cjs')
function parse(name: string, args: unknown): Command {
  if (!Object.hasOwn(contracts, name))
    fail(/^(browser|aside)_/.test(name) ? 'UPGRADE_REQUIRED' : 'INVALID_ARGUMENT')
  if (!validators[`input_${name as Name}`](args) || Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024)
    fail('INVALID_ARGUMENT')
  return { name, args } as Command
}
function result(reply: Reply, modern: boolean, error = false): CallToolResult {
  const text = JSON.stringify(reply.data)
  const content: CallToolResult['content'] = [{ type: 'text', text }]
  if (reply.image) content.push(reply.image)
  if (reply.uri && modern)
    content.push({ type: 'resource_link', uri: reply.uri, name: basename(fileURLToPath(reply.uri)) })
  return {
    content,
    ...(modern ? { structuredContent: JSON.parse(text) } : {}),
    ...(error ? { isError: true } : {}),
  }
}
class Transport extends StdioServerTransport {
  modern = true
  override send(message: JSONRPCMessage) {
    if ('result' in message && typeof message.result.protocolVersion === 'string')
      this.modern = message.result.protocolVersion >= '2025-06-18'
    return super.send(message)
  }
}

export async function serve() {
  const policy = loadPolicy()
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const server = new Server({ name: 'aside', version }, { capabilities: { tools: {} }, instructions })
  const transport = new Transport()
  const session = new Session(policy, async () => {
    if (!server.getClientCapabilities()?.roots) return policy.roots
    try {
      const { roots } = await server.listRoots()
      return roots.map(({ uri }) => {
        const url = new URL(uri)
        if (url.protocol !== 'file:' || url.host || url.search || url.hash) fail('PATH_OUTSIDE_ROOTS')
        return fileURLToPath(url)
      })
    } catch {
      fail('PATH_OUTSIDE_ROOTS')
    }
  })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: transport.modern
      ? tools
      : tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      const call = parse(params.name, params.arguments ?? {})
      const reply = await session.call(call, signal)
      const json = JSON.stringify(reply.data)
      if (!validators[`output_${call.name}`](JSON.parse(json))) fail('TOOL_FAILED', 'output', 'unknown')
      if (Buffer.byteLength(json) > (call.name === 'tabs' ? 2 * inlineLimit : inlineLimit))
        fail('PAYLOAD_TOO_LARGE', 'output', 'done')
      return result(reply, transport.modern)
    } catch (e) {
      return result({ data: project(e, params.name) }, transport.modern, true)
    }
  })
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    await session.close()
    await server.close()
  }
  server.onclose = () => void stop()
  process.stdin.on('end', () => void stop())
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => void stop())
  await server.connect(transport)
}
