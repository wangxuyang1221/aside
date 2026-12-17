// One declarative contract drives discovery, runtime validation and the command types.
// Keep oneOf at the object root so clients can narrow errors without optional success fields.
type Schema<T> = { readonly valueType?: T } & Record<string, unknown>
type Infer<S> = S extends Schema<infer T> ? T : never
type Shape = Record<string, Schema<unknown>>
type Fields<S extends Shape> = {
  [K in keyof S as S[K] extends { optional: true } ? never : K]: Infer<S[K]>
} & { [K in keyof S as S[K] extends { optional: true } ? K : never]?: Infer<S[K]> }

function object<S extends Shape>(fields: S, constraints: object = {}): Schema<Fields<S>> {
  const properties: Shape = {}
  const required: string[] = []
  for (const [key, field] of Object.entries(fields)) {
    const { optional, ...schema } = field
    properties[key] = schema
    if (!optional) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
    ...constraints,
  }
}
function optional<T>(schema: Schema<T>) {
  return { ...schema, optional: true as const }
}
function choices<const T extends (string | null)[]>(...values: T): Schema<T[number]> {
  return { enum: values }
}
function tag<T extends string>(value: T): Schema<T> {
  return { const: value }
}
function list<T>(items: Schema<T>, limits: object = {}): Schema<T[]> {
  return { type: 'array', items, ...limits }
}
function either<T extends Schema<unknown>[]>(...oneOf: T): Schema<Infer<T[number]>> {
  return { oneOf }
}
function variants<T extends Schema<unknown>[]>(...oneOf: T): Schema<Infer<T[number]>> {
  return { type: 'object', oneOf }
}
function define<T>(schema: Schema<T>, $defs: Shape): Schema<T> {
  return { ...schema, $defs }
}
function reference<T>(name: string, _definition: Schema<T>): Schema<T> {
  return { $ref: '#/$defs/' + name }
}
function integer(minimum: number, maximum?: number): Schema<number> {
  return { type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) }
}

const str: Schema<string> = { type: 'string' }
const id: Schema<string> = { type: 'string', minLength: 1 }
const op: Schema<string> = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,100}$' }
const num: Schema<number> = { type: 'number' }
const positive: Schema<number> = { type: 'number', exclusiveMinimum: 0 }
const int: Schema<number> = { type: 'integer' }
const bool: Schema<boolean> = { type: 'boolean' }
const nil: Schema<null> = { type: 'null' }
const next: Schema<string | null> = { type: ['string', 'null'] }
const color = choices('grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange')
const target = object({
  by: choices('ref', 'selector'),
  value: id,
  frame: optional(id),
  label: optional(str),
})
const offset: Schema<number> = { type: 'number', minimum: 0 }
const rect = object({ x: offset, y: offset, w: positive, h: positive })
const save = object({ op: op, path: id })
const aim = variants(
  target,
  object({
    by: tag('pixel'),
    x: integer(0),
    y: integer(0),
    region: optional(object({ x: num, y: num, w: positive, h: positive })),
  }),
)
const http = object({
  headers: optional(list(object({ name: str, value: str }))),
  body: optional(str),
  encoding: optional(choices('text', 'base64')),
})
const coverage = list(
  object({
    profile: str,
    online: bool,
    incognito: optional(bool),
    unstable: optional(bool),
    reason: optional(str),
  }),
)
const signals = list(choices('frame', 'canvas', 'video', 'sparse', 'editor'))
const focus = object({ frame: str, role: str, receiver: str })
const pages = list(
  object({
    item: str,
    tabId: optional(int),
    window: optional(int),
    group: optional(int),
    retained: bool,
    disposition: str,
    detached: optional(bool),
    reason: optional(str),
  }),
)
const unmanaged = list(object({ tabId: int, window: int, group: int }))
const effect = choices('none', 'partial', 'done', 'unknown')
const fault = object({ code: str, stage: str, effect: effect })
const failureWithPages = object({
  code: str,
  stage: str,
  effect: effect,
  pages: optional(list(object({ item: str, tabId: optional(int), retained: bool, reason: str }))),
})
const actionResult = object({
  op: str,
  tab: str,
  view: optional(str),
  popupTabs: optional(list(str)),
  pending: optional(choices('dialog', 'chooser')),
})
const scriptResult = object({
  op: str,
  tab: str,
  view: optional(str),
  popupTabs: optional(list(str)),
  pending: optional(choices('dialog', 'chooser')),
  file: optional(str),
  format: choices('json', 'string', 'inspect'),
  result: str,
})
export const instructions =
  'Chrome web browser automation 浏览器. tabs({}) → read or show on request. bind({source:{kind:"tab",tab},op}) → snapshot or screenshot. One write per view + unique op. Check isError/code. Never replay unknown. end with finish.'
