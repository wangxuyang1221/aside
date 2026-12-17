import type { Frame, JSHandle, Page } from 'playwright-core'
import { runInNewContext } from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'
import { clean, fail, guard, safeURL, token } from './errors.js'
import type { Rules } from './policy.js'
import type { Input, Output, Target } from './tools.js'

type Snapshot = Output<'snapshot'>
type Row = Snapshot['nodes'][number]
type Tree = {
  role: string
  name?: string
  text?: string
  ref?: string
  url?: string
  children?: (Tree | string)[]
  box?: { x: number; y: number; width: number; height: number }
  [key: string]: unknown
}
type Reference = {
  native: string
  frame: Frame
  generation: string
  name?: string
  href?: string
  index?: number
  value?: string
}
const secretFields =
  'input[type=password],input[autocomplete*=password],input[autocomplete=one-time-code],input[autocomplete^=cc-]'
export function origins(frame: Frame) {
  const chain: string[] = []
  for (let f: Frame | null = frame; f; f = f.parentFrame())
    chain.unshift(URL.canParse(f.url()) ? new URL(f.url()).origin : 'null')
  return chain
}
export function fieldInfo(element: Element, selectors: string[]) {
  const el = element as HTMLInputElement
  // Redaction applies to every match. Only grant delivery requires a unique target.
  const matches = selectors.filter((s) => el.matches(s))
  return {
    type: el.type,
    connected: el.isConnected,
    focus: el === el.ownerDocument.activeElement,
    action: el.form?.action || el.ownerDocument.URL,
    sensitive: el.matches(
      'input[type=password],input[autocomplete*=password],input[autocomplete=one-time-code],input[autocomplete^=cc-]',
    ),
    value: el.value,
    matches,
    uniqueSelectors: matches.filter((s) => el.ownerDocument.querySelectorAll(s).length === 1),
  }
}
type Field = ReturnType<typeof fieldInfo>
export function permitted(rule: Rules, frame: Frame, field: Field) {
  return (
    rule.expires > Date.now() &&
    rule.uses > 0 &&
    JSON.stringify(rule.origins) === JSON.stringify(origins(frame)) &&
    field.connected &&
    field.uniqueSelectors.includes(rule.selector) &&
    field.type === rule.type &&
    field.action === rule.action
  )
}
export function filterMatches(values: string[], pattern: string) {
  if (pattern.length > 1024) fail('INVALID_ARGUMENT')
  try {
    const literal = /^\/(.*)\/([a-z]*)$/.exec(pattern)
    // Only data enters the VM. Bound backtracking even on adversarial page text.
    return runInNewContext(
      'const re=new RegExp(source,flags); values.map(v=>{re.lastIndex=0;return re.test(v)})',
      { values, source: literal?.[1] ?? pattern, flags: literal?.[2] ?? 'i' },
      { timeout: 100 },
    ) as boolean[]
  } catch {
    fail('INVALID_ARGUMENT', 'filter')
  }
}

function focusInfo({ el }: { el: Element | null }, secret: string) {
  if (!el) return null
  const sensitive = el.matches(secret)
  return {
    connected: el.isConnected,
    focus: el === el.ownerDocument.activeElement,
    nested: el.matches('iframe,frame'),
    role: el.getAttribute('role') || el.tagName.toLowerCase(),
    value: sensitive ? undefined : (el as HTMLInputElement).value,
    sensitive,
  }
}

