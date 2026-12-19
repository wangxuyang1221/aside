// Self-contained executable contract checks for Aside 0.6.0-alpha:
// invariants, postconditions, lifecycle, gesture, closure, and delivery.

import { isDeepStrictEqual as deepEqual } from 'node:util'
import { byName, type Effect, type OperationEntry } from './tools.js'

export type InputValidator = (value: unknown) => boolean
export type InputValidatorMap = ReadonlyMap<string, InputValidator> | Record<string, InputValidator | undefined>

function getValidator(parsers: InputValidatorMap, name: string): InputValidator | undefined {
  return parsers instanceof Map ? parsers.get(name) : (parsers as Record<string, InputValidator | undefined>)[name]
}

const reject = (code: string): never => {
  throw new Error(code)
}

function ensure(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code)
}

// --- Invariants (pre-dispatch cross-field policy checks) ---

export function checkInvariants(name: string, a: Record<string, unknown>, parsers: InputValidatorMap): true {
  if (!getValidator(parsers, name)?.(a)) reject('INVALID_ARGUMENT')

  if (name === 'outcome' && a.expect && typeof a.expect === 'object') {
    const expect = a.expect as { tool?: unknown; args?: unknown }
    const tool = typeof expect.tool === 'string' ? expect.tool : ''
    const args = expect.args
    const entry = byName.get(tool)
    if (!entry || (entry.action !== 'root' && entry.action !== 'page')) reject('INVALID_EXPECT')
    if (!args || typeof args !== 'object' || Array.isArray(args)) reject('INVALID_EXPECT')
    try {
      checkInvariants(tool, args as Record<string, unknown>, parsers)
    } catch {
      reject('INVALID_EXPECT')
    }
    if (a.key && (args as Record<string, unknown>).key !== a.key) reject('KEY_MISMATCH')
  }

  if (name === 'fill') {
    const list = (Array.isArray(a.fields) ? a.fields : [a]) as Array<Record<string, unknown>>
    for (const [index, f] of list.entries()) {
      const v = f.value
      const isTextOrGrant =
        typeof v === 'string' ||
        (typeof v === 'object' && v !== null && ('type' in v || 'grant' in v))
      if (f.submit && (index !== list.length - 1 || !isTextOrGrant)) reject('INVALID_SUBMIT')
    }
  }

  if (name === 'drop' && Array.isArray(a.data)) {
    const types = (a.data as Array<{ mime: string }>).map((d) => d.mime.trim().toLowerCase())
    if (types.some((t) => !t) || new Set(types).size !== types.length) reject('INVALID_MIME')
  }

  if (name === 'pointer' && a.gesture && typeof a.gesture === 'object') {
    const gesture = a.gesture as { path?: Array<{ down?: string; up?: string; pause?: number }> }
    if (Array.isArray(gesture.path)) {
      let paused = 0
      const held = new Set<string>()
      for (const s of gesture.path) {
        if (s.down) {
          if (held.has(s.down)) reject('UNBALANCED')
          held.add(s.down)
        }
        if (s.up && !held.delete(s.up)) reject('UNBALANCED')
        paused += s.pause ?? 0
      }
      if (held.size) reject('UNBALANCED')
      if (paused > 2000) reject('OVER_BUDGET')
    }
  }

  if (name === 'click' && Array.isArray(a.modifiers)) {
    const mods = a.modifiers as string[]
    if (mods.includes('ControlOrMeta') && mods.includes('Meta')) reject('DUPLICATE_MODIFIER')
  }

  if (name === 'set_cookies' && a.change && typeof a.change === 'object') {
    const set = (a.change as { set?: { path?: unknown } }).set
    if (set && set.path !== undefined && (typeof set.path !== 'string' || !set.path.startsWith('/'))) {
      reject('INVALID_PATH')
    }
  }

  return true
}

export type OutcomeClassification = 'reconcile' | 'wait' | 'handoff' | 'verify' | 'reobserve' | 'inspect-prefix'

export function classifyOutcome(
  request: { tool: string; args: Record<string, unknown>; task?: string; item?: string },
  reply: { ok?: boolean; match?: string; operation?: OperationEntry } | null | undefined,
): OutcomeClassification {
  if (!reply?.ok || reply.match !== 'same') return 'reconcile'
  const r = reply.operation
  if (
    !r ||
    !r.receipt ||
    r.key !== request.args.key ||
    r.tool !== request.tool ||
    (request.args.task && r.task !== request.args.task) ||
    (request.args.item && r.item !== request.args.item) ||
    (r.page && r.page === request.args.page) ||
    (request.task && r.task !== request.task) ||
    (request.item && r.item !== request.item)
  ) {
    return 'reconcile'
  }
  if (r.state === 'expired' || r.effect === 'unknown' || r.uncertainIndex !== undefined || r.pending || r.needs) return 'reconcile'
  if (r.state !== 'settled') return 'wait'
  if (r.code && ['STOPPED', 'HUMAN_ACTIVE', 'USER_EDITED', 'REVOKED'].includes(r.code)) return 'handoff'
  if (r.effect === 'done') return 'verify'
  if (r.effect === 'none') return 'reobserve'
  const list = request.tool === 'fill' && Array.isArray(request.args.fields) ? request.args.fields : null
  if (
    !list ||
    r.effect !== 'partial' ||
    !r.page ||
    !r.completed ||
    r.completed !== r.failedIndex ||
    r.total !== list.length ||
    r.completed >= list.length ||
    r.uncertainIndex !== undefined
  ) {
    return 'reconcile'
  }
  return 'inspect-prefix'
}