export const contracts = {
  tabs: {
    description:
      'List, find and count open Chrome tabs by title, active window and group. Check current, coverage and next. 浏览器窗口、标签页和分组，查找当前页与统计数量。',
    inputSchema: object({ query: optional(str), cursor: optional(id), limit: optional(integer(1, 200)) }),
    outputSchema: variants(
      object({
        scan: str,
        counts: object({ tabs: int, windows: int, groups: int, matched: int }),
        coverage: coverage,
        current: optional(str),
        windows: list(
          object({
            profile: str,
            id: int,
            focused: bool,
            lastFocused: bool,
            state: str,
            type: str,
            incognito: bool,
          }),
        ),
        groups: list(
          object({
            profile: str,
            id: int,
            window: int,
            ref: str,
            title: optional(str),
            color: str,
            collapsed: bool,
            shared: optional(bool),
          }),
        ),
        tabs: list(
          object({
            profile: str,
            tabId: int,
            window: int,
            index: int,
            group: int,
            tab: optional(str),
            title: str,
            url: str,
            pendingUrl: optional(str),
            active: bool,
            opener: optional(int),
            split: optional(int),
            pinned: bool,
            discarded: bool,
            frozen: optional(bool),
            incognito: bool,
            status: str,
            owner: optional(
              object({
                id: str,
                own: bool,
                access: choices('control', 'layout', 'pending'),
                name: optional(str),
              }),
            ),
            read: bool,
            control: bool,
            layout: bool,
            reason: optional(str),
          }),
        ),
        next: next,
      }),
      fault,
    ),
    annotations: { readOnlyHint: true },
  },
  read: {
    description:
      'Read page text from a background tab without control. Main document only. Check gaps, use next as cursor. 后台只读页面文字和正文内容，继续阅读。',
    inputSchema: object({ tab: id, cursor: optional(id) }),
    outputSchema: variants(
      object({ tab: str, document: str, text: str, gaps: list(str), signals: signals, next: optional(str) }),
      fault,
    ),
    annotations: { readOnlyHint: true },
  },
  show: {
    description:
      'Switch to a tab once. Bring the page to the foreground and focus its window so the user can take over. Check shown. 切换到前台展示页面，让用户接手。',
    inputSchema: object({ tab: id, op: op }),
    outputSchema: variants(
      object({
        op: str,
        tabId: int,
        window: int,
        shown: bool,
        active: bool,
        focused: bool,
        state: str,
        at: int,
        reason: optional(str),
      }),
      fault,
    ),
  },
  status: {
    description:
      'Check paired profiles, pages under task control, popup windows, prompts and closeProof. 查看配对状态、任务占用页面、弹窗、弹出窗口和关闭凭据。',
    inputSchema: object(
      { task: optional(id), popup: optional(object({ from: id, op: op, ms: integer(1, 30000) })) },
      { dependentRequired: { popup: ['task'] } },
    ),
    outputSchema: variants(
      object({
        protocol: int,
        install: str,
        preferred: optional(str),
        profiles: coverage,
        tasks: list(str),
        sealed: optional(bool),
        released: optional(pages),
        tabs: optional(
          list(
            object({
              tab: str,
              item: optional(str),
              tabId: optional(int),
              window: optional(int),
              group: optional(int),
              placement: optional(str),
              reason: optional(str),
              source: str,
              originOp: optional(str),
              prompt: optional(
                object({
                  view: str,
                  kind: str,
                  message: optional(str),
                  defaultValue: optional(str),
                  multiple: optional(bool),
                }),
              ),
              access: choices('layout', 'control', 'popup'),
              title: optional(str),
              url: optional(str),
              document: optional(str),
              opener: optional(str),
              context: optional(str),
              closeProof: optional(str),
              active: optional(bool),
            }),
          ),
        ),
      }),
      fault,
    ),
    annotations: { readOnlyHint: true },
  },
  begin: {
    description:
      'Start a new browser task to organize pages or choose an isolated session. 创建或建立页面整理任务、隔离会话和隐身模式。',
    inputSchema: object({
      profile: optional(id),
      window: optional(int),
      mode: optional(choices('daily', 'incognito', 'isolated')),
      group: optional(
        variants(
          object({ kind: tag('existing'), ref: id }),
          object({ kind: tag('new'), name: optional(id), color: optional(color) }, { minProperties: 2 }),
        ),
      ),
    }),
    outputSchema: variants(object({ task: str, mode: str, profile: optional(str) }), fault),
  },
  bind: {
    description:
      'Take control of the original active or grouped tab. Create a blank tab or open a URL in the background. New and current require a task. 借用当前活动标签，接管已有网页、保留原页输入与编组页面，后台新开空白标签或共享登录状态。',
    inputSchema: object({
      op: op,
      source: variants(
        object({ kind: tag('tab'), tab: id, task: optional(id) }),
        object({ kind: tag('current'), task: id }),
        object({
          kind: tag('new'),
          task: id,
          url: optional(either(id, object({ kind: tag('grant'), alias: id }))),
          window: optional(int),
          keep: optional(choices('result', 'temporary')),
          context: optional(
            variants(
              object({ kind: tag('fresh') }),
              object({ kind: tag('shared'), name: id }),
              object({ kind: tag('same'), tab: id }),
            ),
          ),
        }),
      ),
    }),
    outputSchema: variants(
      object({
        op: str,
        task: str,
        tab: str,
        item: str,
        view: str,
        tabId: optional(int),
        window: optional(int),
        group: optional(int),
        placement: optional(str),
        reason: optional(str),
        url: str,
        title: str,
        document: str,
        context: optional(str),
      }),
      failureWithPages,
    ),
  },
  group: {
    description:
      'Organize browser tab groups. Add, remove, rename, recolor, keep temporary pages or seal delivery. 整理浏览器分组、标签组、改名、颜色、保留临时页面或整组。',
    inputSchema: object({
      task: id,
      op: op,
      action: variants(
        object({
          kind: tag('add'),
          tab: id,
          moveWindow: optional(bool),
          permanent: optional(bool),
          name: optional(id),
          color: optional(color),
        }),
        object({ kind: tag('remove'), tab: id }),
        object({ kind: tag('update'), name: optional(id), color: optional(color) }, { minProperties: 2 }),
        object({ kind: tag('keep'), tab: id }),
        object({
          kind: tag('seal'),
          expected: list(id, { minItems: 1, uniqueItems: true }),
          includeBorrowed: optional(bool),
        }),
      ),
    }),
    outputSchema: variants(
      object({
        op: str,
        tab: optional(str),
        item: optional(str),
        tabId: optional(int),
        window: optional(int),
        group: optional(int),
        placement: optional(str),
        reason: optional(str),
        removedGroup: optional(int),
        removedWindow: optional(int),
        members: optional(list(str)),
        unmanaged: optional(list(int)),
        groups: optional(list(int)),
        name: optional(str),
        color: optional(str),
        disposition: optional(str),
      }),
      failureWithPages,
    ),
  },
  end: {
    description:
      'Stop automation now, finish a browser task and deliver its group, release a borrowed tab or close with fresh proof. 停止自动操作、立即叫停、保留现场、结束任务、归还或关闭标签页。',
    inputSchema: object({
      task: id,
      op: op,
      action: variants(
        object({ kind: tag('finish') }),
        object({ kind: tag('release'), tab: id }),
        object({ kind: tag('stop'), tab: optional(id) }),
        object({ kind: tag('close'), tab: id, closeProof: id }),
      ),
    }),
    outputSchema: variants(
      object({ op: str, pages: pages, delivered: optional(bool), unmanaged: optional(unmanaged) }),
      failureWithPages,
    ),
    annotations: { destructiveHint: true },
  },
  receipt: {
    description:
      'Check the outcome of a previous operation without retry. Scope is task, or original tab for show or taskless bind. 查回执、确认执行结果。',
    inputSchema: object({ op: op, scope: id }),
    outputSchema: variants(
      object({
        op: str,
        state: choices('queued', 'dispatched', 'settled'),
        effect: effect,
        cause: optional(str),
        stage: optional(str),
        report: optional(object({ pages: pages, delivered: optional(bool), unmanaged: optional(unmanaged) })),
        completed: optional(int),
      }),
      fault,
    ),
    annotations: { readOnlyHint: true },
  },
  snapshot: {
    description:
      'Inspect page accessibility tree and frames. Locate controls, buttons and links by name, find refs, wait for text. 页面结构快照、查找按钮名称、元素和文字、等待出现或消失。',
    inputSchema: object({
      tab: id,
      under: optional(target),
      depth: optional(integer(0)),
      boxes: optional(bool),
      values: optional(bool),
      find: optional(object({ kind: choices('text', 'regex'), query: id, limit: optional(integer(1)) })),
      wait: optional(
        variants(
          object({
            kind: choices('all', 'any'),
            conditions: list(
              object({ test: choices('text', 'gone', 'role', 'host', 'path', 'url'), value: id }),
              { minItems: 1 },
            ),
            ms: optional(integer(1, 30000)),
          }),
          object({ kind: tag('delay'), ms: integer(1, 30000) }),
        ),
      ),
      cursor: optional(id),
      save: optional(save),
    }),
    outputSchema: variants(
      object({
        tab: str,
        view: str,
        document: str,
        url: str,
        title: str,
        gaps: list(str),
        signals: signals,
        frames: list(
          object({
            id: str,
            parent: optional(str),
            document: optional(str),
            origin: optional(str),
            accessible: bool,
          }),
        ),
        focus: optional(focus),
        popupTabs: optional(list(str)),
        nodes: list(
          object({
            frame: str,
            depth: int,
            role: str,
            name: optional(str),
            text: optional(str),
            href: optional(str),
            ref: optional(str),
            box: optional(object({ x: num, y: num, w: num, h: num })),
            match: optional(bool),
            value: optional(str),
            states: optional(list(str)),
            grantMatch: optional(bool),
          }),
        ),
        op: optional(str),
        file: optional(str),
        next: optional(str),
      }),
      fault,
    ),
  },
  screenshot: {
    description:
      'Take a screenshot of a viewport, full page, element or region. Save an image. Check pointable and change. 视口截图、设备分辨率、保存图片、截取区域和整页长图。',
    inputSchema: object({
      tab: id,
      op: op,
      area: optional(
        variants(
          object({ kind: tag('viewport') }),
          object({ kind: tag('clip'), region: rect }),
          object({ kind: tag('full') }),
          object({ kind: tag('element'), target: target }),
        ),
      ),
      format: optional(choices('png', 'jpeg', 'webp')),
      scale: optional(choices('css', 'device')),
      omitBackground: optional(bool),
      file: optional(id),
      grid: optional(integer(20, 400)),
      after: optional(
        object({
          op: op,
          region: optional(object({ x: num, y: num, w: positive, h: positive })),
          ms: optional(integer(1, 30000)),
        }),
      ),
    }),
    outputSchema: variants(
      object({
        op: str,
        tab: str,
        view: str,
        document: str,
        title: str,
        url: str,
        width: int,
        height: int,
        pointable: bool,
        focus: optional(focus),
        change: optional(choices('settled', 'changing', 'none')),
        file: optional(str),
      }),
      fault,
    ),
  },
  pointer: {
    description:
      'Click, right click, double click, Shift+click, hover, drag into a drop target on the page or scroll a list with the mouse wheel. Use a ref, selector or pixel. 页面鼠标操作、单击、右键、双击、悬停、拖动、滚动列表、坐标、按住修饰键。',
    inputSchema: define(
      object({
        op: op,
        view: id,
        at: reference('aim', aim),
        gesture: variants(
          object({
            kind: tag('click'),
            double: optional(bool),
            button: optional(choices('left', 'middle', 'right')),
            modifiers: optional(
              list(choices('Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'), { uniqueItems: true }),
            ),
          }),
          object({ kind: tag('hover') }),
          object({ kind: tag('drag'), to: reference('aim', aim) }),
          object({ kind: tag('wheel'), dx: num, dy: num }),
        ),
      }),
      { aim },
    ),
    outputSchema: variants(actionResult, fault),
  },
  fill: {
    description:
      'Fill a form, type text, set a slider, select from a dropdown or check a checkbox. Grant aliases for secrets. 填写表单、修改输入文本、勾选、调节滑块、下拉选择。',
    inputSchema: object({
      op: op,
      view: id,
      fields: list(
        object({
          target: target,
          value: variants(
            object({ kind: tag('text'), text: str, slowly: optional(bool), submit: optional(bool) }),
            object({ kind: tag('grant'), alias: id, slowly: optional(bool), submit: optional(bool) }),
            object({ kind: choices('checkbox', 'radio'), checked: bool }),
            object({ kind: tag('slider'), value: num }),
            object({
              kind: tag('select'),
              values: list(str, { minItems: 1 }),
              by: optional(choices('value', 'label')),
            }),
          ),
        }),
        { minItems: 1, maxItems: 32 },
      ),
    }),
    outputSchema: variants(
      object({
        op: str,
        tab: str,
        view: optional(str),
        popupTabs: optional(list(str)),
        pending: optional(choices('dialog', 'chooser')),
        completed: int,
      }),
      object({ code: str, stage: str, effect: effect, completed: optional(int) }),
    ),
  },
  keys: {
    description:
      'Press a key (Escape, Enter) or keyboard shortcut, send text to a focused terminal. 键盘按键、快捷键、按下箭头、终端输入和回车。',
    inputSchema: object({
      op: op,
      view: id,
      stroke: variants(
        object({ kind: tag('key'), key: id }),
        object({ kind: tag('text'), text: id, enter: optional(bool) }),
      ),
    }),
    outputSchema: variants(actionResult, fault),
  },
  navigate: {
    description:
      'Navigate to a URL, go back in history or follow a link in this or a new tab. 访问网址、跳转链接、返回浏览历史上一页。',
    inputSchema: object({
      op: op,
      view: id,
      to: variants(
        object({ kind: tag('url'), url: id }),
        object({ kind: tag('grant'), alias: id }),
        object({ kind: tag('back') }),
        object({
          kind: tag('link'),
          target: target,
          where: choices('current', 'new'),
          keep: optional(choices('result', 'temporary')),
        }),
      ),
    }),
    outputSchema: variants(
      object({
        op: str,
        tab: str,
        view: optional(str),
        popupTabs: optional(list(str)),
        pending: optional(choices('dialog', 'chooser')),
        newTab: optional(str),
      }),
      failureWithPages,
    ),
  },
  respond: {
    description:
      'Accept or dismiss a dialog, answer a prompt, cancel a file chooser, upload files via a picker or drop them on the page. 接受或取消弹窗对话框、确认、上传或拖放本地文件。',
    inputSchema: object({
      op: op,
      view: id,
      answer: variants(
        object({ kind: tag('dialog'), accept: bool, prompt: optional(str) }),
        object({ kind: tag('upload'), paths: list(id, { minItems: 1 }) }),
        object({ kind: tag('cancelUpload') }),
        object(
          {
            kind: tag('drop'),
            target: target,
            paths: optional(list(id, { minItems: 1 })),
            data: optional(list(object({ mime: id, value: str }), { minItems: 1 })),
          },
          { minProperties: 3 },
        ),
      ),
    }),
    outputSchema: variants(actionResult, fault),
  },
  emulate: {
    description:
      'Resize viewport width and height or emulate CSS media, dark mode and print. Null clears. 调整网页视口宽度和尺寸，模拟深色模式和打印。',
    inputSchema: object(
      {
        op: op,
        view: id,
        size: optional(either(object({ width: integer(1), height: integer(1) }), nil)),
        colorScheme: optional(choices('light', 'dark', null)),
        reducedMotion: optional(choices('reduce', 'no-preference', null)),
        forcedColors: optional(choices('active', 'none', null)),
        contrast: optional(choices('more', 'no-preference', null)),
        media: optional(choices('screen', 'print', null)),
      },
      { minProperties: 3 },
    ),
    outputSchema: variants(object({ op: str, tab: str }), fault),
  },
  trace: {
    description:
      'List JavaScript console logs and errors, network calls, requests, response headers and body for a page load. 查看控制台日志、网络请求、响应头和正文。',
    inputSchema: object({
      tab: id,
      query: variants(
        object({
          kind: tag('console'),
          level: optional(choices('error', 'warning', 'info', 'debug')),
          all: optional(bool),
        }),
        object({ kind: tag('network'), static: optional(bool), filter: optional(str), all: optional(bool) }),
        object({
          kind: tag('detail'),
          index: integer(1),
          part: optional(choices('request-headers', 'request-body', 'response-headers', 'response-body')),
        }),
      ),
      cursor: optional(id),
      save: optional(save),
    }),
    outputSchema: define(
      variants(
        object({
          tab: str,
          data: variants(
            object({
              kind: tag('console'),
              messages: list(object({ level: str, text: str, url: optional(str), line: optional(int) })),
            }),
            object({
              kind: tag('network'),
              requests: list(
                object({ index: int, url: str, method: str, status: optional(int), failure: optional(str) }),
              ),
            }),
            object({
              kind: tag('detail'),
              index: int,
              url: str,
              method: str,
              status: optional(int),
              request: optional(reference('http', http)),
              response: optional(reference('http', http)),
            }),
          ),
          op: optional(str),
          file: optional(str),
          next: optional(str),
        }),
        fault,
      ),
      { http },
    ),
  },
  evaluate: {
    description:
      'Evaluate a JavaScript expression or execute a snippet inside the page or on a DOM element. May change the page. 在网页内执行脚本和表达式。',
    inputSchema: object({
      op: op,
      view: id,
      target: optional(target),
      fn: id,
      format: optional(choices('default', 'json', 'string')),
      file: optional(id),
    }),
    outputSchema: variants(scriptResult, fault),
  },
  run_local: {
    description:
      'Unsafe. Run trusted Playwright code or a script file with full local privileges. Separate approval required. 执行本地脚本文件，操作浏览器。',
    inputSchema: object({
      op: op,
      view: id,
      source: variants(object({ kind: tag('code'), code: id }), object({ kind: tag('file'), path: id })),
    }),
    outputSchema: variants(scriptResult, fault),
    annotations: { destructiveHint: true },
  },
}
export type Name = keyof typeof contracts
export type Input<K extends Name> = Infer<(typeof contracts)[K]['inputSchema']>
export type Output<K extends Name> = Exclude<Infer<(typeof contracts)[K]['outputSchema']>, { code: string }>
export type Command<K extends Name = Name> = { [P in K]: { name: P; args: Input<P> } }[K]
export type Target = Infer<typeof target>
export type Rect = Infer<typeof rect>
export type Aim = Infer<typeof aim>
export type Effect = Infer<typeof effect>
export const tools = Object.entries(contracts).map(([name, schema]) => ({ name, ...schema }))
