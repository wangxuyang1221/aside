// Aside 0.6.0-alpha operation ledger (G3 lifecycle, idempotency, unique predecessor)
// and bounded in-memory artifact cache.

import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  checkInvariants,
  logStep,
  reviewEntry,
  type InputValidatorMap,
  type LifecycleLog,
} from './contract.js'
import { AsideError, canonical, fail, jsonBytes, token, type Reply } from './errors.js'
import {
  byName,
  type ArtifactInfo,
  type Effect,
  type EventInfo,
  type Name,
  type Needs,
  type OperationEntry,
  type PromptInfo,
  type Recovery,
  type Report,
} from './tools.js'

const DEFAULT_CACHE_BYTES = 32 * 1024 * 1024
const DEFAULT_ARTIFACT_TTL_MS = 15 * 60 * 1000
const DEFAULT_RECORD_TTL_MS = 15 * 60 * 1000
const DEFAULT_CURSOR_TTL_MS = 60 * 1000
const DEFAULT_MAX_REPLY_BYTES = 24 * 1024 * 1024
const DEFAULT_MAX_OPERATIONS_PER_SCOPE = 2048
const MAX_EXPIRED_ARTIFACT_TOMBSTONES = 4096
const MAX_HISTORY_PAGE_ENTRIES = 64
const MAX_HISTORY_CURSORS = 64

export type ArtifactStoreOptions = {
  cacheBytes?: number
  ttlMs?: number
}

export type PutArtifactSpec = {
  data: Buffer | Uint8Array | string
  mime: string
  task?: string
  item?: string
  kind?: string
  ariaYaml?: string
  filenameHint?: string
  ttlMs?: number
}

export type CachedArtifact = {
  info: ArtifactInfo
  data: Buffer
  task?: string
  item?: string
  kind?: string
  ariaYaml?: string
  filenameHint?: string
  createdAt: number
  expiresAt: number
  bytes: number
}

export class ArtifactStore {
  private entries = new Map<string, CachedArtifact>()
  private expiredIds = new Set<string>()
  private totalBytes = 0
  private maxBytes: number
  private defaultTtlMs: number

  constructor(options: ArtifactStoreOptions = {}) {
    this.maxBytes = options.cacheBytes ?? DEFAULT_CACHE_BYTES
    this.defaultTtlMs = options.ttlMs ?? DEFAULT_ARTIFACT_TTL_MS
  }

  private rememberExpired(id: string): void {
    if (this.expiredIds.size >= MAX_EXPIRED_ARTIFACT_TOMBSTONES) {
      const oldest = this.expiredIds.values().next().value
      if (oldest !== undefined) this.expiredIds.delete(oldest)
    }
    this.expiredIds.add(id)
  }

  prune(now = Date.now()): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(id)
        this.totalBytes -= entry.bytes
        this.rememberExpired(id)
      }
    }
  }

  setLimit(cacheBytes: number): void {
    this.maxBytes = cacheBytes
    this.evictIfNeeded(0)
  }

  private evictIfNeeded(incomingBytes: number): void {
    for (const [id, entry] of this.entries) {
      if (this.totalBytes + incomingBytes <= this.maxBytes) break
      this.entries.delete(id)
      this.totalBytes -= entry.bytes
      this.rememberExpired(id)
    }
  }

  reserve() {
    return { artifact: token('art'), expiresAt: Date.now() + this.defaultTtlMs }
  }

  discard(id: string): void {
    const entry = this.entries.get(id)
    if (entry && this.entries.delete(id)) this.totalBytes -= entry.bytes
  }

  put(spec: PutArtifactSpec, reserved?: { artifact: string; expiresAt: number }): ArtifactInfo {
    const now = Date.now()
    this.prune(now)
    const data = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data)
    const ariaBytes = spec.ariaYaml ? Buffer.byteLength(spec.ariaYaml, 'utf8') : 0
    const trackedBytes = data.byteLength + ariaBytes
    if (trackedBytes > this.maxBytes) {
      fail('PAYLOAD_TOO_LARGE', 'encode', 'done', 'export')
    }
    this.evictIfNeeded(trackedBytes)
    const artifact = reserved?.artifact ?? token('art')
    const sha256 = createHash('sha256').update(data).digest('hex')
    const expiresAt = reserved?.expiresAt ?? now + (spec.ttlMs ?? this.defaultTtlMs)
    const info: ArtifactInfo = {
      artifact,
      bytes: data.byteLength,
      mime: spec.mime,
      sha256,
      expiresAt,
    }
    const record: CachedArtifact = {
      info,
      data,
      ...(spec.task ? { task: spec.task } : {}),
      ...(spec.item ? { item: spec.item } : {}),
      ...(spec.kind ? { kind: spec.kind } : {}),
      ...(spec.ariaYaml !== undefined ? { ariaYaml: spec.ariaYaml } : {}),
      ...(spec.filenameHint ? { filenameHint: spec.filenameHint } : {}),
      createdAt: now,
      expiresAt,
      bytes: trackedBytes,
    }
    this.entries.set(artifact, record)
    this.totalBytes += trackedBytes
    return { ...info }
  }

  get(artifactId: string): CachedArtifact {
    const now = Date.now()
    this.prune(now)
    const entry = this.entries.get(artifactId)
    if (entry) {
      if (entry.expiresAt <= now) {
        this.entries.delete(artifactId)
        this.totalBytes -= entry.bytes
        this.rememberExpired(artifactId)
        fail('EXPIRED', 'locate', 'none', 'reconcile')
      }
      return entry
    }
    if (this.expiredIds.has(artifactId)) {
      fail('EXPIRED', 'locate', 'none', 'reconcile')
    }
    fail('NOT_FOUND', 'locate', 'none', 'status')
  }

  has(artifactId: string): boolean {
    this.prune()
    return this.entries.has(artifactId)
  }

  expireTask(taskId: string): number {
    let removed = 0
    for (const [id, entry] of this.entries) {
      if (entry.task === taskId) {
        this.entries.delete(id)
        this.totalBytes -= entry.bytes
        this.rememberExpired(id)
        removed++
      }
    }
    return removed
  }

  clear(): void {
    for (const id of this.entries.keys()) this.rememberExpired(id)
    this.entries.clear()
    this.totalBytes = 0
  }

  stats(): { count: number; bytes: number; maxBytes: number } {
    this.prune()
    return { count: this.entries.size, bytes: this.totalBytes, maxBytes: this.maxBytes }
  }
}