export class Observations {
  readonly grantedFields = new Set<string>()
  get maskedFields() {
    return [secretFields, ...this.grantedFields].join(',')
  }
  private docs = new WeakMap<Frame, string>()
  private frames = new Map<string, Frame>()
  private frameDocuments = new Map<string, string>()
  private refs = new Map<string, Reference>()
  private focused?: {
    frame: Frame
    handle: JSHandle<{ el: Element | null }>
    doc: string
    value?: string
    sensitive: boolean
  }
  private version = 0
  private view?: string
  private root = ''
  constructor(
    readonly page: Page,
    readonly tab: string,
    document?: string,
  ) {
    if (document) this.docs.set(page.mainFrame(), document)
    page.on('framenavigated', (frame) => {
      this.docs.set(frame, token('doc'))
      if (frame === page.mainFrame()) this.version++
    })
  }
  document(frame = this.page.mainFrame()) {
    if (!this.docs.has(frame)) this.docs.set(frame, token('doc'))
    return this.docs.get(frame)!
  }
  syncDocument(id: string) {
    const root = this.page.mainFrame()
    if (this.document(root) !== id) {
      this.docs.set(root, id)
      this.version++
    }
  }
  get stamp() {
    return this.version + '|' + this.page.url()
  }
  get latest() {
    return this.view
  }
  consume(id: string) {
    if (this.view !== id || this.root !== this.stamp) fail('STALE_REF', 'view')
    this.view = undefined
  }
  async basic() {
    const stamp = this.stamp
    this.root = stamp
    this.refs.clear()
    this.frames.clear()
    this.frameDocuments.clear()
    void this.focused?.handle.dispose().catch(() => {})
    this.focused = undefined
    const title = clean(await this.page.title())
    if (stamp !== this.stamp) fail('TARGET_CHANGED', 'observe')
    this.view = token('view')
    return { view: this.view, document: this.document(), title, url: safeURL(this.page.url()) }
  }
  private frameId(frame: Frame) {
    for (const [id, f] of this.frames) if (f === frame) return id
    const id = token('frame')
    this.frames.set(id, frame)
    this.frameDocuments.set(id, this.document(frame))
    return id
  }
  async focus(): Promise<Snapshot['focus']> {
    let frame = this.page.mainFrame()
    for (;;) {
      // Keep identity in the page. A raw ElementHandle eagerly initializes both
      // Playwright worlds and a DOM preview even for an unfocused body.
      const handle = await frame.evaluateHandle(() => ({ el: document.activeElement }))
      const meta = await handle.evaluate(focusInfo, this.maskedFields)
      if (!meta) {
        await handle.dispose()
        return
      }
      if (meta.nested) {
        const owner = await handle.getProperty('el')
        const nested = await owner.asElement()?.contentFrame()
        await owner.dispose()
        if (nested) {
          await handle.dispose()
          frame = nested
          continue
        }
      }
      this.focused = {
        frame,
        handle,
        doc: this.document(frame),
        value: meta.value,
        sensitive: meta.sensitive,
      }
      return { frame: this.frameId(frame), role: clean(meta.role), receiver: token('focus') }
    }
  }
  async checkFocus(checkValue = true) {
    const f = this.focused
    if (!f || f.frame.isDetached() || this.document(f.frame) !== f.doc) fail('FOCUS_CHANGED', 'focus')
    const current = await f.handle.evaluate(focusInfo, this.maskedFields).catch(() => null)
    if (!current?.connected || !current.focus) fail('FOCUS_CHANGED', 'focus')
    if (current.sensitive || f.sensitive) fail('GRANT_REQUIRED', 'focus')
    if (checkValue && f.value !== current.value) fail('USER_EDITED', 'focus')
    let child: Frame | null = f.frame
    while (child.parentFrame()) {
      const owner = await child.frameElement()
      const match = await owner.evaluate((el) => el === el.ownerDocument?.activeElement)
      await owner.dispose()
      if (!match) fail('FOCUS_CHANGED', 'focus')
      child = child.parentFrame()!
    }
  }
  async resolve(target: Target) {
    const ref = target.by === 'ref' ? this.refs.get(target.value) : undefined
    if (target.by === 'ref' && !ref) fail('STALE_REF', 'resolve')
    const frame = target.frame ? this.frames.get(target.frame) : (ref?.frame ?? this.page.mainFrame())
    if (
      !frame ||
      frame.isDetached() ||
      (target.frame && this.frameDocuments.get(target.frame) !== this.document(frame)) ||
      (ref && (ref.frame !== frame || this.document(frame) !== ref.generation))
    )
      fail('STALE_REF', 'resolve')
    if (!ref && /aria-ref\s*=/.test(target.value)) fail('INVALID_ARGUMENT', 'resolve')
    let locator = ref ? this.page.locator('aria-ref=' + ref.native) : frame.locator(target.value)
    if (target.label) locator = locator.describe(target.label)
    if ((await locator.count().catch(() => 0)) !== 1) fail('STALE_REF', 'resolve')
    if (ref?.href) {
      const actual = await locator.evaluate((el) => {
        const link = el as HTMLAnchorElement
        return {
          href: link.href,
          index: Array.from(document.links).indexOf(link),
          name: el.getAttribute('aria-label') || el.textContent?.trim(),
        }
      })
      if (
        actual.href !== ref.href ||
        actual.index !== ref.index ||
        (ref.name && actual.name && actual.name !== ref.name)
      )
        fail('STALE_REF', 'resolve')
    }
    if (ref?.value !== undefined && (await locator.inputValue().catch(() => undefined)) !== ref.value)
      fail('USER_EDITED', 'resolve')
    return locator
  }
  async snapshot(a: Input<'snapshot'>, rules: Rules[], signal: AbortSignal) {
    const start = a.under?.frame
      ? this.frames.get(a.under.frame)
      : a.under?.by === 'ref'
        ? this.refs.get(a.under.value)?.frame
        : undefined
    const under = a.under ? await this.resolve(a.under) : undefined
    if (a.wait?.kind === 'delay') await delay(a.wait.ms, undefined, { signal })
    const until = Date.now() + (a.wait?.kind === 'delay' ? 5000 : (a.wait?.ms ?? 5000))
    do {
      guard(signal)
      const stamp = this.stamp
      let tree: (Tree | string)[]
      try {
        tree = (await (under ?? this.page).ariaSnapshotJSON({
          mode: 'ai',
          boxes: a.boxes,
          timeout: 5000,
        })) as (Tree | string)[]
      } catch {
        if (a.wait && Date.now() < until) {
          await delay(75, undefined, { signal })
          continue
        }
        fail('INCOMPLETE_VIEW', 'snapshot')
      }
      if (a.wait && a.wait.kind !== 'delay') {
        const labels: string[] = [],
          roles = new Set<string>()
        const collect = (entries: (Tree | string)[]) => {
          for (const item of entries) {
            if (typeof item === 'string') {
              labels.push(item)
              continue
            }
            roles.add(item.role)
            if (item.name) labels.push(item.name)
            if (['textbox', 'searchbox', 'spinbutton'].includes(item.role)) continue
            if (item.text) labels.push(item.text)
            if (item.children) collect(item.children)
          }
        }
        collect(tree)
        const text = labels.join('\n').toLowerCase()
        const url = new URL(this.page.url())
        const check = (c: { test: string; value: string }) => {
          if (c.test === 'role') return roles.has(c.value)
          if (c.test === 'host') return url.host === c.value
          if (c.test === 'path') return url.pathname === c.value
          if (c.test === 'url') return url.href === c.value
          const found = text.includes(c.value.toLowerCase())
          return c.test === 'gone' ? !found : found
        }
        if (!(a.wait.kind === 'any' ? a.wait.conditions.some(check) : a.wait.conditions.every(check))) {
          await delay(80, undefined, { signal })
          continue
        }
      }
      if (stamp !== this.stamp) continue
      const basic = this.basic()
      const focus = this.focus().catch(() => undefined)
      const frames: Snapshot['frames'] = []
      const nodes: Row[] = []
      const signals = new Set<Snapshot['signals'][number]>()
      const gaps: string[] = []
      const all = this.page.frames()
      if (all.length > 1) signals.add('frame')
      const metadata = Promise.all([
        basic,
        ...all.map(async (f) => {
          const parent = f.parentFrame()
          const row = {
            id: this.frameId(f),
            parent: parent ? this.frameId(parent) : undefined,
            document: this.document(f),
            origin: origins(f).at(-1),
            accessible: true,
          }
          frames.push(row)
          const info = await f
            .evaluate(() => ({
              canvas: !!document.querySelector('canvas'),
              video: !!document.querySelector('video'),
              editor: !!document.querySelector('textarea,[contenteditable=true],[role=textbox]'),
            }))
            .catch(() => null)
          if (!info) {
            row.accessible = false
            gaps.push('FRAME_UNAVAILABLE')
            return
          }
          for (const key of ['canvas', 'video', 'editor'] as const) if (info[key]) signals.add(key)
        }),
      ])
      const fields: Promise<void>[] = []
      const render = async (list: (Tree | string)[], depth: number, frame: Frame) => {
        if (a.depth !== undefined && depth > a.depth) return
        for (const entry of list) {
          const id = this.frameId(frame)
          if (typeof entry === 'string') {
            nodes.push({ frame: id, depth, role: 'text', text: clean(entry, 4096) })
            continue
          }
          const { role, ref, box } = entry
          const editable = ['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(role)
          const row: Row = {
            frame: id,
            depth,
            role,
            name: entry.name ? clean(entry.name, 512) : undefined,
            text: !editable && entry.text ? clean(entry.text, 4096) : undefined,
            href: entry.url ? safeURL(entry.url) : undefined,
          }
          const states: string[] = []
          for (const key of [
            'checked',
            'disabled',
            'selected',
            'expanded',
            'pressed',
            'active',
            'level',
            'required',
            'readonly',
            'invalid',
          ]) {
            const value = entry[key]
            if (value === true) states.push(key)
            else if (key === 'expanded' && value === false) states.push('collapsed')
            else if (value !== undefined && value !== false) states.push(key + '=' + String(value))
          }
          if (states.length) row.states = states
          if (box) row.box = { x: box.x, y: box.y, w: box.width, h: box.height }
          nodes.push(row)
          let next = frame
          if (ref && /^(f\d+)?e\d+$/.test(ref)) {
            const locator = this.page.locator('aria-ref=' + ref)
            const r: Reference = { native: ref, frame, generation: this.document(frame) }
            row.ref = token('ref')
            this.refs.set(row.ref, r)
            if (['row', 'treeitem', 'button', 'combobox', 'listitem'].includes(role)) {
              fields.push(
                Promise.all([
                  locator.getAttribute('aria-expanded', { timeout: 500 }),
                  row.name ? null : locator.getAttribute('aria-label', { timeout: 500 }),
                ])
                  .then(([expanded, label]) => {
                    if (label && !row.name) row.name = clean(label, 512)
                    if (expanded !== null) {
                      const state = expanded === 'true' ? 'expanded' : 'collapsed'
                      row.states ??= []
                      if (!row.states.includes(state)) row.states.push(state)
                    }
                  })
                  .catch(() => {}),
              )
            }
            if (role === 'iframe') {
              const handle = await locator.elementHandle({ timeout: 500 }).catch(() => null)
              const child = await handle?.contentFrame().catch(() => null)
              await handle?.dispose()
              if (!child || !entry.children?.length) {
                gaps.push('FRAME_UNAVAILABLE')
                continue
              }
              next = child
            }
            if (frame !== this.page.mainFrame() && a.boxes)
              fields.push(
                locator
                  .boundingBox({ timeout: 500 })
                  .then((b) => {
                    if (b) row.box = { x: b.x, y: b.y, w: b.width, h: b.height }
                  })
                  .catch(() => {}),
              )
            if (role === 'link' && entry.url) {
              fields.push(
                locator
                  .evaluate(
                    (el) => ({
                      index: Array.from(document.links).indexOf(el as HTMLAnchorElement),
                      href: (el as HTMLAnchorElement).href,
                      name: el.getAttribute('aria-label') || el.textContent?.trim(),
                    }),
                    undefined,
                    { timeout: 500 },
                  )
                  .then((v) => {
                    Object.assign(r, v)
                  })
                  .catch(() => {
                    delete row.ref
                  }),
              )
            }
            if (editable && !rules.length && !a.values) {
              // Preserve the draft guard without adopting each input into the main world.
              fields.push(
                Promise.all([
                  locator.getAttribute('type', { timeout: 500 }),
                  locator.getAttribute('autocomplete', { timeout: 500 }),
                ])
                  .then(async ([type, autocomplete]) => {
                    if (
                      type?.toLowerCase() === 'password' ||
                      /password|one-time-code|^cc-/i.test(autocomplete ?? '')
                    )
                      return
                    r.value = await locator.inputValue({ timeout: 500 })
                  })
                  .catch(() => {}),
              )
            } else if (editable)
              fields.push(
                locator
                  .evaluate(
                    fieldInfo,
                    rules.map((rule) => rule.selector),
                    { timeout: 500 },
                  )
                  .then((info) => {
                    if (rules.some((rule) => permitted(rule, frame, info))) row.grantMatch = true
                    if (
                      !info.sensitive &&
                      !row.grantMatch &&
                      !info.matches.some((s) => this.grantedFields.has(s))
                    ) {
                      r.value = info.value
                      if (a.values && typeof info.value === 'string') row.value = clean(info.value, 512)
                    }
                  })
                  .catch(() => {}),
              )
          }
          if (entry.children && (!editable || role === 'combobox'))
            await render(entry.children, depth + 1, next)
        }
      }
      const [[base], receiver] = await Promise.all([
        metadata,
        focus,
        render(tree, 0, start ?? this.page.mainFrame()).then(() => Promise.all(fields)),
      ])
      guard(signal)
      if (stamp !== this.stamp) fail('STALE_REF', 'snapshot')
      if (nodes.length < 3) signals.add('sparse')
      let visible = nodes
      if (a.find) {
        const values = nodes.map((r) => [r.name, r.text, r.href, r.value].filter(Boolean).join(' '))
        const q = a.find.query
        const matches =
          a.find.kind === 'regex'
            ? filterMatches(values, q)
            : values.map((v) => v.toLowerCase().includes(q.toLowerCase()))
        const keep = new Set<Row>(),
          parents: Row[] = []
        let left = a.find.limit ?? Infinity
        for (const [i, r] of nodes.entries()) {
          parents.length = r.depth
          if (matches[i] && left-- > 0) {
            r.match = true
            keep.add(r)
            for (const p of parents) keep.add(p)
          }
          parents.push(r)
        }
        visible = nodes.filter((r) => keep.has(r))
      }
      return {
        ...base,
        tab: this.tab,
        frames,
        nodes: visible,
        gaps,
        focus: receiver,
        signals: [...signals],
      } satisfies Snapshot
    } while (Date.now() < until)
    fail('WAIT_TIMEOUT', 'wait')
  }
}
