// Aside 0.6.0-alpha MCP stdio server: discovery, strict validation, contract checks, and dual output.

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js'
import { checkInvariants, checkPostconditions, reviewResponse } from './contract.js'
import { fail, inlineLimit, project, type Reply } from './errors.js'
import { loadPolicyAsync } from './policy.js'
import { Session } from './session.js'
import {
  brief,
  byName,
  discover,
  instructions,
  toolNames,
  type Command,
  type Name,
  type ToolDefinition,
} from './tools.js'

type ValidatorFn = (value: unknown) => boolean
type Validators = Record<`${'input' | 'output'}_${Name}`, ValidatorFn> & { settings?: ValidatorFn }

const validators: Validators = createRequire(import.meta.url)('./validators.cjs')
const inputValidators = new Map<string, ValidatorFn>(
  toolNames.map((name) => [name, validators[`input_${name}`]]),
)

function parse(name: string, rawArgs: unknown, registered: ReadonlySet<string>): Command {
  if (/^(browser|aside)_/.test(name)) fail('UPGRADE_REQUIRED', 'validate', 'none', 'stop')
  const entry = byName.get(name)
  if (!entry) fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  if (!registered.has(name)) {
    if (entry.pack === 'trusted') fail('DENIED', 'authorize', 'none', 'allow')
    fail('UNSUPPORTED', 'authorize', 'none', 'stop')
  }
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }
  const args = rawArgs as Record<string, unknown>
  if (Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024) {
    fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
  }
  checkInvariants(name, args, inputValidators)
  return { name: name as Name, args }
}

function formatResult(reply: Reply, modern: boolean, isError = false): CallToolResult {
  const text = JSON.stringify(reply.data)
  const content: CallToolResult['content'] = [{ type: 'text', text }]
  if (reply.image) content.push(reply.image)
  if (reply.uri && modern) {
    content.push({ type: 'resource_link', uri: reply.uri, name: basename(fileURLToPath(reply.uri)) })
  }
  return {
    content,
    ...(modern ? { structuredContent: JSON.parse(text) } : {}),
    ...(isError ? { isError: true } : {}),
  }
}

class Transport extends StdioServerTransport {
  modern = true
  override send(message: JSONRPCMessage) {
    if ('result' in message && typeof message.result.protocolVersion === 'string') {
      this.modern = message.result.protocolVersion >= '2025-06-18'
    }
    return super.send(message)
  }
}

function listEntry(tool: ToolDefinition, modern: boolean) {
  if (modern) return brief(tool)
  const { name, description, inputSchema } = tool
  return { name, description, inputSchema }
}

export async function serve(): Promise<void> {
  const policy = await loadPolicyAsync()
  const activeTools = discover(policy.settings, { dedicatedHost: policy.dedicatedHost })
  const registered = new Set<string>(activeTools.map((t) => t.name))
  const modernList = activeTools.map((t) => listEntry(t, true))
  const legacyList = activeTools.map((t) => listEntry(t, false))

  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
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
    tools: transport.modern ? modernList : legacyList,
  }))

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const rawArgs = params.arguments ?? {}
    try {
      const call = parse(params.name, rawArgs, registered)
      const reply = await session.call(call, signal)
      const json = JSON.stringify(reply.data)
      const parsed = JSON.parse(json) as Record<string, unknown>

      if (!validators[`output_${call.name}`](parsed)) {
        fail('TOOL_FAILED', 'encode', 'unknown', 'reconcile')
      }
      checkPostconditions(call.name, call.args, parsed)
      reviewResponse(call.name, call.args, parsed)

      const maxBytes = policy.settings.outputBytes || inlineLimit
      const limit = call.name === 'tabs' ? 2 * maxBytes : maxBytes
      if (Buffer.byteLength(json) > limit) {
        const effect = parsed.ok === false && typeof parsed.effect === 'string' ? parsed.effect : 'done'
        fail(
          'PAYLOAD_TOO_LARGE',
          'encode',
          effect === 'none' || effect === 'partial' || effect === 'unknown' || effect === 'done' ? effect : 'done',
          'export',
        )
      }

      return formatResult({ ...reply, data: parsed }, transport.modern, parsed.ok === false)
    } catch (e) {
      const argsObj =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : undefined
      const key = argsObj && typeof argsObj.key === 'string' ? argsObj.key : undefined
      const fault = project(e, params.name, { key })
      return formatResult({ data: fault }, transport.modern, true)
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
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void stop())
  await server.connect(transport)
}