const appendCodes = new Set([
  'NOT_ATTEMPTED', 'OUTCOME_UNKNOWN', 'MOVED_ONLY', 'STALE_CANDIDATE', 'STALE_TAB', 'STALE_GROUP',
  'WRONG_PROFILE', 'DUPLICATE_MEMBER', 'ALREADY_GROUPED', 'PINNED', 'SPLIT', 'BUSY', 'SHARED', 'COLLAPSED',
  'LAST_MEMBER', 'LAST_WINDOW_TAB', 'WINDOW_MISMATCH', 'GROUP_REPLACED', 'GROUP_BUSY', 'LAYOUT_CHANGED',
  'USER_STOPPED', 'CANCELLED', 'HUMAN_ACTIVE', 'TARGET_CLOSED', 'STALE', 'BRIDGE_ERROR', 'DELIVERY_MISMATCH',
])

function checkBatch(value: unknown, verified: boolean, count?: number) {
  const batch = value as { verified: boolean; results: { state: string; code?: string; tabId?: number }[] }
  ensure(batch.verified === verified && (!count || batch.results.length === count), 'APPEND_BATCH')
  const ids = new Set<number>()
  for (const row of batch.results) {
    if (row.state === 'completed') {
      ensure(row.tabId !== undefined && !ids.has(row.tabId) && row.code === undefined, 'APPEND_COMPLETED')
      ids.add(row.tabId!)
    } else {
      ensure(!verified && row.code && appendCodes.has(row.code), 'APPEND_FAILED')
      ensure((row.state === 'unknown') === (row.code === 'OUTCOME_UNKNOWN'), 'APPEND_UNKNOWN')
    }
  }
}

function checkEntryBatch(r: AnyRecord, redacted: boolean) {
  if (r.batch === undefined) return
  ensure(!redacted && r.tool === 'group' && r.state === 'settled' && r.scope === 'root', 'FOREIGN_BATCH')
  checkBatch(r.batch, r.effect === 'done' && !r.code)
}

// --- Postconditions (request/response cross-checks after strict output schema validation) ---

type AnyRecord = Record<string, unknown>

function checkPrefix(r: AnyRecord, n: number | undefined): void {
  const completed = r.completed as number | undefined
  const total = r.total as number | undefined
  const failedIndex = r.failedIndex as number | undefined
  const uncertainIndex = r.uncertainIndex as number | undefined
  if (n !== undefined) {
    ensure(Number.isSafeInteger(completed) && (completed as number) >= 0 && (completed as number) <= n, 'INVALID_PREFIX')
    if (total !== undefined) ensure(total === n, 'INVALID_TOTAL')
  }
  if (failedIndex !== undefined) {
    ensure(failedIndex === completed && (completed as number) < (total as number), 'INVALID_FAILED_INDEX')
  }
  if (uncertainIndex !== undefined) {
    ensure(uncertainIndex === completed && (completed as number) < (total as number), 'INVALID_UNCERTAIN_INDEX')
  }
  if (failedIndex !== undefined && uncertainIndex !== undefined) ensure(false, 'TWO_FAILURES')
  if (r.effect === 'none') ensure(!completed && uncertainIndex === undefined, 'NONE_WITH_EFFECT')
  if (r.effect === 'partial' && n !== undefined) {
    ensure(
      total === n &&
        (completed as number) < n &&
        (uncertainIndex !== undefined || ((completed as number) > 0 && failedIndex !== undefined)),
      'MISSING_PREFIX',
    )
  }
}

function checkOperationEntry(r: AnyRecord, redacted = false): void {
  const state = r.state as string
  const effect = r.effect as string
  checkEntryBatch(r, redacted)
  if (['queued', 'sent', 'pending'].includes(state)) ensure(effect !== 'done', 'NONTERMINAL_DONE')
  if (state === 'queued') ensure(effect === 'none', 'QUEUED_EFFECT')
  if (['sent', 'pending', 'expired'].includes(state)) ensure(effect === 'unknown', 'DISPATCH_EFFECT')
  if (!redacted) {
    const pending = r.pending as { id?: string } | undefined
    if (state === 'pending') ensure(pending?.id && r.page, 'MISSING_PROMPT')
    if (pending && state !== 'pending') {
      ensure(state === 'settled' && effect === 'done' && r.needs === 'answer' && r.page, 'MISPLACED_PROMPT')
    }
    if (r.needs === 'answer' || r.next === 'answer') ensure(pending?.id && r.page, 'MISSING_PROMPT')
    if (state === 'expired') ensure(!r.page && !pending && !r.artifact && !r.report, 'EXPIRED_DETAIL')
    if (state === 'settled' && (effect === 'unknown' || r.uncertainIndex !== undefined)) {
      ensure(['reconcile', 'handoff', 'stop'].includes(r.next as string), 'UNSAFE_NEXT')
    }
    if (effect === 'unknown' && typeof r.next === 'string') {
      ensure(['outcome', 'reconcile', 'handoff', 'stop', 'answer', 'wait'].includes(r.next), 'UNSAFE_NEXT')
    }
    if (
      ['evaluate', 'run_local'].includes(r.tool as string) &&
      ['SCRIPT_ERROR', 'ENCODE_FAILED'].includes(r.code as string)
    ) {
      ensure(effect !== 'none', 'SCRIPT_HAS_RUN')
    }
    if (r.tool === 'fill' && state === 'settled' && effect === 'partial') {
      ensure(typeof r.total === 'number' && r.total > 0, 'INVALID_TOTAL')
      checkPrefix(r, r.total as number)
    }
    if (effect === 'none') ensure(!r.completed && r.uncertainIndex === undefined, 'NONE_WITH_EFFECT')
  } else {
    ensure(
      Object.keys(r).every((k) => ['key', 'tool', 'receipt', 'state', 'effect'].includes(k)),
      'CONFLICT_DETAIL',
    )
  }
}