// --- Operation Ledger ---

export type ReserveSpec = {
  scope: string
  key: string
  tool: Name
  args: unknown
  task?: string
  item?: string
  page?: string
  profile?: string
  parentRoot?: string
}

export type OperationRecord = {
  receipt: string
  key: string
  scope: string
  tool: Name
  entry: OperationEntry
  inputPage?: string
  parentRoot?: string
  seq: number
  createdAt: number
  expiresAt?: number
}

export type ReserveResult =
  | { status: 'reserved'; record: OperationRecord }
  | { status: 'replay'; reply: Reply; record: OperationRecord }
  | { status: 'pending'; record: OperationRecord }
  | { status: 'in_flight'; record: OperationRecord }

export type OutcomeExpect = {
  tool: string
  args: Record<string, unknown>
}

export type OutcomeQuery = {
  key?: string
  receipt?: string
  expect?: OutcomeExpect
}

export type OutcomeReply = {
  ok: true
  operation: OperationEntry
  match: 'unchecked' | 'same' | 'different'
}

export type HistoryQuery = {
  key: string
  cursor?: string
}

export type HistoryPage = {
  history: OperationEntry[]
  more?: string
}

export type LedgerOptions = {
  cacheBytes?: number
  artifactTtlMs?: number
  recordTtlMs?: number
  cursorTtlMs?: number
  maxReplyBytes?: number
  maxOperationsPerScope?: number
  outputBytes?: number
}

type InternalRecord = {
  receipt: string
  key: string
  scope: string
  tool: Name
  digest: string
  append?: boolean
  entry: OperationEntry
  lifecycle: LifecycleLog
  inputPage?: string
  predecessorKey?: string
  parentRoot?: string
  seq: number
  createdAt: number
  expiresAt?: number
  settledReply?: Reply
  replyBytes: number
  waiters: Array<() => void>
}

type HistoryCursor = {
  key: string
  expiresAt: number
  page: HistoryPage
}

const VALID_NEXT_FOR_SENT = new Set<Recovery>(['outcome', 'status', 'wait', 'stop', 'reconcile', 'handoff'])
const VALID_NEEDS_FOR_SENT = new Set<Needs>(['status', 'reconcile', 'handoff'])

function makePredecessorKey(item: string | undefined, page: string): string {
  return item ? `${item}\0${page}` : page
}

function toPublicRecord(rec: InternalRecord): OperationRecord {
  return {
    receipt: rec.receipt,
    key: rec.key,
    scope: rec.scope,
    tool: rec.tool,
    entry: structuredClone(rec.entry),
    ...(rec.inputPage ? { inputPage: rec.inputPage } : {}),
    ...(rec.parentRoot ? { parentRoot: rec.parentRoot } : {}),
    seq: rec.seq,
    createdAt: rec.createdAt,
    ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
  }
}

function redactedEntry(entry: OperationEntry): OperationEntry {
  const redacted: OperationEntry = {
    key: entry.key,
    receipt: entry.receipt,
    tool: entry.tool,
    state: entry.state,
    effect: entry.effect,
  }
  reviewEntry(redacted, { redacted: true })
  return redacted
}

