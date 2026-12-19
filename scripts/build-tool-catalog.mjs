import { writeFile } from 'node:fs/promises'
import { Ajv2020 } from 'ajv/dist/2020.js'
import standalone from 'ajv/dist/standalone/index.js'
import { failureSchema, instructions, settingsSchema, tools, wire } from '../dist/tools.js'

// Discovery is independent of the browser, the native host and any paired profile.
await writeFile(
  new URL('../dist/tools.json', import.meta.url),
  JSON.stringify({ instructions, tools: wire, settingsSchema }) + '\n',
)

// Validate every definition at build time. A short-lived MCP server should
// never compile a new validator on the first call of each tool.
const ajv = new Ajv2020({ strict: false, strictNumbers: true, ownProperties: true, code: { source: true } })
for (const { name, inputSchema, outputSchema } of tools) {
  ajv.addSchema(inputSchema, 'input_' + name)
  ajv.addSchema(outputSchema, 'output_' + name)
}
ajv.addSchema(failureSchema, 'failure')
ajv.addSchema(settingsSchema, 'settings')
await writeFile(new URL('../dist/validators.cjs', import.meta.url), standalone(ajv))
