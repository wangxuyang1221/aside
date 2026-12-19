// Aside 0.6.0-alpha error model, failure projection, and sanitization helpers.

import { randomBytes } from 'node:crypto'
import {
  byName,
  type ArtifactInfo,
  type Effect,
  type EventInfo,
  type FailureShape,
  type Name,
  type Needs,
  type NodeInfo,
  type PromptInfo,
  type Recovery,
  type Report,
} from './tools.js'

export const inlineLimit = 16 * 1024
export const jsonBytes = (data: object) => Buffer.byteLength(JSON.stringify(data))
export const token = (kind: string) => kind + '_' + randomBytes(18).toString('base64url')

export type FailureExtra = Omit<FailureShape, 'ok' | 'code' | 'stage' | 'effect' | 'next'>
export type Fault = FailureShape
export type ProjectContext = {
  append?: boolean
  key?: string
  receipt?: string
  task?: string
  item?: string
  page?: string
  stage?: string
  effect?: Effect
  next?: Recovery
}

type CodeDefaults = { stage: string; effect: Effect; next: Recovery }

const CODE_DEFAULTS: Readonly<Record<string, CodeDefaults>> = {
  INVALID_ARGUMENT: { stage: 'validate', effect: 'none', next: 'fix' },
  INVALID_EXPECT: { stage: 'validate', effect: 'none', next: 'fix' },
  KEY_MISMATCH: { stage: 'validate', effect: 'none', next: 'fix' },
  INVALID_SUBMIT: { stage: 'validate', effect: 'none', next: 'fix' },
  INVALID_MIME: { stage: 'validate', effect: 'none', next: 'fix' },
  UNBALANCED: { stage: 'validate', effect: 'none', next: 'fix' },
  OVER_BUDGET: { stage: 'validate', effect: 'none', next: 'fix' },
  DUPLICATE_MODIFIER: { stage: 'validate', effect: 'none', next: 'fix' },
  INVALID_PATH: { stage: 'validate', effect: 'none', next: 'fix' },
  INVALID_SCOPE: { stage: 'validate', effect: 'none', next: 'fix' },
  INVALID_POLICY: { stage: 'validate', effect: 'none', next: 'stop' },
  STATE_INVALID: { stage: 'validate', effect: 'none', next: 'fix' },
  UPGRADE_REQUIRED: { stage: 'validate', effect: 'none', next: 'stop' },

  DENIED: { stage: 'authorize', effect: 'none', next: 'allow' },
  GRANT_REQUIRED: { stage: 'authorize', effect: 'none', next: 'allow' },
  RESTRICTED_TARGET: { stage: 'authorize', effect: 'none', next: 'allow' },
  PATH_OUTSIDE_ROOTS: { stage: 'authorize', effect: 'none', next: 'allow' },
  FILE_DENIED: { stage: 'authorize', effect: 'none', next: 'allow' },
  CONFIDENTIAL: { stage: 'authorize', effect: 'none', next: 'allow' },
  NO_PROFILE: { stage: 'authorize', effect: 'none', next: 'status' },
  OFFLINE: { stage: 'authorize', effect: 'none', next: 'status' },
  PRIVATE_READ_ONLY: { stage: 'authorize', effect: 'none', next: 'stop' },
  SCOPE_UNAVAILABLE: { stage: 'authorize', effect: 'none', next: 'stop' },
  UNSUPPORTED: { stage: 'authorize', effect: 'none', next: 'stop' },
  ORIGIN_CHANGED: { stage: 'authorize', effect: 'none', next: 'inspect' },

  STALE_TAB: { stage: 'locate', effect: 'none', next: 'status' },
  STALE_GROUP: { stage: 'locate', effect: 'none', next: 'status' },
  STALE_PROOF: { stage: 'locate', effect: 'none', next: 'status' },
  STALE_PROMPT: { stage: 'locate', effect: 'none', next: 'status' },
  STALE_PAGE: { stage: 'locate', effect: 'none', next: 'inspect' },
  STALE_REF: { stage: 'locate', effect: 'none', next: 'inspect' },
  STALE_TARGET: { stage: 'locate', effect: 'none', next: 'inspect' },
  DOCUMENT_CHANGED: { stage: 'locate', effect: 'none', next: 'inspect' },
  IMAGE_CHANGED: { stage: 'locate', effect: 'none', next: 'inspect' },
  GEOMETRY_CHANGED: { stage: 'locate', effect: 'none', next: 'inspect' },
  BASE_EXPIRED: { stage: 'observe', effect: 'none', next: 'inspect' },
  NOT_FOUND: { stage: 'locate', effect: 'none', next: 'status' },

  AMBIGUOUS: { stage: 'locate', effect: 'none', next: 'choose' },
  FOCUS_CHANGED: { stage: 'locate', effect: 'none', next: 'inspect' },
  LAYOUT_CHANGED: { stage: 'locate', effect: 'none', next: 'status' },
  DELIVERY_MISMATCH: { stage: 'locate', effect: 'none', next: 'status' },

  USER_EDITED: { stage: 'authorize', effect: 'none', next: 'handoff' },
  HUMAN_ACTIVE: { stage: 'authorize', effect: 'none', next: 'handoff' },
  NOT_RETURNED: { stage: 'authorize', effect: 'none', next: 'handoff' },
  PROTECTED: { stage: 'authorize', effect: 'none', next: 'handoff' },

  KEY_CONFLICT: { stage: 'reserve', effect: 'none', next: 'outcome' },
  BUSY: { stage: 'reserve', effect: 'none', next: 'wait' },
  PENDING: { stage: 'observe', effect: 'none', next: 'wait' },
  TIMEOUT: { stage: 'observe', effect: 'none', next: 'status' },
  WAIT_TIMEOUT: { stage: 'observe', effect: 'none', next: 'status' },
  UNRESOLVED: { stage: 'reserve', effect: 'unknown', next: 'outcome' },
  PROMPT: { stage: 'dispatch', effect: 'unknown', next: 'answer' },

  STOPPED: { stage: 'reserve', effect: 'none', next: 'stop' },
  REVOKED: { stage: 'authorize', effect: 'none', next: 'stop' },
  DETACHED: { stage: 'dispatch', effect: 'unknown', next: 'outcome' },
  CRASHED: { stage: 'dispatch', effect: 'unknown', next: 'outcome' },
  CONNECTION_LOST: { stage: 'dispatch', effect: 'unknown', next: 'outcome' },
  OUTCOME_UNKNOWN: { stage: 'dispatch', effect: 'unknown', next: 'outcome' },
  CANCELLED: { stage: 'cancel', effect: 'none', next: 'status' },

  FILE_EXISTS: { stage: 'publish', effect: 'none', next: 'export' },
  INCOMPLETE: { stage: 'publish', effect: 'none', next: 'reconcile' },
  NOT_CAPTURED: { stage: 'publish', effect: 'none', next: 'status' },
  GAP: { stage: 'observe', effect: 'none', next: 'status' },
  EVICTED: { stage: 'observe', effect: 'none', next: 'reconcile' },
  EXPIRED: { stage: 'recover', effect: 'unknown', next: 'reconcile' },
  PAYLOAD_TOO_LARGE: { stage: 'encode', effect: 'done', next: 'export' },

  SCRIPT_ERROR: { stage: 'dispatch', effect: 'unknown', next: 'reconcile' },
  ENCODE_FAILED: { stage: 'encode', effect: 'unknown', next: 'reconcile' },
  NAVIGATION_FAILED: { stage: 'dispatch', effect: 'unknown', next: 'outcome' },
  FOCUS_UNCONFIRMED: { stage: 'observe', effect: 'done', next: 'status' },
  DRAIN_TIMEOUT: { stage: 'cleanup', effect: 'unknown', next: 'reconcile' },
  TOOL_FAILED: { stage: 'dispatch', effect: 'none', next: 'reconcile' },
}

