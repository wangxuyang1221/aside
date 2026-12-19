// Declarative 0.6.0-alpha contract for all 48 Aside tools.
// Drives MCP discovery, strict JSON Schema 2020-12 validation, and TypeScript types.

export type SchemaObject = Record<string, unknown>

export type Pack =
  | 'core'
  | 'manage'
  | 'interact'
  | 'diagnose'
  | 'script'
  | 'files'
  | 'trusted'
  | 'pdf'
  | 'test'
  | 'config'
  | 'storage'
  | 'network'
  | 'debug'
  | 'research'

export type StandardPack = 'core' | 'manage' | 'interact' | 'diagnose' | 'script' | 'files'
export type OptionalPack = 'pdf' | 'test' | 'config' | 'storage' | 'network' | 'debug'
export type EnablePack = Exclude<Pack, 'core' | 'trusted' | 'research'>
export type ActionKind = 'read' | 'root' | 'page' | 'stop'
export type Effect = 'none' | 'partial' | 'unknown' | 'done'
export type Recovery =
  | 'fix'
  | 'inspect'
  | 'status'
  | 'outcome'
  | 'allow'
  | 'choose'
  | 'wait'
  | 'reconcile'
  | 'stop'
  | 'review'
  | 'handoff'
  | 'answer'
  | 'export'
export type Needs = 'inspect' | 'answer' | 'status' | 'reconcile' | 'handoff'
export type OperationState = 'queued' | 'sent' | 'pending' | 'settled' | 'expired'

export const toolNames = [
  'tabs',
  'read',
  'open',
  'attach',
  'inspect',
  'wait',
  'click',
  'fill',
  'press',
  'go',
  'screenshot',
  'answer',
  'status',
  'outcome',
  'review',
  'stop',
  'finish',
  'show',
  'begin',
  'group',
  'deliver',
  'release',
  'close',
  'pointer',
  'drop',
  'emulate',
  'export_file',
  'download',
  'logs',
  'request',
  'evaluate',
  'run_local',
  'pdf',
  'verify',
  'config',
  'storage',
  'set_storage',
  'cookies',
  'set_cookies',
  'state',
  'route',
  'routes',
  'unroute',
  'offline',
  'trace',
  'video',
  'debug',
  'record',
] as const

export type Name = (typeof toolNames)[number]

export type ToolAnnotations = {
  readOnlyHint: boolean
  destructiveHint: boolean
  openWorldHint: boolean
}

export type ToolDefinition = {
  name: Name
  description: string
  inputSchema: SchemaObject
  outputSchema: SchemaObject
  annotations: ToolAnnotations
}

export type ToolEntry = {
  tool: ToolDefinition
  pack: Pack
  authority: string
  action: ActionKind
  example: Record<string, unknown>
}

export type Command<N extends Name = Name> = {
  name: N
  args: Record<string, unknown>
}

export type PromptInfo = {
  id: string
  kind: 'dialog' | 'chooser'
  type?: 'alert' | 'confirm' | 'prompt' | 'beforeunload'
  message?: string
  defaultValue?: string
  multiple?: boolean
}

export type EventInfo = {
  seq: number
  kind:
    | 'navigation'
    | 'dialog'
    | 'chooser'
    | 'download'
    | 'popup'
    | 'blocked'
    | 'closed'
    | 'detached'
    | 'crash'
    | 'human'
    | 'request'
    | 'redirect'
  prompt?: PromptInfo
  tab?: string
  download?: string
  url?: string
  receipt?: string
  state?: string
}

export type NodeInfo = {
  childFrame?: string
  role: string
  depth?: number
  frame?: string
  name?: string
  text?: string
  ref?: string
  href?: string
  link?: string
  replaceRef?: string
  box?: { x: number; y: number; w: number; h: number }
  value?: string
  match?: boolean
  states?: string[]
  grantMatch?: boolean
  selector?: string
}

export type FocusInfo = {
  frame: string
  role: string
  receiver: string
  ref?: string
  editable?: boolean
  name?: string
}

export type ArtifactInfo = {
  artifact: string
  bytes: number
  mime: string
  sha256?: string
  file?: string
  uri?: string
  expiresAt?: number
}

export type ReportPage = {
  item: string
  retained: boolean
  tabId?: number
  window?: number
  group?: number
  reason?: string
  disposition?: string
  detached?: boolean
}

export type UnmanagedTab = {
  tabId: number
  window: number
  group: number
}

export type Report = {
  pages: ReportPage[]
  delivered?: boolean
  unmanaged?: UnmanagedTab[]
  pending?: string[]
}

export type AppendBatch = {
  verified: boolean
  results: Array<{ state: 'completed' | 'failed' | 'unknown'; tabId?: number; code?: string }>
  window?: number
  groupId?: number
  unmanagedCount?: number
}

export type OperationEntry = {
  batch?: AppendBatch
  key: string
  receipt: string
  tool: Name | string
  state: OperationState
  effect: Effect
  task?: string
  item?: string
  page?: string
  completed?: number
  failedIndex?: number
  uncertainIndex?: number
  total?: number
  pending?: PromptInfo
  events?: EventInfo[]
  after?: string
  needs?: Needs
  title?: string
  url?: string
  document?: string
  profile?: string
  stage?: string
  code?: string
  next?: Recovery
  report?: Report
  artifact?: ArtifactInfo
  scope?: string
  expiresAt?: number
}

export type FailureShape = {
  batch?: AppendBatch
  ok: false
  code: string
  stage: string
  effect: Effect
  next: Recovery
  key?: string
  receipt?: string
  task?: string
  item?: string
  page?: string
  completed?: number
  failedIndex?: number
  uncertainIndex?: number
  total?: number
  pending?: PromptInfo
  events?: EventInfo[]
  after?: string
  needs?: Needs
  title?: string
  url?: string
  document?: string
  review?: string
  candidates?: NodeInfo[]
  report?: Report
  artifact?: ArtifactInfo
  reason?: string
  required?: string
  retryAfterMs?: number
  gaps?: string[]
}

export type PresetConfig = {
  name: string
  enginePath?: string
  viewport?: { width: number; height: number }
  dpr?: number
  locale?: string
  timezone?: string
  userAgent?: string
  device?: string
  mobile?: boolean
  touch?: boolean
  serviceWorkers?: 'block' | 'allow'
  proxyAlias?: string
  storageFile?: string
  grants?: Array<{ origin: string; permissions: string[] }>
  sandbox?: true
}

export type SettingsV6 = {
  version: 6
  preset?: 'minimal' | 'standard'
  enable?: EnablePack[]
  mode?: 'daily' | 'isolated'
  actionMs?: number
  waitMs?: number
  navigationMs?: number
  idleMs?: number
  outputBytes?: number
  cacheBytes?: number
  images?: 'auto' | 'omit' | 'include'
  testId?: string
  consoleLevel?: 'debug' | 'info' | 'warning' | 'error'
  redact?: string[]
  allowOrigins?: string[]
  denyOrigins?: string[]
  isolation?: 'shared' | 'fresh'
  presets?: PresetConfig[]
}

