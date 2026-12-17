import type { Page, Request, ConsoleMessage } from 'playwright-core'
import type { Input, Output } from './tools.js'
import { fail, clean, safeURL } from './errors.js'
import { filterMatches } from './observe.js'

type Data = Output<'trace'>['data']
type Detail = Extract<Data, { kind: 'detail' }>
const levels = ['debug', 'info', 'warning', 'error']
function level(type: string) {
  return levels.includes(type) ? type : 'info'
}
function headers(values: { name: string; value: string }[]) {
  return values
    .filter((h) => !/(?:authorization|cookie|token|api-key|secret|credential)/i.test(h.name))
    .map((h) => ({ ...h, value: clean(h.value, 2048) }))
}
function content(data: Buffer | null) {
  if (!data) return {}
  const text = data.toString('utf8')
  return Buffer.from(text).equals(data)
    ? { body: clean(text, text.length), encoding: 'text' as const }
    : { body: data.toString('base64'), encoding: 'base64' as const }
}
export class Trace {
  private messages: { epoch: number; level: string; text: string; url: string; line: number }[] = []
  private requests: { epoch: number; index: number; request: Request }[] = []
  private index = 0
  private epoch = 0
  private overflow = false
  private hidden = false
  constructor(page: Page) {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        this.epoch++
        const last = this.requests.findLast(
          (r) => r.request.isNavigationRequest() && r.request.url() === page.url(),
        )
        if (last) last.epoch = this.epoch
      }
    })
    page.on('request', (request) => {
      ++this.index
      if (this.hidden) return
      if (this.requests.length >= 4096) {
        this.overflow = true
        return
      }
      this.requests.push({ epoch: this.epoch, index: this.index, request })
    })
    page.on('console', (m: ConsoleMessage) => {
      if (this.hidden) return
      if (this.messages.length >= 4096) {
        this.overflow = true
        return
      }
      this.messages.push({
        epoch: this.epoch,
        level: level(m.type()),
        text: clean(m.text(), 2048),
        url: safeURL(m.location().url),
        line: m.location().lineNumber,
      })
    })
    page.on('pageerror', (e) => {
      if (!this.hidden && this.messages.length < 4096)
        this.messages.push({
          epoch: this.epoch,
          level: 'error',
          text: clean(e.message, 2048),
          url: safeURL(page.url()),
          line: 0,
        })
    })
  }
  get isConfidential() {
    return this.hidden
  }
  confidential() {
    this.hidden = true
    this.requests.length = this.messages.length = 0
  }
  async query(q: Input<'trace'>['query']): Promise<Data> {
    if (this.hidden) fail('DENIED', 'trace')
    if (this.overflow) fail('CAPACITY', 'trace')
    if (q.kind === 'console')
      return {
        kind: q.kind,
        messages: this.messages
          .filter(
            (m) =>
              (q.all || m.epoch === this.epoch) &&
              levels.indexOf(m.level) >= levels.indexOf(q.level ?? 'info'),
          )
          .map(({ epoch, ...row }) => row),
      }
    if (q.kind === 'network') {
      const selected = this.requests.filter((r) => q.all || r.epoch === this.epoch)
      const filter = q.filter
        ? filterMatches(
            selected.map((r) => safeURL(r.request.url())),
            q.filter,
          )
        : undefined
      const requests = []
      for (const [i, { index, request }] of selected.entries()) {
        if (filter && !filter[i]) continue
        const response = await request.existingResponse()
        if (
          !q.static &&
          response?.ok() &&
          ['stylesheet', 'image', 'font', 'media', 'script'].includes(request.resourceType())
        )
          continue
        requests.push({
          index,
          url: safeURL(request.url()),
          method: request.method(),
          status: response?.status(),
          failure: request.failure()?.errorText,
        })
      }
      return { kind: q.kind, requests }
    }
    const req = this.requests.find((entry) => entry.index === q.index)?.request
    if (!req) fail('INVALID_ARGUMENT', 'trace')
    const res = await req.existingResponse()
    const d: Detail = {
      kind: 'detail',
      index: q.index,
      url: safeURL(req.url()),
      method: req.method(),
      status: res?.status(),
    }
    if (!q.part || q.part.startsWith('request'))
      d.request = {
        headers: !q.part || q.part === 'request-headers' ? headers(await req.headersArray()) : undefined,
        ...(!q.part || q.part === 'request-body' ? content(req.postDataBuffer()) : {}),
      }
    if (res && (!q.part || q.part.startsWith('response')))
      d.response = {
        headers: !q.part || q.part === 'response-headers' ? headers(await res.headersArray()) : undefined,
        ...(!q.part || q.part === 'response-body' ? content(await res.body()) : {}),
      }
    return d
  }
}