const UNKNOWN_SAFE_NEXT: readonly Recovery[] = ['outcome', 'reconcile', 'handoff', 'stop', 'answer']
const PARTIAL_SAFE_NEXT: readonly Recovery[] = [
  'outcome',
  'status',
  'wait',
  'stop',
  'reconcile',
  'handoff',
  'inspect',
  'review',
]
const KEY_PATTERN = /^[a-zA-Z0-9_.:-]{1,100}$/
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,48}$/

function defaultsFor(code: string): CodeDefaults {
  return CODE_DEFAULTS[code] ?? CODE_DEFAULTS.TOOL_FAILED
}

export class AsideError extends Error {
  readonly fault: FailureShape

  constructor(fault: FailureShape) {
    super(fault.code)
    this.name = 'AsideError'
    this.fault = fault
  }
}

export { AsideError as Failure }

export function fail(
  code: string,
  stage?: string,
  effect?: Effect,
  next?: Recovery,
  extra?: FailureExtra,
): never {
  const def = defaultsFor(code)
  const resolvedEffect = effect ?? def.effect
  let resolvedNext = next ?? def.next
  if (resolvedEffect === 'unknown' && !UNKNOWN_SAFE_NEXT.includes(resolvedNext)) {
    resolvedNext = 'outcome'
  }
  if (resolvedEffect === 'partial' && !PARTIAL_SAFE_NEXT.includes(resolvedNext)) {
    resolvedNext = 'reconcile'
  }
  throw new AsideError({
    ok: false,
    code,
    stage: stage ?? def.stage,
    effect: resolvedEffect,
    next: resolvedNext,
    ...extra,
  })
}