export type DiscoverConfig = {
  preset?: 'minimal' | 'standard'
  enable?: readonly string[]
}

export type DiscoverGrants = {
  dedicatedHost?: boolean
  unavailable?: readonly string[]
}

// --- JSON Schema 2020-12 builders ---

const c = (val: unknown): SchemaObject => ({ const: val })
const e = (...values: unknown[]): SchemaObject => ({ enum: values })
const one = (...oneOf: SchemaObject[]): SchemaObject => ({ oneOf })

const o = (fields: Record<string, SchemaObject>, rules: SchemaObject = {}): SchemaObject => {
  const properties: Record<string, SchemaObject> = {}
  const required: string[] = []
  for (const [field, schema] of Object.entries(fields)) {
    const name = field.replace(/\?$/, '')
    if (!schema || properties[name]) throw new Error('Invalid property ' + field)
    properties[name] = schema
    if (name === field) required.push(name)
  }
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
    ...rules,
  }
}

const union = (...variants: Array<SchemaObject | Record<string, SchemaObject>>): SchemaObject => ({
  type: 'object',
  oneOf: variants.map((f) => (f.type === 'object' ? (f as SchemaObject) : o(f as Record<string, SchemaObject>))),
})

const arr = (items: SchemaObject, maxItems = 4096, minItems = 0): SchemaObject => ({
  type: 'array',
  items,
  maxItems,
  minItems,
})

const i = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER): SchemaObject => ({
  type: 'integer',
  minimum,
  maximum,
})

const s: SchemaObject = { type: 'string' }
const b: SchemaObject = { type: 'boolean' }
const n: SchemaObject = { type: 'number' }
const nil = c(null)
const uint = i()
const piece: SchemaObject = { ...s, maxLength: 65536 }
const id: SchemaObject = { ...s, minLength: 1, maxLength: 256 }
const key: SchemaObject = { ...id, pattern: '^[a-zA-Z0-9_.:-]{1,100}$' }
const file: SchemaObject = { ...s, minLength: 1, maxLength: 4096 }
const url: SchemaObject = { ...s, pattern: '^[Hh][Tt][Tt][Pp][Ss]?://[^\\s]+$', maxLength: 16384 }
const ref: SchemaObject = { $ref: '#/$defs/target' }
const defs = (schema: SchemaObject, $defs: Record<string, SchemaObject>): SchemaObject => ({ ...schema, $defs })
const duration = i(1, 30000)
const timeout = { 'timeoutMs?': duration }
const cursor = { 'cursor?': id }
const limit = { 'limit?': i(1, 200) }
const names: SchemaObject = { ...arr(id, 64, 1), uniqueItems: true }
const modes = e('daily', 'isolated')
const color = e('grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange')
const optFrame = { 'frame?': id }
const nodeTarget = one(
  file,
  o({ ref: id }),
  o({ css: file, ...optFrame, 'hint?': id }),
  o({ role: id, 'name?': s, ...optFrame }),
  o({ text: file, ...optFrame }),
  o({ label: file, ...optFrame }),
  o({ testId: id, ...optFrame }),
)
const positive: SchemaObject = { ...n, exclusiveMinimum: 0 }
const nonnegative: SchemaObject = { ...n, minimum: 0 }
const rect = o({ x: nonnegative, y: nonnegative, w: positive, h: positive })
const point = o({ image: id, x: uint, y: uint, 'region?': rect })
const anyTarget = one(...(nodeTarget.oneOf as SchemaObject[]), point)
const size = o({ width: i(1, 16384), height: i(1, 16384) })
const scope = { page: id }
const root = { key }
const write = { key, page: id }
const task = { key, task: id }
const member = { ...task, item: id }
const grant = o({ grant: id })
const destination = one(url, grant)
const coverage = arr(o({ profile: id, online: b, 'incognito?': b, 'unstable?': b, 'reason?': s }))
const lease = {
  task: id,
  item: id,
  mode: modes,
  'context?': id,
  'tabId?': uint,
  'group?': i(-1),
  'window?': uint,
  'placement?': s,
  'reason?': s,
}
const meta = { 'title?': s, 'url?': s, 'document?': id }
const prompt = o({
  id,
  kind: e('dialog', 'chooser'),
  'type?': e('alert', 'confirm', 'prompt', 'beforeunload'),
  'message?': s,
  'defaultValue?': s,
  'multiple?': b,
})
const event = o({
  seq: uint,
  kind: e(
    'navigation',
    'dialog',
    'chooser',
    'download',
    'popup',
    'blocked',
    'closed',
    'detached',
    'crash',
    'human',
    'request',
    'redirect',
  ),
  'prompt?': prompt,
  'tab?': id,
  'download?': id,
  'url?': s,
  'receipt?': id,
  'state?': s,
})
const actionEvents = {
  'pending?': prompt,
  'events?': arr(event, 64),
  'after?': id,
  'needs?': e('inspect', 'answer', 'status', 'reconcile', 'handoff'),
  ...meta,
}
const node = o({
  'childFrame?': id,
  role: id,
  'depth?': uint,
  'frame?': id,
  'name?': s,
  'text?': s,
  'ref?': id,
  'href?': s,
  'link?': id,
  'replaceRef?': id,
  'box?': o({ x: n, y: n, w: nonnegative, h: nonnegative }),
  'value?': s,
  'match?': b,
  'states?': arr(s),
  'grantMatch?': b,
  'selector?': s,
})
const focus = o({ frame: id, role: s, receiver: s, 'ref?': id, 'editable?': b, 'name?': s })
const artifact = o({
  artifact: id,
  bytes: uint,
  mime: id,
  'sha256?': { ...s, pattern: '^[a-f0-9]{64}$' },
  'file?': s,
  'uri?': s,
  'expiresAt?': uint,
})
const resultPages = arr(
  o({
    item: id,
    retained: b,
    'tabId?': uint,
    'window?': uint,
    'group?': i(-1),
    'reason?': s,
    'disposition?': s,
    'detached?': b,
  }),
)
const unmanaged = arr(o({ tabId: uint, window: uint, group: i(-1) }))
const report = o({ pages: resultPages, 'delivered?': b, 'unmanaged?': unmanaged, 'pending?': arr(id) })
const payload = { 'more?': id, 'gaps?': arr(s), 'artifact?': artifact }
const receipt = { key, receipt: id, effect: c('done'), 'replayed?': b }
const applied = { ...receipt, page: id, ...actionEvents }
const held = { 'task?': id, 'item?': id, 'page?': id }
const prefix = { 'completed?': uint, 'failedIndex?': uint, 'uncertainIndex?': uint, 'total?': uint }
const effect = e('none', 'partial', 'unknown', 'done')
const recovery = e(
  'fix',
  'inspect',
  'status',
  'outcome',
  'allow',
  'choose',
  'wait',
  'reconcile',
  'stop',
  'review',
  'handoff',
  'answer',
  'export',
)
const appendBatch = o({
  verified: b,
  results: arr(o({ state: e('completed', 'failed', 'unknown'), 'tabId?': uint, 'code?': { ...id, maxLength: 32 } }), 16, 1),
  'window?': uint,
  'groupId?': uint,
  'unmanagedCount?': uint,
})
export const failureSchema = o({
  'batch?': appendBatch,
  ok: c(false),
  code: id,
  stage: id,
  effect,
  next: recovery,
  'key?': key,
  'receipt?': id,
  ...held,
  ...prefix,
  ...actionEvents,
  'review?': id,
  'candidates?': arr(node, 5),
  'report?': report,
  'artifact?': artifact,
  'reason?': s,
  'required?': id,
  'retryAfterMs?': uint,
  'gaps?': arr(s),
})
const entry = o({
  'batch?': appendBatch,
  key,
  receipt: id,
  tool: id,
  state: e('queued', 'sent', 'pending', 'settled', 'expired'),
  effect,
  ...held,
  ...prefix,
  ...actionEvents,
  'profile?': id,
  'stage?': id,
  'code?': id,
  'next?': recovery,
  'report?': report,
  'artifact?': artifact,
  'scope?': id,
  'expiresAt?': uint,
})
const start = { ...applied, ...lease, recovery: e('connection', 'durable'), 'expiresAt?': uint }
const filter = o({ query: file, 'regex?': b, ...limit, 'neighbors?': i(0, 10) })
const groupName: SchemaObject = { ...s, maxLength: 100 }
const placement = union(
  { existing: id },
  o({ 'name?': groupName, 'color?': color }, { minProperties: 1 }),
  { none: c(true) },
)
const daily = { 'profile?': id, 'window?': uint, 'group?': placement }
const isolate = { 'preset?': id, 'context?': union({ fresh: c(true) }, { same: id }, { name: id }) }
const life = { 'keep?': e('temporary', 'result') }
const groupInfo = o({ ref: id, profile: id, id: uint, window: uint, title: s, color, collapsed: b, 'shared?': b })
const tab = o({
  profile: id,
  tabId: uint,
  'tab?': id,
  window: uint,
  index: uint,
  group: i(-1),
  title: s,
  url: s,
  'pendingUrl?': s,
  active: b,
  incognito: b,
  pinned: b,
  discarded: b,
  'frozen?': b,
  status: s,
  'opener?': uint,
  'split?': i(-1),
  read: b,
  control: b,
  layout: b,
  'reason?': s,
  'owner?': o({ id, own: b, access: e('control', 'layout', 'pending'), 'name?': s }),
})