function cloneReplyForReplay(rec: InternalRecord): Reply {
  if (!rec.settledReply) {
    fail('EXPIRED', 'recover', 'unknown', 'reconcile', { key: rec.key, receipt: rec.receipt })
  }
  const cloned = structuredClone(rec.settledReply)
  if (cloned.data.ok === true) {
    cloned.data = { ...cloned.data, replayed: true }
  }
  return cloned
}

function buildSettledEntry(
  rec: InternalRecord,
  reply: Reply,
  patch: Partial<OperationEntry>,
): OperationEntry {
  const prev = rec.entry
  const data = reply.data
  const ok = data.ok === true

  let effect: Effect
  if (patch.effect !== undefined) {
    effect = patch.effect
  } else if (ok) {
    effect = 'done'
  } else if (
    data.effect === 'none' ||
    data.effect === 'partial' ||
    data.effect === 'unknown' ||
    data.effect === 'done'
  ) {
    effect = data.effect
  } else {
    effect = prev.state === 'queued' ? 'none' : 'unknown'
  }

  // Once dispatched (sent/pending), effect can NEVER regress back to 'none'.
  if ((prev.state === 'sent' || prev.state === 'pending') && effect === 'none') {
    effect = 'unknown'
  }

  const next: OperationEntry = {
    key: prev.key,
    receipt: prev.receipt,
    tool: prev.tool,
    state: 'settled',
    effect,
  }

  const task = prev.task ?? patch.task ?? (typeof data.task === 'string' ? data.task : undefined)
  const item = prev.item ?? patch.item ?? (typeof data.item === 'string' ? data.item : undefined)
  const profile = prev.profile ?? patch.profile ?? (typeof data.profile === 'string' ? data.profile : undefined)
  const scope = prev.scope ?? patch.scope

  if (task !== undefined) next.task = task
  if (item !== undefined) next.item = item
  if (profile !== undefined) next.profile = profile
  if (scope !== undefined) next.scope = scope
  if (rec.append && data.batch) next.batch = structuredClone(data.batch as OperationEntry['batch'])

  const page = patch.page ?? (typeof data.page === 'string' ? data.page : undefined)
  if (page !== undefined) next.page = page

  const title = patch.title ?? (typeof data.title === 'string' ? data.title : undefined)
  const url = patch.url ?? (typeof data.url === 'string' ? data.url : undefined)
  const doc = patch.document ?? (typeof data.document === 'string' ? data.document : undefined)
  if (title !== undefined) next.title = title
  if (url !== undefined) next.url = url
  if (doc !== undefined) next.document = doc

  const after = patch.after ?? (typeof data.after === 'string' ? data.after : undefined)
  if (after !== undefined) next.after = after

  const events = patch.events ?? (Array.isArray(data.events) ? (data.events as EventInfo[]) : undefined)
  if (events !== undefined) next.events = structuredClone(events)

  const report = patch.report ?? (data.report && typeof data.report === 'object' ? (data.report as Report) : undefined)
  if (report !== undefined) next.report = structuredClone(report)

  const artifact =
    patch.artifact ??
    (data.artifact && typeof data.artifact === 'object' ? (data.artifact as ArtifactInfo) : undefined)
  if (artifact !== undefined) next.artifact = structuredClone(artifact)

  // Prefix fields are strictly for `fill`
  if (rec.tool === 'fill') {
    const completed = patch.completed ?? (typeof data.completed === 'number' ? data.completed : undefined)
    const total =
      patch.total ??
      (typeof data.total === 'number'
        ? data.total
        : effect === 'done' && completed !== undefined
          ? completed
          : undefined)
    const failedIndex = patch.failedIndex ?? (typeof data.failedIndex === 'number' ? data.failedIndex : undefined)
    const uncertainIndex =
      patch.uncertainIndex ?? (typeof data.uncertainIndex === 'number' ? data.uncertainIndex : undefined)
    if (effect !== 'none') {
      if (completed !== undefined) next.completed = completed
      if (total !== undefined) next.total = total
      if (failedIndex !== undefined && uncertainIndex === undefined) next.failedIndex = failedIndex
      if (uncertainIndex !== undefined && failedIndex === undefined) next.uncertainIndex = uncertainIndex
    } else if (completed === 0 && uncertainIndex === undefined) {
      next.completed = 0
      if (total !== undefined) next.total = total
      if (failedIndex === 0) next.failedIndex = 0
    }
  }

  // Only carry a prompt onto a settled entry when it is a NEW prompt returned by a settled/done operation.
  const prompt =
    patch.pending ?? (ok && data.pending && typeof data.pending === 'object' ? (data.pending as PromptInfo) : undefined)
  const needs = patch.needs ?? (typeof data.needs === 'string' ? (data.needs as Needs) : undefined)
  if (prompt && effect === 'done' && next.page) {
    next.pending = structuredClone(prompt)
    next.needs = 'answer'
  } else if (needs && needs !== 'answer') {
    next.needs = needs
  }

  if (!ok) {
    const code = patch.code ?? (typeof data.code === 'string' ? data.code : undefined)
    const stage = patch.stage ?? (typeof data.stage === 'string' ? data.stage : undefined)
    const recovery = patch.next ?? (typeof data.next === 'string' ? (data.next as Recovery) : undefined)
    if (code !== undefined) next.code = code
    if (stage !== undefined) next.stage = stage
    if (recovery !== undefined) next.next = recovery
  } else {
    if (patch.code !== undefined) next.code = patch.code
    if (patch.stage !== undefined) next.stage = patch.stage
    if (patch.next !== undefined) next.next = patch.next
  }

  // Enforce safe recovery hints for settled/unknown and settled/partial
  if ((effect === 'unknown' || next.uncertainIndex !== undefined) && next.next !== 'stop' && next.next !== 'handoff') {
    next.next = 'reconcile'
  }
  if (effect === 'unknown' && next.needs !== undefined && !VALID_NEEDS_FOR_SENT.has(next.needs)) {
    delete next.needs
  }

  if (patch.expiresAt !== undefined) next.expiresAt = patch.expiresAt
  return next
}

