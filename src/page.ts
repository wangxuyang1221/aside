import { inspect } from 'node:util'
import { runInNewContext } from 'node:vm'
import type { Page, Dialog, FileChooser, Locator } from 'playwright-core'
import {
  canonical,
  clean,
  destination,
  fail,
  failure,
  Failure,
  guard,
  inlineLimit,
  jsonBytes,
  safeURL,
  token,
  type Reply,
} from './errors.js'
import { fieldInfo, Observations, permitted } from './observe.js'
import { checkOutput, publish, readInput, type Rules } from './policy.js'
import type { Command, Input } from './tools.js'
import { Trace } from './trace.js'
import { Visual } from './visual.js'

export type PageCall = Command<
  Exclude<
    Command['name'],
    'tabs' | 'read' | 'begin' | 'status' | 'bind' | 'end' | 'receipt' | 'group' | 'show'
  >
>
export type Settings = { roots: string[]; rules: Rules[]; runLocal: boolean; key?: string; document?: string }
export type ActionReply = Reply & { open?: { url: string; keep?: 'temporary' | 'result' } }
export type Prompt = {
  kind: 'dialog' | 'chooser'
  view: string
  message?: string
  defaultValue?: string
  multiple?: boolean
}
export type Control = { kind: 'grant'; alias: string } | { kind: 'navigate'; url: string } | { kind: 'reset' }
export type Drag = (from: Locator, to: Locator, validate: () => Promise<void>, signal: AbortSignal) => Promise<void>
type Part = { signature: string; expires: number; result: Reply }
type NodeInfo = Awaited<ReturnType<Observations['basic']>>
function formatValue(value: unknown, format?: Input<'evaluate'>['format']) {
  if (format === 'string') return { format: 'string', result: String(value) }
  try {
    const result = JSON.stringify(value)
    if (
      result !== undefined &&
      !(
        value instanceof Map ||
        value instanceof Set ||
        value instanceof RegExp ||
        value instanceof Date ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
    )
      return { format: 'json', result }
  } catch {}
  if (format === 'json') fail('INVALID_ARGUMENT', 'encode', 'done')
  return {
    format: 'inspect',
    result: inspect(value, {
      depth: null,
      colors: false,
      customInspect: false,
      maxArrayLength: null,
      maxStringLength: null,
    }),
  }
}
function files(roots: string[], paths: string[]) {
  const result = paths.map((name) => ({ ...readInput(roots, name), mimeType: 'application/octet-stream' }))
  if (new Set(result.map((f) => f.name)).size !== result.length) fail('INVALID_ARGUMENT')
  return result
}

// A suspended Playwright call may outlive its reply when a prompt interrupts it.
class Action {
  issued = false
  completed = 0
  private controller = new AbortController()
  readonly signal: AbortSignal
  constructor(parent: AbortSignal) {
    this.signal = AbortSignal.any([parent, this.controller.signal])
  }
  issue() {
    guard(this.signal)
    this.issued = true
  }
  interrupt() {
    this.controller.abort()
  }
}

export class Engine {
  readonly obs: Observations
  private visual: Visual
  private trace: Trace
  private parts = new Map<string, Part>()
  private prompt?: { info: Prompt; dialog?: Dialog; chooser?: FileChooser }
  private interrupt?: (info: Prompt) => void
  private authorized?: { rule: Rules; locator: Locator }
  private initialSize: ReturnType<Page['viewportSize']>
  lastOp?: string
  private saved?: NodeInfo
  constructor(
    readonly tab: string,
    readonly page: Page,
    private control: (request: Control) => Promise<string>,
    document?: string,
    confidential = false,
    private drag?: Drag,
  ) {
    page.setDefaultTimeout(5000)
    page.setDefaultNavigationTimeout(12000)
    this.initialSize = page.viewportSize()
    this.obs = new Observations(page, tab, document)
    this.trace = new Trace(page)
    if (confidential) this.trace.confidential()
    this.visual = new Visual(this.obs)
    page.on('dialog', (dialog) => {
      const info: Prompt = {
        view: token('prompt'),
        kind: 'dialog',
        message: clean(dialog.message(), 512),
        defaultValue: clean(dialog.defaultValue()),
      }
      this.prompt = { info, dialog }
      this.interrupt?.(info)
    })
    page.on('filechooser', (chooser) => {
      const info: Prompt = { view: token('prompt'), kind: 'chooser', multiple: chooser.isMultiple() }
      this.prompt = { info, chooser }
      this.interrupt?.(info)
    })
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) {
        this.authorized = undefined
        this.prompt = undefined
        this.parts.clear()
      }
    })
  }
  clearDialog() {
    if (this.prompt?.dialog) this.prompt = undefined
  }
  async initial() {
    const [initial] = await Promise.all([this.obs.basic(), this.obs.focus()])
    return (this.saved = initial)
  }
  status() {
    return {
      tab: this.tab,
      prompt: this.prompt?.info,
      title: this.saved?.title,
      url: safeURL(this.page.url()),
      document: this.obs.document(),
      closed: this.page.isClosed(),
    }
  }
  private async fill(a: Input<'fill'>, rules: Rules[], action: Action) {
    const { signal } = action
    const targets = await Promise.all(
      a.fields.map(async ({ target, value }) => {
        const locator = await this.obs.resolve(target)
        const handle = await locator.elementHandle()
        const frame = await handle.ownerFrame()
        if (!frame) fail('STALE_REF', 'field')
        const info = await handle.evaluate(
          fieldInfo,
          rules.map((r) => r.selector),
        )
        const rule = value.kind === 'grant' ? rules.find((r) => r.alias === value.alias) : undefined
        if (value.kind === 'grant' && !rule) fail('GRANT_REQUIRED', 'field')
        if (rule && !permitted(rule, frame, info)) fail('DENIED', 'field')
        if (info.sensitive && !rule) fail('GRANT_REQUIRED', 'field')
        return { handle, info, rule, frame, locator, value }
      }),
    )
    try {
      for (const { handle, info, rule, frame, locator, value } of targets) {
        const check = async (focus = false) => {
          guard(signal)
          const now = await handle.evaluate(fieldInfo, rule ? [rule.selector] : [])
          if (!now.connected || !(await locator.evaluate((el, old) => el === old, handle)))
            fail('STALE_REF', 'field')
          if (rule && !permitted(rule, frame, now)) fail('DENIED', 'field')
          if (!rule && now.sensitive) fail('GRANT_REQUIRED', 'field')
          if (focus && !now.focus) fail('FOCUS_CHANGED', 'field')
          if (!focus && now.value !== info.value) fail('USER_EDITED', 'field')
          guard(signal)
          if (this.prompt) fail('DIALOG_PENDING', 'field')
        }
        await check()
        if (value.kind === 'text' || value.kind === 'grant') {
          let text: string
          if (rule) {
            await handle.focus()
            await check(true)
            text = await this.control({ kind: 'grant', alias: rule.alias })
            this.trace.confidential()
            await check(true)
            this.obs.grantedFields.add(rule.selector)
            this.authorized = { rule, locator }
          } else if (value.kind === 'text') text = value.text
          else fail('DENIED')
          action.issue()
          await handle.fill(value.slowly ? '' : text)
          if (value.slowly)
            for (const c of text) {
              await check(true)
              await this.page.keyboard.type(c)
            }
          if (value.submit) {
            await check(true)
            await this.page.keyboard.press('Enter')
          }
        } else {
          action.issue()
          if (value.kind === 'checkbox' || value.kind === 'radio') await handle.setChecked(value.checked)
          else if (value.kind === 'slider') await handle.fill(String(value.value))
          else if (value.kind === 'select')
            await handle.selectOption(
              value.values.map((v) => (value.by === 'label' ? { label: v } : { value: v })),
            )
        }
        guard(signal)
        action.completed++
      }
    } finally {
      await Promise.allSettled(targets.map((t) => t.handle.dispose()))
    }
  }
  private async pointer(a: Input<'pointer'>, action: Action) {
    const { signal } = action
    const { at, gesture } = a
    const stamp = this.obs.stamp
    const mouse = this.page.mouse
    const validate = async () => {
      if (stamp !== this.obs.stamp) fail('STALE_REF', 'pointer')
      if (this.authorized) {
        const { rule, locator } = this.authorized
        const handle = await locator.elementHandle({ timeout: 500 })
        const frame = await handle.ownerFrame()
        if (!frame || !permitted(rule, frame, await handle.evaluate(fieldInfo, [rule.selector])))
          fail('DENIED', 'submit')
        await handle.dispose()
      }
      guard(signal)
    }
    await validate()
    if (at.by !== 'pixel') {
      const locator = await this.obs.resolve(at)
      if (gesture.kind === 'click') {
        const opts = {
          button: gesture.button,
          modifiers: gesture.modifiers,
          clickCount: gesture.double ? 2 : 1,
        }
        try {
          await locator.click({ ...opts, trial: true })
        } catch (e) {
          if (stamp !== this.obs.stamp) fail('STALE_REF', 'pointer')
          throw e
        }
        await validate()
        action.issue()
        await locator.click(opts)
        // Flush the click task and its asynchronous chooser event before acknowledging it.
        if (!this.prompt && stamp === this.obs.stamp) await this.page.evaluate(() => 0).catch(() => {})
        return
      }
      if (gesture.kind === 'drag' && gesture.to.by !== 'pixel') {
        const to = await this.obs.resolve(gesture.to)
        await validate()
        action.issue()
        if (this.drag) return this.drag(locator, to, validate, signal)
        await locator.dragTo(to)
        return
      }
      guard(signal)
      await locator.hover()
    } else {
      const point = await this.visual.pixel(at, gesture.kind === 'wheel')
      try {
        await point.validate()
        guard(signal)
        await mouse.move(point.x, point.y)
        await point.validate()
        await validate()
      } finally {
        await point.dispose()
      }
    }
    action.issue()
    if (gesture.kind === 'wheel') await mouse.wheel(gesture.dx, gesture.dy)
    if (gesture.kind === 'drag') {
      const to =
        gesture.to.by === 'pixel' ? await this.visual.pixel(gesture.to) : await this.obs.resolve(gesture.to)
      try {
        if ('validate' in to) await to.validate()
        guard(signal)
        await mouse.down()
        try {
          guard(signal)
          if ('validate' in to) await mouse.move(to.x, to.y, { steps: 8 })
          else await to.hover()
        } finally {
          // A release can commit a drop. Never dispatch it after revocation.
          guard(signal)
          await mouse.up()
        }
      } finally {
        if ('validate' in to) await to.dispose()
      }
    }
    if (gesture.kind === 'click') {
      const pressed = []
      try {
        for (const key of gesture.modifiers ?? []) {
          guard(signal)
          await this.page.keyboard.down(key)
          pressed.push(key)
        }
        for (let i = 1; i <= (gesture.double ? 2 : 1); i++) {
          guard(signal)
          await mouse.down({ button: gesture.button, clickCount: i })
          guard(signal)
          await mouse.up({ button: gesture.button, clickCount: i })
        }
      } finally {
        for (const key of pressed.reverse()) {
          guard(signal)
          await this.page.keyboard.up(key)
        }
      }
    }
  }
  private async navigate(to: Input<'navigate'>['to'], action: Action): Promise<ActionReply['open']> {
    if (to.kind === 'back') {
      action.issue()
      await this.page.goBack({ waitUntil: 'domcontentloaded' })
      return
    }
    let url: string
    if (to.kind === 'link') {
      const locator = await this.obs.resolve(to.target)
      const link = await locator.evaluate((el) =>
        el instanceof HTMLAnchorElement &&
        el.hasAttribute('href') &&
        !el.hasAttribute('download') &&
        !el.hasAttribute('onclick')
          ? el.href
          : null,
      )
      guard(action.signal)
      if (!link) fail('NOT_A_LINK', 'resolve')
      url = destination(link)
      if (to.where === 'new') return { url, keep: to.keep }
    } else if (to.kind === 'grant') {
      url = destination(await this.control({ kind: 'grant', alias: to.alias }))
      this.trace.confidential()
    } else url = destination(to.url)
    action.issue()
    if (this.initialSize === null)
      await this.control({ kind: 'navigate', url }).catch(() =>
        fail('OUTCOME_UNKNOWN', 'navigate', 'unknown'),
      )
    else await this.page.goto(url, { waitUntil: 'domcontentloaded' })
  }
  private async respond(a: Input<'respond'>, roots: string[], action: Action) {
    const answer = a.answer
    if (answer.kind === 'drop') {
      const target = await this.obs.resolve(answer.target)
      const data = answer.data?.map((d) => [d.mime, d.value])
      if (data && new Set(data.map((d) => d[0])).size !== data.length) fail('INVALID_ARGUMENT')
      const payload = {
        data: data && Object.fromEntries(data),
        files: answer.paths && files(roots, answer.paths),
      }
      action.issue()
      await target.drop(payload)
      return
    }
    const prompt = this.prompt
    if (!prompt || a.view !== prompt.info.view) fail('STALE_REF', 'prompt')
    if (answer.kind === 'dialog' && prompt.dialog) {
      action.issue()
      this.prompt = undefined
      if (answer.accept) await prompt.dialog.accept(answer.prompt)
      else await prompt.dialog.dismiss()
    } else if (answer.kind !== 'dialog' && prompt.chooser) {
      const upload = answer.kind === 'upload' ? files(roots, answer.paths) : []
      if (upload.length > 1 && !prompt.chooser.isMultiple()) fail('INVALID_ARGUMENT')
      action.issue()
      this.prompt = undefined
      await prompt.chooser.setFiles(upload)
    } else fail('INVALID_ARGUMENT')
  }
  private async emulate(a: Input<'emulate'>, action: Action) {
    const { op, view, size, ...media } = a
    action.issue()
    if (size) await this.page.setViewportSize(size)
    if (size === null) {
      if (this.initialSize) await this.page.setViewportSize(this.initialSize)
      else await this.control({ kind: 'reset' })
    }
    guard(action.signal)
    if (Object.keys(media).length) await this.page.emulateMedia(media)
  }
  private async script(c: Command<'evaluate' | 'run_local'>, s: Settings, action: Action) {
    if (this.trace.isConfidential) fail('DENIED', 'sensitive')
    let value: unknown
    if (c.name === 'evaluate') {
      const { fn, target, file } = c.args
      if (file) checkOutput(s.roots, file)
      const locator = target ? await this.obs.resolve(target) : undefined
      action.issue()
      value = locator
        ? await locator.evaluate(async (el, expr) => {
            const v = eval('(' + expr + ')')
            return typeof v === 'function' ? await v(el) : v
          }, fn)
        : await this.page.evaluate(async (expr) => {
            const v = eval('(' + expr + ')')
            return typeof v === 'function' ? await v() : v
          }, fn)
    } else {
      if (!s.runLocal) fail('DENIED', 'policy')
      const src = c.args.source
      const code = src.kind === 'code' ? src.code : readInput(s.roots, src.path).buffer.toString('utf8')
      action.issue()
      value = await runInNewContext(
        '(' + code + ')(page)',
        { page: this.page, Buffer, URL, setTimeout, clearTimeout, TextEncoder, TextDecoder },
        { timeout: 30000 },
      )
    }
    guard(action.signal)
    const result = formatValue(value, c.name === 'evaluate' ? c.args.format : undefined)
    let saved
    if (c.name === 'evaluate' && c.args.file) {
      try {
        saved = publish(s.roots, c.args.file, result.format === 'json' ? 'json' : 'txt', result.result)
      } catch (e) {
        const err = failure(e, 'publish')
        err.fault.effect = 'partial'
        throw err
      }
    }
    const data = { ...result, file: saved?.file }
    if (saved && jsonBytes({ ...data, op: c.args.op, tab: this.tab }) > inlineLimit)
      return { data: { format: 'inspect', result: '<saved to file>', file: saved.file }, uri: saved.uri }
    return { data, uri: saved?.uri }
  }
  private async read(c: Command<'trace' | 'snapshot'>, s: Settings, signal: AbortSignal) {
    const { cursor, save, tab } = c.args
    if (c.name === 'trace' && this.trace.isConfidential) fail('DENIED', 'trace')
    const signature = canonical({ name: c.name, tab, query: c.name === 'trace' ? c.args.query : undefined })
    if (cursor) {
      const part = this.parts.get(cursor)
      if (!part || part.expires < Date.now() || part.signature !== signature || save) fail('STALE_CURSOR')
      return part.result
    }
    let result: Record<string, unknown>,
      rows: object[] | undefined,
      field = 'nodes',
      serialized: string
    if (c.name === 'snapshot') {
      const snapshot = await this.obs.snapshot(c.args, s.rules, signal)
      this.visual.reset()
      this.saved = snapshot
      rows = snapshot.nodes
      result = snapshot
      serialized = JSON.stringify(snapshot)
    } else {
      const data = await this.trace.query(c.args.query)
      result = { tab, data }
      if (data.kind === 'console') {
        rows = data.messages
        field = 'messages'
      }
      if (data.kind === 'network') {
        rows = data.requests
        field = 'requests'
      }
      const part = c.args.query.kind === 'detail' ? c.args.query.part : undefined
      serialized =
        data.kind === 'detail' && part?.endsWith('body')
          ? ((part === 'request-body' ? data.request : data.response)?.body ?? '')
          : JSON.stringify(data)
      if (
        data.kind === 'detail' &&
        save &&
        jsonBytes({ ...result, op: save.op, file: save.path }) > inlineLimit - 64
      ) {
        const { request, response, ...meta } = data
        result.data = {
          ...meta,
          request: request && { encoding: request.encoding },
          response: response && { encoding: response.encoding },
        }
      }
    }
    guard(signal)
    const slice = (batch: object[]) =>
      field === 'nodes' ? { nodes: batch } : { data: { ...(result.data as object), [field]: batch } }
    // Reserve room for a cursor and a generated export name.
    const budget = rows
      ? inlineLimit - 128 - jsonBytes({ ...result, ...slice([]), op: save?.op, file: save?.path })
      : 0
    if (budget < 0) fail('PAYLOAD_TOO_LARGE', 'observe')
    const batches: object[][] = [[]]
    let total = 0,
      size = 0
    for (const row of rows ?? []) {
      const bytes = jsonBytes(row) + 1
      if (bytes > budget) fail('PAYLOAD_TOO_LARGE', 'observe')
      if ((total += bytes) > 1024 * 1024) fail('CAPACITY', 'observe')
      if (size + bytes > budget) {
        batches.push([])
        size = 0
      }
      batches.at(-1)!.push(row)
      size += bytes
    }
    const saved = save ? publish(s.roots, save.path, 'json', serialized) : undefined
    result = { ...result, op: save?.op, file: saved?.file }
    if (!rows) return { data: result, uri: saved?.uri }
    this.parts.clear()
    let next: string | undefined, reply: Reply
    for (let i = batches.length - 1; i >= 0; i--) {
      reply = { data: { ...result, ...slice(batches[i]), next }, uri: saved?.uri }
      if (i > 0) {
        next = token('cursor')
        this.parts.set(next, { result: reply, expires: Date.now() + 60000, signature })
      }
    }
    return reply!
  }
  async run(c: PageCall, s: Settings, signal: AbortSignal): Promise<ActionReply> {
    if (s.document) this.obs.syncDocument(s.document)
    guard(signal)
    if (this.prompt && c.name !== 'respond') fail('DIALOG_PENDING', 'prompt')
    if (c.name === 'snapshot' || c.name === 'trace') return this.read(c, s, signal)
    if (c.name === 'screenshot') return this.visual.shot(c.args, s.roots, signal)
    const { view, op } = c.args
    if (c.name !== 'respond' || c.args.answer.kind === 'drop') this.obs.consume(view)
    this.visual.startWrite(op, c.name === 'pointer' || c.name === 'keys')
    this.lastOp = op
    const common = { op, tab: this.tab }
    const action = new Action(signal)
    const execute = async (): Promise<ActionReply> => {
      switch (c.name) {
        case 'navigate':
          return { data: common, open: await this.navigate(c.args.to, action) }
        case 'emulate':
          await this.emulate(c.args, action)
          break
        case 'respond':
          await this.respond(c.args, s.roots, action)
          break
        case 'pointer':
          await this.pointer(c.args, action)
          break
        case 'fill':
          await this.fill(c.args, s.rules, action)
          return { data: { ...common, completed: action.completed } }
        case 'keys': {
          await this.obs.checkFocus()
          action.issue()
          const stroke = c.args.stroke
          if (stroke.kind === 'key') await this.page.keyboard.press(stroke.key)
          else {
            await this.page.keyboard.insertText(stroke.text)
            if (stroke.enter) {
              guard(action.signal)
              await this.obs.checkFocus(false)
              guard(action.signal)
              await this.page.keyboard.press('Enter')
            }
          }
          break
        }
        case 'evaluate':
        case 'run_local': {
          const result = await this.script(c, s, action)
          return { ...result, data: { ...common, ...result.data } }
        }
      }
      return { data: common }
    }
    try {
      const pending = new Promise<ActionReply>((resolve, reject) => {
        this.interrupt = (info) => {
          action.interrupt()
          if (this.prompt?.dialog?.type() === 'beforeunload')
            return reject(new Failure({ code: 'DIALOG_PENDING', stage: 'navigate', effect: 'unknown' }))
          resolve({
            data: {
              ...common,
              pending: info.kind,
              ...(c.name === 'fill' ? { completed: action.completed } : {}),
              ...(['evaluate', 'run_local'].includes(c.name)
                ? { format: 'inspect', result: '<pending>' }
                : {}),
            },
          })
        }
      })
      return await Promise.race([execute(), pending])
    } catch (e) {
      const err = failure(e, c.name, action.issued ? 'unknown' : 'none')
      if (c.name === 'fill') {
        err.fault.completed = action.completed
        if (action.completed) err.fault.effect = 'partial'
      }
      throw err
    } finally {
      action.interrupt()
      this.interrupt = undefined
    }
  }
}