const rows: ToolEntry[] = []

function define(
  pack: Pack,
  name: Name,
  description: string,
  input: SchemaObject | Record<string, SchemaObject>,
  outputs: Record<string, SchemaObject> | Array<Record<string, SchemaObject>>,
  example: Record<string, unknown>,
  authority: string,
  action: ActionKind,
) {
  const inputSchema = input.type === 'object' ? (input as SchemaObject) : o(input as Record<string, SchemaObject>)
  const success = (Array.isArray(outputs) ? outputs : [outputs]).map((fields) => o({ ok: c(true), ...fields }))
  const outputSchema = union(...success, failureSchema)
  const annotations: ToolAnnotations = {
    readOnlyHint: action === 'read',
    destructiveHint: action !== 'read' && action !== 'stop',
    openWorldHint: true,
  }
  const tool: ToolDefinition = { name, description, inputSchema, outputSchema, annotations }
  rows.push({ tool, pack, authority, action, example })
}

const W: Pack = 'core'
const T: Pack = 'manage'
const A: Pack = 'interact'
const G: Pack = 'diagnose'
const J: Pack = 'script'
const F: Pack = 'files'
const X: Pack = 'debug'
const Z: Pack = 'research'

const w = { page: 'P', key: 'order.1' }
const p = { page: 'P' }
const k = { key: 'work.1' }
const t = { ...k, task: 'T' }
const u = { ...t, item: 'M' }

// 1-18: core
define(
  W,
  'tabs',
  'List paired Chrome tabs, windows and native groups. Check coverage before using current.',
  union({ 'query?': s, 'profile?': id, ...limit }, { cursor: id }),
  {
    scan: id,
    counts: o({ tabs: uint, windows: uint, groups: uint, matched: uint }),
    coverage,
    'current?': id,
    windows: arr(o({ profile: id, id: uint, focused: b, lastFocused: b, state: s, type: s, incognito: b })),
    groups: arr(groupInfo),
    tabs: arr(tab),
    ...payload,
  },
  {},
  'D',
  'read',
)

define(
  W,
  'read',
  'Read main-document text without taking control. Use inspect for a controlled page.',
  { tab: id, ...cursor },
  { tab: id, document: id, text: s, signals: arr(s), ...payload },
  { tab: 'C' },
  'D',
  'read',
)

const baseOpen = { key, 'url?': one(...(destination.oneOf as SchemaObject[]), o({ link: id })) }
define(
  W,
  'open',
  'Open a new page, daily by default. Use mode isolated for a separate browser. Save key first.',
  union(
    { ...baseOpen, 'mode?': c('daily'), ...daily, ...life },
    { ...baseOpen, mode: c('isolated'), 'task?': id, ...isolate },
    { ...baseOpen, task: id, 'window?': uint, ...life },
  ),
  start,
  { ...k, mode: 'isolated', url: 'https://example.org/' },
  'B [+G]',
  'root',
)

define(
  W,
  'attach',
  'Control an existing tab or adopt a popup in its task. It is never reloaded on purpose.',
  { key, tab: id, 'task?': id, 'requireCurrent?': b },
  start,
  { ...k, tab: 'C' },
  'B',
  'root',
)

const snap = {
  'fragments?': arr(o({
    part: e('node', 'link', 'insert', 'frame', 'focus', 'title', 'url'),
    index: uint, offset: uint, data: { ...s, minLength: 1 }, last: b,
  }), 1, 1),
  'frameGaps?': arr(o({
    code: e('FRAME_UNAVAILABLE', 'CROSS_ORIGIN_FRAME'),
    reason: e('detached', 'probe_failed', 'owner_missing', 'child_missing', 'subframe_omitted'),
    'frame?': id, 'parent?': id, 'ref?': id,
  }, { anyOf: [{ required: ['frame'] }, { required: ['parent'] }] }), 4096, 1),
  page: id,
  version: id,
  ...meta,
  ...payload,
  'signals?': arr(s),
  'focus?': focus,
  'frames?': arr(o({ id, 'parent?': id, 'document?': id, 'origin?': s, accessible: b })),
  'events?': arr(event, 64),
  'after?': id,
}
const content = { page: id, 'cache?': b }
const treeTest = union({ text: file }, { gone: file }, { role: id }, { host: id }, { path: file }, { url: file })
const sampled = o({ conditions: arr(treeTest, 64, 1), 'match?': e('all', 'any'), ...timeout })
const tree = {
  'kind?': c('tree'),
  'when?': sampled,
  'target?': ref,
  'depth?': i(0, 512),
  'boxes?': b,
  'values?': b,
  'find?': filter,
}
define(
  W,
  'inspect',
  'Inspect tree, text, links, exists or diff. Follow more with the same page. Join fragments by offset. Check childFrame and frameGaps.',
  defs(
    union(
      { ...content, ...tree },
      { ...content, kind: e('text', 'links'), 'target?': ref },
      { page: id, kind: c('exists'), target: ref },
      { ...content, kind: c('diff'), base: id },
      { page: id, cursor: id },
    ),
    { target: nodeTarget },
  ),
  [
    { ...snap, kind: c('tree'), nodes: arr(node), 'total?': uint },
    { ...snap, kind: c('text'), text: s },
    { ...snap, kind: c('links'), links: arr(o({ text: s, link: id, 'href?': s, 'ref?': id })) },
    { ...snap, kind: c('exists'), exists: b },
    { ...snap, kind: c('diff'), base: id, changes: arr(o({ index: uint, remove: uint, insert: arr(node) })) },
  ],
  { ...p, find: { query: 'Invoice', limit: 3 } },
  'B [+V]',
  'read',
)