export class Ledger {
  readonly artifacts: ArtifactStore
  private readonly secret = randomBytes(32)
  private scopes = new Map<string, Map<string, InternalRecord>>()
  private byReceipt = new Map<string, InternalRecord>()
  private byKey = new Map<string, InternalRecord[]>()
  private predecessors = new Map<string, InternalRecord>()
  private taskRootKeys = new Map<string, Set<string>>()
  private ordered: InternalRecord[] = []
  private historyCursors = new Map<string, HistoryCursor>()
  private nextSeq = 1
  private totalReplyBytes = 0
  private readonly recordTtlMs: number
  private readonly cursorTtlMs: number
  private readonly maxReplyBytes: number
  private readonly maxOperationsPerScope: number
  private readonly outputBytes: number

  constructor(options: LedgerOptions = {}) {
    this.artifacts = new ArtifactStore({
      cacheBytes: options.cacheBytes,
      ttlMs: options.artifactTtlMs,
    })
    this.recordTtlMs = options.recordTtlMs ?? DEFAULT_RECORD_TTL_MS
    this.cursorTtlMs = options.cursorTtlMs ?? DEFAULT_CURSOR_TTL_MS
    this.maxReplyBytes = options.maxReplyBytes ?? DEFAULT_MAX_REPLY_BYTES
    this.maxOperationsPerScope = options.maxOperationsPerScope ?? DEFAULT_MAX_OPERATIONS_PER_SCOPE
    this.outputBytes = options.outputBytes ?? 16384
  }

  digest(tool: string, args: unknown): string {
    return createHmac('sha256', this.secret)
      .update(canonical({ tool, args }))
      .digest('hex')
  }

  private linkTaskScope(rec: InternalRecord, task: string): void {
    const taskScope = `task:${task}`
    let ops = this.scopes.get(taskScope)
    if (!ops) this.scopes.set(taskScope, (ops = new Map()))
    if (!ops.has(rec.key)) ops.set(rec.key, rec)
    if (rec.scope === 'root') {
      let roots = this.taskRootKeys.get(task)
      if (!roots) this.taskRootKeys.set(task, (roots = new Set()))
      roots.add(rec.key)
    }
  }

  private transitionToExpired(rec: InternalRecord, now: number): void {
    if (rec.entry.state !== 'settled') return
    const expiresAt = rec.expiresAt ?? now
    const tombstone: OperationEntry = {
      key: rec.entry.key,
      receipt: rec.entry.receipt,
      tool: rec.entry.tool,
      state: 'expired',
      effect: 'unknown',
      code: 'EXPIRED',
      next: 'reconcile',
      expiresAt,
    }
    rec.lifecycle = logStep(rec.lifecycle, tombstone)
    rec.entry = rec.lifecycle.last
    rec.expiresAt = expiresAt
    if (rec.replyBytes > 0) {
      this.totalReplyBytes -= rec.replyBytes
      rec.replyBytes = 0
    }
    rec.settledReply = undefined
  }

  prune(now = Date.now()): void {
    this.artifacts.prune(now)
    for (const [id, cursor] of this.historyCursors) {
      if (cursor.expiresAt <= now) this.historyCursors.delete(id)
    }
    for (const rec of this.ordered) {
      if (rec.entry.state === 'settled' && rec.expiresAt !== undefined && rec.expiresAt <= now) {
        this.transitionToExpired(rec, now)
      }
    }
  }

  private evictRepliesIfNeeded(protect: InternalRecord): void {
    if (this.totalReplyBytes <= this.maxReplyBytes) return
    const target = Math.floor(this.maxReplyBytes * 0.75)
    const now = Date.now()
    for (const rec of this.ordered) {
      if (this.totalReplyBytes <= target) break
      if (rec === protect || rec.entry.state !== 'settled' || rec.replyBytes === 0) continue
      this.transitionToExpired(rec, now)
    }
  }

