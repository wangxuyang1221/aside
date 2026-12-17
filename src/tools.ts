import { z } from 'zod'

const id = z.string().min(1).max(128)
const task = id.describe('Opaque handle from aside_begin')
const op = z
  .string()
  .regex(/^[a-zA-Z0-9_.:-]{1,100}$/)
  .describe('Unique action ID in this task. Use a new ID for each new action.')
const url = z.string().max(16384).refine(ordinary)
const color = z
  .enum(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'])
  .optional()
const name = z.string().trim().min(1).max(100).optional()
const disposition = z.enum(['result', 'temporary']).optional()
const window = z.int().nonnegative().optional()
const candidate = id.optional(),
  member = id.optional()
const write = { page: id, revision: id, op }
const target = { ...write, target: id }
const expect = z.strictObject({
  text: id.optional(),
  role: id.optional(),
  host: id.optional(),
  path: id.optional(),
  url: z.string().max(16384).optional(),
})
function tool(description: string, fields: z.ZodRawShape, readOnlyHint = false) {
  const schema = z.strictObject(fields)
  return { description, schema, readOnlyHint }
}

const definitions = {
  aside_status: tool(
    'Check version, paired profiles, connection and task state.',
    { task: task.optional() },
    true,
  ),
  aside_find: tool(
    'List all tabs, windows and groups in all connected Chrome profiles. Pass v=2. Repeat with next as cursor until null. No sharing needed.',
    {
      v: z.literal(2),
      query: z.string().max(512).optional(),
      cursor: id.optional(),
      limit: z.int().min(1).max(200).optional(),
    },
    true,
  ),
  aside_read: tool(
    'Read a listed document without activating it or obtaining action references. Works on the foreground page.',
    { candidate: id, cursor: id.optional() },
    true,
  ),
  aside_begin: tool(
    'Start a task. Defaults to daily Chrome. Supply a name for a native group. Only use isolated when expressly requested.',
    {
      name,
      color,
      profile: id.optional(),
      window,
      sessionKind: z.enum(['normal', 'incognito']).optional(),
      mode: z.enum(['attached', 'isolated']).optional(),
    },
  ),
  aside_group: tool(
    'Add a candidate or member, remove a member without closing, or update task group name and color. Layout alone does not attach a debugger.',
    { task, op, action: z.enum(['add', 'remove', 'update']), candidate, member, name, color },
  ),
  aside_claim: tool(
    'Borrow an existing tab via its candidate or upgrade a layout member. Do not take over a page in use.',
    { task, op, candidate, member },
  ),
  aside_open: tool(
    'Open a NEW background tab in the task profile. No prior find or claim needed. Daily tabs are kept by default. Mark only disposable tabs temporary.',
    { task, op, url, window, disposition },
  ),
  aside_keep: tool(
    'Keep a new page or seal the current group for delivery. Use includeBorrowed only to leave existing tabs in the group.',
    { task, op, scope: z.enum(['page', 'group']), member, includeBorrowed: z.boolean().optional() },
  ),
  aside_receipt: tool(
    'Look up an action without replaying it. Unknown outcomes must not be retried.',
    { task, op },
    true,
  ),
  aside_release: tool('Release one member, restoring borrowed tabs and preserving results.', {
    task,
    op,
    member: id,
  }),
  aside_finish: tool('Finish this task only. Inspect returned page dispositions and retained tabs.', {
    task,
    op,
  }),
  browser_snapshot: tool(
    'Read the current page tree. Use revision and one target for one action.',
    { page: id },
    true,
  ),
  browser_wait: tool(
    'Wait for all supplied conditions on this page. Returns a fresh snapshot. Timeout is in milliseconds.',
    { page: id, expect, timeout: z.int().min(1).max(30000).optional() },
    true,
  ),
  browser_click: tool(
    'Click a fresh target using Playwright. Prefer browser_follow for ordinary links. On FOCUS_RISK stop and check the tab list for a popup.',
    target,
  ),
  browser_type: tool('Fill a field using a fresh target.', { ...target, text: z.string().max(65536) }),
  browser_hover: tool('Hover over a fresh target to reveal controls.', target),
  browser_navigate: tool('Navigate this page to a specific HTTP(S) URL.', { ...write, url }),
  browser_follow: tool('Follow a plain link on this page or in a new background tab.', {
    ...target,
    where: z.enum(['current', 'new']),
    disposition,
  }),
}
export const tools = Object.entries(definitions).map(([name, { description, schema, readOnlyHint }]) => ({
  name,
  description,
  annotations: { readOnlyHint },
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
}))
export function fail(code: string): never {
  throw new Error(code)
}
export function ordinary(value: string) {
  if (!URL.canParse(value)) return false
  const u = new URL(value)
  return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password
}
export type Args = Record<string, any>
export function parse(name: string, args: Args = {}): Args {
  if (!Object.hasOwn(definitions, name)) fail('DENIED')
  if (
    (name === 'aside_find' && args.v !== 2) ||
    (['aside_open', 'aside_claim', 'aside_release', 'aside_finish'].includes(name) && !args.task)
  )
    fail('UPGRADE_REQUIRED')
  const result = definitions[name as keyof typeof definitions].schema.safeParse(args)
  if (!result.success) fail('INVALID_ARGUMENT')
  const a = result.data
  if ((name === 'aside_claim' || a.action === 'add') && !!a.candidate === !!a.member)
    fail('INVALID_ARGUMENT')
  if ((a.scope === 'page' || a.action === 'remove') && !a.member) fail('INVALID_ARGUMENT')
  if (a.expect && !Object.keys(a.expect).length) fail('INVALID_ARGUMENT')
  return a
}