const term = union(
  { text: file, 'state?': e('visible', 'hidden', 'absent'), 'match?': e('first', 'any', 'unique') },
  { target: nodeTarget, state: e('attached', 'detached', 'visible', 'hidden', 'enabled', 'editable') },
  { role: id },
  { url: file },
  { path: file },
  { host: id },
  { load: e('domcontentloaded', 'load') },
  { event: e('dialog', 'popup', 'chooser', 'download', 'navigation'), after: id },
)
const condition: SchemaObject = { $ref: '#/$defs/condition' }
define(
  W,
  'wait',
  'Wait for visible text, a delay, or all (optionally any) conditions. Times in milliseconds. Returns matching indexes.',
  defs(
    union(
      { ...scope, text: file, ...timeout },
      { ...scope, conditions: arr(condition, 8, 1), 'match?': e('all', 'any'), ...timeout },
      { ...scope, delayMs: duration },
    ),
    { condition: term },
  ),
  { page: id, matched: arr(uint, 8), elapsedMs: uint, ...actionEvents },
  { ...p, text: 'Saved', timeoutMs: 3000 },
  'B',
  'read',
)

const buttons = e('left', 'middle', 'right')
const mods: SchemaObject = { ...arr(e('Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'), 5), uniqueItems: true }
const aim: SchemaObject = { $ref: '#/$defs/aim' }

define(
  W,
  'click',
  'Click a unique target once. A string is CSS, use {ref} for an observed node. Use the returned page next.',
  { ...write, target: anyTarget, 'button?': buttons, 'count?': i(1, 3), 'modifiers?': mods, 'delayMs?': i(0, 1000), ...timeout },
  applied,
  { ...w, target: '#send' },
  'B',
  'page',
)

const selection = arr(one(s, o({ value: s }), o({ label: s }), o({ index: uint })), 256)
const value = one(
  piece,
  o(
    { grant: id, 'typing?': b, 'clearFirst?': b },
    { if: { required: ['clearFirst'] }, then: { required: ['typing'], properties: { typing: c(true) } } },
  ),
  o({ checked: b }),
  o({ slider: n }),
  o({ select: selection }),
  o({ type: piece, 'clearFirst?': b, 'delayMs?': i(0, 1000) }),
)
const controlDefs = { target: nodeTarget, value }
const field = { target: ref, value: { $ref: '#/$defs/value' }, 'replaceRef?': id, 'submit?': b }
define(
  W,
  'fill',
  'Fill known values directly, including passwords and codes. Use grant for host-held values. Preserve drafts. Check completed.',
  defs(union({ ...write, ...field, ...timeout }, { ...write, fields: arr(o(field), 32, 1), ...timeout }), controlDefs),
  { ...applied, completed: uint },
  { ...w, target: '#q', value: 'pear' },
  'B [+G]',
  'page',
)

define(
  W,
  'press',
  'Send a chord or known text to verified focus, including sensitive fields. Protect user drafts.',
  union({ ...write, chord: id }, { ...write, text: file, 'enter?': b }),
  applied,
  { ...w, chord: 'Enter' },
  'B',
  'page',
)

const to = one(
  ...(destination.oneOf as SchemaObject[]),
  e('back', 'forward', 'reload'),
  o({ link: nodeTarget, 'where?': c('current') }),
  o({ link: nodeTarget, where: c('new'), ...life }),
)
define(
  W,
  'go',
  'Navigate a page to an HTTP(S) URL, history direction, reload or a checked link.',
  { ...write, to, 'waitUntil?': e('commit', 'domcontentloaded', 'load'), ...timeout },
  { ...applied, 'moved?': b, 'httpStatus?': uint, 'opened?': o({ ...lease, page: id }) },
  { ...w, to: 'reload' },
  'B [+G]',
  'page',
)

const picture = {
  ...write,
  'area?': one(e('viewport', 'full'), o({ clip: rect }), o({ target: nodeTarget })),
  'scale?': e('css', 'device'),
  'omitBackground?': b,
  'grid?': i(20, 400),
  'after?': o({ receipt: id, 'region?': rect, 'ms?': duration }),
  'inline?': b,
}
define(
  W,
  'screenshot',
  'Capture a masked screenshot. Clip uses viewport CSS pixels. after.region uses baseline image pixels. Fix invalid bounds with the same page and a new key.',
  o(
    { ...picture, 'format?': e('png', 'jpeg', 'webp'), 'quality?': i(1, 100) },
    { if: { required: ['quality'] }, then: { required: ['format'], properties: { format: e('jpeg', 'webp') } } },
  ),
  { ...applied, image: id, width: uint, height: uint, pointable: b, 'focus?': focus, 'change?': e('none', 'changing', 'settled'), artifact },
  { ...w, area: { target: '#card' } },
  'B',
  'page',
)

const answer = union(
  { accept: c(true), 'text?': s },
  { accept: c(false) },
  { files: arr(file, 32, 1) },
  { cancel: c(true) },
  { clear: c(true) },
)
define(
  W,
  'answer',
  'Answer one pending dialog or file chooser by its actual prompt ID. Cancel keeps the prior files.',
  { ...write, prompt: id, answer },
  applied,
  { ...w, prompt: 'Q', answer: { accept: true, text: 'blue' } },
  'B [+F]',
  'page',
)