export function checkPostconditions(
  name: string,
  input: AnyRecord,
  result: AnyRecord,
  prior?: AnyRecord,
): true {
  const rule = byName.get(name)
  ensure(rule, 'NO_TOOL')
  const body = result
  const op = rule.action === 'root' || rule.action === 'page'
  const list = Array.isArray(input.fields) ? input.fields : [input]
  const append = name === 'group' && Array.isArray(input.append) ? input.append : undefined
  if (body.batch !== undefined) {
    ensure(append, 'FOREIGN_BATCH')
    checkBatch(body.batch, !!body.ok, append!.length)
  }
  if (body.ok && name === 'group') ensure(!!append === !!body.batch, 'APPEND_VARIANT')

  if (!body.ok) {
    if (op && body.key) ensure(body.key === input.key, 'WRONG_KEY')
    if (body.effect === 'unknown') {
      ensure(
        typeof body.next === 'string' && ['outcome', 'reconcile', 'handoff', 'stop', 'answer'].includes(body.next),
        'UNSAFE_NEXT',
      )
    }
    const pending = body.pending as { id?: string } | undefined
    if (body.next === 'answer' || body.needs === 'answer' || body.code === 'PROMPT' || pending) {
      ensure(
        body.next === 'answer' &&
          body.page &&
          pending?.id &&
          body.code === 'PROMPT' &&
          body.receipt &&
          body.effect === 'unknown',
        'UNBOUND_PROMPT',
      )
    }
    if (pending && name === 'answer') ensure(pending.id !== input.prompt, 'SAME_PROMPT')
    if (body.receipt && rule.action === 'page' && body.page) ensure(input.page !== body.page, 'RECYCLED_PAGE')
    if (
      name === 'fill' &&
      (body.effect === 'partial' || body.completed !== undefined || body.uncertainIndex !== undefined)
    ) {
      checkPrefix(body, list.length)
    }
    if (
      ['evaluate', 'run_local'].includes(name) &&
      ['SCRIPT_ERROR', 'ENCODE_FAILED'].includes(body.code as string)
    ) {
      ensure(body.effect !== 'none', 'SCRIPT_HAS_RUN')
    }
    return true
  }

  if (op) {
    ensure(body.key === input.key && body.effect === 'done' && body.receipt, 'WRONG_KEY')
    if (rule.action === 'page') ensure(body.page && body.page !== input.page, 'RECYCLED_PAGE')
    if (body.replayed && prior) {
      const { replayed: _a, ...a } = body
      const { replayed: _b, ...b } = prior
      ensure(deepEqual(a, b), 'REPLAY_MUTATED')
    }
  }

  const pending = body.pending as { id?: string } | undefined
  if (pending || body.needs === 'answer') ensure(pending?.id && body.needs === 'answer', 'PROMPT_HINT')
  if (pending && name === 'answer') ensure(pending.id !== input.prompt, 'SAME_PROMPT')

  if (name === 'wait') {
    const n =
      input.delayMs !== undefined
        ? 0
        : Array.isArray(input.conditions)
          ? input.conditions.length
          : 1
    const m = body.matched as number[]
    ensure(m.every((idx) => idx < n) && new Set(m).size === m.length, 'INVALID_MATCHES')
    ensure(input.match === 'any' ? m.length > 0 : m.length === n, 'MISSING_MATCH')
  }

  if (rule.action === 'read' && input.page && body.page) ensure(body.page === input.page, 'READ_CONSUMED_PAGE')
  if (input.cache === true) ensure(body.artifact, 'NOT_CACHED')
  if (name === 'fill') ensure(list.length === body.completed, 'INCOMPLETE_FILL')
  if (name === 'inspect' && !input.cursor) ensure(body.kind === (input.kind ?? 'tree'), 'OBSERVATION_KIND')
  if (name === 'inspect' && input.kind === 'diff') ensure(input.base === body.base, 'BASE_MISMATCH')

  if (name === 'status') {
    ensure(
      body.kind === (input.task ? 'task' : input.key ? 'history' : 'summary') &&
        (!input.task || body.task === input.task),
      'WRONG_STATUS',
    )
    for (const r of (body.history as AnyRecord[] | undefined) ?? []) checkOperationEntry(r)
    const m = (body.members as AnyRecord[] | undefined) ?? []
    ensure(new Set(m.map((t) => t.item)).size === m.length, 'DUPLICATE_MEMBER')
    for (const candidate of m.filter((t) => t.access === 'popup')) {
      ensure(!candidate.page && !candidate.review, 'UNBOUND_CONTROL')
      if (candidate.reason === 'ORIGIN_UNCONFIRMED') {
        const gaps = body.gaps as string[] | undefined
        ensure(!candidate.originKey && gaps?.includes('ORIGIN_UNCONFIRMED'), 'ORIGIN_CLAIM')
      }
    }
  }

  if (name === 'deliver') {
    const expected = [...(input.expected as string[])].sort()
    const members = [...(body.members as string[])].sort()
    ensure(deepEqual(expected, members) && body.sealed, 'WRONG_DELIVERY')
  }

  if (name === 'verify') {
    const check = input.check as AnyRecord
    ensure((body.kind === 'locator') === Boolean(check.locator), 'WRONG_CHECK')
  }

  if (['trace', 'video', 'record'].includes(name)) {
    const action = input.action as AnyRecord
    const a = ['start', 'stop', 'chapter', 'hints'].find((k) => Object.hasOwn(action, k))
    ensure(a === body.action, 'WRONG_RECORDING')
  }

  if (name === 'go' && typeof input.to === 'object' && input.to !== null && (input.to as AnyRecord).where === 'new') {
    const opened = body.opened as AnyRecord | undefined
    ensure(opened?.item && opened.page !== body.page, 'WRONG_NEW_PAGE')
  }

  if (name === 'open' && input.mode) ensure(input.mode === body.mode, 'WRONG_MODE')
  if (['open', 'attach', 'review'].includes(name) && input.task) ensure(body.task === input.task, 'WRONG_TASK')
  if (name === 'review') ensure(body.item === input.item, 'WRONG_ITEM')
  if (name === 'request' && input.request) {
    const entry = body.entry as AnyRecord
    ensure(entry.request === input.request || entry.id === input.request, 'WRONG_REQUEST')
  }
  if (name === 'route') ensure(body.scope === (input.scope ?? 'page'), 'WRONG_RULE_SCOPE')
  if (name === 'state') {
    const action = input.action as AnyRecord
    ensure(body.action === (action.export ? 'export' : 'restore'), 'WRONG_STATE')
  }

  if (name === 'outcome') {
    const r = body.operation as AnyRecord
    ensure(input.expect ? body.match !== 'unchecked' : body.match === 'unchecked', 'MATCH_FLAG')
    if (input.receipt) ensure(input.receipt === r.receipt, 'WRONG_RECEIPT')
    if (input.key) ensure(input.key === r.key, 'WRONG_KEY')
    if (r.state === 'expired') ensure(body.match !== 'same', 'EXPIRED_MATCH')
    if (body.match === 'same') {
      const expect = input.expect as { tool: string; args: AnyRecord }
      const { tool, args } = expect
      ensure(r.tool === tool && r.key === args.key, 'WRONG_OPERATION')
      if (r.batch) {
        ensure(tool === 'group' && Array.isArray(args.append), 'FOREIGN_BATCH')
        checkBatch(r.batch, r.effect === 'done' && !r.code, (args.append as string[]).length)
      }
      if (args.page && r.page) ensure(args.page !== r.page, 'RECYCLED_PAGE')
      const rPending = r.pending as { id?: string } | undefined
      if (tool === 'answer' && rPending) ensure(rPending.id !== args.prompt, 'SAME_PROMPT')
      if (args.task) ensure(r.task === args.task, 'WRONG_TASK')
      if (args.item) ensure(r.item === args.item, 'WRONG_ITEM')
      if (tool === 'fill' && r.state === 'settled') {
        const n = Array.isArray(args.fields) ? args.fields.length : 1
        if (r.effect === 'partial' || r.completed !== undefined) checkPrefix(r, n)
        if (r.effect === 'done') ensure(r.completed === n, 'INCOMPLETE_FILL')
      }
    }
    checkOperationEntry(r, body.match === 'different')
  }

  return true
}