  reserve(spec: ReserveSpec): ReserveResult {
    this.prune()
    const digest = this.digest(spec.tool, spec.args)
    let ops = this.scopes.get(spec.scope)
    const existing = ops?.get(spec.key)

    if (existing) {
      const sameOwner =
        (!spec.task || !existing.entry.task || spec.task === existing.entry.task) &&
        (!spec.item || !existing.entry.item || spec.item === existing.entry.item)
      if (existing.tool !== spec.tool || existing.digest !== digest || !sameOwner) {
        fail('KEY_CONFLICT', 'reserve', 'none', 'outcome')
      }
      if (existing.entry.state === 'expired') {
        fail('EXPIRED', 'recover', 'unknown', 'reconcile', {
          key: existing.key,
          receipt: existing.receipt,
        })
      }
      if (existing.entry.state === 'queued' || existing.entry.state === 'sent') {
        return { status: 'in_flight', record: toPublicRecord(existing) }
      }
      if (existing.entry.state === 'pending') {
        return { status: 'pending', record: toPublicRecord(existing) }
      }
      return {
        status: 'replay',
        reply: cloneReplyForReplay(existing),
        record: toPublicRecord(existing),
      }
    }

    // Enforce unique predecessor for page writes carrying `page`.
    let predecessorKey: string | undefined
    if (spec.page !== undefined) {
      predecessorKey = makePredecessorKey(spec.item, spec.page)
      const holder = this.predecessors.get(predecessorKey)
      if (holder) {
        if (holder.entry.state === 'queued' || holder.entry.state === 'sent') {
          fail('BUSY', 'reserve', 'none', 'wait')
        }
        fail('STALE_PAGE', 'locate', 'none', 'status', { reason: `Predecessor consumed by receipt ${holder.receipt}.` })
      }
    }

    if (!ops) this.scopes.set(spec.scope, (ops = new Map()))
    if (ops.size >= this.maxOperationsPerScope) {
      fail('OVER_BUDGET', 'reserve', 'none', 'stop')
    }

    const receipt = token('rcpt')
    const initial: OperationEntry = {
      key: spec.key,
      receipt,
      tool: spec.tool,
      state: 'queued',
      effect: 'none',
      scope: spec.scope,
      ...(spec.task ? { task: spec.task } : {}),
      ...(spec.item ? { item: spec.item } : {}),
      ...(spec.profile ? { profile: spec.profile } : {}),
    }
    const lifecycle = logStep(null, initial)

    const rec: InternalRecord = {
      receipt,
      key: spec.key,
      scope: spec.scope,
      tool: spec.tool,
      digest,
      append: spec.tool === 'group' && Array.isArray((spec.args as { append?: unknown })?.append),
      entry: lifecycle.last,
      lifecycle,
      ...(spec.page ? { inputPage: spec.page } : {}),
      ...(predecessorKey ? { predecessorKey } : {}),
      ...(spec.parentRoot ? { parentRoot: spec.parentRoot } : {}),
      seq: this.nextSeq++,
      createdAt: Date.now(),
      replyBytes: 0,
      waiters: [],
    }

    ops.set(spec.key, rec)
    this.byReceipt.set(receipt, rec)
    const keyList = this.byKey.get(spec.key)
    if (keyList) keyList.push(rec)
    else this.byKey.set(spec.key, [rec])
    this.ordered.push(rec)

    if (predecessorKey) {
      this.predecessors.set(predecessorKey, rec)
    }
    if (spec.task) {
      this.linkTaskScope(rec, spec.task)
    }

    return { status: 'reserved', record: toPublicRecord(rec) }
  }

  private requireRecord(receipt: string): InternalRecord {
    const rec = this.byReceipt.get(receipt)
    if (!rec) fail('NOT_FOUND', 'locate', 'none', 'status')
    return rec
  }