export function errorCode(error: unknown): string {
  if (error instanceof AsideError) return error.fault.code
  if (error instanceof Error && CODE_PATTERN.test(error.message)) return error.message
  return error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'TOOL_FAILED'
}

export function failure(
  error: unknown,
  stage = 'dispatch',
  effect?: Effect,
  next?: Recovery,
  extra?: FailureExtra,
): AsideError {
  if (error instanceof AsideError) return error
  const code = errorCode(error)
  const def = defaultsFor(code)
  const resolvedEffect =
    effect ??
    (['CONNECTION_LOST', 'OUTCOME_UNKNOWN', 'CRASHED', 'DETACHED'].includes(code) ? 'unknown' : def.effect)
  let resolvedNext = next ?? def.next
  if (resolvedEffect === 'unknown' && !UNKNOWN_SAFE_NEXT.includes(resolvedNext)) {
    resolvedNext = 'outcome'
  }
  return new AsideError({
    ok: false,
    code,
    stage: stage || def.stage,
    effect: resolvedEffect,
    next: resolvedNext,
    ...extra,
  })
}

function sanitizeOptionalFields(raw: FailureShape, toolName?: Name | string, append = false): FailureShape {
  const entry = toolName ? byName.get(toolName) : undefined
  const isRead = entry?.action === 'read'
  const isOp = entry?.action === 'root' || entry?.action === 'page'

  const code = CODE_PATTERN.test(raw.code) ? raw.code : 'TOOL_FAILED'
  const def = defaultsFor(code)
  const stage = raw.stage && raw.stage.length <= 256 ? raw.stage : def.stage

  let effect: Effect = raw.effect
  if ((toolName === 'evaluate' || toolName === 'run_local') && (code === 'SCRIPT_ERROR' || code === 'ENCODE_FAILED')) {
    if (effect === 'none') effect = 'unknown'
  }

  let next: Recovery = raw.next
  if (effect === 'unknown' && !UNKNOWN_SAFE_NEXT.includes(next)) {
    next = isRead ? 'reconcile' : 'outcome'
  }
  if (effect === 'partial' && !PARTIAL_SAFE_NEXT.includes(next)) {
    next = 'reconcile'
  }

  const out: FailureShape = {
    ok: false,
    code,
    stage,
    effect,
    next,
  }

  const key = !isRead && raw.key && KEY_PATTERN.test(raw.key) ? raw.key : undefined
  const receipt = !isRead && raw.receipt && (!isOp || key) ? raw.receipt : undefined
  if (key) out.key = key
  if (receipt) out.receipt = receipt
  if (raw.task) out.task = raw.task
  if (raw.item) out.item = raw.item
  if (raw.page) out.page = raw.page

  // Prefix fields are strictly reserved for `fill`
  if (toolName === 'fill') {
    const completed = raw.completed
    const total = raw.total
    const failedIndex = raw.failedIndex
    const uncertainIndex = raw.uncertainIndex
    if (effect !== 'none') {
      if (completed !== undefined) out.completed = completed
      if (total !== undefined) out.total = total
      if (failedIndex !== undefined && uncertainIndex === undefined) out.failedIndex = failedIndex
      if (uncertainIndex !== undefined && failedIndex === undefined) out.uncertainIndex = uncertainIndex
    } else if (completed === 0 && uncertainIndex === undefined) {
      out.completed = 0
      if (total !== undefined) out.total = total
      if (failedIndex === 0) out.failedIndex = 0
    }
  }

  // Prompt binding invariant: next==='answer' / needs==='answer' / code==='PROMPT' / pending must all align
  const hasBoundPrompt =
    !isRead &&
    code === 'PROMPT' &&
    effect === 'unknown' &&
    Boolean(raw.pending?.id && out.page && out.receipt)

  if (hasBoundPrompt && raw.pending) {
    out.next = 'answer'
    out.pending = raw.pending
    if (raw.needs === 'answer') out.needs = 'answer'
  } else {
    if (out.next === 'answer') out.next = effect === 'unknown' ? (isRead ? 'reconcile' : 'outcome') : 'status'
    if (raw.needs && raw.needs !== 'answer') out.needs = raw.needs
  }

  if (raw.events?.length) out.events = raw.events.slice(0, 64)
  if (raw.after) out.after = raw.after
  if (raw.title !== undefined) out.title = raw.title
  if (raw.url !== undefined) out.url = raw.url
  if (raw.document) out.document = raw.document
  if (raw.review) out.review = raw.review
  if (raw.candidates?.length) out.candidates = raw.candidates.slice(0, 5)
  if (append && toolName === 'group' && raw.batch) out.batch = raw.batch
  if (raw.report) out.report = raw.report
  if (raw.artifact) out.artifact = raw.artifact
  if (raw.reason !== undefined) out.reason = raw.reason
  if (raw.required) out.required = raw.required
  if (raw.retryAfterMs !== undefined && Number.isSafeInteger(raw.retryAfterMs) && raw.retryAfterMs >= 0) {
    out.retryAfterMs = raw.retryAfterMs
  }
  if (raw.gaps?.length) out.gaps = raw.gaps

  return out
}

