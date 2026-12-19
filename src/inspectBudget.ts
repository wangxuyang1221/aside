// Budget complete MCP JSON values. Offsets always refer to the immutable source.
import { fail, jsonBytes } from './errors.js'
import type { InspectResult, DiffChange } from './observe.js'
import type { NodeInfo } from './tools.js'

export type Reservation = { artifact: string; expiresAt: number }
export type Fragment = {
  part: 'node' | 'link' | 'insert' | 'frame' | 'focus' | 'title' | 'url'
  index: number
  offset: number
  data: string
  last: boolean
}
export type Position = { offset: number; metadata: number; tail?: number; fragment?: number; metaFragment?: boolean }
type Budget = { limit: number; after: string; more: string; artifact?: Reservation }

export function envelopeBytes(wire: object, reservation?: Reservation, after?: string, body?: string) {
  const data = after === undefined ? wire : { ...wire, after }
  const artifact = reservation && {
    ...reservation, bytes: body === undefined ? jsonBytes(data) : Buffer.byteLength(body),
    mime: body === undefined ? 'application/json' : 'text/plain', sha256: '0'.repeat(64),
  }
  return jsonBytes({ ok: true, ...data, artifact })
}

function largest(max: number, fits: (n: number) => boolean): number {
  if (max <= 0 || fits(max)) return max
  let lo = 0
  let hi = max
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid
  }
  return lo
}

// Check the final candidate separately as dropping "more" makes the last step non-monotone.
export function fitText(text: string, start: number, limit: number, fits: (data: string, last: boolean) => boolean) {
  const end = (n: number) => {
    const i = start + n
    return i < text.length && /[\uDC00-\uDFFF]/.test(text[i]) && /[\uD800-\uDBFF]/.test(text[i - 1]) ? i - 1 : i
  }
  const length = largest(Math.min(limit, text.length - start), n =>
    fits(text.slice(start, end(n)), end(n) === text.length))
  return text.slice(start, end(length))
}

type Meta = { key: string; index: number; value: unknown; part?: Fragment['part']; array?: boolean }

function metadata(source: InspectResult) {
  const items: Meta[] = []
  for (const key of ['frames', 'frameGaps', 'gaps', 'signals'] as const) {
    source[key]?.forEach((value, index) =>
      items.push({ key, value, index, array: true, part: key === 'frames' ? 'frame' : undefined }))
  }
  for (const key of ['focus', 'title', 'url'] as const) {
    if (source[key] !== undefined) items.push({ key, value: source[key], index: 0, part: key })
  }
  return items
}

function skeleton(node: NodeInfo) {
  const { frame, childFrame, ref, link, replaceRef, role, depth } = node
  return { frame, childFrame, ref, link, replaceRef, role, depth }
}