// --- Lifecycle checks (coordinator state-machine invariants) ---

const contains = (object: AnyRecord, keys: readonly string[]) => keys.some((k) => Object.hasOwn(object, k))
const optionalIn = (value: unknown, allowed: readonly string[]) =>
  value === undefined || (typeof value === 'string' && allowed.includes(value))
const prefixFields = ['completed', 'total', 'failedIndex', 'uncertainIndex'] as const
const isOperationTool = (tool: string) => {
  const action = byName.get(tool)?.action
  return action === 'root' || action === 'page'
}
const observationNext = ['outcome', 'status', 'wait', 'stop'] as const
const checkOnlyNext = [...observationNext, 'reconcile', 'handoff'] as const
export const allowedLifecycleEffects: Readonly<Record<string, readonly Effect[]>> = {
  queued: ['none'],
  sent: ['unknown'],
  pending: ['unknown'],
  settled: ['done', 'partial', 'unknown', 'none'],
  expired: ['unknown'],
}
const tombstoneFields = ['key', 'receipt', 'tool', 'state', 'effect', 'expiresAt', 'next', 'code', 'needs'] as const

function checkLifecyclePrefix(tool: string, r: AnyRecord, expected?: number): void {
  if (!contains(r, prefixFields)) return
  ensure(tool === 'fill', 'FOREIGN_PREFIX')
  const n = (r.total as number | undefined) ?? expected
  const completed = r.completed as number | undefined
  ensure(
    Number.isSafeInteger(completed) &&
      Number.isSafeInteger(n) &&
      (n as number) > 0 &&
      (expected === undefined || n === expected) &&
      (completed as number) >= 0 &&
      (completed as number) <= (n as number),
    'INVALID_PREFIX',
  )
  ensure(r.uncertainIndex === undefined || r.failedIndex === undefined, 'TWO_FAILURES')
  for (const k of ['failedIndex', 'uncertainIndex'] as const) {
    if (r[k] !== undefined) {
      ensure(r[k] === completed && (completed as number) < (n as number) && r.total === n, 'INVALID_INDEX')
    }
  }
  if (r.effect === 'done') ensure(completed === n, 'SHORT_SUCCESS')
  else if (r.effect === 'none') ensure(!completed && r.uncertainIndex === undefined, 'NONE_WITH_EFFECT')
  else if (r.effect === 'partial') {
    ensure(
      (completed as number) < (n as number) &&
        (r.uncertainIndex !== undefined || ((completed as number) > 0 && r.failedIndex !== undefined)),
      'BAD_PARTIAL',
    )
  }
}