export function project(error: unknown, toolName?: Name | string, context?: ProjectContext): FailureShape {
  const err = error instanceof AsideError ? error : failure(error, context?.stage ?? 'dispatch', context?.effect, context?.next)
  const merged: FailureShape = {
    ...err.fault,
    ...(context?.key && !err.fault.key ? { key: context.key } : {}),
    ...(context?.receipt && !err.fault.receipt ? { receipt: context.receipt } : {}),
    ...(context?.task && !err.fault.task ? { task: context.task } : {}),
    ...(context?.item && !err.fault.item ? { item: context.item } : {}),
    ...(context?.page && !err.fault.page ? { page: context.page } : {}),
  }
  return sanitizeOptionalFields(merged, toolName, context?.append)
}

export function guard(signal: AbortSignal): void {
  if (signal.aborted) fail('CANCELLED', 'cancel', 'none', 'status')
}

export function safeURL(raw: string): string {
  try {
    const u = new URL(raw)
    if (!['http:', 'https:'].includes(u.protocol)) return raw === 'about:blank' ? raw : ''
    const path = u.pathname
      .split('/')
      .map((s) => (s.length > 48 || /^(?:[A-Za-z0-9_-]{26,}|[^/]*%40[^/]*)$/.test(s) ? '…' : s))
      .join('/')
    return u.origin + path.slice(0, 512)
  } catch {
    return ''
  }
}

export function clean(value: string, limit = 160): string {
  return value
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, safeURL)
    .slice(0, limit)
}

export function destination(raw: string): string {
  if (!raw || raw.length > 16384 || /[\u0000-\u0020\u007f]/.test(raw)) fail('RESTRICTED_TARGET')
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(raw)
    ? raw
    : (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(raw) ? 'http://' : 'https://') + raw
  if (!URL.canParse(full)) fail('RESTRICTED_TARGET')
  const u = new URL(full)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.href.length > 16384) {
    fail('RESTRICTED_TARGET')
  }
  return u.href
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]]),
        )
      : v,
  )
}

export type Image = { type: 'image'; data: string; mimeType: string }
export type Reply = { data: Record<string, unknown>; image?: Image; uri?: string }
export type { ArtifactInfo, EventInfo, FailureShape, Needs, NodeInfo, PromptInfo, Recovery, Report }