const mem = o({
  item: id,
  access: e('control', 'layout', 'popup', 'lost'),
  'source?': s,
  'page?': id,
  'inspectPage?': id,
  'tab?': id,
  'tabId?': uint,
  'window?': uint,
  'group?': i(-1),
  'active?': b,
  'reason?': s,
  'placement?': s,
  'originKey?': key,
  'opener?': id,
  'context?': id,
  'mode?': modes,
  'pending?': prompt,
  'proof?': id,
  'review?': id,
  ...meta,
})
const gateway = {
  protocol: uint,
  coverage,
  tasks: arr(id),
  'preferred?': id,
  'install?': s,
  recovery: e('connection', 'durable'),
}
const details = {
  ...gateway,
  task: id,
  members: arr(mem),
  phase: e('ready', 'paused', 'review', 'stopping', 'finished', 'sealed', 'lost'),
  'sealed?': b,
  'released?': report,
  'events?': arr(event, 128),
  'after?': id,
  'history?': arr(entry, 64),
  ...payload,
}
define(
  W,
  'status',
  'Check tasks, prompts and members. Use inspectPage for read-only reconciliation. Request fresh proof before closing.',
  union(
    {},
    { task: id },
    { key, ...cursor },
    { task: id, after: id, 'waitMs?': duration },
    { task: id, from: key, 'opener?': id, 'waitMs?': duration },
    { task: id, proofFor: id },
    { task: id, cursor: id },
  ),
  [
    { kind: c('summary'), ...gateway },
    { kind: c('task'), ...details },
    { kind: c('history'), ...gateway, history: arr(entry, 64), ...payload },
  ],
  { task: 'T' },
  'D',
  'read',
)

const expected = o({ tool: id, args: { type: 'object', additionalProperties: true } })
define(
  W,
  'outcome',
  'Look up an operation by key or receipt. Supply the entire original call as expect to check ownership. Never retry unknown.',
  union({ key, 'expect?': expected }, { receipt: id, 'expect?': expected }),
  { operation: entry, match: e('unchecked', 'same', 'different') },
  { key: 'order.1', expect: { tool: 'click', args: { ...w, target: '#send' } } },
  'D',
  'read',
)

define(
  W,
  'review',
  'After human return and inspection, acknowledge this conflict. Cannot unlock uncertain operations.',
  { ...member, review: id },
  { ...applied, task: id, item: id },
  { ...u, review: 'R' },
  'B',
  'root',
)

define(
  W,
  'stop',
  'Fence an entire task or one member immediately. Independent of ordinary write ordering.',
  { task: id, 'item?': id },
  { receipt: id, effect: c('done'), report },
  { task: 'T' },
  'D',
  'stop',
)

define(
  W,
  'finish',
  'Release a task. Verify sealed deliveries, retain results and return borrowed tabs.',
  task,
  { ...receipt, report },
  t,
  'B',
  'root',
)

define(
  W,
  'show',
  'Show the specified tab and focus its window once, only on explicit request.',
  { ...root, tab: id },
  { ...receipt, shown: b, active: b, focused: b, tabId: uint, window: uint, state: s, at: uint, 'reason?': s },
  { ...k, tab: 'C' },
  'U',
  'root',
)

// 19-23: manage
define(
  T,
  'begin',
  'Create an empty task when layout or a preset is needed before opening pages.',
  union(
    { key, 'mode?': c('daily'), ...daily },
    { key, mode: c('incognito'), 'profile?': id, 'window?': uint, 'group?': union(...(placement.oneOf as SchemaObject[]).slice(0, 2)) },
    { key, mode: c('isolated'), 'preset?': id },
  ),
  { ...receipt, task: id, mode: e('daily', 'isolated', 'incognito'), 'profile?': id },
  { ...k, group: { existing: 'G' } },
  'B',
  'root',
)

define(
  T,
  'group',
  'Permanently append tab tickets in order to an existing native group in one call. Or manage a task with change.',
  union(
    {
      ...task,
      change: union(
        { add: id, 'moveWindow?': b, 'permanent?': b, 'name?': groupName, 'color?': color },
        { remove: id },
        { update: o({ 'name?': groupName, 'color?': color }, { minProperties: 1 }) },
        { keep: id },
      ),
    },
    { key, existing: id, append: { ...arr(id, 16, 1), uniqueItems: true }, 'moveWindow?': b, 'permanent?': b },
  ),
  [{
    ...receipt,
    'tab?': id,
    'item?': id,
    'group?': groupInfo,
    'groups?': arr(groupInfo),
    'name?': groupName,
    'color?': color,
    'window?': uint,
    'tabId?': uint,
    'removedWindow?': uint,
    'removedGroup?': i(-1),
    'reason?': s,
    'placement?': s,
    'disposition?': s,
  }, { ...receipt, task: id, batch: appendBatch }],
  { ...k, existing: 'G', append: ['A', 'B'] },
  'L',
  'root',
)

define(
  T,
  'deliver',
  'Seal exactly these managed result items against the live native group. No editing after sealing.',
  { ...task, expected: names, 'includeBorrowed?': b },
  { ...receipt, members: names, unmanaged, groups: arr(uint), sealed: c(true) },
  { ...t, expected: ['A', 'B'] },
  'L',
  'root',
)

define(
  T,
  'release',
  'Return a controlled member without destroying a daily tab.',
  member,
  { ...receipt, report },
  u,
  'B',
  'root',
)

define(
  T,
  'close',
  'Close exactly one member with a fresh identity proof.',
  { ...member, proof: id },
  { ...receipt, report },
  { ...u, proof: 'CP' },
  'B [+U]',
  'root',
)

// 24-26: interact
const sequence = arr(union({ move: point }, { down: buttons }, { up: buttons }, { pause: i(0, 500) }), 128, 1)
define(
  A,
  'pointer',
  'Hover, drag, wheel or send one balanced mouse path. For a plain click use click.',
  defs(
    o({
      ...write,
      gesture: union(
        { hover: aim },
        { drag: aim, to: aim, 'steps?': i(1, 120) },
        { wheel: o({ dx: n, dy: n }), 'at?': aim },
        { path: sequence },
      ),
      ...timeout,
    }),
    { aim: anyTarget },
  ),
  applied,
  { ...w, gesture: { drag: '#from', to: '#to' } },
  'B',
  'page',
)

define(
  A,
  'drop',
  'Drop approved files or typed drag data onto a target.',
  o(
    { ...write, target: nodeTarget, 'files?': arr(file, 32, 1), 'data?': arr(o({ mime: id, value: piece }), 16, 1) },
    { minProperties: 4 },
  ),
  applied,
  { ...w, target: '#box', files: ['a.txt'] },
  'B [+F]',
  'page',
)

define(
  A,
  'emulate',
  'Set or reset page viewport and CSS media. Null resets the requested setting.',
  o(
    {
      ...write,
      'size?': one(size, nil),
      'colorScheme?': e('dark', 'light', null),
      'contrast?': e('more', 'no-preference', null),
      'media?': e('print', 'screen', null),
      'reducedMotion?': e('reduce', 'no-preference', null),
      'forcedColors?': e('active', 'none', null),
    },
    { minProperties: 3 },
  ),
  applied,
  { ...w, size: { width: 900, height: 700 } },
  'B',
  'page',
)

// 27-28: files
define(
  F,
  'export_file',
  'Publish a cached artifact to a new approved file without replaying its producer.',
  { key, artifact: id, 'path?': file, 'format?': e('original', 'aria-yaml') },
  { ...receipt, artifact },
  { ...k, artifact: 'A', path: 'invoice.png' },
  'F',
  'root',
)