export function reviewEntry(
  r: AnyRecord,
  options: { redacted?: boolean; count?: number } = {},
): void {
  const { redacted = false, count } = options
  const tool = r.tool as string
  const state = r.state as string
  const effect = r.effect as Effect
  checkEntryBatch(r, redacted)
  ensure(isOperationTool(tool), 'NOT_AN_OPERATION')
  ensure(allowedLifecycleEffects[state]?.includes(effect), 'STATE_EFFECT')
  if (redacted) return
  if (state === 'expired') {
    ensure(
      Object.keys(r).every((k) => (tombstoneFields as readonly string[]).includes(k)) &&
        optionalIn(r.code, ['EXPIRED']) &&
        optionalIn(r.next, ['reconcile', 'handoff', 'stop']) &&
        optionalIn(r.needs, ['reconcile', 'handoff']),
      'TOMBSTONE',
    )
    return
  }
  if (state === 'queued') {
    ensure(
      optionalIn(r.next, observationNext) &&
        optionalIn(r.needs, ['status']) &&
        !contains(r, [...prefixFields, 'page', 'pending', 'artifact', 'report', 'events', 'after']),
      'QUEUE_HINT',
    )
  }
  if (state === 'sent' || state === 'pending') {
    const bound = state === 'pending'
    ensure(
      optionalIn(r.next, bound ? [...checkOnlyNext, 'answer'] : checkOnlyNext) &&
        optionalIn(r.needs, bound ? ['answer', 'status', 'reconcile', 'handoff'] : ['status', 'reconcile', 'handoff']),
      'CHANNEL_HINT',
    )
  }
  if (state === 'settled' && (effect === 'unknown' || r.uncertainIndex !== undefined)) {
    ensure(['reconcile', 'handoff', 'stop'].includes(r.next as string) && optionalIn(r.needs, ['status', 'reconcile', 'handoff']), 'UNKNOWN_HINT')
  }
  if (state === 'settled' && effect === 'done') {
    ensure(optionalIn(r.next, [...checkOnlyNext, 'inspect', 'review', 'export', 'answer']), 'SUCCESS_HINT')
  }
  if (state === 'settled' && effect === 'partial') {
    ensure(optionalIn(r.next, [...checkOnlyNext, 'inspect', 'review']), 'PARTIAL_HINT')
  }
  checkLifecyclePrefix(tool, r, count)
}

export function sameResponse(original: AnyRecord, now: AnyRecord): true {
  const omit = ({ replayed: _r, ...reply }: AnyRecord) => reply
  ensure(deepEqual(omit(original), omit(now)), 'RESULT_CHANGED')
  return true
}

export function reviewResponse(name: string, input: AnyRecord, r: AnyRecord): true {
  if (!r.ok) {
    if (byName.get(name)?.action === 'read') ensure(!r.receipt && !r.key && !r.pending, 'OPERATION_ON_READ')
    if (isOperationTool(name) && r.receipt) ensure(r.key === input.key, 'MISSING_ORIGINAL_KEY')
    checkLifecyclePrefix(
      name,
      r,
      name === 'fill' ? (Array.isArray(input.fields) ? input.fields.length : 1) : undefined,
    )
    if (r.effect === 'partial') {
      ensure(
        typeof r.next === 'string' && ([...checkOnlyNext, 'inspect', 'review'] as readonly string[]).includes(r.next),
        'PARTIAL_HINT',
      )
    }
    return true
  }
  if (name === 'outcome') {
    const same = r.match === 'same'
    const expect = input.expect as { args?: AnyRecord } | undefined
    const args = expect?.args
    const op = r.operation as AnyRecord
    reviewEntry(op, {
      redacted: r.match === 'different',
      count: same && op.tool === 'fill' && args ? (Array.isArray(args.fields) ? args.fields.length : 1) : undefined,
    })
  }
  if (name === 'status') {
    const entries = (r.history as AnyRecord[] | undefined) ?? []
    ensure(new Set(entries.map((t) => t.receipt)).size === entries.length, 'DUPLICATE_RECEIPT')
    for (const entry of entries) reviewEntry(entry)
  }
  return true
}

export type LifecycleLog = {
  last: OperationEntry
  used: string[]
}

const allowedEdges = new Set([
  'queued>sent',
  'queued>settled',
  'sent>pending',
  'pending>sent',
  'pending>settled',
  'sent>settled',
  'settled>expired',
])

export function logStep(
  prior: LifecycleLog | null | undefined,
  r: OperationEntry,
  answerTo?: string,
): LifecycleLog {
  const rec = r as unknown as AnyRecord
  reviewEntry(rec)
  const old = prior?.last as unknown as AnyRecord | undefined
  const prompts = new Set(prior?.used ?? [])
  if (!old) {
    ensure(r.state === 'queued', 'INITIAL_STATE')
  } else {
    for (const k of ['receipt', 'key', 'tool'] as const) ensure(old[k] === rec[k], 'OPERATION_CHANGED')
    for (const k of ['task', 'item', 'profile', 'scope'] as const) {
      if (r.state !== 'expired' && old[k] !== undefined) ensure(old[k] === rec[k], 'OWNER_CHANGED')
    }
    if (deepEqual(old, rec)) {
      ensure(!answerTo, 'ANSWER_REUSED')
      return prior!
    }
    const edge = `${old.state as string}>${r.state}`
    ensure(allowedEdges.has(edge), 'ILLEGAL_EDGE')
    if (old.state === 'queued' && r.state === 'settled') ensure(r.effect === 'none', 'SKIPPED_DISPATCH')
    if ((old.state === 'sent' || old.state === 'pending') && r.state === 'settled') {
      ensure(r.effect !== 'none', 'ERASED_DISPATCH')
    }
  }
  if (r.state === 'pending') {
    ensure(r.pending?.id && r.page, 'PROMPT_REQUIRED')
    ensure(!prompts.has(r.pending.id), 'PROMPT_REUSED')
    prompts.add(r.pending.id)
  }
  if (old?.state === 'pending' && r.state === 'sent') {
    ensure(answerTo === (old.pending as { id?: string } | undefined)?.id, 'WRONG_ANSWER')
  } else {
    ensure(answerTo === undefined, 'UNSOLICITED_ANSWER')
  }
  if (r.state === 'settled' && r.pending) ensure(!prompts.has(r.pending.id), 'PROMPT_REUSED')
  return { last: structuredClone(r), used: [...prompts] }
}

