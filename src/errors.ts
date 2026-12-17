import { randomBytes } from 'node:crypto'
import type { Effect, Name, Output } from './tools.js'

export const inlineLimit = 32 * 1024
export const jsonBytes = (data: object) => Buffer.byteLength(JSON.stringify(data))
export const token = (kind: string) => kind + '_' + randomBytes(18).toString('base64url')
export type Report = Omit<Output<'end'>, 'op'>
export type Fact = { item: string; tabId?: number; retained: boolean; reason: string }
export type Fault = { code: string; stage: string; effect: Effect; pages?: Fact[]; completed?: number }
export class Failure extends Error {
  constructor(
    readonly fault: Fault,
    readonly report?: Report,
  ) {
    super(fault.code)
  }
}
export function fail(code: string, stage = 'validate', effect: Effect = 'none'): never {
  throw new Failure({ code, stage, effect })
}
export function errorCode(error: unknown) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,48}$/.test(error.message)) return error.message
  return error instanceof Error && error.name === 'TimeoutError' ? 'WAIT_TIMEOUT' : 'TOOL_FAILED'
}
export function failure(error: unknown, stage: string, effect: Effect = 'none') {
  if (error instanceof Failure) return error
  const code = errorCode(error)
  return new Failure({
    code,
    stage,
    effect: ['CONNECTION_LOST', 'OUTCOME_UNKNOWN'].includes(code) ? 'unknown' : effect,
  })
}
export function project(error: unknown, name: Name | string): Fault {
  const { code, effect, stage, pages, completed } = failure(error, 'dispatch').fault
  return {
    code,
    stage,
    effect,
    ...(pages && ['end', 'bind', 'group', 'navigate'].includes(name) ? { pages } : {}),
    ...(name === 'fill' && completed !== undefined ? { completed } : {}),
  }
}
export function guard(signal: AbortSignal) {
  if (signal.aborted) fail('CANCELLED', 'cancel')
}
export function safeURL(raw: string) {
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
export function clean(value: string, limit = 160) {
  return value
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, safeURL)
    .slice(0, limit)
}
export function destination(raw: string) {
  if (!raw || raw.length > 16384 || /[\u0000-\u0020\u007f]/.test(raw)) fail('RESTRICTED_TARGET')
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(raw)
    ? raw
    : (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(raw) ? 'http://' : 'https://') + raw
  if (!URL.canParse(full)) fail('RESTRICTED_TARGET')
  const u = new URL(full)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.href.length > 16384)
    fail('RESTRICTED_TARGET')
  return u.href
}
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}
export type Image = { type: 'image'; data: string; mimeType: string }
export type Reply = { data: object; image?: Image; uri?: string }