define(
  F,
  'download',
  'Save a captured download to an approved root. A download event alone does not prove completion.',
  { ...task, download: id, 'path?': file, ...timeout },
  { ...receipt, artifact },
  { ...t, download: 'DL' },
  'B F [+Y]',
  'root',
)

// 29-30: diagnose
const row = o({
  id,
  seq: uint,
  kind: e('console', 'pageerror', 'request', 'response', 'failure', 'redirect', 'navigation', 'worker', 'download'),
  'url?': s,
  'text?': s,
  'status?': uint,
  'statusText?': s,
  'type?': s,
  'level?': s,
  'line?': uint,
  'column?': uint,
  'method?': s,
  'frame?': id,
  'at?': uint,
  'duration?': n,
  'reason?': s,
  'index?': uint,
  'request?': id,
  'serviceWorker?': b,
})
const opts = { page: id, 'history?': b, 'since?': id, 'waitMs?': duration, 'cache?': b }
define(
  G,
  'logs',
  'Query console, errors or network events. Pass since to follow the stream. Use request for a body.',
  union(
    { ...opts, kind: c('console'), 'level?': e('error', 'warning', 'info', 'debug') },
    { ...opts, kind: c('network'), 'static?': b, 'filter?': file },
    { page: id, cursor: id },
  ),
  { entries: arr(row), watermark: id, 'lost?': uint, ...payload },
  { ...p, kind: 'network', filter: '/facts' },
  'B',
  'read',
)

const headers = arr(o({ name: id, value: piece }), 512)
const part = o({ 'headers?': headers, 'body?': s, 'encoding?': e('text', 'base64'), 'size?': uint, 'redacted?': b })
const detail = {
  'part?': e('all', 'request-headers', 'response-headers', 'request-body', 'response-body'),
  'cache?': b,
}
define(
  G,
  'request',
  'Read one recorded request by stable ID or current list index. Does not fetch again.',
  union(
    { page: id, request: id, ...detail },
    { page: id, index: i(1), 'list?': id, ...detail },
    { page: id, cursor: id },
  ),
  { entry: row, 'request?': part, 'response?': part, ...payload },
  { ...p, index: 7, part: 'response-body' },
  'B [+V]',
  'read',
)

// 31: script
const src: SchemaObject = { ...s, minLength: 1, maxLength: 524288 }
const serial = { ...applied, format: e('json', 'string', 'inspect'), result: s, ...payload }
define(
  J,
  'evaluate',
  'Run a page function, optionally on an element. It can have side effects even when it throws.',
  { ...write, fn: src, 'target?': nodeTarget, 'format?': e('auto', 'json', 'string'), 'cache?': b, ...timeout },
  serial,
  { ...w, fn: '() => document.title' },
  'J',
  'page',
)

// 32: trusted
define(
  'trusted',
  'run_local',
  'Unsafe host code with real Playwright access. Only on a dedicated, explicitly trusted connection.',
  union({ ...write, code: src, 'cache?': b, ...timeout }, { ...write, file, 'cache?': b, ...timeout }),
  serial,
  { ...w, code: 'async page => page.title()' },
  'H [+F]',
  'page',
)

// 33: pdf
define(
  'pdf',
  'pdf',
  'Render a printable document to a PDF artifact. Printing may run page handlers.',
  { ...write, 'paper?': e('Letter', 'A4'), 'background?': b },
  { ...applied, artifact },
  { ...w, paper: 'A4' },
  'B [+V]',
  'page',
)

// 34: test
const verify = union(
  { visible: ref },
  { text: file },
  { list: ref, items: arr(s) },
  { target: ref, value: one(s, b) },
  { locator: ref },
)
define(
  'test',
  'verify',
  'Check a visible element, exact text, list, value or produce a locator. Inspect matched.',
  defs(o({ ...scope, check: verify, 'language?': e('js', 'python', 'java', 'csharp'), ...timeout }), { target: nodeTarget }),
  [
    { kind: c('check'), matched: b, 'actual?': arr(s), 'diff?': s, 'codeSample?': s },
    { kind: c('locator'), matched: c(true), locator: id, 'codeSample?': s },
  ],
  { ...p, check: { text: 'Saved' } },
  'B [+V]',
  'read',
)

// 35: config
const configObj = o({
  version: id,
  engine: id,
  mode: modes,
  actionMs: uint,
  navigationMs: uint,
  waitMs: uint,
  outputBytes: uint,
  idleMs: uint,
  packages: arr(id),
  grants: arr(id),
  'profile?': id,
  'preset?': id,
  'viewport?': size,
  'dpr?': n,
  'serviceWorkers?': e('allow', 'block'),
})
define(
  'config',
  'config',
  'Read effective settings and availability. Sensitive paths and grant values are excluded.',
  { 'task?': id },
  { settings: configObj, available: arr(id), unavailable: arr(o({ name: id, reason: s })) },
  {},
  'D',
  'read',
)

// 36-40: storage
const area = e('local', 'session')
const origin = { ...scope, area }
const co: Record<string, SchemaObject> = {
  'domain?': s,
  'path?': s,
  'secure?': b,
  'httpOnly?': b,
  'expires?': n,
  'sameSite?': e('Strict', 'Lax', 'None'),
  'partitionKey?': s,
}
const data: Record<string, SchemaObject> = { name: id, value: piece, ...co }

const cookieByURL: Record<string, SchemaObject> = { ...data, url }
delete cookieByURL['domain?']
delete cookieByURL['path?']
const cookieAttributes: Record<string, SchemaObject> = { ...co }
delete cookieAttributes['domain?']
delete cookieAttributes['path?']
const setCookie = union(cookieByURL, { ...cookieAttributes, name: id, value: piece, domain: id, path: file })

define(
  'storage',
  'storage',
  'Read local or session storage at the authorized top origin.',
  union({ ...origin, 'name?': s }, { ...scope, cursor: id }),
  { entries: arr(o({ name: s, 'value?': s, 'redacted?': b })), ...payload },
  { ...p, area: 'local' },
  'O',
  'read',
)

define(
  'storage',
  'set_storage',
  'Change a storage key or clear an authorized area. Local changes affect peers.',
  { ...write, area, change: union({ set: s, value: piece }, { remove: s }, { clear: c(true) }) },
  applied,
  { ...w, area: 'session', change: { set: 'theme', value: 'dark' } },
  'O!',
  'page',
)

define(
  'storage',
  'cookies',
  'List authorized cookies in an isolated context.',
  union({ ...scope, 'name?': id, 'urls?': arr(url, 64, 1), 'all?': c(false) }, { page: id, all: c(true), 'name?': id }, { page: id, cursor: id }),
  { cookies: arr(o({ name: id, 'value?': s, ...co, 'redacted?': b })), ...payload },
  { ...p, name: 'theme' },
  'C V',
  'read',
)