// --- Gesture state machine (click dispatch boundary) ---

export const gestureStimuli = Object.freeze([
  'arm',
  'move',
  'down1',
  'up1',
  'down2',
  'up2',
  'confirm1',
  'confirm2',
  'mismatch',
  'timeout',
  'stop',
  'lost',
  'reconnect',
  'repeat',
  'late',
  'revoke',
  'crash',
  'expired',
  'stale',
  'sdkOK',
  'query',
] as const)

export type GestureStimulus = (typeof gestureStimuli)[number]
export type GestureEmit = 'move' | 'down1' | 'up1' | 'down2' | 'up2' | null

export type GestureState = {
  limit: 1 | 2
  phase: 'queued' | 'sent' | 'settled' | 'expired'
  effect: 'none' | 'unknown' | 'done'
  sealed: boolean
  moved: boolean
  down: number
  up: number
  checked: number
}

export function createGesture(limit: 1 | 2): GestureState {
  if (limit !== 1 && limit !== 2) throw new Error('BAD_LIMIT')
  return { limit, phase: 'queued', effect: 'none', sealed: false, moved: false, down: 0, up: 0, checked: 0 }
}

export function stepGesture(previous: GestureState, input: GestureStimulus): [GestureState, GestureEmit] {
  const s: GestureState = { ...previous }
  const finish = (): [GestureState, GestureEmit] => [s, null]
  const seal = (): [GestureState, GestureEmit] => {
    s.sealed = true
    if (s.phase === 'queued' || s.phase === 'sent') {
      s.effect = s.phase === 'queued' ? 'none' : 'unknown'
      s.phase = 'settled'
    }
    return finish()
  }

  if (input === 'stop' || input === 'revoke' || input === 'mismatch' || input === 'crash' || input === 'timeout') {
    return seal()
  }
  if (input === 'expired' && s.phase === 'settled') {
    s.sealed = true
    s.phase = 'expired'
    s.effect = 'unknown'
    return finish()
  }
  if (s.sealed || s.phase === 'settled' || s.phase === 'expired') return finish()

  if (input === 'arm' && s.phase === 'queued') {
    s.phase = 'sent'
    s.effect = 'unknown'
    return finish()
  }
  if (input === 'move' && s.phase === 'sent' && !s.moved && !s.down) {
    s.moved = true
    return [s, 'move']
  }
  if (s.phase !== 'sent') return finish()

  const n = Number(input.at(-1))
  if ((n !== 1 && n !== 2) || n > s.limit || !s.moved) return finish()

  if (input.startsWith('down') && s.down === s.up && s.down === s.checked && s.down < s.limit && n === s.down + 1) {
    s.down++
    return [s, input as 'down1' | 'down2']
  }
  if (input.startsWith('up') && s.down === n && s.up === n - 1) {
    s.up++
    return [s, input as 'up1' | 'up2']
  }
  if (input.startsWith('confirm') && s.up === n && s.checked === n - 1) {
    s.checked++
    if (n === s.limit) {
      s.phase = 'settled'
      s.effect = 'done'
    }
  }
  return finish()
}

// --- Closure rules (daily tab close/finish authorization) ---

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isNat = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

export type ClosureSubject = {
  owner: string
  profile: string
  browser: string
  lease: string
  task: string
  item: string
  document: string
  source: 'borrowed' | 'temporary' | 'result'
  tabId: number
  window: number
  index: number
  group: number
  layoutRevision: number
  editRevision: number
  stopRevision: number
  controlRevision: number
  stopped: boolean
  activeHuman: boolean
  sealed: boolean
  pinned: boolean
  dialog: boolean
  split: boolean
  moved: boolean
  pending: boolean
  uncertain: boolean
  protectedGroup: boolean
}

export type ClosureToken = {
  id: string
  unused: boolean
  subject: ClosureSubject
  issued: number
  expires: number
  forProof?: string
  intent?: string
  purpose?: string
  userConfirmed?: boolean
}

export type ClosureTrace = {
  current: boolean
  changedSinceReview: boolean
  fromCreation: boolean
  unobserved: boolean
  everExposed: boolean
  foreignEdit: boolean
  allFrames: boolean
  savedOrDisposable: boolean
}

export type ClosureHostContext = {
  now: number
  subject: ClosureSubject
  observed: ClosureSubject
  leaseFenced: boolean
  authorized: boolean
  proof?: ClosureToken
  approval?: ClosureToken
  trace?: ClosureTrace
}

export type ClosureDecision = { action: 'retain'; reason: string } | { action: 'request-removal' }

const closureCategorical = ['owner', 'profile', 'browser', 'lease', 'task', 'item', 'document', 'source'] as const
const closureCounters = [
  'tabId',
  'window',
  'index',
  'layoutRevision',
  'editRevision',
  'stopRevision',
  'controlRevision',
] as const
const closureClearFlags = [
  'stopped',
  'activeHuman',
  'sealed',
  'pinned',
  'dialog',
  'split',
  'moved',
  'pending',
  'uncertain',
  'protectedGroup',
] as const

function validClosureSubject(s: unknown): s is ClosureSubject {
  if (!s || typeof s !== 'object') return false
  const rec = s as AnyRecord
  return (
    closureCategorical.every((k) => isText(rec[k])) &&
    closureCounters.every((k) => isNat(rec[k])) &&
    (isNat(rec.group) || rec.group === -1) &&
    ['borrowed', 'temporary', 'result'].includes(rec.source as string)
  )
}

