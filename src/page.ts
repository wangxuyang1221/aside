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

export class Engine {
  readonly obs: Observations
  private visual: Visual
  private trace: Trace
  private parts = new Map<string, Part>()
  private prompt?: { info: Prompt; dialog?: Dialog; chooser?: FileChooser }
  private interrupt?: (info: Prompt) => void
  private authorized?: { rule: Rules; locator: Locator }
  private initialSize: ReturnType<Page['viewportSize']>
  private issued = false
  private completed = 0
  lastOp?: string
  private saved?: NodeInfo
  constructor(
    readonly tab: string,
    readonly page: Page,
    private control: (request: Control) => Promise<string>,
    document?: string,
  ) {
    page.setDefaultTimeout(5000)
    page.setDefaultNavigationTimeout(12000)
    this.initialSize = page.viewportSize()
    this.obs = new Observations(page, tab, document)
    this.trace = new Trace(page)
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
  private async fill(a: Input<'fill'>, rules: Rules[], signal: AbortSignal) {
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
            this.trace.confidential()
            await handle.focus()
            await check(true)
            text = await this.control({ kind: 'grant', alias: rule.alias })
            await check(true)
            this.authorized = { rule, locator }
          } else if (value.kind === 'text') text = value.text
          else fail('DENIED')
          this.issued = true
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
          this.issued = true
          if (value.kind === 'checkbox' || value.kind === 'radio') await handle.setChecked(value.checked)
          else if (value.kind === 'slider') await handle.fill(String(value.value))
          else if (value.kind === 'select')
            await handle.selectOption(
              value.values.map((v) => (value.by === 'label' ? { label: v } : { value: v })),
            )
        }
        this.completed++
      }
    } finally {
      await Promise.allSettled(targets.map((t) => t.handle.dispose()))
    }
  }
  private async pointer(a: Input<'pointer'>, signal: AbortSignal) {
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
        this.issued = true
        await locator.click(opts)
        // Flush the click task and its asynchronous chooser event before acknowledging it.
        if (!this.prompt && stamp === this.obs.stamp) await this.page.evaluate(() => 0).catch(() => {})
        return
      }
      if (gesture.kind === 'drag' && gesture.to.by !== 'pixel') {
        const to = await this.obs.resolve(gesture.to)
        await validate()
        this.issued = true
        await locator.dragTo(to)
        return
      }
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
    guard(signal)
    this.issued = true
    if (gesture.kind === 'wheel') await mouse.wheel(gesture.dx, gesture.dy)
    if (gesture.kind === 'drag') {
      const to =
        gesture.to.by === 'pixel' ? await this.visual.pixel(gesture.to) : await this.obs.resolve(gesture.to)
      if ('validate' in to) await to.validate()
      guard(signal)
      await mouse.down()
      guard(signal)
      if ('validate' in to) {
        await mouse.move(to.x, to.y, { steps: 8 })
        await to.dispose()
      } else await to.hover()
      guard(signal)
      await mouse.up()
    }
    if (gesture.kind === 'click') {
      const mods = gesture.modifiers ?? []
      for (const key of mods) {
        guard(signal)
        await this.page.keyboard.down(key)
      }
      for (let i = 1; i <= (gesture.double ? 2 : 1); i++) {
        guard(signal)
        await mouse.down({ button: gesture.button, clickCount: i })
        guard(signal)
        await mouse.up({ button: gesture.button, clickCount: i })
      }
      for (const key of mods.reverse()) {
        guard(signal)
        await this.page.keyboard.up(key)
      }
    }
  }
  private async navigate(to: Input<'navigate'>['to'], signal: AbortSignal): Promise<ActionReply['open']> {
    if (to.kind === 'back') {
      this.issued = true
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
      if (!link) fail('NOT_A_LINK', 'resolve')
      url = destination(link)
      if (to.where === 'new') return { url, keep: to.keep }
    } else
      url = destination(to.kind === 'url' ? to.url : await this.control({ kind: 'grant', alias: to.alias }))
    guard(signal)
    this.issued = true
    if (this.initialSize === null)
      await this.control({ kind: 'navigate', url }).catch(() =>
        fail('OUTCOME_UNKNOWN', 'navigate', 'unknown'),
      )
    else await this.page.goto(url, { waitUntil: 'domcontentloaded' })
  }
  private async respond(a: Input<'respond'>, roots: string[]) {
    const answer = a.answer
    if (answer.kind === 'drop') {
      const target = await this.obs.resolve(answer.target)
      const data = answer.data?.map((d) => [d.mime, d.value])
      if (data && new Set(data.map((d) => d[0])).size !== data.length) fail('INVALID_ARGUMENT')
      const payload = {
        data: data && Object.fromEntries(data),
        files: answer.paths && files(roots, answer.paths),
      }
      this.issued = true
      await target.drop(payload)
      return
    }
    const prompt = this.prompt
    if (!prompt || a.view !== prompt.info.view) fail('STALE_REF', 'prompt')
    if (answer.kind === 'dialog' && prompt.dialog) {
      this.issued = true
      this.prompt = undefined
      if (answer.accept) await prompt.dialog.accept(answer.prompt)
      else await prompt.dialog.dismiss()
    } else if (answer.kind !== 'dialog' && prompt.chooser) {
      const upload = answer.kind === 'upload' ? files(roots, answer.paths) : []
      if (upload.length > 1 && !prompt.chooser.isMultiple()) fail('INVALID_ARGUMENT')
      this.issued = true
      this.prompt = undefined
      await prompt.chooser.setFiles(upload)
    } else fail('INVALID_ARGUMENT')
  }
  private async emulate(a: Input<'emulate'>) {
    const { op, view, size, ...media } = a
    this.issued = true
    if (size) await this.page.setViewportSize(size)
    if (size === null) {
      if (this.initialSize) await this.page.setViewportSize(this.initialSize)
      else await this.control({ kind: 'reset' })
    }
    if (Object.keys(media).length) await this.page.emulateMedia(media)
  }
  private async script(c: Command<'evaluate' | 'run_local'>, s: Settings, signal: AbortSignal) {
    let value: unknown
    if (c.name === 'evaluate') {
      const { fn, target, file } = c.args
      if (file) checkOutput(s.roots, file)
      if (this.authorized) fail('DENIED', 'sensitive')
      const locator = target ? await this.obs.resolve(target) : undefined
      this.issued = true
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
      if (!s.runLocal || this.authorized) fail('DENIED', 'policy')
      const src = c.args.source
      const code = src.kind === 'code' ? src.code : readInput(s.roots, src.path).buffer.toString('utf8')
      this.issued = true
      value = await runInNewContext(
        '(' + code + ')(page)',
        { page: this.page, Buffer, URL, setTimeout, clearTimeout, TextEncoder, TextDecoder },
        { timeout: 30000 },
      )
    }
    const result = formatValue(value, c.name === 'evaluate' ? c.args.format : undefined)
    let saved
    if (c.name === 'evaluate' && c.args.file) {
      guard(signal)
      try {
        saved = publish(s.roots, c.args.file, result.format === 'json' ? 'json' : 'txt', result.result)
      } catch (e) {
        const err = failure(e, 'publish')
        err.fault.effect = 'partial'
        throw err
      }
    }
    return { data: { ...result, file: saved?.file }, uri: saved?.uri }
  }
  private async read(c: Command<'trace' | 'snapshot'>, s: Settings, signal: AbortSignal) {
    const { cursor, save, tab } = c.args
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
    }
    guard(signal)
    const saved = save ? publish(s.roots, save.path, 'json', serialized) : undefined
    result = { ...result, op: save?.op, file: saved?.file }
    if (!rows) return { data: result, uri: saved?.uri }
    this.parts.clear()
    const batches: object[][] = [[]]
    let total = 0,
      size = 0
    for (const row of rows) {
      const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
      if ((total += bytes) > 1024 * 1024) fail('CAPACITY', 'observe')
      if (size + bytes > 26000) {
        batches.push([])
        size = 0
      }
      batches.at(-1)!.push(row)
      size += bytes
    }
    let next: string | undefined, reply: Reply
    for (let i = batches.length - 1; i >= 0; i--) {
      const part =
        field === 'nodes'
          ? { nodes: batches[i] }
          : { data: { ...(result.data as object), [field]: batches[i] } }
      reply = { data: { ...result, ...part, next }, uri: saved?.uri }
      if (i > 0) {
        next = token('cursor')
        this.parts.set(next, { result: reply, expires: Date.now() + 60000, signature })
      }
    }
    return reply!
  }
  async run(c: PageCall, s: Settings, signal: AbortSignal): Promise<ActionReply> {
    this.issued = false
    this.completed = 0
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
    const action = async (): Promise<ActionReply> => {
      switch (c.name) {
        case 'navigate':
          return { data: common, open: await this.navigate(c.args.to, signal) }
        case 'emulate':
          await this.emulate(c.args)
          break
        case 'respond':
          await this.respond(c.args, s.roots)
          break
        case 'pointer':
          await this.pointer(c.args, signal)
          break
        case 'fill':
          await this.fill(c.args, s.rules, signal)
          return { data: { ...common, completed: this.completed } }
        case 'keys': {
          await this.obs.checkFocus()
          guard(signal)
          this.issued = true
          const stroke = c.args.stroke
          if (stroke.kind === 'key') await this.page.keyboard.press(stroke.key)
          else {
            await this.page.keyboard.insertText(stroke.text)
            if (stroke.enter) {
              await this.obs.checkFocus(false)
              guard(signal)
              await this.page.keyboard.press('Enter')
            }
          }
          break
        }
        case 'evaluate':
        case 'run_local': {
          const result = await this.script(c, s, signal)
          return { ...result, data: { ...common, ...result.data } }
        }
      }
      return { data: common }
    }
    try {
      const pending = new Promise<ActionReply>((resolve, reject) => {
        this.interrupt = (info) => {
          if (this.prompt?.dialog?.type() === 'beforeunload')
            return reject(new Failure({ code: 'DIALOG_PENDING', stage: 'navigate', effect: 'unknown' }))
          resolve({
            data: {
              ...common,
              pending: info.kind,
              ...(c.name === 'fill' ? { completed: this.completed } : {}),
              ...(['evaluate', 'run_local'].includes(c.name)
                ? { format: 'inspect', result: '<pending>' }
                : {}),
            },
          })
        }
      })
      return await Promise.race([action(), pending])
    } catch (e) {
      const err = failure(e, c.name, this.issued ? 'unknown' : 'none')
      if (c.name === 'fill') {
        err.fault.completed = this.completed
        if (this.completed) err.fault.effect = 'partial'
      }
      throw err
    } finally {
      this.interrupt = undefined
    }
  }
}