  bindTask(receipt: string, task: string, item?: string, profile?: string): OperationEntry {
    const rec = this.requireRecord(receipt)
    if (rec.entry.state === 'expired') fail('EXPIRED', 'recover', 'unknown', 'reconcile')
    if (rec.entry.task !== undefined && rec.entry.task !== task) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    }
    if (item !== undefined && rec.entry.item !== undefined && rec.entry.item !== item) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    }
    if (profile !== undefined && rec.entry.profile !== undefined && rec.entry.profile !== profile) {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    }
    const updated: OperationEntry = {
      ...rec.entry,
      task,
      ...(item !== undefined ? { item } : {}),
      ...(profile !== undefined ? { profile } : {}),
    }
    reviewEntry(updated)
    rec.entry = structuredClone(updated)
    rec.lifecycle = { last: structuredClone(updated), used: [...rec.lifecycle.used] }
    this.linkTaskScope(rec, task)
    return structuredClone(rec.entry)
  }

  markSent(receipt: string, patch: Partial<OperationEntry> = {}): OperationEntry {
    const rec = this.requireRecord(receipt)
    const prev = rec.entry
    const next: OperationEntry = {
      key: prev.key,
      receipt: prev.receipt,
      tool: prev.tool,
      state: 'sent',
      effect: 'unknown',
      ...(prev.task ?? patch.task ? { task: prev.task ?? patch.task } : {}),
      ...(prev.item ?? patch.item ? { item: prev.item ?? patch.item } : {}),
      ...(prev.profile ?? patch.profile ? { profile: prev.profile ?? patch.profile } : {}),
      ...(prev.scope ?? patch.scope ? { scope: prev.scope ?? patch.scope } : {}),
      ...(patch.stage ? { stage: patch.stage } : {}),
      ...(patch.next && VALID_NEXT_FOR_SENT.has(patch.next) ? { next: patch.next } : {}),
      ...(patch.needs && VALID_NEEDS_FOR_SENT.has(patch.needs) ? { needs: patch.needs } : {}),
    }
    rec.lifecycle = logStep(rec.lifecycle, next)
    rec.entry = rec.lifecycle.last
    if (rec.entry.task) this.linkTaskScope(rec, rec.entry.task)
    return structuredClone(rec.entry)
  }

  markPending(
    receipt: string,
    prompt: PromptInfo,
    limitedPage: string,
    patch: Partial<OperationEntry> = {},
  ): OperationEntry {
    const rec = this.requireRecord(receipt)
    const prev = rec.entry
    const next: OperationEntry = {
      key: prev.key,
      receipt: prev.receipt,
      tool: prev.tool,
      state: 'pending',
      effect: 'unknown',
      page: limitedPage,
      pending: structuredClone(prompt),
      next: 'answer',
      needs: 'answer',
      ...(prev.task ?? patch.task ? { task: prev.task ?? patch.task } : {}),
      ...(prev.item ?? patch.item ? { item: prev.item ?? patch.item } : {}),
      ...(prev.profile ?? patch.profile ? { profile: prev.profile ?? patch.profile } : {}),
      ...(prev.scope ?? patch.scope ? { scope: prev.scope ?? patch.scope } : {}),
      ...(patch.stage ? { stage: patch.stage } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.url !== undefined ? { url: patch.url } : {}),
      ...(patch.document !== undefined ? { document: patch.document } : {}),
      ...(patch.events ? { events: structuredClone(patch.events) } : {}),
      ...(patch.after ? { after: patch.after } : {}),
    }
    rec.lifecycle = logStep(rec.lifecycle, next)
    rec.entry = rec.lifecycle.last
    return structuredClone(rec.entry)
  }

  markAnswered(receipt: string, promptId: string): OperationEntry {
    const rec = this.requireRecord(receipt)
    const prev = rec.entry
    const next: OperationEntry = {
      key: prev.key,
      receipt: prev.receipt,
      tool: prev.tool,
      state: 'sent',
      effect: 'unknown',
      next: 'outcome',
      ...(prev.task ? { task: prev.task } : {}),
      ...(prev.item ? { item: prev.item } : {}),
      ...(prev.profile ? { profile: prev.profile } : {}),
      ...(prev.scope ? { scope: prev.scope } : {}),
    }
    try {
      rec.lifecycle = logStep(rec.lifecycle, next, promptId)
    } catch {
      fail('STALE_PROMPT', 'locate', 'none', 'status')
    }
    rec.entry = rec.lifecycle.last
    return structuredClone(rec.entry)
  }

  settle(receipt: string, reply: Reply, entryPatch: Partial<OperationEntry> = {}): OperationEntry {
    const rec = this.requireRecord(receipt)
    const next = buildSettledEntry(rec, reply, entryPatch)
    rec.lifecycle = logStep(rec.lifecycle, next)
    rec.entry = rec.lifecycle.last
    const cloned = structuredClone(reply)
    const newBytes = jsonBytes(cloned)
    this.totalReplyBytes += newBytes - rec.replyBytes
    rec.replyBytes = newBytes
    rec.settledReply = cloned
    if (rec.entry.task) this.linkTaskScope(rec, rec.entry.task)
    this.evictRepliesIfNeeded(rec)
    const waiters = rec.waiters.splice(0, rec.waiters.length)
    for (const wake of waiters) wake()
    return structuredClone(rec.entry)
  }

  releasePredecessorOnNotSent(
    receipt: string,
    reply?: Reply,
    entryPatch: Partial<OperationEntry> = {},
  ): OperationEntry {
    const rec = this.requireRecord(receipt)
    if (rec.entry.state === 'queued') {
      const failureReply: Reply = reply ?? {
        data: {
          ok: false,
          code: entryPatch.code ?? 'TOOL_FAILED',
          stage: entryPatch.stage ?? 'validate',
          effect: 'none',
          next: entryPatch.next ?? 'fix',
          key: rec.key,
          receipt: rec.receipt,
          ...(rec.entry.task ? { task: rec.entry.task } : {}),
          ...(rec.entry.item ? { item: rec.entry.item } : {}),
        },
      }
      this.settle(receipt, failureReply, { ...entryPatch, effect: 'none' })
    } else if (!(rec.entry.state === 'settled' && rec.entry.effect === 'none')) {
      fail('STATE_INVALID', 'reserve', 'unknown', 'outcome')
    }
    if (rec.predecessorKey && this.predecessors.get(rec.predecessorKey) === rec) {
      this.predecessors.delete(rec.predecessorKey)
    }
    return structuredClone(rec.entry)
  }

  expireRecord(receipt: string): OperationEntry | undefined {
    const rec = this.byReceipt.get(receipt)
    if (!rec) return undefined
    this.transitionToExpired(rec, Date.now())
    return structuredClone(rec.entry)
  }

  expireTask(taskId: string, ttlMs = this.recordTtlMs): void {
    const now = Date.now()
    const deadline = now + ttlMs
    for (const rec of this.ordered) {
      if (rec.entry.task === taskId) {
        rec.expiresAt = rec.expiresAt === undefined ? deadline : Math.min(rec.expiresAt, deadline)
      }
    }
    this.artifacts.expireTask(taskId)
    this.prune(now)
  }

  waitFor(receipt: string, signal?: AbortSignal): Promise<OperationRecord> {
    const rec = this.requireRecord(receipt)
    if (rec.entry.state === 'settled' || rec.entry.state === 'expired' || rec.entry.state === 'pending') {
      return Promise.resolve(toPublicRecord(rec))
    }
    if (signal?.aborted) {
      return Promise.reject(new AsideError({ ok: false, code: 'CANCELLED', stage: 'cancel', effect: 'none', next: 'status' }))
    }
    return new Promise<OperationRecord>((resolve, reject) => {
      const onDone = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(toPublicRecord(rec))
      }
      const onAbort = () => {
        const idx = rec.waiters.indexOf(onDone)
        if (idx >= 0) rec.waiters.splice(idx, 1)
        reject(new AsideError({ ok: false, code: 'CANCELLED', stage: 'cancel', effect: 'none', next: 'status' }))
      }
      rec.waiters.push(onDone)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  getByReceipt(receipt: string): OperationEntry | undefined {
    this.prune()
    const rec = this.byReceipt.get(receipt)
    return rec ? structuredClone(rec.entry) : undefined
  }

  getByKey(key: string, scope?: string): OperationEntry | undefined {
    this.prune()
    if (scope !== undefined) {
      const rec = this.scopes.get(scope)?.get(key)
      return rec ? structuredClone(rec.entry) : undefined
    }
    const list = this.byKey.get(key)
    if (!list || list.length === 0) return undefined
    return structuredClone(list[list.length - 1].entry)
  }

  outcome(query: OutcomeQuery, validators?: InputValidatorMap): OutcomeReply {
    this.prune()
    if (validators) {
      try {
        checkInvariants('outcome', query as Record<string, unknown>, validators)
      } catch (e) {
        const code = e instanceof Error ? e.message : 'INVALID_ARGUMENT'
        fail(code)
      }
    } else if (query.expect) {
      const { tool, args } = query.expect
      const def = byName.get(tool)
      if (!def || (def.action !== 'root' && def.action !== 'page')) fail('INVALID_EXPECT')
      if (!args || typeof args !== 'object' || Array.isArray(args)) fail('INVALID_EXPECT')
      if (query.key && args.key !== query.key) fail('KEY_MISMATCH')
    }

    let rec: InternalRecord | undefined
    if (query.receipt) {
      rec = this.byReceipt.get(query.receipt)
    } else if (query.key) {
      const matches = this.byKey.get(query.key)
      if (matches && matches.length === 1) {
        rec = matches[0]
      } else if (matches && matches.length > 1) {
        if (query.expect) {
          const expectedDigest = this.digest(query.expect.tool, query.expect.args)
          rec =
            matches.find(
              (m) =>
                m.entry.state !== 'expired' &&
                m.tool === query.expect!.tool &&
                m.digest === expectedDigest,
            ) ?? matches[matches.length - 1]
        } else {
          fail('AMBIGUOUS', 'locate', 'none', 'choose')
        }
      }
    } else {
      fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
    }

    if (!rec) fail('NOT_FOUND', 'locate', 'none', 'status')

    if (!query.expect) {
      return {
        ok: true,
        operation: structuredClone(rec.entry),
        match: 'unchecked',
      }
    }

    // Expired tombstones cannot confirm match === 'same'.
    if (rec.entry.state === 'expired') {
      return {
        ok: true,
        operation: redactedEntry(rec.entry),
        match: 'different',
      }
    }

    const expectedDigest = this.digest(query.expect.tool, query.expect.args)
    if (query.expect.tool === rec.tool && expectedDigest === rec.digest) {
      return {
        ok: true,
        operation: structuredClone(rec.entry),
        match: 'same',
      }
    }

    return {
      ok: true,
      operation: redactedEntry(rec.entry),
      match: 'different',
    }
  }

  history(
    query: HistoryQuery,
    options: { pageSize?: number; outputBytes?: number; envelope?: object } = {},
  ): HistoryPage {
    const now = Date.now()
    this.prune(now)

    if (query.cursor) {
      const saved = this.historyCursors.get(query.cursor)
      if (!saved || saved.expiresAt <= now) {
        this.historyCursors.delete(query.cursor)
        fail('EXPIRED', 'locate', 'none', 'status')
      }
      if (saved.key !== query.key) {
        fail('INVALID_ARGUMENT', 'validate', 'none', 'fix')
      }
      return structuredClone(saved.page)
    }

    const rootKey = query.key
    const exactMatches = this.byKey.get(rootKey) ?? []
    const matchedTasks = new Set<string>()
    for (const rec of exactMatches) {
      if (rec.entry.task) matchedTasks.add(rec.entry.task)
    }
    for (const [taskId, roots] of this.taskRootKeys) {
      if (roots.has(rootKey)) matchedTasks.add(taskId)
    }

    const prefix = rootKey + '.'
    const seenReceipts = new Set<string>()
    const matchedEntries: OperationEntry[] = []

    for (const rec of this.ordered) {
      const isExact = rec.key === rootKey
      const isExplicitChild = rec.parentRoot === rootKey
      const isTaskDescendant =
        rec.entry.task !== undefined &&
        matchedTasks.has(rec.entry.task) &&
        rec.key.startsWith(prefix)
      if (!isExact && !isExplicitChild && !isTaskDescendant) continue
      if (seenReceipts.has(rec.receipt)) continue
      seenReceipts.add(rec.receipt)
      matchedEntries.push(structuredClone(rec.entry))
    }

    const maxEntries = Math.max(1, Math.min(options.pageSize ?? MAX_HISTORY_PAGE_ENTRIES, MAX_HISTORY_PAGE_ENTRIES))
    const limit = options.outputBytes ?? this.outputBytes
    const pages: HistoryPage[] = []
    let current: OperationEntry[] = []
    const more = token('hcur')
    const fits = (history: OperationEntry[]) => jsonBytes({ ...options.envelope, history, more }) <= limit
    for (const entry of matchedEntries) {
      if (current.length && (current.length >= maxEntries || !fits([...current, entry]))) {
        pages.push({ history: current })
        current = []
      }
      if (!fits([entry])) {
        // Keep identity, lifecycle and recovery even when optional evidence cannot fit.
        delete entry.events
        delete entry.report
        delete entry.artifact
        delete entry.title
        delete entry.url
        delete entry.document
      }
      if (!fits([entry])) {
        delete entry.profile
        delete entry.after
        if (entry.pending) {
          const { id, kind, type, multiple } = entry.pending
          entry.pending = { id, kind, type, multiple }
        }
      }
      // Batch details remain available by receipt via outcome.
      if (!fits([entry])) delete entry.batch
      if (!fits([entry])) delete entry.scope
      if (!fits([entry])) fail('OVER_BUDGET', 'encode', 'none', 'fix')
      current.push(entry)
    }
    if (current.length > 0 || pages.length === 0) {
      pages.push({ history: current })
    }

    if (pages.length > 1) {
      while (this.historyCursors.size + pages.length - 1 > MAX_HISTORY_CURSORS) {
        const oldest = this.historyCursors.keys().next().value
        if (oldest === undefined) break
        this.historyCursors.delete(oldest)
      }
      const expiresAt = now + this.cursorTtlMs
      for (let i = pages.length - 1; i > 0; i--) {
        const cursorId = token('hcur')
        this.historyCursors.set(cursorId, {
          key: rootKey,
          expiresAt,
          page: pages[i],
        })
        pages[i - 1].more = cursorId
      }
    }

    return structuredClone(pages[0])
  }

  taskHistory(taskId: string, limit = MAX_HISTORY_PAGE_ENTRIES): OperationEntry[] {
    this.prune()
    const cap = Math.max(1, Math.min(limit, MAX_HISTORY_PAGE_ENTRIES))
    const matched: OperationEntry[] = []
    const seen = new Set<string>()
    for (let i = this.ordered.length - 1; i >= 0 && matched.length < cap; i--) {
      const rec = this.ordered[i]
      if (rec.entry.task !== taskId || seen.has(rec.receipt)) continue
      seen.add(rec.receipt)
      matched.push(structuredClone(rec.entry))
    }
    matched.reverse()
    return matched
  }
}