function clearClosureSubject(s: ClosureSubject): boolean {
  const rec = s as unknown as AnyRecord
  return closureClearFlags.every((k) => rec[k] === false)
}

function liveToken(token: ClosureToken | undefined, ticket: unknown, now: number, s: ClosureSubject): boolean {
  return Boolean(
    token &&
      isText(token.id) &&
      token.id === ticket &&
      token.unused === true &&
      deepEqual(token.subject, s) &&
      isNat(token.issued) &&
      isNat(token.expires) &&
      isNat(now) &&
      token.issued <= now &&
      now < token.expires &&
      token.expires - token.issued <= 30000,
  )
}

export function closurePlan(
  tool: string,
  args: { task?: string; item?: string; proof?: string; key?: string },
  host: ClosureHostContext,
): ClosureDecision {
  const { now, subject: s, observed, proof, approval, trace } = host
  if (tool === 'stop' || tool === 'release') return { action: 'retain', reason: 'RETURN_ONLY' }
  if (tool !== 'finish' && tool !== 'close') return { action: 'retain', reason: 'UNSUPPORTED' }
  if (!validClosureSubject(s) || args.task !== s.task || !deepEqual(s, observed) || host.leaseFenced !== true || host.authorized !== true) {
    return { action: 'retain', reason: 'STALE_PROOF' }
  }
  if (tool === 'close' && (args.item !== s.item || !liveToken(proof, args.proof, now, s))) {
    return { action: 'retain', reason: 'STALE_PROOF' }
  }
  if (!clearClosureSubject(s) || !trace || trace.current !== true || trace.changedSinceReview !== false) {
    return { action: 'retain', reason: 'PROTECTED' }
  }
  const clean =
    s.source !== 'borrowed' &&
    trace.fromCreation === true &&
    trace.unobserved === false &&
    trace.everExposed === false &&
    trace.foreignEdit === false &&
    trace.allFrames === true &&
    trace.savedOrDisposable === true
  if (tool === 'finish') return s.source === 'temporary' && clean ? { action: 'request-removal' } : { action: 'retain', reason: 'PRESERVE' }
  if (clean) return { action: 'request-removal' }
  if (
    !proof ||
    !liveToken(approval, approval?.id, now, s) ||
    !approval ||
    approval.issued < proof.issued ||
    approval.forProof !== args.proof ||
    approval.intent !== args.key ||
    approval.purpose !== 'discard-this-page' ||
    approval.userConfirmed !== true
  ) {
    return { action: 'retain', reason: 'PROTECTED' }
  }
  return { action: 'request-removal' }
}

export type ClosureDispatch = {
  admitted?: boolean
  sent?: boolean
  fenced?: boolean
  id?: string
  subject?: ClosureSubject
}

export type ClosureObservation = {
  replyTo?: string
  subject?: ClosureSubject
  ack?: boolean
  absent?: boolean
  noReplacement?: boolean
  gap?: boolean
  cancelled?: boolean
  expired?: boolean
  dismissed?: boolean
  intervened?: boolean
  competingClose?: boolean
}

export function closureOutcome(
  dispatch: ClosureDispatch | null | undefined,
  observation: ClosureObservation | null | undefined,
): { state: 'settled'; effect: 'none' | 'done' | 'unknown'; next?: 'reconcile' } {
  if (dispatch?.admitted === false && dispatch.sent === false && dispatch.fenced === true) {
    return { state: 'settled', effect: 'none' }
  }
  const o = observation
  if (
    dispatch?.sent === true &&
    dispatch.admitted === true &&
    isText(dispatch.id) &&
    o?.replyTo === dispatch.id &&
    validClosureSubject(dispatch.subject) &&
    deepEqual(dispatch.subject, o.subject) &&
    o.ack === true &&
    o.absent === true &&
    o.noReplacement === true &&
    o.gap === false &&
    o.cancelled === false &&
    o.expired === false &&
    o.dismissed === false &&
    o.intervened === false &&
    o.competingClose === false
  ) {
    return { state: 'settled', effect: 'done' }
  }
  return { state: 'settled', effect: 'unknown', next: 'reconcile' }
}

// --- Delivery layout proof checks ---

export type TabPlace = { tabId: number; window: number; group: number }
export type ManagedLayoutTab = TabPlace & {
  item: string
  source: 'borrowed' | 'result' | 'temporary'
  detached?: boolean
}
export type LayoutObservation = {
  complete: boolean
  fenced: boolean
  allowed: boolean
  gap: boolean
  takeover: boolean
  task: string
  profile: string
  browser: string
  lease: string
  revision: number
  managed: ManagedLayoutTab[]
  others: TabPlace[]
}
export type SealedPage = TabPlace & { item: string; borrowed: boolean }
export type LayoutSeal = Readonly<{
  task: string
  profile: string
  browser: string
  lease: string
  key: string
  receipt: string
  revision: number
  pages: readonly Readonly<SealedPage>[]
}>
export type DeliveredProof = Readonly<{
  task: string
  asOf: number
  layout: true
  count: number
  unmanaged: number
}>

const distinct = <T>(values: readonly T[]) => values.length === new Set(values).size
const sameValues = <T>(a: readonly T[], b: readonly T[]) =>
  distinct(a) && distinct(b) && a.length === b.length && a.every((v) => b.includes(v))
const placeCoords = (p: TabPlace): [number, number, number] => [p.tabId, p.window, p.group]
const validPlace = (p: unknown): p is TabPlace =>
  Boolean(p && typeof p === 'object' && placeCoords(p as TabPlace).every(isNat))