export function packInspect(source: InspectResult, budget: Budget, position: Position = { offset: 0, metadata: 0 }) {
  const { kind, page, version, document } = source
  const { limit, artifact, after, more } = budget
  const pos = { ...position }
  const meta = metadata(source)
  const rows: unknown[] = []
  const wire: Record<string, unknown> = { kind, page, version, document }
  if (kind === 'tree') Object.assign(wire, { total: source.total ?? source.nodes.length, nodes: rows })
  if (kind === 'links') wire.links = rows
  if (kind === 'diff') Object.assign(wire, { base: source.base, changes: rows })
  if (kind === 'text') wire.text = ''
  if (kind === 'exists') wire.exists = source.exists
  const length = kind === 'tree' ? source.nodes.length : kind === 'links' ? source.links.length :
    kind === 'text' ? source.text.length : kind === 'diff' ? source.changes.length : 0
  const fits = (candidate: object, last: boolean) =>
    envelopeBytes(last ? candidate : { ...candidate, more }, artifact, after) <= limit
  const done = () => pos.offset === length && pos.metadata === meta.length
  const result = () => {
    if (!done()) wire.more = more
    if (envelopeBytes(wire, artifact, after) > limit) fail('OVER_BUDGET', 'encode', 'none', 'fix')
    return { wire: wire as InspectResult, next: done() ? undefined : pos }
  }
  const fragment = (part: Fragment['part'], index: number, item: unknown, final: boolean) => {
    const offset = pos.fragment ?? 0
    const json = JSON.stringify(item)
    const make = (data: string, last: boolean) => ({ part, index, offset, data, last })
    const data = fitText(json, offset, limit, (data, last) =>
      fits({ ...wire, fragments: [make(data, last)] }, final && last))
    if (!data) fail('OVER_BUDGET', 'encode', 'none', 'fix')
    const last = data.length + offset === json.length
    wire.fragments = [make(data, last)]
    pos.fragment = last ? undefined : offset + data.length
    return last
  }
  // A split hunk is applied from the tail. Only the first splice removes old nodes.
  function splice(change: DiffChange, count: number, compact = false) {
    const end = pos.tail ?? change.insert.length
    const insert = change.insert.slice(end - count, end)
    return { index: change.index, remove: pos.tail === undefined ? change.remove : 0,
      insert: compact ? insert.map(skeleton) : insert }
  }
  const payload = () => {
    const i = pos.offset
    const final = i + 1 === length && pos.metadata === meta.length
    if (source.kind === 'text') {
      const chunk = String.fromCodePoint(source.text.codePointAt(i)!)
      if (!chunk) fail('OVER_BUDGET', 'encode', 'none', 'fix')
      wire.text = chunk
      pos.offset += chunk.length
      return
    }
    if (source.kind === 'exists') return
    if (source.kind === 'diff') {
      const change = source.changes[i]
      const end = pos.tail ?? change.insert.length
      const n = largest(Math.min(end, limit), count =>
        fits({ ...wire, changes: [splice(change, count)] }, final && count === end))
      if (end && (!n || pos.fragment)) {
        if (!pos.fragment) rows.push(splice(change, 1, true))
        // The skeleton stays at the splice index until its last fragment is applied.
        if (!fragment('insert', change.index, change.insert[end - 1], final && end === 1)) return
        pos.tail = end - 1
      } else {
        rows.push(splice(change, n))
        pos.tail = end - n
      }
      if (!pos.tail) { pos.offset++; delete pos.tail }
      return
    }
    const item = source.kind === 'tree' ? source.nodes[i] : source.links[i]
    rows.push(item)
    if (pos.fragment || !fits(wire, final)) {
      rows.length = 0
      if (!pos.fragment) rows.push('role' in item ? skeleton(item) : { link: item.link, ref: item.ref, text: '' })
      if (!fragment(source.kind === 'tree' ? 'node' : 'link', i, item, final)) return
    }
    pos.offset++
  }

  if (!pos.metaFragment && pos.offset < length) {
    payload()
    if (wire.fragments || pos.tail) return result()
  }
  while (pos.metadata < meta.length) {
    const { key, value, part, index, array } = meta[pos.metadata]
    const put = (v: unknown) => array ? [...(wire[key] as unknown[] ?? []), v] : v
    const final = pos.metadata + 1 === meta.length && pos.offset === length
    const candidate = put(value)
    if (!pos.metaFragment && fits({ ...wire, [key]: candidate }, final)) {
      wire[key] = candidate
      pos.metadata++
      continue
    }
    if (pos.metadata !== position.metadata || pos.offset !== position.offset) break
    if (!part) fail('OVER_BUDGET', 'encode', 'none', 'fix')
    if (!pos.fragment && part === 'frame') {
      const frame = source.frames![index]
      wire.frames = [{ id: frame.id, parent: frame.parent, accessible: frame.accessible }]
    }
    if (!pos.fragment && part === 'focus') {
      const { frame, receiver, role } = source.focus!
      wire.focus = { frame, receiver, role }
    }
    pos.metaFragment = !fragment(part, index, value, final)
    if (!pos.metaFragment) pos.metadata++
    return result()
  }
  if (source.kind === 'text' && position.offset < length) {
    const chunk = fitText(source.text, position.offset, limit, (text, last) =>
      fits({ ...wire, text }, last && pos.metadata === meta.length))
    if (!chunk) fail('OVER_BUDGET', 'encode', 'none', 'fix')
    wire.text = chunk
    pos.offset = position.offset + chunk.length
  }
  if (pos.offset < length && (kind === 'tree' || kind === 'links' || kind === 'diff')) {
    const key = kind === 'tree' ? 'nodes' : kind === 'links' ? 'links' : 'changes'
    const all = kind === 'tree' ? source.nodes : kind === 'links' ? source.links : source.changes
    const slice = (n: number) => all.slice(pos.offset, pos.offset + n)
    const n = largest(Math.min(length - pos.offset, limit), count =>
      fits({ ...wire, [key]: [...rows, ...slice(count)] }, pos.offset + count === length && pos.metadata === meta.length))
    rows.push(...slice(n))
    pos.offset += n
  }
  return result()
}
