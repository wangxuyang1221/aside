import type { createConnection } from '@playwright/mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ListRootsRequestSchema, type Root, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { fail, tools as asideTools, type Args } from './tools.js'

export async function upstreamConnection(
  config: Parameters<typeof createConnection>[0],
  context: NonNullable<Parameters<typeof createConnection>[1]>,
  roots: Root[] = [],
) {
  const { createConnection } = await import('@playwright/mcp')
  const server = await createConnection(config, context)
  const client = new Client({ name: 'aside', version: '0.4.0' }, { capabilities: { roots: {} } })
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }))
  const [toServer, toClient] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(toServer)
    await client.connect(toClient)
    return { server, client }
  } catch (error) {
    await Promise.allSettled([client.close(), server.close()])
    throw error
  }
}

// The installed upstream defines the contract. Listing it never creates a browser.
export async function upstreamTools() {
  const { client, server } = await upstreamConnection({ webmcp: false }, async () => fail('NO_PAGE'))
  try {
    return (await client.listTools()).tools
  } finally {
    await client.close()
    await server.close()
  }
}
export function toolCatalog(upstream: Tool[]) {
  const checks = new Map<string, z.ZodType>()
  const merged = new Map<string, Tool>(asideTools.map(t => [t.name, t as Tool]))
  for (const tool of upstream) {
    const schema = tool.inputSchema
    const props = schema.properties ?? {}
    // The upstream parser supplies these defaults even when its JSON Schema marks them required.
    const required = (schema.required ?? []).filter(k => !Object.hasOwn(props[k] as object, 'default'))
    const raw = { ...schema, required }
    checks.set(tool.name, z.fromJSONSchema(raw as Parameters<typeof z.fromJSONSchema>[0]))
    const legacy = merged.get(tool.name)
    if (!legacy) {
      merged.set(tool.name, { ...tool, inputSchema: raw })
      continue
    }
    // Keep a flat object for tool clients. Validate the selected form before acquiring a page.
    const original = legacy.inputSchema
    merged.set(tool.name, {
      ...tool,
      description: tool.description + ' For the Aside v3 form: ' + legacy.description,
      inputSchema: {
        ...raw, properties: { ...original.properties, ...props },
        required: required.filter(k => original.required?.includes(k)),
      },
    })
  }
  return {
    tools: [...merged.values()],
    raw(name: string, input: Args) {
      const validator = checks.get(name)
      if (!validator || ['page', 'revision', 'op'].some(k => Object.hasOwn(input, k))) return false
      if (!validator.safeParse(input).success) fail('INVALID_ARGUMENT')
      return true
    },
  }
}