define(
  'storage',
  'set_cookies',
  'Set or delete matching cookies in an isolated context.',
  { ...write, change: union({ set: setCookie }, { remove: id, 'domain?': id, 'path?': file }, { clear: c(true) }) },
  { ...applied, context: id },
  { ...w, change: { set: { url: 'https://example.org/', name: 'theme', value: 'light' } } },
  'C O!',
  'page',
)

define(
  'storage',
  'state',
  'Export isolated storage or restore into a new context after validating a file.',
  { ...write, action: union({ export: c(true), 'indexedDB?': b }, { restore: file }) },
  [
    { ...applied, action: c('export'), context: id, artifact },
    { ...applied, action: c('restore'), context: id },
  ],
  { ...w, action: { export: true } },
  'C V F',
  'page',
)

// 41-44: network
const ruleScope = e('page', 'context')
const response = union(
  { abort: id },
  { status: i(200, 599), 'body?': piece, 'contentType?': id, 'headers?': headers },
  { continue: c(true), 'headers?': headers },
  { forward: c(true), 'status?': i(200, 599), 'body?': piece, 'headers?': headers },
)
const rule = o({ glob: file, 'method?': id, 'type?': id, 'times?': i(1, 10000), response })

define(
  'network',
  'route',
  'Install a bounded page or isolated context rule before a matching request.',
  { ...write, 'scope?': ruleScope, rule },
  { ...applied, rule: id, scope: ruleScope, effectiveFrom: uint },
  { ...w, scope: 'context', rule: { glob: '**/score', response: { status: 200, body: '82' } } },
  'N [+C]',
  'page',
)

define(
  'network',
  'routes',
  'Inspect active owned request rules and counters.',
  { ...scope, ...cursor },
  { rules: arr(o({ id, scope: ruleScope, glob: s, hits: uint, 'remaining?': uint, 'method?': s, 'type?': s, 'expiresAt?': uint })), ...payload },
  p,
  'N',
  'read',
)

define(
  'network',
  'unroute',
  'Remove one owned rule by ID. Drain handlers already running.',
  { ...write, rule: id },
  { ...applied, drained: uint },
  { ...w, rule: 'R1' },
  'N',
  'page',
)

define(
  'network',
  'offline',
  'Toggle connectivity across an authorized isolated context.',
  { ...write, offline: b },
  { ...applied, context: id },
  { ...w, offline: true },
  'C N',
  'page',
)

// 45-46: debug
const capture = union({ start: c(true), 'screenshots?': b, 'sources?': b, 'snapshots?': b }, { stop: id })
const recordResults = [
  { ...applied, action: c('start'), recording: id },
  { ...applied, action: c('stop'), artifact },
]
define(
  X,
  'trace',
  'Start or stop tracing in an owned isolated context.',
  { ...write, action: capture },
  recordResults,
  { ...w, action: { start: true } },
  'C X',
  'page',
)

const video = union(
  { start: c(true), 'size?': size, 'format?': e('webm', 'mp4') },
  { stop: id },
  { chapter: id, title: id },
  { hints: id, visible: b },
)
define(
  X,
  'video',
  'Record one page in isolation. Check the encoder, chapter and action capabilities first.',
  { ...write, action: video },
  [...recordResults, { ...applied, action: e('chapter', 'hints'), recording: id }],
  { ...w, action: { start: true } },
  'C X',
  'page',
)

// 47-48: research (never registered in discovery)
define(
  Z,
  'debug',
  'Request an interactive overlay, annotation or a debugger resume.',
  { ...write, action: union({ highlight: nodeTarget }, { hide: c(true) }, { annotate: c(true) }, { resume: id }) },
  { ...applied, 'interaction?': id, 'annotation?': s },
  { ...w, action: { highlight: '#card' } },
  'U X',
  'page',
)

define(
  Z,
  'record',
  'Record authorized human interactions and export a redacted action artifact.',
  { ...write, action: union({ start: c(true) }, { stop: id }) },
  recordResults,
  { ...w, action: { start: true } },
  'U X',
  'page',
)

// --- Exports ---

export const catalog: readonly ToolEntry[] = rows
export const tools: ToolDefinition[] = rows.map((r) => r.tool)
export const standard: readonly StandardPack[] = ['core', 'manage', 'interact', 'diagnose', 'script', 'files']
export const packages: readonly Pack[] = [...new Set(rows.map((r) => r.pack))]
export const optional: readonly OptionalPack[] = packages.filter(
  (k): k is OptionalPack => !(standard as readonly string[]).includes(k) && k !== 'trusted' && k !== 'research',
)
export const enableablePackages: readonly EnablePack[] = packages.filter(
  (k): k is EnablePack => k !== 'core' && k !== 'trusted' && k !== 'research',
)
export const minimal: ToolDefinition[] = rows.filter((r) => r.pack === W).map((r) => r.tool)
export const byName: ReadonlyMap<string, ToolEntry> = new Map(rows.map((r) => [r.tool.name, r]))

const preview = o({
  name: id,
  'enginePath?': file,
  'viewport?': size,
  'dpr?': { ...n, minimum: 0.5, maximum: 4 },
  'locale?': id,
  'timezone?': id,
  'userAgent?': file,
  'device?': id,
  'mobile?': b,
  'touch?': b,
  'serviceWorkers?': e('block', 'allow'),
  'proxyAlias?': id,
  'storageFile?': file,
  'grants?': arr(o({ origin: url, permissions: names }), 32),
  'sandbox?': c(true),
})

export const settingsSchema: SchemaObject = o({
  version: c(6),
  'preset?': e('minimal', 'standard'),
  'enable?': { ...arr(e(...enableablePackages), 16), uniqueItems: true },
  'mode?': modes,
  'actionMs?': duration,
  'waitMs?': duration,
  'navigationMs?': duration,
  'idleMs?': i(30000, 86400000),
  'outputBytes?': i(1024, 65536),
  'cacheBytes?': i(1048576, 1073741824),
  'images?': e('auto', 'omit', 'include'),
  'testId?': id,
  'consoleLevel?': e('debug', 'info', 'warning', 'error'),
  'redact?': arr(id, 128),
  'allowOrigins?': arr(url, 256),
  'denyOrigins?': arr(url, 256),
  'isolation?': e('shared', 'fresh'),
  'presets?': arr(preview, 32),
})

export const instructions =
  'tabs → read or group(existing, append) for permanent ordered placement. open/attach → inspect. Use fill/press directly for known values. Each write needs a fresh key. Use the returned page next. Check isError, ok, pending and needs. Query outcome on interruption. Never retry unknown. Use status → inspectPage for unresolved pages. finish releases the task.'

export const standardTools: ToolDefinition[] = rows
  .filter((r) => (standard as readonly string[]).includes(r.pack))
  .map((r) => r.tool)