const samePlace = (a: unknown, b: unknown): boolean =>
  validPlace(a) && validPlace(b) && placeCoords(a).every((v, idx) => placeCoords(b)[idx] === v)
const samePlaceSet = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.every(validPlace) &&
  b.every(validPlace) &&
  distinct(a.map((t) => t.tabId)) &&
  distinct(b.map((t) => t.tabId)) &&
  sameValues(
    a.map((p) => placeCoords(p).join('/')),
    b.map((p) => placeCoords(p).join('/')),
  )

function layoutSnapshot(obs: LayoutObservation, task: string): { d: ManagedLayoutTab[]; groups: number[] } {
  ensure(
    obs.complete === true && obs.fenced === true && obs.allowed === true && obs.gap === false && obs.takeover === false,
    'INCOMPLETE_LAYOUT',
  )
  ensure(obs.task === task && task && obs.profile && obs.browser && obs.lease && isNat(obs.revision), 'WRONG_SCOPE')
  const d = obs.managed
  ensure(
    Array.isArray(d) &&
      d.length > 0 &&
      d.every((t) => t.item && validPlace(t) && ['borrowed', 'result', 'temporary'].includes(t.source)) &&
      distinct(d.map((t) => t.item)) &&
      distinct(d.map((t) => t.tabId)),
    'INVALID_MEMBERS',
  )
  const groups = new Map<number, number>()
  for (const p of d) {
    ensure(!groups.has(p.group) || groups.get(p.group) === p.window, 'WRONG_WINDOW')
    groups.set(p.group, p.window)
  }
  ensure(
    Array.isArray(obs.others) &&
      obs.others.every((t) => validPlace(t) && groups.get(t.group) === t.window && !d.some((p) => p.tabId === t.tabId)),
    'OVERLAP',
  )
  return { d, groups: [...groups.keys()] }
}

export function sealedLayout(
  a: { task: string; key: string; expected: string[]; includeBorrowed?: boolean },
  r: { ok: boolean; key: string; receipt: string; sealed?: boolean; replayed?: boolean; members: string[]; groups: number[]; unmanaged: TabPlace[] },
  obs: LayoutObservation,
): LayoutSeal {
  ensure(r.replayed !== true, 'HISTORICAL_REPLY')
  const { d, groups } = layoutSnapshot(obs, a.task)
  ensure(
    r.ok && r.key === a.key && r.sealed && sameValues(a.expected, r.members) && sameValues(a.expected, d.map((t) => t.item)),
    'UNEXPECTED_MEMBER',
  )
  ensure(a.includeBorrowed === true || !d.some((t) => t.source === 'borrowed'), 'BORROWED_MEMBER')
  ensure(sameValues(groups, r.groups), 'UNPROVEN_GROUP')
  ensure(samePlaceSet(r.unmanaged, obs.others), 'UNREPORTED_GUEST')
  return Object.freeze({
    task: a.task,
    profile: obs.profile,
    browser: obs.browser,
    lease: obs.lease,
    key: a.key,
    receipt: r.receipt,
    revision: obs.revision,
    pages: Object.freeze(
      d.map((t) =>
        Object.freeze({
          item: t.item,
          tabId: t.tabId,
          window: t.window,
          group: t.group,
          borrowed: t.source === 'borrowed',
        }),
      ),
    ),
  })
}

export function deliveredLayout(
  seal: LayoutSeal,
  a: { task: string; key: string },
  r: {
    ok: boolean
    key: string
    receipt: string
    replayed?: boolean
    report: {
      delivered?: boolean
      pending?: string[]
      pages: Array<{ item: string; retained: boolean; detached?: boolean; tabId?: number; window?: number; group?: number }>
      unmanaged?: TabPlace[]
    }
  },
  obs: LayoutObservation,
): DeliveredProof {
  ensure(seal && a.task === seal.task && a.key !== seal.key && r.key === a.key && r.receipt !== seal.receipt, 'NOT_SEALED')
  ensure(r.replayed !== true, 'HISTORICAL_REPLY')
  const { d } = layoutSnapshot(obs, a.task)
  ensure(
    obs.browser === seal.browser && obs.profile === seal.profile && obs.lease === seal.lease && obs.revision > seal.revision,
    'STALE_OBSERVATION',
  )
  ensure(r.ok && r.report.delivered === true && !r.report.pending?.length, 'NOT_SETTLED')
  const { pages, unmanaged } = r.report
  ensure(
    sameValues(
      seal.pages.map((p) => p.item),
      d.map((p) => p.item),
    ) && distinct(pages.map((p) => p.item)),
    'MEMBER_CHANGED',
  )
  const actual = pages.filter((p) => p.retained && p.tabId !== undefined)
  ensure(distinct(actual.map((p) => p.tabId)), 'AMBIGUOUS_HISTORY')
  for (const p of seal.pages) {
    const now = d.find((t) => t.item === p.item)
    const proof = pages.find((t) => t.item === p.item)
    ensure(now && samePlace(p, now) && now.detached === true && (now.source === 'borrowed') === p.borrowed, 'LAYOUT_CHANGED')
    ensure(proof && samePlace(p, proof) && proof.retained && proof.detached === true, 'INCOMPLETE_RELEASE')
  }
  ensure(samePlaceSet(unmanaged, obs.others), 'UNREPORTED_GUEST')
  for (const p of actual) {
    if (seal.pages.some((t) => p.group === t.group) && !seal.pages.some((t) => p.item === t.item)) {
      ensure(obs.others.some((t) => samePlace(p, t)), 'EXTRA_RETAINED')
    }
  }
  return Object.freeze({
    task: seal.task,
    asOf: obs.revision,
    layout: true,
    count: d.length,
    unmanaged: obs.others.length,
  })
}