export function discover(config: DiscoverConfig = {}, grants: DiscoverGrants = {}): ToolDefinition[] {
  const flags = new Set<string>(config.preset === 'minimal' ? [W] : standard)
  for (const name of config.enable ?? []) {
    if (name !== 'trusted' && name !== 'research') flags.add(name)
  }
  if (grants.dedicatedHost === true) flags.add('trusted')
  const blocked = new Set(grants.unavailable ?? [])
  return rows.filter((r) => flags.has(r.pack) && !blocked.has(r.tool.name)).map((r) => r.tool)
}

// --- Discovery output projections (wire / brief / expanded) ---

const visible = new Set(
  (
    'batch verified results tabId unmanagedCount inspectPage fragments frameGaps childFrame key receipt page task item tool code effect next completed failedIndex uncertainIndex total needs pending after events ' +
    'current ref name match value href link text artifact more gaps request url status grantMatch reason ' +
    'profile review proof delivered lost active tab window groupId download time format result expiresAt action locator replayed'
  ).split(' '),
)

function projection(x: SchemaObject, level = 0): SchemaObject {
  if (Array.isArray(x.oneOf)) {
    return { type: 'object', oneOf: (x.oneOf as SchemaObject[]).map((v) => projection(v, level)) }
  }
  if (x.type === 'array') return { type: 'array', items: projection(x.items as SchemaObject, level + 1) }
  if (x.type === 'object') {
    if (level >= 3) return { type: 'object' }
    const req = x.required as string[] | undefined
    const props = (x.properties ?? {}) as Record<string, SchemaObject>
    const okProp = props.ok as SchemaObject | undefined
    const include = ([k]: [string, SchemaObject]) =>
      Boolean(req?.includes(k) || visible.has(k) || (level === 0 && k !== 'candidates' && okProp?.const))
    const properties = Object.fromEntries(
      Object.entries(props)
        .filter(include)
        .map(([k, v]) => [k, projection(v, level + 1)]),
    )
    return { type: 'object', properties, ...(req ? { required: req } : {}) }
  }
  if (x.enum || Object.hasOwn(x, 'const')) return x
  return { type: x.type }
}

export function projectSchema(tool: ToolDefinition): ToolDefinition {
  const outputSchema = projection(tool.outputSchema)
  // Projection drops additionalProperties, so distinguish managed changes from append receipts explicitly.
  if (tool.name === 'group') {
    const [managed] = outputSchema.oneOf as SchemaObject[]
    managed.not = { required: ['batch'] }
  }
  return { ...tool, outputSchema }
}
export const expanded: ToolDefinition[] = standardTools.map(projectSchema)

const coreFields = new Set(
  'batch verified results tabId unmanagedCount inspectPage fragments frameGaps childFrame key state receipt page task item tool code effect next completed failedIndex uncertainIndex needs pending after events current ref name text value match grantMatch href link artifact more gaps request url status review proof delivered tab window groupId active download replayed'.split(
    ' ',
  ),
)

const short = (x: SchemaObject, depth = 0): SchemaObject => {
  if (x.type === 'array') return { type: 'array', items: short(x.items as SchemaObject, depth + 1) }
  if (x.type === 'object') {
    if (depth > 2) return { type: 'object' }
    const properties: Record<string, SchemaObject> = {}
    const req = x.required as string[] | undefined
    for (const [k, v] of Object.entries((x.properties ?? {}) as Record<string, SchemaObject>)) {
      if (req?.includes(k) || coreFields.has(k)) properties[k] = short(v, depth + 1)
    }
    return { type: 'object', properties, ...(req ? { required: req } : {}) }
  }
  if (Object.hasOwn(x, 'const')) return x
  if (Array.isArray(x.enum)) return x.enum.length > 6 ? s : x
  return { type: x.type }
}

const simpleError = o({
  'batch?': appendBatch,
  'reason?': s,
  'retryAfterMs?': uint,
  ok: c(false),
  code: s,
  effect,
  stage: s,
  next: s,
  'key?': s,
  'receipt?': s,
  'page?': s,
  'completed?': uint,
  'failedIndex?': uint,
  'uncertainIndex?': uint,
})

const keepFields = new Set([
  'batch', 'inspectPage', 'fragments', 'frameGaps', 'childFrame',
  'needs',
  'pending',
  'more',
  'gaps',
  'current',
  'members',
  'events',
  'item',
  'review',
  'proof',
  'nodes',
  'entries',
  'history',
  'watermark',
  'artifact',
  'delivered',
  'page',
  'task',
  'opened',
  'link',
  'after',
  'replayed',
  'sealed',
  'report',
  'focus',
  'candidates',
  'reason',
  'value',
  'matched',
  'actual',
  'changes',
  'text',
  'links',
  'request',
  'response',
  'locator',
])

const itemExtraFields = new Set([
  'batch', 'results', 'verified', 'tabId', 'unmanagedCount', 'inspectPage', 'childFrame', 'frame', 'parent',
  'reason', 'part', 'offset', 'data', 'last',
  'id',
  'role',
  'access',
  'kind',
  'target',
  'mode',
  'read',
  'control',
  'title',
  'seq',
  'index',
  'level',
  'matched',
  'opener',
  'retain',
  'originKey',
  'message',
])

export function brief(tool: ToolDefinition): ToolDefinition {
  const cases = (tool.outputSchema.oneOf as SchemaObject[]).slice(0, -1)
  const properties: Record<string, SchemaObject> = {}
  for (const x of cases) {
    const req = x.required as string[] | undefined
    for (const [k, v] of Object.entries((x.properties ?? {}) as Record<string, SchemaObject>)) {
      if (req?.includes(k) || keepFields.has(k)) {
        const items = v.items as SchemaObject | undefined
        if (v.type === 'array' && items?.type === 'object') {
          const child: Record<string, SchemaObject> = {}
          for (const [field, y] of Object.entries((items.properties ?? {}) as Record<string, SchemaObject>)) {
            if (!coreFields.has(field) && !itemExtraFields.has(field)) continue
            child[field] = short(y, 2)
          }
          properties[k] = { type: 'array', items: { type: 'object', properties: child } }
        } else {
          properties[k] = short(v, 1)
        }
      }
    }
  }
  for (const k of Object.keys(properties)) {
    const variants = cases
      .map((v) => ((v.properties ?? {}) as Record<string, SchemaObject>)[k])
      .filter((v): v is SchemaObject => Boolean(v))
    if (new Set(variants.map((a) => JSON.stringify(a))).size > 1) {
      properties[k] = variants.every((v) => v.const !== undefined) ? e(...variants.map((x) => x.const)) : {}
    }
  }
  const firstReq = (cases[0].required as string[] | undefined) ?? []
  const required = firstReq.filter((k) => cases.every((v) => ((v.required as string[] | undefined) ?? []).includes(k)))
  const success: SchemaObject = { type: 'object', properties, required }
  const trouble: SchemaObject = { ...simpleError }
  delete trouble.additionalProperties
  return { ...tool, outputSchema: union(success, trouble) }
}

export const wire: ToolDefinition[] = standardTools.map(brief)

export const variants = {
  strict: standardTools,
  expanded,
  brief: wire,
  input: standardTools.map(({ outputSchema: _out, ...rest }) => rest),
}
